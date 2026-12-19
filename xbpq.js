'use strict';
/**
 * Generic adapter for TVBox csp_XBPQ rule-based sites.
 *
 * XBPQ sites describe their pages with string markers in the subscription ext:
 *   分类url / 分类, 数组 / 标题 / 图片 / 链接, 线路标题 / 播放数组 / 播放列表 /
 *   播放链接 / 播放标题. Most of these sites are ordinary HTML lists with an
 *   iframe or direct m3u8 on the play page.
 */
const { httpRequest, decodeText, mergeHeaders, UA_DEFAULT } = require('./http');

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const UA_ALIASES = {
  MOBILE_UA: MOBILE_UA,
  PC_UA: UA_DEFAULT,
  UA: UA_DEFAULT,
  IOS_UA: MOBILE_UA,
  UC_UA: 'Mozilla/5.0 (Linux; U; Android 10; zh-CN; MI 8 Build/QKQ1.190828.002) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/78.0.3904.108 UCBrowser/13.4.0.1306 Mobile Safari/537.36'
};

function parseExt(ext) {
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) return ext;
  if (typeof ext === 'string' && ext.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(ext);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
  }
  return null;
}

function isXbpqConfig(ext) {
  const cfg = parseExt(ext);
  if (!cfg) return false;
  // 缺列表或播放规则的 XBPQ 配置无法仅靠分类地址推断详情/选集
  //（例如上游已停服的飞宇影院），不要把它误暴露成可执行站点。
  return !!(cfg['分类url'] && cfg['分类'] &&
    cfg['数组'] && cfg['标题'] && cfg['链接'] &&
    cfg['播放数组'] && cfg['播放列表']); // 播放链接缺省 href="&&"（PQ 规则常省略）
}

function headersFrom(ext) {
  const headers = { 'User-Agent': MOBILE_UA };
  const raw = ext && ext['请求头'];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (value != null) headers[key] = UA_ALIASES[value] || String(value);
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    for (const piece of raw.split(/[#\n]/)) {
      const item = piece.trim();
      if (!item) continue;
      const sep = item.indexOf('$');
      const key = (sep >= 0 ? item.slice(0, sep) : item.split(':')[0]).trim();
      const value = (sep >= 0 ? item.slice(sep + 1) : item.slice(item.indexOf(':') + 1)).trim();
      if (!key || value === '') continue;
      headers[key] = UA_ALIASES[value] || value;
    }
  }
  return headers;
}

function decodeHtml(res) {
  try { return decodeText(res.body, res.headers); } catch (e) { return Buffer.from(res.body || '').toString('utf8'); }
}

async function fetchHtml(url, ext, extra = {}) {
  const headers = mergeHeaders(headersFrom(ext), extra);
  const res = await httpRequest(url, { headers, timeout: 20000, followRedirects: true });
  if (res.statusCode >= 400) throw new Error(`站点请求失败 HTTP ${res.statusCode}`);
  return decodeHtml(res);
}

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'");
}

function cleanText(s) {
  return decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parsePairs(raw) {
  const out = [];
  for (const part of String(raw || '').split('#')) {
    const item = part.trim();
    if (!item) continue;
    const i = item.indexOf('$');
    const name = (i >= 0 ? item.slice(0, i) : item).trim();
    const id = (i >= 0 ? item.slice(i + 1) : item).trim();
    if (name && id !== '') out.push({ name, id });
  }
  return out;
}

function pick(text, rule) {
  if (!text || !rule) return '';
  const parts = String(rule).split('&&');
  const start = parts[0];
  const end = parts[1];
  if (!start) return '';
  const at = text.indexOf(start);
  if (at < 0) return '';
  const from = at + start.length;
  const to = end ? text.indexOf(end, from) : text.length;
  if (to < 0) return '';
  return text.slice(from, to);
}

function blocks(html, rule) {
  if (!html || !rule) return [];
  const parts = String(rule).split('&&');
  const start = parts[0];
  const end = parts[1] || '';
  if (!start) return [];
  if (start === '<a' && end === 'a>') {
    return String(html).match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || [];
  }
  const out = [];
  let pos = 0;
  while ((pos = html.indexOf(start, pos)) >= 0) {
    const to = end ? html.indexOf(end, pos + start.length) : -1;
    if (end && to < 0) break;
    const stop = end ? to + end.length : html.length;
    out.push(html.slice(pos, stop));
    pos = Math.max(stop, pos + start.length);
  }
  return out;
}

function resolveUrl(base, href) {
  const raw = decodeEntities(String(href || '').trim());
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  try { return new URL(raw, base).href; } catch (e) { return raw; }
}

function parseList(html, ext, base) {
  const rule = ext['数组'] || ext['列表'] || '';
  const out = [];
  const seen = new Set();
  for (const block of blocks(html, rule)) {
    const name = cleanText(pick(block, ext['标题'] || 'title="&&"'));
    const href = pick(block, ext['链接'] || 'href="&&"').trim();
    if (!name && !href) continue;
    const id = resolveUrl(base, href);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      vod_id: id,
      vod_name: name || id,
      vod_pic: resolveUrl(base, pick(block, ext['图片'] || 'data-original="&&"').trim()),
      vod_remarks: cleanText(pick(block, ext['备注'] || ext['描述'] || ''))
    });
  }
  return out;
}

function categoryUrl(ext, tid, pg, extend) {
  const template = String(ext['分类url'] || '');
  if (!template) return '';
  const values = {
    cateId: tid,
    catePg: pg,
    year: extend.year || extend['年份'] || '',
    area: extend.area || extend['地区'] || '',
    by: extend.by || extend.sort || extend['排序'] || '',
    class: extend.class || extend['剧情'] || '',
    lang: extend.lang || extend['语言'] || ''
  };
  return template.replace(/\{(\w+)\}/g, (all, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? encodeURIComponent(String(values[key] ?? '')) : all);
}

function buildFilters(ext) {
  const groups = [];
  if (ext['剧情']) groups.push({ key: 'class', name: '剧情', value: parsePairs(ext['剧情']).map(x => ({ n: x.name, v: x.id })) });
  if (ext['年份']) groups.push({ key: 'year', name: '年份', value: parsePairs(ext['年份']).map(x => ({ n: x.name, v: x.id })) });
  if (ext['地区']) groups.push({ key: 'area', name: '地区', value: parsePairs(ext['地区']).map(x => ({ n: x.name, v: x.id })) });
  if (ext['排序']) groups.push({ key: 'by', name: '排序', value: parsePairs(ext['排序']).map(x => ({ n: x.name, v: x.id })) });
  return groups.length ? groups : null;
}

function mediaFrom(html) {
  const text = String(html || '').replace(/\\\//g, '/');
  const m = text.match(/https?:\/\/[^"'\s<>]+?(?:\.m3u8|\.mp4|\.flv)(?:\?[^"'\s<>]*)?/i);
  return m ? decodeEntities(m[0]) : '';
}

async function xbpqEngineCall(state, site, action, payload) {
  const ext = parseExt(site.ext);
  if (!ext) return { error: 'XBPQ 站点缺少规则配置' };
  const base = resolveUrl('', ext['主页url'] || ext['分类url'] || '');
  let origin = '';
  try { origin = new URL(base).origin; } catch (e) { origin = ''; }
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    const classes = parsePairs(ext['分类']).map(x => ({ type_id: x.id, type_name: x.name }));
    return { class: classes, list: [] };
  }
  if (action === 'category') {
    const tid = String(payload.tid ?? '');
    const page = Math.max(1, parseInt(payload.pg, 10) || 1);
    const template = String(ext['分类url'] || '');
    if (!template) return { error: 'XBPQ 站点没有配置分类地址' };
    if (!/\{catePg\}/.test(template) && page > 1) return { page, pagecount: 1, list: [] };
    const url = categoryUrl(ext, tid, page, payload.extend || {});
    try {
      const html = await fetchHtml(url, ext);
      const list = parseList(html, ext, url);
      const result = { page, list, pagecount: /\{catePg\}/.test(template) ? (list.length ? page + 1 : page) : 1 };
      if (page === 1) {
        const filters = buildFilters(ext);
        if (filters) result.filters = { [tid]: filters };
      }
      return result;
    } catch (e) {
      return { error: (e && e.message) || String(e) };
    }
  }
  if (action === 'detail') {
    const id = resolveUrl(base, String(payload.id || ''));
    if (!id) return { error: 'XBPQ 详情缺少地址' };
    try {
      const html = await fetchHtml(id, ext, origin ? { Referer: origin + '/' } : {});
      const name = cleanText(pick(html, ext['线路标题'] || ext['标题'] || 'title&&Text')) || id;
      const containerRule = ext['播放数组'] || '';
      const container = containerRule ? (blocks(html, containerRule)[0] || '') : html;
      const listRule = ext['播放列表'] || '<a&&a>';
      const linkRule = ext['播放链接'] || 'href="&&"';
      const nameRule = ext['播放标题'] || '>&&</';
      const eps = [];
      const seen = new Set();
      for (const block of blocks(container, listRule)) {
        const href = pick(block, linkRule).trim();
        if (!href) continue;
        const epUrl = resolveUrl(id, href);
        if (!epUrl || seen.has(epUrl)) continue;
        seen.add(epUrl);
        eps.push((cleanText(pick(block, nameRule)) || ('第' + (eps.length + 1) + '集')) + '$' + epUrl);
      }
      return { list: [{
        vod_id: id,
        vod_name: name,
        vod_pic: resolveUrl(id, pick(html, ext['图片'] || '').trim()),
        vod_content: cleanText(pick(html, ext['简介'] || '')),
        vod_play_from: eps.length ? '播放' : '',
        vod_play_url: eps.join('#')
      }] };
    } catch (e) {
      return { error: (e && e.message) || String(e) };
    }
  }
  if (action === 'play') {
    let url = resolveUrl(base, String(payload.id || ''));
    if (!url) return { error: 'XBPQ 播放缺少地址' };
    try {
      const html = await fetchHtml(url, ext, origin ? { Referer: origin + '/' } : {});
      let media = mediaFrom(html);
      let iframe = '';
      if (!media) {
        const m = /<iframe\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html);
        if (m) {
          iframe = resolveUrl(url, m[1]);
          const inner = await fetchHtml(iframe, ext, { Referer: url });
          media = mediaFrom(inner);
        }
      }
      if (!media) return { error: 'XBPQ 播放页没有找到可播放地址' };
      return { parse: 0, jx: 0, url: media, header: { 'User-Agent': headersFrom(ext)['User-Agent'], Referer: iframe || url } };
    } catch (e) {
      return { error: (e && e.message) || String(e) };
    }
  }
  if (action === 'search') {
    const wd = String(payload.wd || '').trim();
    if (!wd) return { list: [] };
    const template = ext['搜索url'] || '';
    if (!template) return { list: [] };
    const page = Math.max(1, parseInt(payload.pg, 10) || 1);
    const url = template.replace(/\*\*/g, encodeURIComponent(wd)).replace(/\{wd\}/g, encodeURIComponent(wd)).replace(/\{catePg\}/g, String(page));
    try {
      const html = await fetchHtml(url, ext);
      return { list: parseList(html, ext, url), page };
    } catch (e) { return { error: (e && e.message) || String(e) }; }
  }
  return { error: 'XBPQ 不支持的操作: ' + action };
}

module.exports = { xbpqEngineCall, isXbpqConfig, parseExt };
