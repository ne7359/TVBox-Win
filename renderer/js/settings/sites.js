import { $, el, toast } from '../ui.js';
import { api } from './api.js';

// ===================== 站源列表 =====================
let sitesCache = [];
async function refreshSites() {
  try {
    const r = await api('/sites');
    sitesCache = r.data || [];
  } catch (e) {
    $('#siteList').innerHTML = '';
    $('#siteList').append(el('div', { class: 'mono-note' }, `加载失败：${e.message}`));
    return;
  }
  $('#sitesCount').textContent = `共 ${sitesCache.length} 个站源`;
  renderSiteRows();
}
function typeName(t) {
  if (t < 10) return '视频';
  if (t < 20) return '阅读';
  if (t < 30) return '漫画';
  if (t < 40) return '音乐';
  if (t < 50) return '网盘';
  return '其他';
}
function renderSiteRows() {
  const host = $('#siteList');
  host.innerHTML = '';
  sitesCache.forEach((s, i) => {
    const row = el('div', { class: 'site-row', draggable: 'true' },
      el('span', { class: 'drag-handle' }, '⠿'),
      el('input', { type: 'checkbox', ...(s.enable !== false ? { checked: true } : {}), onchange: (e) => { sitesCache[Number(row.dataset.idx)].enable = e.target.checked; } }),
      el('span', { class: 'type-badge' }, typeName(s.type)),
      el('span', { class: 's-name' }, s.name || s.key),
      el('span', { class: 'muted', style: { fontSize: '11px' } }, s.key),
      el('span', { class: 'prio-btns' },
        el('button', { class: 'prio-btn', onclick: () => moveSite(Number(row.dataset.idx), -1) }, '▲'),
        el('button', { class: 'prio-btn', onclick: () => moveSite(Number(row.dataset.idx), 1) }, '▼'))
    );
    row.dataset.idx = String(i);   // 动态索引：▲▼换位后不重渲染，闭包仍指向正确行
    row.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', row.dataset.idx); row.classList.add('dragging'); });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
      const to = Number(row.dataset.idx);
      if (Number.isInteger(from) && from !== to) {
        const [moved] = sitesCache.splice(from, 1);
        sitesCache.splice(to, 0, moved);
        renderSiteRows();
      }
    });
    host.append(row);
  });
}
function moveSite(i, d) {
  const j = i + d;
  if (j < 0 || j >= sitesCache.length) return;
  [sitesCache[i], sitesCache[j]] = [sitesCache[j], sitesCache[i]];
  // DOM 局部换位（原全量重渲染且 scrollTop 归零：94 行列表点 ▲ 后跳回顶部）
  const host = $('#siteList');
  const a = host.children[i], b = host.children[j];
  if (!a || !b) { renderSiteRows(); return; }
  a.dataset.idx = String(j);
  b.dataset.idx = String(i);
  if (d === -1) host.insertBefore(a, b);
  else host.insertBefore(b, a);
}
$('#btnSitesSave').addEventListener('click', async () => {
  try {
    await api('/sites', 'PUT', { list: sitesCache });
    toast('站源已保存', 'ok');
  } catch (e) { toast(`保存失败：${e.message}`, 'err'); }
});
$('#btnSitesReset').addEventListener('click', async () => {
  if (!confirm('重置为后端默认站源列表？')) return;
  try { await api('/sites', 'DELETE'); toast('已重置', 'ok'); refreshSites(); }
  catch (e) { toast(`失败：${e.message}`, 'err'); }
});

// ===================== 播放与代理设置 =====================
async function refreshSettingsRows() {
  try {
    const s = await api('/status');
    const d = s.data || {};
    $('#swTranscode').classList.toggle('on', !!d.showTranscode);
    $('#selProxyMode').value = d.proxyMode || 'legacy';
    // 网盘优先级
    const prio = (d.panPriority || 'quark,uc,baidu,pan115,pan123,pan189,new139,guangya,thunder,direct').split(',').filter(Boolean);
    const names = d.providerNames || {};
    const host = $('#panPriorityHost');
    host.innerHTML = '';
    prio.forEach((id, i) => {
      const fixed = id === 'direct';
      const chip = el('span', { class: `prio-chip ${fixed ? 'fixed' : ''}` },
        `${names[id] || id}`,
        fixed ? null : el('span', { class: 'prio-btns' },
          el('button', { class: 'prio-btn', onclick: () => {
            if (i === 0) return;
            [prio[i - 1], prio[i]] = [prio[i], prio[i - 1]];
            savePanPriority(prio);
          } }, '▲'),
          el('button', { class: 'prio-btn', onclick: () => {
            if (i >= prio.length - 2) return;
            [prio[i + 1], prio[i]] = [prio[i], prio[i + 1]];
            savePanPriority(prio);
          } }, '▼')));
      host.append(chip);
    });
    // livetovod
    try {
      const lv = await api('/livetovod/url');
      $('#inpLivetovod').value = (lv.data && (lv.data.url || lv.data)) || '';
      if (typeof (lv.data) === 'string') $('#inpLivetovod').value = lv.data;
    } catch (e) {}
  } catch (e) { /* 静默 */ }
}
async function savePanPriority(prio) {
  try {
    await api('/settings/pan-priority', 'PUT', { priority: prio.join(',') });
    toast('优先级已保存', 'ok');
    refreshSettingsRows();
  } catch (e) { toast(`失败：${e.message}`, 'err'); }
}
$('#swTranscode').addEventListener('click', async (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  try { await api('/settings/transcode', 'PUT', { enabled: on }); } catch (err) { toast(`失败：${err.message}`, 'err'); e.currentTarget.classList.toggle('on'); }
});
$('#selProxyMode').addEventListener('change', async (e) => {
  try { await api('/settings/proxy-mode', 'PUT', { mode: e.target.value }); toast('代理模式已保存', 'ok'); }
  catch (err) { toast(`失败：${err.message}`, 'err'); }
});
$('#btnLivetovodSave').addEventListener('click', async () => {
  try { await api('/livetovod/url', 'PUT', { url: $('#inpLivetovod').value.trim() }); toast('LiveToVod 已保存', 'ok'); }
  catch (e) { toast(`失败：${e.message}`, 'err'); }
});

// ===================== Emby =====================
let embyData = [];
async function refreshEmby() {
  try {
    const r = await api('/emby/config');
    embyData = (r.data && r.data.data) || r.data || [];
    if (!Array.isArray(embyData)) embyData = [];
  } catch (e) { embyData = []; }
  renderEmby();
}
function renderEmby() {
  const host = $('#embyList');
  host.innerHTML = '';
  embyData.forEach((sv, i) => {
    host.append(el('div', { class: 'emby-row' },
      el('input', { class: 'input', style: { width: '130px' }, placeholder: '名称', value: sv.servername || '', onchange: (e) => embyData[i].servername = e.target.value }),
      el('input', { class: 'input grow', placeholder: 'http://server:8096', value: sv.serverurl || '', onchange: (e) => embyData[i].serverurl = e.target.value }),
      el('input', { class: 'input', style: { width: '110px' }, placeholder: '用户名', value: sv.username || '', onchange: (e) => embyData[i].username = e.target.value }),
      el('input', { class: 'input', style: { width: '110px' }, placeholder: '密码', type: 'password', value: sv.password || '', onchange: (e) => embyData[i].password = e.target.value }),
      el('button', { class: `btn sm ${sv.choose ? 'primary' : ''}`, title: '设为默认', onclick: async () => {
        try { await api('/emby/choose', 'PUT', { index: i }); toast('已设为默认', 'ok'); refreshEmby(); }
        catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, sv.choose ? '✓ 默认' : '设默认'),
      el('button', { class: 'btn sm', onclick: async () => {
        try {
          await api('/emby/config', 'PUT', { data: embyData });
          const r = await api('/emby/test', 'POST', { index: i });
          toast(r && r.data && r.data.ok ? '连接成功' : `测试结果：${JSON.stringify(r && r.data).slice(0, 80)}`, r && r.data && r.data.ok ? 'ok' : 'err');
        } catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, '测试'),
      el('button', { class: 'btn sm danger', onclick: async () => {
        try { await api(`/emby/${i}`, 'DELETE'); embyData.splice(i, 1); renderEmby(); toast('已删除', 'ok'); }
        catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, '删除')
    ));
  });
}
$('#btnEmbyAdd').addEventListener('click', () => {
  embyData.push({ servername: '', serverurl: '', username: '', password: '', choose: 0 });
  renderEmby();
});
document.addEventListener('change', async (e) => {
  if (e.target.closest && e.target.closest('.emby-row')) {
    try { await api('/emby/config', 'PUT', { data: embyData }); } catch (err) {}
  }
});

export { refreshSites, refreshSettingsRows, refreshEmby };
