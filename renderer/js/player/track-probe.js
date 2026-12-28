// 每个播放器一个探测器，重试前后都检查当前播放代次与直链。
export function createTrackProbe({ state, currentUrl, request, apply, notify }) {
  const cache = new Map();
  let failures = 0;
  let retry, requestController;
  function reset() {
    clearTimeout(retry);
    requestController?.abort();
    requestController = null;
    failures = 0;
  }
  async function probe(force = false) {
    const { gen, curHeader } = state;
    const url = currentUrl();
    if (!url) return;
    requestController?.abort();
    const controller = requestController = new AbortController();
    const current = () => !controller.signal.aborted && state.gen === gen && currentUrl() === url;
    const hit = cache.get(url);
    try {
      let meta;
      if (!force && hit && Date.now() - hit.at < 10 * 60e3) {
        meta = hit.meta;
      } else {
        const params = new URLSearchParams({ url, headers: JSON.stringify(curHeader || {}) });
        if (state.warm) {
          params.set('warm', state.warm);
          if (state.hlsMode) params.set('hls', 'playlist');
        }
        meta = await request('/api/media_tracks?' + params, null, 120000, controller.signal);
        if (!current()) return;
        if (meta?.error) throw Error(meta.error);
        cache.set(url, { at: Date.now(), meta });
        if (cache.size > 6) cache.delete(cache.keys().next().value);
      }
      await apply(meta, gen, url);
      if (current()) reset();
    } catch {
      if (!current()) return;
      clearTimeout(retry);
      failures++;
      notify(failures < 3 ? '轨道探测失败，稍后自动重试' : '轨道探测连续失败，已暂停自动重试', 'warn', 3200);
      if (failures < 3) retry = setTimeout(() => { if (current()) probe(true); }, 60000);
    }
  }
  return { probe, reset };
}
