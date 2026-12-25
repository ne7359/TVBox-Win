'use strict';
const {PassThrough} = require('node:stream');

const active = new Set();
const MiB = 1024 * 1024;

// 补取的两段都必须来自同一个不可变版本。不能把 200 的整片当成区间或拼入半个响应。
async function loadRange(readRange, start, end, total, etag, signal) {
  const response = await readRange(start, end, etag, signal);
  const h = response.headers;
  const size = end - start + 1;
  if (signal.aborted || response.statusCode !== 206 || h.etag !== etag ||
      h['content-range'] !== 'bytes ' + start + '-' + end + '/' + total ||
      Number(h['content-length']) !== size || h['content-encoding']) {
    response.destroy();
    throw Error('分片范围或版本不一致');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > size) throw Error('分片超过声明长度');
    chunks.push(chunk);
  }
  if (bytes !== size) throw Error('分片不完整');
  return Buffer.concat(chunks, size);
}

// 仅处理播放器明确标记的点播正片。始终先把原响应交给播放器，额外读取失败不阻塞原流。
function accelerateTail(source, {duration, group, signal, readRange}) {
  const headers = source.headers;
  const total = Number(headers['content-length']);
  const etag = headers.etag;
  if (!readRange || !group || signal.aborted || source.statusCode !== 200 ||
      !Number.isFinite(duration) || duration < 1 || duration > 12 ||
      !Number.isSafeInteger(total) || total < MiB || total > 4 * MiB ||
      headers['content-encoding'] || headers['accept-ranges'] !== 'bytes' ||
      !/^video\/mp2t(?:;|$)/i.test(headers['content-type']) || !/^"[^"\r\n]+"$/.test(etag)) return source;

  const first = Math.floor(total / 3), middle = Math.floor(total * 2 / 3);
  const out = new PassThrough();
  const controller = new AbortController();
  let sent = 0, tail = null, finished = false, held = false;
  function release() {
    if (held) active.delete(group);
    held = false;
  }
  const timer = setTimeout(async () => {
    if (finished || active.has(group) || active.size >= 3 || out.writableNeedDrain ||
        sent >= first || sent >= total * 0.70 * 1.1 / duration) return;
    active.add(group);
    held = true;
    try {
      const parts = await Promise.all([
        loadRange(readRange, first, middle - 1, total, etag, controller.signal),
        loadRange(readRange, middle, total - 1, total, etag, controller.signal)
      ]);
      if (finished) return;
      tail = Buffer.concat(parts);
      completeFromTail();
    } catch {
      controller.abort();
      release();
    }
  }, 700);

  function end(error, remaining) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    release();
    signal.removeEventListener('abort', cancel);
    controller.abort();
    source.unpipe(out);
    source.removeListener('data', count);
    if (!source.readableEnded) source.destroy();
    if (error) out.destroy(error);
    else if (!out.destroyed) out.end(remaining);
    tail = null;
  }
  function completeFromTail() {
    if (tail && sent >= first && sent < total) end(null, tail.subarray(sent - first));
  }
  function count(chunk) {
    sent += chunk.length;
    completeFromTail();
  }
  function cancel() {
    if (!out.destroyed) out.destroy();
    end();
  }
  signal.addEventListener('abort', cancel, {once:true});
  out.once('close', cancel);
  source.once('error', err => end(err));
  source.once('end', () => end());
  source.once('close', () => {
    if (!finished && !source.readableEnded) end(Error('视频分片连接提前关闭'));
  });
  // pipe 的 data 处理先于计数器，交接处跨过的重叠字节已写入 out，不能再发。
  source.pipe(out, {end:false});
  source.on('data', count);
  return out;
}

module.exports = {accelerateTail};
