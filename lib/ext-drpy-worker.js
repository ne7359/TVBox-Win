'use strict';
/**
 * drpy-style spider sandbox worker.
 *
 * Spider sources (drpy / TVBox quickjs style) are SYNCHRONOUS: they call req() and
 * expect the response body back on the same line. This worker runs the source inside
 * a vm context; req() performs a synchronous cross-thread fetch by handing a
 * SharedArrayBuffer to the main thread (which owns the real async http client) and
 * blocking on Atomics.wait until the main thread fills it.
 *
 * Messages IN : {type:'eval', code, baseUrl}   load spider source
 *               {type:'call', fn, args}        invoke a spider function
 * Messages OUT: {type:'ready'} | {type:'evalError', error}
 *               {type:'result', ok, value|error}
 *               {type:'fetch', id, url, opts, sab}   (main thread performs the fetch)
 *               {type:'log', text}
 */
const { parentPort } = require('worker_threads');
if (!parentPort) {
  // Loaded outside a worker (e.g. syntax check): nothing to do.
  module.exports = {};
  return;
}
const vm = require('vm');
const { pdfh, pdfa, pd } = require('./ext-dom');

const BODY_CAP = 4 * 1024 * 1024; // 4MB body buffer in the shared memory
const REQ_WAIT_MS = 20000;

let context = null;
let lastResult = undefined;
let lastError = undefined;
let fetchSeq = 0;
let contextBaseUrl = '';

function sandboxReq(url, opts) {
  if (typeof url === 'object' && url) {
    opts = url;
    url = opts.url || opts.urls || '';
  }
  opts = opts || {};
  url = String(url);
  if (!/^https?:\/\//i.test(url) && contextBaseUrl) {
    // drpy sources call req() with paths relative to the current page
    try { url = new URL(url, contextBaseUrl).href; } catch (e) { /* keep as-is */ }
  }
  const id = ++fetchSeq;
  const sab = new SharedArrayBuffer(16 + BODY_CAP);
  const i32 = new Int32Array(sab);
  i32[0] = 0;
  parentPort.postMessage({
    type: 'fetch',
    id,
    url: String(url),
    opts: {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: typeof opts.body === 'string' ? opts.body : (opts.body == null ? null : String(opts.body)),
      timeout: opts.timeout || null
    },
    sab
  });
  const status = Atomics.wait(i32, 0, 0, REQ_WAIT_MS);
  if (status === 'timed-out') {
    throw new Error('req timeout: ' + url);
  }
  const flag = Atomics.load(i32, 0);
  const len = Atomics.load(i32, 1);
  if (flag === 2) {
    const bytes = new Uint8Array(sab, 16, len);
    throw new Error('req failed: ' + Buffer.from(bytes).toString('utf8'));
  }
  const bytes = new Uint8Array(sab, 16, len);
  return Buffer.from(bytes).toString('utf8');
}

function buildContext(baseUrl) {
  contextBaseUrl = baseUrl || '';
  const sandbox = {
    console: {
      log: (...a) => parentPort.postMessage({ type: 'log', text: a.map(String).join(' ') }),
      warn: (...a) => parentPort.postMessage({ type: 'log', text: a.map(String).join(' ') }),
      error: (...a) => parentPort.postMessage({ type: 'log', text: a.map(String).join(' ') })
    },
    print: (...a) => parentPort.postMessage({ type: 'log', text: a.map(String).join(' ') }), // drpy2 debug helper
    req: sandboxReq,
    fetch: sandboxReq, // some sources use fetch(url) expecting text back
    request: sandboxReq, // drpy js: snippets call request(input)
    pdfh,
    pdfa,
    // pd resolves relative urls against the explicit base (rule adapter passes the
    // current page url), falling back to the spider file's url
    pd: (html, rule, base) => pd(html, rule, base || baseUrl),
    setResult: (d) => { lastResult = d; },
    setError: (e) => { lastError = e; },
    base64Encode: (s) => Buffer.from(String(s), 'utf8').toString('base64'),
    base64Decode: (s) => Buffer.from(String(s), 'base64').toString('utf8'),
    localStorage: (() => {
      const store = {};
      return {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; },
        clear: () => { for (const k of Object.keys(store)) delete store[k]; }
      };
    })(),
    setTimeout: () => 0,
    clearTimeout: () => {},
    atob: (s) => Buffer.from(String(s), 'base64').toString('utf8'),
    btoa: (s) => Buffer.from(String(s), 'utf8').toString('base64')
    // NOTE: host-realm intrinsics (JSON/Math/Object/...) are deliberately NOT
    // injected — the vm context has its own, and sharing host objects would leak
    // host Function via .constructor chains.
  };
  // drpy2 environment globals available to ALL sources (adapter uses them too)
  const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
  const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  sandbox.MOBILE_UA = MOBILE_UA;
  sandbox.PC_UA = PC_UA;
  sandbox.UA = PC_UA;
  sandbox.__PAGE_HTML = '';
  sandbox.$js = { toString: (fn) => fn };
  class DWrap {
    constructor(items) { this.items = items || []; this.length = this.items.length; }
    find(sel) {
      const out = [];
      for (const it of this.items) out.push(...pdfa(it, sel));
      return new DWrap(out);
    }
    attr(name) { return this.items.length ? (pdfh(this.items[0], name) || '') : ''; }
    html() { return this.items.length ? pdfh(this.items[0], 'html') : ''; }
    text() { return this.items.length ? pdfh(this.items[0], 'Text') : ''; }
    first() { return new DWrap(this.items.slice(0, 1)); }
    eq(i) { return new DWrap(i >= 0 && i < this.items.length ? [this.items[i]] : []); }
    each(cb) {
      for (let i = 0; i < this.items.length; i++) {
        if (cb.call(new DWrap([this.items[i]]), i, new DWrap([this.items[i]])) === false) break;
      }
      return this;
    }
    map(cb) {
      const out = [];
      for (let i = 0; i < this.items.length; i++) out.push(cb.call(new DWrap([this.items[i]]), i, new DWrap([this.items[i]])));
      return out;
    }
    toString() { return this.items.join(''); }
  }
  sandbox.DWrap = DWrap;
  sandbox.$ = (x) => {
    if (x === undefined || x === null) return new DWrap([]);
    if (x instanceof DWrap) return x;
    const s = String(x);
    if (s.indexOf('<') >= 0) return new DWrap([s]); // html fragment
    return new DWrap(pdfa(sandbox.__PAGE_HTML, s)); // selector against the fetched page
  };
  sandbox.$.load = (html) => { sandbox.__PAGE_HTML = String(html || ''); return sandbox.$; };
  // drpy2 also exposes ENV/getItem/setItem globals over the localStorage store
  const envStore = {};
  sandbox.ENV = {
    get: (k) => (k in envStore ? envStore[k] : ''),
    put: (k, v) => { envStore[k] = String(v); }
  };
  sandbox.getItem = (k) => (k in envStore ? envStore[k] : null);
  sandbox.setItem = (k, v) => { envStore[k] = String(v); };
  sandbox.clearItem = (k) => { delete envStore[k]; };
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.MY_URL = baseUrl || '';
  return vm.createContext(sandbox);
}

function probeFunction(name) {
  try {
    const t = vm.runInContext(`typeof ${name} === 'function' ? 'function' : typeof ${name}`, context);
    return t === 'function' ? name : null;
  } catch (e) {
    return null;
  }
}

// 以源码形式在站点自己的上下文中创建，沿用 req 的请求限制，不下载或执行依赖模块。
function dualModule() {
  const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36';
  async function http(url, options = {}) {
    const headers = { 'User-Agent': DEFAULT_UA, ...options.headers };
    if (options.ua) headers['User-Agent'] = options.ua;
    return req(url, { ...options, headers });
  }
  async function getJSON(url, options) {
    return JSON.parse(await http(url, options));
  }
  function dual(logic) {
    // 站点会通过 this 调用同一对象的其他方法，详情接口约定接收 ID 数组。
    return {
      init: ext => logic.init?.(ext),
      async home(filter) {
        const data = await logic.homeContent(filter);
        // 部分脚本把分类和推荐分成两个接口。已有影片时不再请求第二次。
        if (!data || data.error || data.list?.length || !logic.homeVideoContent) return data;
        try {
          const videos = await logic.homeVideoContent();
          if (Array.isArray(videos?.list) && videos.list.length) return { ...data, list: videos.list };
        } catch { /* 保留分类，首页仍可请求首分类 */ }
        return data;
      },
      category: (...args) => logic.categoryContent(...args),
      detail: id => logic.detailContent([id]),
      search: (...args) => logic.searchContent(...args),
      play: (...args) => logic.playerContent(...args)
    };
  }
  return { dual, http, getJSON, DEFAULT_UA, isLegacy: () => true };
}

function adaptDualSource(code) {
  const namedImport = /^[ \t]*import\s*\{([^{};'"]+)\}\s*from\s*(['"])(?:\.\.?\/)+(?:lib\/)?dual\.js\2[ \t]*;?/gm;
  let matched = false;
  const body = code.replace(namedImport, (_, names) => {
    matched = true;
    const bindings = names.split(',').map(s => s.trim()).filter(Boolean).map(spec => {
      const m = /^(dual|http|getJSON|DEFAULT_UA|isLegacy)(?:\s+as\s+([a-zA-Z_$][\w$]*))?$/.exec(spec);
      if (!m) throw new Error('站点脚本使用了暂不支持的 dual.js 接口');
      return m[2] ? m[1] + ': ' + m[2] : m[1];
    });
    return 'const { ' + bindings.join(', ') + ' } = (' + dualModule.toString() + ')();';
  });
  if (!matched) return code;
  // 隔离模块内的同名辅助函数，只把默认导出的站点动作交给现有调用入口。
  return 'Object.assign(globalThis, (function () {\n' +
    body.replace(/(^|;)[ \t]*export\s+default\s+/m, '$1return ') + '\n})());';
}

/**
 * drpy2 "rule object" sources (var rule = {host, url, 一级, 二级, 搜索, lazy, ...}) are the
 * dominant modern format. When the evaluated source defines a `rule` object and no
 * standard functions, synthesize the standard functions from the rule inside the
 * same sandbox (req/pdfh/pdfa/pd/rule are all context globals).
 */
const RULE_ADAPTER_SRC = `
(function () {
  var R = globalThis.rule;
  var CUR = ''; // current page url (for pd() resolution)
  var MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
  var PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  var UA_MAP = { MOBILE_UA: MOBILE_UA, PC_UA: PC_UA, UA: PC_UA, mobile_ua: MOBILE_UA, pc_ua: PC_UA, ua: PC_UA };
  function fixUA(v) { return UA_MAP[v] != null ? UA_MAP[v] : v; }

  function abs(u) {
    if (!u) return '';
    u = String(u);
    if (/^https?:/i.test(u)) return u;
    if (u.indexOf('//') === 0) return 'http:' + u;
    var host0 = String(R.host || '').replace(/[/]$/, '');
    return host0 + (u.charAt(0) === '/' ? u : '/' + u);
  }
  var PAGE_HTML = '';
  function fetchUrl(u, extraHeaders) {
    CUR = abs(u);
    var h = {};
    if (R.headers && typeof R.headers === 'object') { for (var k in R.headers) h[k] = fixUA(R.headers[k]); }
    if (extraHeaders) { for (var k2 in extraHeaders) h[k2] = fixUA(extraHeaders[k2]); }
    PAGE_HTML = req(CUR, { headers: h });
    globalThis.__PAGE_HTML = PAGE_HTML;
    return PAGE_HTML;
  }

  function tpl(s, map) {
    var out = String(s || '');
    out = out.replace(/\\{(\\w+)\\}/g, function (m, k) {
      return (k in map) ? encodeURIComponent(map[k]) : m;
    });
    // bare drpy placeholders — whole-word replacement only, so a short token like
    // 'pg' can never corrupt '.jpg' or other url fragments
    var longs = ['fypage', 'fyclass', 'fyid', 'fyfilter'];
    for (var li = 0; li < longs.length; li++) {
      var t = longs[li];
      if (map[t] !== undefined && map[t] !== null) {
        out = out.replace(new RegExp('\\b' + t + '\\b', 'g'), encodeURIComponent(String(map[t])));
      }
    }
    if (map.pg !== undefined) out = out.replace(/\\bpg\\b/g, encodeURIComponent(String(map.pg)));
    if (map.wd !== undefined) out = out.replace(/\\bwd\\b/g, encodeURIComponent(String(map.wd)));
    return out;
  }


  var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  // drpy2 rule functions/snippets receive their context (input/MY_URL/MY_CATE/...)
  // BOTH as bound parameters AND as \`this\` — real sources destructure \`this\`.
  function runJs(code, ctx) {
    var names = [], vals = [], ctxObj = {};
    for (var k in (ctx || {})) { names.push(k); vals.push(ctx[k]); ctxObj[k] = ctx[k]; }
    var body = String(code).replace(/^js:/, '');
    return (new AsyncFunction(names.join(','), body)).apply(ctxObj, vals);
  }

    // json: rule — "json:path.to.array;nameField;picField;remarkField;idField"
  function parseJsonList(text, jrule) {
    var out = [];
    var obj;
    try { obj = JSON.parse(text); } catch (e) { return out; }
    var parts = String(jrule).split(';');
    var path = parts[0].replace(/^json:/, '').split('.');
    var arr = obj;
    for (var i = 0; i < path.length; i++) {
      if (arr == null) return out;
      arr = arr[path[i]];
    }
    if (!Array.isArray(arr)) return out;
    var fields = parts.slice(1).map(function (pf) { return pf.trim(); });
    var getName = function (o, f) {
      if (!f) return '';
      var segs = f.split('.'), cur = o;
      for (var j = 0; j < segs.length; j++) { if (cur == null) return ''; cur = cur[segs[j]]; }
      return cur == null ? '' : String(cur);
    };
    for (var n = 0; n < arr.length; n++) {
      var it = arr[n];
      var name = fields[0] ? getName(it, fields[0]) : (it.title || it.name || '');
      var pic = fields[1] ? getName(it, fields[1]) : (it.pic || it.img || '');
      var id = fields.length >= 4 ? getName(it, fields[fields.length - 1]) : (it.id || it.url || it.vod_id || '');
      var remark = fields.length >= 4 && fields[2] ? getName(it, fields[2]) : '';
      if (!id) id = name;
      if (name || id) out.push({ vod_id: id, vod_name: name, vod_pic: pic, vod_remarks: remark });
    }
    return out;
  }
  function normalizeList(arr) {
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i] || {};
      if (typeof v === 'string') { out.push({ vod_id: v, vod_name: v }); continue; }
      var id = v.vod_id != null ? v.vod_id : (v.url != null ? v.url : (v.id != null ? v.id : ''));
      var name = v.vod_name != null ? v.vod_name : (v.title != null ? v.title : (v.name != null ? v.name : ''));
      if (id === '' && name === '') continue;
      out.push({
        vod_id: (typeof id === 'string' && (id.indexOf('http') === 0 || id.indexOf('//') === 0)) ? id : String(id || name),
        vod_name: String(name || id),
        vod_pic: String(v.vod_pic || v.pic || v.img || ''),
        vod_remarks: String(v.vod_remarks || v.remarks || v.desc || '')
      });
    }
    return out;
  }
  // 一级/搜索 list rule: "listSel;nameSel;urlSel;picSel;remarkSel", "js:..." or "json:..."

  async function parseList(html, lr, pageUrl, extraCtx) {
    if (!lr) return [];
    CUR = pageUrl || CUR;
    var ctx = { input: CUR, MY_URL: CUR, HOST: String(R.host || ''), req: req, request: req, pdfh: pdfh, pdfa: pdfa, pd: pd, log: print, ENV: ENV, getItem: getItem, setItem: setItem };
    if (extraCtx) { for (var ek in extraCtx) { if (extraCtx[ek] !== undefined) ctx[ek] = extraCtx[ek]; } }
    var isFn = (typeof lr === 'function');
    if (isFn || String(lr).indexOf('js:') === 0) {
      var rj;
      if (isFn) {
        rj = await lr.apply(ctx, []);
      } else {
        rj = await runJs(lr, ctx);
      }
      if (Array.isArray(rj)) return normalizeList(rj);
      var lrv = globalThis.__lastResultGet && globalThis.__lastResultGet();
      if (Array.isArray(lrv)) return normalizeList(lrv);
      return [];
    }
    if (String(lr).indexOf('json:') === 0) {
      return parseJsonList(html, lr);
    }
    var p = String(lr).split(';');
    var items = pdfa(html, p[0]);
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var url = pd(it, p[2] || '', CUR) || pdfh(it, p[2] || '');
      var name = pdfh(it, p[1] || '') || ('#' + (i + 1));
      var v = {
        vod_id: url || name,
        vod_name: name,
        vod_pic: pd(it, p[3] || '', CUR),
        vod_remarks: p[4] ? pdfh(it, p[4]) : ''
      };
      if (url || name) out.push(v);
    }
    return out;
  }

    function classes() {
    if (R.class_name && R.class_url != null) {
      var ns = String(R.class_name).split('&'), ids = String(R.class_url).split('&');
      var cs = [];
      for (var i = 0; i < ns.length; i++) {
        if (ns[i] && ids[i] != null) cs.push({ type_id: ids[i], type_name: ns[i] });
      }
      return cs;
    }
    if (R.class_parse) {
      if (String(R.class_parse).indexOf('js:') === 0) {
        var r = runJs(R.class_parse, { MY_URL: abs(R.homeUrl || ''), HOST: String(R.host || '') });
        var arr = Array.isArray(r) ? r : (Array.isArray(globalThis.__lastResultGet && globalThis.__lastResultGet()) ? globalThis.__lastResultGet() : []);
        return arr;
      }
      var html = fetchUrl(R.homeUrl);
      var parts = String(R.class_parse).split(';');
      var els = pdfa(html, parts[0]);
      var cs2 = [];
      for (var j = 0; j < els.length; j++) {
        cs2.push({
          type_id: pd(els[j], parts[1] || '', CUR) || pdfh(els[j], parts[1] || ''),
          type_name: pdfh(els[j], parts[2] || 'Text')
        });
      }
      return cs2.filter(function (c) { return c.type_id && c.type_name; });
    }
    return [];
  }
  // resolve fyfilter (category filter) into the url template map
  function filterMap(tid, extend) {
    var map = { fyfilter: '' };
    if (R.filter_url) {
      var fu = String(R.filter_url);
      var vals = {};
      if (R.filter_def && R.filter_def[tid]) { for (var k in R.filter_def[tid]) vals[k] = R.filter_def[tid][k]; }
      if (extend && typeof extend === 'object') { for (var k2 in extend) vals[k2] = extend[k2]; }
      // 必须是 \w+：原 (w+) 只匹配「一个以上的字母 w」——{{class}}/{{by}}
      // 等 filter_url 占位符全部漏替换，分类请求带字面 {{class}} 出 404
      fu = fu.replace(/{{(\w+)}}/g, function (m, key) {
        return vals[key] != null ? vals[key] : '';
      });
      map.fyfilter = fu;
    }
    return map;
  }

  globalThis.init = async function (cfg) {
    try {
      if (R['预处理']) await runJs(R['预处理'], { rule: R, HOST: String(R.host || '') });
    } catch (e) {}
    return 'ok';
  };

  globalThis.home = async function (filter) {
    var cs = classes();
    var list = [];
    try {
      if (R.homeUrl) {
        var lr = R['首页'] || R['一级'] || '';
        var needsFetch = !(typeof lr === 'function') && !(typeof lr === 'string' && lr.indexOf('js:') === 0);
        var html = '';
        if (needsFetch) html = fetchUrl(R.homeUrl);
        else CUR = abs(R.homeUrl);
        list = (await parseList(html, lr, CUR, {})).slice(0, 60);
      }
    } catch (e) {}
    var out = { class: cs, list: list };
    if (R.filter && typeof R.filter === 'object' && Object.keys(R.filter).length) out.filters = R.filter;
    return JSON.stringify(out);
  };

  
  globalThis.category = async function (tid, pg, filter, extend) {
    var fm = filterMap(tid, extend);
    var u = tpl(R.url, { fyclass: tid, pg: pg || 1, fypage: pg || 1, fyfilter: fm.fyfilter });
    var lr = R['一级'] || '';
    var needsFetch = !(typeof lr === 'function') && !(typeof lr === 'string' && lr.indexOf('js:') === 0);
    var html = '';
    if (needsFetch) html = fetchUrl(u);
    else CUR = abs(u);
    var list = await parseList(html, lr, CUR, { MY_CATE: tid, MY_PAGE: pg || 1, MY_FL: extend || {} });
    return JSON.stringify({ list: list });
  };

  
  globalThis.detail = async function (id) {
    var u = R.detailUrl ? tpl(R.detailUrl, { fyid: id }) : abs(id);
    CUR = u;
    var two = R['二级'];
    var vod = { vod_id: id, vod_name: '', vod_pic: '', vod_content: '', vod_play_from: '播放', vod_play_url: '' };
    var twoCtx = { input: String(id), MY_URL: u, HOST: String(R.host || ''), MY_FL: {}, req: req, request: req, pdfh: pdfh, pdfa: pdfa, pd: pd, log: print, ENV: ENV, getItem: getItem, setItem: setItem };
    if (typeof two === 'function') {
      var rf = await two.apply(twoCtx, []);
      var obj = (rf && typeof rf === 'object') ? rf : null;
      if (!obj && globalThis.__lastResultGet) { var lrd = globalThis.__lastResultGet(); if (lrd && typeof lrd === 'object') obj = lrd; }
      if (obj && obj.list && obj.list[0]) return JSON.stringify({ list: [obj.list[0]] });
      if (obj && obj.vod_name) return JSON.stringify({ list: [obj] });
      return JSON.stringify({ list: [] });
    }
    if (two === '*' || (!two && R.lazy)) {
      vod.vod_play_url = '播放$' + u;
      return JSON.stringify({ list: [vod] });
    }
    var needsHtml = two && String(two).indexOf('js:') !== 0 && String(two).indexOf('json:') !== 0;
    var html = '';
    if (two && String(two).indexOf('js:') === 0) {
      var rj = await runJs(two, twoCtx);
      var obj2 = (rj && typeof rj === 'object') ? rj : null;
      if (!obj2 && globalThis.__lastResultGet) { var lr2 = globalThis.__lastResultGet(); if (lr2 && typeof lr2 === 'object') obj2 = lr2; }
      if (obj2 && obj2.list && obj2.list[0]) return JSON.stringify({ list: [obj2.list[0]] });
      if (obj2 && obj2.vod_name) return JSON.stringify({ list: [obj2] });
      return JSON.stringify({ list: [] });
    }
    if (needsHtml) {
      var hdrs = {};
      if (R.headers && typeof R.headers === 'object') { for (var hk in R.headers) hdrs[hk] = fixUA(R.headers[hk]); }
      html = req(u, { headers: hdrs });
      PAGE_HTML = html;
      globalThis.__PAGE_HTML = html;
    }
    if (two && String(two).indexOf('json:') === 0) {
      try {
        var parts = String(two).split(';');
        var jo = JSON.parse(html || '{}');
        var jpath = parts[0].replace(/^json:/, '').split('.');
        for (var pi = 0; pi < jpath.length; pi++) jo = jo[jpath[pi]];
        if (jo) {
          vod.vod_name = String(jo[parts[1]] || jo.title || jo.name || '');
          vod.vod_pic = String(jo[parts[2]] || '');
          vod.vod_play_url = '播放$' + u;
        }
      } catch (e) {}
      return JSON.stringify({ list: [vod] });
    }
    if (two) {
      var p = String(two).split(';');
      vod.vod_name = pdfh(html, p[0] || 'body&&title') || (CUR.split('/').pop() || '');
      vod.vod_pic = pd(html, p[1] || '', CUR);
      vod.vod_content = p[2] ? pdfh(html, p[2]) : '';
      var names = p[4] ? pdfa(html, p[4]) : [];
      var urls = p[5] ? pdfa(html, p[5]).map(function (h) { return pd(h, 'a&&href', CUR) || pdfh(h, 'a&&href'); }) : [];
      if (p[3]) {
        var tabs = pdfa(html, p[3]).map(function (h) { return pdfh(h, 'Text'); }).filter(Boolean);
        if (tabs.length > 1 && names.length && urls.length && names.length % tabs.length === 0) {
          var per = names.length / tabs.length;
          vod.vod_play_from = tabs.join('$$$');
          var lines = [];
          for (var t = 0; t < tabs.length; t++) {
            var eps = [];
            for (var e = t * per; e < (t + 1) * per; e++) {
              eps.push((names[e] || ('第' + (e - t * per + 1) + '集')) + '$' + (urls[e] || ''));
            }
            lines.push(eps.join('#'));
          }
          vod.vod_play_url = lines.join('$$$');
        }
      }
      if (!vod.vod_play_url && names.length && urls.length) {
        var eps2 = [];
        for (var k = 0; k < names.length; k++) eps2.push((names[k] || ('第' + (k + 1) + '集')) + '$' + (urls[k] || ''));
        vod.vod_play_url = eps2.join('#');
      }
      if (!vod.vod_play_url && /^https?:/i.test(u)) {
        vod.vod_play_url = '播放$' + u;
      }
    } else if (/^https?:/i.test(u)) {
      vod.vod_play_url = '播放$' + u;
    }
    return JSON.stringify({ list: [vod] });
  };

  
  globalThis.play = async function (flag, id, flags) {
    var headers = {};
    if (R.playHeaders && typeof R.playHeaders === 'object') { for (var k in R.playHeaders) headers[k] = fixUA(R.playHeaders[k]); }
    else if (R.headers && typeof R.headers === 'object') { for (var k2 in R.headers) headers[k2] = fixUA(R.headers[k2]); }
    if (R.lazy) {
      var u = '';
      if (typeof R.lazy === 'function') {
        try {
          var rf = await R.lazy.apply({ input: String(id), flag: flag, MY_URL: abs(id), HOST: String(R.host || ''), MY_FL: {}, req: req, request: req, pdfh: pdfh, pdfa: pdfa, pd: pd, log: print, ENV: ENV, getItem: getItem, setItem: setItem }, []);
          u = (typeof rf === 'string' && rf) || (rf && rf.url) || '';
        } catch (le) { u = ''; }
      } else if (String(R.lazy).indexOf('js:') === 0) {
        try {
          var rj = await runJs(R.lazy, { input: String(id), flag: flag, MY_URL: abs(id), HOST: String(R.host || ''), req: req, request: req, pdfh: pdfh, pdfa: pdfa, pd: pd, log: print, ENV: ENV, getItem: getItem, setItem: setItem });
          u = (typeof rj === 'string' && rj) || '';
          if (!u && globalThis.__lastResultGet) { var lrv = globalThis.__lastResultGet(); u = (typeof lrv === 'string' && lrv) || (lrv && lrv.url) || ''; }
          if (u && typeof u === 'object') u = u.url || '';
        } catch (le2) {
          // upstream lazy snippets are sometimes broken; fall back to the raw address
          u = '';
        }
      } else {
        u = R.lazy;
      }
      return JSON.stringify({ url: abs(String(u || id)), header: headers });
    }
    return JSON.stringify({ url: abs(id), header: headers });
  };

  
  globalThis.search = async function (wd, quick, pg) {
    if (!R.searchUrl) return JSON.stringify({ list: [] });
    var u = String(R.searchUrl);
    if (u.indexOf('**') >= 0) u = u.split('**').join(encodeURIComponent(wd || ''));
    u = tpl(u, { wd: wd || '', pg: pg || 1, fypage: pg || 1 });
    var lr = R['搜索'] || R['一级'] || '';
    var needsFetch = !(typeof lr === 'function') && !(typeof lr === 'string' && lr.indexOf('js:') === 0);
    var html = '';
    if (needsFetch) html = fetchUrl(u);
    else CUR = abs(u);
    var list = await parseList(html, lr, CUR, { MY_PAGE: pg || 1, wd: wd || '' });
    return JSON.stringify({ list: list });
  };
})();
`;;;
;

function tryInstallRuleAdapter() {
  try {
    const t = vm.runInContext('typeof rule', context);
    if (t !== 'object' || !ruleExists()) return false;
    vm.runInContext(RULE_ADAPTER_SRC, context, { timeout: 10000 });
    return true;
  } catch (e) {
    return false;
  }
}

function ruleExists() {
  try {
    return !!vm.runInContext('rule !== null', context);
  } catch (e) {
    return false;
  }
}

function callInContext(fnExpr, argsLiteral, timeoutMs) {
  lastResult = undefined;
  lastError = undefined;
  // drpy2 rule functions are frequently `async` — if the call returns a
  // thenable, settle it inside the vm realm (microtasks drain on this
  // worker's event loop) before reporting the result.
  const out = vm.runInContext(
    `(function(){
      try {
        var __r = (${fnExpr})(${argsLiteral});
        if (__r === undefined && __lastResultGet() !== undefined) __r = __lastResultGet();
        if (__r === undefined && __lastErrorGet() !== undefined) throw new Error(String(__lastErrorGet()));
        if (__r && typeof __r.then === 'function') {
          return __r.then(function (v) {
            return { ok: true, value: v === undefined ? null : v };
          }).catch(function (e) {
            return { ok: false, error: (e && e.message) ? e.message : String(e) };
          });
        }
        return { ok: true, value: __r === undefined ? null : __r };
      } catch (e) {
        return { ok: false, error: (e && e.message) ? e.message : String(e) };
      }
    })()`,
    context,
    { timeout: timeoutMs || 30000 }
  );
  return out; // plain object OR a vm-realm promise
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'eval') {
    try {
      context = buildContext(msg.baseUrl);
      context.__lastResultGet = () => lastResult;
      context.__lastErrorGet = () => lastError;
      if (msg.libCryptoJs) {
        // corpus sources reference CryptoJS freely; the engine preloads the vendored copy
        vm.runInContext(msg.libCryptoJs + String.fromCharCode(10) + 'globalThis.CryptoJS = CryptoJS;', context, { timeout: 10000 });
      }
      let code = String(msg.code || '');
      // normalize corpus source quirks before evaluation:
      if (code.charCodeAt(0) === 0xFEFF) code = code.slice(1); // UTF-8 BOM
      if (/^[A-Za-z0-9+/=\s]{200,}$/.test(code.trim()) && code.length > 400) {
        // whole-file base64-encoded spider source
        try {
          const decoded = Buffer.from(code.trim(), 'base64').toString('utf8');
          if (decoded.includes('var rule') || decoded.includes('function')) code = decoded;
        } catch (e) { /* keep original */ }
      }
      // ESM syntax: strip import/export decorations (module deps unsupported, but most
      // sources only use `export default`-style trailers around plain declarations)
      code = adaptDualSource(code)
        .replace(/^\s*import[^;{]*from\s*['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*export\s+default\s+/gm, '')
        .replace(/^\s*export\s+(?=(async\s+)?(function|var|let|const|class)\b)/gm, '');
      vm.runInContext(code, context, { timeout: 10000 });
      let fns = {};
      for (const name of ['init', 'home', 'category', 'detail', 'play', 'search', 'main']) {
        const found = probeFunction(name);
        if (found) fns[name] = true;
      }
      if (!Object.keys(fns).length && tryInstallRuleAdapter()) {
        for (const name of ['init', 'home', 'category', 'detail', 'play', 'search']) {
          const found = probeFunction(name);
          if (found) fns[name] = true;
        }
      }
      // quickjs main()-style sources: main() returns an object whose methods we
      // bind as the standard functions
      if (Object.keys(fns).length === 1 && fns.main) {
        const bound = (() => {
          try {
            return vm.runInContext(`(function () {
              try {
                var m = typeof main === 'function' ? main() : null;
                if (m && typeof m === 'object') {
                  var map = { home: 'homeContent', category: 'categoryContent', detail: 'detailContent', play: 'playerContent', search: 'searchContent', init: 'init' };
                  var any = false;
                  for (var k in map) {
                    var fn = (typeof m[map[k]] === 'function') ? map[k] : (typeof m[k] === 'function' ? k : null);
                    if (fn) {
                      (function (kk, target) {
                        globalThis[kk] = function () { return m[target].apply(m, arguments); };
                      })(k, fn);
                      any = true;
                    }
                  }
                  return any;
                }
              } catch (e) {}
              return false;
            })()`, context, { timeout: 15000 });
          } catch (e) {
            return false;
          }
        })();
        if (bound) {
          fns = {};
          for (const name of ['init', 'home', 'category', 'detail', 'play', 'search']) {
            const found = probeFunction(name);
            if (found) fns[name] = true;
          }
        }
      }
      if (!Object.keys(fns).length) {
        parentPort.postMessage({ type: 'evalError', error: '蜘蛛源未定义标准函数 (init/home/category/detail/play/search) 或 rule 对象' });
        return;
      }
      parentPort.postMessage({ type: 'ready', fns });
    } catch (e) {
      const message = e?.message || String(e);
      const error = /Cannot use import statement outside a module/.test(message)
        ? '站点脚本依赖当前版本暂不支持的 JavaScript 模块' : message;
      parentPort.postMessage({ type: 'evalError', error });
    }
    return;
  }

  if (msg.type === 'call') {
    if (!context) {
      parentPort.postMessage({ type: 'result', callId: msg.callId, ok: false, error: 'sandbox not initialized' });
      return;
    }
    const { fn, args, timeout } = msg;
    let argsLiteral;
    try {
      argsLiteral = (args || []).map((a) => JSON.stringify(a === undefined ? null : a)).join(',');
    } catch (e) {
      parentPort.postMessage({ type: 'result', callId: msg.callId, ok: false, error: 'args serialize: ' + e.message });
      return;
    }
    // drpy2 rule functions / main()-style sources may be async — settle then report
    let out;
    try {
      out = callInContext(fn, argsLiteral, timeout || 30000);
    } catch (e) {
      // vm timeout / termination lands here
      parentPort.postMessage({ type: 'result', callId: msg.callId, ok: false, error: '执行超时或中断: ' + ((e && e.message) || String(e)) });
      return;
    }
    Promise.resolve(out).then((o) => {
      try {
        parentPort.postMessage({ type: 'result', callId: msg.callId, ok: !!o.ok, ...(o.ok ? { value: o.value } : { error: o.error }) });
      } catch (e) {
        parentPort.postMessage({ type: 'result', callId: msg.callId, ok: false, error: '结果无法序列化: ' + e.message });
      }
    });
  }
});
