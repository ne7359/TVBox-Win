'use strict';

const { mp4Boxes, mp4Find } = require('../../lib/media/mp4-subtitles');
const { readHeader, videoCues } = require('./seek-index');
const MiB = 1024 * 1024;

// 按视频时间表找到目标之前的关键帧和所在的文件块。只取预读提示，绝不改变播放器定位。
function mp4Offset(buf, moov, seconds) {
  for (const track of mp4Boxes(buf, moov.off + moov.hdr, moov.off + moov.size)) {
    if (track.btype !== 'trak' || track.truncated) continue;
    const find = (...names) => mp4Find(buf, track.off + track.hdr, track.off + track.size, ['mdia', ...names]);
    const type = find('hdlr');
    if (!type || buf.toString('ascii', type[0] + 8, type[0] + 12) !== 'vide') continue;
    const [mdhd] = find('mdhd');
    const scale = buf.readUInt32BE(mdhd + (buf[mdhd] === 1 ? 20 : 12));
    if (!scale) return;
    const table = (name, size) => {
      const box = find('minf', 'stbl', name);
      if (!box) return;
      const [base, end] = box;
      const count = buf.readUInt32BE(base + 4);
      if (count > 100000 || base + 8 + count * size > end || end > buf.length) return;
      return { count, at: i => base + 8 + i * size };
    };
    const times = table('stts', 8), sync = table('stss', 4), chunks = table('stsc', 12);
    const offsets = table('stco', 4), positions = offsets || table('co64', 8);
    if (!times || !chunks || !positions) return;
    let ticks = seconds * scale, sample = 1;
    for (let i = 0; i < times.count; i++) {
      const at = times.at(i), n = buf.readUInt32BE(at), delta = buf.readUInt32BE(at + 4);
      if (!delta) return;
      if (ticks < n * delta) { sample += Math.floor(ticks / delta); break; }
      ticks -= n * delta;
      sample += n;
      if (i + 1 === times.count) return;
    }
    if (sync) {
      let key = 1;
      for (let i = 0; i < sync.count; i++) {
        const id = buf.readUInt32BE(sync.at(i));
        if (id > sample) break;
        key = id;
      }
      sample = key;
    }
    for (let i = 0; i < chunks.count; i++) {
      const at = chunks.at(i), first = buf.readUInt32BE(at), per = buf.readUInt32BE(at + 4);
      const next = i + 1 === chunks.count ? positions.count + 1 : buf.readUInt32BE(chunks.at(i + 1));
      if (!first || !per || next <= first || next > positions.count + 1) return;
      const n = (next - first) * per;
      if (sample <= n) {
        const p = positions.at(first - 1 + Math.floor((sample - 1) / per));
        return offsets ? buf.readUInt32BE(p) : Number(buf.readBigUInt64BE(p));
      }
      sample -= n;
    }
  }
}

// 只读取已知的 moov 或 Cues 位置，不按平均码率猜测拖动点，也不扫描整个文件。
async function episodeOffset(head, total, seconds, read) {
  const mkv = readHeader(head, total);
  if (mkv) {
    const buf = mkv.index < head.length ? head.subarray(mkv.index) : await read(mkv.index, 2 * MiB);
    return seconds && buf ? videoCues(buf, mkv)?.(seconds)?.offset : undefined;
  }
  if (head.toString('ascii', 4, 8) !== 'ftyp') return;
  let buf = head;
  for (let pass = 0; pass < 2; pass++) {
    let tail;
    for (const box of mp4Boxes(buf, 0, buf.length)) {
      if (box.btype === 'moov' && !box.truncated) return seconds ? mp4Offset(buf, box, seconds) : undefined;
      if (box.btype === 'mdat' && box.truncated) tail = box.off + box.size;
    }
    if (pass || !tail || tail < head.length || tail >= total) return;
    buf = await read(tail, 2 * MiB);
    if (!buf) return;
  }
}

module.exports = { episodeOffset };
