/**
 * TVBox Win — 网盘分享内置字幕直读（零 npm 依赖）
 *
 * 背景：玩偶等网盘站的分享目录里通常带与视频同名的字幕文件（夸克分享列表
 * 接口甚至直接在视频条目上返回 subtitle 关联），但后端盘供应商只枚举视频、
 * 转存、取播放直链——字幕条目被整层丢弃，play 响应永远没有 subs，字幕菜单
 * 空空如也。本模块补上缺失的一环：
 *
 *   分享枚举（token→stoken→detail 翻页/进目录，depth≤2）
 *     → 找字幕（视频条目 .subtitle 关联 > 同目录同名词 > 同目录唯一字幕）
 *     → 转存到自己网盘的 Wexfnw 目录（与后端转存目录同名）
 *     → 轮询转存任务拿新 fid → 取下载直链
 *     → 包装成 /api/stream 代理地址交给渲染层（复用 v1.5.60 预取）
 *
 * Cookie 取自后端凭据库（/website/api/credentials，与设置中心同源）；
 * 分享枚举接口无需 Cookie，转存/下载必须已配置夸克/UC Cookie。
 * 下载直链缓存在内存（同集重进零转存），换集/换片自动换 key。
 */
const http = require('http');
const https = require('https');

const SUB_EXTS = /\.(srt|ass|ssa|vtt)$/i;
const VIDEO_NAME_RE = /[^/\\]*?\.(?:mkv|mp4|avi|ts|wmv|flv|mov|webm|m2ts)/i;
const REQ_TIMEOUT = 12000;            // 单个网盘 API 请求超时
const GLOBAL_DEADLINE = 80000;        // 整次解析兜底（渲染层超时 95s）
const WALK_MAX_PAGES = 40;            // 翻页总上限
const COOKIE_TTL = 10 * 60e3;
const URL_TTL = 6 * 3600e3;           // 转存下载直链缓存

const PROVIDERS = {
  quark: {
    label: '夸克', credKey: 'quark', saveDir: 'Wexfnw',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch',
    referer: 'https://pan.quark.cn/', origin: 'https://pan.quark.cn',
    shareToken: 'https://drive.quark.cn/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc',
    shareDetail: 'https://drive.quark.cn/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc',
    saveFile: 'https://drive-pc.quark.cn/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc',
    task: 'https://drive-pc.quark.cn/1/clouddrive/task?pr=ucpro&fr=pc',
    download: 'https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc',
    createDir: 'https://drive-pc.quark.cn/1/clouddrive/file?pr=ucpro&fr=pc&uc_param_str=',
    fileList: 'https://drive-pc.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&uc_param_str=',
    delFile: 'https://drive-pc.quark.cn/1/clouddrive/file/delete?pr=ucpro&fr=pc'
  },
  uc: {
    label: 'UC', credKey: 'uc', saveDir: 'Wexfnw',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/1.8.5 Chrome/100.0.4896.160 Electron/18.3.5.16-b62cf9c50d Safari/537.36 Channel/ucpan_other_ch',
    referer: 'https://drive.uc.cn/', origin: 'https://pc.uc.cn',
    shareToken: 'https://pc-api.uc.cn/1/clouddrive/share/sharepage/token?pr=UCBrowser&fr=pc',
    shareDetail: 'https://pc-api.uc.cn/1/clouddrive/share/sharepage/detail?pr=UCBrowser&fr=pc',
    saveFile: 'https://pc-api.uc.cn/1/clouddrive/share/sharepage/save?pr=UCBrowser&fr=pc',
    task: 'https://pc-api.uc.cn/1/clouddrive/task?pr=UCBrowser&fr=pc',
    download: 'https://pc-api.uc.cn/1/clouddrive/file/download?pr=UCBrowser&fr=pc',
    createDir: 'https://pc-api.uc.cn/1/clouddrive/file?pr=UCBrowser&fr=pc',
    fileList: 'https://pc-api.uc.cn/1/clouddrive/file/sort?pr=UCBrowser&fr=pc',
    delFile: 'https://pc-api.uc.cn/1/clouddrive/file/delete?pr=UCBrowser&fr=pc'
  }
};

let backendUrl = '';
const cookieCache = new Map();   // provider -> { cookie, at }
const urlCache = new Map();      // provider:shareId:fid -> { subs, at }
const savedFids = new Map();     // provider -> 上一次转存的新 fid（下次解析成功后清理，防网盘积灰）

function init({ backendUrl: b }) { if (b) backendUrl = String(b).replace(/\/$/, ''); }
function clearCaches() { cookieCache.clear(); urlCache.clear(); savedFids.clear(); }

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function now() { return Date.now(); }

/** 粗调 HTTP(S)：查询串拼参、JSON 收发、超时即断。API 均无重定向。 */
function apiRequest(method, url, { params, body, headers = {}, timeout = REQ_TIMEOUT } = {}) {
  const full = new URL(url);
  if (params) for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) full.searchParams.set(k, String(v));
  }
  const lib = full.protocol === 'https:' ? https : http;
  const payload = body != null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const opts = {
    method,
    headers: {
      'User-Agent': PROVIDERS.quark.ua,
      Accept: 'application/json, text/plain, */*',
      ...(payload ? { 'Content-Type': 'application/json;charset=UTF-8', 'Content-Length': payload.length } : {}),
      ...headers
    },
    timeout
  };
  return new Promise((resolve, reject) => {
    const req = require('./transport').request(full.href, opts, (res) => {
      if (res.statusCode >= 300) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= 4 * 1024 * 1024) chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        if (!json) return reject(new Error('响应非 JSON'));
        resolve(json);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 后端凭据库取盘 Cookie（与设置中心 /website/api/credentials 同源） */
async function getCookie(cfg) {
  const hit = cookieCache.get(cfg.credKey);
  if (hit && now() - hit.at < COOKIE_TTL) return hit.cookie;
  if (!backendUrl) throw new Error('后端地址未初始化');
  const r = await apiRequest('GET', `${backendUrl}/website/api/credentials`, { timeout: 8000 });
  const cookie = String((r && r.data && r.data[cfg.credKey] && r.data[cfg.credKey].cookie) || '').trim();
  if (hit && !cookie) return hit.cookie;   // 凭据库瞬时读空时沿用旧值（Cookie 刷新间隙）
  cookieCache.set(cfg.credKey, { cookie, at: now() });
  return cookie;
}

async function fetchStoken(cfg, shareId) {
  const r = await apiRequest('POST', cfg.shareToken, { body: { pwd_id: shareId, passcode: '' } });
  const stoken = String((r && r.data && r.data.stoken) || '');
  if (!stoken) throw new Error('分享 token 获取失败（分享可能已失效）');
  return stoken;
}

async function sharePage(cfg, { shareId, stoken, folderId, page }) {
  const r = await apiRequest('GET', cfg.shareDetail, {
    params: {
      pwd_id: shareId, stoken, pdir_fid: folderId, force: 0,
      _page: page, _size: 100, _fetch_banner: 1, _fetch_share: 1, _fetch_total: 1,
      _sort: 'file_type:asc,file_name:desc'
    }
  });
  const data = r && r.data;
  if (!data || !Array.isArray(data.list)) throw new Error('分享目录解析失败');
  return data;
}

// 仅允许明确同名的文件和常见语言后缀。不能把 01 当成 010，或借用别的目录唯一的字幕。
function matchShareFile(files, videoName, directory) {
  const base = value => String(value || '').normalize('NFKC').toLowerCase()
    .replace(/^\[\s*[\d.]+\s*[kmgt]i?b\s*\]\s*/i, '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[\s._-]+(?:zh[._-]?(?:cn|tw|hans|hant)?|chs|cht|chi|zho|简体|繁体|中文|简中|繁中)$/i, '')
    .replace(/[\s._-]+/g, ' ').trim();
  const target = base(videoName);
  if (!target) return null;
  const matches = files.filter(f => (directory == null || f.dirFid === directory) && base(f.name) === target);
  if (matches.length === 1) return matches[0];
  return matches.find(f => /[._ -](?:zh[._-]?(?:cn|hans)|chs|简中|简体)\./i.test(f.name)) || null;
}

/**
 * 遍历分享目录找字幕：
 *   ① 目标视频条目的 .subtitle 关联（夸克列表接口自带，最可靠）
 *   ② 同目录与视频同名词的字幕文件
 * depth≤2（根目录 → 剧集子目录），目录/翻页双上限防超大盘分享拖死。
 */
async function findSubtitleFile(cfg, { shareId, stoken, videoFid, videoStem }) {
  const deadline = now() + 45000;
  const dirs = [{ fid: '0', depth: 0 }];
  const visited = new Set(['0']);
  let videoEntry = null, videoDir;
  const subFiles = [];   // { fid, token, name, dirFid }
  let pages = 0;
  while (dirs.length && pages < WALK_MAX_PAGES) {
    if (now() > deadline) break;
    const dir = dirs.shift();
    if (dir.depth > 2) continue;
    for (let page = 1; page <= 20; page++) {
      pages++;
      if (now() > deadline || pages > WALK_MAX_PAGES) break;
      const data = await sharePage(cfg, { shareId, stoken, folderId: dir.fid, page });
      const list = data.list || [];
      for (const e of list) {
        if (!e || !e.fid) continue;
        const isFile = e.file !== false;
        if (!isFile) {
          if (!visited.has(e.fid)) { visited.add(e.fid); dirs.push({ fid: e.fid, depth: dir.depth + 1 }); }
          continue;
        }
        if (videoFid && String(e.fid) === videoFid) { videoEntry = e; videoDir = dir.fid; }
        const name = String(e.file_name || '');
        if (SUB_EXTS.test(name)) subFiles.push({ fid: e.fid, token: String(e.share_fid_token || ''), name, dirFid: dir.fid });
      }
      const total = Number(data.total || list.length);
      if (list.length < 100 || page * 100 >= total) break;
    }
    if (videoEntry && videoEntry.subtitle && videoEntry.subtitle.fid) break;   // ①命中：无需继续翻目录
    if (videoEntry) break; // 已完成目标目录的分页扫描
  }
  // ① 视频条目自带的字幕关联
  if (videoEntry && videoEntry.subtitle && videoEntry.subtitle.fid) {
    return {
      fid: String(videoEntry.subtitle.fid),
      token: String(videoEntry.subtitle.share_fid_token || ''),
      name: String(videoEntry.subtitle.file_name || '')
    };
  }
  if (videoFid && !videoEntry) return null;
  return matchShareFile(subFiles, videoEntry?.file_name || videoStem, videoDir);
}

async function ensureSaveDir(cfg, cookie) {
  for (let page = 1; page <= 5; page++) {
    const r = await apiRequest('GET', cfg.fileList, {
      params: { pdir_fid: 0, _page: page, _size: 100, _fetch_total: 1, _fetch_sub_dirs: 0, _sort: 'file_type:asc,updated_at:desc' },
      headers: authHeaders(cfg, cookie)
    });
    const list = (r && r.data && r.data.list) || [];
    const hit = list.find((e) => e && e.file === false && e.file_name === cfg.saveDir && e.fid);
    if (hit) return String(hit.fid);
    const total = Number((r && r.data && r.data.total) || list.length);
    if (list.length < 100 || page * 100 >= total) break;
  }
  const r = await apiRequest('POST', cfg.createDir, {
    body: { pdir_fid: '0', file_name: cfg.saveDir, dir_path: '', dir_init_lock: false },
    headers: authHeaders(cfg, cookie)
  });
  const fid = String((r && r.data && r.data.fid) || '');
  if (!fid) throw new Error('转存目录创建失败');
  return fid;
}

function authHeaders(cfg, cookie) {
  return { Cookie: cookie, Referer: cfg.referer, Origin: cfg.origin };
}

/** 转存字幕到自己盘 Wexfnw 目录 → 轮询任务 → 取下载直链 */
async function saveAndGetDownloadUrl(cfg, cookie, { shareId, stoken, fid, token }) {
  const saveDirFid = await ensureSaveDir(cfg, cookie);
  const save = await apiRequest('POST', cfg.saveFile, {
    body: { fid_list: [fid], fid_token_list: [token], pdir_fid: '0', to_pdir_fid: saveDirFid, pwd_id: shareId, stoken },
    headers: authHeaders(cfg, cookie)
  });
  const taskId = String((save && save.data && save.data.task_id) || '');
  if (!taskId) throw new Error('转存任务提交失败');
  let savedFid = '';
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    const r = await apiRequest('GET', cfg.task, { params: { retry_index: i, task_id: taskId }, headers: authHeaders(cfg, cookie) });
    const fids = (r && r.data && r.data.save_as && r.data.save_as.save_as_top_fids) || [];
    if (fids[0]) { savedFid = String(fids[0]); break; }
  }
  if (!savedFid) throw new Error('转存任务超时');
  const dl = await apiRequest('GET', cfg.download, { params: { fids: `[${savedFid}]` }, headers: authHeaders(cfg, cookie) });
  const downloadUrl = String((dl && Array.isArray(dl.data) && dl.data[0] && dl.data[0].download_url) || '');
  if (!downloadUrl) throw new Error('下载直链获取失败');
  return { savedFid, downloadUrl };
}

async function deleteQuietly(cfg, cookie, fid) {
  try {
    await apiRequest('POST', cfg.delFile, {
      body: { action_type: 2, filelist: [fid], exclude_fids: [] },
      headers: authHeaders(cfg, cookie)
    });
  } catch (e) { /* 清理失败不影响主流程 */ }
}

/**
 * 主入口：解析分享内的字幕 → { subs:[{name,url}], error? }
 * url 为本网关 /api/stream 代理地址（带 Cookie/UA/Referer），渲染层直接可拉。
 */
async function resolveShareSubtitle(opts = {}) {
  const provider = String(opts.provider || 'quark').toLowerCase();
  const cfg = PROVIDERS[provider];
  if (!cfg) return { subs: [], error: `不支持的平台：${provider}` };
  const shareId = String(opts.shareId || '').trim();
  if (!shareId) return { subs: [], error: '缺少分享 id' };
  const videoName = String(opts.videoName || '');
  const vm = videoName.match(VIDEO_NAME_RE);
  const videoStem = vm ? vm[0] : '';

  const cacheKey = JSON.stringify([provider, shareId, opts.fid, opts.subFid, videoName]);
  const hit = urlCache.get(cacheKey);
  if (hit && now() - hit.at < URL_TTL) return { subs: hit.subs, cached: true };

  const deadline = now() + GLOBAL_DEADLINE;
  try {
    let stoken = String(opts.stoken || '').trim();
    let subFid = String(opts.subFid || '').trim();
    let subToken = String(opts.subToken || '').trim();
    let subName = '';
    if (!subFid) {
      if (now() > deadline) throw new Error('解析超时');
      if (!stoken) stoken = await fetchStoken(cfg, shareId);
      const sub = await findSubtitleFile(cfg, { shareId, stoken, videoFid: String(opts.fid || ''), videoStem });
      if (!sub) return { subs: [], error: '分享目录未找到字幕文件' };
      subFid = sub.fid; subToken = sub.token; subName = sub.name;
    }
    const cookie = await getCookie(cfg);
    if (!cookie) return { subs: [], error: `${cfg.label} Cookie 未配置（设置中心 → 网盘账号）` };
    const { savedFid, downloadUrl } = await saveAndGetDownloadUrl(cfg, cookie, { shareId, stoken, fid: subFid, token: subToken });
    // 上一集转存的临时字幕清理（直链已缓存/已消费，删除不影响本次）
    const prevFid = savedFids.get(provider);
    if (prevFid && prevFid !== savedFid) deleteQuietly(cfg, cookie, prevFid);
    savedFids.set(provider, savedFid);
    const headers = { Cookie: cookie, 'User-Agent': cfg.ua, Referer: cfg.referer };
    const subs = [{
      name: subName || '分享字幕',
      url: `/api/stream?url=${encodeURIComponent(downloadUrl)}&headers=${encodeURIComponent(JSON.stringify(headers))}`
    }];
    urlCache.set(cacheKey, { subs, at: now() });
    while (urlCache.size > 12) urlCache.delete(urlCache.keys().next().value);
    return { subs };
  } catch (e) {
    return { subs: [], error: String(e.message || e) };
  }
}

module.exports = { init, resolveShareSubtitle, clearCaches, matchShareFile };
