'use strict';

// 补图时已收到的完整选集只在当前进程短暂复用。站点对象由每次订阅刷新重新创建。
// 不能把详情拼回列表，否则播放线路会随首页数据进入渲染进程和本地缓存。
const TTL = 45000;
const MAX_ITEMS = 100;
const MAX_BYTES = 2 * 1024 * 1024;
const scopes = new WeakMap();
const entries = new Set();
let bytes = 0;

function remove(row) {
  if (!row || !entries.delete(row)) return;
  row.group.delete(row.id);
  bytes -= row.size;
}

function prune(now) {
  for (const row of entries) {
    if (now < row.at || now - row.at >= TTL || entries.size > MAX_ITEMS || bytes > MAX_BYTES) remove(row);
    else break;
  }
}

const privateSite = /cookie|authorization|bearer|password|token|signature|api[-_]?key|secret|session/i;
const drive = /网盘|云盘|夸克|阿里|百度|天翼|迅雷|quark|alipan|aliyundrive|pan\.baidu|drive\.uc|cloud\.189|xunlei|115\.com|123pan|123865|139\.com|drive\.google|onedrive/i;
function restricted(data) {
  return data?.loginRequired || data?.needLogin || data?.error || data?.ok === false || data?.success === false ||
    Number(data?.code) >= 400 || /登录|登陆|权限|鉴权|会员|拒绝|login|unauthorized|forbidden/i.test(data?.msg || data?.message) ||
    Object.keys(data || {}).some(key => data[key] && privateSite.test(key)) ||
    privateSite.test(JSON.stringify([data?.header, data?.headers]));
}

function playable(item) {
  if (restricted(item) || item.vod_pwd || item.vod_pwd_play || item.vod_play_pan ||
      Number(item.vod_points_play) > 0 || typeof item.vod_play_url !== 'string' ||
      !item.vod_play_url || item.vod_play_url.length > 128 * 1024 ||
      drive.test(item.vod_play_from) || drive.test(item.vod_play_url)) return false;
  const groups = item.vod_play_url.split('$$$');
  if (item.vod_play_from && String(item.vod_play_from).split('$$$').length !== groups.length) return false;
  for (const group of groups) {
    if (!group.trim()) return false;
    for (const ep of group.split('#')) {
      const address = ep.slice(ep.indexOf('$') + 1).trim();
      // 短期签名、带参数的播放页和依赖凭据的线路仍走单片详情。
      if (!/^https?:\/\/[^\s/?#@]+\/[^\s?]+$/i.test(address) || !URL.canParse(address) || privateSite.test(address)) return false;
    }
  }
  return true;
}

// 仅保留显示与选集使用的字段，不保存订阅配置、响应头或其他站点私有字段。
const fields = ['vod_id','vod_name','vod_pic','vod_play_from','vod_play_url','vod_content','vod_blurb',
  'vod_actor','vod_director','vod_year','vod_area','vod_remarks','type_id','type_name','vod_lang','vod_class'];

function prepareBatch(site, base, ids, missing) {
  if (site._engine !== 'cms' || /[?@#]/.test(base) || restricted(site) ||
      privateSite.test(JSON.stringify([site.headers, site._headerRules]))) return;
  let scope = scopes.get(site);
  if (!scope) {
    scope = { group:new Map(), revision:0 };
    scopes.set(site, scope);
  }
  const { group, revision } = scope;
  const selected = new Set(ids);
  for (const id of selected) remove(group.get(id));
  return data => {
    if (scope.revision !== revision || restricted(data) || !Array.isArray(data?.list)) return;
    const now = Date.now();
    for (const item of data.list) {
      if (typeof item?.vod_id !== 'string' && !Number.isSafeInteger(item?.vod_id)) continue;
      const id = String(item.vod_id);
      if (!selected.delete(id) || typeof item?.vod_name !== 'string' || !item.vod_name.trim() ||
          !missing.get(id).every(v => v.vod_name === item.vod_name) || !playable(item)) continue;
      const body = {};
      for (const key of fields) {
        if (typeof item[key] === 'string' || Number.isFinite(item[key])) body[key] = item[key];
      }
      const json = JSON.stringify(body);
      const size = Buffer.byteLength(json);
      if (size > 160 * 1024 || /[?&](?:token|auth|sign|key|expires?|ts|secret|session|pwd|x-amz|x-oss|x-goog|access_token)[^&"]*=/i.test(json)) continue;
      remove(group.get(id));
      const row = { id, group, name:item.vod_name, json, size, at:now };
      entries.add(row);
      group.set(id, row);
      bytes += size;
      prune(now);
    }
  };
}

function preparedDetail(site, payload, refresh) {
  const scope = scopes.get(site);
  if (!scope) return;
  const id = String(payload?.id ?? '');
  const row = scope.group.get(id);
  if (refresh) {
    // 包括尚未完成的旧补图请求，防止刷新失败后又拿到旧链。
    scope.revision++;
    remove(row);
    return;
  }
  if (!row) return;
  const age = Date.now() - row.at;
  if (age < 0 || age >= TTL) return remove(row);
  if (row.name !== payload.vod_name) return;
  return { list:[JSON.parse(row.json)] };
}

module.exports = { prepareBatch, preparedDetail };
