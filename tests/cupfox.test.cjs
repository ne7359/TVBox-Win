const test = require('node:test');
const assert = require('node:assert/strict');
const { needsCupfoxFilters, cupfoxCategory } = require('../lib/sources/cupfox');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

const subjects = `
  <a class="movie-list-subject" href="/filter/?type=movie">全部</a>
  <a class="movie-list-subject" href="/filter/?type=movie&amp;year=lt__2010">旧片</a>
  <a class="movie-list-subject" href="/filter/?type=movie&amp;country=jp">日本</a>
  <a class="movie-list-subject" href="/filter/?type=movie&amp;genre=ke-huan">科幻</a>
  <a class="movie-list-subject" href="/filter/?type=movie&amp;genre=ke-huan">重复项</a>
  <a class="movie-list-subject" href="/filter/?type=tv&amp;genre=xi-ju">其他分类</a>`;
const card = id => `<article class="movie-list-item">
  <a href="/vod-detail/${id}.html"><img data-original="/img/${id}.jpg">
    <span class="movie-title">样片 ${id}</span><span class="movie-rating">8.0</span>
  </a></article>`;
const reply = html => ({ statusCode: 200, body: Buffer.from(html) });

test('茶杯狐仅为原有无筛选脚本补齐分类，不接管其他站点或新版脚本', async () => {
  const site = { key: 'cupfox_in', filterable: 0 };
  const code = 'https://www.cupfox.in/type/';
  assert.equal(needsCupfoxFilters(site, code), true);
  assert.equal(needsCupfoxFilters({ ...site, key: 'cupfox_in_2', _origKey: site.key }, code), true);
  assert.equal(needsCupfoxFilters({ ...site, key: 'other' }, code), false);
  assert.equal(needsCupfoxFilters({ ...site, filterable: 1 }, code), false);
  assert.equal(needsCupfoxFilters(site, code + ' /filter/'), false);
  assert.equal(needsCupfoxFilters(site, 'https://example.test/type/'), false);
  let calls = 0;
  assert.equal(await cupfoxCategory({ tid: 'other' }, () => { calls++; }), null);
  assert.equal(calls, 0);
});

test('订阅仍标记 filterable=0 时优先使用新版脚本返回的筛选', async t => {
  const state = { drpyWorkers: new Map() };
  t.after(() => killStateWorkers(state));
  const code = `
    const url = "https://www.cupfox.in/type/";
    function home() { return { filters: {movie:[{key:'custom',value:[{n:'原生',v:'native'}]}]} }; }
    function category(tid,pg,filter,extend) { return {list:[{vod_name:extend.custom}]}; }
  `;
  const site = {key:'cupfox_in',filterable:0,_drpy:{kind:'inline',code}};
  const home = await drpyEngineCall(state,site,'home',{});
  assert.equal(state.drpyWorkers.get(site.key).cupfoxFilters,false);
  const extend = { custom:home.filters.movie[0].value[0].v };
  const result = await drpyEngineCall(state,site,'category',{tid:'movie',extend});
  assert.equal(result.list[0].vod_name,'native');
});

test('茶杯狐首次进入分类前即可显示站方选项，分类之间不混用类型', async t => {
  const state = { drpyWorkers: new Map() };
  t.after(() => killStateWorkers(state));
  const code = `
    const url = "https://www.cupfox.in/type/";
    function home() { return { class:[{type_id:'movie'},{type_id:'tv'}],list:[] }; }
  `;
  const site = {key:'cupfox_in',filterable:0,_drpy:{kind:'inline',code}};
  const { filters } = await drpyEngineCall(state, site, 'home', {});
  for (const tid of ['movie', 'tv', 'anime', 'show', 'doc']) {
    assert.deepEqual(filters[tid].map(g => g.key), ['year','country','genre']);
    assert(filters[tid][1].value.some(v => v.n === '日本' && v.v === 'jp'));
  }
  assert(filters.tv[2].value.some(v => v.v === 'qing-jing-xi-ju'));
  assert(!filters.movie[2].value.some(v => v.v === 'qing-jing-xi-ju'));
  assert(filters.show[2].value.some(v => v.v === 'zhen-ren-xiu'));
});

test('筛选页连接重置时只追加一次同条件请求，沿用总超时并取最新选项', async () => {
  const calls = [];
  const reset = Object.assign(new Error('连接中断'), {code:'ECONNRESET'});
  const result = await cupfoxCategory({tid:'movie'}, async (url, opts) => {
    calls.push({url,opts});
    if (calls.length === 1) throw reset;
    return reply(subjects + card(1));
  });
  assert.equal(calls.length,2);
  assert.equal(calls[1].url,calls[0].url);
  assert.equal(calls[1].opts.signal,calls[0].opts.signal);
  assert(calls[1].opts.noRetry);
  assert.equal(result.filters.movie[0].value[1].n,'旧片');
  let failures = 0;
  const down = async () => { failures++; throw reset; };
  assert.equal(await cupfoxCategory({tid:'movie'}, down), null);
  assert.equal(failures,2);
  await assert.rejects(cupfoxCategory({tid:'movie',extend:{country:'jp'}}, down), /连接中断/);
  assert.equal(failures,4);
});

test('茶杯狐提取当前分类的年份、地区和类型，组合筛选后翻页保留参数', async () => {
  const urls = [];
  const request = async url => {
    urls.push(new URL(url));
    const cards = urls.at(-1).searchParams.get('page') === '1'
      ? Array.from({ length: 24 }, (_, i) => card(i + 1)).join('') : card(25) + card(25);
    return reply(subjects + cards);
  };
  const first = await cupfoxCategory({ tid: 'movie' }, request);
  const all = { n: '全部', v: '' };
  assert.deepEqual(first.filters.movie, [
    { key: 'year', name: '年份', value: [all, { n: '旧片', v: 'lt__2010' }] },
    { key: 'country', name: '地区', value: [all, { n: '日本', v: 'jp' }] },
    { key: 'genre', name: '类型', value: [all, { n: '科幻', v: 'ke-huan' }] }
  ]);
  assert.equal(first.pagecount, 2);
  const extend = Object.fromEntries(first.filters.movie.map(g => [g.key, g.value[1].v]));
  const filtered = await cupfoxCategory({ tid: 'movie', pg: 1, extend }, request);
  const next = await cupfoxCategory({ tid: 'movie', pg: '2', extend }, request);
  assert.equal(filtered.filters, undefined);
  assert.equal(next.filters, undefined);
  assert.equal(next.page, 2);
  assert.equal(next.pagecount, 2);
  assert.deepEqual(next.list, [{
    vod_id: '25', vod_name: '样片 25', vod_pic: 'https://www.cupfox.in/img/25.jpg', vod_remarks: '8.0'
  }]);
  assert.equal(urls[0].href, 'https://www.cupfox.in/filter/?type=movie&page=1');
  for (const page of [1, 2]) {
    assert.deepEqual(Object.fromEntries(urls[page].searchParams), { type: 'movie', ...extend, page: String(page) });
  }
});

test('茶杯狐筛选请求失败时只允许无条件分类回退到原脚本', async () => {
  const filtered = { tid: 'movie', extend: { country: 'jp' } };
  const unavailable = async () => ({ statusCode: 503 });
  assert.equal(await cupfoxCategory({ tid: 'movie', extend: { country: '' } }, unavailable), null);
  await assert.rejects(cupfoxCategory(filtered, unavailable), /503/);
  await assert.rejects(cupfoxCategory(filtered, async () => reply(card(7))), /未返回筛选页面/);
  const empty = await cupfoxCategory(filtered, async () => reply(subjects));
  assert.deepEqual(empty.list, []);
  assert.equal(empty.pagecount, 1);
});
