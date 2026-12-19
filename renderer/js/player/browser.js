import { monitorNativeAudio } from './playback-monitor.js';

// Browser-only recovery and audio monitoring never run on an mpv surface.
export function openBrowser(video,{signal,url,ready,error,hls,monitor,canChangeLine}) {
  let player=null;
  function stopPlaylist() {
    const old=player;
    player=null;
    try { old?.destroy(); } catch {}
  }
  monitorNativeAudio(video,{signal,...monitor});
  video.addEventListener('canplay',ready,{once:true,signal});
  video.addEventListener('error',()=>error({code:video.error?.code}),{signal});
  const Hls=window.Hls;
  if (hls && Hls?.isSupported()) {
    // 给网关逐路尝试留出时间。下载正文仍由 Hls.js 的分片超时控制。
    const config={enableWorker:true};
    for (const key of ['manifestLoadPolicy','playlistLoadPolicy','fragLoadPolicy','keyLoadPolicy']) {
      const defaults=Hls.DefaultConfig?.[key]?.default;
      if (defaults) config[key]={default:{...defaults,maxTimeToFirstByteMs:60000,
        maxLoadTimeMs:Math.max(60000,defaults.maxLoadTimeMs)}};
    }
    const instance=player=new Hls(config);
    instance.on(Hls.Events.ERROR,(_,event)=>{
      if (player!==instance || !event) return;
      const missing = [404,410].includes(event.response?.code);
      // 点播首片失效时，Hls.js 可能在同一地址反复等待数十秒。多档或直播仍交给内核恢复。
      const firstFragment = event.details===Hls.ErrorDetails.FRAG_LOAD_ERROR &&
        instance.levels.length===1 && instance.levels[0].details?.live===false;
      if (missing && (firstFragment || event.details===Hls.ErrorDetails.MANIFEST_LOAD_ERROR) && canChangeLine?.()) {
        queueMicrotask(()=>{
          if (player===instance && !signal.aborted && canChangeLine()) error({missing:event.response.code});
        });
      } else if (event.fatal) error({playlist:event.details||event.type||'播放失败'});
    });
    instance.loadSource(url.startsWith('/api/stream?') ? url+'&hls=playlist' : url);
    instance.attachMedia(video);
  } else video.src=url;
  return {
    get hls(){return player;}, stopPlaylist,
    close(){
      stopPlaylist();
      if (video.hasAttribute('src')) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
    }
  };
}
