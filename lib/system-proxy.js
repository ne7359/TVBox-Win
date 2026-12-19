'use strict';
const { execFile } = require('node:child_process');

// 仅取手动 HTTP 代理。按协议分别配置时优先选用 HTTPS 目标对应的 CONNECT 代理。
function parseSystemProxy(output) {
  if (!/^\s*ProxyEnable\s+REG_DWORD\s+(?:0x0*1|1)\s*$/im.test(output)) return null;
  const value = output.match(/^\s*ProxyServer[ \t]+REG_SZ[ \t]+(.+)$/im)?.[1].trim();
  if (!value) return null;
  let address = value;
  if (value.includes('=')) {
    const byProtocol = new Map();
    for (const item of value.split(';')) {
      const match = item.trim().match(/^(https?)\s*=\s*(\S+)$/i);
      if (match) byProtocol.set(match[1].toLowerCase(), match[2]);
    }
    address = byProtocol.get('https') || byProtocol.get('http') || '';
  }
  const parts = address.match(/^(?:http:\/\/)?(\[[\da-f:.]+\]|[\w.-]+):(\d{1,5})$/i);
  if (!parts || Number(parts[2]) < 1 || Number(parts[2]) > 65535) return null;
  return 'http://' + parts[1] + ':' + parts[2];
}

function readSystemProxy(run = execFile) {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  return new Promise(resolve => {
    // reg query 一次只接受一个 /v。一次读取整键，避免两次查询跨越一次配置变更。
    run('reg.exe', ['query', key], { encoding: 'utf8', timeout: 3000, windowsHide: true },
      (error, stdout) => resolve(error ? null : parseSystemProxy(stdout)));
  });
}

module.exports = { parseSystemProxy, readSystemProxy };
