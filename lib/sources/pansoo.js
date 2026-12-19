'use strict';
const { UA_DEFAULT, httpRequest, endpoints } = require('./http');
const { tryJsonParse } = require('./config');
const { withPassword } = require('../../backend/alipan.cjs');

/* ================================================================
 * PanSoo (九七盘搜, pansoo.cn) native adapter.
 *
 * The bundled backend spider for this site times out on detail (multi-round
 * guard handshake), so we talk to the upstream API directly: a sha256
 * proof-of-work ticket (site-guard bootstrap → sync) followed by
 * /api/search and /api/get_share. This restores the rich netdisk search
 * listings (quark/baidu/aliyun/115/xunlei share links) without any sandbox.
 * ================================================================ */
const PANSOO_HOST = 'https://pansoo.cn';
const pansooState = { visitorId: '', cookie: '', ticketUntil: 0 };

function pansooHeaders(referer) {
  return {
    'User-Agent': UA_DEFAULT,
    'Accept': 'application/json',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Referer': referer || `${PANSOO_HOST}/search?type=online`,
    'Origin': PANSOO_HOST,
    'X-Pan-So-Visitor-Id': pansooState.visitorId,
    ...(pansooState.cookie ? { Cookie: pansooState.cookie } : {})
  };
}

function pansooAbsorbCookies(res) {
  const set = res.headers && res.headers['set-cookie'];
  if (!set) return;
  const jar = new Map();
  for (const kv of String(pansooState.cookie || '').split(';').map(x => x.trim()).filter(Boolean)) {
    const eq = kv.indexOf('=');
    if (eq > 0) jar.set(kv.slice(0, eq), kv.slice(eq + 1));
  }
  for (const line of set) {
    const kv = String(line).split(';')[0];
    const eq = kv.indexOf('=');
    if (eq > 0) jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
  }
  pansooState.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function pansooSolvePow(ch) {
  const { createHash } = require('crypto');
  const prefix = '0'.repeat(Math.max(1, Number(ch.difficulty) || 3));
  const cid = String(ch.challenge_id || '');
  const nonce = String(ch.nonce || '');
  const salt = String(ch.salt || '');
  const YIELD_EVERY = 50000;
  for (let i = 0; i <= 5000000; i++) {
    const h = createHash('sha256').update(`${cid}:${nonce}:${salt}:${i}`, 'utf8').digest('hex');
    if (h.startsWith(prefix)) return { counter: i, hash: h };
    // 网关跑在 Electron 主进程：同步循环数百万次会冻结整个应用
    // （IPC/托盘/正在播放的视频流代理全部停摆）——定期让出事件循环
    if (i % YIELD_EVERY === YIELD_EVERY - 1) await new Promise(r => setImmediate(r));
  }
  throw new Error('PanSoo 工作量证明求解超限');
}

async function pansooEnsureTicket() {
  if (Date.now() < pansooState.ticketUntil) return;
  if (!pansooState.visitorId) {
    pansooState.visitorId = require('crypto').randomUUID();
  }
  const REF = `${PANSOO_HOST}/search?type=online`;
  // 1. initial cookie
  if (!pansooState.cookie) {
    const home = await httpRequest(`${PANSOO_HOST}/`, { headers: pansooHeaders(PANSOO_HOST), timeout: 15000 });
    pansooAbsorbCookies(home);
  }
  // 2. challenge
  const boot = await httpRequest(`${PANSOO_HOST}/api/site-guard/bootstrap`, { headers: pansooHeaders(REF), timeout: 15000 });
  pansooAbsorbCookies(boot);
  if (boot.statusCode !== 200) throw new Error(`PanSoo guard bootstrap HTTP ${boot.statusCode}`);
  const ch = (tryJsonParse(boot.body.toString('utf8')) || {}).data || {};
  // 3. solve + submit
  const t0 = Date.now();
  const proof = await pansooSolvePow(ch);
  const elapsed = Math.max(1, Date.now() - t0);
  const sync = await httpRequest(`${PANSOO_HOST}/api/site-guard/sync`, {
    method: 'POST',
    headers: { ...pansooHeaders(REF), 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      challenge_id: String(ch.challenge_id || ''),
      nonce: String(ch.nonce || ''),
      salt: String(ch.salt || ''),
      counter: proof.counter,
      proof: proof.hash,
      elapsed_ms: elapsed
    }),
    timeout: 15000
  });
  pansooAbsorbCookies(sync);
  const sj = tryJsonParse(sync.body.toString('utf8')) || {};
  if (String(sj.status || '').toLowerCase() !== 'success') {
    pansooState.ticketUntil = 0;
    throw new Error('PanSoo guard 拒绝: ' + String(sj.message || sync.statusCode));
  }
  const ttl = Number(sj.data && sj.data.expires_in) || 60;
  pansooState.ticketUntil = Date.now() + Math.max(1, ttl - 10) * 1000;
}

const PANSOO_PAN_NAME = { 1: '百度网盘', 2: '夸克网盘', 3: '阿里云盘', 4: '迅雷云盘', 5: '123网盘', 6: '115网盘' };

// 通过后端专用管道调用推送接口，推流地址沿用引擎的内部主机名。
function pushEndpoint(action) {
  return `${endpoints.backendUrl}/spider/push/${action}`;
}

async function pushResolveDetail(shareUrl) {
  const attempt = (timeoutMs) => httpRequest(pushEndpoint('detail'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: shareUrl }),
    timeout: timeoutMs,
    allowLoopback: true
  });
  let r;
  try {
    r = await attempt(55000);
  } catch (e) {
    // 网络类瞬时故障重试一次短超时（响应丢失类故障重试实测毫秒级成功）；
    // 超大分享的合法慢解析（>55s）重试同样超时走回退，与旧行为一致
    const flaky = /请求超时|socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE/i.test(String(e.message || e));
    if (!flaky) throw e;
    r = await attempt(20000);
  }
  if (r.statusCode >= 400) throw new Error(`推送解析 HTTP ${r.statusCode}`);
  const pj = tryJsonParse(r.body.toString('utf8'));
  const vod = pj && Array.isArray(pj.list) && pj.list[0];
  if (!vod || !vod.vod_play_url) throw new Error(String(pj?.message || pj?.msg || pj?.error || '未解析到可播放文件'));
  return vod;
}

// 分享解析失败不生成虚假选集，避免把分享页当成媒体、或把失败的详情缓存一分钟。
// 只把原链接交给明确的复制操作，不在错误消息和日志中输出请求或凭据。
function shareFailure(error, url) {
  const message = String(error?.message || error);
  let hint = '网盘分享未解析出可播放文件，请检查原分享或选择其他资源';
  if (/已失效|已取消|被取消|已删除|被牛吃|41011|404/.test(message)) hint = '该网盘分享已失效或已被取消，请选择其他资源';
  else if (/没有可播放|不含视频|无媒体/.test(message)) hint = '该分享中没有可播放的视频，请选择其他资源';
  else if (/提取码/.test(message)) hint = '提取码缺失或错误，请检查分享链接';
  else if (/登录|Cookie|凭据/i.test(message)) hint = '请先在设置中心登录对应网盘，再重试';
  else if (/超时|timeout|ECONN|socket hang up/i.test(message)) hint = '网盘分享解析超时，请稍后重试';
  return { error: hint, shareUrl: url };
}

async function pansooEngineCall(action, payload) {
  const REF = `${PANSOO_HOST}/search?type=online`;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    return { class: [], list: [] };
  }
  if (action === 'search') {
    await pansooEnsureTicket();
    const pg = Number(payload.pg) || 1;
    const url = `${PANSOO_HOST}/api/search?keyword=${encodeURIComponent(payload.wd || '')}&pan_types=0&page=${pg}&limit=30&sort_by=updated_at&sort_order=desc`;
    const r = await httpRequest(url, { headers: pansooHeaders(REF), timeout: 20000 });
    pansooAbsorbCookies(r);
    if (r.statusCode === 403) { // ticket expired mid-flight — refresh once
      pansooState.ticketUntil = 0;
      await pansooEnsureTicket();
      const r2 = await httpRequest(url, { headers: pansooHeaders(REF), timeout: 20000 });
      pansooAbsorbCookies(r2);
      return pansooParseSearch(r2.body);
    }
    return pansooParseSearch(r.body);
  }
  if (action === 'detail') {
    const raw = String(payload.id || '');
    if (!raw.startsWith('ps:')) throw new Error('无效的九七资源 id');
    let info;
    try { info = JSON.parse(Buffer.from(raw.slice(3), 'base64').toString('utf8')); } catch (e) { throw new Error('九七资源 id 解析失败'); }
    const platform = ({ 1: 'baidu', 2: 'quark', 3: 'aliyun', 4: 'xunlei', 5: 'pan123', 6: 'pan115' })[Number(info.pan_type)] || 'quark';
    await pansooEnsureTicket();
    const r = await httpRequest(`${PANSOO_HOST}/api/get_share?platform=${platform}&resource_id=${encodeURIComponent(info.resource_id || '')}`, {
      method: 'POST',
      headers: { ...pansooHeaders(REF), 'Content-Type': 'application/json; charset=utf-8' },
      body: '',
      timeout: 20000
    });
    pansooAbsorbCookies(r);
    const j = tryJsonParse(r.body.toString('utf8')) || {};
    const shareUrl = withPassword(String(j.data?.share_url || j.share_url || ''), j.data?.share_pwd || j.share_pwd || info.share_pwd);
    if (!shareUrl) throw new Error('九七未返回分享链接（资源可能已失效）');

    // 关键修复：把分享链接交给后端推送蜘蛛「转存+解析」，文件列表直接变成
    // 选集——此前这里把原始分享链接当播放地址透传，播放器去流式拉取分享页
    // HTML，必然报「浏览器无法解码该资源」
    try {
      const pushVod = await pushResolveDetail(shareUrl);
      return {
        list: [{
          vod_id: raw,
          vod_name: (payload._name || pushVod.vod_name || '网盘资源'),
          vod_pic: pushVod.vod_pic || '',
          vod_remarks: PANSOO_PAN_NAME[Number(info.pan_type)] || '网盘',
          vod_content: `分享链接（可复制到网盘APP打开）：${shareUrl}`,
          vod_play_from: pushVod.vod_play_from || '网盘',
          vod_play_url: pushVod.vod_play_url
        }]
      };
    } catch (e) {
      return shareFailure(e, shareUrl);
    }
  }
  if (action === 'play') {
    const u = String(payload.id || '');
    // 兼容旧版留存的分享页选集，禁止将 HTML 交给播放器。
    if (/^https?:\/\//i.test(u)) {
      throw new Error('该分享链接无法转存解析（分享可能已失效、已被取消或不含视频文件）——可复制链接到网盘 APP 打开，或重新搜索其他资源');
    }
    // 正常路径：detail 已 push 解析，选集 id 是推送蜘蛛的文件 id——转发 push
    // play 拿「转存+多线程代理」流（与「打开分享链接」入口完全同路径）
    const r = await httpRequest(pushEndpoint('play'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: u, flag: String(payload.flag || '') }),
      timeout: 90000,
      allowLoopback: true
    });
    const obj = tryJsonParse(r.body.toString('utf8'));
    if (obj && obj.url && typeof obj.url === 'string') return obj;
    throw new Error(String((obj && (obj.msg || obj.error || obj.message)) || `推送解析失败 (HTTP ${r.statusCode})`));
  }
  throw new Error('未知操作: ' + action);
}

function pansooParseSearch(bodyBuf) {
  const j = tryJsonParse(bodyBuf.toString('utf8')) || {};
  const results = Array.isArray(j.results) ? j.results : (Array.isArray(j.data && j.data.results) ? j.data.results : []);
  const list = [];
  for (const m of results) {
    if (!m) continue;
    const panType = Number(m.pan_type) || 0;
    if (!PANSOO_PAN_NAME[panType]) continue;
    const share_pwd = panType === 3 ? m.share_pwd : undefined;
    const id = 'ps:' + Buffer.from(JSON.stringify({ resource_id: m.resource_id, pan_type: panType, share_pwd })).toString('base64');
    const remark = `${PANSOO_PAN_NAME[panType]} ${String(m.file_size || m.updated_at || '').trim()}`.trim();
    const name = String(m.file_name || m.title || '').trim();
    if (!name) continue;
    list.push({ vod_id: id, vod_name: name, vod_pic: String(m.thumbnail || ''), vod_remarks: remark });
  }
  return { list };
}

module.exports = { pansooEngineCall, shareFailure };
