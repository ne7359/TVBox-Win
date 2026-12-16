'use strict';
// Only these private origins can resolve to an application pipe. Never pass a
// socketPath supplied by a subscription or by a renderer to node:http.
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const ENGINE = 'http://tvbox-engine.invalid';
const GATEWAY = 'http://tvbox-gateway.invalid';
// Windows 用命名管道；macOS/Linux 用 /tmp 下的 Unix socket（路径须短，避免超长）
const prefix = process.platform === 'win32'
  ? '\\\\.\\pipe\\TVBoxWin-' + randomUUID()
  : '/tmp/TVBoxWin-' + randomUUID();
const pipes = new Map([[ENGINE, prefix + '-engine'], [GATEWAY, prefix + '-media']]);
function socketPath(url) {
  return pipes.get(new URL(url).origin);
}
function request(url, options, cb) {
  const u = new URL(url);
  const pipe = pipes.get(u.origin);
  if (!pipe) return (u.protocol === 'https:' ? https : http).request(u, options, cb);
  const headers = { ...options.headers, host: u.host };
  return http.request({ ...options, agent: false, socketPath: pipe,
    path: u.pathname + u.search, headers }, cb);
}
function get(url, options, cb) {
  const req = request(url, options, cb);
  req.end();
  return req;
}
module.exports = { ENGINE, GATEWAY, request, get, socketPath };
