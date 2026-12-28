const { streamURL, CONT_DEBUG, contDbg, isBackendProxyStreamUrl } = require('./runtime');
const { pushStreamCache } = require('./stream-cache');

// 供 libmpv、FFmpeg 和下载使用的可定位连续流。
// rawBackendStream 把开式 Range 改写成 2MB 有界响应（防推流会话 wedge），Chromium
// 对短 206 会自动续要下一段；ffmpeg 则把「未到文件尾就 EOF」当 I/O 错误直接退出
// （Stream ends prematurely → Error demuxing input）——本地音频解码因此无声。
// 本路由把一串有界自请求（/api/stream：与正常播放同路径，每段完整结束、从不
// 中止）拼成一条连续的可寻址响应，对 ffmpeg 而言就是一个完整文件。
// 首次探测先验证文件总长；已知大小的网盘定位可以直接并行。顺播按 CONT_AHEAD 预读。
// 下游背压时暂停读上游，内存有界
const CONT_CHUNK = 4 * 1024 * 1024;        // 每段自请求字节数
const CONT_CHUNK_SMALL = 512 * 1024;       // 链首 2MB 内用小段
const CONT_PROBE_ZONE = 2 * 1024 * 1024;
const CONT_AHEAD = 3;                      // 常规顺播并发上限
const SEEK_CHUNK = 2 * 1024 * 1024;
const SHORT_CHUNK = 1024 * 1024;
const SEEK_WINDOW = 16 * SHORT_CHUNK;
const BAIDU_SEEK_SLOTS = 6; // 6 × 2 MiB，与顺播的 3 × 4 MiB 在途字节上限相同
const CONT_MAX_RETRY = 3;                  // 断流重试轮数上限
const SEEK_GAP_MS = 2000;                 // 已提交的百度定位，队首停滞且后段已到时提前补缺口
const CONT_STALL_MS = 30000;               // 已到响应头的段零字节停摆阈值（与推流看门狗一致）

// 只给已识别的网盘原画使用有界的并发预读。直链的总长由本次播放先前
// 收到的 206 确认。不会把任意站点或直播当成可定位的文件。
function nativeSession(req,target,range) {
  if (req.headers['x-tvbox-native']!=='1' || !range || range[2]) return null;
  const u=new URL(target);
  const internal=isBackendProxyStreamUrl(target);
  const provider=internal ? /^\/spider\/[^/]+\/(?:\d+\/)?proxy\/(baidu|quark|uc)\//i.exec(u.pathname)?.[1] :
    req.headers['x-tvbox-drive'];
  if(!['baidu','quark','uc'].includes(provider)) return null;
  const key=internal ? u.pathname+u.search : null;
  const prior=key && pushStreamCache.get(key);
  const start=Number(range[1]);
  const size=prior?.total || Number(req.headers['x-tvbox-length']);
  const known=Number.isSafeInteger(size) && size>start && start>0;
  const playback=new URL(req.url,'http://localhost').searchParams.get('playback');
  return {
    direct:provider==='baidu' && !!prior?.directRange, slots:4, quick:0,
    key, provider, playback: /^[a-z0-9.-]{1,96}$/i.test(playback||'') ? playback : 'native',
    total:known ? size : 0,
    etag:known ? prior?.etag || null : null, modified:known ? prior?.modified || null : null,
    jump:known && start>=CONT_PROBE_ZONE && size-start>CONT_PROBE_ZONE,
    cooldownUntil:prior?.cooldownUntil || 0,
    get limited() { return this.cooldownUntil>Date.now(); }
  };
}

function segmentSize(c) {
  if (c.window) return c.window.chunkSize;
  const offset=c.nextStart-c.cliStart;
  if (c.native && !c.native.limited) {
    if (c.native.provider==='quark') return offset===0 && !c.native.jump ? CONT_CHUNK_SMALL : SHORT_CHUNK;
    if (c.native.provider==='uc') return offset<SEEK_WINDOW ? SHORT_CHUNK : CONT_CHUNK;
    if (c.native.provider==='baidu') {
      if (!c.nextStart) return CONT_CHUNK_SMALL;
      // Exact streaming ranges have no block padding. Split the first
      // few MiB between connections so a slow first connection cannot
      // hold up a full 2-4 MiB segment. Keep subsequent requests aligned.
      if (c.native.direct) {
        const unit=offset<2*SHORT_CHUNK ? CONT_CHUNK_SMALL :
          offset<8*SHORT_CHUNK || c.native.slots>6 ? SHORT_CHUNK : SEEK_CHUNK;
        const part=unit-c.nextStart%unit;
        return part<128*1024 ? part+unit : part;
      }
      // 百度引擎把区间向外扩展成整 MiB。精确保留起点，只收短首段的
      // 末尾，让后续请求落在块边界上，避免相邻段重复取同一块。
      const unit = !c.nextStart || (c.native.jump && offset<SEEK_WINDOW) ? SEEK_CHUNK : CONT_CHUNK;
      return unit - c.nextStart % SHORT_CHUNK;
    }
  }
  return offset<CONT_PROBE_ZONE ? CONT_CHUNK_SMALL : CONT_CHUNK;
}

// 段（seg）：{ start, end, parts, bytes, sent, done, failed, lastByteAt, pres, creq }。
// 按入队顺序交付：只有队首段边收边发（sent 可 >0），其余段囤到轮到自己
function contSeg(start, end) {
  return { start, end, parts: [], bytes: 0, sent: 0, done: false, failed: false, retries: 0, lastByteAt: 0, pres: null, creq: null };
}
function contDropSeg(seg) {
  clearTimeout(seg.retryTimer);
  try { seg.creq?.destroy(); } catch (e) {}
  try { seg.pres?.destroy(); } catch (e) {}
}
// 应交付的最后一字节（含）
function contLimitEnd(c) {
  const byClient = c.cliEnd != null ? c.cliEnd : Infinity;
  return c.total ? Math.min(byClient, c.total - 1) : byClient;
}
// 收尾：交付完成，或上游失败——头已发则截断收尾（下游报 EOF 错误退出，渲染层续拉）
function contEnd(c, why) {
  if (c.finished) return;
  c.finished = true;
  if (CONT_DEBUG) contDbg(`end why=${why || 'complete'} headSent=${c.headSent} nextStart=${c.nextStart} total=${c.total} active=${c.active.map((s) => `${s.start}-${s.end}(sent ${s.sent}, got ${s.bytes}${s.failed ? ',failed' : ''}${s.done ? ',done' : ''})`).join(' ')}`);
  clearInterval(c.watchdog);
  for (const s of c.active) contDropSeg(s);
  c.active.length = 0;
  if (c.headSent) {
    if (why) c.res.destroy();
    else if (!c.res.writableEnded) c.res.end();
    return;
  }
  if (why) {
    c.res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return c.res.end('Proxy Error: ' + why);
  }
  c.res.writeHead(416, { 'Content-Type': 'text/plain', 'Content-Range': `bytes */${c.total || '*'}`, 'Access-Control-Allow-Origin': '*' });
  c.res.end();
}
// 按序把队首段囤的数据写给下游，队首段发完即出队。
// 后到的段常比队首段先囤好数据（命中缓存零延迟 / 各段到达先后不一），所以每次
// 段状态变化（到达/失败/补发/drain）都必须走到这里，不能只靠后续 data 事件带动
function contFlush(c) {
  if (c.hold || !c.headSent || c.backpressured || c.finished || c.clientGone) return;
  for (;;) {
    const head = c.active[0];
    if (head && head.done && !head.parts.length) { c.active.shift(); continue; }
    if (head?.retryWhenFirst) {
      head.retryWhenFirst();
      head.retryWhenFirst = null;
      break;
    }
    if (!head || !head.parts.length) break;
    const part = head.parts.shift();
    head.sent += part.length;
    if (!c.res.write(part)) {
      // 下游读得慢：停止写，drain 后续写。不暂停在途的上游响应——暂停超过 keep-alive
      // 超时会被网关自己掐断（实测拖动后偶发断声 6s）；在途段照常收完囤在内存里
      c.backpressured = true;
      return;
    }
  }
  if (c.active.length) return;
  // 囤积的段已全部写出。在途段此时可能都已收完（全是缓存命中时几段瞬间到齐，而
  // 下游还在背压）——drain 之后不再有段事件来带动补发，必须在这里接上，否则整条
  // 流永久停摆（实测快进起播约半数概率无声）
  if (c.nextStart > contLimitEnd(c)) return contEnd(c, '');
  contFill(c);
}
// 定位后的短段可能乱序返回。允许最多两段已完成数据排队，释放网络请求
// 槽位给后续内容，避免慢段到达后又要等下一批。背压和限流时禁止扩窗。
function contFill(c) {
  if (c.finished || c.clientGone || c.passthrough || c.backpressured || c.res.destroyed) return;
  let maxActive = 1;
  if (!c.native?.limited) {
    if (c.total && (c.warmed || c.native?.jump)) maxActive = c.ahead;
    else if (c.native && c.headSent && c.total>c.cliStart+CONT_PROBE_ZONE) maxActive = 2;
  }
  const jump=c.native?.jump && !c.native.limited;
  const waiting=jump ? Math.min(2,c.active.filter(seg=>seg.done).length) : 0;
  // A drag may prepare a few complete ranges, but cannot pump an entire
  // movie while the pointer is down. The response remains in the normal
  // ordered queue until the native reader asks for this exact offset.
  const limit=c.hold ? Math.min(contLimitEnd(c),c.hold.end) : contLimitEnd(c);
  while (c.nextStart <= limit) {
    const near=jump && c.nextStart-c.cliStart<SEEK_WINDOW;
    const slots=near && c.native.provider==='baidu' ? BAIDU_SEEK_SLOTS : maxActive;
    const direct=c.native?.direct && !c.native.limited;
    // A completed out-of-order range releases its connection immediately.
    // Cap both open requests and queued data, including shortened ranges.
    const headPhase=c.nextStart-c.cliStart<4*SHORT_CHUNK;
    const connections=headPhase ? Math.min(c.native?.slots||1,4) : c.native?.slots;
    const capacity=direct ? connections+Math.min(2,c.active.filter(s=>s.done).length)
      : slots + (near ? waiting : 0);
    if (c.active.length >= capacity) break;
    const size = segmentSize(c);
    const end = Math.min(c.nextStart + size, limit + 1) - 1;
    if (direct && c.active.length && end-c.active[0].start+1>12*SHORT_CHUNK) break;
    const seg = contSeg(c.nextStart, end);
    c.nextStart = end + 1;
    c.active.push(seg);
    contIssue(c, seg);
  }
}
function contPump(c) {
  contFill(c);
  contFlush(c);
}
function contIssue(c, seg) {
  seg.failed = false;
  seg.lastByteAt = 0;
  seg.requestedAt=Date.now();
  const near=c.native?.provider==='baidu' && c.native.jump && seg.start-c.cliStart<SEEK_WINDOW;
  const flags=c.hold ? '&preview=1' : near ? '&seeknear=1' : '';
  const request = seg.creq = require('../../lib/transport').get(c.loopUrl + flags, { headers: { range: `bytes=${seg.start}-${seg.end}` } }, (pres) => {
    if (request !== seg.creq) return pres.destroy();
    seg.pres = pres;
    if (c.finished || c.clientGone) { pres.destroy(); return; }
    if (CONT_DEBUG) contDbg(`[${c.id}] resp head ${seg.start}-${seg.end} status=${pres.statusCode}`);
    contSegHead(c, seg, pres);
  });
  request.on('error', (e) => {
    if (request !== seg.creq) return;
    if (CONT_DEBUG) contDbg(`[${c.id}] req err ${seg.start}-${seg.end} ${e.message}`);
    contSegFail(c, seg, 'loopback ' + e.message);
  });
}
// 首段响应头 → 回客户端响应头：声明整段剩余长度，下游看到的是一条完整文件流
function contSendHead(c, pres, code, cr) {
  const base = {
    'Content-Type': pres.headers['content-type'] || 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
  };
  if (code === 200) {
    // 上游无视 Range：直通全量，不拼接
    c.passthrough = true;
    if (pres.headers['content-length']) base['Content-Length'] = pres.headers['content-length'];
    c.res.writeHead(200, base);
  } else if (c.total) {
    const endOff = contLimitEnd(c);
    if (c.cliStart > endOff) return false;   // 客户端起点越界
    c.res.writeHead(c.isRange ? 206 : 200, {
      ...base,
      ...(c.isRange ? { 'Content-Range': `bytes ${c.cliStart}-${endOff}/${c.total}` } : {}),
      'Content-Length': String(endOff - c.cliStart + 1),
      'Accept-Ranges': 'bytes'
    });
  } else {
    // 总长未知：沿用上游 Content-Range（无总长的流本就无法寻址），读到短响应为止
    if (c.isRange && cr) base['Content-Range'] = cr;
    c.res.writeHead(c.isRange ? 206 : 200, base);
  }
  c.headSent = true;
  return true;
}
// 段响应头：校验对齐、得知总长，首段据此回客户端响应头
function contSegHead(c, seg, pres) {
  const code = pres.statusCode;
  const cr = pres.headers['content-range'] || '';
  const cm = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr);
  // 上游无视 Range：起始段直通全量；带偏移的段对不上（下游按偏移读会错位）
  if (code === 200 && (seg.start > 0 || c.headSent)) return contSegFail(c, seg, 'no range support');
  if (code !== 200 && code !== 206) return contSegFail(c, seg, 'upstream ' + code);
  if (code === 206 && (!cm || Number(cm[1]) !== seg.start || Number(cm[2]) < seg.start ||
      (cm[3] !== '*' && (Number(cm[2]) >= Number(cm[3]) || (c.total && c.total !== Number(cm[3])))))) {
    return contSegFail(c, seg, 'range misalign');
  }
  if (c.window || c.native?.total || c.preparedVersion) {
    // 缓冲中的后段可能先到，只能用首段的响应头回复播放器。
    const { etag, modified, total } = c.window || c.preparedVersion || c.native;
    if (!cm || Number(cm[3]) !== total || Number(cm[2]) > seg.end ||
        (etag && pres.headers.etag !== etag) || (modified && pres.headers['last-modified'] !== modified)) {
      return contSegFail(c, seg, 'range changed');
    }
  }
  if (cm && /^\d+$/.test(cm[3])) c.total = Number(cm[3]);
  if (c.warm && !c.headSent && c.total && pres.headers['x-tvbox-cache']) {
    c.preparedVersion = { total: c.total, etag: pres.headers.etag, modified: pres.headers['last-modified'] };
  }
  if (c.native && c.total) {
    c.native.total=c.total;
    if (c.native.provider==='baidu' && pres.headers['x-tvbox-range-ms']!=null) {
      const n=c.native;
      n.direct=true;
      // Count network timings only. Cached ranges must not raise the
      // connection limit. Reduce it once per slow batch, then ramp back.
      const ms=Number(pres.headers['x-tvbox-range-ms']);
      if(ms>=1800){
        n.quick=0;
        if(!n.reducedAt || Date.now()-n.reducedAt>2000){
          n.slots=Math.max(2,n.slots-1);
          n.reducedAt=Date.now();
        }
      } else if(ms<600 && ++n.quick>=4) {
        n.quick=0;
        n.slots=Math.min(10,n.slots+1);
      }
    }
    c.native.etag ||= pres.headers.etag;
    c.native.modified ||= pres.headers['last-modified'];
  }
  if (code === 200) seg.end = Infinity;
  if (!c.headSent && c.active[0] === seg) {
    if (c.total && c.cliStart > contLimitEnd(c)) {
      // 客户端起点越界
      c.finished = true;
      clearInterval(c.watchdog);
      contDropSeg(seg);
      c.res.writeHead(416, { 'Content-Type': 'text/plain', 'Content-Range': `bytes */${c.total}`, 'Access-Control-Allow-Origin': '*' });
      return c.res.end();
    }
    if (!contSendHead(c, pres, code, cr)) return;
  }
  seg.lastByteAt = Date.now();
  contPump(c);   // 得知总长 → 放开并发段
  pres.on('data', (d) => {
    if (seg.pres !== pres || seg.done || seg.failed || c.finished || c.clientGone) return;
    seg.lastByteAt = Date.now();
    const room = seg.end - seg.start + 1 - seg.bytes;
    if (room <= 0) return;                     // 上游无视闭区间多给的尾巴：丢弃
    const take = d.length > room ? d.subarray(0, room) : d;
    seg.parts.push(take);
    seg.bytes += take.length;
    if (c.hold && !pres.headers['x-tvbox-cache']) c.hold.received+=take.length;
    contFlush(c);
  });
  pres.on('end', () => { if (seg.pres === pres) contSegEnd(c, seg); });
  // 半途断开：响应没读完就关了（上游闪断 / 被网关掐断）
  pres.on('close', () => {
    if (seg.pres === pres && !pres.complete) { if (CONT_DEBUG) contDbg(`[${c.id}] close incomplete ${seg.start}-${seg.end} got=${seg.bytes}`); contSegFail(c, seg, 'aborted'); }
  });
  pres.on('error', (e) => {
    if (seg.pres !== pres) return;
    if (CONT_DEBUG) contDbg(`[${c.id}] stream err ${seg.start}-${seg.end} ${e.message} got=${seg.bytes}`);
    contSegFail(c, seg, 'stream error');
  });
}
// 段完整到达
function contSegEnd(c, seg) {
  if (seg.done || seg.failed || c.finished || c.clientGone) return;
  if (c.passthrough) return contEnd(c, '');
  // 零字节却正常收尾：上游没给数据——按失败重发（否则空转）
  if (!seg.bytes) return contSegFail(c, seg, 'empty segment');
  seg.done = true;
  c.warmed = true;
  const short = seg.bytes < seg.end - seg.start + 1;
  if (CONT_DEBUG) contDbg(`seg end ${seg.start}-${seg.end} got=${seg.bytes}${short ? ' SHORT' : ''} total=${c.total}`);
  if (short && c.total && seg.start + seg.bytes < c.total) {
    // 短响应（命中缓存时只给已囤的那一段）：断点续发剩余部分，紧跟本段入队保持顺序
    const rest = contSeg(seg.start + seg.bytes, seg.end);
    c.active.splice(c.active.indexOf(seg) + 1, 0, rest);
    contIssue(c, rest);
  } else if (short) {
    c.total = seg.start + seg.bytes;   // 读到文件尾：未知总长的流至此得知总长
  }
  contFlush(c);
  contPump(c);
}
// 段失败（上游错误 / 半途断开 / 停摆）：未交付部分重发，连续失败超限则整条收尾
function contSegFail(c, seg, why) {
  if (seg.done || seg.failed || c.finished || c.clientGone) return;
  seg.failed = true;
  contDropSeg(seg);
  if (CONT_DEBUG) contDbg(`seg fail ${seg.start}-${seg.end} sent=${seg.sent} got=${seg.bytes} why=${why} passthrough=${c.passthrough}`);
  if (c.hold) {
    const entry=pushStreamCache.get(c.native.key);
    if (entry && (why==='upstream 429' || why==='upstream 503')) entry.cooldownUntil=Date.now()+60000;
    c.hold.failed=true;
    c.res.destroy();
    c.hold.onFailure?.();
    return;
  }
  if (c.passthrough) return contEnd(c, why);
  if (c.warm && why === 'range changed') return contEnd(c, why);
  if (c.native) {
    if (why==='range changed' || why==='range misalign' || why==='no range support' ||
        (why!=='upstream 429' && /^upstream 4\d\d$/.test(why))) return contEnd(c,why);
    if (why==='upstream 429' || why==='upstream 503') {
      c.native.cooldownUntil=Date.now()+60000;
      const entry=pushStreamCache.get(c.native.key);
      if (entry) entry.cooldownUntil=c.native.cooldownUntil;
    }
  }
  if (c.window) {
    c.ahead = 1;
    c.window.onFailure();
    // 终态错误或网关已重试过的头部超时不能在外层反复重试。
    if (why === 'range changed' || why === 'range misalign' || (why !== 'upstream 429' && /^upstream (?:4\d\d|504)$/.test(why))) {
      return contEnd(c, why);
    }
  }
  // 每段独立计数。快速 503 之间间隔往往小于 2 秒，按时间去重会导致重试永不封顶。
  if (++seg.retries > (c.window ? 1 : CONT_MAX_RETRY)) return contEnd(c, why);
  // 队首段可能已部分交付：从已交付处续发；其余段整段重发。sent 必须随本次
  // 尝试清零——按累计值算续发起点会越过段尾，该段被误判为已完成（数据出空洞）
  const from = seg.start + seg.sent;
  seg.parts = []; seg.bytes = 0; seg.sent = 0; seg.pres = null; seg.creq = null;
  if (from > seg.end) { seg.done = true; contFlush(c); contPump(c); return; }
  seg.start = from;
  const retry = () => {
    seg.retryTimer = setTimeout(() => {
      if (!c.finished && !c.clientGone) contIssue(c, seg);
    }, why==='seek gap' ? 0 : why === 'upstream 429' ? 1000 : 500 * seg.retries);
  };
  // 预读受限时等前段交付后再串行重取，不在正在播放的请求旁反复抢带宽。
  if ((c.window || c.native?.limited) && c.active[0] !== seg) seg.retryWhenFirst = retry;
  else retry();
}

function handleContinuousStream(req, res, targetUrl, headersStr, window = null, hold = null) {
  const rm = /^bytes=(\d+)-(\d*)/i.exec(String(req.headers.range || ''));
  const cliStart = rm ? Number(rm[1]) : 0;
  const native=window ? null : nativeSession(req,targetUrl,rm);
  if (hold && (!native?.jump || native.limited)) {
    hold.failed=true;
    return res.destroy();
  }
  const playback=window?.playback || native?.playback;
  const warm = new URL(req.url, 'http://localhost').searchParams.get('warm');
  const c = {
    res, native, hold, warm,
    window,
    ahead: window ? 2 : CONT_AHEAD,
    loopUrl: streamURL(targetUrl, headersStr) +
      (playback ? '&pipeline=1&playback=' + encodeURIComponent(playback) : '') +
      (native ? '&native=1' : '') + (warm ? '&stitch=1&warm=' + encodeURIComponent(warm) : ''),
    isRange: !!rm,
    cliStart,
    cliEnd: window ? window.end : (rm && rm[2] ? Number(rm[2]) : null),   // 闭区间终点（开式为 null）
    total: window?.total || native?.total || 0, // 浏览器顺播可复用上一段的总长
    nextStart: cliStart,      // 尚未发出的下一段起点
    id: Math.random().toString(36).slice(2, 6),
    warmed: !!window,            // 已有段完整到达：可并发多发
    backpressured: false,
    headSent: false,
    finished: false,          // 交付完成 / 上游失败终止
    clientGone: false,
    passthrough: false,       // 上游无视 Range（200 全量）：直通不拼接
    active: [],               // 按交付顺序排列的在途/排队段
    watchdog: null
  };
  // 客户端关闭时释放队列。精确流式读取同步取消，传统有界请求由后端按缓存策略收尾。
  const teardown = () => {
    if (c.finished || c.clientGone) return;
    c.clientGone = true;
    if (CONT_DEBUG) contDbg(`[${c.id}] client gone (delivered up to ${c.active.length ? c.active[0].start + c.active[0].sent : c.nextStart})`);
    clearInterval(c.watchdog);
    for (const s of c.active) contDropSeg(s);
    c.active.length = 0;
  };
  if (hold) {
    hold.expand = () => contFill(c);
    hold.promote = () => {
      c.hold=null;
      contPump(c);
    };
  }
  res.on('drain', () => {
    c.backpressured = false;
    contFlush(c);
    contFill(c);
  });
  res.on('close', () => { if (!c.finished) teardown(); });
  res.on('error', teardown);
  req.on('error', teardown);
  // 已到响应头的段零字节停摆 → 按失败重发。内层看门狗只覆盖它自己的 socket：
  // 上游半途 RST 时内层只清理不收尾（下游响应悬挂），这里必须自己兜底
  const watchSeek=native?.provider==='baidu' && native.jump;
  c.watchdog = setInterval(() => {
    if (c.finished || c.clientGone || c.backpressured || c.passthrough) return;
    const now = Date.now();
    const head=c.active[0];
    // Never duplicate a speculative transfer. Once the user has sought,
    // a single lagging range can block every later byte. Cancel it before
    // reopening just the unsent suffix. Do this at most once per seek.
    if (watchSeek && !c.hold && !c.repaired && !native.limited &&
        head && !head.done && !head.failed && !head.retries &&
        head.start-c.cliStart<SEEK_WINDOW && head.bytes===head.sent &&
        now-(head.lastByteAt || head.requestedAt)>=SEEK_GAP_MS &&
        c.active.filter(seg=>seg.done).length>=2) {
      c.repaired=true;
      contSegFail(c,head,'seek gap');
    }
    for (const s of c.active) {
      if (!s.done && !s.failed && s.lastByteAt && now - s.lastByteAt > (c.native && !c.native.key ? 8000 : CONT_STALL_MS)) contSegFail(c, s, 'stalled');
    }
  }, watchSeek ? 250 : 1000);
  if (c.watchdog.unref) c.watchdog.unref();
  contPump(c);
}

// Private, session-owned input. No renderer URL can create or claim a hold.
function prepareContinuous(url,headers,hold,respond) {
  const {PassThrough}=require('node:stream');
  const {EventEmitter}=require('node:events');
  const u=new URL(url);
  const res=new PassThrough();
  res.writeHead=(code,fields)=>{
    res.statusCode=code;
    res.headers=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k.toLowerCase(),v]));
    respond(res);
  };
  const req=Object.assign(new EventEmitter(),{url:u.pathname+u.search,headers});
  handleContinuousStream(req,res,u.searchParams.get('url'),u.searchParams.get('headers'),null,hold);
  return res;
}

module.exports = { handleContinuousStream, prepareContinuous };
