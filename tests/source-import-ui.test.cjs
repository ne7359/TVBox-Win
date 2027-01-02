const test = require('node:test');
const assert = require('node:assert/strict');

test('多仓在预览和提交时按地址去重，写入冲突后保留其它窗口的新增源和本地配置', async t => {
  const key = 'tvbox_user_sources';
  const original = { name: '原配置', url: 'https://example.test/影视.json', lastUpdated: 42 };
  const other = { name: '另一窗口', url: 'https://example.test/二.json' };
  const local = {
    name: '本地 片库', url: 'tvbox-local://' + 'a'.repeat(64),
    localConfig: { sites: [{ key: '本地', type: 1, api: 'https://example.test/vod' }] }
  };
  const remote = { name: '第三仓', url: 'https://example.test/三.json' };
  let saved = [original], revision = 1, writes = 0;
  function profile(req) {
    if (req.key !== key) return { value: null, revision: 1 };
    if (req.op === 'get') return { value: structuredClone(saved), revision };
    if (revision === 1) {
      saved.push(other);
      revision++;
      return { conflict: true };
    }
    assert.equal(req.revision, revision);
    saved = structuredClone(req.value);
    revision++;
    writes++;
    return { ok: true };
  }
  const Channel = global.BroadcastChannel;
  global.BroadcastChannel = EventTarget;
  global.window = { tvboxNative: { profile }, addEventListener() {} };
  t.after(() => { delete global.window; global.BroadcastChannel = Channel; });
  const store = await import('../renderer/js/store.js');
  const candidates = [
    { name: '重名配置', url: encodeURI(original.url) },
    { name: '第二仓', url: encodeURI(other.url) },
    local, remote, { ...remote, url: encodeURI(remote.url) }
  ];
  const preview = store.newSources(candidates);
  assert.deepEqual(preview.map(s => s.name), ['第二仓', '本地 片库', '第三仓']);
  assert.deepEqual(saved, [original]);
  const batch = store.addSources(preview);
  assert.equal(batch.added, 2);
  assert.deepEqual(batch.list, [original, other, local, { ...remote, url: encodeURI(remote.url) }]); // QTM 中文名地址入库前 percent 编码
  assert.deepEqual(saved, batch.list);
  assert.equal(store.addSources(candidates).added, 0);
  assert.equal(writes, 1);
  assert.equal(store.sourceTypeBadge(local.url).label, '本地');
  assert.deepEqual(store.exportProfile()[key][2].localConfig, local.localConfig);
});
