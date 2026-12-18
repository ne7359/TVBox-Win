const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSystemProxy, readSystemProxy } = require('../main/system-proxy');

const output = (server, enabled = '0x1') =>
  ['HKEY_CURRENT_USER\\Software\\Example', '    ProxyEnable    REG_DWORD    ' + enabled,
    '    ProxyServer    REG_SZ    ' + server, '    ProxyOverride    REG_SZ    <local>', ''].join('\r\n');

test('系统代理查询只传一个注册表键，查询失败保留原有的候选回退', async () => {
  const result = await readSystemProxy((exe, args, opts, cb) => {
    assert.equal(exe, 'reg.exe');
    assert.deepEqual(args, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    assert(opts.windowsHide && opts.timeout > 0);
    cb(null, output('127.0.0.1:9123'));
  });
  assert.equal(result, 'http://127.0.0.1:9123');
  assert.equal(await readSystemProxy((exe, args, opts, cb) => cb(Error('failed'), output('localhost:3128'))), null);
});

test('系统代理区分手动代理、分协议配置、禁用、仅 PAC 及无效地址', () => {
  assert.equal(parseSystemProxy(output('http=first:80; https=second:3128; socks=other:80')), 'http://second:3128');
  assert.equal(parseSystemProxy(output('http=localhost:8099')), 'http://localhost:8099');
  assert.equal(parseSystemProxy(output('http://[::1]:8080')), 'http://[::1]:8080');
  assert.equal(parseSystemProxy(output('localhost:3128', '0x0')), null);
  assert.equal(parseSystemProxy('AutoConfigURL    REG_SZ    http://example.invalid/proxy.pac'), null);
  for (const value of ['', 'socks=localhost:1080', 'localhost:0', 'localhost:65536', 'foo', 'invalid address:4567']) {
    assert.equal(parseSystemProxy(output(value)), null);
  }
});
