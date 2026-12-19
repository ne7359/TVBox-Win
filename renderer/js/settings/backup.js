import { $, el, toast } from '../ui.js';
import { api, busyAction } from './api.js';
import { importBackup } from './import-backup.js';
import { engineSnapshot } from './backup-format.js';

// ===================== 数据备份 =====================
$('#btnDbExport').addEventListener('click', busyAction(async () => {
  try {
    const r = await api('/db/json');
    if (!r?.data) throw Error('未读取到配置库');
    const blob = new Blob([JSON.stringify(engineSnapshot(r.data), null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `wexfnwconfig-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30e3);   // 释放 blob 引用
    toast('已导出', 'ok');
  } catch (e) { toast(`导出失败：${e.message}`, 'err'); }
}));
$('#btnDbDownload').addEventListener('click', () => {
  window.open('/website/api/db', '_blank');
});
$('#dbImportFile').addEventListener('change', busyAction(async e => {
  if (await importBackup('config', e.target)) await refreshWebdav();
}));

// GET 只返回密码掩码，PUT 会整项替换且要求非空密码。仅记录已保存的地址和用户名。
let savedWebdav = null;
let webdavGeneration = 0;
const webdavServer = value => value.trim().replace(/\/+$/, '');
function showWebdav({ server = '', user = '', configured = false }) {
  savedWebdav = configured ? { server: webdavServer(server), user: user.trim() } : null;
  $('#wdServer').value = server;
  $('#wdUser').value = user;
  $('#wdPass').value = '';
  $('#wdPass').placeholder = configured ? '已保存，留空保持不变' : '密码';
}
async function refreshWebdav() {
  const gen = ++webdavGeneration;
  try {
    const r = await api('/backup/webdav');
    if (gen === webdavGeneration) showWebdav(r.data || {});
  } catch (e) {
    if (gen !== webdavGeneration) return;
    savedWebdav = null;
    $('#wdPass').placeholder = '密码';
    toast(`读取 WebDAV 配置失败：${e.message}`, 'err');
  }
}
function webdavChanges() {
  const server = webdavServer($('#wdServer').value);
  const user = $('#wdUser').value.trim();
  const pass = $('#wdPass').value.trim();
  if (!server || !user) throw Error('请填写 WebDAV 地址和用户名');
  if (!pass && savedWebdav?.server === server && savedWebdav.user === user) return null;
  if (!pass || pass === '********') throw Error(savedWebdav ? '请重新输入 WebDAV 密码' : '请输入 WebDAV 密码');
  return { server, user, pass };
}
$('#btnWdSave').addEventListener('click', busyAction(async () => {
  try {
    const changes = webdavChanges();
    if (!changes) return toast('WebDAV 配置未更改', 'warn');
    await api('/backup/webdav', 'PUT', changes);
    webdavGeneration++;
    showWebdav({ ...changes, configured: true });
    toast('WebDAV 配置已保存', 'ok');
  } catch (e) { toast(`保存失败：${e.message}`, 'err'); }
}));
$('#btnWdDelete').addEventListener('click', busyAction(async () => {
  if (!confirm('删除本地 WebDAV 配置？')) return;
  try {
    await api('/backup/webdav', 'DELETE');
    webdavGeneration++;
    showWebdav({});
    toast('已删除', 'ok');
  } catch (e) { toast(`删除失败：${e.message}`, 'err'); }
}));
$('#btnWdTest').addEventListener('click', busyAction(async () => {
  try {
    // 空对象使用引擎已保存的配置。完整的临时表单只用于测试，不写入配置库。
    await api('/backup/webdav/test', 'POST', webdavChanges() || {});
    toast('连接成功', 'ok');
  } catch (e) { toast(`连接失败：${e.message}`, 'err'); }
}));
$('#btnWdBackup').addEventListener('click', busyAction(async () => {
  try {
    if (webdavChanges()) return toast('请先保存 WebDAV 配置再备份', 'warn');
    await api('/backup/webdav/backup', 'POST', {});
    toast('已备份到云端 /wexfnw/wexfnwconfig.json', 'ok');
  } catch (e) { toast(`备份失败：${e.message}`, 'err'); }
}));
$('#btnWdRestore').addEventListener('click', busyAction(async () => {
  try {
    if (webdavChanges()) return toast('请先保存 WebDAV 配置再恢复', 'warn');
    if (!confirm('恢复将用云端配置覆盖本地，确定继续？')) return;
    await api('/backup/webdav/restore', 'POST', {});
    toast('已从云端恢复', 'ok');
    await refreshWebdav();
  } catch (e) { toast(`恢复失败：${e.message}`, 'err'); }
}));

// 日志
$('#btnLogsRefresh').addEventListener('click', busyAction(refreshLogs));
async function refreshLogs() {
  const host = $('#logsHost');
  host.innerHTML = '';
  try {
    const r = await api('/quark-play-logs');
    const files = (r.data || []);
    if (!files.length) { host.append(el('div', { class: 'muted tip' }, '暂无日志')); return; }
    for (const f of files) {
      host.append(el('div', { class: 'log-row', onclick: () => viewLog(f.name) },
        el('span', { class: 'grow' }, f.name),
        el('span', { class: 'muted' }, `${((f.size || 0) / 1024).toFixed(1)} KB`),
        el('button', { class: 'btn sm danger', onclick: busyAction(async (e) => {
          e.stopPropagation();
          try { await api(`/quark-play-logs/${encodeURIComponent(f.name)}`, 'DELETE'); await refreshLogs(); } catch (err) { toast(`失败：${err.message}`, 'err'); }
        }) }, '清空')));
    }
  } catch (e) {
    host.append(el('div', { class: 'muted tip' }, `日志加载失败：${e.message}`));
  }
}
async function viewLog(name) {
  try {
    const r = await api(`/quark-play-logs/${encodeURIComponent(name)}`);
    const v = $('#logView');
    v.classList.remove('hidden');
    v.textContent = (r.data && r.data.text) || '（空）';
  } catch (e) { toast(`读取失败：${e.message}`, 'err'); }
}

export { refreshWebdav };
