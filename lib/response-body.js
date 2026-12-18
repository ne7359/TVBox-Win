'use strict';
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const brotli = promisify(zlib.brotliDecompress);
const MAX_DECODED = 32 * 1024 * 1024;

// 订阅、源站文本和在线字幕使用同一解压上限，视频和音频字节流不经过这里。
async function decodeBody(body, encoding, limit = MAX_DECODED) {
  const enc = String(encoding || '').trim().toLowerCase();
  const decode = enc === 'gzip' || enc === 'x-gzip' ? gunzip
    : enc === 'deflate' ? inflate : enc === 'br' ? brotli : null;
  if (!decode) return body;
  try {
    return await decode(body, { maxOutputLength: limit });
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('解压后响应过大', { cause: error });
    }
    // 部分站点实际返回普通文本但仍声明压缩，保留原有兼容处理。
    return body;
  }
}

module.exports = { decodeBody };
