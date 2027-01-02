import { $, $$, el, fmtTime, fmtWhen, loadPoster, toast } from '../ui.js';
import { logInfo } from '../logger.js';
import { sourceOf, showHealth } from './discovery.js';
import { episodeLabel } from '../episode-label.js';
import { drawShelf } from './showcase.js';
import { playShare } from '../player-context.js';
import { probeSite } from './site-request.js';
import { I } from '../icons.js';
import * as store from '../store.js';

export function initLibrary({ state, cards, currentSites, switchView, selectSource, getBuiltinSites, openPlayerForVod }) {
  const { createVideoCard, bindGridDelegation } = cards;
  // ===================== 收藏视图 =====================
  function updateBadges() {
    $('#favBadge').textContent = store.getFavorites().length;
    $('#historyBadge').textContent = store.getHistoryGroups().length;
    for (const badge of $$('.sidebar .nav-badge')) badge.hidden = badge.textContent === '0';
  }

  function renderShelf() {
    const host = $('#recentShelf');
    host.replaceChildren();
    if (host.hidden) return;
    const { history: records, favorites } = store.getLibrary();
    const history = records.map(group => group.records[0]);
    const groups = [
      ['继续观看', history.filter(h => h.currentTime > 5 && (!h.duration || h.currentTime < h.duration - 60)), resumeFromHistory],
      ['最近观看', history, resumeFromHistory], ['最近收藏', favorites, openFavorite]
    ];
    drawShelf(host, groups, switchView);
  }
  $('#stationHealth').onclick = () => showHealth(currentSites(), state.config?.sourceUrl, probeSite);
  $('#historyQuery').oninput = () => renderHistory();
  $('#favFilter').onchange = () => renderFavorites();
  $('#favEdit').onclick = () => {
    $('#favHost').classList.toggle('editing');
    $('#favTools').classList.toggle('hidden');
    $('#favEdit').textContent = $('#favTools').classList.contains('hidden') ? '批量管理' : '完成';
    renderFavorites();
  };
  function editSelected(remove) {
    const selected = [...$('#favHost').querySelectorAll('input:checked')].map(c => c.item);
    if (!selected.length) return toast('请先勾选影片', 'warn');
    const group = $('#favGroup').value.trim();
    if (remove && !confirm('取消收藏选中的 ' + selected.length + ' 部影片？')) return;
    if (store.updateFavorites(list => list.flatMap(f => {
      if (!selected.some(item => store.sameWork(item, f))) return [f];
      return remove ? [] : [{ ...f, group }];
    }))) {
      $('#favFilter').value = '';
      store.broadcast('fav-updated', {});
      renderFavorites(); updateBadges(); renderShelf();
    }
  }
  $('#favMove').onclick = () => editSelected(false);
  $('#favRemove').onclick = () => editSelected(true);
  renderShelf();

  function renderFavorites() {
    const host = $('#favHost');
    const all = store.getLibrary().favorites, filter = $('#favFilter');
    const prev = filter.value;
    filter.replaceChildren(el('option', { value: '' }, '所有分组'), ...[...new Set(all.map(f => f.group).filter(Boolean))].map(g => el('option', { value: g }, g)));
    filter.value = all.some(f => f.group === prev) ? prev : '';
    const list = all.filter(f => !filter.value || f.group === filter.value);
    $('#favCount').textContent = `共 ${list.length} 部`;
    host.innerHTML = '';
    if (!list.length) {
      host.append(el('div', { class: 'empty' },
        el('div', { class: 'empty-icon', html: I.star }),
        el('div', { class: 'empty-title' }, '还没有收藏'),
        el('div', { class: 'empty-desc' }, '在首页推荐或播放窗口点击收藏按钮，就能在这里找到影片。')));
      return;
    }
    const grid = el('div', { class: 'grid' });
    bindGridDelegation(grid);
    for (const f of list) {
      const card = createVideoCard(
        { vod_id: f.vodId, vod_name: f.vodName, vod_pic: f.vodPic, vod_remarks: '' },
        { editing: host.classList.contains('editing') });
      card.querySelector('.vsub').textContent = [f.group, f.siteName || f.siteKey].filter(Boolean).join(' · ');
      if (host.classList.contains('editing')) {
        const check = el('input', { type: 'checkbox', 'aria-label': '选择 ' + f.vodName });
        check.item = f;
        card.append(check);
        card.addEventListener('click', e => { e.stopImmediatePropagation(); if (e.target !== check) check.checked = !check.checked; }, true);
        grid.append(card); continue;
      }
      // 收藏卡：点击时定位站点再开详情（跳过卡片内按钮）
      card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        e.stopImmediatePropagation();
        openFavorite(f);
      }, true);
      // 海报和列表共用取消收藏入口
      const del = el('button', {
        class: 'fav-remove', title: '取消收藏', 'aria-label': '取消收藏 ' + f.vodName, html: I.star,
        onclick: (e) => {
          e.stopPropagation();
          if (store.toggleFavorite(f) === null) return;
          store.broadcast('fav-updated', {});
          renderFavorites(); updateBadges(); renderShelf();
        }
      });
      card.append(del);
      grid.append(card);
    }
    host.append(grid);
  }

  /**
   * 跨源定位站点：当前源 → 其他源缓存（秒查，命中自动切源）→ 其他源在线加载（带进度）。
   * 找不到时自动切回原源。返回 { site, switched, srcName } 或 null。
   */
  async function locateSiteAcrossSources(siteKey, siteName, sourceId) {
    if (sourceId === 'builtin') {
      const builtin = (await getBuiltinSites()).find(s => (s.key || s.name) === siteKey);
      if (builtin) return { site: builtin, switched: false };
    }
    const match = (s) => s && ((s.key || s.name) === siteKey || (!!siteName && (s.name || s.key) === siteName));
    // 1) 当前源
    if (sourceId && sourceId !== 'builtin') {
      const i = state.sources.findIndex(s => sourceOf({ _ext: true }, s.url) === sourceId);
      if (i >= 0 && i !== state.activeIdx && await selectSource(i)) {
        const site = currentSites().find(match);
        if (site) return { site, switched: true, srcName: state.sources[i].name || '原订阅' };
      }
    }
    let site = currentSites().find(match);
    if (site) return { site, switched: false, srcName: '' };
    const originIdx = state.activeIdx;
    const order = state.sources.map((_, i) => i).filter(i => i !== originIdx);
    // 有缓存的源排前面（秒查）——预计算布尔数组，避免比较器内反复触发整表 JSON.parse
    const hasCache = state.sources.map(s => !!(store.getSourceCache(s.url) || {}).sites);
    order.sort((a, b) => (hasCache[a] ? 0 : 1) - (hasCache[b] ? 0 : 1));
    // 2) 其他源缓存秒查，命中直接切换
    for (const i of order) {
      const cached = store.getSourceCache(state.sources[i].url) || {};
      if ((cached.sites || []).some(match)) {
        await selectSource(i);
        site = currentSites().find(match);
        if (site) return { site, switched: true, srcName: state.sources[i].name || state.sources[i].url };
      }
    }
    // 3) 缓存未命中 → 在线逐个加载查找
    for (let n = 0; n < order.length; n++) {
      const i = order[n];
      const src = state.sources[i];
      logInfo('Library', `查找站点「${siteName || siteKey}」所在源：${src.name || '未命名源'}（${n + 1}/${order.length}）`);
      const ok = await selectSource(i);
      if (ok) {
        site = currentSites().find(match);
        if (site) return { site, switched: true, srcName: src.name || src.url };
      }
    }
    // 未找到：切回原源
    if (state.activeIdx !== originIdx) await selectSource(originIdx);
    return null;
  }

  async function openSaved(item, resume) {
    if (item.siteKey === 'push') return playShare(item, resume);
    const { siteKey, siteName, sourceId, vodId, vodName, vodPic } = item;
    const match = await locateSiteAcrossSources(siteKey, siteName, sourceId);
    if (!match) {
      toast('站点「' + (siteName || siteKey) + '」不在任何已配置的源中（可能已被源更新移除）', 'err', 4200);
      return;
    }
    if (match.switched) toast('已切换到源「' + match.srcName + '」', 'ok');
    openPlayerForVod({ vod_id: vodId, vod_name: vodName, vod_pic: vodPic }, match.site, resume);
  }
  function openFavorite(item) { return openSaved(item, null); }
  function resumeFromHistory(item) { return openSaved(item, item); }

  // ===================== 历史视图 =====================
  function refreshHistory() {
    renderHistory();
    updateBadges();
    renderShelf();
    store.broadcast('history-updated', {});
  }

  function progressLabel(h) {
    return '看到 ' + fmtTime(h.currentTime) + (h.duration ? ' / ' + fmtTime(h.duration) : '');
  }

  function episodeRow(h) {
    const label = [episodeLabel(h.epName).title, h.siteName || h.siteKey, h.lineName].filter(Boolean).join(' · ');
    return el('div', { class: 'h-episode' },
      el('button', { class: 'h-resume', title: h.epName || label, onclick: () => resumeFromHistory(h) },
        el('span', { class: 'ellipsis' }, label),
        el('span', { class: 'muted' }, progressLabel(h))),
      el('button', {
        class: 'icon-btn', html:I.close, title: '删除此条分集记录', 'aria-label': '删除记录 ' + label,
        onclick: () => { if (store.removeHistoryItem(h)) refreshHistory(); }
      }));
  }

  function renderHistory() {
    const host = $('#historyHost');
    const q = $('#historyQuery').value.trim().toLowerCase();
    const list = [];
    for (const group of store.getLibrary().history) {
      // 搜索旧集数时直接续播命中的一集，清空搜索后回到最近进度。
      const h = q ? group.records.find(item =>
        [item.vodName, item.siteName, item.epName, episodeLabel(item.epName).title, item.lineName].join(' ').toLowerCase().includes(q)
      ) : group.records[0];
      if (h) list.push({ ...group, h });
    }
    if (q) list.sort((a, b) => b.h.updatedAt - a.h.updatedAt);
    $('#historyCount').textContent = `共 ${list.length} 部`;
    host.replaceChildren();
    if (!list.length) {
      host.append(el('div', { class: 'empty' },
        el('div', { class: 'empty-icon', html: I.clock }),
        el('div', { class: 'empty-title' }, q ? '没有匹配的播放记录' : '暂无播放记录'),
        el('div', { class: 'empty-desc' }, q ? '换个片名、来源或集数试试。' : '开始观影后，播放进度会自动记录在这里，随时续播。')));
      return;
    }
    const today = new Date(), yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    let day = '';
    for (const { h, key, records } of list) {
      const next = new Date(h.updatedAt).toLocaleDateString();
      if (day !== next) {
        day = next;
        const date = day === today.toLocaleDateString() ? '今天' : day === yesterday.toLocaleDateString() ? '昨天' : day;
        host.append(el('h3', { class: 'h-day', title: day }, date));
      }
      const pct = h.duration ? Math.min(100, Math.round((h.currentTime / h.duration) * 100)) : 0;
      const multiple = records.length > 1;
      const group = el('div', { class: 'h-group' });
      const toggle = multiple && el('button', { class: 'btn sm h-toggle', 'aria-expanded': 'false', onclick: () => {
        const panel = group.querySelector('.h-episodes');
        if (panel) panel.remove();
        else group.append(el('div', { class: 'h-episodes' }, records.map(episodeRow)));
        toggle.setAttribute('aria-expanded', String(!panel));
        toggle.textContent = panel ? '分集记录' : '收起记录';
      } }, '分集记录');
      const poster = el('img', { loading: 'lazy', alt: h.vodName || '' });
      loadPoster(poster, h.vodPic, h.vodName);
      const label = episodeLabel(h.epName);
      const row = el('div', { class: 'h-item' },
        el('div', { class: 'h-poster' }, poster),
        el('div', { class: 'h-info' },
          el('div', { class: 'h-name ellipsis', title: h.vodName }, h.vodName || h.vodId),
          el('div', { class: 'h-meta ellipsis', title: h.epName },
            [label.title, label.meta, h.siteName || h.siteKey, h.lineName].filter(Boolean).join(' · ')),
          el('div', { class: 'h-stats' }, progressLabel(h), el('span', {}, fmtWhen(h.updatedAt))),
          el('div', { class: 'h-bar' }, el('i', { style: { width: pct + '%' } }))
        ),
        el('div', { class: 'h-actions' },
          toggle,
          el('button', { class: 'btn sm primary', onclick: () => resumeFromHistory(h) }, el('span', {html:I.play}), '继续播放'),
          el('button', {
            class: 'icon-btn', html: I.close, title: multiple ? '删除整部播放历史' : '删除播放记录',
            onclick: () => {
              if (multiple && !confirm(`删除《${h.vodName || h.vodId}》的全部 ${records.length} 条播放记录？`)) return;
              if (multiple ? store.removeHistoryGroup(key) : store.removeHistoryItem(h)) refreshHistory();
            }
          })
        )
      );
      row.addEventListener('click', e => { if (!e.target.closest('button')) resumeFromHistory(h); });
      group.append(row);
      host.append(group);
    }
  }

  $('#btnClearHistory').addEventListener('click', () => {
    if (!store.getHistory().length) return;
    if (confirm('确定清空全部播放历史？')) {
      if (!store.clearHistory()) return;
      refreshHistory();
      toast('已清空播放历史', 'ok');
    }
  });
  return { renderHistory, renderFavorites, renderShelf, updateBadges };
}
