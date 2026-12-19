import { $, el } from '../ui.js';

function rateLabel(bits) {
  if (!(bits > 0)) return '';
  return bits >= 1e6 ? Number((bits / 1e6).toFixed(2)) + ' Mbps' : Math.round(bits / 1000) + ' kbps';
}

// Keep the engine's original indices. Display order is independent of HLS level order.
export function qualityChoices(levels) {
  return levels.map((level, index) => {
    const { width, height, videoCodec, audioCodec } = level;
    if (!width && !height && !videoCodec && audioCodec) return null;
    const bitrate = level.bitrate || level.averageBitrate || 0;
    const rate = rateLabel(bitrate);
    const label = height ? height + 'p' : width ? width + 'px' : rate || '档位 ' + (index + 1);
    const codec = (videoCodec || '').split('.')[0].toUpperCase()
      .replace(/^(AVC[13]|H264)$/, 'H.264').replace(/^(HEV1|HVC1|HEVC)$/, 'H.265');
    const detail = [width || height ? rate : '', codec].filter(Boolean).join(' · ');
    return { index, label, detail, height: height || 0, bitrate };
  }).filter(Boolean).sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
}

export function selectHlsLevel(hls, index) {
  if (index === hls.manualLevel) return;
  // Unlock ABR without throwing away playable data. For a manual change, replace
  // buffered fragments too, so short or fully buffered videos actually switch.
  if (index === -1 || index === hls.currentLevel) hls.loadLevel = index;
  else if (hls.levels[index]) hls.currentLevel = index;
}

export function initQualityMenu({ toggleMenu, closeMenus, showOsd, onNativeChange }) {
  const button = $('#btnQuality'), menu = $('#qualityMenu');
  let source, native, choices = [];
  function current() {
    return choices.find(item => item.index === source.currentLevel);
  }
  function hide() {
    button.classList.add('hidden');
    button.setAttribute('aria-expanded', 'false');
    menu.classList.add('hidden');
    menu.replaceChildren();
  }
  function update() {
    choices = qualityChoices(source.levels);
    if (choices.length < 2) return hide();
    const selected = choices.find(item => item.index === source.manualLevel);
    button.classList.remove('hidden');
    button.textContent = selected?.label || '清晰度';
    const mode = selected?.label || '自动';
    const active = current();
    button.title = '清晰度 · ' + mode + (active ? '（当前 ' + active.label + '）' : '');
    button.setAttribute('aria-label', button.title);
    if (!menu.classList.contains('hidden')) render();
  }
  function select(item) {
    if (!source || (item.index !== -1 && !source.levels[item.index])) return;
    if (native) {
      source.selectLevel(item.index);
      onNativeChange();
    } else selectHlsLevel(source, item.index);
    closeMenus();
    button.focus({preventScroll:true});
    update();
    showOsd('清晰度 ' + item.label);
  }
  function render() {
    const focused = menu.contains(document.activeElement);
    const active = current();
    const auto = { index:-1, label:'自动', detail:native ? '内核默认' : '根据网络调整' };
    menu.replaceChildren(el('div', { class:'cm-title' }, el('span', { class:'grow' }, '清晰度'),
      active ? '当前 ' + active.label : ''));
    for (const item of [auto, ...choices]) {
      const checked = item.index === source.manualLevel;
      menu.append(el('button', {
        class:'cm-item' + (checked ? ' active' : ''), role:'menuitemradio',
        'aria-checked':String(checked), onclick:() => select(item)
      }, el('span', { class:'grow' }, item.label),
      el('span', { class:'quality-detail' }, item.detail)));
    }
    if (focused) menu.querySelector('.active')?.focus();
  }
  button.addEventListener('click', () => {
    if (!source || choices.length < 2) return;
    toggleMenu('#qualityMenu', render);
    const open = !menu.classList.contains('hidden');
    button.setAttribute('aria-expanded', String(open));
    if (!open) return;
    const stage = menu.parentElement.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const inset = stage.right - rect.left - (rect.width + menu.offsetWidth) / 2;
    menu.style.right = Math.max(8, Math.min(inset, stage.width - menu.offsetWidth - 8)) + 'px';
    menu.querySelector('.active')?.focus();
  });
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeMenus();
      button.focus();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const items = [...menu.querySelectorAll('button')];
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      items[(items.indexOf(document.activeElement) + delta + items.length) % items.length].focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });

  return function attach(hls, mpv, signal) {
    source = hls || mpv;
    if (!source) return;
    native = !hls;
    const events = hls ? window.Hls.Events : {};
    const changes = [events.LEVEL_SWITCHED, events.LEVELS_UPDATED].filter(Boolean);
    function reset() {
      for (const name of changes) hls.off(name, update);
      hls?.off(events.DESTROYING, reset);
      signal.removeEventListener('abort', reset);
      source = null;
      choices = [];
      hide();
    }
    signal.addEventListener('abort', reset, { once:true });
    for (const name of changes) hls.on(name, update);
    hls?.on(events.DESTROYING, reset);
    update();
  };
}
