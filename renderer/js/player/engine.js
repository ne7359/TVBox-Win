import { openNative } from './mpv.js';
import { openBrowser } from './browser.js';

// A recovery belongs to one line/episode selection, never to the next one.
// 疑似 HEVC/H.265 或 4K 资源：Chromium 多数环境无 HEVC 解码器，
// 自动优先 libmpv（硬解 auto-copy 失败时 mpv 内部回退软解）。
// 只看地址/格式/线路名等已有信息，不额外发请求探测。
export function isHevcLikely(text) {
  return /(?:hevc|h\.?265|x265|hev1|hvc1|2160p?|\b4k\b|uhd)/i.test(String(text || ''));
}

export function chooseEngine({preference, native, hls, media, headers, recovery, hevc}) {
  if (!native || recovery?.browser) return 'browser';
  // HEVC/4K 或 Chromium 已解码失败（forceMpv）：越过「Chromium 内核」偏好
  // 自动切 libmpv；私有头 HLS 的防泄漏检查仍在下方生效，不被越过。
  if (preference==='browser' && !hevc && !recovery?.forceMpv) return 'browser';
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

export function recoverEngine({reason,started,decoder,preference,hls,shared,recovery={},hevc}) {
  if (reason==='texture' && shared && !recovery.texture)
    return {...recovery,texture:true};
  // HEVC/4K 起播前失败多半是硬解不兼容：先在 libmpv 内降级软解重试，
  // 而不是直接退 Chromium（它大概率同样解不了 HEVC）。
  if ((started || hevc) && decoder!=='software' && !recovery.software)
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
  return {
    mount, close, stopPlaylist(){active?.stopPlaylist?.();},
    get hls(){return active?.hls||null;},
    get diagnostics(){return active?.diagnostics||null;}
  };
}
