'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const modulePromise = import('../renderer/js/home/cms-filters.js');
const list = [
  { vod_area: '美国', vod_year: 2020, vod_class: '动作,冒险' },
  { vod_area: '日本', vod_year: '2021', vod_class: '动作，犯罪' },
  { vod_area: '美国', vod_year: '2021', vod_class: '动作/冒险' }
];

test('只展示经分类请求验证的维度，忽略参数时不展示', async () => {
  const { discoverFilters } = await modulePromise;
  const calls = [];
  const { groups } = await discoverFilters(list, '6', async body => {
    calls.push(body);
    return { list: body.extend.year ? list : [list[0], list[2]] };
  });
  assert.deepEqual(calls.map(b => b.extend), [{area:'美国'}, {year:'2021'}, {class:'冒险'}]);
  assert.ok(calls.every(b => b.pg === 1 && b.tid === '6'));
  assert.deepEqual(groups.map(g => g.key), ['area','class']);
  assert.deepEqual(groups[1].value.map(o => o.v), ['', '动作','冒险','犯罪']);
});

test('无字段、空结果、过期缓存与超时不会生成筛选', async () => {
  const { discoverFilters } = await modulePromise;
  let calls = 0;
  const empty = await discoverFilters([{},{}], '6', () => calls++);
  assert.deepEqual(empty.groups, []);
  assert.equal(calls, 0);
  const result = await discoverFilters(list, '6', async ({extend}) => {
    if (extend.area) throw Error('timeout');
    return extend.year ? {list:[]} : {list:[list[0]], _gatewayStale:true};
  });
  assert.equal(result.failed, true);
  assert.deepEqual(result.groups, []);
});

test('原生数组和分类字典均优先，后返回的原生配置覆盖推断结果', async () => {
  const { discoverFilters, nativeGroups } = await modulePromise;
  const native = [{key:'sort', name:'排序', value:[{n:'热门',v:'hits'}]}];
  assert.deepEqual(nativeGroups(native,'6'), native);
  assert.deepEqual(nativeGroups({7:native},'6'), []);
  const result = await discoverFilters(list, '6', async ({extend}) =>
    extend.year ? {filters:{6:native},list:[]} : {list:[list[0]]});
  assert.deepEqual(result, {native});
});

test('部分维度失败仍保留可用年份，支持清空与旧片', async () => {
  const { discoverFilters } = await modulePromise;
  const result = await discoverFilters([...list,{vod_year:'1948'}], '6', async ({extend}) => {
    if (!extend.year) throw Error('timeout');
    return {list:[list[1]]};
  });
  assert.deepEqual(result.groups.map(g => g.key), ['year']);
  const years = result.groups[0].value.map(o => o.v);
  assert.equal(years[0], '');
  assert.ok(years.includes('1948') && years.includes('2020'));
});
