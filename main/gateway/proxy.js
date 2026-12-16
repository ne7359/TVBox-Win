const http = require('http');
const https = require('https');
const { Transform } = require('stream');
const { audioSelection, createAudioHeader } = require('./audio-header');
const { rawBackendStream } = require('./backend-stream');
const { handleContinuousStream } = require('./continuous');
const { serveDirectCacheRange, pushStreamCache } = require('./stream-cache');
const { subtitleTapFor } = require('./taps');
const { isBackendProxyStreamUrl, streamDebug, runtime } = require('./runtime');

// 上游连接复用：HLS 一个视频几十段，每段省一次 TCP+TLS 握手（约 100-300ms/段）
const upstreamAgents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 })
};
const UPSTREAM_TIMEOUT = 15000;   // 上游挂起兜底：超时让播放器快速走 fail 换线

// 百度原画在弱网下常出现分段首字节很慢的情况。只在同一播放连续读且
// 上一段偏慢时提前取一段，暂不对有并发限制的其他网盘放开。
const PLAY_CHUNK = 2 * 1024 * 1024;
function playbackWindow(req, res, key, playback) {
  const entry = pushStreamCache.get(key);
  const prior = entry?.lastRead;
  if (!prior || prior.playback !== playback || req.method !== 'GET') return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(req.headers.range || '');
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : Infinity;
  // 头尾探测、定位后的首段、精确读取和已预取的数据沿用原始缓存路径。
  if (!start || prior.next !== start || Date.now() - prior.at > 15000 || prior.elapsedMs < 1800 ||
      end - start + 1 <= 2 * PLAY_CHUNK || entry.total - start <= PLAY_CHUNK ||
      entry.cooldownUntil > Date.now() ||
      entry.runs.some(run => run.start <= start && run.start + run.filled > start)) return null;
  const last = Math.min(start + 8 * PLAY_CHUNK - 1, entry.total - 1, end);
  const startedAt = Date.now();
  const token = {};
  entry.lastRead = token;
  let failed = false;
  const onFailure = () => {
    failed = true;
    entry.cooldownUntil = Date.now() + 60000;
  };
  res.once('finish', () => {
    if (entry.lastRead !== token || failed || res.statusCode !== 206) return;
    // 每轮至多并发两段，按本窗口的平均轮次耗时重新判断是否继续预读。
    const rounds = Math.ceil((last - start + 1) / (2 * PLAY_CHUNK));
    const at = Date.now();
    entry.lastRead = { playback, next: last + 1, at, elapsedMs: (at - startedAt) / rounds };
  });
  return { playback, end: last, chunkSize: PLAY_CHUNK, total: entry.total,
    etag: entry.etag, modified: entry.modified, onFailure };
}

// ===================== 流代理 =====================
// cacheKey：暂停预取缓存键（原始目标 URL）。上游 302 后递归调用必须透传，
// 否则重定向型直链（网盘 CDN 签名地址）预取写入与播放命中的键会对不上
function handleStreamProxy(req, res, targetUrl, customHeadersStr, redirectDepth = 0, cacheKey = null) {
  cacheKey = cacheKey || targetUrl;
  let headers = {};
  if (customHeadersStr) {
    try {
      const parsed = JSON.parse(customHeadersStr);
      for (const [k, v] of Object.entries(parsed)) headers[k.toLowerCase()] = v;
    } catch (e) { /* 忽略畸形 header */ }
  }
  if (req.headers.range) headers['range'] = req.headers.range;
  if (!headers['user-agent']) headers['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0';

  // ---- 暂停预取命中：Range 起点已囤进 directStreamCache → 本地 206 直出 ----
  // （后端推流路径不走这里——rawBackendStream 有自己的 pushStreamCache 命中）
  const rangeMatch = /^bytes=(\d+)-(\d*)/i.exec(String(req.headers.range || ''));
  const rangeStart = rangeMatch ? Number(rangeMatch[1]) : -1;
  if (rangeStart > 0 && !isBackendProxyStreamUrl(targetUrl)) {
    const hit = serveDirectCacheRange(res, cacheKey, rangeStart, rangeMatch[2] ? Number(rangeMatch[2]) + 1 : null);
    if (hit) return;
  }

  const parsedUrl = new URL(targetUrl);
  const clientLib = parsedUrl.protocol === 'https:' ? https : http;
  const audioTrack = audioSelection(req);
  const reqTag = 'st-' + Math.random().toString(36).slice(2, 8);
  // 后端推流地址（任意蜘蛛 /spider/<x>/proxy/，如 muou 网盘原画多线程代理）：
  // 响应头含中文文件名会被 Node HTTP 解析器拒收（实测 muou 站夸克原画
  // 100% 复现 Invalid header value char → 502 → 播放器跳极速线）。
  // 改走原始 socket 转发（头清洗 + 206 补 CL + 超时重试）。
  if (isBackendProxyStreamUrl(targetUrl)) {
    streamDebug(`${reqTag} start raw-backend-stream range=${req.headers.range || '-'} host=${parsedUrl.hostname}`);
    const params = new URL(req.url, 'http://localhost').searchParams;
    const playback = params.get('playback');
    const pathWithQuery = parsedUrl.pathname + parsedUrl.search;
    const baidu = playback && /^\/spider\/[^/]+\/(?:\d+\/)?proxy\/baidu\//i.test(parsedUrl.pathname);
    const native = !!playback && params.get('pipeline')==='1' && params.get('native')==='1';
    const pipelined = native || (baidu && params.get('pipeline') === '1');
    if (baidu && !pipelined) {
      const plan = playbackWindow(req, res, pathWithQuery, playback);
      if (plan) return handleContinuousStream(req, res, targetUrl, customHeadersStr, plan);
    }
    return rawBackendStream(res, {
      method: req.method, pathWithQuery, playback, pipelined,
      preview: native && params.get('preview')==='1',
      cancelOnClose: native && params.get('seeknear')==='1',
      // 原生连续流可能在收到部分 206 后长期停住。正文看门狗从最后一个
      // 字节起算，触发后 rawBackendStream 只请求缺失后缀，不重发已播放内容。
      ...((baidu || native) && rangeStart > 0 && pushStreamCache.get(pathWithQuery)?.total
        ? { headTimeoutMs: native ? 10000 : 16000, bodyTimeoutMs: native ? 8000 : 16000, retryDelayMs: 200 }
        : native ? { bodyTimeoutMs: 8000 } : {}),
      srcHeaders: { range: req.headers.range, 'user-agent': req.headers['user-agent'],
        ...(baidu && native ? {'x-tvbox-baidu-range':'1'} : {}) },
      tag: reqTag,
      srcUrl: targetUrl, audioTrack
    });
  }
  const upstreamTimeout = UPSTREAM_TIMEOUT;
  streamDebug(`${reqTag} start range=${req.headers.range || '-'} to=${upstreamTimeout} host=${parsedUrl.hostname}`);

  const makeAttempt = () => require('../../lib/transport').request(targetUrl, {
    method: 'GET',
    agent: upstreamAgents[parsedUrl.protocol.replace(':', '')],
    timeout: upstreamTimeout,
    headers: { ...headers, host: parsedUrl.host }
  }, (proxyRes) => {
    streamDebug(`${reqTag} response ${proxyRes.statusCode} ct=${proxyRes.headers['content-type'] || ''} cl=${proxyRes.headers['content-length'] || '-'} cr=${(proxyRes.headers['content-range'] || '-').slice(0, 40)}`);
    if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
      proxyRes.resume();   // 丢弃重定向响应体，释放 socket 可复用
      if (redirectDepth >= 5) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          res.end('Proxy Error: redirect loop');
        }
        return;
      }
      let redirectUrl;
      try {
        redirectUrl = new URL(proxyRes.headers.location, targetUrl).href;
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          res.end('Proxy Error: invalid redirect location');
        }
        return;
      }
      return handleStreamProxy(req, res, redirectUrl, customHeadersStr, redirectDepth + 1, cacheKey);
    }

    const contentType = proxyRes.headers['content-type'] || '';
    // 大小写不敏感：application/x-mpegURL、application/vnd.apple.mpegurl 等变体都要命中
    const isM3u8 = contentType.toLowerCase().includes('mpegurl') || parsedUrl.pathname.toLowerCase().endsWith('.m3u8');

    if (isM3u8) {
      const chunks = [];
      let size = 0;
      let overLimit = false;
      proxyRes.on('data', c => {
        if (overLimit) return;
        size += c.length;
        if (size > 2 * 1024 * 1024) {   // 病态响应保护：正常 playlist 都是 KB 级
          overLimit = true;
          chunks.length = 0;
          proxyRes.destroy();
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Proxy Error: m3u8 response exceeds 2MB limit');
          }
          return;
        }
        chunks.push(c);
      });
      proxyRes.on('end', () => {
        if (overLimit) return;
        const body = Buffer.concat(chunks).toString('utf-8');
        const baseUrl = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
        const rewritten = body.split('\n').map(line => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) {
            if (trimmed.startsWith('#') && (trimmed.includes('URI="') || trimmed.includes("URI='"))) {
              return trimmed.replace(/URI=["']([^"']+)["']/g, (_match, uri) => {
                const absUri = new URL(uri, baseUrl).href;
                const proxied = `/api/stream?url=${encodeURIComponent(absUri)}&headers=${encodeURIComponent(customHeadersStr || '{}')}`;
                return `URI="${proxied}"`;
              });
            }
            return line;
          }
          const absSegmentUrl = new URL(trimmed, baseUrl).href;
          return `/api/stream?url=${encodeURIComponent(absSegmentUrl)}&headers=${encodeURIComponent(customHeadersStr || '{}')}`;
        }).join('\n');
        res.writeHead(proxyRes.statusCode, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache'
        });
        res.end(rewritten);
      });
      return;
    }

    let contentTypeHeader = proxyRes.headers['content-type'] || '';
    if (!contentTypeHeader || contentTypeHeader === 'application/octet-stream' || contentTypeHeader === 'binary/octet-stream') {
      if (parsedUrl.pathname.endsWith('.mp4') || targetUrl.includes('.mp4')) contentTypeHeader = 'video/mp4';
      else if (parsedUrl.pathname.endsWith('.mkv') || targetUrl.includes('.mkv')) contentTypeHeader = 'video/x-matroska';
    }

    const resHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
    };
    if (contentTypeHeader) resHeaders['Content-Type'] = contentTypeHeader;
    if (proxyRes.headers.etag) resHeaders.ETag = proxyRes.headers.etag;
    if (proxyRes.headers['last-modified']) resHeaders['Last-Modified'] = proxyRes.headers['last-modified'];
    if (proxyRes.headers['content-length']) resHeaders['Content-Length'] = proxyRes.headers['content-length'];
    if (proxyRes.headers['content-range']) resHeaders['Content-Range'] = proxyRes.headers['content-range'];
    if (proxyRes.headers['accept-ranges']) resHeaders['Accept-Ranges'] = proxyRes.headers['accept-ranges'];
    // 206 必须带 Content-Length：上游 chunked 流没有时从 Content-Range 计算
    if (proxyRes.statusCode === 206 && resHeaders['Content-Range'] && !resHeaders['Content-Length']) {
      const m = resHeaders['Content-Range'].match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
      if (m) resHeaders['Content-Length'] = String(Number(m[2]) - Number(m[1]) + 1);
    }
    if (proxyRes.statusCode === 206 && !resHeaders['Content-Length'] && resHeaders['Content-Range']) {
      // 无法计算时退化为 200（Chrome 对无 CL 的 206 会中止）
      delete resHeaders['Content-Range'];
      proxyRes.statusCode = 200;
    }

    const media = proxyRes.statusCode === 200 || proxyRes.statusCode === 206;
    const crStart = /bytes\s+(\d+)-/i.exec(proxyRes.headers['content-range'] || '');
    let offset = proxyRes.statusCode === 206 ? (crStart ? Number(crStart[1]) : Math.max(0, rangeStart)) : 0;
    const header = media && !offset ? createAudioHeader(audioTrack) : null;
    proxyRes.on('data', chunk => {
      runtime.streamBytes += chunk.length;
      if (media) subtitleTapFor(cacheKey)?.feed(offset, chunk);
      offset += chunk.length;
    });
    proxyRes.on('error', () => { if (!res.destroyed) res.destroy(); });
    res.writeHead(proxyRes.statusCode, resHeaders);
    if (header) {
      // 使用同一条 pipe 链保序并传递背压，避免首部还在排队时后续数据先发。
      const selected = new Transform({
        transform(chunk, _encoding, cb) { cb(null, header.write(chunk)); },
        flush(cb) { cb(null, header.finish()); }
      });
      selected.on('error', () => res.destroy());
      proxyRes.pipe(selected).pipe(res);
      return;
    }
    proxyRes.pipe(res);
  });

  const proxyReq=makeAttempt();
  proxyReq.on('error', err=>{
    streamDebug(reqTag+' upstream error: '+err.message);
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { 'Content-Type':'text/plain','Access-Control-Allow-Origin':'*' });
    res.end('Proxy Error: '+err.message);
  });
  proxyReq.on('timeout',()=>proxyReq.destroy(Error('upstream timeout')));

  const cleanup = () => { if (!proxyReq.destroyed) proxyReq.destroy(); streamDebug(`${reqTag} client-close`); };
  res.on('close', () => { if (!res.writableEnded) cleanup(); });
  req.on('error', cleanup);
  res.on('error', cleanup);

  proxyReq.end();
}

// ===================== 外部 URL 抓取 =====================
function handleFetchUrl(req, res, targetUrl, redirectDepth = 0) {
  try {
    const parsedUrl = new URL(targetUrl);
    const clientLib = parsedUrl.protocol === 'https:' ? https : http;
    const fetchReq = clientLib.get(targetUrl, {
      agent: upstreamAgents[parsedUrl.protocol.replace(':', '')],
      timeout: UPSTREAM_TIMEOUT,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      }
    }, (fetchRes) => {
      if ([301, 302, 303, 307, 308].includes(fetchRes.statusCode) && fetchRes.headers.location) {
        fetchRes.resume();   // 丢弃重定向响应体，释放 socket 可复用
        // 重定向上限：与流代理一致（防重定向环递归）
        if (redirectDepth >= 5) {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ error: 'Too many redirects' }));
          }
          return;
        }
        const redirectUrl = new URL(fetchRes.headers.location, targetUrl).href;
        return handleFetchUrl(req, res, redirectUrl, redirectDepth + 1);
      }
      res.writeHead(fetchRes.statusCode, {
        'Content-Type': fetchRes.headers['content-type'] || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS'
      });
      fetchRes.pipe(res);
    });
    fetchReq.on('error', (err) => {
      // 重定向递归后 res 已被内层接管：不能再 writeHead（ERR_HTTP_HEADERS_SENT）
      if (res.headersSent) { try { res.destroy(); } catch (e) {} return; }
      res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: 'Failed to fetch external URL', message: err.message }));
    });
    fetchReq.on('timeout', () => {
      fetchReq.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: 'Upstream timeout' }));
      }
    });
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'Invalid URL', message: err.message }));
  }
}

module.exports = { handleStreamProxy, handleFetchUrl };
