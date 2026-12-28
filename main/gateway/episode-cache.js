'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const transport = require('../../lib/transport');
const { isBackendProxyStreamUrl, streamURL } = require('./runtime');
const { pushStreamCache } = require('./stream-cache');
const { readJsonBody, json } = require('./http');
const { prepareHls } = require('./episode-hls');
const { episodeOffset } = require('./episode-index');
const { mediaUrl, hlsHeaders } = require('./hls-routing');

const MiB = 1024 * 1024;
const prepared = new Map();
let pending;

function forget(id) {
  clearTimeout(prepared.get(id)?.timer);
  prepared.delete(id);
}

function stopAll() {
  pending?.abort();
  for (const id of prepared.keys()) forget(id);
}

function usage() {
  let bytes = 0;
  for (const item of prepared.values()) bytes += item.bytes;
  return { bytes, count: prepared.size, active: !!pending };
}

// 整个下一集任务共用一只限速时钟。按块等待、向上游传递背压，不能让每个小分片
// 都重新获得突发额度。暂停、定位或缓冲不足时连同等待中的定时器一起取消。
async function pace(job, bytes) {
  const now = performance.now();
  job.readAt = Math.max(now - 50, job.readAt) + bytes * 1000 / job.rate;
  const wait = job.readAt - now;
  if (wait >= 10) await delay(wait, null, { signal: job.signal });
}

// 刷新清单时须取得新的分片引用。媒体本身只有在地址、请求头、区间相同且
// 片源确认强 ETag 未变时才沿用旧字节，不能直接延长本机计时器。
function revalidate(job, url, headers, kind, range) {
  const prior = job.previous;
  if (!prior || kind === 'playlist' || (!kind && (range[0] !== 0 || prior.bytes > job.left))) return;
  return prior.resources.find(item => item.url === url && item.headers === headers && item.kind === kind &&
    /^"[^"\r\n]*"$/.test(item.etag || '') && item.buf.length <= job.left &&
    item.start === (range?.[0] || 0) && (!kind || (range
      ? item.buf.length === range[1] - range[0] + 1
      : item.buf.length === item.total)));
}

// 使用与前台相同的跳转、清单改写、请求头和网盘代理。一次只开一个有界请求。
async function read(job, url, kind, range) {
  const { signal, id } = job;
  signal.throwIfAborted();
  const limit = Math.min(job.left, kind === 'playlist' ? 2 * MiB : Infinity);
  if (!limit || !mediaUrl(url) || ++job.requests > 10) throw Error('preload limit');
  if (range && (!range.every(Number.isSafeInteger) || range[0] < 0 ||
      range[1] < range[0] || range[1] - range[0] + 1 > limit)) throw Error('invalid range');
  const headers = kind ? hlsHeaders(job.headers, job.root, url) : job.headers;
  const prior = revalidate(job, url, headers, kind, range);
  const outgoing = prior ? JSON.stringify({ ...JSON.parse(headers), 'If-None-Match':prior.etag }) : headers;
  const target = streamURL(url, outgoing) + '&preread=1&warm=' + id + (kind ? '&hls=' + kind : '') +
    (job.nativeHls ? '&nativeHls=1' : '');
  const response = await new Promise((resolve, reject) => {
    const req = transport.get(target, { signal, headers: range ? { range: 'bytes=' + range.join('-') } : {} }, resolve);
    req.once('error', reject);
  });
  const { statusCode: code, headers: h } = response;
  try {
    if (code === 304 && prior && (!h.etag || h.etag === prior.etag)) {
      job.left -= prior.buf.length;
      return prior;
    }
    const type = h['content-type'] || 'application/octet-stream';
    if (![200, 206].includes(code) || /text\/html|application\/json/i.test(type)) throw Error('not media');
    const playlist = /mpegurl/i.test(type);
    let total, start = 0, expected = Number(h['content-length']);
    if (code === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(h['content-range'] || '');
      if (!range || !m || +m[1] !== range[0] || +m[2] < range[0] || +m[2] > range[1] ||
          !Number.isSafeInteger(+m[3]) || +m[2] >= +m[3]) throw Error('range mismatch');
      start = +m[1];
      total = +m[3];
      expected = +m[2] - start + 1;
    } else if (range && !playlist) {
      // 不支持 Range 的小文件只接收已知长度的整份媒体，不能把大文件当作预读。
      if (kind || range[0] || !Number.isSafeInteger(expected) || !/^(?:video|audio)\//i.test(type)) throw Error('no range');
    }
    if (expected > limit || (kind === 'asset' && range && expected !== range[1] - range[0] + 1)) throw Error('over budget');
    const parts = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw Error('over budget');
      if (job.rate) await pace(job, chunk.length);
      parts.push(chunk);
    }
    if (!size || !response.complete || (Number.isFinite(expected) && size !== expected)) throw Error('incomplete');
    job.left -= size;
    return { url, headers, kind: playlist ? 'playlist' : kind, buf: Buffer.concat(parts, size),
      start, total: total || size, type, etag: h.etag, modified: h['last-modified'], ranged: code === 206 };
  } finally { response.destroy(); }
}

async function prepareFile(job, head, seconds) {
  if (job.previous?.resources[0] === head) return job.previous.resources;
  const { url, total } = head;
  const parts = [head];
  async function more(start, length) {
    const size = Math.min(total - start, length, job.left);
    if (!Number.isSafeInteger(start) || start < head.buf.length || !(size > 0)) return;
    const item = await read(job, url, '', [start, start + size - 1]);
    if (item.total !== total || item.etag !== head.etag || item.modified !== head.modified) throw Error('changed');
    parts.push(item);
    return item.buf;
  }
  if (head.buf.length < total) {
    if (total <= head.buf.length + job.left) {
      await more(head.buf.length, job.left);
    } else {
      const offset = await episodeOffset(head.buf, total, seconds, more);
      if (offset >= head.buf.length && offset < total) {
        // 给交错音频和播放器的向前对齐留一点余量。
        await more(Math.max(head.buf.length, offset - 128 * 1024), job.left);
      } else if (job.left) await more(head.buf.length, job.left);
    }
  }
  const adjacent = parts.find(p => p.start === head.buf.length);
  if (adjacent) {
    head.buf = Buffer.concat([head.buf, adjacent.buf]);
    parts.splice(parts.indexOf(adjacent), 1);
  }
  return parts;
}

// 原画代理已在 rawBackendStream 中按真实路径缓存。把预读确认过的字节
// 物化为一段完整的合并 run：两段预读各自落缓存时，某段可能因客户端
// 收满断开等竞态没留在缓存里（切集跨段请求就会回源重读），而 head.buf
// 是本次预读刚从同一地址、同一总长读回并校验过的字节，可以直接补齐。
// 已有 done run 与 head 重叠部分必须逐字节一致，版本对不上就不动缓存。
function finishPan(url, head) {
  const u = new URL(url);
  const entry = pushStreamCache.get(u.pathname + u.search);
  if (!entry || entry.total !== head.total) return 0;
  if ((entry.etag && head.etag && entry.etag !== head.etag) ||
      (entry.modified && head.modified && entry.modified !== head.modified)) return 0;
  const overlapping = entry.runs.filter(r => r.done && r.start < head.buf.length && r.start + r.filled > 0);
  for (const run of overlapping) {
    const from = Math.max(0, run.start);
    const to = Math.min(head.buf.length, run.start + run.filled);
    if (!run.buf.subarray(from - run.start, to - run.start).equals(head.buf.subarray(from, to))) return 0;
  }
  // 只替换被 head 完全覆盖的 run；延伸到 head 之外的已缓存段保留。
  const replaced = overlapping.filter(r => r.start + r.filled <= head.buf.length);
  entry.bytes += head.buf.length - replaced.reduce((n, r) => n + r.filled, 0);
  entry.runs = entry.runs.filter(r => !replaced.includes(r));
  entry.runs.unshift({ start: 0, filled: head.buf.length, bound: head.buf.length, parts: [], done: true, buf: head.buf });
  entry.at = Date.now();
  return head.buf.length;
}

async function prepare(job, input) {
  const { url } = input;
  const seconds = Number.isFinite(input.position) && input.position > 0 ? input.position : 0;
  const prior = prepared.get(input.previous);
  if (prior && prior.headers === job.headers && prior.resources[0]?.url === url &&
      prior.position === seconds && prior.hls === !!input.hls) job.previous = prior;
  const first = input.hls ? null : await read(job, url, '', [0, Math.min(job.left, 2 * MiB) - 1]);
  const hls = !!input.hls || first.kind === 'playlist';
  const resources = hls
    ? await prepareHls(url, seconds, (target, kind, range) => read(job, target, kind, range), first, input.nativeHls === true)
    : await prepareFile(job, first, seconds);
  job.signal.throwIfAborted();
  if (!resources.length) return { bytes: 0 };
  if (!hls && isBackendProxyStreamUrl(url) && first.ranged) {
    const bytes = finishPan(url, first);
    return { bytes: bytes ? resources.reduce((n, r) => n + r.buf.length, 0) : 0, total: first.total };
  }
  const bytes = resources.reduce((n, part) => n + part.buf.length, 0);
  // 早期预读的静态点播数据可保留到解析地址失效，最多半小时。
  // 含查询参数的 HLS 清单可能引用更短命的签名分片，继续使用原有的短窗口。
  const dynamic = input.early === true && hls && resources.some(r => r.url.includes('?') ||
    (r.kind === 'playlist' && r.buf.includes('%3F')));
  const retention = input.early === true && !dynamic ? 30 * 60000 : hls ? 180000 : 300000;
  const ttl = Math.min(retention, Math.max(0, Number(input.ttl) || 300000));
  const timer = setTimeout(() => forget(job.id), ttl);
  timer.unref();
  prepared.set(job.id, { resources, headers: job.headers, bytes, timer, hls, nativeHls: job.nativeHls, position: seconds });
  // 新版本已备好，播放器尚未收到确认前，旧版本仍允许手动切集。
  while (prepared.size > 4) forget([...prepared.keys()].find(key => key !== input.previous));
  return { bytes, warm: job.id, hls, ttl };
}

// 长暂停后内存条目可能已被淘汰。只读本地缓存，不接触上游，也不延长有效期。
function hasPrepared(input) {
  if (!Number.isSafeInteger(input.bytes) || input.bytes <= 0) return false;
  if (input.warm) {
    const entry = prepared.get(input.warm);
    return !!entry && entry.resources[0]?.url === input.url && entry.bytes === input.bytes &&
      entry.headers === JSON.stringify(input.headers || {});
  }
  if (!isBackendProxyStreamUrl(input.url)) return false;
  const url = new URL(input.url);
  const entry = pushStreamCache.get(url.pathname + url.search);
  if (!entry || Date.now() - entry.at >= 30 * 60000) return false;
  const ready = entry.runs.filter(run => run.done);
  return ready.some(run => !run.start && run.filled >= Math.min(input.bytes, 2 * MiB)) &&
    ready.reduce((sum, run) => sum + run.filled, 0) >= input.bytes;
}

function handleNextEpisode(req, res) {
  readJsonBody(req, res, async input => {
    if (res.destroyed) return;
    if (typeof input.url !== 'string' || !mediaUrl(input.url)) return json(res, 400, { error: '无效媒体地址' });
    if (input.checkOnly === true) return json(res, 200, { available: hasPrepared(input) });
    if (pending) return json(res, 200, { bytes: 0 });
    const controller = pending = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    const timer = setTimeout(cancel, 40000);
    try {
      const job = { id: randomUUID(), root: input.url, signal: controller.signal, requests: 0,
        rate: input.bytesPerSecond > 0 ? Math.max(65536, Math.min(MiB, Number(input.bytesPerSecond))) : 0,
        readAt: performance.now(),
        nativeHls: input.nativeHls === true,
        left: Math.max(2 * MiB, Math.min(8 * MiB, Math.floor(Number(input.capBytes)) || 8 * MiB)),
        headers: JSON.stringify(input.headers || {}) };
      json(res, 200, await prepare(job, input));
    } catch { json(res, 200, { bytes: 0 }); }
    finally {
      clearTimeout(timer);
      res.removeListener('close', cancel);
      if (pending === controller) pending = null;
    }
  });
}

// 缓存按本次预读标识、地址、请求头和媒体类型隔离。只有匹配的实际播放请求能取用。
function servePrepared(req, res, params, url, headers) {
  const id = params.get('warm');
  const job = prepared.get(id);
  if (!job || req.method !== 'GET' || params.has('audio_track')) return false;
  const kind = params.get('hls') || '';
  // 兼容内核需要带完整网关参数的清单，不能把省略了参数的原生清单交给它。
  if (kind === 'playlist' && job.nativeHls && params.get('nativeHls') !== '1') return false;
  const range = req.headers.range;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(range || '');
  if (range && !m) return false;
  const start = Number(m?.[1] || 0);
  const item = job.resources.find(r => r.url === url && r.kind === kind && r.headers === (headers || '{}') &&
    start >= r.start && start < r.start + r.buf.length);
  if (!item) return false;
  const end = m?.[2] ? Math.min(Number(m[2]), item.total - 1) : item.total - 1;
  if (end < start || !Number.isSafeInteger(end)) return false;
  const last = Math.min(end, item.start + item.buf.length - 1);
  if (last !== end && (kind || !params.has('stitch'))) return false;
  const body = item.buf.subarray(start - item.start, last - item.start + 1);
  res.writeHead(m ? 206 : 200, {
    'Content-Type': item.type, 'Content-Length': body.length, 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes', 'X-Tvbox-Cache': 'hit',
    ...(m && { 'Content-Range': 'bytes ' + start + '-' + last + '/' + item.total }),
    ...(item.etag && { ETag: item.etag }), ...(item.modified && { 'Last-Modified': item.modified })
  });
  res.end(body);
  return true;
}

// 仅由主进程在打开目标集时取得同一批次的资源。缓存过期或请求头改变不能跨会话复用。
function preparedHls(params) {
  const job = prepared.get(params.get('warm'));
  if (!job?.hls || job.headers !== (params.get('headers') || '{}') ||
      job.resources[0]?.kind !== 'playlist' || job.resources[0].url !== params.get('url')) return null;
  return job.resources;
}

module.exports = { handleNextEpisode, servePrepared, preparedHls, stopAll, usage, finishPan };
