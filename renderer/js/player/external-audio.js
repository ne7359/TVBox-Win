import { toast } from '../ui.js';
import { isHlsUrl } from '../spider.js';

// ===================== 外置音频引擎（EAC3/DTS/AC3 本地解码） =====================
// 浏览器解不了的音轨：网关用 ffmpeg 把音轨转 PCM 裸流，这里用 Web Audio
// 与 <video> 同步播放（视频轨仍走原画元素；元素本身无声，不会双音）。
// 同步策略：每批按媒体时刻（pts）排期——网关让 PCM 领先画面约 6s 产出
// （见 main/gateway/media.js 的 PCM_BURST_SEC），排期耗尽 / seek / pause 后重开流
// PCM 流自然结束时，视频距片尾不足此秒数才算「到片尾」（须大于 PCM 领先量）
const EXT_AUDIO_END_SLACK = 12;
const EXT_AUDIO_MAX_FAILS = 3;                 // 断流续拉次数上限
const EXT_AUDIO_OK_BYTES = 48000 * 4 * 10;     // 至少 10 秒的音频实际完成排期才重置失败计数
// 起流后这么久仍没有任何声音排期 → 判定本流挂住，重开（原画冷启动要等 ffmpeg 读
// 头部+索引+定位三次串行请求，实测 27GB 文件首字节约 4s，慢网更久——阈值留足余量）
const EXT_AUDIO_SILENT_MS = 30000;
export function createExternalAudio({ video, S, currentRawUrl, log = () => {}, notify = toast }) {
  let listeners;
  const ExtAudio = {
    on: false, gen: 0, ctrl: null, ctx: null, gain: null, hold: false, coolTimer: 0, fails: 0, retryTimer: 0, streamAt: 0, eof: false,
    nextStart: 0, srcs: [], syncTimer: 0,
    async start() {
      if (ExtAudio.on) return;
      const raw = currentRawUrl();
      if (!raw || isHlsUrl(raw)) return;
      listeners?.abort();
      listeners = new AbortController();
      const { signal } = listeners;
      if (video.readyState < 3) {
        // 视频缓冲饥饿时不抢会话（PCM 与视频是两条夸克会话，实测并发时视频被
        // 饿死 22s+）——等视频 playing 后再启动本地解码
        const go = () => ExtAudio.start();
        video.addEventListener('playing', go, { once: true, signal });
        video.addEventListener('canplay', go, { once: true, signal });
        return;
      }
      ExtAudio.on = true;
      ExtAudio.gen++;
      ExtAudio.fails = 0;
      try { ExtAudio.ctx = ExtAudio.ctx || new AudioContext(); } catch (e) { ExtAudio.on = false; return; }
      // Chromium autoplay 政策：无用户手势创建的 AudioContext 会被挂起，
      // 且 resume() 的 promise 此时可能永不 settle（实测引擎卡死在起跑线、
      // 后续全不执行）——手势监听先行 + 超时竞速，绝不阻塞
      const kick = () => { if (ExtAudio.ctx && ExtAudio.ctx.state === 'suspended') ExtAudio.ctx.resume().catch(() => {}); };
      video.addEventListener('click', kick, { signal });
      video.addEventListener('keydown', kick, { signal });
      if (ExtAudio.ctx.state === 'suspended') {
        await Promise.race([ExtAudio.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
        if (signal.aborted) return;
      }
      if (ExtAudio.ctx.state === 'suspended') {
        notify('已启用本地音频解码，点击一次画面即可听到声音', 'warn', 6000);
      } else {
        notify('已启用本地音频解码', 'warn', 3200);
      }
      if (!ExtAudio.gain) { ExtAudio.gain = ExtAudio.ctx.createGain(); ExtAudio.gain.connect(ExtAudio.ctx.destination); }
      ExtAudio.gain.gain.value = video.muted ? 0 : video.volume;
      ExtAudio.resync();
      ExtAudio.syncTimer = setInterval(() => ExtAudio.checkSync(), 2500);
    },
    async stream(ss, gen) {
      if (!ExtAudio.on || gen !== ExtAudio.gen || ExtAudio.hold || video.paused || video.seeking) return;
      const raw = currentRawUrl();
      const myCtrl = ExtAudio.ctrl = new AbortController();
      const signal = myCtrl.signal;
      const current = () => ExtAudio.on && gen === ExtAudio.gen && !signal.aborted && ExtAudio.ctrl === myCtrl;
      let streamBytes = 0, scheduledBytes = 0;   // 已读取的旧数据不等于已排期的声音
      ExtAudio.lastPcmAt = ExtAudio.streamAt = Date.now();   // 从请求发出开始计时，覆盖等不到响应头的情况
      try {
        const index = Math.max(0, S.audioIdx || 0);
        const u = `/api/audio_pcm?track=${index}&rate=${video.playbackRate || 1}&url=${encodeURIComponent(raw)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader))}&ss=${ss.toFixed(3)}`;
        const r = await fetch(u, { signal });
        if (!current()) return;
        if (!r.ok || String(r.headers.get('content-type') || '').includes('json')) {
          const j = await r.json().catch(() => ({}));
          if (!current()) return;
          log({ event: 'audio_stop', kind: 'http', httpStatus: r.status });
          notify(`本地音频解码不可用：${j.error || 'HTTP ' + r.status}`, 'warn', 4000);
          ExtAudio.stop(); return;
        }
        const reader = r.body.getReader();
        const ctx = ExtAudio.ctx;
        ExtAudio.nextStart = 0;
        // 起流时刻的画面/音频时钟快照：供「时钟走过一段再排期」的判定使用
        const v0 = video.currentTime || 0;
        const a0 = ctx ? ctx.currentTime : 0;
        const BYTES_PER_SEC = 48000 * 4; // s16le 48k 立体声
        // 复用 250ms 的小缓冲，任意分包都只做一次拷贝，包括跨包的半个采样。
        const batch = new Uint8Array(BYTES_PER_SEC / 4);
        let filled = 0;
        const dispatch = async usable => {
          if (!current()) return false;
          if (video.readyState < 3) {
            // 视频缓冲不足：主动断 PCM 让路，playing 后重开（当前视频位置续播）
            try { myCtrl.abort(); } catch (e) {}
            ExtAudio.killSrcs();
            ExtAudio.streamAt = 0;
            video.addEventListener('playing', () => {
              if (ExtAudio.ctrl === myCtrl) ExtAudio.resync();
            }, { once: true, signal: listeners.signal });
            return false;
          }
          // 画面/音频时钟还没走起来时按它排期，声音会整体排早或晚出：等时钟走过一段
          // 再对齐（最多 5s）
          for (let waited = 0; current() && waited < 5000 && !ExtAudio.clockReady(v0, a0); waited += 100) {
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!current()) return false;
          // 本批 PCM 的媒体位置（秒）= ss + 已流过字节 / 字节率。
          // 慢冷启动下数据到达时视频早已走过 ss——过期批次直接丢弃，
          // 直到追上视频当前位置才开始调度（修复：漂移超限→重开流→更慢
          // 的死循环，实测原画冷启动 10-30s 必触发）
          const pts = ss + streamBytes / BYTES_PER_SEC;
          const vnow = (video.currentTime || 0) - (Number(S.trackPrefs?.audioOffset) || 0);
          const stale = pts + usable / BYTES_PER_SEC < vnow - 0.15;
          streamBytes += usable;
          if (!stale) {
            scheduledBytes += ExtAudio.feed(batch, usable, pts) || 0;
            if (scheduledBytes >= EXT_AUDIO_OK_BYTES) ExtAudio.fails = 0;
          }
          return true;
        };
        while (current()) {
          const { done, value } = await reader.read();
          if (!current()) return;
          if (done) break;
          ExtAudio.lastPcmAt = Date.now();
          let offset = 0;
          while (offset < value.length) {
            const take = Math.min(value.length - offset, batch.length - filled);
            batch.set(value.subarray(offset, offset + take), filled);
            filled += take;
            offset += take;
            if (filled === batch.length) {
              if (!await dispatch(filled)) return;
              filled = 0;
            }
          }
        }
        if (filled >= 4 && !await dispatch(filled - filled % 4)) return;
        if (!current()) return;
        if (ExtAudio.nearVideoEnd()) ExtAudio.eof = true;
        else ExtAudio.retry('eof', scheduledBytes);
      } catch (e) {
        if (current()) ExtAudio.retry('network', scheduledBytes);
      }
    },
    // 网络异常与提前 EOF 共享重试上限。暂停、拖动和换集必须连同延时任务一起撤销。
    retry(kind, bytes) {
      if (ExtAudio.retryTimer) return;
      ExtAudio.fails = bytes >= EXT_AUDIO_OK_BYTES ? 1 : ExtAudio.fails + 1;
      if (ExtAudio.fails > EXT_AUDIO_MAX_FAILS) {
        log({ event: 'audio_stop', kind });
        notify('本地音频解码连续失败，已停止重试，可切换极速或转码线路播放', 'err', 6500);
        ExtAudio.stop();
        return;
      }
      log({ event: 'audio_retry', kind });
      if (kind === 'silent') return ExtAudio.resync();
      const ctrl = ExtAudio.ctrl;
      ExtAudio.retryTimer = setTimeout(() => {
        ExtAudio.retryTimer = 0;
        // 网络抖动恢复后取消原本的缺音重开，不中断已重新排期的声音。
        if (kind === 'underflow' && ExtAudio.nextStart > ExtAudio.ctx.currentTime + 0.05) return;
        if (ctrl === ExtAudio.ctrl && !ctrl.signal.aborted) ExtAudio.resync();
      }, 1500 * ExtAudio.fails);
    },
    feed(all, usable, pts) {
      const ctx = ExtAudio.ctx;
      const rate = video.playbackRate || 1;
      const vnow = (video.currentTime || 0) - (Number(S.trackPrefs?.audioOffset) || 0);
      // 过期前缀按样本裁掉：追上来的第一批从画面当前位置（留调度余量）处出声。
      // 原先整批从头播——首批比画面晚最多一批（约 1s），下一批才对齐
      const from = Math.min(Math.floor(usable / 4), Math.max(0, Math.ceil((vnow + 0.15 * rate - pts) * 48000)));
      const n = Math.floor(usable / 4) - from;
      if (n <= 0) return;
      const buf = ctx.createBuffer(2, n, 48000);
      const L = buf.getChannelData(0), R = buf.getChannelData(1);
      // Windows x64 为小端，交错双声道可以直接读取有符号 16 位采样。
      const samples = new Int16Array(all.buffer, all.byteOffset, usable / 2);
      for (let i = 0, j = from * 2; i < n; i++, j += 2) {
        L[i] = samples[j] / 32768;
        R[i] = samples[j + 1] / 32768;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      // 按画面时钟的排期：视频走到本批媒体位置（首批 = 裁剪后的起点）的那一刻——
      // 冷启动/追上来的延迟再长也精确对齐，而不是把落后那段声音立即播出
      const delaySec = (pts + from / 48000 - vnow) / rate;
      const ideal = ctx.currentTime + Math.min(Math.max(delaySec, 0.12), 30);
      // 接续上一批的尾巴：批间无缝。AudioContext 与画面两套时钟各读一次，两次读数间
      // 几毫秒的抖动若逐批独立按画面排期，就会变成批间的空洞/重叠（实测每处 2~9ms、
      // 每秒一次的细碎声）。偏差在容忍范围内时接续，并用播放速率微调把它吸收掉——本批
      // 放完时回到画面时钟。小偏差（<80ms，双向随机的读数抖动）每批只吸收 1/4：速率
      // 变化 ≤0.25%（约 4 音分）听不出，余量结转到下一批；大偏差（画面时钟确实走慢/
      // 走快了）一步到位，≤1.5%。偏差过大（画面卡顿 / 上一批已放完）才重新锚定
      const prevEnd = ExtAudio.nextStart;
      const drift = prevEnd ? ideal - prevEnd : Infinity;
      let when = ideal, playRate = rate;
      if (Number.isFinite(drift) && prevEnd > ctx.currentTime + 0.005 && Math.abs(drift) < 0.25) {
        when = prevEnd;
        playRate = Math.max(rate * 0.985, Math.min(rate * 1.015, buf.duration / (buf.duration / rate + drift * (Math.abs(drift) < 0.08 ? 0.25 : 1))));
      }
      ExtAudio.nextStart = when + buf.duration / playRate;
      if (ExtAudio.streamAt) {
        log({ event: 'audio_ready', track: Math.max(0, S.audioIdx || 0), waitMs: Date.now() - ExtAudio.streamAt });
        ExtAudio.streamAt = 0;
      }
      src.playbackRate.value = playRate;
      src.connect(ExtAudio.gain);
      src.start(when);
      ExtAudio.srcs.push(src);
      src.onended = () => { const i = ExtAudio.srcs.indexOf(src); if (i >= 0) ExtAudio.srcs.splice(i, 1); };
      return n * 4;
    },
    checkSync() {
      if (!ExtAudio.on || !ExtAudio.ctx || ExtAudio.ctx.state !== 'running' || video.paused || video.seeking || ExtAudio.retryTimer || ExtAudio.eof) return;
      // 让路中：画面并未停（stalled 时缓冲里还有存货会继续播，不会再触发 playing）
      // → 巡检发现画面健康即转入恢复冷却，否则 hold 永久为真、本集再不出声
      if (ExtAudio.hold) {
        if (!video.paused && video.readyState >= 3) ExtAudio.release();
        return;
      }
      // 缓冲耗尽（追赶播放进度）：重开流补齐
      if (ExtAudio.nextStart && ExtAudio.nextStart < ExtAudio.ctx.currentTime + 0.05) {
        // 短时抖动不重建 FFmpeg，持续没有 PCM 数据才计一次恢复。
        if (Date.now() - ExtAudio.lastPcmAt > 3000) ExtAudio.retry('underflow', 0);
        return;
      }
      // 起流后迟迟没有任何声音排期（上游挂起 / 解码卡住）：nextStart 还是 0，上面
      // 那条耗尽判定永远不触发——原先会一直无声到换集。画面在正常播放才重开；
      // 连续几条流都颗粒无收则停用并提示（不给一条死流无限续命）
      if (!ExtAudio.nextStart && ExtAudio.streamAt && Date.now() - ExtAudio.streamAt > EXT_AUDIO_SILENT_MS &&
          !video.paused && video.readyState >= 3) {
        ExtAudio.retry('silent', 0);
      }
    },
    // 视频重新具备稳定缓冲后尽快恢复音频，避免每次抖动后固定静音 10 秒。
    release() {
      if (!ExtAudio.on || !ExtAudio.hold || ExtAudio.coolTimer || video.paused || video.seeking) return;
      ExtAudio.coolTimer = setTimeout(() => {
        ExtAudio.coolTimer = 0;
        if (video.paused || video.seeking || video.readyState < 3) return;
        ExtAudio.hold = false;
        ExtAudio.resync();
      }, video.readyState >= 4 ? 350 : 1200);
    },
    resync() {
      if (!ExtAudio.on || !ExtAudio.gain || ExtAudio.hold || video.paused || video.seeking) return;
      ExtAudio.cut();
      if (video.readyState < 3) { ExtAudio.hold = true; return; }
      const offset = Number(S.trackPrefs?.audioOffset) || 0;
      ExtAudio.stream(Math.max(0, (video.currentTime || 0) - offset - 0.3), ExtAudio.gen);
    },
    killSrcs() {
      for (const s of ExtAudio.srcs) { try { s.stop(); } catch (e) {} }
      ExtAudio.srcs = [];
      ExtAudio.nextStart = 0;
    },
    // 视频是否已临近片尾（时长未知也按到片尾算：不做无依据的续拉）
    nearVideoEnd() {
      const d = video.duration;
      return !isFinite(d) || d <= 0 || d - (video.currentTime || 0) < EXT_AUDIO_END_SLACK;
    },
    // 画面/音频时钟是否已从起流时刻（v0/a0 快照）走过一段：play 之后首帧解码、AudioContext
    // 新建/恢复后输出起跑都有延迟，这期间 currentTime 停在原处或还会再顿一下，按它给
    // 声音排期会整体排早/晚出。只比起流快照、不靠定时器巡检（后台窗口定时器会被节流）
    clockReady(v0, a0) {
      if (video.readyState < 3 || video.paused) return true;   // 画面未就绪/暂停：不以画面时钟为准
      const ctx = ExtAudio.ctx;
      return video.currentTime - v0 >= 0.3 && (!ctx || ctx.state !== 'running' || ctx.currentTime - a0 >= 0.1);
    },
    // 掐掉在途 PCM 流与已排期的声音，引擎保持启用（暂停/让路用）
    cut() {
      clearTimeout(ExtAudio.retryTimer);
      ExtAudio.retryTimer = 0;
      ExtAudio.eof = false;
      ExtAudio.streamAt = 0;
      ExtAudio.ctrl?.abort();
      ExtAudio.ctrl = null;
      ExtAudio.killSrcs();
    },
    stop() {
      listeners?.abort();
      if (!ExtAudio.on && !ExtAudio.ctx) return;
      ExtAudio.on = false;
      ExtAudio.gen++;
      ExtAudio.cut();
      clearInterval(ExtAudio.syncTimer);
      ExtAudio.hold = false;
      clearTimeout(ExtAudio.coolTimer); ExtAudio.coolTimer = 0;
      if (ExtAudio.ctx) { try { ExtAudio.ctx.suspend(); } catch (e) {} }
    }
  };
  // 视频真正耗尽时让出独立的 PCM 请求，恢复后重开。
  const hold = () => {
    if (!ExtAudio.on || ExtAudio.hold || video.readyState >= 3 || video.seeking || video.paused) return;
    ExtAudio.hold = true;
    ExtAudio.cut();
  };
  video.addEventListener('seeking', () => {
    if (!ExtAudio.on) return;
    clearTimeout(ExtAudio.coolTimer);
    ExtAudio.coolTimer = 0;
    ExtAudio.hold = false;
    ExtAudio.cut();
  });
  video.addEventListener('seeked', () => { if (ExtAudio.on) ExtAudio.resync(); });
  video.addEventListener('stalled', hold);
  video.addEventListener('waiting', hold);
  // 暂停即掐 PCM 流：否则 ffmpeg 照常按播放速度产出，暂停多久就白拉多久的
  // 视频流；恢复播放（play）时从当前位置重开
  video.addEventListener('pause', () => {
    if (!ExtAudio.on || !ExtAudio.ctx) return;
    try { ExtAudio.ctx.suspend(); } catch (e) {}
    ExtAudio.cut();
  });
  video.addEventListener('play', () => { if (ExtAudio.on && ExtAudio.ctx) { try { ExtAudio.ctx.resume(); } catch (e) {} ExtAudio.resync(); } });
  video.addEventListener('playing', () => ExtAudio.release());
  video.addEventListener('ratechange', () => { if (ExtAudio.on) ExtAudio.resync(); });
  video.addEventListener('volumechange', () => { if (ExtAudio.on && ExtAudio.gain) ExtAudio.gain.gain.value = video.muted ? 0 : video.volume; });
  video.addEventListener('ended', () => ExtAudio.stop());
  return ExtAudio;
}
