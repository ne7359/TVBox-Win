/**
 * TVBox Win — 主界面逻辑
 * 视图：首页推荐 / 全网搜索 / 收藏 / 历史
 * 数据流：源配置 → 站点 → init/home/category/detail → 播放器窗口
 */
import { $, $$, el, toast, fmtWhen, openModal, closeModal, bindOverlayClose, skeletonGrid } from './ui.js';
import { safeFetchJson, getSpiderApiUrl, spiderCall, searchTitle } from './spider.js';
import * as store from './store.js';
import { createShowcase } from './home/showcase.js';
import { prepareSites, sourceOf, stationId } from './home/discovery.js';
import { initAppearancePanel } from './home/appearance-panel.js';
import { initCards } from './home/cards.js';
import { initLibrary } from './home/library.js';
import { initSearch, invalidateBuiltinSites } from './home/search.js';
import { alternateSite } from './home/alternate.js';
import { showLiveHealth } from './home/live-health.js';
import { launchPlayerWindow, resumeInfo } from './player-context.js';
import './home/share.js';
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
  find: keyword => performSearch(keyword)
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
  $$('.nav-item[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === name));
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
  if (name === 'home') renderShelf();
  if (name === 'search' && !startingSearch) {
    $('#searchInput').focus();
    if (!$('#searchGridHost').childElementCount) {
      $('#searchGridHost').append(el('div', { class: 'empty' },
        el('div', { class: 'empty-icon', html: I.search }),
        el('div', { class: 'empty-title' }, '全网搜索'),
        el('div', { class: 'empty-desc' }, '在上方输入片名，按 Enter 搜索各站点。')));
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
function beginSiteLoad() {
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

  // 缓存优先：首次打开或刚切换源时，先用缓存渲染站点列表（含离线兜底）
  // 缓存里的 _ok 锁标记是旧版引擎判定：引擎支持变化后旧缓存会让已能播的站
  // 继续显示锁。缓存带版本号，版本不符直接不用（等新配置加载完再渲染）。
  const SRC_CACHE_VER = 5; // 1.9.1: Xb6v 映射改走语料，旧缓存标注失效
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
        body: JSON.stringify({ name: url.slice(8), config: localConfig })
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
  const engineChanged = site?._engine !== state.site?._engine;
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
      el('p', {}, '从内置站点开始浏览，或添加自己的 TVBox 订阅。'),
      el('div', { class: 'row wrap' },
        el('button', { class: 'btn primary', onclick: () => $('#btnAddBuiltin').click() }, '使用内置站点'),
        el('button', { class: 'btn', onclick: openAddSourceModal }, '添加订阅')),
      el('button', { class: 'welcome-link', onclick: () => $('#btnSharePlay').click() }, '用分享链接播放  →')),
    el('div', { class: 'welcome-art', 'aria-hidden': 'true' }, el('div'), el('div'), el('div'))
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
    const flag = s._ok === false ? '🔒' : (s._ok === true ? '✓' : '·');
    menu.append(el('div', {
      class: `dropdown-item ${state.site && s.key === state.site.key ? 'active' : ''}`,
      title: s._ok === false ? (s._reason || 'Windows 版暂不支持该站点') : s.name,
      onclick: () => {
        $('#siteDrop').classList.remove('open');
        if (s._ok === false) return toast(s._reason || 'Windows 版暂不支持该站点', 'warn', 4000);
        selectSite(s);
      }
    },
      el('span', { class: 'di-name' }, `${flag} ${s.name || s.key}`),
      s.searchable === 0 ? el('span', { class: 'badge gray' }, '不可搜') : null
    ));
  }
}

function updateSitePill() {
  $('#siteLabel').textContent = state.site ? (state.site.name || state.site.key) : '站点';
  $('#siteBtn').disabled = !state.site;
  $('#liveHealth').classList.toggle('hidden', !isLiveSite(state.site));
}

function isLiveSite(site = state.site) {
  return !!site && (!!site._virtualLives || site._engine === 'live' || site.key === '__lives__');
}

function selectSite(site, { activate = true } = {}) {
  state.site = site;
  state.homeHasContent = false;
  state.tid = ''; state.extend = {};
  state.classes = []; state.filters = {};
  store.setActiveSiteKey(site.key || site.name);
  updateSitePill();
  renderSiteMenu();
  if (activate && state.view !== 'home') switchView('home');
  loadSiteHome();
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
const closeAppearancePanel = initAppearancePanel(spotlight);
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
function homeVideos(data) {
  return Array.isArray(data?.list)
    ? data.list.filter(item => typeof item?.vod_name === 'string' && item.vod_name.trim())
    : [];
}

async function loadSiteHome(retried) {
  spotlight.clear();
  state.homeHasContent = false;
  state.tid = ''; state.tidName = ''; state.extend = {}; state.page = state.pagecount = 1;
  const gen = beginSiteLoad();
  if (!state.site) return;
  $('#homeNotice').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  $('#homeGridHost').innerHTML = '';
  $('#infiniteSentinel').classList.add('hidden');
  // 整份订阅都不支持时，没有可供自动选择的站点，无须发起 init/home。
  if (state.site._ok === false) {
    state.loadingHome = false;
    $('#homeNotice').append(el('div', { class: 'notice-card' },
      el('div', { class: 'nc-title' }, '该订阅暂无 Windows 版支持的站点'),
      el('div', { class: 'nc-desc' }, '点击带锁的站点可查看原因。你可以切换订阅，或添加其他源。'),
      el('button', { class: 'btn primary', onclick: openAddSourceModal }, '添加源')));
    return;
  }
  $('#homeGridHost').append(skeletonGrid(18));
  state.loadingHome = true;
  try {
    // 部分站点在 init 里取 Cookie/域名（如工作量证明挑战），首页必须等它完成。
    await spiderCall(state.site, 'init', {}, state.config.sourceUrl, 20000).catch(() => {});
    const data = await spiderCall(state.site, 'home', {}, state.config.sourceUrl, 45000);
    if (gen !== state.siteLoadGen) return;
    if (data.error) throw new Error(data.error);
    // 丢弃空分类，保留有效的数字 ID（包括 0），使自动进入首分类和手动点击使用相同的 tid。
    state.classes = Array.isArray(data.class) ? data.class
      .filter(c => typeof c?.type_id === 'string' ? c.type_id.trim() : Number.isFinite(c?.type_id))
      .map(c => ({ ...c, type_id: String(c.type_id).trim() })) : [];
    state.filters = data.filters || {};
    const list = homeVideos(data);
    state.homeHasContent = list.length > 0;
    // 源本身没有首页推荐时，不保留推荐入口，也不探测其他分类补内容。
    if (!list.length && state.classes.length) {
      const first = state.classes[0];
      await loadCategory(first.type_id, first.type_name || first.type_id, {});
      return;
    }
    renderCategoryBar();
    renderFilterPanel();
    setViewTitle('');
    spotlight.load(list, state.site, state.config.sourceUrl);
    renderVideoCards(list, $('#homeGridHost'), true);
    if (!list.length) renderEmpty($('#homeGridHost'), '该站点首页暂无推荐内容');
  } catch (e) {
    if (gen !== state.siteLoadGen) return;
    const msg = e.name === 'AbortError' ? '站点请求超时' : e.message || String(e);
    // 引擎未就绪（无缓存可用的冷启动）→ 提示并等待上线后自动重试
    if (/backend unreachable|引擎启动中/i.test(msg)) {
      renderEngineBootingCard(gen);
      return;
    }
    // 源站上游超时/网络类错误 → 自动重试一次（drpy 源首次冷连接常见）
    if (!retried && /超时|timeout|network|ENOTFOUND|ECONN|EAI_AGAIN|fetch failed|socket hang up/i.test(msg)) {
      logInfo('Spider', `「${state.site.name || state.site.key}」首次连接超时，自动重试`);
      const host = $('#homeGridHost');
      host.innerHTML = '';
      host.append(el('div', { class: 'detail-loading' },
        el('div', { class: 'spinner' })));
      setTimeout(() => { if (gen === state.siteLoadGen) loadSiteHome(true); }, 1500);
      return;
    }
    renderSiteError(msg);
  } finally {
    if (gen === state.siteLoadGen) {
      state.loadingHome = false;
    }
  }
}

/** 引擎启动中卡片：等待引擎上线后自动重载（gen 失守即放弃） */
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

function renderCategoryBar() {
  const bar = $('#categoryBar');
  bar.innerHTML = '';
  if (state.homeHasContent) {
    bar.append(el('button', {
      class: `chip ${!state.tid ? 'active' : ''}`,
      onclick: () => loadSiteHome()
    }, '推荐首页'));
  }
  for (const c of state.classes) {
    bar.append(el('button', {
      class: `chip ${state.tid === c.type_id ? 'active' : ''}`,
      onclick: () => loadCategory(c.type_id, c.type_name, {})
    }, c.type_name));
  }
}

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
        expand(open);
        if (open && !event.detail) extra[0].focus();
      };
      expand(false);
      row.append(more);
    }
    panel.append(row);
    if (row.dataset.key === focusedKey) vals.querySelector('.active')?.focus({ preventScroll: true });
  }
  panel.classList.toggle('hidden', !panel.childElementCount);
}

async function loadCategory(tid, tidName, extend, append = false) {
  if (!append) spotlight.clear();
  const gen = beginSiteLoad();
  if (!state.site) return;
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
    const data = await spiderCall(state.site, 'category', body, state.config.sourceUrl, 45000);
    if (gen !== state.siteLoadGen) return;
    if (data.error) throw new Error(data.error);
    // 部分站点只在分类第一页下发筛选。按组更新，保留首页及上次请求提供的其他条件。
    const incoming = Array.isArray(data.filters) ? data.filters : data.filters?.[tid];
    if (Array.isArray(incoming) && incoming.length) {
      const previous = state.filters[tid];
      const merged = new Map();
      const keep = !data.replaceFilters && Array.isArray(previous) ? previous : [];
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
    const rawList = Array.isArray(data.list) ? data.list : [];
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
        if (typeof item?.vod_name !== 'string' || !item.vod_name.trim()) continue;
        const key = cardKey(item);
        if (state.seenIds.has(key)) continue;
        state.seenIds.add(key);
        fresh.push(item);
      }
      list = fresh;
    } else {
      state.seenIds = new Set();
      list = rawList.filter(item => typeof item?.vod_name === 'string' && item.vod_name.trim());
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
    if (append && (!rawList.length || !list.length)) state.pagecount = page;
    if (!append) {
      $('#homeGridHost').innerHTML = '';
      renderVideoCards(list, $('#homeGridHost'), true);
      if (!list.length) renderEmpty($('#homeGridHost'), '该分类下暂无内容');
    } else {
      renderVideoCards(list, $('#homeGridHost'), false);
    }
    if (state.page >= state.pagecount) $('#infiniteSentinel').classList.add('hidden');
    loadedOk = true;
  } catch (e) {
    if (gen !== state.siteLoadGen) return;
    if (!append) {
      if (/backend unreachable|引擎启动中/i.test(e.message || '')) { renderEngineBootingCard(gen); return; }
      renderSiteError(e.message || String(e));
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

function renderSiteError(msg) {
  logWarn('Spider', `「${state.site?.name || state.site?.key || '站点'}」加载失败：${msg || '未知错误'}`);
  $('#homeGridHost').innerHTML = '';
  const host = $('#homeNotice');
  host.innerHTML = '';
  const cause = /ECONNRESET|socket hang up/i.test(msg) ? '读取列表时连接被中断（ECONNRESET）'
    : /ENOTFOUND|EAI_AGAIN/i.test(msg) ? '无法解析站点地址'
    : /ETIMEDOUT|time[\s-]?out/i.test(msg) ? '等待站点响应超时'
    : msg || '未能读取影片列表';
  const isPythonFallback = state.site._corpus && /\.py(?:[?#]|$)/i.test(state.site.api);
  const hint = isPythonFallback
    ? '订阅使用 Python 规则，Windows 版当前使用内置同名规则，站点地址可能已变更。'
    : '请稍后重试，或切换其他站点。';
  host.append(el('div', { class: 'site-error' },
    el('div', { class: 'se-title' }, `「${state.site.name || state.site.key}」加载失败`),
    el('div', { class: 'se-desc' }, cause.replace(/[。！]+$/, '') + '。', el('br'), hint),
    el('div', { class: 'row wrap', style: { justifyContent:'center' } },
      el('button', { class: 'btn primary', onclick: retryCurrentPage }, '重试'),
      el('button', { class: 'btn', onclick: () => selectSource(state.activeIdx, { force: true }) }, '刷新源'),
      el('button', { class: 'btn', onclick: () => $('#siteBtn').click() }, '切换站点'),
      alternateButton()
    )
  ));
}
function alternateButton() {
  const site = state.site, gen = state.siteLoadGen;
  const others = state.sources.filter((s,i) => i !== state.activeIdx && !isBuiltinSource(s.url) && s.url !== 'drpy-corpus://');
  if (!others.length) return null;
  const button = el('button', {class:'btn'}, '查找同名备用站');
  function offer(src, sites) {
    const match = alternateSite(site, sites || []);
    if (!match) return false;
    button.textContent = '切到「' + (src.name || '其他订阅') + ' · ' + (match.name || match.key) + '」';
    button.disabled = false;
    button.onclick = () => {
      const index = state.sources.findIndex(s => s.url === src.url);
      if (index >= 0 && gen === state.siteLoadGen) selectSource(index, {siteKey:match.key});
    };
    return true;
  }
  if (!others.some(src => offer(src, store.getSourceCache(src.url)?.sites))) {
    button.onclick = async () => {
      button.disabled = true;
      button.textContent = '正在查找…';
      for (const src of others) {
        if (gen !== state.siteLoadGen || !button.isConnected) return;
        try {
          const result = await safeFetchJson('/api/ext/config_raw?url=' + encodeURIComponent(src.url), null, 12000);
          if (offer(src, result.sites)) return;
        } catch { /* 单个订阅失败不影响查找其他订阅 */ }
      }
      button.textContent = '未找到同名备用站';
    };
  }
  return button;
}
function retryCurrentPage() {
  if (state.tid) return loadCategory(state.tid, state.tidName, state.extend);
  return loadSiteHome();
}

function renderEmpty(host, msg) {
  host.append(el('div', { class: 'empty' },
    el('div', { class: 'empty-icon', html: I.filmFrame }),
    el('div', { class: 'empty-title' }, '这里空空如也'),
    el('div', { class: 'empty-desc' }, msg)));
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
    vod: { vod_id: item.vod_id, vod_name: item.vod_name || '', vod_pic: item.vod_pic || '' },
    siteKey, siteName, sourceId: sourceOf(site, sourceUrl), stationId: stationId(site, sourceUrl),
    initUrl: getSpiderApiUrl(site, 'init', sourceUrl),
    playUrl: getSpiderApiUrl(site, 'play', sourceUrl),
    detailUrl: getSpiderApiUrl(site, 'detail', sourceUrl),
    resume: resumeFrom ? resumeInfo(resumeFrom) : null
  });
}
// ===================== 跨窗口联动 =====================
store.onBroadcast(({ type, data }) => {
  if (type === 'history-updated' || type === 'fav-updated') {
    updateBadges(); renderShelf();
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

// ===================== 指针跟随光斑（Fluent reveal，仅海报与主按钮） =====================
// 事件委托 + rAF 节流：每帧最多向当前悬停的一个元素写 --mx/--my，
// 伪元素 radial-gradient 重绘范围仅一张海报，无布局抖动。
(function pointerReveal() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let raf = 0, target = null, lastEvt = null;
  const apply = () => {
    raf = 0;
    if (!target || !lastEvt) return;
    const r = target.getBoundingClientRect();   // 只读，不强制 layout
    target.style.setProperty('--mx', (lastEvt.clientX - r.left) + 'px');
    target.style.setProperty('--my', (lastEvt.clientY - r.top) + 'px');
  };
  document.addEventListener('pointermove', (e) => {
    if (document.body.classList.contains('no-anim')) { target = null; return; }
    lastEvt = e;
    const t = e.target.closest ? e.target.closest('.vcard .poster, .btn.primary') : null;
    target = t;
    if (target && !raf) raf = requestAnimationFrame(apply);
  }, { passive: true });
  document.addEventListener('pointerleave', () => { target = null; }, true);
})();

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
  if (state.view === 'home' && $('#homeNotice .site-error')) return retryCurrentPage();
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


// 左侧栏默认隐藏：点左上角 QTM影视 滑出/收起，点导航项后自动收起
$('#brandToggle')?.addEventListener('click', () => document.body.classList.toggle('nav-hidden'));
$$('.sidebar .nav-item').forEach(btn => btn.addEventListener('click', () => document.body.classList.add('nav-hidden')));
