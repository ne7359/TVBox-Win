'use strict';

const { Transform } = require('node:stream');
const { mp4Boxes, mp4Find } = require('./mp4-subtitles');

// FFmpeg 在随机定位后将起点写入空编辑段。Chromium 的 MSE 忽略该段，
// 因此把它转成每轨的绝对解码时间。两条轨各自换算，保留音画时间差。
function readOffsets(box) {
  const offsets = new Map();
  const find = (parent, ...names) => mp4Find(box, parent.off + parent.hdr, parent.off + parent.size, names)?.[0];
  const value = pos => box.readUInt32BE(pos + (box[pos] ? 20 : 12));
  const movie = { off: 0, hdr: 8, size: box.length };
  const scale = value(find(movie, 'mvhd'));
  for (const track of mp4Boxes(box, 8, box.length)) {
    if (track.btype !== 'trak') continue;
    const edit = find(track, 'edts', 'elst');
    if (edit == null || box.readUInt32BE(edit + 4) < 2) continue;
    const wide = box[edit] === 1;
    const empty = wide ? box.readBigInt64BE(edit + 16) === -1n : box.readInt32BE(edit + 12) === -1;
    if (!empty) continue;
    const delay = wide ? Number(box.readBigUInt64BE(edit + 8)) : box.readUInt32BE(edit + 8);
    const timebase = value(find(track, 'mdia', 'mdhd'));
    const id = value(find(track, 'tkhd'));
    const ticks = Math.round(delay * timebase / scale);
    if (!Number.isSafeInteger(ticks)) throw Error('Invalid track delay');
    offsets.set(id, BigInt(ticks));
    // 保持 box 长度不变，分片内的数据位置无需重新计算。
    box.write('free', find(track, 'edts') - 4, 'ascii');
  }
  return offsets;
}

function alignFragment(box, offsets) {
  for (const track of mp4Boxes(box, 8, box.length)) {
    if (track.btype !== 'traf') continue;
    const start = track.off + track.hdr, end = track.off + track.size;
    const [head] = mp4Find(box, start, end, ['tfhd']);
    const offset = offsets.get(box.readUInt32BE(head + 4));
    if (!offset) continue;
    const [base] = mp4Find(box, start, end, ['tfdt']);
    if (box[base] === 1) box.writeBigUInt64BE(box.readBigUInt64BE(base + 4) + offset, base + 4);
    else box.writeUInt32BE(box.readUInt32BE(base + 4) + Number(offset), base + 4);
  }
}

// 仅处理本地 FFmpeg 产生的 fMP4。单独攒齐元数据，mdat 视频数据边读边传。
function fragmentTimeline() {
  const header = Buffer.alloc(8);
  let filled = 0, remaining = 0, meta, type;
  let offsets = new Map();
  return new Transform({
    transform(chunk, _, callback) {
      try {
        let pos = 0;
        while (pos < chunk.length) {
          if (!remaining) {
            const n = chunk.copy(header, filled, pos, pos + 8 - filled);
            pos += n;
            filled += n;
            if (filled < 8) break;
            filled = 0;
            type = header.toString('ascii', 4, 8);
            const size = header.readUInt32BE(0);
            if (size < 8) throw Error('Invalid fragment size');
            remaining = size - 8;
            if (type === 'moov' || type === 'moof') {
              if (size > 2 * 1024 * 1024) throw Error('Oversized fragment metadata');
              meta = Buffer.alloc(size);
              header.copy(meta);
            } else this.push(Buffer.from(header));
          }
          const take = Math.min(chunk.length - pos, remaining);
          if (meta) chunk.copy(meta, meta.length - remaining, pos, pos + take);
          else if (take) this.push(chunk.subarray(pos, pos + take));
          pos += take;
          remaining -= take;
          if (!remaining && meta) {
            if (type === 'moov') offsets = readOffsets(meta);
            else alignFragment(meta, offsets);
            this.push(meta);
            meta = null;
          }
        }
        callback();
      } catch (e) { callback(e); }
    },
    flush(callback) { callback(filled || remaining ? Error('Incomplete fragment') : null); }
  });
}

module.exports = { fragmentTimeline };
