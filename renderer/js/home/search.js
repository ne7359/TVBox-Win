import { $, el, skeletonGrid } from '../ui.js';
import { addResults, chooseSource, score, stationId } from './discovery.js';
import { safeFetchJson, spiderCall } from '../spider.js';
import * as store from '../store.js';
import { logEvent } from '../logger.js';

// ===================== 全网搜索 =====================
function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

let builtinSitesCache = null, builtinAt = 0, builtinGeneration = 0;
export function invalidateBuiltinSites() {
  builtinGeneration++;
  builtinSitesCache = null;
}
async function getBuiltinSites() {
  if (builtinSitesCache && Date.now() - builtinAt < 10 * 60e3) return builtinSitesCache;
  const generation = builtinGeneration;
  try {
    const data = await safeFetchJson('/api/config', null, 15000);
    if (generation !== builtinGeneration) return builtinSitesCache || [];
    const cfgRoot = data.video || data;
    const sites = (cfgRoot.sites || []).map(s => ({ ...s, _ok: true, __builtin: true }));
    if (sites.length) {
      builtinSitesCache = sites;
      builtinAt = Date.now();
    }
    return builtinSitesCache || [];
  } catch { return builtinSitesCache || []; }
}

export function initSearch({ state, currentSites, switchView, cards, openPlayerForVod }) {
  const { bindGridDelegation, createVideoCard, cardData } = cards;
  async function buildSearchPool() {
    const pool = [];
    const aliasSeen = new Set();
    for (const s of currentSites()) {
      if (!s.api && !s._ext) continue;
      if (s.searchable === 0) continue;
      if (s._ok === false) continue;
      const alias = s._alias || s.key || s.name;
      if (aliasSeen.has(alias)) continue;
      aliasSeen.add(alias);
      pool.push(s);
    }
    const builtins = await getBuiltinSites();
    for (const s of builtins) {
      const alias = s.key || s.name;
      if (aliasSeen.has(alias)) continue;
      // 与当前源站点同名/同别名的内置站跳过
      if (currentSites().some(x => (x._alias || x.key || x.name) === alias)) continue;
      aliasSeen.add(alias);
      pool.push(s);
    }
    const stats = store.readJSON('tvboxw_health', {});
    const stat = s => stats[stationId(s, state.config?.sourceUrl)];
    return pool.filter(s => stat(s)?.priority !== -1).sort((a, b) => score(stat(b)) - score(stat(a))).slice(0, 70);
  }

  async function performSearch(kw) {
    kw = String(kw || '').trim();
    if (!kw) return;
    store.addSearchHistory(kw);
    searchFilterAlias = '';   // 新搜索重置源筛选，避免旧筛选把新结果过滤成空
    searchChipsSig = '';
    switchView('search', true);
    $('#searchInput').value = kw;
    $('#searchHead').innerHTML = '';
    $('#srcChips').classList.add('hidden');
    const host = $('#searchGridHost');
    host.innerHTML = '';
    host.append(skeletonGrid(18));

    if (state.searchCtl) state.searchCtl.abort();
    const ctl = new AbortController();
    state.searchCtl = ctl;

    // 搜索结果不做任何缓存（含内存/磁盘层）：时效性强，重复搜索永远实时打引擎

    const pool = await buildSearchPool();
    if (ctl.signal.aborted) return;
    const extSrc = state.config ? state.config.sourceUrl : '';
    const groups = new Map();   // normKey → {title, remarks, items:[{item, site}]}
    let failCount = 0, done = 0;
    let renderTimer = null;

    const scheduleRender = () => {
      if (renderTimer) return;
      renderTimer = setTimeout(() => {
        renderTimer = null;
        if (!ctl.signal.aborted) renderSearchResults(kw, groups, failCount, pool.length, done, finished);
      }, 350);
    };

    const searchOne = async (site) => {
      const started = performance.now();
      try {
        const data = await spiderCall(site, 'search', { wd: kw, pg: 1 }, extSrc, 30000, ctl.signal);
        if (ctl.signal.aborted) return;
        if (data.error) throw Error(data.error);
        addResults(groups, site, data.list || [], extSrc, normTitle);
        store.recordHealth(stationId(site, extSrc), true, performance.now() - started);
      } catch (e) {
        if (!ctl.signal.aborted) {
          failCount++;
          logEvent('debug', 'Search', `站点「${site.name || site.key || '未命名'}」搜索失败：${e.message || e}`);
          store.recordHealth(stationId(site, extSrc), false, performance.now() - started);
        }
      } finally {
        done++;
        scheduleRender();
      }
    };

    // 并发池：固定 10 路并发持续消化站点队列，单个慢站（30s 超时）不再拖住整批
    let cursor = 0, pending = 0, finished = false;
    const Kick = () => {
      if (ctl.signal.aborted) return;
      while (pending < 10 && cursor < pool.length) {
        const site = pool[cursor++];
        pending++;
        searchOne(site).finally(() => {
          pending--;
          if (ctl.signal.aborted) return;   // 已被新搜索中止：旧尾包不得覆盖新结果
          if (cursor >= pool.length && pending === 0) {
            if (finished) return;
            finished = true; clearTimeout(renderTimer);
            renderSearchResults(kw, groups, failCount, pool.length, done, true);
          } else {
            Kick();
          }
        });
      }
      if (cursor >= pool.length && pending === 0 && !finished && !ctl.signal.aborted) {
        finished = true; clearTimeout(renderTimer);
        renderSearchResults(kw, groups, failCount, pool.length, done, true);
      }
    };
    Kick();
  }

  let searchFilterAlias = '';
  let searchChipsSig = '', searchChipsBuiltAt = 0;   // chips 重建签名/上次构建时间
  function renderSearchResults(kw, groups, failCount, poolSize, doneCount, settled) {
    const head = $('#searchHead');
    const host = $('#searchGridHost');
    const list = Array.from(groups.values());
    head.innerHTML = '';
    head.append(el('h2', {}, `全网聚合搜索「${kw}」`),
      el('div', { class: 'sub' }, settled
        ? `共 ${list.length} 部 · 覆盖 ${poolSize} 个源${failCount ? ` · ${failCount} 个源未响应` : ''}`
        : `正在搜索… 已完成 ${doneCount}/${poolSize} 个源 · 已找到 ${list.length} 部`));

    // 源筛选 chips：结果累积期间每 350ms 重渲染一次，70 源时是每秒 2~3 次
    // 的「销毁+重建 70 按钮 + O(源×组×条目) 计数」——按签名跳过未变化的重建
    // （结果数在变的时段由进度文案承担反馈），2s 强制刷新一次计数
    const chips = $('#srcChips');
    const aliases = new Set();
    for (const g of list) for (const it of g.items) aliases.add(it.site.name || it.site.key);
    const aliasSig = [...aliases].sort().join('|');
    const chipsStale = !searchChipsSig || searchChipsSig !== aliasSig || Date.now() - searchChipsBuiltAt > 2000 || settled;
    if (aliases.size > 1) {
      chips.classList.remove('hidden');
      if (chipsStale) {
        searchChipsSig = aliasSig;
        searchChipsBuiltAt = Date.now();
        chips.innerHTML = '';
        chips.append(el('button', {
          class: `chip ${!searchFilterAlias ? 'active' : ''}`,
          onclick: () => { searchFilterAlias = ''; renderSearchResults(kw, groups, failCount, poolSize, doneCount, settled); }
        }, `全部源`));
        for (const a of aliases) {
          const count = list.reduce((n, g) => n + g.items.filter(it => (it.site.name || it.site.key) === a).length, 0);
          chips.append(el('button', {
            class: `chip ${searchFilterAlias === a ? 'active' : ''}`,
            onclick: () => { searchFilterAlias = a; renderSearchResults(kw, groups, failCount, poolSize, doneCount, settled); }
          }, `${a} (${count})`));
        }
      } else {
        // 只同步选中态
        [...chips.children].forEach((btn, i) => {
          if (i === 0) btn.classList.toggle('active', !searchFilterAlias);
          else btn.classList.toggle('active', btn.textContent.startsWith(searchFilterAlias + ' ('));
        });
      }
    } else {
      chips.classList.add('hidden');
      searchChipsSig = '';
    }

    // 增量渲染（首帧清掉骨架屏；筛选源变化时全量重绘——增量逻辑只适配"只增不减"）
    if (host.querySelector('.skeleton')) host.innerHTML = '';
    const filterKey = searchFilterAlias || '__all__';
    if (host.dataset.filter !== filterKey) {
      host.innerHTML = '';
      host.dataset.filter = filterKey;
    }
    const filtered = searchFilterAlias
      ? list.map(g => ({ ...g, items: g.items.filter(it => (it.site.name || it.site.key) === searchFilterAlias) }))
          .filter(g => g.items.length)
      : list;
    const total = filtered.length;
    if (settled && !total) {
      host.replaceChildren(el('div', { class: 'empty' }, el('div', { class: 'empty-title' },
        poolSize && failCount === poolSize ? '所有源均未响应，请检查连接后重试' : '没有找到相关影片，请尝试其他关键词')));
      return;
    }
    if (!total) return;
    let grid = host.querySelector('.grid');
    if (!grid) {
      grid = el('div', { class: 'grid' });
      grid.cards = new Map();
      bindGridDelegation(grid);
      host.replaceChildren(grid);
    }
    const stats = store.readJSON('tvboxw_health', {});
    for (const group of filtered) {
      const old = grid.cards.get(group.key);
      if (old && old.n === group.items.length) continue;
      const items = group.items.slice().sort((a, b) => score(stats[b.station]) - score(stats[a.station]));
      const best = items[0];
      const count = new Set(items.map(r => r.station)).size;
      const label = items.length > 1 ? count + ' 源 · ' + items.length + ' 条' : (best.site.name || best.site.key);
      const card = old?.card || createVideoCard(best.item, { site: best.site, siteLabel: label });
      if (old) {
        card.querySelector('.site-tag').textContent = label;
        cardData.get(card).site = best.site;
      }
      cardData.get(card).open = () => chooseSource(items, r => openPlayerForVod(r.item, r.site, null, r.src));
      if (!old) grid.append(card);
      grid.cards.set(group.key, { card, n: items.length });
    }
  }

  // 搜索框交互
  const searchInput = $('#searchInput');
  searchInput.addEventListener('keydown', (e) => {
    // isComposing/keyCode 229：中文输入法组词时按 Enter 是"上屏"不是"搜索"，必须放行
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      const kw = searchInput.value.trim();
      if (kw) { $('#searchHistoryPop').classList.add('hidden'); performSearch(kw); }
    }
  });
  searchInput.addEventListener('focus', renderSearchHistoryPop);
  searchInput.addEventListener('input', renderSearchHistoryPop);
  function renderSearchHistoryPop() {
    const pop = $('#searchHistoryPop');
    const list = store.getSearchHistory();
    pop.innerHTML = '';
    if (!list.length) { pop.classList.add('hidden'); return; }
    pop.append(el('div', { class: 'sp-title' }, '最近搜索',
      el('span', { class: 'grow' }),
      el('span', { style: { cursor: 'pointer' }, onclick: () => { store.clearSearchHistory(); renderSearchHistoryPop(); } }, '清空')));
    for (const kw of list) {
      pop.append(el('div', { class: 'sp-item', onclick: () => { pop.classList.add('hidden'); performSearch(kw); } },
        el('span', { class: 'grow ellipsis' }, kw),
        el('span', {
          class: 'del', onclick: (e) => { e.stopPropagation(); store.removeSearchHistory(kw); renderSearchHistoryPop(); }
        }, '×')
      ));
    }
    pop.classList.remove('hidden');
  }
  // （点击外部关闭历史弹层的逻辑已并入上方统一的 document mousedown 处理器）
  return { performSearch, searchInput, getBuiltinSites };
}
