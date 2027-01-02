import { $, el, loadPoster, loadedPoster, skeletonGrid } from '../ui.js';
import { addResults, chooseSource, isCooling, score, stationId } from './discovery.js';
import { posterSource, safeFetchJson, spiderCall } from '../spider.js';
import { I } from '../icons.js';
import * as store from '../store.js';
import { logEvent } from '../logger.js';

// ===================== 全网搜索 =====================
function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function resultCount(groups) {
  let count = 0;
  for (const group of groups.values()) count += group.items.length;
  return count;
}

export function scopedResourceSite(site) {
  return site && site._engine === 'pansearch' && site._ok !== false ? site : null;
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

// 先排除用户暂停和近期反复失败的站点；固定搜索源优先保留名额，其余取前 70 个。
export function rankSearchSites(sites, url, stats) {
  let cooling = 0;
  const ranked = [], pinned = [];
  for (const site of sites) {
    const h = stats[stationId(site, url)];
    if (h?.priority === -1) continue;
    if (h?.priority !== 1 && isCooling(h)) { cooling++; continue; }
    const row = { site, score: score(h) };
    (site.alwaysSearch || site._alwaysSearch ? pinned : ranked).push(row);
  }
  pinned.sort((a, b) => b.score - a.score);
  ranked.sort((a, b) => b.score - a.score);
  const pool = [];
  for (const row of [...pinned, ...ranked]) {
    if (pool.length >= 70) break;
    pool.push(row.site);
  }
  return { pool, cooling };
}

export function initSearch({ state, currentSites, switchView, cards, openPlayerForVod }) {
  const { bindGridDelegation, createVideoCard, cardData } = cards;
  let resourceSearch = null;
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
      if (currentSites().some(x => x._ok !== false && (x._alias || x.key || x.name) === alias)) continue;
      aliasSeen.add(alias);
      pool.push(s);
    }
    return rankSearchSites(pool, state.config?.sourceUrl, store.readJSON('tvboxw_health', {}));
  }

  async function performSearch(kw) {
    kw = String(kw || '').trim();
    if (!kw) return;
    $('#searchHistoryPop').classList.add('hidden');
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
    resourceSearch = null;

    // 搜索结果不做任何缓存（含内存/磁盘层）：时效性强，重复搜索永远实时打引擎
    const resourceSite = scopedResourceSite(state.site);
    if (resourceSite) return searchResourcePage(resourceSite, kw, 1, ctl, true);

    const { pool, cooling } = await buildSearchPool();
    if (ctl.signal.aborted) return;
    if (!pool.length && cooling) {
      host.replaceChildren(el('div', { class: 'empty' },
        el('div', { class: 'empty-title' }, '近期连续失败的站点已暂缓搜索'),
        el('div', { class: 'empty-desc' }, '请稍后重试，或打开「站点健康」手动测试。')));
      return;
    }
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
        if (!Array.isArray(data.list)) throw Error('站点返回的搜索列表格式错误');
        addResults(groups, site, data.list, extSrc, normTitle);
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
    const resourceSite = scopedResourceSite(state.site);
    const scopedName = resourceSite ? (resourceSite.name || '网盘资源') : '';
    const resourcePaging = resourceSite && resourceSearch && resourceSearch.kw === kw &&
      resourceSearch.ctl === state.searchCtl ? resourceSearch : null;
    const itemsCount = resourcePaging ? resultCount(groups) : list.length;
    let subText;
    if (resourcePaging) {
      if (resourcePaging.error && !itemsCount) {
        subText = `搜索失败 · ${scopedName}`;
      } else {
        const total = Math.max(itemsCount, Number(resourcePaging.total) || 0);
        const page = Math.max(1, Number(resourcePaging.page) || 1);
        const pages = Math.max(page, Number(resourcePaging.pagecount) || 1);
        subText = `已加载 ${itemsCount}${total ? ` / 共 ${total} 条` : ' 条'}` +
          (pages > 1 ? ` · 第 ${page}/${pages} 页` : '') + ` · ${scopedName}`;
      }
    } else if (scopedName) {
      subText = settled ? `共 ${list.length} 部 · ${scopedName}` : `正在搜索「${scopedName}」… 已找到 ${list.length} 部`;
    } else {
      subText = settled
        ? `共 ${list.length} 部 · 覆盖 ${poolSize} 个源${failCount ? ` · ${failCount} 个源未响应` : ''}`
        : `正在搜索… 已完成 ${doneCount}/${poolSize} 个源 · 已找到 ${list.length} 部`;
    }
    head.innerHTML = '';
    head.append(el('h2', {}, scopedName ? `网盘资源搜索「${kw}」` : `全网聚合搜索「${kw}」`),
      el('div', { class: 'sub' }, subText));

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
      if (resourcePaging?.error) {
        host.replaceChildren(el('div', { class: 'empty' },
          el('div', { class: 'empty-title' }, '网盘资源搜索失败'),
          el('div', { class: 'empty-desc' }, resourcePaging.error),
          el('button', { class: 'btn', onclick: () => performSearch(kw) }, '重试搜索')));
        return;
      }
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
      // 选片和封面分别处理，同组后到的图片可以补齐早到的无图卡片。
      const posters = items.map(r => posterSource(r.item, r.site)).filter(Boolean);
      const card = old?.card || createVideoCard(best.item, { site: best.site, siteLabel: label, posters });
      const img = card.querySelector('.poster img');
      if (old) {
        card.querySelector('.site-tag').textContent = label;
        card.querySelector('.source-label').textContent = label;
        card.setAttribute('aria-label', [card.querySelector('.vname').textContent, card.dataset.remarks, label].filter(Boolean).join('，'));
        cardData.get(card).site = best.site;
        if (posters.length) loadPoster(img, posters);
      }
      cardData.get(card).open = () => chooseSource(items, r => {
        const pic = loadedPoster(img);
        const item = pic && !posterSource(r.item, r.site) ? { ...r.item, vod_pic: pic } : r.item;
        openPlayerForVod(item, r.site, null, r.src);
      });
      if (!old) grid.append(card);
      grid.cards.set(group.key, { card, n: items.length });
    }
    renderResourceFooter(host, resourcePaging);
  }

  async function searchResourcePage(site, kw, pg, ctl, reset = false) {
    const extSrc = state.config ? state.config.sourceUrl : '';
    let rs;
    if (reset) {
      rs = resourceSearch = {
        site, kw, extSrc, ctl,
        groups: new Map(),
        page: 0,
        pagecount: 1,
        total: 0,
        loading: true,
        error: ''
      };
    } else {
      rs = resourceSearch;
      if (!rs || rs.ctl !== ctl || ctl.signal.aborted || rs.loading || pg > rs.pagecount) return;
      rs.loading = true;
      rs.error = '';
      renderSearchResults(kw, rs.groups, 0, 1, 1, true);
    }

    const started = performance.now();
    try {
      const data = await spiderCall(site, 'search', { wd: kw, pg }, extSrc, 30000, ctl.signal);
      if (ctl.signal.aborted || resourceSearch !== rs) return;
      if (data.error) throw Error(data.error);
      if (!Array.isArray(data.list)) throw Error('站点返回的搜索列表格式错误');

      // 网盘搜索的每条资源都是独立分享，不能按同名片名合并成一张卡片。
      addResults(rs.groups, site, data.list, extSrc, (_name, item) => String(item?.vod_id ?? item?.id ?? ''));
      const loaded = resultCount(rs.groups);
      const current = Math.max(pg, Number(data.page) || pg);
      const rawTotal = Number(data.total);
      if (Number.isFinite(rawTotal) && rawTotal >= 0) rs.total = rawTotal;
      else rs.total = Math.max(Number(rs.total) || 0, loaded);
      let pages = Number(data.pagecount ?? data.totalPages);
      if (!Number.isFinite(pages) || pages < 1) {
        const total = Number(data.total), limit = Number(data.limit);
        if (data.hasMore !== undefined) pages = data.hasMore ? current + 1 : current;
        else if (data.more === true || data.has_more === true) pages = current + 1;
        else if (total >= 0 && limit > 0) pages = Math.ceil(total / limit);
        else pages = data.list.length ? current + 1 : current;
      }
      if (!data.list.length) {
        pages = current;
        if (pg > 1) rs.total = loaded;
      }
      rs.page = current;
      rs.pagecount = Math.max(current, Math.floor(pages));
      rs.loaded = loaded;
      rs.loading = false;
      rs.error = '';
      store.recordHealth(stationId(site, extSrc), true, performance.now() - started);
      renderSearchResults(kw, rs.groups, 0, 1, 1, true);
    } catch (e) {
      if (ctl.signal.aborted || resourceSearch !== rs) return;
      rs.loading = false;
      rs.error = e.name === 'AbortError' ? '请求超时' : String(e.message || e);
      if (pg === 1) {
        rs.page = 0;
        store.recordHealth(stationId(site, extSrc), false, performance.now() - started);
        renderSearchResults(kw, rs.groups, 1, 1, 1, true);
      } else {
        renderSearchResults(kw, rs.groups, 0, 1, 1, true);
      }
    }
  }

  function renderResourceFooter(host, rs) {
    let footer = host.querySelector('.search-paging');
    if (!rs) {
      if (footer) footer.remove();
      return;
    }
    if (!footer) {
      footer = el('div', { class: 'search-paging' });
      host.append(footer);
    }
    footer.replaceChildren();
    const loaded = resultCount(rs.groups);
    const total = Math.max(loaded, Number(rs.total) || 0);
    if (rs.loading) {
      const next = Math.min(rs.page + 1, rs.pagecount);
      footer.append(el('div', { class: 'search-page-status', role: 'status' },
        el('span', { class: 'spinner' }), `正在加载第 ${next} 页…`));
      return;
    }
    if (rs.error) {
      footer.append(
        el('div', { class: 'search-page-status err' }, `加载第 ${rs.page + 1} 页失败：${rs.error}`),
        el('button', {
          class: 'btn',
          onclick: () => searchResourcePage(rs.site, rs.kw, rs.page + 1, rs.ctl, false)
        }, '重试加载')
      );
      return;
    }
    if (rs.page < rs.pagecount) {
      footer.append(
        el('div', { class: 'search-page-count' }, `已显示 ${loaded} / ${total} 条`),
        el('button', {
          class: 'btn primary',
          id: 'searchLoadMore',
          onclick: () => searchResourcePage(rs.site, rs.kw, rs.page + 1, rs.ctl, false)
        }, '加载下一页'));
      return;
    }
    footer.append(el('div', { class: 'search-page-end' }, `已显示全部 ${total || loaded} 条结果`));
  }

  // 搜索框交互
  const searchInput = $('#searchInput');
  $('#searchSubmit').addEventListener('click', () => performSearch(searchInput.value));
  $('#searchBox').addEventListener('focusout', e => {
    if (!e.currentTarget.contains(e.relatedTarget)) $('#searchHistoryPop').classList.add('hidden');
  });
  $('#searchBox').addEventListener('keydown', e => {
    const pop = $('#searchHistoryPop');
    if (pop.classList.contains('hidden') || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      searchInput.focus();
      pop.classList.add('hidden');
    }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const options = [searchInput, ...pop.querySelectorAll('.sp-term')];
    const next = options.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
    e.preventDefault();
    options[(next + options.length) % options.length].focus();
  });
  searchInput.addEventListener('keydown', (e) => {
    // isComposing/keyCode 229：中文输入法组词时按 Enter 是"上屏"不是"搜索"，必须放行
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      const kw = searchInput.value.trim();
      if (kw) performSearch(kw);
    }
  });
  searchInput.addEventListener('focus', renderSearchHistoryPop);
  searchInput.addEventListener('click', renderSearchHistoryPop);
  searchInput.addEventListener('input', renderSearchHistoryPop);
  function renderSearchHistoryPop() {
    if (state.view === 'search' && $('#searchGridHost .search-start') && !searchInput.value) return;
    const pop = $('#searchHistoryPop');
    const list = store.getSearchHistory();
    pop.innerHTML = '';
    if (!list.length) { pop.classList.add('hidden'); return; }
    pop.append(el('div', { class: 'sp-title' }, '最近搜索',
      el('span', { class: 'grow' }),
      el('button', { onclick: () => { store.clearSearchHistory(); searchInput.focus(); } }, '清空')));
    for (const kw of list) {
      pop.append(el('div', { class: 'sp-item' },
        el('button', { class: 'sp-term', title: kw, onclick: () => performSearch(kw) },
          el('span', { html: I.clock, 'aria-hidden': 'true' }),
          el('span', { class: 'ellipsis' }, kw)),
        el('button', {
          class: 'del', 'aria-label': '删除搜索记录 ' + kw, html: I.close,
          onclick: () => { store.removeSearchHistory(kw); searchInput.focus(); }
        })
      ));
    }
    pop.classList.remove('hidden');
  }
  // （点击外部关闭历史弹层的逻辑已并入上方统一的 document mousedown 处理器）
  return { performSearch, searchInput, getBuiltinSites };
}
