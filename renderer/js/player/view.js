import { $, el } from '../ui.js';

export const ASPECT_MODES = Object.freeze([
  { id: 'auto', label: '原始比例', detail: '完整显示' },
  { id: '16:9', label: '16:9', detail: '拉伸至宽屏' },
  { id: '4:3', label: '4:3', detail: '拉伸至经典比例' },
  { id: 'cover', label: '铺满裁切', detail: '填满舞台并裁掉边缘' }
]);

export const FLIP_MODES = Object.freeze([
  { id: 'normal', label: '正常' },
  { id: 'horizontal', label: '水平翻转' },
  { id: 'vertical', label: '垂直翻转' }
]);

const DEFAULT_VIEW = Object.freeze({ aspect: 'auto', flip: 'normal' });

export function normalizeView(value) {
  return {
    aspect: ASPECT_MODES.some(item => item.id === value?.aspect) ? value.aspect : DEFAULT_VIEW.aspect,
    flip: FLIP_MODES.some(item => item.id === value?.flip) ? value.flip : DEFAULT_VIEW.flip
  };
}

export function frameSize(stageWidth, stageHeight, aspect = 'auto') {
  const width = Math.max(0, Number(stageWidth) || 0);
  const height = Math.max(0, Number(stageHeight) || 0);
  const mode = normalizeView({ aspect }).aspect;
  if (!width || !height) return { width: 0, height: 0, fit: mode === 'cover' ? 'cover' : 'contain' };
  if (mode === '16:9' || mode === '4:3') {
    const ratio = mode === '16:9' ? 16 / 9 : 4 / 3;
    if (width / height > ratio) {
      return { width: Number((height * ratio).toFixed(2)), height, fit: 'stretch' };
    }
    return { width, height: Number((width / ratio).toFixed(2)), fit: 'stretch' };
  }
  return { width, height, fit: mode === 'cover' ? 'cover' : 'contain' };
}

export function viewSummary(value) {
  const state = normalizeView(value);
  const aspect = ASPECT_MODES.find(item => item.id === state.aspect)?.label || '原始比例';
  const flip = FLIP_MODES.find(item => item.id === state.flip)?.label || '正常';
  return { aspect, flip, text: flip === '正常' ? aspect : `${aspect} · ${flip}` };
}

export function initViewMenu({ stage, frame, load, save, toggleMenu, closeMenus, showOsd, onChange, onRotate, onReset }) {
  const button = $('#btnView');
  const menu = $('#viewMenu');
  if (!button || !menu || !stage || !frame) {
    return { layout() {}, get state() { return { ...DEFAULT_VIEW }; } };
  }

  let state = normalizeView(load?.());

  function layout() {
    const rect = frameSize(stage.clientWidth, stage.clientHeight, state.aspect);
    if (state.aspect === 'auto') {
      frame.style.removeProperty('width');
      frame.style.removeProperty('height');
    } else {
      frame.style.width = rect.width + 'px';
      frame.style.height = rect.height + 'px';
    }
    frame.dataset.aspect = state.aspect;
    frame.dataset.fit = rect.fit;
    frame.classList.toggle('flip-h', state.flip === 'horizontal');
    frame.classList.toggle('flip-v', state.flip === 'vertical');
  }

  function persist() {
    save?.({ ...state });
  }

  function choose(patch) {
    state = normalizeView({ ...state, ...patch });
    persist();
    layout();
    onChange?.(viewSummary(state));
    closeMenus();
    button.focus({ preventScroll: true });
    showOsd?.('画面：' + viewSummary(state).text);
  }

  function reset() {
    state = { ...DEFAULT_VIEW };
    persist();
    layout();
    onReset?.();
    onChange?.(viewSummary(state));
    closeMenus();
    button.focus({ preventScroll: true });
    showOsd?.('画面已重置');
  }

  function choice(item, active, patch, detail) {
    return el('button', {
      class: 'cm-item view-choice' + (active ? ' active' : ''),
      type: 'button', role: 'menuitemradio', 'aria-checked': String(active),
      onclick: () => choose(patch)
    }, el('span', { class: 'grow' }, item.label),
    detail ? el('span', { class: 'view-detail' }, detail) : null);
  }

  function render() {
    const summary = viewSummary(state);
    menu.replaceChildren(
      el('div', { class: 'cm-title' }, el('span', { class: 'grow' }, '画面比例'), summary.aspect),
      ...ASPECT_MODES.map(item => choice(item, state.aspect === item.id, { aspect: item.id }, item.detail)),
      el('div', { class: 'cm-title view-section' }, el('span', { class: 'grow' }, '画面翻转')),
      ...FLIP_MODES.map(item => choice(item, state.flip === item.id, { flip: item.id })),
      el('div', { class: 'cm-sep' }),
      el('button', {
        class: 'cm-item view-action', type: 'button', role: 'menuitem',
        onclick: () => {
          closeMenus();
          button.focus({ preventScroll: true });
          onRotate?.();
        }
      }, el('span', { class: 'grow' }, '旋转画面 90°')),
      el('button', {
        class: 'cm-item view-action', type: 'button', role: 'menuitem',
        onclick: reset
      }, el('span', { class: 'grow' }, '重置画面'))
    );
  }

  button.addEventListener('click', () => {
    const willOpen = menu.classList.contains('hidden');
    toggleMenu('#viewMenu', render);
    button.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) menu.querySelector('.active')?.focus({ preventScroll: true });
  });

  menu.addEventListener('keydown', event => {
    const items = [...menu.querySelectorAll('button')];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      closeMenus();
      button.focus({ preventScroll: true });
    } else if (event.key === 'ArrowDown') {
      items[(index + 1 + items.length) % items.length].focus();
    } else if (event.key === 'ArrowUp') {
      items[(index - 1 + items.length) % items.length].focus();
    } else if (event.key === 'Home') {
      items[0].focus();
    } else if (event.key === 'End') {
      items.at(-1).focus();
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(layout) : null;
  observer?.observe(stage);
  if (!observer) window.addEventListener('resize', layout);
  layout();

  return {
    layout,
    get state() { return { ...state }; }
  };
}
