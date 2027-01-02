const { test } = require('node:test');
const assert = require('node:assert/strict');

const policy = import('../renderer/js/player/hls-policy.js');
const view = import('../renderer/js/player/view.js');

test('HLS 点播从低档位测速并限制缓冲，直播使用更小窗口', async () => {
  const { hlsPlayerOptions } = await policy;
  const vod = hlsPlayerOptions({ live: false, startPosition: 42.5 });
  assert.equal(vod.capLevelToPlayerSize, true);
  assert.equal(vod.startLevel, -1);
  assert.equal(vod.testBandwidth, true);
  assert.equal(vod.startPosition, 42.5);
  assert.equal(vod.backBufferLength, 90);
  assert.equal(vod.maxMaxBufferLength, 60);
  assert.equal(vod.progressive, true);

  const live = hlsPlayerOptions({ live: true, startPosition: 42.5 });
  assert.equal(live.capLevelToPlayerSize, true);
  assert.equal(live.startLevel, undefined);
  assert.equal(live.startPosition, undefined);
  assert.equal(live.backBufferLength, 30);
  assert.equal(live.maxBufferLength, 20);
  assert.equal(live.maxMaxBufferLength, 40);
  assert.equal(live.progressive, false);
});

test('HLS 网络恢复采用有上限的指数退避，并在静默窗口后重置', async () => {
  const { createHlsRecovery } = await policy;
  let now = 10_000;
  const recovery = createHlsRecovery({ clock: () => now });
  const first = recovery.onFatal('networkError', 'fragLoadError');
  const second = recovery.onFatal('networkError', 'fragLoadError');
  const third = recovery.onFatal('networkError', 'fragLoadError');
  assert.deepEqual(
    [first, second, third].map(item => [item.action, item.attempt, item.delayMs]),
    [['retry', 1, 800], ['retry', 2, 1600], ['retry', 3, 3200]]
  );
  const fourth = recovery.onFatal('networkError', 'fragLoadError');
  assert.equal(fourth.action, 'escalate');
  assert.match(fourth.reason, /3 次/);

  now += 3001;
  assert.equal(recovery.markHealthy(), true);
  assert.equal(recovery.onFatal('networkError', 'fragLoadError').attempt, 1);
  now += 3001;
  recovery.onFatal('networkError', 'fragLoadError');
  assert.equal(recovery.markHealthy(), false);
  assert.equal(recovery.onFatal('networkError', 'fragLoadError').attempt, 3);
  assert.deepEqual(
    {
      networkRetries: recovery.stats().networkRetries,
      mediaRecoveries: recovery.stats().mediaRecoveries,
      pending: recovery.stats().pending
    },
    { networkRetries: 7, mediaRecoveries: 0, pending: false }
  );
  recovery.dispose();
});

test('媒体错误先恢复缓冲，第二次切换音频解码，之后才升级换线', async () => {
  const { createHlsRecovery } = await policy;
  const recovery = createHlsRecovery();
  const first = recovery.onFatal('mediaError', 'bufferAppendError');
  const second = recovery.onFatal('mediaError', 'bufferAppendError');
  assert.equal(first.action, 'recover-media');
  assert.equal(first.swapAudio, false);
  assert.equal(second.action, 'recover-media');
  assert.equal(second.swapAudio, true);
  assert.equal(recovery.onFatal('mediaError', 'bufferAppendError').action, 'escalate');
  assert.equal(recovery.stats().mediaRecoveries, 3);
  recovery.dispose();
});

test('格式硬失败和永久 HTTP 状态不进入退避，未知类型直接升级', async () => {
  const { createHlsRecovery, describeHlsFailure } = await policy;
  const recovery = createHlsRecovery();
  assert.equal(recovery.onFatal('networkError', 'manifestParsingError').action, 'escalate');
  assert.equal(recovery.onFatal('networkError', 'fragLoadError', { status: 404 }).action, 'escalate');
  assert.equal(recovery.onFatal('networkError', 'fragLoadError', { status: 403 }).action, 'escalate');
  assert.equal(recovery.onFatal('otherError', 'unexpected').action, 'escalate');
  assert.equal(describeHlsFailure('networkError', 'fragLoadError', 410), '资源地址不可用（HTTP 410）');
  assert.equal(describeHlsFailure('networkError', 'manifestLoadTimeOut'), '播放列表加载失败');
  assert.equal(describeHlsFailure('mediaError', ''), '媒体解码错误');
  recovery.dispose();
});

test('恢复定时器可取消，销毁后不再接受或执行任务', async () => {
  const { createHlsRecovery } = await policy;
  const recovery = createHlsRecovery();
  let ran = 0;
  assert.equal(recovery.schedule(5, () => ran++), true);
  assert.equal(recovery.schedule(5, () => ran++), false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ran, 1);
  assert.equal(recovery.schedule(5, () => ran++), true);
  recovery.dispose();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ran, 1);
  assert.equal(recovery.onFatal('networkError', 'fragLoadError').action, 'ignore');
});

test('画面比例计算覆盖宽屏、窄屏和非法值，翻转状态可归一化', async () => {
  const { normalizeView, frameSize, viewSummary } = await view;
  assert.deepEqual(normalizeView({ aspect: '16:9', flip: 'horizontal' }), { aspect: '16:9', flip: 'horizontal' });
  assert.deepEqual(normalizeView({ aspect: 'bad', flip: 'bad' }), { aspect: 'auto', flip: 'normal' });
  assert.deepEqual(frameSize(1920, 1080, '4:3'), { width: 1440, height: 1080, fit: 'stretch' });
  assert.deepEqual(frameSize(1000, 1000, '16:9'), { width: 1000, height: 562.5, fit: 'stretch' });
  assert.deepEqual(frameSize(1920, 1080, 'auto'), { width: 1920, height: 1080, fit: 'contain' });
  assert.deepEqual(frameSize(1920, 1080, 'cover'), { width: 1920, height: 1080, fit: 'cover' });
  assert.deepEqual(frameSize(0, 1080, '16:9'), { width: 0, height: 0, fit: 'contain' });
  assert.equal(viewSummary({ aspect: 'auto', flip: 'normal' }).text, '原始比例');
  assert.equal(viewSummary({ aspect: 'cover', flip: 'vertical' }).text, '铺满裁切 · 垂直翻转');
});

test('画面偏好进入用户数据白名单并拒绝非法值', () => {
  const { validate } = require('../main/profile.js');
  assert.doesNotThrow(() => validate('tvbox_player_view', { aspect: '16:9', flip: 'normal' }));
  assert.doesNotThrow(() => validate('tvbox_player_view', { aspect: 'cover', flip: 'vertical' }));
  assert.throws(() => validate('tvbox_player_view', { aspect: '21:9', flip: 'normal' }), /画面设置格式错误/);
  assert.throws(() => validate('tvbox_player_view', { aspect: 'auto', flip: 'mirror' }), /画面设置格式错误/);
});

test('浏览器 HLS 接线执行点播配置、网络恢复、媒体恢复、首片 404 换线与验证提示', async t => {
  const originalWindow = global.window;
  class FakeHls {
    static isSupported() { return true; }
    static DefaultConfig = {};
    static Events = {
      MANIFEST_PARSED: 'manifestParsed',
      FRAG_LOADED: 'fragLoaded',
      ERROR: 'error'
    };
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    static ErrorDetails = { FRAG_LOAD_ERROR: 'fragLoadError', MANIFEST_LOAD_ERROR: 'manifestLoadError' };
    static last;
    constructor(config) {
      FakeHls.last = this;
      this.config = config;
      this.levels = [{ details: { live: false } }];
      this.bandwidthEstimate = 1_200_000;
      this.handlers = new Map();
      this.loaded = [];
      this.startLoadCalls = 0;
      this.recoverCalls = 0;
      this.swapCalls = 0;
      this.destroyed = false;
    }
    on(name, fn) {
      const list = this.handlers.get(name) || [];
      list.push(fn);
      this.handlers.set(name, list);
    }
    fire(name, data) {
      for (const fn of this.handlers.get(name) || []) fn(name, data);
    }
    loadSource(url) { this.loaded.push(url); }
    attachMedia(video) { this.video = video; }
    startLoad() { this.startLoadCalls++; }
    recoverMediaError() { this.recoverCalls++; }
    swapAudioCodec() { this.swapCalls++; }
    destroy() { this.destroyed = true; }
  }
  global.window = { Hls: FakeHls };
  t.after(() => { global.window = originalWindow; });

  const makeVideo = () => Object.assign(new EventTarget(), {
    attrs: new Set(),
    hasAttribute(name) { return this.attrs.has(name); },
    removeAttribute(name) { this.attrs.delete(name); },
    load() {}
  });
  const { openBrowser } = await import('../renderer/js/player/browser.js');
  const base = (overrides = {}) => {
    const errors = [], notices = [], diagnostics = [];
    const controller = new AbortController();
    const handle = openBrowser(makeVideo(), {
      signal: controller.signal,
      url: '/api/stream?url=test',
      ready() {}, error: value => errors.push(value), hls: true,
      monitor: { enabled: () => false, log() {}, fallback() {} },
      canChangeLine: () => false, startPosition: 12.5, live: false,
      diagnose: value => diagnostics.push(value), notice: value => notices.push(value),
      ...overrides
    });
    return { handle, instance: FakeHls.last, errors, notices, diagnostics, controller };
  };

  const first = base();
  assert.equal(first.instance.config.progressive, true);
  assert.equal(first.instance.config.startLevel, -1);
  assert.equal(first.instance.config.capLevelToPlayerSize, true);
  assert.equal(first.instance.config.startPosition, 12.5);
  first.instance.fire('error', { fatal: true, type: 'networkError', details: 'fragLoadError' });
  assert.match(first.notices.at(-1), /重新连接/);
  assert.deepEqual(first.diagnostics, [{ event: 'hls_recovery', action: 'retry', type: 'networkError',
    details: 'fragLoadError', httpStatus: 0, hlsAttempt: 1 }]);
  assert.equal(first.handle.diagnostics.pending, true);
  assert.equal(first.instance.startLoadCalls, 0);
  first.handle.close();
  assert.equal(first.instance.destroyed, true);
  assert.equal(first.handle.diagnostics, null);

  const media = base();
  media.instance.fire('error', { fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  media.instance.fire('error', { fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  assert.equal(media.instance.recoverCalls, 2);
  assert.equal(media.instance.swapCalls, 1);
  media.instance.fire('error', { fatal: true, type: 'mediaError', details: 'bufferAppendError' });
  assert.match(media.errors.at(-1).playlist, /多次恢复无效/);
  assert.deepEqual(media.diagnostics.map(d => [d.action, d.hlsAttempt]),
    [['recover-media', 1], ['recover-media', 2], ['escalate', 2]]);
  assert.equal(media.handle.diagnostics.mediaRecoveries, 3);
  media.handle.close();

  const missing = base({ canChangeLine: () => true });
  missing.instance.fire('error', {
    fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 404 }
  });
  await Promise.resolve();
  assert.deepEqual(missing.errors, [{ missing: 404 }]);
  assert.deepEqual(missing.diagnostics, [{ event: 'hls_recovery', action: 'switch-line',
    type: 'networkError', details: 'fragLoadError', httpStatus: 404, hlsAttempt: 0 }]);
  assert.equal(missing.handle.diagnostics.networkRetries, 0);
  missing.handle.close();

  const name = 'X-TVBox-Playback-Error';
  const code = 'YUEYUE_VERIFICATION_REQUIRED';
  const denial = { type: 'networkError', details: 'levelLoadError', response: { code: 403 } };
  for (const networkDetails of [
    { status: 403, headers: new Headers({ [name]: code, 'Set-Cookie': 'private' }) },
    { status: 403, getResponseHeader: key => key === name ? code : null }
  ]) {
    const blocked = base({ canChangeLine: () => true });
    blocked.instance.fire('error', { ...denial, fatal: false, networkDetails });
    assert.deepEqual(blocked.errors, [{ verification: true }]);
    blocked.instance.fire('error', { ...denial, fatal: true, networkDetails });
    blocked.instance.video.dispatchEvent(new Event('error'));
    assert.equal(blocked.errors.length, 1);
    assert.deepEqual(blocked.diagnostics, [{ event: 'hls_recovery', action: 'verification',
      type: 'networkError', details: 'levelLoadError', httpStatus: 403, hlsAttempt: 0 }]);
    assert.equal(blocked.handle.diagnostics.pending, false);
    blocked.handle.close();
  }

  const pending = base();
  pending.instance.fire('error', { fatal: true, type: 'networkError', details: 'fragLoadError' });
  assert.equal(pending.handle.diagnostics.pending, true);
  pending.instance.fire('error', { fatal: true, type: 'networkError', details: 'manifestLoadError',
    networkDetails: { status: 403, headers: new Headers({ [name]: code }) } });
  assert.equal(pending.handle.diagnostics.pending, false);
  assert.deepEqual(pending.errors, [{ verification: true }]);
  assert.equal(pending.diagnostics.at(-1).hlsAttempt, 1);
  pending.handle.close();

  for (const networkDetails of [undefined, { headers: new Headers({ [name]: 'unknown' }) },
    { getResponseHeader() { throw Error('unavailable'); } }]) {
    const ordinary = base();
    ordinary.instance.fire('error', { ...denial, fatal: true, networkDetails });
    assert.match(ordinary.errors[0].playlist, /HTTP 403/);
    assert.equal(ordinary.diagnostics[0].action, 'escalate');
    ordinary.handle.close();
  }
  const other = base();
  other.instance.fire('error', { ...denial, fatal: true, response: { code: 502 },
    networkDetails: { headers: new Headers({ [name]: code }) } });
  assert.equal(other.handle.diagnostics.pending, true);
  assert.equal(other.diagnostics[0].httpStatus, 502);
  other.handle.close();
});
