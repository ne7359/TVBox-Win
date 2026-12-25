'use strict';
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { httpRequest, decodeText } = require('./http');
const { getCorpusCryptoJs } = require('./corpus');
const { tryJsonParse } = require('./config');
const { normalizePosters } = require('./poster');
const { needsCupfoxFilters, initialCupfoxFilters, cupfoxCategory } = require('./cupfox');
const { readYoukuFilters } = require('./youku');
const DRPY_MAX_ACTIVE = 6;
const DRPY_CALL_TIMEOUT = 35000;
const BODY_CAP = 4 * 1024 * 1024;
const META_CAP = 64 * 1024;
const META_OFFSET = 16 + BODY_CAP;

function killStateWorkers(state) {
  if (!state || !state.drpyWorkers) return;
  for (const rec of state.drpyWorkers.values()) {
    try { rec.worker.terminate(); } catch (e) {}
  }
  state.drpyWorkers.clear();
}

/* ================================================================
 * drpy engine (worker sandbox with sync cross-thread fetch)
 * ================================================================ */
let drpyActive = 0;
const drpyQueue = [];

function acquireDrpySlot(fastFail) {
  return new Promise((resolve, reject) => {
    // searches never queue: stale sandbox calls from an abandoned previous
    // search would make every queued search lose the frontend's 6.5s race
    if (fastFail && (drpyActive >= DRPY_MAX_ACTIVE || drpyQueue.length > 0)) {
      return reject(new Error('爬虫引擎忙，本轮跳过该站点'));
    }
    // backpressure: a flood of concurrent searches must not jam the queue for
    // minutes — fail fast instead of queueing behind dozens of sandbox calls
    if (drpyQueue.length >= DRPY_MAX_ACTIVE * 4) {
      return reject(new Error('爬虫引擎繁忙，请稍后重试或缩小搜索范围'));
    }
    if (drpyActive < DRPY_MAX_ACTIVE) {
      drpyActive++;
      return resolve();
    }
    drpyQueue.push(resolve);
  });
}

function releaseDrpySlot() {
  drpyActive--;
  const next = drpyQueue.shift();
  if (next) {
    drpyActive++;
    next();
  }
}

function wireWorkerFetch(worker, rec) {
  worker.on('message', async (msg) => {
    if (!msg || msg.type !== 'fetch') return;
    try {
      const opts = {
        method: msg.opts.method,
        headers: msg.opts.headers,
        headerRules: rec.headerRules || [],
        timeout: msg.opts.timeout || 15000
      };
      if (msg.opts.body != null) opts.body = msg.opts.body;
      let r;
      try {
        r = await httpRequest(msg.url, opts);
        if (rec.hostOverride && r.statusCode >= 400) throw new Error('HTTP ' + r.statusCode);
      } catch (e) {
        // 语料规则 host 已轮换失效时，用配置 ext.host 同路径重试一次
        // （RSA 加密源无法在加载期改 host，靠这里兜底）。
        if (!rec.hostOverride) throw e;
        const u = new URL(msg.url);
        const o = new URL(rec.hostOverride);
        if (u.origin === o.origin) throw e;
        u.protocol = o.protocol; u.host = o.host;
        r = await httpRequest(u.href, opts);
      }
      if (rec.youkuFilters && r.statusCode === 200) {
        const live = readYoukuFilters(msg.url, r.body);
        if (live) rec.youkuFilters.set(live.tid, live.groups);
      }
      const i32 = new Int32Array(msg.sab);
      const payload = msg.opts.base64
        ? Buffer.from(r.body.toString('base64'), 'ascii')
        : Buffer.from(decodeText(r.body, r.headers), 'utf8');
      const bytes = payload.subarray(0, 4 * 1024 * 1024);   // body 本就是 Buffer：utf8 往返纯属双倍内存/CPU（且会损坏二进制响应）
      const len = Math.min(bytes.length, 4 * 1024 * 1024);
      new Uint8Array(msg.sab, 16, len).set(bytes.subarray(0, len));
      const metaBuf = Buffer.from(JSON.stringify({
        statusCode: r.statusCode,
        headers: r.headers && typeof r.headers === 'object' ? r.headers : {}
      }), 'utf8').subarray(0, META_CAP);
      new Uint8Array(msg.sab, META_OFFSET, metaBuf.length).set(metaBuf);
      Atomics.store(i32, 1, len);
      Atomics.store(i32, 2, metaBuf.length);
      Atomics.store(i32, 0, 1); // ok
      Atomics.notify(i32, 0);
    } catch (e) {
      const i32 = new Int32Array(msg.sab);
      const bytes = Buffer.from(String((e && e.message) || e).slice(0, 500), 'utf8');
      new Uint8Array(msg.sab, 16, bytes.length).set(bytes);
      Atomics.store(i32, 1, bytes.length);
      Atomics.store(i32, 0, 2); // error
      Atomics.notify(i32, 0);
    }
  });
}

function importBindings(clause, moduleVar) {
  const text = String(clause || '').trim();
  const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(text);
  if (ns) return `const ${ns[1]} = ${moduleVar};`;
  const named = /^\{([\s\S]*)\}$/.exec(text);
  if (named) {
    const fields = named[1].split(',').map(item => item.trim()).filter(Boolean).map(item => {
      const parts = item.split(/\s+as\s+/);
      if (parts.length === 1) return parts[0];
      if (parts.length === 2 && /^[A-Za-z_$][\w$]*$/.test(parts[1])) return `${parts[0]}: ${parts[1]}`;
      throw new Error('不支持的模块导入别名: ' + item);
    });
    return fields.length ? `const { ${fields.join(', ')} } = ${moduleVar};` : '';
  }
  const mixed = /^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/.exec(text);
  if (mixed) {
    const fields = mixed[2].split(',').map(item => item.trim()).filter(Boolean).map(item => {
      const parts = item.split(/\s+as\s+/);
      if (parts.length === 1) return parts[0];
      if (parts.length === 2 && /^[A-Za-z_$][\w$]*$/.test(parts[1])) return `${parts[0]}: ${parts[1]}`;
      throw new Error('不支持的模块导入别名: ' + item);
    });
    return `const ${mixed[1]} = ${moduleVar}.default;\nconst { ${fields.join(', ')} } = ${moduleVar};`;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(text)) return `const ${text} = ${moduleVar}.default;`;
  throw new Error('不支持的模块导入: ' + text);
}

function transformModuleExports(source) {
  const exportsMap = {};
  let code = String(source || '');
  code = code.replace(/^([ \t]*)export\s+default\s+/gm, '$1const __defaultExport = ');
  if (code.includes('const __defaultExport = ')) exportsMap.default = '__defaultExport';
  code = code.replace(/^([ \t]*)export\s*\{([^}]+)\}\s*;?[^\r\n]*/gm, (_match, _indent, list) => {
    for (const item of String(list).split(',').map(value => value.trim()).filter(Boolean)) {
      const parts = item.split(/\s+as\s+/);
      const local = parts[0];
      const exported = parts[1] || parts[0];
      if (/^[A-Za-z_$][\w$]*$/.test(local) && /^[A-Za-z_$][\w$]*$/.test(exported)) exportsMap[exported] = local;
    }
    return '';
  });
  code = code.replace(/^([ \t]*)export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (_match, indent, kind, name) => {
      exportsMap[name] = name;
      return `${indent}${kind} ${name}`;
    });
  return { code, exportsMap };
}

async function bundleRelativeImports(code, sourceUrl, headerRules = []) {
  if (!/^https?:\/\//i.test(String(sourceUrl || ''))) return { code, localLibs: {} };
  const importPattern = /^[ \t]*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?[ \t]*(?:\r?\n|$)/gm;
  const hasImport = () => {
    importPattern.lastIndex = 0;
    return importPattern.test(code);
  };
  if (!hasImport()) return { code, localLibs: {} };

  const cache = new Map();
  let seq = 0;

  async function moduleExpression(specifier, importerUrl, depth) {
    const clean = String(specifier || '').split(/[?#]/, 1)[0].toLowerCase();
    if (clean.endsWith('/dual.js') || clean === './dual.js' || clean === '../lib/dual.js') return 'globalThis.__dualLib';
    if (clean.endsWith('/gbk.js') || clean === './gbk.js' || clean === '../lib/gbk.js') return 'globalThis.__gbkLib';
    if (!/^\.{1,2}\//.test(specifier)) throw new Error('站点脚本使用了暂不支持的外部模块: ' + specifier);
    let resolved;
    try { resolved = new URL(specifier, importerUrl).href; } catch { throw new Error('无法解析站点模块: ' + specifier); }
    if (!/^https?:\/\//i.test(resolved)) throw new Error('站点模块地址不受支持: ' + specifier);
    if (depth > 4) throw new Error('站点模块嵌套过深');
    if (cache.has(resolved)) return cache.get(resolved);
    const response = await httpRequest(resolved, { timeout: 15000, headerRules });
    if (response.statusCode >= 400) throw new Error(`下载站点模块失败 HTTP ${response.statusCode}`);
    const moduleCode = decodeText(response.body, response.headers);
    const expr = await transformCode(moduleCode, resolved, depth + 1, true);
    cache.set(resolved, expr);
    return expr;
  }

  async function transformCode(input, base, depth, asModule) {
    let output = '';
    let last = 0;
    let match;
    const pattern = new RegExp(importPattern.source, importPattern.flags);
    while ((match = pattern.exec(input))) {
      output += input.slice(last, match.index);
      const expr = await moduleExpression(match[2], base, depth);
      const varName = '__mod_' + (++seq);
      output += `const ${varName} = ${expr};\n${importBindings(match[1], varName)}\n`;
      last = pattern.lastIndex;
    }
    output += input.slice(last);
    if (!asModule) return output;
    const transformed = transformModuleExports(output);
    const fields = Object.entries(transformed.exportsMap).map(([name, local]) =>
      `${JSON.stringify(name)}: ${local}`).join(', ');
    return `(function () {\n${transformed.code}\nreturn { ${fields} };\n})()`;
  }

  const bundled = await transformCode(code, sourceUrl, 0, false);
  return { code: bundled, localLibs: {} };
}

function corpusLocalLibs(code, spec) {
  const libs = {};
  if (!spec || spec.kind !== 'corpus' || !spec.file) return libs;
  const pattern = /\$\.require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g;
  let match;
  while ((match = pattern.exec(String(code || '')))) {
    const name = match[1].replace(/^\.\//, '');
    if (!/^_lib\.[a-zA-Z0-9._-]+\.js$/.test(name) || name === '_lib.request.js') continue;
    const candidates = [
      path.join(path.dirname(spec.file), name),
      path.join(__dirname, '..', '..', 'drpy-corpus', 'js', name)
    ];
    for (const file of candidates) {
      try {
        libs[match[1]] = fs.readFileSync(file, 'utf8');
        break;
      } catch {}
    }
  }
  return libs;
}

// 配置 ext.host 覆盖语料规则 host（域名轮换）：明文/gzip/base64 源在加载期
// 直接替换 host 字段；RSA 等无法本地解码的源保持原码，靠 fetch 失败重试换域名。
function applyHostOverride(code, hostOverride) {
  const replaceHost = (text) => text.replace(
    /(host\s*:\s*['"])https?:\/\/[^'"]+(['"])/, '$1' + hostOverride + '$2');
  if (/var rule|const rule/.test(code)) return replaceHost(code);
  const body = code.replace(/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\r\n]*(?:\r?\n|$)))+/, '').trim();
  if (/^[A-Za-z0-9+/=\s]{200,}$/.test(body)) {
    const buf = Buffer.from(body, 'base64');
    for (const decode of [
      () => require('zlib').gunzipSync(buf).toString('utf8'),
      () => buf.toString('utf8')
    ]) {
      try {
        const text = decode();
        if (/var rule|const rule/.test(text)) return replaceHost(text);
      } catch {}
    }
  }
  return code;
}

function getDrpyWorker(state, site) {
  const key = String(site.key);
  let rec = state.drpyWorkers.get(key);
  if (rec) { rec.lastUsed = Date.now(); return rec; }

  // lib 已 asarUnpack 到 app.asar.unpacked（worker 线程加载真实文件路径）
  const workerFile = path.join(__dirname, '..', 'ext-drpy-worker.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const worker = new Worker(workerFile);
  rec = {
    worker,
    ready: null,
    fns: new Set(),
    calls: 0,
    lastUsed: Date.now(),
    pending: new Map(),
    headerRules: state.headerRules || []
  };
  wireWorkerFetch(worker, rec);
  function onFailure(err) {
    if (state.drpyWorkers.get(key) === rec) state.drpyWorkers.delete(key);
    rec.failure = err;
    rec.rejectInit?.(err);
    for (const fail of rec.pending.values()) fail(err);
    rec.pending.clear();
  }
  worker.once('exit', () => onFailure(new Error('蜘蛛执行环境已终止（worker 退出），请重试')));
  worker.once('error', err => onFailure(new Error('蜘蛛执行环境异常: ' + err.message)));
  state.drpyWorkers.set(key, rec);

  rec.ready = (async () => {
    // resolve spider source code
    const spec = site._drpy || {};
    let code;
    let baseUrl = spec.baseUrl || state.baseUrl;
    if (spec.kind === 'corpus') {
      code = fs.readFileSync(spec.file, 'utf8');
      if (spec.hostOverride) {
        rec.hostOverride = spec.hostOverride;
        code = applyHostOverride(code, spec.hostOverride);
      }
    } else if (spec.kind === 'url') {
      const r = await httpRequest(spec.url, { timeout: 15000, headerRules: state.headerRules || [] });
      if (r.statusCode >= 400) throw new Error(`下载蜘蛛源失败 HTTP ${r.statusCode}`);
      code = decodeText(r.body, r.headers);
      baseUrl = spec.baseUrl || spec.url;
    } else {
      code = spec.code || '';
    }
    if (!code.trim()) throw new Error('蜘蛛源为空');
    const bundled = await bundleRelativeImports(code, spec.kind === 'url' ? spec.url : baseUrl, state.headerRules || []);
    code = bundled.code;
    const localLibs = corpusLocalLibs(code, spec);
    if (needsCupfoxFilters(site, code)) rec.cupfoxFilters = initialCupfoxFilters();
    if ((site._origKey || site.key) === 'drpy_js_优酷' && code.includes('/category/data')) {
      rec.youkuFilters = new Map();
    }

    if (rec.failure) throw rec.failure;
    return new Promise((resolve, reject) => {
      const finish = err => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        rec.rejectInit = null;
        if (err) reject(err);
        else resolve(rec);
      };
      function onMessage(msg) {
        if (msg?.type === 'ready') {
          rec.fns = new Set(Object.keys(msg.fns || {}));
          finish();
        } else if (msg?.type === 'evalError') finish(new Error(msg.error));
      }
      const timer = setTimeout(() => finish(new Error('蜘蛛初始化超时')), 25000);
      rec.rejectInit = finish;
      worker.on('message', onMessage);
      try {
        worker.postMessage({
          type: 'eval',
          code,
          baseUrl,
          localLibs,
          libCryptoJs: spec.kind === 'corpus' ? getCorpusCryptoJs() : ''
        });
      } catch (err) { finish(err); }
    });
  })().catch(err => {
    if (state.drpyWorkers.get(key) === rec) state.drpyWorkers.delete(key);
    worker.terminate().catch(() => {});
    throw err;
  });
  return rec;
}

function invoke(state, key, rec, fn, args, timeout) {
  const { worker } = rec;
  const callId = ++rec.calls;
  return new Promise((resolve, reject) => {
    function finish(err, value, listingError, posterBase) {
      clearTimeout(timer);
      rec.pending.delete(callId);
      worker.off('message', onMessage);
      if (err) return reject(err);
      if (typeof value === 'string') {
        const parsed = tryJsonParse(value);
        if (value.trim() && parsed === undefined && /^(home|category)(Content)?$/.test(fn)) {
          return resolve({ error: listingError || '站点列表数据解析失败' });
        }
        value = parsed;
      }
      const result = value && typeof value === 'object' ? value : { list: [] };
      // 首页可能只提供分类，由界面继续打开首分类。保留脚本自身的结果和明确报错。
      if (listingError && !result.error && !result.list?.length && !result.class?.length) {
        return resolve({ ...result, error: listingError });
      }
      // 直接导出标准函数的脚本可返回对象或 JSON 文本，不经过规则对象的列表转换。
      if (posterBase != null) normalizePosters(result.list, posterBase);
      resolve(result);
    }
    function onMessage(msg) {
      if (msg?.type !== 'result' || msg.callId !== callId) return;
      finish(msg.ok ? null : new Error(msg.error || '蜘蛛执行失败'), msg.value, msg.listingError, msg.posterBase);
    }
    const timer = setTimeout(() => {
      if (state.drpyWorkers.get(key) === rec) {
        state.drpyWorkers.delete(key);
        worker.terminate().catch(() => {});
      }
      finish(new Error('蜘蛛执行超时（' + timeout / 1000 + 's），已重置该站点'));
    }, timeout);
    rec.pending.set(callId, finish);
    worker.on('message', onMessage);
    try { worker.postMessage({ type: 'call', fn, args, callId, timeout: DRPY_CALL_TIMEOUT - 5000 }); }
    catch (err) { finish(err); }
  });
}

const aliases = {
  home: 'homeContent', category: 'categoryContent', detail: 'detailContent',
  play: 'playerContent', search: 'searchContent'
};
async function drpyEngineCall(state, site, action, payload) {
  const isSearch = action === 'search';
  const argsFor = {
    init: [site.ext && typeof site.ext === 'object' ? site.ext : (typeof site.ext === 'string' && site.ext ? site.ext : {})],
    home: [true],
    category: [String(payload.tid || ''), Number(payload.pg) || 1, true, payload.extend || {}],
    detail: [String(payload.id || '')],
    play: [String(payload.flag || ''), String(payload.id || ''), ''],
    search: [String(payload.wd || ''), false, Number(payload.pg) || 1]
  };

  await acquireDrpySlot(isSearch);
  // 一个调用只占一个槽，初始化失败、超时、退出、正常返回均由同一处释放。
  try {
    const rec = await getDrpyWorker(state, site).ready;
    if (rec.failure) throw rec.failure;
    if (action === 'category' && rec.cupfoxFilters) {
      const category = await cupfoxCategory(payload);
      if (category) {
        const groups = category.filters?.[payload.tid];
        if (groups?.length && rec.cupfoxFilters) rec.cupfoxFilters[payload.tid] = groups;
        return category;
      }
    }
    const alt = aliases[action];
    const fn = !rec.fns.has(action) && rec.fns.has(alt) ? alt : action;
    const result = await invoke(state, String(site.key), rec, fn, argsFor[action] || [], isSearch ? 12000 : DRPY_CALL_TIMEOUT);
    // 即使旧订阅仍标为 filterable: 0，也优先使用脚本更新后自带的筛选。
    if (rec.cupfoxFilters && action === 'home') {
      if (result.filters && Object.keys(result.filters).length) rec.cupfoxFilters = false;
      else result.filters = { ...rec.cupfoxFilters };
    }
    if (action === 'category' && rec.cupfoxFilters && !result.filters) {
      const groups = Object.hasOwn(rec.cupfoxFilters, payload.tid) && rec.cupfoxFilters[payload.tid];
      if (groups) result.filters = { [payload.tid]: groups };
      else result.filterUnavailable = true;
    }
    if (rec.youkuFilters?.size) {
      if (action === 'home') result.filters = { ...result.filters, ...Object.fromEntries(rec.youkuFilters) };
      if (action === 'category' && rec.youkuFilters.has(payload.tid)) {
        result.filters = { [payload.tid]: rec.youkuFilters.get(payload.tid) };
        result.replaceFilters = true;
      }
    }
    if (result.header === undefined && result.headers !== undefined) result.header = result.headers;
    return result;
  } finally {
    releaseDrpySlot();
  }
}

module.exports = { killStateWorkers, drpyEngineCall };
