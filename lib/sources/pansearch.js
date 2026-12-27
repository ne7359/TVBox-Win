'use strict';
const { UA_DEFAULT, httpRequest } = require('./http');
const { tryJsonParse } = require('./config');
const { withPassword } = require('../../backend/alipan.cjs');
const { pushResolveDetail, pushPlay, shareFailure } = require('./pan-share');

/* ================================================================
 * 可配置网盘资源搜索适配器。
 *
 * 程序只定义通用 JSON 协议，不内置任何第三方域名或接口。用户通过
 * 配置提供 baseUrl、搜索/详情/取链模板和请求方式后才会发起请求。
 * ================================================================ */
const PANSEARCH_API = 'pansearch';
const RESOURCE_PREFIX = 'psr:';
const RESOURCE_ID_RE = /^[^\s/?#]{1,256}$/u;
const URL_TOKEN_RE = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const SEARCH_TOKENS = new Set(['q', 'page', 'pageSize', 'pan', 'exact']);
const DETAIL_TOKENS = new Set(['id']);
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'expect'
]);

const PAN_NAMES = Object.freeze({
  quark: '夸克网盘',
  uc: 'UC网盘',
  baidu: '百度网盘',
  ali: '阿里云盘',
  aliyun: '阿里云盘',
  guangya: '光鸭网盘',
  xunlei: '迅雷云盘',
  123: '123网盘',
  pan123: '123网盘',
  115: '115网盘',
  pan115: '115网盘',
  '139': '移动云盘',
  new139: '移动云盘',
  '189': '天翼云盘',
  pan189: '天翼云盘',
  pikpak: 'PikPak',
  magnet: '磁力链接',
  other: '其他链接'
});

const DIRECT_MEDIA_RE = /\.(?:mp4|mkv|m3u8|mov|ts|mts|m2ts|webm|avi|flv|wmv|m4v|mp3|m4a|aac|flac|ogg|wav)$/i;
const UNSUPPORTED_PAN = new Set(['pikpak', 'magnet']);
const PAN_ALIASES = Object.freeze({
  quark: 'quark',
  uc: 'uc',
  baidu: 'baidu',
  ali: 'ali',
  aliyun: 'ali',
  alipan: 'ali',
  aliyundrive: 'ali',
  guangya: 'guangya',
  xunlei: 'xunlei',
  thunder: 'xunlei',
  '123': '123',
  pan123: '123',
  '115': '115',
  pan115: '115',
  '139': '139',
  new139: '139',
  '189': '189',
  pan189: '189',
  pikpak: 'pikpak',
  magnet: 'magnet',
  other: 'other'
});

function normalizedPan(value) {
  const raw = String(value || '').trim().toLowerCase();
  return PAN_ALIASES[raw] || raw;
}

function panFromUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (host === 'pan.quark.cn' || host.endsWith('.quark.cn')) return 'quark';
    if (host === 'drive.uc.cn' || host === 'fast.uc.cn' || host.endsWith('.uc.cn')) return 'uc';
    if (host === 'pan.baidu.com' || host.endsWith('.baidu.com')) return 'baidu';
    if (host === 'alipan.com' || host.endsWith('.alipan.com') ||
        host === 'aliyundrive.com' || host.endsWith('.aliyundrive.com')) return 'ali';
    if (host === 'guangyapan.com' || host.endsWith('.guangyapan.com')) return 'guangya';
    if (host === 'pan.xunlei.com' || host.endsWith('.xunlei.com')) return 'xunlei';
    if (/(?:^|\.)123(?:pan|684|865|912|592)?\.(?:com|cn)$/.test(host)) return '123';
    if (host === '115.com' || host.endsWith('.115.com') || host.endsWith('.115cdn.com')) return '115';
    if (host.endsWith('.139.com')) return '139';
    if (host.endsWith('.189.cn') || host === 'content.21cn.com') return '189';
  } catch { /* 调用方已校验 URL */ }
  return 'other';
}

function panName(pan) {
  return PAN_NAMES[pan] || PAN_NAMES[normalizedPan(pan)] || '网盘';
}

function validRemoteUrl(raw) {
  if (!raw || raw.length > 4096) return null;
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

function isDirectMediaUrl(raw) {
  const u = validRemoteUrl(raw);
  if (!u || !DIRECT_MEDIA_RE.test(u.pathname)) return false;
  return !(/^\/s\//i.test(u.pathname) && panFromUrl(u.href) !== 'other');
}

function parseMaybeJson(value, label, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label}不是有效的 JSON`);
  }
}

function normalizeMethod(value, fallback, label, allowed) {
  const method = String(value || fallback).trim().toUpperCase();
  if (!allowed.includes(method)) throw new Error(`${label}仅支持 ${allowed.join(' / ')}`);
  return method;
}

function normalizeHeaders(value) {
  const parsed = parseMaybeJson(value, '请求头', {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求头必须是 JSON 对象');
  }
  const entries = Object.entries(parsed);
  if (entries.length > 40) throw new Error('请求头数量不能超过 40 个');
  const out = {};
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey || '').trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) throw new Error(`请求头名称无效：${key}`);
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) throw new Error(`不允许自定义请求头 ${key}`);
    if (!['string', 'number', 'boolean'].includes(typeof rawValue)) {
      throw new Error(`请求头 ${key} 的值必须是字符串或数字`);
    }
    const text = String(rawValue).trim();
    if (/[\r\n]/.test(text)) throw new Error(`请求头 ${key} 不能包含换行`);
    out[key] = text;
  }
  return out;
}

function validateObjectTokens(value, allowed, label) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(URL_TOKEN_RE)) {
      if (!allowed.has(match[1])) throw new Error(`${label}不支持占位符 {${match[1]}}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) validateObjectTokens(item, allowed, label);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) validateObjectTokens(item, allowed, label);
  }
}

function normalizeBody(value, label, fallback, allowed) {
  const parsed = parseMaybeJson(value, label, fallback);
  const text = JSON.stringify(parsed);
  if (!text || Buffer.byteLength(text, 'utf8') > 16 * 1024) throw new Error(`${label}过大`);
  if (parsed === null || typeof parsed !== 'object') throw new Error(`${label}必须是 JSON 对象或数组`);
  validateObjectTokens(parsed, allowed, label);
  return parsed;
}

function templateTokens(template, allowed, label) {
  const raw = String(template || '').trim();
  if (!raw) throw new Error(`${label}不能为空`);
  if (raw.length > 2048) throw new Error(`${label}过长`);
  for (const match of raw.matchAll(URL_TOKEN_RE)) {
    if (!allowed.has(match[1])) throw new Error(`${label}不支持占位符 {${match[1]}}`);
  }
  return raw;
}

function fillUrlTemplate(template, vars) {
  return String(template).replace(URL_TOKEN_RE, (_, key) =>
    encodeURIComponent(vars[key] === undefined || vars[key] === null ? '' : String(vars[key])));
}

function fillObjectTemplate(value, vars) {
  if (typeof value === 'string') {
    const exact = /^\{([A-Za-z][A-Za-z0-9_]*)\}$/.exec(value);
    if (exact && exact[1] in vars) return vars[exact[1]];
    return value.replace(URL_TOKEN_RE, (_, key) =>
      vars[key] === undefined || vars[key] === null ? '' : String(vars[key]));
  }
  if (Array.isArray(value)) return value.map(item => fillObjectTemplate(item, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillObjectTemplate(item, vars)]));
  }
  return value;
}

function normalizeBaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) throw new Error('接口基础地址不能为空');
  const u = validRemoteUrl(value);
  if (!u) throw new Error('接口基础地址需要是有效的 HTTP(S) 地址');
  u.search = '';
  u.hash = '';
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.href;
}

function resolveTemplate(baseUrl, template, vars, label) {
  const filled = fillUrlTemplate(template, vars);
  let u;
  try { u = new URL(filled, baseUrl); } catch { throw new Error(`${label}地址无效`); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) {
    throw new Error(`${label}需要是有效的 HTTP(S) 地址`);
  }
  return u.href;
}

function normalizePanSearchConfig(input) {
  const raw = parseMaybeJson(input, '网盘资源配置', {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('网盘资源配置必须是 JSON 对象');
  const baseUrl = normalizeBaseUrl(raw.baseUrl);
  const searchPath = templateTokens(raw.searchPath, SEARCH_TOKENS, '搜索接口');
  const detailPath = String(raw.detailPath || '').trim()
    ? templateTokens(raw.detailPath, DETAIL_TOKENS, '详情接口') : '';
  const linkPath = templateTokens(raw.linkPath, DETAIL_TOKENS, '取链接口');
  const searchMethod = normalizeMethod(raw.searchMethod, 'GET', '搜索方式', ['GET', 'POST']);
  const linkMethod = normalizeMethod(raw.linkMethod, 'POST', '取链方式', ['GET', 'POST']);
  const pageSize = Math.max(1, Math.min(50, Math.floor(Number(raw.pageSize) || 10)));
  const parsedExact = raw.exact === undefined ? true : raw.exact;
  const exact = !(parsedExact === false || parsedExact === 'false' || parsedExact === 0 || parsedExact === '0');
  const pan = String(raw.pan ?? 'all').trim() || 'all';
  const defaultSearchBody = { q: '{q}', page: '{page}', pageSize: '{pageSize}', pan: '{pan}', exact: '{exact}' };
  const searchBody = searchMethod === 'POST'
    ? normalizeBody(raw.searchBody, '搜索请求体', defaultSearchBody, SEARCH_TOKENS) : null;
  const linkBody = linkMethod === 'POST'
    ? normalizeBody(raw.linkBody, '取链请求体', { id: '{id}' }, DETAIL_TOKENS) : null;
  const headers = normalizeHeaders(raw.headers);
  const sample = { q: 'test', page: 1, pageSize, pan, exact: String(exact), id: 'sample' };
  resolveTemplate(baseUrl, searchPath, sample, '搜索接口');
  if (detailPath) resolveTemplate(baseUrl, detailPath, sample, '详情接口');
  resolveTemplate(baseUrl, linkPath, sample, '取链接口');
  return {
    baseUrl, searchPath, detailPath, linkPath,
    searchMethod, searchBody, linkMethod, linkBody,
    pageSize, pan, exact, headers
  };
}

function buildPanSourceConfig(draft = {}) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('网盘资源配置格式错误');
  const ext = normalizePanSearchConfig(draft);
  const host = new URL(ext.baseUrl).host;
  const name = (String(draft.name || '').trim() || `网盘资源 · ${host}`).slice(0, 80);
  return {
    name,
    config: {
      sites: [{
        key: 'panresource',
        name,
        type: 3,
        api: PANSEARCH_API,
        searchable: 1,
        filterable: 0,
        alwaysSearch: true,
        ext
      }],
      lives: [],
      parses: []
    }
  };
}

function resourceId(raw) {
  const value = String(raw || '').trim();
  const id = value.startsWith(RESOURCE_PREFIX) ? value.slice(RESOURCE_PREFIX.length) : value;
  if (!RESOURCE_ID_RE.test(id)) throw new Error('无效的网盘资源 ID');
  return id;
}

function apiHeaders(cfg, referer, extra) {
  let defaultReferer = referer || '';
  if (!defaultReferer) {
    try { defaultReferer = new URL(cfg.baseUrl).origin + '/'; } catch {}
  }
  return {
    'User-Agent': UA_DEFAULT,
    'Accept': 'application/json',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    ...(defaultReferer ? { Referer: defaultReferer } : {}),
    ...cfg.headers,
    ...(extra || {})
  };
}

function briefApiMessage(json) {
  const message = json && (json.message || json.error || json.statusMessage);
  if (typeof message !== 'string') return '';
  return message.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function createPanSearchEngine(deps = {}) {
  const request = deps.request || httpRequest;
  const resolveShare = deps.pushDetail || pushResolveDetail;
  const resolvePlay = deps.pushPlay || pushPlay;

  function requestUrl(cfg, template, vars) {
    return resolveTemplate(cfg.baseUrl, template, vars, '接口');
  }

  async function requestJson(cfg, url, options = {}) {
    // 搜索、详情和取链都是只读查询；显式允许在代理/TUN 首路超时后换路重试。
    const r = await request(url, { timeout: 20000, retryOnTimeout: true, ...options });
    const body = r.body ? Buffer.from(r.body).toString('utf8') : '';
    const json = tryJsonParse(body);
    if (r.statusCode < 200 || r.statusCode >= 300) {
      const detail = briefApiMessage(json);
      if (r.statusCode === 403) throw new Error('网盘接口暂时受限（HTTP 403），请稍后再试');
      if (r.statusCode === 429) throw new Error('网盘接口请求过于频繁（HTTP 429），请稍后再试');
      throw new Error(`网盘接口 HTTP ${r.statusCode}${detail ? '：' + detail : ''}`);
    }
    if (json === undefined || json === null || typeof json !== 'object') {
      throw new Error('网盘接口返回数据格式错误');
    }
    if (json.error === true || json.success === false) {
      throw new Error('网盘接口返回失败：' + (briefApiMessage(json) || '请求未成功'));
    }
    return json;
  }

  function parseSearch(json, cfg) {
    const rows = Array.isArray(json.data) ? json.data :
      (Array.isArray(json.results) ? json.results : (Array.isArray(json.list) ? json.list : null));
    if (!rows) throw new Error('网盘接口搜索列表格式错误');
    const list = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const id = String(row.id || '').trim();
      const name = String(row.title || '').trim();
      if (!id || !RESOURCE_ID_RE.test(id) || !name) continue;
      const pan = normalizedPan(row.type);
      if (UNSUPPORTED_PAN.has(pan)) continue;
      const date = String(row.createdAt || row.created_at || '').slice(0, 10);
      const remarks = [panName(pan), String(row.cat || '').trim(), date].filter(Boolean).join(' · ');
      let pic = '';
      if (typeof row.thumbnail === 'string') {
        const u = validRemoteUrl(row.thumbnail);
        if (u) pic = u.href;
      }
      list.push({
        vod_id: RESOURCE_PREFIX + id,
        vod_name: name,
        vod_pic: pic,
        vod_remarks: remarks
      });
    }
    const page = Math.max(1, Number(json.page) || 1);
    const pagecount = Math.max(1, Number(json.totalPages ?? json.total_pages) || 1);
    const total = Math.max(list.length, Number(json.total) || list.length);
    return { list, page, pagecount, total, limit: cfg.pageSize };
  }

  async function detail(site, cfg, payload) {
    const id = resourceId(payload?.id);
    const referer = requestUrl(cfg, cfg.searchPath, {
      q: String(payload?.vod_name || ''), page: 1, pageSize: cfg.pageSize, pan: cfg.pan, exact: String(cfg.exact)
    });
    const detailRequest = cfg.detailPath
      ? requestJson(cfg, requestUrl(cfg, cfg.detailPath, { id }), {
        headers: apiHeaders(cfg, referer),
        timeout: 15000
      }) : Promise.resolve(null);
    const linkUrl = requestUrl(cfg, cfg.linkPath, { id });
    const linkOptions = {
      method: cfg.linkMethod,
      headers: apiHeaders(cfg, referer, cfg.linkMethod === 'POST' ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      timeout: 25000
    };
    if (cfg.linkMethod === 'POST') linkOptions.body = JSON.stringify(fillObjectTemplate(cfg.linkBody, { id }));
    const [metaResult, linkResult] = await Promise.allSettled([
      detailRequest,
      requestJson(cfg, linkUrl, linkOptions)
    ]);
    const metaRaw = metaResult.status === 'fulfilled' ? metaResult.value : null;
    const meta = metaRaw && typeof metaRaw === 'object'
      ? (metaRaw.data && typeof metaRaw.data === 'object' ? metaRaw.data : metaRaw) : null;
    if (meta && Number(meta.status) === 0) {
      return { error: '该网盘资源已被删除，请选择其他结果' };
    }
    if (linkResult.status === 'rejected') throw linkResult.reason;
    const linkJson = linkResult.value || {};
    let shareUrl = String(linkJson.url || linkJson.data?.url ||
      (typeof linkJson.data === 'string' ? linkJson.data : '') || '').trim();
    if (!shareUrl) throw new Error('网盘接口未返回分享链接（资源可能已失效）');

    if (/^magnet:/i.test(shareUrl)) {
      return { error: '该资源是磁力链接，当前播放器暂不支持直接播放，请选择网盘分享资源', shareUrl };
    }
    const parsed = validRemoteUrl(shareUrl);
    if (!parsed) return { error: '网盘接口返回了无法识别的资源地址，请选择其他结果' };
    shareUrl = parsed.href;
    const declaredPan = normalizedPan(meta?.type || linkJson.type);
    const detectedPan = panFromUrl(shareUrl);
    const pan = declaredPan && (declaredPan !== 'other' || detectedPan === 'other') ? declaredPan : detectedPan;
    if (pan === 'ali' || detectedPan === 'ali') {
      shareUrl = withPassword(shareUrl, linkJson.password || linkJson.pwd || meta?.password || '');
    }
    const title = String(meta?.title || payload?.vod_name || payload?._name || '网盘资源').trim() || '网盘资源';
    const provider = panName(pan);
    const menu = String(meta?.menu || '').trim();
    const content = [
      menu ? `文件目录：\n${menu}` : '',
      `分享链接（可复制到网盘APP打开）：${shareUrl}`
    ].filter(Boolean).join('\n\n');

    if (isDirectMediaUrl(shareUrl)) {
      return {
        list: [{
          vod_id: RESOURCE_PREFIX + id,
          vod_name: title,
          vod_pic: '',
          vod_remarks: provider,
          vod_content: content,
          vod_play_from: '视频直链',
          vod_play_url: '正片$' + shareUrl
        }]
      };
    }

    try {
      const pushVod = await resolveShare(shareUrl);
      return {
        list: [{
          vod_id: RESOURCE_PREFIX + id,
          vod_name: title,
          vod_pic: pushVod.vod_pic || '',
          vod_remarks: provider,
          vod_content: content,
          vod_play_from: pushVod.vod_play_from || provider,
          vod_play_url: pushVod.vod_play_url
        }]
      };
    } catch (e) {
      return shareFailure(e, shareUrl);
    }
  }

  async function engineCall(site, action, payload = {}) {
    const cfg = site?._pansearch || normalizePanSearchConfig(site?.ext);
    if (action === 'init') return { ok: true };
    if (action === 'home') return { class: [], list: [] };
    if (action === 'category') {
      return { list: [], page: 1, pagecount: 1, limit: cfg.pageSize, total: 0 };
    }
    if (action === 'search') {
      const wd = String(payload.wd || '').trim();
      const pg = Math.max(1, Number(payload.pg) || 1);
      if (!wd) return { list: [], page: pg, pagecount: 1, total: 0, limit: cfg.pageSize };
      const vars = { q: wd, page: pg, pageSize: cfg.pageSize, pan: cfg.pan, exact: String(cfg.exact) };
      const url = requestUrl(cfg, cfg.searchPath, vars);
      const options = { headers: apiHeaders(cfg, cfg.baseUrl), timeout: 20000, method: cfg.searchMethod };
      if (cfg.searchMethod === 'POST') {
        options.headers = { ...options.headers, 'Content-Type': 'application/json; charset=utf-8' };
        options.body = JSON.stringify(fillObjectTemplate(cfg.searchBody, vars));
      }
      const json = await requestJson(cfg, url, options);
      return parseSearch(json, cfg);
    }
    if (action === 'detail') return detail(site, cfg, payload);
    if (action === 'play') {
      const id = String(payload.id || '').trim();
      if (isDirectMediaUrl(id)) return { url: id, parse: 0 };
      if (/^https?:\/\//i.test(id)) {
        throw new Error('该地址不是可直接播放的媒体文件，请重新选择资源');
      }
      return resolvePlay(id, payload.flag);
    }
    throw new Error('未知操作: ' + action);
  }

  return { engineCall, parseSearch, detail };
}

const defaultEngine = createPanSearchEngine();

module.exports = {
  PANSEARCH_API,
  RESOURCE_PREFIX,
  normalizePanSearchConfig,
  buildPanSourceConfig,
  createPanSearchEngine,
  pansearchEngineCall: defaultEngine.engineCall,
  normalizedPan,
  panFromUrl,
  isDirectMediaUrl
};
