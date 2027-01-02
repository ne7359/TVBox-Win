import { $, $$, el, debounce } from '../ui.js';
import {
  STYLES, defaults, switchStyle, supportsSpotlight, defaultAccent, AP_ACCENTS, getAppearanceState,
  applyAppearance as applyAppearanceShared, saveAndBroadcastAppearance
} from '../appearance.js';

export function initAppearancePanel(spotlight, renderShelf) {
  const sliders = [['apCardW', 'cardW'], ['apGap', 'gap'], ['apRadius', 'radius']];
  let apState = getAppearanceState({ migrate: true });
  function applyAppearance() {
    applyAppearanceShared(apState);
    $('#recentShelf').hidden = !apState.showShelf;
    spotlight.setRotation(apState.autoRotate);
    const nav = $('.sidebar');
    const host = ['ocean'].includes(apState.skin) ? $('.topbar') : $('.app');
    if (nav.parentElement !== host) host.prepend(nav);
    $$('.view-switch button').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.mode === apState.view)));
  }
  function saveAppearance() { saveAndBroadcastAppearance(apState); }
  const saveAppearanceDebounced = debounce(() => saveAppearance(), 300);
  // 关窗/关页兜底冲刷，防抖 300ms 内的最后一步不丢
  window.addEventListener('pagehide', () => { try { saveAppearance(); } catch (e) {} });

  function setAppearance(patch) {
    const previous = apState;
    apState = { ...apState, ...patch };
    applyAppearance();
    if (previous.showShelf !== apState.showShelf) renderShelf();
    if (['skin', 'view', 'spotlight'].some(k => previous[k] !== apState[k])) spotlight.draw();
    saveAppearanceDebounced();
    refreshAppearancePanel();
  }

  function openAppearancePanel() {
    if ($('#apOverlay').classList.contains('open')) return closeAppearancePanel();
    $('#btnAppearance').setAttribute('aria-expanded', 'true');
    $('#apOverlay').classList.add('open');
    renderAppearancePanel();
    $('#apStyles button[aria-pressed=true]')?.focus({ preventScroll: true });
  }
  function closeAppearancePanel() {
    $('#btnAppearance').setAttribute('aria-expanded', 'false');
    if ($('#apOverlay').contains(document.activeElement)) $('#btnAppearance').focus({ preventScroll: true });
    $('#apOverlay').classList.remove('open');
    saveAppearance();   // 立即冲刷防抖中的改动
  }

  let apPanelBuilt = false;
  function renderAppearancePanel() {
    if (!apPanelBuilt) { buildAppearancePanel(); apPanelBuilt = true; }
    refreshAppearancePanel();
  }

  /** 色板等静态结构只建一次（原每 tick 全量重建：自定义色 input 拖动中自身被反复移出 DOM） */
  function buildAppearancePanel() {
    for (const [id, style] of Object.entries(STYLES)) {
      const miniature = el('span', { class: 'style-sample', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i'));
      $('#apStyles').append(el('button', {
        class: 'style-choice', 'data-style': id,
        onclick: () => setAppearance(switchStyle(apState, id))
      }, miniature, el('strong', {}, style.name), el('small', {}, style.desc)));
    }
    const sw = $('#apSwatches');
    sw.innerHTML = '';
    for (const a of AP_ACCENTS) {
      sw.append(el('button', {
        class: 'ap-swatch',
        'data-v': a.v,
        title: a.name,
        style: { background: a.v || 'var(--accent)' },
        onclick: () => setAppearance({ accent: a.v })
      }));
    }
    const custom = el('div', { class: 'ap-swatch ap-swatch-custom', title: '自定义颜色' });
    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.id = 'apCustomColor';
    colorInput.setAttribute('aria-label', '自定义主题色');
    colorInput.addEventListener('input', () => setAppearance({ accent: colorInput.value }));
    custom.append(colorInput);
    sw.append(custom);
  }

  /** 刷新只改 active class / 数值文本 / 色轮当前值，不重建节点 */
  function refreshAppearancePanel() {
    $$('#apStyles button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.style === apState.skin)));
    $('#apHome [data-k=spotlight]').hidden = !supportsSpotlight(apState);
    $('#apHome [data-k=autoRotate]').hidden = !supportsSpotlight(apState) || !apState.spotlight;
    const preset = $('#apSwatches [data-v=""]');
    if (preset) preset.style.background = defaultAccent(apState);
    for (const [id, key] of sliders) {
      $('#' + id).value = apState[key];
      $('#' + id + 'Val').textContent = apState[key] + 'px';
    }
    $$('#apView .ap-chip').forEach(b => b.classList.toggle('active', b.dataset.v === apState.view));
    $$('#apBg .ap-chip').forEach(b => b.classList.toggle('active', b.dataset.v === apState.bg));
    $$('#apOverlay .ap-chip[data-k]').forEach(b => b.classList.toggle('active', !!apState[b.dataset.k]));
    $$('#apSwatches .ap-swatch[data-v]').forEach(b => {
      const v = b.dataset.v || '';
      b.classList.toggle('active', apState.accent === v);
    });
    $$('#apOverlay .ap-chip, #apSwatches button').forEach(b => b.setAttribute('aria-pressed', String(b.classList.contains('active'))));
    const colorInput = $('#apCustomColor');
    if (colorInput) colorInput.value = /^#[0-9a-f]{6}$/i.test(apState.accent) ? apState.accent : defaultAccent(apState);
  }

  $$('.view-switch button').forEach(btn => btn.addEventListener('click', () => setAppearance({ view: btn.dataset.mode })));
  $('#spotlight').addEventListener('click', e => {
    if (e.target.closest('[data-feature=rotation]')) setAppearance({ autoRotate: !apState.autoRotate });
  });
  $('#btnAppearance').addEventListener('click', openAppearancePanel);
  $('#btnApClose').addEventListener('click', closeAppearancePanel);
  $('#btnApDone').addEventListener('click', closeAppearancePanel);
  $('#btnApReset').addEventListener('click', () => setAppearance(defaults(apState.skin)));
  for (const [id, key] of sliders) {
    $('#' + id).addEventListener('input', e => {
      apState[key] = Number(e.target.value);
      applyAppearance();
      $('#' + id + 'Val').textContent = apState[key] + 'px';
      saveAppearanceDebounced();
    });
  }
  $$('#apView .ap-chip').forEach(b => b.addEventListener('click', () => setAppearance({ view: b.dataset.v })));
  $$('#apBg .ap-chip').forEach(b => b.addEventListener('click', () => setAppearance({ bg: b.dataset.v })));
  $$('#apOverlay .ap-chip[data-k]').forEach(b => b.addEventListener('click', () => setAppearance({ [b.dataset.k]: !apState[b.dataset.k] })));
  applyAppearance();
  return closeAppearancePanel;
}
