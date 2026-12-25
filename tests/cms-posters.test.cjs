'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { cmsEngineCall, appysEngineCall } = require('../lib/sources/adapters');
const { posterUrl } = require('../lib/sources/poster');

async function fixture(t, respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, root);
    const q = Object.fromEntries(url.searchParams);
    requests.push({ path: url.pathname, q, headers: req.headers });
    const body = respond(q, res, url.pathname);
    if (body !== undefined) res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = 'http://127.0.0.1:' + server.address().port;
  const site = { api: root + '/provide/vod', headers: { 'X-Site': 'test' } };
  return { root, site, requests, call: (action, body = {}) => cmsEngineCall(site, action, body) };
}

test('CMS 首页按缺图 ID 一次补齐，保留大整数、排序、筛选和原字段', async t => {
  const id = '9007199254740993111';
  const classes = [{ type_id: 0, type_name: '全部' }];
  const filters = { 0: [{ key: 'year' }] };
  const list = [
    { vod_id: id, vod_name: '甲', vod_remarks: '更新中' },
    { vod_id: 2, vod_name: '乙', vod_pic: '/existing.jpg' },
    { vod_id: 0, vod_name: '丙' },
    { vod_id: 0, vod_name: '丙（另一条线路）' },
    { vod_id: '09', vod_name: '丁' },
    { vod_name: '无 ID' }
  ];
  const { root, requests, call } = await fixture(t, q => {
    const data = q.ac === 'list' ? { class: classes, filters, list } : { list: [
      { vod_id: '0', vod_pic: 'upload/zero.jpg', vod_play_url: '只留图片' },
      { vod_id: 2, vod_pic: '/wrong.jpg' },
      { vod_id: 9, vod_pic: '/wrong.jpg' },
      { vod_id: id, vod_name: '错误的详情片名', vod_pic: '//cdn.example.com/big.jpg' }
    ] };
    return JSON.stringify(data).replace(JSON.stringify(id), id);
  });
  const result = await call('home');
  assert.deepEqual(requests.map(r => r.q.ac), ['list', 'detail']);
  assert.equal(requests[1].q.ids, id + ',0,09');
  assert.equal(requests[1].headers['x-site'], 'test');
  list[0].vod_pic = 'http://cdn.example.com/big.jpg';
  list[1].vod_pic = root + '/existing.jpg';
  list[2].vod_pic = list[3].vod_pic = root + '/upload/zero.jpg';
  assert.deepEqual(result, { class: classes, filters, list });
});

test('CMS 与 AppYs 分类和搜索按实际接口补图，保留分类页码和搜索站点 ID', async t => {
  const { root, requests, call } = await fixture(t, (q, res, path) => {
    if (q.ac === 'detail') return { list: [{ vod_id: 7, cover: './poster.jpg' }] };
    return { list: [{ vod_id: '7', vod_name: path }], total: 51, limit: 20, filters: [{key: 'year'}] };
  });
  const result = await call('category', { tid: 3, pg: 2, extend: { year: '2026' } });
  assert.equal(result.list[0].vod_pic, root + '/provide/vod/poster.jpg');
  assert.deepEqual(result.filters, [{key:'year'}]);
  assert.equal(result.pagecount, 3);
  assert.deepEqual(requests[0].q, { at: 'json', ac: 'videolist', t: '3', pg: '2', year: '2026' });
  assert.deepEqual(requests[1].q, { at: 'json', ac: 'detail', ids: '7' });
  const sites = [{ api: root + '/a' }, { api: root + '/b' }];
  const search = await appysEngineCall({ appysCache: new Map() }, { key: 'app', ext: { sites } }, 'search', { wd: '电影' });
  assert.deepEqual(search.list.map(x => [x.vod_id, x.vod_pic]), [['0:7', root + '/a/poster.jpg'], ['1:7', root + '/b/poster.jpg']]);
  assert.equal(requests.length, 6);
  assert.equal(requests.filter(r => r.q.ids === '7').length, 3);
});

test('别名、协议相对地址、已有本地代理和豆瓣后缀均可用时不额外请求详情', async t => {
  const { root, requests, call } = await fixture(t, () => ({
    class: [{ type_id: 1 }],
    list: [
      { vod_id: 1, vod_pic: '  ', pic_url: ' //cdn.example.org/a.jpg ' },
      { vod_id: 2, vod_pic: 'file:///local', poster: '/poster/b.jpg' },
      { vod_id: 3, img: '/api/stream?url=https%3A%2F%2Fexample.org' },
      { vod_id: 4, cover: '/api/imageProxy?name=d' },
      { vod_id: 5, pic: 'https://img1.doubanio.com/e.jpg@Referer=https://movie.douban.com/' },
      { vod_id: 6, vod_pic_thumb: '/f.jpg' }
    ]
  }));
  assert.deepEqual((await call('home')).list.map(x => x.vod_pic), [
    'http://cdn.example.org/a.jpg', root + '/poster/b.jpg',
    '/api/stream?url=https%3A%2F%2Fexample.org', '/api/imageProxy?name=d',
    'https://img1.doubanio.com/e.jpg@Referer=https://movie.douban.com/', root + '/f.jpg'
  ]);
  assert.equal(requests.length, 1);
  assert.equal(posterUrl({ pic_url: '//cdn.example.org/image.jpg' }), 'https://cdn.example.org/image.jpg');
  assert.equal(posterUrl({ cover: 'pic.jpg' }, 'https://example.org/page/1'), 'https://example.org/page/pic.jpg');
  assert.equal(posterUrl({ pic: 'file:///a.jpg', img: 'javascript:void(0)' }, root), '');
});

test('CMS 的 XML 列表与单片详情也规范化图片地址', async t => {
  const { root, requests, call } = await fixture(t, q =>
    '<rss><list><video><id>11</id><name>样片</name>' +
    (q.ids ? '<pic><![CDATA[/cover.jpg?a=b&c=d]]></pic>' : '') + '</video></list></rss>');
  for (const result of [await call('category', { tid: 1 }), await call('detail', { id: '11' })]) {
    assert.equal(result.list[0].vod_pic, root + '/cover.jpg?a=b&c=d');
  }
  assert.equal(requests.length, 3);
});

test('补图失败和超时保留列表，单页不重试也不逐条补取', { timeout: 7000 }, async t => {
  const list = [{ vod_id: 1, vod_name: '甲' }, { vod_id: 'b', vod_name: '乙' }];
  let mode;
  const { requests, call } = await fixture(t, (q, res) => {
    if (q.ac === 'list') return { class: [{ type_id: 1 }], list };
    if (mode === 'timeout') return;
    if (mode === 'http') { res.writeHead(503).end(); return; }
    return '<html>错误页</html>';
  });
  for (mode of ['http', 'html', 'timeout']) {
    assert.deepEqual((await call('home')).list, list);
  }
  assert.equal(requests.length, 6);
  assert.deepEqual(requests.filter(r => r.q.ids).map(r => r.q.ids), ['1,b', '1,b', '1,b']);
});
