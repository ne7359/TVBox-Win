/**
 * TVBox Win — 主界面逻辑
 * 视图：首页推荐 / 全网搜索 / 收藏 / 历史
 * 数据流：源配置 → 站点 → init/home/category/detail → 播放器窗口
 */
import { $, $$, el, toast, fmtWhen, openModal, closeModal, bindOverlayClose, skeletonGrid } from './ui.js';
import { safeFetchJson, getSpiderApiUrl, spiderCall, searchTitle, posterSource } from './spider.js';
import * as store from './store.js';
import { createShowcase } from './home/showcase.js';
import { prepareSites, sourceOf, stationId, coolingDown, recordSiteHealth } from './home/discovery.js';
import { initAppearancePanel } from './home/appearance-panel.js';
import { initCards } from './home/cards.js';
import { initLibrary } from './home/library.js';
import { initSearch, invalidateBuiltinSites } from './home/search.js';
import { findVerifiedSite } from './home/verified-site.js';
import { firstPage, temporaryFailure } from './home/site-request.js';
import { discoverFilters, nativeGroups } from './home/cms-filters.js';
import { readHomeCache, writeHomeCache, clearHomeCache, restorePosters } from './home/home-cache.js';
import { showLiveHealth } from './home/live-health.js';
import { launchPlayerWindow, resumeInfo } from './player-context.js';
import './home/share.js';
import { openPanSourceDialog } from './pan-source.js';
import { I } from './icons.js';
import { logInfo, logWarn } from './logger.js';

// ===================== 全局状态 =====================
const state = {
  sources: store.getSources(),
  activeIdx: store.getActiveSourceIdx(),
  config: null,          // {sites, lives, parses, stats, warnings, engineType, sourceUrl}
  site: null,            // 当前站点
  classes: [],
  filters: {},
  tid: '', tidName: '',
  extend: {},
  page: 1, pagecount: 1,
  seenIds: new Set(),
  loadingHome: false,
  view: 'home',
  searchCtl: null,
  homeHasContent: false,
  siteLoadGen: 0,
  srcLoadGen: 0
};

const content = $('#content');
const spotlight = createShowcase($('#spotlight'), {
  play: (item, site, url) => openPlayerForVod(item, site, null, url),
  find: keyword => performSearch(keyword),
  isFavorite: (item, site, url) => store.isFavorite(site.key || site.name, item.vod_id, sourceOf(site, url)),
  toggleFavorite(item, site, url) {
    const added = store.toggleFavorite({
      siteKey: site.key || site.name, siteName: site.name || site.key, sourceId: sourceOf(site, url),
      vodId: item.vod_id, vodName: item.vod_name, vodPic: item.vod_pic
    });
    if (added === null) return;
    updateBadges();
    renderShelf();
    store.broadcast('fav-updated', {});
  }
});
// 留空：真实版本走 tvboxNative.getAppInfo()（app.getVersion()）——
// 此前硬编码初值为真值，!appVersion 永不成立，左下角永远显示旧版本号
let appVersion = '';

// ===================== 服务状态 =====================
let svcTimer = 0;
let svcFast = false;   // 未就绪时 1s 快轮询（引擎就绪立即点亮「服务正常」，
                       // 平均省 2.5s+；就绪后回 5s 常规节奏）
async function pollService() {
  try {
    const r = await fetch('/health', { signal: AbortSignal.timeout(2500) });
    const ok = r.ok;
    setSvcStatus(ok ? 'online' : 'waiting');
  } catch (e) { setSvcStatus('offline'); }
}
function setSvcStatus(s) {
  const dot = $('#svcStatus .dot');
  const txt = $('#svcStatusText');
  const prev = txt.dataset.state || '';
  dot.className = `dot ${s === 'online' ? 'online' : s === 'waiting' ? 'waiting' : ''}`;
  txt.textContent = s === 'online' ? '服务正常' : s === 'waiting' ? '引擎启动中…' : '服务离线';
  txt.dataset.state = s;
  svcFast = s !== 'online';
  // 引擎由离线/启动中恢复上线，且源尚未加载成功 → 自动补加载
  if (s === 'online' && prev !== 'online' && !state.config && state.sources.length) {
    bootstrapSource();
  }
  const notice = $('#homeNotice .notice-card');
  if (s !== 'online' && state.view === 'home' && !state.site && state.sources.length) {
    showOfflineNotice(s === 'waiting');
  } else if (notice && notice.dataset.kind === 'offline') {
    notice.remove();
    if (state.view === 'home' && !state.site) bootstrapSource();
  }
}
function showOfflineNotice(waiting) {
  const host = $('#homeNotice');
  host.innerHTML = '';
  host.append(el('div', { class: 'notice-card', 'data-kind': 'offline' },
    el('div', { class: 'nc-title' }, waiting ? '影视引擎正在启动…' : '本地服务未响应'),
    el('div', { class: 'nc-desc' },
      waiting ? '后端引擎冷启动约需 5~20 秒，正在自动等待，无需操作。'
              : '网关进程可能仍在运行但后端引擎未就绪。可尝试重启应用，或到设置中心查看引擎状态。'),
    el('button', { class: 'btn primary', onclick: () => { setSvcStatus('waiting'); pollService(); } }, '重新检测')
  ));
}

// ===================== 视图切换 =====================
function switchView(name, startingSearch = false) {
  state.view = name;
  $$('.nav-item[data-view]').forEach(b => {
    b.classList.toggle('active', b.dataset.view === name);
    if (b.dataset.view === name) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  for (const v of ['home', 'search', 'fav', 'history']) {
    const view = $(`#view${v[0].toUpperCase()}${v.slice(1)}`);
    view.classList.toggle('hidden', v !== name);
    if (v === name) {
      // 强制回流重播入场动画（否则 class 已存在，动画每个视图只播一次）
      view.classList.remove('fade-view');
      void view.offsetWidth;
      view.classList.add('fade-view');
    }
  }
  content.scrollTop = 0;
  if (name === 'home') { renderShelf(); spotlight.refreshFavorite(); }
  if (name === 'search' && !startingSearch) {
    $('#searchInput').focus();
    const host = $('#searchGridHost');
    if (!host.childElementCount || host.querySelector('.search-start')) {
      const last = store.getSearchHistory();
      const names = [...new Set($$('#homeGridHost .vname').slice(0, 12).map(node => node.textContent))];
      const suggestions = el('div', { class: 'search-start' },
        el('h2', {}, '全网搜索'),
        el('p', { class:'muted' }, '输入片名按 Enter 搜索，或选择下面的片名。'));
      for (const [heading, terms] of [['最近搜索', last], ['当前站点', names]]) {
        if (!terms.length) continue;
        const row = el('div', { class:'search-terms' });
        for (const term of terms) row.append(el('button', {
          class:'chip ellipsis', title:term, onclick: () => performSearch(term)
        }, term));
        suggestions.append(el('h3', {}, heading), row);
      }
      if (!last.length && !names.length) suggestions.querySelector('p').textContent = '在上方输入片名，按 Enter 搜索各站点。';
      host.replaceChildren(suggestions);
      $('#searchHistoryPop').classList.add('hidden');
    }
  }
  if (name === 'fav') renderFavorites();
  if (name === 'history') renderHistory();
}
$$('.nav-item[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
$('#navSettings').addEventListener('click', () => {
  if (window.tvboxNative) window.tvboxNative.openSettings();
  else window.open('/settings', '_blank');
});

// ===================== 源配置管理 =====================
function renderSourceMenu() {
  const menu = $('#sourceMenu');
  menu.innerHTML = '';
  if (!state.sources.length) {
    menu.append(el('div', { class: 'dropdown-note' }, '尚未添加源配置，点击下方添加。'));
  }
  state.sources.forEach((s, i) => {
    const badge = store.sourceTypeBadge(s.url);
    const age = s.lastUpdated ? fmtWhen(s.lastUpdated) : '';
    menu.append(el('div', {
      class: `dropdown-item ${i === state.activeIdx ? 'active' : ''}`,
      title: age ? `上次更新：${age}` : '尚未更新过',
      onclick: () => { selectSource(i); $('#sourceDrop').classList.remove('open'); }
    },
      el('span', { class: `badge ${badge.cls}` }, badge.label),
      el('span', { class: 'di-name', title: s.name || s.url }, s.name || s.url),
      i === state.activeIdx ? el('span', { class: 'badge acc' }, '使用中') : null,
      el('span', {
        class: 'muted', title: '立即更新该源（绕过缓存）', style: { cursor: 'pointer', padding: '0 5px', display: 'inline-flex' },
        html: I.refresh,
        onclick: (e) => {
          e.stopPropagation();
          selectSource(i, { force: true });
          $('#sourceDrop').classList.remove('open');
        }
      }),
      el('span', {
        class: 'muted', title: '删除该源', style: { cursor: 'pointer', padding: '0 4px' },
        onclick: (e) => {
          e.stopPropagation();
          if (!confirm(`删除源「${s.name || s.url}」？`)) return;
          const list = store.removeSource(s.url);
          if (!list) return;
          state.sources = list;
          state.activeIdx = store.getActiveSourceIdx();
          renderSourceMenu();
          if (state.sources.length) selectSource(state.activeIdx);
          else { clearCurrentSource(); loadActiveSource(); }
        }
      }, '✕')
    ));
  });
  if (state.sources.length) {
    menu.append(el('div', { class: 'dropdown-sep' }));
    menu.append(el('div', { class: 'dropdown-item', onclick: () => { $('#sourceDrop').classList.remove('open'); openAddSourceModal(); } }, '＋ 添加 / 管理源…'));
  }
}

function updateSourcePill() {
  const s = state.sources[state.activeIdx];
  $('#sourceLabel').textContent = s ? (s.name || s.url) : '选择源配置';
  $('#sourceBtn').title = $('#sourceLabel').textContent;
  $('#footSourceInfo').textContent = s
    ? `${s.name || s.url}${state.config && state.config.stats ? ` · 支持 ${state.config.stats.playable}/${state.config.stats.total} 站` : ''}`
    : '未加载源配置';
  if (window.tvboxNative && !appVersion) {
    window.tvboxNative.getAppInfo().then(info => {
      appVersion = `QTM影视 v${info.version}`;
      $('#footVer').textContent = appVersion;
    }).catch(() => {});
  } else if (appVersion) {
    $('#footVer').textContent = appVersion;
  }
}

// 切源、选站、手动进分类或刷新时，废弃上一轮首页和分页请求。
let filterProbe;
function beginSiteLoad(append = false) {
  if (!append) filterProbe?.abort();
  state.siteRequest?.abort();
  state.siteRequest = new AbortController();
  return ++state.siteLoadGen;
}

function clearCurrentSource() {
  beginSiteLoad();
  state.loadingHome = false;
  state.site = state.config = null;
  state.homeHasContent = false;
  state.tid = state.tidName = '';
  state.classes = [];
  state.filters = {};
  state.extend = {};
  state.page = state.pagecount = 1;
  state.seenIds = new Set();
  $('#infiniteSentinel').classList.add('hidden');
  $('#liveHealth').classList.add('hidden');
  renderSiteMenu();
}

function selectSource(idx, opts = {}) {
  if (opts.verified) {
    const { site, url, page, data } = opts.verified;
    if (state.sources[idx]?.url !== url || site._extSrc !== url) return false;
    // 只在用户确认后启用已经验证的真实站点，避免再请求一次首页或错用旧站的影片 ID。
    ++state.srcLoadGen;
    clearCurrentSource();
    state.activeIdx = idx;
    store.setActiveSourceIdx(idx);
    store.setActiveSiteKey(site.key);
    const { sites, lives = [] } = data.config;
    const stats = data.stats || data.config.stats;
    store.setSourceCache(url, { sites, lives, stats });
    renderSourceMenu();
    state.config = { ...data.config, sites: prepareSites(sites, site.key).sites, stats, sourceUrl: url };
    updateSourcePill();
    selectSite(site, { page });
    return true;
  }
  // 同源刷新不清空原站点。若当前页失败，等配置更新完成后再重试该页。
  if (state.site && state.config && state.config.sourceUrl === state.sources[idx]?.url) {
    const gen = state.siteLoadGen;
    const retry = !!$('#homeNotice .site-error');
    return loadActiveSource(opts).then(ok => {
      if (ok && retry && state.view === 'home' && gen === state.siteLoadGen) retryCurrentPage();
      return ok;
    });
  }
  clearCurrentSource();
  state.activeIdx = idx;
  store.setActiveSourceIdx(idx);
  store.setActiveSiteKey(opts.siteKey || '');
  renderSourceMenu();
  if (state.view !== 'home') switchView('home');   // 切源后回到首页视图，让变化可见
  return loadActiveSource(opts);
}

/** 切换/加载源时的占位：立即清空上一个源的内容，只保留骨架屏。 */
function showSourceLoadingUI() {
  spotlight.clear();
  $('#homeNotice').innerHTML = '';
  $('#homeGridHost').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  content.scrollTop = 0;
  const grid = skeletonGrid(12);
  grid.dataset.kind = 'src-loading';
  $('#homeGridHost').append(grid);
}

/** 源加载失败的明确错误卡片（含重试），不再让旧内容悄悄留在屏幕上 */
function showSourceErrorUI(src, msg) {
  spotlight.clear();
  $('#homeNotice').innerHTML = '';
  $('#homeGridHost').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  content.scrollTop = 0;
  $('#homeNotice').append(el('div', { class: 'notice-card' },
    el('div', { class: 'nc-title' }, '源加载失败'),
    el('div', { class: 'nc-desc' },
      el('div', {}, `源：${src.name || src.url}`),
      el('div', {}, msg || '未知错误'),
      el('div', { style: { marginTop: '8px', color: 'var(--text-3)' } },
        '常见原因：源站失效/停更（返回网页而非配置）、网络超时，或需要特定客户端访问。')),
    el('div', { class: 'row', style: { justifyContent: 'center' } },
      el('button', { class: 'btn primary', onclick: () => loadActiveSource({ force: true }) }, '重试'),
      el('button', { class: 'btn', onclick: openAddSourceModal }, '换一个源')
    )));
}

const isBuiltinSource = url => url === 'builtin://node' || url?.endsWith('.js.md5');

/**
 * 加载当前源。策略：缓存优先秒开 → 后台拉取最新 → 静默更新站点列表。
 * opts.force=true 时带 refresh=1 强制绕过引擎缓存。
 */
async function loadActiveSource(opts = {}) {
  const src = state.sources[state.activeIdx];
  if (!src) {
    state.srcLoadGen++;
    state.config = null;
    updateSourcePill();
    renderSiteMenu();
    showNoSourceUI();
    return false;
  }
  // 代数守卫：慢加载（最长 60s）可能被更快的后续加载超越，旧响应
  // 不得回头覆盖新源已渲染的界面（站点菜单/统计/pill 与数据错位）
  const srcGen = ++state.srcLoadGen;
  const srcStale = () => srcGen !== state.srcLoadGen;
  updateSourcePill();
  const url = src.url;
  const force = !!opts.force;
  if (url === 'pan-search://') {
    state.config = null;
    updateSourcePill();
    renderSiteMenu();
    showSourceErrorUI(src, '旧版内置网盘搜索已移除。请前往设置中心删除此源，再使用“配置网盘资源”填写自己的接口。');
    return false;
  }

  // 缓存优先：首次打开或刚切换源时，先用缓存渲染站点列表（含离线兜底）
  // 缓存里的 _ok 锁标记是旧版引擎判定：引擎支持变化后旧缓存会让已能播的站
  // 继续显示锁。缓存带版本号，版本不符直接不用（等新配置加载完再渲染）。
  const SRC_CACHE_VER = 6; // 1.9.17: 本地 py 文件夹支持，旧缓存锁标记失效
  const cachedRaw = store.getSourceCache(url);
  const cached = cachedRaw && cachedRaw.ver === SRC_CACHE_VER ? cachedRaw : null;
  let showedCache = false;
  if (cached && cached.sites && cached.sites.length &&
      (!state.config || state.config.sourceUrl !== url)) {
    applyConfig(cached.sites, cached.lives || [], cached.stats || null, [], url, cached.updatedAt, true);
    showedCache = true;
  } else if (!state.config || state.config.sourceUrl !== url) {
    // 无缓存可显示：立即清空旧源内容，展示加载占位（否则旧内容残留，像"没切换"）
    showSourceLoadingUI(src.name || src.url);
  }

  try {
    let sites = [], lives = [], stats = null, warnings = [];
    if (isBuiltinSource(url)) {
      const data = await safeFetchJson('/api/config', null, 15000);
      const cfgRoot = data.video || data;
      if (!Array.isArray(cfgRoot.sites)) throw Error(data.error || '内置站点列表格式错误');
      sites = cfgRoot.sites.map(s => ({ ...s, _ok: true }));
      lives = (cfgRoot.lives || []);
      stats = { total: sites.length, playable: sites.length, unsupported: 0 };
    } else if (url.startsWith('local://')) {
      // 本地文件导入（中文名.json）：把本机保存的配置注入引擎
      const localConfig = store.getLocalConfig(url);
      if (!localConfig) throw new Error('本地源内容已不存在，请在设置中心重新导入该文件');
      const resp = await fetch('/api/ext/config_local', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: url.slice(8), config: localConfig, localDir: store.getLocalDir(url) })
      });
      const data = await resp.json();
      if (data.error) throw new Error(data.error);
      sites = (data.config && data.config.sites) || [];
      lives = (data.config && data.config.lives) || [];
      stats = data.stats; warnings = data.warnings || [];
    } else {
      let data = await safeFetchJson('/api/ext/config?url=' + encodeURIComponent(url) + (force ? '&refresh=1' : ''), null, 60000);
      if (data.error) throw new Error(data.error);   // 引擎明确报错（配置无效/源站网页等）→ 直接呈现原因
      if (data.config) {
        sites = data.config.sites || [];
        lives = data.config.lives || [];
        stats = data.stats; warnings = data.warnings || [];
      } else if (Array.isArray(data.sites)) {
        sites = data.sites.map(s => ({ ...s, _ext: true, _extSrc: url, _ok: null }));
      } else {
        // 引擎端点无有效响应（兼容旧网关）→ 原样抓取
        data = await safeFetchJson(`/api/fetch_source?url=${encodeURIComponent(url)}`, null, 30000);
        const cfg = data.config || data;
        sites = (cfg.sites || []).map(s => ({ ...s, _ext: true, _extSrc: url, _ok: null }));
      }
    }
    if (!sites.length && cached?.sites?.length && !opts.sitesChanged) {
      // 远端异常返回空列表时保底用缓存
      throw new Error('远端返回空站点列表');
    }
    if (!sites.length) {
      if (srcStale()) return false;
      if (opts.sitesChanged) {
        // 用户主动停用所有站点时，不能继续从旧缓存恢复列表。
        clearCurrentSource();
        store.setSourceCache(url, { ver: SRC_CACHE_VER, sites: [], lives, stats });
        updateSourcePill();
        spotlight.clear();
      }
      // 该源确实没有可用站点：清掉加载占位，给出明确提示
      $('#homeNotice').innerHTML = '';
      $('#homeGridHost').innerHTML = '';
      $('#categoryBar').innerHTML = '';
      $('#filterPanel').classList.add('hidden');
      $('#homeNotice').append(el('div', { class: 'notice-card' },
        el('div', { class: 'nc-title' }, '该源没有返回可用站点'),
        el('div', { class: 'nc-desc' }, `源：${src.name || src.url}。可能是源已停更，或站点类型暂不支持。`),
        el('div', { class: 'row', style: { justifyContent: 'center' } },
          el('button', { class: 'btn primary', onclick: () => loadActiveSource({ force: true }) }, '重新加载'),
          el('button', { class: 'btn', onclick: openAddSourceModal }, '换一个源')
        )));
      toast('该源没有返回可用站点', 'err', 3200);
      renderSiteMenu();
      return false;
    }
    if (srcStale()) return false;
    applyConfig(sites, lives, stats, warnings, url, Date.now(), false);
    store.setSourceCache(url, { ver: SRC_CACHE_VER, sites, lives, stats, warnings, updatedAt: Date.now() });
    logInfo('Source', `已加载源「${src.name || '未命名'}」：${sites.length} 个站点`);
    // 记录更新时间到源条目（设置页/自动更新判定使用）
    if (store.markSourceUpdated(url)) state.sources = store.getSources();
    if (force) toast(`源已更新${stats && stats.total ? `（${stats.total} 站）` : ''}`, 'ok');
    return true;
  } catch (e) {
    if (srcStale()) return false;   // 旧加载的失败不得清掉新源正在展示的内容
    const shownFromCache = showedCache || (state.config && state.config.sourceUrl === url);
    if (shownFromCache) {
      toast(`源更新失败，继续使用本地缓存：${e.message || e}`, 'err', 3200);
    } else {
      state.config = null;
      showSourceErrorUI(src, e.message || String(e));
      toast(`源加载失败：${e.message || e}`, 'err', 3600);
    }
    return false;
  }
}

/** 应用站点配置：保持当前站点选中（后台刷新不打断浏览），否则自动挑选 */
function applyConfig(list, lives, stats, warnings, sourceUrl, updatedAt, fromCache) {
  const prevKey = state.site ? (state.site.key || state.site.name) : null;
  const { sites, site } = prepareSites(list, prevKey || store.getActiveSiteKey());
  state.config = { sites, lives, parses: [], stats, warnings, sourceUrl, updatedAt };
  updateSourcePill();
  if (warnings && warnings.length && !fromCache) toast(warnings[0], 'warn', 3200);
  // 首次加载、站点变更或缓存中的锁定状态已变化时，重新加载首页。
  const lockChanged = (site?._ok === false) !== (state.site?._ok === false);
  const engineChanged = site?._engine !== state.site?._engine || site?._alias !== state.site?._alias ||
    site?._extCmsBase !== state.site?._extCmsBase || site?.api !== state.site?.api;
  if (site && (!state.site || (site.key || site.name) !== prevKey || lockChanged || engineChanged)) {
    selectSite(site, { activate: false });
    return;
  }
  state.site = site || null;
  renderSiteMenu();
  updateSitePill();
}

function showNoSourceUI() {
  spotlight.clear();
  $('#homeNotice').innerHTML = '';
  $('#homeGridHost').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  $('#homeNotice').append(el('section', { class: 'welcome' },
    el('div', { class: 'welcome-copy' },
      el('h1', {}, '添加第一个片源'),
      el('p', {}, '从内置站点开始选片，或导入自己的 TVBox 订阅。'),
      el('div', { class: 'row wrap' },
        el('button', { class: 'btn primary', onclick: () => $('#btnAddBuiltin').click() }, el('span', { html: I.play, 'aria-hidden': 'true' }), '使用内置站点'),
        el('button', { class: 'btn', onclick: openAddSourceModal }, '添加订阅')),
      el('button', { class: 'welcome-link', onclick: () => $('#btnSharePlay').click() }, el('span', { html: $('#btnSharePlay svg').outerHTML, 'aria-hidden': 'true' }), '用分享链接播放'))
  ));
}

function currentSites() { return (state.config && state.config.sites) || []; }

function renderSiteMenu() {
  const menu = $('#siteMenu');
  const btn = $('#siteBtn');
  menu.innerHTML = '';
  const sites = currentSites();
  if (!sites.length) {
    btn.disabled = true;
    $('#siteLabel').textContent = '站点';
    menu.append(el('div', { class: 'dropdown-note' }, '当前源没有可用站点'));
    return;
  }
  btn.disabled = false;
  const searchable = sites.filter(s => s.api || s._ext);
  for (const s of searchable) {
    const flag = s._needsAlternate ? '↔' : s._ok === false ? '🔒' : (s._ok === true ? '✓' : '·');
    menu.append(el('div', {
      class: `dropdown-item ${state.site && s.key === state.site.key ? 'active' : ''}`,
      title: s._ok === false ? (s._reason || 'Windows 版暂不支持该站点') : s.name,
      onclick: () => {
        $('#siteDrop').classList.remove('open');
        if (s._ok === false && !s._needsAlternate) return toast(s._reason || 'Windows 版暂不支持该站点', 'warn', 4000);
        selectSite(s);
      }
    },
      el('span', { class: 'di-name' }, `${flag} ${s.name || s.key}`),
      s._needsAlternate ? el('span', { class: 'badge gray' }, '找同名站')
        : s.searchable === 0 ? el('span', { class: 'badge gray' }, '不可搜') : null
    ));
  }
}

function updateSitePill() {
  $('#siteLabel').textContent = state.site ? (state.site.name || state.site.key) : '站点';
  $('#siteBtn').title = $('#siteLabel').textContent;
  $('#siteBtn').disabled = !state.site;
  $('#liveHealth').classList.toggle('hidden', !isLiveSite(state.site));
}

function isLiveSite(site = state.site) {
  return !!site && (!!site._virtualLives || site._engine === 'live' || site.key === '__lives__');
}

function selectSite(site, { activate = true, page } = {}) {
  state.site = site;
  state.homeHasContent = false;
  state.tid = ''; state.extend = {};
  state.classes = []; state.filters = {};
  store.setActiveSiteKey(site.key || site.name);
  updateSitePill();
  renderSiteMenu();
  if (activate && state.view !== 'home') switchView('home');
  loadSiteHome(page);
}

// ===================== 添加源 =====================
function openAddSourceModal() {
  openModal($('#addSourceOverlay'));
  setTimeout(() => $('#newSourceUrl').focus(), 60);
}
$('#btnAddSource').addEventListener('click', openAddSourceModal);
$('#btnCloseAddSource').addEventListener('click', () => closeModal($('#addSourceOverlay')));
bindOverlayClose($('#addSourceOverlay'));

function activateAdded(sources, firstIndex) {
  state.sources = sources;
  closeModal($('#addSourceOverlay'));
  selectSource(firstIndex);
  store.broadcast('config-changed', {});
  $('#newSourceName').value = ''; $('#newSourceUrl').value = '';
}
function addSource(name, url) {
  const sources = store.addSource(name, url);
  if (sources) activateAdded(sources, sources.length - 1);
}
$('#btnSaveNewSource').addEventListener('click', () =>
  addSource($('#newSourceName').value.trim(), $('#newSourceUrl').value.trim()));
$('#btnAddCorpus').addEventListener('click', async() => {
  const info = await safeFetchJson('/api/ext/corpus_info', null, 5000).catch(() => null);
  addSource('内置 JS 源库' + (info?.corpusCount ? '（' + info.corpusCount + ' 站）' : ''), 'drpy-corpus://');
});
$('#btnAddBuiltin').addEventListener('click', () => addSource('内置 Node 站点（稳定）', 'builtin://node'));
$('#btnAddPanSearch').addEventListener('click', () => openPanSourceDialog({
  onSave: source => {
    const saved = store.addSources([source]);
    if (!saved) throw Error('保存失败，请检查存储空间和目录权限');
    if (!saved.added) throw Error('该网盘资源配置已存在');
    activateAdded(saved.list, saved.list.length - 1);
  }
}));
const closeAppearancePanel = initAppearancePanel(spotlight, () => renderShelf());
const cards = initCards({ openPlayerForVod, performSearch: kw => performSearch(kw) });
const { renderVideoCards } = cards;
const { performSearch, searchInput, getBuiltinSites } = initSearch({ state, currentSites, switchView, cards, openPlayerForVod });
const { renderShelf, renderFavorites, renderHistory, updateBadges } = initLibrary({
  state, cards, currentSites, switchView, selectSource, getBuiltinSites, openPlayerForVod
});
$('#liveHealth').addEventListener('click', () => showLiveHealth({
  sourceUrl: state.config?.sourceUrl,
  group: state.tid || 'g0'
}));

// ===================== 播放窗口唤回 =====================
// 有播放器窗口打开时，顶栏出现「显示播放窗口」按钮，一键置前（不用去任务栏找）。
(function initPlayerFocusButton() {
  const btn = $('#btnPlayers');
  const badge = $('#btnPlayersBadge');
  if (!window.tvboxNative) return;   // 纯浏览器环境无 IPC，按钮保持隐藏
  const sync = (n) => {
    btn.classList.toggle('hidden', !(n > 0));
    if (badge) {
      badge.textContent = n;
      badge.style.display = n > 1 ? 'grid' : 'none';
    }
  };
  window.tvboxNative.onPlayerWindows(sync);
  window.tvboxNative.getPlayerCount().then(sync).catch(() => {});
  btn.addEventListener('click', async () => {
    try {
      const n = await window.tvboxNative.focusPlayer();
      if (!n) toast('没有正在运行的播放窗口', 'err');
    } catch (e) { /* ignore */ }
  });
})();

// 下拉开合
function bindDropdown(btnId, menuHostId) {
  const root = $(menuHostId).parentElement;
  $(btnId).addEventListener('click', (e) => {
    e.stopPropagation();
    const was = root.classList.contains('open');
    $$('.dropdown.open').forEach(d => d.classList.remove('open'));
    if (!was) root.classList.add('open');
  });
  root.addEventListener('mousedown', (e) => e.stopPropagation());
}
bindDropdown('#sourceBtn', '#sourceMenu');
bindDropdown('#siteBtn', '#siteMenu');
document.addEventListener('mousedown', (e) => {
  $$('.dropdown.open').forEach(d => d.classList.remove('open'));
  // 搜索框区域（含历史弹层）内的 mousedown 不隐藏弹层：
  // 否则弹层在 mousedown 时被 display:none，mouseup 落空，click 永远到不了历史项
  if (!$('#searchBox').contains(e.target)) {
    $('#searchHistoryPop').classList.add('hidden');
  }
});

// ===================== 首页 / 分类 =====================
function setHomeNavigation(home) {
  const first = !home.list.length && home.class[0];
  state.classes = home.class;
  state.filters = Array.isArray(home.filters)
    ? Object.fromEntries(home.class.map(c => [c.type_id, home.filters]))
    : home.filters || {};
  state.homeHasContent = !!home.list.length;
  state.tid = first ? first.type_id : '';
  state.tidName = first ? first.type_name || first.type_id : '';
  state.extend = {};
  state.page = state.pagecount = 1;
  renderCategoryBar();
  renderFilterPanel();
  setViewTitle(state.tidName ? state.tidName + ' · ' : '');
}

function displayHome({ home, category }, cached = false) {
  spotlight.clear();
  $('#homeNotice').replaceChildren();
  $('#homeGridHost').replaceChildren();
  setHomeNavigation(home);
  if (category) {
    // 没有独立推荐列表的站点沿用首分类已有数据，不增发请求。
    if (!isLiveSite(state.site)) spotlight.load(category.list || [], state.site, state.config.sourceUrl);
    renderCategoryPage(category, false);
    if (!cached) checkCmsFilters(category);
    if (cached) state.pagecount = 1;
    $('#infiniteSentinel').classList.toggle('hidden', state.page >= state.pagecount);
    if (!cached) scheduleMoreCheck();
  } else if (home.list.length) {
    spotlight.load(home.list, state.site, state.config.sourceUrl);
    renderVideoCards(home.list, $('#homeGridHost'), true);
  } else renderEmpty();
}

function showCachedHome(snapshot, refreshing, message) {
  displayHome(snapshot, true);
  const time = snapshot.at ? new Date(snapshot.at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) + ' 的' : '';
  $('#homeNotice').replaceChildren(el('div', { class: 'cache-notice row wrap', role: 'status' },
    refreshing && el('span', { class: 'spinner' }),
    el('span', {}, (refreshing ? '正在刷新' : siteFailureReason(message)) + '，当前显示 ' + time + '缓存内容。'),
    !refreshing && el('button', { class: 'btn sm', onclick: () => loadSiteHome() }, '重新加载'),
    !refreshing && alternateButton()));
}

async function loadSiteHome(verified) {
  const gen = beginSiteLoad();
  const site = state.site;
  if (!site) return;
  const { signal } = state.siteRequest;
  const url = state.config.sourceUrl;
  const started = performance.now();
  spotlight.clear();
  state.loadingHome = false;
  state.homeHasContent = false;
  state.classes = []; state.filters = {};
  state.tid = state.tidName = ''; state.extend = {}; state.page = state.pagecount = 1;
  setViewTitle('');
  $('#homeNotice').replaceChildren();
  $('#categoryBar').replaceChildren();
  $('#filterPanel').classList.add('hidden');
  $('#homeGridHost').replaceChildren();
  $('#infiniteSentinel').classList.add('hidden');
  content.scrollTop = 0;
  if (site._needsAlternate) {
    const action = alternateButton(true);
    $('#homeNotice').append(el('div', { class: 'site-feedback site-error unsupported-site' },
      el('div', { class: 'site-symbol', 'aria-hidden': 'true', html: I.switchSite }),
      el('div', { class: 'se-title' }, '「' + site.name + '」需要安卓规则'),
      el('div', { class: 'se-desc' }, '可在已添加的订阅中查找同名站点。切换后使用该站点的片库和播放记录。'),
      el('div', {class:'site-actions row wrap'}, action,
        el('button', {class:'btn', onclick: () => $('#siteBtn').click()}, '切换站点'),
        el('button', {class:'btn', onclick: openAddSourceModal}, '添加订阅'))));
    action.click();
    return;
  }
  if (site._ok === false) {
    $('#homeNotice').append(el('div', { class: 'notice-card' },
      el('div', { class: 'nc-title' }, '该订阅暂无 Windows 版支持的站点'),
      el('div', { class: 'nc-desc' }, '点击带锁的站点可查看原因。你可以切换订阅，或添加其他源。'),
      el('button', { class: 'btn primary', onclick: openAddSourceModal }, '添加源')));
    return;
  }
  $('#homeGridHost').append(skeletonGrid(18));
  state.loadingHome = true;
  const cached = readHomeCache(site, url);
  const timer = cached && setTimeout(() => {
    if (!signal.aborted) showCachedHome(cached, true);
  }, 750);
  try {
    const page = verified || await firstPage(site, url, {
      signal, onRetry: coolingDown(site, url) ? null : () => {
        if (!cached) $('#homeNotice').textContent = '站点连接不稳定，正在重试…';
        logInfo('Spider', '「' + (site.name || site.key) + '」正在重试列表请求');
      }
    });
    if (gen !== state.siteLoadGen) return;
    if (page.home._gatewayStale || page.category?._gatewayStale) {
      recordSiteHealth(site, url, false, performance.now() - started);
      return showCachedHome(cached || page, false, '站点暂时不可用');
    }
    restorePosters(page, cached);
    displayHome(page);
    if (page.list.length) writeHomeCache(site, url, page.home, page.category);
    else clearHomeCache(site, url);
    if (!verified) {
      const status = page.list.length ? 'ready'
        : ['pansoo', 'pansearch'].includes(site._engine) ? 'search' : 'empty';
      recordSiteHealth(site, url, page.list.length ? true : null, performance.now() - started, status);
    }
  } catch (e) {
    if (gen !== state.siteLoadGen) return;
    const msg = e.message || String(e);
    if (/backend unreachable|引擎启动中|本地引擎尚未就绪/i.test(msg)) return renderEngineBootingCard(gen);
    recordSiteHealth(site, url, false, performance.now() - started);
    if (cached && temporaryFailure(msg)) {
      logWarn('Spider', '「' + site.name + '」刷新失败，显示缓存');
      return showCachedHome(cached, false, msg);
    }
    spotlight.clear();
    setHomeNavigation(e.home || {class:[],list:[]});
    renderSiteError(msg);
  } finally {
    clearTimeout(timer);
    if (gen === state.siteLoadGen) state.loadingHome = false;
  }
}
function renderEngineBootingCard(gen) {
  $('#homeGridHost').innerHTML = '';
  $('#homeNotice').innerHTML = '';
  $('#homeNotice').append(el('div', { class: 'notice-card', 'data-kind': 'booting' },
    el('div', { class: 'nc-title' }, '影视引擎正在启动…'),
    el('div', { class: 'nc-desc' }, '首次启动需要 5~20 秒加载引擎配置。当前站点内容将在引擎就绪后自动加载。'),
    el('div', { class: 'row', style: { justifyContent: 'center' } },
      el('div', { class: 'spinner' }),
      el('span', { class: 'muted', style: { fontSize: '12.5px' } }, '自动等待中，无需操作'))));
  const timer = setInterval(async () => {
    if (gen !== state.siteLoadGen) { clearInterval(timer); return; }
    try {
      const r = await fetch('/health', { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        clearInterval(timer);
        if (gen === state.siteLoadGen) loadSiteHome();
      }
    } catch (e) { /* 引擎仍未就绪，继续等 */ }
  }, 1500);
}

// 仅当分类超过一行才提供展开入口。保留滚轮横向浏览和焦点所在的分类。
const categoryBar = $('#categoryBar');
const categoryToggle = $('#categoryToggle');
function expandCategories(expanded) {
  categoryBar.classList.toggle('expanded', expanded);
  categoryToggle.setAttribute('aria-expanded', String(expanded));
  categoryToggle.title = expanded ? '收起分类' : '展开全部分类';
}
function fitCategories() {
  if (!categoryBar.clientWidth || categoryBar.classList.contains('expanded')) return;
  categoryToggle.hidden = categoryBar.scrollWidth <= categoryBar.parentElement.clientWidth;
  const active = categoryBar.querySelector('.active');
  if (!active) return;
  const left = active.offsetLeft;
  if (left < categoryBar.scrollLeft || left + active.offsetWidth > categoryBar.scrollLeft + categoryBar.clientWidth) {
    categoryBar.scrollLeft = left;
  }
}
categoryToggle.onclick = () => {
  expandCategories(!categoryBar.classList.contains('expanded'));
  fitCategories();
};
new ResizeObserver(fitCategories).observe(categoryBar);

function renderCategoryBar() {
  $('#collectionName').textContent = state.tidName || '精选片库';
  const bar = categoryBar;
  const hadFocus = bar.contains(document.activeElement);
  expandCategories(false);
  bar.innerHTML = '';
  if (state.homeHasContent) {
    bar.append(el('button', {
      class: `chip ${!state.tid ? 'active' : ''}`, 'aria-pressed': String(!state.tid),
      onclick: () => loadSiteHome()
    }, '推荐首页'));
  }
  for (const c of state.classes) {
    bar.append(el('button', {
      class: `chip ${state.tid === c.type_id ? 'active' : ''}`, 'aria-pressed': String(state.tid === c.type_id),
      onclick: () => loadCategory(c.type_id, c.type_name, {})
    }, c.type_name));
  }
  fitCategories();
  if (hadFocus) bar.querySelector('.active')?.focus({ preventScroll: true });
}

const collapsedFilters = new WeakSet();

function renderFilterPanel() {
  const panel = $('#filterPanel');
  const groups = state.tid && state.filters[state.tid];
  const focusedKey = document.activeElement?.closest('.filter-row')?.dataset.key;
  panel.replaceChildren();
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group?.key || !Array.isArray(group.value) || !group.value.length) continue;
    const name = group.name || group.key;
    const row = el('div', { class: 'filter-row', 'data-key': group.key, role: 'group', 'aria-label': name },
      el('div', { class: 'fkey' }, name));
    const vals = el('div', { class: 'fvals' });
    const options = group.value.filter(Boolean);
    // 原样显示站点选项。没有空值选项的组可再次点击选中项取消。
    const canClear = !options.some(opt => (opt.v ?? '') === '');
    for (const opt of options) {
      const value = opt.v ?? '';
      const active = (state.extend[group.key] ?? '') === value;
      vals.append(el('button', {
        class: `fval ${active ? 'active' : ''}`, 'aria-pressed': String(active),
        onclick: () => {
          if (active && !canClear) return;
          const next = { ...state.extend };
          if (active || value === '') delete next[group.key];
          else next[group.key] = value;
          loadCategory(state.tid, state.tidName, next);
        }
      }, opt.n));
    }
    row.append(vals);
    // 长列表折叠后仍保留选中项。隐藏的选项也从 Tab 顺序中移除。
    const extra = [...vals.children].slice(8).filter(button => !button.classList.contains('active'));
    if (extra.length) {
      const more = el('button', { class: 'fmore' });
      const expand = open => {
        for (const button of extra) button.hidden = !open;
        more.setAttribute('aria-expanded', String(open));
        more.textContent = open ? '收起' : '展开';
      };
      more.onclick = event => {
        const open = extra[0].hidden;
        if (open) collapsedFilters.delete(group);
        else collapsedFilters.add(group);
        expand(open);
        if (open && !event.detail) extra[0].focus();
      };
      expand(!collapsedFilters.has(group));
      row.append(more);
    }
    panel.append(row);
    if (row.dataset.key === focusedKey) vals.querySelector('.active')?.focus({ preventScroll: true });
  }
  panel.classList.toggle('hidden', !panel.childElementCount);
}

const inferredGroups = new WeakSet();
const filterCache = new WeakMap();

function checkCmsFilters(data) {
  const { site, tid, extend } = state;
  if (!['cms', 'appys'].includes(site?._engine) || !tid || data._gatewayStale ||
      !data.list.length || Object.keys(extend).length || nativeGroups(state.filters, tid).length) return;
  const source = state.config.sourceUrl;
  const cache = filterCache.get(site) || new Map();
  filterCache.set(site, cache);
  const apply = ({ native, groups, failed }) => {
    if (site !== state.site || tid !== state.tid || nativeGroups(state.filters, tid).length) return;
    const rows = native || groups;
    if (!failed) cache.set(tid, { native, groups });
    if (!rows.length) return;
    if (!native) inferredGroups.add(rows);
    state.filters = { ...state.filters, [tid]: rows };
    renderFilterPanel();
  };
  if (cache.has(tid)) return apply(cache.get(tid));
  filterProbe = new AbortController();
  const { signal } = filterProbe;
  discoverFilters(data.list, tid, body => spiderCall(site, 'category', body, source, 6500, signal))
    .then(result => { if (!signal.aborted) apply(result); });
}

function renderCategoryPage(data, append) {
  const tid = state.tid;
  // 部分站点只在分类第一页下发筛选。按组更新，保留首页及上次请求提供的其他条件。
  const incoming = nativeGroups(data.filters, tid);
  if (incoming.length) {
    const previous = state.filters[tid];
    const merged = new Map();
    const keep = !data.replaceFilters && !inferredGroups.has(previous) && Array.isArray(previous) ? previous : [];
    if (inferredGroups.has(previous)) {
      filterCache.get(state.site)?.delete(tid);
      for (const key of Object.keys(state.extend)) {
        if (!incoming.some(g => g.key === key)) delete state.extend[key];
      }
    }
    for (const group of [...keep, ...incoming]) {
      if (group?.key && Array.isArray(group.value) && group.value.length) merged.set(group.key, group);
    }
    const groups = [...merged.values()];
    if (JSON.stringify(groups) !== JSON.stringify(previous)) {
      state.filters = { ...state.filters, [tid]: groups };
      renderFilterPanel();
    }
  }
  if (!append && data.filterUnavailable && !state.filters[tid]?.length) {
    $('#homeNotice').append(el('div', { class: 'row' },
      el('span', { class: 'muted' }, '筛选条件暂未加载，已显示普通分类。'),
      el('button', { class: 'btn sm', onclick: retryCurrentPage }, '重新加载筛选')));
  }
  const page = state.page;
  const rawList = data.list;
  const cardKey = item => {
    const id = item?.vod_id ?? item?.id;
    return id !== undefined && id !== null && String(id) !== ''
      ? String(id)
      : `${item?.vod_name || ''}\u0000${item?.vod_pic || ''}`;
  };
  let list = rawList;
  if (append) {
    // 有些源忽略 pg、重复返回第一页，或最后一页之后仍返回旧数据。
    // 只追加本分类从未出现过的条目，没有新条目就视为已经到底。
    const fresh = [];
    for (const item of rawList) {
      const key = cardKey(item);
      if (state.seenIds.has(key)) continue;
      state.seenIds.add(key);
      fresh.push(item);
    }
    list = fresh;
  } else {
    state.seenIds = new Set();
    for (const item of list) state.seenIds.add(cardKey(item));
  }
  // drpy 规则源与部分接口不返回总页数，只按页返回一批数据；拿不到
  // pagecount 时按“还有下一页”乐观续页，直到空页或重复页为止。
  const declared = Number(data.pagecount);
  const total = Number(data.total), limit = Number(data.limit);
  if (Number.isFinite(declared) && declared >= 1) state.pagecount = Math.max(page, Math.floor(declared));
  else if (Number.isFinite(total) && total >= 0 && Number.isFinite(limit) && limit > 0) state.pagecount = Math.max(page, Math.ceil(total / limit));
  else if (data.hasMore !== undefined) state.pagecount = data.hasMore ? page + 1 : page;
  else if (data.more === true || data.has_more === true) state.pagecount = page + 1;
  else state.pagecount = rawList.length ? page + 1 : page;
  if (!list.length) state.pagecount = page;
  if (!append && !list.length) renderEmpty();
  else renderVideoCards(list, $('#homeGridHost'), !append);
  if (state.page >= state.pagecount) $('#infiniteSentinel').classList.add('hidden');
}

async function loadCategory(tid, tidName, extend, append = false) {
  if (!append) spotlight.clear();
  const gen = beginSiteLoad(append);
  if (!state.site) return;
  const started = performance.now();
  let loadedOk = false;
  state.loadingHome = true;
  state.tid = tid; state.tidName = tidName || '';
  state.extend = extend || {};
  if (!append) {
    $('#homeNotice').replaceChildren();
    renderCategoryBar();
    renderFilterPanel();
    setViewTitle(tidName ? `${tidName} · ` : '');
    state.page = 1; state.pagecount = 1;
    $('#homeGridHost').innerHTML = '';
    $('#homeGridHost').append(skeletonGrid(18));
    content.scrollTop = 0;
  } else {
    $('#infiniteSentinel').classList.remove('hidden');
  }
  try {
    const body = { tid: tid || undefined, pg: state.page, filter: true };
    if (Object.keys(state.extend).length) body.extend = state.extend;
    const data = await spiderCall(state.site, 'category', body, state.config.sourceUrl, 22000, state.siteRequest.signal);
    if (gen !== state.siteLoadGen) return;
    if (data._gatewayStale) throw Error('站点暂时不可用，请稍后重试');
    if (!append && !state.homeHasContent && !Object.keys(extend || {}).length &&
        tid === state.classes[0]?.type_id && !isLiveSite(state.site)) {
      spotlight.load(data.list || [], state.site, state.config.sourceUrl);
    }
    renderCategoryPage(data, append);
    if (!append) checkCmsFilters(data);
    if (!append) recordSiteHealth(state.site, state.config.sourceUrl, data.list.length ? true : null,
      performance.now() - started, data.list.length ? 'ready' : 'empty');
    loadedOk = true;
  } catch (e) {
    if (gen !== state.siteLoadGen) return;
    if (!append) {
      if (/backend unreachable|引擎启动中/i.test(e.message || '')) { renderEngineBootingCard(gen); return; }
      recordSiteHealth(state.site, state.config.sourceUrl, false, performance.now() - started);
      renderSiteError(e.name === 'AbortError' ? '站点请求超时' : e.message || String(e));
    } else {
      // 追加失败：回滚页码（失败页不被永久跳过），sentinel 保持可见供再次触发
      state.page = Math.max(1, state.page - 1);
      toast(`加载更多失败：${e.message || e}`, 'err');
    }
  } finally {
    // 只允许当前代次的请求动 sentinel：旧请求的 finally 会把新分类
    // 刚亮出的 sentinel 藏掉，无限滚动从此失灵（直到重选分类）
    if (gen === state.siteLoadGen) {
      state.loadingHome = false;
      $('#infiniteSentinel').classList.toggle('hidden', state.page >= state.pagecount);
      if (loadedOk) scheduleMoreCheck();
    }
  }
}

// 无限滚动：IntersectionObserver 负责提前量，滚动事件与加载完成后主动
// 复检负责兜底。内容追加后 sentinel 可能仍在观察阈值内，此时 IO 不会再次
// 触发（交叉状态没有变化），只靠 IO 会出现“加载更多”亮着却不再取下一页。
let moreCheckFrame = 0;
function scheduleMoreCheck() {
  if (moreCheckFrame) return;
  moreCheckFrame = requestAnimationFrame(() => {
    moreCheckFrame = 0;
    maybeLoadMore();
  });
}
function maybeLoadMore() {
  if (state.view !== 'home' || !state.tid || state.loadingHome) return;
  if (state.page >= state.pagecount) return;
  const sentinel = $('#infiniteSentinel');
  if (!sentinel || sentinel.classList.contains('hidden')) return;
  const rootRect = content.getBoundingClientRect();
  if (!rootRect.height) return;
  const near = sentinel.getBoundingClientRect().top <= rootRect.bottom + rootRect.height * 0.6;
  if (!near) return;
  state.page++;
  loadCategory(state.tid, state.tidName, { ...state.extend }, true);
}
const sentinelIO = new IntersectionObserver((ents) => {
  if (ents.some(x => x.isIntersecting)) scheduleMoreCheck();
}, { root: content, rootMargin: '60% 0px' });
sentinelIO.observe($('#infiniteSentinel'));
content.addEventListener('scroll', scheduleMoreCheck, { passive: true });

function siteActions(primary) {
  const action = (label, icon, onclick) => el('button', {
    class: label === primary ? 'btn primary' : 'btn', html: icon, onclick
  }, label);
  return el('div', { class: 'site-actions row wrap' },
    action('重新加载', I.refresh, retryCurrentPage),
    action('切换站点', I.switchSite, () => $('#siteBtn').click()),
    action('全网搜索', I.search, () => { switchView('search'); searchInput.select(); }));
}

function siteFailureReason(msg) {
  const status = /^(?:源站|请求失败) HTTP (\d{3})$/.exec(msg)?.[1];
  if (status) {
    const reason = {
      401: '需要登录后才能访问', 403: '拒绝了这次请求', 404: '未找到请求的页面', 429: '请求过于频繁，请稍后再试'
    }[status] || (status.startsWith('5') ? '服务暂时不可用，请稍后再试' : '未能返回影片列表');
    return `${reason}（HTTP ${status}）`;
  }
  if (/ECONNRESET|socket hang up/i.test(msg)) return '读取列表时连接被中断（ECONNRESET）';
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return '无法解析站点地址';
  if (/ETIMEDOUT|time[\s-]?out|超时/i.test(msg)) return '等待站点响应超时';
  if (/ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|Failed to fetch|fetch failed/i.test(msg)) return '无法连接到站点';
  return msg || '未能读取影片列表';
}

function renderSiteError(msg) {
  logWarn('Spider', `「${state.site?.name || state.site?.key || '站点'}」加载失败：${msg || '未知错误'}`);
  $('#homeGridHost').innerHTML = '';
  const host = $('#homeNotice');
  const parseError = /格式错误|格式异常|非 JSON|数据不完整|解析失败|Unexpected token|Invalid JSON/i.test(msg);
  const cause = parseError ? '返回的数据格式有误，无法读取影片列表。' : siteFailureReason(msg);
  const isPythonFallback = state.site._corpus && /\.py(?:[?#]|$)/i.test(state.site.api);
  host.replaceChildren(el('div', { class: 'site-feedback site-error', role: 'alert' },
    el('div', { class: 'site-symbol', 'aria-hidden': 'true', html: I.alertCircle }),
    el('div', { class: 'se-title' }, parseError ? '站点数据解析失败' : '站点请求失败'),
    el('div', { class: 'se-desc' }, `「${state.site.name || state.site.key}」${cause}`,
      isPythonFallback && el('div', {}, '订阅使用 Python 规则，Windows 版当前使用内置同名规则，站点地址可能已变更。')),
    siteActions('重新加载'),
    el('div', { class: 'site-more row wrap' },
      el('button', { class: 'btn', onclick: () => selectSource(state.activeIdx, { force: true }) }, '刷新源'),
      alternateButton()
    )
  ));
}
function alternateButton(automatic = false) {
  const site = state.site, gen = state.siteLoadGen;
  const button = el('button', { class: automatic ? 'btn primary' : 'btn sm' }, '查找同名备用站');
  const signal = state.siteRequest.signal;
  const active = state.config;
  let first = automatic;
  async function find() {
    button.disabled = true;
    button.textContent = '正在查找同名站…';
    const ctl = new AbortController();
    const timeout = setTimeout(() => ctl.abort(), 22000);
    const merged = AbortSignal.any([signal, ctl.signal]);
    const current = () => gen === state.siteLoadGen && button.isConnected;
    try {
      const match = await findVerifiedSite(site, state.sources, active, {
        signal: merged, cached: store.getSourceCache, report: recordSiteHealth,
        cooling: first ? coolingDown : null,
        progress: candidate => { if (current()) button.textContent = '正在验证「' + candidate.name + '」…'; }
      });
      if (!current()) return;
      const src = state.sources.find(s => s.url === match.url);
      if (!match.site || !src) {
        const description = button.closest('.unsupported-site')?.querySelector('.se-desc');
        if (description) description.textContent = match.failed ? '同名站点未通过检测或刚刚连续失败。可手动重试，也可以换站。'
          : match.unavailable ? '部分订阅暂时无法访问，请稍后再试。' : '已添加的订阅里没有找到同名站点。可添加含同名采集站的订阅。';
        button.textContent = match.failed ? '同名站暂不可用，重新检测' :
          match.unavailable ? '部分订阅未响应，重新查找' : '未找到同名站，重新查找';
        return;
      }
      const verifiedAt = Date.now();
      const label = (src.name || '当前订阅') + ' · ' + (match.site.name || match.site.key);
      button.textContent = '切到「' + label + '」';
      button.title = '已验证，可加载 ' + match.page.list.length + ' 条内容';
      const description = button.closest('.unsupported-site')?.querySelector('.se-desc');
      if (description) description.textContent = '已验证同名站点「' + label + '」，可加载 ' + match.page.list.length + ' 条内容。切换后使用该站点的片库和播放记录。';
      button.onclick = () => {
        if (!current()) return;
        const index = state.sources.findIndex(s => s.url === match.url);
        if (index < 0 || Date.now() - verifiedAt > 60000) { button.onclick = find; return find(); }
        selectSource(index, { verified: match });
      };
    } catch {
      if (current()) button.textContent = '查找超时，点击重试';
    } finally {
      first = false;
      clearTimeout(timeout);
      button.disabled = false;
    }
  }
  button.onclick = find;
  return button;
}
function retryCurrentPage() {
  if (state.tid) return loadCategory(state.tid, state.tidName, state.extend);
  return loadSiteHome();
}

function renderEmpty() {
  const searchOnly = !state.tid && ['pansoo', 'pansearch'].includes(state.site._engine);
  const title = state.tid ? '该分类下暂无内容' : searchOnly ? '该站点仅支持搜索' : '该站点首页暂无推荐内容';
  const hint = state.tid ? '可以试试其他分类或筛选条件。'
    : searchOnly ? '点击全网搜索，输入片名查找影片。' : '可以切换站点浏览，或通过全网搜索查找影片。';
  $('#homeGridHost').replaceChildren(el('div', { class: 'site-feedback empty', role: 'status' },
    el('div', { class: 'site-symbol', 'aria-hidden': 'true', html: searchOnly ? I.search : I.filmFrame }),
    el('div', { class: 'empty-title' }, title),
    el('div', { class: 'empty-desc' }, hint),
    siteActions(searchOnly ? '全网搜索' : '切换站点')));
}

function setViewTitle(prefix) {
  const siteName = state.site ? (state.site.name || state.site.key) : '';
  document.title = `${prefix}${siteName} · QTM影视`;
}

// ===================== 直达播放器 =====================
/**
 * 点卡片直接打开播放器窗口（detail 模式：播放器自行拉取详情/选集/续播点），
 * 详情信息（海报/简介/来源/集数）展示在播放器右侧面板中。
 */
function isDoubanLikeSite(site) {
  const api = String(site?.api || '');
  const name = String(site?.name || '');
  return /douban|doudou|ygp|piandan/i.test(api) || /豆瓣|片单|预告/.test(name);
}
function openPlayerForVod(item, siteOverride, resumeFrom = null, sourceUrl = state.config?.sourceUrl) {
  if (!item || item.vod_id == null) { toast('无效的影片条目', 'err'); return; }
  const keyword = searchTitle(item);
  if (keyword) return performSearch(keyword);
  const site = siteOverride || state.site;
  // 豆瓣/片单/预告类站点只有推荐信息、没有可播线路：点影片自动用片名聚合搜索
  if (site && isDoubanLikeSite(site) && item.vod_name) {
    toast(`已用「${item.vod_name}」搜索可播站点`);
    performSearch(item.vod_name);
    return;
  }
  if (!site || (!state.config && !site.__builtin)) { toast('请先选择源与站点', 'err'); return; }
  const siteKey = site.key || site.name;
  const siteName = site.name || site.key;
  launchPlayerWindow({
    mode: 'detail',
    vodId: item.vod_id,
    live: isLiveSite(site),
    isCms: site._engine === 'cms',
    vod: { vod_id: item.vod_id, vod_name: item.vod_name || '', vod_pic: posterSource(item, site) },
    siteKey, siteName, sourceId: sourceOf(site, sourceUrl), stationId: stationId(site, sourceUrl),
    initUrl: site._engine === 'cms' ? undefined : getSpiderApiUrl(site, 'init', sourceUrl),
    playUrl: getSpiderApiUrl(site, 'play', sourceUrl),
    detailUrl: getSpiderApiUrl(site, 'detail', sourceUrl),
    resume: resumeFrom ? resumeInfo(resumeFrom) : null
  });
}
// ===================== 跨窗口联动 =====================
store.onBroadcast(({ type, data }) => {
  if (type === 'history-updated' || type === 'fav-updated') {
    updateBadges(); renderShelf();
    if (type === 'fav-updated') spotlight.refreshFavorite();
    if (state.view === 'history') renderHistory();
    if (state.view === 'fav') renderFavorites();
  }
  if (type === 'config-changed') {
    const previousUrl = state.config?.sourceUrl ?? state.sources[state.activeIdx]?.url;
    state.sources = store.getSources();
    const newIdx = store.getActiveSourceIdx();
    // 删除前面的条目只会改变索引，不应打断当前站点。
    const changedSource = previousUrl !== state.sources[newIdx]?.url;
    state.activeIdx = newIdx;
    renderSourceMenu();
    if (changedSource) {
      clearCurrentSource();
      loadActiveSource();
    } else updateSourcePill();
  }
  if (type === 'builtin-sites-changed') {
    invalidateBuiltinSites();
    if (isBuiltinSource(state.sources[state.activeIdx]?.url)) loadActiveSource({ sitesChanged: true });
  }
  if (type === 'src-refresh' && data) {
    // 设置中心「立即更新」：切到该源并强制刷新
    const idx = Number(data.idx);
    if (Number.isInteger(idx) && idx >= 0 && idx < state.sources.length) {
      if (idx === state.activeIdx) loadActiveSource({ force: true });
      else selectSource(idx, { force: true });
    }
  }
});
// 播放期间另一窗口每 5s 写一次进度 → storage 事件风暴：徽标更新防抖
let badgeTimer = 0;
window.addEventListener('storage', (e) => {
  if (e.key === 'tvbox_play_history' || e.key === 'tvboxw_favorites') {
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(updateBadges, 800);
  }
});

// ===================== 刷新 / 快捷键 =====================
// 过长的分类条和观看记录可以使用滚轮横向浏览，到边界后恢复页面滚动。
for (const section of [$('#categoryBar'), $('#recentShelf')]) {
  section.addEventListener('wheel', e => {
    const strip = e.target.closest('.cate-bar,.shelf-strip');
    if (!strip || e.ctrlKey || e.shiftKey || e.deltaX || !e.deltaY) return;
    const end = strip.scrollWidth - strip.clientWidth;
    if (end <= 0 || (e.deltaY > 0 ? strip.scrollLeft >= end - 1 : strip.scrollLeft <= 0)) return;
    e.preventDefault();
    strip.scrollLeft += e.deltaY;
  }, { passive: false });
}
$('#btnRefresh').addEventListener('click', () => {
  if (state.view === 'home') {
    if (state.tid) loadCategory(state.tid, state.tidName, { ...state.extend });
    else loadSiteHome();
  } else if (state.view === 'fav') renderFavorites();
  else if (state.view === 'history') renderHistory();
  else if (state.view === 'search' && searchInput.value.trim()) performSearch(searchInput.value.trim());
});

document.addEventListener('keydown', (e) => {
  const inInput = /input|textarea/i.test(document.activeElement && document.activeElement.tagName || '');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
    return;
  }
  if (e.key === 'Escape') {
    if (document.querySelector('dialog[open]')) return;
    // 逐层关闭：外观抽屉（最高层）→ 分享播放 → 添加源
    for (const id of ['#apOverlay', '#sharePlayOverlay', '#addSourceOverlay']) {
      const ov = $(id);
      if (ov && ov.classList.contains('open')) { if (id === '#apOverlay') closeAppearancePanel(); else ov.classList.remove('open'); return; }
    }
  }
  if (inInput && e.key === 'Escape' && document.activeElement === searchInput) {
    searchInput.blur(); $('#searchHistoryPop').classList.add('hidden'); return;
  }
  if (inInput) return;
  if (e.key === 'Escape' && state.view !== 'home') switchView('home');
  if (e.key === '/') { e.preventDefault(); searchInput.focus(); }
});

// ===================== 启动 =====================
updateBadges();
renderSourceMenu();
updateSourcePill();
renderSiteMenu();
// 自适应轮询：未就绪 1s（快速点亮「服务正常」），就绪后 5s
(async function scheduleSvc() {
  clearTimeout(svcTimer);
  try { await pollService(); } catch (e) {}
  svcTimer = setTimeout(scheduleSvc, document.hidden ? 30000 : svcFast ? 1000 : 5000);
})();

// 立即加载源（不等待引擎）：源配置有本地缓存秒开；站点内容请求由网关
// stale 缓存兜底（引擎冷启动期间也直出上次数据）；引擎上线后由 pollService 触发补加载
let bootstrapping = false;
async function bootstrapSource() {
  if (bootstrapping) return;
  bootstrapping = true;
  try {
    if (state.sources.length) await loadActiveSource();
    else showNoSourceUI();
  } finally {
    bootstrapping = false;
  }
}
bootstrapSource();

// 托盘驻留和系统睡眠后 /health 正常也不代表站点会话仍然可用。
let inactiveSince = null, lastWake = 0;
function wakeSource(online = false) {
  if (document.hidden) return;
  const now = Date.now();
  const idle = inactiveSince != null && now - inactiveSince >= 10 * 60e3;
  inactiveSince = null;
  if ((!idle && !online) || now - lastWake < 5000) return;
  lastWake = now;
  pollService();
  if (!state.sources.length) return;
  if (!state.site || !state.config) return bootstrapSource();
  if (state.view === 'home' && $('#homeNotice .site-error') && !state.site._needsAlternate &&
      !coolingDown(state.site, state.config?.sourceUrl)) return retryCurrentPage();
  // 只预热当前站点。后台更新失败时保留已有列表、搜索结果、分类和滚动位置。
  if (!state.loadingHome) spiderCall(state.site, 'init', {}, state.config.sourceUrl, 15000).catch(() => {});
}
function noteInactive() { inactiveSince ??= Date.now(); }
document.addEventListener('visibilitychange', () => document.hidden ? noteInactive() : wakeSource());
window.addEventListener('blur', noteInactive);
window.addEventListener('focus', () => wakeSource());
window.addEventListener('online', () => wakeSource(true));

// ===================== 源自动更新 =====================
// 每 60 秒检查一次：当前源距上次更新超过设定间隔（设置中心可调）即强制刷新。
// 后台静默更新：当前站点仍存在则不打断浏览（applyConfig 保持选中）。
let autoUpdating = false;
setInterval(async () => {
  if (autoUpdating) return;
  const hours = Number(store.getSettings().sourceAutoUpdateHours);
  if (!hours) return;   // 0 = 关闭
  const src = state.sources[state.activeIdx];
  if (!src || !state.config) return;
  let last = src.lastUpdated || state.config.updatedAt || 0;
  if (!last) {          // 无记录（旧数据）→ 视为刚更新，避免反复触发
    last = Date.now();
    store.markSourceUpdated(src.url, last);
  }
  if (Date.now() - last < hours * 3600e3) return;
  autoUpdating = true;
  try {
    logInfo('Source', '源配置到达自动更新时间，开始后台刷新');
    await loadActiveSource({ force: true });
  } finally {
    autoUpdating = false;
  }
}, 60e3);


// 暮色影院保留原样：左侧栏默认隐藏，点左上角 QTM影视 滑出/收起，点导航项后自动收起。
// 松间画报/深海蓝导航常驻顶部，品牌点击不再展开侧栏。
const sidebarSkin = () => document.body.dataset.skin === 'cinema';
$('#brandToggle')?.addEventListener('click', () => { if (sidebarSkin()) document.body.classList.toggle('nav-hidden'); });
$$('.sidebar .nav-item').forEach(btn => btn.addEventListener('click', () => { if (sidebarSkin()) document.body.classList.add('nav-hidden'); }));
