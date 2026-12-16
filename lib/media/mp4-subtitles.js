'use strict';
const { fetchRange, formatTime } = require('./subtitle-utils');

/* ================================================================
 * MP4 内嵌文字字幕提取（tx3g / stpp→VTT）
 * MP4 把字幕样本存在 stbl 样本表里（stts/stsz/stsc/stco|co64），
 * 与 A/V 交错在 mdat。策略：解析 moov 拿到样本偏移表，
 * 按偏移分批 Range 拉取（每批 ≤512KB），解码 tx3g 文本，
 * 输出 WebVTT（Chromium video 原生可挂）。
 * ================================================================ */

/** 遍历 buffer 里的直接子 box（跳过 container 头） */
function* mp4Boxes(buf, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const btype = buf.slice(p + 4, p + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = Number(buf.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) {
      // 截断时保留「声明尺寸」而非窗口剩余长度——mp4FindMoov 依据它做
      // 精确补拉；实测夸克转码 moov 2.6MB 超 1MB 头窗口时，被改写成
      // 窗口长度后补拉仍只有 1MB，字幕 trak（在 moov 尾部）永远读不到
      const declared = (size >= hdr && Number.isSafeInteger(size)) ? size : end - p;
      yield { btype, off: p, size: declared, hdr, truncated: true };
      return;
    }
    yield { btype, off: p, size, hdr };
    p += size;
  }
}

/** 在 buf 中找第一个路径为 path（如 ['moov','trak','mdia']）的 container 子 box 内容范围 */
function mp4Find(buf, start, end, path) {
  let cur = [start, end];
  for (let i = 0; i < path.length; i++) {
    const want = path[i];
    let found = null;
    for (const b of mp4Boxes(buf, cur[0], cur[1])) {
      if (b.btype === want) { found = [b.off + b.hdr, b.off + b.size]; break; }
    }
    if (!found) return null;
    cur = found;
  }
  return cur;
}

const mp4FmtTime = ms => formatTime(ms, 'vtt');

/** 解析一条字幕 trak 的样本表。返回 {codec, timescale, samples:[{off,size,ticks}]} */
function parseMp4SubTrak(moov, trakRange, trackId, diagnostic) {
  // tkhd: track id（version 0 偏移 12+4，version 1 偏移 20+8）
  for (const trak of mp4Boxes(moov, trakRange[0], trakRange[1])) {
    if (trak.btype !== 'trak') continue;
    const tkhdR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['tkhd']);
    if (!tkhdR) continue;
    const ver = moov[tkhdR[0]];
    const tid = ver === 1 ? moov.readUInt32BE(tkhdR[0] + 20) : moov.readUInt32BE(tkhdR[0] + 12);
    if (trackId != null && tid !== trackId) continue;
    // hdlr 类型
    const hdlrR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['mdia', 'hdlr']);
    if (!hdlrR) continue;
    const hdlrType = moov.slice(hdlrR[0] + 8, hdlrR[0] + 12).toString('latin1');
    if (hdlrType !== 'sbtl' && hdlrType !== 'text' && hdlrType !== 'subt') continue;
    // mdhd 时基
    const mdhdR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['mdia', 'mdhd']);
    if (!mdhdR) continue;
    const mv = moov[mdhdR[0]];
    // mdhd v1 布局：ver/flags(4)+creation(8)+modification(8) → timescale @20，
    // duration @24（64 位）。此前 v1 误用偏移 24（读到 duration 高位=0），
    // 兜底 1000 与转码器实际 timescale=1000000 不符 → 字幕时间轴放大
    // 1000 倍（首条 16:41 实为 1 分钟），前段永远无字幕可显示
    const timescale = moov.readUInt32BE(mdhdR[0] + (mv === 1 ? 20 : 12));
    // stbl
    const stblR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['mdia', 'minf', 'stbl']);
    if (!stblR) continue;
    const info = parseMp4Stbl(moov, stblR, diagnostic);
    if (!info) continue;
    info.timescale = timescale || 1000;
    return info;
  }
  return null;
}

/** 解析 stbl 样本表 → 绝对文件偏移 + 毫秒时间戳 */
function parseMp4Stbl(moov, stblR, diagnostic) {
  const S = stblR[0], E = stblR[1];
  let stsd = null, stts = null, stsz = null, stsc = null, stco = null, co64 = null;
  for (const b of mp4Boxes(moov, S, E)) {
    if (b.btype === 'stsd') stsd = b;
    else if (b.btype === 'stts') stts = b;
    else if (b.btype === 'stsz') stsz = b;
    else if (b.btype === 'stsc') stsc = b;
    else if (b.btype === 'stco') stco = b;
    else if (b.btype === 'co64') co64 = b;
  }
  if (!stsd || !stts || !stsz || !stsc || (!stco && !co64)) return null;

  // stsd 首条目四字符码
  const stsdPayload = stsd.off + stsd.hdr + 4;   // version/flags + entry_count
  const firstEntry = stsdPayload + 4;
  if (firstEntry + 8 > stsd.off + stsd.size) return null;
  const codec = moov.slice(firstEntry + 4, firstEntry + 8).toString('latin1');
  if (!['tx3g', 'stpp', 'wvtt', 'text'].includes(codec)) {
    // 记下被拒的编码（mp4s=vobsub 图形字幕等），供上层给出准确原因
    diagnostic.rejectedCodec = codec;
    return null;
  }

  // 计数字段一律钳制：损坏/敌意 moov 声明 0xFFFFFFFF 条目会按声明值
  // 展开数组/循环（主进程内数 GB 分配或 40 亿次空转），封顶到缓冲区
  // 实际可容纳的条目数与硬上限
  const MAX_ENTRIES = 4_000_000;
  const bufEntries = (payload, entrySize) => Math.max(0, Math.floor((moov.length - payload) / entrySize));

  // stts: (count,delta) 对
  const sttsPayload = stts.off + stts.hdr + 4;
  const sttsCount = Math.min(moov.readUInt32BE(sttsPayload), bufEntries(sttsPayload + 4, 8), MAX_ENTRIES);
  const times = [];
  for (let i = 0; i < sttsCount; i++) {
    const cnt = moov.readUInt32BE(sttsPayload + 4 + i * 8);
    const delta = moov.readUInt32BE(sttsPayload + 8 + i * 8);
    const take = Math.min(cnt, MAX_ENTRIES - times.length);
    for (let j = 0; j < take; j++) times.push(delta);
    if (times.length >= MAX_ENTRIES) break;
  }

  // stsz: 逐样本大小
  const stszPayload = stsz.off + stsz.hdr + 4;
  const uniform = moov.readUInt32BE(stszPayload);
  const nSamples = Math.min(moov.readUInt32BE(stszPayload + 4),
    uniform ? MAX_ENTRIES : bufEntries(stszPayload + 8, 4), MAX_ENTRIES);
  const sizes = new Array(nSamples);
  for (let i = 0; i < nSamples; i++) {
    sizes[i] = uniform || moov.readUInt32BE(stszPayload + 8 + i * 4);
  }

  // stsc: sample→chunk 映射
  const stscPayload = stsc.off + stsc.hdr + 4;
  const stscCount = Math.min(moov.readUInt32BE(stscPayload), bufEntries(stscPayload + 4, 12));
  const runs = [];
  for (let i = 0; i < stscCount; i++) {
    runs.push({
      firstChunk: moov.readUInt32BE(stscPayload + 4 + i * 12),
      perChunk: moov.readUInt32BE(stscPayload + 8 + i * 12),
    });
  }

  // stco / co64: chunk 绝对偏移（相对原文件起点）
  const is64 = !!co64 && !stco;
  const coBox = stco || co64;
  const coPayload = coBox.off + coBox.hdr + 4;
  const chunkCount = Math.min(moov.readUInt32BE(coPayload), bufEntries(coPayload + 4, is64 ? 8 : 4));
  const chunkOffs = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    chunkOffs[i] = is64
      ? Number(moov.readBigUInt64BE(coPayload + 4 + i * 8))
      : moov.readUInt32BE(coPayload + 4 + i * 4);
  }

  // 组装 sample 绝对偏移（文件坐标）
  const samples = [];
  let chunk = 0, inChunk = 0, chunkPos = 0, run = 0, ticks = 0;
  for (let i = 0; i < nSamples && i < times.length; i++) {
    while (run + 1 < runs.length && chunk + 1 >= runs[run + 1].firstChunk) run++;
    const per = runs[run].perChunk;
    if (inChunk >= per) {
      chunk++; inChunk = 0;
      while (run + 1 < runs.length && chunk + 1 >= runs[run + 1].firstChunk) run++;
      chunkPos = 0;
    }
    if (chunk >= chunkCount) break;
    const base = chunkOffs[chunk] + chunkPos;
    samples.push({ off: base, size: sizes[i], ticks });
    ticks += times[i];
    chunkPos += sizes[i];
    inChunk++;
  }
  return { codec, samples };
}

/** 解码单条 tx3g 样本 → 纯文本 */
function decodeTx3g(buf) {
  const out = [];
  let p = 0;
  while (p + 2 <= buf.length) {
    const len = buf.readUInt16BE(p);
    p += 2;
    if (p + len > buf.length) break;
    let text = buf.slice(p, p + len).toString('utf8').replace(/\r?\n/g, ' ').trim();
    // tx3g 内嵌样式码有时混进文本——剔除 C0 控制符外的常见 0x1B 转义
    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
    if (text) out.push(text);
    p += len;
  }
  return out.join('\n');
}

/** 解码 stpp（TTML/XML）样本 → 纯文本 */
function decodeStpp(buf) {
  const xml = buf.toString('utf8');
  const texts = [...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map(m => m[1]);
  const t = (texts.length ? texts : [xml]).join(' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
  return t;
}

/** MP4 字幕轨提取主入口 */
async function extractMp4SubtitleTrack(url, headers, wantedTrackId, headFetch, opts = {}) {
  // moov 定位三段式：① 头部完整（faststart 小 moov）② 头部截断（faststart
  // 大 moov——4K 多轨文件的 moov 常超 1MB，按声明尺寸精确补拉）③ 尾部
  // （网盘原盘常见，mdat 前后找，校验首子盒防媒体数据假阳性）
  const cancel = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, cancel.signal]) : cancel.signal;
  let moovBuf = null;
  const head = headFetch.buf;
  const m = mp4FindMoov(head);
  if (m && m.complete) {
    moovBuf = m.buf;
  } else if (m && !m.complete && m.size <= 64 * 1024 * 1024) {
    // 头部找到 moov 盒头但整个盒超出 head 窗口：按尺寸精确拉取

    const r = await fetchRange(url, headers, m.off, m.off + m.size - 1, 60000, signal);
    if (r.buf.length < m.size) throw new Error('moov 拉取不完整（上游中断）');
    moovBuf = r.buf.slice(0, m.size);
  } else {
    const totalSize = headFetch.headers['content-range']
      ? Number(String(headFetch.headers['content-range']).split('/')[1])
      : Number(headFetch.headers['content-length'] || 0);
    if (!totalSize) throw new Error('无法确定文件大小（提取 MP4 字幕需要 Range 支持）');
    // moov 在尾部：拉最后 16MB，从前往后找第一个结构合法的 'moov' 盒
    const tailStart = Math.max(0, totalSize - 16 * 1024 * 1024);
    const tail = await fetchRange(url, headers, tailStart, totalSize - 1, 60000, signal);
    if (tail.buf.length < 64) throw new Error('尾部数据异常（链接可能已过期或并发受限），请重新播放后再试');
    const cand = mp4FindMoov(tail.buf);
    if (!cand) throw new Error('未找到 moov（该 MP4 无内嵌字幕或结构不标准）');
    // mp4FindMoov 返回的是「tail.buf 内」的相对偏移（两条路径都是）——
    // 必须加 tailStart 才是文件绝对偏移；旧实现直接当绝对值用，负的
    // moovOffInTail 使 slice 钳制成空缓冲，>32MB 非 faststart 文件必失败
    const moovFileAbs = tailStart + cand.off;
    if (cand.off + cand.size <= tail.buf.length) {
      // moov 完整落在 tail 窗口内：直接从缓冲切出
      moovBuf = tail.buf.slice(cand.off, cand.off + cand.size);

    } else {
      // moov 跨出 tail 窗口起点：按绝对偏移精确拉取
      const r = await fetchRange(url, headers, moovFileAbs, moovFileAbs + cand.size - 1, 60000, signal);
      if (r.buf.length < cand.size) throw new Error('moov 拉取不完整（上游中断）');
      moovBuf = r.buf.slice(0, cand.size);

    }
  }

  // 找目标字幕 trak
  const moovR = [0, moovBuf.length];
  const moovBox = mp4Find(moovBuf, 0, moovBuf.length, ['moov']);  // buf 本身就是 moov 内容
  const scope = moovBox || moovR;
  const diagnostic = {};
  const find = id => parseMp4SubTrak(moovBuf, scope, id, diagnostic);
  const trak = (wantedTrackId != null && find(wantedTrackId)) || find(null);
  if (!trak) {
    const rej = diagnostic.rejectedCodec;
    if (rej === 'mp4s' || rej === 'subp') {
      throw new Error('该字幕轨是图形字幕（vobsub），暂不支持提取；可换原盘线路（如 夸克原画）或使用本地/URL 字幕');
    }
    throw new Error('该文件没有可提取的内嵌文字字幕（转码线路如 夸克极速/百度高清 会在转码时剥离原盘字幕）。请切换到原盘线路（夸克原画 等）再点提取，或使用本地/URL 字幕');
  }

  // 分批拉样本（按偏移排序，连续段合并 ≤512KB）
  const samples = trak.samples.filter(s => s.size > 0).sort((a, b) => a.off - b.off);
  if (!samples.length) throw new Error('该字幕轨没有样本');
  const BATCH = 512 * 1024, GAP = 256 * 1024;
  const groups = [];
  for (const s of samples) {
    const g = groups[groups.length - 1];
    if (g && s.off - (g.end) <= GAP && (s.off + s.size - g.start) <= BATCH) {
      g.end = s.off + s.size;
      g.items.push(s);
    } else {
      groups.push({ start: s.off, end: s.off + s.size, items: [s] });
    }
  }
  // 组内样本绝对偏移 → 相对组 buffer 偏移；decode → VTT cues
  const tScale = trak.timescale || 1000;
  // 按组独立取样、按时间顺序解码，网盘并发数低于普通直连。
  const decode = ['tx3g', 'text'].includes(trak.codec) ? decodeTx3g : decodeStpp;
  const results = new Array(groups.length);
  let next = 0;
  async function worker() {
    while (next < groups.length) {
      signal.throwIfAborted();
      const gi = next++;
      const g = groups[gi];
      // 组拉取自动重试一次：CDN 偶发限流/断流不应让整次提取报废
      let r = null;
      for (let att = 0; att < 2 && !r; att++) {
        if (att) await new Promise((rr) => setTimeout(rr, 800));
        try { r = await fetchRange(url, headers, g.start, g.end - 1, 45000, signal); }
        catch (e) { if (signal.aborted || att === 1) throw e; }
      }
      // 个别服务器不支持 Range（返回 200 全量）：按绝对偏移从全量里切
      let body = r.buf;
      if (r.status === 200 && g.start > 0 && body.length >= g.end) body = body.slice(g.start, g.end);
      // 只解码一次，按组保留文本；及时释放每段可能长达 512 KiB 的媒体 Buffer。
      const part = [];
      for (const sample of g.items) {
        const rel = sample.off - g.start;
        const text = decode(body.subarray(rel, rel + sample.size));
        if (text) part.push({ ms: sample.ticks * 1000 / tScale, text });
      }
      results[gi] = part;
      if (part.length) opts.onBlocks?.(part);
    }
  }
  // 网盘视频和字幕共用后端连接，限制同时读取的字幕批次。
  const concurrency = Math.min(opts.pan ? 2 : 8, groups.length);
  try { await Promise.all(Array.from({ length: concurrency }, worker)); }
  catch (err) { cancel.abort(); throw err; }
  const cues = results.flat();
  if (!cues.length) throw new Error('字幕样本解码为空');
  let vtt = 'WEBVTT\n\n';
  for (let i = 0; i < cues.length; i++) {
    const start = cues[i].ms;
    const end = i + 1 < cues.length ? cues[i + 1].ms : start + 4000;
    vtt += `${mp4FmtTime(start)} --> ${mp4FmtTime(Math.min(end, start + 12000))}\n${cues[i].text}\n\n`;
  }
  return { text: vtt, format: 'vtt', name: `MP4 内嵌 ${trak.codec} 字幕（${cues.length} 条）`, cues: cues.length };
}

/** 在 buffer 里找 moov 盒（从前往后，校验首子盒防媒体数据假阳性）。
 * 返回 { off: 文件绝对偏移(盒起点), size, hdr, buf(盒内容,仅完整时), complete }。
 * 头部窗口：盒头在窗口内即算找到（截断由调用方精确补拉）；
 * 尾部窗口：盒必须完整落在窗口内才算（截断无法可信校验）。 */
function mp4FindMoov(buf, allowTruncated = true) {
  // 先按顶层 box 结构走（头部窗口的常规路径）
  for (const b of mp4Boxes(buf, 0, buf.length)) {
    if (b.btype === 'moov') {
      const complete = !b.truncated && b.off + b.size <= buf.length;
      if (complete) return { off: b.off, size: b.size, hdr: b.hdr, buf: buf.slice(b.off + b.hdr, b.off + b.size), complete: true };
      if (allowTruncated) return { off: b.off, size: b.size, hdr: b.hdr, buf: null, complete: false };
      return null;
    }
    if (b.truncated) break;
  }
  // 结构化失败 → 字节扫描兜底（尾部窗口可能从盒中间开始）：
  // 从前往后找 'moov' 魔数，要求前面 4 字节是合法尺寸且首子盒是 mvhd/trak
  const MOOV = Buffer.from('moov');
  let idx = 0;
  while ((idx = buf.indexOf(MOOV, idx)) !== -1) {
    if (idx >= 4) {
      const boxOff = idx - 4;
      const size = buf.readUInt32BE(boxOff);
      if (size >= 8 && size <= 64 * 1024 * 1024 && boxOff + size <= buf.length) {
        const childType = buf.slice(idx + 8, idx + 12).toString('latin1');
        if (childType === 'mvhd' || childType === 'trak') {
          return { off: boxOff, size, hdr: 8, buf: buf.slice(boxOff + 8, boxOff + size), complete: true };
        }
      }
    }
    idx += 1;
  }
  return null;
}

module.exports = { extractMp4SubtitleTrack, mp4Boxes, mp4Find };
