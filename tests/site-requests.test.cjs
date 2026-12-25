const { test } = require('node:test');
const assert = require('node:assert/strict');
const requests = import('../renderer/js/home/site-request.js');
const lookup = import('../renderer/js/home/verified-site.js');
const current = {name:'📔厂长┃不卡',api:'csp_NewCzGuard', key:'厂长'};
const home = {class:[{type_id:'0', type_name:'电影'}],list:[]};
const list = [{vod_name:'示例',vod_id:0}];
const source = 'https://sub.example/a';
const cms = (key, src = source) => ({ name:'厂长资源', type:1, key, api:'https://' + key + '.example/vod/', _extSrc:src, _ext:true });

test('补图异常时只沿用同 ID、同标题的旧封面，保留新封面与列表顺序', async () => {
  const { restorePosters } = await import('../renderer/js/home/home-cache.js');
  const snapshot = {home:{list:[{vod_id:1,vod_name:'甲',vod_pic:'old.jpg'}]}};
  const page = {list:[{vod_id:'1',vod_name:'乙'},{vod_id:1,vod_name:'甲',vod_pic:'new.jpg'},
    {vod_id:2,vod_name:'甲'},{vod_id:'1',vod_name:'甲'}]};
  restorePosters(page,snapshot);
  assert.deepEqual(page.list.map(x=>x.vod_pic),[undefined,'new.jpg',undefined,'old.jpg']);
});

test('初始化、首页与首分类仅重试失败步骤，用户切站取消后不继续请求', async () => {
  const { firstPage } = await requests;
  const calls = [];
  let retries = 0;
  const page = await firstPage({key:'demo'}, source, {
    onRetry: () => retries++,
    request: async (site, action, body, url, ms) => {
      assert(ms > 0 && ms <= 12500);
      calls.push(action);
      if (action === 'init') return {};
      if (action === 'home') return home;
      assert.equal(body.tid, '0');
      if (calls.length === 3) throw Error('timeout of 15000ms exceeded');
      return {list};
    }
  });
  assert.equal(retries,1);
  assert.deepEqual(calls,['init','home','category','category']);
  assert.deepEqual(page.category.list,list);
  const ctl = new AbortController();
  await assert.rejects(firstPage(current,source,{signal:ctl.signal,request:async(_,action)=>{
    assert.equal(action,'init');ctl.abort();
  }}), {name:'AbortError'});
});

test('健康检测不把本地旧数据、空页和拒绝访问当作成功，保留失败分类', async () => {
  const { probeSite } = await requests;
  const site = {...cms('a'),_engine:'cms'};
  await assert.rejects(probeSite(site,source,{request:async()=>({list,_gatewayStale:true})}),/缓存/);
  await assert.rejects(probeSite(site,source,{request:async()=>({list:[]})}),{code:'EMPTY_LIST'});
  await assert.rejects(probeSite(site,source,{request:async(_,a)=>a==='home'?home:{error:'拒绝访问'}}),
    e=>e.message==='拒绝访问' && e.home===home);
});

test('先试同订阅再试其他订阅，跳过无内容、重复地址，使用网关去重后的 key', async () => {
  const { findVerifiedSite } = await lookup;
  const other = 'https://sub.example/b';
  const tried = [];
  const ready = cms('ready_2',other);
  const found = await findVerifiedSite(current,[{url:source},{url:other}],{sourceUrl:source,sites:[current,cms('empty')]},{
    fetchJson:async url=>{
      assert.match(url,/^\/api\/ext\/config\?/);
      return {config:{sites:[cms('empty',other),cms('broken',other),ready]}};
    },
    probe:async(site,url)=>{
      assert.equal(site._extSrc,url);
      tried.push(site.key);
      if (site.key==='empty') return {list:[]};
      if (site.key==='broken') throw Error('连接失败');
      return {home:{list},list};
    }
  });
  assert.deepEqual(tried,['empty','broken','ready_2']);
  assert.equal(found.site,ready);
  assert.equal(found.url,other);
});

test('慢订阅不会堵住可用候选，切站时取消查找和过期结果', async () => {
  const { findVerifiedSite } = await lookup;
  const slow = 'https://sub.example/slow', fast = 'https://sub.example/fast';
  const candidate = cms('film',fast);
  const active = {sourceUrl:source,sites:[]};
  const found = await findVerifiedSite(current,[{url:slow},{url:fast}],active,{
    fetchJson:(url,body,ms,signal)=>url.endsWith('slow')
      ? new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))
      : Promise.resolve({config:{sites:[candidate]}}),
    probe:async()=>({list})
  });
  assert.equal(found.site,candidate);
  const controller = new AbortController();
  await assert.rejects(findVerifiedSite(current,[],{sourceUrl:source,sites:[cms('film')]},{
    signal:controller.signal,probe:async()=>{controller.abort();return {list};}
  }),{name:'AbortError'});
});
