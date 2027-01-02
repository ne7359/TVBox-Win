'use strict';

const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream');
const { fragmentTimeline } = require('../../lib/media/fragment-time');
const { isBackendProxyStreamUrl, streamURL } = require('./runtime');
const { json } = require('./http');

// 网盘 MKV 只读一次，保留原视频流，将指定音轨转为 Chromium 可直接播放的 AAC。
// 输入固定为本机可定位的 MKV 代理。关闭或跳转时下游断开会一起停止子进程。
async function remuxMkv(res, target, params, component) {
  if (!isBackendProxyStreamUrl(target)) return json(res, 400, { error: '需要网盘原画地址' });
  const position = Number(params.get('ss'));
  const track = Number(params.get('track'));
  if (!Number.isFinite(position) || position < 0 || !Number.isInteger(track) || track < 0 || track > 999) {
    return json(res, 400, { error: '定位或音轨无效' });
  }
  const ff = await component.ensure();
  if (res.destroyed) return;
  if (!ff) return json(res, 503, { error: '本地解码组件不可用' });
  const input = streamURL(target, params.get('headers'), true);
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-copyts',
    '-f', 'matroska', '-probesize', '4194304', '-analyzeduration', '2000000', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '0:a:' + track, '-map_metadata', '-1', '-map_chapters', '-1',
    '-c:v', 'copy', ...(params.get('codec') === 'hevc' ? ['-tag:v', 'hvc1'] : []),
    '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '160k',
    '-avoid_negative_ts', 'disabled', '-movflags', '+frag_keyframe+empty_moov+default_base_moof+delay_moov+negative_cts_offsets',
    '-frag_duration', '500000', '-f', 'mp4', 'pipe:1'
  ];
  const child = spawn(ff, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  require('./decoder-input').feedDecoder(child,input,position);
  let cancelled = false;
  res.on('close', () => {
    cancelled = !res.writableFinished;
    if (child.exitCode === null && !child.killed) child.kill();
  });
  child.stderr.resume();
  child.on('error', () => { if (!res.destroyed) res.destroy(); });
  child.on('exit', code => {
    if (code && !cancelled) {
      console.warn('[Remux] FFmpeg 退出', code);
      if (!res.destroyed) res.destroy();
    }
  });
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
  res.flushHeaders();
  pipeline(child.stdout, fragmentTimeline(), res, err => {
    if (err && !cancelled && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.warn('[Remux] 分片读取失败');
  });
}

module.exports = { remuxMkv };
