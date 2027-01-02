const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

module.exports = function responseCache(BACKEND_URL, root) {
  const RESP_CACHE_MAX_BYTES = 2 * 1024 * 1024;

  function respCacheDir() { return path.join(root(), 'resp_cache'); }

  function cacheKey(method, urlPathWithQuery, body) {
    return crypto.createHash('sha1')
      .update(`${method} ${urlPathWithQuery}\n${body || ''}`)
      .digest('hex');
  }

  function readRespCache(key) {
    try {
      // 新格式：<key>.bin（原始字节）+ <key>.meta.json（时间/类型）。
      // 只急读极小的 meta；.bin（可达 2MB）惰性加载——正常路径（后端健康）
      // 下 buf 根本不会被用到，原来每次请求都同步双读纯浪费
      const dir = respCacheDir();
      const meta = JSON.parse(fs.readFileSync(path.join(dir, key + '.meta.json'), 'utf8'));
      if (!meta) return null;
      return { t: meta.t, ct: meta.ct, buf: null, _bin: path.join(dir, key + '.bin') };
    } catch (e) {
      try {
        // 旧格式（base64 JSON）兼容读取，命中后自然被新写覆盖
        const o = JSON.parse(fs.readFileSync(path.join(respCacheDir(), key + '.json'), 'utf8'));
        if (!o || !o.b64) return null;
        return { t: o.t, ct: o.ct, buf: Buffer.from(o.b64, 'base64') };
      } catch (e2) { return null; }
    }
  }
  // 惰性取 .bin：仅在 stale 兜底分支真正需要时读取
  function respCacheBuf(cached) {
    if (!cached) return null;
    if (cached.buf || !cached._bin) return cached.buf;
    try { cached.buf = fs.readFileSync(cached._bin); } catch (e) { return null; }
    return cached.buf;
  }

  // 200 也可能是上游失败体：详情无选集/仅元数据、显式 error，或空列表超时提示。
  // 这类响应若进缓存，后端启动或抖动时会被当成有效结果反复端给播放器。
  function isCacheablePayload(backendPath, buf) {
    let data;
    try { data = JSON.parse(buf.toString('utf8')); } catch { return false; }
    if (!data || typeof data !== 'object' || data.error) return false;
    const detail = /\/detail$/.test(backendPath);
    if (Array.isArray(data.list)) {
      if (detail) {
        if (!data.list.length) return false;
        if (!data.list.some(item => typeof item?.vod_play_url === 'string' && item.vod_play_url.trim())) return false;
      } else if (!data.list.length) {
        const notice = data.msg || data.message;
        if (typeof notice === 'string' && /timeout|超时|abort|network|失败|错误|不可用|无效|失效|过期|error|failed/i.test(notice)) return false;
      }
    } else if (detail) {
      const notice = data.msg || data.message;
      if (typeof notice === 'string' && /timeout|超时|abort|network|失败|错误|不可用|无效|失效|过期|error|failed/i.test(notice)) return false;
    }
    return true;
  }

  function writeRespCache(key, ct, buf) {
    try {
      if (!buf || buf.length === 0 || buf.length > RESP_CACHE_MAX_BYTES) return;
      fs.mkdirSync(respCacheDir(), { recursive: true });
      // 异步落盘：缓存写不在请求关键路径上，失败静默（本就有读兜底）
      const metaFile = path.join(respCacheDir(), key + '.meta.json');
      const binFile = path.join(respCacheDir(), key + '.bin');
      const oldJson = path.join(respCacheDir(), key + '.json');
      fs.promises.writeFile(binFile, buf).then(() =>
        fs.promises.writeFile(metaFile, JSON.stringify({ t: Date.now(), ct }))
      ).then(() => {
        fs.promises.unlink(oldJson).catch(() => {});   // 清掉可能的旧格式文件
      }).catch(() => {});
    } catch (e) { /* 缓存失败不影响主流程 */ }
  }

  async function pruneRespCache() {
    // 全异步：缓存目录可达 3000 条 × 2 文件，同步版在启动/每小时清扫时是
    // 数千次同步 syscall（主进程可见卡顿，且恰好压在播放流量上）
    try {
      const dir = respCacheDir();
      let entries;
      try { entries = await fs.promises.readdir(dir); } catch (e) { return; }
      const all = entries.filter(f => f.endsWith('.json') || f.endsWith('.bin'));
      const cutoff = Date.now() - 7 * 86400e3;
      for (const f of all) {
        try {
          const p = path.join(dir, f);
          const st = await fs.promises.stat(p);
          if (st.mtimeMs < cutoff) await fs.promises.unlink(p);
        } catch (e) {}
      }
      // 同名孤儿清理：.bin 与 .meta.json 必须成对
      const bins = new Set(all.filter(f => f.endsWith('.bin')));
      const metas = all.filter(f => f.endsWith('.meta.json'));
      for (const j of metas) {
        const k = j.replace(/\.meta\.json$/, '');
        if (!bins.has(k + '.bin')) { try { await fs.promises.unlink(path.join(dir, j)); } catch (e) {} }
        bins.delete(k + '.bin');
      }
      for (const orphan of bins) { try { await fs.promises.unlink(path.join(dir, orphan)); } catch (e) {} }
      if (metas.length > 3000) {
        const withM = [];
        for (const f of metas) {
          try { const st = await fs.promises.stat(path.join(dir, f)); withM.push({ f, m: st.mtimeMs }); } catch (e) { withM.push({ f, m: 0 }); }
        }
        withM.sort((a, b) => a.m - b.m);
        for (let i = 0; i < withM.length - 3000; i++) {
          const base = withM[i].f.replace(/\.meta\.json$/, '');
          try { await fs.promises.unlink(path.join(dir, base + '.meta.json')); } catch (e) {}
          try { await fs.promises.unlink(path.join(dir, base + '.bin')); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  function isCacheableBackendPath(pathname) {
    if (pathname === '/api/config') return true;
    // search 不进磁盘缓存：搜索结果时效性强，且引擎故障时会端出陈旧结果
    // （home/category/detail 保留秒开缓存与 stale 兜底）
    return /^\/(?:api\/)?spider\/[^/]+(?:\/\d+)?\/(home|category|detail)$/.test(pathname);
  }

  /** 限制缓存副本，不限制成功响应的长度。收到上游头之前才允许回退。 */
  function cachedForward(req, res, backendPath) {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const json = 'application/json; charset=utf-8';
    const send = (code, type, state, buf) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(code, { 'Content-Type': type || json, 'Access-Control-Allow-Origin': '*', 'X-Cache': state });
      res.end(buf);
    };
    const proceed = body => {
      if (res.destroyed) return;
      const key = cacheKey(req.method, backendPath + qs, body);
      const headers = { ...req.headers, 'accept-encoding': 'identity' };
      if (body) {
        delete headers['transfer-encoding'];
        headers['content-length'] = String(body.length);
      }
      const fallback = state => {
        const cached = readRespCache(key);
        const bytes = respCacheBuf(cached);
        if (!bytes || !bytes.length) return false;
        if (!isCacheablePayload(backendPath, bytes)) return false;
        send(200, cached.ct, state, bytes);
        return true;
      };
      let response;
      const up = require('../lib/transport').request(BACKEND_URL + backendPath + qs, { method: req.method, headers }, stream => {
        response = stream;
        stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
        if (res.destroyed) return stream.destroy();
        const code = stream.statusCode || 502;
        if (code >= 500 && fallback('stale-5xx')) return stream.destroy();
        const ct = stream.headers['content-type'] || json;
        const out = { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*', 'X-Cache': 'fresh' };
        for (const k of ['content-encoding', 'content-length']) if (stream.headers[k]) out[k] = stream.headers[k];
        res.writeHead(code, out);
        let chunks = code === 200 && !out['content-encoding'] ? [] : null;
        let size = 0;
        stream.on('data', part => {
          if (!chunks) return;
          size += part.length;
          if (size > RESP_CACHE_MAX_BYTES) chunks = null;
          else chunks.push(part);
        });
        stream.on('end', () => {
          if (!chunks || !size || !stream.complete) return;
          const buf = Buffer.concat(chunks, size);
          if (!isCacheablePayload(backendPath, buf)) return;
          writeRespCache(key, ct, buf);
        });
        stream.pipe(res);
      });
      up.setTimeout(60000, () => up.destroy(new Error('backend timeout')));
      up.on('error', () => {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) return res.destroy();
        if (!fallback('stale')) send(502, json, 'miss', JSON.stringify({ error: 'Backend unreachable', message: '引擎启动中，且暂无本地缓存' }));
      });
      res.on('close', () => {
        if (!res.writableEnded) { response?.destroy(); up.destroy(); }
      });
      up.end(body);
    };
    if (req.method !== 'POST') return proceed(null);
    const parts = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size <= RESP_CACHE_MAX_BYTES) parts.push(c);
      else send(413, json, 'skip', JSON.stringify({error: '请求体超过 2 MiB'}));
    });
    req.on('end', () => { if (size <= RESP_CACHE_MAX_BYTES) proceed(Buffer.concat(parts)); });
    req.on('error', () => res.destroy());
  }

  return { cachedForward, pruneRespCache, isCacheableBackendPath, isCacheablePayload };
};
