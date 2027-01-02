const { test } = require('node:test');
const assert = require('node:assert/strict');

async function fixture(t, fetch, offset = 0) {
  const { createExternalAudio } = await import('../renderer/js/player/external-audio.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  t.mock.method(globalThis, 'fetch', fetch);
  const logs = [];
  const video = Object.assign(new EventTarget(), {
    currentTime: 8, duration: 150, readyState: 4, paused: false, volume: 1, seeking: false
  });
  const audio = createExternalAudio({
    video, S: { curHeader: {}, trackPrefs: { audioOffset: offset } }, currentRawUrl: () => 'http://127.0.0.1/sample.mkv',
    log: entry => logs.push(entry), notify: () => {}
  });
  // 不创建系统音频设备，只模拟时钟、事件和 PCM 输入。
  audio.ctx = { state: 'running', currentTime: 1, suspend() {}, resume() {} };
  audio.gain = { gain: { value: 1 } };
  audio.on = true;
  t.after(() => audio.stop());
  return { audio, video, logs, fire: name => video.dispatchEvent(new Event(name)) };
}

const settle = () => new Promise(resolve => { setImmediate(resolve); });

test('本地解码遇到连续网络异常和提前 EOF，共用三次重试上限', async t => {
  let requests = 0;
  const { audio, logs } = await fixture(t, async () => {
    if (++requests % 2) throw Error('reset');
    return new Response(new Uint8Array());
  });
  await audio.stream(8, audio.gen);
  for (const ms of [1500, 3000, 4500, 30000]) {
    t.mock.timers.tick(ms);
    await settle();
  }
  assert.equal(requests, 4);
  assert.equal(audio.on, false);
  assert.deepEqual(logs.map(e => e.event), ['audio_retry', 'audio_retry', 'audio_retry', 'audio_stop']);
});

test('暂停和拖动取消旧的音频重试，恢复后只从新位置请求一次', async t => {
  const calls = [];
  const { audio, video, fire } = await fixture(t, async (url, { signal }) => {
    calls.push({ url, signal });
    throw Error('offline');
  });
  await audio.stream(8, audio.gen);
  video.paused = true;
  fire('pause');
  t.mock.timers.tick(20000);
  assert.equal(calls.length, 1);
  assert(calls[0].signal.aborted);
  video.paused = false;
  fire('play');
  await settle();
  video.seeking = true;
  fire('seeking');
  t.mock.timers.tick(20000);
  assert.equal(calls.length, 2);
  assert(calls[1].signal.aborted);
  video.currentTime = 90;
  video.seeking = false;
  fire('seeked');
  await settle();
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /ss=89\.700$/);
  audio.stop();
  t.mock.timers.tick(20000);
  assert.equal(calls.length, 3);
});

test('解码请求没有收到响应头也会超时，暂停时不会再重启', async t => {
  const calls = [];
  const { audio, video, fire } = await fixture(t, (_url, { signal }) => {
    calls.push(signal);
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(Error('aborted'))); });
  });
  audio.resync();
  t.mock.timers.tick(31000);
  audio.checkSync();
  await settle();
  assert.equal(calls.length, 2);
  assert(calls[0].aborted);
  video.paused = true;
  fire('pause');
  t.mock.timers.tick(31000);
  audio.checkSync();
  assert.equal(calls.length, 2);
  assert(calls[1].aborted);
});

test('暂停时丢弃仍在等待视频时钟的音频批次，静音同步到本地解码', async t => {
  const { audio, video, fire } = await fixture(t, async () => new Response(new Uint8Array(192000)));
  let scheduled = 0;
  audio.feed = () => scheduled++;
  const task = audio.stream(8, audio.gen);
  await settle();
  video.muted = true;
  fire('volumechange');
  assert.equal(audio.gain.gain.value, 0);
  video.paused = true;
  fire('pause');
  t.mock.timers.tick(200);
  await task;
  assert.equal(scheduled, 0);
  assert.equal(audio.retryTimer, 0);
});

test('PCM 任意分包保持采样顺序，满 250 毫秒即可排期并保留尾部', async t => {
  const input = Uint8Array.from({ length: 96015 }, (_, i) => (i * 13) & 255);
  const body = new ReadableStream({
    start(ctrl) {
      for (let i = 0; i < input.length; i += 127) ctrl.enqueue(input.subarray(i, i + 127));
      ctrl.close();
    }
  });
  const { audio, video } = await fixture(t, async () => new Response(body));
  video.duration = 9;
  audio.clockReady = () => true;
  const parts = [];
  audio.feed = (buf, n, pts) => parts.push({ data: buf.slice(0, n), pts });
  await audio.stream(8, audio.gen);
  assert.deepEqual(parts.map(p => [p.data.length, p.pts]), [[48000, 8], [48000, 8.25], [12, 8.5]]);
  assert(Buffer.concat(parts.map(p => p.data)).equals(input.slice(0, 96012)));
  assert(audio.eof);
});

test('PCM 立体声正负采样左右声道不互换，支持倍速', async t => {
  const { audio, video } = await fixture(t, async () => {});
  const left = [], right = [];
  const src = { playbackRate: {}, connect() {}, start() {} };
  audio.ctx.createBuffer = (_channels, n) => ({ duration: n / 48000, getChannelData: i => i ? right : left });
  audio.ctx.createBufferSource = () => src;
  video.playbackRate = 1.5;
  const bytes = new Uint8Array(new Int16Array([-32768, 32767, 16384, -8192]).buffer);
  audio.feed(bytes, bytes.length, 9);
  assert.deepEqual(left, [-1, 0.5]);
  assert.deepEqual(right, [32767 / 32768, -0.25]);
  assert.equal(src.playbackRate.value, 1.5);
});

test('视频等待时让出音频请求，缓冲恢复后只重启一次', async t => {
  let calls = 0;
  const { audio, video, fire } = await fixture(t, () => { calls++; return new Promise(() => {}); });
  audio.resync();
  const prior = audio.ctrl;
  video.readyState = 2;
  fire('waiting');
  assert(prior.signal.aborted);
  video.readyState = 4;
  fire('playing');
  fire('playing');
  t.mock.timers.tick(349);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  assert.equal(audio.hold, false);
});

test('短时断粮恢复后取消延时重开，防止刚出声又被切断', async t => {
  let requests = 0;
  const { audio } = await fixture(t, () => { requests++; return new Promise(() => {}); });
  audio.resync();
  const original = audio.ctrl;
  audio.nextStart = 0.9;
  t.mock.timers.tick(3500);
  audio.checkSync();
  assert(audio.retryTimer);
  audio.nextStart = 1.9;
  t.mock.timers.tick(1500);
  assert.equal(requests, 1);
  assert.equal(audio.ctrl, original);
  assert(!original.signal.aborted);
});

test('无效 PCM 即使超过十秒也不能重置重试预算', async t => {
  const bytes = new Uint8Array(48000 * 4 * 11);
  const { audio, video, logs } = await fixture(t, async () => new Response(bytes));
  audio.clockReady = () => true;
  video.currentTime = 80;
  audio.fails = 3;
  await audio.stream(0, audio.gen);
  assert.equal(audio.on, false);
  assert.equal(logs.at(-1).event, 'audio_stop');
});

test('缓冲不足时先让路，视频重新具备数据后按音频偏移量定位', async t => {
  const urls = [];
  const { audio, video, fire } = await fixture(t, url => { urls.push(url); return new Promise(() => {}); }, -1.5);
  video.readyState = 2;
  audio.resync();
  assert.equal(urls.length, 0);
  video.readyState = 4;
  fire('playing');
  t.mock.timers.tick(350);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /ss=9\.200$/);
});
