/**
 * MKV embedded text-subtitle extractor (zero-dependency).
 *
 * MKV interleaves subtitle frames with A/V throughout the whole file, so
 * extracting a subtitle track means streaming the file once and collecting
 * the SimpleBlock payloads of that track. Text codecs only — image subs
 * (PGS/VobSub) are refused with a clear message.
 *
 * Timecodes come from Cluster Timecode (absolute) + per-block int16 offset;
 * cue end = start of the next block on the same track (capped).
 */
const http = require('http');
const https = require('https');
const { fetchRange, formatTime, assBody } = require('./media/subtitle-utils');
const {extractMp4SubtitleTrack} = require('./media/mp4-subtitles');

const SIZE_CAP = 12 * 1024 * 1024 * 1024; // 拒绝超大文件（顺序流式扫描，实际由 DEADLINE 保护）
const DEADLINE_MS = 20 * 60 * 1000;        // whole extraction must finish in 20min（大文件 ~8MB/s 流速）
const cache = new Map();                   // key -> { text, format, at }

// ---- 并行窗口扫描（v1.5.61）----
// MKV 字幕块与音视频按时间交错散布全文件且无轨索引：字节总量不可省，但
// 单连接顺序读的墙钟时间可以压——按窗口并发 Range 拉流，各自从簇边界
// 同步解析、收集目标轨字幕块，按时间戳归并去重。实测 525MB ~6min → ~1min。
const PARALLEL_MIN_BYTES = 32 * 1024 * 1024;  // 小文件顺序扫描已足够快，不值得开多连接
const WINDOW_TARGET = 48 * 1024 * 1024;       // 每窗口目标大小（决定窗口数下限）
const WINDOW_MAX = 12;                        // 并发连接上限（避免与播放抢带宽失控）
const WINDOW_OVERLAP = 4 * 1024 * 1024;       // 窗口回看重叠（跨窗口边界的簇由两侧窗口覆盖）
const CLUSTER_SYNC_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
const CLUSTER_SIZE_CAP = 64 * 1024 * 1024;    // 簇大小的合理性上限（同步候选校验）

// 提取走查调试日志：TVBOX_MKV_DEBUG=1 时启用（诊断簇对齐/块收集问题用）
const DBG = process.env.TVBOX_MKV_DEBUG === '1'
  ? (msg) => { try { console.error('[MKVDBG] ' + msg); } catch (e) {} }
  : null;

function md5ish(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36) + '_' + s.length;
}

// 顺序扫描和并行窗口共用读取器。窗口由调用方传入 Range 请求头。
class StreamReader {
  constructor(url, headers, signal) {
    this.signal = signal;
    this.url = url; this.headers = headers;
    this.buf = Buffer.alloc(0); this.eof = false;
    this.deadline = Date.now() + DEADLINE_MS;
    this.started = false;
  }
  async start() {
    if (this.started) return;
    this.started = true;
    const u = new URL(this.url);
    const lib = u.protocol === 'https:' ? https : http;
    this.res = await new Promise((resolve, reject) => {
      // socket 空闲超时必须有：上游停摆时 iter.next() 永不 settle，
      // fill() 的 deadline 检查再也不会执行，整条提取链路挂死漏 socket
      const req = require('./transport').get(this.url, { headers: this.headers, timeout: 20000, signal: this.signal }, resolve);
      req.on('timeout', () => { req.destroy(new Error('upstream stalled (20s no data)')); });
      req.on('error', reject);
    });
    if (this.res.statusCode >= 300) {
      this.res.resume();
      throw new Error('upstream HTTP ' + this.res.statusCode);
    }
    this.iter = this.res[Symbol.asyncIterator]();
  }
  async fill() {
    if (this.eof) return false;
    await this.start();
    if (Date.now() > this.deadline) throw new Error('extraction timeout (20min)');
    const { value, done } = await this.iter.next();
    if (done) { this.eof = true; return false; }
    this.readBytes = (this.readBytes || 0) + value.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    return true;
  }
  async need(n) {
    while (this.buf.length < n) { if (!(await this.fill())) return this.buf.length >= n; }
    return true;
  }
  take(n) { const out = this.buf.slice(0, n); this.buf = this.buf.slice(n); return out; }
  async skip(n) {
    while (n > 0) {
      if (this.buf.length) {
        const c = Math.min(n, this.buf.length);
        this.buf = this.buf.slice(c); n -= c;
      } else if (!(await this.fill())) return false;
    }
    return true;
  }
  destroy() { try { this.res?.destroy(); } catch (e) {} }
}

// vint with length marker (element ids AND sizes)
function readVintMarker(buf, pos) {
  const b = buf[pos];
  let len = 0, mask = 0x80;
  while (mask && !(b & mask)) { len++; mask >>= 1; }
  if (!mask) return { len: 0 };
  len += 1;
  if (pos + len > buf.length) return { len: 0 };
  let value = b & (mask - 1);
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i];
  return { len, value };
}

const ID_SEGMENT = Buffer.from([0x18, 0x53, 0x80, 0x67]);
const ID_TRACKS = Buffer.from([0x16, 0x54, 0xae, 0x6b]);

/**
 * Peek+consume the next element header at the reader's position.
 * Returns { id: Buffer, size: Number (0 = unknown), headerLen } WITHOUT
 * touching the payload, or null at clean EOF. Throws on hopelessly short data.
 */
async function nextElement(reader) {
  // 12 bytes covers any id(≤4)+size(≤8) combination
  while (reader.buf.length < 12 && !(reader.eof)) { if (!(await reader.fill())) break; }
  if (reader.buf.length < 2) return null;
  let idv = readVintMarker(reader.buf, 0);
  if (!idv.len) return null;
  // wait for the full size field
  const needForSize = idv.len + 8;
  while (reader.buf.length < needForSize && !reader.eof) { if (!(await reader.fill())) break; }
  const szv = readVintMarker(reader.buf, idv.len);
  if (!szv.len) {
    // truncated header at the tail of the stream — consume id and stop
    reader.take(idv.len);
    return null;
  }
  const headerBuf = reader.buf.slice(0, idv.len + szv.len);
  const id = reader.take(idv.len + szv.len).slice(0, idv.len);
  return { id, size: szv.value, headerLen: idv.len + szv.len, headerBuf };
}

// 头部字节退回流缓冲（越界元素已预读的 header 必须归还，否则流错位）
function untakeHeader(reader, el) {
  if (el && el.headerBuf && el.headerBuf.length) {
    reader.buf = reader.buf.length ? Buffer.concat([el.headerBuf, reader.buf]) : Buffer.from(el.headerBuf);
  }
}

/** 目标轨字幕块收集器（顺序/并行两条路共用） */
function makeBlockConsumer(trackNum, blocks) {
  return (payload, clusterBaseMs) => {
    try {
      const tv = readVintMarker(payload, 0);
      if (!tv.len || tv.len > 4) return;
      const tn = tv.value;
      if (tn !== trackNum) return;
      const p = tv.len;
      if (p + 3 > payload.length) return;
      const relMs = payload.readInt16BE(p);
      const flags = payload[p + 2];
      if ((flags >> 1) & 0x06) return; // laced — subtitle blocks never are
      const text = payload.slice(p + 3).toString('utf8');
      if (!text.trim()) return;
      blocks.push({ ms: clusterBaseMs + relMs, text });
    } catch (e) {}
  };
}

/**
 * 窗口起点对齐：窗口起点可能落在任意元素中部，EBML 无法从中途解析——
 * 扫描寻找第一个簇起始（Cluster id + 合法 size vint）。跨块切断的 id 由
 * 尾部 3 字节保留逻辑覆盖。
 */
async function syncToCluster(reader) {
  for (;;) {
    if (!(await reader.need(16)) && reader.buf.length < 4) return false;
    let idx = -1;
    while ((idx = reader.buf.indexOf(CLUSTER_SYNC_ID, idx + 1)) !== -1) {
      const idv = readVintMarker(reader.buf, idx);
      const szv = readVintMarker(reader.buf, idx + idv.len);
      if (!szv.len) continue;   // size vint 残缺：误命中或数据未到齐，看下一个候选
      if (szv.value === 0 || szv.value <= CLUSTER_SIZE_CAP) {
        if (idx > 0) reader.take(idx);   // 丢弃簇头之前字节，从此簇开始解析
        return true;
      }
    }
    // 当前缓冲无有效簇头：只留尾 3 字节（防 id 跨块切断），继续拉流
    const keep = Math.min(3, reader.buf.length);
    const consumed = reader.buf.length - keep;
    if (consumed > 0) reader.take(consumed);
    if (reader.eof) return false;
    if (!(await reader.fill())) return false;
  }
}

/** 单窗口扫描：同步到簇边界后顺序走 EBML，收集目标轨字幕块直到窗口 EOF。
 * hooks.onBlocks(blocks)：每解析出 ~24 条就推一批（渐进挂载，不必等全文件扫完）；
 * hooks.onProgress(readBytes)：窗口已读字节数（并行聚合出整体进度）。 */
async function parseWindow(url, headers, trackNum, winStart, winEnd, hooks = {}) {
  const reader = new StreamReader(url, { ...headers, Range: `bytes=${winStart}-${winEnd}` }, hooks.signal);
  const blocks = [];
  let flushed = 0, lastFlushAt = Date.now();
  const consume = makeBlockConsumer(trackNum, blocks);
  // 进度按时间节流（≥400ms 一报）：大片无字幕区间也能持续推进进度条
  let lastProgAt = 0;
  const reportProgress = () => {
    if (!hooks.onProgress || reader.readBytes == null) return;
    const now = Date.now();
    if (now - lastProgAt < 400) return;
    lastProgAt = now;
    hooks.onProgress(reader.readBytes);
  };
  const pushBlock = (payload, base) => {
    consume(payload, base);
    // 批数（≥24 条）或时间（≥1200ms）双条件推批：稀疏字幕不因凑不满一批而迟到
    if (hooks.onBlocks && (blocks.length - flushed >= 24 || (blocks.length > flushed && Date.now() - lastFlushAt >= 1200))) {
      hooks.onBlocks(blocks.slice(flushed));
      flushed = blocks.length;
      lastFlushAt = Date.now();
    }
  };
  let found = false;
  try {
    if (!await syncToCluster(reader)) { if (hooks.onProgress && reader.readBytes != null) hooks.onProgress(reader.readBytes); return { found: false, blocks }; }
    found = true;
    for (;;) {
      reportProgress();
      const el = await nextElement(reader);
      if (!el) break;
      if (el.id[0] === 0x1f) {
        // Cluster: walk children inline
        let clusterBase = 0;
        let remaining = el.size; // may be 0 (unknown) → until next Cluster id or EOF
        for (;;) {
          const cel = await nextElement(reader);
          if (!cel) break;
          // unknown-size cluster：下一个簇头即终点（header 已预读，必须退回）
          if (remaining === 0 && cel.id[0] === 0x1f) { untakeHeader(reader, cel); break; }
          const celTotal = cel.headerLen + (cel.size > 0 ? cel.size : 0);
          if (remaining > 0 && celTotal > remaining) { untakeHeader(reader, cel); break; }
          if (cel.id[0] === 0xe7 && cel.size > 0 && cel.size <= 8) { // Timecode
            if (!(await reader.need(cel.size))) break;
            const tc = reader.take(cel.size);
            clusterBase = tc.readUIntBE(0, tc.length);
          } else if ((cel.id[0] === 0xa3) && cel.size > 0 && cel.size <= 8 * 1024 * 1024) { // SimpleBlock
            if (!(await reader.need(cel.size))) break;
            pushBlock(reader.take(cel.size), clusterBase);
          } else if (cel.id[0] === 0xa0 && cel.size > 0) { // BlockGroup
            let gRemaining = cel.size;
            while (gRemaining > 0) {
              const gel = await nextElement(reader);
              if (!gel) break;
              const gelTotal = gel.headerLen + (gel.size > 0 ? gel.size : 0);
              if (gelTotal > gRemaining) { untakeHeader(reader, gel); break; }
              if (gel.id[0] === 0xa1 && gel.size > 0 && gel.size <= 8 * 1024 * 1024) { // Block
                if (!(await reader.need(gel.size))) break;
                pushBlock(reader.take(gel.size), clusterBase);
              } else if (gel.size === 0) {
                break;
              } else {
                await reader.skip(gel.size);
              }
              gRemaining -= gelTotal;
            }
            if (gRemaining > 0) await reader.skip(gRemaining); // trailing garbage guard
          } else if (cel.size === 0) {
            break; // unknown-size child — bail out of cluster
          } else {
            await reader.skip(cel.size);
          }
          if (remaining > 0) remaining -= celTotal;
        }
        if (remaining > 0) await reader.skip(remaining);
      } else if (el.size === 0) {
        break;
      } else {
        await reader.skip(el.size);
      }
    }
  } finally {
    // 尾批 + 终点进度（窗口扫完时 readBytes 即窗口总长）
    if (hooks.onBlocks && blocks.length > flushed) hooks.onBlocks(blocks.slice(flushed));
    if (hooks.onProgress && reader.readBytes != null) hooks.onProgress(reader.readBytes);
    reader.destroy();
  }
  return { found, blocks };
}

/** 并行窗口扫描入口：返回字幕块数组；所有窗口都找不到簇结构时返回 null（回退顺序扫描） */
async function scanParallelWindows(url, headers, trackNum, totalSize, opts = {}) {
  const n = opts.windows || Math.max(2, Math.min(WINDOW_MAX, Math.ceil(totalSize / WINDOW_TARGET)));
  const winSize = totalSize / n;
  const abort = new AbortController();
  const signal = opts.signal ? AbortSignal.any([abort.signal, opts.signal]) : abort.signal;
  const winProgress = [];
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const start = i > 0 ? Math.max(0, Math.floor(winSize * i) - WINDOW_OVERLAP) : 0;
    const end = Math.min(totalSize, Math.floor(winSize * (i + 1))) - 1;
    winProgress[i] = 0;
    jobs.push(parseWindow(url, headers, trackNum, start, end, {
      signal, onBlocks: opts.onBlocks,
      onProgress: opts.onProgress ? (rb) => {
        winProgress[i] = rb;
        const done = winProgress.reduce((a, b) => a + b, 0);
        opts.onProgress(done, totalSize + (n - 1) * WINDOW_OVERLAP);
      } : null,
    }));
  }
  let results;
  try { results = await Promise.all(jobs); }
  catch (err) { abort.abort(); throw err; }
  const foundCount = results.filter(r => r.found).length;
  const blocks = results.flatMap(r => r.blocks);
  if (!foundCount) return null;
  return blocks;
}

function parseTracksFromBuffer(buf) {
  const tracks = [];
  let pos = 0;
  while (pos < buf.length - 4) {
    const idv = readVintMarker(buf, pos);
    if (!idv.len) break;
    const id = buf.slice(pos, pos + idv.len);
    pos += idv.len;
    const szv = readVintMarker(buf, pos);
    if (!szv.len) break;
    pos += szv.len;
    const dataEnd = szv.value > 0 ? Math.min(buf.length, pos + szv.value) : buf.length;
    if (id.equals(ID_SEGMENT)) {
      let spos = pos;
      while (spos < dataEnd - 4) {
        const sidv = readVintMarker(buf, spos);
        if (!sidv.len) break;
        const sid = buf.slice(spos, spos + sidv.len);
        spos += sidv.len;
        const ssz = readVintMarker(buf, spos);
        if (!ssz.len) break;
        spos += ssz.len;
        const sEnd = ssz.value > 0 ? Math.min(buf.length, spos + ssz.value) : dataEnd;
        if (sid.equals(ID_TRACKS)) {
          let tpos = spos;
          while (tpos < sEnd - 4) {
            const tidv = readVintMarker(buf, tpos);
            if (!tidv.len) break;
            const tid = buf.slice(tpos, tpos + tidv.len);
            tpos += tidv.len;
            const tsz = readVintMarker(buf, tpos);
            if (!tsz.len) break;
            tpos += tsz.len;
            const tEnd = tsz.value > 0 ? Math.min(buf.length, tpos + tsz.value) : sEnd;
            if (tid[0] === 0xae) {
              let epos = tpos, type = 0, num = 0, codec = '', name = '';
              while (epos < tEnd - 2) {
                const eidv = readVintMarker(buf, epos);
                if (!eidv.len) break;
                const eid = buf.slice(epos, epos + eidv.len);
                epos += eidv.len;
                const esz = readVintMarker(buf, epos);
                if (!esz.len) break;
                epos += esz.len;
                const eEnd = esz.value > 0 ? Math.min(buf.length, epos + esz.value) : tEnd;
                const val = buf.slice(epos, eEnd);
                if (eid[0] === 0x83) type = val[0];
                else if (eid[0] === 0xd7) num = val.readUIntBE(0, Math.min(val.length, 4));
                else if (eid.length === 1 && eid[0] === 0x86) codec = val.toString('ascii');
                else if (eid[0] === 0x53 && eid[1] === 0x6e) name = val.toString('utf8');
                epos = eEnd;
              }
              tracks.push({ trackNum: num, type, codec, name });
            }
            tpos = tEnd;
          }
          break;
        }
        spos = sEnd;
      }
      break;
    }
    pos = dataEnd;
  }
  return tracks;
}

const fmtSrtTime = ms=>formatTime(ms,'srt');
const fmtAssTime = ms=>formatTime(ms,'ass');

async function extractSubtitleTrack(url, headers, wantedTrackNum, opts = {}) {
  const key = md5ish(url) + '#' + wantedTrackNum;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600 * 1000) return hit;
  // 淘汰最旧（原为满 200 条全清——一条新字幕会打掉全部已缓存字幕）
  if (cache.size >= 200) {
    let oldest = null;
    for (const [k, v] of cache) if (!oldest || v.at < oldest[1].at) oldest = [k, v];
    if (oldest) cache.delete(oldest[0]);
  }

  // 容器分派：MP4（ftyp）走 MP4 文字轨提取；MKV 走原有流式提取
  const head = await fetchRange(url, headers, 0, 1024 * 1024, 30000, opts.signal);
  if (head.buf.length >= 12 && head.buf.slice(4, 8).toString('latin1') === 'ftyp') {
    const out = await extractMp4SubtitleTrack(url, headers, wantedTrackNum, head, opts);
    cache.set(key, { ...out, at: Date.now() });
    return out;
  }
  if (!head.buf.length || head.buf[0] !== 0x1a || head.buf[1] !== 0x45) {
    throw new Error('仅支持 MKV / MP4 内嵌文字字幕（该文件不是 MKV 或 MP4）');
  }
  const totalSize = head.headers['content-range']
    ? Number(String(head.headers['content-range']).split('/')[1])
    : Number(head.headers['content-length'] || 0);
  if (totalSize > SIZE_CAP) {
    throw new Error(`文件 ${(totalSize / 1073741824).toFixed(1)}GB 超过提取上限 12GB（顺序扫描过大会挤占带宽过久）`);
  }
  const tracks = parseTracksFromBuffer(head.buf);
  const subTracks = tracks.filter(t => t.type === 17);
  if (!subTracks.length) throw new Error('未找到内嵌字幕轨');
  const target = wantedTrackNum != null
    ? subTracks.find(t => t.trackNum === wantedTrackNum)
    : subTracks[0];
  if (!target) throw new Error(`轨道 ${wantedTrackNum} 不是字幕轨`);
  if (!/^S_TEXT\/(UTF8|ASS|WEBVTT)$/i.test(target.codec || '')) {
    const isGraphic = /PGS|VOBSUB/i.test(target.codec || '');
    throw new Error(
      isGraphic
        ? `该字幕轨是 ${target.codec} 图形字幕（位图），无法转成文本——请使用外挂字幕：网盘分享目录里的同名 .srt/.ass 起播时会自动挂载，或手动打开本地字幕`
        : `该字幕轨为 ${target.codec || '未知编码'}，仅支持文字字幕（SRT/ASS/WebVTT）`
    );
  }
  const isAss = /ASS$/i.test(target.codec);
  if (isAss && opts.onBlocks) {
    const send = opts.onBlocks;
    opts = { ...opts, onBlocks: batch => send(batch.map(b => ({ ...b, text: assBody(b.text, true) }))) };
  }

  // 2) 收集目标轨字幕块：并行窗口扫描（大文件墙钟提速）→ 失败回退单连接顺序扫描
  let blocks = null;
  if (DBG) DBG('extract trackNum=' + target.trackNum + ' totalSize=' + totalSize);
  // 网盘分段代理会把超长 Range 截成短 206。需要整轨时通过可续接的连续流顺序读取。
  const scanUrl = opts.pan && opts.continuousUrl ? opts.continuousUrl : url;
  if (!opts.pan && totalSize && (totalSize >= PARALLEL_MIN_BYTES || opts.forceParallel)) {
    try {
      blocks = await scanParallelWindows(url, headers, target.trackNum, totalSize, opts);
    } catch (e) {
      opts.signal?.throwIfAborted();
      if (DBG) DBG('PAR fallback: ' + (e && e.message));
      blocks = null;   // 并行路任何异常（断流/超时）都退回顺序扫描，兜底不丢
    }
  }
  opts.signal?.throwIfAborted();
  if (blocks == null) blocks = await scanSequential(scanUrl, headers, target.trackNum, { ...opts, totalSize });

  blocks.sort((a, b) => a.ms - b.ms);
  // 重叠窗口会在边界区产出重复块：按 (时间, 文本) 双键去重（仅 ms 键会误杀同刻不同文本的合法相邻行）
  const clean = blocks.filter((b, i) => i === 0 || b.ms !== blocks[i - 1].ms || b.text !== blocks[i - 1].text);
  if (!clean.length) throw new Error('字幕轨为空或解析失败（可能为图形字幕）');

  let text;
  if (isAss) {
    text = '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
      clean.map((b, i) => {
        const end = i + 1 < clean.length ? clean[i + 1].ms : b.ms + 4000;
        const dur = Math.min(Math.max(500, end - b.ms), 10000);
        return `Dialogue: 0,${fmtAssTime(b.ms)},${fmtAssTime(b.ms + dur)},Default,,0,0,0,,${assBody(b.text).replace(/\r/g, '')}`;
      }).join('\n');
  } else {
    text = clean.map((b, i) => {
      const end = i + 1 < clean.length ? clean[i + 1].ms : b.ms + 4000;
      const dur = Math.min(Math.max(500, end - b.ms), 10000);
      return `${i + 1}\n${fmtSrtTime(b.ms)} --> ${fmtSrtTime(b.ms + dur)}\n${b.text.replace(/\r/g, '')}`;
    }).join('\n\n');
  }

  const out = { text, format: isAss ? 'ass' : 'srt', name: target.name, codec: target.codec, cues: clean.length };
  cache.set(key, { ...out, at: Date.now() });
  return out;
}

/**
 * 单连接顺序扫描（兜底路径）：从文件头走 Segment → Cluster → blocks。
 * 并行窗口扫描失败（结构怪异/找不到任何簇边界）时回退到这里。
 */
async function scanSequential(url, headers, trackNum, opts = {}) {
  const reader = new StreamReader(url, headers, opts.signal);
  const blocks = [];
  let flushed = 0, lastFlushAt = Date.now(), lastProgAt = 0;
  const rawConsume = makeBlockConsumer(trackNum, blocks);
  const consumeBlock = (payload, base) => {
    rawConsume(payload, base);
    // 批数或时间双条件推批：稀疏字幕不因凑不满一批而迟到
    if (opts.onBlocks && (blocks.length - flushed >= 24 || (blocks.length > flushed && Date.now() - lastFlushAt >= 1200))) {
      opts.onBlocks(blocks.slice(flushed));
      flushed = blocks.length;
      lastFlushAt = Date.now();
    }
    // consumeBlock 会对所有轨的块调用（轨过滤在 rawConsume 内部）：进度按时间节流
    if (opts.onProgress && reader.readBytes != null) {
      const now = Date.now();
      if (now - lastProgAt >= 400) { lastProgAt = now; opts.onProgress(reader.readBytes, opts.totalSize || 0); }
    }
  }

  try {
    // top level: skip EBML header, find Segment
    let segEl = null;
    while (true) {
      const el = await nextElement(reader);
      if (!el) break;
      if (el.id.equals(ID_SEGMENT)) { segEl = el; break; }
      if (el.size === 0) break;
      await reader.skip(el.size);
    }
    if (!segEl) throw new Error('未找到 Segment（文件结构异常）');

    let segRemaining = segEl.size; // 0 = unknown → till EOF
    if (DBG) DBG('SEQ start segment size=' + segEl.size);
    while (segRemaining > 0 || segRemaining === 0) {
      const el = await nextElement(reader);
      if (!el) { if (DBG) DBG('SEQ top EOF blocks=' + blocks.length); break; }
      const elTotal = el.headerLen + (el.size > 0 ? el.size : 0);
      if (segRemaining > 0 && elTotal > segRemaining) { untakeHeader(reader, el); break; } // corrupt sizing
      if (el.size === 0 && el.id[0] !== 0x1f) break;         // unknown size only sane for Cluster
      if (el.id[0] === 0x1f) {
        // Cluster: walk children inline
        let clusterBase = 0;
        let remaining = el.size; // may be 0 (unknown) → until next Cluster id or EOF
        let dbgN = 0;
        if (DBG) DBG('SEQ CL size=' + el.size + ' pos-ish');
        while (remaining > 0 || remaining === 0) {
          const cel = await nextElement(reader);
          if (!cel) { if (DBG) DBG('SEQ CL child EOF rem=' + remaining); break; }
          // 已知大小簇的子元素恰好加满时，下一个簇头即顶层边界——不 break 会把
          // 后续所有簇当「子元素」整簇 skip 掉，只剩第一个簇里的字幕
          // （cel 的 header 已被 nextElement 消费，必须退回，否则下一簇从体中解析）
          if (remaining === 0 && cel.id[0] === 0x1f) { if (DBG) DBG('SEQ CL exit exact'); untakeHeader(reader, cel); break; }
          const celTotal = cel.headerLen + (cel.size > 0 ? cel.size : 0);
          if (remaining > 0 && celTotal > remaining) { if (DBG) DBG('SEQ CL exit overrun id=' + cel.id.toString('hex') + ' rem=' + remaining); untakeHeader(reader, cel); break; }
          if (DBG && (dbgN++ < 4 || cel.id[0] === 0xa0 || cel.id[0] === 0xa3)) DBG('SEQ child id=' + cel.id.toString('hex') + ' size=' + cel.size + ' rem=' + remaining);
          if (cel.id[0] === 0xe7 && cel.size > 0 && cel.size <= 8) { // Timecode
            if (!(await reader.need(cel.size))) break;
            const tc = reader.take(cel.size);
            clusterBase = tc.readUIntBE(0, tc.length);
          } else if ((cel.id[0] === 0xa3) && cel.size > 0 && cel.size <= 8 * 1024 * 1024) { // SimpleBlock
            if (!(await reader.need(cel.size))) break;
            consumeBlock(reader.take(cel.size), clusterBase);
          } else if (cel.id[0] === 0xa0 && cel.size > 0) { // BlockGroup
            let gRemaining = cel.size;
            while (gRemaining > 0) {
              const gel = await nextElement(reader);
              if (!gel) break;
              const gelTotal = gel.headerLen + (gel.size > 0 ? gel.size : 0);
              if (gelTotal > gRemaining) { untakeHeader(reader, gel); break; }
              if (gel.id[0] === 0xa1 && gel.size > 0 && gel.size <= 8 * 1024 * 1024) { // Block
                if (!(await reader.need(gel.size))) break;
                consumeBlock(reader.take(gel.size), clusterBase);
              } else if (gel.size === 0) {
                break;
              } else {
                await reader.skip(gel.size);
              }
              gRemaining -= gelTotal;
            }
            if (gRemaining > 0) await reader.skip(gRemaining); // trailing garbage guard
          } else if (cel.size === 0) {
            break; // unknown-size child — bail out of cluster
          } else {
            await reader.skip(cel.size);
          }
          if (remaining > 0) remaining -= celTotal;
        }
        if (remaining > 0) await reader.skip(remaining);
      } else if (el.size === 0) {
        break;
      } else {
        await reader.skip(el.size);
      }
      if (segRemaining > 0) {
        segRemaining -= elTotal;
        if (segRemaining === 0) break;
      }
      // segEl.size===0（未知大小，ffmpeg 类 muxer 常见）：循环到 EOF——
      // 此前写成 `if (segRemaining===0) break` 会把未知大小误判为扫完，
      // 第一个 Cluster 走完就断（字幕全部丢只剩第一条）
      // guard: if the next bytes look like a new top-level EBML/Segment, stop
      if (segEl.size === 0 && reader.buf.length >= 4 &&
          reader.buf[0] === 0x1a && reader.buf[1] === 0x45) break;
    }
  } finally {
    if (opts.onBlocks && blocks.length > flushed) opts.onBlocks(blocks.slice(flushed));
    reader.destroy();
  }
  return blocks;
}

module.exports = { extractSubtitleTrack, readVintMarker };
