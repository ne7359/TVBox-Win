/**
 * TVBox Win — DOM / UI 工具
 */
import { logEvent } from './logger.js';
import { posterSource, posterUrl } from './spider.js';

export function $(sel, root = document) { return root.querySelector(sel); }
export function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

// ---------- Toast ----------
let toastHost = null;
export function toast(msg, type = '', ms = 2600) {
  const level = type === 'err' ? 'error' : type === 'warn' ? 'warn' : 'info';
  logEvent(level, 'UI', msg);
  // 常规成功/进度信息只写日志；界面只展示需要用户处理的异常与警告。
  if (type !== 'err' && type !== 'warn') return;
  if (!toastHost) {
    toastHost = document.createElement('div');
    toastHost.id = 'toastHost';
    toastHost.setAttribute('role', 'status');
    toastHost.setAttribute('aria-live', 'polite');
    // 页面可用 <body data-toast-host="#stage"> 把 toast 挂进指定容器
    // （播放器：提示对视频舞台水平居中，而非整个窗口——侧栏打开时窗口
    // 中心会偏到画面外）
    let mount = document.body;
    try { mount = document.querySelector(document.body.dataset.toastHost || '') || document.body; } catch (e) {}
    mount.appendChild(toastHost);
  }
  const t = el('div', { class: `toast ${type}` }, msg);
  t.title = '点击关闭';
  t.addEventListener('click', () => { t.classList.add('out'); setTimeout(() => t.remove(), 260); });
  toastHost.appendChild(t);
  setTimeout(() => {
    if (!t.isConnected) return;
    t.classList.add('out');
    setTimeout(() => t.remove(), 300);
  }, ms);
}

// ---------- 模态 ----------
export function openModal(host) { host.classList.add('open'); }
export function closeModal(host) { host.classList.remove('open'); }

export function bindOverlayClose(overlay, onClose) {
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) { closeModal(overlay); onClose?.(); }
  });
}

// ---------- 骨架 ----------
export function skeletonGrid(n = 18) {
  const wrap = el('div', { class: 'grid' });
  for (let i = 0; i < n; i++) {
    wrap.append(el('div', { class: 'vcard' },
      el('div', { class: 'skeleton', style: { aspectRatio: '2/3' } }),
      el('div', { class: 'skeleton', style: { height: '13px', marginTop: '9px', width: '78%' } }),
      el('div', { class: 'skeleton', style: { height: '11px', marginTop: '6px', width: '52%' } })
    ));
  }
  return wrap;
}

// ---------- 时间 ----------
export function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

export function fmtWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = Date.now();
  const diff = now - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------- 封面 ----------
// 小缩略图只留透明底图标，海报墙的占位标题和配色由主题样式控制。
const PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 72"><g stroke="#858b97" stroke-width="1.7" fill="none"><rect x="14" y="27" width="20" height="18" rx="2"/><path d="M18 27v18M30 27v18M18 33h12M18 39h12"/></g></svg>'
);

// 每张卡片对应一个图片节点。聚合搜索可继续补充同组候选，不打断正在加载的图片。
const posters = new WeakMap();
export function loadPoster(img, raw, title = '', onExhausted) {
  const previous = posters.get(img);
  if (previous) {
    previous.add(raw);
    return img;
  }
  const sources = [];
  let attempts = 0, current = '', loaded = '', timer;
  const fallback = () => {
    current = '';
    img.onload = img.onerror = null;
    img.dataset.fallbackApplied = '1';
    img.src = PLACEHOLDER;
    img.classList.add('loaded');
    onExhausted?.();
  };
  function start(url) {
    clearTimeout(timer);
    timer = null;
    current = url;
    attempts++;
    delete img.dataset.fallbackApplied;
    img.classList.remove('loaded');
    img.onload = () => {
      loaded = current;
      img.onload = img.onerror = null;
      img.classList.add('loaded');
    };
    img.onerror = () => {
      img.onload = img.onerror = null;
      // 优先换一个来源，只有一个地址时延迟重试一次。签名 URL 不追加参数。
      const next = sources[sources.indexOf(current) + 1];
      if (next && attempts < 3) start(next);
      else if (attempts === 1 && !current.startsWith('data:')) {
        timer = setTimeout(() => {
          if (img.isConnected) start(current);
        }, 650);
      } else fallback();
    };
    img.src = posterUrl(url);
  }
  function add(input) {
    if (loaded || attempts >= 3) return;
    const before = sources.length;
    for (const value of Array.isArray(input) ? input : [input]) {
      const url = posterSource(value);
      if (url && !sources.includes(url)) sources.push(url);
      if (sources.length >= 3) break;
    }
    if (!sources.length) return fallback();
    if (sources.length > before && (!current || timer)) start(sources[before]);
  }
  posters.set(img, { add, get loaded() { return loaded; } });
  img.alt = title;
  add(raw);
  return img;
}

export function loadedPoster(img) { return posters.get(img)?.loaded || ''; }

// ---------- 防抖 / 节流 ----------
export function debounce(fn, ms) {
  let t = null;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// ---------- djb2 hash（字幕记忆 key 等） ----------
export function djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h;
}
