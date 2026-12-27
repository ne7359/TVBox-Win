const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compactBackendLog, playbackLog, playbackLogLevel, logPreview, createStreamStats, redact } = require('../main/diagnostics');

test('高频推流和健康检查按时间窗口合并，不保留带有签名的播放地址', () => {
  let now = 10;
  const lines = [];
  const sink = compactBackendLog(line => lines.push(line), () => now);
  for (let i = 0; i < 100; i++) {
    const reqId = 'req-' + i;
    sink.line(JSON.stringify({ reqId, time: now, req: { url: '/spider/muou/' + (i % 2 ? '3/' : '') + 'proxy/baidu/privatevalue?pst=privatevalue' } }));
    now += 500;
    sink.line(JSON.stringify({ reqId, time: now, res: { statusCode: 206 }, msg: i === 5 ? 'stream closed prematurely' : 'request completed' }));
  }
  sink.line(JSON.stringify({ reqId: 'detail', req: { url: '/spider/muou/detail?token=privatevalue' }, time: now }));
  sink.line(JSON.stringify({ reqId: 'detail', res: { statusCode: 200 }, responseTime: 2281, time: now + 2281 }));
  sink.line('[QuarkPlay] api.request.start {"step":"api.request.start","params":{"pwd_id":"privatevalue"}}');
  sink.flush();
  assert(!lines.join('').includes('privatevalue'));
  const events = lines.map(line => JSON.parse(line));
  assert.equal(events.length, 4);
  const summary = events.find(e => e.event === 'requests');
  assert.equal(summary.count, 100);
  assert.equal(summary.completed, 99);
  assert.equal(summary.earlyClose, 1);
  assert.equal(summary.maxMs, 500);
  assert.equal(summary.level, 'info');
  assert.equal(events.find(e => e.event === 'early_close').level, 'warn');
  assert(events.some(e => e.route === 'spider/muou/detail' && e.ms === 2281));
  assert(events.some(e => e.event === 'early_close'));
});

test('夸克目录诊断只记录分页和文件计数，不保留目录名及凭证', () => {
  const lines = [];
  const sink = compactBackendLog(line => lines.push(JSON.parse(line)));
  sink.line('[QuarkPlay] ' + JSON.stringify({ step:'share.detail.page.ok', depth:4, page:3,
    listCount:21, total:221, fileCount:'private', stoken:'private', path:'private', shareId:'private' }));
  sink.flush();
  assert.equal(lines[0].depth,4);
  assert.equal(lines[0].page,3);
  assert.equal(lines[0].listCount,21);
  assert.equal(lines[0].total,221);
  assert(!JSON.stringify(lines).includes('private'));
});

test('播放日志只保留允许的字段和数字，丢弃直链、异常正文和请求头', () => {
  const d = playbackLog({ event: 'play_ok', session: 'test', durationMs: 1300.3, site: 'https://example.test/key', stage: 'buffer',
    pan: true, headers: { Cookie: 'privatevalue' }, readyMs: 1599.7, msg: 'raw', url: 'unknown', mediaMs: NaN }, '1.6.6');
  assert.deepEqual(d, { version: '1.6.6', event: 'play_ok', session: 'test', durationMs: 1300, stage: 'buffer', pan: true, readyMs: 1600 });
  assert(!redact('ffmpeg http://127.0.0.1/video?pst=privatevalue').includes('privatevalue'));
  assert(!redact('/spider/muou/3/proxy/baidu/privatevalue').includes('privatevalue'));
  assert.deepEqual(playbackLog({ event: 'audio_decoded', audioBytes: 512, audio: 'privatevalue' }, 'test'),
    { version: 'test', event: 'audio_decoded', audioBytes: 512 });
  assert(!redact('Cookie: privatevalue').includes('privatevalue'));
  assert.equal(playbackLogLevel({ event: 'play_fail' }), 'error');
  assert.equal(playbackLogLevel({ event: 'mpv_fallback' }), 'warn');
  assert.equal(playbackLogLevel({ event: 'play_ok' }), 'info');
  assert.equal(playbackLogLevel({ event: 'remux_frame' }), 'debug');
});

test('HLS 恢复日志与预览保留错误枚举、状态码和独立重试次数，过滤其他内容', () => {
  const stamp = '[2026-12-12T17:11:22.000Z] ';
  const version = '1.7.33';
  for (const [action, httpStatus, hlsAttempt] of [['retry', 0, 1], ['verification', 403, 0],
    ['switch-line', 404, 0], ['escalate', 502, 3], ['recover-media', 0, 2]]) {
    const event = { event: 'hls_recovery', attempt: 7, type: 'networkError', details: 'fragLoadError',
      action, httpStatus, hlsAttempt };
    const clean = playbackLog({ ...event, url: 'https://example.test/private', headers: { Cookie: 'private' },
      response: { text: 'private' }, networkDetails: { statusText: 'private' } }, version);
    assert.deepEqual(clean, { version, ...event });
    const preview = logPreview('play-debug.log', stamp + JSON.stringify(clean));
    assert.deepEqual(JSON.parse(preview.slice(stamp.length)), clean);
  }
  assert.deepEqual(playbackLog({ event: 'hls_recovery', action: 'private', type: 'privateError',
    details: 'https://example.test/private', httpStatus: 123456, hlsAttempt: -1 }, version),
    { version, event: 'hls_recovery' });
  assert.deepEqual(playbackLog({ event: 'play_ok', action: 'retry', type: 'networkError',
    details: 'keyLoadError', hlsAttempt: 1 }, version), { version, event: 'play_ok' });
});

test('HLS 日志白名单覆盖当前打包的错误枚举', () => {
  const Hls = require('../renderer/assets/hls.min.js');
  for (const type of Object.values(Hls.ErrorTypes)) {
    assert.equal(playbackLog({ event: 'hls_recovery', type }).type, type);
  }
  for (const details of Object.values(Hls.ErrorDetails)) {
    assert.equal(playbackLog({ event: 'hls_recovery', details }).details, details);
  }
});

test('设置窗口读取旧日志时隐藏地址、账号字段和被截断的第一行', () => {
  const stamp = '[2026-12-12T17:11:22.000Z] ';
  const play = { event: 'play_fail', kind: 'parse', direct: 'privatevalue', epId: 'privatevalue',
    resp: { header: { Cookie: 'privatevalue' } }, durationMs: '3100' };
  const preview = logPreview('play-debug.log', 'privatevalue\n' + stamp + JSON.stringify(play), true);
  assert.equal(preview, stamp + JSON.stringify({ event: 'play_fail', kind: 'parse', durationMs: 3100 }));
  const backend = logPreview('backend.log', JSON.stringify({ time: 100, req: {
    url: '/spider/a/proxy/baidu/privatevalue?token=privatevalue', headers: { Cookie: 'privatevalue' }
  } }));
  assert.equal(JSON.parse(backend).route, 'stream/a/baidu');
  assert(!backend.includes('privatevalue'));
});

test('原画诊断按窗口与播放代次汇总，区分取消、短读和补流，不信任 URL 作为会话标识', () => {
  const summaries = [];
  const stats = createStreamStats(s => summaries.push(s));
  const key = '152c8db0-d54f-482c-8a22-6a8d18293357.';
  stats.record(key + 1, 'cancelBeforeHead');
  stats.record(key + 1, 'shortRead', 2, 8);
  stats.record(key + 2, 'recovered', 8, 8);
  stats.record('https://example.test/privatevalue', 'cacheHit');
  stats.flush();
  assert.equal(summaries.length, 3);
  assert.equal(summaries[0].count, 2);
  assert.equal(summaries[0].missingBytes, 6);
  assert.equal(summaries[0].cancelBeforeHead, 1);
  assert.equal(summaries[1].recovered, 1);
  assert.equal(summaries[2].playback, 'internal');
  assert(!JSON.stringify(summaries).includes('privatevalue'));
});
