'use strict';

const { createInterface } = require('node:readline');

// 只接收可计量的字段，不让整条 URL、请求头或解析结果进入播放诊断。
const textFields = new Set(['event', 'session', 'site', 'siteName', 'kind', 'stage', 'reason', 'provider', 'codec', 'format']);
const numericFields = new Set([
  'attempt', 'lineIndex', 'epIndex', 'durationMs', 'detailMs', 'loginWaitMs', 'resolveMs', 'mediaMs',
  'readyMs', 'frameMs', 'waitMs', 'seekMs', 'slowestSeekMs', 'seeks', 'stalls', 'stallMs',
  'playSec', 'bufferedMs', 'audioBytes', 'frames', 'dropped', 'track', 'audioTracks', 'subtitleTracks', 'cues', 'partial', 'httpStatus', 'mediaError'
]);
function playbackLog(data, version) {
  const fields = { version };
  for (const [key, value] of Object.entries(data)) {
    if (value == null) continue;
    if (numericFields.has(key) && Number.isFinite(Number(value))) fields[key] = Math.round(Number(value));
    if (textFields.has(key) && typeof value === 'string' && !/[/:?=&\\\r\n]/.test(value)) fields[key] = value.slice(0, 80);
    if ((key === 'pan' || key === 'cacheHit') && typeof value === 'boolean') fields[key] = value;
  }
  return fields;
}

function redact(line) {
  return String(line)
    .replace(/\bhttps?:\/\/[^\s<>"']+/ig, '[URL]')
    .replace(/\/spider\/[^/\s]+\/(?:\d+\/)?proxy\/[^\s"']+/ig, '[媒体地址]')
    .replace(/(?:\b(?:authorization|cookie|set-cookie|password|passwd|pwd|headers|secret|pst|api_key|[a-z_]*token)\b["']?\s*[:=]).*/ig, '[敏感字段已隐藏]')
    .replace(/[a-z0-9_+%=-]{48,}/ig, '[长标识已隐藏]')
    .slice(0, 1200);
}

const tagOf = s => /^[a-z0-9_.\-\u4e00-\u9fff]{1,40}$/i.test(s || '') ? s : 'other';
function classify(url) {
  // 不保留代理路径的载荷、签名参数和未知接口的参数值。
  const route = String(url || '').split('?', 1)[0];
  if (route === '/health') return 'health';
  const m = /^\/spider\/([^/]+)\/(?:\d+\/)?([^/]+)(?:\/([^/]+))?/.exec(route);
  if (m) return m[2] === 'proxy' ? 'stream/' + tagOf(m[1]) + '/' + tagOf(m[3]) : 'spider/' + tagOf(m[1]) + '/' + tagOf(m[2]);
  if (route.startsWith('/website/api/')) return 'settings/' + tagOf(route.split('/')[3]);
  return tagOf(route.split('/')[1]);
}


// 设置页也会打开升级前的旧文件。仅处理显示内容，保留磁盘上的原始记录。
function logPreview(name, text, truncated = false) {
  const lines = text.split(/\r?\n/);
  if (truncated) lines.shift();   // 截断后的半条记录可能从签名中间开始。
  return lines.map(line => {
    if (name === 'play-debug.log' && line) {
      const match = /^(\[[\d\-T:.Z]+\]\s*)(\{.*\})$/.exec(line);
      if (!match) return '[无法识别的播放记录]';
      try {
        const item = JSON.parse(match[2]);
        const version = /^\d+\.\d+\.\d+$/.test(item.version) ? item.version : undefined;
        return match[1] + JSON.stringify(playbackLog(item, version));
      } catch { return '[不完整的播放记录]'; }
    }
    if (name === 'backend.log' && line.startsWith('{')) {
      try {
        const item = JSON.parse(line);
        if (item.req) return JSON.stringify({ time: Number(item.time), event: 'request', route: classify(item.req.url) });
      } catch { /* 普通文本按行脱敏。 */ }
    }
    return redact(line);
  }).join('\n');
}

function compactBackendLog(write, clock = Date.now) {
  const requests = new Map();
  const buckets = new Map();
  const emit = (fields, at = clock()) => write(JSON.stringify({ time: at, ...fields }) + '\n');

  function flush() {
    for (const [route, summary] of buckets) emit({ event: 'requests', route, ...summary });
    buckets.clear();
    const cutoff = clock() - 180000;
    for (const [id, item] of requests) {
      if (item.at < cutoff) {
        emit({ event: 'request_pending', route: item.route, elapsedMs: clock() - item.at });
        requests.delete(id);
      }
    }
  }
  function line(raw) {
    if (!raw) return;
    let item;
    if (raw.startsWith('{')) {
      try { item = JSON.parse(raw); } catch {}
    }
    if (item?.reqId && item.req) {
      if (requests.size >= 2048) requests.delete(requests.keys().next().value);
      requests.set(item.reqId, { route: classify(item.req.url), at: item.time || clock() });
      return;
    }
    if (item?.reqId && item.res) {
      const request = requests.get(item.reqId);
      requests.delete(item.reqId);
      const route = request?.route || 'other';
      const at = item.time || clock();
      const ms = Math.max(0, Math.round(item.responseTime ?? (at - (request?.at || at))));
      const code = Number(item.res.statusCode) || 0;
      const closed = item.msg === 'stream closed prematurely';
      if (route === 'health' || route.startsWith('stream/')) {
        const summary = buckets.get(route) || { count: 0, completed: 0, earlyClose: 0, errors: 0, slow: 0, maxMs: 0 };
        summary.count++;
        if (closed) summary.earlyClose++;
        else if (code >= 400 || code === 0) summary.errors++;
        else summary.completed++;
        if (ms >= 3000) summary.slow++;
        summary.maxMs = Math.max(summary.maxMs, ms);
        buckets.set(route, summary);
        if (code > 0 && code < 400 && !closed && ms < 3000) return;
      }
      emit({ event: closed ? 'early_close' : 'request', route, code, ms }, at);
      return;
    }
    // 结构化账号日志只保留步骤、返回码和耗时，不输出参数或分享标识。
    if (raw.startsWith('[QuarkPlay]')) {
      try {
        const entry = JSON.parse(raw.slice(raw.indexOf('{')));
        const safe = { event: 'quark', step: tagOf(entry.step) };
        for (const k of ['status', 'code', 'costMs']) if (Number.isFinite(entry[k])) safe[k] = entry[k];
        emit(safe);
      } catch { emit({ event: 'quark', step: 'unknown' }); }
      return;
    }
    if (item) {
      emit({ event: 'backend', level: Number(item.level) || 0, message: redact(item.msg || item.err?.message || '') }, Number(item.time) || clock());
      return;
    }
    write('[' + new Date(clock()).toISOString() + '] ' + redact(raw) + '\n');
  }
  return { line, flush };
}

function attachBackendLog(child, write) {
  const log = compactBackendLog(write);
  for (const input of [child.stdout, child.stderr]) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on('line', raw => {
      try { log.line(raw); } catch { /* 日志异常不能打断主进程 */ }
    });
    reader.on('error', () => {});
  }
  const timer = setInterval(log.flush, 30000);
  timer.unref();
  child.once('close', () => { clearInterval(timer); log.flush(); });
  return log;
}


// 每次播放独立统计，内部请求（预取、音轨探测和本地解码）单独归类。
// 只接受本地生成的随机会话编号，不使用媒体 URL 或网盘文件标识做日志键。
function createStreamStats(write) {
  const groups = new Map();
  let timer;
  function flush() {
    clearTimeout(timer);
    timer = null;
    for (const entry of groups.values()) write(entry);
    groups.clear();
  }
  function record(id, result, received = 0, expected = 0, timing = null) {
    const key = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.\d{1,8}$/i.test(id || '') ? id : 'internal';
    if (!groups.has(key) && groups.size >= 32) flush();
    if (!timer) {
      timer = setTimeout(flush, 30000);
      timer.unref();
    }
    const entry = groups.get(key) || { playback: key, count: 0, upstreamBytes: 0 };
    entry.count++;
    entry[result] = (entry[result] || 0) + 1;
    entry.upstreamBytes += received;
    if (timing) {
      if (timing.pipelined) entry.pipelined = (entry.pipelined || 0) + 1;
      if (timing.retried) entry.headerRetries = (entry.headerRetries || 0) + 1;
      if (timing.resumed) entry.rangeRetries = (entry.rangeRetries || 0) + 1;
      if (Number.isFinite(timing.cdnHeadMs)) {
        entry.cdnRanges=(entry.cdnRanges||0)+1;
        entry.cdnReused=(entry.cdnReused||0)+Number(!!timing.reused);
        entry.maxCdnHeadMs=Math.max(entry.maxCdnHeadMs||0,timing.cdnHeadMs);
      }
      if (timing.elapsedMs >= 3000) entry.slow = (entry.slow || 0) + 1;
      for (const [field, value] of [['maxRequestMs', timing.elapsedMs], ['maxFirstByteMs', timing.firstByteMs], ['maxGapMs', timing.maxGapMs]]) {
        if (Number.isFinite(value)) entry[field] = Math.max(entry[field] || 0, value);
      }
    }
    if (expected > received) entry.missingBytes = (entry.missingBytes || 0) + expected - received;
    groups.set(key, entry);
  }
  return { record, flush };
}

module.exports = { playbackLog, logPreview, redact, compactBackendLog, attachBackendLog, createStreamStats };
