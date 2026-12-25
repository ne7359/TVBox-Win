import { monitorNativeAudio } from './playback-monitor.js';
import { installVodAhead } from './vod-ahead.js';

// Browser-only recovery and audio monitoring never run on an mpv surface.
export function openBrowser(video,{signal,url,ready,error,hls,monitor,canChangeLine,startPosition=0,live=false,diagnose}) {
  let player=null;
  let stopAhead;
  function stopPlaylist() {
    const old=player;
    player=null;
    stopAhead?.();
    stopAhead = null;
    try { old?.destroy(); } catch {}
  }
  monitorNativeAudio(video,{signal,...monitor});
  video.addEventListener('canplay',ready,{once:true,signal});
  video.addEventListener('error',()=>error({code:video.error?.code}),{signal});
  const Hls=window.Hls;
  if (hls && Hls?.isSupported()) {
    // 给网关逐路尝试留出时间。下载正文仍由 Hls.js 的分片超时控制。
    const vod = !live && url.startsWith('/api/stream?');
    const config={enableWorker:true, progressive:vod};
    if (vod && Number.isFinite(startPosition) && startPosition > 0) config.startPosition = startPosition;
    for (const key of ['manifestLoadPolicy','playlistLoadPolicy','fragLoadPolicy','keyLoadPolicy']) {
      const defaults=Hls.DefaultConfig?.[key]?.default;
      if (defaults) config[key]={default:{...defaults,maxTimeToFirstByteMs:60000,
        maxLoadTimeMs:Math.max(60000,defaults.maxLoadTimeMs)}};
    }
    const instance=player=new Hls(config);
    if (vod && instance.config?.loader) stopAhead = installVodAhead(instance, video, diagnose);
    if (config.startPosition) instance.on(Hls.Events.MANIFEST_PARSED, (_, info) => {
      const details = info.levels?.[0]?.details;
      if (details?.live) instance.config.startPosition = -1;
      else if (Number.isFinite(details?.totalduration)) {
        instance.config.startPosition = Math.min(startPosition, Math.max(0, details.totalduration - 5));
      }
    });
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
