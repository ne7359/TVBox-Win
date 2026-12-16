// 媒体相关接口共用同一回环流和出网配置，文字字幕统一逐行输出。
const { inspectMediaTracks } = require('../../lib/media-inspector');
const { extractSubtitleTrack } = require('../../lib/mkv-sub-extractor');
const shareSub = require('../../lib/share-subtitle');
const onlineSub = require('../../lib/online-subtitle');
const childProcess = require('child_process');
const bridge = require('../backend-bridge');
const { runtime, streamURL, isBackendProxyStreamUrl } = require('./runtime');
const { validUrl, json } = require('./http');
const audioComponent = require('../ffmpeg')(() => runtime.dataRoot);

// 网关主进程的嗅探器/提取器直连出网与解析侧（后端走代理）不同出口——
// 夸克转码 CDN 直链绑定解析出口 IP，出口不一致一律 412。入口处激活
// proxy-preload（幂等），使嗅探/提取的 CDN 请求与解析同出口
const gatewayPreload = require('../../lib/proxy-preload');
// 出网配置只在变化时激活一次：getProxyInfo 每次读盘（host-alias.json 等），
// setupOutbound 会整体重建 Agent——挂在嗅探/提取请求热路径上既浪费又有
// 旧 Agent socket 空转的副作用
let _gwOutboundKey = null;
function syncGatewayOutbound() {
  try {
    const info = bridge.getProxyInfo(runtime.dataRoot);
    const key = `${info.proxy}|${info.alias}|${info.bypass}|${info.directHosts}`;
    if (key === _gwOutboundKey) return;
    _gwOutboundKey = key;
    console.log('[GW-OUT] proxy=' + (info.proxy || '无') + ' alias=' + (info.alias || '无').slice(0, 40));
    gatewayPreload.setupOutbound(info);
  } catch (e) {}
}

// ---------- ffmpeg 本地音频解码组件 ----------
// EAC3/DTS/AC3 浏览器解不了：ffmpeg 把音轨转 PCM 裸流，Web Audio 播放。
// 获取顺序：系统 PATH → <dataRoot>/tools/ffmpeg.exe → npmmirror 镜像自动下载
// PCM 供数节奏：起跑追赶 + 领先后按播放速度产出。不能用 ffmpeg -re（严格 1 倍速）：
// ffmpeg 起跑比画面晚 S 秒，PCM 就永远落后 S 秒——渲染层只能整批丢弃，实测
// 音画偏移 1.2s 且 15s 后彻底断声。先以 PCM_CATCHUP_RATE 倍速追赶，领先实时
// PCM_BURST_SEC 后降到 1 倍速：暂停读 stdout，ffmpeg 阻塞在写管道上即停止拉流
const PCM_CATCHUP_RATE = 2.5;
const PCM_BURST_SEC = 6;
const PCM_BURST_HYST = 1;                // 追平后的放行粒度（秒）：约每秒一批，免得频繁起停
const PCM_BYTES_PER_SEC = 48000 * 4;     // s16le 48k 立体声

function startPcm(res, target, searchParams) {
  const ss = Math.max(0, Number(searchParams.get('ss') || 0) || 0);
  const index = Number(searchParams.get('track'));
  const track = Number.isInteger(index) && index >= 0 && index <= 999 ? index : 0;
  const rate = Math.min(4, Math.max(0.25, Number(searchParams.get('rate')) || 1));
  audioComponent.ensure().then(ff => {
    if (res.destroyed) return;
    if (!ff) return json(res, 200, { error: 'ffmpeg 不可用' });
    const inner = streamURL(target, searchParams.get('headers'), true);
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-copyts', '-i', 'pipe:0',
      ...(ss > 0 ? ['-ss', String(ss)] : []),
      '-map', '0:a:' + track, '-ac', '2', '-ar', '48000',
      '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'
    ];
    const child = childProcess.spawn(ff, args, { windowsHide: true });
    require('./decoder-input').feedDecoder(child,inner,ss);
    child.stderr.on('data', (c) => { try { console.log(`[AudioPCM] ffmpeg: ${String(c).trim().slice(0, 200)}`); } catch (e) {} });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    res.flushHeaders();   // 首段 PCM 可能要等（冷启动/上游重试）：响应头先发出，客户端不必等到首个数据字节
    // 供数节奏与客户端背压共用一道闸：任一未放开就不读 stdout
    const bornAt = Date.now();
    const crossSec = PCM_BURST_SEC / (PCM_CATCHUP_RATE - 1);   // 追赶结束时刻：此后领先额度恒为 PCM_BURST_SEC
    let sent = 0, peerFull = false, paceWait = false, paceTimer = null;
    const gate = () => { if (peerFull || paceWait) child.stdout.pause(); else child.stdout.resume(); };
    const clearPace = () => { clearTimeout(paceTimer); };
    child.stdout.on('data', (c) => {
      if (res.destroyed) return;
      sent += c.length;
      if (!res.write(c)) { peerFull = true; gate(); }
      // 已产出时长超出领先额度：按额度增长速度算出回落时刻，到点再放行
      // PCM 字节代表媒体时间，按实际倍速折算成播放所需的墙钟时间。
      const produced = sent / PCM_BYTES_PER_SEC / rate;
      const due = produced <= PCM_CATCHUP_RATE * crossSec ? produced / PCM_CATCHUP_RATE : produced - PCM_BURST_SEC;
      const waitMs = (due - (Date.now() - bornAt) / 1000) * 1000 - PCM_BURST_HYST * 1000;
      if (waitMs > 0 && !paceWait) {
        paceWait = true;
        gate();
        paceTimer = setTimeout(() => { paceWait = false; paceTimer = null; gate(); }, waitMs + 10);
      }
    });
    res.on('drain', () => { peerFull = false; gate(); });
    // 收尾只认管道读完：进程 exit 时管道里往往还有没读完的数据（限速暂停时
    // 更多），按 exit 收尾会丢片尾（实测约 0.4s）
    const finish = () => { if (!res.destroyed && !res.writableEnded) res.end(); };
    child.stdout.on('end', () => { clearPace(); finish(); });
    child.stdout.on('close', () => { clearPace(); finish(); });
    child.on('error', () => { clearPace(); finish(); });
    child.on('exit', (code) => {
      clearPace();
      paceWait = false;   // 进程已结束：不再限速，放行余量（客户端背压仍生效）
      gate();
      // 非零退出 = 解码/读流失败：对渲染层只是一条「自然结束」的 PCM 流，必须落日志
      try { if (code) console.log(`[AudioPCM] ffmpeg 异常退出 code=${code}`); } catch (e) {}
    });
    res.on('close', () => { clearPace(); try { child.kill(); } catch (e) {} });
  });
}

function subtitleStream(res, start) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no'
  });
  const controller = new AbortController();
  const { signal } = controller;
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  const sendLine = (obj) => {
    if (signal.aborted || res.writableEnded) return;
    try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {}
  };
  const onBlocks = blocks => { if (blocks?.length) sendLine({ type: 'blocks', blocks }); };
  const onProgress = (done, total) => sendLine({ type: 'progress', done, total });
  start(onBlocks, onProgress, signal)
    .then(({ name, codec, format, cues, text }) => sendLine({ type: 'done', name, codec, format, cues, text }))
    .catch(err => sendLine({ type: 'error', error: err.message || String(err) }))
    .finally(() => { if (!signal.aborted && !res.writableEnded) res.end(); });
}

function handleMedia(res, pathname, searchParams) {
  syncGatewayOutbound();
  if (pathname === '/api/subtitle/online') {
    const input = {
      title: searchParams.get('title') || '', ep: searchParams.get('ep') || '',
      duration: Number(searchParams.get('duration')), series: searchParams.get('series') === '1',
      translate: searchParams.get('translate') === '1'
    };
    return subtitleStream(res, (onBlocks, _onProgress, signal) => onlineSub.resolveOnlineSubtitle({ ...input, signal }, onBlocks));
  }
  if (pathname === '/api/subtitle/share') {
    return shareSub.resolveShareSubtitle({
    provider: searchParams.get('provider') || 'quark',
    shareId: searchParams.get('shareId') || '',
    stoken: searchParams.get('stoken') || '',
    fid: searchParams.get('fid') || '',
    subFid: searchParams.get('subFid') || '',
    subToken: searchParams.get('subToken') || '',
    videoName: searchParams.get('name') || ''
    }).then(out => json(res, 200, out))
      .catch(err => json(res, 200, { subs: [], error: err.message || String(err) }));
  }
  const target = searchParams.get('url');
  if (!target) return json(res, 400, { error: 'Missing url parameter' });
  if (pathname === '/api/audio_pcm') return startPcm(res, target, searchParams);
  let headers = {};
  try { headers = JSON.parse(searchParams.get('headers') || '{}') || {}; } catch {}
  const viaStream = streamURL(target, JSON.stringify(headers));
  if (pathname === '/api/media_tracks') {
    return inspectMediaTracks(viaStream, headers).then(meta => json(res, 200, meta))
      .catch(err => json(res, 200, { success: false, audioTracks: [], subtitleTracks: [], error: err.message }));
  }
  if (!validUrl(target)) return json(res, 400, { error: 'Invalid url parameter' });
  const track = searchParams.get('track');
  return subtitleStream(res, (onBlocks, onProgress, signal) =>
    extractSubtitleTrack(viaStream, headers, track ? Number(track) : null, {
      onBlocks, onProgress, signal, pan: isBackendProxyStreamUrl(target),
      continuousUrl: streamURL(target, JSON.stringify(headers), true)
    }));
}

module.exports = { handleMedia, audioComponent };
