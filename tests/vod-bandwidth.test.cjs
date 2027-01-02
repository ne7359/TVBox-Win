'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const MiB = 1024 * 1024;
const STEP = 10;
let installVodAhead;
test.before(async () => {
  ({ installVodAhead } = await import('../renderer/js/player/vod-ahead.js'));
});

// 模拟 Chromium 的渐进式加载。所有收到响应头的请求平分一条链路，
// 每累计 128 KiB 才交付一次进度。只用虚拟时间，不访问线上片源。
function link(t, { duration = 4, size = MiB, latency = 400, rate = MiB / 2 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  const requests = [];
  const fragments = Array.from({ length: 16 }, (_, sn) => ({
    sn, start: sn * duration, duration, type: 'main', cc: 0,
    url: 'tvbox://app/api/stream?hls=asset&url=' + encodeURIComponent('https://media.example/' + sn + '.ts')
  }));
  class Loader {
    constructor() {
      this.stats = { loaded: 0, total: 0, aborted: false, loading: { start: 0, first: 0, end: 0 } };
    }
    load(context, config, callbacks) {
      this.context = context;
      this.callbacks = callbacks;
      this.stats.loading.start = Date.now();
      this.delivered = 0;
      requests.push(this);
    }
    destroy() { this.closed = true; }
    abort() { this.stats.aborted = true; this.destroy(); }
    receive(share) {
      const stats = this.stats;
      stats.loading.first ||= Date.now() - STEP;
      stats.total = size;
      stats.loaded = Math.min(stats.total, stats.loaded + share);
      if (stats.loaded - this.delivered >= MiB / 8 || stats.loaded === stats.total) {
        this.callbacks.onProgress?.(stats, this.context, { byteLength: stats.loaded - this.delivered }, null);
        this.delivered = stats.loaded;
      }
      if (stats.loaded === stats.total) {
        stats.loading.end = Date.now();
        this.callbacks.onSuccess({ url: this.context.url }, stats, this.context, null);
      }
    }
  }
  const video = Object.assign(new EventTarget(), { currentTime: 0, buffered: { length: 0 }, paused: true, seeking: false });
  const hls = { config: { loader: Loader }, levels: [{ details: { fragments, live: false, startSN: 0 } }] };
  const close = installVodAhead(hls, video);
  t.after(close);

  function demand(sn) {
    const frag = fragments[sn];
    const loader = new hls.config.fLoader(hls.config);
    const started = Date.now();
    const timing = {};
    loader.load({ frag, url: frag.url, headers: {}, responseType: 'arraybuffer' }, { highWaterMark: MiB / 8 }, {
      onProgress(stats) {
        if (stats.loaded >= MiB / 4) timing.first256 ??= Date.now() - started;
      },
      onSuccess() {
        timing.full = Date.now() - started;
        video.buffered = { length: 1, start: () => frag.start, end: () => frag.start + duration };
        video.paused = false;
        video.seeking = false;
      }
    });
    return timing;
  }
  async function advance(ms) {
    for (let i = 0; i < ms; i += STEP) {
      t.mock.timers.tick(STEP);
      const active = requests.filter(r => !r.closed && !r.stats.loading.end && Date.now() - r.stats.loading.start > latency);
      for (const r of active) r.receive(rate * STEP / 1000 / active.length);
      await Promise.resolve();
    }
  }
  return { video, demand, advance, issued: () => requests.map(r => r.context.frag.sn) };
}

test('共享 0.5 MiB/s 时，起播首片在 1.2 秒内交付前 256 KiB', async t => {
  const f = link(t);
  const first = f.demand(0);
  await f.advance(1200);
  assert.ok(first.first256 <= 1200, '首片尚未收到前 256 KiB，已发起分片 ' + f.issued());
  await f.advance(2800);
  assert.ok(first.full <= 4000, '当前片还未下载完成就可能需要播放下一片');
});

test('跳到未缓冲位置，旧预读和新预读不能抢占目标片前 256 KiB', async t => {
  const f = link(t);
  const first = f.demand(0);
  for (let i = 0; i < 100 && !first.full; i++) await f.advance(100);
  assert.ok(first.full, '原片须先完成播放准备');
  await f.advance(100);
  f.video.currentTime = 32;
  f.video.seeking = true;
  f.video.dispatchEvent(new Event('seeking'));
  const target = f.demand(8);
  await f.advance(1200);
  assert.ok(target.first256 <= 1200, '目标片尚未收到前 256 KiB，已发起分片 ' + f.issued());
  await f.advance(2800);
  assert.ok(target.full <= 4000, '拖动后目标片的下载时间不应超过片长');
});

test('首字节等待 3.1 秒、每片 2 秒时提前获取下一片，接管后无需重复下载', async t => {
  const f = link(t, { duration: 2, size: MiB / 4, latency: 3100, rate: 8 * MiB });
  const first = f.demand(0);
  await f.advance(3000);
  assert.deepEqual(f.issued(), [0, 1], '长时间无首字节时只提前加载相邻片');
  await f.advance(150);
  assert.ok(first.full <= 3150);
  const next = f.demand(1);
  await f.advance(1950);
  assert.ok(next.full <= 1950, '第一片播完前下一片须已交付');
  assert.equal(f.issued().filter(sn => sn === 1).length, 1);
});
