'use strict';

const { swapMp4AudioTrack, swapMkvAudioTrack } = require('../../lib/media-inspector');

const MAX_HEAD = 8 * 1024 * 1024;
const isMkv = b => b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3;

// 只对播放器显式选轨后的文件头改写。用于嗅探的精确小范围、非首段均原样返回。
function audioSelection(req) {
  if (req.method !== 'GET' || !req.url.includes('audio_track=')) return null;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=0-(\d*)$/i.exec(range);
    if (!m || (m[1] && Number(m[1]) < 131072)) return null;
  }
  const index = new URL(req.url, 'http://localhost').searchParams.get('audio_track');
  return /^\d{1,3}$/.test(index || '') ? Number(index) : null;
}

// 改写只作用于本次响应，缓存和字幕收集器始终接收原始字节。
function swapHeader(buf, index) {
  if (index == null || buf.length < 8) return buf;
  try {
    const swap = isMkv(buf) ? swapMkvAudioTrack : swapMp4AudioTrack;
    const out = swap(buf, index);
    if (out?.length === buf.length) return out;
  } catch { /* 头部不完整时保留原始数据，避免中断视频。 */ }
  return buf;
}

// 返回需要累积的字节数。MP4 的 moov 位于文件尾时直接透传 mdat。
function headerSize(buf) {
  if (isMkv(buf)) return 256 * 1024;
  let offset = buf.readUInt32BE(0) === 0x89504e47 ? 8 : 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    if (type === 'mdat') return 0;
    if (size === 1) {
      if (offset + 16 > buf.length) return offset + 16;
      size = Number(buf.readBigUInt64BE(offset + 8));
      if (size < 16) return 0;
    }
    if (size < 8 || offset + size > MAX_HEAD) return 0;
    if (type === 'moov') return offset + size;
    offset += size;
  }
  return Math.min(MAX_HEAD, Math.max(offset + 8, buf.length * 2));
}

function createAudioHeader(index) {
  if (index == null) return null;
  let chunks = [], total = 0, needed = 64;
  function finish() {
    if (!chunks || !total) return null;
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    chunks = null;
    return swapHeader(buf, index);
  }
  function write(chunk) {
    if (!chunks) return chunk;
    chunks.push(chunk);
    total += chunk.length;
    if (total < needed) return null;
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    needed = headerSize(buf);
    if (needed && total < needed && total < MAX_HEAD) {
      chunks = [buf];
      return null;
    }
    chunks = null;
    return needed ? swapHeader(buf, index) : buf;
  }
  return { write, finish };
}

module.exports = { audioSelection, createAudioHeader, swapHeader };
