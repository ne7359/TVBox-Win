'use strict';
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { httpRequest } = require('./http');
const { getCorpusCryptoJs } = require('./corpus');
const { tryJsonParse } = require('./config');
const { needsCupfoxFilters, initialCupfoxFilters, cupfoxCategory } = require('./cupfox');
const { readYoukuFilters } = require('./youku');
const DRPY_MAX_ACTIVE = 6;
const DRPY_CALL_TIMEOUT = 35000;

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
      const opts = { method: msg.opts.method, headers: msg.opts.headers, timeout: msg.opts.timeout || 15000 };
      if (msg.opts.body != null) opts.body = msg.opts.body;
      const r = await httpRequest(msg.url, opts);
      if (rec.youkuFilters && r.statusCode === 200) {
        const live = readYoukuFilters(msg.url, r.body);
        if (live) rec.youkuFilters.set(live.tid, live.groups);
      }
      const i32 = new Int32Array(msg.sab);
      const bytes = r.body.subarray(0, 4 * 1024 * 1024);   // body 本就是 Buffer：utf8 往返纯属双倍内存/CPU（且会损坏二进制响应）
      const len = Math.min(bytes.length, 4 * 1024 * 1024);
      new Uint8Array(msg.sab, 16, len).set(bytes.subarray(0, len));
      Atomics.store(i32, 1, len);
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

function getDrpyWorker(state, site) {
  const key = String(site.key);
  let rec = state.drpyWorkers.get(key);
  if (rec) { rec.lastUsed = Date.now(); return rec; }

  // lib 已 asarUnpack 到 app.asar.unpacked（worker 线程加载真实文件路径）
  const workerFile = path.join(__dirname, '..', 'ext-drpy-worker.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const worker = new Worker(workerFile);
  rec = { worker, ready: null, fns: new Set(), calls: 0, lastUsed: Date.now(), pending: new Map() };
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
    } else if (spec.kind === 'url') {
      const r = await httpRequest(spec.url, { timeout: 15000 });
      if (r.statusCode >= 400) throw new Error(`下载蜘蛛源失败 HTTP ${r.statusCode}`);
      code = r.body.toString('utf8');
      baseUrl = spec.baseUrl || spec.url;
    } else {
      code = spec.code || '';
    }
    if (!code.trim()) throw new Error('蜘蛛源为空');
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
        worker.postMessage({ type: 'eval', code, baseUrl, libCryptoJs: spec.kind === 'corpus' ? getCorpusCryptoJs() : '' });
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
    function finish(err, value) {
      clearTimeout(timer);
      rec.pending.delete(callId);
      worker.off('message', onMessage);
      if (err) return reject(err);
      if (typeof value === 'string') value = tryJsonParse(value);
      resolve(value && typeof value === 'object' ? value : { list: [] });
    }
    function onMessage(msg) {
      if (msg?.type !== 'result' || msg.callId !== callId) return;
      finish(msg.ok ? null : new Error(msg.error || '蜘蛛执行失败'), msg.value);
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
