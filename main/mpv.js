'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {randomUUID} = require('node:crypto');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {Readable} = require('node:stream');
const {createInterface} = require('node:readline');
const transport = require('../lib/transport');
const {trusted,applicationFrame} = require('./protocol');
// macOS libmpv 宿主开关：宿主已随包发布（Actions 编译验证通过），默认启用——
// 宿主文件存在就可用，具体走哪个内核由设置「播放内核」决定（自动/libmpv/
// Chromium），宿主启动失败自动回退 Chromium。环境变量作强制覆盖：
// TVBOX_MAC_MPV=0 强制关（回退旧行为），=1 强制开（宿主缺失时启动失败回退）。
// preload 靠 main.js 传的 additionalArguments 知道开关状态（沙箱 preload
// 读不到环境变量），三处必须一致：这里、main/main.js 的 additionalArguments、
// main/preload.js 的 mpvOpen 暴露条件。
function macMpvEnabled(platform=process.platform,env=process.env,hostExists) {
  if (platform!=='darwin') return false;
  if (env.TVBOX_MAC_MPV==='0') return false;
  if (env.TVBOX_MAC_MPV==='1') return true;
  return hostExists ?? fs.existsSync(hostExecutable(platform));
}
// 宿主可执行文件路径：Windows 不变；mac 打包后在 Resources/mpv-mac/（extraResources），
// 开发时在 tools/mpv-mac/（CI 的 scripts/build-mac-host.cjs 产物）。
function hostExecutable(platform=process.platform,resourcesPath=process.resourcesPath) {
  if (platform==='darwin') {
    const packaged=resourcesPath && path.join(resourcesPath,'mpv-mac','TVBoxPlayerMac');
    if (packaged && fs.existsSync(packaged)) return packaged;
    return path.join(__dirname,'..','tools','mpv-mac','TVBoxPlayerMac')
      .replace(path.sep+'app.asar'+path.sep,path.sep+'app.asar.unpacked'+path.sep);
  }
  return path.join(__dirname,'..','tools','mpv','TVBoxPlayer.exe')
    .replace(path.sep+'app.asar'+path.sep,path.sep+'app.asar.unpacked'+path.sep);
}
const sessions = new Map();
const ranges = {
  volume:[0,100],speed:[0.05,8],seek:[0,1e9],vid:[1,10000],aid:[1,10000],sid:[1,10000],
  'audio-delay':[-10,10],'sub-delay':[-60,60],'sub-font-size':[8,200],
  width:[16,3840],height:[16,2160]
};

// Only the parent knows the upstream URL and credentials. The native host
// requests bytes by offset and never accepts file paths from the renderer.
// Open the first range while the host initializes D3D11. Until the host
// connects, IncomingMessage remains paused with normal stream backpressure.
function openRange(url, start, media, hold=null) {
  let client, response, failed=false;
  function abort() {
    failed=true;
    response?.destroy();
    client?.destroy();
  }
  function deliver() {
    if (!client) return;
    if (failed) return client.destroy();
    if (!response) return;
    const match=/^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(response.headers['content-range'] || '');
    const total=Number(match?.[2]) || 0;
    if (!Number.isSafeInteger(total) ||
        !(response.statusCode===206 && match && Number(match[1])===start) &&
        !(response.statusCode===200 && !start)) return abort();
    if (media.total && media.total!==total) return abort();
    if (total) media.total=total;
    const head=Buffer.alloc(8);
    head.writeBigInt64LE(BigInt(total));
    client.write(head);
    if (media.index && !media.index.complete && total) {
      let offset=start;
      const tap=bytes=>{
        media.index.observe(offset,bytes,total);
        if (!start && media.index.tail) media.prepareTail?.(media.index.tail);
        offset+=bytes.length;
        if(media.index.complete) response.off('data',tap);
      };
      response.on('data',tap);
    }
    response.pipe(client);
  }
  const headers={range:'bytes='+start+'-', 'x-tvbox-native':'1'};
  if(media.provider) {
    headers['x-tvbox-drive']=media.provider;
    if (media.total) headers['x-tvbox-length']=String(media.total);
  }
  function received(res) {
    response=res;
    if (!hold) res.on('error',abort);
    else res.once('close',()=>{if(!res.readableEnded)abort();});
    deliver();
  }
  const req=hold ? require('./gateway/continuous').prepareContinuous(url,headers,hold,received)
    : transport.get(url,{headers},received);
  req.on('error',abort);
  return {
    get usable() {return !failed && !req.destroyed;},
    // Apply backpressure to the old read while we hold a new target. Audio
    // and video already queued in the decoder continue to play normally.
    pause() { if (client && response && !client.destroyed) response.pause(); },
    resume() { if (client && response && !client.destroyed) response.resume(); },
    attach(socket) { client=socket; deliver(); },
    destroy() { req.destroy(); response?.destroy(); }
  };
}

function feed(socket, takeRange) {
  let input, prefix=Buffer.alloc(0);
  socket.on('error',()=>socket.destroy());
  socket.on('close',()=>input?.destroy());
  socket.on('data',chunk=>{
    if (input || prefix.length+chunk.length>8) return socket.destroy();
    prefix=Buffer.concat([prefix,chunk]);
    if (prefix.length<8) return;
    const start=Number(prefix.readBigInt64LE());
    if (!Number.isSafeInteger(start) || start<0) return socket.destroy();
    input=takeRange(start);
    input.attach(socket);
  });
}
// Keep renderer preferences separate from arguments accepted by libmpv.
// The video decoder and the D3D11 presentation surface are independent.
function playbackOptions(input,provider) {
  const options=input && typeof input==='object' ? input : {};
  const {cacheMode,videoDecoder,mpvCacheMiB}=options;
  const automatic=!provider ? 96 : cacheMode==='low' ? 64 : cacheMode==='high' ? 256 : 160;
  const fast=provider==='baidu' && options.baiduSeek!=='full';
  return {
    fast, predict:fast && options.dragPrefetch!==false,
    decoder:videoDecoder==='d3d11va'?'d3d11va-copy':videoDecoder==='software'?'no':'auto-copy',
    cache:[128,256,512].includes(mpvCacheMiB)?mpvCacheMiB:automatic
  };
}
async function launch(media, onEvent, workDir, hls=false, display=null, preferences={}) {
  // 开关关时 mac 绝不启动宿主，调用方回退 Chromium（与 preload 不暴露 mpvOpen 双保险）
  if (process.platform==='darwin' && !macMpvEnabled()) throw Error('mac mpv disabled');
  const u=new URL(media,'tvbox://app/');
  if (!trusted(u) || u.pathname!=='/api/stream' || !/^https?:$/.test(new URL(u.searchParams.get('url')).protocol))
    throw Error('Invalid media');
  const raw=new URL(u.searchParams.get('url'));
  let playlist, preparedPlaylist, viaGateway = false;
  if(hls) {
    // 私有请求头只保留在主进程。无论渲染进程如何选择，受限清单都不能直连。
    if (!require('./gateway/hls-routing').mediaUrl(raw)) throw Error('Invalid playlist');
    const fields=JSON.parse(u.searchParams.get('headers')||'{}');
    viaGateway = !!transport.socketPath(raw) || u.searchParams.get('gateway') === '1' ||
      Object.keys(fields).some(k=>!['user-agent','referer','origin'].includes(k.toLowerCase())) ||
      require('./gateway/outbound').needsGateway(raw.hostname);
    playlist=viaGateway ? {url:'',headers:[]} : {url:raw.href,headers:Object.entries(fields).map(([k,v])=>k+': '+v)};
    if(!viaGateway){ const plan=require('./gateway/outbound').nativeHlsPlan(raw.hostname); if(plan.proxy) playlist.proxy=plan.proxy; }
    if(playlist.headers.some(h=>/[\r\n\0]/.test(h))) throw Error('Invalid playlist header');
  }
  const source=transport.GATEWAY+'/api/stream/continuous'+u.search;
  const id=randomUUID(), isMac=process.platform==='darwin';
  // Windows 用命名管道名；mac 用 /tmp 下的 Unix socket 路径（须短，见 lib/transport.js）
  const pipe=isMac ? '/tmp/TVBoxWin-player-'+id+'.sock' : 'TVBoxWin-player-'+id;
  const pan=!playlist && require('./gateway/runtime').isBackendProxyStreamUrl(raw);
  const provider=(pan && /^\/spider\/[^/]+\/(?:\d+\/)?proxy\/(baidu|quark|uc)\//i.exec(raw.pathname)?.[1]) ||
    (!playlist && u.searchParams.get('drive'));
  const sourceInfo={provider:['quark','uc','baidu'].includes(provider)?provider:null,total:0};
  const options=playbackOptions(preferences,sourceInfo.provider);
  const sockets=new Set();
  let currentSocket, seekGuard, position=0, buffered=0, waiting=false;
  let drag, playingInput, pausedInput, tail;
  if (pan && options.predict) {
    const key=raw.pathname+raw.search;
    const {pushStreamCache}=require('./gateway/stream-cache');
    sourceInfo.index=require('./gateway/seek-index').createSeekIndex();
    // libmpv seeks to Cues during MKV startup. Overlap the one bounded
    // tail read with the header only when SeekHead identifies its offset.
    sourceInfo.prepareTail=offset=>{
      sourceInfo.prepareTail=null;
      const entry=pushStreamCache.get(key);
      if (closed || !entry?.directRange || entry.cooldownUntil>Date.now() ||
          offset<2*1048576 || sourceInfo.total-offset>524288 || offset>=sourceInfo.total) return;
      tail={offset,input:openRange(source,offset,sourceInfo)};
    };
    drag=require('./gateway/drag-prefetch').createDragPrefetch({
      find:seconds=>sourceInfo.index.find(seconds),
      eligible(seconds,offset,extending=false) {
        if (closed || waiting || buffered<3 || Math.abs(seconds-position)<30 ||
            (seconds>=position && seconds<=position+buffered+2) ||
            offset<2*1048576 || sourceInfo.total-offset<=2*1048576) return false;
        const entry=pushStreamCache.get(key);
        if (!entry || entry.total!==sourceInfo.total || entry.cooldownUntil>Date.now())return false;
        return extending || !entry.runs.some(r=>r.start<=offset && r.start+r.filled>offset);
      },
      open:(offset,hold)=>openRange(source,offset,sourceInfo,hold),
      notify:event=>{
        if (event.action==='start') {
          pausedInput=playingInput;
          pausedInput?.pause();
        } else if (event.action==='discard' || event.action==='hit') {
          if(event.action==='discard' && !closed) pausedInput?.resume();
          pausedInput=null;
        }
        onEvent(event);
      }
    });
  }
  // A synchronous libmpv stream callback can be waiting on a range at
  // the OLD position. Only interrupt that exact pipe, never the new range.
  function guardSeek(target,primed) {
    clearTimeout(seekGuard);
    const previous=currentSocket;
    if (!sourceInfo.provider || !sourceInfo.total || !previous || previous.destroyed ||
        Math.abs(target-position)<30 || (target>=position && target<=position+buffered+2)) return;
    const written=previous.bytesWritten;
    if (written<=8) return;
    seekGuard=setTimeout(()=>{
      if (previous===currentSocket && !previous.destroyed &&
          !previous.writableLength && previous.bytesWritten===written) previous.destroy();
    },primed ? 40 : 180);
    seekGuard.unref();
  }
  let initial;
  function takeRange(start) {
    if (initial && start===0) {
      const first=initial;
      initial=null;
      playingInput=first;
    } else {
      const warm=tail;
      tail=null;
      sourceInfo.prepareTail=null;
      if (warm && warm.offset===start && warm.input.usable) playingInput=warm.input;
      else {
        warm?.input.destroy();
        playingInput=drag?.take(start) || openRange(source,start,sourceInfo);
      }
    }
    return playingInput;
  }
  let child, closed=false, claimed=false, dir, sender;
  const refill=sourceInfo.provider==='baidu' && require('./gateway/rebuffer').createRebuffer(n=>{
    if (!closed && child?.stdin.writable) child.stdin.write('refill '+n+'\n');
  });
  let gpu=!!display;
  const listener=net.createServer(socket=>{
    currentSocket=socket;
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    feed(socket,takeRange);
  });
  function close() {
    if (closed) return;
    closed=true;
    drag?.cancel('close');
    clearTimeout(seekGuard);
    sender?.close();
    preparedPlaylist?.close();
    initial?.destroy();
    tail?.input.destroy();
    listener.close();
    if (isMac) fs.rm(pipe,{force:true},()=>{});
    for (const socket of sockets) socket.destroy();
    if (child && child.exitCode===null) child.kill();
    if (dir) fs.rm(dir,{recursive:true,force:true,maxRetries:6},()=>{});
  }
  function fail() {
    if (closed) return;
    close();
    onEvent({kind:gpu?'texture-error':'error'});
  }
  listener.listen(isMac ? pipe : '\\\\.\\pipe\\'+pipe);
  await once(listener,'listening');
  listener.on('error',fail);
  const env={...process.env,TVBOX_CACHE_MIB:String(options.cache),TVBOX_HWDEC:options.decoder,
    TVBOX_PAN_MEDIA:sourceInfo.provider ? '1' : '0',
    TVBOX_BAIDU_FAST_SEEK:options.fast ? '1' : '0',
    TVBOX_ANGLE_VENDOR:String(display?.adapter?.vendorId||0),
    TVBOX_ANGLE_DEVICE:String(display?.adapter?.deviceId||0)};
  try {
    if (playlist && (viaGateway || u.searchParams.has('warm'))) {
      const hlsSession = require('./gateway/mpv-hls');
      preparedPlaylist = viaGateway
        ? await hlsSession.openGatewayHls(u.searchParams, () => {
          if (!closed) onEvent({kind:'verification'});
        })
        : await hlsSession.openPreparedHls(u.searchParams);
      if (viaGateway && !preparedPlaylist) throw Error('HLS gateway unavailable');
      if (preparedPlaylist) {
        playlist.url = preparedPlaylist.url;
        const start = preferences?.startPosition;
        if (u.searchParams.has('warm') && Number.isFinite(start) && start > 0 && start < 1e9) playlist.start = start;
      }
    }
    if (pan || sourceInfo.provider) initial=openRange(source,0,sourceInfo);
    const exe=hostExecutable();
    child=spawn(exe,[pipe,...(playlist?['hls']:[]),...(gpu?[isMac?'iosurface':'d3d11']:[])],{cwd:path.dirname(exe),windowsHide:true,env,stdio:['pipe','pipe','pipe']});
  } catch (error) { close(); throw error; }
  child.on('error',fail);
  child.on('exit',fail);
  child.stdin.on('error',fail);
  if(playlist) child.stdin.write(JSON.stringify(playlist)+'\n');
  child.stdout.on('error',fail);
  if (gpu) sender=require('./shared-texture')[isMac?'createMacSender':'createSender']({
    ...display, pid:child.pid, id,
    retire:serial=>{ if (!closed) child.stdin.write('retire '+serial+'\n'); },
    fail:reason=>{console.warn('[MPV] Transfer failed:',reason);fail();}
  });
  createInterface({input:child.stderr}).on('line',line=>{
    if (closed || !line.startsWith('{')) return;
    try {
      const data=JSON.parse(line);
      if (data.kind==='surface-warning') return console.warn('[MPV] Surface init failed:',data.reason);
      if (data.kind==='state') {
        if (viaGateway) data.hlsGateway = true;
        if(refill)refill.state(data);
        position=data.time;
        buffered=data.buffered;
        waiting=data.waiting;
        if(waiting || buffered<1)drag?.starved();
        if (data.ready) { clearTimeout(seekGuard); drag?.settled(); }
      }
      if (data.kind==='texture') return sender?.send(data);
      if (data.kind==='surface') {
        gpu=data.mode==='d3d11' || data.mode==='iosurface';
        console.log('[MPV] surface',data.mode,data.adapter || '');
      }
      if (data.kind==='texture-error') {
        console.warn('[MPV] Render failed:',data.reason);
        return fail();
      }
      if (data.kind==='error') { gpu=false; return fail(); }
      onEvent(data);
    } catch {}
  });
  return {
    id,close,
    frames(){
      if (claimed || closed) return new Response(null,{status:410});
      claimed=true;
      return new Response(Readable.toWeb(child.stdout,{strategy:{highWaterMark:2}}),{headers:{'Content-Type':'application/octet-stream','Cache-Control':'no-store'}});
    },
    control(key,value) {
      if (closed || typeof key!=='string') return;
      if (key==='drag-begin') return drag?.begin();
      if (key==='drag-move') return drag?.move(value);
      if (key==='drag-cancel') return drag?.cancel();
      if (key==='sub') {
        if (typeof value!=='string' || !value.startsWith('WEBVTT') || value.length>4000000) return;
        if (!dir) dir=fs.mkdtempSync(path.join(workDir,'tvbox-sub-'));
        const dest=path.join(dir,randomUUID()+'.vtt');
        fs.writeFileSync(dest,value);
        value=dest;
      } else if (key==='mute' || key==='pause') value=value?'yes':'no';
      else if (key==='sid' && value==='no') { /* disable subtitles */ }
      else {
        if (!Object.hasOwn(ranges,key) || !Number.isFinite(value)) return;
        const [min,max]=ranges[key];
        value=Math.min(max,Math.max(min,value));
        if (['width','height','vid','aid','sid'].includes(key)) value=Math.round(value);
      }
      if (refill && key==='pause') refill.pause(value==='yes');
      if (refill && key==='seek') refill.reset();
      const primed=key==='seek' && drag?.commit(value);
      child.stdin.write(key+' '+value+'\n');
      if (key==='seek') guardSeek(value,primed);
    }
  };
}
function init(ipcMain, temp) {
  ipcMain.handle('mpv:open',async(e,media,hls,shared,preferences)=>{
    const wc=e.sender;
    if (!applicationFrame(e) || !/^\/player(?:\.html)?$/.test(new URL(wc.getURL()).pathname)) return;
    sessions.get(wc)?.stop();
    const entry={stop};
    sessions.set(wc,entry);
    function stop() {
      if (sessions.get(wc)===entry) sessions.delete(wc);
      wc.removeListener('destroyed',stop);
      wc.removeListener('render-process-gone',stop);
      wc.removeListener('did-start-navigation',navigate);
      entry.player?.close();
    }
    function navigate(_ev,details) { if (!details?.isInPlace) stop(); }
    wc.once('destroyed',stop);
    wc.once('render-process-gone',stop);
    wc.on('did-start-navigation',navigate);
    try {
      const {sharedTexture,app}=require('electron');
      const display=shared===true && (process.platform==='win32' || macMpvEnabled()) && sharedTexture?.importSharedTexture &&
        process.env.TVBOX_DISABLE_SHARED_TEXTURE!=='1' && app.getGPUFeatureStatus().gpu_compositing==='enabled'
        ? {sharedTexture,wc} : null;
      if(display) {
        const info=await app.getGPUInfo('complete').catch(()=>null);
        display.adapter=info?.gpuDevice?.find(d=>d.active) || info?.gpuDevice?.[0];
        if(sessions.get(wc)!==entry) return;
      }
      const player=await launch(media,event=>{
        if (sessions.get(wc)===entry && !wc.isDestroyed())
          wc.send('mpv:event',entry.player?.id,event);
      },temp,hls===true,display,preferences);
      if(sessions.get(wc)!==entry) {player.close();return;}
      entry.player=player;
      return player.id;
    } catch { stop(); }
  });
  ipcMain.on('mpv:control',(e,id,key,val)=>{
    const entry=sessions.get(e.sender);
    if(!entry?.player || entry.player.id!==id || !applicationFrame(e)) return;
    if(key==='close') entry.stop();
    else entry.player.control(key,val);
  });
}
function frames(token) {
  for (const {player} of sessions.values()) if(player?.id===token) return player.frames();
  return new Response(null,{status:404});
}
function stopAll() { for(const e of sessions.values()) e.stop(); }
module.exports={launch,init,frames,stopAll,playbackOptions,macMpvEnabled,hostExecutable};
