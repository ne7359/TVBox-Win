import { bufferedEnd } from './playback-monitor.js';

const MiB = 1048576;
export const normalWindow = 120;
const observe = { status: '观察网速和缓冲' };
const wait = { status: '当前集优先', stop: true };
const earlyIdle = { ready: true, early: true, idle: true, capBytes: 8 * MiB, bytesPerSecond: MiB / 2 };

// 只观察当前播放器。用连续缓冲前沿推进速度交叉检查吞吐量，不能把网关总流量
// （包括后台下载和其他窗口）当成当前集的带宽，更不能主动发测速请求。
export function createPreloadPolicy(now = () => performance.now()) {
  const samples = [];
  function reset() { samples.length = 0; }

  function assess(video, skipOutro, measure, resuming = false) {
    const { currentTime: pos, duration, playbackRate: rate } = video;
    const end = duration - skipOutro;
    const remaining = (end - pos) / rate;
    if (!Number.isFinite(remaining) || !(rate > 0) || remaining <= 0 ||
        pos < Math.min(5, end / 4) || video.paused || video.seeking || video.ended || video.error || video.readyState < 3) {
      reset();
      return { stop: true };
    }
    const edge = Math.min(bufferedEnd(video), end);
    const ahead = (edge - pos) / rate;
    const early = remaining > normalWindow;
    // MPV 的末尾帧可能已经进入解码队列，不再计入解封装缓冲。
    const complete = edge >= end - 1 && ahead > 0;
    if (complete && !early && !resuming) {
      reset();
      return { ready: true, complete: true, capBytes: 8 * MiB };
    }

    const t = now();
    const last = samples.at(-1);
    if (last) {
      const dt = (t - last.t) / 1000;
      // 隐藏窗口（尤其 Windows CI）timeupdate 可能数秒才来一次。只要位置
      // 推进与间隔相符，就仍是连续播放，不能因事件稀疏把观察期清零，
      // 否则稳定期永远凑不满、预加载永远不触发。推进对不上（暂停后
      // 恢复、跳转）才重置。
      if (dt < 0 || dt > 12 || rate !== last.rate || pos < last.pos - 0.1 ||
          (resuming && dt >= 0.5 && pos - last.pos < 0.5 * rate * dt) ||
          pos - last.pos > rate * dt + 1 ||
          (dt > 2.5 && pos - last.pos < rate * dt - 1.5) || edge < last.edge - 1) {
        reset();
        return wait;
      }
    }
    if (!last || t - last.t >= 500) {
      const { inputBps = 0, mediaBps = 0, idle = false } = measure?.() || {};
      samples.push({ t, pos, rate, ahead, edge, inputBps, mediaBps, idle });
      while (samples.length && t - samples[0].t > 12500) samples.shift();
    }
    const first = samples[0];
    const elapsed = (t - first.t) / 1000;
    // 恢复后的第一条进度可能仍然来自暂停前。即使缓冲已经到尾，
    // 也必须先看到当前集连续播放，不能只等一个定时器。
    if (complete && !early && resuming) {
      if (elapsed < 3 || pos - first.pos < 2.5 * rate) return observe;
      return { complete: true, ready: true, capBytes: 8 * MiB, bytesPerSecond: MiB / 2 };
    }
    if (ahead < (early ? 18 : 9)) return wait;
    const stableSeconds = early ? 6 : 5;
    if (elapsed < stableSeconds || pos - first.pos < (stableSeconds - 1) * rate) return observe;
    // 手动切集可能发生在任意位置。先让本集稳定起播，整集已就绪时仍限制提前下载的速度。
    if (complete) return { ...earlyIdle, complete: true };

    // 达到内核的缓存上限后可能长期停读。优先由内核明确报告空闲；
    // 直连播放没有码率测量时，Windows Chromium 可能长期保持
    // networkState=loading 且缓冲边缘静止（已达缓存上限），此时边缘
    // 整个稳定期不动、余量充足也可视为停读。已知码率却零输入是
    // 断网迹象，不走这条；早期（剩余 >2 分钟）仍只认明确空闲。
    const idleStart = samples[samples.findLastIndex(s => !s.idle) + 1];
    const edges = samples.map(s => s.edge);
    // 内核报过空闲又取消说明它恢复了读取，不走静止边缘这条。
    const staticEdge = !early && !samples.some(s => s.mediaBps > 0 || s.idle) &&
      elapsed >= stableSeconds && Math.max(...edges) - Math.min(...edges) <= 0.1;
    if (ahead >= 28 && video.readyState >= 4 &&
        ((idleStart && t - idleStart.t >= 1500) || staticEdge)) {
      // 从实际停读时刻计时，避免启动时的一次读取令整个观察窗口重置。
      const idleMs = idleStart && t - idleStart.t >= stableSeconds * 1000
        ? t - idleStart.t : staticEdge ? elapsed * 1000 : t - idleStart.t;
      if (idleMs < stableSeconds * 1000) return observe;
      if (early) return ahead >= 45 ? earlyIdle : observe;
      const large = ahead >= 48;
      return { ready: true, idle: true, capBytes: (large ? 8 : 2) * MiB,
        bytesPerSecond: (large ? 768 : 192) * 1024 };
    }
    // 缓冲量和剩余长度都换算为实际观看秒数。空闲时的零读速不代表断网。
    const growth = (edge - first.edge) / rate / elapsed;
    const peak = Math.max(...samples.map(s => s.ahead));
    const demand = Math.max(...samples.map(s => s.mediaBps)) * rate;
    const active = samples.filter(s => !s.idle || s.inputBps > 0);
    const measured = demand > 0 && active.filter(s => s.inputBps > 0).length >= 3;
    // 用中位数约束均值。瞬间下载一个分片或命中本地缓存不能抬高限速。
    const speeds = active.map(s => s.inputBps).sort((a, b) => a - b);
    const speed = measured ? Math.min(speeds[Math.floor((speeds.length - 1) / 2)],
      speeds.reduce((n, v) => n + v, 0) / speeds.length) : 0;
    const ratio = measured ? speed / demand : growth;
    const recent = active.filter(s => t - s.t <= 2500);
    const falling = measured && recent.length >= 3 && recent.at(-1).t - recent[0].t >= 1500 &&
      recent.every(s => s.inputBps < demand * 1.1);
    if (peak - ahead >= 3 || growth < 0.6 || falling || (measured && ratio < (early ? 2 : 1.15))) return wait;

    // 未知码率时还要看到不同时刻的补充。一次大的 Range 或单个长分片不代表持续富余。
    if (!measured) {
      const gains = samples.filter((s, i) => i && s.edge > samples[i - 1].edge + 0.1);
      if (gains.length < (early ? 3 : 2) || gains.at(-1).t - gains[0].t < (early ? 3000 : 1500)) return observe;
    }

    // 保留启动和停止门槛之间的余量，避免 HLS 每次换片时反复启停。
    const normalReserve = !measured ? 24 : ratio >= 2.5 ? 14 : 22;
    const required = early ? (measured ? 25 : 36) : normalReserve;
    if (ahead < required || ratio < (early ? 3 : 1.5) || growth < 0.85 || peak - ahead > 1.5) return observe;
    // 早期只用富余带宽的 1/8，最多 512 KiB/s。最后两分钟沿用 1/4 的预算。
    const bytesPerSecond = measured
      ? Math.min(early ? MiB / 2 : MiB, Math.floor((speed - demand) / (early ? 64 : 32)))
      : 96 * 1024;
    if (bytesPerSecond < 64 * 1024) return observe;
    const budget = bytesPerSecond * Math.min(30, remaining - 2);
    const cap = ahead >= 40 && budget >= 8 * MiB ? 8 : ahead >= 28 && budget >= 4 * MiB ? 4 : 2;
    return { ready: true, early, capBytes: cap * MiB, bytesPerSecond };
  }
  return { reset, assess };
}
