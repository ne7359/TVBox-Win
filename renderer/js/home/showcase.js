import { el, fmtTime, attachImgFade } from '../ui.js';
import { I } from '../icons.js';
import { posterUrl, searchTitle } from '../spider.js';

const arrow = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>';
const num = i => String(i).padStart(2, '0');
const icon = svg => el('span', { class: 'feature-icon', 'aria-hidden': 'true', html: svg });
// 仅裁剪焦点位文案，保留原始条目供详情与播放使用。
export const clean = value => String(value ?? '').slice(0, 2000).replace(/<[^<>]*>|&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
function cover(url) {
  const img = el('img', { alt: '', decoding: 'async' });
  attachImgFade(img);
  img.src = posterUrl(url);
  return img;
}

// 焦点位只使用本页已有的影片与图片。切换排版不请求站点，也不改变海报墙顺序。
export function createShowcase(host, actions) {
  let items = [], index = 0, source = '', site = null;
  let unavailable = new Set();
  const itemAt = offset => items[(index + offset + items.length) % items.length];
  const draw = () => {
    const focus = host.contains(document.activeElement) ? document.activeElement.dataset.feature : '';
    host.replaceChildren();
    if (!items.length || !site || !document.body.classList.contains('has-feature')) return;
    const item = items[index];
    const n = items.length;
    const name = clean(item.vod_name);
    const move = i => { index = (i + n) % n; draw(); };
    const poster = cover(item.vod_pic);
    poster.addEventListener('error', () => {
      if (!host.contains(poster)) return;
      unavailable.add(item.vod_pic);
      items = items.filter(x => !unavailable.has(x.vod_pic));
      if (index >= items.length) index = 0;
      draw();
    }, { once: true });
    const findOnly = !!searchTitle(item);
    const main = el('button', { class: 'focus-cover', title: (findOnly ? '搜索 ' : '播放 ') + name, 'data-feature': 'main', onclick: () => actions.play(item, site, source) }, poster);
    const deck = el('div', { class: 'focus-deck' }, main);
    const cinema = document.body.dataset.skin === 'cinema';
    if (cinema) {
      const backdrop = cover(item.vod_pic);
      backdrop.className = 'focus-backdrop';
      host.append(backdrop);
      for (const d of n >= 3 ? [-1, 1] : n === 2 ? [1] : []) {
        const f = itemAt(d);
        deck.append(el('button', { class: 'focus-cover wing ' + (d === 1 ? 'right' : 'left'),
          'data-feature': 'wing' + d, title: '查看 ' + f.vod_name, onclick: () => move(index + d) }, cover(f.vod_pic)));
      }
    }
    const meta = [item.vod_year, item.vod_area, item.type_name, item.vod_remarks].map(clean).filter(Boolean);
    const note = clean(item.vod_blurb || item.vod_content || item.vod_actor || item.vod_director);
    const info = el('div', { class: 'focus-info', 'aria-live': 'polite' },
      el('div', { class: 'focus-label' }, el('span', {}, '本期精选'), el('b', {}, num(index + 1) + ' / ' + num(n))),
      el('h1', { title: name }, name),
      el('div', { class: 'focus-meta ellipsis' }, [...new Set(meta)].join('  ·  ') || (site.name || site.key)),
      note && note !== name ? el('p', { class: 'focus-note' }, note) : null,
      el('div', { class: 'focus-actions' },
        el('button', { class: 'btn primary', 'data-feature': 'play', onclick: () => actions.play(item, site, source) },
          icon(findOnly ? I.search : I.play), findOnly ? '全网搜索' : '立即播放'),
        !findOnly && el('button', { class: 'btn find-more', 'data-feature': 'search', onclick: () => actions.find(name) }, icon(I.search), '搜同名')));
    host.append(info, deck);
    if (n > 1 && cinema) {
      const pages = el('div', { class: 'focus-pages' });
      for (let i = 0; i < n; i++) pages.append(el('button', {
        class: 'page-tick', title: items[i].vod_name, 'data-feature': 'page' + i,
        'aria-pressed': String(i === index), onclick: () => move(i)
      }));
      for (const d of [-1, 1]) pages.append(el('button', {
        class: 'focus-arrow', title: d < 0 ? '上一部' : '下一部', 'data-feature': 'step' + d, onclick: () => move(index + d)
      }, icon(arrow)));
      host.append(pages);
    } else if (!cinema && n > 1) {
      const list = el('div', { class: 'focus-index' });
      items.forEach((x, i) => list.append(el('button', {
        'data-feature': 'title' + i, 'aria-pressed': String(i === index), onclick: () => move(i)
      }, el('b', {}, num(i + 1)), el('span', { class: 'ellipsis' }, x.vod_name), icon(I.play))));
      host.append(list);
    }
    if (focus) host.querySelector('[data-feature="' + focus + '"]')?.focus({ preventScroll: true });
  };
  return {
    draw,
    clear() { items = []; site = null; index = 0; host.replaceChildren(); },
    load(list, current, src) {
      index = 0; site = current; source = src; unavailable = new Set();
      const seen = new Set();
      items = [];
      for (const x of list) {
        if (!x?.vod_pic || !x.vod_name || x.vod_id == null || seen.has(x.vod_pic)) continue;
        items.push(x);
        seen.add(x.vod_pic);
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
    const caption = [time, h.epName || h.siteName].filter(Boolean).join(' · ');
    const thumb = el('span', { class: 'shelf-thumb' }, h.vodPic ? cover(h.vodPic) : icon(I.filmFrame));
    const button = el('button', { class: 'shelf-record', onclick: () => open(h), title: [title, caption].join(' ') },
      thumb, el('span', { class: 'shelf-caption' }, el('strong', { class: 'ellipsis' }, title), el('small', { class: 'ellipsis' }, caption)), icon(I.play));
    if (h.duration > 0 && h.currentTime > 0) button.style.setProperty('--watched', Math.min(100, h.currentTime / h.duration * 100) + '%');
    strip.append(button);
  }
  host.append(tabs, strip);
}
