import { el, djb2 } from '../ui.js';
import { searchTitle } from '../spider.js';
import * as store from '../store.js';

export function sourceOf(site, url) {
  return site.__builtin || !site._ext ? 'builtin' : 's' + djb2(site._extSrc || url || '').toString(36);
}
export const stationId = (s, url) => JSON.stringify([sourceOf(s, url), s.key || s.name]);

// 以引擎适配结果为准，csp_ 站点可能已有内置或 JS 实现。保留组内顺序和原订阅缓存。
export function prepareSites(list, preferredKey) {
  const sites = list.toSorted((a, b) => Number(a._ok === false) - Number(b._ok === false));
  const preferred = preferredKey && sites.find(s => (s.key || s.name) === preferredKey);
  const site = preferred && preferred._ok !== false ? preferred
    : sites.find(s => s._ok !== false && (s.api || s._ext)) || preferred || sites[0];
  return { sites, site };
}

export function score(item) {
  if (!item) return 0;
  const rate = (item.playsOk + 1) / (item.plays + 2);
  return (item.priority || 0) * 100 + (rate - 0.5) * 20 - Math.min(10, item.streak * 2) - Math.min(3, item.ms / 5000);
}
export function addResults(groups, site, list, src, normalize) {
  for (const item of list) {
    if (!item?.vod_name || item.vod_id == null || searchTitle(item)) continue;
    const key = normalize(item.vod_name) + '|' + (item.vod_year || '');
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
export function showHealth(sites, url, test) {
  const modal = el('dialog', { class: 'tv-dialog' });
  const rows = el('div');
  const draw = () => {
    const stats = store.readJSON('tvboxw_health', {});
    rows.replaceChildren();
    for (const s of sites) {
      const id = stationId(s, url);
      const h = stats[id];
      const label = !h?.requests ? '未测试' : [
        h.streak ? '连败 ' + h.streak + ' 次' : '正常',
        Math.round(h.ms) + ' ms',
        h.plays ? '起播 ' + Math.round(100 * h.playsOk / h.plays) + '%' : '未播放',
        h.okAt ? '上次成功 ' + new Date(h.okAt).toLocaleString() : ''
      ].filter(Boolean).join(' · ');
      const button = el('button', { class: 'btn sm', onclick: async() => {
        button.disabled = true; button.textContent = '测试中…';
        const t = performance.now();
        let success = false;
        try { const data = await test(s); success = !!data && !data.error; } catch {}
        store.recordHealth(id, success, performance.now() - t);
        draw();
      } }, '测试');
      const mode = el('select', { title: '聚合搜索策略', onchange: () => store.recordHealth(id, null, 0, false, Number(mode.value)) },
        ...[[0, '默认'], [1, '优先'], [-1, '暂停搜索']].map(([v, title]) => el('option', { value: v }, title)));
      mode.value = String(h?.priority || 0);
      rows.append(el('div', { class: 'source-choice' }, el('div', { class: 'grow' }, s.name || s.key, el('div', { class: 'muted' }, label)), mode, button));
    }
  };
  modal.append(el('div', { class: 'view-head' }, el('h3', {}, '站点健康'), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: () => modal.close() }, '关闭')),
    el('p', { class: 'muted' }, '根据本机搜索、测试和起播记录排序。测试只请求所选站点的首页。'), rows);
  document.body.append(modal); modal.onclose = () => modal.remove(); draw(); modal.showModal();
}
