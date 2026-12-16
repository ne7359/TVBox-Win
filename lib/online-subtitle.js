// 在线字幕默认只查找匹配的现成中文轨。只有用户手动发起时才翻译英文字幕。
const { parseTitleAndEpisode, selectCandidate, matchingCandidates, fitsDuration, containsChinese } = require('./media/subtitle-match');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const SITE = process.env.SUBTITLECAT_BASE || 'https://www.subtitlecat.com';   // env 覆盖：测试/镜像
const GTX = process.env.GTX_BASE || 'https://translate.googleapis.com/translate_a/single';   // env 覆盖：测试
const SEARCH_TIMEOUT = 12000;
const GTX_TIMEOUT = 10000;
const GTX_CONC = 8;
const BATCH_SIZE = 24;          // 每批回调条数（渐进挂载节奏）
const CACHE_TTL = 24 * 3600e3;  // 翻译结果缓存 24h

const cache = new Map();        // key -> { cues: [{ms,text}], name, at }

function clearCaches() { cache.clear(); }
const { setTimeout: sleep } = require('node:timers/promises');
function remember(key, cues, name) {
  cache.set(key, { cues, name, at: Date.now() });
  while (cache.size > 8) cache.delete(cache.keys().next().value);
}

/** 粗调 GET：代理/编码由 proxy-preload 全局处理；返回 {status, buf, headers} */
function get(url, { headers = {}, timeout = SEARCH_TIMEOUT, gzip = true, signal } = {}) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const reqHeaders = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...headers,
  };
  if (gzip) reqHeaders['Accept-Encoding'] = 'gzip, deflate';
  return new Promise((resolve, reject) => {
    const req = lib.get(u.href, { headers: reqHeaders, timeout, signal }, (res) => {
      const chunks = [];
      let size = 0, over = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > 16 * 1024 * 1024) { over = true; res.destroy(new Error('响应超限')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        if (over) return reject(new Error('响应超限'));
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch (e) { /* 保底按原样解析 */ }
        resolve({ status: res.statusCode, buf, headers: res.headers });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

async function getText(url, opts = {}) {
  const r = await get(url, opts);
  if (r.status >= 300) throw new Error(`HTTP ${r.status}`);
  return r.buf.toString('utf8');
}

/** 仅供手动翻译使用。 */
async function gtxTranslate(text, sl = 'en', tl = 'zh-CN', signal) {
  const u = `${GTX}?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await get(u, { timeout: GTX_TIMEOUT, signal });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const body = r.buf.toString('utf8');
  const j = JSON.parse(body);
  const segs = j && j[0];
  if (!Array.isArray(segs)) throw new Error('翻译响应异常');
  let out = '';
  for (const seg of segs) if (seg && typeof seg[0] === 'string') out += seg[0];
  return out.trim() || text;
}

/** subtitlecat 搜索：返回 [{url, slug}] */
async function searchSubtitleCat(query, signal) {
  const html = await getText(`${SITE}/index.php?search=${encodeURIComponent(query)}`, { signal });
  const out = [];
  const re = /<a href="(subs\/[^"]+\.html)"[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 30) out.push({ url: `${SITE}/${m[1]}`, slug: m[1] });
  return out;
}

/** 解析 srt 文本 → [{ms, text}] */
function parseSrt(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
  const cues = [];
  for (const block of clean.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim());
    const ti = lines.findIndex((l) => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(l));
    if (ti < 0) continue;
    const mm = lines[ti].match(/(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/);
    const start = (+mm[1]) * 3600000 + (+mm[2]) * 60000 + (+mm[3]) * 1000 + Number(mm[4].padEnd(3, '0'));
    const end = (+mm[5]) * 3600000 + (+mm[6]) * 60000 + (+mm[7]) * 1000 + Number(mm[8].padEnd(3, '0'));
    const text2 = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (text2 && end > start) cues.push({ ms: start, end, text: text2 });
  }
  return cues;
}

/** 主流程：搜索→选集匹配→取 srt→（必要时）机翻。渐进回调 onBlocks。 */
async function resolveOnlineSubtitle(opts = {}, onBlocks) {
  const { signal } = opts;
  signal?.throwIfAborted();
  const { ascii, cjk, episode, year } = parseTitleAndEpisode(opts.ep, opts.title);
  const duration = Number(opts.duration);
  const translate = opts.translate === true;
  if (!(duration > 0 && Number.isFinite(duration))) throw Error('尚未获取视频时长');
  if (opts.series && !episode) throw Error('未识别当前集号，无法匹配字幕');
  const cacheKey = JSON.stringify([ascii, cjk, year, episode?.s, episode?.e, translate, Math.round(duration)]);
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL && fitsDuration(hit.cues, duration)) {
    for (let i = 0; i < hit.cues.length; i += BATCH_SIZE) onBlocks(hit.cues.slice(i, i + BATCH_SIZE));
    return { name: hit.name, cues: hit.cues.length };
  }

  // 影片名优先，避免把不同影片的同一集、短文件标记当成有效匹配。
  const query = cjk || ascii;
  if (!query) throw new Error('缺少有效字幕标题');
  const language = translate ? /-(?:en|eng)\.srt$/i : /-(?:zh|zh-CN|zh-Hans|zh-Hant|zhTW|zh-TW|zht|zhs|chs|cht)\.srt$/i;
  const attempted = new Set();
  async function findTrack(title) {
    signal?.throwIfAborted();
    const entries = await searchSubtitleCat(title, signal);
    const matches = matchingCandidates(entries, episode, year, title);
    // 同一集可能有不同压制版本，最多检查三个严格匹配的结果。
    for (const item of matches) {
      if (attempted.size >= 3) break;
      if (attempted.has(item.url)) continue;
      attempted.add(item.url);
      const detail = await getText(item.url, { signal });
      const links = [...detail.matchAll(/href="(\/subs\/[^"]+\.srt)"/gi)].map(m => SITE + m[1].replace(/&amp;/g, '&'));
      const link = links.find(url => language.test(url));
      if (!link) continue;
      const rows = parseSrt(await getText(link, { timeout: 20000, signal }));
      signal?.throwIfAborted();
      if (!fitsDuration(rows, duration)) { mismatch = '字幕时间轴与视频时长不匹配'; continue; }
      if (!translate && !containsChinese(rows)) { mismatch = '字幕内容与中文标记不匹配'; continue; }
      return rows;
    }
    return null;
  }

  let mismatch = '';
  let cues = await findTrack(query);
  if (!cues && translate && attempted.size < 3 && /[\u3400-\u9fff]/.test(query)) {
    const en = (await gtxTranslate(query, 'zh-CN', 'en', signal)).replace(/\s+/g, ' ').trim();
    if (en && en.length <= 80 && en !== query) cues = await findTrack(en);
  }
  if (!cues) throw Error(mismatch || (translate ? '未找到匹配的英文字幕' : '未找到匹配的中文字幕'));
  const name = translate ? '在线 · 中文（本集机翻）' : '在线 · 中文';
  if (!translate) {
    remember(cacheKey, cues, name);
    for (let i = 0; i < cues.length; i += BATCH_SIZE) onBlocks(cues.slice(i, i + BATCH_SIZE));
    return { name, cues: cues.length };
  }

  // 只有本集明确选择机翻时才会进入这里。未翻译成功的原文不混入中文轨。
  const translated = new Array(cues.length);
  let sent = 0, lastPushAt = 0;
  // 推送连续完成前缀（成批）：sent 与完成游标分离，绝不下发重复/丢失块
  const flushTranslated = (force = false) => {
    const ready = [];
    let i = sent;
    while (i < translated.length && translated[i] != null) { ready.push(translated[i]); i++; }
    if (!ready.length) return;
    if (!force && ready.length < BATCH_SIZE && Date.now() - lastPushAt < 1200) return;
    const base = sent;
    const batch = ready.map((t, k) => ({ ...cues[base + k], text: t })).filter(cue => cue.text);
    if (batch.length) onBlocks(batch);
    sent = i;
    lastPushAt = Date.now();
  };
  async function translateCue(i) {
    const text = cues[i].text;
    for (let att = 0; att < 2; att++) {
      try {
        const result = await gtxTranslate(text, 'en', 'zh-CN', signal);
        translated[i] = /\p{L}/u.test(result) && !/\p{Script=Han}/u.test(result) ? '' : result;
        return;
      } catch (e) {
        signal?.throwIfAborted();
        if (att === 1) translated[i] = '';
        else await sleep(600, undefined, { signal });
      }
    }
  }
  // worker 领任务（take）与推送游标（sent）分离：并发翻满即推连续前缀
  let take = 0;
  async function worker() {
    for (;;) {
      signal?.throwIfAborted();
      const i = take++;
      if (i >= cues.length) return;
      await translateCue(i);
      flushTranslated();
    }
  }
  await Promise.all(Array.from({ length: Math.min(GTX_CONC, cues.length) }, () => worker()));
  signal?.throwIfAborted();
  flushTranslated(true);

  const blocks = cues.map((c, i) => ({ ...c, text: translated[i] })).filter(c => c.text);
  if (!containsChinese(blocks)) throw Error('未能生成中文字幕');
  if (blocks.length === cues.length) remember(cacheKey, blocks, name);
  return { name, cues: blocks.length };
}

module.exports = { resolveOnlineSubtitle, clearCaches, parseTitleAndEpisode, selectCandidate };
