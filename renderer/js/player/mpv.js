// A master playlist can repeat the same audio track in every rendition.
// Expose just the current program and any shared tracks to the track menus.
export function programTracks(tracks, video) {
  return tracks.filter(track => !video?.programs?.length || !track.programs?.length ||
    track.programs.some(id => video.programs.includes(id)));
}

export function matchingTrack(tracks, previous) {
  return tracks.find(t => t.id === previous?.id) ||
    tracks.find(t => t.lang === previous?.lang && t.title === previous?.title) ||
    tracks.find(t => t.lang && t.lang === previous?.lang) || tracks[0];
}

// Use the same control/event surface as the browser fallback. Only the active
// session installs overrides, so Hls.js always gets a real HTMLMediaElement.
export function openNative(video, state, media, onError, startPosition=0) {
  const api = window.tvboxNative;
  const canvas = document.createElement('canvas');
  canvas.className = 'mpv-output';
  video.before(canvas);
  video.classList.add('native-output');
  const ctx = canvas.getContext('2d', {alpha:false});
  const controller = new AbortController();
  const callbacks = new Map();
  let id, closed=false, callbackId=0, frames=0, loaded=false, paused=true, ended=false;
  let current=0, duration=NaN, buffered=0, waiting=false, dropped=0;
  let transferStats;
  let volume=video.volume, muted=video.muted, speed=video.playbackRate, pip;
  let width=0, height=0, tracks, pendingSeek, surfaceMode='d3d11';
  let levels=[], defaultLevel=-1, manualLevel=-1, subtitleId;
  const emit = name => video.dispatchEvent(new Event(name));
  function send(key,value) {
    if (key==='sid') subtitleId=value;
    if (id && !closed) api.mpvControl(id,key,value);
  }
  function play() {
    if (ended) seek(0);
    if (paused) { paused=false; send('pause',false); emit('play'); emit('playing'); }
    return Promise.resolve();
  }
  function pause() {
    if (!paused) { paused=true; send('pause',true); emit('pause'); }
  }
  function seek(t) {
    if (!Number.isFinite(t) || !id) return;
    ended=false;
    current=Math.max(0,Math.min(duration || Infinity,t));
    pendingSeek={target:current, restarted:false};
    emit('seeking');
    send('seek',current);
  }
  function resize() {
    const factor=window.devicePixelRatio || 1;
    send('width',Math.round(video.clientWidth*factor));
    send('height',Math.round(video.clientHeight*factor));
    canvas.style.transform=video.classList.contains('rot90') ? 'rotate(90deg) scale(var(--rot-scale,1))' :
      video.classList.contains('rot180') ? 'rotate(180deg)' :
      video.classList.contains('rot270') ? 'rotate(270deg) scale(var(--rot-scale,1))' : '';
    canvas.style.setProperty('--rot-scale',String(video.clientHeight/Math.max(1,video.clientWidth)));
  }
  const observer = new ResizeObserver(resize);
  observer.observe(video);
  // Moving a window between displays can change DPI without changing CSS size.
  let dpi;
  function watchScale() {
    dpi?.removeEventListener('change',watchScale);
    dpi=matchMedia('(resolution: '+window.devicePixelRatio+'dppx)');
    dpi.addEventListener('change',watchScale,{once:true,signal:controller.signal});
    resize();
  }
  watchScale();
  document.addEventListener('fullscreenchange',resize,{signal:controller.signal});
  function releasePip(element=pip) {
    if (!element) return;
    if (pip===element) pip=null;
    element.srcObject?.getTracks().forEach(t=>t.stop());
    element.srcObject=null;
    element.remove();
  }
  async function pictureInPicture() {
    releasePip();
    const element=pip=document.createElement('video');
    element.hidden=true;
    element.muted=true;
    document.body.append(element);
    try {
      element.srcObject=canvas.captureStream();
      element.addEventListener('leavepictureinpicture',()=>releasePip(element),{once:true});
      element.srcObject.getVideoTracks()[0]?.requestFrame?.();
      await element.play();
      if (closed || pip!==element) throw new DOMException('Playback changed','AbortError');
      return await element.requestPictureInPicture();
    } catch(e) { releasePip(element); throw e; }
  }
  const overrides={
    play:{value:play}, pause:{value:pause}, requestPictureInPicture:{value:pictureInPicture},
    paused:{get:()=>paused},ended:{get:()=>ended},seeking:{get:()=>!!pendingSeek},
    readyState:{get:()=>!loaded?0:waiting?2:4},duration:{get:()=>duration},
    videoWidth:{get:()=>width},videoHeight:{get:()=>height},
    currentTime:{get:()=>current,set:seek},
    playbackRate:{get:()=>speed,set:x=>{speed=x;send('speed',x);}},
    volume:{get:()=>volume,set:x=>{volume=x;send('volume',x*100);}},
    muted:{get:()=>muted,set:x=>{muted=x;send('mute',x);}},
    buffered:{get:()=>({length:1,start:()=>current,end:()=>current+buffered})},
    getVideoPlaybackQuality:{value:()=>({totalVideoFrames:frames,droppedVideoFrames:dropped})},
    requestVideoFrameCallback:{value:fn=>{callbacks.set(++callbackId,fn);return callbackId;}},
    cancelVideoFrameCallback:{value:key=>callbacks.delete(key)}
  };
  for (const [name,descriptor] of Object.entries(overrides))
    Object.defineProperty(video,name,{...descriptor,configurable:true});
  function delivered(surface) {
    if(canvas.dataset.surface!==surface) canvas.dataset.surface=surface;
    frames++;
    for(const [key,cb] of [...callbacks]) {callbacks.delete(key);cb(performance.now(),{mediaTime:current});}
  }
  const unsubscribe=api.onMpv((session,event)=>{
    if (session!==id || closed) return;
    if (event.kind==='drag-metrics') {
      state.dragMetrics=event;
      return;
    }
    if (event.kind==='surface') {
      surfaceMode=event.mode;
      if(event.mode==='rgbx') readPixels().catch(playbackError);
      return;
    }
    if (event.kind==='frame') return delivered(surfaceMode);
    if (event.kind==='verification') return onError('verification');
    if (event.kind==='texture-error') return onError('texture');
    if (event.kind==='error') return onError();
    if (event.kind==='tracks') {
      tracks=event;
      if (state.hlsMode) {
        levels=event.tracks.filter(t=>t.type==='video');
        defaultLevel=Math.max(0,levels.findIndex(t=>t.selected));
      }
      return;
    }
    if (event.kind!=='state') return;
    state.hlsGateway = !!event.hlsGateway;
    width=event.w;
    height=event.h;
    duration=event.duration>0 ? event.duration : Infinity;
    buffered=event.buffered;
    transferStats = { inputBps: event.inputBps, mediaBps: event.mediaBps, idle: event.cacheIdle };
    dropped=event.drop;
    state.hwdec=event.hwdec;
    state.transfer=event.transfer;
    state.cacheMiB=event.cacheMiB;
    if (!loaded) {
      if (!event.ready) return;
      loaded=true;
      current=event.time;
      emit('loadedmetadata');
      emit('canplay');
      return;
    }
    if (pendingSeek) {
      const {target}=pendingSeek;
      // 回拖时旧位置的片尾状态仍可能在途，不能用它完成定位或触发自动下一集。
      const nearTarget=Number.isFinite(event.time) && Math.abs(event.time-target)<=2;
      if (!nearTarget && (event.ended || event.time>=duration-1)) return;
      // ready 只在 PLAYBACK_RESTART 当次为真。时间戳可能在后续状态中才接近目标，
      // 每次重新定位都单独等待重启信号，不能沿用上一次的信号。
      if (event.ready) pendingSeek.restarted=true;
      if (!pendingSeek.restarted || !nearTarget) return;
      pendingSeek=null;
      current=event.time;
      emit('seeked');
      if (pendingSeek || closed) return;
    }
    current=event.time;
    if (waiting!==event.waiting) {
      waiting=event.waiting;
      if (!paused) emit(waiting?'waiting':'playing');
    }
    emit('timeupdate');
    if(event.ended && !ended && !pendingSeek && !closed) {
      ended=true; paused=true; emit('pause'); emit('ended');
    }
  });
  function playbackError() { if(!closed) onError(); }
  async function start() {
    const {cacheMode,baiduSeek,dragPrefetch,videoDecoder,mpvCacheMiB}=state.options;
    const token=await api.mpvOpen(media,state.hlsMode,!state.disableSharedTexture,
      {cacheMode,baiduSeek,dragPrefetch,videoDecoder,mpvCacheMiB,startPosition});
    if (closed) { if(token) api.mpvControl(token,'close'); return; }
    if (!token) throw Error('native player unavailable');
    id=token;
    resize();
    send('volume',volume*100); send('mute',muted); send('speed',speed);
    send('audio-delay',Number(state.trackPrefs.audioOffset)||0);
    send('sub-delay',Number(state.trackPrefs.subOffset)||0);
    if (state.options.subSize) send('sub-font-size',Number(state.options.subSize));
  }
  // Only software output opens a pixel stream. Shared textures are drawn by preload.
  async function readPixels() {
    const response=await fetch('/_mpv/'+id,{signal:controller.signal});
    if (!response.ok) throw Error('video surface unavailable');
    const header=new Uint8Array(8), view=new DataView(header.buffer);
    let data=header, filled=0, w=0, h=0, pixels;
    for await (const chunk of response.body) {
      if (closed) break;
      for(let pos=0;pos<chunk.length;) {
        const n=Math.min(data.length-filled,chunk.length-pos);
        data.set(chunk.subarray(pos,pos+n),filled);
        pos+=n; filled+=n;
        if (filled<data.length) continue;
        filled=0;
        if(data===header) {
          w=view.getUint32(0,true); h=view.getUint32(4,true);
          if (!w || !h || w>3840 || h>2160) throw Error('invalid frame size');
          if (pixels?.length!==w*h*4) pixels=new Uint8Array(w*h*4);
          data=pixels;
          continue;
        }
        if(canvas.width!==w || canvas.height!==h) {canvas.width=w;canvas.height=h;}
        const frame=new VideoFrame(pixels,{format:'RGBX',codedWidth:w,codedHeight:h,timestamp:frames});
        try { ctx.drawImage(frame,0,0); } finally { frame.close(); }
        delivered('rgbx');
        data=header;
      }
    }
    if(!closed) throw Error('frame stream ended');
  }
  start().catch(playbackError);
  return {
    canvas,send,resize,
    get transferStats(){return transferStats;},
    get levels(){return levels;},
    get manualLevel(){return manualLevel;},
    get currentLevel(){return manualLevel<0 ? defaultLevel : manualLevel;},
    selectLevel(index) {
      const level=levels[index===-1 ? defaultLevel : index];
      if (!level || closed) return;
      const previousAudio=state.audioTracks[state.audioIdx];
      const previousSub=state.embeddedSubs.find(t=>t.id===subtitleId);
      const changed=level!==levels[this.currentLevel];
      manualLevel=index;
      if (!changed) return;
      send('vid',level.id);
      const meta=this.meta;
      const audio=matchingTrack(meta.audioTracks,previousAudio);
      if (audio && audio.id!==previousAudio?.id) send('aid',audio.id);
      if (previousSub) {
        const sub=matchingTrack(meta.subtitleTracks,previousSub);
        if (sub?.id!==previousSub.id) send('sid',sub?.id ?? 'no');
      }
      state.audioTracks=meta.audioTracks;
      state.audioIdx=meta.audioTracks.indexOf(audio);
      state.embeddedSubs=meta.subtitleTracks;
      state.videoCodec=level.videoCodec;
    },
    get meta(){
      const current=programTracks(tracks?.tracks||[],levels[this.currentLevel]);
      const list=type=>current.filter(t=>t.type===type).map(t=>({
        ...t,trackId:t.id,name:t.title||t.lang||(type==='audio'?'音轨 ':'字幕 ')+t.id,isText:!/pgs|dvd_subtitle/i.test(t.codec)
      }));
      return {container:tracks?.container?.split(',')[0], videoCodec:tracks?.codec,
        audioTracks:list('audio'),subtitleTracks:list('sub')};
    },
    close(){
      if(closed) return;
      send('close');
      closed=true;
      observer.disconnect();
      unsubscribe();
      controller.abort();
      callbacks.clear();
      releasePip();
      canvas.remove();
      video.classList.remove('native-output');
      for(const key of Object.keys(overrides)) delete video[key];
      video.volume=volume;
      video.muted=muted;
      video.playbackRate=speed;
    }
  };
}
