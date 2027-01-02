const { test } = require('node:test');
const assert = require('node:assert/strict');

const api = () => import('../renderer/js/player/playback-monitor.js');
async function player() {
  const { createPlaybackMonitor } = await api();
  let now = 10;
  const video = Object.assign(new EventTarget(), { currentTime: 0, paused: false, seeking: false, ended: false });
  const state = { canplayed: true };
  const logs = [], timeouts = [];
  const monitor = createPlaybackMonitor(video, state, { clock: () => now, log: e => logs.push(e), timeout: k => timeouts.push(k) });
  monitor.begin();
  const tick = ms => { now += ms; monitor.check(); };
  const fire = name => video.dispatchEvent(new Event(name));
  return { monitor, logs, timeouts, state, video, tick, fire };
}

test('跨线路等待 90 秒后刚起播 385ms 不会误报超时，暂停超过阈值也不会误报', async () => {
  const { monitor, video, fire, tick, timeouts } = await player();
  monitor.ready();
  tick(5000);
  monitor.summary('change_line');
  monitor.begin();
  tick(90000);
  monitor.ready();
  tick(385);
  video.paused = true; fire('pause'); tick(90000);
  video.paused = false; fire('play'); tick(44999);
  assert.deepEqual(timeouts, []);
  fire('timeupdate'); tick(1);
  assert.deepEqual(timeouts, ['stall']);
  tick(90000);
  assert.equal(timeouts.length, 1);
});

test('拖动耗时与卡顿分开统计，每次关闭只记录一次，真正卡死的拖动可以恢复', async () => {
  const { monitor, video, fire, tick, logs, timeouts, state } = await player();
  monitor.ready();
  video.currentTime = 10; fire('timeupdate');
  fire('waiting'); tick(1200); fire('waiting'); fire('playing');
  assert.equal(state.stalls, 1);
  video.seeking = true; fire('seeking'); fire('waiting'); tick(2300);
  video.seeking = false; fire('seeked');
  monitor.summary('close'); monitor.summary('close');
  assert.equal(logs.filter(l => l.event === 'play_end').length, 1);
  const summary = logs.at(-1);
  assert.equal(summary.stallMs, 1200);
  assert.equal(summary.slowestSeekMs, 2300);
  assert.equal(summary.seeks, 1);
  monitor.begin(); monitor.ready(); video.seeking = true; fire('seeking'); tick(45001);
  assert.deepEqual(timeouts, ['seek']);
});

test('播放信息使用真实点击时间，只把当前连续范围当成可用缓存', async () => {
  const { launchOffset, bufferedEnd, isPanProxy } = await api();
  assert.equal(launchOffset(1500, 2000), -500);
  assert.equal(launchOffset(100, 90100), 0);
  const video = { currentTime: 12, buffered: { length: 2, start: i => [0, 599][i], end: i => [20, 600][i] } };
  assert.equal(bufferedEnd(video), 20);
  video.currentTime = 200;
  assert.equal(bufferedEnd(video), 200);
  assert(isPanProxy('http://127.0.0.1:9989/spider/muou/proxy/baidu/a?pst=mock'));
  assert(!isPanProxy('https://example.test/spider/other/proxy/data'));
});

test('悦悦秒播的清单和分片不进入网盘原画模式，其他网盘代理仍可识别', async () => {
  const { isPanProxy } = await api();
  const engine = 'http://tvbox-engine.invalid/spider/wexYueYue/3/proxy/';
  assert(!isPanProxy(engine + 'yueyue/m3u8?type=wexfnw.m3u8'));
  assert(!isPanProxy(engine + 'yueyue/0?type=ts'));
  assert(isPanProxy('http://tvbox-engine.invalid/spider/push/proxy/quark/file'));
  assert(isPanProxy('http://tvbox-gateway.invalid/spider/muou/3/proxy/baidu/file'));
});

test('长按方向键合并定位，切集取消未提交的旧定位', async () => {
  const { createKeySeek } = await api();
  let time = 10, changes = 0;
  const video = { duration: 90, readyState: 4, get currentTime() { return time; }, set currentTime(t) { time = t; changes++; } };
  const seek = createKeySeek(video, () => {});
  for (let i = 0; i < 10; i++)seek.step(5);
  assert.equal(changes, 0);
  seek.commit();
  assert.equal(time, 60);
  assert.equal(changes, 1);
  seek.step(-5); seek.cancel(); seek.commit();
  assert.equal(time, 60);
  seek.step(100); seek.commit(); assert.equal(time, 90);
});

test('超长续播定位、重复缓冲和暂停后无声检测仍会运行，时间仅按实际播放计算', async () => {
  const { monitorNativeAudio } = await api();
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, readyState: 4, playbackRate: 1, webkitAudioDecodedByteCount: 0
  });
  let now = 0, fallback = 0;
  const controller = new AbortController(), logs = [];
  monitorNativeAudio(video, {
    signal: controller.signal, log: e => logs.push(e), clock: () => now,
    enabled: () => true, fallback: () => fallback++
  });
  function fire(event, seconds = 0) {
    now += seconds * 1000;
    video.dispatchEvent(new Event(event));
  }
  fire('playing');
  video.seeking = true; fire('seeking');
  video.currentTime = 1205; fire('timeupdate', 10.232);
  video.seeking = false; fire('playing');
  video.currentTime += 2; fire('timeupdate', 2);
  fire('waiting'); fire('timeupdate', 28);
  fire('playing'); video.currentTime += 2; fire('timeupdate', 2);
  fire('pause'); fire('timeupdate', 300);
  assert.equal(fallback, 0);
  video.playbackRate = 2;
  fire('playing'); video.currentTime += 2; fire('timeupdate', 1);
  fire('timeupdate', 1);
  assert.equal(fallback, 1);
  fire('loadstart');
  video.webkitAudioDecodedByteCount = 1000;
  fire('playing', 0.7);
  assert.deepEqual(logs, [{ event: 'audio_decoded', audioBytes: 1000, waitMs: 700 }]);
  controller.abort();
  fire('loadstart'); fire('playing');
  assert.equal(logs.length, 1);
});

test('原生 AAC 有数据、静音或没有音轨时不启动额外解码器', async () => {
  const { monitorNativeAudio, isPanProxy } = await api();
  assert(isPanProxy('http://127.0.0.1:8990/spider/muou/3/proxy/baidu/fixture'));
  assert(!isPanProxy('http://127.0.0.1:8990/spider/biliys/3/proxy/seg/chunk'));
  for (const options of [{ muted: true }, { noAudio: true }, { webkitAudioDecodedByteCount: 1024 }]) {
    const video = Object.assign(new EventTarget(), { readyState: 4, currentTime: 0, webkitAudioDecodedByteCount: 0 }, options);
    const calls = [];
    monitorNativeAudio(video, { signal: new AbortController().signal, log: e => calls.push(e.event),
      enabled: () => !options.noAudio, fallback: () => calls.push('fallback') });
    video.dispatchEvent(new Event('playing'));
    video.currentTime = 15;
    video.dispatchEvent(new Event('timeupdate'));
    assert.deepEqual(calls, options.webkitAudioDecodedByteCount ? ['audio_decoded'] : []);
  }
});
