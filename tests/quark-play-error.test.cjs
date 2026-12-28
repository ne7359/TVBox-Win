'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const api = import('../renderer/js/spider.js');
const state = import('../renderer/js/player/playback-state.js');
const direct = '/api/spider/push/play';
const failure = '夸克转存失败（错误码 41017），请检查网盘临时目录后重试。';

test('直贴分享识别 Fastify 的具体转存错误，保留业务提示与原有 401 行为', async t => {
  const { safeFetchJson } = await api;
  const { playbackFailure } = await state;
  let body = { error: 'Internal Server Error', message: failure }, status = 500;
  t.mock.method(global, 'fetch', async () => Response.json(body, { status }));
  for (const endpoint of [direct, '/api/spider/push/4/play?refresh=1']) {
    await assert.rejects(safeFetchJson(endpoint, {}), err => {
      assert.equal(err.message, failure);
      assert.equal(playbackFailure('parse', '解析请求失败：' + err.message), 'quark_save');
      return true;
    });
  }
  await assert.rejects(safeFetchJson('/api/spider/other/play', {}), /Internal Server Error/);
  body = { error: '夸克 Cookie 已失效，请重新登录', message: failure };
  await assert.rejects(safeFetchJson(direct, {}), /夸克 Cookie 已失效/);
  body = { msg: '请检查分享权限' };
  await assert.rejects(safeFetchJson(direct, {}), /请检查分享权限/);
  status = 401;
  await assert.rejects(safeFetchJson(direct, {}), { message: '站点要求登录', status: 401 });
});

test('网盘搜索 HTTP 200 中的转存错误按同一规则处理，不干扰登录和凭证刷新', async t => {
  const { safeFetchJson, sharePlayError } = await api;
  const { playbackFailure, loginPrompt } = await state;
  const site = { siteKey: 'panresource' };
  let error;
  t.mock.method(global, 'fetch', async () => Response.json({ error }));
  for (error of [failure, '夸克转存失败，请稍后重试。']) {
    const result = await safeFetchJson('/api/ext/spider/panresource/play', {});
    assert.equal(sharePlayError(result), error);
    assert.equal(loginPrompt(result, site, 'play'), null);
    assert.equal(playbackFailure('parse', result.error), 'quark_save');
  }
  assert.equal(playbackFailure('parse', 'UC 转存失败'), 'refresh');
  assert.equal(playbackFailure('parse', '夸克分享 stoken 已过期'), 'refresh');
  assert.equal(playbackFailure('parse', '夸克 Cookie 已失效，请重新登录'), 'login');
  assert.equal(playbackFailure('parse', '夸克空间不足或接口限额'), 'quota');
});

test('分享取链错误不展示原始地址、请求凭证或堆栈', async () => {
  const { sharePlayError } = await api;
  for (const message of ['下载失败 https://example.test/private', 'Authorization: Bearer private',
    '请求失败 stoken=private', 'Cookie: private', '请求错误\n    at /private']) {
    assert.equal(sharePlayError({ error:'Internal Server Error', message }, '请求失败'), '请求失败');
    assert.equal(sharePlayError({ error:message }, '请求失败'), '请求失败');
  }
  assert.equal(sharePlayError({ message: '连接/握手超时' }), '连接/握手超时');
});
