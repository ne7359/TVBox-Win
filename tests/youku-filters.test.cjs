'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const transport = require('../lib/transport');
const { readYoukuFilters } = require('../lib/sources/youku');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

const url = 'https://www.youku.com/category/data?pageNo=1&params=' +
  encodeURIComponent(JSON.stringify({ type: '电影' }));
const body = rows => Buffer.from(JSON.stringify({ data: { filterData: { filter: { filterData: rows } } } }));
const rows = [
  { filterType: 'type', subFilter: [{title:'电影'}, {title:'剧集'}] },
  { filterType: 'source', subFilter: [{title:'来源'}, {title:'甲',value:0}, {title:'乙',value:'07'}] },
  { filterType: 'tags', subFilter: [{title:'题材'}, {title:'幽默',value:'喜剧,搞笑',action:'忽略'}] }
];
const groups = [
  { key:'source', name:'来源', value:[{n:'来源',v:''}, {n:'甲',v:'0'}, {n:'乙',v:'07'}] },
  { key:'tags', name:'题材', value:[{n:'题材',v:''}, {n:'幽默',v:'喜剧,搞笑'}] }
];

test('优酷保留接口的组序、零值、前导零和含逗号的选项，排除分类导航和附加字段', () => {
  assert.deepEqual(readYoukuFilters(url, body(rows)), { tid:'电影', groups });
});

test('其他地址、后续页及不完整的优酷响应不会覆盖已有条件', () => {
  for (const other of [url.replace('www.youku.com','example.test'), url.replace('/category/data','/other'),
    url.replace('pageNo=1','pageNo=2'), url.split('params=')[0] + 'params=bad']) {
    assert.equal(readYoukuFilters(other, body(rows)), null);
  }
  for (const invalid of [Buffer.from('{'), Buffer.from('{}'), body([]), body([rows[0]]),
    body([{filterType:'tags',subFilter:[{title:'题材'}, {}]}])]) {
    assert.equal(readYoukuFilters(url, invalid), null);
  }
});

test('优酷 Worker 从同一次分类请求提取完整筛选，翻页及返回首页时保留更新', async t => {
  const state = { drpyWorkers: new Map() };
  t.after(() => killStateWorkers(state));
  const calls = [];
  t.mock.method(transport, 'request', (target, opts, respond) => {
    calls.push(target.href);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => respond(Object.assign(Readable.from([body(calls.length === 1 ? rows : rows.slice(0,2))]),
      { statusCode: 200, headers: {} }));
    return req;
  });
  const code = `
    function home() { return { filters: { '电影': [{key:'旧组'}], '剧集': [{key:'另一组'}] } }; }
    function category(tid, pg) {
      req('${url}'.replace('pageNo=1', 'pageNo=' + pg));
      return { list: [{ vod_name: '样片', vod_id: pg }] };
    }
  `;
  const site = { key:'drpy_js_优酷', _drpy:{ kind:'inline', code } };
  for (const pg of [1, 2]) {
    const page = await drpyEngineCall(state, site, 'category', {tid:'电影', pg});
    assert.equal(page.list[0].vod_id, pg);
    assert.equal(page.replaceFilters, true);
    assert.deepEqual(page.filters, { 电影: groups });
  }
  const home = await drpyEngineCall(state, site, 'home', {});
  assert.deepEqual(home.filters, { 电影: groups, 剧集:[{key:'另一组'}] });
  assert.deepEqual(calls, [url, url.replace('pageNo=1','pageNo=2')]);
});
