'use strict';
// Load the actual entry point in an isolated portable profile. The upstream
// test video is also served over a pipe so there should be no TCP listener
// anywhere in the process tree, including the simulated CDN.
const {app,BrowserWindow}=require('electron');
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const cp=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const assert=require('node:assert/strict');
const root=process.env.TVBOX_TEST_DIR,project=process.env.TVBOX_TEST_ARCHIVE;
assert(root && project && fs.existsSync(root));
app.setPath('userData',root);
Object.defineProperty(app,'isPackaged',{value:true});
process.env.PORTABLE_EXECUTABLE_DIR=root;
process.env.TVBOX_OUTBOUND_PROXY='off';
app.commandLine.appendSwitch('disable-background-networking');
if (process.env.TVBOX_TEST_DPI) app.commandLine.appendSwitch('force-device-scale-factor',process.env.TVBOX_TEST_DPI);
const audible=process.env.TVBOX_TEST_AUDIBLE==='1';
if (!audible) app.commandLine.appendSwitch('mute-audio');
else {
  const out=path.resolve(__dirname,'../dist/native-build');
  fs.mkdirSync(out,{recursive:true});
  cp.execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
    ['/nologo','/platform:x64','/out:'+path.join(out,'AudioMeter.exe'),path.join(__dirname,'AudioMeter.cs')],{windowsHide:true});
}
// libmpv is outside Chromium. Mute through the private fixture profile too.
require(path.join(project,'main/profile')).profile(path.join(root,'data'))({
  op:'put',key:'tvboxw_settings',revision:0,value:{muted:!audible,volume:audible?0.6:0,
    videoDecoder:process.env.TVBOX_TEST_DECODER||'auto',mpvCacheMiB:Number(process.env.TVBOX_TEST_CACHE)||0}
});
app.on('browser-window-created',(_e,w)=>{
  w.show=w.focus=w.moveTop=()=>{};
});
const video=fs.readFileSync(process.env.TVBOX_TEST_NATIVE);
const address='\\\\.\\pipe\\TVBoxWin-qa-'+require('node:crypto').randomUUID();
const cdn=http.createServer((req,res)=>{
  const r=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
  const a=Number(r?.[1]||0),b=Math.min(video.length-1,Number(r?.[2]||video.length-1));
  if(a>b)return res.writeHead(416).end();
  res.writeHead(206,{'content-type':'video/mp4','content-length':b-a+1,'content-range':'bytes '+a+'-'+b+'/'+video.length});
  res.end(video.subarray(a,b+1));
}).listen(address);
const transport=require(path.join(project,'lib/transport'));
const request=transport.request;
transport.request=(url,opts,cb)=>new URL(url).hostname==='fixture.invalid' ?
  http.request({...opts,agent:false,socketPath:address,path:'/fixture.mp4'},cb) : request(url,opts,cb);
const children=new Map();
let testHost,refills=[];
const spawn=cp.spawn;
cp.spawn=(file,args,opts)=>{
  const child=spawn(file,args,opts);
  children.set(child.pid,path.basename(file));
  if (process.env.TVBOX_TEST_REFILL && path.basename(file)==='TVBoxPlayer.exe') {
    testHost=child;
    require('node:readline').createInterface({input:child.stderr}).on('line',line=>{
      if(line.startsWith('{"kind":"refill"'))refills.push(JSON.parse(line));
    });
  }
  child.once('exit',()=>children.delete(child.pid));
  return child;
};
const simulateLoss=!!process.env.TVBOX_TEST_TEXTURE_LOSS;
let transfers=0;
if(simulateLoss) {
  const binding=require('electron').sharedTexture;
  const transfer=binding.sendSharedTexture.bind(binding);
  binding.sendSharedTexture=(...args)=>{
    if(++transfers===50) throw Error('simulated texture loss');
    return transfer(...args);
  };
}
require(path.join(project,'main/main.js'));
const windowOf=kind=>BrowserWindow.getAllWindows().find(w=>w.__kind===kind);
const run=(win,script)=>win.webContents.executeJavaScript(script,true);
async function until(check){
  for(let i=0;i<180;i++){if(await check())return;await delay(90);}
  throw Error('timeout '+check.toString());
}
async function test() {
  await until(()=>windowOf('main') && !windowOf('main').webContents.isLoading());
  const main=windowOf('main');
  const gpuInfo=await app.getGPUInfo('complete');
  console.log('Chromium GPU',gpuInfo.auxAttributes?.glRenderer,gpuInfo.gpuDevice.filter(g=>g.active).map(g=>g.deviceString));
  assert(main.webContents.getURL().startsWith('tvbox://app/'));
  await until(()=>run(main,"fetch('/health').then(r=>r.json()).then(x=>x.ok).catch(()=>false)"));
  const ep={name:'sample',id:'https://fixture.invalid/fixture.mp4'};
  const payload={siteKey:'push',siteName:'fixture',vodId:'boot',vod:{vod_name:'Test'},playUrl:'/api/spider/push/4/play',lines:[{name:'test',eps:[ep]}],ep};
  const fragment=encodeURIComponent(Buffer.from(JSON.stringify(payload)).toString('base64'));
  await run(main,"window.open('/player.html#p="+fragment+"','_blank');true");
  await until(()=>windowOf('player') && run(windowOf('player'),"!!document.querySelector('.mpv-output') && document.querySelector('video').currentTime > .2"));
  const player=windowOf('player');
  if(simulateLoss) {
    await until(()=>run(player,"document.querySelector('.mpv-output')?.dataset.surface==='rgbx' && document.querySelector('video').currentTime>2.4"));
    assert.equal(transfers,50);
    console.log('PASS simulated GPU transfer failure, continued with software rendering');
  }
  if(process.env.TVBOX_EXPECT_SURFACE) {
    await until(()=>run(player,"!!document.querySelector('.mpv-output')?.dataset.surface"));
    const surface=await run(player,"document.querySelector('.mpv-output').dataset.surface");
    assert.equal(surface,process.env.TVBOX_EXPECT_SURFACE);
  }
  const pids=new Set([process.pid,...app.getAppMetrics().map(x=>x.pid),...children.keys()]);
  assert([...children.values()].some(p=>p==='TVBoxPlayer.exe'));
  assert([...children.values()].some(p=>p.toLowerCase()==='electron.exe'));
  const sockets=cp.execFileSync('netstat.exe',['-ano'],{windowsHide:true,encoding:'utf8'}).split(/\r?\n/)
    .filter(l=>l.includes('LISTENING') && pids.has(Number(l.trim().split(/\s+/).at(-1))));
  console.log('PASS desktop startup, native player from real push/play, PID count',pids.size,'TCP listeners',sockets.length);
  assert.equal(sockets.length,0);
  await run(player,"document.querySelector('#btnInfo').click()");
  assert(await run(player,"document.querySelector('#playInfo').innerText.includes('libmpv')"));
  if(process.env.TVBOX_TEST_CACHE) {
    const panel=await run(player,"document.querySelector('#playInfo').innerText");
    console.log('decoder and cache',panel.split('\n').filter(v=>/libmpv|MiB$/.test(v)).slice(0,3));
    assert(panel.includes(process.env.TVBOX_TEST_CACHE+' MiB'));
    if(process.env.TVBOX_TEST_DECODER==='software')assert(panel.includes('软件解码'));
    if(process.env.TVBOX_TEST_DECODER==='d3d11va')assert(panel.includes('d3d11va-copy'));
  }
  if (process.env.TVBOX_TEST_REFILL) {
    for (const n of [4,6,0]) {
      testHost.stdin.write('refill '+n+'\n');
      await until(()=>refills.length>0);
      const result=refills.shift();
      assert(result.ok);
      console.log('PASS MPV refill',n,result.seconds);
      if(n) assert.equal(result.seconds,n);
      else assert(result.seconds<4);
    }
  }
  if (process.env.TVBOX_TEST_HDR) {
    await until(()=>run(player,"document.querySelector('#playInfo').innerText.includes('HDR · PQ')"));
    console.log('PASS PQ input detected, shared frame delivered');
  }
  if (process.env.TVBOX_TEST_PIP) {
    assert(await run(player,'document.pictureInPictureEnabled'));
    for(let i=0;i<2;i++) {
      await run(player,"document.querySelector('#video').requestPictureInPicture().then(()=>true)");
      await until(()=>run(player,"!!document.pictureInPictureElement && document.pictureInPictureElement.videoWidth>0"));
      await run(player,"document.exitPictureInPicture()");
      await until(()=>run(player,"!document.pictureInPictureElement && !document.querySelector('body > video[hidden]')"));
    }
    console.log('PASS actual PiP enter, exit, stream and element release x2');
  }
  if(process.env.TVBOX_TEST_SURFACE) await require('./surface.cjs')(player,root,until);
  if(process.env.TVBOX_BENCH_FPS) await require('./performance.cjs')(player,Number(process.env.TVBOX_BENCH_FPS));
  async function peak(label) {
    if(!audible)return;
    const pid=[...children].find(([,name])=>name==='TVBoxPlayer.exe')?.[0];
    assert(pid);
    await delay(270);
    const {stdout}=await require('node:util').promisify(cp.execFile)(
      path.resolve(__dirname,'../dist/native-build/AudioMeter.exe'),[String(pid)],{windowsHide:true,timeout:2500});
    const value=Number(stdout.trim());
    console.log('WASAPI peak',label,value,'pid',pid);
    if(label==='pause') assert.equal(value,0);
    else assert(value>0.00001);
  }
  if(process.env.TVBOX_TEST_NATIVE.endsWith('.mkv')){
    await peak('track 1');
    await run(player,"document.querySelector('#btnAudio').click()");
    assert.equal(await run(player,"document.querySelectorAll('#audioMenu .cm-item').length"),2);
    await run(player,"document.querySelectorAll('#audioMenu .cm-item')[1].click();document.querySelector('#btnSub').click();document.querySelector('#subMenu .cm-scroll .cm-item').click()");
    await until(()=>run(player,"document.querySelector('#playInfo').innerText.toLowerCase().includes('aac') && document.querySelector('#btnSub').title.includes('eng')"));
    await peak('track 2');
    await run(player,"document.querySelector('video').pause();document.querySelector('video').currentTime=23");
    await until(()=>run(player,"!document.querySelector('video').seeking && Math.abs(document.querySelector('video').currentTime-23)<0.5"));
    await delay(400);
    await peak('pause');
    const picture="document.querySelector('.mpv-output').toDataURL()";
    const sub=await run(player,picture);
    await run(player,"document.querySelector('#subMenu .cm-title span:last-child').click()");
    await delay(700);
    const plain=await run(player,picture);
    assert(sub!==plain,'subtitle must visibly change paused frame');
    await run(player,"(()=>{const input=document.querySelector('#subFileInput'), t=new DataTransfer();t.items.add(new File(['1\\n00:00:00,000 --> 00:00:28,500\\nNative external caption\\n'], 'test.srt'));input.files=t.files;input.dispatchEvent(new Event('change'))})()");
    await until(()=>run(player,"document.querySelector('#btnSub').title.includes('test.srt')"));
    await delay(600);
    assert(plain!==await run(player,picture),'external subtitle should render on the paused frame');
    console.log('PASS external SRT file rendering');
    await run(player,"document.querySelector('video').playbackRate=1.5;document.querySelector('video').play()");
    await until(()=>run(player,"document.querySelector('video').currentTime>23.4"));
    await peak('resume');
    console.log('PASS native audio switch, rendered and disabled embedded subtitles, 23s seek, 1.5x playback');
  }
  if (process.env.TVBOX_TEST_SKIP) {
    // 使用测试管道内的 32 秒 MP4，走真实的 mpv 控制与反馈。
    await run(player, `video.pause(); btnSkip.click();
      const inputs=document.querySelectorAll('#skipMenu .cm-input'); inputs[0].value='8'; inputs[1].value='6';
      [...document.querySelectorAll('#skipMenu .cm-item')].find(b=>b.textContent==='保存手动时间').click(); video.currentTime=8; video.play();`);
    await until(()=>run(player, "!video.seeking && Math.abs(video.currentTime-8)<1.5"));
    await run(player, "video.currentTime=video.duration-4;video.play()");
    await until(()=>run(player, "video.paused && !endedOverlay.classList.contains('hidden')"));
    await run(player, 'btnReplay.click()');
    await until(()=>run(player, '!video.paused && !video.seeking && video.currentTime>=7.9 && video.currentTime<11'));
    await run(player, 'video.currentTime=2');
    await until(()=>run(player, '!video.seeking && video.currentTime>2.4 && video.currentTime<4'));
    console.log('PASS libmpv intro, auto outro, replay and manual seek back into opening');
  }
  if (process.env.TVBOX_TEST_RECOVERY) {
    const crash=async()=>{
      const pid=[...children].find(([,name])=>name==='TVBoxPlayer.exe')?.[0];
      assert(pid);
      process.kill(pid);
      await until(()=>!children.has(pid));
    };
    await run(player,"document.querySelector('video').pause();document.querySelector('video').currentTime=3");
    await until(()=>run(player,"!document.querySelector('video').seeking && Math.abs(document.querySelector('video').currentTime-3)<.4"));
    await crash();
    const preserved="document.querySelector('video').paused && !document.querySelector('video').seeking && Math.abs(document.querySelector('video').currentTime-3)<.4";
    await until(()=>[...children.values()].includes('TVBoxPlayer.exe') && run(player,"document.querySelector('.mpv-output')?.dataset.surface==='rgbx' && "+preserved));
    await crash();
    await until(()=>[...children.values()].includes('TVBoxPlayer.exe') && run(player,"document.querySelector('#playInfo').innerText.includes('软件解码') && "+preserved));
    await crash();
    await until(()=>run(player,"!document.querySelector('.mpv-output') && "+preserved));
    await run(player,"document.querySelector('video').play()");
    await until(()=>run(player,"document.querySelector('video').currentTime>3.25"));
    assert(![...children.values()].includes('TVBoxPlayer.exe'));
    console.log('PASS paused position, GPU loss, software decode and Chromium recovery with playback');
  }
  player.close();
  await until(()=>![...children.values()].includes('TVBoxPlayer.exe'));
  console.log('PASS released native child after player close');
}
app.whenReady().then(test).then(()=>finish(0),err=>{console.error(err);finish(1);});
function finish(code) {
  cdn.closeAllConnections();cdn.close();
  app.exit(code);
}
