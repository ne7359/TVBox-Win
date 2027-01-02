/**
 * TVBox Win — 内嵌网关与流媒体中继（零 npm 依赖）
 *
 * 路由总览：
 *   /api/stream            流代理（Range / 302 跟随 / M3U8 重写 / audio_track 音轨二进制改写）
 *   /api/stream/continuous 连续流（ffmpeg 输入）：有界自请求拼接成一条可寻址的完整文件流
 *   /api/stream/prefetch/* 暂停预取控制（start/status/cap/stop：播放器暂停时网关代拉流入缓存，续播/拖动本地秒出）
 *   /api/media_tracks      MP4/MKV/HLS 音轨与字幕嗅探
 *   /api/subtitle/embed    MKV / MP4 内嵌文字字幕轨提取
 *   /api/subtitle/tap/*    MKV 内嵌字幕「随播随提」（start/cues/stop）：流经过时顺手捡字幕块，PGS 位图轨与超大文件的文字轨靠它
 *   /api/subtitle/share    网盘分享内置字幕直读（枚举分享→转存→下载直链）
 *   /api/fetch_source      外部订阅/字幕文本抓取
 *   /api/ext/*             外部 TVBox 源引擎（CMS / AppYs / drpy-js / lives / 内置站点别名）
 *   /api/*                 其余剥离 /api 前缀通过命名管道转交后端引擎
 *   /website、/settings    设置中心页面（/website 兼容旧路径）
 *   /website/api/* 等后端前缀  原样反代后端
 *   其余                   renderer 静态文件
 */
const http = require('http');
const extEngine = require('../lib/ext-source-engine');
const shareSub = require('../lib/share-subtitle');
const { runtime, BACKEND_URL, gatewayURL } = require('./gateway/runtime');
const { isLocalRequest, json, validUrl } = require('./gateway/http');
const { handleStreamProxy, handleFetchUrl } = require('./gateway/proxy');
const { handleContinuousStream } = require('./gateway/continuous');
const { remuxMkv } = require('./gateway/remux');
const { handleMedia, audioComponent } = require('./gateway/media');
const { handleTap, clearTaps } = require('./gateway/taps');
const { clearStreams } = require('./gateway/stream-cache');
const { rawBackendStream } = require('./gateway/backend-stream');
const { serveRenderer } = require('./gateway/static');
const prefetch = require('./gateway/prefetch');
const { cachedForward, pruneRespCache, isCacheableBackendPath } = require('./response-cache')(BACKEND_URL, () => runtime.dataRoot);

let server = null, cacheSweep;
// 后端前缀（原样转发，不剥离）
const BACKEND_PREFIXES = [
  '/health',
  '/website/api/',
  '/siteCookie',
  '/imageProxy',
  '/proxy/',
  '/spider/'
];

// ===================== 后端反代 =====================
function forwardToBackend(req, res, targetPath) {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  const destPath = targetPath || reqUrl.pathname;
  const backendTarget = `${BACKEND_URL}${destPath}${reqUrl.search}`;

  const proxyReq = require('../lib/transport').request(backendTarget, {
    method: req.method,
    // 传输层将 Host 归一为引擎内部主机名，供 imageProxy 等生成地址。
    headers: { ...req.headers }
  }, (proxyRes) => {
    const resHeaders = {
      ...proxyRes.headers,
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS, PUT, DELETE',
      'access-control-allow-headers': '*'
    };
    res.writeHead(proxyRes.statusCode, resHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ error: 'Backend unreachable', message: err.message }));
    }
  });

  res.on('close', () => {
    if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
  });
  res.on('error', () => { try { if (!proxyReq.destroyed) proxyReq.destroy(); } catch (e) {} });

  if (req.method === 'GET' || req.method === 'HEAD') proxyReq.end();
  else req.pipe(proxyReq);
}

const mediaRoutes = new Set(['/api/audio_pcm', '/api/media_tracks', '/api/subtitle/embed', '/api/subtitle/online', '/api/subtitle/share']);
const prefetchRoutes = new Set(['start', 'stop', 'cap', 'status'].map(action => '/api/stream/prefetch/' + action));

function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE',
      'Access-Control-Allow-Headers': '*'
    });
    return res.end();
  }

  let pathname = '/';
  let searchParams = new URLSearchParams();
  try {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    try {
      pathname = decodeURIComponent(u.pathname);
    } catch (e) {
      pathname = u.pathname; // 含非法 % 序列时保留原始编码路径
    }
    searchParams = u.searchParams;
  } catch (e) { /* 保底走原始路径 */ }
  if (!pathname) pathname = '/';

  if (pathname === '/api/audio-component' && isLocalRequest(req)) {
    if (req.method === 'POST') audioComponent.ensure(true);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(audioComponent.status));
  }
  if (pathname === '/api/stream/remux') {
    if (req.method !== 'GET' || !isLocalRequest(req)) return json(res, 403, { error: 'Forbidden' });
    return remuxMkv(res, searchParams.get('url'), searchParams, audioComponent).catch(() => {
      if (!res.headersSent) json(res, 502, { error: '本地解码启动失败' });
      else res.destroy();
    });
  }
  if (pathname === '/api/stream/cache-info') return json(res, 200, prefetch.cacheInfo());
  if (pathname === '/api/stream/prefetch/next') {
    if (req.method !== 'POST' || !isLocalRequest(req)) return json(res, 403, { error: 'Forbidden' });
    return prefetch.handleNextEpisode(req, res);
  }
  if (prefetchRoutes.has(pathname)) return prefetch.handlePrefetch(req, res, pathname, searchParams);
  if (pathname === '/api/stream' || pathname === '/api/stream/continuous') {
    const target = searchParams.get('url');
    if (!validUrl(target)) {
      res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(target ? 'Invalid url parameter' : 'Missing url parameter');
    }
    const relay = pathname === '/api/stream' ? handleStreamProxy : handleContinuousStream;
    return relay(req, res, target, searchParams.get('headers'));
  }
  if (pathname.startsWith('/api/subtitle/tap/')) return handleTap(req, res, pathname, searchParams);
  if (mediaRoutes.has(pathname)) return handleMedia(res, pathname, searchParams);
  if (pathname === '/api/fetch_source') {
    const target = searchParams.get('url');
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify({ error: 'Missing url parameter' }));
    }
    // 任意 URL 代理属高敏能力：仅本机来源可用
    if (!isLocalRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Forbidden' }));
    }
    return handleFetchUrl(req, res, target);
  }

  // ---- 外部源引擎 ----
  if (pathname === '/api/ext/config') {
    return extEngine.handleConfigEndpoint(req, res, searchParams.get('url'), searchParams.get('refresh'), searchParams.get('sitesOnly') === '1');
  }
  if (pathname === '/api/ext/config_raw') {
    return extEngine.handleConfigRawEndpoint(req, res, searchParams.get('url'));
  }
  if (pathname === '/api/ext/warehouse') {
    return extEngine.handleWarehouseEndpoint(req, res, searchParams.get('url'));
  }
  if (pathname === '/api/ext/config_local') {
    return extEngine.handleLocalConfigEndpoint(req, res);
  }
  if (pathname === '/api/ext/corpus_info') {
    return extEngine.handleCorpusInfoEndpoint(req, res);
  }
  if (pathname === '/api/ext/lives.m3u') {
    return extEngine.handleLivesM3uEndpoint(req, res, searchParams.get('url'));
  }
  if (pathname.startsWith('/api/ext/parse/')) {
    const action = pathname.slice('/api/ext/parse/'.length);
    if (!['list', 'resolve', 'test', 'add', 'remove', 'reset-stats'].includes(action)) {
      return json(res, 404, { error: '未知解析操作' });
    }
    return extEngine.handleParseEndpoint(req, res, searchParams.get('src'), action);
  }
  if (pathname.startsWith('/api/ext/live/')) {
    const action = pathname.slice('/api/ext/live/'.length);
    if (!['health', 'report', 'probe', 'clear'].includes(action)) {
      return json(res, 404, { error: '未知直播操作' });
    }
    return extEngine.handleLiveEndpoint(req, res, searchParams.get('src'), action);
  }
  if (pathname.startsWith('/api/ext/spider/')) {
    const rest = pathname.slice('/api/ext/spider/'.length);
    const slash = rest.lastIndexOf('/');
    if (slash <= 0) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify({ error: '路径格式应为 /api/ext/spider/<key>/<action>' }));
    }
    let siteKey = rest.slice(0, slash);
    const action = rest.slice(slash + 1);
    try { siteKey = decodeURIComponent(siteKey); } catch (e) {}
    return extEngine.handleSpiderEndpoint(req, res, searchParams.get('src'), siteKey, action);
  }

  // ---- 内容秒开：可缓存的引擎请求走缓存转发（引擎未就绪时 stale 直出） ----
  if (isCacheableBackendPath(pathname)) {
    const backendPath = pathname.startsWith('/api/') ? pathname.replace(/^\/api/, '') : pathname;
    return cachedForward(req, res, backendPath);
  }

  // ---- 其余 /api/* 反代后端（剥离 /api）----
  if (pathname.startsWith('/api/')) {
    return forwardToBackend(req, res, pathname.replace(/^\/api/, ''));
  }

  // ---- 后端前缀原样转发 ----
  if (BACKEND_PREFIXES.some(p => pathname.startsWith(p))) {
    // /website/api/* 是后端管理面（含全库导出等敏感接口）：仅本机来源可用
    if (pathname.startsWith('/website/api/') && !isLocalRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Forbidden' }));
    }
    // 后端推流路由走原始 socket 转发（响应头含中文文件名，Node 解析器会拒收）
    if (pathname.startsWith('/spider/push/proxy/')) {
      return rawBackendStream(res, { method: req.method, pathWithQuery: req.url, srcHeaders: req.headers });
    }
    return forwardToBackend(req, res, pathname);
  }

  return serveRenderer(req, res, pathname);
}

// ===================== 启停 =====================
async function startServer(opts = {}) {
  runtime.dataRoot = opts.dataRoot || runtime.dataRoot;
  if (process.env.TVBOX_PRELOAD_AUTOSTART !== '0') require('../lib/proxy-preload').setupOutbound();
  shareSub.init({ backendUrl: BACKEND_URL });
  pruneRespCache().catch(() => {});
  const transport = require('../lib/transport');
  const srv = http.createServer(handleRequest);
  srv.listen(transport.socketPath(transport.GATEWAY));
  await require('node:events').once(srv, 'listening');
  server = srv;
  extEngine.init({
    backendUrl: BACKEND_URL, gatewayUrl: gatewayURL(),
    dataRoot: opts.dataRoot,
    profile: opts.profile,
    readLocalConfig: url => require('./source-import').readLocalConfig(opts.profile, url)
  });
  cacheSweep = setInterval(() => pruneRespCache().catch(() => {}), 3600e3).unref();
}

function stopServer() {
  require('../lib/sources/python').closePython();
  prefetch.stopAll();
  runtime.streamStats.flush();
  clearStreams();
  clearTaps();
  runtime.streamBytes = 0;
  clearInterval(cacheSweep);
  if (server) {
    try { server.close(); server.closeAllConnections(); } catch (e) {}
    server = null;
  }
}

module.exports = { startServer, stopServer, BACKEND_URL };
