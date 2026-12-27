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

test('首页和分类只把合法空数组视为空结果，保留可用的分类和影片', async t => {
  const { spiderCall } = await import('../renderer/js/spider.js');
  let response;
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  const call = (data, action = 'home') => {
    response = data;
    return spiderCall({ key: 'demo' }, action, {});
  };
  assert.deepEqual(await call({ class: [] }), { class: [], list: [] });
  assert.deepEqual(await call({ list: [] }, 'category'), { list: [] });
  assert.deepEqual(await call({ list: [null], class: [{ type_id: 0 }] }), { class: [{ type_id: '0' }], list: [] });
  const film = { vod_name: '示例' };
  assert.deepEqual((await call({ list: [{}, film] })).list, [film]);
  for (const data of [null, {}, { list: 'invalid' }, { list: [{ vod_name: '  ' }] }]) {
    await assert.rejects(call(data), /格式错误/);
  }
  await assert.rejects(call({ class: [] }, 'category'), /格式错误/);
  await assert.rejects(call({ list: [], code: 503 }), /503/);
  await assert.rejects(call({ list: [], success: false, msg: '拒绝访问' }), /拒绝访问/);
  await assert.rejects(call({ list: [], error: '请求超时' }, 'category'), /请求超时/);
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

test('CMS 和 AppYs 详情保留登录限制，普通空详情仍能补取选集', async t => {
  const { cmsEngineCall, appysEngineCall } = require('../lib/sources/adapters');
  let calls = 0;
  const server = http.createServer((req,res)=>{
    calls++;
    const q = new URL(req.url,'http://localhost').searchParams;
    const result = q.get('ids')==='locked' ? {list:[],msg:'请先登录后查看',other:'private'}
      : q.get('ac')==='detail' ? {list:[],msg:'ok'} : {list:[{vod_play_url:'正片$ep'}]};
    res.end(JSON.stringify(result));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{ server.closeAllConnections(); server.close(); });
  const api = 'http://127.0.0.1:'+server.address().port+'/vod';
  const state = {appysCache:new Map([['app',[{api}]]])};
  for (const call of [cmsEngineCall.bind(null, {api}), appysEngineCall.bind(null,state,{key:'app'})]) {
    const before = calls;
    assert.deepEqual(await call('detail',{id:'locked'}),{list:[],loginRequired:true});
    assert.equal(calls,before+1);
    assert.equal((await call('detail',{id:'ordinary'})).list[0].vod_play_url,'正片$ep');
  }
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

test('drpy 规则对象支持标准列表字段、裸分页占位、对象二级与函数播放解析', async t => {
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    if (req.url === '/') {
      return res.end(`<div class="item"><a href="/vod-detail-id/1.html" title="片一">片一</a><img src="/img/1.jpg"><span class="note">更新</span></div>`);
    }
    if (req.url.startsWith('/list/')) {
      return res.end(`<div class="item"><a href="/vod-detail-id/1.html" title="片一">片一</a><img src="/img/1.jpg"><span class="note">更新</span></div>`);
    }
    if (req.url === '/vod-detail-id/1.html') {
      return res.end(`
        <h1 class="title">片一</h1>
        <div class="cover"><img src="/img/cover.jpg"></div>
        <div class="content"><p>测试简介</p></div>
        <div class="tabs"><ul><li>线路A</li><li>线路B</li></ul></div>
        <div class="eps"><ul><li><a href="/play/1-1.html">第1集</a></li></ul></div>
        <div class="eps"><ul><li><a href="/play/2-1.html">第1集</a></li></ul></div>
      `);
    }
    if (req.url === '/play/1-1.html') return res.end("mac_url='第1集$/video.m3u8#';");
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const code = `
    var rule = {
      title: '本地规则测试',
      host: ${JSON.stringify(base + '/')},
      homeUrl: '/',
      url: '/list/fyclass-pg-fypage-order--by-time-class-0-year-0-letter--area--lang-.html',
      headers: { 'User-Agent': 'MOBILE_UA' },
      class_name: '电影',
      class_url: '1',
      '一级': '.item;a&&title;img&&src;.note&&Text;a&&href',
      '二级': {
        title: '.title&&Text',
        img: '.cover&&img&&src',
        content: '.content p&&Text',
        tabs: '.tabs li',
        lists: '.eps:eq(#id) li'
      },
      lazy: $js.toString(() => {
        const html = request(input, { headers: { 'User-Agent': MOBILE_UA } });
        const match = html.match(/mac_url='(.*?)'/);
        return match ? match[1].split('#')[0].split('$')[1] : input;
      })
    };
  `;
  const state = { drpyWorkers: new Map() };
  const site = { key: 'rule-object', _drpy: { kind: 'inline', code } };
  t.after(() => killStateWorkers(state));
  const home = await drpyEngineCall(state, site, 'home', {});
  assert.equal(home.list.length, 1);
  assert.deepEqual(home.list[0], {
    vod_id: base + '/vod-detail-id/1.html',
    vod_name: '片一',
    vod_pic: base + '/img/1.jpg',
    vod_remarks: '更新'
  });
  const category = await drpyEngineCall(state, site, 'category', { tid: '1', pg: 2, extend: {} });
  assert.equal(category.list[0].vod_id, base + '/vod-detail-id/1.html');
  assert(paths.includes('/list/1-pg-2-order--by-time-class-0-year-0-letter--area--lang-.html'));
  const detail = (await drpyEngineCall(state, site, 'detail', { id: category.list[0].vod_id })).list[0];
  assert.equal(detail.vod_name, '片一');
  assert.equal(detail.vod_pic, base + '/img/cover.jpg');
  assert.equal(detail.vod_content, '测试简介');
  assert.equal(detail.vod_play_from, '线路A$$$线路B');
  assert.equal(detail.vod_play_url, `第1集$${base}/play/1-1.html$$$第1集$${base}/play/2-1.html`);
  const play = await drpyEngineCall(state, site, 'play', {
    flag: '线路A',
    id: base + '/play/1-1.html'
  });
  assert.equal(play.url, base + '/video.m3u8');
  assert.match(play.header['User-Agent'], /iPhone/);
});

test('drpy 规则对象方法共享预处理与辅助方法，并正确渲染筛选和详情上下文', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local.test');
    requests.push(u.pathname + u.search);
    if (u.pathname === '/auth') {
      return res.end(JSON.stringify({ data: { imgDomain: 'cdn.local' } }));
    }
    if (u.pathname === '/list') {
      return res.end(JSON.stringify({
        data: [{ id: '42', title: '片名', thumbnail: '/p.jpg', mask: 'HD', score: '8.1' }]
      }));
    }
    if (u.pathname === '/detail') {
      return res.end(JSON.stringify({ data: { title: '详情-' + u.searchParams.get('id'), path: '/p.jpg' } }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const code = `
    var rule = {
      title: '上下文测试',
      host: ${JSON.stringify(base)},
      homeUrl: '/list?mode=home',
      url: '/list?area={{fl.area or "0"}}&sort={{fl.sort or "update"}}&year={{fl.year or "0"}}&category_id={{fl.cateId}}&page=fypage',
      detailUrl: '/detail?id=fyid',
      class_name: '电影',
      class_url: '1',
      filter_def: { 1: { cateId: '1' } },
      headers: { 'X-Demo': 'yes' },
      预处理: async function () {
        this.imghost = 'https://default.invalid';
        const res = JSON.parse(await request(this.host + '/auth', { headers: this.headers }));
        this.imghost = 'https://' + res.data.imgDomain;
      },
      推荐: async function () {
        await this.预处理();
        const rows = JSON.parse(await request(this.input, { headers: this.headers })).data;
        return setResult(rows.map(it => ({
          title: it.title,
          img: this.imghost + it.thumbnail,
          desc: it.mask,
          url: it.id,
        })));
      },
      一级: async function (tid, pg) {
        await this.预处理();
        const rows = JSON.parse(await request(this.input, { headers: this.headers })).data;
        return setResult(rows.map(it => ({
          title: it.title,
          img: this.imghost + it.thumbnail,
          desc: it.mask,
          url: it.id + '@' + tid,
        })));
      },
      二级: async function (ids) {
        await this.预处理();
        const id = this.input.split('=')[1].split('@')[0];
        const res = JSON.parse(await request(this.host + '/detail?id=' + id, { headers: this.headers })).data;
        return {
          vod_id: ids[0],
          vod_name: res.title,
          vod_pic: this.imghost + res.path,
          vod_play_url: '正片$https://media.invalid/' + id + '.m3u8',
        };
      },
      lazy: async function (flag, id) {
        return { parse: 0, url: id.includes('.m3u8') ? id : 'tvbox-xg:' + id };
      },
    };
  `;
  const state = { drpyWorkers: new Map() };
  const site = { key: 'rule-context', _drpy: { kind: 'inline', code } };
  t.after(() => killStateWorkers(state));

  const home = await drpyEngineCall(state, site, 'home', {});
  assert.equal(home.error, undefined);
  assert.equal(home.list[0].vod_pic, 'https://cdn.local/p.jpg');

  const picked = await drpyEngineCall(state, site, 'category', {
    tid: '1', pg: 2, extend: { cateId: '5', area: '1', sort: 'hot', year: '2024' }
  });
  assert.equal(picked.list[0].vod_id, '42@1');
  assert(requests.includes('/list?area=1&sort=hot&year=2024&category_id=5&page=2'), JSON.stringify(requests));

  const fallback = await drpyEngineCall(state, site, 'category', {
    tid: '1', pg: 1, extend: {}
  });
  assert.equal(fallback.list[0].vod_name, '片名');
  assert(requests.includes('/list?area=0&sort=update&year=0&category_id=1&page=1'));

  const detail = await drpyEngineCall(state, site, 'detail', { id: picked.list[0].vod_id });
  assert.equal(detail.list[0].vod_id, '42@1');
  assert.equal(detail.list[0].vod_name, '详情-42');
  assert.equal(detail.list[0].vod_pic, 'https://cdn.local/p.jpg');
  assert(requests.includes('/auth'));
  assert(requests.includes('/detail?id=42'), JSON.stringify(requests));

  const direct = await drpyEngineCall(state, site, 'play', {
    flag: '正片', id: 'https://media.invalid/42.m3u8'
  });
  assert.deepEqual({ url: direct.url, parse: direct.parse }, {
    url: 'https://media.invalid/42.m3u8', parse: 0
  });
  const special = await drpyEngineCall(state, site, 'play', { flag: '正片', id: 'abc' });
  assert.deepEqual({ url: special.url, parse: special.parse }, {
    url: 'tvbox-xg:abc', parse: 0
  });
});

test('列表脚本吞掉请求错误时保留真实原因，不误判空分类、重试成功或其他动作', async t => {
  const server = http.createServer((req,res)=>{
    const route=req.url.split('?')[0];
    if (route==='/reset') return req.socket.destroy();
    if (route==='/verify') return res.end('<h1 id="slg-title">需要验证</h1>');
    res.writeHead(Number(route.slice(1))).end('test body');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const state={drpyWorkers:new Map(),baseUrl:'http://127.0.0.1:'+server.address().port+'/'};
  t.after(()=>{killStateWorkers(state);server.closeAllConnections();server.close();});
  const site={key:'listing',_drpy:{kind:'inline',code:`
    async function home(){req('/403');return {class:[{type_id:'1'}],list:[]};}
    async function category(tid) {
      await Promise.resolve();
      try {
        for (const code of tid.split(',')) req('/'+code+'?token=privatevalue');
      } catch {}
      if (tid==='503') return {error:'站点维护中'};
      if (tid==='502') return {list:[{vod_name:'已缓存的影片'}]};
      return JSON.stringify({list:[]});
    }
    function search(){req('/403');return {list:[]};}
  `}};
  const call=tid=>drpyEngineCall(state,site,'category',{tid});
  assert.equal((await drpyEngineCall(state,site,'home',{})).class.length,1);
  const [blocked,empty]=await Promise.all([call('403,403'),call('200')]);
  assert.match(blocked.error,/HTTP 403/);
  assert.doesNotMatch(blocked.error,/privatevalue|127\.0\.0\.1/);
  assert.deepEqual(empty,{list:[]});
  assert.match((await call('verify')).error,/验证页/);
  assert.match((await call('429')).error,/HTTP 429/);
  assert.match((await call('reset')).error,/连接中断/);
  assert.equal((await call('503')).error,'站点维护中');
  assert.deepEqual((await call('502')).list,[{vod_name:'已缓存的影片'}]);
  assert.deepEqual(await call('403,200'),{list:[]});
  assert.deepEqual(await drpyEngineCall(state,site,'search',{wd:'test'}),{list:[]});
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
    ['ECONNRESET', /网络连接中断|超时/],
    ['无法解析', /未解析/]
  ]) {
    const result = shareFailure(new Error(message + ' privatevalue'), url);
    assert.match(result.error, expected);
    assert(!result.error.includes('privatevalue'));
    assert.equal(result.shareUrl, url);
    assert(!result.list);
  }
});

test('网盘资源搜索只有配置接口后才启用，不在程序内预置第三方地址', async () => {
  const missing = sources._internal.resolveSiteEngine({ api: 'pansearch', type: 3 }, 'https://example.test/config.json');
  assert.equal(missing.engine, 'unsupported');
  assert.match(missing.reason, /网盘资源配置无效/);

  const { buildPanSourceConfig, pansearchEngineCall } = require('../lib/sources/pansearch');
  const built = buildPanSourceConfig({
    name: '我的网盘资源',
    baseUrl: 'https://api.example',
    searchPath: '/search?q={q}&page={page}',
    linkPath: '/link',
    linkMethod: 'GET'
  });
  const resolved = sources._internal.resolveSiteEngine(built.config.sites[0], 'https://example.test/config.json');
  assert.equal(resolved.engine, 'pansearch');
  assert.equal(resolved.ok, true);
  const state = sources._internal.buildState('tvbox-local://configured', built.config, []);
  const site = state.byKey.get('panresource');
  assert.equal(site._engine, 'pansearch');
  assert.equal(site._ok, true);
  assert.equal(site.ext.baseUrl, 'https://api.example/');
  assert.deepEqual(await pansearchEngineCall(site, 'home', {}), {
    class: [], list: []
  });
});

test('drpy 模板支持首页路径、相邻占位符和 filter_url 内嵌页码', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<ul id="l"><li><a href="/d/1.html" title="影片一">影片一</a></li></ul>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const code = `
    var rule = {
      host: ${JSON.stringify(base)},
      url: '/list/fyclassfyfilter/page-fypage.html[/list/fyclassfyfilter.html]',
      filter_url: '{{fl.cateId}}/p-fypage',
      filter_def: { 1: { cateId: '1' } },
      class_name: '电影', class_url: '1',
      一级: '#l&&li;a&&title;*;*;a&&href'
    };
  `;
  const state = { drpyWorkers: new Map() };
  const site = { key: 'template-pages', _drpy: { kind: 'inline', code } };
  t.after(() => killStateWorkers(state));

  const first = await drpyEngineCall(state, site, 'category', { tid: '1', pg: 1, extend: {} });
  assert.equal(first.list.length, 1);
  assert.equal(first.list[0].vod_name, '影片一');
  assert(requests.includes('/list/11/p-1.html'), JSON.stringify(requests));

  const second = await drpyEngineCall(state, site, 'category', { tid: '1', pg: 2, extend: {} });
  assert.equal(second.list.length, 1);
  assert(requests.includes('/list/11/p-2/page-2.html'), JSON.stringify(requests));
});

test('drpy 详情支持 jsp 工具、html 上下文与 :not/:contains 选择器', async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<h1>测试片</h1><div id="content"><h3>磁力一</h3><h3>网盘二</h3>'
      + '<table class="context"><tr><td><a href="magnet:?xt=urn:btih:abcdef0123456789">1080P</a></td></tr></table></div>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const code = `
    var rule = {
      host: ${JSON.stringify(base)},
      二级: {
        title: 'h1&&Text',
        tabs: 'js:TABS=[];pdfa(html,"#content&&h3:not(:contains(网盘))").forEach(function(it){TABS.push(pdfh(it,"body&&Text"));});',
        lists: 'js:LISTS=[];var d=pdfa(html,".context&&td");d=d.map(function(it){return pdfh(it,"a&&Text")+"$"+jsp.pd(it,"a&&href");});LISTS.push(d);'
      }
    };
  `;
  const state = { drpyWorkers: new Map() };
  const site = { key: 'detail-jsp-not', _drpy: { kind: 'inline', code } };
  t.after(() => killStateWorkers(state));

  const detail = await drpyEngineCall(state, site, 'detail', { id: base + '/d/1.html' });
  const vod = detail.list && detail.list[0];
  assert(vod, JSON.stringify(detail));
  assert.equal(vod.vod_name, '测试片');
  assert.equal(vod.vod_play_from, '磁力一');
  assert.match(vod.vod_play_url, /^1080P\$magnet:\?xt=urn:btih:abcdef0123456789$/);
});

test('drpy axios 保留响应头与状态码，失败时提供 response', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/auth') {
      res.setHeader('Set-Cookie', ['session=ok; Path=/']);
      res.setHeader('Content-Type', 'application/json');
      return res.end('{"ok":true}');
    }
    if (req.url === '/fail') {
      res.writeHead(500, { 'Content-Type': 'application/json', 'X-Reason': 'upstream' });
      return res.end('{"error":"boom"}');
    }
    if (req.url === '/data') {
      const ok = String(req.headers.cookie || '').includes('session=ok');
      res.writeHead(ok ? 200 : 403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(ok ? { list: [{ id: '7', title: '影片' }] } : { error: 'need cookie' }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const code = `
    var rule = {
      host: ${JSON.stringify(base)},
      url: '/data',
      class_name: '电影', class_url: '1',
      headers: { 'User-Agent': 'PC_UA' },
      预处理: async function () {
        if (this._auth) return;
        var res = await axios.request({ url: this.host + '/auth', headers: this.headers });
        var sc = res.headers['set-cookie'];
        this._auth = Array.isArray(sc) ? sc[0] : String(sc || '');
        this.headers.Cookie = String(this._auth).split(';')[0];
      },
      一级: async function () {
        await this.预处理();
        var res = await axios.request({ url: this.input, headers: this.headers });
        return setResult(res.data.list.map(function (it) { return { title: it.title, url: it.id }; }));
      },
      lazy: async function () {
        try {
          await axios.request({ url: this.host + '/fail' });
          return { url: 'https://media.invalid/never.m3u8' };
        } catch (e) {
          return { url: '', error: e.response ? e.response.status + ':' + e.response.headers['x-reason'] : 'no-response' };
        }
      }
    };
  `;
  const state = { drpyWorkers: new Map() };
  const site = { key: 'axios-headers', _drpy: { kind: 'inline', code } };
  t.after(() => killStateWorkers(state));

  const page = await drpyEngineCall(state, site, 'category', { tid: '1', pg: 1, extend: {} });
  assert.equal(page.list[0].vod_name, '影片');
  const played = await drpyEngineCall(state, site, 'play', { flag: '正片', id: 'x' });
  assert.equal(played.error, '500:upstream');
});

test('选集解析保持空线路名的下标对齐，并支持 $ 开头的磁力地址', async () => {
  const { parseLines } = await import('../renderer/js/spider.js');
  const lines = parseLines({
    vod_play_from: '线路A$$$$$$线路C',
    vod_play_url: '第1集$https://a.invalid/1.m3u8#第2集$https://a.invalid/2.m3u8$$$特别篇$https://b.invalid/1.m3u8$$$正片$https://c.invalid/1.m3u8'
  });
  assert.deepEqual(lines.map(l => l.name), ['线路A', '线路2', '线路C']);
  assert.deepEqual(lines.map(l => l.eps.length), [2, 1, 1]);

  const magnet = parseLines({ vod_play_from: '', vod_play_url: '$magnet:?xt=urn:btih:abcdef0123456789' });
  assert.equal(magnet[0].name, '线路1');
  assert.equal(magnet[0].eps[0].id, 'magnet:?xt=urn:btih:abcdef0123456789');
});

test('聚合站点按名称和类名映射到已实测可用的后端与语料实现', () => {
  const { resolveSiteEngine } = sources._internal;
  const cases = [
    [{ name: '世界 • 听书', type: 3, api: './py/世界听书.py' }, 'bookaishijie'],
    [{ name: '天堂 • APP', type: 3, api: 'csp_AppDrama' }, 'wexaitiantang'],
    [{ name: '虎斑 • 4K', type: 3, api: 'csp_PanWebShare' }, 'huban'],
    [{ name: '花卷 • 4K', type: 3, api: 'csp_PanWebShareHJ' }, 'huajuan'],
    [{ name: '移动 • 4K', type: 3, api: 'csp_Yidong4K' }, 'yidong4k'],
    [{ name: '指南 • 4K', type: 3, api: 'csp_4KZhinan' }, 'zhinan4k'],
    [{ name: '河马 • 短剧', type: 3, api: 'csp_ShortHema' }, 'hema'],
    [{ name: '88 • 看球', type: 3, api: 'csp_Sports88' }, 'sportaikanqiu']
  ];
  for (const [site, alias] of cases) {
    const r = resolveSiteEngine(site, 'https://example.test/config');
    assert.equal(r.engine, 'backend', site.name);
    assert.equal(r.alias, alias, site.name);
  }
  const new6v = resolveSiteEngine({ name: 'New6V • 磁力', type: 3, api: 'csp_New6v' }, 'https://example.test/config');
  assert.equal(new6v.engine, 'drpy');
  assert.equal(new6v.corpus, true);
  assert.match(new6v.drpy.file, /6V新版/);
  assert.equal(resolveSiteEngine({ name: '戏曲 • 多多', type: 3, api: 'csp_AppLY' }, 'https://example.test/config').alias, 'musicailiyuan');
  const xbpq = resolveSiteEngine({
    name: '番社 • 动漫', type: 3, api: 'csp_XBPQ',
    ext: {
      '分类url': 'https://example.test/list/{cateId}/{catePg}.html', '分类': '全部$0#动画$20',
      '数组': 'class="card"&&</a>', '标题': 'alt="&&"', '链接': 'href="&&"',
      '播放数组': 'class="eps"&&</div>', '播放列表': '<a&&a>', '播放链接': 'href="&&"'
    }
  }, 'https://example.test/config');
  assert.equal(xbpq.engine, 'xbpq');
  const incompleteXbpq = resolveSiteEngine({
    name: '飞宇影院', type: 3, api: 'csp_XBPQ',
    ext: { '分类url': 'http://ntfeiyu.com/nt/{cateId}/page/{catePg}.html', '分类': '电影$1#电视剧$2' }
  }, 'https://example.test/config');
  assert.equal(incompleteXbpq.engine, 'unsupported');
  assert.match(incompleteXbpq.reason, /缺少列表或播放规则/);
  const dj = resolveSiteEngine({ name: '音频 • DJ音乐', type: 3, api: './js/DJ音乐.js' }, 'https://example.test/config');
  assert.equal(dj.engine, 'drpy');
  assert.equal(dj.corpus, true);
  assert.match(dj.drpy.file, /DJ音乐\.js$/);
});

test('XBPQ 规则适配器解析分类、详情选集和 iframe 播放地址', async t => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/list/')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end('<div class="card-img-bili"><a href="/d/192.html"><img data-url="https://img.example/a.jpg" alt="测试动画"></a></div>');
    }
    if (req.url === '/d/192.html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end('<h3 class="mt-0">测试动画</h3><div class="card-body button-list">'
        + '<a href="?action=get&amp;p=1" class="btn">第1集</a><a href="?action=get&amp;p=2" class="btn">第2集</a></div>');
    }
    if (req.url === '/d/192.html?action=get&p=1') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end('<iframe src="/play/iframe-1"></iframe>');
    }
    if (req.url === '/play/iframe-1') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end("var player = { url: 'https://cdn.example/a.m3u8' };");
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const ext = {
    '分类url': base + '/list/{cateId}/{catePg}.html',
    '分类': '全部$0#动画$20',
    '数组': 'class="card-img-bili"&&</a>',
    '标题': 'alt="&&"',
    '图片': 'data-url="&&"',
    '链接': 'href="&&"',
    '线路标题': 'mt-0">&&</h3>',
    '播放数组': 'class="card-body button-list"&&</div>',
    '播放列表': '<a&&a>',
    '播放链接': 'href="&&"',
    '播放标题': '>&&</'
  };
  const { xbpqEngineCall } = require('../lib/sources/xbpq');
  const site = { ext };
  const home = await xbpqEngineCall({}, site, 'home', {});
  assert.deepEqual(home.class.map(x => x.type_id), ['0', '20']);
  const page = await xbpqEngineCall({}, site, 'category', { tid: '0', pg: 1, extend: {} });
  assert.equal(page.list[0].vod_name, '测试动画');
  assert.equal(page.list[0].vod_id, base + '/d/192.html');
  const detail = await xbpqEngineCall({}, site, 'detail', { id: page.list[0].vod_id });
  assert.equal(detail.list[0].vod_name, '测试动画');
  assert.equal(detail.list[0].vod_play_url, '第1集$' + base + '/d/192.html?action=get&p=1#第2集$' + base + '/d/192.html?action=get&p=2');
  const play = await xbpqEngineCall({}, site, 'play', { id: base + '/d/192.html?action=get&p=1' });
  assert.equal(play.url, 'https://cdn.example/a.m3u8');
});

test('审计回归：Jpys/Douban2/AppV7站名/OttLive直播/PQ规则/两字站名语料别称', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  assert.equal(resolveSiteEngine(site('金牌 • 影视', 'csp_Jpys')).alias, 'wencai');
  assert.equal(resolveSiteEngine(site('文采┃秒播', 'csp_JpysGuard')).alias, 'wencai');
  assert.equal(resolveSiteEngine(site('豆瓣', 'csp_Douban2')).alias, 'douban');
  // AppV7 不能一律大师兄：按站名区分，含小虎斑 CAT 包与王二小 Guard 包形态
  assert.equal(resolveSiteEngine(site('粉猪|软件', 'csp_HBAppV7CAT')).alias, 'appv7fenzhu');
  assert.equal(resolveSiteEngine(site('💥柚子┃秒播💥', 'csp_WexAppV7Guard')).alias, 'appv7xiaoyouzi');
  assert.equal(resolveSiteEngine(site('零七|软件', 'csp_HBAppV7CAT')).alias, 'appv7linglingqi');
  assert.equal(resolveSiteEngine(site('师兄 • APP', 'csp_AppV7')).alias, 'appv7dashixiong');
  // OttLive ext 为 m3u 直播列表走直播引擎；已有别名映射的站不被直播规则抢走
  const live = resolveSiteEngine(site('虎丫|直播', 'csp_HBOttLiveCAT', 'https://sub.ottiptv.cc/huyayqk.m3u'));
  assert.equal(live.engine, 'live'); assert.match(live.liveUrl, /\.m3u$/);
  assert.equal(resolveSiteEngine(site('豆瓣', 'csp_NewDouBanGuard', 'https://x.example/a.txt')).alias, 'douban');
  // PQ 规则（缺播放链接字段）可执行
  const pq = { '分类url': 'https://x.example/{cateId}', '分类': '电影$1', '数组': 'a&&</a>', '标题': 't&&x', '链接': 'href="&&"', '播放数组': 'b&&</b>', '播放列表': 'c&&</c>' };
  assert.equal(resolveSiteEngine(site('修罗|网站', 'csp_HBPQCAT', pq)).engine, 'xbpq');
  // 两字站名语料别称
  assert.equal(resolveSiteEngine(site('一起 • APP', 'csp_AppYQK')).engine, 'drpy');
  assert.equal(resolveSiteEngine(site('苹果┃秒播', 'csp_WexAiPingGuoGuard')).engine, 'drpy');
  assert.equal(resolveSiteEngine(site('呦呦 • DJ', 'csp_Djuu')).engine, 'drpy');
  // JustLive 等直播类 jar：ext 无后缀地址/多地址/JSON 形态都走直播引擎
  const jl = resolveSiteEngine(site('JustLive', 'csp_JustLive', 'https://live.example/list'));
  assert.equal(jl.engine, 'live'); assert.equal(jl.liveUrl, 'https://live.example/list');
  const jl2 = resolveSiteEngine(site('直播', 'csp_JustLiveGuard',
    '["https://a.example/tv.txt","https://b.example/tv.m3u"]'));
  assert.equal(jl2.engine, 'live'); assert.deepEqual(jl2.liveUrls,
    ['https://a.example/tv.txt', 'https://b.example/tv.m3u']);
  const jl3 = resolveSiteEngine(site('直播', 'csp_HBJustLiveCAT',
    { urls: [{ name: '甲', url: 'https://a.example/live' }] }));
  assert.equal(jl3.engine, 'live');
  // 无 ext/加密 ext 提不出列表地址：接后端直播转点播，不再显示锁
  assert.equal(resolveSiteEngine(site('JustLive', 'csp_JustLive', 'aGVsbG8=')).alias, 'livetovod');
  assert.equal(resolveSiteEngine(site('JustLive', 'csp_JustLive')).alias, 'livetovod');
  assert.notEqual(resolveSiteEngine(site('某站', 'csp_SomeApp', 'https://a.example/list')).engine, 'live');
});

test('AppGet/getapp 引擎：主机发现 txt 解析后走 CMS，加密 ext 仍不支持', async t => {
  const { appgetEngineCall, appgetExtUrl } = require('../lib/sources/adapters');
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/9.txt') return res.end('http://127.0.0.1:' + server.address().port + '\n');
    if (req.url === '/host.json') return res.end(JSON.stringify({ domain: 'http://127.0.0.1:' + server.address().port, enabled: true }));
    const q = new URL(req.url, 'http://local.test').searchParams;
    if (q.get('ac') === 'detail') return res.end(JSON.stringify({ list: [{ vod_id: '7', vod_name: '演示片', vod_play_from: 'm3u8', vod_play_url: '第1集$https://cdn.example/1.m3u8' }] }));
    if (q.get('wd')) return res.end(JSON.stringify({ list: [{ vod_id: '7', vod_name: q.get('wd') }] }));
    res.end(JSON.stringify({ class: [{ type_id: '1', type_name: '电影' }], list: [{ vod_id: '7', vod_name: '演示片' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  // 三种 ext 形态：对象 site txt、字符串 url|key、对象 host 直连
  const forms = [
    { name: '茉莉|软件', type: 3, api: 'csp_HBgetappCAT', ext: { host: base + '/9.txt', appkey: 'k'.repeat(16), appiv: 'k'.repeat(16) } },
    { name: '蔬菜┃APP', type: 3, api: 'csp_AppGet', ext: base + '/9.txt|' + 'k'.repeat(16) },
    { name: '王子|软件', type: 3, api: 'csp_HBgetappCAT', ext: { host: base, appkey: 'k'.repeat(16), appiv: 'k'.repeat(16) } },
    { name: '茉莉 • APP', type: 3, api: 'csp_AppGet', ext: { site: base + '/9.txt', dataKey: 'k'.repeat(16), dataIv: 'k'.repeat(16), ua: 'ExoPlayerLib/2.18.1' } }
  ];
  for (const site of forms) {
    assert.equal(resolveSiteEngine(site).engine, site.ext && site.ext.dataKey ? 'appqi' : 'appget', site.name); // dataKey 形态走真协议 appqi(getappapi)
    const home = await appgetEngineCall({}, site, 'home', {});
    assert.equal(home.class[0].type_name, '电影', site.name);
    assert.equal(home.list[0].vod_name, '演示片', site.name);
  }
  const detail = await appgetEngineCall({}, forms[0], 'detail', { id: '7' });
  assert.match(detail.list[0].vod_play_url, /cdn\.example\/1\.m3u8/);
  const search = await appgetEngineCall({}, forms[1], 'search', { wd: '演示', pg: 1 });
  assert.equal(search.list[0].vod_name, '演示');
  const play = await appgetEngineCall({}, forms[0], 'play', { id: 'https://cdn.example/1.m3u8' });
  assert.equal(play.url, 'https://cdn.example/1.m3u8');
  // 加密 ext（摸鱼儿形态）无地址可解析：不路由、明确报错不崩
  const enc = { name: '曼波┆动漫', type: 3, api: 'csp_AppGet', ext: 'AUzH3yIWvgQkyhQw17uONTsfuN8PupZ/LJdr5C31Y/CWlzSNmarYI5kaJYN5c0p6+Oq0tXuTutQo9MHHytxulL5kmapDuAK5+2NTlpsUgBnr0tOamm69Fwb+jFDQ7VW46qf5EFY+Ea3PHzkpfeObKPM=' };
  assert.equal(appgetExtUrl(enc.ext), '');
  assert.equal(resolveSiteEngine(enc).ok, false);
  await assert.rejects(appgetEngineCall({}, enc, 'home', {}), /加密 ext/);
  // 发现文件失效时优雅报错
  const dead = { name: '失效站', type: 3, api: 'csp_AppGet', ext: { site: base + '/missing.txt', dataKey: 'k'.repeat(16) } };
  await assert.rejects(appgetEngineCall({}, dead, 'home', {}), /AppGet/);
});


test('1.8.7 站点补齐：独播/闪电/嘀嗒/盘他/雷鲸/彼心/Qupans 均可播', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  // 独播/闪电：剥 Wex/Ai/Guard 后映射内置后端站（HLS 走 1.8.6 libmpv 路径）
  assert.equal(resolveSiteEngine(site('💥独播┃秒播💥', 'csp_WexAiDuBoKuGuard')).alias, 'wexDuBoKu');
  assert.equal(resolveSiteEngine(site('💥闪电┃秒播💥', 'csp_WexAiYueYueGuard')).alias, 'wexYueYue');
  // 嘀嗒影视：ext.site 专用适配
  assert.equal(resolveSiteEngine(site('嘀嗒影视', 'csp_Dida',
    { site: ['https://www.didahd.xyz/'] })).engine, 'dida');
  // 盘他/雷鲸：语料同站（盘Ta/雷鲸小站）
  const pt = resolveSiteEngine(site('盘他|139Pan', 'csp_PanTa', {}));
  assert.equal(pt.engine, 'drpy'); assert.match(pt.drpy.file, /盘Ta/);
  const lj = resolveSiteEngine(site('雷鲸|189Pan', 'csp_LeiJing', {}));
  assert.equal(lj.engine, 'drpy'); assert.match(lj.drpy.file, /雷鲸小站/);
  // 彼心/Qupans 盘搜类：内置网盘聚合/PanSoo
  assert.equal(resolveSiteEngine(site('彼心|139Pan', 'csp_BiXin', {})).alias, 'jutou');
  assert.equal(resolveSiteEngine(site('Qupans|Pan', 'csp_Qupans', {})).engine, 'pansoo');
  // 打工人/在线之家：MacCMS HTML 站，类名默认域名（多域名逐个试）
  const dgr = resolveSiteEngine(site('打工人电影', 'csp_DaGongRen'));
  assert.equal(dgr.engine, 'dida'); assert.match(dgr.maccmsBases[0], /dagongren/);
  const zx = resolveSiteEngine(site('在线之家', 'csp_Zxzj', {}));
  assert.equal(zx.engine, 'dida'); assert.match(zx.maccmsBases[0], /zxzj/);
});

test('嘀嗒影视 MacCMS HTML 解析：分类/列表/详情选集/播放地址', () => {
  const { _didaParse } = require('../lib/sources/adapters');
  const base = 'https://www.didahd.xyz';
  const home = `<nav><a href="/vodtype/1.html">电影</a><a href="/vodtype/2.html">电视剧</a></nav>
    <a href="/voddetail/123.html" title="演示片"><img data-src="/up/1.jpg" alt="演示片"></a>
    <a href="/index.php/vod/detail/id/124.html"><img src="https://img.example/2.jpg" alt="第二部"></a>`;
  const parsed = _didaParse.didaParseList(home, base);
  assert.deepEqual(parsed.class, [{ type_id: '1', type_name: '电影' }, { type_id: '2', type_name: '电视剧' }]);
  assert.equal(parsed.list[0].vod_name, '演示片');
  assert.equal(parsed.list[0].vod_pic, base + '/up/1.jpg');
  assert.equal(parsed.list[1].vod_id, '124');
  const detail = `<h1>演示片</h1><img src="/up/1.jpg">
    <a href="/vodplay/123-1-1.html">第1集</a><a href="/vodplay/123-1-2.html">第2集</a>
    <a href="/vodplay/123-2-1.html">第1集</a>`;
  const item = _didaParse.didaParseDetail(detail, base, '123');
  assert.equal(item.vod_name, '演示片');
  assert.equal(item.vod_play_from, '线路1$$$线路2');
  assert.match(item.vod_play_url, /第1集\$https:\/\/www\.didahd\.xyz\/vodplay\/123-1-1\.html/);
  const play = `<script>var player_aaaa={"url":"https:\\/\\/cdn.example\\/1.m3u8","encrypt":0}</script>`;
  assert.equal(_didaParse.didaParsePlay(play), 'https://cdn.example/1.m3u8');
  const enc = `<script>var player_aaaa={"url":"${Buffer.from(encodeURIComponent('https://cdn.example/2.m3u8')).toString('base64')}","encrypt":2}</script>`;
  assert.equal(_didaParse.didaParsePlay(enc), 'https://cdn.example/2.m3u8');
  // 打工人形态：/list/ 分类、/play/{id}.html 卡片、/play/{id}-{sid}-{nid}.html 选集
  const dgrHome = `<a href="/list/1.html">电影</a><a href="/play/88.html" title="工地片"><img src="/p.jpg"></a>`;
  const dgrParsed = _didaParse.didaParseList(dgrHome, 'https://dagongren1.com');
  assert.deepEqual(dgrParsed.class, [{ type_id: '1', type_name: '电影' }]);
  assert.equal(dgrParsed.list[0].vod_id, '88');
  const dgrItem = _didaParse.didaParseDetail(
    '<h1>工地片</h1><a href="/play/88-1-1.html">第1集</a>', 'https://dagongren1.com', '88');
  assert.match(dgrItem.vod_play_url, /play\/88-1-1\.html/);
});


test('1.8.7 成人站补齐：PornHub 适配 + 语料 [密] 源类名映射与 ext.host 覆盖', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const { _didaParse } = require('../lib/sources/adapters');
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  const ph = resolveSiteEngine(site('成人|PornHub', 'csp_PornHub', { host: 'https://cn.pornhub.com' }));
  assert.equal(ph.engine, 'pornhub'); assert.equal(ph.maccmsBases[0], 'https://cn.pornhub.com');
  for (const [name, api, host, file] of [
    ['成人|18av', 'csp_Av18', 'https://18av.mm-cg.com', /18av/],
    ['成人|麻豆社', 'csp_MaDou', 'https://madou.club', /麻豆社/],
    ['成人|黑料不打烊', 'csp_HeiLiao', 'https://hl.example.com', /黑料不打烊/],
    ['成人|草榴社区', 'csp_CaoLiu', 'https://cl.example.com', /草榴社区/]
  ]) {
    const r = resolveSiteEngine(site(name, api, { host }));
    assert.equal(r.engine, 'drpy', name);
    assert.match(r.drpy.file, file, name);
    assert.equal(r.drpy.hostOverride, host, name);
  }
  // PornHub 列表/播放解析夹具
  const list = _didaParse.phParseList(
    '<a href="/view_video.php?viewkey=abc123" title="演示"><img data-src="https://img.example/1.jpg"></a>',
    'https://cn.pornhub.com');
  assert.equal(list[0].vod_id, 'abc123'); assert.equal(list[0].vod_name, '演示');
  const play = 'var flashvars_1 = {"mediaDefinitions":[{"quality":"480","videoUrl":"https://cdn.example/480.m3u8"},{"quality":"720","videoUrl":"https://cdn.example/720.m3u8"}]};';
  assert.equal(_didaParse.phParsePlay(play), 'https://cdn.example/720.m3u8');
});

test('1.8.9 站点补齐：CatVodSpider 带锁清单 12 站均解锁', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  // 金牌另一类名 Glod 与 Jpys 同站→文采；瓜瓜 NG 签名盐在 JAR 内→瓜子类别等价
  assert.equal(resolveSiteEngine(site('金牌 | 影视', 'csp_Glod', {})).alias, 'wencai');
  assert.equal(resolveSiteEngine(site('瓜瓜', 'csp_NG', {})).alias, 'guazi');
  // 厂长/低端 WordPress 站（人机验证/AES 混淆）→类别等价
  assert.equal(resolveSiteEngine(site('厂长影视', 'csp_ChangZhang', 'https://www.czzy.site/')).alias, 'libvio');
  assert.equal(resolveSiteEngine(site('低端影视', 'csp_Ddrk', { site: 'https://ddys.info/' })).alias, 'pianku');
  // 异世界动漫/七喜影视标准 MacCMS HTML 站→dida 真适配（类名默认域名）
  const ysj = resolveSiteEngine(site('异世界动漫(不稳定)', 'csp_Ysj'));
  assert.equal(ysj.engine, 'dida'); assert.match(ysj.maccmsBases[0], /dmmiku/);
  const qx = resolveSiteEngine(site('七喜影视', 'csp_QxiTv', {}));
  assert.equal(qx.engine, 'dida'); assert.match(qx.maccmsBases[0], /7xi/);
  // 云盘吧/奇乐搜/天翼搜索盘搜类→真 PanSoo 适配
  for (const [n, a] of [['云盘吧', 'csp_YunPanBa'], ['奇乐搜┃搜索', 'csp_QiLeSo'], ['天翼┃搜索', 'csp_TianYiSo']]) {
    assert.equal(resolveSiteEngine(site(n, a)).engine, 'pansoo', n);
  }
  // 功能类：Local→我的网盘、Market/Cookie 设置→配置中心（桌面已有对应功能）
  assert.equal(resolveSiteEngine(site('Local', 'csp_Local')).alias, 'mypan');
  assert.equal(resolveSiteEngine(site('Market', 'csp_Market', './market.json')).alias, 'baseset');
  assert.equal(resolveSiteEngine(site('cookie设置', 'csp_Cookie')).alias, 'baseset');
});

test('1.9.0 CatVodSpider 全对照：43 类全部有映射（35 真爬虫 + 8 工具类）', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  // 本次补齐的 10 个真爬虫类
  const w55 = resolveSiteEngine(site('55影视', 'csp_W55Movie', {}));
  assert.equal(w55.engine, 'dida'); assert.match(w55.maccmsBases[0], /55flix/);
  const kkb = resolveSiteEngine(site('夸克吧', 'csp_KuaKeBa', {}));
  assert.equal(kkb.engine, 'drpy'); assert.match(kkb.drpy.file, /夸克社/);
  assert.equal(resolveSiteEngine(site('Mogg', 'csp_Mogg', {})).alias, 'muou');
  for (const c of ['BaiDuPan', 'Quark', 'TianYi', 'UC', 'YiDongYun', 'Cloud']) {
    assert.equal(resolveSiteEngine(site(c, 'csp_' + c, {})).alias, 'mypan', c);
  }
  assert.equal(resolveSiteEngine(site('Introduce', 'csp_Introduce', {})).alias, 'baseset');
  // 8 个非爬虫工具类防御性登记：误引也不带锁
  for (const c of ['BaiduDrive', 'Pan123Api', 'QuarkApi', 'TianyiApi', 'UCApi', 'YunDrive']) {
    assert.equal(resolveSiteEngine(site(c, 'csp_' + c, {})).alias, 'mypan', c);
  }
  for (const c of ['Proxy', 'SimpleCookieJar']) {
    assert.equal(resolveSiteEngine(site(c, 'csp_' + c, {})).alias, 'baseset', c);
  }
  // 全对照清单：仓库 spider 包 43 个类逐一判定均不带锁
  const all43 = ('Av18 BaiDuPan BaiduDrive ChangZhang Cloud Ddrk Douban Glod HeiLiao Ikanbot ' +
    'Introduce Jianpian KuaKeBa Libvio Local MaDou Market Mogg NG Pan123 Pan123Api PornHub ' +
    'Proxy Push QiLeSo Quark QuarkApi QxiTv SeedHub SimpleCookieJar TianYi TianYiSo TianyiApi ' +
    'UC UCApi W55Movie Wogg Xb6v YiDongYun Ysj YunDrive YunPanBa Zxzj').split(' ');
  assert.equal(all43.length, 43);
  for (const c of all43) {
    const r = resolveSiteEngine(site(c, 'csp_' + c, {}));
    assert.equal(r.ok, true, c + ' 应有映射，实际: ' + (r.reason || r.engine));
  }
});

test('1.9.1 新版6v走语料同站，木偶/玩偶映射不变', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  for (const site of [
    { name: '新版6v视频', type: 3, api: 'csp_Xb6v' },
    { name: '新版6v视频', type: 3, api: 'csp_New6v' },
    { name: '新版6v', type: 3, api: 'csp_Unknown6v' }
  ]) {
    const r = resolveSiteEngine(site, 'https://example.test/config');
    assert.equal(r.engine, 'drpy', site.api);
    assert.match(r.drpy.file, /6V新版/, site.api);
  }
  assert.equal(resolveSiteEngine({ name: '木偶哥哥', type: 3, api: 'csp_Wogg' }).alias, 'muou');
  assert.equal(resolveSiteEngine({ name: 'Mogg', type: 3, api: 'csp_Mogg', ext: {} }).alias, 'muou');
});

test('1.9.1 选集为未解析网盘分享时展开为可播线路，失败带回分享链接', async () => {
  const { expandAliShares } = require('../lib/ext-source-engine')._internal;
  const quark = 'https://pan.quark.cn/s/Fixture123';
  const detail = { list: [{ vod_play_from: '道长磁力$$$夸克网盘$$$道长在线一',
    vod_play_url: '正片$magnet:?xt=urn:btih:abc$$$夸克分享$' + quark + '$$$第01集$https://example.test/play/1' }] };
  const result = await expandAliShares(detail, async (site, action, body) => {
    assert.deepEqual([site._alias, action, body.id], ['push', 'detail', [quark]]);
    return { list: [{ vod_play_from: '夸克原画', vod_play_url: '第01集$quark-ep1' }] };
  });
  assert.equal(result.list[0].vod_play_from, '道长磁力$$$道长在线一$$$夸克原画');
  assert.ok(!result.list[0].vod_play_url.includes(quark));
  const failed = await expandAliShares(
    { list: [{ vod_play_from: '夸克网盘', vod_play_url: '夸克分享$' + quark }] },
    async () => ({ list: [], msg: '分享已失效' }));
  assert.match(failed.error, /分享已失效/);
  assert.equal(failed.shareUrl, quark);
});

test('1.9.2 Porntrex/XVideos Java 改写 JS：映射无锁 + 列表/详情解析夹具', () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const { _didaParse } = require('../lib/sources/adapters');
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  assert.equal(resolveSiteEngine(site('Porntrex', 'csp_Porntrex', {})).engine, 'porntrex');
  assert.equal(resolveSiteEngine(site('成人|XVideos', 'csp_Xvideos',
    { host: 'https://www.xvideos.com' })).engine, 'xvideos');
  assert.equal(resolveSiteEngine(site('XVideos', 'csp_XVideosGuard', 'https://example.com')).engine, 'xvideos');
  // ext 形态：{host,cookie} / JSON 串 / 裸 host 字符串 / 空
  assert.deepEqual(
    _didaParse.adultConfig(site('x', 'csp_Xvideos', { host: 'https://h.example/', cookie: 'a=b' }),
      'https://www.xvideos.com', 'age_verified=1'),
    { host: 'https://h.example', cookie: 'a=b' });
  assert.equal(_didaParse.adultConfig(site('x', 'csp_Xvideos', '{"host":"https://j.example"}'),
    'https://www.xvideos.com', 'age_verified=1').host, 'https://j.example');
  assert.equal(_didaParse.adultConfig(site('x', 'csp_Porntrex', 'https://s.example/'),
    'https://www.porntrex.com', 'age_verified=1').host, 'https://s.example');
  assert.equal(_didaParse.adultConfig(site('x', 'csp_Porntrex', {}),
    'https://www.porntrex.com', 'age_verified=1; kt_tcookie=1').cookie,
    'age_verified=1; kt_tcookie=1');
  // Porntrex 列表卡片 + flashvars 多清晰度
  const ptCfg = { host: 'https://www.porntrex.com', cookie: '' };
  const ptList = _didaParse.adultParseList(
    '<div class="video-item"><a href="/video/123/demo/" title="演示片">' +
    '<img data-src="https://img.example/1.jpg"></a><span class="durations">12:34</span></div>',
    ptCfg, /\/video\//, ['video-item', 'item', 'thumb-item']);
  assert.equal(ptList[0].vod_id, 'https://www.porntrex.com/video/123/demo/');
  assert.equal(ptList[0].vod_name, '演示片');
  assert.equal(ptList[0].vod_remarks, '12:34');
  const ptDetail = _didaParse.porntrexParseDetail(
    '<meta property="og:title" content="演示片">' +
    "<script>var flashvars={video_url:'https://cdn.example/get_file/1/480.mp4',video_url_text:'480p'," +
    "video_alt_url:'https://cdn.example/get_file/1/720.mp4',video_alt_url_text:'720p'};</script>",
    ptCfg, 'https://www.porntrex.com/video/123/demo/');
  assert.match(ptDetail.vod_play_url, /480p\$https:\/\/cdn\.example\/get_file\/1\/480\.mp4/);
  assert.match(ptDetail.vod_play_url, /720p\$https:\/\/cdn\.example\/get_file\/1\/720\.mp4/);
  // XVideos 列表卡片 + html5player 直链
  const xvCfg = { host: 'https://www.xvideos.com', cookie: '' };
  const xvList = _didaParse.adultParseList(
    '<div class="thumb-block"><a href="/video.abc123/demo"><img data-src="https://img.example/2.jpg"></a>' +
    '<p class="title"><a href="/video.abc123/demo" title="演示二">演示二</a></p>' +
    '<span class="duration">8 min</span></div>',
    xvCfg, /\/video[./]/, ['thumb-block']);
  assert.equal(xvList.length, 1);
  assert.equal(xvList[0].vod_name, '演示二');
  assert.equal(xvList[0].vod_pic, 'https://img.example/2.jpg');
  const xvDetail = _didaParse.xvideosParseDetail(
    '<meta property="og:title" content="演示二"><script>' +
    "html5player.setVideoHLS('https://cdn.example/hls.m3u8');" +
    "html5player.setVideoUrlHigh('https://cdn.example/high.mp4');" +
    "html5player.setVideoUrlLow('https://cdn.example/low.mp4');</script>",
    xvCfg, 'https://www.xvideos.com/video.abc123/demo');
  assert.match(xvDetail.vod_play_url, /HLS\$https:\/\/cdn\.example\/hls\.m3u8/);
  assert.match(xvDetail.vod_play_url, /高清\$https:\/\/cdn\.example\/high\.mp4/);
});

test('1.9.4 PornZooVideos 按 Java 爬虫对齐（老版 API）+ 登记的引擎函数必须存在', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const adapters = require('../lib/sources/adapters');
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  // 用户登记的类名映射保持不变（csp_PornZooVideos / Guard 变体均无锁）
  assert.equal(resolveSiteEngine(site('🔞PornZooVideos', 'csp_PornZooVideos', {})).engine, 'PornZooVideos');
  assert.equal(resolveSiteEngine(site('PornZooVideos', 'csp_PornZooVideosGuard', {})).engine, 'PornZooVideos');
  // 引擎函数存在且可调用（init 不联网）
  assert.equal(typeof adapters.PornZooVideosEngineCall, 'function');
  assert.deepEqual(await adapters.PornZooVideosEngineCall(site('x', 'csp_PornZooVideos', {}), 'init', {}), { ok: true });
  // 列表夹具（Java 真实结构：/film/*.html 卡片，img alt=标题，
  // 卡片文本「评分%时长」，重复链接去重，data: 占位图跳过）
  const cfg = { host: 'https://pornzoovideos.com', cookie: '' };
  const list = adapters._didaParse.pornzooParseList(
    '<a href="/film/demo-one.html" class="th"><span class="wrap">' +
    '<img src="https://pornzoovideos.com/pics/1.jpg" alt="演示一"></span>' +
    '<span>62%</span><span>35:46</span></a>' +
    '<a href="/film/demo-one.html"><img alt="重复卡片"></a>' +
    '<a href="/film/demo-two.html"><img data-src="/pics/2.jpg" src="data:image/gif;base64,x" alt="演示二">' +
    '<span>88%</span><span>1:02:03</span></a>' +
    '<a href="/videos/456/demo/"><img alt="旧 KVS 形态不应命中"></a>',
    cfg);
  assert.equal(list.length, 2);
  assert.equal(list[0].vod_id, 'https://pornzoovideos.com/film/demo-one.html');
  assert.equal(list[0].vod_name, '演示一');
  assert.equal(list[0].vod_pic, 'https://pornzoovideos.com/pics/1.jpg');
  assert.equal(list[0].vod_remarks, '62% 35:46');
  assert.equal(list[1].vod_pic, 'https://pornzoovideos.com/pics/2.jpg');
  assert.equal(list[1].vod_remarks, '88% 1:02:03');
  // 详情夹具（无 og 标签时标题取 <title>，Duration 取时长，
  // video 子域 mp4 签名直链 &amp; 还原、重复去重）
  const detail = adapters._didaParse.pornzooParseDetail(
    '<html><head><title>演示一</title></head><body><div>Duration 35:46</div>' +
    '<video src="https://video.pornzoovideos.com/3/11416.mp4?sexp=1&amp;sip=2&amp;sh=abc"></video>' +
    '<a href="https://video.pornzoovideos.com/3/11416.mp4?sexp=1&amp;sip=2&amp;sh=abc">dup</a>' +
    '</body></html>',
    cfg, 'https://pornzoovideos.com/film/demo-one.html');
  assert.equal(detail.vod_name, '演示一');
  assert.equal(detail.vod_remarks, '35:46');
  assert.equal(detail.vod_play_from, 'PornZoo');
  assert.equal(detail.vod_play_url,
    'PornZoo$https://video.pornzoovideos.com/3/11416.mp4?sexp=1&sip=2&sh=abc');
  // 防回归：ext-source-engine 从 adapters 引用的每个名字都必须真实导出，
  // 分发 switch 调用的每个 *EngineCall 也必须存在（登记了映射却没实现函数时在此拦下）
  const engineSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ext-source-engine.js'), 'utf8');
  const importBlock = engineSrc.match(/const \{([^}]+)\} = require\('\.\/sources\/adapters'\)/);
  assert.ok(importBlock, '未找到 adapters 引用');
  for (const name of importBlock[1].split(',').map((s) => s.trim()).filter(Boolean)) {
    assert.notEqual(adapters[name], undefined, 'adapters 未导出 ' + name);
  }
  const dispatched = [...engineSrc.matchAll(/await (\w+EngineCall)\(/g)].map((m) => m[1]);
  assert.ok(dispatched.length > 5);
  for (const name of new Set(dispatched)) {
    if (name in adapters) assert.equal(typeof adapters[name], 'function', name + ' 不是函数');
  }
});

test('1.9.7 六站 Java 映射：YouJizz/SpankBang/RedTube/xHamster 新增 + PornHub/XVideos 校准', async () => {
  const { resolveSiteEngine } = require('../lib/ext-source-engine')._internal;
  const adapters = require('../lib/sources/adapters');
  const site = (name, api, ext) => ({ name, api, type: 3, ext });
  for (const [api, engine] of [['csp_Youjizz', 'youjizz'], ['csp_Spankbang', 'spankbang'],
    ['csp_SpankbangGuard', 'spankbang'], ['csp_Redtube', 'redtube'],
    ['csp_Xhamster', 'xhamster'], ['csp_Pornhub', 'pornhub'], ['csp_Xvideos', 'xvideos']]) {
    assert.equal(resolveSiteEngine(site(api, api, {})).engine, engine, api);
  }
  for (const fn of ['youjizzEngineCall', 'spankbangEngineCall', 'redtubeEngineCall', 'xhamsterEngineCall']) {
    assert.equal(typeof adapters[fn], 'function', fn);
    assert.deepEqual(await adapters[fn](site('x', 'csp_X', {}), 'init', {}), { ok: true });
  }
  const P = adapters._didaParse;
  // YouJizz dataEncodings 多清晰度，HLS 置顶
  const yj = P.youjizzParseDetail(
    '<meta property="og:title" content="演示"><script>var dataEncodings=' +
    '[{"filename":"https://cdn.example/360.mp4","name":"360p"},' +
    '{"filename":"https://cdn.example/master.m3u8","name":"HLS"},' +
    '{"filename":"https://cdn.example/720.mp4","quality":"720p"}];</script>',
    { host: 'https://www.youjizz.com', cookie: '' }, 'https://www.youjizz.com/videos/demo-1.html');
  assert.match(yj.vod_play_url, /^HLS\$https:\/\/cdn\.example\/master\.m3u8#720p\$/);
  // SpankBang stream_url_ 变量
  const sb = P.spankbangParseDetail(
    '<meta property="og:title" content="演示"><script>' +
    "var stream_url_720p='https://cdn.example/720.mp4';" +
    "var stream_url_m3u8='https://cdn.example/master.m3u8';</script>",
    { host: 'https://spankbang.com', cookie: '' }, 'https://spankbang.com/abc/video/demo');
  assert.match(sb.item.vod_play_url, /720p\$https:\/\/cdn\.example\/720\.mp4/);
  assert.match(sb.item.vod_play_url, /HLS\$https:\/\/cdn\.example\/master\.m3u8/);
  // xHamster initials 明文 sources + 混淆 URL 解密往返（明文 http 直通）
  const xh = P.xhamsterParseDetail(
    '<script>window.initials={"videoModel":{"title":"演示","thumbURL":"https://img.example/1.jpg",' +
    '"sources":{"h264":{"720p":"https://cdn.example/720.mp4"},"download":{"720p":"https://cdn.example/dl.mp4"}}},' +
    '"xplayerSettings":{"sources":{"hls":{"url":"https://cdn.example/master.m3u8"}}}};</script>',
    { host: 'https://xhamster.com', cookie: '' }, 'https://xhamster.com/videos/demo-xh1');
  assert.equal(xh.vod_name, '演示');
  assert.match(xh.vod_play_url, /720p\$https:\/\/cdn\.example\/720\.mp4/);
  assert.match(xh.vod_play_url, /HLS\$https:\/\/cdn\.example\/master\.m3u8/);
  assert.doesNotMatch(xh.vod_play_url, /dl\.mp4/);
  assert.equal(P.xhamsterDecipher('https://cdn.example/a.mp4'), 'https://cdn.example/a.mp4');
  assert.equal(P.xhamsterDecipher('!!!'), '');
});
