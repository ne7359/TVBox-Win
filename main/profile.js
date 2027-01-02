// 固定目录内每个键一个文件。版本号由主进程维护，跨窗口写入冲突时重读再合并。
const fs = require('fs');
const path = require('path');
const keys = new Set([
  'tvbox_user_sources', 'tvbox_active_source_idx', 'tvbox_active_site_key',
  'tvbox_play_history', 'tvbox_search_history', 'tvboxw_favorites', 'tvboxw_settings',
  'tvbox_player_rate', 'tvbox_player_view', 'tvboxw_appearance', 'tvboxw_appflags',
  'tvboxw_health', 'tvboxw_tracks', 'tvboxw_local_configs', 'tvboxw_local_dirs', 'tvboxw_skip', 'tvboxw_skips', 'tvboxw_parse_interfaces'
]);
const lists = new Set([
  'tvbox_user_sources', 'tvbox_play_history', 'tvbox_search_history', 'tvboxw_favorites',
  'tvboxw_parse_interfaces'
]);
function validate(key, value) {
  const obj = value !== null && typeof value === 'object' && !Array.isArray(value);
  const valid = lists.has(key) ? Array.isArray(value) && value.every(v => key === 'tvbox_search_history'
    ? typeof v === 'string' : v && typeof v === 'object' && !Array.isArray(v))
    : key === 'tvbox_active_site_key' ? typeof value === 'string'
    : key === 'tvbox_active_source_idx' || key === 'tvbox_player_rate' ? Number.isFinite(value)
    : obj;
  if (!valid) throw Error('偏好数据格式错误 ' + key);
  if (key === 'tvboxw_skips') {
    for (const [id, times] of Object.entries(value)) {
      if (!/^[0-9a-f]{64}$/.test(id) ||
          ![times?.skipIntro, times?.skipOutro].every(n => Number.isInteger(n) && n >= 0 && n <= 600)) {
        throw Error('片头片尾设置格式错误');
      }
    }
  }
  if (key === 'tvboxw_parse_interfaces') {
    if (value.length > 50) throw Error('自定义解析接口数量超出限制');
    for (const item of value) {
      if (typeof item?.url !== 'string' || !/^https?:\/\//i.test(item.url) ||
          (item.name !== undefined && typeof item.name !== 'string') ||
          (item.type !== undefined && !Number.isFinite(item.type)) ||
          (item.flags !== undefined && (!Array.isArray(item.flags) || !item.flags.every(flag => typeof flag === 'string')))) {
        throw Error('自定义解析接口格式错误');
      }
    }
  }
  if (key === 'tvbox_player_view' &&
      (!['auto', '16:9', '4:3', 'cover'].includes(value?.aspect) ||
       !['normal', 'horizontal', 'vertical'].includes(value?.flip))) {
    throw Error('画面设置格式错误');
  }
}
function encode(key, value, sub = false) {
  validate(key, value);
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > (sub ? 2 : 16) * 1024 * 1024) throw Error('存储项超出容量限制');
  return raw;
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
      const raw = encode(key, value, sub);
      fs.mkdirSync(base,{recursive:true});
      atomic(file,raw);
    }
    if (!sub) cache.set(key,{revision: entry.revision + 1,value});
    return {ok:true};
  }
  // 只由主进程的迁移流程调用。预检与备份阶段不写入，等待引擎期间仍允许其他窗口保存。
  transact.prepareImport = (data, absent = []) => {
    const changes = [], before = {}, missing = [];
    const names = [...Object.keys(data), ...absent];
    if (new Set(names).size !== names.length || names.some(key => !keys.has(key))) {
      throw Error('迁移备份包含未知或重复的数据项');
    }
    for (const key of names) {
      const value = Object.hasOwn(data, key) ? data[key] : null;
      const raw = Object.hasOwn(data, key) ? encode(key, value) : null;
      const entry = transact({ op: 'get', key });
      if (entry.value === null) missing.push(key);
      else before[key] = entry.value;
      changes.push({ key, value, raw, entry, file: path.join(dir, key + '.json') });
    }
    return { before, missing, commit() {
      if (changes.some(c => cache.get(c.key) !== c.entry)) throw Error('其他窗口刚刚修改了数据，请重新导入');
      const written = [];
      try {
        if (changes.length) fs.mkdirSync(dir, { recursive: true });
        for (const change of changes) {
          if (change.raw !== null) atomic(change.file, change.raw);
          else if (change.entry.value !== null) fs.unlinkSync(change.file);
          else continue;
          written.push(change);
        }
      } catch {
        // 提交没有 await，整个批次成功前缓存及修订号都保持旧值。
        const error = Error('用户数据写入失败，请检查目录权限和磁盘空间');
        for (const { key, entry, file } of written.reverse()) {
          try {
            if (entry.value === null) fs.unlinkSync(file);
            else atomic(file, JSON.stringify(entry.value));
          } catch {
            cache.delete(key);
            error.rollbackFailed = true;
          }
        }
        throw error;
      }
      for (const { key, entry, value } of written) {
        cache.set(key, { value, revision: entry.revision + 1 });
      }
    } };
  };
  return transact;
}
module.exports = {profile, validate, atomic};
