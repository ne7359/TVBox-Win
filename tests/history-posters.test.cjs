const test = require('node:test');
const assert = require('node:assert/strict');

const work = { siteKey: 'one', sourceId: 's1', vodId: '7', vodName: '示例' };
const url = 'https://images.example.test/poster.jpg';

test('历史和收藏在同一作品内保留封面，旧数据展示时不写回', async t => {
  const profile = new Map();
  const channel = global.BroadcastChannel;
  global.BroadcastChannel = EventTarget;
  global.window = {
    addEventListener() {},
    tvboxNative: { profile(req) {
      if (req.op === 'get') return { value: structuredClone(profile.get(req.key)), revision: 1 };
      profile.set(req.key, structuredClone(req.value));
      return { ok: true };
    } }
  };
  t.after(() => { global.BroadcastChannel = channel; delete global.window; });
  const store = await import('../renderer/js/store.js');
  const history = 'tvbox_play_history', favorites = 'tvboxw_favorites';
  assert.equal(store.findSavedPoster(work), '');
  store.savePlayHistory({ ...work, epId: '1', vodPic: url });
  store.savePlayHistory({ ...work, epId: '1', vodPic: '   ' });
  store.savePlayHistory({ ...work, vodId: 7, epId: '2', vodPic: 'null' });
  assert.equal(profile.get(history)[0].vodPic, url);
  assert.equal(profile.get(history)[0].episodes[0].vodPic, url);
  assert(store.toggleFavorite({ ...work, vodPic: '' }));
  assert.equal(profile.get(favorites)[0].vodPic, url);
  store.clearHistory();
  assert.equal(store.findSavedPoster(work), url);
  for (const changes of [{ sourceId: 's2' }, { sourceId: '' }, { siteKey: 'two' }, { vodId: '8' }]) {
    assert.equal(store.findSavedPoster({ ...work, ...changes }), '');
  }

  // 同一组里更新较晚的旧集可能没有图。URL 形式的作品 ID 参与分组和整组删除。
  const row = { ...work, vodId: '/show/7', vodPic: '', epId: '2', updatedAt: 20 };
  profile.set(history, [{ ...row, episodes: [{ ...row, epId: '1', vodPic: url, updatedAt: 10 }] },
    { ...work, vodPic: '', updatedAt: 15 }, { ...row, siteKey: 'two', updatedAt: 5 }]);
  profile.set(favorites, [{ ...work, vodPic: url }, { ...row, vodPic: '' }]);
  const original = structuredClone(profile);
  const library = store.getLibrary();
  assert.deepEqual(library.history.map(group => group.records[0].vodPic), [url, url, '']);
  assert.equal(library.favorites[1].vodPic, url);
  assert.equal(store.findSavedPoster(row), url);
  assert.deepEqual(profile, original);
  assert(store.removeHistoryGroup(library.history[0].key));
  assert.deepEqual(profile.get(history).map(h => h.siteKey), ['one', 'two']);
  assert.equal(profile.get(history)[0].vodId, '7');
});
