const test = require('node:test');
const assert = require('node:assert/strict');
const responseCache = require('../main/response-cache');

const { isCacheablePayload } = responseCache('http://127.0.0.1:1', () => '');
const json = value => Buffer.from(JSON.stringify(value));

test('响应缓存不保存错误体和无选集详情，但保存可播放详情', () => {
  assert.equal(isCacheablePayload('/spider/push/detail', json({ list: [], msg: 'timeout of 15000ms exceeded' })), false);
  assert.equal(isCacheablePayload('/spider/muou/3/detail', json({ list: [{ vod_name: '示例' }] })), false);
  assert.equal(isCacheablePayload('/spider/muou/3/detail', json({ error: '资源已失效' })), false);
  assert.equal(isCacheablePayload('/spider/muou/3/detail', Buffer.from('{')), false);
  assert.equal(isCacheablePayload('/spider/muou/3/detail', json({
    list: [{ vod_name: '示例', vod_play_url: '正片$https://example.test/video' }]
  })), true);
  assert.equal(isCacheablePayload('/spider/muou/home', json({ list: [] })), true);
  assert.equal(isCacheablePayload('/spider/muou/home', json({ list: [], msg: 'timeout of 15000ms exceeded' })), false);
});
