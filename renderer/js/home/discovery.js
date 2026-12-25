import { el, djb2 } from '../ui.js';
import { searchTitle } from '../spider.js';
import * as store from '../store.js';

export function sourceOf(site, url) {
  return site.__builtin || !site._ext ? 'builtin' : 's' + djb2(site._extSrc || url || '').toString(36);
}
export const stationId = (s, url) => JSON.stringify([sourceOf(s, url), s.key || s.name]);

// 以引擎适配结果为准，csp_ 站点可能已有内置或 JS 实现。保留组内顺序和原订阅缓存。
export function prepareSites(list, preferredKey) {
  const rank = s => s._ok !== false ? 0 : s._needsAlternate ? 1 : 2;
  const sites = list.toSorted((a, b) => rank(a) - rank(b));
  const preferred = preferredKey && sites.find(s => (s.key || s.name) === preferredKey);
  const stats = store.readJSON('tvboxw_health', {});
  const usable = s => s._ok !== false && (s.api || s._ext);
  const site = preferred && (preferred._ok !== false || preferred._needsAlternate) ? preferred
    : sites.find(s => usable(s) && !coolingDown(s, s._extSrc, stats)) || sites.find(usable)
      || sites.find(s => s._needsAlternate) || preferred || sites[0];
  return { sites, site };
}

export function recordSiteHealth(site, url, ok, elapsedMs, listing = ok ? 'ready' : 'failed') {
  return store.recordHealth(stationId(site, url), ok, elapsedMs, false, undefined, listing);
}
export function isCooling(stat) { return store.recentFailures(stat) >= 2; }
export function coolingDown(site, url, stats = store.readJSON('tvboxw_health', {})) {
  return isCooling(stats[stationId(site, url)]);
}
export function score(item) {
  if (!item) return 0;
  const rate = ((item.playsOk || 0) + 1) / ((item.plays || 0) + 2);
  const failures = store.recentFailures(item);
  const delay = item.streak && !failures ? 0 : Math.min(3, (item.ms || 0) / 5000);
  return (item.priority || 0) * 100 + (rate - 0.5) * 20 - Math.min(10, failures * 2) - delay;
}
export function addResults(groups, site, list, src, normalize) {
  for (const item of list) {
    if (!item?.vod_name || item.vod_id == null || searchTitle(item)) continue;
    const key = normalize(item.vod_name, item) + '|' + (item.vod_year || '');
    let g = groups.get(key);
    if (!g) {
      g = { key, items: [], seen: new Set() };
      groups.set(key, g);
    }
    const station = stationId(site, src);
    const id = JSON.stringify([station, String(item.vod_id)]);
    if (g.seen.has(id)) continue;
    g.seen.add(id);
    g.items.push({ item, site, station, src, aliasLabel: site.__aliasLabel || '' });
  }
}
export function chooseSource(records, open) {
  if (records.length === 1) return open(records[0]);
  const modal = el('dialog', { class: 'tv-dialog' });
  const close = () => modal.close();
  modal.append(el('div', { class: 'view-head' }, el('h3', {}, records[0].item.vod_name), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: close }, '关闭')));
  records.forEach((r, i) => modal.append(el('button', {
    class: 'source-choice', onclick: () => { close(); open(r); }
  }, el('span', {}, (i === 0 ? '推荐 · ' : '') + (r.site.name || r.site.key)), el('span', { class: 'muted' }, [r.item.vod_year, r.item.vod_remarks].filter(Boolean).join(' · ')))));
  document.body.append(modal);
  modal.onclose = () => modal.remove();
  modal.showModal();
}
const listingLabels = { ready: '影片可加载', empty: '列表为空', search: '仅支持搜索', failed: '列表加载失败' };
export function healthLabel(site, h) {
  if (site._ok === false) return '暂不支持';
  const state = site._engine === 'pansoo' || site._engine === 'pansearch' ? 'search' : h?.listing;
  const failures = store.recentFailures(h);
  return [
    listingLabels[state] || '列表未测试',
    state && state !== 'search' && h?.listingMs != null && h.listingMs + ' ms',
    failures && '近期连续失败 ' + failures + ' 次',
    h?.plays && '起播 ' + Math.round(100 * h.playsOk / h.plays) + '%',
    h?.okAt && '上次成功请求 ' + new Date(h.okAt).toLocaleString()
  ].filter(Boolean).join(' · ');
}

export async function testSiteHealth(site, url, test, signal) {
  if (site._ok === false || signal?.aborted) return;
  const start = performance.now();
  let status;
  try {
    const data = await test(site, url, { signal });
    status = data?.list?.length ? 'ready' : 'empty';
  } catch (e) {
    status = e?.code === 'EMPTY_LIST' ? 'empty' : e?.code === 'SEARCH_ONLY' ? 'search' : 'failed';
  }
  if (signal?.aborted) return;
  // 明确的空列表和只提供搜索的站点都不算失败，也不能标成可加载。
  const ok = status === 'ready' ? true : status === 'failed' ? false : null;
  recordSiteHealth(site, url, ok, performance.now() - start, status);
}

export function showHealth(sites, url, test) {
  const modal = el('dialog', { class: 'tv-dialog' });
  const rows = el('div');
  const controller = new AbortController();
  const stats = store.readJSON('tvboxw_health', {});
  for (const s of sites) {
    const id = stationId(s, url);
    const label = el('div', { class: 'muted', title: s._reason }, healthLabel(s, stats[id]));
    const disabled = s._ok === false;
    const button = el('button', { class: 'btn sm', disabled, onclick: async() => {
      button.disabled = true; button.textContent = '测试中…';
      await testSiteHealth(s, url, test, controller.signal);
      if (controller.signal.aborted) return;
      label.textContent = healthLabel(s, store.readJSON('tvboxw_health', {})[id]);
      button.disabled = false; button.textContent = '测试';
    } }, '测试');
    const mode = el('select', { disabled, title: '聚合搜索策略', onchange: () => store.recordHealth(id, null, 0, false, Number(mode.value)) },
      ...[[0, '默认'], [1, '优先'], [-1, '暂停搜索']].map(([v, title]) => el('option', { value: v }, title)));
    mode.value = String(stats[id]?.priority || 0);
    rows.append(el('div', { class: 'source-choice' }, el('div', { class: 'grow' }, s.name || s.key, label), mode, button));
  }
  modal.append(el('div', { class: 'view-head' }, el('h3', {}, '站点健康'), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: () => modal.close() }, '关闭')),
    el('p', { class: 'muted' }, '测试首页，无推荐时检查首个分类。默认站点连续两次失败后暂缓搜索 1 分钟，可随时手动测试。'), rows);
  document.body.append(modal);
  modal.onclose = () => { controller.abort(); modal.remove(); };
  modal.showModal();
}
