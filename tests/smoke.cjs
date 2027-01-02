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
const verificationRequests = [];
const nextEpisodeRequests = [];
let staleNextResolves = 0;
const quarkTransferError = '夸克转存失败（错误码 41017），请检查网盘临时目录后重试。';
let quarkTransferRequests;
const yueyueApi = '/spider/wexYueYue/3';
const yueyuePlaylist = yueyueApi + '/proxy/yueyue/m3u8';
const phases = { initCount: 0, resolves: 0, searches: 0, translations: 0, recommendedCategoryCalls: 0, resourcePaging: false };
let inPlayer = false;
const sites=['a','b'].map(key=>({key,name:key,api:'/spider/'+key}));
let configuredSites = sites, siteWrites = 0;
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port;};
const transport=require(path.join(project,'lib/transport'));
const engineStub=http.createServer((req,res)=>stub.emit('request',req,res));
const stub=http.createServer(async(req,res)=>{
  // 真实后端会先读完 POST，不能直接应答并掩盖正文丢失。
  const body = [];
  for await (const chunk of req) body.push(chunk);
  const url=req.url.split('?')[0];
  let out={};
  if (url === encodeURI('/多仓.json')) out={urls:[{name:'第一仓',url:'./甲.json'},{name:'第二仓',url:'./乙.json'}]};
  if (url === '/ext/warehouse') { const u=new URL(req.url,'http://x').searchParams.get('url');
    out={urls:[{name:'第一仓',url:new URL('./甲.json',u).href},{name:'第二仓',url:new URL('./乙.json',u).href}]}; }
  if (url === encodeURI('/甲.json')) out={sites:[
    {key:'jar1',name:'安卓专用甲',type:3,api:'csp_TestAndroidA'},
    {key:'cms',name:'示例站',type:1,api:'http://127.0.0.1:'+stub.address().port+'/vod'},
    {key:'jar2',name:'安卓专用乙',type:3,api:'csp_TestAndroidB'},
    {key:'mapped',name:'已适配站',type:3,api:'csp_Douban'},
    {key:'emptyHome',name:'仅分类站',type:3,api:`js:
      function init() {}
      function home() {
        return {class:[
          {type_id:'tv',type_name:'电视剧'},{type_id:'movie',type_name:'电影'},
          {type_id:'anime',type_name:'动漫'},{type_id:'show',type_name:'综艺'},
          {type_id:'doc',type_name:'纪录片'}
        ],list:[]};
      }
      function category(tid, pg, filter, extend) {
        if (tid === 'movie') {
          const filters = Object.keys(extend).length ? undefined : { movie: [
            {key:'year',name:'年份',value:Array.from({length:12},(_,i)=>({n:String(2026-i),v:String(2026-i)}))},
            {key:'country',name:'地区',value:[{n:'全部',v:''},{n:'日本',v:'jp'}]}
          ] };
          return {pagecount:1,filters,list:[{vod_id:'msearch:导航测试',vod_name:'影片'+pg+(extend.year||'')+(extend.country||'')}]};
        }
        return {pagecount:1,list:[{vod_id:tid,vod_name:tid==='tv'?'剧集'+pg:tid+pg}]};
      }
    `}
  ]};
  if (url === encodeURI('/乙.json')) out={sites:[{key:'jar3',name:'安卓专用丙',type:3,api:'csp_TestAndroidC'}]};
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
  if (url==='/config') out={sites:configuredSites.filter(site=>site.enable!==false)};
  if (url==='/website/api/sites') {
    if (req.method==='PUT') {
      siteWrites++;
      configuredSites=JSON.parse(Buffer.concat(body).toString()).list;
    }
    if (req.method==='DELETE') configuredSites=sites;
    out={code:0,data:configuredSites};
  }
  if (url==='/health') out={ok:true};
  if (url === '/website/api/login/start') {
    assert.equal(JSON.parse(Buffer.concat(body).toString()).provider, 'ali');
    out = { code: 0, taskId: 'ali-task', qrImage: '/assets/icon-192.png' };
  }
  if (url === '/website/api/login/poll') {
    assert.deepEqual(JSON.parse(Buffer.concat(body).toString()), { provider: 'ali', taskId: 'ali-task' });
    out = phases.aliScanned ? { code: 0, status: 'success' } : { code: 0, status: 'scanned', msg: '已扫码，请在手机上确认登录' };
    phases.aliScanned = true;
  }
  if (url.endsWith('/home')) out={class:[{type_id:'1',type_name:'内地'}],list:[{vod_id:'1',vod_name:'Demo',vod_pic:'/assets/icon-192.png'},{vod_id:'2',vod_name:'Other',vod_pic:'/assets/icon-256.png'}]};
  // 内置站点返回无效卡片且首分类 ID 为数字 0。映射站点和 CMS 没有首页推荐。
  if (url === '/spider/b/home') out={class:[{type_id:0,type_name:'全部'}],list:[null,{vod_id:1,vod_name:''}]};
  if (url === '/spider/douban/home') out={class:[{type_id:'10',type_name:'内地'},{type_id:'1',type_name:'电影'}]};
  if (url.endsWith('/category')) {
    if (url === '/spider/a/category') phases.recommendedCategoryCalls++;
    const {tid,pg}=JSON.parse(Buffer.concat(body).toString());
    out={pagecount:2,list:[{vod_id:tid,vod_name:url.split('/')[2]+'-'+tid+'-'+pg}]};
  }
  if (url === '/vod/') {
    if (phases.cmsHome === 'failed') return res.writeHead(503).end();
    if (phases.cmsHome === 'invalid') return res.end('<html>unexpected response</html>');
    if (phases.cmsHome === 'empty') return res.end(JSON.stringify({class:[],list:[]}));
    const params=new URL(req.url,'http://localhost').searchParams;
    out={class:[{type_id:' ',type_name:'无效分类'},{type_id:8,type_name:'电影'}],list:[]};
    if (params.has('t')) out.list.push({vod_id:8,vod_name:'CMS-'+params.get('t')+'-'+params.get('pg')});
  }
  if (url.endsWith('/search')) {
    if (url.includes('/b/')) await delay(750);
    out={list:url.includes('/b/')?[{vod_name:'A',vod_id:'A2',pic_url:'/assets/icon-192.png'}]:[{vod_name:'A',vod_id:'A1'},{vod_name:'B',vod_id:'B1'}]};
  }
  if (url === '/website/api/status' && inPlayer) {
    phases.statusAt = Date.now();
    await delay(120);
    phases.statusDone = Date.now();
    out = { data: { providers: { baidu: { login: true } } } };
  }
  if (quarkTransferRequests && (url === '/spider/push/play' || url === '/spider/push/detail')) {
    const input = JSON.parse(Buffer.concat(body).toString());
    quarkTransferRequests.push({ url, ...input });
    return res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      statusCode: 500, error: 'Internal Server Error', message: quarkTransferError
    }));
  }
  if (url.endsWith('/detail')) {
    const { id } = JSON.parse(Buffer.concat(body).toString());
    assert(id);
    phases.detailAt = Date.now();
    await delay(250);
    phases.detailDone = Date.now();
    out = { list: [{ vod_id: 'v', vod_name: 'Demo', vod_play_from: 'other$$$百度原画', vod_play_url: '第2集$ep4#第1集$ep3$$$01$ep1#02$ep2' }] };
    if (id === 'unavailable') out = { error: '该分享中没有可播放的视频，请选择其他资源', shareUrl: 'https://example.test/invalid' };
    if (id === 'login-required') {
      phases.loginDetails = (phases.loginDetails || 0) + 1;
      if (!phases.loginComplete) out = { list: [{
        vod_name:'测试影片', loginRequired:true, loginProvider:'woniu4k', loginRejected:false
      }] };
    }
    if (phases.subtitleCase) {
      out.list[0].vod_play_from = '百度原画';
      out.list[0].vod_play_url = [4, 5, 6, 7].map(i => '[558.6MB]0' + i + ' 4K.mp4【合集/1-100】$episode' + i).join('#');
    }
  }
  if (url.endsWith('/init')) phases.initCount++;
  if (url === yueyueApi + '/play') {
    const { id } = JSON.parse(Buffer.concat(body).toString());
    verificationRequests.push(id);
    const result = id === 'manifest' || id === 'transient'
      ? { url: transport.ENGINE + yueyuePlaylist + '?type=wexfnw.m3u8' }
      : { code: 'YUEYUE_VERIFICATION_REQUIRED' };
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }
  if (url === yueyuePlaylist) {
    verificationRequests.push('playlist');
    // hls.js 首次请求和内置的一次重试均失败，检查外层恢复是否真的重新取清单。
    if (verificationRequests[0] === 'transient' && verificationRequests.length <= 3) {
      return res.writeHead(500).end();
    }
    return res.writeHead(403, {
      'Content-Type': 'application/json',
      'X-TVBox-Playback-Error': 'YUEYUE_VERIFICATION_REQUIRED'
    }).end('{}');
  }
  if (url.endsWith('/play')) {
    phases.resolves++;
    const { id } = JSON.parse(Buffer.concat(body).toString());
    if (id === 'skip2') nextEpisodeRequests.push('resolve');
    await delay(80);
    if (phases.rejectLogin && ++phases.calls === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Cookie 已失效，请重新登录' }));
    }
    out = {
      url: transport.ENGINE + '/spider/a/proxy/baidu/' + (phases.mkv ? 'show.mkv' : phases.movie ? 'sample.mp4' : 'sound.wav'),
      subs: phases.subtitleCase ? [] : [{ name: '本机字幕', url: '/api/demo.srt' }]
    };
    if (id === 'skip2') out.url = transport.ENGINE + '/spider/a/proxy/quark/skip2.wav';
    if (id === 'native1' || id === 'native2') out.url = transport.ENGINE + '/spider/push/proxy/quark/' + id + '.mp4';
    if (id === 'stale2' && ++staleNextResolves === 1) out.url = transport.ENGINE + '/spider/a/proxy/baidu/stale.wav';
  }
  if (url === '/demo.srt') {
    return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('1\n00:00:00,050 --> 00:00:03,000\n本地中文字幕\n');
  }
  if (url === '/spider/a/proxy/quark/skip2.wav') nextEpisodeRequests.push(req.headers.range);
  if (url === '/spider/a/proxy/baidu/stale.wav') return res.writeHead(410).end();
  if (url === '/spider/push/proxy/quark/native2.mp4') {
    phases.nativeNext.push(req.headers.range);
    await delay(350);
  }
  if (url.startsWith('/spider/push/proxy/quark/native') ||
      url === '/spider/a/proxy/baidu/show.mkv' || url === '/spider/a/proxy/baidu/sound.wav' ||
      url === '/spider/a/proxy/quark/skip2.wav' || url === '/spider/a/proxy/baidu/sample.mp4') {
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
async function until(win,code,attempts=80) {
  for(let i=0;i<attempts;i++) { if(await run(win,code)) return;await delay(100); }
  console.error(await run(win,"document.body.innerText.slice(-400)"));
  throw Error('页面未达到预期状态 '+code);
}

async function checkYueyueVerification(base) {
  const win = windowForTest(true);
  try {
    for (const id of ['resolve', 'manifest', 'transient']) {
      const ep = { name: '第4集', id };
      // 备选线路能匹配当前集，验证失败后仍应直接提示，避免无效换线。
      const lines = [{ name: '首选', eps: [ep] }, { name: '备用', eps: [{ ...ep, id: 'alternate' }] }];
      const args = { openedAt: Date.now(), sourceId: 'builtin', siteKey: 'nodejs_wexYueYue', siteName: '悦悦|秒播',
        vodId: id, vod: { vod_name: '测试剧集' }, ep, lines, playUrl: '/api' + yueyueApi + '/play' };
      const hash = new URLSearchParams({ p: Buffer.from(JSON.stringify(args)).toString('base64') });
      const start = events.length;
      verificationRequests.length = 0;
      await win.loadURL(base + '/player.html?v=verify-' + id + '#' + hash);
      await until(win, 'fatalBox.offsetWidth>0');
      assert(await run(win, "fatalText.textContent.includes('验证') && fatalText.textContent.includes('更换站点')"));
      const count = id === 'resolve' ? 0 : id === 'manifest' ? 1 : 3;
      assert.deepEqual(verificationRequests, [id, ...Array(count).fill('playlist')]);
      const reports = events.slice(start).filter(e => e.site === args.siteKey && e.event === 'hls_recovery');
      const expected = [];
      if (id === 'transient') expected.push(['retry', 'networkError', 500, 1]);
      if (id !== 'resolve') expected.push(['verification', 'networkError', 403, id === 'transient' ? 1 : 0]);
      assert.deepEqual(reports.map(e => [e.action, e.type, e.httpStatus, e.hlsAttempt]),
        expected);
    }
  } finally { win.destroy(); }
  console.log('PASS Yueyue verification at resolve and HLS manifest / no retry or same-site fallback');
}

async function checkQuarkTransferFailure(base) {
  const win = windowForTest(true);
  // 两条线路共享同一个转存文件，换到极速线也无法解决目标目录问题。
  const lines = ['original', 'speed'].map((mode, i) => {
    const id = Buffer.from(JSON.stringify({
      providerId: 'quark', shareId: 'fixture', fileId: 'file35', mode
    })).toString('base64');
    return { name: i ? '夸克极速' : '夸克原画', eps: [{ name: '035.mp4', id }] };
  });
  const ep = lines[0].eps[0];
  const args = { openedAt: Date.now(), sourceId: 'builtin', siteKey: 'push', siteName: '分享播放',
    vodId: 'quark-transfer', vod: { vod_name: '示例合集' }, ep, lines,
    playUrl: '/api/spider/push/play', detailUrl: '/api/spider/push/detail' };
  const hash = new URLSearchParams({ p: Buffer.from(JSON.stringify(args)).toString('base64') });
  const expected = { url: '/spider/push/play', flag: lines[0].name, id: ep.id };
  quarkTransferRequests = [];
  try {
    await win.loadURL(base + '/player.html#' + hash);
    for (const count of [1, 2]) {
      if (count === 2) await run(win, 'btnFatalRetry.click()');
      await until(win, 'fatalBox.offsetWidth>0');
      const notice = await run(win, 'fatalText.textContent');
      assert(notice.includes(quarkTransferError), notice);
      assert.doesNotMatch(notice, /Internal Server Error/);
      assert.deepEqual(quarkTransferRequests, Array(count).fill(expected));
    }
  } finally {
    quarkTransferRequests = undefined;
    win.destroy();
  }
  console.log('PASS Quark 41017 / preserve message / no refresh, automatic retry or line switch / manual retry');
}

async function checkSkipSegments(base, profile, settingsWindow) {
  // QTM 片头尾：全局秒数兜底 + 播放条「片头尾」按作品保存（tvboxw_skip）；
  // 下一集预加载开关与缓存复用沿用上游 v1.7.47 场景。
  const win = windowForTest();
  const key = 'tvboxw_settings';
  const settings = profile({ op: 'get', key });
  const eps = [{ name: '01', id: 'skip1' }, { name: '02', id: 'skip2' }];
  const work = { sourceId: 'source-a', siteKey: 'a', vodId: 'skip-show' };
  const playing = 'video.readyState>=3 && !video.paused && !video.seeking && video.currentTime>0';
  const afterIntro = 'video.currentTime>=18 && video.currentTime<24';
  let page = 0;
  async function open(changes = {}, episodes = eps) {
    const args = { ...work, ...changes, openedAt: Date.now(), vod: { vod_name: '同名剧集' },
      ep: episodes[0], lines: [{ name: '原画', eps: episodes }], playUrl: '/api/spider/' + (changes.siteKey || work.siteKey) + '/play' };
    const hash = new URLSearchParams({ p: Buffer.from(JSON.stringify(args)).toString('base64') });
    await win.loadURL(base + '/player.html?v=skip' + (++page) + '#' + hash);
    await until(win, playing);
  }
  try {
    assert(profile({ op: 'put', key, revision: settings.revision,
      value: { ...settings.value, skipIntro: 18, skipOutro: 24, autoNext: true, nextDelay: 0, preResolveNext: true } }).ok);
    await open();
    await until(win, afterIntro);
    assert(await run(win, 'btnSkip.offsetWidth>0 && document.querySelector("#btnLocate")'));
    // 确定性前置状态（1.9.12 按 1.9.8 合并点重推导，1.9.14 放宽等待阈值）：
    // 旧场景停在 50 秒、缓冲边缘约 82 秒，落在预加载策略的网速/缓冲观察区，
    // Windows 上时好时坏。策略细判定由 preload-policy 单元测试覆盖；冒烟只验
    // 端到端语义，故把当前集摆到「已完整缓冲」确定区。完整缓冲的判定是
    // edge >= end-1，其中 end = 时长180 - 跳尾24 = 156，即含当前播放位置的
    // 缓冲段到 155 秒就已放行；旧版等缓冲到 178 秒（接近文件末尾）是不必要的
    // 苛刻条件，Windows 上 Chromium 缓冲到末尾太慢而超时。定位 144 秒
    // （跳尾点 156 秒之前、剩余观看时间不进早期区）、0.25 倍速防等待期间
    // 撞跳尾，等含当前位置的缓冲段到 155 秒再继续。
    await run(settingsWindow, "document.querySelector('[data-tab=app]').click()");
    assert(await run(settingsWindow, "swPreResolveNext.classList.contains('on')"));
    await run(settingsWindow, 'swPreResolveNext.click()');
    await run(win, 'video.playbackRate=0.25; video.currentTime=144');
    const bufferedReady = playing + ' && video.currentTime>144 && ' +
      '[...Array(video.buffered.length)].some((_,i)=>video.buffered.start(i)<=video.currentTime+0.05 && ' +
      'video.buffered.end(i)>=155)';
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) { ready = await run(win, bufferedReady); if (!ready) await delay(100); }
    if (!ready) {
      const diag = await run(win, `JSON.stringify({t:video.currentTime,dur:video.duration,
        paused:video.paused,seeking:video.seeking,ready:video.readyState,net:video.networkState,
        rate:video.playbackRate,buffered:[...Array(video.buffered.length)].map((_,i)=>
        [video.buffered.start(i),video.buffered.end(i)])})`);
      assert.fail('等待完整缓冲确定区超时（需含当前位置的缓冲段到 155 秒），现场：' + diag);
    }
    // 关闭开关：跨过一个周期评估间隔仍不解析下一集。
    await delay(2500);
    assert.deepEqual(nextEpisodeRequests, []);
    const beforeNext = events.length;
    await run(settingsWindow, 'swPreResolveNext.click()');
    assert(await run(settingsWindow, "swPreResolveNext.classList.contains('on')"),
      '重新开启预加载后开关未亮（设置保存可能失败）');
    assert.equal(profile({ op: 'get', key }).value.preResolveNext, true,
      '重新开启预加载后设置未持久化');
    const warmed = ['resolve', 'bytes=0-2097151', 'bytes=2097152-2880043'];
    // 等明确完成信号：解析+两段预读请求发出且缓存段完整落盘。
    // 只等请求发出不够：第二段仍在填充时切集按设计中止在途预读并
    // 自行补读（多出回源请求）。0.25 倍速下等待不会撞跳尾点。
    const { pushStreamCache } = local('gateway/stream-cache');
    const cacheComplete = () => {
      const entry = pushStreamCache.get('/spider/a/proxy/quark/skip2.wav');
      let pos = 0;
      for (const run of (entry?.runs || []).filter(r => r.done).sort((a, b) => a.start - b.start)) {
        if (run.start > pos) break;
        pos = Math.max(pos, run.start + run.filled);
      }
      return pos >= 2880044;
    };
    for (let i = 0; i < 150 && (JSON.stringify(nextEpisodeRequests) !== JSON.stringify(warmed) || !cacheComplete()); i++)
      await delay(100);
    if (JSON.stringify(nextEpisodeRequests) !== JSON.stringify(warmed) || !cacheComplete()) {
      const diag = await run(win, `JSON.stringify({t:video.currentTime,dur:video.duration,
        paused:video.paused,seeking:video.seeking,ready:video.readyState,net:video.networkState,
        rate:video.playbackRate,buffered:[...Array(video.buffered.length)].map((_,i)=>
        [video.buffered.start(i),video.buffered.end(i)]),
        info:document.querySelector('#infoPanel')?.textContent?.slice(0,200)})`);
      const runs = pushStreamCache.get('/spider/a/proxy/quark/skip2.wav')?.runs
        .map(r => [r.start, r.filled, r.done]);
      assert.deepEqual(nextEpisodeRequests, warmed,
        '预加载未完成，缓存段：' + JSON.stringify(runs) + '，现场：' + diag);
      assert(cacheComplete(), '预加载请求已发出但缓存段未完整落盘：' + JSON.stringify(runs));
    }
    assert(await run(win, playing));
    assert(await run(win, "document.querySelector('.ep-chip.playing')?.textContent==='01' && !loadingBox.offsetWidth"));
    assert.equal(profile({ op: 'get', key: 'tvbox_play_history' }).value.find(row => row.vodId === work.vodId).epId, 'skip1');
    // 不派发模拟 ended 事件。真实定位到离结尾还有 12 秒，等待播放器跳尾并在下一集跳片头。
    await run(win, 'video.playbackRate=1; video.currentTime=video.duration-12; video.play()');
    await until(win, "document.querySelector('.ep-chip.playing')?.textContent==='02' && " + playing + ' && ' + afterIntro);
    assert.deepEqual(nextEpisodeRequests, warmed);
    const nextPlay = events.slice(beforeNext).find(e => e.event === 'play_ok' && e.epIndex === 1);
    assert(nextPlay?.cacheHit);
    assert.equal(nextPlay.preparedBytes, 2880044);
    console.log('PASS next episode / toggle / no early history / no upstream read on switch',
      { resolveMs: nextPlay.resolveMs, mediaMs: nextPlay.mediaMs, preparedBytes: nextPlay.preparedBytes });
    const history = profile({ op: 'get', key: 'tvbox_play_history' }).value.find(row => row.vodId === work.vodId);
    const completed = history.episodes.find(row => row.epId === eps[0].id);
    assert(completed.duration > 0 && completed.currentTime === completed.duration);
    // QTM 全局片头秒数对其它作品同样兜底生效。
    for (const other of [{ vodId: 'another-show' }, { siteKey: 'b' }, { sourceId: 'source-b' }]) {
      await open(other);
      await until(win, afterIntro);
    }
    await open({ live: true });
    assert(await run(win, 'video.currentTime<5'));
    await run(win, 'video.currentTime=120');
    await until(win, playing + ' && video.currentTime>120.6');
    assert.equal(nextEpisodeRequests.filter(x => x === 'resolve').length, 1);
    // 关闭自动连播仍可手动切集。第一次取到的直链挂流时已失效，只重取一次。
    await run(settingsWindow, 'swAutoNext.click()');
    const staleStart = events.length;
    await open({ vodId: 'reclaimed', startSeek: 110 }, [eps[0], { name: '02', id: 'stale2' }]);
    await until(win, playing + ' && video.currentTime>110.7');
    assert.equal(staleNextResolves, 1);
    await run(win, 'btnNext.click()');
    await until(win, "document.querySelector('.ep-chip.playing')?.textContent==='02' && " + playing);
    assert.equal(staleNextResolves, 2);
    const attempts = events.slice(staleStart).filter(e => e.epIndex === 1 && ['play_fail', 'play_ok'].includes(e.event));
    assert.deepEqual(attempts.map(e => [e.event, e.cacheHit]), [['play_fail', true], ['play_ok', false]]);
    await run(settingsWindow, 'swAutoNext.click()');
    console.log('PASS manual next episode / reclaimed URL / fresh resolve on same line');
    await open({ startSeek: 61 });
    assert(await run(win, 'video.currentTime>=60 && video.currentTime<67'));
    // 同一作品仅提供一集时也要恢复跳过设置。
    await open({}, eps.slice(0, 1));
    await until(win, afterIntro);
    await run(win, 'video.currentTime=video.duration-12');
    await until(win, "video.paused && !endedOverlay.classList.contains('hidden')");
    await run(win, 'btnReplay.click()');
    await until(win, playing + ' && ' + afterIntro);
    console.log('PASS QTM intro / automatic outro and next episode (global fallback)');
  } finally {
    win.destroy();
    assert(profile({ op: 'put', key, revision: profile({ op: 'get', key }).revision, value: settings.value }).ok);
  }
}
const timer=setTimeout(()=>app.exit(1),process.env.TVBOX_TEST_NEXT ? 90000 : 60000);
app.whenReady().then(async()=>{
  const preferred=await listen(stub);
  engineStub.listen(transport.socketPath(transport.ENGINE));
  await once(engineStub,'listening');
  process.env.TVBOX_PRELOAD_AUTOSTART='0';
  process.env.SUBTITLECAT_BASE = 'http://127.0.0.1:' + preferred;
  process.env.GTX_BASE = process.env.SUBTITLECAT_BASE + '/translate';
  const profile=local('profile').profile(root);
  const gateway=local('server');
  await gateway.startServer({dataRoot:root,profile});
  assert.equal(gateway.BACKEND_URL,require('../lib/transport').ENGINE);
  const base=internal.ORIGIN;
  session.defaultSession.protocol.handle('tvbox', async req => {
    const pathname = new URL(req.url).pathname;
    if (phases.pgsCase && pathname === '/api/media_tracks') return internal.handle(new Request(base+'/api/test-pgs-tracks'));
    // 用户配置的网盘资源搜索使用本地分页夹具，不访问任何外部接口。
    if (phases.resourcePaging && pathname === '/api/ext/spider/panresource/search') {
      let pg = 1;
      try { pg = Number((await req.json()).pg) || 1; } catch {}
      const count = pg === 1 ? 10 : 5;
      const body = {
        list: Array.from({ length: count }, (_, index) => ({
          vod_id: `psr:pager-${pg}-${index}`,
          vod_name: `重复名称 ${pg}-${Math.floor(index / 2) + 1}`,
          vod_remarks: '夸克网盘 · 2026-12-24'
        })),
        page: pg,
        pagecount: 2,
        total: 15,
        limit: 10
      };
      return new Response(JSON.stringify(body), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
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
  local('source-import').initSourceImport({ipcMain});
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
  const checkHomePreview = async (title, active) => {
    await until(main, "homeGridHost.querySelector('.vname')?.textContent===" + JSON.stringify(title));
    const hasRecommend = active === '推荐首页';
    const sentinelHidden = hasRecommend ? "infiniteSentinel.classList.contains('hidden')" : 'true';
    assert(await run(main, `categoryBar.querySelector('.active')?.textContent===${JSON.stringify(active)} && ` +
      `([...categoryBar.children].some(x=>x.textContent==='推荐首页') === ${hasRecommend}) && ` +
      sentinelHidden));
  };
  // 升级场景下遗留的开关不能再启动旧服务。
  profile({ op: 'put', key: 'tvboxw_settings', revision: 0, value: { danmuDefaultOn: true, playerEngine:'browser', muted:true } });
  const appearance='tvboxw_appearance';
  await main.loadURL(base+'/');
  await until(main, "document.body.dataset.skin==='cinema' && document.querySelector('.welcome')");
  assert(await run(main,`(() => {
    const secondary = getComputedStyle(document.querySelector('.welcome .btn:not(.primary)'));
    return secondary.color !== secondary.backgroundColor;
  })()`), 'welcome secondary button text must be visible');
  // 首页离开时写入外观，待 pagehide 完成后再模拟旧版存档。
  await main.loadURL(base+'/assets/icon-192.png');
  profile({op:'put',key:appearance,revision:profile({op:'get',key:appearance}).revision,value:{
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
  await checkHomePreview('Demo', '推荐首页');
  await until(main, "!!document.querySelector('#spotlight .focus-fav')");
  assert(await run(main, `(() => {
    const favorite = document.querySelector('.focus-fav');
    favorite.focus();
    favorite.click();
    if (favorite.getAttribute('aria-pressed')!=='true' || favBadge.textContent!=='1') return false;
    favorite.click();
    if (favorite.getAttribute('aria-pressed')!=='false' || !favBadge.hidden) return false;
    const step = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key,bubbles:true}));
    step('ArrowRight');
    const next = document.querySelector('#spotlight h1').textContent;
    step('ArrowLeft');
    return next==='Other' && document.querySelector('#spotlight h1').textContent==='Demo'
      && document.activeElement.matches('.focus-fav');
  })()`), 'focus switching and favorite toggle');
  assert(await run(main, `(() => {
    const button = document.querySelector('.focus-rotation');
    const initial = button.title;
    button.click();
    const changed = button.title !== initial;
    btnAppearance.click();
    const option = document.querySelector('[data-k=autoRotate]');
    const synced = option.classList.contains('active') === (button.title==='暂停自动轮播');
    option.click();
    btnApDone.click();
    return changed && synced && button.title === initial;
  })()`), 'carousel pause and appearance preference stay in sync');
  await run(main, `btnSharePlay.click();
    sharePlayInput.value = '分享视频 https://www.aliyundrive.com/s/Example/folder/season?from=app 提取码：aB12';
    sharePlayInput.dispatchEvent(new Event('input'))`);
  await until(main, "!btnSharePlayGo.disabled && sharePlayPreview.querySelector('.sp-provider')?.textContent==='阿里云盘'");
  assert.equal(await run(main, "sharePlayPreview.querySelector('.sp-url').textContent"),
    'https://www.aliyundrive.com/s/Example/folder/season?from=app&pwd=aB12');
  await run(main, "btnSharePlayCancel.click(); sharePlayInput.value=''");
  console.log('PASS AliPan share dialog / folder / extraction code');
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
  await until(main, "searchGridHost.querySelector('.poster img')?.naturalWidth===192 && !searchGridHost.querySelector('.poster img').dataset.fallbackApplied");
  assert(await run(main, "searchGridHost.querySelectorAll('.vcard')[1].querySelector('.poster img').dataset.fallbackApplied==='1' && searchGridHost.querySelectorAll('.poster-missing')[1].textContent==='B'"));
  assert.deepEqual(await run(main,"[...document.querySelectorAll('#searchGridHost .vname')].map(x=>x.textContent)"),['A','B']);
  assert(await run(main, `(() => {
    searchInput.focus();
    searchInput.dispatchEvent(new Event('input'));
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowDown', bubbles:true }));
    const first = document.activeElement;
    first.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }));
    return first.classList.contains('sp-term') && first.textContent==='test'
      && searchHistoryPop.classList.contains('hidden') && document.activeElement===searchInput
      && searchSubmit.offsetWidth>0;
  })()`), 'keyboard access to search history and search button');
  await run(main,"document.querySelector('#searchGridHost .vcard').click()");
  assert.equal(await run(main,"document.querySelectorAll('dialog .source-choice').length"),2);
  await run(main, "document.querySelector('dialog[open]').close()");
  console.log('PASS home / grouped search / late cover / missing poster title / source selection');
  phases.resourcePaging = true;
  await run(main, "document.querySelector('#btnAddSource').click();document.querySelector('#btnAddPanSearch').click()");
  await until(main, "!!document.querySelector('#panSourceDialog[open]')");
  await run(main, `(() => {
    document.querySelector('#panSourceName').value='测试网盘资源';
    document.querySelector('#panSourceBase').value='https://api.example';
    document.querySelector('#panSourceSearchPath').value='/search?q={q}&page={page}';
    document.querySelector('#panSourceLinkPath').value='/link';
    document.querySelector('#btnPanSourceSave').click();
  })()`);
  await until(main, "sourceLabel.textContent==='测试网盘资源' && siteLabel.textContent==='测试网盘资源' && homeGridHost.textContent.includes('仅支持搜索') && !document.querySelector('#panSourceDialog')");
  await run(main, `var q=document.querySelector('#searchInput');q.value='分页';q.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(main, "searchGridHost.querySelectorAll('.vcard').length===10 && searchHead.textContent.includes('已加载 10 / 共 15 条') && searchHead.textContent.includes('第 1/2 页') && srcChips.classList.contains('hidden') && !!document.querySelector('#searchLoadMore') && [...searchGridHost.querySelectorAll('.site-tag')].every(x=>x.textContent==='测试网盘资源')");
  await run(main, "document.querySelector('#searchLoadMore').click()");
  await until(main, "searchGridHost.querySelectorAll('.vcard').length===15 && searchHead.textContent.includes('已加载 15 / 共 15 条') && searchHead.textContent.includes('第 2/2 页') && !document.querySelector('#searchLoadMore') && searchGridHost.querySelector('.search-page-end')?.textContent.includes('全部 15')");
  phases.resourcePaging = false;
  const storedSources = profile({ op: 'get', key: 'tvbox_user_sources' });
  const storedActive = profile({ op: 'get', key: 'tvbox_active_source_idx' });
  assert(profile({ op: 'put', key: 'tvbox_user_sources', revision: storedSources.revision,
    value: [{ name: 'Node', url: 'builtin://node' }] }).ok);
  assert(profile({ op: 'put', key: 'tvbox_active_source_idx', revision: storedActive.revision, value: 0 }).ok);
  await main.loadURL(base+'/?boot=1');
  await checkHomePreview('Demo', '推荐首页');
  console.log('PASS configured pan search / pagination append / end state');
  const settings=windowForTest();
  await settings.loadURL(base+'/settings#tab=app');
  await until(settings,"!!document.querySelector('#opt-seekStep')");
  assert.equal(await run(settings,"document.querySelector('#opt-skipIntro,#opt-skipOutro')===null"),true);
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
  await run(settings,`var logLevel=document.querySelector('#selLogLevel');logLevel.value='debug';logLevel.dispatchEvent(new Event('change'))`);
  assert.equal(profile({op:'get',key:'tvboxw_settings'}).value.logLevel,'debug');
  await run(settings,"document.querySelector('#swLogEnabled').click()");
  assert.equal(profile({op:'get',key:'tvboxw_settings'}).value.logEnabled,false);
  await run(settings,"document.querySelector('#swLogEnabled').click()");
  assert.equal(profile({op:'get',key:'tvboxw_settings'}).value.logEnabled,true);
  assert.equal(await run(settings,"document.querySelector('#autoUpdateRow').classList.contains('hidden')"),true);
  await run(settings, "window.__gotoTab('pan/ali')");
  await until(settings, "provOverlay.classList.contains('open') && provTitle.textContent.includes('阿里云盘')");
  await run(settings, "provBody.querySelector('button').click()");
  await until(settings, "!!qrBox.querySelector('img')");
  assert.equal(await run(settings, "!!qrBox.querySelector('button')"), false);
  await until(settings, "qrBox.textContent.includes('已扫码')");
  await until(settings, "qrBox.textContent.includes('登录成功')");
  assert.equal(await run(settings, "provBody.querySelector('input').value"), '');
  await run(settings, "btnProvClose.click()");
  console.log('PASS AliPan auto QR polling / phone confirmation / saved account');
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
  await run(settings, "window.confirm=()=>true; __gotoTab('sites')");
  await until(settings, "siteList.children.length===2 && !btnSitesSave.disabled");
  // 启停、排序跨页签保留。保存发出后立即再改一项，先前的成功回包不应清掉新草稿。
  assert(await run(settings,`(() => {
    siteList.querySelector('input').click();
    siteList.querySelector('.prio-btns button:last-child').click();
    __gotoTab('app'); __gotoTab('sites');
    if (siteList.querySelector('.s-name').textContent !== 'b' || siteList.lastChild.querySelector('input').checked) return false;
    btnSitesSave.click(); btnSitesSave.click();
    siteList.lastChild.querySelector('input').click();
    return btnSitesSave.disabled && btnSitesReset.disabled && btnSitesSave.ariaBusy==='true';
  })()`));
  await until(settings, "!btnSitesSave.disabled && sitesCount.textContent.includes('未保存')");
  await until(main, "siteLabel.textContent==='b' && siteMenu.children.length===1");
  await checkHomePreview('b-0-1', '全部');
  assert.equal(phases.recommendedCategoryCalls,0,'已有首页推荐的站点不应请求分类');
  assert.equal(siteWrites,1);
  await run(settings, "btnSitesReset.click()");
  await until(settings, "!btnSitesReset.disabled && !sitesCount.textContent.includes('未保存')");
  await until(main, "siteMenu.children.length===2");
  await run(main, 'siteMenu.children[0].click()');
  await until(main, "homeGridHost.querySelector('.vname')?.textContent==='Demo'");
  await run(settings, "__gotoTab('app')");
  console.log('PASS site drafts / save lock / newer edits / live builtin updates');
  await run(settings,"document.querySelector('#appSrcName').value='临时站点';document.querySelector('#appSrcUrl').value='drpy-corpus://';document.querySelector('#btnAppSrcAdd').click()");
  await until(main,"document.querySelector('#sourceMenu').textContent.includes('临时站点')");
  // 于旧首页请求和新源配置之间插入跨窗切换，强制旧请求在站点置空时返回。
  await run(main,`(() => {
    navHome.click();
    const original=window.fetch;
    window.fetch=(url,opts) => {
      if (url.endsWith('/home')) return new Promise(resolve=>window.finishHome=()=>resolve(Response.json({list:[{vod_id:'old',vod_name:'旧站点'}]})));
      if (url.startsWith('/api/ext/config?')) return new Promise(resolve=>window.finishSource=()=>{
        window.fetch=original;
        resolve(Response.json({sites:[]}));
      });
      return original(url,opts);
    };
    btnRefresh.click();
  })()`);
  await until(main, "!!window.finishHome");
  await run(settings, "srcListHost.lastChild.querySelector('button').click()");
  await until(main, "!!window.finishSource && siteBtn.disabled");
  await run(main, "finishHome(); new Promise(resolve=>setTimeout(resolve,0))");
  assert(await run(main, "!homeGridHost.querySelector('.vname') && !!homeGridHost.querySelector('[data-kind=src-loading]')"));
  await run(main, "finishSource()");
  await run(settings,"window.confirm=()=>true;document.querySelectorAll('#srcListHost .danger')[1].click()");
  await until(main,"!document.querySelector('#sourceMenu').textContent.includes('临时站点')");
  assert.equal(profile({op:'get',key:'tvbox_user_sources'}).value.length,1);
  console.log('PASS playback context / source synchronization');
  // QTM 多仓导入：设置中心填多仓地址，子仓展开为独立源。
  await run(settings, `document.querySelector('#appSrcUrl').value='http://127.0.0.1:${preferred}/多仓.json';
    document.querySelector('#btnWarehouseImport').click()`);
  for (let i=0;i<50 && profile({op:'get',key:'tvbox_user_sources'}).value.length<3;i++) await delay(100);
  assert.equal(profile({op:'get',key:'tvbox_user_sources'}).value.length,3);
  assert(profile({op:'put',key:'tvbox_active_source_idx',value:1,revision:profile({op:'get',key:'tvbox_active_source_idx'}).revision}).ok);
  await main.loadURL(base + '/?warehouse=1');
  await until(main, "document.querySelector('#sourceLabel').textContent==='第一仓' && document.querySelector('#siteLabel').textContent==='示例站'");
  await checkHomePreview('CMS-8-1', '电影');
  const menuNames = "[...siteMenu.querySelectorAll('.di-name')].map(el=>el.textContent)";
  const expectedMenu = ['✓ 示例站','✓ 已适配站','✓ 仅分类站','🔒 安卓专用甲','🔒 安卓专用乙'];
  assert.deepEqual(await run(main, menuNames), expectedMenu);
  await run(main, 'siteMenu.children[3].click()');
  assert(await run(main, "siteLabel.textContent==='示例站' && toastHost.textContent.includes('安卓 JAR')"));
  // 走真实的本地 CMS 适配器，失败、格式错误与合法空首页不能互相混淆。
  const actions = "Array.from(document.querySelectorAll('#viewHome .site-actions button'))";
  const checkActions = async () => assert.deepEqual(await run(main, actions + '.map(b=>b.textContent)'), ['重新加载','切换站点','全网搜索']);
  phases.cmsHome = 'failed';
  await run(main, 'siteMenu.children[0].click()');
  await until(main, "homeNotice.querySelector('.cache-notice')?.textContent.includes('HTTP 503')");
  assert(await run(main, "homeGridHost.querySelector('.vname')?.textContent==='CMS-8-1' && infiniteSentinel.classList.contains('hidden')"));
  // 相同故障，清除缓存后应明确显示错误，不能借用其他站点的影片。
  await run(main, "localStorage.removeItem('tvboxw_home_cache_v1'); homeNotice.querySelector('.cache-notice button').click()");
  await until(main, "homeNotice.querySelector('.site-error')?.textContent.includes('HTTP 503')");
  console.log('PASS cached first category on 503 / cache disabled without valid snapshot');
  assert(await run(main, "homeNotice.textContent.includes('站点请求失败') && !homeGridHost.querySelector('.empty')"));
  await checkActions();
  phases.cmsHome = 'invalid';
  await run(main, actions + '[0].click()');
  await until(main, "homeNotice.textContent.includes('站点数据解析失败')");
  phases.cmsHome = 'empty';
  await run(main, actions + '[0].click()');
  await until(main, "homeGridHost.querySelector('.empty')?.textContent.includes('该站点首页暂无推荐内容')");
  assert(await run(main, "!homeNotice.querySelector('.site-error') && !categoryBar.childElementCount"));
  await checkActions();
  await run(main, actions + '[1].click()');
  assert(await run(main, "siteDrop.classList.contains('open')"));
  await run(main, "siteBtn.click();" + actions + '[2].click()');
  assert(await run(main, "navSearch.classList.contains('active') && document.activeElement===searchInput"));
  delete phases.cmsHome;
  await run(main, 'navHome.click();' + actions + '[0].click()');
  await checkHomePreview('CMS-8-1', '电影');
  console.log('PASS CMS request / parse failure / empty home / picker / search focus / reload');
  // 模拟旧版记住了安卓专用站。缓存启动也应优先选择可用站，并正常恢复用户选择的已适配站。
  const key = 'tvbox_active_site_key';
  assert(profile({ op: 'put', key, value: 'jar2', revision: profile({ op: 'get', key }).revision }).ok);
  await main.loadURL(base + '/?cachedSites=1');
  await until(main, "siteLabel.textContent==='示例站'");
  assert.deepEqual(await run(main, menuNames), expectedMenu);
  await run(main, 'siteMenu.children[1].click()');
  await main.loadURL(base + '/?savedSite=1');
  await until(main, "siteLabel.textContent==='已适配站'");
  await checkHomePreview('douban-10-1', '内地');
  console.log('PASS first category previews for native Node / CMS / mapped Android sites');
  console.log('PASS unsupported Android sites last / cached startup / adapted site selection');
  // 没有首页推荐的源直接进入首个分类；首分类为空时停留在该分类，不再探测其他分类。
  await run(main, `(() => {
    const fetchPage = window.fetch;
    window.previewCalls = [];
    window.restorePreview = () => { window.fetch = fetchPage; };
    window.fetch = (url,opts) => {
      if (!url.includes('/emptyHome/category')) return fetchPage(url,opts);
      const {tid} = JSON.parse(opts.body);
      previewCalls.push(tid);
      if (tid === 'tv') return Promise.resolve(Response.json(previewCalls.length===1 ? {error:'站点拒绝了列表请求（HTTP 403）'} : {list:[]}));
      return fetchPage(url,opts);
    };
    siteMenu.children[2].click();
  })()`);
  await until(main, "homeNotice.querySelector('.site-error')?.textContent.includes('403')");
  assert(await run(main, "!homeGridHost.querySelector('.empty')"));
  await run(main, "Array.from(homeNotice.querySelectorAll('button')).find(b=>b.textContent==='切换站点').click()");
  assert(await run(main, "siteDrop.classList.contains('open')"));
  await run(main, "siteBtn.click();homeNotice.querySelector('.site-error button').click()");
  await until(main, "homeGridHost.querySelector('.empty')?.textContent.includes('该分类下暂无内容')");
  await checkActions();
  assert.deepEqual(await run(main, 'previewCalls'), ['tv','tv']);
  assert(await run(main, "!homeNotice.querySelector('.site-error')"));
  console.log('PASS category access error / site picker / retry same category / genuine empty list');
  assert(await run(main, "![...categoryBar.children].some(x=>x.textContent==='推荐首页') && categoryBar.querySelector('.active')?.textContent==='电视剧'"));
  assert(await run(main, "!homeGridHost.textContent.includes('重试推荐') && !homeGridHost.querySelector('.vname')"));
  await run(main, "restorePreview();categoryBar.children[1].click()");
  await until(main, "homeGridHost.querySelector('.vname')?.textContent==='影片1'");
  assert(await run(main, "categoryBar.querySelector('.active').textContent==='电影'"));
  const yearRow = "filterPanel.querySelector('[data-key=year]')";
  const japan = "filterPanel.querySelector('[data-key=country] .fval:last-child')";
  assert(await run(main, "!filterPanel.classList.contains('hidden') && filterPanel.children.length===2"));
  assert(await run(main, yearRow + ".querySelector('.fval:last-child').offsetWidth>0"));
  assert(await run(main, yearRow + ".querySelector('.fmore').getAttribute('aria-expanded')==='true'"));
  await run(main, yearRow + ".querySelector('.fmore').click()");
  assert(await run(main, yearRow + ".querySelector('.fval:last-child').hidden"));
  await run(main, yearRow + ".querySelector('.fmore').click()");
  assert(await run(main, yearRow + ".querySelector('.fval:last-child').offsetWidth>0"));
  await run(main, yearRow + ".querySelector('.fval:last-child').click()");
  await until(main, "homeGridHost.querySelector('.vname')?.textContent==='影片12015'");
  assert(await run(main, yearRow + ".querySelector('.fval:last-child').offsetWidth>0"));
  await run(main, japan + ".click()");
  await until(main, "homeGridHost.querySelector('.vname')?.textContent==='影片12015jp'");
  await run(main, yearRow + ".querySelector('.fval.active').click()");
  await until(main, "homeGridHost.querySelector('.vname')?.textContent==='影片1jp'");
  assert(await run(main, japan + ".ariaPressed==='true'"));
  console.log('PASS category filters / expansion / combination / reset one filter');
  console.log('PASS empty home hides recommendation tab / opens first category / never scans other categories');
  // 分类接口没有 pagecount 时按滑动继续加载；重复页返回相同条目时停止，避免无限触发。
  await run(main, `(() => {
    const real = window.fetch;
    window.__scrollCalls = [];
    window.__restoreScroll = () => { window.fetch = real; };
    window.fetch = (url, opts) => {
      if (!String(url).includes('/emptyHome/category')) return real(url, opts);
      const { tid, pg } = JSON.parse(opts.body);
      const page = Number(pg) || 1;
      window.__scrollCalls.push([tid, page]);
      if (tid === 'tv') {
        const prefix = page === 1 ? 'A' : 'B';
        const list = Array.from({ length: 24 }, (_, i) => ({ vod_id: prefix + i, vod_name: '滚动' + prefix + i }));
        return Promise.resolve(Response.json({ list }));
      }
      return Promise.resolve(Response.json({
        pagecount: 2,
        list: Array.from({ length: 24 }, (_, i) => ({ vod_id: 'C' + page + '-' + i, vod_name: '分页' + page + '-' + i }))
      }));
    };
    categoryBar.children[0].click();
  })()`);
  await until(main, "homeGridHost.querySelectorAll('.vcard').length===24 && [...homeGridHost.querySelectorAll('.vname')].some(x=>x.textContent==='滚动A23')");
  assert(await run(main, "!infiniteSentinel.classList.contains('hidden')"));
  await run(main, 'content.scrollTop=content.scrollHeight');
  await until(main, "homeGridHost.querySelectorAll('.vcard').length===48 && [...homeGridHost.querySelectorAll('.vname')].some(x=>x.textContent==='滚动B23')");
  await run(main, 'content.scrollTop=content.scrollHeight');
  await until(main, "window.__scrollCalls.some(x=>x[1]===3) && infiniteSentinel.classList.contains('hidden') && homeGridHost.querySelectorAll('.vcard').length===48");
  await run(main, 'window.__restoreScroll()');
  console.log('PASS infinite scroll loads pages without pagecount and stops on duplicate page');
  await run(main, 'categoryBar.children[1].click()');
  await until(main, "homeGridHost.querySelector('.vname')?.textContent==='影片1'");
  await run(main, `(() => {
    const real = window.fetch;
    window.restoreSearch = () => { window.fetch = real; };
    window.fetch = (url,opts) => !String(url).includes('/search') ? real(url,opts) : Promise.resolve(Response.json({
      list:[{vod_id:'msearch:1',vod_name:'影片1'},{vod_id:'vod',vod_name:'可播放结果'}]
    }));
    homeGridHost.querySelector('.vcard').click();
  })()`);
  await until(main, "searchInput.value==='影片1' && searchHead.textContent.includes('共 1 部')");
  assert(await run(main, "searchGridHost.querySelector('.vname').textContent==='可播放结果'"));
  await run(main, 'restoreSearch();navHome.click()');
  console.log('PASS msearch navigation cards search by title and do not reappear as playback choices');
  await until(settings, "document.querySelectorAll('#srcListHost .src-row').length===3");
  assert.equal(profile({op:'get',key:'tvbox_active_source_idx'}).value,1);
  await run(main, 'sourceMenu.children[2].click()');
  await until(main, "sourceLabel.textContent==='第二仓' && homeNotice.textContent.includes('暂无 Windows 版支持的站点')");
  assert(await run(main, "!siteBtn.disabled && !homeGridHost.childElementCount"));
  await run(settings, "document.querySelectorAll('#srcListHost .danger')[2].click();document.querySelectorAll('#srcListHost .danger')[1].click()");
  await until(main, "document.querySelector('#sourceLabel').textContent==='Node'");
  console.log('PASS multi-source URL preview / cancel / activate first source / cross-window sync');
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
  // QTM 播放窗口设置：设置中心开关经广播实时作用到播放窗口。
  const settingClick = selector => run(settings, 'document.querySelector(' + JSON.stringify(selector) + ').click()');
  await run(settings, "[...document.querySelectorAll('#playerUiOptions .setting-row')].find(r=>r.textContent.trim()==='显示截图').querySelector('.switch').click()");
  await until(player, "!btnShot.offsetWidth && btnPlay.offsetWidth>0");
  await run(settings, "[...document.querySelectorAll('#playerUiOptions button')].find(b=>b.textContent.includes('恢复播放窗口默认')).click()");
  await until(player, "btnShot.offsetWidth>0");
  console.log('PASS QTM live player-ui visibility / reset');
  // 上游 v1.7.48：点播放/暂停、静音图标只切换一次，不被舞台点击再切换回去。
  await run(player, "stage.dispatchEvent(new MouseEvent('mousemove', {bubbles:true}))");
  await until(player, "!document.querySelector('#ctrls').classList.contains('away') && !video.paused");
  await run(player, "video.click()");
  assert(await run(player, "video.paused"), '单击画面应暂停');
  for (let i = 0; i < 2; i++) {
    assert(await run(player, `(() => {
      const muted = video.muted;
      btnMute.querySelector('svg').dispatchEvent(new MouseEvent('click', {bubbles:true}));
      return video.muted !== muted && video.paused;
    })()`), '切换静音不应同时切换播放状态');
  }
  await run(player, "btnPlay.querySelector('svg').dispatchEvent(new MouseEvent('click', {bubbles:true}))");
  await until(player, "!video.paused");
  console.log('PASS play/pause and mute icon clicks toggle once');
  const prefs=()=>profile({op:'get',key:'tvboxw_settings'});
  const beforeVolume=prefs().revision;
  assert.equal(await run(player,`(() => {
    for(const v of [30,44,62,0]) {volSlider.value=v; volSlider.dispatchEvent(new Event('input'));}
    return video.muted && video.volume===0;
  })()`),true);
  assert.equal(prefs().revision,beforeVolume);
  await until(player,"window.tvboxNative.profile({op:'get',key:'tvboxw_settings'}).value.volume===0.62");
  assert.equal(prefs().revision,beforeVolume+1);
  assert.equal(prefs().value.muted,true);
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
  await run(main,"document.querySelector('#navHome').click()");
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
    // 1.9.22：松间/深海蓝导航常驻标题栏且在服务状态前，品牌点击不展开侧栏；暮色影院退回左侧栏原样
    const navPlace=await run(main,`(()=>{const nav=document.querySelector('.sidebar'),svc=document.querySelector('#svcStatus');
      return [nav.parentElement.className,nav.nextElementSibling===svc,document.querySelector('#brandToggle').title];})()`);
    if(skin==='cinema') {
      assert.equal(navPlace[0],'app','cinema nav should return to sidebar');
      await run(main,"document.body.classList.add('nav-hidden');document.querySelector('#brandToggle').click()");
      assert.equal(await run(main,"document.body.classList.contains('nav-hidden')"),false,'cinema brand should expand sidebar');
      await run(main,"document.body.classList.remove('nav-hidden')");
    } else {
      assert.equal(navPlace[0],'titlebar','top nav expected in '+skin);
      assert.equal(navPlace[1],true,'top nav should sit before service status in '+skin);
      await run(main,"document.body.classList.add('nav-hidden');document.querySelector('#brandToggle').click()");
      assert.equal(await run(main,"document.body.classList.contains('nav-hidden')"),true,'brand click must not toggle sidebar in '+skin);
      assert.equal(await run(main,"document.querySelector('#navHome').getBoundingClientRect().width>0"),true,'top nav stays visible in '+skin);
      await run(main,"document.body.classList.remove('nav-hidden')");
    }
    assert.equal(view[2],['cinema','journal'].includes(skin));
    assert.equal(view[0],true,'toolbar overflow in '+skin);
    if(skin==='cinema') assert.equal(view[3],'22px');
    if(skin==='journal') assert.equal(view[3],'20px');
    if(skin==='ocean') assert.equal(view[3],'15px');
    if(skin==='cinema') {
      await until(main,"document.querySelector('.focus-deck.framed')");
      await run(main,"btnAppearance.click();document.querySelector('#apBg [data-v=black]').click();btnApDone.click()");
      await until(settings,"document.body.classList.contains('ap-bg-black')");
      await until(player,"document.body.classList.contains('ap-bg-black')");
      assert.equal(await run(main,"document.body.classList.contains('ap-bg-light')"), false);
      await run(main,"btnAppearance.click();btnApReset.click();btnApDone.click()");
      await until(player,"!document.body.matches('.ap-bg-light,.ap-bg-black')");
    }
  }
  await run(main,"document.querySelector('#btnAppearance').click();document.querySelector('#apView [data-v=list]').click();document.querySelector('#btnApDone').click()");
  assert.equal(await run(main,"document.querySelector('#spotlight').offsetHeight"),0);
  await choose('journal');
  await main.loadURL(base+'/?restored=1');
  await until(main,"document.body.dataset.skin==='journal' && document.querySelector('.focus-index button')");
  assert.equal(await run(main,"document.body.classList.contains('ap-bg-light')"),true);
  console.log('PASS cinema default / cinema migration / three styles / small window nav / cover selection / live sync / isolated preferences / persistence');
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
  assert.equal(await run(failed, "btnFatalLogin.offsetWidth"), 0);
  assert.equal(phases.resolves, resolvesBefore);
  failed.destroy();
  console.log('PASS unavailable share / original link available / no playback request');
  await checkYueyueVerification(base);
  await checkQuarkTransferFailure(base);
  const locked = windowForTest(true);
  const lockedPayload = { ...payload, siteKey:'nodejs_woniu4k', siteName:'蜗牛|4K', vodId:'login-required', openedAt:Date.now() };
  const beforeLogin = phases.resolves;
  ipcMain.removeHandler('app:open-settings');
  ipcMain.handle('app:open-settings', (_e, anchor) => {
    assert.equal(anchor, 'pan/woniu4k');
    return run(settings, 'window.__gotoTab(' + JSON.stringify(anchor) + ')');
  });
  await locked.loadURL(base+'/player.html#p='+encodeURIComponent(Buffer.from(JSON.stringify(lockedPayload)).toString('base64')));
  await until(locked, "btnFatalLogin.offsetWidth>0");
  assert(await run(locked, "fatalTitle.textContent.includes('登录蜗牛影视') && fatalText.textContent.includes('网盘链接') && tbTitle.textContent==='测试影片'"));
  assert.equal(phases.loginDetails,1);
  assert.equal(phases.resolves,beforeLogin);
  assert(events.some(e=>e.site==='nodejs_woniu4k' && e.event==='detail_fail' && e.reason==='login'));
  await run(locked, 'btnFatalLogin.click()');
  await until(settings, "provTitle.textContent.includes('蜗牛影视') && provOverlay.classList.contains('open')");
  await settingClick('#btnProvClose');
  phases.loginComplete=true;
  await run(locked,'btnFatalRetry.click()');
  await until(locked,"video.currentTime>0 && !btnFatalLogin.offsetWidth");
  assert.equal(phases.loginDetails,2);
  locked.destroy();
  console.log('PASS explicit login gate / no blind retry / correct account / retry after login');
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
  await run(player,"volSlider.value=37;volSlider.dispatchEvent(new Event('input'))");
  const closed = once(player, 'closed');
  player.close();
  await closed;
  assert.equal(prefs().value.volume,0.37);
  assert.equal(prefs().value.muted,false);
  console.log('PASS immediate volume change / debounced preference / close flush');
  await delay(100);
  assert(events.some(e => e.session === recovered.session && e.event === 'play_end' && e.kind === 'close'));
  console.log('PASS login failure skips retry / same episode fallback / window close diagnostics');
  phases.rejectLogin = false;
  await checkSkipSegments(base, profile, settings);
  if (process.env.TVBOX_TEST_NEXT) {
    const key = 'tvboxw_settings';
    const saved = profile({ op: 'get', key });
    const put = value => assert(profile({ op: 'put', key, revision: profile({ op: 'get', key }).revision, value }).ok);
    const movie = windowForTest(true);
    phases.movie = fs.readFileSync(process.env.TVBOX_TEST_NEXT);
    phases.nativeNext = [];
    const start = events.length;
    const eps = [{ name: '052.mp4', id: 'native1' }, { name: '053.mp4', id: 'native2' }];
    const args = { ...payload, mode: 'play', vodId: 'native-next', openedAt: Date.now(),
      startSeek: 8, ep: eps[0], lines: [{ name: '夸克原画', eps }] };
    try {
      put({ ...saved.value, playerEngine: 'mpv', muted: true, autoNext: true, nextDelay: 0 });
      await movie.loadURL(base + '/player.html?v=native-next#p=' + encodeURIComponent(Buffer.from(JSON.stringify(args)).toString('base64')));
      await until(movie, "document.querySelector('.mpv-output') && !video.seeking && video.currentTime>8.2");
      // 网关写满缓存到播放器收到确认之间仍可取消，等待播放窗口确认预读完成再跳转。
      await run(movie, 'btnInfo.click()');
      // 原生缓存上限为 60 秒时，需要先观察至少 5 秒，再限速预读约 4.2 MiB。
      await until(movie, "playInfo.innerText.includes('下一集已缓存')", 200);
      assert.equal(local('gateway/stream-cache').pushStreamCache.get('/spider/push/proxy/quark/native2.mp4')?.bytes, phases.movie.length);
      assert.equal(phases.nativeNext.length, 2);
      await run(movie, 'btnInfo.click();video.currentTime=video.duration-1.2');
      await until(movie, "tbTitle.textContent.includes('053.mp4') && video.currentTime>0.25 && video.currentTime<5 && !video.paused && !document.querySelector('.episode-frame')");
      const next = events.slice(start).find(e => e.epIndex === 1 && e.event === 'play_ok');
      const frame = events.slice(start).find(e => e.epIndex === 1 && e.event === 'first_frame');
      assert.equal(next?.preparedBytes, phases.movie.length);
      assert.equal(phases.nativeNext.length, 2);
      assert(!events.slice(start).some(e => e.event === 'mpv_error' || e.event === 'play_fail'));
      assert(frame && await run(movie, "!!document.querySelector('.mpv-output') && !loadingBox.offsetWidth"));
      console.log('PASS libmpv 89s MP4 / Quark automatic next / no upstream read on switch',
        { preparedBytes: next.preparedBytes, mediaMs: next.mediaMs, frameMs: frame.frameMs });
    } finally { movie.destroy(); phases.movie = null; put(saved.value); }
  }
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
      // 原生内核同步替换按钮图标，必须从图标内部派发，直接 btnPlay.click() 覆盖不到（上游 v1.7.48）。
      const clickIcon = selector => run(movie, `(() => {
        document.querySelector('#btnPlay ${selector}').dispatchEvent(new MouseEvent('click', {bubbles:true}));
        return video.paused;
      })()`);
      assert.equal(await clickIcon('rect'), true, '单击暂停图标应保持暂停');
      await run(movie,"video.currentTime=2.5");
      await until(movie,"!document.querySelector('video').seeking && document.querySelector('video').currentTime>=2.4");
      await run(movie,"document.querySelector('#btnInfo').click()");
      assert.equal(await clickIcon('path'), false, '单击播放图标应恢复播放');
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
  assert.equal(await count('#recentShelf .shelf-record'), 0);
  assert(await run(main, "recentShelf.hidden && historyBadge.textContent==='2'"));
  await click('#btnAppearance');
  await click('[data-k=showShelf]');
  await click('#btnApDone');
  assert.equal(await count('#recentShelf .shelf-record'), 2);
  await main.loadURL(base+'/?history=restored');
  await until(main, "!recentShelf.hidden && recentShelf.querySelectorAll('.shelf-record').length === 2");
  assert.deepEqual(stored().value, sample);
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
