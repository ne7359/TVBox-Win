import { el, loadPoster } from '../ui.js';
import { posterSource, searchTitle } from '../spider.js';
import { I } from '../icons.js';

export function initCards({ openPlayerForVod, performSearch }) {
  // ===================== 卡片 =====================
  // 事件委托：卡片交互统一挂 grid 容器（千卡场景监听器从 ~6000 个降为每 grid 6 个），
  // card→数据 的映射走 WeakMap（卡片被 innerHTML 清空后自动可回收）
  const cardData = new WeakMap();   // card element -> { item, site, open? }
  function bindGridDelegation(grid) {
    if (grid.__delegated) return;
    grid.__delegated = true;
    grid.addEventListener('keydown', e => {
      if (!e.target.matches('.vcard')) return;
      const cards = [...grid.querySelectorAll('.vcard')];
      const cols = Math.max(1, cards.filter(c => c.offsetTop === cards[0].offsetTop).length);
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
      if (delta) { e.preventDefault(); cards[cards.indexOf(e.target) + delta]?.focus(); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.target.click(); }
    });
    const pressTimers = new Map();   // pointerId -> { card, timer, pressed }
    let lastPress = null;            // { card, pressed }：长按触发后吞掉随后的 click

    grid.addEventListener('click', (e) => {
      const card = e.target.closest('.vcard');
      if (!card) return;
      const rec = cardData.get(card);
      if (!rec) return;
      if (lastPress && lastPress.card === card && lastPress.pressed) {
        lastPress.pressed = false;
        return;   // 长按已消费这次按压
      }
      if (rec.open) rec.open(); else openPlayerForVod(rec.item, rec.site);
    });
    grid.addEventListener('contextmenu', (e) => {
      const card = e.target.closest('.vcard');
      if (!card) return;
      const rec = cardData.get(card);
      if (!rec) return;
      e.preventDefault();
      performSearch(rec.item.vod_name);
    });
    grid.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;   // 仅左键长按；右键由 contextmenu 处理
      const card = e.target.closest('.vcard');
      if (!card) return;
      const rec = cardData.get(card);
      if (!rec) return;
      const entry = { card, pressed: false, timer: 0 };
      entry.timer = setTimeout(() => {
        entry.pressed = true;
        lastPress = { card, pressed: true };
        if (navigator.vibrate) navigator.vibrate(45);
        performSearch(rec.item.vod_name);
      }, 520);
      pressTimers.set(e.pointerId, entry);
    });
    const cancel = (e) => {
      const entry = pressTimers.get(e.pointerId);
      if (entry) { clearTimeout(entry.timer); pressTimers.delete(e.pointerId); }
    };
    grid.addEventListener('pointermove', cancel);
    grid.addEventListener('pointerup', cancel);
    grid.addEventListener('pointerleave', cancel);
    grid.addEventListener('pointercancel', cancel);
  }

  function createVideoCard(item, opts = {}) {
    const name = item.vod_name || '未知';
    const remarks = String(item.vod_remarks || '');
    const findOnly = !!searchTitle(item);
    const card = el('div', {
      class: 'vcard', tabindex: 0, role: 'button',
      'aria-label': [findOnly ? '搜索 ' + name : name, remarks, opts.siteLabel].filter(Boolean).join('，'),
      title: name + '\n右键或长按可全网搜索'
    });
    const poster = el('div', { class: 'poster' });
    const img = document.createElement('img');
    img.loading = 'lazy';
    loadPoster(img, opts.posters || posterSource(item, opts.site), name);
    poster.append(img, el('span', { class: 'poster-missing', 'aria-hidden': 'true', html: I.filmFrame },
      el('span', {}, name)));
    if (remarks) {
      // 紧凑列表把集数、评分放在行尾，不遮挡缩小后的封面。
      card.dataset.remarks = remarks;
      poster.append(el('span', { class: 'remarks' }, remarks));
    }
    if (opts.siteLabel) poster.append(el('span', { class: 'site-tag' }, opts.siteLabel));
    if (!opts.editing) poster.append(el('span', {
      class: 'poster-action' + (findOnly ? ' search' : ''), html: findOnly ? I.search : I.play, 'aria-hidden': 'true'
    }));
    card.append(poster);
    card.append(el('div', { class: 'vname' }, name));
    const sub = item.vod_actor || [item.vod_year, item.type_name, item.vod_area].filter(Boolean).join(' · ');
    card.append(el('div', { class: 'vsub' + (!sub && remarks ? ' repeat-remark' : '') }, sub || remarks));
    if (opts.siteLabel) card.append(el('span', { class: 'source-label ellipsis' }, opts.siteLabel));
    cardData.set(card, { item, site: opts.site || null });
    return card;
  }

  function renderVideoCards(list, host, replace) {
    if (replace) host.innerHTML = '';
    let grid = host.querySelector(':scope > .grid');
    if (!grid) {
      grid = el('div', { class: 'grid' });
      bindGridDelegation(grid);
      host.append(grid);
    }
    const frag = document.createDocumentFragment();
    for (const item of list) {
      if (!item || !item.vod_name) continue;
      frag.append(createVideoCard(item));
    }
    grid.append(frag);
  }

  return { renderVideoCards, createVideoCard, bindGridDelegation, cardData };
}
