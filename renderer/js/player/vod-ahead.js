import { bufferedEnd } from './playback-monitor.js';

// 单码率点播中，若每片的网络等待已接近片长，串行下载很容易在片尾断粮。
// 预读仍走 Hls.js 原有的 loader 和同一个本地网关。分片只保留在本次播放的内存中。
const MAX_AHEAD = 3;
const MAX_BYTES = 8 * 1024 * 1024;

// 只计算当前播放点所在的连续缓冲，跳转前留在别处的片段不能作为余量。
function reserve(video) {
  return Math.max(0, bufferedEnd(video) - video.currentTime);
}

// 首片和冷跳转先交付当前画面。只有首字节迟迟未到时，才提前并行等下一片。
function aheadLimit(stats, buffer, elapsed) {
  if (buffer >= 4) return MAX_AHEAD;
  const fraction = stats.total > 0 ? stats.loaded / stats.total : 0;
  if (stats.loading.end || fraction >= 0.75 || buffer >= 2 || elapsed >= 3200) return 2;
  if (fraction >= 0.45 || stats.loaded >= 256 * 1024 || buffer >= 1) return 1;
  if (!stats.loaded && elapsed >= 700) return 1;
  return 0;
}

function eligible(frag) {
  if (!Number.isInteger(frag?.sn) || frag.type !== 'main' || frag.gap || frag.byteRangeEndOffset ||
      frag.duration <= 0 || frag.duration > 12) return false;
  try {
    const url = new URL(frag.url);
    return url.protocol === 'tvbox:' && url.host === 'app' && url.pathname === '/api/stream' &&
      url.searchParams.get('hls') === 'asset';
  } catch { return false; }
}

export function installVodAhead(hls, video, diagnose) {
  const Base = hls.config.loader;
  const jobs = new Map();
  let closed = false, requested = 0, reused = 0, last, launch;
  function discard(job) {
    if (jobs.get(job.url) !== job) return;
    jobs.delete(job.url);
    job.destroyed = true;
    job.loader.destroy();
    job.pending.length = 0;
  }
  function clear() {
    clearTimeout(launch);
    last = null;
    for (const job of jobs.values()) discard(job);
  }
  function warm(frag, context, config) {
    const url = frag.url;
    if (jobs.has(url)) return;
    const loader = new Base(hls.config);
    requested++;
    const job = { url, loader, pending: [], consumer: null, claimed: false };
    jobs.set(url, job);
    // 没被播放器接管前的失败只放弃预读，后续请求由原加载器重新发起。
    const relay = method => (...args) => {
      if (closed || job.destroyed) return;
      if (loader.stats.aborted && (method === 'onProgress' || method === 'onSuccess')) return;
      if (job.consumer) return job.consumer[method]?.(...args);
      if (!job.claimed) {
        if (jobs.get(url) !== job) return;
        if ((method !== 'onProgress' && method !== 'onSuccess') ||
            loader.stats.loaded > MAX_BYTES || loader.stats.total > MAX_BYTES) return discard(job);
      }
      job.pending.push({method, args});
    };
    try {
      loader.load({ ...context, url, frag }, { ...config }, {
        onSuccess: relay('onSuccess'), onProgress: relay('onProgress'),
        onError: relay('onError'), onTimeout: relay('onTimeout'), onAbort: relay('onAbort')
      });
    } catch { discard(job); }
  }

  hls.config.fLoader = class extends Base {
    load(context, config, callbacks) {
      const { frag } = context;
      const details = hls.levels?.length === 1 && hls.levels[0].details;
      if (closed || !details || details.live !== false || context.part || context.rangeEnd ||
          context.resetIV || Object.keys(context.headers || {}).length || !eligible(frag)) {
        return super.load(context, config, callbacks);
      }
      const fragments = details.fragments;
      const index = frag.sn - details.startSN;
      if (fragments[index]?.url !== context.url) return super.load(context, config, callbacks);
      last = frag;
      clearTimeout(launch);
      const demandAt = performance.now();
      // 首次加载和跳转尽快送入解码器。后续片合并过小的数据块，减少每次只
      // 恢复几百毫秒又立刻断粮的情况。不改完整分片、范围请求或加密片的交付。
      const progressive = hls.config.progressive && !frag.encrypted && Number.isFinite(config.highWaterMark);
      const aheadConfig = progressive ? { ...config, highWaterMark: Math.max(config.highWaterMark, 512 * 1024) } : config;
      const job = jobs.get(context.url);
      if (job) {
        reused++;
        job.claimed = true;
        this.job = job;
        jobs.delete(job.url);
        this.delegate = job.loader;
        this.stats = frag.stats = job.loader.stats;
        this.context = context;
        // Hls.js 在 load 返回后还要完成事件绑定。用微任务交付已到达的数据。
        queueMicrotask(() => {
          if (!this.delegate || closed) return;
          job.consumer = callbacks;
          for (const {method, args} of job.pending.splice(0)) {
            if (!this.delegate || closed) break;
            if (this.stats.aborted && (method === 'onProgress' || method === 'onSuccess')) continue;
            callbacks[method]?.(...args);
          }
        });
      } else {
        const buffer = reserve(video);
        // 只给急需的本地网关请求加片长标记，不转发给源站，也不标记后续预读。
        const current = progressive && buffer < 1
          ? { ...context, headers:{'x-tvbox-vod-duration':String(frag.duration)} } : context;
        super.load(current, buffer >= 2 ? aheadConfig : config, callbacks);
      }

      const upcoming = [];
      for (const next of fragments.slice(index + 1, index + 1 + MAX_AHEAD)) {
        if (!eligible(next) || next.cc !== frag.cc || next.url === context.url) break;
        upcoming.push(next);
      }
      for (const old of jobs.values()) {
        if (!upcoming.some(f => f.url === old.url)) discard(old);
      }
      // 预读接管时 stats.loading.start 可能早于本次加载，按本次实际需求单独计时。
      const demandStats = this.stats;
      let sent = 0;
      const pump = () => {
        const stats = frag.stats || demandStats;
        if (closed || last !== frag || !stats || stats.aborted) return;
        const elapsed = performance.now() - demandAt;
        const buffer = reserve(video);
        const limit = Math.min(upcoming.length, aheadLimit(stats, buffer, elapsed));
        // 缓冲不足时错开发起请求；已在途的下一片继续复用。
        while (sent < limit) {
          const next = upcoming[sent++];
          if (jobs.has(next.url)) continue;
          warm(next, context, next.encrypted ? config : aheadConfig);
          if (buffer < 4) break;
        }
        if (sent < upcoming.length && !stats.loading.end && elapsed < 15000) {
          launch = setTimeout(pump, elapsed < 3000 ? 140 : 350);
        }
      };
      if (upcoming.length) launch = setTimeout(pump, 80);
    }
    abort() {
      if (this.delegate) {
        // 已下载但尚未交付的片段也可被拖动取消。原生 loader 此时不再标记 aborted。
        this.stats.aborted = true;
        return this.delegate.abort();
      }
      super.abort();
    }
    destroy() {
      if (this.delegate) {
        this.job.destroyed = true;
        this.job.pending.length = 0;
        this.job.consumer = null;
        this.job = null;
        this.delegate.destroy();
        this.delegate = null;
      } else super.destroy();
    }
  };
  function seek() {
    // Hls.js 续播首片入缓冲后也会触发 seeking，通常此时已开始加载下一片。
    // 只在跳出已有缓冲和预读范围时释放请求，不能误清后续片。
    const t = video.currentTime;
    if (reserve(video) > 0) return;
    if (last && t >= last.start && t < last.start + last.duration) return;
    for (const job of jobs.values()) {
      const frag = job.loader.context?.frag;
      if (frag && t >= frag.start && t < frag.start + frag.duration) return;
    }
    clear();
  }
  video.addEventListener('seeking', seek);
  return () => {
    closed = true;
    video.removeEventListener('seeking', seek);
    clear();
    if (requested) diagnose?.({event:'hls_ahead', requested, reused});
  };
}
