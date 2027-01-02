const http = require('http');
const https = require('https');
const { Transform } = require('stream');
const { audioSelection, createAudioHeader } = require('./audio-header');
const { rawBackendStream } = require('./backend-stream');
const { handleContinuousStream } = require('./continuous');
const { serveDirectCacheRange, pushStreamCache } = require('./stream-cache');
const { subtitleTapFor } = require('./taps');
const { BACKEND_URL, isBackendProxyStreamUrl, streamDebug, runtime } = require('./runtime');
const { requestStream } = require('./outbound');
const { accelerateTail } = require('./hls-tail');
const { servePrepared } = require('./episode-cache');
const { mediaUrl, hlsHeaders } = require('./hls-routing');
const { randomUUID } = require('node:crypto');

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
function handleStreamProxy(req, res, targetUrl, customHeadersStr, redirectDepth = 0, cacheKey = null, group) {
  cacheKey = cacheKey || targetUrl;
  const params = new URL(req.url, 'http://localhost').searchParams;
  const preload = params.get('preread') === '1';
  const warm = params.get('warm');
  const kind = params.get('hls');
  if (kind === 'playlist' || kind === 'asset') {
    try {
      if (!mediaUrl(targetUrl)) throw Error('Invalid media');
      customHeadersStr = hlsHeaders(customHeadersStr, targetUrl);
    } catch {
      res.writeHead(400);
      return res.end();
    }
  }
  if (warm && !preload && !redirectDepth && servePrepared(req, res, params, targetUrl, customHeadersStr)) return;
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
  if (!preload && !kind && rangeStart > 0 && !isBackendProxyStreamUrl(targetUrl)) {
    const hit = serveDirectCacheRange(res, cacheKey, rangeStart, rangeMatch[2] ? Number(rangeMatch[2]) + 1 : null);
    if (hit) return;
  }

  const parsedUrl = new URL(targetUrl);
  const audioTrack = audioSelection(req);
  const reqTag = 'st-' + Math.random().toString(36).slice(2, 8);
  // 后端推流地址（任意蜘蛛 /spider/<x>/proxy/，如 muou 网盘原画多线程代理）：
  // 响应头含中文文件名会被 Node HTTP 解析器拒收（实测 muou 站夸克原画
  // 100% 复现 Invalid header value char → 502 → 播放器跳极速线）。
  // 改走原始 socket 转发（头清洗 + 206 补 CL + 超时重试）。
  if (kind !== 'playlist' && kind !== 'asset' && isBackendProxyStreamUrl(targetUrl)) {
    streamDebug(`${reqTag} start raw-backend-stream range=${req.headers.range || '-'} host=${parsedUrl.hostname}`);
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
      preview: preload || (native && params.get('preview')==='1'),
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
  if (kind === 'playlist' && !headers.range && !headers['accept-encoding']) {
    headers['accept-encoding'] = 'gzip, deflate, br';
  }
  group ||= '@' + (params.get('net') || randomUUID()).slice(0,64);
  const controller = new AbortController();
  const cleanup = () => controller.abort();
  res.once('close', cleanup);
  req.once('error', cleanup);
  res.once('error', cleanup);
  const release = () => {
    res.off('close', cleanup);
    req.off('error', cleanup);
    res.off('error', cleanup);
  };
  requestStream(parsedUrl, {
    method: 'GET', signal: controller.signal,
    agent: preload ? false : upstreamAgents[parsedUrl.protocol.replace(':', '')],
    timeout: preload ? 10000 : UPSTREAM_TIMEOUT,
    headers: { ...headers, host: parsedUrl.host }
  }, { group, kind, tag:reqTag, preload }).then(({ response:proxyRes, body, readRange }) => {
    if (res.destroyed || controller.signal.aborted) return proxyRes.destroy();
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
        if (kind === 'playlist' || kind === 'asset') customHeadersStr = hlsHeaders(customHeadersStr, targetUrl, redirectUrl);
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          res.end('Proxy Error: invalid redirect location');
        }
        return;
      }
      release();
      return handleStreamProxy(req, res, redirectUrl, customHeadersStr, redirectDepth + 1, cacheKey, group);
    }

    if (body !== undefined) {
      // 同一清单的分片通常属于同一个源，避免为每行重复解析和编码长请求头。
      const scoped = new Map();
      const nativeHls = params.get('nativeHls') === '1';
      const proxied = (uri, playlist) => {
        const dest = new URL(uri, parsedUrl);
        if (!/^https?:$/.test(dest.protocol)) return uri;
        // 原生会话持有请求头和选路信息，长清单不能为每个分片重复拷贝这些字段。
        const target = '/api/stream?url=' + encodeURIComponent(dest.href);
        const type = playlist ? 'playlist' : 'asset';
        if (nativeHls) return target + '&hls=' + type;
        if (!scoped.has(dest.origin)) {
          scoped.set(dest.origin, encodeURIComponent(hlsHeaders(customHeadersStr, parsedUrl, dest)));
        }
        return target +
          '&headers=' + scoped.get(dest.origin) +
          '&hls=' + type + '&net=' + encodeURIComponent(group.slice(1)) +
          (warm ? '&warm=' + encodeURIComponent(warm) : '');
      };
      let variant = false;
      const rewritten = body.split('\n').map(line => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          if (trimmed.startsWith('#EXT-X-STREAM-INF:')) variant = true;
          const nested = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(trimmed);
          // EXT-X-KEY/MAP/PART/PRELOAD-HINT 等标签的 URI 都改写走网关，
          // 含少数源站写成无引号 URI=地址 的不规范形式。
          return line.replace(/URI=(?:"([^"]+)"|'([^']+)'|([^,\s]+))/g,
            (_, dq, sq, bare) => 'URI="' + proxied(dq || sq || bare, nested) + '"');
        }
        const next = proxied(trimmed,variant);
        variant = false;
        return next;
      }).join('\n');
      res.writeHead(proxyRes.statusCode, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache'
      });
      return res.end(rewritten);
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
    // 只有内置悦悦清单能报告站点验证，普通 CDN 403 仍按网络错误处理。
    if (proxyRes.statusCode === 403 && parsedUrl.origin === BACKEND_URL &&
        /^\/spider\/wexYueYue\/(?:\d+\/)?proxy\/yueyue\/m3u8$/.test(parsedUrl.pathname) &&
        proxyRes.headers['x-tvbox-playback-error'] === 'YUEYUE_VERIFICATION_REQUIRED') {
      resHeaders['X-TVBox-Playback-Error'] = 'YUEYUE_VERIFICATION_REQUIRED';
      resHeaders['Cache-Control'] = 'no-store';
    }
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
    const stream = !header && kind === 'asset' && !headers.range && req.headers['x-tvbox-vod-duration']
      ? accelerateTail(proxyRes, {duration:Number(req.headers['x-tvbox-vod-duration']), group,
        signal:controller.signal, readRange}) : proxyRes;
    stream.on('data', chunk => {
      runtime.streamBytes += chunk.length;
      if (!preload && media) subtitleTapFor(cacheKey)?.feed(offset, chunk);
      offset += chunk.length;
    });
    stream.on('error', () => { if (!res.destroyed) res.destroy(); });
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
    stream.pipe(res);
  }).catch(err => {
    if (res.destroyed || controller.signal.aborted) return;
    streamDebug(reqTag+' upstream error: '+err.message);
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { 'Content-Type':'text/plain','Access-Control-Allow-Origin':'*' });
    res.end('Proxy Error: '+err.message);
  });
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
