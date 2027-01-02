// 选择文件时和主进程写入前共用。整库文件保持原始 JSON，迁移包保持 v1 格式。
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const buckets = ['config', 'pan', 'settings', 'siteCookie', 'diy', 'backup', 'dailyTransfer', 'wuming', 'guazi'];
const subscriptions = ['sites', 'lives', 'spider', 'parses', 'urls', 'store'];
export const MAX_ENGINE = 20 * 1024 * 1024; // 内置引擎的请求体上限

export const emptyEngine = data => record(data) && Object.keys(data).every(key => key === '_meta');
export function engineSnapshot(data) {
  // 空库也能恢复，但不能让随手选中的 {} 或仅含时间戳的 JSON 通过。
  return emptyEngine(data) ? { ...data, _tvboxWinEmptyBackup: 1 } : data;
}

function hasEngineContent(data) {
  const list = data.config?.sites?.list;
  if (data.config?.sites !== undefined &&
      (!Array.isArray(list) || !list.every(site => typeof site?.key === 'string' && site.key.trim()))) {
    throw Error('配置库的站点列表格式无效');
  }
  const settings = data.settings || {};
  const provider = group => Object.values(group || {}).some(row => record(row) && Object.keys(row).length);
  return Array.isArray(list) || provider(data.pan) || provider(data.siteCookie) ||
    typeof settings.showTranscode === 'boolean' || typeof settings.smartProxyLog === 'boolean' ||
    typeof settings.autoDanmaku === 'boolean' || ['legacy', 'smart'].includes(settings.proxyMode) ||
    typeof settings.livetovod?.url === 'string' || Array.isArray(settings.panPriority) ||
    typeof settings.panPriority === 'string' || typeof data.backup?.webdav?.server === 'string' ||
    typeof data.diy?.emby?.servers === 'string' || Array.isArray(data.diy?.emby?.servers) ||
    typeof data.wuming?.cookie === 'string' || typeof data.wuming?.Wex_guanying_cookie === 'string' ||
    record(data.guazi?.auth);
}

function checkEngine(data) {
  if (data?._tvboxWinEmptyBackup === 1) {
    delete data._tvboxWinEmptyBackup;
    if (emptyEngine(data)) return;
  }
  if (!record(data) || data.type === 'tvbox-win' || Object.hasOwn(data, 'profile') ||
      subscriptions.some(key => Object.hasOwn(data, key)) ||
      buckets.some(key => Object.hasOwn(data, key) && !record(data[key])) || !hasEngineContent(data)) {
    throw Error('请选择导出的 wexfnwconfig.json 配置库，不能使用订阅、迁移备份或其他 JSON');
  }
}

function checkSource(row) {
  if (typeof row?.url !== 'string' || !row.url.trim()) return false;
  if (!row.url.startsWith('tvbox-local://')) return !Object.hasOwn(row, 'localConfig');
  const cfg = row.localConfig;
  if (!record(cfg) || !/^tvbox-local:\/\/[0-9a-f]{64}$/.test(row.url)) return false;
  const { sites = [], lives = [], parses = [] } = cfg;
  return Array.isArray(sites) && Array.isArray(lives) && Array.isArray(parses) &&
    sites.length + lives.length > 0 && sites.every(s => record(s) && (s.api || s.key || s.name)) &&
    lives.every(l => record(l) && typeof l.url === 'string' && l.url.trim());
}

export function parseBackup(kind, text) {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw Error('文件不是有效的 JSON'); }
  if (kind === 'config') {
    checkEngine(data);
    return { engine: data };
  }
  if (kind !== 'migration' || !record(data) || data.type !== 'tvbox-win' ||
      data.version !== 1 || !record(data.profile) ||
      (data.absentProfileKeys !== undefined && !Array.isArray(data.absentProfileKeys))) {
    throw Error('请选择 TVBox Win 迁移备份');
  }
  if (Object.hasOwn(data, 'engine')) checkEngine(data.engine);
  const sources = data.profile.tvbox_user_sources;
  if (sources !== undefined && (!Array.isArray(sources) || !sources.every(checkSource))) {
    throw Error('迁移备份中有无效的订阅地址或本地源');
  }
  if (!Object.keys(data.profile).length && !data.absentProfileKeys?.length && !data.engine) {
    throw Error('迁移备份没有可导入的数据');
  }
  return data;
}
