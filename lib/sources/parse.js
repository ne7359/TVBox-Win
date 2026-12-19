'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const { httpProbe, decodeText } = require('./http');
const { readJson, writeJsonAtomic } = require('../service-store');

const PARSE_TIMEOUT = 8000;
const PARSE_BUDGET = 24000;
const MAX_HOPS = 3;
const MAX_BODY_BYTES = 1024 * 1024;
const STATS_LIMIT = 300;
const CUSTOM_LIMIT = 50;
const CUSTOM_KEY = 'tvboxw_parse_interfaces';
const SAMPLE_TARGET = 'https://v.qq.com/x/cover/mzc00200mp8vo9b.html';

const MEDIA_EXT_RE = /\.(m3u8|mp4|flv|mkv|ts|mov|avi|webm|m4v|mpd|mp3|m4a|wav|aac|ogg)(?:[?#]|$)/i;
const STATIC_EXT_RE = /\.(js|mjs|cjs|css|json|xml|html?|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map|txt|apk|zip)(?:[?#]|$)/i;
const URL_KEYS = new Set(['url', 'playurl', 'play_url', 'm3u8', 'src', 'video', 'link', 'address']);
const URL_KEY_LIST = ['data', 'result', 'info', 'content', 'player', 'player_aaaa'];

let statsFile = '';
let statsMap = null;
let customFile = '';
let customProfile = null;
let customParses = null;

function configure(options = {}) {
  const next = options.dataRoot ? path.join(options.dataRoot, 'service-cache', 'parse-stats.json') : '';
  if (next !== statsFile) {
    statsFile = next;
    statsMap = null;
  }
  const nextCustomFile = options.dataRoot ? path.join(options.dataRoot, 'userdata', CUSTOM_KEY + '.json') : '';
  const nextProfile = typeof options.profile === 'function' ? options.profile : null;
  if (nextCustomFile !== customFile || nextProfile !== customProfile) {
    customFile = nextCustomFile;
    customProfile = nextProfile;
    customParses = null;
  }
  return statsFile;
}

function ensureStats() {
  if (statsMap) return statsMap;
  const raw = statsFile ? readJson(statsFile, {}) : {};
  statsMap = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, stat] of Object.entries(raw)) {
      if (!/^[0-9a-f]{64}$/.test(key) || !stat || typeof stat !== 'object') continue;
      statsMap[key] = {
        ok: Math.max(0, Number(stat.ok) || 0),
        fail: Math.max(0, Number(stat.fail) || 0),
        lastOk: Math.max(0, Number(stat.lastOk) || 0),
        lastMs: Math.max(0, Number(stat.lastMs) || 0),
        ...(typeof stat.lastError === 'string' && stat.lastError ? { lastError: stat.lastError.slice(0, 300) } : {})
      };
    }
  }
  return statsMap;
}

function persistStats() {
  if (!statsFile || !statsMap) return;
  const entries = Object.entries(statsMap)
    .sort((a, b) => (b[1].lastOk || 0) - (a[1].lastOk || 0))
    .slice(0, STATS_LIMIT);
  const keep = new Set(entries.map(([key]) => key));
  for (const key of Object.keys(statsMap)) {
    if (!keep.has(key)) delete statsMap[key];
  }
  writeJsonAtomic(statsFile, statsMap);
}

function statKey(url) {
  return crypto.createHash('sha256').update(String(url || '')).digest('hex');
}

function emptyStat() {
  return { ok: 0, fail: 0, lastOk: 0, lastMs: 0 };
}

function resetStats() {
  statsMap = {};
  if (statsFile) writeJsonAtomic(statsFile, {});
  return {};
}

function unescapeUrl(raw) {
  return String(raw || '')
    .replace(/\\\//g, '/')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:x2f|47);/gi, '/')
    .trim();
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
}

function isDirectMedia(raw) {
  const url = String(raw || '').trim();
  return isHttpUrl(url) && MEDIA_EXT_RE.test(url);
}

function isMediaContentType(type) {
  const value = String(type || '').toLowerCase();
  return /^(?:video|audio)\//.test(value)
    || /mpegurl|dash\+xml/i.test(value)
    || /application\/octet-stream/.test(value);
}

function candidateUrl(raw, base, options = {}) {
  let value = unescapeUrl(raw).replace(/^['"]|['"]$/g, '').trim();
  if (!value || /[\s{}"'<>]/.test(value) || value.length > 4096) return '';
  if (value.startsWith('//')) value = 'https:' + value;
  try {
    const u = new URL(value, base || undefined);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const href = u.href;
    if (!options.allowDocument && STATIC_EXT_RE.test(href)) return '';
    if (options.requireMedia && !MEDIA_EXT_RE.test(href)) return '';
    return href;
  } catch {
    return '';
  }
}

function deepFindUrl(node, base, requireMedia, depth = 0, seen = new Set()) {
  if (node == null || depth > 5) return '';
  if (typeof node === 'string') {
    return candidateUrl(node, base, { requireMedia });
  }
  if (typeof node !== 'object') return '';
  if (seen.has(node)) return '';
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node.slice(0, 100)) {
      const found = deepFindUrl(item, base, requireMedia, depth + 1, seen);
      if (found) return found;
    }
    return '';
  }
  for (const [key, value] of Object.entries(node)) {
    if (!URL_KEYS.has(key.toLowerCase())) continue;
    const found = deepFindUrl(value, base, requireMedia, depth + 1, seen);
    if (found) return found;
  }
  for (const key of URL_KEY_LIST) {
    if (!Object.hasOwn(node, key)) continue;
    const found = deepFindUrl(node[key], base, requireMedia, depth + 1, seen);
    if (found) return found;
  }
  return '';
}

function parseLooseJson(text) {
  const cleaned = String(text || '').replace(/^\uFEFF/, '').trim();
  try { return JSON.parse(cleaned); } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch {}
  }
  return null;
}

function extractUrl(body, options = {}) {
  const text = String(body || '').trim();
  if (!text) return '';
  const base = options.base || '';
  const requireMedia = options.requireMedia === true;

  const bare = candidateUrl(text, base, { requireMedia });
  if (bare) return bare;

  const json = parseLooseJson(text);
  if (json != null) {
    const found = deepFindUrl(json, base, requireMedia);
    if (found) return found;
  }

  const flat = unescapeUrl(text);
  for (const match of flat.matchAll(/https?:\/\/[^\s"'<>()]+/gi)) {
    const token = match[0].replace(/[),.;]+$/, '');
    if (!MEDIA_EXT_RE.test(token)) continue;
    const found = candidateUrl(token, base, { requireMedia: true });
    if (found) return found;
  }

  const patterns = [
    /\b(?:var|let|const)\s+(?:main|url|vid|videoUrl|playUrl|play_url)\s*=\s*['"]([^'"]+)['"]/gi,
    /"(?:url|playurl|play_url|m3u8|video|src)"\s*:\s*"([^"]+)"/gi,
    /'(?:url|playurl|play_url|m3u8|video|src)'\s*:\s*'([^']+)'/gi,
    /<video[^>]+src=["']([^"']+)["']/gi,
    /<source[^>]+src=["']([^"']+)["']/gi,
    /(?:src|url)\s*=\s*["']([^"']+)["']/gi
  ];
  for (const pattern of patterns) {
    for (const match of flat.matchAll(pattern)) {
      const found = candidateUrl(match[1], base, { requireMedia });
      if (found) return found;
    }
  }

  const player = /player_aaaa\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(flat);
  if (player) {
    const parsed = parseLooseJson(player[1]);
    if (parsed) {
      const found = deepFindUrl(parsed, base, requireMedia);
      if (found) return found;
    }
  }
  return '';
}

function extractRedirect(body, base) {
  const text = unescapeUrl(body);
  const patterns = [
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=([^"';\s>]+)/i,
    /content=["'][^"']*?url=([^"';\s>]+)["'][^>]*http-equiv=["']?refresh/i,
    /(?:window\.)?location\.href\s*=\s*['"]([^'"]+)['"]/i,
    /(?:window\.)?location\.replace\(\s*['"]([^'"]+)['"]/i,
    /(?:window\.)?location(?:\.assign)?\s*=\s*['"]([^'"]+)['"]/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const found = candidateUrl(match[1], base, { requireMedia: false, allowDocument: true });
    if (found && found !== base) return found;
  }
  return '';
}

function buildParseUrl(template, target) {
  const tpl = String(template || '').trim();
  if (!tpl) throw new Error('解析接口地址为空');
  if (/\{url\}/i.test(tpl)) return tpl.replace(/\{url\}/gi, encodeURIComponent(target));
  if (/[?&][^=&#]*=$/.test(tpl)) return tpl + encodeURIComponent(target);
  return tpl + (tpl.includes('?') ? '&' : '?') + 'url=' + encodeURIComponent(target);
}

function flagsOf(item) {
  const ext = item?.ext && typeof item.ext === 'object' && !Array.isArray(item.ext) ? item.ext : {};
  const raw = item?.flags !== undefined ? item.flags : ext.flag;
  if (Array.isArray(raw)) return raw.map(value => String(value).trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(/[,|]/).map(value => value.trim()).filter(Boolean);
  return [];
}

function normalizeCustomItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const url = String(raw.url || '').trim();
  if (!isHttpUrl(url)) return null;
  const rawType = Number(raw.type);
  const flags = [...new Set(flagsOf(raw))].slice(0, 32);
  const ext = raw.ext && typeof raw.ext === 'object' && !Array.isArray(raw.ext) ? { ...raw.ext } : {};
  if (flags.length) ext.flag = flags;
  else delete ext.flag;
  return {
    name: String(raw.name || '').trim().slice(0, 80) || url,
    type: Number.isFinite(rawType) && rawType >= 0 && rawType <= 4 ? rawType : 1,
    url,
    ...(Object.keys(ext).length ? { ext } : {})
  };
}

function normalizeCustomList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const item = normalizeCustomItem(raw);
    if (!item || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= CUSTOM_LIMIT) break;
  }
  return out;
}

function ensureCustom() {
  if (customProfile) {
    try {
      customParses = normalizeCustomList(customProfile({ op: 'get', key: CUSTOM_KEY })?.value);
    } catch {
      customParses = [];
    }
    return customParses;
  }
  if (customParses) return customParses;
  customParses = customFile ? normalizeCustomList(readJson(customFile, [])) : [];
  return customParses;
}

function saveCustom(list) {
  const normalized = normalizeCustomList(list);
  if (customProfile) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const entry = customProfile({ op: 'get', key: CUSTOM_KEY });
      const result = customProfile({
        op: 'put',
        key: CUSTOM_KEY,
        value: normalized,
        revision: entry?.revision || 0
      });
      if (!result?.conflict) {
        customParses = normalized;
        return normalized;
      }
    }
    throw new Error('解析接口配置被其他窗口修改，请刷新后重试');
  }
  if (customFile && !writeJsonAtomic(customFile, normalized)) {
    throw new Error('解析接口配置保存失败，请检查数据目录权限');
  }
  customParses = normalized;
  return normalized;
}

function describeParse(raw, origin, stats) {
  const url = String(raw.url || '').trim();
  const ext = raw.ext && typeof raw.ext === 'object' && !Array.isArray(raw.ext) ? raw.ext : undefined;
  const rawType = Number(raw.type);
  return {
    name: String(raw.name || '').trim() || url,
    type: Number.isFinite(rawType) ? rawType : 1,
    url,
    ...(ext ? { ext } : {}),
    origin,
    flags: flagsOf(raw),
    stat: stats[statKey(url)] || emptyStat()
  };
}

function listParses(configParses) {
  const stats = ensureStats();
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(configParses) ? configParses : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const url = String(raw.url || '').trim();
    if (!isHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push(describeParse(raw, 'config', stats));
  }
  for (const raw of ensureCustom()) {
    if (seen.has(raw.url)) continue;
    seen.add(raw.url);
    out.push(describeParse(raw, 'custom', stats));
  }
  return out;
}

function addParse(input, configParses) {
  const item = normalizeCustomItem(input);
  if (!item) throw new Error('解析接口地址需要是 http(s):// 链接');
  const existing = listParses(configParses);
  if (existing.some(parse => parse.url === item.url)) throw new Error('这条解析接口已经存在');
  const custom = ensureCustom();
  if (custom.length >= CUSTOM_LIMIT) throw new Error(`自定义解析接口最多 ${CUSTOM_LIMIT} 条`);
  saveCustom([...custom, item]);
  return listParses(configParses);
}

function removeParse(url, configParses) {
  const target = String(url || '').trim();
  const custom = ensureCustom();
  if (!custom.some(item => item.url === target)) throw new Error('只能删除自定义解析接口');
  saveCustom(custom.filter(item => item.url !== target));
  return listParses(configParses);
}

function scoreOf(stat) {
  const value = stat || emptyStat();
  const rate = (value.ok + 1) / (value.ok + value.fail + 2);
  const speed = value.lastMs > 0 ? Math.max(0, 1 - Math.min(value.lastMs, 8000) / 8000) : 0.5;
  return rate * 2 + speed;
}

function orderParses(list, flag, prefer) {
  const tier = (item) => {
    if (prefer && (item.name === prefer || item.url === prefer)) return 0;
    if (item.flags.length && flag && item.flags.some(value => value.toLowerCase() === flag.toLowerCase())) return 1;
    if (!item.flags.length) return 2;
    return 3;
  };
  const kind = (item) => item.type === 0 ? 1 : 0;
  return [...list].sort((a, b) =>
    tier(a) - tier(b)
    || kind(a) - kind(b)
    || scoreOf(b.stat) - scoreOf(a.stat)
  );
}

function headersOf(item, headerRules) {
  const ext = item.ext && typeof item.ext === 'object' ? item.ext : {};
  const out = {};
  if (ext.header && typeof ext.header === 'object' && !Array.isArray(ext.header)) {
    for (const [key, value] of Object.entries(ext.header)) {
      if (typeof value === 'string') out[key] = value;
    }
  }
  if (!out.Referer && !out.referer) out.Referer = item.url;
  return out;
}

function recordStat(url, attempt) {
  const stats = ensureStats();
  const key = statKey(url);
  const current = stats[key] || emptyStat();
  stats[key] = attempt.ok
    ? {
      ok: current.ok + 1,
      fail: current.fail,
      lastOk: Date.now(),
      lastMs: Math.max(0, Number(attempt.ms) || 0)
    }
    : {
      ok: current.ok,
      fail: current.fail + 1,
      lastOk: current.lastOk,
      lastMs: current.lastMs,
      lastError: String(attempt.error || '').slice(0, 300)
    };
  persistStats();
}

async function readTarget(url, headers, options = {}) {
  const started = Date.now();
  const remaining = Math.max(1000, Math.min(options.timeout || PARSE_TIMEOUT, PARSE_BUDGET - (Date.now() - options.startedAt)));
  const response = await httpProbe(url, {
    headers,
    headerRules: options.headerRules || [],
    timeout: remaining,
    maxBytes: MAX_BODY_BYTES,
    maxRedirects: 4,
    stopOnHeaders: ({ statusCode, headers: responseHeaders }) =>
      statusCode >= 200 && statusCode < 300 && isMediaContentType(responseHeaders['content-type'])
  });
  const ms = Date.now() - started;
  if (response.statusCode < 200 || response.statusCode >= 400) {
    const error = new Error(`HTTP ${response.statusCode}`);
    error.ms = ms;
    throw error;
  }
  if (response.stoppedOnHeaders || isMediaContentType(response.headers['content-type'])) {
    return { url: response.finalUrl || url, ms, direct: true };
  }
  const text = decodeText(response.body, response.headers, { encoding: options.encoding });
  if (/^\s*#EXTM3U/i.test(text)) return { url: response.finalUrl || url, ms, direct: true };
  return { url: response.finalUrl || url, ms, direct: false, text };
}

async function tryDirectPage(start, options) {
  const started = Date.now();
  let current = start;
  const seen = new Set();
  try {
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (seen.has(current)) break;
      seen.add(current);
      const headers = { ...(options.headers || {}) };
      try {
        if (!headers.Referer && !headers.referer) headers.Referer = new URL(current).origin + '/';
      } catch {}
      const response = await readTarget(current, headers, {
        timeout: options.timeout,
        startedAt: options.startedAt,
        headerRules: options.headerRules
      });
      if (response.direct) {
        return {
          name: '直接从播放页里取',
          ok: true,
          direct: true,
          url: response.url,
          ms: Date.now() - started
        };
      }
      const found = extractUrl(response.text, { base: response.url, requireMedia: true });
      if (found && found !== current) {
        return {
          name: '直接从播放页里取',
          ok: true,
          direct: false,
          url: found,
          ms: Date.now() - started
        };
      }
      const next = extractRedirect(response.text, response.url);
      if (!next || seen.has(next)) break;
      current = next;
    }
    return {
      name: '直接从播放页里取',
      ok: false,
      ms: Date.now() - started,
      error: '播放页里没有找到可播放地址'
    };
  } catch (error) {
    return {
      name: '直接从播放页里取',
      ok: false,
      ms: Date.now() - started,
      error: String(error?.message || error)
    };
  }
}

async function tryParser(item, target, options) {
  const started = Date.now();
  const name = item.name || item.url;
  try {
    const requestUrl = buildParseUrl(item.url, target);
    const response = await readTarget(requestUrl, headersOf(item, options.headerRules), {
      timeout: options.timeout,
      startedAt: options.startedAt,
      headerRules: options.headerRules
    });
    if (response.direct) {
      return { name, ok: true, url: response.url, ms: Date.now() - started };
    }
    const found = extractUrl(response.text, { base: response.url, requireMedia: false });
    if (found && found !== requestUrl) {
      return { name, ok: true, url: found, ms: Date.now() - started };
    }
    return { name, ok: false, ms: Date.now() - started, error: '没有拿到可识别的播放地址' };
  } catch (error) {
    return { name, ok: false, ms: Date.now() - started, error: String(error?.message || error) };
  }
}

function isLikelyPage(rawUrl) {
  const url = String(rawUrl || '').trim();
  try {
    const parsed = new URL(url);
    return /\.(?:html?|shtml?|php)(?:[?#]|$)/i.test(parsed.pathname)
      || /(?:^|\/)(?:play|share|watch|video|vod)(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function shouldResolve(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  if (!isHttpUrl(url) || isDirectMedia(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'tvbox-engine.invalid' || parsed.hostname === 'tvbox-gateway.invalid') return false;
  } catch { return false; }
  if (options.explicit === true) return true;
  if (isLikelyPage(url)) return true;
  return Array.isArray(options.parses) && options.parses.length > 0;
}

async function resolvePlayUrl(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  if (!url) throw new Error('没有播放地址');
  if (isDirectMedia(url)) {
    return { ok: true, url, direct: true, ms: 0, attempts: [] };
  }
  if (!isHttpUrl(url)) {
    return { ok: false, url: '', direct: false, ms: 0, attempts: [], error: '播放地址不是 http(s) 链接' };
  }

  const started = Date.now();
  const timeout = Math.max(2000, Math.min(Number(options.timeout) || PARSE_TIMEOUT, PARSE_TIMEOUT));
  const attempts = [];
  const direct = await tryDirectPage(url, {
    timeout,
    startedAt: started,
    headers: options.headers && typeof options.headers === 'object' ? options.headers : {},
    headerRules: options.headerRules || []
  });
  attempts.push({
    name: direct.name,
    ok: direct.ok,
    ms: direct.ms,
    ...(direct.url ? { url: direct.url } : {}),
    ...(direct.error ? { error: direct.error } : {})
  });
  if (direct.ok && direct.url) {
    return {
      ok: true,
      url: direct.url,
      direct: direct.direct === true,
      parseName: direct.name,
      ms: Date.now() - started,
      attempts
    };
  }

  const parsers = orderParses(listParses(options.parses), options.flag, options.prefer);
  if (!parsers.length) {
    return {
      ok: false,
      url: '',
      direct: false,
      ms: Date.now() - started,
      attempts,
      error: '这个地址是播放页，页面里没有找到播放地址，而配置里一条解析接口都没有'
    };
  }

  for (const item of parsers) {
    if (Date.now() - started >= PARSE_BUDGET) {
      attempts.push({ name: item.name, ok: false, ms: 0, error: '整体超时，没轮到这条' });
      continue;
    }
    const attempt = await tryParser(item, url, {
      timeout,
      startedAt: started,
      headerRules: options.headerRules || []
    });
    attempts.push({
      name: attempt.name,
      ok: attempt.ok,
      ms: attempt.ms,
      ...(attempt.url ? { url: attempt.url } : {}),
      ...(attempt.error ? { error: attempt.error } : {})
    });
    recordStat(item.url, attempt);
    if (attempt.ok && attempt.url) {
      return {
        ok: true,
        url: attempt.url,
        direct: false,
        parseName: attempt.name,
        ms: Date.now() - started,
        attempts
      };
    }
  }

  const reason = attempts.find(attempt => attempt.error)?.error || '未知原因';
  return {
    ok: false,
    url: '',
    direct: false,
    ms: Date.now() - started,
    attempts,
    error: `${attempts.length} 条路子都没能换出地址（${reason}）`
  };
}

async function testParse(parseUrl, target, options = {}) {
  const list = listParses(options.parses);
  const type = Number(options.type);
  const item = list.find(value => value.url === parseUrl) || {
    name: parseUrl,
    type: Number.isFinite(type) ? type : 1,
    url: parseUrl,
    ext: undefined,
    flags: []
  };
  const use = String(target || '').trim() || SAMPLE_TARGET;
  const started = Date.now();
  const attempt = await tryParser(item, use, {
    timeout: Math.max(2000, Math.min(Number(options.timeout) || PARSE_TIMEOUT, PARSE_TIMEOUT)),
    startedAt: started,
    headerRules: options.headerRules || []
  });
  if (item.origin) recordStat(item.url, attempt);
  return {
    ok: attempt.ok,
    ms: attempt.ms,
    target: use,
    ...(attempt.url ? { url: attempt.url } : {}),
    ...(attempt.error ? { error: attempt.error } : {})
  };
}

module.exports = {
  PARSE_TIMEOUT,
  PARSE_BUDGET,
  MAX_HOPS,
  SAMPLE_TARGET,
  CUSTOM_LIMIT,
  configure,
  isDirectMedia,
  isMediaContentType,
  buildParseUrl,
  extractUrl,
  extractRedirect,
  isLikelyPage,
  shouldResolve,
  listParses,
  addParse,
  removeParse,
  resolvePlayUrl,
  testParse,
  resetStats,
  scoreOf,
  orderParses
};
