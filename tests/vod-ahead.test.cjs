'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let installVodAhead;
test.before(async () => {
  ({ installVodAhead } = await import('../renderer/js/player/vod-ahead.js'));
});
test.beforeEach(t => t.mock.timers.enable({ apis: ['setTimeout'] }));

// 用可控 loader 表示网络。构造一个 fLoader 不等于发出了请求，只有 load 才记入 requests。
function fixture(t) {
  const requests = [], events = [], received = [];
  const startSN = 51;
  const fragments = Array.from({length: 12}, (_, i) => ({
    type: 'main', sn: startSN + i, start: 2 * i, duration: 2, cc: 0,
    url: 'tvbox://app/api/stream?hls=asset&url=' + encodeURIComponent('https://media.example/' + i + '.ts')
  }));
  class Base {
    constructor() { this.stats = {loaded: 0, total: 0, aborted: false, loading:{end:0}}; }
    load(context, config, callbacks) {
      this.context = context;
      this.config = config;
      this.callbacks = callbacks;
      this.index = context.frag.sn - startSN;
      requests.push(this);
    }
    progress(n) {
      this.stats.loaded++;
      this.callbacks.onProgress(this.stats, this.context, Uint8Array.of(n), null);
    }
    success() {
      this.stats.loading.end = 1;
      this.callbacks.onSuccess({url: this.context.url}, this.stats, this.context, null);
    }
    abort() {
      // 与内置 Hls.js 的 FetchLoader 一致，已收完的数据不会再标记为网络中断。
      if (!this.stats.loading.end) this.stats.aborted = true;
      this.callbacks.onAbort?.(this.stats, this.context, null);
    }
    destroy() { this.destroyed = true; }
  }
  const video = new EventTarget();
  // 默认验证缓冲充足时的预读复用。冷启动与未缓冲的跳转另测共享带宽。
  video.currentTime = 0;
  video.buffered = {length: 1, start:()=>0, end:()=>8};
  const details = {live: false, fragments, startSN};
  const hls = {config: {loader: Base}, levels: [{details}]};
  const close = installVodAhead(hls, video, data => events.push(data));
  function load(i, extra = {}) {
    const loader = new hls.config.fLoader(hls.config);
    const frag = fragments[i];
    loader.load({frag, url: frag.url, ...extra}, {highWaterMark:128*1024}, {
      onProgress: (_, ctx, chunk) => received.push([ctx.frag.sn - startSN, chunk[0]]),
      onSuccess: (response, _, ctx) => {
        assert.equal(response.url, extra.url ?? frag.url);
        received.push([ctx.frag.sn - startSN, 'done']);
      },
      onError: () => received.push([i, 'error']),
      onAbort: () => received.push([i, 'abort'])
    });
    return loader;
  }
  function seek(seconds) {
    video.currentTime = seconds;
    video.dispatchEvent(new Event('seeking'));
  }
  const indices = () => requests.map(r => r.index);
  const tick = (ms = 80) => t.mock.timers.tick(ms);
  return {load, requests, indices, tick, fragments, hls, details, received, events, video, seek, close};
}

test('缓冲充足时当前片先请求，80 ms 后最多预读三片，滚动窗口不重复请求', async t => {
  const f = fixture(t);
  f.load(0);
  f.tick(79);
  assert.deepEqual(f.indices(), [0]);
  f.tick(1);
  assert.deepEqual(f.indices(), [0,1,2,3]);
  f.requests[1].progress(7);
  f.requests[1].progress(9);
  f.requests[1].success();
  const active = f.load(1);
  assert.deepEqual(f.received, []);
  await Promise.resolve();
  assert.deepEqual(f.received, [[1,7],[1,9],[1,'done']]);
  assert.equal(active.stats, f.requests[1].stats);
  assert.equal(f.fragments[1].stats, active.stats);
  f.tick();
  assert.deepEqual(f.indices(), [0,1,2,3,4]);
  active.destroy();
  assert(f.requests[1].destroyed);
  f.close();
  assert.deepEqual(f.events, [{event:'hls_ahead', requested:4, reused:1}]);
});

test('在途片段先按序交付旧进度，再转发新数据和完成事件', async t => {
  const f = fixture(t);
  f.load(5);
  f.tick();
  const pending = f.requests[1];
  pending.progress(1);
  f.load(6);
  await Promise.resolve();
  pending.progress(2);
  pending.success();
  assert.deepEqual(f.received, [[6,1],[6,2],[6,'done']]);
  assert.deepEqual(f.indices(), [5,6,7,8]);
  f.close();
});

test('接管前已经排队的网络回调不能在微任务交接时丢失', async t => {
  const f = fixture(t);
  f.load(0);
  f.tick();
  const pending = f.requests[1];
  queueMicrotask(() => { pending.progress(2); pending.success(); });
  f.load(1);
  assert.deepEqual(f.received, []);
  await Promise.resolve();
  assert.deepEqual(f.received, [[1,2],[1,'done']]);
  f.close();
});

test('预读范围、当前片和已有缓冲内定位不打断预读，跳远或关闭才释放', t => {
  const f = fixture(t);
  f.load(2);
  f.tick();
  f.video.buffered = {length:1, start:()=>0, end:()=>2};
  for (const target of [1, 4.1, 9]) {
    f.seek(target);
    assert(f.requests.slice(1).every(r=>!r.destroyed));
  }
  f.seek(12);
  assert(f.requests.slice(1).every(r=>r.destroyed));
  f.load(6);
  f.tick(60);
  f.seek(18);
  f.video.buffered = {length:1, start:()=>18, end:()=>24};
  f.load(9);
  f.tick();
  assert.deepEqual(f.indices(), [2,3,4,5,6,9,10,11]);
  f.close();
  assert(f.requests.slice(-2).every(r=>r.destroyed));
  f.tick(200);
  assert.equal(f.requests.length, 8);
});

test('接管后取消、关闭前尚未启动的预读均不再交付', async t => {
  const f = fixture(t);
  f.load(0);
  f.tick();
  f.requests[1].progress(3);
  const user = f.load(1);
  user.abort();
  assert(f.requests[1].stats.aborted);
  await Promise.resolve();
  assert.deepEqual(f.received, [[1,'abort']]);
  f.close();
  f.tick(500);
  assert.deepEqual(f.indices(), [0,1,2,3]);
});

test('预读已经完成但还未交付时取消，只报告取消，不交付成功', async t => {
  const f = fixture(t);
  f.load(0);
  f.tick();
  f.requests[1].progress(4);
  f.requests[1].success();
  f.load(1).abort();
  await Promise.resolve();
  assert.deepEqual(f.received, [[1,'abort']]);
  f.close();
});

test('已接管的请求错误转交播放器，接管后立即销毁则不交付旧结果', async t => {
  const f = fixture(t);
  f.load(0);
  f.tick();
  const first = f.load(1);
  f.requests[1].callbacks.onError({code:503});
  await Promise.resolve();
  assert.deepEqual(f.received, [[1,'error']]);
  first.destroy();
  f.requests[2].success();
  f.load(2).destroy();
  await Promise.resolve();
  assert.deepEqual(f.received, [[1,'error']]);
  f.close();
});

test('未接管的预读失败、超时、取消或超限均回退到正常加载', t => {
  for (const fail of [
    r=>r.callbacks.onError({code:503}), r=>r.callbacks.onTimeout(), r=>r.callbacks.onAbort(),
    r=>{r.stats.total=9*1024*1024;r.progress(1);}, r=>{r.stats.loaded=9*1024*1024;r.success();}
  ]) {
    const f = fixture(t);
    f.load(0);
    f.tick();
    const lost = f.requests[1];
    fail(lost);
    assert(lost.destroyed);
    lost.success(); // 过期回调
    assert.deepEqual(f.received, []);
    const current = f.load(1);
    assert.deepEqual(f.indices(), [0,1,2,3,1]);
    current.success();
    assert.deepEqual(f.received, [[1,'done']]);
    f.close();
  }
});

test('直播、多档、Range、部分分片、自定义请求头和非网关地址均只走原 loader', t => {
  for (const prepare of [
    f=>{f.details.live=true;}, f=>{f.hls.levels.push({});}, f=>{delete f.hls.levels[0].details;},
    ()=>({rangeStart:8,rangeEnd:80}), ()=>({part:{index:0}}), ()=>({resetIV:true}),
    ()=>({headers:{Referer:'https://media.example'}}),
    f=>{f.fragments[0].type='audio';}, f=>{f.fragments[0].byteRangeEndOffset=16;},
    f=>{f.fragments[0].url='https://media.example/1.ts';},
    f=>{f.fragments[0].url='tvbox://app/api/stream?hls=playlist';},
    f=>{f.fragments[0].url='tvbox://other/api/stream?hls=asset';},
    ()=>({url:'tvbox://app/api/stream?hls=asset&url=other'})
  ]) {
    const f = fixture(t);
    f.load(0,prepare(f)).success();
    f.tick(200);
    assert.deepEqual(f.indices(), [0]);
    assert.deepEqual(f.received, [[0,'done']]);
    f.close();
  }
});

test('遇到不连续、缺片、长片和 Range 段时不越过边界预读', t => {
  for (const change of [{cc:1},{gap:true},{duration:13},{byteRangeEndOffset:200}]) {
    const f = fixture(t);
    Object.assign(f.fragments[2], change);
    f.load(0);
    f.tick();
    assert.deepEqual(f.indices(),[0,1]);
    f.close();
  }
});

test('冷启动的第一个数据块保持小粒度，正常后续片合并交付，慢片不会重复请求', t => {
  const f = fixture(t);
  f.hls.config.progressive = true;
  f.video.buffered = { length:0 };
  f.load(0);
  assert.equal(f.requests[0].config.highWaterMark,128*1024);
  f.tick(500);
  assert.deepEqual(f.indices(),[0]);
  f.video.buffered={length:1,start:()=>0,end:()=>6};
  f.tick(500);
  assert.deepEqual(f.indices(),[0,1,2,3]);
  assert.equal(f.requests[1].config.highWaterMark,512*1024);
  f.tick(4500);
  assert.deepEqual(f.indices(),[0,1,2,3]);
  f.close();
});
