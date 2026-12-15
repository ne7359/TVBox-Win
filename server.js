/**
 * TVBox Win — 内嵌网关与流媒体中继（零 npm 依赖）
 * 端口默认 8990（避开原 TVBox_Web 的 8999，可并存）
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
 *   /api/*                 其余剥离 /api 前缀反代后端引擎（9989）
 *   /website、/settings    设置中心页面（/website 兼容旧路径）
 *   /website/api/* 等后端前缀  原样反代后端
 *   其余                   renderer 静态文件
 */
const http = require('http');
const extEngine = require('../lib/ext-source-engine');
const shareSub = require('../lib/share-subtitle');
const { runtime, serverInfo, BACKEND_URL, PREFERRED_PORT, gatewayURL } = require('./gateway/runtime');
const { isLocalRequest, json, validUrl } = require('./gateway/http');
const { handleStreamProxy, handleFetchUrl } = require('./gateway/proxy');
const { handleContinuousStream } = require('./gateway/continuous');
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
  '/danmu',
  '/danmusearch',
  '/imageProxy',
  '/proxy/',
  '/spider/'
];

// ===================== 后端反代 =====================
function forwardToBackend(req, res, targetPath) {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  const destPath = targetPath || reqUrl.pathname;
  const backendTarget = `${BACKEND_URL}${destPath}${reqUrl.search}`;

  const proxyReq = http.request(backendTarget, {
    method: req.method,
    // 保留原始 Host：后端会用它生成 imageProxy 等绝对地址，
    // 保证局域网设备拿到的 URL 指向网关端口而非内部 9989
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
  if (pathname === '/api/stream/cache-info') return json(res, 200, prefetch.cacheInfo());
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
    return extEngine.handleConfigEndpoint(req, res, searchParams.get('url'), searchParams.get('refresh'));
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
function startServer(opts = {}) {
  runtime.dataRoot = opts?.dataRoot || runtime.dataRoot;
  shareSub.init({ backendUrl: BACKEND_URL });   // 分享字幕直读：从后端凭据库取盘 Cookie
  pruneRespCache().catch(() => {});   // 异步清扫：不再阻塞端口绑定前的主进程
  // 常驻场景下缓存目录持续增长：每小时清一次（unref 不阻止退出）
  return bindWithRetry(PREFERRED_PORT, 10).then(port => {
    cacheSweep = setInterval(() => pruneRespCache().catch(() => {}), 3600e3).unref();
    return port;
  });
}

// 递归端口绑定：每个 server 实例都先挂 error 再 listen。
// 修复两连坑：① 重试分支新建的 server 未挂 error 监听，二次占用即未捕获异常崩主进程；
// ② 端口链走完仍未绑定成功时必须 reject，让 main.js 弹窗提示而不是永久无窗挂死。
function bindWithRetry(port, attempts) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handleRequest);
    srv.once('error', (err) => {
      try { srv.close(); } catch (e) {}
      if (err.code === 'EADDRINUSE' && attempts > 0) {
        const next = port + 1;
        console.warn(`[Server] 端口 ${port} 被占用，尝试 ${next} ...`);
        bindWithRetry(next, attempts - 1).then(resolve, reject);
      } else if (err.code === 'EACCES' && port !== 0) {
        // EACCES（权限拒绝）：Windows 的 winnat（Hyper-V/WSL 动态保留）会把
        // 一整段端口（实测 8984-9083，重启后随机出现）标记为系统保留，落在
        // 里面的端口连回环绑定都被拒——逐个 +1 重试只会在同一段里打转。改由
        // 系统分配临时端口（保留段不会进入动态分配池，必然可用）
        console.warn(`[Server] 端口 ${port} 被系统保留（${err.message}），改用系统分配端口 ...`);
        bindWithRetry(0, 1).then(resolve, reject);
      } else {
        reject(new Error(`端口 ${port} 绑定失败（${err.message}）。可运行程序目录下的「停止.bat」清理残留进程，或设置环境变量 TVBOX_WIN_PORT 指定其他端口。`));
      }
    });
    // 仅绑定本机回环：服务只供当前应用使用，不开放局域网访问（也免去防火墙弹窗）
    srv.listen(port, '127.0.0.1', () => {
      const bound = srv.address().port || port;   // 端口 0 = 系统分配：横幅与后续自连按实际端口
      server = srv;
      serverInfo.port = bound;
      extEngine.init({ backendUrl: BACKEND_URL, gatewayUrl: gatewayURL() });
      console.log('======================================================');
      console.log(`🚀 TVBox Win 网关已启动: http://127.0.0.1:${bound}（仅本机）`);
      console.log(`⚙️  后端引擎: ${BACKEND_URL}`);
      console.log('======================================================');
      resolve(bound);
    });
  });
}

function stopServer() {
  prefetch.stopAll();
  runtime.streamStats.flush();
  clearStreams();
  clearTaps();
  runtime.streamBytes = 0;
  clearInterval(cacheSweep);
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
  }
}

function getServerInfo() {
  return serverInfo;
}

module.exports = { startServer, stopServer, getServerInfo, get PORT() { return serverInfo.port; }, BACKEND_URL };
