import { $, el, toast, attachImgFade } from '../ui.js';
import { safeFetchJson, decodePanShare } from '../spider.js';
import * as store from '../store.js';

export function initPlaylist({ S, work, currentLine, currentEp, selectEp, switchLine }) {
  // ===================== 侧栏 =====================
  $('#btnPanel').addEventListener('click', () => $('#sidePanel').classList.toggle('away'));
  $('#btnLocate').addEventListener('click', locateCurrentEp);

  function renderSidePanel() {
    const body = $('#sideBody');
    body.innerHTML = '';
    const line = currentLine();
    const vod = S.vod || {};
    $('#sideTitle').textContent = line ? `选集 · 共 ${line.eps.length} 集` : '选集';

    // ---- 影片信息：海报 / 片名 / 来源 / 收藏 ----
    const siteLabel = S.siteName || S.siteKey || '';
    const favActive = store.isFavorite(S.siteKey, S.vodId, work.sourceId);
    const meta = el('div', { class: 'side-meta' },
      el('div', { class: 'sm-poster' }, (() => {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = vod.vod_pic || '';
        img.alt = vod.vod_name || '';
        attachImgFade(img);
        return img;
      })()),
      el('div', { class: 'sm-info' },
        el('div', { class: 'sm-name', title: vod.vod_name || '' }, vod.vod_name || '未知影片'),
        el('div', { class: 'sm-src' },
          el('span', { class: 'badge acc', title: '资源来源：' + siteLabel }, '来源 · ' + siteLabel),
          el('button', {
            class: `sm-fav ${favActive ? 'active' : ''}`,
            title: favActive ? '取消收藏' : '加入收藏',
            onclick: toggleSideFav
          }, favActive ? '★' : '☆')
        )
      )
    );
    body.append(meta);

    // ---- 简介（点击展开/收起）----
    if (vod.vod_content) {
      body.append(el('div', {
        class: 'sm-desc', title: '点击展开 / 收起',
        onclick: (e) => e.currentTarget.classList.toggle('expanded')
      }, String(vod.vod_content).replace(/<[^>]+>/g, '').trim()));
    }

    // ---- 网盘分享链接（复制按钮在标题行右侧，链接独占一行避免挤压）----
    const ep = currentEp();
    if (ep) {
      const share = decodePanShare(ep.id);
      if (share) {
        body.append(el('div', { class: 'cm-note', style: { background: 'var(--bg-2)', borderRadius: '8px', padding: '10px', marginBottom: '10px' } },
          el('div', { class: 'row', style: { marginBottom: '6px' } },
            el('span', { style: { fontWeight: '600' } }, `${share.provider.toUpperCase()} 网盘分享`),
            el('span', { style: { flex: '1' } }),
            el('button', { class: 'btn sm', onclick: () => {
              navigator.clipboard.writeText(share.url).then(() => toast('链接已复制', 'ok')).catch(() => {});
            } }, '复制')),
          el('a', { href: share.url, target: '_blank', style: { fontSize: '12px', wordBreak: 'break-all' } }, share.url)));
      }
    }

    // ---- 线路 ----
    if (S.lines.length > 1) {
      const chips = el('div', { class: 'line-chips' });
      S.lines.forEach((l, li) => {
        chips.append(el('button', {
          class: `chip ${li === S.lineIndex ? 'active' : ''}`,
          title: `切换到线路：${l.name}`,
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
    const isLong = line.eps.some(e2 => e2.name.length > 12);
    const grid = el('div', { class: `ep-list ${isLong ? 'single' : ''}` });
    line.eps.forEach((e2, ei) => {
      const chip = el('button', {
        class: `ep-chip ${ei === S.epIndex ? 'playing' : ''}`,
        title: e2.name,           // 悬停显示完整集名
        onclick: () => selectEp(S.lineIndex, ei, 0)
      }, e2.name);
      if (ei === S.epIndex) chip.dataset.current = '1';
      grid.append(chip);
    });
    body.append(grid);
  }

  /** 播放器内收藏切换（只更新星星，不重建面板，保留选区滚动位置） */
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
    const btn = $('#sideBody .sm-fav');
    if (btn) {
      btn.classList.toggle('active', added);
      btn.textContent = added ? '★' : '☆';
      btn.title = added ? '取消收藏' : '加入收藏';
    }
    toast(added ? '已加入收藏' : '已取消收藏', 'ok', 1400);
  }

  function locateCurrentEp() {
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
  if (String(payload.vodId || '').startsWith('ps:') || /玩偶|muou|push|盘搜|网盘|云盘|pansearch|pansoo|ypanso|jpan/i.test(label) || LINE_PAN_MAP.some(([re]) => re.test(label))) {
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
