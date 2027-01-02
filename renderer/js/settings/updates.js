import { $, toast } from '../ui.js';
import * as store from '../store.js';

// 关于页只显示一处版本号，由当前运行程序提供。
async function renderAbout() {
  const version = $('#aboutVersion');
  if (version.textContent || !window.tvboxNative) return;
  try {
    const info = await window.tvboxNative.getAppInfo();
    if (info?.version) version.textContent = 'v' + info.version;
  } catch { /* 获取版本失败不影响仓库链接和更新操作。 */ }
}

const repo = $('#githubRepo');
$('#copyGithub').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(repo.href);
    toast('已复制 GitHub 地址', 'ok');
  } catch {
    toast('复制失败，请打开 GitHub 后从浏览器地址栏复制', 'warn');
  }
});

// ===================== 版本更新检查 =====================
function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
let _updateDownloadUrl = '';
async function checkUpdate(silent) {
  const feed = $('#updateFeedUrl').value.trim();
  const st = $('#updateStatus');
  $('#btnOpenDownload').classList.add('hidden');
  if (!feed) {
    if (!silent) toast('请先填写更新源地址', 'warn');
    return;
  }
  store.saveSettings({ updateFeedUrl: feed, lastUpdateCheck: Date.now() });
  st.textContent = '正在检查…';
  try {
    // 经网关代理抓取（任意跨域 feed 都可读）
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10000);
    const r = await fetch('/api/fetch_source?url=' + encodeURIComponent(feed), { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(t);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    let cur = '';
    try { if (window.tvboxNative) cur = (await window.tvboxNative.getAppInfo()).version; } catch (e) {}
    if (j && j.version && cur && cmpVersion(j.version, cur) > 0) {
      st.textContent = `发现新版本 v${j.version}${j.notes ? '：' + String(j.notes).slice(0, 60) : ''}`;
      _updateDownloadUrl = j.url || '';
      if (_updateDownloadUrl) $('#btnOpenDownload').classList.remove('hidden');
      $('#alternateUpdate').open = true;
      if (!silent) toast(`发现新版本 v${j.version}`, 'ok', 5000);
    } else {
      st.textContent = cur ? `已是最新版本（v${cur}）` : `远端版本 v${(j && j.version) || '未知'}`;
      if (!silent) toast('已是最新版本', 'ok');
    }
  } catch (e) {
    st.textContent = `检查失败：${e.message}`;
    if (!silent) toast(`检查更新失败：${e.message}`, 'err');
  }
}
const _updateSettings = store.getSettings();
$('#updateFeedUrl').value = _updateSettings.updateFeedUrl || '';
$('#updateFeedUrl').addEventListener('change', () => store.saveSettings({ updateFeedUrl: $('#updateFeedUrl').value.trim() }));
$('#btnCheckUpdate').addEventListener('click', () => checkUpdate(false));
$('#btnOpenDownload').addEventListener('click', () => { if (_updateDownloadUrl) window.open(_updateDownloadUrl, '_blank'); });
// 已配置更新源时每天自动静默检查一次
if (_updateSettings.updateFeedUrl && Date.now() - (_updateSettings.lastUpdateCheck || 0) > 86400e3) {
  checkUpdate(true);
}

// 安装版使用自动更新，便携版或浏览器直接打开发布页。
const native = window.tvboxNative;
function renderUpdate(state) {
  const status = state?.status || 'unsupported';
  const supported = status !== 'unsupported';
  const downloading = status === 'downloading';
  const ready = status === 'downloaded';
  $('#autoUpdateRow').classList.toggle('hidden', !supported);
  $('#manualUpdateRow').classList.toggle('hidden', supported);
  $('#updateProgressRow').classList.toggle('hidden', !downloading);
  $('#btnAutoCheck').classList.toggle('hidden', ready);
  $('#btnAutoCheck').disabled = status === 'checking' || downloading || status === 'available';
  $('#btnInstallUpdate').classList.toggle('hidden', !ready);

  const version = state?.version ? 'v' + state.version : '新版本';
  const messages = {
    checking: '正在检查更新…',
    available: '发现' + version + '，正在准备下载…',
    none: '已是最新版本',
    downloading: '正在下载 ' + version,
    downloaded: version + ' 已就绪，退出时自动安装',
    error: '更新失败，请重试'
  };
  $('#autoStatus').textContent = messages[status] || '';
  $('#autoStatus').title = status === 'error' ? String(state.message || '') : '';
  if (downloading) {
    const percent = Math.max(0, Math.min(100, Math.round(Number(state.percent) || 0))) + '%';
    $('#updateProgress').style.width = percent;
    $('#updatePercent').textContent = percent;
  }
  const notes = Array.isArray(state?.notes) ? state.notes.map(item => item.note).join('\n') : state?.notes;
  const text = String(notes || '').replace(/<[^>]+>/g, ' ').trim();
  $('#releaseText').textContent = text;
  $('#releaseNotes').classList.toggle('hidden', !text || !(ready || downloading || status === 'available'));
}

if (native?.updateGetState) {
  native.onUpdateState(renderUpdate);
  native.updateGetState().then(renderUpdate).catch(() => renderUpdate(null));
  $('#btnAutoCheck').addEventListener('click', async () => {
    renderUpdate({ status: 'checking' });
    try { renderUpdate(await native.updateCheck()); }
    catch { renderUpdate({ status: 'error' }); }
  });
  $('#btnInstallUpdate').addEventListener('click', () => native.updateInstall());
}

export { renderAbout };
