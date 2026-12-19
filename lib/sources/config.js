'use strict';
const crypto = require('crypto');
const { httpRequest } = require('./http');
const logger = require('../../main/logger');

function addNotice(notices, message) {
  notices.push(message);
  logger.writeMain('info', '[Source] ' + message);
}

function addWarning(warnings, message) {
  warnings.push(message);
  logger.writeMain('warn', '[Source] ' + message);
}

/* ================================================================
 * Config ingest: plain JSON / commented JSON / base64-in-image
 * ================================================================ */
/**
 * String-aware JSON cleaner: strips BOM, line/block comments and trailing
 * commas ONLY outside string literals (real configs embed selectors/urls that
 * contain ',', '}', '//' inside values).
 */
function cleanJsonText(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  if (text.charCodeAt(0) === 0xFEFF) i = 1;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // copy the entire string literal verbatim
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '"') break;
        j++;
      }
      out += text.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      // line comment: skip to end of line
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === ',') {
      // lookahead past whitespace/comments: drop comma when a closer follows
      let k = i + 1;
      while (k < n) {
        const ch = text[k];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { k++; continue; }
        if (ch === '/' && text[k + 1] === '/') { while (k < n && text[k] !== '\n') k++; continue; }
        if (ch === '/' && text[k + 1] === '*') { const e2 = text.indexOf('*/', k + 2); k = e2 === -1 ? n : e2 + 2; continue; }
        break;
      }
      if (k < n && (text[k] === '}' || text[k] === ']')) {
        i++; // drop the comma
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

function tryJsonParse(text) {
  try { return JSON.parse(text); } catch (e) { return undefined; }
}

function decodeBase64WithOffset(run) {
  // Runs may merge with junk base64-charset bytes in front of the real payload
  // (e.g. ASCII inside the binary section). A JSON config base64-encodes to text
  // starting with "eyJ" ({") — probe every occurrence of that marker.
  // 成本封顶：每个探针都把 run 剩余整段解码（最坏 O(n²)），大垃圾响应体会
  // 把主进程卡住数秒。真实配置 KB 级——单次解码截 2MB、探针 64 次足够
  const MAX_PROBE_SLICE = 2 * 1024 * 1024;
  let idx = run.indexOf('eyJ');
  let probes = 0;
  while (idx !== -1 && idx <= run.length - 80 && probes < 64) {
    probes++;
    try {
      const full = Buffer.from(run.slice(idx, idx + MAX_PROBE_SLICE), 'base64').toString('utf8');
      if (full.trim().startsWith('{') && full.includes('"')) return full;
    } catch (e) { /* next marker */ }
    idx = run.indexOf('eyJ', idx + 1);
  }
  return null;
}

function extractBase64Config(buf) {
  // Config smuggled behind image bytes (饭太硬 style): find the longest base64
  // run that reaches (almost) the end of the body and decode it.
  const s = buf.toString('latin1');
  const re = /[A-Za-z0-9+/=]{80,}/g;
  const runs = [];
  let m;
  while ((m = re.exec(s)) !== null) runs.push({ text: m[0], at: m.index });
  if (!runs.length) return null;
  let best = runs[0];
  for (const r of runs) if (r.text.length > best.text.length) best = r;
  if (s.length - (best.at + best.text.length) > 64) return null;
  const tryDecode = (text) => {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8');
      if (decoded.includes('"') && decoded.trim().startsWith('{')) return decoded;
    } catch (e) { /* not base64 */ }
    return null;
  };
  // 单段优先：拼接段剥离中段分隔符会破坏 base64 对齐，产出"开头像 JSON
  // 但内容损坏"的配置（部分站点丢失），只作为单段失败后的最后手段，
  // 且必须能被完整 JSON 解析（cleanJsonText 抢救出的残片不算）
  const single = tryDecode(best.text) || decodeBase64WithOffset(best.text);
  if (single && tryJsonParse(single) !== undefined) return single;
  if (runs.length > 1) {
    const last = runs[runs.length - 1];
    if (last !== best && s.length - (last.at + last.text.length) <= 64) {
      const joined = s.slice(best.at, last.at + last.text.length).replace(/[^A-Za-z0-9+/=]/g, '');
      for (const cand of [joined, joined + '==='.slice(joined.length % 4)]) {
        const decoded = tryDecode(cand);
        if (decoded && tryJsonParse(decoded) !== undefined) return decoded;
      }
    }
  }
  return single;   // 交给上层 cleanJsonText 兜底（保持旧行为）
}

function decodeBodyText(buf) {
  let text = buf.toString('utf8');
  // GBK/GB2332 configs (some CN CDNs omit charset): utf8 mojibake -> retry with gbk
  if (/\uFFFD/.test(text.slice(0, 2000))) {
    try {
      const td = new TextDecoder('gbk');
      const alt = td.decode(buf);
      if (!/\uFFFD/.test(alt.slice(0, 2000))) return alt;
    } catch (e) { /* TextDecoder without gbk support */ }
  }
  return text;
}

/**
 * 肥猫系加密配置解密。
 * 格式：hex( "$#" + KEY + "#$" + AES-128-CBC(JSON, key=KEY.padEnd(16,'0'), iv=TAIL.padEnd(16,'0')) + TAIL )
 * 其中 TAIL 为明文盐（实测 13 字节），密文长度恰为 16 的倍数；无盐时回退 iv=key。
 * 返回解密后的 JSON 文本，失败返回 null。
 */
function decodeFeimaoConfig(buf) {
  try {
    if (buf.length < 48 || buf[0] !== 0x24 || buf[1] !== 0x23) return null;   // "$#"
    const endMarker = buf.indexOf(Buffer.from('#$'), 2);
    if (endMarker < 0 || endMarker > 64) return null;
    const keyStr = buf.slice(2, endMarker).toString('latin1');
    if (!keyStr.length) return null;
    const bodyStart = endMarker + 2;
    if (buf.length - bodyStart < 32) return null;

    const keyBytes = keyStr.length <= 16 ? 16 : 32;
    const key = Buffer.from(keyStr.padEnd(keyBytes, '0'), 'utf8');

    // 尾部明文盐长度 = 剩余字节 % 16（密文本身按 16 对齐）；无盐时 rem=0
    const rem = (buf.length - bodyStart) % 16;
    const variants = [];
    if (rem > 0) {
      const tail = buf.slice(buf.length - rem).toString('latin1');
      variants.push({ cipher: buf.slice(bodyStart, buf.length - rem), iv: Buffer.from(tail.padEnd(16, '0'), 'utf8') });
    }
    variants.push({ cipher: buf.slice(bodyStart), iv: Buffer.from(keyStr.padEnd(16, '0'), 'utf8') });
    variants.push({ cipher: buf.slice(bodyStart), iv: Buffer.alloc(16) });

    for (const v of variants) {
      if (v.cipher.length < 16 || v.cipher.length % 16 !== 0) continue;
      try {
        const d = crypto.createDecipheriv(`aes-${keyBytes * 8}-cbc`, key, v.iv);
        const out = Buffer.concat([d.update(v.cipher), d.final()]).toString('utf8').replace(/\u0000+$/, '');
        if (out.trim().startsWith('{') && out.includes('"')) return out;
      } catch (e) { /* 尝试下一变体 */ }
    }
    return null;
  } catch (e) { return null; }
}

function parseConfigBuffer(buf, contentType) {
  const warnings = [];
  const notices = [];
  const asText = decodeBodyText(buf).replace(/^\uFEFF/, '');
  const ct = String(contentType || '').toLowerCase();

  // 1. plain JSON (possibly with comments / trailing commas)
  let obj = tryJsonParse(asText) || tryJsonParse(cleanJsonText(asText));
  if (obj === undefined) {
    // 2. whole body is base64
    const trimmed = asText.trim();
    if (/^[A-Za-z0-9+/=\s]{32,}$/.test(trimmed)) {
      try {
        const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8');
        obj = tryJsonParse(decoded) || tryJsonParse(cleanJsonText(decoded));
        if (obj !== undefined) addNotice(notices, '源内容为 base64 编码，已自动解码');
      } catch (e) { /* fall through */ }
    }
  }
  if (obj === undefined && /^2423[0-9a-f]+$/i.test(asText.trim())) {
    // 2.5 肥猫系加密配置（hex "$#KEY#$" + AES-CBC + 尾盐）
    const decoded = decodeFeimaoConfig(Buffer.from(asText.trim(), 'hex'));
    if (decoded) {
      obj = tryJsonParse(decoded) || tryJsonParse(cleanJsonText(decoded));
      if (obj !== undefined) addNotice(notices, '源内容为加密配置，已自动解密');
    }
  }
  if (obj === undefined && (ct.startsWith('image') || buf.length > 0)) {
    // 3. image (or any binary) with base64 config appended
    const extracted = extractBase64Config(buf);
    if (extracted) {
      obj = tryJsonParse(extracted) || tryJsonParse(cleanJsonText(extracted));
      if (obj !== undefined) addNotice(notices, '源内容为“图片+base64”格式，已自动提取配置');
    }
  }
  if (obj === undefined) {
    // 4. leading junk before first '{'
    const first = asText.indexOf('{');
    const last = asText.lastIndexOf('}');
    if (first >= 0 && last > first) {
      const sliced = asText.slice(first, last + 1);
      obj = tryJsonParse(sliced) || tryJsonParse(cleanJsonText(sliced));
      if (obj !== undefined) addNotice(notices, '源内容前部含杂质，已自动截取 JSON 部分');
    }
  }
  if (obj === undefined || typeof obj !== 'object' || obj === null) {
    const looksImage = ct.startsWith('image') || (buf.length > 2 && (
      (buf[0] === 0xff && buf[1] === 0xd8) || (buf[0] === 0x89 && buf[1] === 0x50)
    ));
    const looksHtml = /<(!doctype|html|head|body|script)[\s>]/i.test(asText.slice(0, 2000));
    throw new Error(looksImage
      ? '源站返回的是图片而非配置（未从中提取到有效数据），该源可能需要特定客户端访问'
      : looksHtml
        ? '源站返回的是网页而非配置（可能为发布页/已失效），请尝试填写具体的接口 .json 地址'
        : '源内容不是有效的 TVBox JSON 配置');
  }
  return { config: obj, warnings, notices };
}

const TVBOX_CLIENT_UA = 'okhttp/4.12.0';

// 多仓的 store 常用 sourceName/sourceUrl，仓内 urls 常用 name/url。
// 预览和直接加载聚合源共用这套识别规则。内联分组保留所属仓名。
function* subscriptionEntries(config, parent = '', depth = 0) {
  if (Array.isArray(config)) config = { urls: config };
  const text = value => typeof value === 'string' ? value.trim() : '';
  for (const key of ['store', 'stores', 'urls']) {
    if (!Array.isArray(config?.[key])) continue;
    for (const item of config[key]) {
      const name = text(item?.name) || text(item?.sourceName);
      const url = text(item) || text(item?.url) || text(item?.sourceUrl);
      if (!url && depth < 4 && [item?.urls, item?.store, item?.stores].some(Array.isArray)) {
        yield* subscriptionEntries(item, [parent, name].filter(Boolean).join(' / '), depth + 1);
      } else {
        yield { name, group: parent, url, warehouse: key !== 'urls' };
      }
    }
  }
}

function remoteConfigUrl(value, base) {
  try {
    if (!value || typeof value !== 'string' || !value.trim()) throw Error();
    const u = new URL(value, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Error();
    u.hash = '';
    return u.href;
  } catch {
    throw Error('需要有效的 HTTP 或 HTTPS 源地址');
  }
}

/** 从发布页/接口列表文本中提取候选配置链接（王二小/波萝类"接口列表"页） */
function extractConfigCandidates(text) {
  const out = [];
  const re = /https?:\/\/[^\s"'<>()\[\]{}\\]+?\.json(?:\?[^\s"'<>]*)?/gi;
  for (const m of String(text || '').matchAll(re)) {
    const u = m[0].replace(/[),.;]+$/, '');
    if (!out.includes(u)) out.push(u);
  }
  return out.slice(0, 3);
}

// 读单份文档，预览多仓时保留原始条目，不提前合并所有站点。
async function fetchConfigDocument(srcUrl, signal = AbortSignal.timeout(45000), pages) {
  signal.throwIfAborted();
  const referer = remoteConfigUrl(srcUrl);

  // UA 回退链：① 浏览器 UA + Referer → ② TVBox 客户端 UA（okhttp）。
  // 众多发布页（摸鱼儿/王二小/影视仓）只对 okhttp UA 吐 JSON 配置，
  // 对浏览器 UA 返回官网网页/接口列表页。
  const attempts = [
    { headers: { Referer: referer } },
    { headers: { 'User-Agent': TVBOX_CLIENT_UA } }
  ];
  let lastErr;
  for (const options of attempts) {
    try {
      const r = await httpRequest(referer, { ...options, signal });
      if (r.statusCode >= 400) throw new Error('源站返回 HTTP ' + r.statusCode);
      if (pages) {
        const text = decodeBodyText(r.body);
        if (!pages.includes(text)) pages.push(text);
      }
      return { ...parseConfigBuffer(r.body, r.headers['content-type']), base: r.finalUrl || referer };
    } catch (e) {
      signal.throwIfAborted();
      lastErr = e;
    }
  }
  throw lastErr;
}

// 聚合源、不同 UA 和发布页候选共用截止时间，避免一次失败占住所有站点几分钟。
async function fetchTVBoxConfig(srcUrl, depth = 0, visited = new Set(), signal = AbortSignal.timeout(45000)) {
  const pages = [];
  visited.add(remoteConfigUrl(srcUrl));
  let doc;
  try {
    doc = await fetchConfigDocument(srcUrl, signal, depth === 0 ? pages : null);
  } catch (err) {
    // 不再为候选链接第二次下载已经失败的发布页。
    for (const text of pages) {
      const cands = extractConfigCandidates(text);
      for (const cu of cands) {
        if (visited.has(cu) || cu === srcUrl) continue;
        try {
          const sub = await fetchTVBoxConfig(cu, depth + 1, visited, signal);
          if (sub.config && ((sub.config.sites || []).length || (sub.config.lives || []).length)) {
            const notices = [...(sub.notices || [])];
            addNotice(notices, `已从发布页提取配置：${cu}`);
            return { config: sub.config, warnings: sub.warnings, notices };
          }
        } catch (e) { /* 尝试下一个候选 */ }
      }
    }
    throw err;
  }

  const { config, warnings, notices, base } = doc;
  visited.add(remoteConfigUrl(base));
  const subs = [];
  for (const entry of subscriptionEntries(config)) {
    if (depth >= 2 || visited.size >= 48) {
      addWarning(warnings, '聚合订阅层级或数量超限，可通过多仓导入分别添加');
      break;
    }
    let url;
    try { url = remoteConfigUrl(entry.url, base); }
    catch { continue; }
    if (visited.has(url)) continue;
    visited.add(url);
    subs.push(url);
  }
  if (!subs.length) return { config, warnings, notices };
  const merged = Array.isArray(config) ? {} : { ...config };
  for (const key of ['store', 'stores', 'urls']) delete merged[key];
  const fields = ['sites', 'lives', 'parses'];
  for (const key of fields) if (!Array.isArray(merged[key])) merged[key] = [];
  let loaded = 0;
  for (let i = 0; i < subs.length; i += 6) {
    const results = await Promise.allSettled(subs.slice(i, i + 6).map(url =>
      fetchTVBoxConfig(url, depth + 1, visited, signal)));
    signal.throwIfAborted();
    for (const r of results) {
      if (r.status === 'rejected') {
        addWarning(warnings, `子配置加载失败: ${r.reason && r.reason.message}`);
        continue;
      }
      const child = r.value.config;
      if (fields.some(k => Array.isArray(child[k]) && child[k].length)) loaded++;
      for (const k of fields) {
        if (Array.isArray(child[k])) for (const item of child[k]) merged[k].push(item);
      }
      warnings.push(...r.value.warnings);
      notices.push(...(r.value.notices || []));
    }
  }
  addNotice(notices, `聚合订阅：已合并 ${loaded} 个子配置`);
  return { config: merged, warnings, notices };
}

/**
 * 多仓清单：抓取仓库地址本身（不合并子配置），若为 {urls:[{name,url}]} 格式
 * 返回展开后的子仓列表（相对地址已解析、中文名.json 已编码）；
 * 不是多仓则返回空数组。供设置中心「多仓导入」逐个添加为独立源。
 */
async function fetchWarehouseList(srcUrl) {
  let referer = '';
  try { referer = new URL(srcUrl).href; } catch (e) { /* keep empty */ }
  const attempts = [
    referer ? { headers: { Referer: referer } } : {},
    { headers: { 'User-Agent': TVBOX_CLIENT_UA } }
  ];
  let config = null, lastErr = null;
  for (const opt of attempts) {
    try {
      const r = await httpRequest(srcUrl, { ...opt, signal: AbortSignal.timeout(45000) });
      if (r.statusCode >= 400) throw new Error('源站返回 HTTP ' + r.statusCode);
      const parsed = parseConfigBuffer(r.body, r.headers['content-type']);
      if (!parsed?.config) throw new Error('源内容不是有效的 TVBox JSON 配置');
      config = parsed.config;
      lastErr = null;
      break;
    } catch (e) { lastErr = e; }
  }
  if (!config) throw lastErr || new Error('仓库地址不是有效的 TVBox JSON 配置');
  if (!Array.isArray(config.urls) || !config.urls.length) return [];
  const out = [];
  for (const u of config.urls) {
    const raw = typeof u === 'string' ? u : u && u.url;
    if (!raw) continue;
    let url = raw;
    try { url = new URL(raw, srcUrl).href; } catch (e) { /* keep raw */ }
    let name = (typeof u === 'object' && u && u.name) || '';
    if (!name) {
      try {
        const file = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
        name = /\.json$/i.test(file) ? file.replace(/\.json$/i, '') : new URL(url).hostname;
      } catch (e) { name = url.slice(0, 24); }
    }
    out.push({ name, url });
  }
  return out;
}

module.exports = {
  cleanJsonText, tryJsonParse, parseConfigBuffer, fetchTVBoxConfig, fetchWarehouseList,
  subscriptionEntries, remoteConfigUrl, fetchConfigDocument
};
