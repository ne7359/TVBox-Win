'use strict';

// 后端以 chunked 返回时，TCP 分包与 HTTP 分块没有对应关系。
// 只保留不完整的长度行或分隔符，数据片段直接交给下游。
function createChunkDecoder(write, end) {
  let line = '';
  let state = 'size';
  let remaining = 0;
  const lineLimit = 8192;
  return data => {
    let pos = 0;
    while (pos < data.length && state !== 'done') {
      if (state === 'data') {
        const n = Math.min(remaining, data.length - pos);
        write(data.subarray(pos, pos + n));
        pos += n;
        remaining -= n;
        if (!remaining) state = 'separator';
        continue;
      }
      const nl = data.indexOf(10, pos);
      const stop = nl < 0 ? data.length : nl;
      if (line.length + stop - pos > lineLimit) throw Error('chunk header too long');
      line += data.toString('latin1', pos, stop);
      if (nl < 0) return;
      pos = nl + 1;
      if (!line.endsWith('\r')) throw Error('invalid chunk terminator');
      const value = line.slice(0, -1);
      line = '';
      if (state === 'separator') {
        if (value) throw Error('invalid chunk separator');
        state = 'size';
      } else if (state === 'trailer') {
        if (!value) {
          state = 'done';
          end();
        }
      } else {
        const hex = value.split(';', 1)[0].trim();
        if (!/^[0-9a-f]+$/i.test(hex)) throw Error('invalid chunk size');
        remaining = Number.parseInt(hex, 16);
        if (!Number.isSafeInteger(remaining)) throw Error('invalid chunk size');
        state = remaining ? 'data' : 'trailer';
      }
    }
  };
}

module.exports = { createChunkDecoder };
