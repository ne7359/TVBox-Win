import { $, el, toast } from '../ui.js';
import * as store from '../store.js';

function options() {
  const settings = store.getSettings();
  const languages = [['', '跟随片源'], ['zh', '中文'], ['yue', '粤语'], ['en', '英语'], ['ja', '日语']];
  const fields = [
    ['playerEngine', '播放内核', [['auto', '自动 · 优先 libmpv'], ['mpv', 'libmpv 原生播放'], ['browser', 'Chromium 兼容播放']]],
    ['videoDecoder', '原生视频解码', [['auto', '自动硬件加速'], ['d3d11va', 'D3D11VA（回拷）'], ['software', '软件解码']]],
    ['mpvCacheMiB', '原生播放缓存上限', [[0, '自动'], [128, '128 MiB'], [256, '256 MiB'], [512, '512 MiB']]],
    ['baiduSeek', '百度原画 MKV 定位', [['fast', '快速 · 优先显示画面'], ['full', '完整 · 补读跳转前字幕']]],
    ['dragPrefetch', '百度 MKV 拖动预读', [[true, '按索引预读 · 每次最多 10 MiB'], [false, '关闭 · 松手再读取']]],
    ['cacheMode', '暂停预缓冲上限', [['low', '低内存 · 64 MiB'], ['balanced', '均衡 · 192 MiB'], ['high', '高性能 · 480 MiB']]],
    ['autoNextMode', '自动连播范围', [['line', '仅当前线路'], ['cross', '播完继续下一线路']]],
    ['nextDelay', '连播倒计时', [[0, '立即播放'], [5, '5 秒'], [10, '10 秒'], [15, '15 秒']]],
    ['closeOnEnd', '播放结束且不再连播时', [[false, '显示结束页'], [true, '关闭播放器']]],
    ['audioLang', '首选音轨', languages], ['subLang', '首选内嵌字幕', languages],
    ['onlineChinese', '在线中文字幕', [[true, '自动 · 仅严格匹配'], [false, '不自动搜索']]],
    ['seekStep', '方向键快进 / 快退', [5, 10, 15, 30, 60].map(n => [n, n + ' 秒'])],
    ['skipIntro', '多集影片跳过片头（秒）'], ['skipOutro', '多集影片跳过片尾（秒）'],
    ['subSize', '文字字幕字号', [[0, '跟随系统'], [18, '小 · 18 px'], [24, '中 · 24 px'], [32, '大 · 32 px'], [40, '特大 · 40 px']]]
  ];
  for (const [key, title, choices] of fields) {
    const input = choices ? el('select', { class: 'input' }, ...choices.map(([v, t]) => el('option', { value: String(v) }, t))) :
      el('input', { class: 'input', type: 'number', min: 0, max: 600, step: 1 });
    input.id = 'opt-' + key;
    input.value = String(settings[key] ?? choices?.[0][0] ?? 0);
    input.onchange = () => {
      const value = choices ? choices[input.selectedIndex][0] : Math.max(0, Math.min(600, Math.round(+input.value || 0)));
      if (store.saveSettings({ [key]: value })) { settings[key] = value; input.value = String(value); }
      else input.value = String(settings[key] ?? choices?.[0][0] ?? 0);
    };
    $('#playOptions').append(el('label', { class: 'setting-row' }, title, el('span', { class: 'grow' }), input));
  }
}
function backup(api) {
  $('#profileExport').onclick = async() => {
    try {
      const pack = { type: 'tvbox-win', version: 1, at: Date.now(), profile: store.exportProfile() };
      if ($('#includeAccounts').checked) {
        pack.engine = (await api('/db/json')).data;
        if (!pack.engine) throw Error('未读取到账户配置');
      }
      const a = el('a', { download: 'TVBoxWin-' + new Date().toISOString().slice(0, 10) + '.json' });
      a.href = URL.createObjectURL(new Blob([JSON.stringify(pack)], { type: 'application/json' }));
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch (e) { toast(e.message, 'err'); }
  };
  $('#profileImport').onchange = async e => {
    const input = e.target, f = input.files[0]; input.value = '';
    if (!f) return;
    try {
      const pack = JSON.parse(await f.text());
      if (pack.type !== 'tvbox-win' || pack.version !== 1 || !pack.profile || typeof pack.profile !== 'object') throw Error('请选择 TVBox Win 迁移备份');
      if (!confirm('导入将覆盖备份包含的用户数据' + (pack.engine ? '和后端账号配置' : '') + '。请先备份已有数据，确定继续？')) return;
      store.importProfile(pack.profile);
      if (pack.engine) await api('/db', 'POST', pack.engine);
      toast('已导入，重新打开播放器后生效', 'ok');
      setTimeout(() => location.reload(), 1200);
    } catch (e) { toast('导入失败，' + e.message, 'err'); }
  };
}
async function audioStatus(retry = false) {
  try {
    const s = await (await fetch('/api/audio-component', { method: retry ? 'POST' : 'GET' })).json();
    $('#componentState').textContent = ({ idle: '需要时自动准备', checking: '检查中', ready: '已就绪', error: '加载失败 · ' + s.error, downloading: '下载中 · ' + Math.round(s.bytes / 81114624 * 100) + '%' })[s.state];
    const busy = ['checking', 'downloading'].includes(s.state);
    $('#componentRetry').disabled = busy;
    if (busy) setTimeout(() => audioStatus(), 1200);
  } catch { $('#componentState').textContent = '无法连接网关'; }
}
async function downloadRows(action = 'list', id) {
  if (!window.tvboxNative?.downloads) return;
  const rows = await window.tvboxNative.downloads(action, { id });
  const host = $('#downloadsList');
  host.replaceChildren();
  if (!rows.length) host.append(el('p', { class: 'muted' }, '暂无下载任务。播放直链视频时按 D 添加。'));
  const names = { running: '下载中', waiting: '准备中', queued: '等待中', paused: '已暂停', completed: '已完成', cancelled: '已取消', interrupted: '中断', failed: '失败' };
  for (const item of rows) {
    const row = el('div', { class: 'setting-row' }, el('span', { class: 'grow ellipsis' }, item.name), el('span', { class: 'muted' }, names[item.state] + ' · ' + ((item.bytes || 0) / 1048576).toFixed(1) + ' MiB' + (item.total ? ' / ' + (item.total / 1048576).toFixed(1) + ' MiB' : '')));
    const add = (label, method) => row.append(el('button', { class: 'btn sm', onclick: () => downloadRows(method, item.id) }, label));
    if (item.state === 'running') add('暂停', 'pause');
    if (item.state === 'paused') add('恢复', 'resume');
    if (['running', 'waiting', 'queued', 'paused'].includes(item.state)) add('取消', 'cancel');
    host.append(row);
  }
}

const PLAYER_UI_ITEMS = [
  ['ctrlBar', '整个播放条（底部控制条）'], ['progress', '进度条'], ['play', '播放 / 暂停按钮'],
  ['prevNext', '上一集 / 下一集按钮'], ['volume', '音量'], ['time', '播放时间'],
  ['audio', '音轨'], ['subtitle', '字幕'],
  ['speed', '倍速'], ['skip', '片头片尾'], ['decode', '解码方式'], ['pip', '画中画'], ['shot', '截图'], ['rotate', '旋转'],
  ['fullscreen', '全屏'],
  ['titlebar', '顶部标题栏（整条）'], ['pin', '置顶按钮'], ['info', '播放信息按钮'], ['panel', '剧集（选集）按钮']
];
function playerUiOptions() {
  const host = $('#playerUiOptions');
  if (!host) return;
  const settings = store.getSettings();
  const durations = [
    ['playerUiHideSeconds', '控制条自动隐藏时长', [[0, '永不隐藏'], [2, '2 秒'], [2.8, '2.8 秒（默认）'], [5, '5 秒'], [8, '8 秒'], [10, '10 秒'], [15, '15 秒']]],
    ['playerOsdSeconds', '顶部提示（OSD）显示时长', [[1, '1 秒'], [1.4, '1.4 秒（默认）'], [2, '2 秒'], [3, '3 秒'], [5, '5 秒']]]
  ];
  for (const [key, title, choices] of durations) {
    const input = el('select', { class: 'input' }, ...choices.map(([v, label]) => el('option', { value: String(v) }, label)));
    input.value = String(settings[key] ?? choices[0][0]);
    input.onchange = () => {
      const value = choices[input.selectedIndex][0];
      if (store.saveSettings({ [key]: value })) store.broadcast('player-ui-changed', {});
    };
    host.append(el('label', { class: 'setting-row' }, title, el('span', { class: 'grow' }), input));
  }
  const show = { ...(settings.playerUiShow || {}) };
  for (const [key, title] of PLAYER_UI_ITEMS) {
    const sw = el('div', { class: 'switch' + (show[key] === false ? '' : ' on') });
    sw.onclick = () => {
      const on = !sw.classList.contains('on');
      show[key] = on;
      if (store.saveSettings({ playerUiShow: { ...show } })) {
        sw.classList.toggle('on', on);
        store.broadcast('player-ui-changed', {});
      }
    };
    host.append(el('div', { class: 'setting-row' }, el('span', {}, '显示' + title), el('div', { class: 'grow' }), sw));
  }
  const reset = el('button', { class: 'btn sm' }, '恢复播放窗口默认');
  reset.onclick = () => {
    if (store.saveSettings({ playerUiShow: {}, playerUiHideSeconds: 2.8, playerOsdSeconds: 1.4 })) {
      host.replaceChildren();
      playerUiOptions();
      store.broadcast('player-ui-changed', {});
      toast('播放窗口已恢复默认', 'ok');
    }
  };
  host.append(el('div', { class: 'row', style: { marginTop: '10px' } }, reset));
}

export function initPreferences(api) {
  options(); playerUiOptions(); backup(api);
  $('#componentRetry').onclick = () => audioStatus(true);
  $('#clearDownloads').onclick = () => downloadRows('clear');
  $('#clearCache').onclick = async() => {
    if (!confirm('清除源列表缓存和接口缓存？不会清除账号、历史或收藏。')) return;
    try { await window.tvboxNative?.cache('clear'); store.clearSourceCache(); await usage(); toast('缓存已清除', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
  };
  async function usage() {
    const info = await window.tvboxNative?.cache('size');
    const bytes = new Blob([localStorage.getItem('tvboxw_src_cache') || '']).size;
    $('#cacheSize').textContent = (((info?.bytes || 0) + bytes) / 1048576).toFixed(1) + ' MiB';
  }
  $('#btnCacheSize').onclick = usage;
  usage().catch(() => {}); audioStatus();
  function refresh() {
    if (!document.hidden && $('#tab-downloads').classList.contains('active')) downloadRows().catch(() => {});
  }
  refresh(); setInterval(refresh, 1200);
}
