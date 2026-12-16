import { monitorNativeAudio } from './playback-monitor.js';

// Browser-only recovery and audio monitoring never run on an mpv surface.
export function openBrowser(video,{signal,url,ready,error,hls,monitor}) {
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
    const instance=player=new Hls({enableWorker:true});
    instance.on(Hls.Events.ERROR,(_,event)=>{
      if (player===instance && event?.fatal) error({playlist:event.details||event.type||'播放失败'});
    });
    instance.loadSource(url);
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
