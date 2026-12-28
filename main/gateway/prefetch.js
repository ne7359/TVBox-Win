const http = require('http');
const episodes = require('./episode-cache');
const { streamURL, isBackendProxyStreamUrl, runtime } = require('./runtime');
const {
  STREAM_CACHE_ENTRY_BUDGET, STREAM_CACHE_ENTRY_BUDGET_MAX, pushStreamCache, directStreamCache,
  streamCacheEntry, finalizeRun, evictStreamEntryBudget, evictStreamCacheGlobal, cacheUsage
} = require('./stream-cache');
const { json, readJsonBody, validUrl, ownerOf } = require('./http');

// ===================== 暂停预取（直连/网盘原画暂停期后台拉流） =====================
// Chromium 原生媒体引擎暂停后主动停止拉流（省带宽策略），直连文件（网盘
// 原画 mp4 等）暂停期间缓冲不再增长，续播/前跳还要临时开上游会话而卡顿。
// 播放器暂停时调 /api/stream/prefetch/start，网关按段「自请求」/api/stream
// ——与正常播放完全同路径：后端推流字节由 rawBackendStream 自动落入
// pushStreamCache，网关直连由本任务落入 directStreamCache。续播/拖动进入
// 已预取区间直接本地 206 秒出（两者都有命中服务）。
// 以窗口为单位持有任务，任务 ID 防止旧请求撤销新任务。
const PREFETCH_CHUNK = 4 * 1024 * 1024;                     // 每段预取量（闭区间请求）
const PREFETCH_CAP_DEFAULT = 64 * 1024 * 1024;              // 起始上限（播放器拿到总长后按码率精调）
const PREFETCH_CAP_MAX = STREAM_CACHE_ENTRY_BUDGET_MAX - 32 * 1024 * 1024;
const jobs = new Map();
const loopbackAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

const { handleNextEpisode } = episodes;

function prefetchStopInternal(owner, task) {
  const job = jobs.get(owner);
  if (!job || (task && task !== job.task)) return;
  jobs.delete(owner);
  job.stopped = true;
  job.cancel?.();
  job.req?.destroy();
  const key = prefetchCacheKey(job.url);
  const entry = pushStreamCache.get(key) || directStreamCache.get(key);
  if (!entry || [...jobs.values()].some(j => prefetchCacheKey(j.url) === key)) return;
  // 保留续播读取窗口，随后回收扩大的预算
  clearTimeout(entry.shrink);
  entry.shrink = setTimeout(() => {
    entry.budget = STREAM_CACHE_ENTRY_BUDGET;
    evictStreamEntryBudget(entry);
  }, 120000);
  entry.shrink.unref();
}

function prefetchCacheKey(url) {
  // 后端推流：与 rawBackendStream 的缓存键（pathWithQuery）对齐；直连：原始 URL
  try {
    if (isBackendProxyStreamUrl(url)) {
      const u = new URL(url);
      return u.pathname + u.search;
    }
  } catch (e) {}
  return url;
}

// 预取扩容：把目标 entry 的预算提到预取上限（播放/预取任一方写的缓存都受益）
function prefetchRaiseBudget(url, capBytes) {
  const key = prefetchCacheKey(url);
  const entry = pushStreamCache.get(key) || directStreamCache.get(key);
  if (entry) {
    clearTimeout(entry.shrink);
    entry.budget = Math.max(entry.budget, Math.min(capBytes + PREFETCH_CHUNK * 2, STREAM_CACHE_ENTRY_BUDGET_MAX));
  }
}

// 总长未知时探一次 bytes=0-0（纯头请求，近乎零成本）拿 Content-Range 总长。
// 后端推流路径播放期间已记录 entry.total，通常无需探
function prefetchProbeTotal(url, headersStr, cb) {
  let done = false;
  const finish = (total) => { if (!done) { done = true; cb(total); } };
  const proxyUrl = streamURL(url, headersStr);
  const preq = require('../../lib/transport').get(proxyUrl, { headers: { range: 'bytes=0-0' }, agent: loopbackAgent, timeout: 15000 }, (pres) => {
    // 非 206（典型：上游不支持 Range 回 200 全量）→ 掐断（否则全文件白拉过回环）
    if (pres.statusCode !== 206) { try { pres.destroy(); } catch (e) {} return finish(0); }
    const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(pres.headers['content-range'] || '');
    pres.resume();
    finish(m ? Number(m[1]) : 0);
  });
  preq.on('error', () => finish(0));
  preq.on('timeout', () => { try { preq.destroy(); } catch (e) {} finish(0); });
  return preq;
}

function prefetchStep(job) {
  if (!job || job.stopped || !job.active || job.busy) return;
  if (job.total && job.next >= job.total) { job.active = false; return; }   // 到文件尾
  if (job.received >= job.cap) { job.active = false; return; }              // 到预取上限
  const start = job.next;
  const end = Math.min(start + PREFETCH_CHUNK, job.total || Infinity, start + job.cap - job.received) - 1;
  job.busy = true;   // 单步在途标记：cap 放开等入口不可重入（否则并发步骤双计 received）
  const isBackend = isBackendProxyStreamUrl(job.url);
  const cacheKey = prefetchCacheKey(job.url);
  const proxyUrl = streamURL(job.url, job.headersStr);
  const run = { start, parts: [], filled: 0, bound: end - start + 1, done: false, buf: null };
  // 后端推流 rawBackendStream 已自行捕获入 pushStreamCache，本任务只记账不重复落
  let storeLocal = !isBackend;
  let got = 0;
  let expected = 0, response;
  let finished = false;

  const req = require('../../lib/transport').get(proxyUrl, { headers: { range: `bytes=${start}-${end}` }, agent: loopbackAgent, timeout: 30000 }, (pres) => {
    if (job.stopped || jobs.get(job.owner) !== job) { try { pres.destroy(); } catch (e) {} return; }
    const cm = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(pres.headers['content-range'] || '');
    if (pres.statusCode !== 206 || !cm || Number(cm[1]) !== start || Number(cm[2]) > end || Number(cm[2]) < start) {
      job.active = false;
      job.busy = false;
      job.error = pres.statusCode === 206 ? 'range misalign' : 'upstream ' + pres.statusCode;
      finished = true;
      pres.destroy();
      return;
    }
    response = pres;
    expected = Number(cm[2]) - start + 1;
    const total = cm[3] === '*' ? job.total : Number(cm[3]);
    if ((total && Number(cm[2]) >= total) || (job.total && total !== job.total) ||
        (pres.headers['content-length'] != null && Number(pres.headers['content-length']) !== expected)) {
      job.error = 'range changed';
      job.active = job.busy = false;
      finished = true;
      pres.destroy();
      return;
    }
    if (total) job.total = total;
    if (pres.headers['x-tvbox-cache']) storeLocal = false;   // 本地缓存已直出：勿重复落
    if (pres.headers['content-type']) job.contentType = pres.headers['content-type'];

    pres.on('data', (c) => {
      got += c.length;
      if (storeLocal && run.filled < run.bound) {
        const take = Math.min(c.length, run.bound - run.filled);
        run.parts.push(c.subarray(0, take));
        run.filled += take;
      }
      if (got > expected) pres.destroy();
    });
    pres.on('close', onDone);
    pres.on('error', onDone);
  });

  function onDone() {
    if (finished) return;
    finished = true;
    job.busy = false;
    try { req.destroy(); } catch (e) {}
    if (job.stopped || jobs.get(job.owner) !== job) return;
    if (!got || !response?.complete || got !== expected) {
      // 中断或长度不匹配的预取不能记为成功，避免缓存缺口和反复空转。
      job.active = false;
      job.error = got ? 'incomplete range' : 'no data';
      return;
    }
    if (storeLocal && run.filled > 0) {
      const entry = streamCacheEntry(directStreamCache, cacheKey);
      if (job.contentType) entry.contentType = job.contentType;
      if (job.total) entry.total = job.total;
      // 首次落地时 entry 还是默认预算：先抬到预取上限再淘汰，否则预取超
      // 48MB 时会挤掉最靠近播放位置的头部 run（续播第一段的命中恰好丢掉）
      prefetchRaiseBudget(job.url, job.cap);
      finalizeRun(run);
      entry.runs.unshift(run);
      entry.bytes += run.filled;
      evictStreamEntryBudget(entry);
      evictStreamCacheGlobal();
    }
    job.next = start + got;
    job.received += got;
    if (job.total && job.next >= job.total) job.active = false;   // 文件尾
    else prefetchStep(job);
  }
  req.on('error', onDone);
  req.on('timeout', () => req.destroy(new Error('prefetch timeout')));
  job.req = req;
}

function capFor(value) {
  return Math.max(16 * 1024 * 1024, Math.min(Number(value) || PREFETCH_CAP_DEFAULT, PREFETCH_CAP_MAX));
}

function startJob(owner, task, p, res) {
  const url = validUrl(p.url);
  if (!url) return json(res, 400, { error: 'bad url' });
  let headersStr = typeof p.headers === 'string' ? p.headers : JSON.stringify(p.headers || {});
  try { JSON.parse(headersStr); } catch (e) { headersStr = '{}'; }
  prefetchStopInternal(owner);
  if (jobs.size >= 8) prefetchStopInternal(jobs.keys().next().value);
  const cap = capFor(p.capBytes);
  const job = {
    owner, task, url, headersStr, cap, next: 0, received: 0, total: 0, contentType: '',
    active: true, stopped: false, req: null, error: '',
    cancel: () => json(res, 200, { ok: false, cancelled: true })
  };
  jobs.set(owner, job);
  const proceed = (total) => {
    if (jobs.get(job.owner) !== job) return;   // 期间被新 start 取代
    job.cancel = null;
    job.total = total || 0;
    let from = Number(p.fromByte);
    if (!(from > 0)) {
      const ratio = Number(p.fromRatio);
      if (!job.total || !(ratio > 0 && ratio < 1.001)) {
        jobs.delete(owner);
        return json(res, 200, { ok: false, error: 'no total' });
      }
      from = Math.floor(Math.min(ratio, 1) * job.total);
    }
    job.next = Math.max(0, Math.floor(from));
    prefetchRaiseBudget(url, cap);
    prefetchStep(job);
    json(res, 200, { ok: true, total: job.total, cap: job.cap, from: job.next });
  };
  if (Number(p.fromByte) > 0) return proceed(0);
  const key = prefetchCacheKey(url);
  const known = pushStreamCache.get(key)?.total || directStreamCache.get(key)?.total;
  if (known) proceed(known);
  else job.req = prefetchProbeTotal(url, headersStr, proceed);
}

function handlePrefetch(req, res, pathname, searchParams) {
  const owner = ownerOf(searchParams);
  const task = (searchParams.get('task') || '').slice(0, 80);
  const jobForCaller = () => {
    const job = jobs.get(owner);
    return job && (!task || task === job.task) ? job : null;
  };
  if (pathname === '/api/stream/prefetch/start') {
    return readJsonBody(req, res, p => startJob(owner, task, p, res));
  }
  if (pathname === '/api/stream/prefetch/stop') {
    prefetchStopInternal(owner, task);
    return json(res, 200, { ok: true });
  }
  if (pathname === '/api/stream/prefetch/cap') {
    return readJsonBody(req, res, p => {
      const j = jobForCaller();
      if (j && Number(p.capBytes) > 0) {
        j.cap = capFor(p.capBytes);
        prefetchRaiseBudget(j.url, j.cap);
        if (!j.error && j.received < j.cap && (!j.total || j.next < j.total)) { j.active = true; prefetchStep(j); }
      }
      json(res, 200, { ok: true, cap: j?.cap || 0 });
    });
  }
  const job = jobForCaller();
  json(res, 200, {
    active: !!job?.active, received: job?.received || 0, end: job?.next || 0,
    total: job?.total || 0, cap: job?.cap || 0, error: job?.error || ''
  });
}

function cacheInfo() {
  const base = cacheUsage(), extra = episodes.usage();
  return { bytes: base.bytes + extra.bytes, count: base.count + extra.count,
    jobs: jobs.size + Number(extra.active), streamBytes: runtime.streamBytes };
}
function stopAll() {
  for (const owner of jobs.keys()) prefetchStopInternal(owner);
  episodes.stopAll();
}
module.exports = { handlePrefetch, handleNextEpisode, cacheInfo, stopAll };
