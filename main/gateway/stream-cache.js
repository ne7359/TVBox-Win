// ===================== 流字节缓存公共设施 =====================
// pushStreamCache（后端推流，rawBackendStream 写）与 directStreamCache（网关
// 直连，暂停预取任务写）共用同一 entry 形状：
//   { total, contentType, runs: [{start, parts, filled, bound, done, buf}], bytes, budget, at }
// 淘汰策略（内存有界的关键）：
//   - 每 URL 预算 budget：超限从最旧（start 最小 = 播放位置后方）的已完成
//     run 开始淘汰；填充中 run（detached 后台捕获 / 预取在写）保留
//   - 全局预算：两缓存总量超限时按 LRU（at 最旧）整体淘汰 entry
// 预取任务启动/精调上限时把目标 entry 的 budget 提到预取上限（512MB 硬顶），
// 暂停期间囤的字节在续播/拖动时全部本地 206 命中（零上游）
const pushStreamCache = new Map();
const directStreamCache = new Map();
const STREAM_CACHE_ENTRY_BUDGET = 48 * 1024 * 1024;       // 默认每 URL ~48MB（≈5Mbps 1.5 分钟回看秒出）
const STREAM_CACHE_ENTRY_BUDGET_MAX = 512 * 1024 * 1024;  // 预取扩容硬顶（防码率误估爆内存）
const STREAM_CACHE_GLOBAL_BUDGET = 640 * 1024 * 1024;     // 全局预算（两缓存合计）
const STREAM_CACHE_MAX_ENTRIES = 8;                        // 每 Map 的 entry 数上限（LRU）

function streamCacheEntry(map, key) {
  let entry = map.get(key);
  if (!entry) {
    entry = { total: 0, contentType: '', runs: [], bytes: 0, budget: STREAM_CACHE_ENTRY_BUDGET, at: Date.now() };
    map.set(key, entry);
    while (map.size > STREAM_CACHE_MAX_ENTRIES) {
      let oldestKey = null, oldestAt = Infinity;
      for (const [k, v] of map) if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
      if (oldestKey == null) break;
      map.delete(oldestKey);
    }
  }
  entry.at = Date.now();
  const now = Date.now();
  for (const m of [pushStreamCache, directStreamCache]) {
    for (const [k, v] of m) if (now - v.at > 30 * 60e3) m.delete(k);
  }
  return entry;
}

function finalizeRun(run) {
  if (run.done && run.buf) return;
  run.buf = run.parts.length === 1 ? run.parts[0] : Buffer.concat(run.parts, run.filled);
  run.parts = [];
  run.done = true;
}
function evictStreamEntryBudget(entry) {
  while (entry.bytes > entry.budget) {
    let idx = -1;
    for (let i = entry.runs.length - 1; i >= 0; i--) {
      if (entry.runs[i].done) { idx = i; break; }   // runs[0] 最新；从尾找最旧已完成
    }
    if (idx < 0) break;   // 全在填充中：容忍超预算（全局 LRU 兜底）
    entry.bytes -= entry.runs[idx].filled;
    entry.runs.splice(idx, 1);
  }
}

function evictStreamCacheGlobal() {
  let total = 0;
  for (const v of pushStreamCache.values()) total += v.bytes;
  for (const v of directStreamCache.values()) total += v.bytes;
  while (total > STREAM_CACHE_GLOBAL_BUDGET) {
    let oldest = null;
    for (const m of [pushStreamCache, directStreamCache]) {
      for (const [k, v] of m) if (!oldest || v.at < oldest.at) oldest = { map: m, key: k, bytes: v.bytes, at: v.at };
    }
    if (!oldest) break;
    total -= oldest.bytes;
    oldest.map.delete(oldest.key);
  }
}

// 直连流预取缓存命中：Range 起点已被预取覆盖 → 本地 206 直出（零上游接触）。
// 沿连续 run 链合并交付（预取按段落的 run 串成整段，开式请求一次给足，
// 播放器不必每 4MB 一请求）。只服务 start>0 的请求——0 起始留给音轨改写/
// 嗅探路径（首部字节可能被改写，缓存里是原始字节，不能混用）
function serveDirectCacheRange(res, key, start, endEx) {
  const entry = directStreamCache.get(key);
  if (!entry || !entry.runs.length) return false;
  const first = entry.runs.find(r => r.start <= start && start < r.start + r.filled);
  if (!first) return false;
  let availEnd = first.start + first.filled;
  for (let merged = true; merged;) {
    merged = false;
    for (const rr of entry.runs) {
      if (rr.start <= availEnd && rr.start + rr.filled > availEnd) { availEnd = rr.start + rr.filled; merged = true; }
    }
  }
  // 明确的闭区间读取（如字幕样本）只有完整覆盖才命中。
  const required = Math.min(endEx ?? Infinity, entry.total || Infinity);
  if (endEx != null && endEx - start <= 64 * 1024 * 1024 && required > availEnd) return false;
  const deliverEnd = Math.min(required, availEnd);
  if (deliverEnd <= start) return false;
  // 按链拼装交付字节（惰性物化各 run 的 buf）
  const chunks = [];
  let pos = start;
  while (pos < deliverEnd) {
    const rr = entry.runs.find(r => r.start <= pos && pos < r.start + r.filled);
    if (!rr) break;
    const bytes = rr.done ? rr.buf : Buffer.concat(rr.parts, rr.filled);
    const to = Math.min(rr.start + rr.filled, deliverEnd);
    chunks.push(bytes.subarray(pos - rr.start, to - rr.start));
    pos = to;
  }
  if (pos <= start) return false;
  res.writeHead(206, {
    'Content-Type': entry.contentType || 'video/mp4',
    'Content-Range': `bytes ${start}-${pos - 1}/${entry.total || '*'}`,
    'Content-Length': String(pos - start),
    'Accept-Ranges': 'bytes',
    'X-Tvbox-Cache': 'hit',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
  });
  let index = 0;
  function flush() {
    if (res.destroyed) return;
    while (index < chunks.length) {
      if (!res.write(chunks[index++])) { res.once('drain', flush); return; }
    }
    res.end();
  }
  flush();
  entry.at = Date.now();
  return true;
}

function cacheUsage() {
  let bytes = 0, count = 0;
  for (const map of [pushStreamCache, directStreamCache]) {
    count += map.size;
    for (const entry of map.values()) bytes += entry.bytes;
  }
  return { bytes, count };
}
function clearStreams() {
  for (const map of [pushStreamCache, directStreamCache]) {
    for (const entry of map.values()) clearTimeout(entry.shrink);
    map.clear();
  }
}

module.exports = {
  STREAM_CACHE_ENTRY_BUDGET, STREAM_CACHE_ENTRY_BUDGET_MAX,
  pushStreamCache, directStreamCache, streamCacheEntry, finalizeRun,
  evictStreamEntryBudget, evictStreamCacheGlobal, serveDirectCacheRange, cacheUsage, clearStreams
};
