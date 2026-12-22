'use strict';
const fs = require('fs');
const path = require('path');

/* ================================================================
 * Built-in drpy JS corpus (vendored in drpy-corpus/, zero-install)
 *
 * 1. External configs' jar sites (csp_*) get name-matched to a local JS
 *    equivalent when no better engine exists.
 * 2. The whole corpus is exposed as a virtual source `drpy-corpus://`
 *    (~280 sites) the frontend can add with one click.
 * ================================================================ */
const CORPUS_URL = 'drpy-corpus://';
let corpusDir = path.join(__dirname, '..', '..', 'drpy-corpus');
let corpusRegistryCache = null; // { entries: [{file, title, name}], byNorm: Map }

function normalizeName(s) {
  return String(s || '').toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    // 站名常带分类后缀（苹果┃秒播、玩偶|4K、稀饭┃动漫），剥掉后才能与语料名对上
    .replace(/(秒播|4k|影视|app|动漫|短剧|漫剧|听书|音乐|体育|直播|网站|软件|采集|精选|合集|视频|电台|儿歌|教学|搜索|综合|云盘|磁力)+$/i, '');
}

function buildCorpusRegistry() {
  const entries = [];
  for (const dir of ['js', 'js_dr2', 'js_dr2_old', 'catvod']) {
    const dirPath = path.join(corpusDir, dir);
    let names = [];
    try { names = fs.readdirSync(dirPath); } catch (e) { continue; }
    for (const f of names) {
      if (!f.endsWith('.js')) continue;
      // 模板、调试脚本和动作示例不能作为真实站点的等价替换。
      if (/^_|模板|测试|动作交互|动作测试/.test(f)) continue;
      const file = path.join(dirPath, f);
      let title = '';
      try {
        // 只读前 4KB：语料文件普遍 100KB+，全量读取 × 280 个文件是一口
        // 数十 MB 的同步 IO，而 title 就在文件头
        const fd = fs.openSync(file, 'r');
        const headBuf = Buffer.alloc(4096);
        const n = fs.readSync(fd, headBuf, 0, 4096, 0);
        fs.closeSync(fd);
        const head = headBuf.subarray(0, n).toString('utf8');
        const tm = head.match(/title\s*:\s*['"]([^'"]+)['"]/);
        if (tm) title = tm[1];
      } catch (e) { /* unreadable — skip below */ }
      const nameFrom = f.replace(/\.js$/, '').replace(/\[[^\]]*\]/g, '');
      entries.push({ file, dir, title, nameFrom });
    }
  }
  const byNorm = new Map();
  for (const e of entries) {
    for (const key of [normalizeName(e.title), normalizeName(e.nameFrom)]) {
      if (key && key.length >= 2 && !byNorm.has(key)) byNorm.set(key, e);
    }
  }
  return { entries, byNorm };
}

function getCorpusRegistry() {
  if (!corpusRegistryCache) corpusRegistryCache = buildCorpusRegistry();
  return corpusRegistryCache;
}

let corpusCryptoJsCache = null;
function getCorpusCryptoJs() {
  if (corpusCryptoJsCache === null) {
    try {
      corpusCryptoJsCache = fs.readFileSync(path.join(corpusDir, 'catLib', 'crypto-js.js'), 'utf8');
    } catch (e) {
      corpusCryptoJsCache = '';
    }
  }
  return corpusCryptoJsCache;
}

function matchCorpusSite(siteName) {
  const reg = getCorpusRegistry();
  const norm = normalizeName(siteName);
  if (!norm || norm.length < 2) return null;
  // 订阅名与语料标题不同但确为同一站的别称。
  const aliases = { 'new6v磁力': '6v新版', 'new6v': '6v新版', '新6v磁力': '6v新版', '新版6v': '6v新版',
    // 两字站名与语料标题差一字/后缀的同站别称（上游收紧匹配后需显式登记）
    '一起': '一起看', '苹果': '小苹果', '呦呦dj': 'dj', '呦呦': 'dj', '鱼鱼盘搜': 'tg盘搜',
    // 摸鱼壁纸库 → 青木倪壁纸（壁纸类别等价；normalize 不剥「壁纸库」后缀，需显式登记）
    '摸鱼壁纸库': '青木倪壁纸' };
  if (aliases[norm] && reg.byNorm.has(aliases[norm])) return reg.byNorm.get(aliases[norm]);
  // 优先精确匹配；短名只允许作为前缀（如“荐片 • 磁力”对应“荐片”），
  // 避免“戏曲多多”被错误匹配到“多多”或网盘模板。
  let best = null;
  for (const [key, entry] of reg.byNorm) {
    let score = 0;
    if (norm === key) score = 100000 + key.length;
    else if (key.length >= 4 && (norm.includes(key) || key.includes(norm))) score = 1000 + Math.min(key.length, norm.length);
    else if (key.length >= 2 && norm.startsWith(key)) score = 100 + key.length;
    else if (norm.length >= 3 && key.startsWith(norm)) score = 100 + norm.length;
    if (score && (!best || score > best.score)) best = { entry, score };
  }
  return best ? best.entry : null;
}

function buildCorpusSourceState() {
  const reg = getCorpusRegistry();
  const sites = reg.entries.map((e, i) => {
    const name = e.title || e.nameFrom;
    return {
      key: 'js_' + i + '_' + normalizeName(e.nameFrom),
      name: name,
      type: 3,
      api: 'drpy-corpus',
      searchable: 1,
      _drpy: { kind: 'corpus', file: e.file, baseUrl: '' }
    };
  });
  const config = { sites };
  const state = {
    url: CORPUS_URL,
    baseUrl: '',
    config,
    sites,
    byKey: new Map(),
    livesPromise: null,
    livesGroups: null,
    drpyWorkers: new Map(),
    appysCache: new Map(),
    createdAt: Date.now()
  };
  let playable = 0;
  for (const s of sites) {
    s._ext = true;
    s._engine = 'drpy';
    s._ok = true;
    s._extSrc = CORPUS_URL;
    playable++;
    state.byKey.set(s.key, s);
  }
  state.stats = { total: sites.length, playable, unsupported: 0, hasLives: false };
  state.warnings = [];
  return state;
}

function setCorpusDir(dir) {
  corpusDir = dir;
  corpusRegistryCache = null;
  corpusCryptoJsCache = null;
}
module.exports = { CORPUS_URL, setCorpusDir, normalizeName, matchCorpusSite, getCorpusRegistry, getCorpusCryptoJs, buildCorpusSourceState };
