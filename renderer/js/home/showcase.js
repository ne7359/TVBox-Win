import { el, fmtTime, loadPoster } from '../ui.js';
import { I } from '../icons.js';
import { episodeLabel } from '../episode-label.js';
import { posterSource, searchTitle } from '../spider.js';

const arrow = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>';
const num = i => String(i).padStart(2, '0');
const icon = svg => el('span', { class: 'feature-icon', 'aria-hidden': 'true', html: svg });
// 仅裁剪焦点位文案，保留原始条目供详情与播放使用。
export const clean = value => String(value ?? '').slice(0, 2000).replace(/<[^<>]*>|&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
function cover(url, onExhausted) {
  return loadPoster(el('img', { decoding: 'async' }), url, '', onExhausted);
}

// 焦点位只使用本页已有的影片与图片。切换排版不请求站点，也不改变海报墙顺序。
export function createShowcase(host, actions) {
  let items = [], index = 0, source = '', site = null;
  // 轮播只替换当前主图，同页的片单缩略图复用已加载的节点。
  const previews = new Map();
  let timer, visible = false, rotating = false, inactive = false;
  const canRotate = () => rotating && items.length > 1 && visible && !inactive && !document.hidden &&
    host.childElementCount && !host.matches(':hover') && !host.querySelector(':focus-visible');

  // 每次换片、恢复可见或结束交互后，完整停留六秒。全程只保留一个计时器。
  function schedule() {
    clearTimeout(timer);
    const active = canRotate();
    host.setAttribute('aria-live', active ? 'off' : 'polite');
    if (!active) return;
    timer = setTimeout(() => {
      if (!canRotate()) return;
      if (document.querySelector('.overlay.open, dialog[open]')) return schedule();
      index = (index + 1) % items.length;
      draw();
    }, 6000);
  }
  function updateRotationButton() {
    const button = host.querySelector('[data-feature=rotation]');
    if (!button) return;
    button.title = rotating ? '暂停自动轮播' : '开启自动轮播';
    button.setAttribute('aria-label', button.title);
    button.replaceChildren(icon(rotating ? I.pause : I.play));
  }
  new IntersectionObserver(entries => {
    visible = entries.at(-1).intersectionRatio >= .3;
    schedule();
  }, { threshold: .3 }).observe(host);
  document.addEventListener('visibilitychange', schedule);
  window.addEventListener('blur', () => { inactive = true; schedule(); });
  window.addEventListener('focus', () => { inactive = false; schedule(); });
  host.addEventListener('pointerenter', () => clearTimeout(timer));
  host.addEventListener('pointerleave', schedule);
  host.addEventListener('focusin', schedule);
  host.addEventListener('focusout', () => queueMicrotask(schedule));

  const refreshFavorite = () => {
    const btn = host.querySelector('.focus-fav');
    if (!btn) return;
    const saved = actions.isFavorite(items[index], site, source);
    btn.setAttribute('aria-pressed', String(saved));
    btn.title = saved ? '取消收藏' : '加入收藏';
    btn.setAttribute('aria-label', btn.title);
  };
  host.addEventListener('keydown', e => {
    if (items.length < 2 || e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    index = (index + (e.key === 'ArrowLeft' ? -1 : 1) + items.length) % items.length;
    draw();
  });
  const draw = () => {
    const focus = host.contains(document.activeElement) ? document.activeElement.dataset.feature : '';
    clearTimeout(timer);
    host.replaceChildren();
    if (!items.length || !site || !document.body.classList.contains('has-feature')) return;
    const item = items[index];
    const n = items.length;
    const name = clean(item.vod_name);
    const move = i => { index = (i + n) % n; draw(); };
    const poster = cover(item.vod_pic, () => {
      if (!host.contains(poster)) return;
      previews.delete(item.vod_pic);
      items.splice(index, 1);
      if (index >= items.length) index = 0;
      draw();
    });
    const findOnly = !!searchTitle(item);
    const main = el('button', { class: 'focus-cover', title: (findOnly ? '搜索 ' : '播放 ') + name, 'data-feature': 'main', onclick: () => actions.play(item, site, source) }, poster);
    const deck = el('div', { class: 'focus-deck' }, main);
    const skin = document.body.dataset.skin;
    if (skin !== 'journal') {
      // 使用本站真实封面。横图铺开，竖图保留原比例并用同一张图填充背景。
      deck.classList.add('framed');
      poster.addEventListener('load', () => {
        if (!host.contains(poster) || poster.dataset.fallbackApplied) return;
        if (poster.naturalWidth >= 480 && poster.naturalWidth > poster.naturalHeight) {
          deck.classList.remove('framed');
          return;
        }
        main.style.setProperty('--cover-ratio', poster.naturalWidth + ' / ' + poster.naturalHeight);
        const blur = poster.cloneNode();
        blur.className = 'focus-backdrop';
        blur.setAttribute('aria-hidden', 'true');
        host.prepend(blur);
      }, { once: true });
    }
    const remark = clean(item.vod_remarks);
    const rating = /^★\s*\d+(?:\.\d+)?$/.test(remark);
    const meta = [item.vod_year, item.vod_area, item.type_name, rating ? '' : remark].map(clean).filter(Boolean);
    const note = clean(item.vod_blurb || item.vod_content || item.vod_actor || item.vod_director);
    const info = el('div', { class: 'focus-info' },
      el('h1', { title: name }, name),
      el('div', { class: 'focus-meta ellipsis' },
        rating && el('span', { class: 'focus-rating' }, remark),
        [...new Set(meta)].join('  ·  ') || (site.name || site.key)),
      note && note !== name ? el('p', { class: 'focus-note' }, note) : null,
      el('div', { class: 'focus-actions' },
        el('button', { class: 'btn primary', 'data-feature': 'play', onclick: () => actions.play(item, site, source) },
          icon(findOnly ? I.search : I.play), findOnly ? '全网搜索' : '立即播放'),
        !findOnly && el('button', { class: 'btn find-more', 'data-feature': 'search', onclick: () => actions.find(name) }, icon(I.search), '搜同名'),
        !findOnly && actions.toggleFavorite && el('button', {
          class: 'btn focus-fav', 'data-feature': 'favorite',
          onclick: () => {
            actions.toggleFavorite(item, site, source);
            refreshFavorite();
          }
        }, icon(I.star))));
    host.append(info, deck);
    refreshFavorite();
    if (n > 1) {
      const pages = el('div', { class: 'focus-pages' },
        el('span', { class: 'focus-position' }, num(index + 1) + ' / ' + num(n)));
      for (let i = 0; i < n; i++) pages.append(el('button', {
        class: 'page-tick', title: items[i].vod_name, 'data-feature': 'page' + i,
        'aria-pressed': String(i === index), onclick: () => move(i)
      }));
      pages.append(el('button', { class:'focus-rotation', 'data-feature':'rotation' }));
      for (const d of [-1, 1]) pages.append(el('button', {
        class: 'focus-arrow', title: d < 0 ? '上一部' : '下一部', 'data-feature': 'step' + d, onclick: () => move(index + d)
      }, icon(arrow)));
      info.append(pages);
      updateRotationButton();
      const list = el('div', { class: 'focus-index', role:'group', 'aria-label':'推荐片单' });
      items.forEach((x, i) => {
        const title = clean(x.vod_name);
        if (skin !== 'journal' && !previews.has(x.vod_pic)) previews.set(x.vod_pic, cover(x.vod_pic));
        const extra = clean(x.vod_remarks || x.type_name || x.vod_year);
        list.append(el('button', {
          title, 'data-feature': 'title' + i, 'aria-pressed': String(i === index),
          onclick: () => i === index ? actions.play(item, site, source) : move(i)
        }, el('b', {}, num(i + 1)),
        skin !== 'journal' && el('span', { class:'index-art' }, previews.get(x.vod_pic)),
        el('span', { class: 'ellipsis' }, title),
        i === index ? icon(findOnly ? I.search : I.play) : extra && el('small', { class: 'ellipsis' }, extra)));
      });
      host.append(list);
    }
    if (focus) {
      const target = host.querySelector('[data-feature="' + focus + '"]') || info.querySelector('.primary');
      target.focus({ preventScroll: true });
    }
    schedule();
  };
  return {
    draw, refreshFavorite,
    setRotation(enabled) {
      if (rotating === enabled) return;
      rotating = enabled;
      updateRotationButton();
      schedule();
    },
    clear() { clearTimeout(timer); previews.clear(); items = []; site = null; index = 0; host.replaceChildren(); },
    load(list, current, src) {
      index = 0; site = current; source = src; previews.clear();
      const seen = new Set();
      items = [];
      for (const x of list) {
        const pic = posterSource(x, site);
        if (!pic || !x.vod_name || x.vod_id == null || seen.has(pic)) continue;
        items.push({ ...x, vod_pic: pic });
        seen.add(pic);
        if (items.length === 5) break;
      }
      draw();
    }
  };
}

// 将三个最近列表放进同一行页签，在窄窗口中也保留完整入口。
export function drawShelf(host, groups, viewAll) {
  const visible = groups.filter(([, items]) => items.length);
  if (!visible.length) return;
  const selected = visible.find(([name]) => name === host.dataset.section) || visible[0];
  const [name, items, open] = selected;
  const tabs = el('div', { class: 'shelf-tabs' });
  visible.forEach(([label]) => tabs.append(el('button', {
    'aria-pressed': String(name === label),
    onclick: () => {
      host.dataset.section = label;
      host.replaceChildren();
      drawShelf(host, groups, viewAll);
      host.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    }
  }, label)));
  tabs.append(el('button', { class: 'all-link', onclick: () => viewAll(name === '最近收藏' ? 'fav' : 'history') }, '查看全部', icon(arrow)));
  const strip = el('div', { class: 'shelf-strip' });
  for (const h of items.slice(0, 5)) {
    const title = String(h.vodName || h.vodId);
    const time = h.currentTime ? fmtTime(h.currentTime) : '';
    const ep = episodeLabel(h.epName);
    const caption = [ep.episode || h.epName || h.siteName, time].filter(Boolean).join(' · ');
    const thumb = el('span', { class: 'shelf-thumb' }, h.vodPic ? cover(h.vodPic) : icon(I.filmFrame), icon(I.play));
    const button = el('button', { class: 'shelf-record', onclick: () => open(h), title: [title, h.epName || h.siteName, time].filter(Boolean).join(' ') },
      thumb, el('span', { class: 'shelf-caption' }, el('strong', { class: 'ellipsis' }, title), el('small', { class: 'ellipsis' }, caption)));
    if (h.duration > 0 && h.currentTime > 0) button.style.setProperty('--watched', Math.min(100, h.currentTime / h.duration * 100) + '%');
    strip.append(button);
  }
  host.append(tabs, strip);
}
