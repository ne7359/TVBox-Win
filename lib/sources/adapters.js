'use strict';
const { httpRequest, decodeText, requestHeaders } = require('./http');
const { tryJsonParse } = require('./config');
const { parseHtml, nodeText } = require('../ext-dom');

/* ================================================================
 * CMS engine (MacCMS10 provide/vod, JSON + XML)
 * ================================================================ */
function cmsBase(api) {
  let base = String(api).trim();
  base = base.replace(/\?(ac|at)=[^&]*.*$/i, '');
  if (!/\/$/.test(base)) base += '/';
  return base;
}

function cmsRequestUrl(base, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return base + '?' + qs;
}

// CMS JSON 常用超过 Number.MAX_SAFE_INTEGER 的影片 ID；JSON.parse 会四舍五入，
// 导致详情接口按 ID 查询不到。仅在字符串外把不安全整数转成字符串再解析。
function parseJsonPreservingBigInts(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      out += c; i++;
      while (i < n) {
        const ch = text[i++];
        out += ch;
        if (ch === '\\' && i < n) { out += text[i++]; continue; }
        if (ch === '"') break;
      }
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (m) {
        const token = m[0];
        if (!/[.eE]/.test(token) && !Number.isSafeInteger(Number(token))) out += '"' + token + '"';
        else out += token;
        i += token.length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

function xmlToCmsResult(text) {
  const root = parseHtml(text);
  const classes = [];
  const list = [];
  const visit = (node) => {
    if (node.tag === 'ty' && node.attrs.id !== undefined) {
      classes.push({ type_id: node.attrs.id, type_name: nodeText(node).trim() });
    }
    if (node.tag === 'video') {
      const get = (tag) => {
        for (const c of node.children) if (c.tag === tag) return nodeText(c).trim();
        return '';
      };
      const getAll = (tag) => node.children.filter((c) => c.tag === tag).map((c) => nodeText(c).trim()).filter(Boolean);
      const videoId = get('id') || get('video_id') || get('last');
      const name = get('name');
      if (videoId && name) {
        const dts = [];
        const dds = [];
        for (const child of node.children) {
          if (child.tag !== 'dl') continue;
          for (const entry of child.children) {
            if (entry.tag !== 'dd') continue;
            const flag = entry.attrs.flag || entry.attrs.from || '';
            const value = nodeText(entry).trim();
            if (flag) dts.push(flag);
            if (value) dds.push(value);
          }
        }
        if (!dds.length) {
          dts.push(...getAll('dt'));
          dds.push(...getAll('dd'));
        }
        list.push({
          vod_id: videoId,
          vod_name: name,
          vod_pic: get('pic'),
          vod_remarks: get('note'),
          vod_play_from: dts.length ? dts.join('$$$') : get('dt'),
          vod_play_url: dds.length ? dds.join('$$$') : get('dd')
        });
      }
    }
    for (const c of node.children) visit(c);
  };
  visit(root);
  return { class: classes, list };
}

async function cmsJsonOrXml(base, params, site) {
  const url = cmsRequestUrl(base, { at: 'json', ...params });
  const r = await httpRequest(url, {
    headers: (site && site.headers) || {},
    headerRules: (site && site._headerRules) || []
  });
  if (r.statusCode >= 400) throw new Error(`源站 HTTP ${r.statusCode}`);
  const text = decodeText(r.body, r.headers).trim();
  if (text.startsWith('<')) {
    return xmlToCmsResult(text);
  }
  let obj;
  try { obj = parseJsonPreservingBigInts(text); } catch { obj = tryJsonParse(text); }
  if (!obj) throw new Error('采集接口返回非 JSON/XML 内容');
  return obj;
}

async function cmsEngineCall(site, action, payload) {
  const base = cmsBase(site._extCmsBase || site.api);
  const pg = Number(payload.pg) || 1;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    let data = await cmsJsonOrXml(base, { ac: 'list' }, site).catch(() => null);
    if (!data || !(data.class || []).length) {
      data = await cmsJsonOrXml(base, { ac: 'list', pg }, site).catch(() => ({ class: [], list: [] }));
    }
    let list = data.list || [];
    let filters = data.filters;
    if (!list.length) {
      const detail = await cmsJsonOrXml(base, { ac: 'detail', pg }, site).catch(() => null);
      if (detail && detail.list) list = detail.list;
      filters ??= detail?.filters;
    }
    return { class: data.class || [], list: list.slice(0, 60), ...(filters && { filters }) };
  }
  if (action === 'category') {
    const params = { ac: 'videolist', t: payload.tid, pg };
    if (payload.extend && typeof payload.extend === 'object') {
      for (const [k, v] of Object.entries(payload.extend)) {
        if (v !== '' && v != null) params[k] = v;
      }
    }
    let data = await cmsJsonOrXml(base, params, site).catch(() => null);
    const filters = data?.filters;
    if (!data || !(data.list || []).length) {
      data = await cmsJsonOrXml(base, { ac: 'detail', t: payload.tid, pg, ...(payload.extend || {}) }, site).catch(() => ({ list: [] }));
    }
    const out = { list: data.list || [] };
    if (data.filters || filters) out.filters = data.filters || filters;
    if (data.pagecount) out.pagecount = Number(data.pagecount);
    else if (data.total !== undefined && data.limit) out.pagecount = Math.ceil(Number(data.total) / Number(data.limit));
    return out;
  }
  if (action === 'detail') {
    const id = String(payload.id || '').split('?')[0];
    const data = await cmsJsonOrXml(base, { ac: 'detail', ids: id }, site);
    // 有些 CMS/AppYs 将登录限制放在列表外。保留明确的登录信号，避免透传整份响应。
    const detail = value => {
      const result = { list: value.list || [] };
      if (!result.list[0]?.vod_play_url) {
        const message = value.msg || value.message || value.error;
        if (value.loginRequired === true || value.needLogin === true || Number(value.code) === 401 ||
            /(?:请|需要|必须)先?登[录陆]|未登[录陆]|登录后(?:才|即)?(?:可以?|能)?(?:查看|获取|播放|观看)|login[_ ]required/i.test(message)) {
          result.loginRequired = true;
        }
      }
      return result;
    };
    const first = detail(data);
    if (first.list.length || first.loginRequired) return first;
    const alt = await cmsJsonOrXml(base, { ac: 'videolist', ids: id }, site).catch(() => null);
    return alt ? detail(alt) : first;
  }
  if (action === 'search') {
    const data = await cmsJsonOrXml(base, { ac: 'videolist', wd: payload.wd, pg }, site)
      .catch(() => cmsJsonOrXml(base, { ac: 'detail', wd: payload.wd, pg }, site));
    return { list: data.list || [] };
  }
  if (action === 'play') {
    const id = String(payload.id || '');
    if (/^https?:\/\//i.test(id)) {
      return { url: id, header: requestHeaders(id, site._headerRules || [], site.headers || {}) };
    }
    throw new Error('该影片需要网页解析播放，Web 端暂不支持此资源');
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * AppYsV2/V3 engine (generic app-collection APIs)
 * ================================================================ */
async function appysResolveBases(state, site) {
  const cached = state.appysCache.get(site.key);
  if (cached) return cached;
  const ext = site.ext;
  let bases = [];
  const resolveSingle = (u) => ({ name: site.name || u, api: u });
  try {
    if (typeof ext === 'string' && /^https?:\/\//i.test(ext)) {
      const r = await httpRequest(ext, {
        timeout: 10000,
        headers: site.headers || {},
        headerRules: site._headerRules || []
      });
      const text = decodeText(r.body, r.headers).trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        const obj = tryJsonParse(text);
        if (obj && Array.isArray(obj.sites)) {
          bases = obj.sites.slice(0, 12).map((s) => ({ name: s.name || s.api, api: s.api })).filter((s) => s.api);
        } else if (obj && typeof obj.url === 'string') {
          bases = [resolveSingle(obj.url)];
        } else if (obj && (obj.class || obj.list)) {
          bases = [resolveSingle(ext)];
        }
      } else {
        bases = [resolveSingle(ext)];
      }
    } else if (ext && typeof ext === 'object') {
      if (Array.isArray(ext.sites)) {
        bases = ext.sites.slice(0, 12).map((s) => ({ name: s.name || s.api, api: s.api })).filter((s) => s.api);
      } else if (typeof ext.url === 'string') {
        bases = [resolveSingle(ext.url)];
      } else if (typeof ext.ext === 'string' && /^https?:\/\//i.test(ext.ext)) {
        return appysResolveBases(state, { ...site, ext: ext.ext });
      }
    } else if (typeof ext === 'string' && ext) {
      bases = [resolveSingle(ext)];
    }
  } catch (e) {
    throw new Error('加载 AppYs 配置失败: ' + e.message);
  }
  if (!bases.length) throw new Error('AppYs 配置未包含可用接口');
  state.appysCache.set(site.key, bases);
  return bases;
}

async function appysEngineCall(state, site, action, payload) {
  const bases = await appysResolveBases(state, site);
  const primary = bases[0];
  const pg = Number(payload.pg) || 1;

  if (action === 'init') return { ok: true };
  if (action === 'home' || (action === 'category' && !bases.length)) {
    const data = await cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'home', payload);
    if (!(data.class || []).length && typeof site.ext === 'object' && typeof site.ext.cates === 'string') {
      data.class = site.ext.cates.split('&').map((n, i) => ({ type_id: i + 1, type_name: n }));
    }
    return data;
  }
  if (action === 'category') {
    return cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'category', payload);
  }
  if (action === 'detail') {
    const raw = String(payload.id || '');
    const sep = raw.indexOf(':');
    const idx = sep > 0 ? parseInt(raw.slice(0, sep), 10) : 0;
    const vodId = sep > 0 ? raw.slice(sep + 1) : raw;
    const base = bases[Math.min(idx, bases.length - 1)];
    const data = await cmsEngineCall({ api: base.api, headers: site.headers, _headerRules: site._headerRules }, 'detail', { id: vodId });
    return data;
  }
  if (action === 'search') {
    const wd = String(payload.wd || '');
    const jobs = bases.slice(0, 12).map((b, i) =>
      cmsEngineCall({ api: b.api, headers: site.headers, _headerRules: site._headerRules, name: b.name }, 'search', { wd, pg })
        .then((r) => (r.list || []).map((v) => ({ ...v, vod_id: `${i}:${v.vod_id}` })))
        .catch(() => [])
    );
    const lists = await Promise.all(jobs);
    return { list: lists.flat().slice(0, 200) };
  }
  if (action === 'play') {
    return cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'play', payload);
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * AppGet / getapp engine (generic app-collection APIs)
 *
 * csp_AppGet / csp_*getapp* sites carry ext in one of these shapes:
 *   { site|host: 'https://…/9.txt', dataKey|appkey, dataIv|appiv, ua }
 *   'https://…/9.txt|<key>'            (肥猫 string form)
 *   { host: 'https://app.example' }    (direct host)
 * The .txt is a host-discovery file whose body is the current API host
 * (plain URL, or JSON {domain}). The app backend itself is a MacCMS
 * instance: its standard provide/vod API answers in plain JSON
 * (verified live 2026-12-19 against 茉莉/灵虎 hosts: list/detail/search
 * with vod_play_url), so once the host is resolved the CMS engine does
 * the rest. The dataKey/appkey pair belongs to the app's encrypted
 * channel, which we do not need; it is never sent anywhere.
 * ================================================================ */
function appgetExtUrl(ext) {
  if (ext && typeof ext === 'object') {
    for (const k of ['site', 'host', 'url']) {
      if (typeof ext[k] === 'string' && /^https?:\/\//i.test(ext[k].trim())) return ext[k].trim();
    }
    return '';
  }
  if (typeof ext === 'string') {
    const head = ext.split('|')[0].trim();
    if (/^https?:\/\//i.test(head)) return head;
  }
  return '';
}

const appgetHostCache = new Map(); // extUrl -> { at, api }
const APPGET_HOST_TTL = 10 * 60 * 1000;

async function appgetResolveApi(site) {
  const extUrl = appgetExtUrl(site.ext);
  if (!extUrl) throw new Error('AppGet 站点 ext 未包含可用地址（可能是加密 ext，桌面端暂不支持）');
  const hit = appgetHostCache.get(extUrl);
  if (hit && Date.now() - hit.at < APPGET_HOST_TTL) return hit.api;
  let host = extUrl;
  // Discovery files end in .txt (or carry no path at all on an OSS/CDN
  // bucket); a bare host with a real path is already the API host.
  const looksLikeDiscovery = /\.txt(?:[?#]|$)/i.test(extUrl);
  if (looksLikeDiscovery) {
    const r = await httpRequest(extUrl, {
      timeout: 10000,
      headers: site.headers || {},
      headerRules: site._headerRules || []
    });
    if (r.statusCode >= 400) throw new Error(`AppGet 主机发现文件 HTTP ${r.statusCode}`);
    const text = decodeText(r.body, r.headers).trim();
    const obj = text.startsWith('{') ? tryJsonParse(text) : null;
    const found = (obj && (obj.domain || obj.host || obj.url)) ||
      (text.match(/https?:\/\/[^\s"'<>]+/) || [])[0] || '';
    if (!found) throw new Error('AppGet 主机发现文件未包含主机地址，站点可能已失效');
    host = found.replace(/\/+$/, '');
  }
  const api = host.replace(/\/+$/, '') + '/api.php/provide/vod/';
  appgetHostCache.set(extUrl, { at: Date.now(), api });
  return api;
}

async function appgetEngineCall(state, site, action, payload) {
  if (action === 'init') return { ok: true };
  const api = await appgetResolveApi(site);
  const ua = (site.ext && typeof site.ext === 'object' && typeof site.ext.ua === 'string' && site.ext.ua) || '';
  const headers = { ...(ua ? { 'User-Agent': ua } : {}), ...(site.headers || {}) };
  try {
    return await cmsEngineCall({ api, headers, _headerRules: site._headerRules, name: site.name }, action, payload);
  } catch (e) {
    // Host may have rotated since discovery was cached: drop and retry once.
    appgetHostCache.delete(appgetExtUrl(site.ext));
    const retryApi = await appgetResolveApi(site).catch(() => null);
    if (!retryApi || retryApi === api) {
      throw new Error('AppGet 站点接口无响应，站点可能已失效（' + ((e && e.message) || e) + '）');
    }
    return cmsEngineCall({ api: retryApi, headers, _headerRules: site._headerRules, name: site.name }, action, payload);
  }
}

module.exports = { cmsEngineCall, appysEngineCall, appgetEngineCall, appgetExtUrl };
