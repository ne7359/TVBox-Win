'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { dispatchExtSpider, _internal } = require('../lib/ext-source-engine');
const { prepareBatch, preparedDetail } = require('../lib/sources/cms-details');

const title = '剧集';
const episode = '第01集$https://movie.example/play/1#第02集$https://movie.example/play/2';
const detail = { vod_id: 7, vod_name:title, vod_pic:'https://img.example/a.jpg',
  vod_play_from:'web$$$m3u8', vod_play_url:episode + '$$$' + episode.replaceAll('/play/', '/hls/') };
const payload = { id:'7', vod_name:title };

test('首播详情按尝试次数设置总时限，同一次调用不在 HTTP 层重复重试', async t => {
  const {cmsEngineCall}=require('../lib/sources/adapters');
  let calls=0;
  const server=http.createServer((_req,res)=>{
    if (++calls===1) return;
    res.end(JSON.stringify({list:[detail]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const site={_engine:'cms',api:'http://127.0.0.1:'+server.address().port+'/vod'};
  const timeout=AbortSignal.timeout.bind(AbortSignal), budgets=[];
  t.mock.method(AbortSignal,'timeout',ms=>{
    budgets.push(ms);
    return timeout(ms===6500?200:ms);
  });
  await assert.rejects(cmsEngineCall(site,'detail',{...payload,openAttempt:1}),/获取选集超时/);
  assert.equal(calls,1);
  assert.equal((await cmsEngineCall(site,'detail',{...payload,openAttempt:2})).list[0].vod_name,title);
  assert.deepEqual(budgets,[6500,12000]);
  assert.equal(calls,2);
});

async function fixture(t) {
  const requests = [];
  let fail = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, origin);
    if (url.pathname === '/config') return res.end(JSON.stringify({
      sites:[{key:'demo', name:'测试', type:1, api:origin + '/vod/'}]
    }));
    const ids = url.searchParams.get('ids');
    requests.push(ids || url.searchParams.get('ac'));
    if (!ids) return res.end(JSON.stringify({ class:[{type_id:'1'}],
      list:[{vod_id:7, vod_name:title}, {vod_id:8, vod_name:'乙'}] }));
    if (fail && ids === '7') return res.writeHead(503).end();
    const list = ids === '7' ? [{...detail,vod_remarks:'单片'}] :
      [{vod_id:8,vod_name:'乙',vod_pic:'https://img.example/b.jpg'}, {...detail,vod_remarks:'批量'}];
    res.end(JSON.stringify({ list }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/config';
  return { requests, fail:() => {fail=true;}, refreshSource:() => _internal.getSource(url,true),
    call:(action, body={}, refresh=false) => dispatchExtSpider(url, 'demo', action, body, null, refresh) };
}

test('CMS 补图复用准确的选集详情，不改首页，手动刷新重新请求单片', async t => {
  const {call, requests} = await fixture(t);
  const home = await call('home');
  assert.equal(home.list[0].vod_pic,detail.vod_pic);
  assert.doesNotMatch(JSON.stringify(home), /vod_play_|movie\.example|批量/);
  const result = await call('detail', payload);
  assert.equal(result.list[0].vod_play_url, detail.vod_play_url);
  assert.equal(result.list[0].vod_remarks, '批量');
  result.list[0].vod_play_url = 'modified';
  assert.equal((await call('detail', payload)).list[0].vod_play_url, detail.vod_play_url);
  assert.deepEqual(requests, ['list', '7,8']);
  assert.equal((await call('detail', {id:'7'}, true)).list[0].vod_remarks, '单片');
  assert.equal((await call('detail', payload)).list[0].vod_remarks, '单片');
  assert.deepEqual(requests, ['list','7,8','7']);
});

test('刷新不能合并到正在复用批量详情的同一影片请求', async t => {
  const {call, requests} = await fixture(t);
  await call('home');
  const [warm,fresh] = await Promise.all([call('detail',payload),call('detail',payload,true)]);
  assert.equal(warm.list[0].vod_remarks,'批量');
  assert.equal(fresh.list[0].vod_remarks,'单片');
  assert.deepEqual(requests,['list','7,8','7']);
});

test('更新订阅、片名不匹配、刷新失败后都不能使用旧详情', async t => {
  const {call, requests, refreshSource, fail} = await fixture(t);
  await call('home');
  await refreshSource();
  assert.equal((await call('detail',payload)).list[0].vod_remarks, '单片');
  await refreshSource();
  await call('home');
  assert.equal((await call('detail',{...payload,vod_name:'不同影片'})).list[0].vod_remarks, '单片');
  fail();
  assert.match((await call('detail',payload,true)).error, /503/);
  assert.match((await call('detail',payload)).error, /503/);
  assert.deepEqual(requests,['list','7,8','7','list','7,8','7','7','7']);
});

function batch(site, item=detail) {
  const id = String(item.vod_id);
  return prepareBatch(site, 'https://cms.example/vod/', [id], new Map([[id,[{vod_name:title}]]]));
}

test('预取隔离站点、过期时间与并发刷新，禁止不完整或私有线路', t => {
  const site = {_engine:'cms'};
  const remember = batch(site);
  preparedDetail(site, payload, true);
  remember({list:[detail]});
  assert.equal(preparedDetail(site, payload), undefined);
  assert.equal(batch({_engine:'appys'}), undefined);
  assert.equal(batch({...site, headers:{Cookie:'id=test'}}), undefined);
  assert.equal(batch({...site, _headerRules:[{header:{Authorization:'test'}}]}), undefined);
  for (const patch of [
    {vod_name:'另一个标题'}, {vod_play_url:''}, {vod_play_url:'第1集$'},
    {vod_play_url:episode}, {vod_play_url:detail.vod_play_url+'?sign=test'},
    {vod_play_url:detail.vod_play_url.replace('movie.example','pan.baidu.com')},
    {vod_play_from:'阿里云盘$$$web'}, {vod_play_pan:'share'}, {loginRequired:true},
    {headers:{Cookie:'id=test'}}, {token:'test'}, {vod_pwd_play:'test'}, {vod_content:'文'.repeat(65000)}
  ]) {
    batch(site)({list:[{...detail,...patch}]});
    assert.equal(preparedDetail(site,payload), undefined);
  }
  batch(site)({list:[detail],needLogin:true});
  assert.equal(preparedDetail(site,payload), undefined);
  t.mock.timers.enable({apis:['Date'], now:Date.now()});
  batch(site)({list:[detail]});
  assert.equal(preparedDetail({...site},payload), undefined);
  assert.equal(preparedDetail(site,{id:'7'}), undefined);
  assert.equal(preparedDetail(site,{...payload,id:'07'}), undefined);
  t.mock.timers.tick(44999);
  assert.equal(preparedDetail(site,payload).list[0].vod_name,title);
  t.mock.timers.tick(1);
  assert.equal(preparedDetail(site,payload), undefined);
});

test('详情按条数与字节数淘汰最早的预取条目', () => {
  const site = {_engine:'cms'};
  function seed(count, content) {
    for (let i=0;i<count;i++) {
      const item={ ...detail,vod_id:i,vod_content:content };
      batch(site,item)({list:[item]});
    }
    assert.equal(preparedDetail(site,{...payload,id:'0'}), undefined);
    assert.equal(preparedDetail(site,{...payload,id:String(count-1)}).list[0].vod_id,count-1);
  }
  seed(101,'');
  seed(18,'x'.repeat(128000));
});
