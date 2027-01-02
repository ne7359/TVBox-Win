'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { profile, validate } = require('../main/profile');

test('QTM 按作品片头尾与上游 tvboxw_skips 校验并存，无效秒数被拒绝', async () => {
  for (const n of [-1, 1.5, '90', 601, null]) {
    assert.throws(() => validate('tvboxw_skips', { ['a'.repeat(64)]: { skipIntro: n, skipOutro: 30 } }));
  }
  validate('tvboxw_skip', { work1: { intro: 80, outro: 60 } });
  const { resumeInfo } = await import('../renderer/js/player-context.js');
  assert.equal(resumeInfo({ duration: 1800, currentTime: 1800 }).startSeek, 0);
  assert.equal(resumeInfo({ duration: 1800, currentTime: 920 }).startSeek, 920);
});

test('按作品保存和清除，重启、跨窗口写入冲突及迁移均保留正确配置', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-skips-'));
  const Channel = global.BroadcastChannel;
  let db = profile(dir), conflict = true;
  const A = 'a'.repeat(64), B = 'b'.repeat(64);
  const first = { skipIntro: 80, skipOutro: 100 }, second = { skipIntro: 40, skipOutro: 0 };
  const key = 'tvboxw_skips';
  global.BroadcastChannel = EventTarget;
  global.window = { addEventListener() {}, tvboxNative: { profile(req) {
    if (conflict && req.key === key && req.op === 'put') {
      conflict = false;
      db({ ...req, value: { [B]: second } });
    }
    return structuredClone(db(req));
  } } };
  t.after(() => {
    global.BroadcastChannel = Channel;
    delete global.window;
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && /^tvbox-skips-[\w-]{6}$/.test(path.basename(dir))) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const store = await import('../renderer/js/store.js');
  assert(store.saveSettings({ skipIntro: 90, skipOutro: 90, autoNext: true }));
  assert.equal(store.getSettings().skipIntro, 90); // QTM 全局片头尾保留作兜底
  assert(store.saveSkipTimes(A, first));
  db = profile(dir);
  assert.deepEqual(store.getSkipTimes(A), first);
  assert.deepEqual(store.getSkipTimes(B), second);
  const backup = store.exportProfile();
  assert(store.saveSkipTimes(A, { skipIntro: 0, skipOutro: 0 }));
  assert.equal(store.getSkipTimes(A), undefined);
  assert.deepEqual(store.getSkipTimes(B), second);
  db.prepareImport(backup).commit();
  assert.deepEqual(profile(dir)({ op: 'get', key }).value, { [A]: first, [B]: second });
});
