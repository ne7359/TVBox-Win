// 网盘原画与本地转换的音频共享一个 MediaSource，浏览器负责同步和倍速。
// 只在容器、视频编码与解码能力明确支持时使用。其他资源保留原生播放路径。
export function remuxFormat(codec, supported = type => globalThis.MediaSource?.isTypeSupported(type)) {
  const hevc = codec === 'V_MPEGH/ISO/HEVC';
  if (!hevc && codec !== 'V_MPEG4/ISO/AVC') return null;
  const codecs = hevc ? ['hvc1.2.4.L153.B0', 'hvc1.1.6.L120.B0'] : ['avc1.640028'];
  for (const name of codecs) {
    const mime = 'video/mp4; codecs="' + name + ',mp4a.40.2"';
    if (supported(mime)) return { mime, codec: hevc ? 'hevc' : 'avc' };
  }
  return null;
}

function waitFor(target, event, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const finish = e => {
      target.removeEventListener(event, finish);
      target.removeEventListener('error', finish);
      signal.removeEventListener('abort', finish);
      if (e.type === event) resolve();
      else reject(signal.reason || Error('媒体分片无法加载'));
    };
    target.addEventListener(event, finish);
    target.addEventListener('error', finish);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function containing(ranges, t) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= t + 0.04 && ranges.end(i) >= t) return ranges.end(i);
  }
  return 0;
}

export function createRemuxPlayer(video, { starting, ready, fallback }) {
  let session, seekTimer;
  function stop() {
    clearTimeout(seekTimer);
    if (!session) return;
    const previous = session;
    session = null;
    previous.controller.abort();
    clearTimeout(previous.timer);
    URL.revokeObjectURL(previous.url);
  }
  function fail(reason) {
    if (!session) return;
    const position = session.pending ? session.position : video.currentTime;
    const paused = session.pending ? session.paused : video.paused;
    stop();
    fallback(position, paused, reason);
  }

  async function stream(job) {
    const { options, controller, source, position } = job;
    const { signal } = controller;
    const params = new URLSearchParams({
      url: options.raw, headers: JSON.stringify(options.headers), track: options.track,
      ss: position.toFixed(3), codec: options.format.codec
    });
    await waitFor(source, 'sourceopen', signal);
    const sb = source.addSourceBuffer(options.format.mime);
    source.duration = options.duration;
    const response = await fetch('/api/stream/remux?' + params, { signal });
    if (!response.ok || !response.body) throw Error('remux unavailable');
    const reader = response.body.getReader();
    // 用实际码率限制向前缓存，避免高码率 4K 读满 SourceBuffer。
    let bytes = 0, firstTime, ahead = 20;
    async function change(action) {
      action();
      await waitFor(sb, 'updateend', signal);
    }
    while (!signal.aborted) {
      const t = job.pending ? position : video.currentTime;
      if (sb.buffered.length) {
        const start = sb.buffered.start(0);
        const end = sb.buffered.end(sb.buffered.length - 1);
        firstTime ??= start;
        if (end > firstTime + 0.4) {
          // 目标约 48 MiB，低码率最多 20 秒，高码率至少 3 秒。
          ahead = Math.min(20, Math.max(3, 48 * 1024 * 1024 * (end - firstTime) / Math.max(bytes, 1)));
        }
        if (!job.pending && start < t - Math.min(16, ahead)) {
          await change(() => sb.remove(0, t - Math.min(8, ahead / 2)));
        }
        if (job.pending && start > position + 2) throw Error('invalid seek offset');
      }
      if (containing(sb.buffered, t) > t + (video.paused ? Math.min(6, ahead) : ahead)) {
        await new Promise(resolve => { setTimeout(resolve, 250); });
        continue;
      }
      const { value, done } = await reader.read();
      if (signal.aborted) return;
      if (done) {
        if (!sb.buffered.length || sb.buffered.end(sb.buffered.length - 1) < options.duration - 2) {
          throw Error('incomplete stream');
        }
        source.endOfStream();
        return;
      }
      bytes += value.byteLength;
      try {
        await change(() => sb.appendBuffer(value));
      } catch (e) {
        if (e.name !== 'QuotaExceededError' || !sb.buffered.length || sb.buffered.start(0) >= t - 2) throw e;
        await change(() => sb.remove(0, t - 1));
        await change(() => sb.appendBuffer(value));
      }
    }
  }

  function open(options, position, paused) {
    stop();
    const source = new MediaSource();
    const controller = new AbortController();
    const { signal } = controller;
    const url = URL.createObjectURL(source);
    const job = session = { options, position, paused, controller, source, url, pending: true };
    starting(position);
    job.timer = setTimeout(() => { if (session === job) fail('timeout'); }, 25000);
    video.addEventListener('loadedmetadata', () => {
      if (position > 0) video.currentTime = position;
    }, { once: true, signal });
    video.addEventListener('canplay', () => {
      if (!job.pending || Math.abs(video.currentTime - position) > 0.5) return;
      clearTimeout(job.timer);
      job.pending = false;
      ready(position, paused);
    }, { signal });
    video.addEventListener('seeking', () => {
      const target = video.currentTime;
      clearTimeout(seekTimer);
      if ((job.pending && Math.abs(target - position) < 0.1) || containing(video.buffered, target)) return;
      // 跳出已缓冲区时从目标附近的关键帧重新读取，旧的 FFmpeg 进程随请求关闭。
      seekTimer = setTimeout(() => {
        if (!signal.aborted && !containing(video.buffered, target)) open(options, target, job.pending ? paused : video.paused);
      }, 120);
    }, { signal });
    stream(job).catch(() => { if (!signal.aborted) fail('stream'); });
    video.src = url;
  }
  return { open, stop, fail, get position() { return session?.pending ? session.position : video.currentTime; } };
}
