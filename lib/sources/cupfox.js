'use strict';
const { pdfa, pdfh, pd } = require('../ext-dom');
const { httpRequest } = require('./http');
const options = require('./cupfox-options.json');

const ORIGIN = 'https://www.cupfox.in';
const TYPES = new Set(Object.keys(options.genre));
const FIELDS = { year: '年份', country: '地区', genre: '类型' };

// 2026-12-17 从茶杯狐五个 /filter/?type=... 页提取的原始选项。
// 冷启动时即可显示。每个站点实例独立保存随后从网站读到的最新选项。
function initialCupfoxFilters() {
  return Object.fromEntries([...TYPES].map(tid => [tid, Object.entries(FIELDS).map(([key, name]) => {
    const values = key === 'genre' ? options.genre[tid] : options[key];
    return { key, name, value: values.map(([n, v]) => ({ n, v })) };
  })]));
}

// 订阅的旧版脚本只请求 /type/，完全忽略 extend。已提供筛选的脚本仍自行处理。
function needsCupfoxFilters(site, code) {
  return (site._origKey || site.key) === 'cupfox_in' && Number(site.filterable) === 0 &&
    code.includes(ORIGIN) && code.includes('/type/') && !code.includes('/filter/');
}

function filterUrl(tid, page, extend = {}) {
  const url = new URL('/filter/', ORIGIN);
  url.searchParams.set('type', tid);
  for (const key of Object.keys(FIELDS)) {
    if (extend[key]) url.searchParams.set(key, extend[key]);
  }
  url.searchParams.set('page', page);
  return url;
}

// 从同一次请求的筛选链接读取真实参数，避免写死每个分类的类型及年份。
function parseFilters(html, tid) {
  const groups = Object.keys(FIELDS).map(key => ({ key, name: FIELDS[key], value: [{ n: '全部', v: '' }] }));
  for (const link of pdfa(html, 'a.movie-list-subject')) {
    const href = pdfh(link, 'a&&href');
    if (!href.startsWith('/filter/?')) continue;
    const params = new URLSearchParams(href.slice(href.indexOf('?') + 1));
    if (params.get('type') !== tid) continue;
    const group = groups.find(g => params.has(g.key));
    if (!group) continue;
    const v = params.get(group.key);
    const n = pdfh(link, 'a&&Text');
    if (n && v && !group.value.some(opt => opt.v === v)) group.value.push({ n, v });
  }
  return groups.filter(g => g.value.length > 1);
}

function parseVideos(html) {
  const seen = new Set(), list = [];
  for (const card of pdfa(html, '.movie-list-item')) {
    const id = pdfh(card, 'a&&href').match(/^\/vod-detail\/(\d+)\.html/)?.[1];
    const name = pdfh(card, '.movie-title&&Text');
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    list.push({
      vod_id: id, vod_name: name, vod_remarks: pdfh(card, '.movie-rating&&Text'),
      vod_pic: pd(card, 'img&&src', ORIGIN) || pd(card, 'img&&data-original', ORIGIN)
    });
  }
  return list;
}

async function cupfoxCategory({ tid, pg, extend }, request = httpRequest) {
  if (!TYPES.has(tid)) return null;
  const page = Math.max(1, parseInt(pg, 10) || 1);
  const url = filterUrl(tid, page, extend);
  const filtered = Object.keys(FIELDS).some(key => url.searchParams.has(key));
  try {
    // 通用客户端的两次握手有时连续被重置，实测第三次成功。共用 20 秒上限。
    const signal = AbortSignal.timeout(20000);
    let r;
    try {
      r = await request(url.href, { signal });
    } catch (e) {
      if (signal.aborted || !['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(e.code)) throw e;
      r = await request(url.href, { signal, noRetry: true, noIpRotate: true });
    }
    if (r.statusCode !== 200) throw Error('茶杯狐筛选请求失败 HTTP ' + r.statusCode);
    const html = r.body.toString('utf8');
    if (!html.includes('movie-list-subject')) throw Error('茶杯狐未返回筛选页面');
    const list = parseVideos(html);
    const result = { page, pagecount: list.length >= 24 ? page + 1 : page, list };
    // 带条件的页面会把已选条件附加到每个链接，选项只从未筛选的第一页读取。
    if (!filtered && page === 1) result.filters = { [tid]: parseFilters(html, tid) };
    return result;
  } catch (e) {
    // 无筛选时仍可走原分类接口。有条件时不可用普通列表冒充筛选结果。
    if (filtered) throw e;
    return null;
  }
}

module.exports = { needsCupfoxFilters, initialCupfoxFilters, cupfoxCategory };
