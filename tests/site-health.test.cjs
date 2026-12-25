'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const source = 'https://example.test/main.json';
const site = {key:'film', _ext:true, _engine:'cms'};
let store, discovery, rankSearchSites, scopedResourceSite, probeSite;
const stats = () => store.readJSON('tvboxw_health', {});
const stat = () => stats()[discovery.stationId(site, source)];
const label = () => discovery.healthLabel(site, stat());

test.before(async () => {
  const profile = new Map();
  global.window = {addEventListener() {}};
  global.localStorage = {
    getItem: key => profile.get(key) ?? null,
    setItem: (key, value) => profile.set(key, value)
  };
  global.BroadcastChannel = EventTarget;
  store = await import('../renderer/js/store.js');
  discovery = await import('../renderer/js/home/discovery.js');
  ({rankSearchSites, scopedResourceSite} = await import('../renderer/js/home/search.js'));
  ({probeSite} = await import('../renderer/js/home/site-request.js'));
});
test.beforeEach(() => store.writeJSON('tvboxw_health', {}));

test('体检验证首分类影片，区分空列表、仅搜索、未支持和失败', async () => {
  const actions = [];
  let list = [];
  const probe = (s, url, options) => probeSite(s, url, { ...options, request: async (_, action, body) => {
    actions.push(action);
    if (action === 'home') return {class:[{type_id:'0'}], list:[]};
    assert.equal(body.tid, '0');
    return {list};
  }});
  assert.equal(label(), '列表未测试');
  const locked = {...site, _ok:false};
  await discovery.testSiteHealth(locked, source, probe);
  assert.equal(discovery.healthLabel(locked), '暂不支持');
  assert.equal(stat(), undefined);
  await discovery.testSiteHealth({...site, _engine:'pansoo'}, source, probe);
  assert.match(label(), /仅支持搜索/);
  assert.match(discovery.healthLabel({...site, _engine:'pansearch'}, stat()), /仅支持搜索/);
  assert.deepEqual(actions, []);
  await discovery.testSiteHealth(site, source, probe);
  assert.deepEqual(actions, ['home','category']);
  assert.match(label(), /列表为空/);
  assert.equal(stat().requests, 0);
  list = [{vod_name:'缺少 ID'}];
  await discovery.testSiteHealth(site, source, probe);
  assert.match(label(), /列表加载失败/);
  assert.equal(stat().streak, 1);
  list = [{vod_name:'已验证', vod_id:0}];
  await discovery.testSiteHealth(site, source, probe);
  assert.match(label(), /影片可加载/);
  assert.equal(stat().streak, 0);
});

test('固定搜索源在超过 70 个高优先站点时仍保留名额，手动暂停后尊重设置', () => {
  const high = Array.from({length: 70}, (_, i) => ({...site, key: 'hot-' + i}));
  const pinned = {...site, key: 'panresource', _engine: 'pansearch', alwaysSearch: true};
  const stats = Object.fromEntries(high.map(item => [discovery.stationId(item, source), {priority: 1}]));
  const first = rankSearchSites([...high, pinned], source, stats);
  assert.equal(first.pool.length, 70);
  assert(first.pool.includes(pinned));
  stats[discovery.stationId(pinned, source)] = {priority: -1};
  const paused = rankSearchSites([...high, pinned], source, stats);
  assert(!paused.pool.includes(pinned));
});

test('选中已配置的网盘资源时搜索范围只保留该站点，普通站点仍走全网聚合', () => {
  const resource = {...site, key: 'panresource', _engine: 'pansearch'};
  assert.equal(scopedResourceSite(resource), resource);
  assert.equal(scopedResourceSite({...resource, _engine: 'cms'}), null);
  assert.equal(scopedResourceSite({...resource, _ok: false}), null);
  const rank = rankSearchSites([resource], source, {});
  assert.deepEqual(rank.pool, [resource]);
});

test('两次连续失败后暂缓搜索，优先和暂停设置保留，时限届满自动恢复', t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const other = {...site, key:'other'};
  const id = discovery.stationId(site, source);
  const rank = () => rankSearchSites([site,other], source, stats());
  discovery.recordSiteHealth(site, source, false, 6000);
  assert.deepEqual(rank().pool, [other,site]);
  now += 200;
  store.recordHealth(id, false, 15000);
  assert.equal(discovery.coolingDown(site, source), true);
  assert.equal(discovery.coolingDown(site, source + '?another'), false);
  assert.deepEqual(rank(), {pool:[other],cooling:1});
  now += 10000;
  store.recordHealth(id, null, 0, false, 1);
  assert.deepEqual(rank().pool, [site,other]);
  store.recordHealth(id, null, 0, false, -1);
  assert.deepEqual(rank(), {pool:[other],cooling:0});
  now += 50000;
  assert.equal(discovery.coolingDown(site, source), false);
  assert.deepEqual(rank().pool, [other]);
  store.recordHealth(id, null, 0, false, 0);
  assert.deepEqual(rank().pool, [site,other]);
  discovery.recordSiteHealth(site, source, false, 3000);
  assert.equal(stat().streak, 1);
  now += 61000;
  discovery.recordSiteHealth(site, source, false, 3000);
  assert.equal(stat().streak, 1);
});

test('手动体检可立即恢复，取消体检、起播失败不会误封站点', async () => {
  const id = discovery.stationId(site, source);
  const controller = new AbortController();
  store.recordHealth(id, false, 1000, true);
  store.recordHealth(id, false, 1000, true);
  assert.equal(discovery.coolingDown(site, source), false);
  await discovery.testSiteHealth(site, source, (_, url, {signal}) => {
    controller.abort();
    signal.throwIfAborted();
  }, controller.signal);
  assert.equal(stat().listing, undefined);
  discovery.recordSiteHealth(site, source, false, 2000);
  discovery.recordSiteHealth(site, source, false, 2000);
  assert.equal(discovery.coolingDown(site, source), true);
  await discovery.testSiteHealth(site, source, async () => ({list:[{vod_id:1, vod_name:'恢复'}]}));
  assert.equal(discovery.coolingDown(site, source), false);
  assert.match(label(), /影片可加载/);
  assert.equal(stat().plays, 2);
});
