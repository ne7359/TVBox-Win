import { decodePanShare, isHlsUrl, safeFetchJson } from '../spider.js';
import { createPreloadPolicy, normalWindow } from './preload-policy.js';
import { freshSpiderUrl, linkDeadline } from './playback-state.js';

function canBuffer(data) {
  const url = new URL(data.url);
  if (url.username || url.password || Number(data.live) === 1 || /\.(?:mpd|m3u)(?:[?#]|$)/i.test(data.url)) return false;
  return !['tvbox-engine.invalid', 'tvbox-gateway.invalid'].includes(url.hostname) ||
    /^\/spider\/[^/]+\/(?:\d+\/)?proxy\//i.test(url.pathname);
}

// 按本次实际有效期的 1/5 提前准备，最多提前两分钟。短时链接避免连续取链。
const maxLead = 2 * 60 * 1000;
function renewalTime(now, until) {
  const lead = Math.min(maxLead, (until - now) / 5);
  return Math.max(now + 60000, until - lead);
}

// 每个窗口只准备下一集。更新时保留上一份可用的地址和数据，直到新缓存就绪。
export function createEpisodeResolver(playUrl, { request = safeFetchJson, clock = () => Date.now(),
  options = () => ({}), measure, monotonic } = {}) {
  const cache = new Map();
  const policy = createPreloadPolicy(monotonic);
  let status = '';
  const keyOf = (line, ep) => JSON.stringify([playUrl, line.name, ep.id]);
  let next = null, renewal = null, checkedNext = false;
  let resuming = false, checking = null;

  function makeLink(key, data) {
    const at = clock();
    return { key, data, at, deadline: linkDeadline(data.url, at) };
  }
  function remember(link) {
    cache.set(link.key, link);
    while (cache.size > 8) cache.delete(cache.keys().next().value);
  }
  function invalidate(key) {
    // 保留失效标记，让外部源下次也绕过网关的短期缓存。
    if (cache.has(key)) cache.set(key, { deadline: 0 });
  }
  function cancelNext() {
    checking?.abort();
    checking = null;
    resuming = false;
    renewal?.controller.abort();
    renewal = null;
    next?.controller.abort();
    next = null;
    checkedNext = false;
    policy.reset();
    status = '';
  }
  function stopBuffering() {
    policy.reset();
    checking?.abort();
    checking = null;
    if (status) status = '当前集优先';
    if (renewal) {
      renewal.controller.abort();
      renewal = null;
      next.renewAt = clock() + 12000;
    }
    if (!next || next.done) return;
    if (!next.resolved) next.controller.abort();
    if (next.buffering) {
      next.controller.abort();
      next.buffering = false;
      // 仅因当前集需要让路时才补试，仍使用同一地址，不重复转存。
      next.retryAt = clock() + 12000;
      if (next.attempts >= 2) next.done = true;
    }
  }
  function markMissing(job) {
    job.until = 0;
    job.renewAt = 0;
    job.renewals = 0;
    job.verify = false;
    job.recover = true;
    job.done = true;
  }

  // play 事件只标记待办，不在恢复当前集的关键路径发起网络请求。
  function resumeAfterPause(pauseMs) {
    const now = clock();
    const until = next?.until ?? next?.media?.deadline;
    const expired = until <= now;
    // 很短的暂停也可能跨过签名截止时间。连续点击暂停不能反复重置失败次数。
    if (pauseMs < 60000 && !(expired && until > now - pauseMs)) return;
    stopBuffering();
    resuming = true;
    if (!next) return;
    if (expired || (!next.prepared && next.controller.signal.aborted)) markMissing(next);
    else if (next.prepared) next.verify = true;
  }

  async function verifyLocal(job) {
    const controller = checking = new AbortController();
    const { url, header } = job.media.data;
    try {
      const result = await request('/api/stream/prefetch/next', {
        checkOnly: true, url, headers: header || {}, warm: job.prepared.warm, bytes: job.prepared.preparedBytes
      }, 3000, controller.signal, 'low');
      if (checking === controller && next === job && result?.available === false) markMissing(job);
    } catch { /* 本机检查失败时仍以原有期限为准，不额外访问片源。 */ }
    finally {
      if (checking === controller) {
        checking = null;
        job.verify = false;
        resuming = false;
      }
    }
  }

  function bufferNext(job, plan) {
    if (!job.media || job.done || job.buffering) return;
    if (job.media.deadline <= clock()) return finish(job);
    if (job.retryAt > clock()) { status = '等待网速恢复'; return; }
    const data = job.media.data;
    const hls = isHlsUrl(data.url, data.format);
    const { position = 0, nativeHls = false } = options(data, hls);
    job.buffering = true;
    job.early = !!plan.early;
    job.attempts++;
    job.controller = new AbortController();
    job.limit = job === renewal ? Math.min(plan.bytesPerSecond || Infinity, 512 * 1024) : plan.bytesPerSecond;
    job.idle = plan.idle;
    readMedia(job, { url: data.url, headers: data.header || {}, hls, position, ...(nativeHls && { nativeHls: true }),
      ...(job === renewal && next.prepared?.warm && { previous: next.prepared.warm }),
      capBytes: plan.capBytes, ...(job.early && { early: true }),
      ...(job.limit && { bytesPerSecond: job.limit }), ttl: job.media.deadline - clock() });
  }
  function finish(job) {
    job.done = true;
    if (job !== renewal) return;
    renewal = null;
    if (job.until > clock() && job.until > (next.until || 0)) {
      next = job;
      status = '';
    } else {
      // 失败或原签名有效期没有延长，旧缓存仍然可用。
      next.renewAt = clock() + 30000;
    }
  }
  async function readMedia(job, input) {
    const { signal } = job.controller;
    try {
      const result = await request('/api/stream/prefetch/next', input, 45000, signal, 'low');
      if (!signal.aborted && result?.bytes > 0) {
        job.prepared = { preparedBytes: result.bytes, warm: result.warm, hls: result.hls };
        job.until = Math.min(job.media.deadline, result.ttl ? clock() + result.ttl : Infinity);
        job.renewAt = renewalTime(clock(), job.until);
      }
    } catch { /* 网关未能预读时仍然复用解析结果。 */ }
    finally { if (!signal.aborted) finish(job); }
  }
  async function fetchLink(line, ep, key, signal, refresh, priority) {
    const endpoint = refresh ? freshSpiderUrl(playUrl) : playUrl;
    const data = await request(endpoint, { flag: line.name, id: ep.id }, 60000, signal, priority);
    signal.throwIfAborted();
    if (data?.code === 'YUEYUE_VERIFICATION_REQUIRED' || typeof data?.url !== 'string' ||
        !/^https?:/i.test(data.url)) return { data };
    return makeLink(key, data);
  }

  function startJob(line, ep, plan, previous) {
    const key = keyOf(line, ep);
    const controller = new AbortController();
    const job = { key, controller, attempts: 0, renewals: 0, early: !!plan.early };
    if (previous) {
      renewal = job;
      previous.renewals++;
      // 短期分片缓存比播放地址先到期时，不重复取链或触发网盘转存。
      if (previous.media?.deadline > clock() + maxLead) {
        job.media = previous.media;
        job.ready = previous.ready;
        job.resolved = true;
        bufferNext(job, plan);
        return;
      }
    } else next = job;
    const cached = cache.get(key);
    const result = !previous && cached?.deadline > clock() ? Promise.resolve(cached) :
      fetchLink(line, ep, key, controller.signal, !!cached || !!previous, 'low');
    job.ready = result.then(link => {
      job.resolved = true;
      if (!(link.deadline > clock()) || link.data._gatewayStale || link.data.error || !URL.canParse(link.data.url)) return null;
      if (previous && link.deadline <= previous.until) return null;
      // 只在后续播放进度事件中启动预读，避免解析返回时用户已经暂停、拖动或换集。
      if (canBuffer(link.data)) job.media = link;
      return link;
    }).catch(() => null).finally(() => {
      if (!job.media) finish(job);
    });
  }

  function needsRenewal(job, remaining) {
    const now = clock();
    if (job.renewAt > now) return false;
    // 提前刷新失败或被打断时最多重试一次，临近片尾仍保留一次过期补读机会。
    if (job.renewals >= 2) {
      return job.renewals === 2 && job.early && job.until <= now && remaining <= normalWindow;
    }
    if (job.recover) return true;
    if (job.prepared) {
      // 已覆盖预计切集时间就不刷新。倍速、跳尾、长暂停后按实际进度重新计算。
      return job.until <= now + remaining * 1000 + 10000;
    }
    return job.early && remaining <= normalWindow &&
      (job.media?.deadline <= now || (!job.resolved && job.controller.signal.aborted));
  }

  function prepareNext(line, index, video, skipOutro) {
    const ep = line?.eps[index + 1];
    if ((checkedNext && !next) || !ep?.id || ep.id === line.eps[index]?.id || line.name === '直播') return;
    const remaining = (video.duration - skipOutro - video.currentTime) / video.playbackRate;
    if (next?.done && !next.verify && !renewal && !needsRenewal(next, remaining)) return;
    const plan = policy.assess(video, skipOutro, measure, resuming);
    const active = renewal || next;
    if (plan.stop || (active?.buffering && !active.done && !plan.complete &&
        (!active.limit || (active.idle && !plan.idle) || (plan.ready && plan.bytesPerSecond < active.limit * 0.6)))) {
      stopBuffering();
      status = plan.status || (next ? '当前集优先' : '');
      return;
    }
    status = plan.status || '';
    if (!plan.ready || remaining < 2) return;
    if (next?.verify) {
      if (next.until > clock()) {
        if (!checking) verifyLocal(next);
        return;
      }
      markMissing(next);
    }
    resuming = false;
    if (active && !active.done) return bufferNext(active, plan);
    if (next) return startJob(line, ep, plan, next);
    checkedNext = true;
    // 阿里云盘分享取链会在账号中永久转存文件，等用户真正选中后再执行。
    if (decodePanShare(ep.id)?.provider !== 'ali') startJob(line, ep, plan);
  }

  async function resolve(line, ep, { signal, refresh = false, resumeNext = null }) {
    const key = keyOf(line, ep);
    const cached = cache.get(key);
    // 当前集长暂停后重取自身直链，保留严格匹配的下一集。普通切集、换线仍清理。
    if (refresh && resumeNext) {
      if (next && next.key !== keyOf(line, resumeNext)) cancelNext();
      stopBuffering();
      resuming = true;
      const current = await fetchLink(line, ep, key, signal, true, 'auto');
      if (current.key) remember(current);
      return current;
    }
    checking?.abort();
    checking = null;
    resuming = false;
    // 手动切集优先使用仍然有效的旧缓存，不等刷新。旧地址已失效才接管新取链。
    const job = renewal && !(next.media?.deadline > clock()) ? renewal : next;
    if (job !== renewal) renewal?.controller.abort();
    next = renewal = null;
    checkedNext = false;
    policy.reset();
    status = '';
    if (job && !refresh && job.key === key) {
      // 点击或连播时接管在途请求，此后由新一集负责取消。
      const abort = () => job.controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const link = await job.ready.finally(() => signal.removeEventListener('abort', abort));
      signal.throwIfAborted();
      // 切集不等待后台下载。播放器命中已缓存区间后，自行接着读缺少的部分。
      if (job.buffering) job.controller.abort();
      if (link?.deadline > clock()) {
        remember(link);
        return { ...link, fromCache: true, prepared: true, preparedBytes: 0,
          ...(job.until > clock() && job.prepared) };
      }
      refresh = true;
    } else job?.controller.abort();
    if (!refresh && cached?.deadline > clock()) return { ...cached, fromCache: true };
    const link = await fetchLink(line, ep, key, signal, refresh || !!cached, 'auto');
    if (link.key) remember(link);
    return link;
  }
  return {
    prepareNext, cancelNext, stopBuffering, resumeAfterPause, resolve, invalidate,
    get nextBytes() { return next?.until > clock() ? next.prepared.preparedBytes : 0; },
    get status() {
      if (checking) return '检查本地缓存';
      if (resuming && next?.recover) return '等待当前集恢复';
      if (renewal) return '正在刷新';
      if (next?.done) return next.prepared ? (next.until > clock() ? '' : '缓存已过期') : '已停止预读';
      if (next?.buffering) return next.limit ? '限速预读 · ' + Math.round(next.limit / 1024) + ' KiB/s' : '正在预读';
      if (next && !next.resolved && !next.controller.signal.aborted) return '正在解析';
      return status;
    },
    rememberVerified(line, ep, data) { remember(makeLink(keyOf(line, ep), data)); }
  };
}
