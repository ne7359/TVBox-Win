'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { collectMediaFiles } = require('../backend/quark-share.cjs');

const folder = (fid, name = fid) => ({ fid, file_name: name, file: false });
const video = (fid, name = fid + '.mp4') => ({ fid, file_name: name, file: true, share_fid_token: 'token-' + fid });
const rows = (count, prefix = '') => Array.from({ length: count }, (_, i) => video(prefix + (count - i)));
const page = (list, total) => ({ data: { list }, metadata: { _total: total } });

function collect(read) {
  const client = {
    async get(url, params, opts) {
      assert.equal(url, 'fixture');
      assert.equal(params.pwd_id, 'share');
      assert.equal(params.stoken, 'test');
      assert.equal(params._fetch_total, 1);
      assert.equal(params._size, 100);
      assert.equal(opts.requireCookie, false);
      return read(params.pdir_fid, params._page);
    }
  };
  return collectMediaFiles(client, 'share', 'test', {
    url: 'fixture',
    normalize: (row, path) => ({
      fid: row.fid, name: row.file_name, shareFidToken: row.share_fid_token, file: row.file !== false, path
    }),
    isMedia: entry => entry.file && entry.name.endsWith('.mp4'),
    join: (path, name) => path ? path + '/' + name : name
  });
}

test('夸克四层目录按外层总数翻页，跨季同名剧集按目录和集数正序排列', async () => {
  const calls = [];
  const files = await collect((id, n) => {
    calls.push([id, n]);
    if (id === '0') return page([folder('a', '合集')]);
    if (id === 'a') return page([{ fid: 'b', file_name: '视频', dir: true }]);
    if (id === 'b') return page([{ fid: 'c', file_name: '原画', file_type: 0 }]);
    if (id === 'c') return page([folder('10', '第10季'), folder('2', '第2季')]);
    const total = id === '10' ? 103 : 101;
    const list = rows(total, id+'-').map((item, i) => ({
      ...item, file_name: i === total - 1 ? '001.mp4' : (total - i) + '.mp4'
    }));
    return page(list.slice((n-1)*100, n*100), String(total));
  });
  assert.equal(files.length, 204);
  assert.deepEqual(calls.slice(4), [['10', 1], ['2', 1], ['10', 2], ['2', 2]]);
  for (const [i, season] of [[0, '2'], [101, '10']]) {
    assert.equal(files[i].name, '001.mp4');
    assert.equal(files[i].path, '合集/视频/原画/第'+season+'季');
    assert.equal(files[i].parentId, season);
    assert.equal(files[i].shareFidToken, 'token-'+season+'-1');
    assert.equal(files[i+1].name, '2.mp4');
    assert.equal(files[i+9].name, '10.mp4');
  }
});

test('同一系列按中文季数排序，保留标点、集数和原始路径', async () => {
  const names = ['示例合集 第一季', '示例合集 第四季 (120集)', '示例合集 第9季',
    '示例合集：第十季', '示例合集：第十一季', '示例合集：第二十季', '示例合集：第二十一季'];
  const files = await collect(id => id === '0'
    ? page(names.map(name => folder(name)).reverse()) : page([video(id, '001.mp4')]));
  assert.deepEqual(files.map(file => file.path), names);
});

test('夸克无总数满页时继续读，兼容 data.total，按文件 ID 去重并防止目录循环', async () => {
  const calls = [];
  const files = await collect((id, n) => {
    calls.push([id, n]);
    if (id === '0') return page(n === 1 ? rows(100) : [video('1'), folder('A'), folder('A')]);
    return { data: { total: 3, list: n === 1 ? [folder('0'), video('skip', 'notes.txt')] : [video('101')] } };
  });
  assert.deepEqual(calls, [['0', 1], ['0', 2], ['A', 1], ['A', 2]]);
  assert.equal(files.length, 101);
  assert.equal(files[0].parentId, '0');
  assert.equal(files.at(-1).path, 'A');
});

test('夸克同一分享最多四个请求并发，目录返回顺序不影响剧集顺序', async () => {
  let active = 0, peak = 0;
  const files = await collect(async id => {
    if (id === '0') return page(Array.from({ length: 12 }, (_, i) => folder(String(12-i))));
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return page([video(id, '001.mp4')]);
  });
  assert.equal(peak, 4);
  assert.deepEqual(files.map(file => file.fid), Array.from({ length: 12 }, (_, i) => String(i+1)));
});

test('夸克超限、空缺页、重复整页和子目录异常均明确报错，不返回残缺的选集', async () => {
  await assert.rejects(collect(() => page(rows(100))), /分页重复/);
  await assert.rejects(collect((_, n) => n === 1 ? page(rows(100), 101) : page([])), /分页不完整/);
  await assert.rejects(collect(() => ({ data: {} })), /详情解析失败/);
  await assert.rejects(collect(id => {
    if (id === '0') return page([video('first'), folder('bad')]);
    throw Error('ECONNRESET');
  }), /ECONNRESET/);
  let requests = 0;
  await assert.rejects(collect(() => page([folder(String(++requests))])), /目录过大/);
  assert.equal(requests, 400);
});

test('夸克扫描超时后不再请求后续目录', async t => {
  let now = 0, requests = 0;
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(collect(() => {
    requests++;
    now += 41000;
    return page([folder('next')]);
  }), /超时/);
  assert.equal(requests, 1);
});
