const NETWORK_ERROR = 'networkError';
const MEDIA_ERROR = 'mediaError';

// Playlist/container failures that retrying the same URL cannot fix.
const HARD_FAILURES = new Set([
  'manifestParsingError',
  'manifestIncompatibleCodecsError',
  'levelParsingError',
  'levelEmptyError'
]);

// The outer player already refreshes expired links or switches lines. Retrying
// these inside hls.js only adds several seconds before the useful recovery.
const PERMANENT_HTTP = new Set([401, 403, 404, 410]);

export const DEFAULT_HLS_RECOVERY = Object.freeze({
  maxNetworkRetries: 3,
  maxMediaRecoveries: 2,
  baseDelayMs: 800,
  maxDelayMs: 4000,
  healthyQuietMs: 3000
});

export function hlsPlayerOptions({ live = false, startPosition = 0 } = {}) {
  const vod = !live;
  return {
    enableWorker: true,
    progressive: vod,
    // ABR should not keep downloading 4K fragments into a small player window.
    capLevelToPlayerSize: true,
    // Keep recent history for seeking, but do not grow without bound on long VODs.
    backBufferLength: vod ? 90 : 30,
    maxBufferLength: vod ? 30 : 20,
    maxMaxBufferLength: vod ? 60 : 40,
    maxBufferSize: vod ? 45_000_000 : 30_000_000,
    maxBufferHole: 0.5,
    // Match LibreTV/hls.js practice: measure a low rendition first, then let ABR climb.
    ...(vod ? { startLevel: -1, testBandwidth: true } : {}),
    ...(vod && Number.isFinite(startPosition) && startPosition > 0 ? { startPosition } : {})
  };
}

export function describeHlsFailure(type, details, status = 0) {
  const code = Number(status) || 0;
  if (PERMANENT_HTTP.has(code)) return `资源地址不可用（HTTP ${code}）`;
  switch (details) {
    case 'manifestLoadError':
    case 'manifestLoadTimeOut':
      return '播放列表加载失败';
    case 'manifestParsingError':
      return '播放列表格式无法解析';
    case 'manifestIncompatibleCodecsError':
      return '播放列表编码不兼容';
    case 'levelLoadError':
    case 'levelLoadTimeOut':
      return '清晰度清单加载失败';
    case 'levelParsingError':
    case 'levelEmptyError':
      return '清晰度清单无效';
    case 'fragLoadError':
    case 'fragLoadTimeOut':
      return '视频分片加载失败';
    case 'fragParsingError':
      return '视频分片解析失败';
    case 'keyLoadError':
    case 'keyLoadTimeOut':
      return '视频解密信息加载失败';
    case 'bufferAppendError':
    case 'bufferAddCodecError':
      return '视频缓冲写入失败';
    case 'bufferStalledError':
      return '视频缓冲停滞';
    default:
      return type === MEDIA_ERROR ? '媒体解码错误' : `播放错误（${details || type || '未知'}）`;
  }
}

/**
 * Bounded recovery state machine for one hls.js instance.
 *
 * Counters reset only after a quiet healthy period, so a retry that immediately
 * fails again cannot loop forever. All timers are owned here and cleared with
 * the media session.
 */
export function createHlsRecovery(options = {}) {
  const policy = { ...DEFAULT_HLS_RECOVERY, ...options };
  const clock = policy.clock || Date.now;
  let networkConsecutive = 0;
  let mediaConsecutive = 0;
  let networkTotal = 0;
  let mediaTotal = 0;
  let lastActionAt = 0;
  let timer = null;
  let disposed = false;

  function onFatal(type, details, { status = 0 } = {}) {
    if (disposed) return { action: 'ignore', reason: '播放会话已结束' };
    if (timer) return { action: 'ignore', reason: '正在等待网络重试' };
    lastActionAt = clock();

    const code = Number(status) || 0;
    if (HARD_FAILURES.has(details)) {
      return { action: 'escalate', reason: describeHlsFailure(type, details, code) };
    }
    if (PERMANENT_HTTP.has(code)) {
      return { action: 'escalate', reason: describeHlsFailure(type, details, code) };
    }

    if (type === MEDIA_ERROR) {
      mediaConsecutive += 1;
      mediaTotal += 1;
      if (mediaConsecutive > policy.maxMediaRecoveries) {
        return { action: 'escalate', reason: '媒体解码错误多次恢复无效' };
      }
      return {
        action: 'recover-media',
        swapAudio: mediaConsecutive >= 2,
        attempt: mediaConsecutive,
        reason: mediaConsecutive >= 2 ? '媒体解码异常，切换音频解码后重试' : '媒体解码异常，正在恢复画面'
      };
    }

    if (type === NETWORK_ERROR) {
      networkConsecutive += 1;
      networkTotal += 1;
      if (networkConsecutive > policy.maxNetworkRetries) {
        return { action: 'escalate', reason: `网络错误已重试 ${policy.maxNetworkRetries} 次仍未恢复` };
      }
      return {
        action: 'retry',
        attempt: networkConsecutive,
        delayMs: Math.min(policy.baseDelayMs * 2 ** (networkConsecutive - 1), policy.maxDelayMs),
        reason: '网络连接波动，正在重新连接'
      };
    }

    return { action: 'escalate', reason: describeHlsFailure(type, details, code) };
  }

  function markHealthy() {
    if (disposed) return false;
    if (lastActionAt && clock() - lastActionAt < policy.healthyQuietMs) return false;
    const recovered = networkConsecutive > 0 || mediaConsecutive > 0;
    networkConsecutive = 0;
    mediaConsecutive = 0;
    return recovered;
  }

  function schedule(delayMs, task) {
    if (disposed || timer) return false;
    timer = setTimeout(() => {
      timer = null;
      if (!disposed) task();
    }, Math.max(0, Number(delayMs) || 0));
    return true;
  }

  function dispose() {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function stats() {
    return {
      networkRetries: networkTotal,
      mediaRecoveries: mediaTotal,
      consecutiveNetwork: networkConsecutive,
      consecutiveMedia: mediaConsecutive,
      pending: !!timer
    };
  }

  return { onFatal, markHealthy, schedule, dispose, stats };
}
