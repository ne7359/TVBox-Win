'use strict';
// 仅显式运行的 Electron 集成测试。通过环境变量选择用户指定的订阅、站点、影片。
// 使用实际的播放器与网关，测试目录、进度及账号与日常使用隔离，报告只记耗时和计数。
const {app, BrowserWindow, protocol, ipcMain, session} = require('electron');
const {readFileSync, writeFileSync, mkdtempSync} = require('node:fs');
const {join, resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {setTimeout:wait} = require('node:timers/promises');
const project = process.env.TVBOX_TEST_ARCHIVE || resolve(__dirname, '..');
const local = file => require(join(project, file));
const root = mkdtempSync(join(tmpdir(),'tvbox-play-bench-'));
const {BENCH_SOURCES, BENCH_SOURCE, BENCH_SITE, BENCH_TITLE, BENCH_ID, BENCH_OUTPUT} = process.env;
if (![BENCH_SOURCES, BENCH_SOURCE, BENCH_SITE, BENCH_TITLE, BENCH_ID, BENCH_OUTPUT].every(Boolean)) {
  throw Error('需要指定测试片源、站点、影片与输出文件');
}
const target = Number(process.env.BENCH_SEEK || 1035);
const period = Number(process.env.BENCH_PERIOD || 20);
const src = JSON.parse(readFileSync(BENCH_SOURCES,'utf8')).find(s => s.name===BENCH_SOURCE);
const gateway = local('main/server');
const internal = local('main/protocol');
const engine = local('lib/ext-source-engine');
const bridge = local('main/backend-bridge');
const results = {title:BENCH_TITLE,site:BENCH_SITE,period,target,events:[],requests:[],samples:[],network:[]};
app.setPath('userData',root);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.on('window-all-closed',()=>{});
internal.register(protocol);
let start, win;
const elapsed = () => Date.now()-start;
const run = code => win.webContents.executeJavaScript(code,true);
const save = () => writeFileSync(BENCH_OUTPUT, JSON.stringify(results,null,2)+'\n');
function end(code) {
  save();
  bridge.stop();
  gateway.stopServer();
  app.exit(code);
}
setTimeout(()=>end(2),195000);
async function test() {
  const profile = local('main/profile').profile(root);
  profile({op:'put',key:'tvboxw_settings',revision:0,value:{muted:true,volume:0,playerEngine:'browser',playerControls:{mode:'always'}}});
  ipcMain.on('app:profile',(e,r)=>{e.returnValue=profile(r);});
  ipcMain.handle('app:set-titlebar-theme',()=>{});
  ipcMain.handle('app:log-diagnostic',(_,entry)=>{
    if (!['online_sub_miss','tracks'].includes(entry.event)) {
      const d=local('main/diagnostics').playbackLog(entry,'bench');
      delete d.session;
      results.events.push(d);
      if (['first_frame','slow_seek','play_end','play_fail'].includes(d.event)) console.log(d.event,JSON.stringify(d));
    }
    return true;
  });
  bridge.init({dataRoot:root});
  await gateway.startServer({dataRoot:root});
  bridge.start();
  // 聚合订阅的子配置加载与计时无关。可固定已经核实的同一 CMS，仍由真实站点提供全部数据。
  if (process.env.BENCH_CMS) {
    const api = new URL(process.env.BENCH_CMS);
    if (api.protocol !== 'https:' || api.username || api.password || api.search) throw Error('需要公开的 CMS 地址');
    src.url='tvbox-local://bench';
    results.fixedSource=true;
    engine.init({readLocalConfig:()=>({sites:[{key:BENCH_SITE,name:BENCH_SITE,type:1,api:api.href}]})});
  }
  const state=await engine._internal.getSource(src.url);
  const site=state.byKey.get(BENCH_SITE);
  if (!site || site._engine!=='cms') throw Error('测试需要指定订阅中的 CMS 站点');
  const base='/api/ext/spider/'+encodeURIComponent(site.key)+'/';
  const endpoint=action=>base+action+'?src='+encodeURIComponent(src.url);
  if (process.env.BENCH_HOME === '1') {
    const home=await engine.dispatchExtSpider(src.url,site.key,'home',{});
    results.onHome=!!home.list?.some(x=>String(x.vod_id)===BENCH_ID && x.vod_name===BENCH_TITLE);
  }
  const transport=local('lib/transport');
  const originRequest=transport.request;
  // 不记录目标地址、请求头、媒体内容或任何账户信息。
  transport.request=function(url,options,respond) {
    if (!start || transport.socketPath(url)) return originRequest(url,options,respond);
    const row={at:elapsed(),bound:!!options.localAddress};
    results.network.push(row);
    const req=originRequest(url,options,res=>{
      Object.assign(row,{ttfb:elapsed()-row.at,reuse:req.reusedSocket,status:res.statusCode,
        size:Number(res.headers['content-length']||0),ranges:res.headers['accept-ranges']==='bytes',
        format:(res.headers['content-type']||'').split(';')[0].slice(0,40)});
      res.once('end',()=>{row.ms=elapsed()-row.at;});
      respond(res);
    });
    req.once('error',()=>{row.errorMs=elapsed()-row.at;});
    return req;
  };
  const ses=session.defaultSession;
  const seen = new Map();
  ses.protocol.handle('tvbox', async req=>{
    const u=new URL(req.url);
    const kind = u.searchParams.get('hls') || (u.pathname.startsWith(base) && u.pathname.split('/').pop());
    if (!kind) return internal.handle(req);
    const item={kind,at:elapsed()};
    if(kind==='asset'){
      if(!seen.has(req.url)) seen.set(req.url,seen.size);
      item.asset=seen.get(req.url);
    }
    results.requests.push(item);
    req.signal.addEventListener('abort',()=>{item.cancelled=elapsed();},{once:true});
    const response=await internal.handle(req);
    item.headers=elapsed();
    item.status=response.status;
    return response;
  });
  // 仅被动统计请求耗时，不替换分片、清单或任何上游响应。
  const inFlight=new Map();
  ses.webRequest.onBeforeRequest((d,cb)=>{
    if(d.url.startsWith(internal.ORIGIN+'/api/stream?'))inFlight.set(d.id,{at:elapsed(),url:d.url});
    cb({});
  });
  ses.webRequest.onCompleted(d=>{
    const req=inFlight.get(d.id);
    if(!req)return;
    inFlight.delete(d.id);
    const i=results.requests.findLast(x=>x.kind==='asset' && x.asset===seen.get(req.url) && x.end===undefined);
    if(i)i.end=elapsed();
  });
  win=new BrowserWindow({show:false,width:1280,height:780,webPreferences:{
    offscreen:true,preload:join(project,'main/preload.js'),sandbox:true,backgroundThrottling:false
  }});
  const payload={mode:'detail',siteKey:site.key,siteName:site.name,vodId:BENCH_ID,isCms:true,
    vod:{vod_id:BENCH_ID,vod_name:BENCH_TITLE},detailUrl:endpoint('detail'),playUrl:endpoint('play')};
  if (process.env.BENCH_LEGACY === '1') payload.initUrl=endpoint('init');
  payload.openedAt=start=Date.now();
  await win.loadURL(internal.ORIGIN+'/player.html#p='+encodeURIComponent(Buffer.from(JSON.stringify(payload)).toString('base64')));
  await run(`window.qa={events:[],last:0};for(const event of ['waiting','playing','seeking','seeked'])video.addEventListener(event,()=>qa.events.push([event,Date.now(),video.currentTime]));
    function nextFrame(_,info){qa.last=info.mediaTime;video.requestVideoFrameCallback(nextFrame)}
    video.requestVideoFrameCallback(nextFrame);true`);
  const sample = async () => {
    const row=await run(`(()=>{let b=0;for(let i=0;i<video.buffered.length;i++)if(video.buffered.start(i)<=video.currentTime+.05&&video.buffered.end(i)>video.currentTime)b=video.buffered.end(i)-video.currentTime;
    return {at:Date.now()-${start},t:+video.currentTime.toFixed(3),frame:+qa.last.toFixed(3),frames:video.getVideoPlaybackQuality().totalVideoFrames,buffer:+b.toFixed(2),ready:video.readyState,seeking:video.seeking,paused:video.paused,error:!fatalBox.classList.contains('hidden')}})()`);
    results.samples.push(row);
    if(row.error)throw Error('正片加载失败');
    return row;
  };
  const until=async (fn,max)=>{
    const end=Date.now()+max;
    while(Date.now()<end){const r=await sample();if(fn(r))return r; await wait(125);}
    throw Error('超过测试等待时间');
  };
  const first=await until(r=>r.frames>0 && r.frame>0 && !r.seeking,75000);
  results.first=first;
  results.line=await run("document.querySelector('.line-chips .active')?.textContent || ''");
  const observe=async(name,initial)=>{
    const last=await until(r=>r.at-initial.at>=period*1000,period*1000+2500);
    results[name]={wall:last.at-initial.at,advanced:+(last.t-initial.t).toFixed(3),frames:last.frames-initial.frames,buffer:last.buffer};
    console.log(name,JSON.stringify(results[name]));
    save();
  };
  await observe('opening',first);
  results.jumpAt=elapsed();
  await run('video.currentTime='+target);
  const landed=await until(r=>!r.seeking && r.frame>=target-.2 && r.frame<target+3,45000);
  results.seek=landed.at-results.jumpAt;
  console.log('new frame near target (ms)',results.seek);
  await observe('afterSeek',landed);
  results.mediaEvents=(await run('qa.events')).map(([ev,t,at])=>[ev,t-start,Number(at.toFixed(3))]);
  await win.loadURL('about:blank');
  await wait(200);
  win.destroy();
}
app.whenReady().then(test).then(()=>end(0),err=>{
  console.error('Benchmark failed',String(err.message).replace(/https?:\/\/\S+/g,'[URL]').slice(0,120));
  end(1);
});
