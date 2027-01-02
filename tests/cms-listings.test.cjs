const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { dispatchExtSpider } = require('../lib/ext-source-engine');

async function mockCms(t, respond, cates) {
  const server = http.createServer((req, res) => {
    if (req.url === '/config') {
      const site = cates ? { type: 3, api: 'csp_AppYsV2', ext: { url: root + '/vod', cates } }
        : { type: 1, api: root + '/vod' };
      return res.end(JSON.stringify({ sites: [{ key: 'cms', ...site }] }));
    }
    respond(new URL(req.url, root).searchParams, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = 'http://127.0.0.1:' + server.address().port;
  return (action = 'home', payload = {}) => dispatchExtSpider(root + '/config', 'cms', action, payload);
}

test('CMS 首页和分类所有接口都失败时，保留首次请求错误', async t => {
  const call = await mockCms(t, (q, res) => {
    if (q.get('t') === 'network') return res.destroy();
    res.writeHead(q.get('ac') === 'detail' ? 404 : 503).end();
  });
  assert.match((await call()).error, /HTTP 503/);
  assert.match((await call('category', { tid: 'film' })).error, /HTTP 503/);
  assert.match((await call('category', { tid: 'network' })).error, /socket hang up|ECONNRESET/i);
});

test('CMS 首页识别 HTTP 200 的错误页面、无效列表和接口错误', async t => {
  let body;
  const call = await mockCms(t, (q, res) => res.end(body));
  for (body of [
    '<html><body>登录后才能访问</body></html>', '<error>访问受限</error>',
    'invalid json', '{}', '{"list":"invalid"}', '{"class":[],"list":"invalid"}', '{"class":"invalid","list":[]}',
    '{"error":"访问受限","list":[]}', '{"ok":false,"list":[]}', '{"code":403,"list":[]}', '{"code":0,"msg":"访问被拒绝","list":[]}'
  ]) {
    assert.match((await call()).error, /采集接口/, body);
  }
});

test('CMS 明确返回空 JSON 或 XML 列表，补取失败仍是空结果', async t => {
  let body;
  const call = await mockCms(t, (q, res) => {
    if (q.get('ac') === 'detail' || (q.get('ac') === 'list' && q.has('pg'))) return res.writeHead(404).end();
    res.end(body);
  });
  for (body of ['{"list":[]}', '{"code":0,"msg":"暂无数据","list":[]}', '<?xml version="1.0"?><rss><list /></rss>']) {
    assert.deepEqual(await call(), { class: [], list: [] });
    assert.deepEqual(await call('category', { tid: 'film' }), { list: [] });
  }
});

test('CMS 首页保留已拿到的推荐和分类，仍能用备用接口恢复', async t => {
  const list = [{ vod_name: '推荐' }];
  const classes = [{ type_id: 0, type_name: '全部' }];
  let result;
  const call = await mockCms(t, (q, res) => {
    const key = q.get('ac') === 'detail' ? 'detail' : q.has('pg') ? 'paged' : 'first';
    if (!result[key]) return res.writeHead(503).end();
    res.end(JSON.stringify(result[key]));
  });
  result = { first: { code: 0, list } };
  assert.deepEqual(await call(), { class: [], list });
  result = { first: { list }, paged: { class: classes, list: [] } };
  assert.deepEqual(await call(), { class: classes, list });
  result = { paged: { class: classes } };
  assert.deepEqual(await call(), { class: classes, list: [] });
  result = { detail: { list } };
  assert.deepEqual(await call(), { class: [], list });
});

test('AppYs 保留配置指定的分类，分类补取后优先使用补取接口的筛选', async t => {
  const list = [{ vod_name: '电影' }];
  const filters = [{ key: 'year' }];
  const call = await mockCms(t, (q, res) => {
    if (!q.has('t')) return res.writeHead(404).end();
    res.end(JSON.stringify(q.get('ac') === 'detail' ? { list, filters } : { list: [], filters: [{ key: 'area' }] }));
  }, '电影&剧集');
  assert.deepEqual((await call()).class.map(c => c.type_name), ['电影', '剧集']);
  assert.deepEqual(await call('category', { tid: 1 }), { list, filters });
});
