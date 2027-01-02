import { $, el, toast, loadPoster } from '../ui.js';
import { safeFetchJson, decodePanShare } from '../spider.js';
import * as store from '../store.js';
import { I } from '../icons.js';
import { episodeLabel } from '../episode-label.js';

export function refreshSideFavorite(S, work) {
  const btn = $('#sideBody .sm-fav');
  if (!btn) return;
  const saved = store.isFavorite(S.siteKey, S.vodId, work.sourceId);
  btn.classList.toggle('active', saved);
  btn.setAttribute('aria-pressed', String(saved));
  btn.title = saved ? '取消收藏' : '加入收藏';
}

// 夸克的选集名为 [大小]文件名【目录】，目录本身也可能含【标签】。
// 只为侧栏生成视图，播放、续播和换线始终使用线路中的原下标。
function quarkDirectories(eps) {
  const byPath = new Map();
  eps.forEach(({ name }, index) => {
    const match = name.match(/^(.+?\.[a-z0-9]+)【(.+)】$/i);
    const path = match?.[2] || '';
    if (!byPath.has(path)) byPath.set(path, { path, parts: path.split('/'), rows: [] });
    const label = (match?.[1] || name).replace(/^\[[\d.]+[kmgt]?b\]\s*/i, '');
    byPath.get(path).rows.push({ index, label });
  });
  if (byPath.size < 2) return null;

  const groups = [...byPath.values()];
  let common = 0;
  while (groups.every(g => g.parts.length > common + 1 && g.parts[common] === groups[0].parts[common])) common++;
  const counts = new Map();
  for (const g of groups) {
    const quality = g.path.match(/(?:[248]K|2160P|1080P|720P)/i)?.[0].toUpperCase();
    const season = g.parts.at(-1).match(/第\s*[零〇一二两三四五六七八九十百\d]+\s*季/i)?.[0];
    g.relative = g.parts.slice(common).join(' / ') || '根目录';
    g.label = quality && season ? quality + ' · ' + season : g.relative;
    counts.set(g.label, (counts.get(g.label) || 0) + 1);
  }
  // 同季同清晰度还有多个版本时，保留不同的目录名。
  for (const g of groups) if (counts.get(g.label) > 1) g.label = g.relative;
  return groups;
}

export function initPlaylist({ S, work, currentLine, currentEp, selectEp, switchLine }) {
  // ===================== 侧栏 =====================
  $('#btnPanel').addEventListener('click', () => $('#sidePanel').classList.toggle('away'));
  $('#btnLocate').addEventListener('click', locateCurrentEp);
  const heading = $('#episodeHeading'), sideTitle = $('#sideTitle');
  let showCurrentDirectory, clearQuery;
  let reverse = false, rawNames = false;
  heading.remove();

  let descriptionSize;
  function observeDescription(description) {
    descriptionSize ??= new ResizeObserver(entries => {
      for (const { target: btn } of entries) {
        if (btn.classList.contains('expanded')) continue;
        btn.disabled = btn.scrollHeight <= btn.clientHeight;
        btn.title = btn.disabled ? '' : '展开简介';
      }
    });
    descriptionSize.observe(description);
  }

  function renderSidePanel({ pending = false } = {}) {
    descriptionSize?.disconnect();
    showCurrentDirectory = clearQuery = null;
    const body = $('#sideBody');
    body.innerHTML = '';
    const line = currentLine();
    const vod = S.vod || {};
    sideTitle.textContent = !pending && line ? `选集 · 共 ${line.eps.length} 集` : '选集';

    // ---- 影片信息：海报 / 片名 / 来源 / 收藏 ----
    const ep = currentEp();
    const display = episodeLabel(ep?.name);
    const siteLabel = S.siteName || S.siteKey || '';
    const favActive = !pending && store.isFavorite(S.siteKey, S.vodId, work.sourceId);
    const poster = el('img', { loading: 'lazy', alt: vod.vod_name || '' });
    loadPoster(poster, vod.vod_pic, vod.vod_name);
    const meta = el('div', { class: 'side-meta' },
      el('div', { class: 'sm-poster' }, poster),
      el('div', { class: 'sm-info' },
        el('div', { class: 'sm-name', title: vod.vod_name || '' }, vod.vod_name || '未知影片'),
        ep && el('div', { class: 'sm-current ellipsis', title: ep.name }, display.title),
        el('div', { class: 'sm-src' },
          el('span', { class: 'badge acc', title: '资源来源：' + siteLabel }, siteLabel),
          !pending && el('button', {
            class: `sm-fav ${favActive ? 'active' : ''}`,
            title: favActive ? '取消收藏' : '加入收藏',
            'aria-pressed': String(favActive), html: I.star, onclick: toggleSideFav
          })
        )
      )
    );
    if (pending) {
      if (vod.vod_name || vod.vod_pic) body.append(meta);
      body.append(el('div', { class: 'ep-loading', role: 'status' },
        el('span', {}, '正在加载剧集…'),
        el('div', { class: 'ep-list', 'aria-hidden': 'true' },
          Array.from({ length: 9 }, () => el('i', { class: 'skeleton' })))));
      return;
    }
    body.append(meta);
    const extra = el('div', { class: 'series-extra' });

    // ---- 简介（点击展开/收起）----
    if (vod.vod_content) {
      const description = el('button', {
        class: 'sm-desc', 'aria-expanded': 'false',
        onclick: ({ currentTarget: btn }) => {
          const expanded = btn.classList.toggle('expanded');
          btn.setAttribute('aria-expanded', String(expanded));
          btn.title = expanded ? '收起简介' : '展开简介';
        }
      }, String(vod.vod_content).replace(/<[^>]+>/g, '').trim());
      extra.append(description);
      observeDescription(description);
    }

    // ---- 网盘分享链接（复制按钮在标题行右侧，链接独占一行避免挤压）----
    const share = ep && decodePanShare(ep.id);
    if (share) {
      extra.append(el('div', { class: 'cm-note share-source' },
        el('div', { class: 'row', style: { marginBottom: '6px' } },
          el('span', { style: { fontWeight: '600' } }, `${share.provider.toUpperCase()} 网盘分享`),
          el('span', { style: { flex: '1' } }),
          el('button', { class: 'btn sm', onclick: () => {
            navigator.clipboard.writeText(share.url).then(() => toast('链接已复制', 'ok')).catch(() => {});
          } }, '复制')),
        el('a', { href: share.url, target: '_blank', style: { fontSize: '12px', wordBreak: 'break-all' } }, share.url)));
    }

    body.append(extra);
    body.append(heading);

    // ---- 线路 ----
    if (S.lines.length > 1) {
      const chips = el('div', { class: 'line-chips' });
      S.lines.forEach((l, li) => {
        chips.append(el('button', {
          class: `chip ${li === S.lineIndex ? 'active' : ''}`,
          title: `切换到线路：${l.name}`, 'aria-pressed': String(li === S.lineIndex),
          onclick: () => switchLine(li)
        }, l.name));
      });
      body.append(chips);
    }

    // ---- 选集：名字长 → 单列一行一个；短 → 一行多个；悬停显示完整名字 ----
    if (!line) {
      body.append(el('div', { class: 'cm-note' }, '暂无选集数据'));
      return;
    }
    const grid = el('div', { 'aria-label': '剧集列表' });
    let available = [];
    const filter = el('input', {
      type: 'search', class: 'ep-query', placeholder: '搜集数或文件名', 'aria-label': '搜集数或文件名',
      autocomplete: 'off', oninput: () => redraw(),
      onkeydown: e => {
        if (e.key === 'Escape') { e.preventDefault(); clearQuery(); }
        if (e.key === 'Enter' && !e.isComposing) grid.querySelector('.ep-chip')?.focus();
      }
    });
    const order = el('button', { class: 'ep-tool', title: '反转显示顺序，不改变连播顺序',
      'aria-pressed': String(reverse), onclick: () => {
        reverse = !reverse;
        order.textContent = reverse ? '倒序' : '正序';
        order.setAttribute('aria-pressed', String(reverse));
        redraw();
      }
    }, reverse ? '倒序' : '正序');
    const raw = el('button', { class: 'ep-tool', title: '显示原始文件名', 'aria-pressed': String(rawNames),
      onclick: () => {
        rawNames = !rawNames;
        raw.setAttribute('aria-pressed', String(rawNames));
        redraw();
        centerCurrent();
      }
    }, '原名');
    const tools = el('div', { class: 'ep-tools' },
      el('label', { class: 'ep-find' }, el('span', { html: I.search, 'aria-hidden': 'true' }), filter), order, raw);
    clearQuery = () => {
      if (filter.value) { filter.value = ''; redraw(); }
    };
    function centerCurrent() {
      grid.querySelector('[data-current]')?.scrollIntoView({ block: 'nearest' });
    }
    function redraw() {
      const query = (filter.value || '').toLowerCase().replace(/\s+/g, '');
      const numeric = /^\d+$/.test(query);
      const matched = available.filter(row => {
        if (!query) return true;
        if (numeric && row.display.episode) return row.display.episode.includes(query);
        return row.search.includes(query);
      });
      if (reverse) matched.reverse();
      const detailed = available.some(row => row.display.formatted);
      const full = rawNames || detailed || available.some(row => row.label.length > 12);
      grid.className = full ? 'ep-list single' : 'ep-list';
      grid.replaceChildren();
      for (const { index, label, display } of matched) {
        const current = index === S.epIndex;
        const original = line.eps[index].name;
        const content = rawNames ? original : display.formatted ? [
          el('span', { class: 'ep-text' },
            el('strong', { class: 'ellipsis' }, display.episode),
            el('small', { class: 'ellipsis' }, [display.series, display.meta].filter(Boolean).join(' · '))),
          current ? el('span', { class: 'ep-state' }, '播放中') : null
        ] : label;
        const chip = el('button', {
          class: 'ep-chip' + (current ? ' playing' : '') + (display.formatted && !rawNames ? ' ep-file' : ''),
          'data-compact': display.formatted && !display.series && display.meta.length <= 12,
          title: original, 'aria-current': current ? 'true' : null,
          onclick: () => selectEp(S.lineIndex, index, 0)
        }, content);
        if (current) chip.dataset.current = '1';
        grid.append(chip);
      }
      if (!matched.length) grid.append(el('div', { class: 'ep-empty', role:'status' }, '没有匹配的剧集'));
      grid.scrollTop = 0;
    }
    function showRows(rows) {
      available = rows.map(row => {
        const display = episodeLabel(line.eps[row.index].name);
        const search = [display.original, display.title, display.meta].join(' ').toLowerCase().replace(/\s+/g, '');
        return { ...row, display, search };
      });
      filter.value = '';
      redraw();
    }
    const groups = share?.provider === 'quark' && quarkDirectories(line.eps);
    if (groups) {
      const picker = el('select', {
        id: 'epDirectory', class: 'input', 'aria-label': '选择剧集目录',
        onkeydown: e => e.stopPropagation()
      });
      picker.append(el('button', { type: 'button' }, el('selectedcontent')));
      for (const g of groups) {
        // 目录名自带相同集数时只保留一次，完整路径仍可悬停查看。
        const count = g.rows.length;
        const label = g.label.replace(/[（(]\s*(\d+)\s*集\s*[）)]\s*$/, (text, n) => Number(n) === count ? '' : text);
        const name = label.trim() || g.label;
        const split = name.length > 14 ? name.lastIndexOf(' / ') : -1;
        // 长路径优先显示末级目录，父目录仍可区分相同季号的不同版本。
        const parts = split > 0 ? [
          el('span', { class: 'dir-leaf' }, name.slice(split + 3)),
          el('span', { class: 'dir-parent' }, name.slice(0, split))
        ] : name;
        picker.append(el('option', { title: g.path || '根目录', 'aria-label': name + '，' + count + ' 集' },
          el('span', { class: 'dir-name' }, parts),
          el('span', { class: 'dir-count' }, count + ' 集')));
      }
      function showGroup() {
        const group = groups[picker.selectedIndex];
        picker.title = group.path || '根目录';
        showRows(group.rows);
      }
      showCurrentDirectory = () => {
        picker.selectedIndex = groups.findIndex(g => g.rows.some(row => row.index === S.epIndex));
        showGroup();
      };
      picker.addEventListener('change', showGroup);
      body.append(picker);
      showCurrentDirectory();
    } else {
      showRows(line.eps.map((ep, index) => ({ index, label: ep.name })));
    }
    if (line.eps.length > 1 || line.eps[0]?.name.length > 12) body.append(tools);
    body.append(grid);
    centerCurrent();
  }

  /** 播放器内收藏切换（只更新按钮，不重建面板，保留选区滚动位置） */
  function toggleSideFav() {
    const added = store.toggleFavorite({
      sourceId: work.sourceId,
      vodId: S.vodId,
      vodName: (S.vod && S.vod.vod_name) || '',
      vodPic: (S.vod && S.vod.vod_pic) || '',
      siteKey: S.siteKey, siteName: S.siteName
    });
    if (added === null) return;
    store.broadcast('fav-updated', {});
    refreshSideFavorite(S, work);
    toast(added ? '已加入收藏' : '已取消收藏', 'ok', 1400);
  }

  function locateCurrentEp() {
    clearQuery?.();
    if (showCurrentDirectory && !$('#sideBody .ep-chip[data-current]')) showCurrentDirectory();
    const cur = $('#sideBody .ep-chip[data-current]');
    if (cur) {
      cur.scrollIntoView({ block: 'center' });
      cur.classList.remove('flash');
      void cur.offsetWidth;
      cur.classList.add('flash');
    }
  }

  return renderSidePanel;
}

// ===================== 线路优选（按已登录网盘） =====================
// 线路名 → 网盘 provider 键（与设置中心 /api/status 的 providers 对齐）
const LINE_PAN_MAP = [
  [/阿里|aliyundrive|alipan|^ali\b/i, 'ali'],
  [/夸克|quark/i, 'quark'],
  [/UC|uc网盘/i, 'uc'],
  [/115/i, 'pan115'],
  [/百度|baidu/i, 'baidu'],
  [/天翼|189/i, 'pan189'],
  [/移动|139/i, 'new139'],
  [/123/i, 'pan123'],
  [/迅雷|thunder/i, 'thunder'],
  [/光鸭|guangya/i, 'guangya'],
];
let lastStatus = null;
let statusPromise = null;

function panLoginSet() {
  if (lastStatus && Date.now() - lastStatus.at < 600000) return Promise.resolve(lastStatus.set);
  if (!statusPromise) {
    statusPromise = safeFetchJson('/website/api/status', null, 8000).then(result => {
      const set = new Set(Object.entries(result?.data?.providers || {}).filter(([, v]) => v?.login).map(([k]) => k));
      lastStatus = { at: Date.now(), set };
      return set;
    }).catch(() => new Set()).finally(() => { statusPromise = null; });
  }
  return statusPromise;
}

// 已知网盘站点把账号状态与详情重叠请求。普通站点待确认存在多条网盘线路时再请求。
export function warmPanLogin(payload) {
  const label = [payload.siteKey, payload.siteName, payload.detailUrl?.split('?')[0], payload.resume?.lineName].join(' ');
  if (/^(?:ps|psr):/.test(String(payload.vodId || '')) ||
      /玩偶|muou|push|盘搜|网盘|云盘|pansearch|panresource|pansoo|ypanso|jpan/i.test(label) ||
      LINE_PAN_MAP.some(([re]) => re.test(label))) {
    panLoginSet();
  }
}
/**
 * 已登录网盘线路排前、未登录网盘线路殿后，其余居中；组内保持原顺序。
 * 站点线路第 0 条常是未登录的网盘（如 115），点开即失败——优选后
 * 默认线路就是已登录网盘（如夸克/百度），符合"哪个网盘的资源用哪个网盘的 cookie"。
 */
export async function preferLinesByLogin(lines) {
  if (!lines || lines.length <= 1) return lines;
  const providers = lines.map(line => LINE_PAN_MAP.find(([re]) => re.test(line.name || ''))?.[1]);
  // 同一网盘的原画、极速等线路优先级相同，无须等账号状态返回。
  if (new Set(providers).size === 1) return lines;
  // 状态服务异常时仍可按原顺序起播，后台完成的查询留给下次重排。
  let timer;
  const loggedIn = await Promise.race([
    panLoginSet(),
    new Promise(resolve => { timer = setTimeout(() => resolve(new Set()), 1500); })
  ]).finally(() => clearTimeout(timer));
  if (!loggedIn.size) return lines;
  const rank = (line) => {
    for (const [re, prov] of LINE_PAN_MAP) {
      if (re.test(line.name || '')) return loggedIn.has(prov) ? 0 : 2;
    }
    return 1;   // 非网盘线路（抖音专线等）
  };
  return lines
    .map((l, i) => ({ l, i, r: rank(l) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.l);
}
