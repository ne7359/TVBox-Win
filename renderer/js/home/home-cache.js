import { djb2 } from '../ui.js';

// 首页只在网络异常时兜底，不替代正常加载。限制整个缓存，给订阅等其他数据留出空间。
const STORAGE_KEY = 'tvboxw_home_cache_v1';
const TTL = 30 * 60 * 1000;
const MAX_SITES = 12;
const MAX_CHARS = 512 * 1024;

function siteId(site, sourceUrl) {
  if (!site || !(site.key || site.name) || site._ok === false || site.enable === false ||
      site._virtualLives || site._engine === 'live' || site.key === '__lives__' || site.api === '_lives') return '';
  if (site._ext && !sourceUrl && !site._extSrc) return '';
  // 订阅地址、脚本、接口和扩展配置可能含凭证，仅保留它们的摘要。
  const route = JSON.stringify([sourceUrl, site._extSrc, site.key || site.name, site.type, site.api,
    site._engine, site._alias, site._extCmsBase, site.ext, site._python, site._drpy]);
  let check = 2166136261;
  for (let i = 0; i < route.length; i++) check = Math.imul(check ^ route.charCodeAt(i), 16777619);
  return djb2(route).toString(36) + '-' + (check >>> 0).toString(36);
}

// 只存卡片、分类和筛选控件需要的标量，不保存详情、播放线路、请求头或带凭证的地址。
const sensitive = /(?:^|[?&#@\s])(?:(?:access_|refresh_)?token|auth(?:orization|_key)?|(?:api_?)?key|cookie|headers?|pwd|password|sig|(?:x-amz-)?sign(?:ature)?|session(?:id)?)[=:]|https?:\/\/[^/?#\s]*@|\.(?:m3u8|mp4|mkv|mpd|flv)(?:[?#]|$)/i;
function validId(value) {
  return Number.isFinite(value) || (typeof value === 'string' && value.trim() !== '');
}

function fields(value, keys) {
  const out = {};
  for (const key of keys) {
    const v = value?.[key];
    if (Number.isFinite(v) || typeof v === 'boolean' ||
        (typeof v === 'string' && v.length <= 2048 && !sensitive.test(v))) out[key] = v;
  }
  return out;
}

function filterGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const result = [];
  for (const group of groups) {
    const item = fields(group, ['key', 'name']);
    if (!item.key || sensitive.test(item.key + '=') || !Array.isArray(group.value)) continue;
    item.value = group.value.map(option => fields(option, ['n', 'v'])).filter(option => option.v != null);
    if (item.value.length) result.push(item);
  }
  return result;
}

function page(data, classes) {
  const result = fields(data, ['page', 'pagecount', 'total', 'limit', 'hasMore', 'more', 'has_more', 'replaceFilters']);
  const list = Array.isArray(data.list) ? data.list : [];
  result.list = list.slice(0, 120).map(item => fields(item, [
    'vod_id', 'vod_name', 'vod_pic', 'vod_remarks', 'vod_year', 'vod_area', 'vod_actor', 'type_name'
  ])).filter(item => validId(item.vod_id) && typeof item.vod_name === 'string' && item.vod_name.trim());
  if (Array.isArray(data.filters)) result.filters = filterGroups(data.filters);
  else if (data.filters) {
    result.filters = Object.fromEntries(classes.map(c => [c.type_id, filterGroups(data.filters[c.type_id])])
      .filter(([, groups]) => groups.length));
  }
  return result;
}

function snapshot(home, category, at) {
  if (!home || home.error || home.success === false || home.ok === false) return null;
  const classes = (Array.isArray(home.class) ? home.class : [])
    .map(c => fields(c, ['type_id', 'type_name']))
    .filter(c => validId(c.type_id))
    .map(c => ({ ...c, type_id: String(c.type_id).trim() }));
  const result = { at, home: { class: classes, ...page(home, classes) } };
  if (result.home.list.length) return result;
  // 首页无推荐时只保存自动进入的首分类第一页，不能混入其他分类或筛选后的列表。
  if (!classes.length || !category || category.error || category.success === false || category.ok === false ||
      Number(category.page ?? category.pg ?? 1) !== 1 || Object.keys(category.extend || {}).length ||
      (category.tid != null && String(category.tid) !== classes[0].type_id)) return null;
  result.category = page(category, classes);
  return result.category.list.length ? result : null;
}

function entries() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > MAX_CHARS) return [];
    const rows = JSON.parse(raw);
    const now = Date.now();
    return rows.filter(row => Number.isFinite(row?.at) && row.at <= now && now - row.at < TTL);
  } catch { return []; }
}

export function readHomeCache(site, sourceUrl) {
  const id = siteId(site, sourceUrl);
  const row = id && entries().find(item => item.id === id);
  return row ? snapshot(row.home, row.category, row.at) : null;
}

// 站点成功返回新列表，但本轮批量补图超时。只复用同一接口、同一 ID 且同名的封面。
export function restorePosters(page, snapshot) {
  if (!snapshot || !page.list?.length) return;
  const prior = snapshot.category || snapshot.home;
  const covers = new Map(prior.list.filter(v => v.vod_pic).map(v => [String(v.vod_id), v]));
  for (const item of page.list) {
    if (item.vod_pic || item.vod_id == null) continue;
    const old = covers.get(String(item.vod_id));
    if (old && old.vod_name === item.vod_name) item.vod_pic = old.vod_pic;
  }
}

export function writeHomeCache(site, sourceUrl, home, category) {
  const id = siteId(site, sourceUrl);
  const data = id && snapshot(home, category, Date.now());
  if (!data) return false;
  const rows = [JSON.stringify({ id, ...data })];
  let chars = rows[0].length + 2;
  if (chars > MAX_CHARS) return false;
  for (const row of entries()) {
    if (row.id === id) continue;
    const raw = JSON.stringify(row);
    chars += raw.length + 1;
    if (chars > MAX_CHARS || rows.length >= MAX_SITES) break;
    rows.push(raw);
  }
  // 只裁掉旧首页，写入失败不会清除之前可读的缓存，也不影响当前页。
  while (rows.length) {
    try { localStorage.setItem(STORAGE_KEY, '[' + rows.join(',') + ']'); return true; } catch { /* 空间不足 */ }
    rows.pop();
  }
  return false;
}

export function clearHomeCache(site, sourceUrl) {
  const id = siteId(site, sourceUrl);
  if (!id) return false;
  const rows = entries().filter(row => row.id !== id);
  try {
    if (rows.length) localStorage.setItem(STORAGE_KEY, JSON.stringify(rows));
    else localStorage.removeItem(STORAGE_KEY);
    return true;
  } catch { return false; }
}
