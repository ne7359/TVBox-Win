'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const transport = require('../lib/transport');
const { createPanSearchEngine } = require('../lib/sources/pansearch');
const { shareFailure } = require('../lib/sources/pan-share');

const shareUrl = 'https://pan.quark.cn/s/example';
const disconnect = 'Client network socket disconnected before secure TLS connection was established';

test('分享详情对 HTTP 200 空列表的 TLS 断连及连接异常仅请求一次，交由播放器重试', async t => {
  const site = { ext: { baseUrl: 'https://api.example', searchPath: '/search?q={q}', linkPath: '/link' } };
  const engine = createPanSearchEngine({
    request: async () => ({ statusCode: 200, body: Buffer.from(JSON.stringify({ url: shareUrl })) })
  });
  const detail = () => engine.engineCall(site, 'detail', { id: 'psr:abc12345' });
  let result, calls = 0;
  t.mock.method(transport, 'request', (url, options, respond) => {
    calls++;
    assert.equal(url.pathname, '/spider/push/detail');
    assert.equal(options.method, 'POST');
    const req = new EventEmitter();
    req.write = body => assert.deepEqual(JSON.parse(body), { id: shareUrl });
    req.setTimeout = ms => assert.equal(ms, 55000);
    req.end = () => {
      if (result instanceof Error) return req.emit('error', result);
      const body = Buffer.from(JSON.stringify(result.data));
      respond(Object.assign(Readable.from([body]), { headers: {}, statusCode: result.status }));
    };
    return req;
  });

  result = { status: 200, data: { list: [], msg: disconnect } };
  const blocked = await detail();
  assert.deepEqual(blocked, { error: '网盘分享解析时网络连接中断，请稍后重试', shareUrl });
  assert.equal(calls, 1);

  result = Object.assign(Error('socket hang up'), { code: 'ECONNRESET' });
  assert.deepEqual(await detail(), blocked);
  assert.equal(calls, 2);

  result = { status: 500, data: { message: '夸克 Cookie 已失效 privatevalue', error: 'Server error' } };
  assert.deepEqual(await detail(), { error: '请先在设置中心登录对应网盘，再重试', shareUrl });
  result = { status: 502, data: { error: 'Bad Gateway' } };
  assert.deepEqual(await detail(), blocked);
  result = { status: 200, data: { list: [{ vod_play_url: '  ' }], msg: '目录为空' } };
  assert.match((await detail()).error, /没有可播放/);
  result = { status: 200, data: { list: [{ vod_play_url: '正片$ep' }] } };
  assert.equal((await detail()).list[0].vod_play_url, '正片$ep');
  assert.equal(calls, 6);
});

test('网络故障仅返回可重试的脱敏提示和原分享链接，空目录、提取码及登录异常不重试', async () => {
  const { detailFailureNotice, playbackFailure } = await import('../renderer/js/player/playback-state.js');
  for (const message of [disconnect, 'read ECONNRESET', 'EPIPE', '网络连接失败', 'socket hang up', 'fetch failed']) {
    const result = shareFailure(Error(message + ' https://example.test/privatevalue?token=404'), shareUrl);
    assert.match(result.error, /连接中断/);
    assert.equal(detailFailureNotice(result), result.error);
    assert.equal(playbackFailure('detail', result.error), 'network');
    assert(!JSON.stringify(result).includes('privatevalue'));
  }
  for (const message of ['getaddrinfo ENOTFOUND', 'EAI_AGAIN', '没有可用的公网解析结果', '域名解析失败', 'DNS 解析失败']) {
    const result = shareFailure(Error(message), shareUrl);
    assert.match(detailFailureNotice(result), /域名解析失败/);
    assert.equal(playbackFailure('detail', result.error), 'network');
  }
  for (const message of ['ETIMEDOUT', 'timeout of 15000ms exceeded', 'operation timed out', '请求超时', '等待上游响应超时']) {
    const result = shareFailure(Error(message), shareUrl);
    assert.match(detailFailureNotice(result), /超时/);
    assert.equal(playbackFailure('detail', result.error), 'timeout');
  }
  assert.match(shareFailure(Object.assign(Error('unknown'), { code: 'ETIMEDOUT' }), shareUrl).error, /超时/);
  for (const [message, expected] of [
    ['目录为空', /没有可播放/], ['没有可播放的媒体文件', /没有可播放/],
    ['提取码已失效', /提取码/], ['Cookie 已失效', /登录/],
    ['分享已取消', /已失效/], ['未知异常', /未解析出可播放/]
  ]) {
    const result = shareFailure(Error(message + ' privatevalue'), shareUrl);
    assert.match(result.error, expected);
    assert.equal(detailFailureNotice(result), '');
    assert.equal(result.shareUrl, shareUrl);
    assert(!result.list);
    assert(!result.error.includes('privatevalue'));
  }
});
