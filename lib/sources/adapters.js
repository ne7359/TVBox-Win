'use strict';
const { httpRequest } = require('./http');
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

function xmlToCmsResult(body) {
  const root = parseHtml(body.toString('utf8'));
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
        const dts = getAll('dt');
        const dds = getAll('dd');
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
  const r = await httpRequest(url, { headers: (site && site.headers) || {} });
  if (r.statusCode >= 400) throw new Error(`源站 HTTP ${r.statusCode}`);
  const text = r.body.toString('utf8').trim();
  if (text.startsWith('<')) {
    return xmlToCmsResult(r.body);
  }
  const obj = tryJsonParse(text);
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
    if (!(data.list || []).length) {
      const alt = await cmsJsonOrXml(base, { ac: 'videolist', ids: id }, site).catch(() => ({ list: [] }));
      return { list: alt.list || [] };
    }
    return { list: data.list };
  }
  if (action === 'search') {
    const data = await cmsJsonOrXml(base, { ac: 'videolist', wd: payload.wd, pg }, site)
      .catch(() => cmsJsonOrXml(base, { ac: 'detail', wd: payload.wd, pg }, site));
    return { list: data.list || [] };
  }
  if (action === 'play') {
    const id = String(payload.id || '');
    if (/^https?:\/\//i.test(id)) return { url: id, header: site.headers || {} };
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
      const r = await httpRequest(ext, { timeout: 10000 });
      const text = r.body.toString('utf8').trim();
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
    const data = await cmsEngineCall({ api: primary.api, headers: site.headers }, 'home', payload);
    if (!(data.class || []).length && typeof site.ext === 'object' && typeof site.ext.cates === 'string') {
      data.class = site.ext.cates.split('&').map((n, i) => ({ type_id: i + 1, type_name: n }));
    }
    return data;
  }
  if (action === 'category') {
    return cmsEngineCall({ api: primary.api, headers: site.headers }, 'category', payload);
  }
  if (action === 'detail') {
    const raw = String(payload.id || '');
    const sep = raw.indexOf(':');
    const idx = sep > 0 ? parseInt(raw.slice(0, sep), 10) : 0;
    const vodId = sep > 0 ? raw.slice(sep + 1) : raw;
    const base = bases[Math.min(idx, bases.length - 1)];
    const data = await cmsEngineCall({ api: base.api, headers: site.headers }, 'detail', { id: vodId });
    return data;
  }
  if (action === 'search') {
    const wd = String(payload.wd || '');
    const jobs = bases.slice(0, 12).map((b, i) =>
      cmsEngineCall({ api: b.api, headers: site.headers, name: b.name }, 'search', { wd, pg })
        .then((r) => (r.list || []).map((v) => ({ ...v, vod_id: `${i}:${v.vod_id}` })))
        .catch(() => [])
    );
    const lists = await Promise.all(jobs);
    return { list: lists.flat().slice(0, 200) };
  }
  if (action === 'play') {
    return cmsEngineCall({ api: primary.api, headers: site.headers }, 'play', payload);
  }
  throw new Error('未知操作: ' + action);
}

module.exports = { cmsEngineCall, appysEngineCall };
