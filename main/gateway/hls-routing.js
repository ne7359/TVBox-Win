'use strict';

const http = require('node:http');
const transport = require('../../lib/transport');

// 内部源仅允许播放代理，不能将配置、账号等非媒体路由注册给播放器。
function mediaUrl(value) {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password &&
      (!transport.socketPath(u) || /^\/spider\/[^/]+\/(?:\d+\/)?proxy\//i.test(u.pathname));
  } catch { return false; }
}

const control = /^(?:host|connection|keep-alive|te|trailer|upgrade|transfer-encoding|content-length|range|if-range|accept-encoding|proxy-.*|forwarded|x-forwarded-.*)$/i;
const publicField = /^(?:user-agent|referer|origin|accept|accept-language)$/i;

// 清单、预加载和正式播放采用相同的头部范围。站点私有字段只在原站使用。
// 内置悦悦的媒体跳转另外需要其公开播放标记。
function hlsHeaders(serialized, from, to = from) {
  const source = new URL(from);
  const same = source.origin === new URL(to).origin;
  const yueyue = source.origin === transport.ENGINE &&
    /^\/spider\/wexYueYue\/(?:\d+\/)?proxy\/yueyue\//i.test(source.pathname);
  const fields = JSON.parse(serialized || '{}');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw Error('Invalid media headers');
  const result = Object.create(null);
  for (const [name, value] of Object.entries(fields)) {
    if (control.test(name) || (!same && !publicField.test(name) && !(yueyue && /^badci$/i.test(name)))) continue;
    if (!['string', 'number'].includes(typeof value)) throw Error('Invalid media header value');
    http.validateHeaderName(name);
    http.validateHeaderValue(name, String(value));
    result[name] = String(value);
  }
  return JSON.stringify(result);
}

module.exports = { mediaUrl, hlsHeaders };
