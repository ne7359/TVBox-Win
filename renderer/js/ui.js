/**
 * TVBox Win — DOM / UI 工具
 */
import { logEvent } from './logger.js';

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

// ---------- 图片（加载淡入 + 失败占位） ----------
// 中性灰占位（暗色/浅色主题下都读作"空位"而非"黑洞/白洞"）
const PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="100%" height="100%" fill="#e5e5ea"/><g stroke="#b8b8bf" stroke-width="6" fill="none" opacity="0.9"><rect x="105" y="165" width="90" height="120" rx="8"/><path d="M120 165v120M180 165v120M105 185h90M105 265h90"/></g></svg>`
);

export function attachImgFade(img) {
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => {
    if (img.dataset.fallbackApplied) return;
    img.dataset.fallbackApplied = '1';
    img.src = PLACEHOLDER;
    img.classList.add('loaded');
  }, { once: true });
  if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
  return img;
}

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
