'use strict';

const net = require('net');
const {socketPath} = require('../../lib/transport');
const { BACKEND_URL, runtime, CONT_DEBUG, contDbg } = require('./runtime');
const { subtitleTapFor } = require('./taps');
const { createAudioHeader, swapHeader } = require('./audio-header');
const { createChunkDecoder } = require('./chunk-decoder');
const {
  pushStreamCache, streamCacheEntry, finalizeRun, evictStreamEntryBudget, evictStreamCacheGlobal
} = require('./stream-cache');

const MiB = 1024 * 1024;
const PROBE_SIZE = 2 * MiB;
const SEQUENTIAL_SIZE = 4 * MiB;
const RANGE_REWRITE_MIN = 64 * MiB;
const MAX_HEAD = 64 * 1024;

// Chromium 会用开区间或超长闭区间探测媒体。限制单段大小，不改变小范围精确读。
// 先稳定读完两个相邻小段才放大；拖动、慢段、取消或断流都会退回探测档。
function planRange(header, entry, player) {
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(header || ''));
  if (!m) return { header, start: null, streaming: false };
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : null;
  if (!Number.isSafeInteger(start) || (end != null && (!Number.isSafeInteger(end) || start > end))) {
    return { header, start: null, streaming: false };
  }
  // Chromium 临近片尾常会带上准确的文件末尾。不能在剩余长度跌到 64 MiB
  // 以下时突然改为一次读完整段。内部字幕、元数据与 FFmpeg 保留精确读取。
  const streaming = end == null || end - start + 1 > (player ? SEQUENTIAL_SIZE : RANGE_REWRITE_MIN);
  if (!streaming) return { header, start, end, streaming };
  const previous = entry?.sequence;
  const streak = previous && previous.next === start && Date.now() - previous.at < 5000 ? previous.streak : 0;
  const size = streak >= 2 ? SEQUENTIAL_SIZE : PROBE_SIZE;
  const bound = Math.min(start + size - 1, entry?.total ? entry.total - 1 : Infinity, end ?? Infinity);
  return { start, end: bound, streaming, streak, header: bound >= start ? 'bytes=' + start + '-' + bound : header };
}

function serveCached(res, entry, range, audioTrack, allowPrefix=false) {
  if (!entry || range.start == null) return false;
  const { start, end, streaming } = range;
  // 连续流可从缓存先交付首段，再精确补尾。普通闭区间请求仍需完整命中。
  const target = streaming ? start : Math.min(end, entry.total ? entry.total - 1 : Infinity,
    allowPrefix ? start + 64*1024 - 1 : Infinity);
  // 沿相邻已完成 run 链拼接交付：预读分两段落缓存时，跨段边界的闭区间
  // 请求（Chromium 任意对齐）也应命中，不能因单段不完整覆盖就回源。
  const chunks = [];
  let pos = start;
  while (pos <= end) {
    let run;
    for (const candidate of entry.runs) {
      const tail = candidate.start + candidate.filled;
      if (!candidate.done || candidate.start > pos || tail <= pos) continue;
      if (!run || tail > run.start + run.filled) run = candidate;
    }
    if (!run) break;
    const last = Math.min(end, run.start + run.filled - 1);
    chunks.push(run.buf.subarray(pos - run.start, last + 1 - run.start));
    pos = last + 1;
    if (pos > target && !streaming) break;
  }
  if (pos <= target) return false;
  const last = pos - 1;
  if (last < start) return false;
  // 单字节长度探测或过短的缓存片段不适合作为播放器文件头。
  if (streaming && !start && last + 1 < Math.min(entry.total || Infinity, 256 * 1024)) return false;
  // 未收完整的段可能在补流时发现文件变化，不能提前交给其他消费者。
  const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, last + 1 - start);
  res.writeHead(206, {
    'Content-Type': entry.contentType || 'video/mp4',
    'Content-Range': 'bytes ' + start + '-' + last + '/' + (entry.total || '*'),
    'Content-Length': String(last - start + 1),
    'Accept-Ranges': 'bytes',
    'X-Tvbox-Cache': 'hit',
    ...(entry.etag ? { ETag: entry.etag } : {}),
    ...(entry.modified ? { 'Last-Modified': entry.modified } : {}),
    'Access-Control-Allow-Origin': '*'
  });
  res.end(swapHeader(bytes, audioTrack));
  entry.at = Date.now();
  return true;
}

// 部分后端返回非 ASCII 文件名，不能直接让 Node 的 HTTP 解析器处理。
// 在向客户端发出 206 之前校验区间、总长及长度，错误响应不进入视频缓存。
function parseHead(head, range) {
  const lines = head.split('\r\n');
  const code = Number(lines[0].split(' ')[1]);
  if (!Number.isInteger(code) || code < 200 || code > 599) throw Error('invalid response status');
  const headers = {};
  let chunked = false;
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    let value = line.slice(i + 1).trim();
    if (!/^[\w-]+$/.test(key) || ['connection', 'keep-alive', 'trailer'].includes(key)) continue;
    if (key === 'transfer-encoding') {
      chunked = /chunked/i.test(value);
      continue;
    }
    if (/[^\x20-\x7E]/.test(value)) {
      if (key !== 'content-disposition') continue;
      const match = value.match(/filename="?([^";]*)/i);
      if (!match) continue;
      value = "attachment; filename*=UTF-8''" + encodeURIComponent(Buffer.from(match[1], 'latin1').toString('utf8'));
    }
    headers[key] = value;
  }
  if (chunked) delete headers['content-length'];
  let length = headers['content-length'] != null ? Number(headers['content-length']) : null;
  if (length != null && (!Number.isSafeInteger(length) || length < 0)) throw Error('invalid length');
  let total = 0, start = 0;
  if (code === 206) {
    const cr = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headers['content-range'] || '');
    if (!cr) throw Error('missing Content-Range');
    start = Number(cr[1]);
    const end = Number(cr[2]);
    total = cr[3] === '*' ? 0 : Number(cr[3]);
    if (![start, end, total].every(Number.isSafeInteger) || end < start || (total && end >= total) ||
        (range.start != null && (start !== range.start || end > range.end)) ||
        (length != null && length !== end - start + 1)) throw Error('misaligned range');
    length = end - start + 1;
    headers['content-length'] = String(length);
  }
  return { code, headers, chunked, length, total, start };
}

function rawBackendStream(res, opts) {
  const { method = 'GET', pathWithQuery, srcHeaders = {}, tag = 'bs',
    srcUrl = '', audioTrack = null, playback, stats = runtime.streamStats, headTimeoutMs = 45000, retryDelayMs = 500 } = opts;
  let entry = pushStreamCache.get(pathWithQuery);
  const range = planRange(srcHeaders.range, entry, playback && !opts.pipelined);
  if (method === 'GET' && serveCached(res, entry, range, audioTrack,opts.pipelined)) {
    stats.record(playback, 'cacheHit');
    return;
  }
  let audioHeader;
  const startedAt = Date.now();
  let socket, headTimer, retryTimer, bodyTimer, response, run, decodeChunked;
  let done = false, detached = false, paused = false, retried = false;
  let received = 0, lastData = 0, resumed = false;
  let firstByteMs, maxGapMs = 0;
  const bodyTimeoutMs = opts.bodyTimeoutMs ?? 30000;
  const sessionRead = !!playback && (range.streaming || opts.pipelined);

  function finish(reason = '') {
    if (done) return;
    clearTimeout(headTimer);
    clearTimeout(retryTimer);
    clearInterval(bodyTimer);
    const short = method !== 'HEAD' && response?.length != null && received !== response.length;
    // 206 中途断开：同一响应内仅补一次缺口，已送出的前缀不能重发。
    // 客户端取消、畸形响应、无范围支持的 200 都不能这样补。
    const interrupted = received > 0 && ['', 'proxy error', 'proxy closed', 'incomplete chunk'].includes(reason);
    const stalled = sessionRead && !retried && reason === 'body timeout';
    if (!opts.preview && short && run && !resumed && !detached && !res.destroyed && !res.writableEnded && (interrupted || stalled)) {
      resumed = true;
      const previous = socket;
      socket = null;
      previous?.destroy();
      retryTimer = setTimeout(attempt, Math.min(200, retryDelayMs));
      return;
    }
    done = true;
    if (!reason && !short && socket && !socket.destroyed && !socket.readableEnded) {
      // 旧引擎在写完最后一个分块后会稍迟才结束响应。先交付下游，让对端正常收尾。
      // 不复用该连接。超时或多发数据时仍要回收，避免悬挂连接。
      const tail = socket;
      const guard = setTimeout(() => tail.destroy(), 1000);
      guard.unref();
      tail.once('close', () => clearTimeout(guard));
      tail.once('data', () => tail.destroy());
      tail.resume();
    } else socket?.destroy();
    let outcome = resumed ? 'recovered' : 'completed';
    if (reason === 'client closed') outcome = response ? 'clientClosed' : 'cancelBeforeHead';
    else if (reason === 'header timeout') outcome = 'headerTimeout';
    else if (reason === 'body timeout') outcome = 'bodyTimeout';
    else if (reason === 'invalid stream response' || reason === 'oversized response head') outcome = 'invalid';
    else if (short) outcome = 'shortRead';
    else if (reason || response?.code >= 400) outcome = 'upstreamError';
    else if (detached) outcome = 'detachedComplete';
    const elapsedMs = Date.now() - startedAt;
    stats.record(playback, outcome, received, short ? response.length : 0, {
      elapsedMs, firstByteMs, maxGapMs,
      cdnHeadMs:Number(response?.headers['x-tvbox-range-ms']),
      reused:response?.headers['x-tvbox-reused']==='1',
      pipelined: opts.pipelined, retried, resumed
    });
    if (CONT_DEBUG) contDbg('[' + tag + '] ' + (reason || (short ? 'short' : 'end')) + ' bytes=' + received + ' detached=' + detached);
    if (run) {
      // 网关向客户端转发了 Content-Length，客户端收满即断开时，chunked
      // 终结块可能还没到（Windows 上分包更明显）：字节已完整收到并通过
      // 区间校验，不能因「客户端关闭」把完整段从缓存里删掉，否则切集时
      // 跨段请求会回源重读已预读的字节。未收满（short）仍照常丢弃。
      const complete = run.filled && !short && response?.length != null && received === response.length;
      if (complete && (!reason || reason === 'client closed')) {
        finalizeRun(run);
        if (range.streaming && !detached && !resumed && playback && response.total) {
          entry.lastRead = { playback, next: range.start + received, at: Date.now(), elapsedMs };
        }
        if (range.streaming && !detached && !resumed && elapsedMs < 2000) {
          entry.sequence = { next: range.start + received, at: Date.now(), streak: range.streak + 1 };
        }
      } else {
        const i = entry.runs.indexOf(run);
        if (i >= 0) {
          entry.bytes -= run.filled;
          entry.runs.splice(i, 1);
        }
      }
      evictStreamEntryBudget(entry);
    }
    if (detached || res.destroyed || res.writableEnded) return;
    if (reason || short) {
      if (res.headersSent) return res.destroy();
      res.writeHead(reason === 'header timeout' ? 504 : 502, { 'Content-Type': 'text/plain' });
      return res.end(reason || 'short response');
    }
    res.end(audioHeader?.finish() || undefined);
  }

  function detach() {
    if (done || detached) return;
    // 仅收尾已经核实且有界的媒体段。忽略 Range 的 200 全量响应不能后台读完整部片。
    if (opts.preview || opts.cancelOnClose || (entry?.directRange && range.start>=PROBE_SIZE && srcHeaders['x-tvbox-baidu-range']==='1') || !socket || !run || run.done || run.bound > SEQUENTIAL_SIZE) return finish('client closed');
    detached = true;
    paused = false;
    lastData = Date.now();
    socket.resume();
  }
  res.on('close', detach);
  res.on('error', detach);
  res.on('drain', () => {
    if (done || detached) return;
    paused = false;
    lastData = Date.now();
    socket?.resume();
  });

  function writeBody(data) {
    if (done || !data.length) return;
    if (firstByteMs == null) firstByteMs = Date.now() - startedAt;
    if (response.length != null && received + data.length > response.length) throw Error('excess response body');
    const offset = response.start + received;
    received += data.length;
    runtime.streamBytes += data.length;
    if (run) {
      run.parts.push(data);
      run.filled += data.length;
      entry.bytes += data.length;
      if (entry.bytes > entry.budget) evictStreamEntryBudget(entry);
      evictStreamCacheGlobal();
    }
    if (response.code === 200 || response.code === 206) subtitleTapFor(srcUrl)?.feed(offset, data);
    if (detached) return;
    const output = audioHeader ? audioHeader.write(data) : data;
    if (output && !res.write(output)) {
      socket.pause();
      paused = true;
    }
  }

  function receiveHead(head, requested) {
    const parsed = parseHead(head, requested);
    const { code, headers, chunked, length, total } = parsed;
    if (response) {
      // 补流必须精确对应剩余区间。文件大小或版本发生变化时，不能拼接不同文件。
      if (code !== 206 || total !== response.total || length !== response.length - received ||
          ['etag', 'last-modified'].some(k => response.headers[k] && response.headers[k] !== headers[k])) {
        throw Error('invalid resumed range');
      }
      response.chunked = chunked;
    } else {
      response = parsed;
      res.writeHead(code, headers);
    }
    if (CONT_DEBUG) contDbg('[' + tag + '] ' + code + ' length=' + length + ' chunked=' + chunked);
    if (!resumed && method === 'GET' && code === 206 && range.start != null && length > 0) {
      if ((total && entry?.total && total !== entry.total) ||
          (entry?.etag && headers.etag && entry.etag !== headers.etag) ||
          (entry?.modified && headers['last-modified'] && entry.modified !== headers['last-modified'])) {
        pushStreamCache.delete(pathWithQuery);
      }
      entry = streamCacheEntry(pushStreamCache, pathWithQuery);
      if (total) entry.total = total;
      if (headers['x-tvbox-range-ms']!=null && srcHeaders['x-tvbox-baidu-range']==='1') entry.directRange=true;
      if (headers.etag) entry.etag = headers.etag;
      if (headers['last-modified']) entry.modified = headers['last-modified'];
      if (headers['content-type']) entry.contentType = headers['content-type'];
      if (range.streaming) entry.sequence = null;
      run = { start: range.start, parts: [], filled: 0, bound: length, done: false, buf: null };
      entry.runs.unshift(run);
    }
    if (!resumed && (code === 200 || code === 206) && !response.start) audioHeader = createAudioHeader(audioTrack);
    decodeChunked = chunked ? createChunkDecoder(writeBody, () => finish()) : null;
    if (method === 'HEAD' || code === 204 || code === 304 || length === 0) return finish();
    lastData = Date.now();
    bodyTimer = setInterval(() => {
      const idle = Date.now() - lastData;
      if (!paused && idle >= bodyTimeoutMs) {
        maxGapMs = Math.max(maxGapMs, idle);
        finish('body timeout');
      }
    }, Math.max(10, Math.min(1000, Math.round(bodyTimeoutMs / 4))));
    bodyTimer.unref();
  }

  function attempt() {
    if (done) return;
    let head = Buffer.alloc(0);
    const requested = resumed ? { start: response.start + received, end: response.start + response.length - 1 } : range;
    if (resumed) requested.header = 'bytes=' + requested.start + '-' + requested.end;
    const active = socket = net.connect(socketPath(BACKEND_URL));
    function interrupted(reason) {
      if (done || socket !== active) return;
      clearTimeout(headTimer);
      active.destroy();
      if (!opts.preview && !response && !retried && !res.destroyed) {
        retried = true;
        socket = null;
        retryTimer = setTimeout(attempt, retryDelayMs);
      } else finish(reason);
    }
    // 只有收到完整响应头才撤销定时器。只收到半个头也必须重试或回复 504。
    headTimer = setTimeout(() => interrupted('header timeout'), headTimeoutMs);
    active.once('error', () => interrupted('proxy error'));
    active.once('close', () => interrupted('proxy closed'));
    active.once('end', () => {
      if (done || active !== socket) return;
      if (head) return interrupted('empty response');
      finish(response.chunked && (response.length == null || received !== response.length) ? 'incomplete chunk' : '');
    });
    active.once('connect', () => {
      if (done || active !== socket) return;
      const lines = [method + ' ' + pathWithQuery + ' HTTP/1.1', 'Host: ' + new URL(BACKEND_URL).host, 'Connection: close'];
      for (const [key, value] of Object.entries(srcHeaders)) {
        if (value == null || ['range', 'connection', 'host', 'content-length', 'accept-encoding'].includes(key)) continue;
        lines.push(key + ': ' + (Array.isArray(value) ? value.join(', ') : value));
      }
      if (requested.header) lines.push('Range: ' + requested.header);
      active.write(lines.join('\r\n') + '\r\n\r\n');
      if (CONT_DEBUG) contDbg('[' + tag + '] send ' + (requested.header || '-'));
    });
    active.on('data', data => {
      if (done || active !== socket) return;
      try {
        if (head) {
          head = Buffer.concat([head, data]);
          const idx = head.indexOf('\r\n\r\n');
          if (idx > MAX_HEAD || (idx < 0 && head.length > MAX_HEAD)) return finish('oversized response head');
          if (idx < 0) return;
          clearTimeout(headTimer);
          receiveHead(head.toString('latin1', 0, idx), requested);
          data = head.subarray(idx + 4);
          head = null;
        }
        if (done || active !== socket || !data.length) return;
        const now = Date.now();
        if (received > 0 && !paused) maxGapMs = Math.max(maxGapMs, now - lastData);
        lastData = now;
        if (decodeChunked) decodeChunked(data);
        else writeBody(data);
        if (!done && active === socket && response.length != null && received === response.length && !response.chunked) finish();
      } catch (err) {
        finish('invalid stream response');
      }
    });
  }
  attempt();
}

module.exports = { rawBackendStream, serveCached };
