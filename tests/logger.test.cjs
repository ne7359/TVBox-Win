'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const logger = require('../main/logger');
const { parseConfigBuffer } = require('../lib/sources/config');

test('日志开关、等级过滤、统一格式与脱敏生效', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-logger-'));
  t.after(() => {
    logger.configure({});
    logger.setRoot('');
    fs.rmSync(root, { recursive: true, force: true });
  });
  logger.setRoot(root);
  logger.configure({ logEnabled: true, logLevel: 'info' });

  assert.equal(logger.writeMain('debug', '[Test] hidden-debug', { component: 'Test' }), false);
  assert(logger.writeMain('info', '[Source] 图片+base64 已提取 https://secret.example/path?token=private', { component: 'Source' }));
  assert(logger.writeMain('warn', '[Net] Cookie: private-cookie'));
  assert(logger.writeMain('error', '[Crash] private failure'));
  assert(logger.writeLine('backend', 'info', JSON.stringify({ time: 1, level: 'info', event: 'backend', message: 'ready' })));

  const mainFile = path.join(root, 'logs', 'main.log');
  const text = fs.readFileSync(mainFile, 'utf8');
  assert.match(text, /\[INFO\] \[Source\] 图片\+base64 已提取/);
  assert.match(text, /\[WARN\] \[Net\]/);
  assert.match(text, /\[ERROR\] \[Crash\]/);
  assert(!text.includes('hidden-debug'));
  assert(!text.includes('secret.example'));
  assert(!text.includes('private-cookie'));
  assert.match(fs.readFileSync(path.join(root, 'logs', 'backend.log'), 'utf8'), /"level":"info"/);

  logger.configure({ logEnabled: true, logLevel: 'warn' });
  assert.equal(logger.writeMain('info', '[Source] filtered-info'), false);
  assert(logger.writeMain('warn', '[Source] kept-warn'));
  logger.configure({ logEnabled: true, logLevel: 'debug' });
  assert(logger.writeMain('debug', '[Test] kept-debug'));

  const before = fs.statSync(mainFile).size;
  logger.configure({ logEnabled: false, logLevel: 'debug' });
  assert.equal(logger.writeMain('error', '[Crash] disabled-error'), false);
  assert.equal(fs.statSync(mainFile).size, before);
  assert.deepEqual(logger.normalizeConfig({ logEnabled: false, logLevel: 'invalid' }), { enabled: false, level: 'info' });
});

test('图片与 base64 兼容提取只产生日志通知，不再进入界面异常列表', () => {
  const config = { sites: [{ key: 'demo', name: '示例', type: 1, api: 'https://example.test/vod' }] };
  const payload = Buffer.from(JSON.stringify(config), 'utf8').toString('base64');
  const result = parseConfigBuffer(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(payload, 'ascii')]), 'image/jpeg');
  assert.deepEqual(result.config, config);
  assert.deepEqual(result.warnings, []);
  assert.match(result.notices.join('\n'), /图片\+base64.*已自动提取配置/);

  const plain = parseConfigBuffer(Buffer.from(payload, 'ascii'), 'text/plain');
  assert.deepEqual(plain.config, config);
  assert.deepEqual(plain.warnings, []);
  assert.match(plain.notices.join('\n'), /base64.*已自动解码/);

  assert.throws(() => parseConfigBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'image/jpeg'), /图片而非配置/);
});
