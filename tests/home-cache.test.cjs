'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const site = { key: '厂长', _ext: true, api: 'csp_NewCzGuard', _engine: 'cms', _extCmsBase: 'https://cms.test/vod' };
const source = 'https://sub.test/tv.json?token=private-sub';
const home = {
  class: [{ type_id: '0', type_name: '电影' }],
  list: [{ vod_id: 0, vod_name: '样片', vod_pic: 'https://img.test/0.jpg', vod_remarks: '完结', vod_year: 2025 }],
  filters: { 0: [{ key: 'year', name: '年份', value: [{ n: '全部', v: '' }, { n: '2025', v: '2025' }] }] }
};

async function setup(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key)
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const {readHomeCache:read, writeHomeCache:write, clearHomeCache:clear} = await import('../renderer/js/home/home-cache.js');
  return {read, write, clear, storage, data};
}

test('按订阅、站点、实际接口和规则隔离，只缓存展示数据', async t => {
  const {read, write, clear, data} = await setup(t);
  const current = { ...site, ext: { token: 'private-rule' }, api: 'https://a.test/vod?key=private-api' };
  const item = { ...home.list[0], vod_play_url: 'https://media.test/1.m3u8', headers: { Cookie: 'private-cookie' } };
  assert(write(current, source, { ...home, list: [item], other: 'private-key' }));
  const first = read(current, source);
  assert.deepEqual(first.home, home);
  assert(!first.category);
  first.home.list[0].vod_name = '不能改写缓存';
  assert.deepEqual(read(current, source).home, home);
  assert.equal(read(current, 'https://other.test/sub'), null);
  for (const patch of [{ key:'other' }, { api:'csp_NewCz' }, { _extCmsBase:'https://other.test' },
    { _alias:'other' }, { _engine:'backend' }, { _extSrc:'other' }, { ext:{} }]) {
    assert.equal(read({ ...current, ...patch }, source), null);
  }
  assert.doesNotMatch(JSON.stringify([...data]), /private-|media\.test|vod_play_url|headers/);
  assert(write(site, source, home));
  assert(clear(current, source));
  assert.equal(read(current, source), null);
  assert.deepEqual(read(site, source).home, home);
});

test('首页仅分类时缓存首分类第一页，保留筛选、分页和零值 ID', async t => {
  const {read, write} = await setup(t);
  const head = { ...home, class: [{ type_id: 0, type_name: '电影' }], list: [] };
  const category = { list: home.list, page: 1, pagecount: 5, filters: home.filters[0], replaceFilters: true };
  assert(write(site, source, head, { ...category, tid: 0 }));
  const hit = read(site, source);
  assert.deepEqual(hit.home, { ...home, list: [] });
  assert.deepEqual(hit.category, category);
  for (const extra of [{ page:2 }, { tid:'other' }, { extend:{year:'2025'} }, { error:'失败' }, { list:[] }]) {
    assert.equal(write(site, source, head, { ...category, ...extra }), false);
  }
  assert.deepEqual(read(site, source), hit);
});

test('空数据、加载失败、直播、禁用源和敏感地址不会占用首页缓存', async t => {
  const {read, write, data} = await setup(t);
  for (const patch of [{ key:'__lives__' }, { _engine:'live' }, { _virtualLives:true }, { _ok:false }, { enable:false }]) {
    assert.equal(write({ ...site, ...patch }, source, home), false);
  }
  for (const entry of [null, {}, { list: [] }, { ...home, error:'超时' }, { ...home, success:false }]) {
    assert.equal(write(site, source, entry), false);
  }
  assert.equal(data.size, 0);
  const list = [
    { vod_id:'https://stream.test/play.m3u8', vod_name:'播放链接' },
    { vod_id:'https://user:private-pass@host.test/path', vod_name:'凭证' },
    { vod_id:'safe', vod_name:'样片', vod_pic:'https://img.test/a.jpg?token=private-pic' }
  ];
  const filters = { 0:[{ key:'Cookie', value:[{n:'cookie',v:'private-cookie'}] }] };
  assert(write(site, source, { ...home, list, filters }));
  assert.deepEqual(read(site, source).home.list, [{ vod_id:'safe', vod_name:'样片' }]);
  assert.doesNotMatch(JSON.stringify([...data]), /private-|stream\.test/);
});

test('半小时后过期，异常时钟和损坏存储不返回旧首页', async t => {
  const {read, write, data} = await setup(t);
  let time = 10000;
  t.mock.method(Date, 'now', () => time);
  assert(write(site, source, home));
  assert.equal(read(site, source).at, time);
  time--;
  assert.equal(read(site, source), null);
  time += 30 * 60 * 1000;
  assert(read(site, source));
  time++;
  assert.equal(read(site, source), null);
  const key = [...data.keys()][0];
  data.set(key, '{bad');
  assert.equal(read(site, source), null);
  assert(write(site, source, home));
  assert.deepEqual(read(site, source).home, home);
});

test('按数量和总体积裁掉最旧首页，空间不足和不可用存储不干扰正常加载', async t => {
  const {read, write, clear, storage, data} = await setup(t);
  for (let i = 0; i < 13; i++) assert(write(site, source + i, home));
  assert.equal(read(site, source + 0), null);
  assert(read(site, source + 1));
  const large = { list: Array.from({length:100}, (_,i) => ({vod_id:i,vod_name:'片名',vod_actor:'a'.repeat(1900)})) };
  for (let i = 0; i < 3; i++) assert(write(site, 'big' + i, large));
  assert.equal(read(site, 'big0'), null);
  assert(read(site, 'big2'));
  assert([...data.values()][0].length <= 512 * 1024);
  const save = storage.setItem;
  storage.setItem = (k,v) => { if (v.length > 1024) throw Error('配额不足'); save(k,v); };
  assert(write(site, source, home));
  assert.equal(read(site, 'big2'), null);
  assert.equal(write(site, 'oversize', large), false);
  assert(read(site, source));
  Object.defineProperty(globalThis, 'localStorage', { configurable:true, get() { throw Error('存储不可用'); } });
  assert.equal(read(site, source), null);
  assert.equal(write(site, source, home), false);
  assert.equal(clear(site, source), false);
});
