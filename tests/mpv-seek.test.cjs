'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');

// 只模拟窗口和原生播放器的状态消息，使用实际的 video 属性和事件适配层。
async function fixture(t) {
  const {openNative} = await import('../renderer/js/player/mpv.js');
  const commands = [], events = [];
  let receive;
  const globals = {
    window: {tvboxNative: {
      mpvOpen: async () => 'movie',
      onMpv(fn) { receive = fn; return () => {}; },
      mpvControl(id, key, value) { commands.push([key, value]); }
    }},
    document: {
      addEventListener() {},
      createElement() {
        return {dataset:{}, style:{setProperty() {}}, getContext() {return {};}, remove() {}};
      }
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({addEventListener() {}, removeEventListener() {}})
  };
  Object.assign(globalThis, globals);
  const video = Object.assign(new EventTarget(), {
    before() {}, classList: {add() {}, contains() {return false;}, remove() {}},
    clientWidth:640, clientHeight:360, volume:0.4, muted:true, playbackRate:1
  });
  for (const name of ['seeking','seeked','ended']) video.addEventListener(name, () => events.push(name));
  const player = openNative(video, {options:{}, trackPrefs:{}}, 'sample', assert.fail);
  t.after(() => {
    player.close();
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  await new Promise(resolve => setImmediate(resolve));
  const state = (time, ready = false, ended = false) =>
    receive('movie', {kind:'state', duration:1000, time, ready, ended, waiting:false});
  state(20, true);
  return {video, state, events, commands, frame: () => receive('movie', {kind:'frame'})};
}

test('原生定位仅一次重启消息，后续状态到达目标时完成并继续更新帧和播放时间', async t => {
  const {video, state, events, frame} = await fixture(t);
  await video.play();
  video.currentTime = 400;
  state(396.5, true);
  assert(video.seeking);
  assert.equal(video.currentTime, 400);
  for (let i=0; i<240; i++) {
    frame();
    if (i%6===0) state(396.5+i/24);
  }
  assert(!video.seeking && !video.paused);
  assert.equal(video.currentTime, 406.25);
  assert.equal(video.getVideoPlaybackQuality().totalVideoFrames, 240);
  assert.deepEqual(events, ['seeking','seeked']);
});

test('回拖忽略片尾旧消息，真正到达片尾时仍发出结束事件', async t => {
  const {video, state, events} = await fixture(t);
  await video.play();
  state(998);
  video.currentTime = 260;
  state(999.8, true, true);
  state(999.9, true);
  state(260);
  assert(video.seeking && !video.ended && !video.paused);
  assert.equal(video.currentTime, 260);
  assert.deepEqual(events, ['seeking']);
  state(260.1, true);
  assert(!video.seeking);
  video.currentTime = 1100;
  state(999.95, true, true);
  assert(video.ended && video.paused && !video.seeking);
  assert.deepEqual(events, ['seeking','seeked','seeking','seeked','ended']);
});

test('连续定位重新等待重启消息，只确认最后一次目标并保持暂停', async t => {
  const {video, state, events, commands} = await fixture(t);
  video.currentTime = 80;
  state(75, true);
  video.currentTime = 560;
  state(80);
  state(560);
  assert(video.seeking);
  state(560, true);
  assert(!video.seeking && video.paused);
  assert.deepEqual(events, ['seeking','seeking','seeked']);
  assert.deepEqual(commands.filter(([key]) => key==='pause' || key==='seek'), [['seek',80],['seek',560]]);
});
