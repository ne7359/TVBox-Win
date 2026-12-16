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
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const project=process.env.TVBOX_TEST_ARCHIVE || path.resolve(__dirname,'..');
const local=name=>require(path.join(project,'main',name));
const internal=local('protocol');
internal.register(require('electron').protocol);
const errors=[];
const events = [];
const phases = { initCount: 0, resolves: 0, searches: 0, translations: 0 };
let inPlayer = false;
const sites=['a','b'].map(key=>({key,name:key,api:'/spider/'+key}));
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port;};
const transport=require(path.join(project,'lib/transport'));
const engineStub=http.createServer((req,res)=>stub.emit('request',req,res));
const stub=http.createServer(async(req,res)=>{
  // 真实后端会先读完 POST，不能直接应答并掩盖正文丢失。
  const body = [];
  for await (const chunk of req) body.push(chunk);
  const url=req.url.split('?')[0];
  let out={};
  if (url === '/test-pgs-tracks') {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      container: 'mkv', audioTracks: [{ codec: 'AAC' }],
      subtitleTracks: [{ trackId: 7, name: '中文', lang: 'zh', codec: 'PGS', isText: false }]
    }));
  }
  if (url === '/index.php') {
    phases.searches++;
    return res.end(['Another.S01E04', 'Demo.S01E04', 'Demo.S01E05', 'Demo.S01E06', 'Demo.S01E07']
      .map(item => '<a href="subs/' + item + '.html">Subtitle</a>').join(''));
  }
  if (url.startsWith('/subs/') && url.endsWith('.html')) {
    const lang = /E0[47]/.test(url) ? 'en' : 'zh-CN';
    return res.end('<a href="' + url.replace('.html', '-' + lang + '.srt') + '">SRT</a>');
  }
  if (url.startsWith('/subs/')) {
    const end = url.includes('E05') ? '01:24:39,437' : '00:02:55,000';
    const text = url.endsWith('en.srt') ? 'Hello' : '匹配的中文';
    return res.end('1\n00:00:00,000 --> ' + end + '\n' + text + '\n');
  }
  if (url === '/translate') {
    phases.translations++;
    return res.end(JSON.stringify([[['手动翻译']]]));
  }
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
    const { id } = JSON.parse(Buffer.concat(body).toString());
    assert(id);
    phases.detailAt = Date.now();
    await delay(250);
    phases.detailDone = Date.now();
    out = { list: [{ vod_id: 'v', vod_name: 'Demo', vod_play_from: 'other$$$百度原画', vod_play_url: '第2集$ep4#第1集$ep3$$$01$ep1#02$ep2' }] };
    if (id === 'unavailable') out = { error: '该分享中没有可播放的视频，请选择其他资源', shareUrl: 'https://example.test/invalid' };
    if (phases.subtitleCase) {
      out.list[0].vod_play_from = '百度原画';
      out.list[0].vod_play_url = [4, 5, 6, 7].map(i => '[558.6MB]0' + i + ' 4K.mp4【合集/1-100】$episode' + i).join('#');
    }
  }
  if (url.endsWith('/init')) phases.initCount++;
  if (url.endsWith('/play')) {
    phases.resolves++;
    await delay(80);
    if (phases.rejectLogin && ++phases.calls === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Cookie 已失效，请重新登录' }));
    }
    out = {
      url: transport.ENGINE + '/spider/a/proxy/baidu/' + (phases.mkv ? 'show.mkv' : phases.movie ? 'sample.mp4' : 'sound.wav'),
      subs: phases.subtitleCase ? [] : [{ name: '本机字幕', url: '/api/demo.srt' }]
    };
  }
  if (url === '/demo.srt') {
    return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('1\n00:00:00,050 --> 00:00:03,000\n本地中文字幕\n');
  }
  if (url === '/spider/a/proxy/baidu/show.mkv' || url === '/spider/a/proxy/baidu/sound.wav' || url === '/spider/a/proxy/baidu/sample.mp4') {
    const b = phases.movie || waveFixture();
    const m=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
    const start=Number(m?.[1]||0),end=Math.min(b.length-1,Number(m?.[2]||b.length-1));
    if (start > end) return res.writeHead(416).end();
    if (phases.mkv) phases.ranges.push([start, end]);
    res.writeHead(m ? 206 : 200, { 'Content-Type': phases.mkv ? 'video/x-matroska' : phases.movie ? 'video/mp4' : 'audio/wav', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + b.length } : {}) });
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
  engineStub.listen(transport.socketPath(transport.ENGINE));
  await once(engineStub,'listening');
  process.env.TVBOX_PRELOAD_AUTOSTART='0';
  process.env.SUBTITLECAT_BASE = 'http://127.0.0.1:' + preferred;
  process.env.GTX_BASE = process.env.SUBTITLECAT_BASE + '/translate';
  const gateway=local('server');
  await gateway.startServer({dataRoot:root});
  assert.equal(gateway.BACKEND_URL,require('../lib/transport').ENGINE);
  const base=internal.ORIGIN;
  session.defaultSession.protocol.handle('tvbox', req => {
    if (phases.pgsCase && new URL(req.url).pathname === '/api/media_tracks') return internal.handle(new Request(base+'/api/test-pgs-tracks'));
    return internal.handle(req);
  });
  const retiredRequests = [];
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://*/*', 'http://*/*'] }, (d, cb) => {
    const pathname = new URL(d.url).pathname;
    if (/danmu|danmaku/i.test(pathname)) retiredRequests.push(pathname);
    if (phases.pgsCase && pathname === '/api/media_tracks') return cb({ redirectURL: base + '/api/test-pgs-tracks' });
    cb({ cancel: !d.url.startsWith(base + '/') });
  });
  local('mpv').init(ipcMain,root);
  const profile=local('profile').profile(root);
  ipcMain.on('app:profile',(e,r)=>{
    try {assert.equal(e.senderFrame,e.sender.mainFrame); e.returnValue=profile(r);}
    catch(err){console.error(err.message);e.returnValue={error:err.message};}
  });
  // 测试替身须覆盖 preload 暴露的全部 invoke 通道，缺一个就会以
  // "No handler registered" 的未捕获拒绝让最后的 errors 断言失败
  // （1.7.3 新增 app:titlebar-overlay-visible 时就漏了这里）。
  for (const name of ['info', 'cache', 'set-titlebar-theme', 'titlebar-overlay-visible', 'read-log', 'player-count',
    'open-external', 'open-settings', 'set-login-item', 'set-flag', 'set-decode-mode',
    'open-path', 'quit', 'focus-player', 'pin']) ipcMain.handle('app:' + name, () => ({ version: 'test' }));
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
  // 升级场景下遗留的开关不能再启动旧服务。
  profile({ op: 'put', key: 'tvboxw_settings', revision: 0, value: { danmuDefaultOn: true, playerEngine:'browser', muted:true } });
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
  const initBefore = phases.initCount;
  await run(main, `(() => {
    const real = Date.now;
    const card = document.querySelector('#homeGridHost .vcard');
    window.dispatchEvent(new Event('blur'));
    Date.now = () => real() + 7 * 3600e3;
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    Date.now = real;
    delete document.hidden;
    if (!card.isConnected) throw Error('唤醒清除了当前列表');
  })()`);
  for (let i = 0; phases.initCount === initBefore && i < 30; i++) await delay(30);
  assert.equal(phases.initCount, initBefore + 1);
  console.log('PASS wake after 7h without duplicate site init or lost browsing state');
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
  assert.equal(await run(settings,"document.querySelector('#opt-baiduSeek').value"),'fast');
  for(const [key,options] of [['videoDecoder',['auto','d3d11va','software']],
     ['mpvCacheMiB',[0,128,256,512]],['dragPrefetch',[true,false]]]) {
    for(const val of [...options,options[0]]){
      await run(settings,"(()=>{const v=document.querySelector('#opt-"+key+"');v.value='"+val+"';v.dispatchEvent(new Event('change'))})()");
      assert.equal(profile({op:'get',key:'tvboxw_settings'}).value[key],val);
    }
  }
  for (const mode of ['full','fast']) {
    await run(settings,"(()=>{const v=document.querySelector('#opt-baiduSeek');v.value='"+mode+"';v.dispatchEvent(new Event('change'))})()");
    assert.equal(profile({op:'get',key:'tvboxw_settings'}).value.baiduSeek,mode);
  }
  assert.equal(await run(settings, "document.querySelector('#swAutoDanmaku,#swDanmuOn') === null && !document.body.textContent.includes('弹幕')"), true);
  assert.equal(await run(settings,"document.querySelector('#opt-onlineChinese').value"), 'true');
  await run(settings,`var box=document.querySelector('#opt-seekStep');box.value='15';box.dispatchEvent(new Event('change'))`);
  assert.equal(profile({op:'get',key:'tvboxw_settings'}).value.seekStep,15);
  assert.equal(await run(settings,"document.querySelector('#autoUpdateRow').classList.contains('hidden')"),true);
  // 不启动系统浏览器或改写测试机剪贴板，检查实际发出的链接和复制内容。
  const repository = 'https://github.com/ne7359/TVBox-Win';
  const external = [];
  settings.webContents.setWindowOpenHandler(({ url }) => { external.push(url); return { action: 'deny' }; });
  settings.setContentSize(860, 580);
  await run(settings, "document.querySelector('[data-tab=about]').click()");
  await until(settings, "document.querySelector('#aboutVersion').textContent === 'vtest'");
  assert.deepEqual(await run(settings, `(() => {
    const repo = document.querySelector('#githubRepo');
    const main = document.querySelector('#sMain');
    return [repo.href, repo.textContent.trim(), document.querySelector('#tab-about').innerText.includes('https://'),
      document.querySelector('#alternateUpdate').open,
      main.scrollWidth <= main.clientWidth, main.scrollHeight <= main.clientHeight];
  })()`), [repository, '访问 GitHub', false, false, true, true]);
  const copied = await run(settings, `(async () => {
    let copy;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { copy = text; }
    } });
    try {
      document.querySelector('#githubRepo').click();
      document.querySelector('#githubReleases').click();
      document.querySelector('#copyGithub').click();
      await Promise.resolve();
      return copy;
    } finally { delete navigator.clipboard; }
  })()`);
  assert.equal(copied, repository);
  assert.deepEqual(external, [repository, repository + '/releases/latest']);
  settings.webContents.send('app:update-state', { status: 'downloading', version: '2.0.0', percent: 42, notes: '更新说明' });
  await until(settings, "document.querySelector('#updatePercent').textContent === '42%'");
  assert(await run(settings, "document.querySelector('#githubReleases').offsetWidth === 0 && document.querySelector('#btnAutoCheck').disabled"));
  settings.webContents.send('app:update-state', { status: 'downloaded', version: '2.0.0', notes: '更新说明' });
  await until(settings, "document.querySelector('#btnInstallUpdate').offsetWidth > 0");
  await run(settings, "document.querySelector('#alternateUpdate summary').click()");
  assert(await run(settings, "document.querySelector('#updateFeedUrl').offsetWidth > 0"));
  settings.webContents.send('app:update-state', { status: 'unsupported' });
  await run(settings, "document.querySelector('[data-tab=app]').click()");
  console.log('PASS compact About / version / GitHub links / copy / updater controls');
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
  assert.equal(await run(player, "document.querySelector('#danmuLayer,#btnDanmu,#btnDanmuMenu,#danmuMenu') === null"), true);
  await run(player, "window.dispatchEvent(new KeyboardEvent('keydown', {key:'t', bubbles:true}))");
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
  await run(main, "document.querySelector('#navHistory').click()");
  assert.equal(await run(main, "document.querySelectorAll('#historyHost .h-item').length"), 1);
  assert.equal(await run(main, "document.querySelector('#historyCount').textContent"), '共 1 部');
  assert.equal(await run(main, "document.querySelector('#historyBadge').textContent"), '1');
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
  const previousCalls = phases.resolves;
  const previousEvents = events.length;
  await run(player, "document.querySelector('video').pause()");
  await delay(150);
  await run(player, `(() => {
    const clock = Date.now;
    Date.now = () => clock() + 2 * 3600e3;
    document.querySelector('video').play().catch(() => {});
  })()`);
  for (let n = 0; n < 70 && !events.slice(previousEvents).some(e => e.event === 'play_ok'); n++) await delay(50);
  assert(events.slice(previousEvents).some(e => e.event === 'resume_refresh'));
  assert.equal(phases.resolves, previousCalls + 1);
  await until(player, "document.querySelector('video').currentTime>=35 && !document.querySelector('video').paused && !document.querySelector('video').seeking");
  assert.equal(profile({ op: 'get', key: 'tvbox_play_history' }).value[0].epId, 'ep2');
  console.log('PASS 2h paused / fresh playback URL / resumed at 35s');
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
    await until(main,`(()=>{const r=document.querySelector('#navHome').getBoundingClientRect();
      return r.x>=0 && r.width>0 && r.y>=0;})()`);
    const view=await run(main,`(()=>{
      const bar=document.querySelector('.topbar'), nav=document.querySelector('#navHome'), rect=nav.getBoundingClientRect();
      return [bar.scrollWidth<=bar.clientWidth,rect.x>=0&&rect.width>0,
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
  // 播放器用独立的临时存储模拟旧版记忆、片源错配、手动机翻和连续换集。
  phases.subtitleCase = true;
  const { subtitleKey } = await import('../renderer/js/player/playback-state.js');
  const subArgs = { ...payload, vodId: 'subtitles', openedAt: Date.now() };
  const oldKey = subtitleKey(subArgs, { name: '百度原画' }, { name: '[558.6MB]04 4K.mp4【合集/1-100】', id: 'episode4' });
  const oldVtt = 'WEBVTT\n\n00:00:00.000 --> 01:24:39.437\nBonjour';
  assert(profile({ op: 'put', key: oldKey, revision: 0, value: { name: '在线 · 中文（机翻）', vtt: oldVtt } }).ok);
  const win = windowForTest();
  const visible = "[...document.querySelector('video').textTracks].filter(t=>t.mode==='showing').flatMap(t=>[...(t.cues||[])].map(c=>c.text))";
  const subEvents = events.length;
  async function waitSubtitle(event, index) {
    for (let i = 0; i < 70; i++) {
      if (events.slice(subEvents).some(e => e.epIndex === index && e.event === event)) return;
      await delay(60);
    }
    console.error(events.slice(subEvents),phases,await run(win,'document.body.innerText.slice(-400)'));
    throw Error('未收到字幕事件 ' + event + ' ' + index);
  }
  await win.loadURL(base + '/player.html?v=subtitles#p=' + encodeURIComponent(Buffer.from(JSON.stringify(subArgs)).toString('base64')));
  await waitSubtitle('online_sub_miss', 0);
  assert.equal(phases.translations, 0);
  assert.deepEqual(await run(win, visible), []);
  await run(win, "document.querySelector('#btnSub').click();document.querySelector('#translateEpisode').click()");
  await waitSubtitle('online_sub_hit', 0);
  assert.deepEqual(await run(win, visible), ['手动翻译']);
  assert.equal(phases.translations, 1);
  assert.equal(profile({ op: 'get', key: oldKey }).value.vtt, oldVtt);
  await run(win, "document.querySelector('#btnNext').click()");
  await waitSubtitle('online_sub_miss', 1);
  assert.deepEqual(await run(win, visible), []);
  await run(win, "document.querySelector('#btnNext').click()");
  await waitSubtitle('online_sub_hit', 2);
  assert.deepEqual(await run(win, visible), ['匹配的中文']);
  await run(win, "document.querySelector('#btnNext').click()");
  await waitSubtitle('online_sub_miss', 3);
  assert.deepEqual(await run(win, visible), []);
  assert.equal(phases.translations, 1);
  assert.equal(profile({ op: 'get', key: oldKey }).value.vtt, oldVtt);
  win.destroy();
  phases.subtitleCase = false;
  console.log('PASS subtitles / ignore legacy mismatches / Chinese only / explicit one-episode translation / next episode');
  const failed = windowForTest(true);
  const resolvesBefore = phases.resolves;
  const missing = { ...payload, vodId: 'unavailable', openedAt: Date.now() };
  await failed.loadURL(base + '/player.html?v=missing#p=' + encodeURIComponent(Buffer.from(JSON.stringify(missing)).toString('base64')));
  await until(failed, "document.querySelector('#fatalBox').offsetWidth>0");
  assert(await run(failed, "document.querySelector('#fatalText').textContent.includes('没有可播放')"));
  assert(await run(failed, "document.querySelector('#btnShareCopy').offsetWidth>0"));
  assert.equal(phases.resolves, resolvesBefore);
  failed.destroy();
  console.log('PASS unavailable share / original link available / no playback request');
  phases.pgsCase = true;
  phases.rejectLogin = true;
  phases.calls = 0;
  const retryPayload = { ...payload, vodId: 'retry', openedAt: Date.now() };
  await player.loadURL(base + '/player.html?v=retry#p=' + encodeURIComponent(Buffer.from(JSON.stringify(retryPayload)).toString('base64')));
  await until(player, "document.querySelector('video').readyState>=3 && document.querySelector('video').currentTime>0");
  const recovered = events.findLast(e => e.event === 'play_ok');
  assert.equal(recovered.attempt, 2);
  assert(!Object.hasOwn(recovered, 'detailMs'));
  assert(recovered.readyMs >= 0 && Math.abs(recovered.readyMs - recovered.durationMs) < 100);
  assert.equal(phases.calls, 2);
  assert.equal(recovered.lineIndex, 1);
  assert.equal(recovered.epIndex, 1);
  assert(events.some(e => e.session === recovered.session && e.reason === 'login' && e.stage === 'resolve'));
  await until(player, "document.querySelector('#video + #pgsCanvas')?.style.display==='block'");
  assert.equal(await run(player, "getComputedStyle(document.querySelector('#pgsCanvas')).pointerEvents"), 'none');
  phases.pgsCase = false;
  console.log('PASS PGS canvas follows video directly and preserves controls');
  const closed = once(player, 'closed');
  player.close();
  await closed;
  await delay(100);
  assert(events.some(e => e.session === recovered.session && e.event === 'play_end' && e.kind === 'close'));
  console.log('PASS login failure skips retry / same episode fallback / window close diagnostics');
  if (process.env.TVBOX_TEST_NATIVE) {
    const settings = profile({op:'get',key:'tvboxw_settings'});
    const engine = playerEngine=>profile({op:'put',key:'tvboxw_settings',revision:profile({op:'get',key:'tvboxw_settings'}).revision,value:{...settings.value,playerEngine,muted:true}});
    engine('mpv');
    phases.movie=fs.readFileSync(process.env.TVBOX_TEST_NATIVE);
    const movie=windowForTest(true);
    const args={...payload,vodId:'native',openedAt:Date.now()};
    const start=events.length;
    try {
      await movie.loadURL(base + '/player.html?v=native#p=' + encodeURIComponent(Buffer.from(JSON.stringify(args)).toString('base64')));
      await until(movie,"document.querySelector('.mpv-output') && document.querySelector('video').currentTime>0.2 && document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames>1");
      await run(movie,"document.querySelector('video').pause();document.querySelector('video').currentTime=2.5");
      await until(movie,"!document.querySelector('video').seeking && document.querySelector('video').currentTime>=2.4");
      await run(movie,"document.querySelector('#btnInfo').click();document.querySelector('video').play()");
      await until(movie,"document.querySelector('#playInfo').innerText.includes('libmpv') && document.querySelector('video').currentTime>2.7");
      assert(events.slice(start).some(e=>e.event==='first_frame'));
      assert(!events.slice(start).some(e=>e.event==='mpv_error'));
      await until(movie,"document.querySelector('video').currentTime>3.8");
      const output=await run(movie,"(()=>{const v=document.querySelector('video'),c=document.querySelector('.mpv-output');return {w:c.width,h:c.height,frames:v.getVideoPlaybackQuality().totalVideoFrames,nonblack:c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((x,i)=>i%4!==3&&x>80)}})()");
      assert(output.nonblack && output.frames>5);
      await run(movie,"document.querySelector('#btnRotate').click()");
      assert(await run(movie,"document.querySelector('.mpv-output').style.transform.includes('90deg')"));
      console.log('PASS libmpv / embedded frames / seek / controls',output);
    } catch(e) {console.error(events.slice(start));throw e;}
    finally {movie.destroy();phases.movie=null;engine('browser');}
  }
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
    assert(events.some(e => e.session === active.session && e.event === 'audio_decoded' && e.audioBytes > 0));
    assert(stopped?.audioBytes > 0);
    assert(stopped?.kind === 'close' && stopped.seeks >= 1 && stopped.frames > 3);
    console.log('PASS H.264 playback / first frame / pause / seek / close', {
      readyMs: active.readyMs, firstFrameMs: frame.frameMs, seeks: stopped.seeks, frames: stopped.frames, dropped: stopped.dropped
    });
  }
  if (process.env.TVBOX_TEST_MKV) {
    phases.movie = fs.readFileSync(process.env.TVBOX_TEST_MKV);
    phases.mkv = true;
    phases.ranges = [];
    const seek = Number(process.env.TVBOX_TEST_SEEK) || 1121;
    const movie = windowForTest(true);
    const args = { ...payload, vodId: 'mkv', openedAt: Date.now(),
      resume: { lineName: '百度原画', epId: 'ep1', startSeek: seek } };
    const start = events.length;
    await movie.loadURL(base + '/player.html?v=mkv#p=' + encodeURIComponent(Buffer.from(JSON.stringify(args)).toString('base64')));
    const stats = () => run(movie, `(() => {
      const v = document.querySelector('video');
      return { time: v.currentTime, duration: v.duration, frames: v.getVideoPlaybackQuality().totalVideoFrames,
        audio: v.webkitAudioDecodedByteCount, local: v.src.startsWith('blob:'), current: v.readyState, error: v.error?.code };
    })()`);
    try {
      await until(movie, "document.querySelector('video').src.startsWith('blob:') && document.querySelector('video').currentTime>" + (seek + 0.3) + " && !document.querySelector('video').seeking");
      const decoded = await stats();
      assert(decoded.local && decoded.audio > 0 && decoded.frames > 0 && decoded.time < seek + 4 && decoded.duration > seek + 10);
      assert(events.slice(start).some(e => e.event === 'remux_ready' && e.playSec === Math.round(seek)));
      const transferred = phases.ranges.reduce((n, r) => n + r[1] - r[0] + 1, 0);
      // 长片应直接跳到后部，大幅少于顺序扫描全片。
      if (seek > 1000) {
        assert(phases.ranges.some(r => r[0] > phases.movie.length * 0.85));
        assert(transferred < phases.movie.length * 0.85);
      }
      console.log('PASS indexed range reads', { transferred, size: phases.movie.length, requests: phases.ranges.length });
      const beforePause = phases.resolves;
      await run(movie, "document.querySelector('video').pause()");
      await delay(410);
      await run(movie, "document.querySelector('video').play()");
      await until(movie, "document.querySelector('video').currentTime > " + (seek + 0.55));
      assert.equal(phases.resolves, beforePause);
      assert.equal(events.slice(start).filter(e => e.event === 'remux_ready').length, 1);
      await run(movie, "document.querySelector('video').currentTime=5.5");
      await until(movie, "document.querySelector('video').currentTime>5.8 && document.querySelector('video').currentTime<10 && !document.querySelector('video').seeking");
      const back = await stats();
      assert(back.local && back.audio > 0 && back.frames > 0);
      assert.equal(events.slice(start).filter(e => e.event === 'remux_ready').length, 2);
      assert(!events.slice(start).some(e => e.event === 'remux_fallback' || e.event === 'play_fail'));
      console.log('PASS EAC3 MKV / single stream AAC / resume / reverse seek', decoded, back);
      await run(movie, "document.querySelector('video').playbackRate=1.5");
      await until(movie, "document.querySelector('video').currentTime>6.45");
      assert.equal(await run(movie, "document.querySelector('video').playbackRate"), 1.5);
      await run(movie, "document.querySelector('video').currentTime=0");
      await until(movie, "document.querySelector('video').currentTime>0.15 && document.querySelector('video').currentTime<3 && !document.querySelector('video').seeking");
      const origin = await stats();
      assert(origin.local && origin.frames && origin.audio > 0);
      assert(!events.slice(start).some(e => e.event === 'remux_fallback' || e.event === 'play_fail'));
      console.log('PASS short pause keeps session / 1.5x speed / seek to start');
      // 单路转换不可用时保留当前位置，回退原画和本地 PCM，不能反复切换。
      await run(movie, `(() => {
        const request = window.fetch.bind(window);
        window.fetch = (url, init) => String(url).startsWith('/api/stream/remux?')
          ? Promise.resolve(new Response(null, { status: 503 })) : request(url, init);
        document.querySelector('video').currentTime = ${seek};
      })()`);
      await until(movie, "!document.querySelector('video').src.startsWith('blob:') && document.querySelector('video').currentTime>" + (seek + 0.15) + " && !document.querySelector('video').seeking");
      for (let i = 0; i < 60 && !events.slice(start).some(e => e.event === 'audio_ready'); i++) await delay(70);
      assert.equal(events.slice(start).filter(e => e.event === 'remux_fallback').length, 1);
      assert(events.slice(start).some(e => e.event === 'audio_ready'));
      assert(!events.slice(start).some(e => e.event === 'play_fail'));
      console.log('PASS remux HTTP 503 / one fallback / PCM audio ready at selected position');
    } catch (e) {
      console.error('MKV state', await stats(), events.slice(start).map(e => [e.event, e.reason, e.codec, e.kind, e.playSec]));
      throw e;
    } finally {
      const closing = once(movie, 'closed');
      movie.close();
      await closing;
    }
  }
  // 同一详情有两个站点入口。用临时数据验证分集检索、原站续播、同名不同作品与删除范围。
  const historyKey = 'tvbox_play_history';
  const stored = () => profile({ op: 'get', key: historyKey });
  const series = { siteKey: 'a', siteName: '站点 A', sourceId: 'builtin', vodId: '/show/71', vodName: '长夜',
    vodPic: '/assets/icon-192.png', lineName: '原画', duration: 1400, epName: '第2集', epId: 'e2', currentTime: 90 };
  const now = Date.now();
  const sample = [
    { ...series, updatedAt: now - 3000, episodes: [
      { ...series, epName: '第1集', epId: 'e1', currentTime: 1053, updatedAt: now - 86400000 }
    ] },
    { ...series, epName: '第3集', epId: 'e3', siteKey: 'b', siteName: '站点 B', currentTime: 317, updatedAt: now },
    { ...series, vodId: '/show/72', updatedAt: now - 2000 }
  ];
  assert(profile({ op: 'put', key: historyKey, value: sample, revision: stored().revision }).ok);
  await main.loadURL(base + '/?history=1');
  await until(main, "!!document.querySelector('#homeGridHost .vcard')");
  const click = selector => run(main, `document.querySelector(${JSON.stringify(selector)}).click()`);
  const count = selector => run(main, `document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const searchHistory = query => run(main, `(() => {
    const input = document.querySelector('#historyQuery');
    input.value = ${JSON.stringify(query)};
    input.dispatchEvent(new Event('input'));
  })()`);
  const openHistory = async selector => {
    opened = null;
    await click(selector);
    for (let i = 0; i < 40 && !opened; i++) await delay(25);
    const { siteKey, resume } = readPayload(new URL(opened).hash);
    return [siteKey, resume.epId, resume.startSeek];
  };
  assert.equal(await count('#recentShelf .shelf-record'), 2);
  await click('#navHistory');
  assert.equal(await count('.h-item'), 2);
  assert.equal(await count('.h-episode'), 0);
  assert.deepEqual(await openHistory('.h-item .primary'), ['b', 'e3', 317]);
  await click('.h-toggle');
  assert.equal(await count('.h-episode'), 3);
  assert.deepEqual(await openHistory('.h-episode:last-child .h-resume'), ['a', 'e1', 1053]);
  await searchHistory('第1集');
  assert.equal(await count('.h-item'), 1);
  assert.deepEqual(await openHistory('.h-item'), ['a', 'e1', 1053]);
  await searchHistory('');
  assert.deepEqual(stored().value, sample);
  await click('.h-toggle');
  await click('.h-episode:last-child .icon-btn');
  assert.equal(stored().value[0].episodes.length, 0);
  await run(main, 'window.confirm = () => false; void 0');
  await click('.h-actions .icon-btn');
  assert.equal(stored().value.length, 3);
  await run(main, 'window.confirm = () => true; void 0');
  await click('.h-actions .icon-btn');
  assert.deepEqual(stored().value, [sample[2]]);
  assert.equal(await count('#recentShelf .shelf-record'), 1);
  assert.equal(await run(main, "document.querySelector('#historyBadge').textContent"), '1');
  console.log('PASS one history card per series / latest and earlier resume / search / scoped removal');
  assert.deepEqual(retiredRequests, []);
  console.log('PASS no overlay controls, settings, script or requests during playback and switching');
  assert.deepEqual(errors,[]);
  console.log('PASS settings / playback / stats / favorites / next episode / stop at last episode');
  for (const win of [settings, main]) win.destroy();
  gateway.stopServer();stub.close();engineStub.close();
  clearTimeout(timer);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
