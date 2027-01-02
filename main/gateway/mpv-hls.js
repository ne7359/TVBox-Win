'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const transport = require('../../lib/transport');
const { preparedHls } = require('./episode-cache');
const { streamURL } = require('./runtime');
const { mediaUrl, hlsHeaders } = require('./hls-routing');

function resourcePath(kind, url) {
  const ext = kind === 'playlist' ? 'm3u8' :
    /\.(ts|m4s|mp4|m4a|aac|mp3|ac3|ec3|vtt|key)$/i.exec(new URL(url).pathname)?.[1] || 'ts';
  return '/' + randomUUID() + '.' + ext;
}

function rewrite(text, address) {
  if (!/^#EXTM3U(?:\s|$)/.test(text.trimStart())) throw Error('Invalid playlist');
  return Buffer.from(text.split('\n').map(line => {
    const value = line.trim();
    if (!value) return '';
    if (!value.startsWith('#')) return address(value);
    return line.replace(/\bURI=(?:"([^"]+)"|'([^']+)'|([^,\s]+))/g,
      (_, dq, sq, bare) => 'URI="' + address(dq || sq || bare) + '"');
  }).join('\n'));
}

// libavformat 自行打开 HLS 的子清单和分片，不经过 mpv 的文件读回调。
// 公开 HLS 只给已缓存的资源分配会话路径，未命中的分片仍由 MPV 直连。
function bindResources(resources, base) {
  const paths = new Map();
  const sources = new Map();
  for (const item of resources) {
    const key = item.kind + ' ' + item.url;
    let path = sources.get(key);
    if (!path) {
      path = resourcePath(item.kind, item.url);
      sources.set(key, path);
      paths.set(path, []);
    }
    paths.get(path).push(item);
  }
  // 清单已经按重定向后的实际地址改写过。还原未缓存的网络地址，绝不把内部
  // 网关参数或地址交给 libmpv。不能安全还原的清单继续走原生直接打开流程。
  function address(uri) {
    if (!uri.startsWith('/api/stream?')) throw Error('Unsupported HLS reference');
    const p = new URLSearchParams(uri.slice('/api/stream?'.length));
    const dest = new URL(p.get('url'));
    if (!/^https?:$/.test(dest.protocol) || dest.username || dest.password || transport.socketPath(dest) ||
        /["\r\n]/.test(dest.href)) throw Error('Unsupported HLS address');
    const path = sources.get(p.get('hls') + ' ' + dest.href);
    return path ? base + path : dest.href;
  }
  for (const [path, items] of paths) {
    if (items[0].kind !== 'playlist') continue;
    const buf = rewrite(items[0].buf.toString('utf8'), address);
    paths.set(path, [{ buf, total: buf.length, start: 0, type: 'application/vnd.apple.mpegurl' }]);
  }
  return { paths, serve, url: base + sources.get('playlist ' + resources[0].url) };
}

function serve(req, res, items) {
  const header = req.headers.range;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(header || '');
  const start = Number(m?.[1] || 0);
  const total = items[0].total;
  const end = m?.[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  if ((header && !m) || !Number.isSafeInteger(start) || start > end) {
    return res.writeHead(416, { 'Content-Range': 'bytes */' + total }).end();
  }
  const item = items.find(r => r.start <= start && r.start + r.buf.length > end && r.total === total);
  // BYTERANGE 可能在一个大文件中连续引用许多片。只对已登记文件的未命中区间回原站。
  if (!item) return res.writeHead(307, { Location: items[0].url, 'Cache-Control': 'no-store' }).end();
  res.writeHead(m ? 206 : 200, {
    'Content-Type': item.type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    ...(m && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + total })
  });
  res.end(req.method === 'HEAD' ? undefined : item.buf.subarray(start - item.start, end + 1 - item.start));
}

async function openPreparedHls(params) {
  const resources = preparedHls(params);
  if (!resources) return null;
  const fields = JSON.parse(params.get('headers') || '{}');
  const origin = Object.entries(fields).find(([key]) => key.toLowerCase() === 'origin')?.[1];
  return openLoopback(base => bindResources(resources, base), origin);
}

// 必须经过网关的 HLS 从首播开始就走同一个会话。只登记根清单及其实际引用，
// 不接受来自本地 HTTP 客户端的目标地址、上游请求头或跳转指令。
function openGatewayHls(params, onVerification) {
  const root = params.get('url');
  if (!mediaUrl(root)) throw Error('Invalid media');
  const fields = hlsHeaders(params.get('headers'), root);
  const group = randomUUID();
  const warm = params.get('warm');
  return openLoopback(base => {
    const paths = new Map(), sources = new Map();
    let verificationReported = false;
    function register(url, kind) {
      if (!mediaUrl(url) || !['asset', 'playlist'].includes(kind)) throw Error('Invalid HLS reference');
      const key = kind + ' ' + url;
      let path = sources.get(key);
      if (!path) {
        if (paths.size >= 32768) throw Error('Playlist too large');
        path = resourcePath(kind, url);
        paths.set(path, { url, kind });
        sources.set(key, path);
      }
      return base + path;
    }
    function address(uri) {
      if (!uri.startsWith('/api/stream?')) throw Error('Unsupported HLS reference');
      const p = new URLSearchParams(uri.slice('/api/stream?'.length));
      return register(p.get('url'), p.get('hls'));
    }
    async function relay(req, res, { url, kind }) {
      const playlist = kind === 'playlist';
      const range = !playlist && req.headers.range;
      if (range && !/^bytes=\d+-\d*$/i.test(range)) return res.writeHead(416).end();
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const target = streamURL(url, hlsHeaders(fields, root, url)) + '&nativeHls=1&hls=' + kind + '&net=' + group +
        (warm ? '&warm=' + encodeURIComponent(warm) : '');
      const source = await new Promise((resolve, reject) => {
        const upstream = transport.get(target, { signal:controller.signal, headers:range ? { range } : {} }, resolve);
        upstream.once('error', reject);
      });
      if (res.destroyed) return source.destroy();
      const { statusCode: code, headers } = source;
      if (code !== 200 && code !== 206) {
        source.destroy();
        if (!verificationReported && code === 403 && headers['x-tvbox-playback-error'] === 'YUEYUE_VERIFICATION_REQUIRED') {
          verificationReported = true;
          onVerification?.();
        }
        return res.writeHead(code >= 400 && code <= 599 ? code : 502).end();
      }
      if (playlist || /mpegurl/i.test(headers['content-type'] || '')) {
        const chunks = [];
        let size = 0;
        for await (const chunk of source) {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) throw Error('Playlist too large');
          chunks.push(chunk);
        }
        if (!source.complete || res.destroyed) return res.destroy();
        const buf = rewrite(Buffer.concat(chunks).toString('utf8'), address);
        return serve(req, res, [{ buf, start:0, total:buf.length, type:'application/vnd.apple.mpegurl' }]);
      }
      const out = { 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer' };
      for (const name of ['content-type','content-length','content-range','accept-ranges']) {
        if (headers[name] != null) out[name] = headers[name];
      }
      res.writeHead(code, out);
      if (req.method === 'HEAD') { source.destroy(); return res.end(); }
      source.on('error', () => res.destroy());
      source.pipe(res);
    }
    return { paths, url:register(root, 'playlist'), serve:relay };
  });
}

async function openLoopback(bind, origin) {
  let host, bound, closed = false;
  const server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
    const items = bound?.paths.get(req.url);
    if (!items || req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] ||
        (req.method !== 'GET' && req.method !== 'HEAD')) return res.writeHead(404).end();
    Promise.resolve(bound.serve(req, res, items)).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  });
  server.maxConnections = 16;
  server.keepAliveTimeout = 4000;
  function close() {
    if (closed) return;
    closed = true;
    bound = null;
    server.close();
    server.closeAllConnections();
  }
  try {
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
    await once(server, 'listening');
    server.unref();
    server.on('error', close);
    host = '127.0.0.1:' + server.address().port;
    bound = bind('http://' + host);
    return { url: bound.url, close };
  } catch {
    close();
    return null;
  }
}

module.exports = { openPreparedHls, openGatewayHls };
