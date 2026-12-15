// 固定目录内每个键一个文件。版本号由主进程维护，跨窗口写入冲突时重读再合并。
const fs = require('fs');
const path = require('path');
const keys = new Set([
  'tvbox_user_sources', 'tvbox_active_source_idx', 'tvbox_active_site_key',
  'tvbox_play_history', 'tvbox_search_history', 'tvboxw_favorites', 'tvboxw_settings',
  'tvbox_player_rate', 'tvboxw_danmu', 'tvboxw_appearance', 'tvboxw_appflags',
  'tvboxw_health', 'tvboxw_tracks', 'tvboxw_local_configs', 'tvboxw_skip'
]);
const lists = new Set(['tvbox_user_sources', 'tvbox_play_history', 'tvbox_search_history', 'tvboxw_favorites']);
function validate(key, value) {
  const obj = value !== null && typeof value === 'object' && !Array.isArray(value);
  const valid = lists.has(key) ? Array.isArray(value) && value.every(v => key === 'tvbox_search_history'
    ? typeof v === 'string' : v && typeof v === 'object' && !Array.isArray(v))
    : key === 'tvbox_active_site_key' ? typeof value === 'string'
    : key === 'tvbox_active_source_idx' || key === 'tvbox_player_rate' ? Number.isFinite(value)
    : obj;
  if (!valid) throw Error('偏好数据格式错误 ' + key);
}
function atomic(file, raw) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, raw, 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}
function profile(root) {
  const dir = path.join(root, 'userdata');
  const cache = new Map();
  function transact({op, key, value, revision}) {
    const sub = /^tvbox_sub_v2_[a-z0-9_]{1,64}$/.test(key);
    if (!sub && !keys.has(key)) throw Error('未知数据项');
    const base = sub ? path.join(dir,'subtitles') : dir;
    const file = path.join(base,key + '.json');
    let entry = cache.get(key);
    if (!entry) {
      let value = null;
      try {
        value = JSON.parse(fs.readFileSync(file,'utf8'));
        validate(key, value);
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      entry = {revision: 0, value};
      if (!sub) cache.set(key,entry);
    }
    if (op === 'get') return entry;
    if (op !== 'put') throw Error('未知操作');
    if (revision !== entry.revision) return {conflict: true};
    if (sub && value === null) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } else {
      validate(key, value);
      const raw = JSON.stringify(value);
      if (Buffer.byteLength(raw) > (sub ? 2 : 16) * 1024 * 1024) throw Error('存储项超出容量限制');
      fs.mkdirSync(base,{recursive:true});
      atomic(file,raw);
    }
    if (!sub) cache.set(key,{revision: entry.revision + 1,value});
    return {ok:true};
  }
  return transact;
}
module.exports = {profile, validate, atomic};
