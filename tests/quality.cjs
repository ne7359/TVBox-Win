'use strict';
// The same multi-variant fixture exercises both engines and the actual control bar.
const { app, BrowserWindow, ipcMain, session, protocol } = require('electron');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict');
const project = process.env.TVBOX_TEST_ARCHIVE || path.resolve(__dirname,'..');
const dir = process.env.TVBOX_TEST_HLS;
const root = fs.mkdtempSync(path.join(dir,'profile-'));
app.setPath('userData',root);
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.disableHardwareAcceleration();
app.on('window-all-closed',()=>{});
process.env.TVBOX_PRELOAD_AUTOSTART='0';
const local = name => require(path.join(project,'main',name));
const protocolHandler = local('protocol');
protocolHandler.register(protocol);
const gateway = local('server');
const mpv = local('mpv');
const transport = require(path.join(project,'lib/transport'));
const requested=[];
const fragments=[];
const nextReads = [];
const manualReads = [];
const resumeReads = [];
const unchanged = [];
const playEvents = [];
const movieReads = [];
let checkResume=false;
let holdLast;
let forceGateway = false;
let pacedAt = 0, finishPaced;
const internal = '/spider/test/3/proxy/hls';
const verificationPath = '/spider/wexYueYue/3/proxy/yueyue/m3u8?test.m3u8';
const privateFields = { 'X-Fixture-Mode': 'episode', Cookie: 'fixture=only', Referer: 'https://fixture.test/' };
const cdn = http.createServer((req,res)=>{
  const name=path.basename(req.url);
  if (/^(?:paced|early)(?:\.m3u8|_\d{2,3}\.ts)$/.test(name)) {
    const data=fs.readFileSync(path.join(dir,name));
    if (name.endsWith('.m3u8')) return res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'}).end(data);
    const send = () => res.writeHead(200,{'content-type':'video/mp2t','content-length':data.length}).end(data);
    // 固定所有并行连接的总交付速度，短片保留最后几片以验证未到片尾即可预读。
    const early = name.startsWith('early');
    if (!early && +name.slice(6,8)>=42) return finishPaced.promise.then(send);
    pacedAt = Math.max(pacedAt,Date.now()) + (early ? 150 : 220);
    return setTimeout(send, pacedAt-Date.now());
  }
  if (req.url.startsWith('/private/') && (req.headers['x-fixture-mode'] !== 'episode' ||
      req.headers.cookie !== 'fixture=only' || req.headers.referer !== privateFields.Referer)) return res.writeHead(403).end();
  if (name==='episode.mp4') {
    const data=fs.readFileSync(path.join(dir,name));
    const range=/^bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start=Number(range?.[1]||0), end=Math.min(data.length-1,Number(range?.[2]||data.length-1));
    if (req.url.startsWith('/second/')) movieReads.push([start,end]);
    return res.writeHead(range ? 206 : 200,{'content-type':'video/mp4','content-length':end-start+1,
      ...(range && {'content-range':'bytes '+start+'-'+end+'/'+data.length})}).end(data.subarray(start,end+1));
  }
  if (req.url.includes('/next/')) nextReads.push(name);
  if (req.url.includes('/resume-next/')) resumeReads.push(name);
  if (req.url.includes('/manual/')) {
    if (name.endsWith('.ts')) {
      const etag = '"' + name + '"';
      res.setHeader('ETag',etag);
      if (req.headers['if-none-match'] === etag) {
        unchanged.push(name);
        return res.writeHead(304).end();
      }
    }
    manualReads.push(name);
  }
  if(name==='broken.m3u8') return res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'})
    .end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmissing.ts\n#EXT-X-ENDLIST\n');
  if (!/^(master|index[01])\.m3u8$|^s[01]_\d+\.ts$/.test(name)) return res.writeHead(404).end();
  if (checkResume && name.endsWith('.ts')) fragments.push(name);
  const data=fs.readFileSync(path.join(dir,name));
  res.writeHead(200,{'content-type':name.endsWith('.ts')?'video/mp2t':'application/vnd.apple.mpegurl'});
  if (holdLast && req.url.endsWith('/lead/s1_13.ts')) holdLast.promise.then(() => res.end(data));
  else if(checkResume && name.endsWith('.ts')) setTimeout(()=>res.end(data),210);
  else res.end(data);
});
const backend = http.createServer(async(req,res)=>{
  if (req.url===verificationPath) {
    return res.writeHead(403,{'X-TVBox-Playback-Error':'YUEYUE_VERIFICATION_REQUIRED'}).end();
  }
  if (req.url.startsWith(internal + '/')) return cdn.emit('request',req,res);
  const parts=[];
  for await (const part of req) parts.push(part);
  const item=JSON.parse(Buffer.concat(parts).toString()||'{}');
  if (req.url.endsWith('/play')) requested.push(item.id);
  res.writeHead(200,{'content-type':'application/json'});
  if (item.id === 'verify') return res.end(JSON.stringify({url:transport.ENGINE+verificationPath}));
  const source = item.id?.startsWith('pipe/') ? transport.ENGINE + internal : 'http://127.0.0.1:'+cdn.address().port;
  res.end(JSON.stringify({url:source+'/'+item.id, ...(item.id?.startsWith('private/') && {header:privateFields})}));
});
async function test(){
  cdn.listen(0,'127.0.0.1');
  await once(cdn,'listening');
  backend.listen(transport.socketPath(transport.ENGINE));
  await once(backend,'listening');
  await gateway.startServer({dataRoot:root});
  protocolHandler.install(session.defaultSession);
  mpv.init(ipcMain,root);
  const profile=local('profile').profile(root);
  ipcMain.on('app:profile',(e,r)=>{e.returnValue=profile(r);});
  ipcMain.handle('app:hls-needs-gateway',()=>forceGateway);
  ipcMain.handle('app:log-diagnostic',(_, data)=>{ playEvents.push(data); return true; });
  ipcMain.handle('app:set-titlebar-theme',()=>{});
  for (const playerEngine of ['mpv','browser']) {
    const key='tvboxw_settings';
    profile({op:'put',key,revision:profile({op:'get',key}).revision,
      value:{playerEngine,volume:0,muted:true,playerControls:{mode:'always'}}});
    const eps=[{name:'多档',id:'master.m3u8'},{name:'单档',id:'index0.m3u8'}];
    const payload={siteKey:'test',siteName:'演示片源',vodId:playerEngine,vod:{vod_name:'清晰度测试'},
      ep:eps[0],playUrl:'/api/spider/test/play',lines:[{name:'测试',eps}]};
    const win=new BrowserWindow({width:900,height:560,show:false,webPreferences:{
      preload:path.join(project,'main/preload.js'),sandbox:true,backgroundThrottling:false}});
    const run=code=>win.webContents.executeJavaScript(code,true);
    win.webContents.on('console-message',e=>{if(e.level==='error') console.error(e.message);});
    const status=()=>run('JSON.stringify({time:video.currentTime,w:video.videoWidth,paused:video.paused,quality:btnQuality.outerHTML,options:qualityMenu.textContent,error:fatalBox.innerText})');
    const until=async check=>{
      for(let i=0;i<130;i++) { if(await run(check)) return; await delay(70); }
      throw Error(playerEngine+' timeout '+check+' '+await status());
    };
    try {
      await win.loadURL('tvbox://app/player.html#p='+encodeURIComponent(Buffer.from(JSON.stringify(payload)).toString('base64')));
      await until('video.currentTime>.5 && btnQuality.offsetWidth');
      assert.equal(await run("!!document.querySelector('.mpv-output')"),playerEngine==='mpv');
      assert.equal(await run('btnAudio.offsetWidth'),0);
      await run('btnQuality.click()');
      assert(await run("qualityMenu.getBoundingClientRect().right <= sidePanel.getBoundingClientRect().left"));
      const labels=await run("[...qualityMenu.querySelectorAll('button .grow')].map(el=>el.textContent)");
      assert.deepEqual(labels,['自动','360p','180p']);
      const select=i=>run("qualityMenu.querySelectorAll('button')["+i+"].click()");
      await select(2);
      await until("video.videoHeight===180 && btnQuality.textContent==='180p' && video.currentTime>1.1");
      assert.equal(await run("btnQuality.getAttribute('aria-expanded')"),'false');
      const paused=await run("video.pause();btnQuality.click();video.currentTime");
      await select(1);
      await until("btnQuality.textContent==='360p' && video.paused");
      await delay(500);
      assert(await run('video.paused && Math.abs(video.currentTime-'+paused+')<.7'),await status());
      await run('video.play();true');
      await until('video.videoHeight===360 && video.currentTime>'+ (paused+.4));
      await run('btnQuality.click()');
      await select(0);
      await until("btnQuality.textContent==='清晰度'");
      await run('btnQuality.click();btnNext.click()');
      await until("document.title.includes('单档') && video.currentTime>.2 && video.videoHeight===180 && !btnQuality.offsetWidth && !qualityMenu.offsetWidth");
      console.log('PASS',playerEngine,'HLS variants, resolution, pause, resume, auto and single-level cleanup');
      movieReads.length=0;
      const files=[{name:'前集',id:'first/episode.mp4'},{name:'后集',id:'second/episode.mp4'}];
      const direct={...payload,vodId:'direct-'+playerEngine,startSeek:8,ep:files[0],lines:[{name:'直链',eps:files}]};
      await win.loadURL('tvbox://app/player.html?v=file#p='+encodeURIComponent(Buffer.from(JSON.stringify(direct)).toString('base64')));
      await until('video.currentTime>8.25 && !video.seeking && !video.paused');
      await run('btnInfo.click()');
      for(let i=0;i<150;i++) {
        if(await run("playInfo.innerText.includes('下一集已缓存')")) break;
        await delay(100);
      }
      assert.equal(movieReads.length,2);
      assert(await run("playInfo.innerText.includes('下一集已缓存')"));
      await run('btnInfo.click()');
      const opening = playEvents.length;
      await run('btnNext.click()');
      await until("document.title.includes('后集') && video.currentTime>0.5 && video.currentTime<5 && video.videoHeight===144");
      assert.equal(await run("!!document.querySelector('.mpv-output')"),playerEngine==='mpv');
      assert(playEvents.slice(opening).some(e=>e.event==='play_ok' && e.preparedBytes===fs.statSync(path.join(dir,'episode.mp4')).size));
      assert.equal(movieReads.length,2,JSON.stringify(movieReads));
      console.log('PASS',playerEngine,'direct MP4 / no upstream video or metadata request on switch');
      if (playerEngine==='browser') {
        const resume={...payload, vodId:'resume', startSeek:12.5, ep:eps[1], lines:[{name:'测试',eps:[eps[1]]}]};
        checkResume=true;
        await win.loadURL('tvbox://app/player.html?v=resume#p='+encodeURIComponent(Buffer.from(JSON.stringify(resume)).toString('base64')));
        await until('video.currentTime>14.6 && !video.seeking && video.getVideoPlaybackQuality().totalVideoFrames>25');
        checkResume=false;
        assert.equal(fragments[0],'s0_06.ts',fragments.join(','));
        assert.equal(new Set(fragments).size,fragments.length,fragments.join(','));
        assert(fragments.length>=4);
        console.log('PASS HLS resume starts with target fragment and reuses upcoming fragments',fragments.join(','));
        const lines=['missing.m3u8','broken.m3u8','index1.m3u8'].map((id,i)=>({name:'线路'+i,eps:[{id,name:'正片'}]}));
        const retry={...payload,vodId:'retry',lines,ep:lines[0].eps[0]};
        requested.length=0;
        await win.loadURL('tvbox://app/player.html?v=retry#p='+encodeURIComponent(Buffer.from(JSON.stringify(retry)).toString('base64')));
        await until("video.currentTime>.3 && video.videoHeight===360");
        assert.deepEqual(requested,['missing.m3u8','broken.m3u8','index1.m3u8']);
        console.log('PASS missing VOD playlist / missing first segment / same episode fallback');
      }
      // 真实解码切集，检查第一集播放期间只取目标分片，切集后不再向片源请求这些数据。
      const cases = playerEngine === 'mpv' ? [['mpv',''],['mpv','private/'],['mpv','pipe/']]
        : [['browser',''],['auto',''],['auto','routed/']];
      for (const [preference, prefix] of cases) {
        forceGateway = prefix === 'routed/';
        const skipIntro = preference === 'mpv' ? 0 : 12;
        nextReads.length = 0;
        if (preference === 'mpv') holdLast = Promise.withResolvers();
        const nextEps = [{name:'第一集',id:prefix+'lead/index1.m3u8'}, {name:'第二集',id:prefix+'next/index0.m3u8'}];
        const series = { ...payload, vodId:'hls-preload-'+preference+prefix, startSeek: 6, ep:nextEps[0], lines:[{name:'连播',eps:nextEps}] };
        const { skipResourceKey } = await import('../renderer/js/player/skip-segments.js');
        const skip = await skipResourceKey(series, series.playUrl);
        profile({op:'put',key:'tvboxw_skips',revision:profile({op:'get',key:'tvboxw_skips'}).revision,
          value:skipIntro ? {[skip]:{skipIntro,skipOutro:0}} : {}});
        profile({op:'put',key,revision:profile({op:'get',key}).revision,value:{playerEngine:preference,volume:0,muted:true,autoNext:true,nextDelay:0}});
        requested.length=0;
        await win.loadURL('tvbox://app/player.html?v=preload-'+preference+prefix+'#p='+encodeURIComponent(Buffer.from(JSON.stringify(series)).toString('base64')));
        await until('video.currentTime>=6 && !video.seeking && !video.paused');
        if (holdLast) {
          const pos = await run('video.currentTime');
          await until('video.currentTime>'+ (pos+0.7));
          assert.deepEqual(requested, [nextEps[0].id]);
          assert.equal(nextReads.length,0);
          holdLast.resolve();
          holdLast = null;
        }
        await run('btnInfo.click()');
        await until("playInfo.innerText.includes('下一集已缓存')");
        assert.equal(await run("playInfo.innerText.includes('本机网关')"),!!prefix,prefix);
        const prepared = ['index0.m3u8', ...[0,1,2].map(i=>'s0_0'+(i+skipIntro/2)+'.ts')];
        if (preference === 'auto') prepared.push('s0_00.ts', 's0_01.ts');
        assert.deepEqual(nextReads, prepared);
        assert(await run("document.title.includes('第一集') && !video.paused && !video.seeking && video.readyState>=3"));
        if (preference === 'browser') {
          // 两分钟停顿未使地址过期，但模拟内存缓存已被回收，不能再次请求 /play。
          const pausedAt = await run("new Promise(resolve=>{video.addEventListener('pause',()=>resolve(video.currentTime),{once:true});video.pause()})");
          nextReads.length = 0;
          await run('window.originalNow=Date.now; Date.now=()=>originalNow()+120000; true');
          const cache = local('gateway/episode-cache');
          cache.stopAll();
          await delay(300);
          assert.deepEqual(nextReads,[]);
          await run('video.play();true');
          await until('!video.paused && video.currentTime>'+(pausedAt+1));
          assert.deepEqual(nextReads,[]);
          for(let i=0;i<100 && (nextReads.length<4 || cache.usage().active);i++) await delay(80);
          assert.deepEqual(nextReads,prepared);
          assert.deepEqual(requested,nextEps.map(e=>e.id));
          await delay(120);
          console.log('PASS browser resume / evicted media restored without new play URL');
        }
        const beforeNext = playEvents.length;
        await run(preference === 'auto' ? 'btnInfo.click();video.currentTime=video.duration-1.5' : 'btnInfo.click();btnNext.click()');
        await until("document.title.includes('第二集') && !video.seeking && video.videoHeight===180 && video.currentTime>"+(skipIntro+.3));
        const transitions = playEvents.slice(beforeNext);
        assert(transitions.some(e=>e.event==='play_ok' && e.preparedBytes>0),JSON.stringify(transitions));
        assert(!transitions.some(e=>['mpv_fallback','mpv_error','play_fail'].includes(e.event)));
        assert.equal(await run("!!document.querySelector('.mpv-output')"),preference!=='browser');
        if (prefix) {
          await run('btnInfo.click()');
          await until("playInfo.innerText.includes('本机网关')");
          await run('btnInfo.click()');
        }
        if (preference === 'mpv') {
          await run('video.currentTime=5.6');
          await until('video.currentTime>6.4 && !video.seeking && !video.paused && video.videoHeight===180');
          assert(nextReads.includes('s0_03.ts'));
        }
        for(const name of prepared) assert.equal(nextReads.filter(x=>x===name).length,1,nextReads.join(','));
        console.log('PASS',preference,prefix||'public','HLS next / skip',skipIntro,'/ original requests',nextReads.join(','));
      }
      if (playerEngine==='mpv') {
        finishPaced = Promise.withResolvers();
        nextReads.length = 0;
        const pair = [{name:'未满缓冲',id:'paced.m3u8'}, {name:'提前预读',id:'next/index0.m3u8'}];
        const paced = {...payload,vodId:'adaptive',startSeek:8,ep:pair[0],lines:[{name:'变速',eps:pair}]};
        await win.loadURL('tvbox://app/player.html?v=adaptive#p='+encodeURIComponent(Buffer.from(JSON.stringify(paced)).toString('base64')));
        await until("document.querySelector('.mpv-output') && !video.seeking && video.currentTime>=8 && !video.paused");
        await run('btnInfo.click()');
        const began = await run('video.currentTime');
        await until('video.currentTime>'+ (began+2));
        assert.deepEqual(nextReads,[]);
        await until("playInfo.innerText.includes('限速预读') || playInfo.innerText.includes('下一集已缓存')");
        await until("playInfo.innerText.includes('下一集已缓存')");
        const partial = await run("({now:video.currentTime,edge:video.buffered.end(0),end:video.duration,ready:video.readyState})");
        assert(partial.edge<partial.end-1 && partial.now>began+4 && partial.ready>=3,JSON.stringify(partial));
        assert.deepEqual(nextReads,['index0.m3u8','s0_00.ts','s0_01.ts','s0_02.ts']);
        finishPaced.resolve();
        const mark = playEvents.length;
        await run('btnInfo.click();btnNext.click()');
        await until("document.title.includes('提前预读') && video.currentTime>.35 && video.currentTime<5 && video.videoHeight===180");
        assert(playEvents.slice(mark).some(e=>e.event==='play_ok' && e.preparedBytes>0));
        assert(playEvents.slice(mark).some(e=>e.event==='play_end' && e.stallMs===0));
        for (const path of nextReads.slice(0,4)) assert.equal(nextReads.filter(s=>path===s).length,1);
        console.log('PASS adaptive mpv HLS before end / no stalls or duplicate requests',JSON.stringify(partial));
        // 长片远离片尾，持续补充当前集分片的同时预读下一集，随后手动切换。
        const manualPair = [{name:'长片',id:'early.m3u8'}, {name:'手动下一集',id:'manual/index0.m3u8'}];
        const early = {...payload,vodId:'early-manual',startSeek:8,ep:manualPair[0],lines:[{name:'连播',eps:manualPair}]};
        await win.loadURL('tvbox://app/player.html?v=early#p='+encodeURIComponent(Buffer.from(JSON.stringify(early)).toString('base64')));
        await until("document.querySelector('.mpv-output') && video.currentTime>=8 && !video.paused && !video.seeking");
        await run('btnInfo.click()');
        const started = await run('video.currentTime');
        await until('video.currentTime>'+ (started+3));
        assert.deepEqual(manualReads, []);
        await until("playInfo.innerText.includes('限速预读') || playInfo.innerText.includes('下一集已缓存')");
        await until("playInfo.innerText.includes('下一集已缓存')");
        const ahead = await run('({now:video.currentTime,edge:video.buffered.end(0),end:video.duration,ready:video.readyState})');
        assert(ahead.end-ahead.now>120 && ahead.edge<ahead.end-1 && ahead.ready>=3,JSON.stringify(ahead));
        const prepared = ['index0.m3u8','s0_00.ts','s0_01.ts','s0_02.ts'];
        assert.deepEqual(manualReads,prepared);
        // 只推进窗口的缓存时钟，仍然由真实播放进度触发限速刷新。
        await run('window.realNow=Date.now; Date.now=()=>realNow()+28*60000; true');
        for(let i=0;i<150 && unchanged.length<3;i++) await delay(100);
        assert.deepEqual(unchanged,prepared.slice(1));
        await delay(250);
        assert.deepEqual(manualReads,[...prepared,'index0.m3u8']);
        // 跳过原缓存期限，手动切集必须使用新一批预读数据。
        await run('Date.now=()=>realNow()+31*60000; true');
        await delay(1100);
        assert(await run("playInfo.innerText.includes('下一集已缓存') && !video.paused && video.readyState>=3"));
        const click = playEvents.length;
        await run('btnInfo.click();btnNext.click()');
        await until("document.title.includes('手动下一集') && video.currentTime>.35 && video.currentTime<5 && video.videoHeight===180");
        assert(playEvents.slice(click).some(e=>e.event==='play_ok' && e.preparedBytes>0));
        assert(playEvents.slice(click).some(e=>e.event==='play_end' && e.stallMs===0));
        assert.deepEqual(unchanged,prepared.slice(1));
        assert.equal(manualReads.filter(s=>s===prepared[0]).length,2);
        for (const file of prepared.slice(1)) assert.equal(manualReads.filter(s=>file===s).length,1);
        console.log('PASS early MPV / renew at 28min / manual switch at 31min / no stalls or duplicate fragments',JSON.stringify(ahead));
        // 长暂停后本集直链和下集缓存都已过期。推进时钟并清空隔离测试网关的缓存，
        // 真实验证重新挂流、恢复到原位置和下一集预读的顺序。
        const following = [{name:'恢复当前集',id:'resume-now/index1.m3u8'}, {name:'恢复后下一集',id:'resume-next/index0.m3u8'}];
        const paused = {...payload,vodId:'long-pause',startSeek:6,ep:following[0],lines:[{name:'恢复',eps:following}]};
        requested.length=0;
        await win.loadURL('tvbox://app/player.html?v=paused#p='+encodeURIComponent(Buffer.from(JSON.stringify(paused)).toString('base64')));
        await until("document.querySelector('.mpv-output') && video.currentTime>=6 && !video.paused && !video.seeking");
        await run('btnInfo.click()');
        await until("playInfo.innerText.includes('下一集已缓存')");
        const pausedAt = await run('video.pause();window.normalClock=Date.now;Date.now=()=>normalClock()+7200000;video.currentTime');
        local('gateway/episode-cache').stopAll();
        const afterPause = playEvents.length;
        await delay(500);
        assert.deepEqual(requested,following.map(e=>e.id));
        assert.deepEqual(resumeReads,prepared);
        await run('video.play();true');
        await until('video.currentTime>'+ (pausedAt+1) +' && !video.paused && !video.seeking && video.readyState>=3');
        assert.deepEqual(requested,[following[0].id,following[1].id,following[0].id]);
        assert.deepEqual(resumeReads,prepared);
        await until("playInfo.innerText.includes('下一集已缓存')");
        assert.deepEqual(requested,[...following,...following].map(e=>e.id));
        assert.deepEqual(resumeReads,[...prepared,...prepared]);
        assert(playEvents.slice(afterPause).some(e=>e.event==='resume_refresh'));
        assert(await run('video.currentTime>'+ (pausedAt+3) +' && !video.paused && video.readyState>=3'));
        await run('btnInfo.click();btnNext.click()');
        await until("document.title.includes('恢复后下一集') && video.currentTime>.35 && video.currentTime<5 && video.videoHeight===180");
        assert(playEvents.slice(afterPause).some(e=>e.epIndex===1 && e.event==='play_ok' && e.preparedBytes>0));
        assert(playEvents.slice(afterPause).some(e=>e.epIndex===0 && e.event==='play_end' && e.kind==='change_episode' && !e.stalls));
        for (const file of prepared) assert.equal(resumeReads.filter(s=>file===s).length,2);
        console.log('PASS 2h pause / resume current MPV HLS first / rebuild expired next / reuse on switch');
        const ep = {id:'verify', name:'验证测试'};
        const check = {...payload,vodId:'check',ep,lines:[{name:'验证',eps:[ep]}]};
        requested.length=0;
        const start = playEvents.length;
        await win.loadURL('tvbox://app/player.html?v=verify#p='+encodeURIComponent(Buffer.from(JSON.stringify(check)).toString('base64')));
        await until("fatalBox.offsetWidth && fatalText.textContent.includes('验证')");
        assert.deepEqual(requested, ['verify']);
        assert(playEvents.slice(start).some(e=>e.event==='play_fail' && e.reason==='verification'));
        assert(!playEvents.slice(start).some(e=>e.event==='mpv_fallback'));
        console.log('PASS mpv gateway / preserve site verification without retry');
      }
    }finally{win.destroy();}
  }
}
function finish(code){
  mpv.stopAll();
  gateway.stopServer();
  for(const server of [backend,cdn]) {server.closeAllConnections();server.close();}
  app.exit(code);
}
app.whenReady().then(test).then(()=>finish(0),e=>{console.error(e);finish(1);});
