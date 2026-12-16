const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const sources = require('../lib/ext-source-engine');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

test('外部源配置、CMS、内置 JS 源库及直播列表', async t => {
  const backend = http.createServer((req, res) => {
    const api = 'http://127.0.0.1:' + backend.address().port;
    if (req.url === '/config') {
      return res.end(JSON.stringify({ sites: [{ key: 'a', name: '站点', type: 1, api: api + '/vod' }] }));
    }
    res.end(JSON.stringify({ class: [{ type_id: '1', type_name: '电影' }], list: [{ vod_id: '1', vod_name: 'Demo' }] }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => { backend.closeAllConnections(); backend.close(); });
  const url = 'http://127.0.0.1:' + backend.address().port + '/config';
  const home = await sources.dispatchExtSpider(url, 'a', 'home', {});
  assert.equal(home.list?.[0]?.vod_name, 'Demo', home.error);
  const local = await sources._internal.getSource('drpy-corpus://');
  assert(local.sites.length > 0);
  assert.equal(local.sites[0]._engine, 'drpy');
  const channels = sources.parseM3UChannels('#EXTM3U\n#EXTINF:-1 group-title="频道",演示\nhttps://example.test/live');
  assert.equal(channels[0].name, '演示');
  assert.deepEqual(sources.parseTxtChannels('频道,#genre#\n演示,https://example.test/live'), channels);
  const state = sources._internal.buildState(url, { sites: [], lives: [{}] }, []);
  await Promise.all([sources._internal.getLives(state), sources._internal.getLives(state)]);
  assert.equal(state.byKey.has('__lives__'), false);
  assert.equal(state.stats.total, 0);
});

test('Worker 初始化失败后释放并发槽，后续任务仍可执行', async t => {
  const state = { drpyWorkers: new Map(), baseUrl: 'http://example.test/' };
  t.after(() => killStateWorkers(state));
  const site = { key: 'test', _drpy: { kind: 'inline', code: '' } };
  for (let i = 0; i < 7; i++) {
    await assert.rejects(drpyEngineCall(state, site, 'search', { wd: 'A' }), /蜘蛛源为空/);
  }
  site._drpy.code = 'function search(wd){return JSON.stringify({list:[{vod_name:wd}]});}';
  const results = await Promise.all(['甲', '乙'].map(wd => drpyEngineCall(state, site, 'search', { wd })));
  assert.deepEqual(results.map(r => r.list[0].vod_name), ['甲', '乙']);
  assert.equal(state.drpyWorkers.size, 1);
});

test('长时间闲置后订阅刷新与站点请求分离，刷新失败不丢配置且能再次更新', { timeout: 6000 }, async t => {
  let requests = 0, mode = 'good', pending;
  const backend = http.createServer((req, res) => {
    if (req.url !== '/list') return res.end('{}');
    requests++;
    if (mode === 'slow') { pending = res; return; }
    if (mode === 'empty') return res.end('{"sites":[]}');
    if (mode === 'bad') return res.writeHead(503).end();
    const site = { key: 'a', name: mode, type: 1, api: 'http://127.0.0.1:' + backend.address().port + '/vod' };
    res.end(JSON.stringify({ sites: [site] }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => { backend.closeAllConnections(); backend.close(); });
  const url = 'http://127.0.0.1:' + backend.address().port + '/list';
  const get = force => sources._internal.getSource(url, force);
  const st = await get();
  st.createdAt -= 7 * 3600e3;
  mode = 'slow';
  const calls = await Promise.all(Array.from({ length: 8 }, () => sources.dispatchExtSpider(url, 'a', 'init', {})));
  assert(calls.every(c => c.ok));
  const update = get(true);
  for (let i = 0; i < 100 && !pending; i++) await new Promise(r => { setTimeout(r, 10); });
  assert.equal(requests, 2);
  assert(pending);
  pending.end('{"sites":[]}');
  await assert.rejects(update, /空配置/);
  mode = 'bad';
  assert.equal(await get(), st);
  assert.equal(requests, 2);
  await assert.rejects(get(true), /503/);
  assert.equal(requests, 4); // 两种客户端标识各一次，不为发布页重复下载
  assert.equal(await get(), st);
  mode = 'recovered';
  assert.equal((await get(true)).sites[0].name, mode);
  assert.equal(requests, 5);
});

test('播放地址与详情主动重试时绕过外部源缓存，站点切换后不回填旧地址', async t => {
  let requestCount = 0;
  const server = http.createServer((_req, res) => {
    res.end(JSON.stringify({ sites: [{
      key: 'a', type: 1, api: 'https://example.test/media', headers: { revision: ++requestCount }
    }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/config';
  const play = force => sources.dispatchExtSpider(url, 'a', 'play', { id: 'https://example.test/movie' }, null, force);
  const first = await play(false);
  assert.equal(first.header.revision, 1);
  assert.equal(await play(false), first);
  assert.notEqual(await play(true), first);
  await sources._internal.getSource(url, true);
  assert.equal((await play(false)).header.revision, 2);
});

test('失败的分享只返回可读原因和原链接，不生成虚假选集或回显内部错误', () => {
  const { shareFailure } = require('../lib/sources/pansoo');
  const url = 'https://example.test/video';
  for (const [message, expected] of [
    ['夸克分享中没有可播放的媒体文件', /没有可播放/],
    ['分享被取消 41011', /已失效/],
    ['Cookie 已过期', /登录/],
    ['ECONNRESET', /超时/],
    ['无法解析', /未解析/]
  ]) {
    const result = shareFailure(new Error(message + ' privatevalue'), url);
    assert.match(result.error, expected);
    assert(!result.error.includes('privatevalue'));
    assert.equal(result.shareUrl, url);
    assert(!result.list);
  }
});
