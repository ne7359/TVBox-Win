import { toast } from './ui.js';
import { posterSource } from './spider.js';

const K = {
  SOURCES: 'tvbox_user_sources',        // [{name,url,lastUpdated?,localConfig?}]
  ACTIVE_SRC: 'tvbox_active_source_idx', // number
  ACTIVE_SITE: 'tvbox_active_site_key',
  HISTORY: 'tvbox_play_history',         // 兼容原项目
  SEARCH_HISTORY: 'tvbox_search_history',
  FAVS: 'tvboxw_favorites',
  SETTINGS: 'tvboxw_settings',
  SKIPS: 'tvboxw_skips',
  HEALTH: 'tvboxw_health', TRACKS: 'tvboxw_tracks', FLAGS: 'tvboxw_appflags',
  RATE: 'tvbox_player_rate',
  VIEW: 'tvbox_player_view',
  APPEARANCE: 'tvboxw_appearance',
  SRC_CACHE: 'tvboxw_src_cache',         // url → {sites,lives,stats,warnings,updatedAt}
  LOCAL_CONFIGS: 'tvboxw_local_configs',  // local://<中文名>.json → 配置对象（本地文件导入）
  LOCAL_DIRS: 'tvboxw_local_dirs',        // local://<中文名>.json → 配置文件所在目录（同目录 py/ 文件夹）
  SKIP: 'tvboxw_skip',  // 按影片记忆的片头/片尾秒数
  PARSES: 'tvboxw_parse_interfaces',
  SRC_CACHE: 'tvboxw_src_cache'          // url → {sites,lives,stats,warnings,updatedAt}
};

const native = window.tvboxNative?.profile;
const durable = key => key !== K.SRC_CACHE && !!native;
function request(op, key, value, revision) {
  const result = native({ op, key, value, revision });
  if (!result || result.error) throw Error(result?.error || '数据目录不可用');
  return result;
}
let lastWarning = 0;
function warn(e) {
  if (Date.now() - lastWarning < 4000) return;
  lastWarning = Date.now();
  setTimeout(() => toast('数据读写失败，请检查存储空间和目录权限。' + e.message, 'err', 6000), 0);
}
function legacy(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
// 仅在固定目录中没有该项时复制当前来源的旧数据。旧值保留，后续清空或删除不会再导入。
function snapshot(key, fallback) {
  if (!durable(key)) return { value: legacy(key) ?? fallback };
  const entry = request('get', key);
  if (entry.value != null) return entry;
  if (entry.revision === 0 && !key.startsWith('tvbox_sub_')) {
    const old = legacy(key);
    if (old != null) {
      request('put', key, old, 0);
      return request('get', key);
    }
  }
  return { value: fallback, revision: entry.revision };
}
export function saveTrackPrefs(key, prefs) { return change(K.TRACKS, {}, tracks => ({ ...tracks, [key]: prefs })); }
export function getSkipTimes(key) { return key ? readJSON(K.SKIPS, {})[key] : undefined; }
export function saveSkipTimes(key, times) {
  if (!key) return false;
  return change(K.SKIPS, {}, entries => {
    if (times.skipIntro || times.skipOutro) entries[key] = times;
    else delete entries[key];
    return entries;
  });
}
// 切换优先级、记录起播都不能延长列表和搜索的失败窗口。
export function recentFailures(h, now = Date.now()) {
  const age = now - h?.failedAt;
  return age >= 0 && age < 60000 ? h.streak || 0 : 0;
}
export function recordHealth(id, ok, ms, play = false, priority, listing) {
  if (!id) return;
  return change(K.HEALTH, {}, stats => {
    const h = stats[id] ||= { requests: 0, ms: 0, streak: 0, plays: 0, playsOk: 0 };
    const now = Date.now();
    if (priority !== undefined) h.priority = priority;
    if (listing) {
      h.listing = listing;
      h.listingMs = Math.round(ms);
    }
    if (!play && (ok !== null || listing === 'empty')) {
      h.streak = ok === false ? recentFailures(h, now) + 1 : 0;
      if (h.streak) h.failedAt = now;
      else delete h.failedAt;
    }
    if (ok !== null) {
      h.ms = h.requests ? (h.ms * 0.75 + ms * 0.25) : ms;
      h.requests++;
      if (ok) h.okAt = now;
      if (play) { h.plays++; if (ok) h.playsOk++; }
    }
    h.at = now;
    const ids = Object.keys(stats);
    if (ids.length > 500) delete stats[ids.sort((a, b) => stats[a].at - stats[b].at)[0]];
    return stats;
  });
}

export function readJSON(key, fallback) {
  try { return snapshot(key, fallback).value; }
  catch (e) { warn(e); return fallback; }
}
function change(key, fallback, update) {
  try {
    for (let i = 0; i < 5; i++) {
      const current = snapshot(key, fallback);
      const value = update(current.value);
      if (value === undefined) return true;
      if (durable(key)) {
        if (request('put', key, value, current.revision).conflict) continue;
      } else if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
      return true;
    }
    throw Error('其他窗口正在保存，请重试');
  } catch (e) { warn(e); return false; }
}
export function writeJSON(key, value) { return change(key, null, () => value); }
export function getPlayerView() { return readJSON(K.VIEW, {}); }
export function savePlayerView(value) { return writeJSON(K.VIEW, value); }

export function exportProfile() {
  const data = {};
  for (const key of Object.values(K)) {
    if (key === K.SRC_CACHE || key === K.LOCAL_DIRS) continue; // 本地目录是本机路径，不进备份
    const value = snapshot(key, null).value;
    if (value != null) data[key] = value;
  }
  return data;
}

// ---------- 源配置 ----------
export function getSources() { return readJSON(K.SOURCES, []); }
export function sourceTypeBadge(url) {
  if (!url) return { label: '?', cls: 'gray' };
  if (url === 'pan-search://') return { label: '旧版', cls: 'gray' };
  if (url.startsWith('tvbox-local://')) return { label: '本地', cls: 'acc' };
  if (url === 'drpy-corpus://') return { label: 'JS库', cls: 'acc' };
  if (url === 'builtin://node' || url.endsWith('.js.md5')) return { label: 'Node', cls: 'ok' };
  return { label: 'TVBox', cls: 'acc' };
}

export function normalizeSourceUrl(url) {
  // 中文名 .json / 中文域名：统一转成 percent 编码 + punycode，
  // 如 http://服务器/pi/饭太硬.json -> http://服务器/pi/%E9%A5%AD%E5%A4%AA%E7%A1%AC.json
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return u;
  try { return new URL(u).href; } catch { return u; }
}
function defaultSourceName(url) {
  if (url === 'pan-search://') return '旧版网盘资源（请重新配置）';
  if (url.startsWith('tvbox-local://')) return '本地 JSON';
  if (url === 'drpy-corpus://') return '内置 JS 源库';
  if (url === 'builtin://node') return '内置 Node 站点';
  if (url.startsWith('local://')) {
    try { return decodeURIComponent(url.slice(8)).replace(/\.json$/i, ''); } catch { return url.slice(8); }
  }
  try {
    const parsed = new URL(url);
    const file = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    if (/\.json$/i.test(file)) return file.replace(/\.json$/i, '');
    return parsed.hostname;
  } catch { return url.slice(0, 24); }
}
// 旧订阅可能保存的是未转义的中文地址。只用标准化地址去重，保留原有缓存和历史键。
function sourceKey(url) {
  try { return new URL(url).href; } catch { return url; }
}
export function newSources(items, current = getSources()) {
  const seen = new Set(current.map(s => sourceKey(s.url)));
  const sources = [];
  for (const item of items) {
    const url = item?.url?.trim();
    if (!url) continue;
    const key = sourceKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ ...item, name: item.name?.trim() || defaultSourceName(url), url });
  }
  return sources;
}
// 多仓导入：批量添加 [{name,url}]，已存在的跳过（中文地址标准化后去重，
/// 保留 localConfig 等附加字段）。返回 {list, added, skipped} 或 null（保存失败）
export function addSources(entries) {
  let result = null;
  const items = (entries || []).map(e => ({ ...e, url: normalizeSourceUrl(e && e.url) }));
  const ok = change(K.SOURCES, [], list => {
    const added = newSources(items, list);
    result = { list: list.concat(added), added: added.length, skipped: items.length - added.length };
    if (added.length) return result.list;
  });
  return ok ? result : null;
}
export function addSource(name, url) {
  url = normalizeSourceUrl(url);
  if (!url) { toast('请填写源地址', 'err'); return null; }
  const result = addSources([{ name, url }]);
  if (result?.added === 0) toast('该源已存在', 'err');
  return result?.added ? result.list : null;
}
// 本地文件导入（中文名.json）：配置内容存本机，源地址记为 local://<文件名>
export function saveLocalConfig(fileName, config, localDir) {
  const name = String(fileName || '本地源.json').trim() || '本地源.json';
  const url = 'local://' + name;
  const ok = change(K.LOCAL_CONFIGS, {}, map => ({ ...map, [url]: config }));
  if (!ok) return null;
  // 记录配置文件所在目录，相对 ./py/xxx.py 按此目录解析；拿不到路径时清掉旧记录
  change(K.LOCAL_DIRS, {}, map => {
    const m = { ...map };
    if (localDir) m[url] = localDir; else delete m[url];
    return m;
  });
  return url;
}
export function getLocalConfig(url) {
  return readJSON(K.LOCAL_CONFIGS, {})[url] || null;
}
export function getLocalDir(url) {
  return readJSON(K.LOCAL_DIRS, {})[url] || '';
}
export function removeSource(url) {
  // 窗口中的下标可能已过期，删除时按地址定位。
  let index;
  if (!change(K.SOURCES, [], list => {
    index = list.findIndex(s => s.url === url);
    if (index >= 0) return list.filter((_, i) => i !== index);
  })) return null;
  const list = getSources();
  if (index >= 0) {
    deleteSourceCache(url);
    if (url.startsWith('local://')) {
      change(K.LOCAL_CONFIGS, {}, map => { const m = { ...map }; delete m[url]; return m; });
      change(K.LOCAL_DIRS, {}, map => { const m = { ...map }; delete m[url]; return m; });
    }
    const active = getActiveSourceIdx();
    const next = Math.min(active - (index < active ? 1 : 0), list.length - 1);
    if (active !== next) setActiveSourceIdx(next);
    if (index === active) setActiveSiteKey('');
    broadcast('config-changed', {});
  }
  return list;
}
export function markSourceUpdated(url, at = Date.now()) {
  return change(K.SOURCES, [], list => {
    const source = list.find(s => s.url === url);
    if (!source) return;
    source.lastUpdated = at;
    return list;
  });
}

// ---------- 外观设置（卡片大小 / 配色 / 视图等） ----------
export function getAppearance() { return readJSON(K.APPEARANCE, {}); }
export function saveAppearance(v) { return writeJSON(K.APPEARANCE, v || {}); }

// ---------- 源站点列表缓存（秒开站点列表 + 离线兜底） ----------
// 内存写穿层：热路径（排序比较器/跨源定位）不再每次整表 JSON.parse 数百 KB
let _srcMap = null;
// storage 事件跨窗口同步（同源多窗口共享 localStorage）——只在模块加载时
// 注册一次，此前挂在 srcMap 重建路径里，每次失效重建都会多挂一个监听器
window.addEventListener('storage', (e) => {
  if (e.key === K.SRC_CACHE) _srcMap = null;   // 失效，下次读时重建
});
function srcMap() {
  if (_srcMap) return _srcMap;
  _srcMap = readJSON(K.SRC_CACHE, {});
  return _srcMap;
}
export function getSourceCache(url) {
  const cached = srcMap()[url];
  // 旧版的近似 CSP 映射不能再作为启动或跨订阅恢复的路由依据。
  if (!cached?.routingVersion && cached?.sites?.some(s => /^csp_/i.test(s?.api))) return null;
  return cached || null;
}
export function setSourceCache(url, data) {
  const map = { ...srcMap(), [url]: { ...data, routingVersion: 1, updatedAt: data.updatedAt || Date.now() } };
  try { localStorage.setItem(K.SRC_CACHE, JSON.stringify(map)); _srcMap = map; }
  catch {
    try {
      const reduced = { [url]: map[url] };
      localStorage.setItem(K.SRC_CACHE, JSON.stringify(reduced));
      _srcMap = reduced;
    } catch (e) { _srcMap = null; warn(e); }
  }
}
export function clearSourceCache() {
  _srcMap = null;
  localStorage.removeItem(K.SRC_CACHE);
  localStorage.removeItem('tvboxw_home_cache_v1');
}
function deleteSourceCache(url) {
  const map = { ...srcMap() };
  if (map[url]) { delete map[url]; if (writeJSON(K.SRC_CACHE, map)) _srcMap = map; }
}
export function getActiveSourceIdx() {
  const n = Number(readJSON(K.ACTIVE_SRC, -1));
  return Number.isInteger(n) ? n : -1;
}
export function setActiveSourceIdx(i) { return writeJSON(K.ACTIVE_SRC, i); }
export function getActiveSiteKey() { return readJSON(K.ACTIVE_SITE, '') || ''; }
export function setActiveSiteKey(k) { writeJSON(K.ACTIVE_SITE, k || ''); }

// ---------- 作品与分集进度 ----------
export const sameWork = (a, b) => a.siteKey === b.siteKey && String(a.vodId) === String(b.vodId) &&
  (!a.sourceId || !b.sourceId || a.sourceId === b.sourceId);
export const episodeKey = row => JSON.stringify([row.lineName ?? row.lineIndex, row.epId || row.epName || row.epIndex]);
export const getHistory = () => readJSON(K.HISTORY, []);
export function findHistory(work) { return getHistory().find(h => sameWork(h, work)); }

// 续播兼容没有 sourceId 的旧记录，封面则只在同订阅、同站点、同作品内复用。
function posterKey(work) {
  if (!work?.siteKey || work.vodId == null || work.vodId === '') return '';
  return JSON.stringify([work.sourceId || '', work.siteKey, String(work.vodId)]);
}
function posterFromHistory(work, history) {
  const key = posterKey(work);
  if (!key) return '';
  const row = history.find(h => posterKey(h) === key);
  if (!row) return '';
  for (const record of [row, ...(row.episodes || [])]) {
    if (posterKey(record) !== key) continue;
    const pic = posterSource(record);
    if (pic) return pic;
  }
  return '';
}
export function findSavedPoster(work) {
  const key = posterKey(work);
  if (!key) return '';
  return posterFromHistory(work, getHistory()) || posterSource(getFavorites().find(f => posterKey(f) === key));
}

// 只合并展示，不改写各站点用于选集、续播的原始进度。内置站和订阅站可能
// 指向同一详情路径。跨站还要核对片名和海报，避免合并同名片或站内数字 ID。
function historyGroupKey(h) {
  const id = String(h.vodId);
  if (h.vodName && h.vodPic && /^(?:https?:\/\/|\/)\S+/i.test(id)) {
    return JSON.stringify(['detail', id, h.vodName, h.vodPic]);
  }
  return JSON.stringify(['site', h.sourceId || '', h.siteKey, id]);
}
export function getHistoryGroups() {
  const groups = new Map();
  for (const { episodes, ...current } of getHistory()) {
    const key = historyGroupKey(current);
    if (!groups.has(key)) groups.set(key, { key, records: [] });
    groups.get(key).records.push(current, ...(episodes || []));
  }
  // 多窗口可单独更新旧集进度，不能假定数组第一项一定是最后观看的一集。
  const recentFirst = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
  for (const { records } of groups.values()) records.sort(recentFirst);
  return [...groups.values()].sort((a, b) => recentFirst(a.records[0], b.records[0]));
}
// 补旧数据只影响展示。分组和删除仍使用原始记录的 key，不改写进度或收藏。
export function getLibrary() {
  const history = getHistoryGroups(), favorites = getFavorites();
  const posters = new Map(), missing = [];
  function collect(item) {
    const key = posterKey(item);
    if (!key) return;
    const pic = posterSource(item);
    if (!pic) missing.push([item, key]);
    else {
      item.vodPic = pic;
      if (!posters.has(key)) posters.set(key, pic);
    }
  }
  for (const group of history) group.records.forEach(collect);
  favorites.forEach(collect);
  for (const [item, key] of missing) item.vodPic = posters.get(key) || '';
  return { history, favorites };
}
export function removeHistoryGroup(key) {
  return change(K.HISTORY, [], list => list.filter(h => historyGroupKey(h) !== key));
}

export function savePlayHistory(entry) {
  if (!entry?.siteKey || entry.vodId == null) return false;
  return change(K.HISTORY, [], list => {
    const prior = list.find(h => sameWork(h, entry));
    const episodes = prior?.episodes || [];
    const row = { ...entry, vodPic: posterSource(entry) || posterFromHistory(entry, list), updatedAt: Date.now() };
    if (prior && episodeKey(prior) !== episodeKey(row)) {
      const { episodes: ignored, ...old } = prior;
      episodes.unshift(old);
    }
    row.episodes = episodes.filter((ep, i, arr) => episodeKey(ep) !== episodeKey(row) &&
      arr.findIndex(x => episodeKey(x) === episodeKey(ep)) === i).slice(0, 79);
    return [row, ...list.filter(h => !sameWork(h, row))].slice(0, 200);
  });
}
export function updateHistoryProgress(work, currentTime, duration) {
  if (!work) return;
  change(K.HISTORY, [], list => {
    const row = list.find(h => sameWork(h, work));
    if (!row) return;
    const it = [row, ...(row.episodes || [])].find(h => episodeKey(h) === episodeKey(work) && h.playSession === work.playSession);
    if (!it) return;
    if (currentTime > 0 && isFinite(currentTime)) it.currentTime = Math.floor(currentTime);
    if (duration > 0 && isFinite(duration)) it.duration = Math.floor(duration);
    it.updatedAt = Date.now();
    return list;
  });
}
export function removeHistoryItem(item) {
  const key = episodeKey(item);
  return change(K.HISTORY, [], list => list.flatMap(h => {
    if (!sameWork(h, item)) return [h];
    // 旧记录可能缺少订阅标识。删除必须精确匹配选中的记录，不能沿用续播的宽松匹配。
    const kept = [h, ...(h.episodes || [])].filter(ep =>
      (ep.sourceId || '') !== (item.sourceId || '') || episodeKey(ep) !== key);
    return kept.length ? [{ ...kept[0], episodes: kept.slice(1) }] : [];
  }));
}
export function clearHistory() { return writeJSON(K.HISTORY, []); }

// ---------- 收藏 ----------
export const getFavorites = () => readJSON(K.FAVS, []);
export function isFavorite(siteKey, vodId, sourceId) {
  return getFavorites().some(f => sameWork(f, { siteKey, vodId, sourceId }));
}
export function updateFavorites(update) { return change(K.FAVS, [], update); }
export function toggleFavorite(item) {
  let added = false;
  const ok = updateFavorites(list => {
    added = !list.some(f => sameWork(f, item));
    if (!added) return list.filter(f => !sameWork(f, item));
    const vodPic = posterSource(item) || posterFromHistory(item, getHistory());
    return [{ ...item, vodPic, addedAt: Date.now() }, ...list].slice(0, 500);
  });
  return ok ? added : null;
}

// ---------- 搜索历史 ----------
export function getSearchHistory() { return readJSON(K.SEARCH_HISTORY, []); }
export function addSearchHistory(kw) {
  if (!kw) return;
  let list = getSearchHistory().filter(k => k !== kw);
  list.unshift(kw);
  writeJSON(K.SEARCH_HISTORY, list.slice(0, 12));
}
export function removeSearchHistory(kw) {
  writeJSON(K.SEARCH_HISTORY, getSearchHistory().filter(k => k !== kw));
}
export function clearSearchHistory() { writeJSON(K.SEARCH_HISTORY, []); }

// ---------- 应用设置 ----------
const DEFAULT_SETTINGS = {
  autoNext: true,
  preResolveNext: true,
  videoDecoder:'auto', mpvCacheMiB:0,
  cacheMode: 'balanced', baiduSeek: 'fast', dragPrefetch: true, autoNextMode: 'line', seekStep: 5,
  onlineChinese: true,
  pausePrebuffer: true,       // 暂停时后台预缓冲（HLS 调大缓冲上限 / 直连网关预取）
  pausePrebufferMinutes: 3,   // 预缓冲时长（分钟）：暂停期间向前囤的量
  sourceAutoUpdateHours: 12,  // 源配置自动更新间隔（0=关闭）
  playerUiHideSeconds: 2.8,   // 播放窗口控制条自动隐藏时长（秒，0=永不隐藏）
  playerOsdSeconds: 1.4,      // 播放窗口顶部提示（OSD）显示时长（秒）
  playerUiShow: {},            // 播放窗口各功能按钮显隐 {key:false=隐藏}，缺省显示
  logEnabled: true,           // 是否写入运行/播放日志
  logLevel: 'info'            // error | warn | info | debug
};
export function getSettings() {
  // QTM：全局片头/片尾秒数保留作兜底，按作品设置（tvboxw_skip）优先。
  return { skipIntro: 0, skipOutro: 0, ...DEFAULT_SETTINGS, ...readJSON(K.SETTINGS, {}) };
}
export function saveSettings(patch) {
  return change(K.SETTINGS, {}, settings => ({ ...settings, ...patch }));
}

// ---------- 跨窗口联动 ----------
const bus = new BroadcastChannel('tvboxwin-bus');
export function broadcast(type, data) { bus.postMessage({ type, data }); }
export function onBroadcast(handler) {
  bus.addEventListener('message', e => handler(e.data || {}));
}
