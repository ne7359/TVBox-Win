'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

function image() {
  const requests = [];
  return {
    requests, dataset: {}, classList: {add() {}, remove() {}}, isConnected: true,
    set src(url) { if (!url.startsWith('data:')) requests.push(url); }
  };
}

test('封面字段与地址兼容，保留本地资源和带签名的地址', async () => {
  const {posterSource} = await import('../renderer/js/spider.js');
  const site = {api:'https://station.example/api/vod/'};
  assert.equal(posterSource({vod_pic:' ', pic_url:'/posters/7.jpg'}, site),'https://station.example/posters/7.jpg');
  assert.equal(posterSource({poster:'//image.example/7.webp'}),'https://image.example/7.webp');
  assert.equal(posterSource({cover:'/assets/icon-192.png'}),'/assets/icon-192.png');
  assert.equal(posterSource({vodPic:'/api/imageProxy?url=abc'}),'/api/imageProxy?url=abc');
  assert.equal(posterSource({vod_pic:'file:///pic',thumb:'https://img.example/p?q=1%2F2+3'}),'https://img.example/p?q=1%2F2+3');
  for (const bad of ['0','null','undefined','file:///C:/x','javascript:void(0)','/missing.jpg']) {
    assert.equal(posterSource(bad),'');
  }
});

test('封面只重试一次，离开页面后不再发请求', async t => {
  const {loadPoster} = await import('../renderer/js/ui.js');
  t.mock.timers.enable({apis:['setTimeout']});
  const pic = 'https://img.example/test.jpg?sig=demo';
  const img = loadPoster(image(), pic, '测试');
  img.onerror();
  t.mock.timers.tick(900);
  img.onerror();
  t.mock.timers.tick(5000);
  assert.deepEqual(img.requests,[pic,pic]);
  assert.equal(img.dataset.fallbackApplied,'1');
  const other = loadPoster(image(), pic);
  other.onerror();
  other.isConnected = false;
  t.mock.timers.tick(900);
  assert.deepEqual(other.requests,[pic]);
});

test('搜索缺图可由后到的源补上，优先换图，成功后保持原图', async t => {
  const {loadPoster, loadedPoster} = await import('../renderer/js/ui.js');
  t.mock.timers.enable({apis:['setTimeout']});
  const a='https://a.example/1.jpg',b='https://b.example/1.jpg',c='https://c.example/1.jpg';
  const img=loadPoster(image(), [], '标题');
  assert.equal(img.dataset.fallbackApplied,'1');
  loadPoster(img, a);
  img.onerror();
  loadPoster(img, [a,b]);
  img.onload();
  t.mock.timers.tick(1000);
  loadPoster(img, [c,b]);
  assert.deepEqual(img.requests,[a,b]);
  assert.equal(loadedPoster(img),b);
  assert.equal(img.dataset.fallbackApplied,undefined);
  const multiple=loadPoster(image(),[a,a,b,c,'https://d.example/1.jpg']);
  multiple.onerror();
  multiple.onerror();
  multiple.onerror();
  assert.deepEqual(multiple.requests,[a,b,c]);
  assert.equal(multiple.dataset.fallbackApplied,'1');
});
