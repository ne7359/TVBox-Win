const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

function script(t, code) {
  const state = { drpyWorkers: new Map(), baseUrl: 'https://scripts.example/rules/site.js' };
  t.after(() => killStateWorkers(state));
  const site = { key: 'pictures', _drpy: { kind: 'inline', code } };
  return (action, args = {}) => drpyEngineCall(state, site, action, args);
}

test('55影视和卫星影视的首页与分类、卫星影视搜索保留 setResult 的 pic_url', async t => {
  const html = '<ul id="searchList" class="stui-vodlist vodlist vodlist_wi clearfix">' +
    '<li class="vodlist_item"><a class="lazyload" title="样片" href="/view/12.html" data-original="/covers/12.webp">样片</a></li></ul>';
  for (const name of ['55影视', '卫星影视']) {
    const code = fs.readFileSync(path.join(__dirname, '../drpy-corpus/js', name + '.js'), 'utf8');
    const call = script(t, code + `
      rule.host = 'https://movies.example';
      globalThis.request = () => ${JSON.stringify(html)};
    `);
    const actions = name === '55影视' ? ['home', 'category'] : ['home', 'category', 'search'];
    for (const action of actions) {
      const { list } = await call(action, { tid: '1', wd: '样片' });
      assert.equal(list[0]?.vod_name, '样片', name + ' ' + action);
      assert.equal(list[0].vod_pic, 'https://movies.example/covers/12.webp', name + ' ' + action);
    }
  }
});

test('规则图片相对地址按各自页面补全，保留签名、图片后缀与内部代理路径', async t => {
  const signed = 'https://img1.doubanio.com/view/p.jpg?key=a+b%2Fc@Referer=https://movie.douban.com/';
  const proxy = '/api/stream?url=https%3A%2F%2Fimg.example%2Fa.jpg';
  const call = script(t, `
    var rule = {
      host: 'https://movies.example', homeUrl: '/front/index', url: '/category/fyclass', searchUrl: '/s/**',
      推荐() { return [
        { title:'A', cover: './a.webp' },
        { title:'B', vod_pic: ' ', poster: '//static.example/b.jpg' },
        { title:'C', vod_pic: ${JSON.stringify(signed)}, pic_url: 'ignored.png' },
        { title:'D', img: ${JSON.stringify(proxy)} }
      ]; },
      一级() { return { list:[{title:'E', pic_url:'e.jpg'}] }; },
      搜索() { return setResult([{title:'F', thumbnail:'../f.jpg'}]); },
      二级() { return {list:[{vod_name:'G', poster:'./g.jpg', vod_play_url:'demo'}]}; }
    }
  `);
  assert.deepEqual((await call('home')).list.map(x => x.vod_pic),
    ['https://movies.example/front/a.webp', 'https://static.example/b.jpg', signed, proxy]);
  assert.equal((await call('category', {tid:'film'})).list[0].vod_pic, 'https://movies.example/category/e.jpg');
  assert.equal((await call('search', {wd:'查找'})).list[0].vod_pic, 'https://movies.example/f.jpg');
  const detail = (await call('detail', {id:'/view/1'})).list[0];
  assert.equal(detail.vod_pic, 'https://movies.example/view/g.jpg');
  assert.equal(detail.vod_play_url, 'demo');
});

test('JSON 规则优先使用指定的图片路径，缺失时回退到其他图片字段', async t => {
  const call = script(t, `
    globalThis.request = () => JSON.stringify({rows:[
      {id:'1', title:'A', art:{full:'a.jpg'}, cover:'other.jpg'},
      {id:'2', title:'B', pic_url:'/b.png'}
    ]});
    var rule = {host:'https://movies.example', homeUrl:'/new/videos', 推荐:'json:rows;title;art.full;;id'};
  `);
  assert.deepEqual((await call('home')).list.map(x => x.vod_pic),
    ['https://movies.example/new/a.jpg', 'https://movies.example/b.png']);
});

test('标准函数和 JSON 文本返回的封面使用实际请求目录，不串到其他动作或脚本目录', async t => {
  const server = http.createServer((req, res) => res.end('{"list":[{"vod_id":"1","vod_name":"样片","poster":"img/p.png"}]}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = script(t, `
    function home() { return request('${base}/films/latest?pg=1'); }
    function category() { return JSON.parse(request('${base}/shows/list')); }
    function search() { return {list:[{vod_id:'2', vod_name:'B', cover:'/b.jpg'}]}; }
    function detail() { return JSON.parse(request('${base}/details/1')); }
  `);
  assert.equal((await call('home')).list[0].vod_pic, base + '/films/img/p.png');
  assert.equal((await call('category')).list[0].vod_pic, base + '/shows/img/p.png');
  assert.equal((await call('search')).list[0].vod_pic, 'https://scripts.example/b.jpg');
  assert.equal((await call('detail')).list[0].vod_pic, base + '/details/img/p.png');
});
