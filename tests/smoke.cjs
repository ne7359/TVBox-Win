'use strict';
const {app,BrowserWindow,ipcMain,session}=require('electron');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),http=require('http');
const {once}=require('events');
const {setTimeout:delay}=require('timers/promises');
const root=process.env.TVBOX_TEST_DIR;
if (!root || !fs.statSync(root).isDirectory()) throw Error('需要隔离测试目录');
app.setPath('userData',root);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const project=process.env.TVBOX_TEST_ARCHIVE || path.resolve(__dirname,'..');
const local=name=>require(path.join(project,'main',name));
const errors=[];
const events = [];
const phases = {};
let inPlayer = false;
const sites=['a','b'].map(key=>({key,name:key,api:'/spider/'+key}));
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port;};
const stub=http.createServer(async(req,res)=>{
  // 真实后端会先读完 POST，不能直接应答并掩盖正文丢失。
  const body = [];
  for await (const chunk of req) body.push(chunk);
  const url=req.url.split('?')[0];
  let out={};
  if (url==='/config') out={sites};
  if (url==='/health') out={ok:true};
  if (url.endsWith('/home')) out={list:[{vod_id:'1',vod_name:'Demo',vod_pic:'/assets/icon-192.png'},{vod_id:'2',vod_name:'Other',vod_pic:'/assets/icon-256.png'}]};
  if (url.endsWith('/search')) {
    if (url.includes('/b/')) await delay(750);
    out={list:url.includes('/b/')?[{vod_name:'A',vod_id:'A2'}]:[{vod_name:'A',vod_id:'A1'},{vod_name:'B',vod_id:'B1'}]};
  }
  if (url === '/website/api/status' && inPlayer) {
    phases.statusAt = Date.now();
    await delay(120);
    phases.statusDone = Date.now();
    out = { data: { providers: { baidu: { login: true } } } };
  }
  if (url.endsWith('/detail')) {
    assert(JSON.parse(Buffer.concat(body).toString()).id);
    phases.detailAt = Date.now();
    await delay(250);
    phases.detailDone = Date.now();
    out = { list: [{ vod_id: 'v', vod_name: 'Demo', vod_play_from: 'other$$$百度原画', vod_play_url: '第2集$ep4#第1集$ep3$$$01$ep1#02$ep2' }] };
  }
  if (url.endsWith('/play')) {
    await delay(80);
    if (phases.rejectLogin && ++phases.calls === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Cookie 已失效，请重新登录' }));
    }
    out = {
      url: 'http://127.0.0.1:' + stub.address().port + '/spider/a/proxy/baidu/' + (phases.movie ? 'sample.mp4' : 'sound.wav'),
      subs: [{ name: '本机字幕', url: '/api/demo.srt' }]
    };
  }
  if (url === '/demo.srt') {
    return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('1\n00:00:00,050 --> 00:00:03,000\nLocal subtitle\n');
  }
  if (url === '/spider/a/proxy/baidu/sound.wav' || url === '/spider/a/proxy/baidu/sample.mp4') {
    const b = phases.movie || waveFixture();
    const m=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
    const start=Number(m?.[1]||0),end=Math.min(b.length-1,Number(m?.[2]||b.length-1));
    if (start > end) return res.writeHead(416).end();
    res.writeHead(m ? 206 : 200, { 'Content-Type': phases.movie ? 'video/mp4' : 'audio/wav', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + b.length } : {}) });
    res.end(b.subarray(start,end+1));return;
  }
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(out));
});
function waveFixture() {
    const b = Buffer.alloc(44 + 16000 * 180);
    b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28);
    b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(b.length - 44, 40);
    return b;
}
function windowForTest(offscreen = false) {
  const win = new BrowserWindow({ show: false, width: 1360, height: 850, webPreferences: { offscreen, preload: path.join(project, 'main', 'preload.js'), sandbox: true, backgroundThrottling: false } });
  win.webContents.on('console-message', (e,...args)=>{
    const msg=e.message||args[1]||'';
    if((e.level==='error'||args[0]===3)&&/Uncaught|SyntaxError|ReferenceError|TypeError|Failed to load module|preload script/i.test(msg)) {
      errors.push(msg);console.error(msg,e.lineNumber,e.sourceId);
    }
  });
  return win;
}
const run=(win,code)=>win.webContents.executeJavaScript(code,true);
async function until(win,code) {
  for(let i=0;i<80;i++) { if(await run(win,code)) return;await delay(100); }
  console.error(await run(win,"document.body.innerText.slice(-400)"));
  throw Error('页面未达到预期状态 '+code);
}
const timer=setTimeout(()=>app.exit(1),35000);
app.whenReady().then(async()=>{
  const preferred=await listen(stub);
  process.env.TVBOX_WIN_BACKEND_PORT=String(preferred);
  process.env.TVBOX_WIN_PORT=String(preferred);
  process.env.TVBOX_PRELOAD_AUTOSTART='0';
  const gateway=local('server');
  const port=await gateway.startServer({dataRoot:root});
  assert.notEqual(port,preferred);
  const base='http://127.0.0.1:'+port;
  session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']},(d,cb)=>cb({cancel:!d.url.startsWith(base+'/')}));
  const profile=local('profile').profile(root);
  ipcMain.on('app:profile',(e,r)=>{
    try {assert.equal(e.senderFrame,e.sender.mainFrame); e.returnValue=profile(r);}
    catch(err){console.error(err.message);e.returnValue={error:err.message};}
  });
  for (const name of ['info', 'cache', 'set-titlebar-theme', 'read-log', 'player-count']) ipcMain.handle('app:' + name, () => ({ version: 'test' }));
  ipcMain.handle('app:log-diagnostic', (_event, entry) => {
    events.push(local('diagnostics').playbackLog(entry, 'test'));
    return true;
  });
  local('updater').init();
  local('downloads').initDownloads({session:session.defaultSession,ipcMain,root,baseURL:()=>base,downloadsDir:root});
  // 使用相同入口检查工作区和解包后的 lib 路径。Worker 只执行测试内联函数。
  const engine=require(path.join(project,'lib','ext-source-engine'));
  const corpus=await engine._internal.getSource('drpy-corpus://');
  assert(corpus.sites.length>0);
  const {drpyEngineCall,killStateWorkers}=require(path.join(project,'lib','sources','drpy'));
  const mock={drpyWorkers:new Map(),baseUrl:base};
  try {
    const site={key:'local-test',_drpy:{kind:'inline',code:'function home(){return {list:[{vod_name:"sample"}]}}'}};
    assert.equal((await drpyEngineCall(mock,site,'home',{})).list[0].vod_name,'sample');
  } finally { killStateWorkers(mock); }
  console.log('PASS source library / Worker module path');
  const main=windowForTest();
  const appearance='tvboxw_appearance';
  profile({op:'put',key:appearance,revision:0,value:{
    skin:'classic',cardW:234,view:'list',presets:{classic:{gap:12},ocean:{gap:15}}
  }});
  await main.loadURL(base+'/');
  const migrated=profile({op:'get',key:appearance}).value;
  assert.equal(migrated.skin,'cinema');
  assert.equal(migrated.view,'poster');
  assert.deepEqual(Object.keys(migrated.presets),['ocean']);
  assert.equal(migrated.presets.ocean.gap,15);
  await run(main,`localStorage.setItem("tvbox_user_sources",JSON.stringify([{name:"Node",url:"builtin://node"}]));localStorage.setItem('tvbox_active_source_idx','0')`);
  await main.loadURL(base+'/?boot=1');
  await until(main,"document.querySelector('#homeGridHost .vcard .vname')?.textContent==='Demo'");
  let opened;
  main.webContents.setWindowOpenHandler(({url})=>{opened=url;return {action:'deny'};});
  await run(main,"document.querySelector('#homeGridHost .vcard').click()");
  assert(opened?.startsWith(base+'/player.html?'));
  const {readPayload}=await import('../renderer/js/player-context.js');
  assert.equal(readPayload(new URL(opened).hash).vodId,'1');
  assert.equal(await run(main,"Object.keys(localStorage).filter(k=>k.startsWith('tvbox_popup_payload_')).length"),0);
  await run(main,`var q=document.querySelector('#searchInput');q.value='test';q.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));`);
  await until(main,"document.querySelectorAll('#searchGridHost .vcard').length===2 && document.querySelector('#searchHead').textContent.includes('共 2 部')");
  await delay(500);
  assert.deepEqual(await run(main,"[...document.querySelectorAll('#searchGridHost .vname')].map(x=>x.textContent)"),['A','B']);
  await run(main,"document.querySelector('#searchGridHost .vcard').click()");
  assert.equal(await run(main,"document.querySelectorAll('dialog .source-choice').length"),2);
  console.log('PASS home / grouped search / late replies / source selection');
  const settings=windowForTest();
  await settings.loadURL(base+'/settings#tab=app');
  await until(settings,"!!document.querySelector('#opt-seekStep')");
  await run(settings,`var box=document.querySelector('#opt-seekStep');box.value='15';box.dispatchEvent(new Event('change'))`);
  assert.equal(profile({op:'get',key:'tvboxw_settings'}).value.seekStep,15);
  assert.equal(await run(settings,"document.querySelector('#autoUpdateRow').classList.contains('hidden')"),true);
  await run(settings,"document.querySelector('#appSrcName').value='临时站点';document.querySelector('#appSrcUrl').value='drpy-corpus://';document.querySelector('#btnAppSrcAdd').click()");
  await until(main,"document.querySelector('#sourceMenu').textContent.includes('临时站点')");
  await run(settings,"window.confirm=()=>true;document.querySelectorAll('#srcListHost .danger')[1].click()");
  await until(main,"!document.querySelector('#sourceMenu').textContent.includes('临时站点')");
  assert.equal(profile({op:'get',key:'tvbox_user_sources'}).value.length,1);
  console.log('PASS playback context / source synchronization');
  const player=windowForTest();
  inPlayer = true;
  const payload = { mode: 'detail', openedAt: Date.now(), vodId: 'v', siteKey: 'a', siteName: '网盘测试', sourceId: 'builtin', vod: { vod_name: 'Demo' }, playUrl: '/api/spider/a/play', detailUrl: '/api/spider/a/detail' };
  await player.loadURL(base+'/player.html#k=test&p='+encodeURIComponent(Buffer.from(JSON.stringify(payload)).toString('base64')));
  await until(player,"document.querySelector('video').readyState>=3 && document.querySelector('video').currentTime>0");
  const ready = events.find(e => e.event === 'play_ok');
  assert(ready?.pan);
  assert(ready.detailMs >= 230 && ready.resolveMs >= 60 && ready.mediaMs >= 0);
  assert(ready.readyMs >= ready.durationMs + 200);
  assert(phases.statusAt < phases.detailDone && phases.detailAt < phases.statusDone);
  assert.equal(ready.lineIndex, 0);
  console.log('PASS parallel detail + account status / pan stream / timing', JSON.stringify(ready));
  await run(player,"document.querySelector('#btnInfo').click();document.querySelector('.sm-fav').click()");
  await until(player,"document.querySelectorAll('.info-rows strong').length>5");
  assert.equal(profile({op:'get',key:'tvboxw_favorites'}).value[0].vodId,'v');
  await run(player,"document.querySelector('#btnNext').click()");
  await until(player,"document.querySelector('video').readyState>=3 && document.querySelector('video').currentTime>0.3");
  await delay(450);
  const history=profile({op:'get',key:'tvbox_play_history'}).value;
  assert(events.some(e => e.event === 'play_end' && e.kind === 'change_episode' && e.epIndex === 0));
  assert.equal(history[0].epId,'ep2');
  assert.equal(history[0].episodes[0].epId,'ep1');
  await run(player, "document.querySelector('video').currentTime=35");
  await until(player, "!document.querySelector('video').seeking && document.querySelector('video').currentTime>=35");
  await run(player, "document.querySelectorAll('.line-chips button')[1].click()");
  await until(player, "document.querySelector('video').readyState>=3 && document.querySelector('video').currentTime>=35");
  const switched = profile({ op: 'get', key: 'tvbox_play_history' }).value[0];
  assert.equal(switched.epId, 'ep4');
  assert.equal(switched.epIndex, 0);
  assert(switched.currentTime >= 35);
  assert(events.some(e => e.event === 'play_end' && e.kind === 'change_line' && e.seeks >= 1));
  await run(player, "document.querySelectorAll('.line-chips button')[0].click()");
  await until(player, "document.querySelector('video').readyState>=3 && document.querySelector('video').currentTime>=35");
  assert.equal(profile({ op: 'get', key: 'tvbox_play_history' }).value[0].epId, 'ep2');
  assert(events.some(e => e.event === 'play_ok' && e.epIndex === 1 && e.cacheHit));
  console.log('PASS seek / reordered episode matching / line switch / cached resume');
  await run(player,"document.querySelector('video').dispatchEvent(new Event('ended'))");
  assert.equal(await run(player,"document.querySelector('#endedOverlay').classList.contains('hidden')"),false);
  await run(main,"document.querySelector('dialog[open]').close();document.querySelector('#navHome').click()");
  const choose=skin=>run(main,`document.querySelector('#btnAppearance').click();document.querySelector('[data-style="${skin}"]').click();document.querySelector('#btnApDone').click()`);
  main.setContentSize(980,650);
  await until(main,"document.querySelector('#spotlight h1')?.textContent==='Demo'");
  await run(main,"document.querySelector('.focus-arrow:last-child').click()");
  assert.equal(await run(main,"document.querySelector('#spotlight h1').textContent"),'Other');
  await run(main,"document.querySelector('#btnAppearance').click();document.querySelector('#apGap').value=22;document.querySelector('#apGap').dispatchEvent(new Event('input'));document.querySelector('#btnApDone').click()");
  assert.deepEqual(await run(main,"[...document.querySelectorAll('#apStyles button')].map(b=>b.dataset.style)"),['cinema','journal','ocean']);
  assert.equal(await run(main,"document.querySelector('#apStyles [aria-pressed=true]').dataset.style"),'cinema');
  for(const skin of ['journal','ocean','cinema']) {
    await choose(skin);
    await until(settings,"document.body.dataset.skin==='"+skin+"'");
    await until(player,"document.body.dataset.skin==='"+skin+"'");
    assert.equal(await run(main,"document.body.dataset.skin"),skin);
    await run(main,"document.body.classList.remove('nav-hidden')");   // 左侧栏默认隐藏，先滑出再测可达性
    await until(main,`(()=>{const n=document.querySelector('#navHome'),r=n.getBoundingClientRect();
      return r.x>=0 && n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()`);
    const view=await run(main,`(()=>{
      const bar=document.querySelector('.topbar'), nav=document.querySelector('#navHome'), rect=nav.getBoundingClientRect();
      return [bar.scrollWidth<=bar.clientWidth,nav.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)),
        document.querySelector('#spotlight').offsetHeight>0, getComputedStyle(document.documentElement).getPropertyValue('--card-gap')];
    })()`);
    assert.equal(view[1],true,'navigation unreachable in '+skin);
    assert.equal(view[2],['cinema','journal'].includes(skin));
    assert.equal(view[0],true,'toolbar overflow in '+skin);
    if(skin==='cinema') assert.equal(view[3],'22px');
    if(skin==='journal') assert.equal(view[3],'20px');
    if(skin==='ocean') assert.equal(view[3],'15px');
  }
  await run(main,"document.querySelector('#btnAppearance').click();document.querySelector('#apView [data-v=list]').click();document.querySelector('#btnApDone').click()");
  assert.equal(await run(main,"document.querySelector('#spotlight').offsetHeight"),0);
  await choose('journal');
  await main.loadURL(base+'/?restored=1');
  await until(main,"document.body.dataset.skin==='journal' && document.querySelector('.focus-index button')");
  assert.equal(await run(main,"document.body.classList.contains('ap-bg-light')"),true);
  console.log('PASS cinema migration / three styles / small window nav / cover selection / live sync / isolated preferences / persistence');
  phases.rejectLogin = true;
  phases.calls = 0;
  const retryPayload = { ...payload, vodId: 'retry', openedAt: Date.now() };
  await player.loadURL(base + '/player.html?v=retry#p=' + encodeURIComponent(Buffer.from(JSON.stringify(retryPayload)).toString('base64')));
  await until(player, "document.querySelector('video').readyState>=3 && document.querySelector('video').currentTime>0");
  const recovered = events.findLast(e => e.event === 'play_ok');
  assert.equal(recovered.attempt, 2);
  assert.equal(phases.calls, 2);
  assert.equal(recovered.lineIndex, 1);
  assert.equal(recovered.epIndex, 1);
  assert(events.some(e => e.session === recovered.session && e.reason === 'login' && e.stage === 'resolve'));
  const closed = once(player, 'closed');
  player.close();
  await closed;
  await delay(100);
  assert(events.some(e => e.session === recovered.session && e.event === 'play_end' && e.kind === 'close'));
  console.log('PASS login failure skips retry / same episode fallback / window close diagnostics');
  if (process.env.TVBOX_TEST_MEDIA) {
    phases.movie = fs.readFileSync(process.env.TVBOX_TEST_MEDIA);
    const movie = windowForTest(true);
    const args = { ...payload, vodId: 'movie', openedAt: Date.now() };
    await movie.loadURL(base + '/player.html?v=movie#p=' + encodeURIComponent(Buffer.from(JSON.stringify(args)).toString('base64')));
    await until(movie, "document.querySelector('video').videoWidth===360 && document.querySelector('video').currentTime>0.25");
    const active = events.findLast(e => e.event === 'play_ok');
    assert(active.pan && active.session !== recovered.session);
    const frame = events.find(e => e.session === active.session && e.event === 'first_frame');
    assert(frame?.frameMs >= active.readyMs);
    await run(movie, "document.querySelector('video').pause()");
    await delay(400);
    await run(movie, "document.querySelector('video').currentTime=2.6");
    await until(movie, "!document.querySelector('video').seeking");
    await run(movie, "document.querySelector('video').play()");
    await until(movie, "document.querySelector('video').currentTime>2.85");
    const closing = once(movie, 'closed');
    movie.close();
    await closing;
    await delay(100);
    const stopped = events.find(e => e.session === active.session && e.event === 'play_end');
    assert(stopped?.kind === 'close' && stopped.seeks >= 1 && stopped.frames > 3);
    console.log('PASS H.264 playback / first frame / pause / seek / close', {
      readyMs: active.readyMs, firstFrameMs: frame.frameMs, seeks: stopped.seeks, frames: stopped.frames, dropped: stopped.dropped
    });
  }
  assert.deepEqual(errors,[]);
  console.log('PASS settings / playback / stats / favorites / next episode / stop at last episode');
  for (const win of [settings, main]) win.destroy();
  gateway.stopServer();stub.close();
  clearTimeout(timer);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
