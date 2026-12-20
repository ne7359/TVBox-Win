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
const { AsyncLocalStorage } = require('node:async_hooks');
const zlib = require('node:zlib');
const nodeCrypto = require('node:crypto');
const { webcrypto } = nodeCrypto;
const { pdfh, pdfa, pd } = require('./ext-dom');

const BODY_CAP = 4 * 1024 * 1024; // 4MB body buffer in the shared memory
const META_CAP = 64 * 1024;       // status/headers JSON after the body buffer
const META_OFFSET = 16 + BODY_CAP;
const REQ_WAIT_MS = 20000;

let context = null;
let lastResult = undefined;
let lastError = undefined;
let fetchSeq = 0;
let contextBaseUrl = '';
let localLibs = Object.create(null);

// 部分订阅在请求失败后也返回空数组。按动作记录列表请求结果，不保留地址或响应体。
// 同站点的多个异步调用可以交错执行，不能共享“上次请求错误”。
const listingCalls = new AsyncLocalStorage();
function noteListingResponse(status, content) {
  const call = listingCalls.getStore();
  if (!call || call.success) return;
  if (status === 403) call.error = '站点拒绝了列表请求（HTTP 403）';
  else if (status === 429) call.error = '站点限制了请求频率（HTTP 429）';
  else if (status === 401) call.error = '站点要求登录后才能查看列表（HTTP 401）';
  else if (status >= 500) call.error = '站点服务异常（HTTP ' + status + '）';
  else if (status >= 200 && status < 300) {
    if (/<[a-z][^>]{0,256}\sid\s*=\s*["']slg-title["']/i.test(content)) {
      call.error = '站点返回了访问验证页，未提供影片列表';
    } else {
      call.success = true;
    }
  }
}

const UA_ALIASES = {
  MOBILE_UA: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
  PC_UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  IOS_UA: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
  UC_UA: 'Mozilla/5.0 (Linux; U; Android 10; zh-CN; MI 8 Build/QKQ1.190828.002) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/78.0.3904.108 UCBrowser/13.4.0.1306 Mobile Safari/537.36'
};

const CONTEXT_COMPAT_SRC = String.raw`
(function () {
  function parseMaybeJson(raw) {
    if (typeof raw !== 'string') return raw;
    var text = raw.trim();
    if (!text) return raw;
    if (text.charAt(0) === '{' || text.charAt(0) === '[') {
      try { return JSON.parse(text); } catch (e) {}
    }
    if (text.charAt(0) === '(' && /\)\s*;?$/.test(text)) {
      try { return JSON.parse(text.slice(1).replace(/\)\s*;?$/, '')); } catch (e) {}
    }
    var m = /^[A-Za-z_$][\w$.]*\s*\(([\s\S]*)\)\s*;?$/.exec(text);
    if (m) {
      try { return JSON.parse(m[1]); } catch (e) {}
    }
    return raw;
  }
  async function requestHtml(url, options) {
    try { return await request(url, options || {}); } catch (e) { return ''; }
  }
  async function requestJson(url, options) {
    try { return parseMaybeJson(await request(url, options || {})); } catch (e) { return {}; }
  }
  async function getHtml(config) {
    var cfg = typeof config === 'string' ? { url: config } : Object.assign({}, config || {});
    var raw = await request(cfg.url, cfg);
    return { data: parseMaybeJson(raw), content: raw, status: 200, statusCode: 200, headers: {} };
  }
  async function req_(url, method, headers, data) {
    var raw = await request(url, { method: method || 'GET', headers: headers || {}, data: data });
    return parseMaybeJson(raw);
  }
  async function req_encoding(url, method, headers, encoding, data) {
    return req_(url, method, headers, data);
  }
  async function req_proxy(url, method, headers, data) {
    return req_(url, method, headers, data);
  }
  async function getPublicIp() {
    var data = await requestJson('http://httpbin.org/ip');
    return data && data.origin || '';
  }
  globalThis.__requestLib = {
    requestHtml: requestHtml,
    requestJson: requestJson,
    getPublicIp: getPublicIp,
    getHtml: getHtml,
    req_: req_,
    req_encoding: req_encoding,
    req_proxy: req_proxy
  };

  class BaseSpider {
    constructor() {}
    async fetch(url, options, headers) {
      options = options || {};
      var raw = await request(url, {
        method: options.method || 'GET',
        headers: Object.assign({}, headers || {}, options.headers || {}),
        body: options.body,
        data: options.data,
        timeout: options.timeout
      });
      return {
        data: parseMaybeJson(raw),
        content: raw,
        status: 200,
        statusCode: 200,
        headers: {},
        config: options
      };
    }
  }
  globalThis.BaseSpider = BaseSpider;

  globalThis.misc = {
    formatPlayUrl: function (url) { return url; },
    stripHtmlTag: function (text) { return String(text == null ? '' : text).replace(/<[^>]+>/g, '').trim(); },
    randMAC: function () {
      var out = [];
      for (var i = 0; i < 6; i++) out.push(('0' + Math.floor(Math.random() * 256).toString(16)).slice(-2));
      return out.join(':');
    }
  };
  globalThis.urljoin = function (base, rel) {
    try { return new URL(String(rel || ''), String(base || '')).href; }
    catch (e) { return String(rel || ''); }
  };
  globalThis.__gbkLib = {
    gbkTool: function () {
      var decoder = null;
      try { decoder = new TextDecoder('gbk'); } catch (e) {}
      return {
        decodeBytes: function (bytes) {
          var data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
          if (decoder) return decoder.decode(data);
          var out = '';
          for (var i = 0; i < data.length; i++) out += String.fromCharCode(data[i]);
          return out;
        },
        decode: function (str) {
          try { return decodeURIComponent(String(str || '')); } catch (e) { return String(str || ''); }
        },
        encode: function (str) {
          try { return encodeURIComponent(String(str || '')); } catch (e) { return String(str || ''); }
        }
      };
    }
  };
})();
`;

function sandboxReqRaw(url, opts) {
  if (typeof url === 'object' && url) {
    opts = url;
    url = opts.url || opts.urls || '';
  }
  opts = opts || {};
  url = String(url);
  let method = String(opts.method || 'GET').toUpperCase();
  let headers = {};
  let sourceHeaders = opts.headers;
  if (typeof sourceHeaders === 'string') {
    try { sourceHeaders = JSON.parse(sourceHeaders); } catch { sourceHeaders = {}; }
  }
  if (sourceHeaders && typeof sourceHeaders === 'object') {
    for (const key of Object.keys(sourceHeaders)) headers[key] = sourceHeaders[key];
  }
  const headerKey = (name) => Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  for (const key of Object.keys(headers)) {
    const value = headers[key];
    if (typeof value === 'string' && Object.hasOwn(UA_ALIASES, value)) headers[key] = UA_ALIASES[value];
  }
  if (!/^https?:\/\//i.test(url) && contextBaseUrl) {
    // drpy sources call req() with paths relative to the current page
    try { url = new URL(url, contextBaseUrl).href; } catch (e) { /* keep as-is */ }
  }
  if (opts.params && typeof opts.params === 'object') {
    try {
      const target = new URL(url);
      for (const [key, value] of Object.entries(opts.params)) {
        if (value == null) continue;
        if (Array.isArray(value)) for (const item of value) target.searchParams.append(key, String(item));
        else target.searchParams.set(key, String(value));
      }
      url = target.href;
    } catch {}
  }
  let body = opts.body;
  if (body == null && opts.data != null) body = opts.data;
  if (body == null && opts.form != null) body = opts.form;
  const typeKey = headerKey('Content-Type');
  const contentType = typeKey ? String(headers[typeKey] || '') : '';
  const formMode = opts.form != null || /application\/x-www-form-urlencoded/i.test(contentType);
  if (body != null && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    if (formMode) {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(body)) {
        if (value == null) continue;
        if (Array.isArray(value)) for (const item of value) form.append(key, String(item));
        else form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
      body = form.toString();
      if (!typeKey) headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
    } else {
      body = JSON.stringify(body);
      if (!typeKey) headers['Content-Type'] = 'application/json; charset=UTF-8';
    }
  } else if (typeof body === 'string' && body && !['GET', 'HEAD'].includes(method) && !typeKey) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
  }
  if (['GET', 'HEAD'].includes(method)) body = null;
  const id = ++fetchSeq;
  const sab = new SharedArrayBuffer(16 + BODY_CAP + META_CAP);
  const i32 = new Int32Array(sab);
  i32[0] = 0;
  parentPort.postMessage({
    type: 'fetch',
    id,
    url: String(url),
    opts: {
      method,
      headers,
      body: body == null ? null : String(body),
      timeout: opts.timeout || null,
      base64: opts.buffer === 2 || opts.toBase64 === true
    },
    sab
  });
  const status = Atomics.wait(i32, 0, 0, REQ_WAIT_MS);
  if (status === 'timed-out') {
    const call = listingCalls.getStore();
    if (call) call.error = '站点列表请求超时';
    throw new Error('req timeout: ' + url);
  }
  const flag = Atomics.load(i32, 0);
  const len = Atomics.load(i32, 1);
  if (flag === 2) {
    const bytes = new Uint8Array(sab, 16, len);
    const message = Buffer.from(bytes).toString('utf8');
    const call = listingCalls.getStore();
    if (call) call.error = /ECONNRESET|socket hang up/i.test(message)
      ? '站点连接中断（ECONNRESET）' : '未能从站点获取影片列表';
    throw new Error('req failed: ' + message);
  }
  const bytes = new Uint8Array(sab, 16, len);
  let meta = null;
  const metaLen = Math.min(Atomics.load(i32, 2), META_CAP);
  if (metaLen > 0) {
    try {
      meta = JSON.parse(Buffer.from(new Uint8Array(sab, META_OFFSET, metaLen)).toString('utf8'));
    } catch {}
  }
  const content = Buffer.from(bytes).toString('utf8');
  const statusCode = (meta && meta.statusCode) || 200;
  if (!opts.toBase64 && opts.buffer !== 2 && method !== 'HEAD') noteListingResponse(statusCode, content);
  return {
    content,
    statusCode,
    headers: (meta && meta.headers && typeof meta.headers === 'object') ? meta.headers : {}
  };
}

function sandboxReq(url, opts) {
  return sandboxReqRaw(url, opts).content;
}

function sandboxReqObject(url, opts) {
  const res = sandboxReqRaw(url, opts);
  return { content: res.content, headers: res.headers, statusCode: res.statusCode, status: res.statusCode };
}

async function sandboxFetchApi(url, opts) {
  const res = await sandboxReqRaw(url, opts || {});
  const content = res.content;
  const headers = res.headers || {};
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusCode: res.statusCode,
    headers: {
      get: (name) => {
        const wanted = String(name || '').toLowerCase();
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() !== wanted) continue;
          const value = headers[key];
          return Array.isArray(value) ? value.join(', ') : String(value == null ? '' : value);
        }
        return null;
      }
    },
    text: async () => content,
    json: async () => JSON.parse(content),
    arrayBuffer: async () => Uint8Array.from(Buffer.from(content, 'utf8')).buffer
  };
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
    req: sandboxReqObject,
    fetch: sandboxReq, // some sources use fetch(url) expecting text back
    _fetch: sandboxFetchApi,
    request: sandboxReq, // drpy js: snippets call request(input)
    post: (url, options = {}) => sandboxReq(url, { ...options, method: options.method || 'POST' }),
    put: (url, options = {}) => sandboxReq(url, { ...options, method: options.method || 'PUT' }),
    URL,
    URLSearchParams,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    crypto: webcrypto,
    md5: (value) => nodeCrypto.createHash('md5').update(String(value == null ? '' : value)).digest('hex'),
    md5X: (value) => nodeCrypto.createHash('md5').update(String(value == null ? '' : value)).digest('hex'),
    sha1: (value) => nodeCrypto.createHash('sha1').update(String(value == null ? '' : value)).digest('hex'),
    sha256: (value) => nodeCrypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex'),
    gzip: (value) => zlib.gzipSync(Buffer.from(String(value == null ? '' : value), 'utf8')).toString('base64'),
    ungzip: (value) => zlib.gunzipSync(Buffer.from(String(value == null ? '' : value), 'base64')).toString('utf8'),
    forge: {
      util: {
        decode64: (value) => Buffer.from(String(value == null ? '' : value), 'base64').toString('latin1'),
        encode64: (value) => Buffer.from(String(value == null ? '' : value), 'latin1').toString('base64')
      },
      pki: {
        privateKeyFromPem: (pem) => ({
          decrypt: (encoded) => {
            try {
              const encrypted = Buffer.from(String(encoded == null ? '' : encoded), 'latin1');
              return nodeCrypto.privateDecrypt({
                key: String(pem || ''),
                padding: nodeCrypto.constants.RSA_PKCS1_PADDING
              }, encrypted).toString('utf8');
            } catch {
              return '';
            }
          }
        })
      }
    },
    axios: {
      request: async (config) => {
        const cfg = config && typeof config === 'object' ? config : { url: config };
        const res = await sandboxReqRaw(cfg.url, cfg);
        const raw = res.content;
        let data = raw;
        try { data = JSON.parse(raw); } catch {}
        const response = {
          data,
          content: raw,
          status: res.statusCode,
          statusCode: res.statusCode,
          headers: res.headers || {}
        };
        if (res.statusCode >= 400) {
          const error = new Error('Request failed with status code ' + res.statusCode);
          error.isAxiosError = true;
          error.response = response;
          error.config = cfg;
          throw error;
        }
        return response;
      }
    },
    pdfh,
    pdfa,
    // drpy2 的 jsp 工具命名空间（部分语料脚本直接调用 jsp.pdfh/jsp.pd）
    jsp: {
      pdfh,
      pdfa,
      pd: (html, rule, base) => pd(html, rule, base || contextBaseUrl)
    },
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
  sandbox.IOS_UA = UA_ALIASES.IOS_UA;
  sandbox.UC_UA = UA_ALIASES.UC_UA;
  const panStub = (asMap) => ({
    getShareData: () => asMap ? {} : null,
    getFilesByShareUrl: () => asMap ? {} : [],
    getDownload: () => [],
    initQuark: async () => {},
    init: async () => {}
  });
  sandbox.Quark = panStub(false);
  sandbox.UC = panStub(false);
  sandbox.Ali = panStub(false);
  sandbox.Xun = panStub(false);
  sandbox.Cloud = panStub(true);
  sandbox.Yun = panStub(true);
  sandbox.Pan = panStub(true);
  sandbox.Baidu = panStub(true);
  sandbox.Baidu2 = panStub(true);
  sandbox.log = sandbox.print;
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
  sandbox.$.exports = {};
  sandbox.$.require = (name) => {
    const key = String(name || '');
    const normalized = key.replace(/^\.\//, '');
    if (normalized === '_lib.request.js') {
      if (!sandbox.__requestLib) throw new Error('请求辅助模块尚未初始化');
      return sandbox.__requestLib;
    }
    if (Object.hasOwn(localLibs, key)) return localLibs[key];
    if (Object.hasOwn(localLibs, './' + normalized)) return localLibs['./' + normalized];
    if (Object.hasOwn(localLibs, normalized)) return localLibs[normalized];
    throw new Error('本地依赖模块未内置: ' + key);
  };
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
  const context = vm.createContext(sandbox);
  vm.runInContext(CONTEXT_COMPAT_SRC, context, { timeout: 10000 });
  return context;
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
    const response = req(url, { ...options, headers });
    return response && response.content != null ? String(response.content) : String(response == null ? '' : response);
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
        } catch { /* 保留分类，首页将直接进入首分类 */ }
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
  function rulePd(html, rule, base) {
    return pd(html, rule, base || CUR || R.host || '');
  }
  var JSP = { pdfh: pdfh, pdfa: pdfa, pd: rulePd };
  globalThis.jsp = JSP;
  var PAGE_HTML = '';
  function fetchUrl(u, extraHeaders) {
    CUR = abs(u);
    var h = {};
    if (R.headers && typeof R.headers === 'object') { for (var k in R.headers) h[k] = fixUA(R.headers[k]); }
    if (extraHeaders) { for (var k2 in extraHeaders) h[k2] = fixUA(extraHeaders[k2]); }
    PAGE_HTML = request(CUR, { headers: h });
    globalThis.__PAGE_HTML = PAGE_HTML;
    return PAGE_HTML;
  }

  function valueAt(obj, path) {
    var cur = obj;
    var segs = String(path || '').trim().split('.');
    for (var i = 0; i < segs.length; i++) {
      if (cur == null) return undefined;
      cur = cur[segs[i]];
    }
    return cur;
  }

  function templateValue(token, data) {
    var s = String(token || '').trim();
    if (s.length >= 2 && (s.charAt(0) === '"' || s.charAt(0) === "'") && s.charAt(s.length - 1) === s.charAt(0)) {
      return s.slice(1, -1);
    }
    if (/^-?\\d+(?:\\.\\d+)?$/.test(s)) return s;
    return valueAt(data, s);
  }

  // drpy rules use a narrow Jinja subset: {{fl.key}} and {{fl.key or "default"}}.
  function renderTemplate(s, data) {
    return String(s == null ? '' : s).replace(/\\{\\{([\\s\\S]*?)\\}\\}/g, function (m, expr) {
      var parts = String(expr || '').trim().split(/\\s+or\\s+/);
      var val;
      for (var i = 0; i < parts.length; i++) {
        val = templateValue(parts[i], data);
        if (val) break;
      }
      if (val == null) return '';
      if (typeof val === 'object') {
        try { return JSON.stringify(val); } catch (e) { return String(val); }
      }
      return String(val);
    });
  }

  // drpy2 路径模板：A[B] 表示第 1 页用 B（通常不带页码），后续页用 A。
  function pickPageTemplate(s, page) {
    var raw = String(s == null ? '' : s);
    var m = /\\[([^\\[\\]]*)\\]/.exec(raw);
    if (!m) return raw;
    var pg = Number(page);
    if (!Number.isFinite(pg) || pg <= 1) return m[1] + raw.slice(m.index + m[0].length);
    return raw.slice(0, m.index) + raw.slice(m.index + m[0].length);
  }

  function tpl(s, map) {
    map = map || {};
    s = pickPageTemplate(s, map.fypage);
    var out = renderTemplate(s, {
      fl: map.fl || {},
      rule: R,
      host: R.host || '',
      fyclass: map.fyclass,
      fypage: map.fypage
    });
    out = out.replace(/\\{(\\w+)\\}/g, function (m, k) {
      return (k in map) ? encodeURIComponent(map[k]) : m;
    });
    // Bare drpy placeholders are substituted verbatim, matching drpy2. Values
    // such as filter defaults can contain path fragments ("/by/time").
    // filter_url 的渲染结果里还带有裸 fypage/fyclass 占位符，必须先展开
    // fyfilter，再跑第二轮展开其内部占位符；同时不能用单词边界，drpy
    // 模板常把占位符直接相连（如 fyclassfyfilter）。
    var longs = ['fyfilter', 'fypage', 'fyclass', 'fyid'];
    for (var pass = 0; pass < 2; pass++) {
      for (var li = 0; li < longs.length; li++) {
        var t = longs[li];
        if (map[t] !== undefined && map[t] !== null) {
          out = out.replace(new RegExp(t, 'g'), String(map[t]));
        }
      }
    }
    return out;
  }

  // Rule methods are called with a per-request context as \`this\`, while
  // missing properties fall through to the rule object and writes update both.
  // This is the drpy2 contract used by sources such as 荐片 (this.预处理()).
  function ruleContext(injectVars) {
    var target = injectVars || {};
    return new Proxy(target, {
      get: function (t, key) {
        if (key in t) return t[key];
        return R[key];
      },
      set: function (t, key, value) {
        R[key] = value;
        t[key] = value;
        return true;
      }
    });
  }

  function invokeRule(fn, ctx, args) {
    return Promise.resolve(fn.apply(ruleContext(ctx || {}), args || []));
  }

  var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  // String snippets ("js:...") receive context variables as both locals and this.
  function runJs(code, ctx) {
    if (typeof code === 'function') return invokeRule(code, ctx, []);
    var names = [], vals = [], ctxObj = {};
    for (var k in (ctx || {})) { names.push(k); vals.push(ctx[k]); ctxObj[k] = ctx[k]; }
    var body = String(code).replace(/^js:/, '');
    return (new AsyncFunction(names.join(','), body)).apply(ruleContext(ctxObj), vals);
  }

    // json: rule — "json:path.to.array;nameField;picField;remarkField;idField"
  function parseJsonList(text, jrule) {
    var out = [];
    var obj;
    var source = String(text == null ? '' : text).trim();
    try { obj = JSON.parse(source); } catch (e) {}
    if (obj === undefined && source.charAt(0) === '(' && /\\)\\s*;?$/.test(source)) {
      try { obj = JSON.parse(source.slice(1).replace(/\\)\\s*;?$/, '')); } catch (e0) {}
    }
    if (obj === undefined) {
      var wrapped = source
        .replace(/^[A-Za-z_$][\\w$.]*\\s*\\(/, '')
        .replace(/\\)\\s*;?$/, '');
      if (wrapped !== source) {
        try { obj = JSON.parse(wrapped); } catch (e2) {}
      }
    }
    if (obj === undefined) return out;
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
  // 一级/搜索 list rule: "listSel;nameSel;picSel;remarkSel;urlSel", "js:..." or "json:..."

  async function parseList(html, lr, pageUrl, extraCtx, args) {
    if (!lr) return [];
    CUR = pageUrl || CUR;
    var ctx = { input: CUR, MY_URL: CUR, HOST: String(R.host || ''), req: req, request: request, pdfh: pdfh, pdfa: pdfa, pd: rulePd, log: print, ENV: ENV, getItem: getItem, setItem: setItem };
    globalThis.input = CUR;
    globalThis.MY_URL = CUR;
    globalThis.HOST = String(R.host || '');
    if (extraCtx) {
      for (var ek in extraCtx) {
        if (extraCtx[ek] !== undefined) {
          ctx[ek] = extraCtx[ek];
          globalThis[ek] = extraCtx[ek];
        }
      }
    }
    var isFn = (typeof lr === 'function');
    if (isFn || String(lr).indexOf('js:') === 0) {
      var rj;
      if (isFn) {
        rj = await invokeRule(lr, ctx, args || []);
      } else {
        rj = await runJs(lr, ctx);
      }
      if (Array.isArray(rj)) return normalizeList(rj);
      if (rj && Array.isArray(rj.list)) return normalizeList(rj.list);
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
      var url = pd(it, p[4] || '', CUR) || pdfh(it, p[4] || '');
      var name = pdfh(it, p[1] || '') || ('#' + (i + 1));
      var v = {
        vod_id: url || name,
        vod_name: name,
        vod_pic: pd(it, p[2] || '', CUR),
        vod_remarks: p[3] ? pdfh(it, p[3]) : ''
      };
      if (url || name) out.push(v);
    }
    return out;
  }

  function pickHtml(html, rule, asUrl) {
    var parts = String(rule || '').split(';');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i].trim();
      if (!part) continue;
      var value = asUrl ? pd(html, part, CUR) : pdfh(html, part);
      if (value) return value;
    }
    return '';
  }

    async function classes(filter) {
    if (R.class_name && R.class_url != null) {
      var ns = String(R.class_name).split('&'), ids = String(R.class_url).split('&');
      var cs = [];
      for (var i = 0; i < ns.length; i++) {
        if (ns[i] && ids[i] != null) cs.push({ type_id: ids[i], type_name: ns[i] });
      }
      return { class: cs, filters: R.filter && typeof R.filter === 'object' ? R.filter : null };
    }
    if (R.class_parse) {
      var parseUrl = abs(R.homeUrl || R.host || '');
      var ctx = {
        input: parseUrl,
        MY_URL: parseUrl,
        HOST: String(R.host || ''),
        req: req,
        request: request,
        pdfh: pdfh,
        pdfa: pdfa,
        pd: rulePd,
        log: print,
        ENV: ENV,
        getItem: getItem,
        setItem: setItem
      };
      var r;
      if (typeof R.class_parse === 'function') {
        r = await invokeRule(R.class_parse, ctx, [filter]);
      } else if (String(R.class_parse).indexOf('js:') === 0) {
        r = await runJs(R.class_parse, ctx);
      }
      if (r === undefined && globalThis.__lastResultGet) r = globalThis.__lastResultGet();
      if (Array.isArray(r)) return { class: r };
      if (r && typeof r === 'object') {
        return {
          class: Array.isArray(r.class) ? r.class : (Array.isArray(r.classes) ? r.classes : []),
          filters: r.filters || null
        };
      }
      if (typeof R.class_parse !== 'string' || String(R.class_parse).indexOf('js:') === 0) return { class: [] };
      var html = fetchUrl(R.homeUrl || R.host);
      var parts = String(R.class_parse).split(';');
      var els = pdfa(html, parts[0]);
      var cs2 = [];
      for (var j = 0; j < els.length; j++) {
        var name = pdfh(els[j], parts[1] || 'Text');
        var id = pd(els[j], parts[2] || 'a&&href', CUR) || pdfh(els[j], parts[2] || '');
        if (parts[3]) {
          id = '';
          try {
            var rawHref = pd(els[j], parts[2] || 'a&&href', CUR) || pdfh(els[j], parts[2] || '');
            var mm = new RegExp(parts[3]).exec(rawHref);
            if (mm && mm[1] != null) id = mm[1];
          } catch (e) {}
        }
        cs2.push({ type_id: id, type_name: name });
      }
      return { class: cs2.filter(function (c) { return c.type_id && c.type_name; }) };
    }
    return { class: [] };
  }
  // resolve fyfilter (category filter) into the url template map
  function filterMap(tid, extend) {
    var map = { fyfilter: '', vals: {} };
    var vals = map.vals;
    if (R.filter_def && R.filter_def[tid]) { for (var k in R.filter_def[tid]) vals[k] = R.filter_def[tid][k]; }
    if (extend && typeof extend === 'object') { for (var k2 in extend) vals[k2] = extend[k2]; }
    if (R.filter_url) {
      var fu = renderTemplate(R.filter_url, {
        fl: vals,
        rule: R,
        host: R.host || '',
        fyclass: tid
      });
      map.fyfilter = fu;
    }
    return map;
  }

  globalThis.init = async function (cfg) {
    try {
      var pre = R['预处理'];
      var ctx = {
        rule: R,
        input: abs(R.homeUrl || R.host || ''),
        MY_URL: abs(R.homeUrl || R.host || ''),
        HOST: String(R.host || ''),
        req: req,
        request: request,
        pdfh: pdfh,
        pdfa: pdfa,
        pd: rulePd,
        log: print,
        ENV: ENV,
        getItem: getItem,
        setItem: setItem
      };
      if (typeof pre === 'function') {
        await invokeRule(pre, ctx, [cfg || {}]);
      } else if (pre) {
        await runJs(pre, ctx);
      }
    } catch (e) {}
    return 'ok';
  };

  globalThis.home = async function (filter) {
    var classInfo = { class: [] };
    try { classInfo = await classes(filter); } catch (e) {}
    var cs = Array.isArray(classInfo) ? classInfo : (classInfo.class || []);
    var list = [];
    try {
      var lr = R['推荐'];
      if (!lr || lr === '*') lr = R['首页'] || R['一级'] || '';
      if (R.homeUrl || typeof lr === 'function' || (typeof lr === 'string' && lr.indexOf('js:') === 0)) {
        var needsFetch = !(typeof lr === 'function') && !(typeof lr === 'string' && lr.indexOf('js:') === 0);
        var html = '';
        if (needsFetch) html = fetchUrl(R.homeUrl || R.host || '');
        else CUR = abs(R.homeUrl || R.host || '');
        if (lr) list = (await parseList(html, lr, CUR, {}, [])).slice(0, 60);
      }
    } catch (e) {}
    var out = { class: cs, list: list };
    var filters = classInfo && classInfo.filters || (R.filter && typeof R.filter === 'object' ? R.filter : null);
    if (filters && Object.keys(filters).length) out.filters = filters;
    return JSON.stringify(out);
  };

  
  globalThis.category = async function (tid, pg, filter, extend) {
    var fm = filterMap(tid, extend);
    var u = tpl(R.url, { fl: fm.vals, fyclass: tid, pg: pg || 1, fypage: pg || 1, fyfilter: fm.fyfilter });
    var lr = R['一级'] || '';
    var needsFetch = !(typeof lr === 'function') && !(typeof lr === 'string' && lr.indexOf('js:') === 0);
    var html = '';
    if (needsFetch) html = fetchUrl(u);
    else CUR = abs(u);
    var list = await parseList(
      html,
      lr,
      CUR,
      { MY_CATE: tid, MY_PAGE: pg || 1, MY_FL: extend || {} },
      [tid, pg || 1, filter, extend || {}]
    );
    return JSON.stringify({ list: list });
  };

  
  globalThis.detail = async function (id) {
    var rawId = String(id == null ? '' : id);
    var vid = rawId;
    var orId = rawId;
    var fyclass = '';
    if (vid.indexOf('$') >= 0) {
      var idParts = vid.split('$');
      fyclass = idParts[0];
      vid = idParts.slice(1).join('$');
    }
    var detailPart = vid.split('@@')[0];
    var u;
    if (R.detailUrl) {
      var detailTpl = String(R.detailUrl)
        .replace(/fyid/g, detailPart)
        .replace(/fyclass/g, fyclass);
      u = abs(detailTpl);
    } else if (/^https?:\\/\\//i.test(detailPart)) {
      u = detailPart;
    } else if (detailPart.indexOf('/') >= 0) {
      u = abs(detailPart);
    } else {
      u = abs(detailPart);
    }
    CUR = u;
    globalThis.input = u;
    globalThis.MY_URL = u;
    globalThis.HOST = String(R.host || '');
    globalThis.ORI_ID = orId;
    var two = R['二级'];
    var vod = { vod_id: id, vod_name: '', vod_pic: '', vod_content: '', vod_play_from: '播放', vod_play_url: '' };
    var twoCtx = {
      input: u,
      html: '',
      MY_URL: u,
      vid: vid,
      orId: orId,
      fyclass: fyclass,
      detailUrl: detailPart,
      HOST: String(R.host || ''),
      MY_FL: {},
      req: req,
      request: request,
      pdfh: pdfh,
      pdfa: pdfa,
      pd: rulePd,
      jsp: JSP,
      log: print,
      ENV: ENV,
      getItem: getItem,
      setItem: setItem
    };
    if (typeof two === 'function') {
      var rf = await invokeRule(two, twoCtx, [[rawId]]);
      var obj = (rf && typeof rf === 'object') ? rf : null;
      if (!obj && globalThis.__lastResultGet) { var lrd = globalThis.__lastResultGet(); if (lrd && typeof lrd === 'object') obj = lrd; }
      if (obj && obj.list && obj.list[0]) return JSON.stringify({ list: [obj.list[0]] });
      if (obj && typeof obj === 'object' && Object.keys(obj).length) return JSON.stringify({ list: [obj] });
      return JSON.stringify({ list: [] });
    }
    if (two && typeof two === 'object') {
      try {
        var hdrs2 = {};
        if (R.headers && typeof R.headers === 'object') { for (var hk2 in R.headers) hdrs2[hk2] = fixUA(R.headers[hk2]); }
        var html2 = request(u, { headers: hdrs2 });
        PAGE_HTML = html2;
        globalThis.__PAGE_HTML = html2;
        twoCtx.html = html2;
        vod.vod_name = pickHtml(html2, two.title, false) || (CUR.split('/').pop() || '');
        vod.vod_pic = pickHtml(html2, two.img, true);
        vod.vod_content = pickHtml(html2, two.content, false) || pickHtml(html2, two.desc, false);
        var tabs = [];
        if (typeof two.tabs === 'function') {
          var tabResult = await invokeRule(two.tabs, twoCtx, []);
          tabs = Array.isArray(tabResult) ? tabResult : (Array.isArray(globalThis.TABS) ? globalThis.TABS : []);
        } else if (typeof two.tabs === 'string' && two.tabs.indexOf('js:') === 0) {
          globalThis.TABS = [];
          await runJs(two.tabs, twoCtx);
          tabs = Array.isArray(globalThis.TABS) ? globalThis.TABS : [];
        } else if (two.tabs) {
          tabs = pdfa(html2, two.tabs).map(function (h) { return pdfh(h, '*&&Text'); }).filter(Boolean);
        }
        if (two.lists && (typeof two.lists === 'function' || (typeof two.lists === 'string' && two.lists.indexOf('js:') === 0))) {
          globalThis.LISTS = [];
          var listResult = typeof two.lists === 'function'
            ? await invokeRule(two.lists, twoCtx, [])
            : await runJs(two.lists, twoCtx);
          var dynamicLines = Array.isArray(listResult) ? listResult : (Array.isArray(globalThis.LISTS) ? globalThis.LISTS : []);
          dynamicLines = dynamicLines.map(function (group) {
            return Array.isArray(group) ? group.join('#') : String(group || '');
          }).filter(Boolean);
          if (dynamicLines.length) {
            if (!tabs.length) tabs = dynamicLines.map(function (_, idx) { return '线路' + (idx + 1); });
            vod.vod_play_from = tabs.slice(0, dynamicLines.length).join('$$$');
            vod.vod_play_url = dynamicLines.join('$$$');
          }
          return JSON.stringify({ list: [vod] });
        }
        var listRule = String(two.lists || '');
        if (listRule) {
          if (!tabs.length) tabs = ['播放'];
          var froms = [], lines = [];
          for (var t = 0; t < tabs.length; t++) {
            var eps = [];
            var rows = [];
            var eqAt = listRule.indexOf(':eq(#id)');
            if (eqAt >= 0) {
              var containers = pdfa(html2, listRule.slice(0, eqAt).trim());
              var tailRule = listRule.slice(eqAt + 8).trim();
              rows = containers[t] && tailRule ? pdfa(containers[t], tailRule) : [];
            } else {
              rows = pdfa(html2, listRule);
            }
            for (var e = 0; e < rows.length; e++) {
              var href = pd(rows[e], 'a&&href', CUR) || pdfh(rows[e], 'a&&href');
              var epName = pdfh(rows[e], 'a&&Text') || pdfh(rows[e], '*&&Text') || ('第' + (e + 1) + '集');
              if (href) eps.push(epName + '$' + href);
            }
            if (eps.length) {
              froms.push(tabs[t]);
              lines.push(eps.join('#'));
            }
          }
          if (lines.length) {
            vod.vod_play_from = froms.join('$$$');
            vod.vod_play_url = lines.join('$$$');
          }
        }
        return JSON.stringify({ list: [vod] });
      } catch (e) {
        return JSON.stringify({ list: [vod] });
      }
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
      if (obj2 && typeof obj2 === 'object' && Object.keys(obj2).length) return JSON.stringify({ list: [obj2] });
      return JSON.stringify({ list: [] });
    }
    if (needsHtml) {
      var hdrs = {};
      if (R.headers && typeof R.headers === 'object') { for (var hk in R.headers) hdrs[hk] = fixUA(R.headers[hk]); }
      html = request(u, { headers: hdrs });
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
        var tabs = pdfa(html, p[3]).map(function (h) { return pdfh(h, '*&&Text'); }).filter(Boolean);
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
    var rawId = String(id == null ? '' : id);
    var resolved = null;
    if (R.lazy) {
      globalThis.input = rawId;
      globalThis.MY_URL = rawId;
      var playCtx = {
        input: rawId,
        flag: flag,
        flags: flags || '',
        MY_FLAG: flag,
        MY_FL: {},
        MY_URL: rawId,
        HOST: String(R.host || ''),
        req: req,
        request: request,
        pdfh: pdfh,
        pdfa: pdfa,
        pd: rulePd,
        log: print,
        ENV: ENV,
        getItem: getItem,
        setItem: setItem
      };
      if (typeof R.lazy === 'function') {
        try {
          resolved = await invokeRule(R.lazy, playCtx, [flag, rawId, flags || '']);
        } catch (le) { resolved = ''; }
      } else if (String(R.lazy).indexOf('js:') === 0) {
        try {
          resolved = await runJs(R.lazy, playCtx);
        } catch (le2) {
          // upstream lazy snippets are sometimes broken; fall back to the raw address
          resolved = '';
        }
      } else {
        resolved = R.lazy;
      }
      if ((resolved == null || resolved === '') && globalThis.__lastResultGet) {
        var lrv = globalThis.__lastResultGet();
        if (lrv !== undefined) resolved = lrv;
      }
    }
    var rfPlay = (resolved && typeof resolved === 'object') ? resolved : null;
    var u = (typeof resolved === 'string' && resolved) || (rfPlay && rfPlay.url) || rawId;
    u = String(u);
    if (u.indexOf('//') === 0) {
      u = 'http:' + u;
    } else if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) {
      u = abs(u);
    }
    var out = { url: u, header: headers };
    if (rfPlay) {
      if (rfPlay.header != null) {
        if (typeof rfPlay.header === 'string') {
          try { out.header = JSON.parse(rfPlay.header); } catch (e) {}
        } else if (typeof rfPlay.header === 'object') {
          out.header = rfPlay.header;
        }
      } else if (rfPlay.headers && typeof rfPlay.headers === 'object') {
        out.header = rfPlay.headers;
      }
      var keepFields = ['parse', 'jx', 'flag', 'js', 'sub', 'msg', 'message', 'error', 'needParse', 'parse_extra'];
      for (var fi = 0; fi < keepFields.length; fi++) {
        if (rfPlay[keepFields[fi]] !== undefined) out[keepFields[fi]] = rfPlay[keepFields[fi]];
      }
    }
    return JSON.stringify(out);
  };

  
  globalThis.search = async function (wd, quick, pg) {
    if (!R.searchUrl) return JSON.stringify({ list: [] });
    var u = String(R.searchUrl);
    if (u.indexOf('**') >= 0) u = u.split('**').join(encodeURIComponent(wd || ''));
    u = tpl(u, { wd: wd || '', pg: pg || 1, fypage: pg || 1 });
    var lr = R['搜索'];
    if (!lr || lr === '*') lr = R['一级'] || '';
    var needsFetch = !(typeof lr === 'function') && !(typeof lr === 'string' && lr.indexOf('js:') === 0);
    var html = '';
    if (needsFetch) html = fetchUrl(u);
    else CUR = abs(u);
    var list = await parseList(
      html,
      lr,
      CUR,
      { MY_PAGE: pg || 1, pg: pg || 1, wd: wd || '', KEY: wd || '' },
      [wd || '', quick, pg || 1]
    );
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

// drpy [密] 源解码：与 drpy 官方 getOriginalJs 相同的尝试顺序
// gzip+base64 -> 纯 base64 -> AES-CBC -> RSA 分块。密钥均为 drpy 生态
// 公开内置的混淆密钥（防随手翻看，非真保密），与官方引擎保持一致。
const DRPY_RSA_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCqin/jUpqM6+fg
YP/oMqj9zcdHMM0mEZXLeTyixIJWP53lzJV2N2E3OP6BBpUmq2O1a9aLnTIbADBa
TulTNiOnVGoNG58umBnupnbmmF8iARbDp2mTzdMMeEgLdrfXS6Y3VvazKYALP8Eh
EQykQVarexR78vRq7ltY3quXx7cgI0ROfZz5Sw3UOLQJ+VoWmwIxu9AMEZLVzFDQ
N93hzuzs3tNyHK6xspBGB7zGbwCg+TKi0JeqPDrXxYUpAz1cQ/MO+Da0WgvkXnvr
ry8NQROHejdLVOAslgr6vYthH9bKbsGyNY3H+P12kcxo9RAcVveONnZbcMyxjtF5
dWblaernAgMBAAECggEAGdEHlSEPFmAr5PKqKrtoi6tYDHXdyHKHC5tZy4YV+Pp+
a6gxxAiUJejx1hRqBcWSPYeKne35BM9dgn5JofgjI5SKzVsuGL6bxl3ayAOu+xXR
HWM9f0t8NHoM5fdd0zC3g88dX3fb01geY2QSVtcxSJpEOpNH3twgZe6naT2pgiq1
S4okpkpldJPo5GYWGKMCHSLnKGyhwS76gF8bTPLoay9Jxk70uv6BDUMlA4ICENjm
sYtd3oirWwLwYMEJbSFMlyJvB7hjOjR/4RpT4FPnlSsIpuRtkCYXD4jdhxGlvpXR
Ew97UF2wwnEUnfgiZJ2FT/MWmvGGoaV/CfboLsLZuQKBgQDTNZdJrs8dbijynHZu
uRwvXvwC03GDpEJO6c1tbZ1s9wjRyOZjBbQFRjDgFeWs9/T1aNBLUrgsQL9c9nzg
UziXjr1Nmu52I0Mwxi13Km/q3mT+aQfdgNdu6ojsI5apQQHnN/9yMhF6sNHg63YO
pH+b+1bGRCtr1XubuLlumKKscwKBgQDOtQ2lQjMtwsqJmyiyRLiUOChtvQ5XI7B2
mhKCGi8kZ+WEAbNQcmThPesVzW+puER6D4Ar4hgsh9gCeuTaOzbRfZ+RLn3Aksu2
WJEzfs6UrGvm6DU1INn0z/tPYRAwPX7sxoZZGxqML/z+/yQdf2DREoPdClcDa2Lm
f1KpHdB+vQKBgBXFCVHz7a8n4pqXG/HvrIMJdEpKRwH9lUQS/zSPPtGzaLpOzchZ
FyQQBwuh1imM6Te+VPHeldMh3VeUpGxux39/m+160adlnRBS7O7CdgSsZZZ/dusS
06HAFNraFDZf1/VgJTk9BeYygX+AZYu+0tReBKSs9BjKSVJUqPBIVUQXAoGBAJcZ
7J6oVMcXxHxwqoAeEhtvLcaCU9BJK36XQ/5M67ceJ72mjJC6/plUbNukMAMNyyi6
2gO6I9exearecRpB/OGIhjNXm99Ar59dAM9228X8gGfryLFMkWcO/fNZzb6lxXmJ
6b2LPY3KqpMwqRLTAU/zy+ax30eFoWdDHYa4X6e1AoGAfa8asVGOJ8GL9dlWufEe
FkDEDKO9ww5GdnpN+wqLwePWqeJhWCHad7bge6SnlylJp5aZXl1+YaBTtOskC4Wh
q9TP2J+dNIgxsaF5EFZQJr8Xv+lY9lu0CruYOh9nTNF9x3nubxJgaSid/7yRPfAG
nsJRiknB5bsrCvgsFQFjJVs=\n-----END PRIVATE KEY-----`;
function decodeEncodedSource(code) {
  const base64 = /^[A-Za-z0-9+/=\s]{200,}$/;
  const looksLikeRule = (t) => /var rule|const rule|function|class |async/.test(t);
  const tryDecode = (text) => {
    let raw;
    try { raw = Buffer.from(text.trim(), 'base64'); } catch { return null; }
    if (!raw.length) return null;
    // 1) gzip + base64（正文以 H4sI 开头）
    if (raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        const out = zlib.gunzipSync(raw).toString('utf8');
        if (looksLikeRule(out)) return out;
      } catch {}
    }
    // 2) 纯 base64
    const plain = raw.toString('utf8');
    if (looksLikeRule(plain)) return plain;
    // 3) AES-128-CBC（drpy 内置 key/iv）
    if (raw.length % 16 === 0) {
      try {
        const decipher = nodeCrypto.createDecipheriv(
          'aes-128-cbc',
          Buffer.from('686A64686E780A0A0A0A0A0A0A0A0A0A', 'hex'),
          Buffer.from('647A797964730A0A0A0A0A0A0A0A0A0A', 'hex'));
        const out = Buffer.concat([decipher.update(raw), decipher.final()]).toString('utf8');
        if (looksLikeRule(out)) return out;
      } catch {}
    }
    // 4) RSA-2048 分块（每块 256 字节，PKCS#1 v1.5）
    if (raw.length % 256 === 0) {
      try {
        const parts = [];
        for (let i = 0; i < raw.length; i += 256) {
          parts.push(nodeCrypto.privateDecrypt(
            { key: DRPY_RSA_PRIVATE_KEY, padding: nodeCrypto.constants.RSA_PKCS1_PADDING },
            raw.subarray(i, i + 256)));
        }
        const out = Buffer.concat(parts).toString('utf8');
        if (looksLikeRule(out)) return out;
      } catch {}
    }
    return null;
  };
  const trimmed = code.trim();
  // 明文规则直接放行，避免误伤
  if (/var rule|const rule/.test(trimmed.slice(0, 8192)) && !base64.test(trimmed)) return code;
  if (base64.test(trimmed) && trimmed.length > 400) {
    const decoded = tryDecode(trimmed);
    if (decoded) return decoded;
  }
  // 部分语料保留了注释头，正文整段为密文；去掉纯注释前缀后再识别。
  const withoutComments = trimmed.replace(/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\r\n]*(?:\r?\n|$)))+/, '').trim();
  if (withoutComments && withoutComments !== trimmed && base64.test(withoutComments) && withoutComments.length > 400) {
    const decoded = tryDecode(withoutComments);
    if (decoded) return decoded;
  }
  return code;
}

function tryInstallDefaultExport() {
  try {
    return vm.runInContext(`(function () {
      var m = globalThis.__defaultExport;
      if (!m || (typeof m !== 'object' && typeof m !== 'function')) return false;
      var any = false;
      var standard = ['init', 'home', 'category', 'detail', 'play', 'search'];
      for (var i = 0; i < standard.length; i++) {
        var k = standard[i];
        if (typeof m[k] === 'function' && typeof globalThis[k] !== 'function') {
          globalThis[k] = m[k].bind(m);
          any = true;
        }
      }
      if (typeof m.homeContent === 'function' && typeof globalThis.home !== 'function') {
        globalThis.home = async function (filter) { return JSON.stringify(await m.homeContent(filter)); };
        any = true;
      }
      if (typeof m.categoryContent === 'function' && typeof globalThis.category !== 'function') {
        globalThis.category = async function (tid, pg, filter, extend) {
          return JSON.stringify(await m.categoryContent(tid, pg, filter, extend));
        };
        any = true;
      }
      if (typeof m.detailContent === 'function' && typeof globalThis.detail !== 'function') {
        globalThis.detail = async function (id) {
          var r = await m.detailContent([String(id)]);
          if (r && Array.isArray(r.list)) return JSON.stringify(r);
          if (Array.isArray(r)) return JSON.stringify({ list: r });
          if (r && typeof r === 'object') return JSON.stringify({ list: [r] });
          return JSON.stringify({ list: [] });
        };
        any = true;
      }
      if (typeof m.searchContent === 'function' && typeof globalThis.search !== 'function') {
        globalThis.search = async function (wd, quick, pg) {
          return JSON.stringify(await m.searchContent(wd, quick, pg));
        };
        any = true;
      }
      if (typeof m.playerContent === 'function' && typeof globalThis.play !== 'function') {
        globalThis.play = async function (flag, id, flags) {
          var r = await m.playerContent(flag, id, flags);
          return typeof r === 'string' ? r : JSON.stringify(r || {});
        };
        any = true;
      }
      if (typeof m.init === 'function' && typeof globalThis.init !== 'function') {
        globalThis.init = async function (cfg) {
          var r = m.init(cfg);
          if (r && typeof r.then === 'function') await r;
          return 'ok';
        };
        any = true;
      }
      return any;
    })()`, context, { timeout: 10000 });
  } catch {
    return false;
  }
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'eval') {
    try {
      localLibs = Object.create(null);
      context = buildContext(msg.baseUrl);
      context.__lastResultGet = () => lastResult;
      context.__lastErrorGet = () => lastError;
      if (msg.libCryptoJs) {
        // corpus sources reference CryptoJS freely; the engine preloads the vendored copy
        vm.runInContext(msg.libCryptoJs + String.fromCharCode(10) + 'globalThis.CryptoJS = CryptoJS;', context, { timeout: 10000 });
      }
      for (const [name, source] of Object.entries(msg.localLibs || {})) {
        if (name === './_lib.request.js' || name === '_lib.request.js') continue;
        const wrapped = `(function(){var $={exports:{}};${String(source || '')}\nreturn $.exports;})()`;
        localLibs[name] = vm.runInContext(wrapped, context, { timeout: 10000 });
      }
      context.__dualLib = vm.runInContext(`(${dualModule.toString()})()`, context, { timeout: 10000 });
      let code = String(msg.code || '');
      // normalize corpus source quirks before evaluation:
      if (code.charCodeAt(0) === 0xFEFF) code = code.slice(1); // UTF-8 BOM
      code = decodeEncodedSource(code);
      // ESM syntax: strip import/export decorations (module deps unsupported, but most
      // sources only use `export default`-style trailers around plain declarations)
      code = adaptDualSource(code)
        .replace(/^\s*import[^;{]*from\s*['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*export\s+default\s+/gm, 'globalThis.__defaultExport = ')
        .replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '')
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
      if (!Object.keys(fns).length && tryInstallDefaultExport()) {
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
    const listing = /^(?:home|category)(?:Content)?$/.test(fn) ? {} : null;
    try {
      out = listingCalls.run(listing, callInContext, fn, argsLiteral, timeout || 30000);
    } catch (e) {
      // vm timeout / termination lands here
      parentPort.postMessage({ type: 'result', callId: msg.callId, ok: false, error: '执行超时或中断: ' + ((e && e.message) || String(e)) });
      return;
    }
    Promise.resolve(out).then((o) => {
      try {
        parentPort.postMessage({ type: 'result', callId: msg.callId, ok: !!o.ok,
          listingError: listing && !listing.success ? listing.error : undefined,
          ...(o.ok ? { value: o.value } : { error: o.error }) });
      } catch (e) {
        parentPort.postMessage({ type: 'result', callId: msg.callId, ok: false, error: '结果无法序列化: ' + e.message });
      }
    });
  }
});
