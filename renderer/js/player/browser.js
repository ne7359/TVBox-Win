import { monitorNativeAudio } from './playback-monitor.js';
import { installVodAhead } from './vod-ahead.js';
import { createHlsRecovery, describeHlsFailure, hlsPlayerOptions } from './hls-policy.js';

function verificationRequired(networkDetails) {
  const name = 'X-TVBox-Playback-Error';
  try {
    const code = networkDetails?.headers?.get?.(name) ?? networkDetails?.getResponseHeader?.(name);
    return code === 'YUEYUE_VERIFICATION_REQUIRED';
  } catch { return false; }
}

// Browser-only recovery and audio monitoring never run on an mpv surface.
export function openBrowser(video,{signal,url,ready,error,hls,monitor,canChangeLine,startPosition=0,live=false,diagnose,notice}) {
  let player=null;
  let lastFragment = 0, fragmentBps = 0;
  let recovery=null;
  let stopAhead;
  let verification=false;
  function stopPlaylist() {
    const old=player;
    player=null;
    recovery?.dispose();
    recovery = null;
    stopAhead?.();
    stopAhead = null;
    try { old?.destroy(); } catch {}
  }
  monitorNativeAudio(video,{signal,...monitor});
  video.addEventListener('canplay',ready,{once:true,signal});
  video.addEventListener('error',()=>{ if (!verification) error({code:video.error?.code}); },{signal});
  const Hls=window.Hls;
  if (hls && Hls?.isSupported()) {
    // 给网关逐路尝试留出时间。下载正文仍由 Hls.js 的分片超时控制。
    const vod = !live && url.startsWith('/api/stream?');
    const source = url.startsWith('/api/stream?') ? url + '&hls=playlist' : url;
    const config={...hlsPlayerOptions({live,startPosition:vod ? startPosition : 0}), progressive:vod};
    for (const key of ['manifestLoadPolicy','playlistLoadPolicy','fragLoadPolicy','keyLoadPolicy']) {
      const defaults=Hls.DefaultConfig?.[key]?.default;
      if (defaults) config[key]={default:{...defaults,maxTimeToFirstByteMs:60000,
        maxLoadTimeMs:Math.max(60000,defaults.maxLoadTimeMs)}};
    }
    const instance=player=new Hls(config);
    recovery=createHlsRecovery();
    if (vod && instance.config?.loader) stopAhead = installVodAhead(instance, video, diagnose);
    if (config.startPosition) instance.on(Hls.Events.MANIFEST_PARSED, (_, info) => {
      const details = info.levels?.[0]?.details;
      if (details?.live) instance.config.startPosition = -1;
      else if (Number.isFinite(details?.totalduration)) {
        instance.config.startPosition = Math.min(startPosition, Math.max(0, details.totalduration - 5));
      }
    });
    const markHealthy = () => {
      if (player===instance && !signal.aborted && recovery?.markHealthy()) {
        diagnose?.({event:'hls_recovered'});
      }
    };
    instance.on(Hls.Events.MANIFEST_PARSED, markHealthy);
    instance.on(Hls.Events.FRAG_LOADED, (event, data) => {
      markHealthy();
      const frag = data?.frag;
      if (frag?.type === 'main' && frag.duration > 0 && frag.stats?.loaded > 0) {
        lastFragment = performance.now();
        fragmentBps = frag.stats.loaded * 8 / frag.duration;
      }
    });
    instance.on(Hls.Events.ERROR,(_,event)=>{
      if (player!==instance || signal.aborted || verification || !event || !recovery) return;
      const status = Number(event.response?.code ?? event.networkDetails?.status) || 0;
      // 向外层报告失败时没有发起新的重试，保留此前次数。attempt 留给外层播放代次。
      const stats = recovery.stats();
      const previous = event.type==='networkError' ? stats.consecutiveNetwork :
        event.type==='mediaError' ? stats.consecutiveMedia : 0;
      const report = (action, hlsAttempt=previous) => diagnose?.({
        event:'hls_recovery', action, type:event.type, details:event.details, httpStatus:status, hlsAttempt
      });
      // hls.js 可能先发出非致命错误。网关已确认需要验证时立即停止本轮恢复。
      if (status===403 && verificationRequired(event.networkDetails)) {
        verification=true;
        recovery.dispose();
        report('verification');
        return error({verification:true});
      }
      const missing = [404,410].includes(status);
      // 点播首片失效时，Hls.js 可能在同一地址反复等待数十秒。多档或直播仍交给内核恢复。
      const firstFragment = event.details===Hls.ErrorDetails.FRAG_LOAD_ERROR &&
        instance.levels.length===1 && instance.levels[0].details?.live===false;
      if (missing && (firstFragment || event.details===Hls.ErrorDetails.MANIFEST_LOAD_ERROR) && canChangeLine?.()) {
        queueMicrotask(()=>{
          if (player===instance && !signal.aborted && !verification && canChangeLine()) {
            report('switch-line');
            error({missing:status});
          }
        });
        return;
      }
      if (!event.fatal) return;
      const decision=recovery.onFatal(event.type,event.details,{status});
      if (decision.action==='ignore') return;
      report(decision.action, decision.attempt);
      if (decision.action==='retry') {
        notice?.(decision.reason);
        recovery.schedule(decision.delayMs,()=>{
          if (player!==instance || signal.aborted || verification) return;
          // 首张清单失败时尚无分片可恢复，startLoad 不会重新请求清单。
          if (event.details==='manifestLoadError' || event.details==='manifestLoadTimeOut') {
            instance.loadSource(source);
          } else instance.startLoad();
        });
      } else if (decision.action==='recover-media') {
        notice?.(decision.reason);
        if (decision.swapAudio) instance.swapAudioCodec?.();
        instance.recoverMediaError();
      } else {
        error({playlist:decision.reason || describeHlsFailure(event.type,event.details,status)});
      }
    });
    instance.loadSource(source);
    instance.attachMedia(video);
  } else video.src=url;
  return {
    get hls(){return player;},
    get transferStats(){
      if (!player) return { idle: video.networkState === 1 };
      if (!lastFragment || performance.now() - lastFragment > 8000) return;
      const level = player.levels?.[player.currentLevel];
      return { inputBps: Number(player.bandwidthEstimate) || 0,
        mediaBps: Math.max(fragmentBps, level?.bitrate || level?.averageBitrate || 0) };
    },
    get diagnostics(){
      if (!player || !recovery) return null;
      return { ...recovery.stats(), bandwidth:Number(player.bandwidthEstimate)||0 };
    },
    stopPlaylist,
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
