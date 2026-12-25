const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { drpyEngineCall, killStateWorkers } = require('../lib/sources/drpy');

function homeCall(t, code) {
  const state = { drpyWorkers: new Map() };
  t.after(() => killStateWorkers(state));
  const site = { key: 'home', _drpy: { kind: 'inline', code } };
  return (action = 'home') => drpyEngineCall(state, site, action, {});
}

test('脚本返回非 JSON 文本或分类显式失败时不显示为空列表', async t => {
  const home = homeCall(t, 'function home() { return "<html>not a list</html>"; }');
  assert.equal((await home()).error, '站点列表数据解析失败');
  const call = homeCall(t, `var rule = { 一级() {return {error:'分类访问受限', list:[]};} };`);
  assert.equal((await call('category')).error, '分类访问受限');
});

test('dual.js 推荐异常和显式错误仅在没有可用分类或影片时提示', async t => {
  const home = homeCall(t, `
    import { dual } from '../lib/dual.js';
    let n = 0;
    export default dual({
      homeContent() {
        ++n;
        return {class:n === 1 ? [{type_id:0}] : n === 2 ? [{type_id:' '}] : [], list:[]};
      },
      async homeVideoContent() {
        if (n <= 2) throw Error('推荐请求失败');
        if (n === 3) return {error:'接口维护中'};
        if (n === 4) return {error:'部分失败', list:[{vod_name:'推荐'}]};
        return {list:[]};
      }
    });
  `);
  assert.deepEqual(await home(), {class:[{type_id:0}], list:[]});
  assert.equal((await home()).error, '推荐请求失败');
  assert.equal((await home()).error, '接口维护中');
  assert.deepEqual(await home(), {class:[], list:[{vod_name:'推荐'}]});
  assert.deepEqual(await home(), {class:[], list:[]});
});

test('rule 的分类和推荐互相回退，合法空列表不继承上次错误', async t => {
  const home = homeCall(t, `
    let n = 0;
    var rule = {
      class_parse() {
        ++n;
        if (n <= 2) throw Error('分类读取失败');
        if (n === 3) return [{type_id:'tv'}];
        return [];
      },
      推荐() {
        if (n === 1) return [{vod_name:'影片'}];
        if (n === 3 || n === 4) throw Error('推荐读取失败');
        if (n === 5) return {error:'源站维护中', list:[]};
        return [];
      }
    };
  `);
  const first = await home();
  assert.ifError(first.error);
  assert.equal(first.list[0].vod_name, '影片');
  assert.equal((await home()).error, '分类读取失败');
  assert.deepEqual(await home(), {class:[{type_id:'tv'}], list:[]});
  assert.equal((await home()).error, '推荐读取失败');
  assert.equal((await home()).error, '源站维护中');
  assert.deepEqual(await home(), {class:[], list:[]});
});

test('rule 解析失败优先展示网络原因，不显示请求地址或响应正文', async t => {
  const responses = [[403, 'blocked'], [404, '{"list":[]}'], [200, 'invalid body'], [200, '{"list":[]}']];
  const server = http.createServer((req, res) => {
    const [status, body] = responses.shift();
    res.writeHead(status).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const home = homeCall(t, `
    var rule = {
      homeUrl:'http://127.0.0.1:${server.address().port}/?token=privatevalue',
      推荐:'json:list;name;pic;remark;id'
    };
  `);
  const blocked = await home();
  assert.match(blocked.error, /HTTP 403/);
  assert.doesNotMatch(blocked.error, /privatevalue|127\.0\.0\.1|blocked/);
  assert.match((await home()).error, /HTTP 404/);
  assert.equal((await home()).error, '站点列表数据解析失败');
  assert.deepEqual(await home(), {class:[], list:[]});
});
