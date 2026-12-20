import { openNative } from './mpv.js';
import { openBrowser } from './browser.js';

// A recovery belongs to one line/episode selection, never to the next one.
export function chooseEngine({preference, native, hls, media, headers, recovery}) {
  if (!native || preference==='browser' || recovery?.browser) return 'browser';
  if (hls) {
    // Mirror the main process allowlist. Benign headers go to libmpv via
    // http-header-fields; private ones (Cookie/Authorization/token) must
    // stay in the gateway so they cannot leak to segment/key hosts.
    try {
      const url=new URL(media);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password ||
          ['tvbox-engine.invalid','tvbox-gateway.invalid'].includes(url.hostname) ||
          Object.keys(headers||{}).some(k=>!['user-agent','referer','origin','accept','accept-language','cache-control','pragma','dnt','x-requested-with'].includes(k.toLowerCase())))
        return 'browser';
    } catch { return 'browser'; }
  }
  return 'mpv';
}

export function recoverEngine({reason,started,decoder,preference,hls,shared,recovery={}}) {
  if (reason==='texture' && shared && !recovery.texture)
    return {...recovery,texture:true};
  if (started && decoder!=='software' && !recovery.software)
    return {...recovery,software:true};
  if ((preference!=='mpv' || hls) && !recovery.browser)
    return {...recovery,browser:true};
  return null;
}

// Both implementations drive the same media element and the same controls.
// Deactivate event handlers before releasing decoders or the old media URL.
export function createEngine(video,state,beforeClose) {
  let active;
  function close() {
    const old=active;
    if (!old) return;
    beforeClose();
    active=null;
    state.mpv=null;
    old.close();
  }
  function mount(driver,params) {
    close();
    const {signal,url,ready,error}=params;
    const current=()=>!signal.aborted && active===handle;
    let handle;
    const onError=reason=>{if(current())error(reason);};
    const onReady=()=>{if(current())ready();};
    if (driver==='mpv') {
      handle=state.mpv=openNative(video,state,url,onError);
      video.addEventListener('canplay',onReady,{once:true,signal});
    } else {
      handle=openBrowser(video,{...params,ready:onReady,error:onError});
    }
    active=handle;
  }
  return {mount,close,stopPlaylist(){active?.stopPlaylist?.();},get hls(){return active?.hls||null;}};
}
