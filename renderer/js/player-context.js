// 启动信息只通过窗口片段传递，不再每次打开都向 localStorage 写入一份完整副本。
// 保留旧版 k 参数读取，兼容已打开窗口的刷新。
export function encodePayload(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let data = '';
  for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(data);
}

export function readPayload(hash = location.hash) {
  try {
    const params = new URLSearchParams(hash.slice(1));
    const encoded = params.get('p');
    if (encoded) {
      const data = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
      return JSON.parse(new TextDecoder().decode(data));
    }
    const key = params.get('k');
    if (key) return JSON.parse(localStorage.getItem('tvbox_popup_payload_' + key));
  } catch {}
  return null;
}

export function resumeInfo(h) {
  const finished = h.duration > 0 && h.currentTime >= h.duration;
  return { lineIndex: h.lineIndex || 0, lineName: h.lineName, epIndex: h.epIndex || 0,
    epName: h.epName, epId: h.epId, startSeek: h.startSeek ?? (finished ? 0 : h.currentTime ?? 0) };
}
export function launchPlayerWindow(payload) {
  const params = new URLSearchParams({ p: encodePayload({ ...payload, openedAt: Date.now() }) });
  window.open('/player.html?v=' + Date.now() + '#' + params.toString(), '_blank');
}
export function playShare({ vodId, vodName, vodPic }, resume = null) {
  launchPlayerWindow({
    mode: 'detail', vodId, vodName: vodName || '分享播放',
    vod: { vod_id: vodId, vod_name: vodName || '', vod_pic: vodPic || '' },
    siteKey: 'push', siteName: '分享播放',
    initUrl: '/api/spider/push/init', detailUrl: '/api/spider/push/detail', playUrl: '/api/spider/push/play',
    resume: resume ? resumeInfo(resume) : null
  });
}
