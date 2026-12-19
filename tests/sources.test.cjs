const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const sources = require('../lib/ext-source-engine');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

test('豆瓣导航卡片按片名搜索，海报地址与请求头分开，其他地址不受影响', async () => {
  const { posterUrl, searchTitle } = await import('../renderer/js/spider.js');
  const url = 'https://img9.doubanio.com/view/photo/s_ratio_poster/public/test.jpg';
  const suffix = '@Referer=https://movie.douban.com/';
  const path = new URL(posterUrl(url+suffix), 'http://local.test');
  assert.equal(path.pathname, '/api/stream');
  assert.equal(path.searchParams.get('url'), url);
  assert.deepEqual(JSON.parse(path.searchParams.get('headers')), {Referer:'https://movie.douban.com/'});
  assert.equal(posterUrl(url),url);
  const other = 'https://example.test/img.jpg'+suffix;
  assert.equal(posterUrl(other), other);
  assert.equal(searchTitle({vod_id:'msearch:片名'}), '片名');
  assert.equal(searchTitle({vod_id:12345}), '');
  // 豆瓣脚本 vod_id 为 msearch:+分类数字，片名在 vod_name，不能搜数字
  assert.equal(searchTitle({vod_id:'msearch:1', vod_name:'想看的视频'}), '想看的视频');
  assert.equal(searchTitle({vod_id:'msearch:2'}), '');
});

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

test('CMS 和 AppYs 保留站点原生筛选和自定义参数，分类补取详情时也不丢失', async t => {
  const { cmsEngineCall, appysEngineCall } = require('../lib/sources/adapters');
  const filters = { film: [{ key: 'studio', name: '出品方', value: [{ n: '甲', v: 'a/b' }] }] };
  const extra = [{ key: 'region', name: '发行地', value: [{ n: '乙', v: 'b' }] }];
  const server = http.createServer((req, res) => {
    const params = new URL(req.url, 'http://local.test').searchParams;
    const ac = params.get('ac');
    const out = ac === 'list' ? { class: [{ type_id: 'film' }], filters, list: [] }
      : ac === 'videolist' ? { filters: extra, list: [] }
      : { list: [{ vod_name: params.get('studio') || '首页' }] };
    res.end(JSON.stringify(out));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const api = 'http://127.0.0.1:' + server.address().port + '/vod';
  const state = { appysCache: new Map([['app', [{api}] ]]) };
  for (const call of [cmsEngineCall.bind(null, {api}), appysEngineCall.bind(null, state, {key:'app'})]) {
    assert.deepEqual((await call('home', {})).filters, filters);
    const page = await call('category', {tid:'film', pg:2, extend:{studio:'a/b'}});
    assert.deepEqual(page.filters, extra);
    assert.equal(page.list[0].vod_name, 'a/b');
  }
});

test('相对路径的 dual.js 爬虫在本地适配六个接口，不再下载模块', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/sub/config') {
      return res.end(JSON.stringify({ sites: [{ key: 'demo', type: 3, api: './js/demo.js', ext: { root } }] }));
    }
    if (req.url === '/sub/js/demo.js') return res.end(`
      import {dual, getJSON, http} from '../lib/dual.js';
      const logic = {
        async init(ext) { this.root = ext.root; },
        async homeContent() { return this.categoryContent('tv', 1); },
        async categoryContent(tid, pg) {
          const title = await http(this.root + '/' + tid + '/' + pg);
          return { list: [{ vod_name: title }] };
        },
        async detailContent(ids) { return { list: ids.map(vod_id => ({ vod_id })) }; },
        async searchContent(wd) { return { list: [{ vod_name: wd }] }; },
        async playerContent(flag, id) {
          return getJSON(this.root + '/' + flag + '/' + id, { ua: 'demo-client', headers: { Referer: this.root } });
        }
      };
      export default dual(logic);
    `);
    if (req.url === '/tv/1') return res.end('推荐');
    if (req.url === '/movie/2') return res.end('电影第二页');
    if (req.url === '/line/42') return res.end(JSON.stringify({
      url: root + '/media', ua: req.headers['user-agent'], referer: req.headers.referer
    }));
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = 'http://127.0.0.1:' + server.address().port;
  const url = root + '/sub/config';
  const state = await sources._internal.getSource(url);
  t.after(() => killStateWorkers(state));
  const call = async (action, payload = {}) => {
    const result = await sources.dispatchExtSpider(url, 'demo', action, payload);
    assert.ifError(result.error);
    return result;
  };
  await call('init');
  assert.equal((await call('home')).list[0].vod_name, '推荐');
  assert.equal((await call('category', { tid: 'movie', pg: 2 })).list[0].vod_name, '电影第二页');
  assert.deepEqual((await call('detail', { id: '42' })).list, [{ vod_id: '42' }]);
  assert.equal((await call('search', { wd: '演示' })).list[0].vod_name, '演示');
  assert.deepEqual(await call('play', { flag: 'line', id: '42' }), {
    url: root + '/media', ua: 'demo-client', referer: root
  });
  assert.deepEqual(requests, ['/sub/config', '/sub/js/demo.js', '/tv/1', '/movie/2', '/line/42']);
});

test('dual.js 具名导入支持跨行和别名', async t => {
  const state = { drpyWorkers: new Map(), baseUrl: 'http://example.test/' };
  t.after(() => killStateWorkers(state));
  const code = `
    import {
      dual as wrap,
      http as loadText
    } from "../lib/dual.js";
    export default wrap({ homeContent() { return { helper: typeof loadText }; } });
  `;
  const site = { key: 'aliases', _drpy: { kind: 'inline', code } };
  assert.equal((await drpyEngineCall(state, site, 'home', {})).helper, 'function');
  const compact = { key: 'compact', _drpy: { kind: 'inline', code: code.replace(/\s+/g, ' ') } };
  assert.equal((await drpyEngineCall(state, compact, 'home', {})).helper, 'function');
});

test('dual.js 首页只返回分类时补读推荐，已有影片时不重复请求，推荐失败保留分类', async t => {
  const state = { drpyWorkers: new Map() };
  t.after(() => killStateWorkers(state));
  const code = `
    import { dual } from '../lib/dual.js';
    let calls = 0, page = 0;
    export default dual({
      homeContent() {
        page++;
        return { class: [{type_id: 'tv'}], filters: {tv: []}, list: page === 1 ? [{vod_name:'原推荐'}] : [] };
      },
      homeVideoContent() {
        if (++calls > 1) throw Error('断线');
        return { list: [{vod_name:'补充推荐'}] };
      }
    });
  `;
  const site = { key: 'split', _drpy: { kind: 'inline', code } };
  const home = () => drpyEngineCall(state, site, 'home', {});
  for (const names of [['原推荐'], ['补充推荐'], []]) {
    const result = await home();
    assert.deepEqual(result.list.map(v => v.vod_name), names);
    assert.deepEqual(result.class, [{type_id:'tv'}]);
    assert.deepEqual(result.filters, {tv:[]});
  }
});

test('未适配的脚本依赖会明确提示，避免误判成网络错误', async t => {
  const state = { drpyWorkers: new Map() };
  t.after(() => killStateWorkers(state));
  const site = { key: 'other', _drpy: { kind: 'inline', code: "import {foo} from './other.js';" } };
  await assert.rejects(drpyEngineCall(state, site, 'home', {}), /暂不支持的 JavaScript 模块/);
  site._drpy.code = "import {other} from '../lib/dual.js';";
  await assert.rejects(drpyEngineCall(state, site, 'home', {}), /暂不支持的 dual\.js 接口/);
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
