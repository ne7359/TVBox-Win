const { createSubtitleTap } = require('../../lib/mkv-tap');
const { pushStreamCache, directStreamCache } = require('./stream-cache');
const { readJsonBody, validUrl, ownerOf, isLocalRequest } = require('./http');

// ===================== 内嵌字幕「随播随提」 =====================
// 播放器读 MKV 的字节流经过流代理时，顺手把字幕块解析出来（lib/mkv-tap.js）。
// 挂接点两处：推流转发 rawBackendStream（网盘推流）与通用流代理（CDN 直链）。
// 命中缓存的响应不再过流，但那些字节首次下载时已经喂过。
// 一个直链一份收集器；只由渲染层显式开启（嗅探到内嵌字幕轨的 MKV）
const subtitleTaps = new Map();
const SUBTITLE_TAP_TTL_MS = 30 * 60e3;
const SUBTITLE_TAP_MAX = 4;
function subtitleTapFor(srcUrl) {
  if (!srcUrl) return null;
  const tap = subtitleTaps.get(srcUrl);
  if (!tap) return null;
  if (Date.now() - tap.lastFeed > SUBTITLE_TAP_TTL_MS) { subtitleTaps.delete(srcUrl); return null; }
  return tap;
}

function armSubtitleTap(url, tracks, focus, owner) {
  let tap = subtitleTaps.get(url);
  if (!tap) {
    while (subtitleTaps.size >= SUBTITLE_TAP_MAX) {
      let oldestKey = null, oldestAt = Infinity;
      for (const [k, v] of subtitleTaps) if (v.lastFeed < oldestAt) { oldestAt = v.lastFeed; oldestKey = k; }
      if (!oldestKey) break;
      subtitleTaps.delete(oldestKey);
    }
    tap = createSubtitleTap(url, tracks);
    subtitleTaps.set(url, tap);
  }
  // focus：选定要显示的轨（null = 全收）。渲染层选轨后再发一次 start 带上它
  tap.owners ||= new Map();
  tap.owners.set(owner, Number.isFinite(focus) ? focus : null);
  tap.focus = tap.owners.size === 1 ? tap.owners.values().next().value : null;
  tap.lastFeed = Date.now();
  return tap;
}

// 开启时回放：已经流过、还留在本地字节缓存里的区间（播放器已缓冲的部分）。
// 命中缓存的响应不再过流，不回放的话「点到字幕之前刚读过的那一段」永远没有字幕
function replaySubtitleTap(tap) {
  let pwq = '';
  try { const u = new URL(tap.url); pwq = u.pathname + u.search; } catch (e) { return 0; }
  const runs = [];
  const take = (entry) => {
    if (!entry || !entry.runs) return;
    for (const r of entry.runs) {
      const bytes = r.buf && r.buf.length === r.filled ? r.buf : (r.parts && r.parts.length ? Buffer.concat(r.parts) : null);
      if (bytes && bytes.length) runs.push({ start: r.start, bytes });
    }
  };
  const byPwq = pushStreamCache.get(pwq);
  if (byPwq) take(byPwq);
  if (pwq !== tap.url) take(directStreamCache.get(tap.url));
  runs.sort((a, b) => a.start - b.start);
  let end = -1, fed = 0;
  for (const r of runs) {
    // 多路解析靠「起点恰好接上」续读；重叠/紧邻的区间拼成一整段再喂，断开处各自新起一路
    if (end >= 0 && r.start > end) fed++;
    end = r.start + r.bytes.length;
    tap.feed(r.start, r.bytes);
  }
  return fed + (runs.length ? 1 : 0);
}

function handleTap(req, res, pathname, searchParams) {
  const owner = ownerOf(searchParams);
  if (!isLocalRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Forbidden' }));
  }
  const JSONT = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
  const action = pathname.slice('/api/subtitle/tap/'.length);
  if (action === 'cues') {
    const url = validUrl(searchParams.get('url'));
    const tap = url ? subtitleTapFor(url) : null;
    if (!tap) { res.writeHead(404, JSONT); return res.end(JSON.stringify({ error: 'no tap' })); }   // 渲染层据此重新开启
    const after = Math.max(0, Number(searchParams.get('after') || 0) || 0);
    const trackParam = searchParams.get('track');
    const track = trackParam != null && trackParam !== '' && Number.isFinite(Number(trackParam)) ? Number(trackParam) : null;
    const snap = tap.snapshot(after, track, 200, 6 * 1024 * 1024);
    res.writeHead(200, JSONT);
    return res.end(JSON.stringify({
      events: snap.events.map((e) => ({ seq: e.seq, track: e.track, ms: e.ms, end: e.end, b64: e.data.toString('base64') })),
      next: snap.next, latest: snap.latest, total: snap.total,
      tracks: Object.fromEntries([...tap.tracks].map(([id, t]) => [id, t.codec]))
    }));
  }
  if (action === 'start' || action === 'stop') {
    return readJsonBody(req, res, (p) => {
      const url = validUrl(p.url);
      if (!url) { res.writeHead(400, JSONT); return res.end(JSON.stringify({ error: 'bad url' })); }
      if (action === 'stop') {
        const tap = subtitleTaps.get(url);
        tap?.owners?.delete(owner);
        if (!tap?.owners?.size) subtitleTaps.delete(url);
        else if (tap.owners.size === 1) tap.focus = tap.owners.values().next().value;
        res.writeHead(200, JSONT); return res.end(JSON.stringify({ ok: true })); }
      const tracks = (Array.isArray(p.tracks) ? p.tracks : []).filter((t) => t && t.id != null && Number.isFinite(Number(t.id))).slice(0, 32);
      const tap = armSubtitleTap(url, tracks, Number(p.focus), owner);
      const replayed = replaySubtitleTap(tap);
      res.writeHead(200, JSONT);
      res.end(JSON.stringify({ ok: true, events: tap.events.length, replayed }));
    });
  }
  res.writeHead(404, JSONT);
  return res.end(JSON.stringify({ error: 'unknown action' }));
}
module.exports = { handleTap, subtitleTapFor, clearTaps: () => subtitleTaps.clear() };
