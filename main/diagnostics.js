'use strict';

const { createInterface } = require('node:readline');

// 只接收可计量的字段，不让整条 URL、请求头或解析结果进入播放诊断。
const textFields = new Set(['event', 'level', 'session', 'site', 'siteName', 'kind', 'stage', 'reason', 'provider', 'codec', 'format']);
const numericFields = new Set([
  'requested', 'reused', 'preparedBytes',
  'attempt', 'lineIndex', 'epIndex', 'durationMs', 'detailMs', 'loginWaitMs', 'resolveMs', 'mediaMs',
  'readyMs', 'frameMs', 'waitMs', 'seekMs', 'slowestSeekMs', 'seeks', 'stalls', 'stallMs',
  'playSec', 'bufferedMs', 'audioBytes', 'frames', 'dropped', 'track', 'audioTracks', 'subtitleTracks', 'cues', 'partial', 'httpStatus', 'mediaError'
]);
// 只接受播放器的固定动作和打包版 hls.js 的错误枚举，不接收上游正文、URL 或异常消息。
const hlsActions = new Set(['retry', 'recover-media', 'escalate', 'switch-line', 'verification']);
const hlsTypes = new Set(['networkError', 'mediaError', 'keySystemError', 'muxError', 'otherError']);
const hlsDetails = new Set([
  'manifestLoadError', 'manifestLoadTimeOut', 'manifestParsingError', 'manifestIncompatibleCodecsError',
  'levelEmptyError', 'playlistUnchangedError', 'levelLoadError', 'levelLoadTimeOut', 'levelParsingError', 'levelSwitchError',
  'audioTrackLoadError', 'audioTrackLoadTimeOut', 'subtitleTrackLoadError', 'subtitleTrackLoadTimeOut',
  'fragLoadError', 'fragLoadTimeOut', 'fragDecryptError', 'fragParsingError', 'fragGap', 'remuxAllocError',
  'keyLoadError', 'keyLoadTimeOut', 'bufferAddCodecError', 'bufferIncompatibleCodecsError', 'bufferAppendError',
  'bufferAppendingError', 'bufferAppendNoProgress', 'bufferStalledError', 'bufferFullError', 'bufferSeekOverHole',
  'bufferNudgeOnStall', 'assetListLoadError', 'assetListLoadTimeout', 'assetListParsingError', 'interstitialAssetItemError',
  'keySystemNoKeys', 'keySystemNoAccess', 'keySystemNoSession', 'keySystemNoConfiguredLicense',
  'keySystemLicenseRequestFailed', 'keySystemServerCertificateRequestFailed', 'keySystemServerCertificateUpdateFailed',
  'keySystemSessionUpdateFailed', 'keySystemStatusOutputRestricted', 'keySystemStatusInternalError',
  'keySystemDestroyMediaKeysError', 'keySystemDestroyCloseSessionError', 'keySystemDestroyRemoveSessionError',
  'internalException', 'aborted', 'attachMediaError', 'mediaSourceRequiresReset', 'unknown'
]);
function playbackLog(data, version) {
  const fields = { version };
  for (const [key, value] of Object.entries(data)) {
    if (value == null) continue;
    if (key === 'httpStatus' && data.event === 'hls_recovery' && value !== 0 &&
        !(Number.isInteger(value) && value >= 100 && value <= 599)) continue;
    if (numericFields.has(key) && Number.isFinite(Number(value))) fields[key] = Math.round(Number(value));
    if (textFields.has(key) && typeof value === 'string' && !/[/:?=&\\\r\n]/.test(value)) fields[key] = value.slice(0, 80);
    if ((key === 'pan' || key === 'cacheHit') && typeof value === 'boolean') fields[key] = value;
  }
  if (data.event === 'hls_recovery') {
    if (hlsActions.has(data.action)) fields.action = data.action;
    if (hlsTypes.has(data.type)) fields.type = data.type;
    if (hlsDetails.has(data.details)) fields.details = data.details;
    if (Number.isInteger(data.hlsAttempt) && data.hlsAttempt >= 0 && data.hlsAttempt < 100) fields.hlsAttempt = data.hlsAttempt;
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
        if (item.req) return JSON.stringify({
          time: Number(item.time),
          level: item.level || 'info',
          event: 'request',
          route: classify(item.req.url)
        });
        if (item.event === 'backend' && typeof item.message === 'string') {
          return JSON.stringify({ ...item, message: redact(item.message) });
        }
        if (item.event) return JSON.stringify(item);
      } catch { /* 普通文本按行脱敏。 */ }
    }
    return redact(line);
  }).join('\n');
}

// 播放诊断按事件类型分级：失败为 error，自动回退/恢复为 warn，
// 高频帧级统计只放在 debug，便于按日志等级控制体积。
function playbackLogLevel(data) {
  if (data && typeof data.level === 'string') {
    const value = data.level.toLowerCase();
    if (['error', 'warn', 'info', 'debug'].includes(value)) return value;
  }
  const event = String(data?.event || '');
  if (['play_fail', 'detail_fail'].includes(event)) return 'error';
  if ([
    'mpv_error', 'mpv_fallback', 'audio_fallback', 'remux_fallback', 'audio_stop', 'audio_retry',
    'slow_seek', 'sub_fail', 'sub_extract_fail', 'sub_tap_fallback', 'online_sub_miss',
    'online_sub_partial', 'share_sub_miss', 'stall_recovered', 'resume_refresh'
  ].includes(event)) return 'warn';
  if (['remux_frame', 'audio_decoded'].includes(event)) return 'debug';
  return 'info';
}

function backendLevel(value) {
  const level = Number(value);
  if (!Number.isFinite(level) || level <= 0) return 'info';
  if (level >= 50) return 'error';
  if (level >= 40) return 'warn';
  if (level >= 30) return 'info';
  return 'debug';
}

function compactBackendLog(write, clock = Date.now) {
  const requests = new Map();
  const buckets = new Map();
  const emit = (fields, at = clock(), level = 'info') =>
    write(JSON.stringify({ time: at, level, ...fields }) + '\n', level);

  function flush() {
    for (const [route, summary] of buckets) emit({ event: 'requests', route, ...summary }, clock(), 'info');
    buckets.clear();
    const cutoff = clock() - 180000;
    for (const [id, item] of requests) {
      if (item.at < cutoff) {
        emit({ event: 'request_pending', route: item.route, elapsedMs: clock() - item.at }, clock(), 'warn');
        requests.delete(id);
      }
    }
  }
  function line(raw, fallbackLevel = 'info') {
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
      const level = closed ? 'warn'
        : (code >= 500 || code === 0) ? 'error'
        : (code >= 400 || ms >= 3000) ? 'warn'
        : 'info';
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
      emit({ event: closed ? 'early_close' : 'request', route, code, ms }, at, level);
      return;
    }
    // 只保留步骤、返回码、耗时及目录计数，不输出参数、文件名或分享标识。
    if (raw.startsWith('[QuarkPlay]')) {
      try {
        const entry = JSON.parse(raw.slice(raw.indexOf('{')));
        const safe = { event: 'quark', step: tagOf(entry.step) };
        for (const k of ['status', 'code', 'costMs']) if (Number.isFinite(entry[k])) safe[k] = entry[k];
        if (safe.step.startsWith('share.') || safe.step === 'resolve.share.ok') {
          for (const k of ['page', 'depth', 'listCount', 'total', 'fileCount']) {
            if (Number.isSafeInteger(entry[k]) && entry[k] >= 0) safe[k] = entry[k];
          }
        }
        const status = Number(safe.status || 0), code = Number(safe.code || 0);
        const level = (status >= 500 || code >= 500) ? 'error'
          : (status >= 400 || code < 0 || (code > 0 && code !== 200)) ? 'warn' : 'info';
        emit(safe, Number(entry.time) || clock(), level);
      } catch { emit({ event: 'quark', step: 'unknown' }, clock(), 'warn'); }
      return;
    }
    if (item) {
      const level = backendLevel(item.level);
      emit({
        event: 'backend',
        backendLevel: Number(item.level) || 0,
        message: redact(item.msg || item.err?.message || '')
      }, Number(item.time) || clock(), level);
      return;
    }
    const level = ['error', 'warn', 'info', 'debug'].includes(fallbackLevel) ? fallbackLevel : 'info';
    emit({ event: 'backend', message: redact(raw) }, clock(), level);
  }
  return { line, flush };
}

function attachBackendLog(child, write) {
  const log = compactBackendLog(write);
  for (const [input, fallbackLevel] of [[child.stdout, 'info'], [child.stderr, 'error']]) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    reader.on('line', raw => {
      try { log.line(raw, fallbackLevel); } catch { /* 日志异常不能打断主进程 */ }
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

module.exports = {
  playbackLog, playbackLogLevel, logPreview, redact,
  compactBackendLog, attachBackendLog, createStreamStats
};
