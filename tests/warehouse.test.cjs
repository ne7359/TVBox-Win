const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { fetchWarehouseList, fetchTVBoxConfig } = require('../lib/sources/config');

test('多仓展开与中文名.json 子仓', async t => {
  const server = http.createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (path === '/多仓.json') {
      return res.end(JSON.stringify({
        urls: [
          { name: '饭太硬', url: '饭太硬.json' },
          { url: '/pi/王二小.json' },
          '/肥猫.json'
        ]
      }));
    }
    if (path === '/饭太硬.json' || path === '/pi/王二小.json') {
      return res.end(JSON.stringify({ sites: [{ key: 'a', name: '演示站', type: 1, api: 'https://example.test/vod' }] }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;

  const list = await fetchWarehouseList(base + '/多仓.json');
  assert.equal(list.length, 3);
  assert.equal(list[0].name, '饭太硬');
  assert.equal(list[0].url, base + '/' + encodeURIComponent('饭太硬.json'));
  assert.equal(list[1].name, '王二小');   // 名称自动取中文文件名
  assert.equal(list[2].name, '肥猫');

  // 中文名.json 直达与多仓合并都应能加载
  const single = await fetchTVBoxConfig(base + '/饭太硬.json');
  assert.equal(single.config.sites[0].name, '演示站');
  const merged = await fetchTVBoxConfig(base + '/多仓.json');
  assert.equal(merged.config.sites.length, 2);   // 第三个子仓 404，跳过
});

test('非多仓地址返回空清单', async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ sites: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const list = await fetchWarehouseList('http://127.0.0.1:' + server.address().port + '/单仓.json');
  assert.deepEqual(list, []);
});
