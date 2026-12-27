'use strict';
const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { httpRequest, decodeText, requestHeaders } = require('./http');
const { decodeBody } = require('../response-body');
const { tryJsonParse } = require('./config');
const { normalizePosters } = require('./poster');
const { prepareBatch } = require('./cms-details');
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
  let hasEmptyCollection = false;
  const visit = (node) => {
    if ((node.tag === 'list' || node.tag === 'class') &&
        node.children.every(child => child.tag === '#text' && !child.text.trim())) hasEmptyCollection = true;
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
          vod_pic: get('pic') || get('pic_url') || get('cover') || get('poster'),
          vod_remarks: get('note'),
          vod_play_from: dts.length ? dts.join('$$$') : get('dt'),
          vod_play_url: dds.length ? dds.join('$$$') : get('dd')
        });
      }
    }
    for (const c of node.children) visit(c);
  };
  visit(root);
  // 防止把 HTTP 200 的拦截页、普通网页或 XML 错误信息当作空列表。
  if (!hasEmptyCollection && !classes.length && !list.length) throw new Error('采集接口返回的 XML 格式错误');
  return { class: classes, list };
}

async function cmsJsonOrXml(base, params, site, options) {
  const url = cmsRequestUrl(base, { at: 'json', ...params });
  const r = await httpRequest(url, {
    headers: (site && site.headers) || {},
    headerRules: (site && site._headerRules) || [],
    ...options
  });
  if (r.statusCode >= 400) throw new Error(`源站 HTTP ${r.statusCode}`);
  const text = decodeText(r.body, r.headers).trim();
  let obj;
  if (text.startsWith('<')) obj = xmlToCmsResult(text);
  else {
    try { obj = parseJsonPreservingBigInts(text); } catch { obj = tryJsonParse(text); }
  }
  if (!obj) throw new Error('采集接口返回非 JSON/XML 内容');
  normalizePosters(obj.list, r.finalUrl || base, { rootRelative: true });
  return obj;
}

// MacCMS 的 ac=list 常只有片名和更新状态。按原站影片 ID 批量补图，
// 不按返回顺序匹配，也不把详情中的播放地址、分类或筛选数据混入原列表。
async function fillCmsPosters(list, base, site, timeout = 3000) {
  if (!Array.isArray(list)) return;
  const missing = new Map();
  const pictures = new Map();
  for (const item of list) {
    const key = item?.vod_id;
    if (typeof key !== 'string' && !Number.isSafeInteger(key)) continue;
    const id = String(key);
    if (!id || /[,\s]/.test(id)) continue;
    if (item.vod_pic) pictures.set(id, item.vod_pic);
    else {
      if (!missing.has(id)) missing.set(id, []);
      missing.get(id).push(item);
    }
  }
  // 每页最多补取一批，限制请求行长度。慢站和不支持批量详情的站点仍可显示原列表。
  const ids = [];
  let length = 0;
  for (const id of missing.keys()) {
    if (pictures.has(id) || id.length > 128 || !id.isWellFormed()) continue;
    length += encodeURIComponent(id).length + 3;
    if (length > 4096) break;
    ids.push(id);
  }
  if (ids.length) {
    const remember = prepareBatch(site, base, ids, missing);
    const detail = await cmsJsonOrXml(base, { ac: 'detail', ids: ids.join(',') }, site, {
      signal: AbortSignal.timeout(timeout), noRetry: true, noIpRotate: true
    }).catch(() => null);
    if (Array.isArray(detail?.list) && !detail.error && detail.success !== false && detail.ok !== false) {
      remember?.(detail);
      const requested = new Set(ids);
      for (const item of detail.list) {
        if (!item?.vod_pic || (typeof item.vod_id !== 'string' && !Number.isSafeInteger(item.vod_id))) continue;
        const id = String(item.vod_id);
        if (requested.has(id)) pictures.set(id, item.vod_pic);
      }
    }
  }
  for (const [id, items] of missing) {
    const pic = pictures.get(id);
    if (pic) for (const item of items) item.vod_pic = pic;
  }
}

// 各站支持的列表接口不同。保留已成功的响应（包括空列表），只有全部失败才报错。
async function cmsBrowse(base, site, pg, category) {
  let data, firstError;
  async function load(params) {
    try {
      const page = await cmsJsonOrXml(base, params, site);
      const list = Array.isArray(page.list) ? page.list : null;
      const classes = !category && Array.isArray(page.class) ? page.class : null;
      // MacCMS 的失败码 0 在部分兼容接口表示成功，避免误判正常空列表。
      const denied = String(page.code) === '0' && !list?.length && !classes?.length &&
        /拒绝|禁止|权限|受限|失败|异常|错误|登录|验证|频繁|限流|封禁|维护|denied|forbidden|unauthorized|error|failed/i.test(page.msg || page.message);
      if (page.code >= 400 && page.code < 600) throw new Error('采集接口返回错误码 ' + Number(page.code));
      if (denied || (page.error && page.error !== '0') || page.success === false || page.ok === false) {
        throw new Error('采集接口返回错误');
      }
      const validList = list && (list.length || category || page.class == null || classes);
      const validClasses = classes && (classes.length || page.list == null);
      if (!validList && !validClasses) throw new Error('采集接口返回的列表格式错误');
      data = {
        ...page,
        class: classes?.length ? classes : data?.class || [],
        list: list?.length ? list : data?.list || [],
        filters: category ? page.filters ?? data?.filters : data?.filters ?? page.filters
      };
    } catch (err) {
      firstError ??= err;
    }
  }
  if (category) {
    await load({ ac: 'videolist', pg, ...category });
  } else {
    await load({ ac: 'list' });
    if (!data?.class.length) await load({ ac: 'list', pg });
  }
  if (!data?.list.length) await load({ ac: 'detail', pg, ...category });
  if (!data) throw firstError;
  return data;
}

async function cmsEngineCall(site, action, payload) {
  const base = cmsBase(site._extCmsBase || site.api);
  const pg = Number(payload.pg) || 1;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    const { class: classes, list, filters } = await cmsBrowse(base, site, pg);
    const visible = list.slice(0, 60);
    // 整页仅简略字段时详情响应可能较大。分类及多站搜索仍用原来的短时限。
    await fillCmsPosters(visible, base, site, visible.some(v => v?.vod_pic) ? 3000 : 5000);
    return { class: classes, list: visible, ...(filters && { filters }) };
  }
  if (action === 'category') {
    const data = await cmsBrowse(base, site, pg, { t: payload.tid, ...payload.extend });
    await fillCmsPosters(data.list, base, site);
    const out = { list: data.list };
    if (data.filters) out.filters = data.filters;
    if (data.pagecount) out.pagecount = Number(data.pagecount);
    else if (data.total !== undefined && data.limit) out.pagecount = Math.ceil(Number(data.total) / Number(data.limit));
    return out;
  }
  if (action === 'detail') {
    const id = String(payload.id ?? '').split('?')[0];
    // 播放器冷启动已有一次受控重试。两种详情格式共用本次预算，避免与 HTTP
    // 客户端的通用重试叠加。手动刷新和其他调用仍沿用原有网络策略。
    const opening = site._engine === 'cms' && [1, 2].includes(payload.openAttempt);
    const options = opening ? {
      signal: AbortSignal.timeout(payload.openAttempt === 1 ? 6500 : 12000),
      noRetry:true, noIpRotate:true
    } : undefined;
    const data = await cmsJsonOrXml(base, { ac: 'detail', ids: id }, site, options)
      .catch(err => {
        if (options?.signal.aborted) throw Error('获取选集超时');
        throw err;
      });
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
    const alt = await cmsJsonOrXml(base, { ac: 'videolist', ids: id }, site, options).catch(() => null);
    return alt ? detail(alt) : first;
  }
  if (action === 'search') {
    const data = await cmsJsonOrXml(base, { ac: 'videolist', wd: payload.wd, pg }, site)
      .catch(() => cmsJsonOrXml(base, { ac: 'detail', wd: payload.wd, pg }, site));
    await fillCmsPosters(data.list, base, site);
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
  if (action === 'home') {
    // 部分 AppYs 只提供固定分类和分类接口，首页不可用时仍可进入这些分类。
    const cates = typeof site.ext?.cates === 'string' ? site.ext.cates.trim() : '';
    const data = await cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'home', payload)
      .catch(err => {
        if (!cates) throw err;
        return { class: [], list: [] };
      });
    if (!data.class.length && cates) {
      data.class = cates.split('&').map((n, i) => ({ type_id: i + 1, type_name: n }));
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

/* ================================================================
 * Dida （嘀嗒影视 csp_Dida) engine
 * ext: { site: ['https://www.didahd.xyz/'] } — a MacCMS HTML site.
 * Many MacCMS sites also expose the standard provide/vod API, so try
 * that first; if it does not answer, scrape the standard MacCMS page
 * shapes (/vodtype/, /voddetail/, /vodplay/, /vodsearch/ and the
 * /index.php/vod/... equivalents). Play pages carry player_aaaa JSON
 * with the direct stream URL.
 * ================================================================ */
function didaBase(ext) {
  const raw = ext && typeof ext === 'object'
    ? (Array.isArray(ext.site) ? ext.site[0] : (ext.site || ext.host || ext.url))
    : (typeof ext === 'string' ? ext.split('|')[0] : '');
  const s = String(raw || '').trim();
  return /^https?:\/\//i.test(s) ? s.replace(/\/+$/, '') : '';
}

const didaModeCache = new Map(); // base -> { at, cms:boolean }
async function didaFetch(site, url) {
  const r = await httpRequest(url, {
    timeout: 15000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', ...(site.headers || {}) },
    headerRules: site._headerRules || []
  });
  if (r.statusCode >= 400) throw new Error(`嘀嗒影视 HTTP ${r.statusCode}`);
  return decodeText(r.body, r.headers);
}

function didaAbs(base, href) {
  try { return new URL(href, base + '/').href; } catch { return href; }
}

// Parse a MacCMS list/home page: category links + voddetail cards.
function didaParseList(html, base) {
  const root = parseHtml(html);
  const classes = [];
  const list = [];
  const seenClass = new Set();
  const seenVod = new Set();
  const walk = (node, img, titleAttr) => {
    let curImg = img;
    let curTitle = titleAttr;
    if (node.tag === 'img') {
      curImg = node.attrs['data-src'] || node.attrs['data-original'] || node.attrs.src || curImg;
      curTitle = node.attrs.alt || curTitle;
    }
    if (node.tag === 'a' && node.attrs.href) {
      const href = node.attrs.href;
      const text = nodeText(node).trim();
      const cm = href.match(/vodtype\/(\d+)(?:-\d+)?\.html/i) || href.match(/vod\/type\/id\/(\d+)/i) || href.match(/\/list\/(\d+)(?:-\d+)?\.html/i) || href.match(/\/type\/(\d+)\.html/i);
      if (cm && text && text.length <= 12 && !seenClass.has(cm[1])) {
        seenClass.add(cm[1]);
        classes.push({ type_id: cm[1], type_name: text });
      }
      const vm = href.match(/voddetail\/(\d+)\.html/i) || href.match(/vod\/detail\/id\/(\d+)/i) || href.match(/\/(?:play|detail|vod)\/(\d+)\.html/i);
      if (vm && !seenVod.has(vm[1])) {
        // find img/title inside this anchor
        let pic = curImg || '';
        let name = node.attrs.title || curTitle || '';
        const inner = (n) => {
          if (n.tag === 'img') {
            pic = pic || n.attrs['data-src'] || n.attrs['data-original'] || n.attrs.src || '';
            name = name || n.attrs.alt || '';
          }
          for (const c of n.children || []) inner(c);
        };
        inner(node);
        name = (name || text).trim();
        if (name) {
          seenVod.add(vm[1]);
          list.push({ vod_id: vm[1], vod_name: name, vod_pic: pic ? didaAbs(base, pic) : '', vod_remarks: '' });
        }
      }
    }
    for (const c of node.children || []) walk(c, curImg, curTitle);
  };
  walk(root, '', '');
  return { class: classes, list };
}

// Parse a MacCMS detail page: title/pic + play lines (vodplay links
// grouped by line index). Returns a CMS-shaped detail item.
function didaParseDetail(html, base, id) {
  const root = parseHtml(html);
  let name = '';
  let pic = '';
  const lines = new Map(); // sid -> [name$url]
  const walk = (node) => {
    if (node.tag === 'h1' && !name) name = nodeText(node).trim();
    if (node.tag === 'img' && !pic) {
      const src = node.attrs['data-src'] || node.attrs['data-original'] || node.attrs.src || '';
      if (src && !/logo|icon/i.test(src)) pic = src;
    }
    if (node.tag === 'a' && node.attrs.href) {
      const m = node.attrs.href.match(/vodplay\/(\d+)-(\d+)-(\d+)\.html/i) ||
        node.attrs.href.match(/vod\/play\/id\/(\d+)\/sid\/(\d+)\/nid\/(\d+)/i) ||
        node.attrs.href.match(/\/play\/(\d+)-(\d+)-(\d+)\.html/i);
      if (m && m[1] === String(id)) {
        const ep = nodeText(node).trim() || ('第' + m[3] + '集');
        if (!lines.has(m[2])) lines.set(m[2], []);
        const entry = ep + '$' + didaAbs(base, node.attrs.href);
        if (!lines.get(m[2]).includes(entry)) lines.get(m[2]).push(entry);
      }
    }
    for (const c of node.children || []) walk(c);
  };
  walk(root);
  if (!name) {
    const tm = html.match(/<title>([^<]+)<\/title>/i);
    name = tm ? tm[1].split(/[-_|]/)[0].trim() : '嘀嗒影视';
  }
  const sids = [...lines.keys()].sort((a, b) => Number(a) - Number(b));
  return {
    vod_id: String(id), vod_name: name, vod_pic: pic ? didaAbs(base, pic) : '',
    vod_play_from: sids.map((s, i) => '线路' + (i + 1)).join('$$$'),
    vod_play_url: sids.map(s => lines.get(s).join('#')).join('$$$')
  };
}

function didaParsePlay(html) {
  const pm = html.match(/player_aaaa\s*=\s*(\{[\s\S]*?\})\s*</) || html.match(/player_aaaa\s*=\s*(\{[^<]*\})/);
  if (pm) {
    const obj = tryJsonParse(pm[1]);
    if (obj && obj.url) {
      let url = String(obj.url);
      if (obj.encrypt === 1) { try { url = decodeURIComponent(url); } catch {} }
      if (obj.encrypt === 2) {
        try { url = decodeURIComponent(Buffer.from(url, 'base64').toString('utf8')); } catch {}
      }
      if (/^https?:\/\//i.test(url)) return url;
    }
  }
  const mm = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/i);
  return mm ? mm[0] : '';
}

async function didaCallBase(site, action, payload, base) {
  const pg = Number(payload.pg) || 1;
  // Prefer the standard CMS API when the site exposes it.
  const mode = didaModeCache.get(base);
  if (!mode || Date.now() - mode.at > 10 * 60 * 1000 || mode.cms) {
    try {
      const cmsSite = { api: base + '/api.php/provide/vod/', headers: site.headers, _headerRules: site._headerRules, name: site.name };
      const probeAction = action === 'play' ? 'home' : action;
      const out = await cmsEngineCall(cmsSite, probeAction, payload);
      const useful = action === 'play' ? true
        : ((out.class || []).length > 0 || (out.list || []).length > 0);
      if (useful) {
        didaModeCache.set(base, { at: Date.now(), cms: true });
        if (action !== 'play') return out;
        // play: episode id is a vodplay page URL from HTML detail, or a
        // direct stream URL from CMS detail — cms play handles the latter.
        if (/vodplay|vod\/play/i.test(String(payload.id || ''))) throw new Error('html-play');
        return cmsEngineCall(cmsSite, 'play', payload);
      }
      didaModeCache.set(base, { at: Date.now(), cms: false });
    } catch (e) {
      if (action === 'play' && /vodplay|vod\/play/i.test(String(payload.id || ''))) {
        // fall through to HTML play below
      } else if (mode && mode.cms && action !== 'play') {
        throw new Error('嘀嗒影视接口无响应，站点可能已失效（' + ((e && e.message) || e) + '）');
      } else {
        didaModeCache.set(base, { at: Date.now(), cms: false });
      }
    }
  }
  // HTML fallback (standard MacCMS page shapes).
  if (action === 'home') {
    const html = await didaFetch(site, base + '/');
    const { class: classes, list } = didaParseList(html, base);
    return { class: classes, list: list.slice(0, 60) };
  }
  if (action === 'category') {
    const tid = String(payload.tid || '').replace(/[^\d]/g, '');
    const urls = [`${base}/vodtype/${tid}-${pg}.html`, `${base}/list/${tid}-${pg}.html`, `${base}/index.php/vod/type/id/${tid}/page/${pg}.html`];
    let lastErr;
    for (const u of urls) {
      try {
        const { list } = didaParseList(await didaFetch(site, u), base);
        if (list.length) return { list };
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    return { list: [] };
  }
  if (action === 'detail') {
    const id = String(payload.id || '').split('?')[0].replace(/[^\d]/g, '');
    const urls = [`${base}/voddetail/${id}.html`, `${base}/play/${id}.html`, `${base}/index.php/vod/detail/id/${id}.html`];
    let lastErr;
    for (const u of urls) {
      try {
        const item = didaParseDetail(await didaFetch(site, u), base, id);
        if (item.vod_play_url) return { list: [item] };
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    return { list: [] };
  }
  if (action === 'search') {
    const wd = encodeURIComponent(String(payload.wd || ''));
    const urls = [`${base}/vodsearch/${wd}----------${pg}---.html`,
      `${base}/search--------------.html?wd=${wd}`,
      `${base}/index.php/vod/search/page/${pg}/wd/${wd}.html`];
    let lastErr;
    for (const u of urls) {
      try {
        const { list } = didaParseList(await didaFetch(site, u), base);
        if (list.length) return { list };
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    return { list: [] };
  }
  if (action === 'play') {
    const id = String(payload.id || '');
    if (/^https?:\/\//i.test(id) && /\.(?:m3u8|mp4|mkv)(?:[?#]|$)/i.test(id)) {
      return { url: id, header: requestHeaders(id, site._headerRules || [], site.headers || {}) };
    }
    const pageUrl = /^https?:\/\//i.test(id) ? id : didaAbs(base, id);
    const url = didaParsePlay(await didaFetch(site, pageUrl));
    if (!url) throw new Error('嘀嗒影视播放页未找到播放地址，站点可能已改版或失效');
    return { url, header: requestHeaders(url, site._headerRules || [], site.headers || {}) };
  }
  throw new Error('未知操作: ' + action);
}

// MacCMS HTML 站（嘀嗒/打工人/在线之家）：ext.site 或类名默认域名（可多个，
// 域名常换，逐个试到能用的为止并缓存）。
const didaWorkingBase = new Map();
async function didaEngineCall(site, action, payload) {
  if (action === 'init') return { ok: true };
  const bases = (site._maccmsBases && site._maccmsBases.length)
    ? site._maccmsBases : [didaBase(site.ext)].filter(Boolean);
  if (!bases.length) throw new Error('站点 ext 未包含地址');
  const key = site.key || site.name || bases[0];
  const ordered = [...bases].sort((a, b) =>
    (b === didaWorkingBase.get(key)) - (a === didaWorkingBase.get(key)));
  let lastErr;
  for (const base of ordered) {
    try {
      const out = await didaCallBase(site, action, payload, base);
      const useful = action === 'play' ? !!(out && out.url)
        : ((out.class || []).length > 0 || (out.list || []).length > 0);
      if (useful || ordered.length === 1) { didaWorkingBase.set(key, base); return out; }
      lastErr = new Error('站点无数据');
    } catch (e) { lastErr = e; }
  }
  throw new Error((site.name || '站点') + ' 无响应，站点可能已失效或换域名（' +
    ((lastErr && lastErr.message) || lastErr) + '）');
}

/* ================================================================
 * PornHub (csp_PornHub) engine — no corpus equivalent.
 * ext.host gives the current domain (rotates). Standard page shapes:
 *   /video?c=<cate>&page=<pg>   category list
 *   /video/search?search=<wd>   search
 *   /view_video.php?viewkey=<k> detail/play (flashvars mediaDefinitions)
 * ================================================================ */
function phParseList(html, base) {
  const root = parseHtml(html);
  const list = [];
  const seen = new Set();
  const walk = (node) => {
    if (node.tag === 'a' && node.attrs.href) {
      const m = node.attrs.href.match(/viewkey=([A-Za-z0-9]+)/);
      if (m && !seen.has(m[1])) {
        let pic = '';
        let name = node.attrs.title || '';
        const inner = (n) => {
          if (n.tag === 'img') {
            pic = pic || n.attrs['data-src'] || n.attrs['data-thumb_url'] || n.attrs.src || '';
            name = name || n.attrs.alt || '';
          }
          for (const c of n.children || []) inner(c);
        };
        inner(node);
        name = (name || nodeText(node)).trim();
        if (name) {
          seen.add(m[1]);
          list.push({ vod_id: m[1], vod_name: name, vod_pic: pic ? didaAbs(base, pic) : '', vod_remarks: '' });
        }
      }
    }
    for (const c of node.children || []) walk(c);
  };
  walk(root);
  return list;
}

function phParsePlay(html) {
  const fm = html.match(/flashvars_\d+\s*=\s*(\{[\s\S]*?\});/);
  if (fm) {
    const obj = tryJsonParse(fm[1]);
    const defs = obj && Array.isArray(obj.mediaDefinitions) ? obj.mediaDefinitions : [];
    const usable = defs.filter(d => d && d.videoUrl && /\.m3u8/i.test(d.videoUrl));
    usable.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
    if (usable.length) return usable[0].videoUrl;
    const any = defs.find(d => d && d.videoUrl);
    if (any) return any.videoUrl;
  }
  const mm = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/i);
  return mm ? mm[0].replace(/\\\//g, '/') : '';
}

const PH_CLASSES = [
  ['new', '最新'], ['mv', '最多观看'], ['c3', 'Amateur'], ['c29', 'MILF'],
  ['c35', 'Anal'], ['c1', 'Asian'], ['c13', 'Blowjob'], ['c27', 'Lesbian'],
  ['c17', 'Ebony'], ['c79', 'College'], ['c28', 'Mature'], ['c21', 'Hardcore'],
  ['c111', '日本'], ['c103', '韩国']
];

async function pornhubEngineCall(site, action, payload) {
  if (action === 'init') return { ok: true };
  // 1.9.7 按 Java 版校准：ext {host,cookie}/JSON 串/裸 host、默认 cookie、
  // new/mv/c{ID} 分类、详情抓页列全部清晰度、get_media 二层展开。
  // 默认域名保留 cn（用户现有配置 ext.host 优先，Java 版默认 www）。
  const cfg = adultConfig(site, 'https://cn.pornhub.com', 'age_verified=1; platform=pc');
  if (site._maccmsBases && site._maccmsBases[0] &&
      !(site.ext && typeof site.ext === 'object' && site.ext.host)) {
    cfg.host = String(site._maccmsBases[0]).replace(/\/+$/, '');
  }
  const pg = Math.max(1, Number(payload.pg) || 1);
  const fetchPage = (url) => adultFetch(site, cfg, url);
  if (action === 'home') {
    const list = phParseList(await fetchPage(cfg.host + '/video?page=' + pg), cfg.host);
    return { class: PH_CLASSES.map(([type_id, type_name]) => ({ type_id, type_name })),
      list: list.slice(0, 60) };
  }
  if (action === 'category') {
    const tid = String(payload.tid || 'new');
    const url = tid === 'new' ? cfg.host + '/video?o=cm&page=' + pg
      : tid === 'mv' ? cfg.host + '/video?o=mv&page=' + pg
      : cfg.host + '/video?c=' + tid.replace(/[^\d]/g, '') + '&page=' + pg;
    return { list: phParseList(await fetchPage(url), cfg.host), page: pg, pagecount: 999 };
  }
  if (action === 'search') {
    const wd = encodeURIComponent(String(payload.wd || '').trim()).replace(/%20/g, '+');
    const list = phParseList(await fetchPage(
      cfg.host + '/video/search?search=' + wd + '&page=' + pg), cfg.host);
    return { list, page: pg, pagecount: 999 };
  }
  if (action === 'detail' || action === 'play') {
    const id = String(payload.id || '');
    if (action === 'play' && /^https?:\/\//i.test(id) && /\.(m3u8|mp4)/i.test(id)) {
      const referer = adultLastDetail.get(engineSiteKey(site)) || cfg.host + '/';
      return { url: id, parse: 0, header: adultHeaders(cfg, referer) };
    }
    const detailUrl = /^https?:\/\//i.test(id) ? id
      : cfg.host + '/view_video.php?viewkey=' + encodeURIComponent(id);
    adultLastDetail.set(engineSiteKey(site), detailUrl);
    const html = await fetchPage(detailUrl);
    if (action === 'play') {
      const url = phParsePlay(html);
      if (!url || !/\.(m3u8|mp4)/i.test(url)) {
        throw new Error('PornHub 播放页未找到播放地址，站点可能已改版或需验证');
      }
      return { url, parse: 0, header: adultHeaders(cfg, detailUrl) };
    }
    const plays = adultPlays(cfg);
    const flash = adultJsonAfter(html, /flashvars_\d+\s*=\s*/);
    const defs = flash && Array.isArray(flash.mediaDefinitions) ? flash.mediaDefinitions : [];
    const addDefs = async (arr, depth) => {
      for (const d of arr || []) {
        if (!d || !d.videoUrl) continue;
        const q = Array.isArray(d.quality) ? d.quality[0] : d.quality;
        const qn = Number(String(q || '').replace(/[^\d]/g, '')) || 0;
        const isHls = /hls/i.test(d.format || '') || /\.m3u8/i.test(d.videoUrl);
        if (/\.(m3u8|mp4)/i.test(d.videoUrl)) {
          plays.add(qn ? qn + 'P' + (isHls ? ' HLS' : '') : (isHls ? 'HLS' : 'MP4'), d.videoUrl);
        } else if (depth < 1) {
          try {
            const second = tryJsonParse(await fetchPage(adultAbs(cfg, d.videoUrl)));
            if (Array.isArray(second)) await addDefs(second, depth + 1);
          } catch { /* get_media 展开失败忽略 */ }
        }
      }
    };
    await addDefs(defs, 0);
    if (!plays.size) adultMediaFallback(html, cfg, plays, 12);
    if (!plays.size) throw new Error('PornHub 详情未找到播放地址，站点可能已改版或需验证');
    return { list: [adultDetailItem(html, cfg, detailUrl, 'PORNHUB', plays)] };
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * Porntrex (csp_Porntrex) / XVideos (csp_Xvideos) engines.
 * JS re-implementation of the user's Java spiders (same site
 * shapes): ext may be {host, cookie}, a JSON string, or a bare
 * host string; host rotates, cookie defaults to age-verified.
 * Play URLs are direct links that check Referer, so the detail
 * page URL is remembered per site and sent as Referer on play.
 * ================================================================ */
const ADULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const adultLastDetail = new Map(); // siteKey -> detail page URL

function adultConfig(site, defaultHost, defaultCookie) {
  let host = defaultHost;
  let cookie = '';
  let ext = site && site.ext;
  if (typeof ext === 'string') ext = tryJsonParse(ext.trim()) || ext.trim();
  if (ext && typeof ext === 'object') {
    if (/^https?:\/\//i.test(ext.host || '')) host = String(ext.host).replace(/\/+$/, '');
    if (typeof ext.cookie === 'string') cookie = ext.cookie;
  } else if (typeof ext === 'string' && /^https?:\/\//i.test(ext)) {
    host = ext.replace(/\/+$/, '');
  }
  return { host, cookie: cookie || defaultCookie };
}

function adultHeaders(cfg, referer) {
  return {
    'User-Agent': ADULT_UA,
    Referer: referer || cfg.host + '/',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    ...(cfg.cookie ? { Cookie: cfg.cookie } : {})
  };
}

async function adultFetch(site, cfg, url) {
  const get = async (u) => {
    const r = await httpRequest(u, {
      timeout: 15000,
      headers: { ...adultHeaders(cfg), ...(site.headers || {}) },
      headerRules: site._headerRules || []
    });
    if (r.statusCode >= 400) throw new Error('HTTP ' + r.statusCode);
    return decodeText(r.body, r.headers);
  };
  let html = '';
  let firstErr;
  try { html = await get(url); } catch (e) { firstErr = e; }
  if (!html || html.length < 500) {
    // www 与裸域名互为兜底，有些地区只有一边能通
    const alt = url.includes('://www.')
      ? url.replace('://www.', '://')
      : url.replace('://', '://www.');
    try {
      const retry = await get(alt);
      if (retry.length > html.length) html = retry;
    } catch (e) { if (!html) throw firstErr || e; }
  }
  if (!html) throw firstErr || new Error('站点无响应');
  return html;
}

function adultAbs(cfg, url) {
  const s = String(url || '').replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
  if (!s) return '';
  try { return new URL(s, cfg.host + '/').href; } catch { return s; }
}

function adultWalk(node, fn) {
  fn(node);
  for (const c of node.children || []) adultWalk(c, fn);
}
function adultHasClass(node, names) {
  const cls = String((node.attrs && node.attrs.class) || '').split(/\s+/);
  return names.some((n) => cls.includes(n));
}
function adultFirst(node, pred) {
  let found = null;
  adultWalk(node, (n) => { if (!found && n !== node && pred(n)) found = n; });
  return found;
}
function adultMeta(html, prop) {
  const root = parseHtml(html);
  const m = adultFirst(root, (n) => n.tag === 'meta' &&
    (n.attrs.property === prop || n.attrs.name === prop));
  return m ? String(m.attrs.content || '').trim() : '';
}

// 列表卡片：锚点命中视频页链接后向上找卡片容器取封面/标题/时长，
// 卡片结构变化时退化为直接扫描所有视频链接（与 Java 版兜底一致）。
function adultParseList(html, cfg, hrefRe, cardClasses) {
  const root = parseHtml(html);
  const list = [];
  const seen = new Set();
  adultWalk(root, (node) => {
    if (node.tag !== 'a' || !node.attrs.href || !hrefRe.test(node.attrs.href)) return;
    const href = adultAbs(cfg, node.attrs.href);
    if (!href || seen.has(href)) return;
    let card = node;
    for (let p = node.parent, i = 0; p && i < 6; p = p.parent, i++) {
      if (adultHasClass(p, cardClasses)) { card = p; break; }
    }
    const img = adultFirst(card, (n) => n.tag === 'img');
    let pic = '';
    if (img) {
      for (const attr of ['data-src', 'data-thumb_url', 'data-original',
        'data-lazy-src', 'data-mediabook', 'src']) {
        const v = String(img.attrs[attr] || '').trim();
        if (v && !/blank/i.test(v) && !v.startsWith('data:')) { pic = v; break; }
      }
      if (!pic && img.attrs.srcset) pic = img.attrs.srcset.split(',')[0].trim().split(/\s+/)[0];
    }
    const titleEl = adultFirst(card, (n) => n.tag === 'a' &&
      adultHasClass(n.parent || {}, ['title', 'inf', 'video-title', 'video-thumb-info__name', 'n']));
    const anyTitle = adultFirst(card, (n) => n.tag === 'a' && n.attrs.title);
    let name = (titleEl && (titleEl.attrs.title || nodeText(titleEl))) ||
      node.attrs.title || node.attrs['aria-label'] ||
      (anyTitle && anyTitle.attrs.title) ||
      (img && (img.attrs.alt || img.attrs.title || img.attrs['data-title'])) || nodeText(node);
    name = String(name || '').trim();
    const dur = adultFirst(card, (n) =>
      adultHasClass(n, ['durations', 'duration', 'video-item-duration', 'video-duration',
        'video-thumb__duration', 'length', 'time', 'l', 'bg']) ||
      (n.attrs && (n.attrs['data-role'] === 'video-duration' ||
        n.attrs['data-testid'] === 'video-item-length')));
    if (!name) return;
    seen.add(href);
    list.push({
      vod_id: href, vod_name: name,
      vod_pic: pic ? adultAbs(cfg, pic) : '',
      vod_remarks: dur ? nodeText(dur).trim() : ''
    });
  });
  return list;
}

const PORNTREX_CLASSES = [
  ['latest-updates', '最新'], ['top-rated', '评分最高'], ['most-popular', '最热门'],
  ['categories/milf', 'MILF'], ['categories/anal', 'Anal'], ['categories/blowjob', 'Blowjob'],
  ['categories/asian', 'Asian'], ['categories/ebony', 'Ebony'], ['categories/college', 'College'],
  ['categories/lesbian', 'Lesbian'], ['categories/hardcore', 'Hardcore']
];

function porntrexParseDetail(html, cfg, url) {
  const plays = new Map();
  const flash = /video(_alt)?_url(\d*)\s*:\s*['"]([^'"]+get_file[^'"]+)['"][\s\S]{0,300}?video\1_url\2_text\s*:\s*['"]([^'"]*)['"]/g;
  let m;
  while ((m = flash.exec(html))) plays.set(m[4] || '播放', adultAbs(cfg, m[3]));
  if (!plays.size) {
    const any = /video(?:_alt)?_url\d*\s*:\s*['"]([^'"]+get_file[^'"]+)['"]/g;
    let i = 1;
    while ((m = any.exec(html))) plays.set('线路' + (i++), adultAbs(cfg, m[1]));
  }
  if (!plays.size) {
    const gf = /['"](https?:\/\/[^'"]+\/get_file\/[^'"]+)['"]/g;
    let i = 1;
    while ((m = gf.exec(html))) plays.set('线路' + (i++), adultAbs(cfg, m[1]));
  }
  if (!plays.size) {
    const og = adultMeta(html, 'og:video') || adultMeta(html, 'og:video:url');
    if (og) plays.set('播放', adultAbs(cfg, og));
  }
  return {
    vod_id: url,
    vod_name: adultMeta(html, 'og:title') || 'Porntrex',
    vod_pic: adultAbs(cfg, adultMeta(html, 'og:image')),
    vod_play_from: 'Porntrex',
    vod_play_url: [...plays].map(([n, u]) => n + '$' + u).join('#')
  };
}

async function porntrexEngineCall(site, action, payload) {
  if (action === 'init') return { ok: true };
  const cfg = adultConfig(site, 'https://www.porntrex.com', 'age_verified=1; kt_tcookie=1');
  const pg = Math.max(1, Number(payload.pg) || 1);
  const parse = (html) => adultParseList(html, cfg, /\/video\//,
    ['video-item', 'item', 'thumb-item']);
  if (action === 'home') {
    const list = parse(await adultFetch(site, cfg, cfg.host + '/latest-updates/'));
    return { class: PORNTREX_CLASSES.map(([type_id, type_name]) => ({ type_id, type_name })), list };
  }
  if (action === 'category') {
    const tid = String(payload.tid || 'latest-updates').replace(/^\/+|\/+$/g, '');
    const list = parse(await adultFetch(site, cfg,
      cfg.host + '/' + tid + '/' + (pg > 1 ? pg + '/' : '')));
    return { list, page: pg, pagecount: 999 };
  }
  if (action === 'search') {
    const wd = encodeURIComponent(String(payload.wd || '').trim());
    const list = parse(await adultFetch(site, cfg,
      cfg.host + '/search/' + wd + '/' + (pg > 1 ? pg + '/' : '')));
    return { list, page: pg, pagecount: 999 };
  }
  if (action === 'detail') {
    const url = adultAbs(cfg, payload.id);
    adultLastDetail.set(engineSiteKey(site), url);
    const item = porntrexParseDetail(await adultFetch(site, cfg, url), cfg, url);
    if (!item.vod_play_url) throw new Error('Porntrex 详情未找到播放地址，站点可能已改版或需验证');
    return { list: [item] };
  }
  if (action === 'play') {
    const referer = adultLastDetail.get(engineSiteKey(site)) || cfg.host + '/';
    return { url: adultAbs(cfg, payload.id), parse: 0, header: adultHeaders(cfg, referer) };
  }
  throw new Error('未知操作: ' + action);
}

const XVIDEOS_CLASSES = [
  ['new', '最新'], ['tags/milf', 'MILF'], ['tags/anal', 'Anal'], ['tags/blowjob', 'Blowjob'],
  ['tags/asian', 'Asian'], ['tags/ebony', 'Ebony'], ['tags/college', 'College'],
  ['tags/lesbian', 'Lesbian'], ['tags/hardcore', 'Hardcore'], ['tags/amateur', 'Amateur']
];

function xvideosParseDetail(html, cfg, url) {
  const plays = new Map();
  const pick = (re, name) => {
    const m = html.match(re);
    if (m) plays.set(name, adultAbs(cfg, m[1]));
  };
  pick(/setVideoHLS\(\s*['"]([^'"]+)['"]/, 'HLS');
  pick(/setVideoUrlHigh\(\s*['"]([^'"]+)['"]/, '高清');
  pick(/setVideoUrlLow\(\s*['"]([^'"]+)['"]/, '标清');
  if (!plays.size) {
    const og = adultMeta(html, 'og:video') || adultMeta(html, 'og:video:url') ||
      (html.match(/<video[^>]*\ssrc=["']([^"']+)["']/i) || [])[1] ||
      (html.match(/<source[^>]*\ssrc=["']([^"']+)["']/i) || [])[1];
    if (og) plays.set('播放', adultAbs(cfg, og));
  }
  const thumb = html.match(/setThumbUrl\(\s*['"]([^'"]+)['"]/);
  const h1 = adultFirst(parseHtml(html), (n) => n.tag === 'h1' || n.tag === 'h2');
  return {
    vod_id: url,
    vod_name: adultMeta(html, 'og:title') || (h1 && nodeText(h1).trim()) || 'XVideos',
    vod_pic: adultAbs(cfg, adultMeta(html, 'og:image') || (thumb && thumb[1]) || ''),
    vod_play_from: 'XVIDEOS',
    vod_play_url: [...plays].map(([n, u]) => n + '$' + u).join('#')
  };
}

async function xvideosEngineCall(site, action, payload) {
  if (action === 'init') return { ok: true };
  const cfg = adultConfig(site, 'https://www.xvideos.com', 'age_verified=1');
  const pg = Math.max(1, Number(payload.pg) || 1);
  const parse = (html) => adultParseList(html, cfg, /\/video[./]/, ['thumb-block']);
  if (action === 'home') {
    const list = parse(await adultFetch(site, cfg, cfg.host + '/'));
    return { class: XVIDEOS_CLASSES.map(([type_id, type_name]) => ({ type_id, type_name })), list };
  }
  if (action === 'category') {
    const tid = String(payload.tid || 'new').replace(/^\/+|\/+$/g, '');
    const url = tid === 'new'
      ? (pg <= 1 ? cfg.host + '/' : cfg.host + '/new/' + (pg - 1))
      : cfg.host + '/' + tid + '/' + pg;
    return { list: parse(await adultFetch(site, cfg, url)), page: pg, pagecount: 999 };
  }
  if (action === 'search') {
    const wd = encodeURIComponent(String(payload.wd || '').trim());
    const list = parse(await adultFetch(site, cfg,
      cfg.host + '/?k=' + wd + '&p=' + (pg - 1)));
    return { list, page: pg, pagecount: 999 };
  }
  if (action === 'detail') {
    const url = adultAbs(cfg, payload.id);
    adultLastDetail.set(engineSiteKey(site), url);
    const item = xvideosParseDetail(await adultFetch(site, cfg, url), cfg, url);
    if (!item.vod_play_url) throw new Error('XVideos 详情未找到播放地址，站点可能已改版或需验证');
    return { list: [item] };
  }
  if (action === 'play') {
    const referer = adultLastDetail.get(engineSiteKey(site)) || cfg.host + '/';
    return { url: adultAbs(cfg, payload.id), parse: 0, header: adultHeaders(cfg, referer) };
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * PornZooVideos (csp_PornZooVideos) engine.
 * 按用户提供的 Java 爬虫（安卓手机/电视实测可用）逻辑对齐重写：
 * 老版 API 结构，不是 KVS——栏目 /newest/ /best/ /long/，分页
 * /{栏目}/{页码}/；搜索 /s/{关键词}/{页码}/（站点拒绝带 query
 * string，关键词必须放路径）；详情 /film/{slug}.html，mp4 直链在
 * video 子域带签名参数（有时效，详情实时抓）；默认域名无 www，
 * 不带 cookie，播放 Referer 为站点首页。
 * ext 可选 {host, cookie} / JSON 串 / 裸 host 字符串。
 * ================================================================ */
const PORNZOO_CLASSES = [
  ['newest', '最新'], ['best', '评分最高'], ['long', '最长']
];

// 列表卡片：a[href*=/film/] 内含 img（alt=标题，data-src/src=封面），
// 卡片文本为拼接的「评分%时长」（如 62%00:50），按 href 去重。
function pornzooParseList(html, cfg) {
  const root = parseHtml(html || '');
  const list = [];
  const seen = new Set();
  adultWalk(root, (node) => {
    if (node.tag !== 'a' || !String(node.attrs.href || '').includes('/film/')) return;
    const href = adultAbs(cfg, node.attrs.href);
    if (!href || seen.has(href)) return;
    seen.add(href);
    const img = adultFirst(node, (n) => n.tag === 'img');
    let title = '';
    let pic = '';
    if (img) {
      title = String(img.attrs.alt || '').trim();
      const src = img.attrs['data-src'] || img.attrs.src || '';
      if (src && !src.startsWith('data:')) pic = adultAbs(cfg, src);
    }
    if (!title) {
      title = (node.children || [])
        .filter((c) => c.tag === '#text').map((c) => c.text || '').join('').trim();
    }
    if (!title) return;
    const text = nodeText(node);
    const rating = (text.match(/(\d{1,3})%/) || [])[1];
    const duration = (text.match(/(\d{1,2}:\d{2}(?::\d{2})?)/) || [])[1];
    list.push({
      vod_id: href, vod_name: title, vod_pic: pic,
      vod_remarks: [rating && rating + '%', duration].filter(Boolean).join(' ')
    });
  });
  return list;
}

function pornzooParseDetail(html, cfg, url) {
  const page = String(html || '');
  // mp4 直链：video 子域 + 签名参数；HTML 里 & 转义为 &amp;，
  // 个别页面为 JS 字符串的 \/ 转义，两种形态都还原后提取、去重。
  const mp4Re = /https:\/\/video\.pornzoovideos\.com\/[^"'<>\s]+?\.mp4[^"'<>\s]*/g;
  const plays = [];
  const seen = new Set();
  for (const variant of [page, page.replace(/\\\//g, '/')]) {
    let m;
    mp4Re.lastIndex = 0;
    while ((m = mp4Re.exec(variant))) {
      const link = m[0].replace(/&amp;/g, '&');
      if (!seen.has(link)) { seen.add(link); plays.push(link); }
    }
    if (plays.length) break;
  }
  const root = parseHtml(page);
  const titleEl = adultFirst(root, (n) => n.tag === 'title');
  const name = adultMeta(page, 'og:title') ||
    (titleEl && nodeText(titleEl).trim()) || 'PornZooVideos';
  const body = adultFirst(root, (n) => n.tag === 'body');
  const remarks = ((body ? nodeText(body) : '').match(
    /Duration\s*(\d{1,2}:\d{2}(?::\d{2})?)/) || [])[1] || '';
  return {
    vod_id: url,
    vod_name: name,
    vod_pic: adultAbs(cfg, adultMeta(page, 'og:image')),
    vod_remarks: remarks,
    vod_play_from: 'PornZoo',
    vod_play_url: plays.map((link, i) =>
      (plays.length > 1 ? '线路' + (i + 1) : 'PornZoo') + '$' + link).join('#')
  };
}

async function PornZooVideosEngineCall(site, action, payload) {
  if (action === 'init') return { ok: true };
  // Java 版不带 cookie；ext 显式给了 cookie 才透传
  const cfg = adultConfig(site, 'https://pornzoovideos.com', '');
  const pg = Math.max(1, Number(payload.pg) || 1);
  if (action === 'home') {
    const list = pornzooParseList(await adultFetch(site, cfg, cfg.host + '/newest/'), cfg);
    return { class: PORNZOO_CLASSES.map(([type_id, type_name]) => ({ type_id, type_name })), list };
  }
  if (action === 'category') {
    const tid = String(payload.tid || 'newest').replace(/^\/+|\/+$/g, '');
    const list = pornzooParseList(await adultFetch(site, cfg,
      cfg.host + '/' + tid + '/' + (pg > 1 ? pg + '/' : '')), cfg);
    return { list, page: pg, pagecount: 999 };
  }
  if (action === 'search') {
    const wd = encodeURIComponent(String(payload.wd || '').trim());
    const list = pornzooParseList(await adultFetch(site, cfg,
      cfg.host + '/s/' + wd + '/' + (pg > 1 ? pg + '/' : '')), cfg);
    return { list, page: pg, pagecount: 999 };
  }
  if (action === 'detail') {
    const url = adultAbs(cfg, payload.id);
    const item = pornzooParseDetail(await adultFetch(site, cfg, url), cfg, url);
    if (!item.vod_play_url) throw new Error('PornZooVideos 详情未找到播放地址，站点可能已改版或需验证');
    return { list: [item] };
  }
  if (action === 'play') {
    // Java 版播放头：UA + Referer 站点首页（签名直链校验此 Referer）
    return { url: adultAbs(cfg, payload.id), parse: 0, header: adultHeaders(cfg, cfg.host + '/') };
  }
  throw new Error('未知操作: ' + action);
}


/* ================================================================
 * YouJizz / SpankBang / RedTube / xHamster engines (1.9.7).
 * 按用户上传的 Java 爬虫逐项对齐重写（路径/分类/选择器/直链
 * 提取/ext host-cookie）。注意：这批 Java 本身未在源站实测，
 * 结构依据 yt-dlp 等公开实现 + 多重兜底解析；JS 版保留全部
 * 兜底层，源站改版/反爬时 ext.host 换镜像、ext.cookie 填
 * 浏览器过验证后的 cookie。
 * SpankBang 重点修复：站点对普通请求返回 Cloudflare 403 挑战
 * 页（构建环境实测各域名均 403），Java 版每请求串行试 5 个
 * 域名导致加载超时、且 stream 接口漏了 sb_csrf_session 参数
 * 与 X-CSRFToken 头。JS 版：单域名优先（ext.host 可换镜像）、
 * 挑战页明确报错提示换镜像/填 cookie、详情抓取时保存
 * Set-Cookie 里的 sb_csrf_session 并在 stream POST 带上。
 * ================================================================ */
function adultJsonAfter(html, prefixRe) {
  const m = String(html || '').match(prefixRe);
  if (!m) return null;
  const start = m.index + m[0].length;
  const open = html[start];
  if (open !== '[' && open !== '{') return null;
  const close = open === '[' ? ']' : '}';
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) {
      return tryJsonParse(html.slice(start, i + 1));
    }
  }
  return null;
}

function adultPlays(cfg) {
  const map = new Map();
  const urls = new Set();
  return {
    map,
    get size() { return map.size; },
    add(label, url) {
      const u = adultAbs(cfg, url);
      if (!/^https?:\/\//i.test(u) || urls.has(u)) return;
      urls.add(u);
      let name = String(label || '').trim() || '播放';
      if (map.has(name)) name = name + '·' + (map.size + 1);
      map.set(name, u);
    },
    toPlayUrl() { return [...map].map(([n, u]) => n + '$' + u).join('#'); }
  };
}

function adultMediaFallback(html, cfg, plays, limit) {
  const re = /https?:\/\/[^"'\\\s]+?\.(?:m3u8|mp4)(?:\?[^"'\\\s]*)?/gi;
  let m;
  const text = String(html || '').replace(/\\\//g, '/');
  while ((m = re.exec(text)) && plays.size < (limit || 6)) {
    plays.add(/\.m3u8/i.test(m[0]) ? 'HLS' : 'MP4', m[0]);
  }
  if (!plays.size) {
    const og = adultMeta(html, 'og:video') || adultMeta(html, 'og:video:url') ||
      (text.match(/<video[^>]*\ssrc=["']([^"']+)["']/i) || [])[1] ||
      (text.match(/<source[^>]*\ssrc=["']([^"']+)["']/i) || [])[1];
    if (og) plays.add('播放', og);
  }
}

function adultDetailItem(html, cfg, url, from, plays, name, pic) {
  const h1 = adultFirst(parseHtml(html || ''), (n) => n.tag === 'h1');
  return {
    vod_id: url,
    vod_name: name || adultMeta(html, 'og:title') ||
      (h1 && nodeText(h1).trim()) || from,
    vod_pic: adultAbs(cfg, pic || adultMeta(html, 'og:image')),
    vod_play_from: from,
    vod_play_url: plays.toPlayUrl()
  };
}

function adultCollectJsonPlays(cfg, plays, el, label) {
  if (!el || typeof el !== 'object') {
    if (typeof el === 'string' && /^https?:\/\//i.test(el) &&
        /\.(m3u8|mp4)/i.test(el)) {
      plays.add(label || (/\.m3u8/i.test(el) ? 'HLS' : 'MP4'), el);
    }
    return;
  }
  if (Array.isArray(el)) { for (const v of el) adultCollectJsonPlays(cfg, plays, v, label); return; }
  for (const [key, value] of Object.entries(el)) {
    const next = /\d{3,4}p|m3u8|mpd|hls/i.test(key)
      ? key.replace(/stream_url_?/i, '') : label;
    adultCollectJsonPlays(cfg, plays, value, next);
  }
}

const adultPlus = (s) => encodeURIComponent(String(s || '').trim()).replace(/%20/g, '+');

function makeAdultEngine(spec) {
  return async function adultEngineCall(site, action, payload) {
    if (action === 'init') return { ok: true };
    const cfg = adultConfig(site, spec.host, spec.cookie);
    const pg = Math.max(1, Number(payload.pg) || 1);
    const fetchPage = spec.fetchPage
      ? (url) => spec.fetchPage(site, cfg, url)
      : (url) => adultFetch(site, cfg, url);
    const parse = (html) => {
      const list = adultParseList(html, cfg, spec.hrefRe, spec.cardClasses);
      return spec.fixList ? spec.fixList(list, cfg) : list;
    };
    if (action === 'home') {
      const list = parse(await fetchPage(cfg.host + spec.homePath));
      return { class: spec.classes.map(([type_id, type_name]) => ({ type_id, type_name })), list };
    }
    if (action === 'category') {
      const tid = String(payload.tid || spec.classes[0][0]).replace(/^\/+|\/+$/g, '');
      let list = parse(await fetchPage(cfg.host + spec.categoryPath(tid, pg)));
      if (!list.length && spec.categoryFallback && pg > 1) {
        list = parse(await fetchPage(cfg.host + spec.categoryFallback(tid, pg)));
      }
      return { list, page: pg, pagecount: 999 };
    }
    if (action === 'search') {
      const list = parse(await fetchPage(cfg.host + spec.searchPath(adultPlus(payload.wd), pg)));
      return { list, page: pg, pagecount: 999 };
    }
    if (action === 'detail') {
      const url = adultAbs(cfg, payload.id);
      adultLastDetail.set(engineSiteKey(site), url);
      const html = await fetchPage(url);
      const item = spec.parseDetailAsync
        ? await spec.parseDetailAsync(site, cfg, html, url)
        : spec.parseDetail(html, cfg, url);
      if (!item.vod_play_url) {
        throw new Error(spec.name + ' 详情未找到播放地址，站点可能已改版、反爬或需验证' +
          '（可在 ext 里换 host 镜像或填浏览器 cookie）');
      }
      return { list: [item] };
    }
    if (action === 'play') {
      const referer = adultLastDetail.get(engineSiteKey(site)) || cfg.host + '/';
      return { url: adultAbs(cfg, payload.id), parse: 0,
        header: { ...adultHeaders(cfg, referer), ...(spec.playHeaders || {}) } };
    }
    throw new Error('未知操作: ' + action);
  };
}

/* ---- YouJizz ---- */
const YOUJIZZ_CLASSES = [
  ['most-popular', '热门'], ['newest-clips', '最新'], ['trending', '趋势'],
  ['top-rated', '最高分'], ['top-rated-week', '本周最高'], ['top-rated-month', '本月最高'],
  ['highdefinition', 'HD'], ['categories/milf', 'MILF'], ['categories/anal', 'Anal'],
  ['categories/asian', 'Asian'], ['categories/lesbian', 'Lesbian'],
  ['categories/amateur', 'Amateur'], ['categories/blowjob', 'Blowjob'], ['categories/ebony', 'Ebony']
];
function youjizzParseDetail(html, cfg, url) {
  const plays = adultPlays(cfg);
  const arr = adultJsonAfter(html, /(?:dataEncodings|[Ee]ncodings)\s*=\s*/);
  if (Array.isArray(arr)) {
    const items = [];
    for (const e of arr) {
      if (!e || typeof e !== 'object') continue;
      const u = e.filename || e.url || e.file || e.src;
      if (!u) continue;
      const label = String(e.name || e.quality || e.label ||
        (/\.m3u8/i.test(u) ? 'HLS' : 'MP4'));
      const h = Number((label.match(/(\d{3,4})p/i) || [])[1]) || 0;
      items.push({ label, u, h, hls: /\.m3u8/i.test(u) || /hls/i.test(label) });
    }
    items.sort((a, b) => (b.hls - a.hls) || (b.h - a.h));
    for (const it of items) plays.add(it.label, it.u);
  }
  if (!plays.size) adultMediaFallback(html, cfg, plays, 6);
  return adultDetailItem(html, cfg, url, 'YOUJIZZ', plays);
}
const youjizzEngineCall = makeAdultEngine({
  name: 'YouJizz', host: 'https://www.youjizz.com', cookie: 'age_verified=1',
  classes: YOUJIZZ_CLASSES, homePath: '/most-popular/1.html',
  categoryPath: (tid, pg) => tid.includes('/') ? `/${tid}-${pg}.html` : `/${tid}/${pg}.html`,
  searchPath: (kw, pg) => `/search/${kw.toLowerCase()}-${pg}.html`,
  hrefRe: /\/videos\/[^/"']*-\d+\.html/,
  cardClasses: ['thumb-block', 'video-thumb', 'thumb', 'video-item', 'video'],
  parseDetail: youjizzParseDetail
});

/* ---- SpankBang（重点修复，见上方说明） ---- */
const SPANKBANG_CLASSES = [
  ['trending_videos', '热门'], ['new_videos', '最新'], ['most_popular', '最受欢迎'],
  ['s/milf', 'MILF'], ['s/amateur', 'Amateur'], ['s/anal', 'Anal'], ['s/asian', 'Asian'],
  ['s/ebony', 'Ebony'], ['s/lesbian', 'Lesbian'], ['s/hardcore', 'Hardcore'],
  ['s/blowjob', 'Blowjob'], ['s/big+tits', 'Big Tits'], ['s/japanese', 'Japanese'],
  ['s/homemade', 'Homemade']
];
const spankbangSession = new Map(); // siteKey -> sb_csrf_session
function spankbangHeaders(cfg, referer) {
  return {
    ...adultHeaders(cfg, referer),
    'Upgrade-Insecure-Requests': '1',
    'Sec-Ch-Ua': '"Chromium";v="126", "Google Chrome";v="126", "Not-A.Brand";v="99"',
    'Sec-Ch-Ua-Mobile': '?0', 'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': referer && referer !== cfg.host + '/' ? 'same-origin' : 'none',
    'Sec-Fetch-User': '?1'
  };
}
async function spankbangFetch(site, cfg, url) {
  // 单域名优先：Java 版串行试 5 个域名是加载超时的主因之一。
  // 只在配置域名被挑战/无视频链接时，再试一个镜像兜底。
  const path = url.replace(/^https?:\/\/[^/]+/, '') || '/';
  const bases = [cfg.host];
  if (!/spankbang\.(party|com)$/i.test(new URL(cfg.host).hostname) ||
      cfg.host !== 'https://spankbang.party') bases.push('https://spankbang.party');
  let lastErr;
  for (const base of bases) {
    try {
      const r = await httpRequest(base + path, {
        timeout: 15000,
        headers: { ...spankbangHeaders(cfg, base + '/'), ...(site.headers || {}) },
        headerRules: site._headerRules || []
      });
      const setCookie = String((r.headers &&
        (r.headers['set-cookie'] || r.headers['Set-Cookie'])) || '');
      const csrf = (setCookie.match(/sb_csrf_session=([^;,]+)/) || [])[1];
      if (csrf) spankbangSession.set(engineSiteKey(site), csrf);
      const html = decodeText(r.body, r.headers);
      if (r.statusCode === 403 || /challenge|cloudflare|just a moment/i.test(html.slice(0, 2000))) {
        lastErr = new Error('SpankBang 返回反爬挑战页（HTTP ' + r.statusCode +
          '），请在 ext 里换 host 镜像（如 https://spankbang.party）或填浏览器过验证后的 cookie');
        continue;
      }
      if (r.statusCode >= 400) { lastErr = new Error('HTTP ' + r.statusCode); continue; }
      if (html.includes('/video/') || html.length > 5000) return html;
      lastErr = new Error('SpankBang 页面无视频内容，可能地区/年龄验证拦截');
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('SpankBang 无响应');
}
function spankbangParseDetail(html, cfg, url) {
  const plays = adultPlays(cfg);
  const re = /stream_url_([^\s=]+)\s*=\s*(["'])((?:(?!\2).)+)\2/g;
  let m;
  while ((m = re.exec(html))) {
    plays.add(/^m3u8$/i.test(m[1]) ? 'HLS' : m[1], m[3]);
  }
  if (!plays.size) {
    const data = adultJsonAfter(html, /stream_data\s*=\s*/);
    if (data) adultCollectJsonPlays(cfg, plays, data, '');
  }
  if (!plays.size) adultMediaFallback(html, cfg, plays, 6);
  return { item: adultDetailItem(html, cfg, url, 'SPANKBANG', plays), plays };
}
async function spankbangDetail(site, cfg, html, url) {
  const { item, plays } = spankbangParseDetail(html, cfg, url);
  if (plays.size) return item;
  // data-streamkey -> POST /api/videos/stream；必须带 sb_csrf_session
  // 参数与 X-CSRFToken 头（Java 版漏了这两样，接口必然失败）。
  const key = (html.match(/data-streamkey\s*=\s*(["'])((?:(?!\1).)+)\1/) || [])[2];
  if (key) {
    const csrf = spankbangSession.get(engineSiteKey(site)) || '';
    try {
      const body = 'id=' + encodeURIComponent(key) + '&data=0' +
        (csrf ? '&sb_csrf_session=' + encodeURIComponent(csrf) : '');
      const r = await httpRequest(cfg.host + '/api/videos/stream', {
        method: 'POST', timeout: 15000, body,
        headers: { ...spankbangHeaders(cfg, url),
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XMLHttpRequest',
          ...(csrf ? { 'X-CSRFToken': csrf } : {}), ...(site.headers || {}) },
        headerRules: site._headerRules || []
      });
      const text = decodeText(r.body, r.headers);
      const data = tryJsonParse(text);
      if (data) adultCollectJsonPlays(cfg, plays, data, '');
      if (!plays.size) adultMediaFallback(text, cfg, plays, 6);
    } catch { /* 兜底失败走统一报错 */ }
  }
  return adultDetailItem(html, cfg, url, 'SPANKBANG', plays);
}
const spankbangEngineCall = makeAdultEngine({
  name: 'SpankBang', host: 'https://spankbang.com', cookie: 'age_verified=1; country=US',
  classes: SPANKBANG_CLASSES, homePath: '/',
  categoryPath: (tid, pg) => `/${tid}/` + (pg > 1 ? pg + '/' : ''),
  categoryFallback: (tid, pg) => `/${tid}/?page=${pg}`,
  searchPath: (kw, pg) => `/s/${kw}/` + (pg > 1 ? pg + '/' : ''),
  hrefRe: /\/[0-9a-z]+\/(?:video|play)\//,
  cardClasses: ['video-item', 'item'],
  fetchPage: spankbangFetch,
  parseDetailAsync: spankbangDetail
});

/* ---- RedTube ---- */
const REDTUBE_CLASSES = [
  ['new', '最新'], ['redtube/amateur', 'Amateur'], ['redtube/milf', 'MILF'],
  ['redtube/anal', 'Anal'], ['redtube/asian', 'Asian'], ['redtube/blowjob', 'Blowjob'],
  ['redtube/lesbian', 'Lesbian'], ['redtube/ebony', 'Ebony'], ['redtube/college', 'College'],
  ['redtube/mature', 'Mature'], ['top', '热门'], ['mostviewed', '最多观看']
];
async function redtubeDetail(site, cfg, html, url) {
  const plays = adultPlays(cfg);
  const addDefs = async (defs, depth) => {
    for (const d of defs || []) {
      if (!d || !d.videoUrl) continue;
      const q = Array.isArray(d.quality) ? d.quality[0] : d.quality;
      const qn = Number(String(q || '').replace(/[^\d]/g, '')) || 0;
      const isHls = /hls/i.test(d.format || '') || /\.m3u8/i.test(d.videoUrl);
      if (/\.(m3u8|mp4)/i.test(d.videoUrl)) {
        plays.add(qn ? qn + 'P' + (isHls ? ' HLS' : '') : (isHls ? 'HLS' : 'MP4'), d.videoUrl);
      } else if (depth < 1) {
        try {
          const text = await adultFetch(site, cfg, adultAbs(cfg, d.videoUrl));
          const second = tryJsonParse(text);
          if (Array.isArray(second)) await addDefs(second, depth + 1);
        } catch { /* 二层展开失败忽略 */ }
      }
    }
  };
  const defs = adultJsonAfter(html, /mediaDefinitions?\s*[:=]\s*/);
  if (Array.isArray(defs)) await addDefs(defs, 0);
  if (!plays.size) {
    const sources = adultJsonAfter(html, /sources\s*:\s*/);
    if (sources && typeof sources === 'object') adultCollectJsonPlays(cfg, plays, sources, '');
  }
  if (!plays.size) adultMediaFallback(html, cfg, plays, 12);
  return adultDetailItem(html, cfg, url, 'REDTUBE', plays);
}
const redtubeEngineCall = makeAdultEngine({
  name: 'RedTube', host: 'https://www.redtube.com', cookie: 'age_verified=1',
  classes: REDTUBE_CLASSES, homePath: '/new',
  categoryPath: (tid, pg) => `/${tid}?page=${pg}`,
  searchPath: (kw, pg) => `/?search=${kw}&page=${pg}`,
  hrefRe: /^\/\d+(?:[/?#].*)?$/,
  cardClasses: ['video-item', 'item'],
  fixList: (list, cfg) => list.map((v) => {
    const id = (v.vod_id.match(/\/(\d+)(?:[/?#]|$)/) || [])[1];
    return id ? { ...v, vod_id: cfg.host + '/' + id } : v;
  }),
  parseDetailAsync: redtubeDetail
});

/* ---- xHamster ---- */
const XHAMSTER_CLASSES = [
  ['newest', '最新'], ['most-viewed', '最热'], ['best', '最佳'],
  ['categories/milf', 'MILF'], ['categories/amateur', 'Amateur'], ['categories/anal', 'Anal'],
  ['categories/asian', 'Asian'], ['categories/ebony', 'Ebony'], ['categories/lesbian', 'Lesbian'],
  ['categories/hardcore', 'Hardcore'], ['categories/blowjob', 'Blowjob'],
  ['categories/big-tits', 'Big Tits'], ['categories/japanese', 'Japanese']
];
function xhamsterDecipher(value) {
  const v = String(value || '');
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  const TABLE = 'mK5kEwoGMevnTQcqLdYz-jt394J6xy_10hSIPAROBW8lCUrZiHVDp2gNufsbX7aF';
  const KEY = 1237489019;
  const ORDER = [4, 5, 1, 0, 2, 3];
  const bytes = [];
  for (let i = 0; i < v.length; i += 4) {
    const group = v.slice(i, i + 4);
    let n = 0;
    for (let j = 0; j < 4; j++) {
      const idx = TABLE.indexOf(j < group.length ? group[j] : TABLE[0]);
      if (idx < 0) return '';
      n = (n << 6) | idx;
    }
    for (let j = 0; j < group.length - 1; j++) bytes.push((n >> (16 - 8 * j)) & 0xFF);
  }
  if (bytes.length <= 4) return '';
  const len = bytes.length;
  let seed = (bytes[len - 4] | (bytes[len - 3] << 8) |
    (bytes[len - 2] << 16) | (bytes[len - 1] << 24)) ^ KEY;
  const algo = ORDER[((Math.imul(seed, 0xe8980ba3) >>> 16) % 6)];
  let s = (seed + KEY) | 0;
  const rotL = (x, n) => { n %= 32; return n === 0 ? x : ((x << n) | (x >>> (32 - n))); };
  const next = () => {
    let r;
    switch (algo) {
      case 0: s = (s + 0x8164d35d) | 0;
        r = Math.imul(s ^ (s >>> 15), 0x37c82373);
        r = Math.imul(r ^ (r >>> 13), 0x0a4955d1); r ^= r >>> 16; break;
      case 1: s = (Math.imul(s, 0xc2569a5d) + 0x0299b133) | 0;
        r = (s ^ (s >>> 17)) >>> (((s >>> 28) + 8) % 32); break;
      case 2: s = (s + 0x697d0bb7) | 0;
        r = (Math.imul((s ^ (s << 7)) ^ ((s ^ (s << 7)) >>> 11), 0xfb43a483)) >>> 19; break;
      case 3: s = (s + 0xe5939839) | 0;
        r = Math.imul(((rotL(s, 11) ^ s) + 0x2965c351) ^
          (((rotL(s, 11) ^ s) + 0x2965c351) >>> 12), 0x0228ce65) >>> 21; break;
      case 4: s = (Math.imul(s, 0xaadad1e9) + 0xec5e86a1) | 0;
        r = rotL(s ^ (s >>> 13), 32 - (s >>> 27)); break;
      default: s = (s + 0xa645b893) | 0;
        r = Math.imul(s, 0x6a077c9d);
        r = Math.imul(r ^ (r >>> 16), 0xd6ea4269);
        r = ((r ^ (r >>> 12)) + (s >>> 7)) >>> 8;
    }
    return r & 0xFF;
  };
  const out = Buffer.alloc(len - 5);
  for (let i = 0; i < out.length; i++) out[i] = bytes[i] ^ next();
  const url = out.toString('utf8').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}
function xhamsterParseDetail(html, cfg, url) {
  const plays = adultPlays(cfg);
  let name = ''; let pic = '';
  const initials = adultJsonAfter(html, /window\.initials\s*=\s*/);
  if (initials && typeof initials === 'object') {
    const video = initials.videoModel || {};
    name = video.title || '';
    pic = video.thumbURL || video.thumbnail || '';
    if (video.sources && typeof video.sources === 'object') {
      for (const [codec, group] of Object.entries(video.sources)) {
        if (codec === 'download' || !group || typeof group !== 'object') continue;
        for (const [q, val] of Object.entries(group)) {
          plays.add(q, typeof val === 'string' ? val : (val && val.link));
        }
      }
    }
    const xp = initials.xplayerSettings && initials.xplayerSettings.sources;
    if (xp && typeof xp === 'object') {
      if (xp.hls) {
        plays.add('HLS', xhamsterDecipher(xp.hls.url));
        plays.add('HLS备用', xhamsterDecipher(xp.hls.fallback));
      }
      if (xp.standard && typeof xp.standard === 'object') {
        for (const [group, arr] of Object.entries(xp.standard)) {
          if (!Array.isArray(arr)) continue;
          for (const item of arr) {
            if (!item || typeof item !== 'object') continue;
            const label = item.quality || item.label || group;
            plays.add(label, xhamsterDecipher(item.url));
            plays.add(label + '备用', xhamsterDecipher(item.fallback));
          }
        }
      }
    }
  }
  if (!plays.size) adultMediaFallback(html, cfg, plays, 6);
  return adultDetailItem(html, cfg, url, 'XHAMSTER', plays, name, pic);
}
const xhamsterEngineCall = makeAdultEngine({
  name: 'xHamster', host: 'https://xhamster.com', cookie: 'age_verified=1',
  classes: XHAMSTER_CLASSES, homePath: '/newest',
  categoryPath: (tid, pg) => '/' + tid + (pg > 1 ? '?page=' + pg : ''),
  searchPath: (kw, pg) => '/search/' + kw + (pg > 1 ? '?page=' + pg : ''),
  hrefRe: /\/videos\/[^/]+/,
  cardClasses: ['video-thumb', 'thumb-block', 'video-item'],
  fixList: (list) => list.filter((v) => !/\/creators\//.test(v.vod_id)),
  parseDetail: xhamsterParseDetail
});

/* ================================================================
 * Shared helpers for the AppDrama / AppQi / bridge engines below.
 * Engine instances are cached per site key on the caller's `state`
 * object (created lazily so a bare {} state still works), with a
 * ~10 minute TTL; any failure drops the cached instance so the next
 * call re-initialises (host/zone/search-name may have rotated).
 * ================================================================ */
const ENGINE_CACHE_TTL = 10 * 60 * 1000;

function engineCacheMap(state, name) {
  if (!state || typeof state !== 'object') return new Map();
  if (!(state[name] instanceof Map)) state[name] = new Map();
  return state[name];
}

function engineSiteKey(site) {
  return String((site && (site.key || site.name || site.api)) || 'site');
}

async function withCachedEngine(state, cacheName, site, make, fn) {
  const cache = engineCacheMap(state, cacheName);
  const key = engineSiteKey(site);
  let entry = cache.get(key);
  if (!entry || Date.now() - entry.at > ENGINE_CACHE_TTL) {
    entry = { at: Date.now(), engine: make() };
    entry.ready = Promise.resolve()
      .then(() => entry.engine.init())
      .catch((e) => { if (cache.get(key) === entry) cache.delete(key); throw e; });
    cache.set(key, entry);
  }
  try {
    await entry.ready;
    return await fn(entry.engine);
  } catch (e) {
    if (cache.get(key) === entry) cache.delete(key);
    throw e;
  }
}

function aesKeyLenOk(key) {
  return typeof key === 'string' && [16, 24, 32].includes(Buffer.byteLength(key));
}
function aesCbcEncB64(text, key, iv) {
  const c = crypto.createCipheriv('aes-' + Buffer.byteLength(key) * 8 + '-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([c.update(String(text), 'utf8'), c.final()]).toString('base64');
}
function aesCbcDecB64(b64, key, iv) {
  const d = crypto.createDecipheriv('aes-' + Buffer.byteLength(key) * 8 + '-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([d.update(Buffer.from(String(b64), 'base64')), d.final()]).toString('utf8');
}
function aesEcbEncB64(text, key) {
  const c = crypto.createCipheriv('aes-' + Buffer.byteLength(key) * 8 + '-ecb', Buffer.from(key), null);
  return Buffer.concat([c.update(String(text), 'utf8'), c.final()]).toString('base64');
}
function aesEcbDecB64(b64, key) {
  const d = crypto.createDecipheriv('aes-' + Buffer.byteLength(key) * 8 + '-ecb', Buffer.from(key), null);
  return Buffer.concat([d.update(Buffer.from(String(b64), 'base64')), d.final()]).toString('utf8');
}

// Encrypted ext forms used by the Guard jars: "http:///blob" or a bare
// base64 blob. The real key/host live inside the Android jar, so these
// can never be routed directly (bridge stations may still be routed by
// station name, see bridgeSiteInfo).
function isEncryptedExtValue(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  if (/^https?:\/\/\//i.test(s)) return true;
  const head = s.split('|')[0].trim();
  if (/^https?:\/\/\//i.test(head)) return true;
  if (!/^https?:\/\//i.test(s) && !s.includes('|') && s.length >= 40 &&
      /^[A-Za-z0-9+/=_-]+$/.test(s)) return true;
  return false;
}

function isEncryptedAppGetExt(ext) {
  if (typeof ext === 'string') return isEncryptedExtValue(ext);
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    return ['url', 'site', 'host'].some((k) => isEncryptedExtValue(ext[k]));
  }
  return false;
}

function usableHttpUrl(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  if (!/^https?:\/\//i.test(s) || /^https?:\/\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (!u.hostname || u.hostname.length < 3) return '';
    return s;
  } catch { return ''; }
}

/* ================================================================
 * AppDrama / AppDrama2 engine (csp_AppDrama, csp_AppDrama2)
 * ext: { appName, publicKey (RSA X509 b64), dataKey, dataIv, pkg,
 *        host, site (discovery txt), version, decrypt }
 * Flow: site txt -> {domain}; POST /api/v5/find/app/zone (protobuf
 * RSARequest, RSA-PKCS1 sign of ts+random) -> rotated RSA public key;
 * proto calls carry SecureRequest (random8 + AES-ECB(params+ts,
 * dataKey) split in two) plus a publicParams header (AES-CBC hex of
 * the device JSON incl. RSA sig + AES-ECB sig2/sig3 with dataIv);
 * JSON calls (getCategory / tag/list) send publicParams without sig
 * and their data is ECB-decrypted twice (dataKey, then dataIv) when
 * decrypt != "0". Ported from the verified prototype; fetch replaced
 * with httpRequest. Zone-key exchange failure is NON-fatal: several
 * stations reject it yet answer proto calls signed with the ext
 * publicKey, so init continues with the ext key.
 * ================================================================ */
const DRAMA_PARAMS_KEY = 'ed5fdsgucxumegqa'; // fixed 16-char key from the public spider source

function isAppDramaExt(ext) {
  if (!ext || typeof ext !== 'object' || Array.isArray(ext)) return false;
  if (typeof ext.publicKey !== 'string' || ext.publicKey.trim().length < 100) return false;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(ext.publicKey.trim())) return false;
  if (!aesKeyLenOk(ext.dataKey)) return false;
  const host = typeof ext.host === 'string' ? ext.host.trim() : '';
  const site = typeof ext.site === 'string' ? ext.site.trim() : '';
  return !!(host || site);
}

const dramaRandStr = (n) => { // Java helper: n-1 alnum + '='
  const cs = '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let s = '';
  for (let i = 0; i < n - 1; i++) s += cs[crypto.randomInt(cs.length)];
  return s + '=';
};
function dramaAesCbcEncHex(text, keyIv) {
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(keyIv), Buffer.from(keyIv));
  return Buffer.concat([c.update(String(text), 'utf8'), c.final()]).toString('hex');
}
function dramaRsaEncB64(text, pubB64) {
  const key = crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), format: 'der', type: 'spki' });
  return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(text))).toString('base64');
}
// --- minimal protobuf (varint + length-delimited + fixed32/64) ---
function protoVarint(v) {
  let x = BigInt(v);
  const out = [];
  do { let b = Number(x & 0x7fn); x >>= 7n; if (x) b |= 0x80; out.push(b); } while (x);
  return Buffer.from(out);
}
function protoField(num, wt, val) {
  const tag = protoVarint((num << 3) | wt);
  if (wt === 0) return Buffer.concat([tag, protoVarint(val)]);
  const b = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf8');
  return Buffer.concat([tag, protoVarint(b.length), b]);
}
function parseProtoFields(buf) {
  const out = [];
  let pos = 0;
  const readVar = () => {
    let shift = 0n, val = 0n;
    while (pos < buf.length) {
      const b = buf[pos++];
      val |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7n;
    }
    return val;
  };
  while (pos < buf.length) {
    const tag = Number(readVar());
    const num = tag >> 3, wt = tag & 7;
    if (wt === 0) out.push([num, wt, readVar()]);
    else if (wt === 2) { const len = Number(readVar()); out.push([num, wt, buf.subarray(pos, pos + len)]); pos += len; }
    else if (wt === 5) { out.push([num, wt, buf.readFloatLE(pos)]); pos += 4; }
    else if (wt === 1) { out.push([num, wt, buf.subarray(pos, pos + 8)]); pos += 8; }
    else break;
  }
  return out;
}
const protoGet = (fields, num, dflt) => { for (const [n, , v] of fields) if (n === num) return v; return dflt; };
const protoStr = (fields, num) => { const v = protoGet(fields, num, null); return v == null ? '' : Buffer.isBuffer(v) ? v.toString('utf8') : String(v); };
const protoNum = (fields, num) => { const v = protoGet(fields, num, 0); return typeof v === 'bigint' ? Number(v) : (Number(v) || 0); };

function dramaDecodeApiResult(buf) {
  const f = parseProtoFields(buf);
  const data = protoGet(f, 3, Buffer.alloc(0));
  return { code: protoNum(f, 1), msg: protoStr(f, 2), data: Buffer.isBuffer(data) ? data : Buffer.from(String(data)) };
}
function dramaDecodeCover(buf) {
  if (!buf || !Buffer.isBuffer(buf)) return { path: '', thumbnail: '' };
  const f = parseProtoFields(buf);
  return { path: protoStr(f, 1), thumbnail: protoStr(f, 2) };
}
function dramaDecodeBeanPage(data) {
  const out = [];
  for (const [n, , v] of parseProtoFields(data)) {
    if (n !== 1 || !Buffer.isBuffer(v)) continue;
    const f = parseProtoFields(v);
    const cover = dramaDecodeCover(protoGet(f, 2, null));
    out.push({
      vod_id: String(protoNum(f, 3)), vod_name: protoStr(f, 5),
      vod_pic: cover.thumbnail || cover.path, vod_remarks: protoStr(f, 13)
    });
  }
  return out;
}
const DRAMA_MEDIA_RE = /\.(?:mp4|m3u8|flv|mkv|avi|ts|mov|mpd|m4a|wmv)(?:\?.*)?$/i;

class AppDramaEngine {
  constructor(site) {
    this.site = site;
    this.ext = site.ext || {};
    this.dataIv = aesKeyLenOk(this.ext.dataIv) ? this.ext.dataIv : this.ext.dataKey;
    let host = typeof this.ext.host === 'string' ? this.ext.host.trim() : '';
    if (host && !/^https?:\/\//i.test(host)) host = 'https://' + host;
    this.host = host.replace(/\/+$/, '');
    this.zoneKey = '';
    this.zoneError = '';
  }
  deviceInfo() {
    const uid = crypto.randomUUID().replace(/-/g, '').toUpperCase();
    return {
      country: 'CN', vName: this.ext.version || '', cpuId: 'MT6893Z%2FCZA', young: 0,
      facturer: 'Xiaomi', pkg: this.ext.pkg || '', uuid: uid, resolution: '1080x2272',
      mac: '02%3A00%3A00%3A00%3A00%3A00', abid: '397', model: 'M2012K11AC', plat: 'android',
      udid: uid, dpi: '440', net: '1', lang: 'zh', brand: 'Xiaomi', density: '2.75',
      appName: this.ext.appName || '', cpu: 'arm64-v8a', chid: '10000', carrier: '%E8%81%94%E9%80%9A',
      _vOsCode: 33, vOs: '13', v: 1, tenantId: '', vApp: String(this.ext.version || '').replace(/\./g, ''),
      device: 0, androidID: 'a1b2c3d4e5f67890'
    };
  }
  publicParams(withSig) {
    const info = this.deviceInfo();
    if (withSig) {
      const ts = Date.now(), rnd = dramaRandStr(16);
      info.sig = dramaRsaEncB64(`${ts}${rnd}${info.vApp || '3019'}`, this.zoneKey || this.ext.publicKey);
      const enc = aesEcbEncB64(`${ts}${rnd}`, this.dataIv);
      info.random_str = rnd; info.timestamp = ts; info.sig2 = enc.slice(0, 8); info.sig3 = enc.slice(8);
    }
    return JSON.stringify({ paramsData: dramaAesCbcEncHex(JSON.stringify(info), DRAMA_PARAMS_KEY) });
  }
  protoHeaders() {
    return {
      ...(this.site.headers || {}),
      'User-Agent': 'okhttp/3.12.1', Accept: 'application/x-protobuf',
      'Content-Type': 'application/x-protobuf', publicParams: this.publicParams(true)
    };
  }
  jsonHeaders() {
    return {
      ...(this.site.headers || {}),
      'User-Agent': 'okhttp/3.12.1', Accept: 'application/json',
      'Content-Type': 'application/json; charset=utf-8', publicParams: this.publicParams(false)
    };
  }
  async request(url, opts) {
    return httpRequest(url, { timeout: 20000, headerRules: this.site._headerRules || [], ...opts });
  }
  async init() {
    if (!this.host && this.ext.site) {
      const discovery = usableHttpUrl(this.ext.site);
      if (!discovery) throw new Error('AppDrama 站点 ext.site 不是可用地址（可能是加密 ext）');
      try {
        const r = await this.request(discovery, { headers: { 'User-Agent': 'okhttp/3.12.1' } });
        const t = decodeText(r.body, r.headers).trim();
        let domain = '';
        try { domain = (tryJsonParse(t) || {}).domain || ''; } catch {}
        if (!domain) domain = (t.match(/https?:\/\/[^\s"'<>]+/) || [])[0] || '';
        if (!domain) throw new Error(`AppDrama 主机发现 HTTP ${r.statusCode}: ${t.slice(0, 80)}`);
        this.host = domain.replace(/\/+$/, '');
      } catch (e) {
        // A non-.txt site value may already be the API host itself.
        if (!/\.txt(?:[?#]|$)/i.test(discovery)) this.host = discovery.replace(/\/+$/, '');
        else throw e;
      }
    }
    if (!this.host) throw new Error('AppDrama 站点 ext 未包含 host/site 地址');
    // Zone key exchange (rotated RSA public key). Failure is non-fatal:
    // try twice, then keep signing with the ext publicKey.
    let lastErr;
    for (let i = 0; i < 2 && !this.zoneKey; i++) {
      try {
        const ts = Date.now(), rnd = dramaRandStr(16);
        const body = Buffer.concat([
          protoField(1, 0, ts),
          protoField(2, 2, dramaRsaEncB64(`${ts}${rnd}`, this.ext.publicKey)),
          protoField(3, 2, dramaRandStr(16)),
          protoField(4, 2, rnd),
          protoField(5, 2, dramaRandStr(16))
        ]);
        const r = await this.request(`${this.host}/api/v5/find/app/zone`,
          { method: 'POST', headers: this.protoHeaders(), body });
        const { code, msg, data } = dramaDecodeApiResult(r.body);
        if (code !== 200) throw new Error(`zone code=${code} msg=${msg} http=${r.statusCode}`);
        const f = parseProtoFields(data);
        this.zoneKey = protoStr(f, 2) + protoStr(f, 3) + protoStr(f, 4) + protoStr(f, 5);
        if (!this.zoneKey) throw new Error('zone 响应未包含轮换公钥');
      } catch (e) { lastErr = e; this.zoneKey = ''; }
    }
    this.zoneError = this.zoneKey ? '' : String((lastErr && lastErr.message) || lastErr || '');
    return this.host;
  }
  async postProto(path, params) {
    const ts = Date.now(), rnd = dramaRandStr(8);
    const qs = Object.entries(params)
      .filter(([, v]) => v !== '' && v != null)
      .map(([k, v]) => `${k}=${v}`).join('&');
    const combined = rnd + aesEcbEncB64(qs + ts, this.ext.dataKey);
    const body = Buffer.concat([
      protoField(1, 2, combined.slice(0, 20)),
      protoField(2, 2, combined.slice(20)),
      protoField(3, 2, dramaRandStr(20)),
      protoField(4, 0, ts),
      protoField(5, 2, rnd)
    ]);
    const r = await this.request(this.host + path, { method: 'POST', headers: this.protoHeaders(), body });
    const res = dramaDecodeApiResult(r.body);
    if (res.code !== 200) {
      throw new Error(`AppDrama ${path} code=${res.code} msg=${res.msg} http=${r.statusCode}` +
        (this.zoneError ? `（zone 换钥失败: ${this.zoneError}）` : ''));
    }
    return res.data;
  }
  async getJsonData(path) {
    const r = await this.request(this.host + path, { headers: this.jsonHeaders() });
    if (r.statusCode >= 400) throw new Error(`AppDrama HTTP ${r.statusCode} ${path}`);
    const j = tryJsonParse(decodeText(r.body, r.headers).trim());
    if (!j) throw new Error(`AppDrama ${path} 返回非 JSON 内容`);
    let data = j.data;
    if (typeof data === 'string' && data && String(this.ext.decrypt) !== '0') {
      try { data = aesEcbDecB64(aesEcbDecB64(data, this.ext.dataKey), this.dataIv); } catch { /* keep raw */ }
    }
    return typeof data === 'string' ? tryJsonParse(data) : data;
  }
  async home() {
    const cats = await this.getJsonData('/api/v3/drama/getCategory?orderBy=type_id');
    const classes = [], filters = {};
    for (const cat of cats || []) {
      if (!cat || cat.name === '公告') continue;
      classes.push({ type_id: String(cat.id), type_name: cat.name });
      if (cat.converUrl) {
        const conv = tryJsonParse(cat.converUrl);
        if (conv) {
          const list = [];
          for (const k of ['class', 'lang', 'area', 'year', 'extend_sort']) {
            if (conv[k]) list.push({ key: k, name: k, value: String(conv[k]).split(/[|,]/).filter(Boolean).map((v) => ({ n: v, v })) });
          }
          if (list.length) filters[String(cat.id)] = list;
        }
      }
    }
    let list = [];
    try {
      const tags = await this.getJsonData('/api/ex/v3/security/tag/list');
      for (const tag of tags || []) {
        for (const sec of (tag && tag.sections) || []) {
          for (const v of (sec && sec.vodList) || []) {
            list.push({
              vod_id: String(v.id), vod_name: v.name,
              vod_pic: (v.coverImage || {}).path || '', vod_remarks: v.remark || ''
            });
          }
        }
      }
    } catch { /* home list may be empty (decrypt=0 stations); categories still work */ }
    return { class: classes, filters, list: list.slice(0, 60) };
  }
  async category(tid, pg, extend) {
    extend = extend || {};
    const data = await this.postProto('/api/proto/v5/drama/category', {
      pagesize: '21', typeId1: String(tid), page: String(pg || 1),
      vodOrderBy: extend.extend_sort || '最新', vodArea: extend.area || '',
      vodLang: extend.lang || '', vodClass: extend.class || '', vodYear: extend.year || ''
    });
    return { list: dramaDecodeBeanPage(data), page: pg || 1 };
  }
  async search(wd, pg) {
    const data = await this.postProto('/api/proto/v5/drama/search',
      { searchKeys: wd, page: String(pg || 1), pagesize: '21' });
    return { list: dramaDecodeBeanPage(data), page: pg || 1 };
  }
  async detail(id) {
    const data = await this.postProto('/api/proto/v5/drama/getDetail', { id: String(id) });
    const f = parseProtoFields(data);
    const cover = dramaDecodeCover(protoGet(f, 2, null));
    const groups = new Map();
    for (const [n, , v] of f) {
      if (n !== 29 || !Buffer.isBuffer(v)) continue;
      const vf = parseProtoFields(v);
      const sourceCn = (protoStr(vf, 10) || this.ext.appName || '默认').replace(/[#$]/g, ' ');
      const path = protoStr(vf, 4);
      const title = (protoStr(vf, 2) || '播放').replace(/[#$]/g, ' ');
      const source = protoStr(vf, 9);
      if (!path) continue;
      const ep = DRAMA_MEDIA_RE.test(path)
        ? path
        : Buffer.from(JSON.stringify({ vodPlayFrom: source, playUrl: path })).toString('base64');
      if (!groups.has(sourceCn)) groups.set(sourceCn, []);
      groups.get(sourceCn).push(`${title}$${ep}`);
    }
    return {
      list: [{
        vod_id: String(protoNum(f, 4) || id), vod_name: protoStr(f, 9), vod_pic: cover.path,
        vod_actor: protoStr(f, 25), vod_director: protoStr(f, 12), vod_area: protoStr(f, 1),
        vod_year: String(protoNum(f, 18) || ''), vod_remarks: protoStr(f, 26), vod_content: protoStr(f, 6),
        vod_play_from: [...groups.keys()].join('$$$'),
        vod_play_url: [...groups.values()].map((a) => a.join('#')).join('$$$')
      }]
    };
  }
  async play(id) {
    const s = String(id || '');
    if (DRAMA_MEDIA_RE.test(s) && /^https?:\/\//i.test(s)) {
      return { url: s, parse: 0, header: requestHeaders(s, this.site._headerRules || [], this.site.headers || {}) };
    }
    let info;
    try { info = JSON.parse(Buffer.from(s, 'base64').toString('utf8')); } catch {
      throw new Error('AppDrama 播放 id 无法解析');
    }
    const data = await this.postProto('/api/proto/v5/videoUsableUrl',
      { vodPlayFrom: info.vodPlayFrom || '', playUrl: info.playUrl || '' });
    const f = parseProtoFields(data);
    const headers = {};
    for (const [n, , v] of f) {
      if (n !== 6 || !Buffer.isBuffer(v)) continue;
      const ef = parseProtoFields(v);
      const k = protoStr(ef, 1);
      if (k) headers[k] = protoStr(ef, 2);
    }
    const url = protoStr(f, 1);
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('AppDrama 未返回播放地址' + (protoStr(f, 9) ? ': ' + protoStr(f, 9) : ''));
    }
    return { url, parse: 0, header: headers };
  }
}

async function appdramaEngineCall(state, site, action, payload) {
  payload = payload || {};
  if (action === 'init') return { ok: true };
  if (!isAppDramaExt(site && site.ext)) {
    throw new Error('AppDrama 站点 ext 未包含 publicKey/dataKey/host（可能是加密 ext，桌面端暂不支持）');
  }
  if (action === 'play' && /^https?:\/\//i.test(String(payload.id || '')) &&
      DRAMA_MEDIA_RE.test(String(payload.id))) {
    const url = String(payload.id);
    return { url, parse: 0, header: requestHeaders(url, site._headerRules || [], site.headers || {}) };
  }
  const pg = Number(payload.pg) || 1;
  return withCachedEngine(state, 'appdramaCache', site, () => new AppDramaEngine(site), (engine) => {
    if (action === 'home') return engine.home();
    if (action === 'category') return engine.category(payload.tid, pg, payload.extend);
    if (action === 'detail') return engine.detail(payload.id);
    if (action === 'search') return engine.search(String(payload.wd || ''), pg);
    if (action === 'play') return engine.play(payload.id);
    throw new Error('未知操作: ' + action);
  });
}

/* ================================================================
 * AppQi / AppGet-dict engine (csp_AppQi -> qijiappapi,
 * csp_AppGet with dataKey -> getappapi; same protocol family)
 * ext forms: { url|site|host, dataKey|appkey, dataIv|appiv, init,
 *              ua, version, deviceId, token }
 *            "hostOrTxt|key[|init|ua]" (key doubles as iv)
 * Calls are form-encoded POSTs to /api.php/<prefix>.index/<name>;
 * the JSON reply's data field is AES-CBC encrypted. The search
 * endpoint name rotates per host and is read from box_config in the
 * init response (decrypted with the reversed key and
 * md5(reversed key)[:16] as iv, per the public AppGet.js impl).
 * ================================================================ */
function appqiParseExt(ext) {
  if (typeof ext === 'string') {
    const p = ext.split('|');
    const head = (p[0] || '').trim();
    const isTxt = /\.txt(?:[?#]|$)/i.test(head);
    return {
      url: isTxt ? '' : head, site: isTxt ? head : '',
      dataKey: (p[1] || '').trim(), dataIv: (p[1] || '').trim(),
      init: p[2] ? ('init' + p[2].trim().replace(/^init/i, '')) : '',
      ua: (p[3] || '').trim()
    };
  }
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    const addr = [ext.url, ext.site, ext.host].find((v) => typeof v === 'string' && v.trim()) || '';
    const isTxt = /\.txt(?:[?#]|$)/i.test(addr.trim());
    return {
      url: (typeof ext.url === 'string' && ext.url.trim()) ? ext.url.trim() : (isTxt ? '' : addr.trim()),
      site: (typeof ext.site === 'string' && ext.site.trim()) ? ext.site.trim() : (isTxt ? addr.trim() : ''),
      dataKey: String(ext.dataKey || ext.appkey || '').trim(),
      dataIv: String(ext.dataIv || ext.appiv || '').trim(),
      init: typeof ext.init === 'string' ? ext.init.trim() : '',
      ua: typeof ext.ua === 'string' ? ext.ua.trim() : '',
      version: ext.version, deviceId: ext.deviceId, token: ext.token,
      search: typeof ext.search === 'string' ? ext.search.trim() : ''
    };
  }
  return null;
}

// Routing predicate: { host, discovery, key, iv, init, ua } or null.
// host is the direct API host, discovery a .txt host-discovery URL;
// exactly one of them is non-empty. Encrypted ext returns null.
function appqiExtInfo(ext) {
  if (isEncryptedAppGetExt(ext)) return null;
  const cfg = appqiParseExt(ext);
  if (!cfg || !aesKeyLenOk(cfg.dataKey)) return null;
  const iv = aesKeyLenOk(cfg.dataIv) ? cfg.dataIv : cfg.dataKey;
  const host = usableHttpUrl(cfg.url);
  const discovery = usableHttpUrl(cfg.site);
  if (!host && !discovery) return null;
  const rawPrefix = ext && typeof ext === 'object' ? String(ext.prefix || '') : '';
  return {
    host: host ? host.replace(/\/+$/, '') : '',
    discovery: host ? '' : discovery,
    key: cfg.dataKey, iv, init: cfg.init || '', ua: cfg.ua || '',
    prefix: rawPrefix === 'getappapi' ? 'getappapi' : 'qijiappapi'
  };
}

function appqiVod(v) {
  return {
    vod_id: String(v.vod_id), vod_name: v.vod_name,
    vod_pic: v.vod_pic, vod_remarks: v.vod_remarks
  };
}

// filter_type_list shapes vary; normalise to [{key,name,value:[{n,v}]}].
function appqiFilters(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const g of raw) {
    if (!g || typeof g !== 'object') continue;
    const values = g.value || g.values || g.list || g.items || [];
    const value = (Array.isArray(values) ? values : [])
      .map((v) => (v && typeof v === 'object')
        ? { n: String(v.n ?? v.name ?? v.v ?? ''), v: String(v.v ?? v.value ?? v.n ?? '') }
        : { n: String(v), v: String(v) })
      .filter((v) => v.n);
    if (!value.length) continue;
    out.push({ key: String(g.key || g.name || ''), name: String(g.name || g.key || ''), value });
  }
  return out.length ? out : null;
}

class AppQiEngine {
  constructor(site, prefix) {
    this.site = site;
    this.cfg = appqiParseExt(site.ext) || {};
    this.prefix = prefix === 'getappapi' ? 'getappapi' : 'qijiappapi';
    this.key = this.cfg.dataKey;
    this.iv = aesKeyLenOk(this.cfg.dataIv) ? this.cfg.dataIv : this.cfg.dataKey;
    this.host = null;
    this.searchName = '';
    this.searchHeader = null;
    this.sigName = '';
    this.sigSalt = '';
  }
  async init() {
    const info = appqiExtInfo(this.site.ext);
    if (!info) throw new Error('AppQi/AppGet 站点 ext 未包含可用地址与 dataKey（可能是加密 ext，桌面端暂不支持）');
    if (info.host) { this.host = info.host; return this.host; }
    const r = await httpRequest(info.discovery, {
      timeout: 15000,
      headers: { 'User-Agent': this.cfg.ua || 'okhttp/3.10.0', ...(this.site.headers || {}) },
      headerRules: this.site._headerRules || []
    });
    if (r.statusCode >= 400) throw new Error(`AppQi/AppGet 主机发现文件 HTTP ${r.statusCode}`);
    const text = decodeText(r.body, r.headers).trim();
    const obj = text.startsWith('{') ? tryJsonParse(text) : null;
    const found = (obj && (obj.domain || obj.host || obj.url)) ||
      (text.match(/https?:\/\/[^\s"'<>]+/) || [])[0] || '';
    const host = usableHttpUrl(found);
    if (!host) throw new Error('AppQi/AppGet 主机发现文件未包含主机地址，站点可能已失效');
    this.host = host.replace(/\/+$/, '');
    return this.host;
  }
  headers(extra) {
    return {
      'User-Agent': this.cfg.ua || 'okhttp/3.10.0',
      'Content-Type': 'application/x-www-form-urlencoded',
      'app-user-device-id': this.cfg.deviceId || '',
      'app-version-code': this.cfg.version || '',
      'app-api-verify-time': String(Math.floor(Date.now() / 1000)),
      'app-ui-mode': 'light',
      ...(this.cfg.token ? { 'app-user-token': this.cfg.token } : {}),
      ...(this.site.headers || {}),
      ...(extra || {})
    };
  }
  async call(path, bodyObj, extraHeaders) {
    const body = new URLSearchParams(
      Object.entries(bodyObj || {}).map(([k, v]) => [k, String(v)])).toString();
    const r = await httpRequest(`${this.host}/api.php/${this.prefix}.index/${path}`, {
      method: 'POST', timeout: 20000, headers: this.headers(extraHeaders),
      headerRules: this.site._headerRules || [], body
    });
    const text = decodeText(r.body, r.headers).trim();
    const j = tryJsonParse(text);
    if (!j) throw new Error(`AppQi/AppGet HTTP ${r.statusCode} 返回非 JSON: ${text.slice(0, 120)}`);
    if (j.data == null || j.data === '') {
      throw new Error(`AppQi/AppGet HTTP ${r.statusCode} 无 data 字段: ${text.slice(0, 160)}`);
    }
    if (typeof j.data === 'object') return j.data;
    let plain;
    try { plain = aesCbcDecB64(j.data, this.key, this.iv); } catch (e) {
      throw new Error('AppQi/AppGet data 解密失败（dataKey/dataIv 可能已轮换）: ' + e.message);
    }
    const out = tryJsonParse(plain);
    if (!out) throw new Error('AppQi/AppGet data 解密后不是 JSON');
    return out;
  }
  async home() {
    const initName = this.cfg.init || (this.prefix === 'getappapi' ? 'initV119' : 'initV122');
    const d = await this.call(initName, {});
    // box_config carries the rotated search endpoint name (and an
    // optional search signature/header); failure here is non-fatal.
    if (d.box_config) {
      try {
        const swapped = [...this.key].reverse().join('');
        const iv = crypto.createHash('md5').update(swapped).digest('hex').slice(0, 16);
        const box = JSON.parse(aesCbcDecB64(d.box_config, swapped, iv));
        if (box.search_name) this.searchName = String(box.search_name);
        if (box.signature_name && box.signature_value) {
          this.sigName = String(box.signature_name);
          const v = String(box.signature_value);
          const rev = (x) => [...x].reverse().join('');
          this.sigSalt = v.length < 8 ? rev(v) : rev(v.slice(0, -8)) + rev(v.slice(-8));
        }
        if (box.api_header && box.api_header.key) {
          this.searchHeader = { [box.api_header.key]: box.api_header.value };
        }
      } catch { /* keep defaults */ }
    }
    const classes = [];
    const filters = {};
    for (const t of d.type_list || []) {
      if (!t) continue;
      classes.push({ type_id: t.type_id, type_name: t.type_name });
      const f = appqiFilters(t.filter_type_list);
      if (f) filters[String(t.type_id)] = f;
    }
    return { class: classes, filters, list: (d.recommend_list || []).map(appqiVod).slice(0, 60) };
  }
  async category(tid, pg, extend) {
    const body = { type_id: String(tid), page: String(pg || 1) };
    if (extend && typeof extend === 'object') {
      for (const [k, v] of Object.entries(extend)) if (v !== '' && v != null) body[k] = v;
    }
    const d = await this.call(`typeFilterVodList?page=${pg || 1}`, body);
    return { list: (d.recommend_list || []).map(appqiVod), page: pg || 1 };
  }
  async search(wd, pg) {
    if (!this.searchName && !this.cfg.search) await this.home().catch(() => {});
    const body = { type_id: 0, keywords: wd, page: pg || 1 };
    if (this.sigName && this.sigSalt) {
      const ts = String(Math.floor(Date.now() / 1000));
      const md5 = crypto.createHash('md5')
        .update(`/${this.sigName}-${ts}-sb-0-${this.sigSalt}`).digest('hex');
      body[this.sigName] = `${ts}-sb-0-${md5}`;
    }
    const d = await this.call(this.cfg.search || this.searchName || 'searchList', body, this.searchHeader);
    return { list: (d.search_list || []).map(appqiVod), page: pg || 1 };
  }
  async detail(id) {
    const d = await this.call('vodDetail', { vod_id: String(id) });
    const v = d.vod || {};
    const from = [], urls = [];
    for (const pl of d.vod_play_list || []) {
      const parse = (pl.player_info || {}).parse || '';
      const eps = (pl.urls || []).map((u) => {
        const ep = u.parse_api_url && /^https?:\/\//.test(u.parse_api_url)
          ? u.parse_api_url
          : `parse_api=${parse}&url=${aesCbcEncB64(u.url || '', this.key, this.iv)}&token=${u.token || ''}`;
        const name = String(u.name || '播放').replace(/[#$|]/g, ' ');
        return `${name}$${ep}|${String(v.vod_name || '').replace(/[#$|]/g, ' ')}|${u.nid || ''}`;
      });
      if (!eps.length) continue;
      from.push(String((pl.player_info || {}).show || '默认').replace(/[#$]/g, ' '));
      urls.push(eps.join('#'));
    }
    return {
      list: [{
        vod_id: String(id), vod_name: v.vod_name, vod_pic: v.vod_pic, vod_remarks: v.vod_remarks,
        vod_content: v.vod_content, vod_actor: v.vod_actor, vod_director: v.vod_director,
        vod_play_from: from.join('$$$'), vod_play_url: urls.join('$$$')
      }]
    };
  }
  async play(id) {
    const s = String(id || '').split('|')[0];
    if (/^https?:\/\//i.test(s)) {
      if (!/[?&](?:url|key)=/.test(s) && /\.(?:m3u8|mp4|mkv)(?:[?#]|$)/i.test(s)) {
        return { url: s, parse: 0, header: requestHeaders(s, this.site._headerRules || [], this.site.headers || {}) };
      }
      if (/[?&](?:url|key)=/.test(s)) {
        // parse_api_url https form: JSON {url} / {data:{url}}, else the
        // page itself needs web parsing.
        try {
          const r = await httpRequest(s, {
            timeout: 20000,
            headers: { 'User-Agent': this.cfg.ua || 'okhttp/3.10.0', ...(this.site.headers || {}) },
            headerRules: this.site._headerRules || []
          });
          const txt = decodeText(r.body, r.headers);
          const j = tryJsonParse(txt.trim()) || {};
          const found = j.url || (j.data && j.data.url) ||
            ((txt.match(/"url"\s*:\s*"([^"]+)"/) || [])[1] || '').replace(/\\\//g, '/');
          if (found && /^https?:\/\//i.test(found)) return { url: found, parse: 0 };
        } catch { /* fall through to parse */ }
        return { url: s, parse: 1 };
      }
      return { url: s, parse: 1 };
    }
    // parse_api=<enc>&url=<aes>&token= form: decrypt url=, then vodParse.
    const decrypted = s.replace(/(&url=)(.*?)(?=&token)/,
      (m, a, b) => a + aesCbcDecB64(b, this.key, this.iv));
    const body = decrypted.replace(/(url=)(.*?)(?=&token)/,
      (m, a, b) => a + encodeURIComponent(b));
    const t = String(Math.floor(Date.now() / 1000));
    const sign = aesCbcEncB64(t, this.key, this.iv);
    const r = await httpRequest(`${this.host}/api.php/${this.prefix}.index/vodParse`, {
      method: 'POST', timeout: 20000, body,
      headers: this.headers({ 'app-api-verify-time': t, 'app-api-verify-sign': sign }),
      headerRules: this.site._headerRules || []
    });
    const j = tryJsonParse(decodeText(r.body, r.headers).trim());
    if (!j || !j.data) throw new Error(`AppQi/AppGet vodParse 未返回播放地址 (HTTP ${r.statusCode})`);
    const dec = typeof j.data === 'object' ? j.data
      : tryJsonParse(aesCbcDecB64(j.data, this.key, this.iv));
    if (!dec) throw new Error('AppQi/AppGet vodParse data 解密失败');
    const inner = typeof dec.json === 'string' ? (tryJsonParse(dec.json) || {}) : dec;
    const url = inner.url || dec.url || '';
    if (!/^https?:\/\//i.test(url)) throw new Error('AppQi/AppGet vodParse 未返回可用播放地址');
    return { url, parse: 0 };
  }
}

async function appqiEngineCall(state, site, action, payload, prefix) {
  payload = payload || {};
  if (action === 'init') return { ok: true };
  const usePrefix = prefix === 'getappapi' || prefix === 'qijiappapi'
    ? prefix
    : ((site && site._enginePrefix) || 'qijiappapi');
  const pg = Number(payload.pg) || 1;
  if (action === 'play') {
    const s = String(payload.id || '').split('|')[0];
    if (/^https?:\/\//i.test(s) && !/[?&](?:url|key)=/.test(s) &&
        /\.(?:m3u8|mp4|mkv)(?:[?#]|$)/i.test(s)) {
      return { url: s, parse: 0, header: requestHeaders(s, site._headerRules || [], site.headers || {}) };
    }
  }
  const cacheSite = { ...site, key: engineSiteKey(site) + '|' + usePrefix };
  return withCachedEngine(state, 'appqiCache', cacheSite,
    () => new AppQiEngine(site, usePrefix), (engine) => {
      if (action === 'home') return engine.home();
      if (action === 'category') return engine.category(payload.tid, pg, payload.extend);
      if (action === 'detail') return engine.detail(payload.id);
      if (action === 'search') return engine.search(String(payload.wd || ''), pg);
      if (action === 'play') return engine.play(payload.id);
      throw new Error('未知操作: ' + action);
    });
}

/* ================================================================
 * Moyu bridge engine (NiuLai / AppGhg / App88 / App3Q / AppUn)
 * The plugin author's server-driven bridge: messages are AES-128-CBC
 * JSON in a {"moyufucking": base64} envelope POSTed to a .php
 * endpoint. The server answers prepare with an HTTP request for the
 * client to perform plus a ticket; the client performs it and
 * "consumes" the reply until the server returns a scene result.
 * KEY/IV/ACCESS constants below are taken from the public
 * implementations (AoAoAoLion/yingxia-selfhost): the NiuLai group
 * from NiuLai.js.txt, the App88 group from App88.js.txt (App3Q.js.txt
 * carries the same group). AppUn has no public constants; it is
 * tried with the NiuLai group first and fails with a clear error if
 * that group does not fit.
 * ================================================================ */
const BRIDGE_KEY_GROUPS = {
  // Source: public NiuLai.js.txt (also used for AppGhg, and tried for AppUn).
  niulai: {
    key: 'R7uK3mP9xV2bN5qL', iv: 'T4gH8jS1dF6aZ0cW',
    access: ['NlBridgeAccess', 'cfe5cf91398c417e42c1d57c09804244903833e63b3aff7f']
  },
  // Source: public App88.js.txt; App3Q.js.txt carries the same group.
  app88: {
    key: 'XyeDA1uF8x3WcIeE', iv: 'ohkb6oSM7yyZKZzo',
    access: ['FGAjpziyjdOV', '27f682b57aaf58c78e8c09cd22b34e324919470b25958322']
  }
};
const BRIDGE_DEFAULT_PHP = {
  niulai: 'https://max.moyu666666.top/niulai.php',
  app88: 'https://max.moyu666666.top/app88.php',
  app3q: 'https://max.moyu666666.top/app3q.php',
  appun: 'https://max.moyu666666.top/appun.php'
};
// Station name -> bridge site code / playname, for stations whose ext
// is encrypted (the code then comes from the name, the endpoint from
// the family default). niulai/app88/app3q values are `site` codes;
// appun values are `playname`s sent as prepare extras.
const BRIDGE_NAME_MAP = {
  '云岫': { family: 'niulai', code: 'yunxiu' },
  '竹隐': { family: 'niulai', code: 'zhuyin' },
  '玉阶': { family: 'niulai', code: 'yujie' },
  '香篆': { family: 'niulai', code: 'xiangzhu' },
  '纸鸢': { family: 'niulai', code: 'zhiyuan' },
  '摆烂': { family: 'app88', code: 'bl' },
  '长泽': { family: 'app88', code: 'legacy_a' },
  '疏影': { family: 'appun', playname: 'sy' },
  '枕霜': { family: 'appun', playname: 'zs' },
  '南枝': { family: 'appun', playname: 'nz' },
  '沐辞': { family: 'appun', playname: 'mc' },
  '马猴': { family: 'app3q', code: 'mh' }
};

function bridgeClassFamily(site) {
  let cls = String((site && site.api) || '').trim().replace(/^csp_/i, '');
  cls = cls.replace(/^HB/i, '').replace(/CAT$/i, '').replace(/Guard$/i, '')
    .replace(/(?:amnsv2|amns)$/i, '');
  if (/^niulai$/i.test(cls) || /^appghg$/i.test(cls)) return 'niulai';
  if (/^app88$/i.test(cls)) return 'app88';
  if (/^app3q$/i.test(cls)) return 'app3q';
  if (/^appun$/i.test(cls)) return 'appun';
  return '';
}

function bridgeNameLookup(name) {
  // 站名形如「⛰️┆云岫┆4K」「🎋┆竹隐┆APP」：只留汉字核心再匹配
  const cleaned = String(name || '').replace(/[^\u4e00-\u9fff]/g, '')
    .replace(/(?:影视|视频|影院|动漫)$/, '');
  return BRIDGE_NAME_MAP[cleaned] || null;
}

// Plain ext shapes: dict {php|url|api, site, playname}, a JSON string
// of that dict, or a bridge URL ".../<family>.php?site=<code>".
function bridgeParsePlainExt(ext) {
  let cfg = null;
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) cfg = ext;
  else if (typeof ext === 'string' && ext.trim().startsWith('{')) cfg = tryJsonParse(ext.trim());
  if (cfg) {
    const php = usableHttpUrl(cfg.php || cfg.url || cfg.api ||
      (typeof cfg.host === 'string' && /\.php(?:[?#]|$)/i.test(cfg.host) ? cfg.host : ''));
    if (!php) return null;
    return {
      php,
      site: typeof cfg.site === 'string' ? cfg.site.trim() : '',
      playname: typeof cfg.playname === 'string' ? cfg.playname.trim() : ''
    };
  }
  if (typeof ext === 'string') {
    const url = usableHttpUrl(ext);
    if (url && /\.php(?:[?#]|$)/i.test(url)) {
      let site = '';
      try { site = new URL(url).searchParams.get('site') || ''; } catch {}
      return { php: url, site, playname: '' };
    }
  }
  return null;
}

function bridgeFamilyFromPhp(php) {
  const m = String(php || '').match(/\/(niulai|app88|app3q|appun|appghg)\.php(?:[?#]|$)/i);
  if (!m) return '';
  const f = m[1].toLowerCase();
  return f === 'appghg' ? 'niulai' : f;
}

// Routing predicate: { family, php, site, playname, extra } or null.
// Plain ext is parsed directly; encrypted ext is routable only when
// the station name maps to a known code/playname (otherwise null, so
// the station stays locked instead of guessing).
function bridgeSiteInfo(site) {
  if (!site || typeof site !== 'object') return null;
  const plain = bridgeParsePlainExt(site.ext);
  const named = bridgeNameLookup(site.name);
  const classFamily = bridgeClassFamily(site);
  const family = (plain && bridgeFamilyFromPhp(plain.php)) || classFamily ||
    (named && named.family) || '';
  if (!family) return null;
  let php = plain ? plain.php : '';
  let code = plain ? plain.site : '';
  let playname = plain ? plain.playname : '';
  if (!plain) {
    // App3Q dict ext carries direct-API credentials ({host, finger,
    // sk, ...}); route it through the app3q bridge as site=mh.
    if (family === 'app3q' && site.ext && typeof site.ext === 'object' &&
        !Array.isArray(site.ext) && Object.keys(site.ext).length) {
      code = (named && named.code) || 'mh';
    } else {
      // Encrypted / missing ext: only a mapped station name can route.
      if (!named) return null;
      code = named.code || '';
      playname = named.playname || '';
    }
  } else {
    if (!code && !playname && named) { code = named.code || ''; playname = named.playname || ''; }
    if (family === 'app88' && !code && playname) code = playname;
    if (family === 'appun' && !playname && code) playname = code;
  }
  if (family === 'appun') {
    if (!playname) return null;
    if (!php) php = BRIDGE_DEFAULT_PHP.appun;
    return { family, php, site: '', playname, extra: { playname } };
  }
  if (family === 'app3q') {
    // App3Q carries the code in the php query; bridge site stays ''.
    if (!php) {
      if (!code) return null;
      php = BRIDGE_DEFAULT_PHP.app3q + '?site=' + encodeURIComponent(code);
    }
    return { family, php, site: '', playname: playname || code, extra: {} };
  }
  // niulai / app88 need a site code.
  if (!code) return null;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(code)) return null;
  if (!php) php = BRIDGE_DEFAULT_PHP[family];
  if (family === 'app88' && !/[?&]site=/.test(php)) {
    php += (php.includes('?') ? '&' : '?') + 'site=' + encodeURIComponent(code);
  }
  return { family, php, site: code, playname: playname || '', extra: {} };
}

/* ---- perform() safety: the bridge server asks us to fetch an
 * arbitrary URL, so validate every hop ourselves: http/https GET or
 * POST only, no media extensions, no loopback/private/link-local
 * targets (literal or DNS-resolved, pinned to the validated address
 * to avoid rebinding), capped response size. ---- */
const BRIDGE_MEDIA_EXT_RE = /\.(?:m3u8|mp4|mkv|ts|m4s|mpd|aac|key|mp3|flv|avi|mov|webm|wmv|m4a|ogg|wav|flac|jpg|jpeg|png|gif|webp|bmp)$/i;
const BRIDGE_MAX_BODY = 4 * 1024 * 1024;

function isPrivateIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (s.includes(':')) {
    if (s === '::1' || s === '::') return true;
    if (/^fe[89ab]/.test(s)) return true; // fe80::/10 link-local
    if (/^f[cd]/.test(s)) return true; // fc00::/7 unique-local
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  const parts = s.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared space
    (a === 192 && b === 0) || (a === 198 && b === 51) || (a === 203 && b === 0) ||
    a >= 224; // multicast / reserved
}

async function bridgeValidateTarget(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch {
    throw new Error('bridge 代发请求地址无效');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('bridge 代发请求仅允许 http/https: ' + u.protocol);
  }
  if (u.username || u.password) throw new Error('bridge 代发请求地址不允许携带凭据');
  if (BRIDGE_MEDIA_EXT_RE.test(u.pathname)) {
    throw new Error('bridge 代发请求拒绝媒体地址: ' + u.pathname);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('bridge 代发请求拒绝内网/loopback 地址: ' + host);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    if (isPrivateIp(host)) throw new Error('bridge 代发请求拒绝内网/loopback 地址: ' + host);
    return { url: u, pinned: null };
  }
  let addrs = [];
  try { addrs = await dns.promises.lookup(host, { all: true }); } catch { addrs = []; }
  if (addrs.length) {
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        throw new Error('bridge 代发请求拒绝内网/loopback 地址: ' + host);
      }
    }
    const v4 = addrs.find((a) => a.family === 4) || addrs[0];
    return { url: u, pinned: v4 };
  }
  // DNS did not resolve locally (e.g. proxy/TUN fake-ip setups resolve
  // elsewhere); let the request itself fail if the host is bogus.
  return { url: u, pinned: null };
}

function bridgePerformOnce(target, method, headers, body) {
  return new Promise((resolve, reject) => {
    const u = target.url;
    const lib = u.protocol === 'https:' ? https : http;
    const opts = { method, headers, rejectUnauthorized: false, agent: false };
    if (target.pinned) {
      opts.lookup = (_host, _opts, cb) => cb(null, target.pinned.address, target.pinned.family);
    }
    if (u.protocol === 'https:' && !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) && !u.hostname.includes(':')) {
      opts.servername = u.hostname;
    }
    const req = lib.request(u, opts, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > BRIDGE_MAX_BODY) {
          req.destroy();
          reject(new Error('bridge 代发响应过大 (>4MB)'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({
        status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks)
      }));
      res.on('error', reject);
    });
    req.setTimeout(30000, () => req.destroy(new Error('bridge 代发请求超时 (30s)')));
    req.on('error', reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

async function bridgePerform(request) {
  const method = String((request && request.method) || 'GET').trim().toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new Error('bridge 代发请求仅允许 GET/POST: ' + method);
  }
  const headers = {};
  const rawHeaders = request && request.headers && !Array.isArray(request.headers)
    ? request.headers : {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const lower = String(name).toLowerCase();
    if (!name || value == null || value === '') continue;
    if (['host', 'content-length', 'connection', 'transfer-encoding'].includes(lower)) continue;
    headers[name] = String(value);
  }
  let body = null;
  if (method === 'POST') {
    body = request.body_b64 != null
      ? Buffer.from(String(request.body_b64 || ''), 'base64')
      : Buffer.from(String(request.body || ''), 'utf8');
    if (body.length > 1024 * 1024) throw new Error('bridge 代发请求体过大 (>1MB)');
    headers['Content-Length'] = String(body.length);
  }
  let url = String((request && request.url) || '').trim();
  let curMethod = method;
  let curBody = body;
  for (let hop = 0; hop <= 5; hop++) {
    const target = await bridgeValidateTarget(url);
    const res = await bridgePerformOnce(target, curMethod, headers, curBody);
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && location) {
      if (hop === 5) throw new Error('bridge 代发请求重定向次数过多');
      url = new URL(location, url).href;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
        curMethod = 'GET';
        curBody = null;
        delete headers['Content-Length'];
      }
      continue;
    }
    const decoded = await decodeBody(res.body, res.headers['content-encoding'], BRIDGE_MAX_BODY);
    if (decoded.length > BRIDGE_MAX_BODY) throw new Error('bridge 代发响应过大 (>4MB)');
    const outHeaders = {};
    for (const [k, v] of Object.entries(res.headers)) {
      outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    return { status: res.status, headers: outHeaders, body: decodeText(decoded, res.headers) };
  }
  throw new Error('bridge 代发请求重定向次数过多');
}

class BridgeResetError extends Error {
  constructor(message) { super(message); this.reset = true; }
}

// device/hardware/bridge-state persist per station on the caller's
// state object, surviving engine-instance cache expiry/failure.
function bridgeIdentity(state, site, info) {
  const store = engineCacheMap(state, 'bridgeIdentity');
  const key = engineSiteKey(site) + '|' + info.family + '|' + (info.site || info.playname);
  let identity = store.get(key);
  if (!identity) {
    identity = {
      device: crypto.randomBytes(8).toString('hex'),
      hardware: crypto.randomBytes(6).toString('hex').match(/../g).join(':'),
      state: null, ready: false, playname: '', profile: null,
      contexts: new Map()
    };
    store.set(key, identity);
  }
  return identity;
}

function bridgeDeviceProfile(identity) {
  if (identity.profile) return identity.profile;
  const uuid = () => {
    const h = crypto.randomBytes(16).toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  const now = Date.now();
  identity.profile = {
    schema: 1, uuid: uuid(), did: uuid(),
    androidId: crypto.randomBytes(8).toString('hex'),
    createdAt: now, updatedAt: now,
    name: 'Pixel 7', model: 'Pixel 7', device: 'panther', brand: 'google',
    manufacturer: 'Google', product: 'panther', hardware: 'panther',
    bootloader: 'unknown', display: 'TQ3A.230901.001', host: 'abfarm',
    tags: 'release-keys', type: 'user',
    finger: 'google/panther/panther:13/TQ3A.230901.001/10750268:user/release-keys',
    version: '13', sdkInt: 33, isPhysicalDevice: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A.230901.001) AppleWebKit/537.36 Chrome/122.0 Mobile Safari/537.36'
  };
  return identity.profile;
}

class BridgeEngine {
  constructor(site, info, identity) {
    this.site = site;
    this.info = info;
    this.identity = identity;
    this.group = info.family === 'app88' || info.family === 'app3q'
      ? BRIDGE_KEY_GROUPS.app88 : BRIDGE_KEY_GROUPS.niulai;
  }
  async init() { /* lazy: the init scene runs on first real action */ }
  label() {
    const code = this.info.site || this.info.playname;
    return this.info.family + (code ? '(' + code + ')' : '');
  }
  async send(message) {
    const [name, secret] = this.group.access;
    const body = JSON.stringify({
      moyufucking: aesCbcEncB64(JSON.stringify({ [name]: secret, ...message }),
        this.group.key, this.group.iv)
    });
    const appunHint = this.info.family === 'appun'
      ? '（AppUn 按 NiuLai 密钥组试连，密钥组可能不同）' : '';
    let r;
    try {
      r = await httpRequest(this.info.php, {
        method: 'POST', timeout: 30000, body,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        headerRules: this.site._headerRules || []
      });
    } catch (e) {
      throw new Error(this.label() + ' bridge 请求失败' + appunHint + ': ' + e.message);
    }
    const text = decodeText(r.body, r.headers).trim();
    const envelope = tryJsonParse(text);
    if (!envelope || typeof envelope.moyufucking !== 'string') {
      throw new Error(`${this.label()} bridge HTTP ${r.statusCode} 响应无效${appunHint}: ${text.slice(0, 160)}`);
    }
    let answer;
    try {
      answer = JSON.parse(aesCbcDecB64(envelope.moyufucking, this.group.key, this.group.iv));
    } catch (e) {
      throw new Error(`${this.label()} bridge 响应解密失败${appunHint}: ${e.message}`);
    }
    if (answer.ok) {
      if (!answer.data) throw new Error(this.label() + ' bridge data missing');
      return answer.data;
    }
    const data = answer.data || {};
    if ('state' in data) {
      this.identity.state = data.state;
      throw new Error(answer.error || this.label() + ' bridge failed');
    }
    if (answer.reset) {
      this.identity.state = null;
      this.identity.ready = false;
      throw new BridgeResetError(answer.error || 'bridge state expired');
    }
    throw new Error(answer.error || this.label() + ' bridge failed');
  }
  takeMeta(obj) {
    const playname = obj && (obj.playname || (obj.meta && obj.meta.playname));
    if (playname) this.identity.playname = String(playname).trim();
  }
  // niulai / appun prepare-consume loop (public _bridge.js shape).
  async callGeneric(scene, params) {
    for (let round = 0; round < 48; round++) {
      const prepared = await this.send({
        action: 'prepare', site: this.info.site, scene, params,
        state: this.identity.state, device_id: this.identity.device,
        hardware_id: this.identity.hardware, ...this.info.extra
      });
      this.takeMeta(prepared);
      if ('state' in prepared) this.identity.state = prepared.state;
      if (prepared.terminal && prepared.result) return prepared.result;
      if (!prepared.request) throw new Error(this.label() + ' bridge prepare request missing');
      const reply = await bridgePerform(prepared.request);
      const consumed = await this.send({
        action: 'consume', site: this.info.site, scene,
        ticket: prepared.ticket ?? null, status: reply.status, body: reply.body,
        ...this.info.extra
      });
      this.takeMeta(consumed);
      if ('state' in consumed) this.identity.state = consumed.state;
      if (!consumed.next) {
        return consumed.result && typeof consumed.result === 'object' && !Array.isArray(consumed.result)
          ? consumed.result : {};
      }
    }
    throw new Error(this.label() + ' bridge exceeded round limit');
  }
  // app88 loop (public App88.js shape: profile device, body_b64).
  async callApp88(scene, params) {
    const profile = bridgeDeviceProfile(this.identity);
    let current = this.identity.state || '';
    for (let round = 0; round < 128; round++) {
      const prepare = { action: 'prepare', scene, params: params || {}, device_id: profile.did };
      if (current) prepare.state = current;
      const prepared = await this.send(prepare);
      const next = String(prepared.state ?? current).trim();
      if (prepared.result && typeof prepared.result === 'object') {
        this.identity.state = next;
        this.takeMeta(prepared); this.takeMeta(prepared.result);
        return prepared.result;
      }
      const ticket = String(prepared.ticket || '').trim();
      if (!prepared.request || !ticket) throw new Error('app88 bridge prepare response is invalid');
      let reply;
      try {
        reply = await bridgePerform(prepared.request);
        if ('state' in prepared) this.identity.state = next;
      } catch (error) {
        if (scene !== 'play') throw error;
        reply = { status: 599, headers: {}, body: '' };
      }
      const consumed = await this.send({
        action: 'consume', scene, ticket, status: reply.status,
        headers: reply.headers,
        body_b64: Buffer.from(reply.body, 'utf8').toString('base64')
      });
      const after = String(consumed.state ?? next).trim();
      if (consumed.result && typeof consumed.result === 'object') {
        this.identity.state = after;
        this.takeMeta(consumed); this.takeMeta(consumed.result);
        return consumed.result;
      }
      if (consumed.terminal || !consumed.next) {
        throw new Error('app88 bridge consume response is invalid');
      }
      current = after;
    }
    throw new Error('app88 bridge request exceeded round limit');
  }
  // app3q loop (public App3Q.js shape: per-scene state, GET only).
  async callApp3q(scene, params) {
    let state = null;
    for (let round = 0; round < 4; round++) {
      const prepared = await this.send({
        action: 'prepare', scene, params, client_time_ms: Date.now(),
        device_id: this.identity.device, state
      });
      if (prepared.terminal && prepared.result) return prepared.result;
      const ticket = String(prepared.ticket || '');
      if (!prepared.request || !ticket) throw new Error('App3Q bridge 准备结果无效');
      if ('state' in prepared) state = prepared.state;
      if (String(prepared.request.method || 'GET').toUpperCase() !== 'GET') {
        throw new Error('App3Q bridge 仅允许 GET 代发请求');
      }
      const reply = await bridgePerform({ ...prepared.request, method: 'GET' });
      const consumed = await this.send({
        action: 'consume', scene, params, ticket, status: reply.status,
        headers: reply.headers, body: reply.body, state
      });
      if (consumed.result) return consumed.result;
      if (consumed.terminal) throw new Error('App3Q bridge 终止结果为空');
      if (!consumed.next) throw new Error('App3Q bridge 响应结果无效');
      if ('state' in consumed) state = consumed.state;
    }
    throw new Error('App3Q bridge 请求链过长');
  }
  async callScene(scene, params) {
    if (this.info.family === 'app88') return this.callApp88(scene, params);
    if (this.info.family === 'app3q') return this.callApp3q(scene, params);
    return this.callGeneric(scene, params);
  }
  async ensure() {
    if (this.identity.ready) return;
    if (this.info.family === 'app88') {
      if (!this.identity.state) {
        await this.callApp88('init', { device: bridgeDeviceProfile(this.identity) });
        if (!this.identity.state) throw new Error('app88 bridge state is missing');
      }
    } else if (this.info.family === 'niulai' || this.info.family === 'appun') {
      if (this.identity.state == null) await this.callGeneric('init', { sdk: 28 });
    }
    this.identity.ready = true;
  }
  async call(scene, params) {
    try {
      await this.ensure();
      return await this.callScene(scene, params);
    } catch (error) {
      if (!(error instanceof BridgeResetError) || scene === 'init') throw error;
      this.identity.state = null;
      this.identity.ready = false;
      await this.ensure();
      return this.callScene(scene, params);
    }
  }
}

const bridgeB64Url = (text) => Buffer.from(String(text), 'utf8').toString('base64url');
const bridgeUnb64Url = (data) =>
  Buffer.from(String(data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const bridgeLabel = (text) => String(text || '').replace(/[#$]/g, ' ').trim() || '播放';

function bridgeVideos(list) {
  return (Array.isArray(list) ? list : [])
    .filter((v) => v && (v.id ?? v.vod_id) && (v.name ?? v.vod_name))
    .map((v) => ({
      vod_id: String(v.id ?? v.vod_id), vod_name: String(v.name ?? v.vod_name),
      vod_pic: String(v.pic ?? v.vod_pic ?? ''), vod_remarks: String(v.remarks ?? v.vod_remarks ?? '')
    }));
}
function bridgeFilters(filters) {
  const out = {};
  for (const [tid, groups] of Object.entries(filters || {})) {
    const list = (Array.isArray(groups) ? groups : []).map((g) => ({
      key: String((g && g.key) || '').trim(),
      name: String((g && (g.name || g.key)) || '').trim(),
      value: (((g && (g.values || g.value)) || []))
        .filter((v) => v && v.n)
        .map((v) => ({ n: String(v.n), v: String(v.v ?? '') }))
    })).filter((g) => g.key && g.value.length);
    if (list.length) out[tid] = list;
  }
  return out;
}
function bridgePage(pg, result) {
  const list = bridgeVideos(result && result.list);
  const page = Math.max(1, Number(result && result.page) || pg);
  const limit = Math.max(1, Number(result && result.limit) || 20);
  const total = Math.max(Number(result && result.total) || 0, list.length);
  const pagecount = Math.max(page,
    Number(result && (result.pagecount ?? result.pages)) ||
    (total === 0 ? page : Math.ceil(total / limit)));
  return { list, page, pagecount, limit, total };
}
function bridgeHome(result) {
  const classes = ((result && (result.classes || result.class)) || [])
    .filter((c) => c && String(c.type_id ?? c.id ?? '').trim() && String(c.type_name ?? c.name ?? '').trim())
    .map((c) => ({
      type_id: String(c.type_id ?? c.id).trim(),
      type_name: String(c.type_name ?? c.name).trim()
    }));
  return {
    class: classes,
    list: bridgeVideos(result && result.list).slice(0, 60),
    filters: bridgeFilters(result && result.filters)
  };
}
function bridgeDetail(engine, id, result) {
  const vod = (result && result.vod) || {};
  if (vod.vod_play_url) {
    return {
      list: [{
        vod_id: String(vod.vod_id || vod.id || id), vod_name: String(vod.vod_name || vod.name || ''),
        vod_pic: String(vod.vod_pic || vod.pic || ''), vod_remarks: String(vod.vod_remarks || vod.remarks || ''),
        vod_play_from: String(vod.vod_play_from || ''), vod_play_url: String(vod.vod_play_url)
      }]
    };
  }
  const sources = Array.isArray(result && result.sources) ? result.sources
    : (Array.isArray(vod.video_list) ? vod.video_list : []);
  const names = [], urls = [], episodes = [];
  for (const source of sources) {
    const items = [];
    ((source && source.episodes) || []).forEach((episode, index) => {
      if (!episode) return;
      const title = bridgeLabel(episode.name || `第${index + 1}集`);
      const playId = String(episode.play_id ?? episode.id ?? '').trim();
      const url = String(episode.url || '').trim();
      if (engine.info.family === 'niulai' || engine.info.family === 'appun') {
        if (!url || url === '*') return;
        const line = String(episode.line || '').trim();
        items.push(`${title}$smtv:${bridgeB64Url(line)}:${bridgeB64Url(title)}:${bridgeB64Url(url)}`);
        episodes.push({ title, line, url });
      } else if (playId) {
        items.push(`${title}$${playId}`);
      } else if (url && url !== '*') {
        items.push(`${title}$${url}`);
      }
    });
    if (items.length) {
      names.push(bridgeLabel((source && source.name) || `线路${names.length + 1}`));
      urls.push(items.join('#'));
    }
  }
  const playname = engine.identity.playname;
  const lineNames = playname && engine.info.family === 'app88'
    ? names.map((n, i) => (names.length > 1 ? `${playname}${i + 1}` : playname))
    : names;
  const item = {
    vod_id: String(vod.id ?? vod.vod_id ?? id),
    vod_name: String(vod.name ?? vod.vod_name ?? ''),
    vod_pic: String(vod.pic ?? vod.vod_pic ?? ''),
    vod_remarks: String(vod.remarks ?? vod.vod_remarks ?? ''),
    vod_year: String(vod.year ?? vod.vod_year ?? ''),
    vod_area: String(vod.area ?? vod.vod_area ?? ''),
    type_name: String(vod.type ?? vod.type_name ?? vod.class ?? ''),
    vod_actor: String(vod.actor ?? vod.vod_actor ?? ''),
    vod_director: String(vod.director ?? vod.vod_director ?? ''),
    vod_content: String(vod.content ?? vod.vod_content ?? vod.blurb ?? ''),
    vod_play_from: lineNames.join('$$$'),
    vod_play_url: urls.join('$$$')
  };
  for (const ep of episodes) {
    engine.identity.contexts.set(ep.line + '\n' + ep.url, { name: item.vod_name, episodes });
  }
  return { list: [item] };
}
function bridgeParseEpisode(id) {
  const s = String(id || '');
  if (s.startsWith('smtv:')) {
    const parts = s.slice(5).split(':');
    if (parts.length >= 3) {
      return {
        title: bridgeUnb64Url(parts[1]), line: bridgeUnb64Url(parts[0]),
        url: bridgeUnb64Url(parts.slice(2).join(':'))
      };
    }
    if (parts.length === 2) return { title: '', line: bridgeUnb64Url(parts[0]), url: bridgeUnb64Url(parts[1]) };
  }
  return { title: '', line: '', url: s };
}
async function bridgePlay(engine, payload) {
  const family = engine.info.family;
  const id = String((payload && payload.id) || '');
  if (family === 'app88' || family === 'app3q') {
    const result = await engine.call('play', family === 'app3q' ? { play_id: id } : { id });
    const url = String((result && result.url) || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error(engine.label() + ' bridge 未返回播放地址');
    const header = {};
    for (const [k, v] of Object.entries((result && (result.headers || result.header)) || {})) {
      if (k && v) header[k] = String(v);
    }
    return { url, parse: 0, ...(Object.keys(header).length && { header }) };
  }
  // niulai / appun: 'player' scene with episode candidates.
  const episode = bridgeParseEpisode(id);
  const contexts = engine.identity.contexts;
  const context = contexts.get(episode.line + '\n' + episode.url) ||
    [...contexts.values()].find((c) => c.episodes.some((e) => e.url === episode.url));
  const candidates = [episode];
  if (context && episode.title) {
    for (const other of context.episodes) {
      if (other.title === episode.title && (other.url !== episode.url || other.line !== episode.line)) {
        candidates.push(other);
      }
    }
  }
  let failure;
  for (let pass = 0; pass < 2; pass++) {
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      try {
        const answer = await engine.call('player', {
          flag: (payload && payload.flag) || '', url: candidate.url, line: candidate.line,
          title: candidate.title, vodname: context ? context.name : '', sdk: 28,
          force_session: pass > 0 && index === 0
        });
        const url = String((answer && answer.url) || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('bridge player 未返回播放地址');
        const header = {};
        for (const [k, v] of Object.entries((answer && (answer.header || answer.headers)) || {})) {
          if (k && v) header[k] = String(v);
        }
        const type = Number(answer && answer.type) || 0;
        return { url, parse: type === 0 ? 0 : 1, ...(Object.keys(header).length && { header }) };
      } catch (error) { failure = error; }
    }
  }
  throw failure || new Error(engine.label() + ' bridge 播放失败');
}

async function bridgeEngineCall(state, site, action, payload) {
  payload = payload || {};
  if (action === 'init') return { ok: true };
  const info = bridgeSiteInfo(site);
  if (!info) {
    throw new Error('bridge 站点无法路由（ext 加密且站名不在映射表内，或 ext 未包含 php/site）');
  }
  const pg = Number(payload.pg) || 1;
  const identity = bridgeIdentity(state, site, info);
  return withCachedEngine(state, 'bridgeCache', site,
    () => new BridgeEngine(site, info, identity), async (engine) => {
      const family = info.family;
      if (action === 'home') {
        const params = family === 'niulai' || family === 'appun' ? { filter: true, sdk: 28 } : {};
        return bridgeHome(await engine.call('home', params));
      }
      if (action === 'category') {
        const extend = {};
        if (payload.extend && typeof payload.extend === 'object') {
          for (const [k, v] of Object.entries(payload.extend)) if (k && v) extend[k] = v;
        }
        const params = family === 'app3q'
          ? { tid: String(payload.tid || ''), page: pg }
          : { tid: String(payload.tid || ''), page: pg, extend, ...(family === 'app88' ? {} : { sdk: 28 }) };
        return bridgePage(pg, await engine.call('category', params));
      }
      if (action === 'detail') {
        const params = family === 'niulai' || family === 'appun'
          ? { id: payload.id, sdk: 28 } : { id: payload.id };
        return bridgeDetail(engine, payload.id, await engine.call('detail', params));
      }
      if (action === 'search') {
        const wd = String(payload.wd || '');
        const params = family === 'niulai' || family === 'appun'
          ? { keyword: wd, page: pg, sdk: 28 } : { key: wd, page: pg };
        return bridgePage(pg, await engine.call('search', params));
      }
      if (action === 'play') return bridgePlay(engine, payload);
      throw new Error('未知操作: ' + action);
    });
}

module.exports = {
  cmsEngineCall, appysEngineCall, appgetEngineCall, appgetExtUrl,
  didaEngineCall, didaBase, pornhubEngineCall, porntrexEngineCall, xvideosEngineCall,
  PornZooVideosEngineCall, youjizzEngineCall, spankbangEngineCall,
  redtubeEngineCall, xhamsterEngineCall,
  appdramaEngineCall, appqiEngineCall, bridgeEngineCall,
  isAppDramaExt, appqiExtInfo, bridgeSiteInfo, isEncryptedAppGetExt,
  _didaParse: { didaParseList, didaParseDetail, didaParsePlay, phParseList, phParsePlay,
    adultParseList, adultConfig, porntrexParseDetail, xvideosParseDetail, pornzooParseList, pornzooParseDetail,
    youjizzParseDetail, spankbangParseDetail, xhamsterParseDetail, xhamsterDecipher },
  _appEngines: {
    aesCbcEncB64, aesCbcDecB64, aesEcbEncB64, aesEcbDecB64,
    protoField, parseProtoFields, dramaDecodeApiResult, dramaDecodeBeanPage,
    bridgeValidateTarget, isPrivateIp, BRIDGE_NAME_MAP
  }
};

