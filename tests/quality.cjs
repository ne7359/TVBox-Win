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
let checkResume=false;
const cdn = http.createServer((req,res)=>{
  const name=path.basename(req.url);
  if(name==='broken.m3u8') return res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'})
    .end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmissing.ts\n#EXT-X-ENDLIST\n');
  if (!/^(master|index[01])\.m3u8$|^s[01]_\d+\.ts$/.test(name)) return res.writeHead(404).end();
  if (checkResume && name.endsWith('.ts')) fragments.push(name);
  const data=fs.readFileSync(path.join(dir,name));
  res.writeHead(200,{'content-type':name.endsWith('.ts')?'video/mp2t':'application/vnd.apple.mpegurl'});
  if(checkResume && name.endsWith('.ts')) setTimeout(()=>res.end(data),210);
  else res.end(data);
});
const backend = http.createServer(async(req,res)=>{
  const parts=[];
  for await (const part of req) parts.push(part);
  const item=JSON.parse(Buffer.concat(parts).toString()||'{}');
  if (req.url.endsWith('/play')) requested.push(item.id);
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({url:'http://127.0.0.1:'+cdn.address().port+'/'+item.id}));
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
  ipcMain.handle('app:hls-needs-gateway',()=>false);
  ipcMain.handle('app:log-diagnostic',()=>true);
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
