import { $, el } from '../ui.js';
import { logInfo } from '../logger.js';

function rate(bits) {
  const value = Number(bits) || 0;
  if (!(value > 0)) return '测量中';
  return value >= 1e6 ? (value / 1e6).toFixed(1) + ' Mbps' : Math.round(value / 1000) + ' kbps';
}

function hlsRows(hls) {
  if (!hls) return [];
  const level = [hls.level, hls.bandwidth ? rate(hls.bandwidth) : ''].filter(Boolean).join(' · ');
  return [
    ['HLS 模式', hls.auto ? '自动' : '已锁定'],
    ['HLS 当前档位', level || '—'],
    ['HLS 带宽估算', rate(hls.bandwidth)],
    ['HLS 自动恢复', `${hls.networkRetries || 0} 次网络 · ${hls.mediaRecoveries || 0} 次解码`]
  ];
}

export function infoPanel(video, state, details, onOffset) {
  const panel = $('#playInfo');
  const data = el('div', { class: 'info-rows' });
  const close = el('button', { class: 'btn sm', onclick: () => toggle() }, '关闭');
  const sub = el('input', { type: 'number', min: -15, max: 15, step: 0.1, title: '正值延后显示' });
  const audio = el('input', { type: 'number', min: -3, max: 3, step: 0.1, title: '适用于 libmpv 和 FFmpeg 本地音频，正值延后播放' });
  panel.append(el('div', { class: 'row' }, el('strong', { class: 'grow' }, '播放信息'), close), data,
    el('label', {}, '字幕延时（秒）', sub), el('label', {}, '本地音频延时（秒）', audio));
  for (const [key, input] of [['subOffset', sub], ['audioOffset', audio]]) {
    input.onchange = () => {
      const n = Math.max(+input.min, Math.min(+input.max, +input.value || 0));
      input.value = n;
      onOffset(key, n);
    };
  }
  let lastTransfer, speed, timer, cache = 0, frames, frameTime, fps = 0;
  async function update() {
    const q = video.getVideoPlaybackQuality();
    const t = performance.now();
    if (frameTime && t - frameTime >= 500) fps = Math.max(0, (q.totalVideoFrames - frames) * 1000 / (t - frameTime));
    frames = q.totalVideoFrames; frameTime = t;
    const d = details();
    const decoded = (video.webkitVideoDecodedByteCount || 0) + (video.webkitAudioDecodedByteCount || 0);
    const stallMs = (state.stallMs || 0) + (state.stallAt != null ? t - state.stallAt : 0);
    const rows = [
      ['播放内核', state.mpv ? 'libmpv · '+(state.hwdec && state.hwdec!=='no' ? state.hwdec : '软件解码') : 'Chromium'],
      ...(state.mpv && state.hlsGateway ? [['HLS 取流', '本机网关']] : []),
      ...(state.mpv ? [['画面输出', state.mpv.canvas.dataset.surface==='d3d11' ? 'D3D11 共享纹理' : state.mpv.canvas.dataset.surface==='iosurface' ? 'IOSurface 共享纹理' : state.mpv.canvas.dataset.surface==='rgbx' ? '软件渲染' : '初始化中']] : []),
      ...(state.mpv && /^(pq|hlg)$/i.test(state.transfer) ? [['片源动态范围','HDR · '+state.transfer.toUpperCase()]] : []),
      ...(state.mpv && state.cacheMiB ? [['原生缓存上限',state.cacheMiB+' MiB']] : []),
      ...(state.mpv && state.dragMetrics ? [['拖动预读',
        ({start:'准备中',expand:'读取中',commit:'等待接管',hit:'已复用',discard:'已取消'})[state.dragMetrics.action] +
        ' · ' + ((state.dragMetrics.ready||0)/1048576).toFixed(1) + ' MiB']] : []),
      ['播放线路', d.line || '—'],
      ['封装', state.hlsMode ? 'HLS' : state.mediaContainer?.toUpperCase() || '自动'],
      ...hlsRows(d.hls),
      ['视频', [d.codec, video.videoWidth ? video.videoWidth + ' × ' + video.videoHeight : '—'].filter(Boolean).join(' · ')],
      ['实时帧率', fps.toFixed(1) + ' fps'],
      ['丢帧 / 总帧', q.droppedVideoFrames + ' / ' + q.totalVideoFrames],
      ['音轨', state.audioTracks?.[Math.max(0, state.audioIdx)]?.codec || '默认'],
      ['音频解码', state.mpv ? 'libmpv' : d.local ? (d.scheduled ? 'PCM 已排期' : '等待 PCM') : video.webkitAudioDecodedByteCount > 0 ? '已解码' : '等待数据'],
      ['音频输出', state.mpv ? 'libmpv' : state.remuxActive ? '原画 · FFmpeg AAC' : d.local ? 'FFmpeg · PCM' : '系统解码'],
      ['字幕', d.sub || '关闭'],
      ['已缓冲', Math.max(0, d.buffered - video.currentTime).toFixed(1) + ' 秒'],
      ['网关流量', speed == null ? '采样中' : speed.toFixed(2) + ' MiB/s'],
      ['卡顿', (state.stalls || 0) + ' 次 · ' + (stallMs / 1000).toFixed(1) + ' 秒'],
      ['视频首帧', state.frameMs ? (state.frameMs / 1000).toFixed(2) + ' 秒' : '—'],
      ['网关流缓存', (cache / 1048576).toFixed(1) + ' MiB'],
      ['已解码数据', (decoded / 1048576).toFixed(1) + ' MiB'],
      ['线路解析', state.resolveMs != null ? (state.resolveMs / 1000).toFixed(2) + ' 秒' + (state.fromCache ? ' · 缓存' : '') : '—'],
      ...(state.preparedBytes ? [['切集前已缓存', (state.preparedBytes / 1048576).toFixed(2) + ' MiB']] : []),
      ...(d.nextBytes ? [['下一集已缓存', (d.nextBytes / 1048576).toFixed(2) + ' MiB' +
        (d.preloadStatus ? ' · ' + d.preloadStatus : '')]] :
        d.preloadStatus ? [['下一集预加载', d.preloadStatus]] : []),
      ['媒体加载', state.mediaMs != null ? (state.mediaMs / 1000).toFixed(2) + ' 秒' : '—'],
      [state.gen > 1 ? '本次起播' : '点击到可播放', state.startMs != null ? (state.startMs / 1000).toFixed(2) + ' 秒' : '加载中']
    ];
    data.replaceChildren(...rows.map(([a, b]) => el('div', {}, el('span', {}, a), el('strong', {}, b))));
    audio.disabled = !d.local && !state.mpv;
    if (document.activeElement !== sub) sub.value = state.trackPrefs?.subOffset || 0;
    if (document.activeElement !== audio) audio.value = state.trackPrefs?.audioOffset || 0;
    try {
      const info = await (await fetch('/api/stream/cache-info')).json();
      cache = info.bytes;
      if (lastTransfer && t > lastTransfer.t) speed = (info.streamBytes - lastTransfer.bytes) * 1000 / (t - lastTransfer.t) / 1048576;
      lastTransfer = { bytes: info.streamBytes, t };
    } catch {}
  }
  function toggle() {
    panel.classList.toggle('hidden');
    clearInterval(timer);
    if (!panel.classList.contains('hidden')) {
      frameTime = 0; lastTransfer = null; speed = null; fps = 0;
      update(); timer = setInterval(update, 1000);
    }
  }
  $('#btnInfo').onclick = toggle;
  const pin = $('#btnPin');
  if (window.tvboxNative?.pin) pin.onclick = async() => {
    const active = await window.tvboxNative.pin();
    pin.querySelector('span').textContent = pin.title = active ? '取消置顶' : '置顶';
    pin.setAttribute('aria-pressed', String(active));
    logInfo('Player', active ? '窗口已置顶' : '已取消置顶');
  };
  else pin.hidden = true;
  return toggle;
}
