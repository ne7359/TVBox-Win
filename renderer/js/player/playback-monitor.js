// 播放时间统一使用 performance.now()。窗口传来的点击时间只在首次播放换算一次。
export function launchOffset(openedAt, origin = performance.timeOrigin) {
  const diff = Number(openedAt) - origin;
  return Number.isFinite(diff) && diff <= 0 && diff >= -60000 ? diff : 0;
}

// 媒体可能同时缓冲了文件头和尾部索引。只计算当前位置可连续播放的范围。
export function bufferedEnd(video) {
  const t = video.currentTime || 0;
  try {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t + 0.05 && ranges.end(i) >= t) return ranges.end(i);
    }
  } catch {}
  return t;
}

export function isPanProxy(raw) {
  try {
    const u = new URL(raw);
    return ['127.0.0.1', 'localhost', '[::1]', 'tvbox-engine.invalid', 'tvbox-gateway.invalid'].includes(u.hostname) && /^\/spider\/[^/]+\/(?:\d+\/)?proxy\/(?!(?:mpd|seg|hls|cenc|yueyue)\/)/i.test(u.pathname);
  } catch { return false; }
}

// loadedmetadata / canplay 之前花掉的时间、暂停、上一集尾部的时间均不计入播放中断。
// 重复的 timeupdate(位置不变)不能延后超时。拖动单独限时，避免永久处于 seeking。
export function createPlaybackMonitor(video, state, { log, timeout, clock = () => performance.now() }) {
  let lastAdvance = 0;
  let lastPosition = 0;
  let seekingAt = null;
  let active = false;
  let summarySent = true;
  let stableAt = 0;

  function resetClock() {
    lastAdvance = stableAt = clock();
    lastPosition = video.currentTime || 0;
  }
  function closeStall(recovered = false) {
    if (state.stallAt == null) return;
    const elapsed = Math.round(clock() - state.stallAt);
    state.stallAt = null;
    state.stallMs += elapsed;
    if (recovered && elapsed >= 1000) log({
      event: 'stall_recovered', waitMs: elapsed, playSec: video.currentTime,
      bufferedMs: Math.max(0, bufferedEnd(video) - (video.currentTime || 0)) * 1000,
      audioBytes: video.webkitAudioDecodedByteCount
    });
  }
  function waiting() {
    if (!active || video.seeking || video.paused || state.stallAt != null) return;
    state.stallAt = clock();
    state.stalls++;
  }
  function progress() {
    if (!active || video.paused || video.seeking || video.ended) return;
    if (Math.abs(video.currentTime - lastPosition) < 0.02) return;
    if (state.stallAt != null) { closeStall(true); stableAt = clock(); }
    lastPosition = video.currentTime;
    lastAdvance = clock();
    if (lastAdvance - stableAt >= 45000) state.autoRetryUsed = false;
  }
  function check() {
    if (!active || !state.canplayed || video.paused || video.ended) return;
    progress();
    const stuckSeeking = video.seeking && seekingAt != null;
    const since = stuckSeeking ? Math.max(seekingAt, lastAdvance) : lastAdvance;
    if (clock() - since < 45000) return;
    active = false;
    timeout(stuckSeeking ? 'seek' : 'stall');
  }
  function summary(kind) {
    if (summarySent) return;
    summarySent = true;
    active = false;
    closeStall();
    const quality = video.getVideoPlaybackQuality?.();
    log({
      event: 'play_end', kind, stalls: state.stalls, stallMs: Math.round(state.stallMs),
      seeks: state.seeks, slowestSeekMs: state.slowestSeekMs,
      frames: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames,
      playSec: Math.round(video.currentTime || 0), audioBytes: video.webkitAudioDecodedByteCount
    });
  }
  function begin() {
    active = false;
    summarySent = false;
    seekingAt = null;
    Object.assign(state, { stalls: 0, stallAt: null, stallMs: 0, seeks: 0, slowestSeekMs: 0 });
    resetClock();
  }
  function ready() {
    active = true;
    resetClock();
  }
  video.addEventListener('timeupdate', progress);
  video.addEventListener('waiting', waiting);
  video.addEventListener('playing', () => {
    if (state.stallAt != null) { closeStall(true); stableAt = clock(); }
  });
  video.addEventListener('play', () => {
    if (summarySent && state.canplayed) { begin(); ready(); }
    resetClock();
  });
  video.addEventListener('pause', () => { closeStall(); resetClock(); });
  video.addEventListener('seeking', () => {
    if (!active) return;
    closeStall();
    seekingAt = clock();
    resetClock();
  });
  video.addEventListener('seeked', () => {
    if (!active) return;
    if (seekingAt != null) {
      const seekMs = Math.round(clock() - seekingAt);
      state.seeks++;
      state.slowestSeekMs = Math.max(state.slowestSeekMs, seekMs);
      if (seekMs >= 1500) log({ event: 'slow_seek', seekMs });
    }
    seekingAt = null;
    resetClock();
  });
  return { begin, ready, check, summary };
}

// 方向键长按时在同一个目标上累加，松键或停顿后只定位一次。
export function createKeySeek(video, show, delay = 160) {
  let target = null, timer;
  function cancel() {
    clearTimeout(timer);
    target = null;
  }
  function commit() {
    const next = target;
    cancel();
    if (next != null && video.readyState >= 1) video.currentTime = next;
  }
  function step(seconds) {
    if (video.readyState < 1) return;
    const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
    target = Math.max(0, Math.min(limit, (target ?? video.currentTime) + seconds));
    show(target);
    clearTimeout(timer);
    timer = setTimeout(commit, delay);
  }
  return { step, cancel, commit };
}

// 看视频实际前进了多久。等待缓冲、长定位与暂停不累计无声时间。
// 媒体切换（含手动选轨和本地封装）后，原生解码计数会从头开始。
export function monitorNativeAudio(video, { signal, log, fallback, enabled, clock = () => performance.now() }) {
  let playing = false, lastPosition = 0, played = 0, decided = false, startedAt = clock();
  function reset() {
    playing = decided = false;
    played = 0;
    startedAt = clock();
  }
  function sample() {
    if (!playing || decided || video.paused || video.ended || video.seeking || video.readyState < 3) return;
    const now = video.currentTime || 0;
    const delta = Math.max(0, now - lastPosition) / (video.playbackRate || 1);
    lastPosition = now;
    const bytes = video.webkitAudioDecodedByteCount;
    if (!Number.isFinite(bytes)) return;
    if (bytes > 0) {
      decided = true;
      log({ event: 'audio_decoded', audioBytes: bytes, waitMs: Math.round(clock() - startedAt) });
      return;
    }
    played += delta;
    if (played >= 5 && !video.muted && video.volume !== 0 && enabled()) {
      decided = true;
      fallback();
    }
  }
  video.addEventListener('loadstart', reset, { signal });
  video.addEventListener('playing', () => {
    playing = true;
    lastPosition = video.currentTime || 0;
    sample();
  }, { signal });
  for (const event of ['pause', 'waiting', 'seeking', 'ended']) {
    video.addEventListener(event, () => { playing = false; }, { signal });
  }
  video.addEventListener('timeupdate', sample, { signal });
}
