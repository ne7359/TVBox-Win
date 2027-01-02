/**
 * TVBox Win — Spider 协议客户端
 * 统一封装 init/home/category/detail/play/search 六动作，
 * 以及线路/选集解析（vod_play_from / vod_play_url $$$ # $ 规范）。
 */

// Fastify 的 error 通常是 HTTP 状态名，具体网盘提示在 message 中。
// 不把上游地址、带值的凭据或异常堆栈带入提示框与复制诊断。
export function sharePlayError(data, fallback) {
  const error = typeof data?.error === 'string' ? data.error.trim() : '';
  const generic = /^(?:Internal Server Error|Bad Request|Unauthorized|Forbidden|Not Found|Bad Gateway|Service Unavailable|Gateway Timeout)$/i;
  const detail = [data?.message, data?.msg].find(s => typeof s === 'string' && s.trim());
  const text = error && !generic.test(error) ? error : detail?.trim() || error;
  if (!text || text.length > 180 || /[\r\n?=&\\]|\/\/|https?%3a|\bbearer\s|[\w-]{32,}/i.test(text) ||
      /(?:cookie|token|authorization|password|凭据|密码)(?:\s*[:：]|\s+[a-z0-9._~-]+)/i.test(text)) {
    return fallback;
  }
  return text;
}

export function safeFetchJson(url, postData, timeoutMs = 60000, signal = null, priority = 'auto') {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const abort = () => ctl.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const opts = { method: postData ? 'POST' : 'GET', signal: ctl.signal, priority, headers: {} };
  if (postData) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(postData);
  }
  return fetch(url, opts)
    .then(async (r) => {
      const text = await r.text();
      if (!text && r.ok && (r.status === 204 || url.split('?')[0].endsWith('/init'))) return {};
      let data;
      if (r.status === 401) throw Object.assign(new Error('站点要求登录'), { status: 401 });
      try { data = JSON.parse(text); } catch { throw new Error(r.ok ? '站点返回数据不完整或格式错误' : '请求失败 HTTP ' + r.status); }
      if (!r.ok) {
        const fallback = '请求失败 HTTP ' + r.status;
        if (/^\/api\/spider\/push\/(?:\d+\/)?play(?:\?|$)/.test(url)) {
          throw new Error(sharePlayError(data, fallback));
        }
        throw new Error(data?.error || data?.message || fallback);
      }
      if (data == null) throw new Error('站点返回数据不完整或格式错误');
      // 内置网关在服务未就绪或 5xx 时可能用旧列表返回 HTTP 200。
      if (typeof data === 'object' && r.headers?.get?.('X-Cache')?.startsWith('stale')) data._gatewayStale = true;
      return data;
    })
    .finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', abort); });
}

// 兼容原协议：site.api 以 /spider/ 开头 → /api<site.api>/<action>（网关剥 /api 转后端）
export function getSpiderApiUrl(site, action, extSrc) {
  if (site && site._ext) {
    const src = encodeURIComponent(site._extSrc || extSrc || '');
    return `/api/ext/spider/${encodeURIComponent(site.key)}/${action}?src=${src}`;
  }
  if (site && site.api && site.api.startsWith('/spider/')) {
    return `/api${site.api}/${action}`;
  }
  return `/api/spider/${encodeURIComponent((site && (site.key || site.name)) || 'unknown')}/${action}`;
}

export async function spiderCall(site, action, body, extSrc, timeoutMs = 60000, signal = null) {
  const data = await safeFetchJson(getSpiderApiUrl(site, action, extSrc), body || {}, timeoutMs, signal);
  if (action !== 'home' && action !== 'category') return data;
  if (data.error) throw new Error(data.error);

  // 首页允许只有分类。丢弃无效条目，但不能把整个响应无法识别当作空列表。
  const home = action === 'home';
  const classes = home && Array.isArray(data.class) ? data.class
    .filter(c => typeof c?.type_id === 'string' ? c.type_id.trim() : Number.isFinite(c?.type_id))
    .map(c => ({ ...c, type_id: String(c.type_id).trim() })) : [];
  const list = Array.isArray(data.list)
    ? data.list.filter(item => typeof item?.vod_name === 'string' && item.vod_name.trim())
    : [];
  for (const item of list) {
    const pic = posterSource(item, site);
    if (pic) item.vod_pic = pic;
  }
  if (!list.length && !classes.length) {
    if (data.success === false || data.ok === false) throw new Error(data.message || data.msg || '站点请求失败');
    if (data.code >= 400 && data.code < 600) throw new Error('站点返回错误码 ' + Number(data.code));
    const fields = (home ? [data.list, data.class] : [data.list]).filter(value => value != null);
    if (!fields.length || fields.some(value => !Array.isArray(value) || value.length)) {
      throw new Error('站点返回的列表格式错误');
    }
  }
  return home ? { ...data, class: classes, list } : { ...data, list };
}

/**
 * 解析 vod_play_from / vod_play_url → [{name, eps:[{name,id}]}]
 */
export function parseLines(vod) {
  // 保持线路名与播放地址组按下标对齐：部分源会给出“线路A$$$$$$$$$$$$”这种
  // 只有首组有名字的写法，过滤空项会让后续线路名整体错位。
  const froms = String(vod.vod_play_from || '').split('$$$').map(s => s.trim());
  const groups = String(vod.vod_play_url || '').split('$$$');
  const lines = [];
  const n = Math.max(froms.length, groups.length);
  for (let i = 0; i < n; i++) {
    const name = froms[i] || `线路${i + 1}`;
    const eps = [];
    for (const seg of (groups[i] || '').split('#')) {
      const segTrim = seg.trim();
      if (!segTrim) continue;
      const dollar = segTrim.indexOf('$');
      if (dollar >= 0) {
        eps.push({ name: segTrim.slice(0, dollar).trim() || `第${eps.length + 1}集`, id: segTrim.slice(dollar + 1).trim() });
      } else {
        eps.push({ name: `第${eps.length + 1}集`, id: segTrim });
      }
    }
    if (eps.length) lines.push({ name, eps });
  }
  return lines;
}

/**
 * 网盘分享链接识别（集 id 为 base64 JSON {providerId, shareId, ...}）
 * 返回 {provider:'quark'|'uc'|'baidu'|'ali', url} 或 null
 */
export function decodePanShare(epId) {
  try {
    const json = JSON.parse(decodeURIComponent(escape(atob(epId))));
    const shareId = json.shareId || json.share_id || '';
    if (!shareId) return null;
    const p = json.providerId || json.provider || '';
    if (p === 'quark') return { provider: 'quark', url: `https://pan.quark.cn/s/${shareId}` };
    if (p === 'uc') return { provider: 'uc', url: `https://drive.uc.cn/s/${shareId}` };
    if (p === 'baidu') return { provider: 'baidu', url: `https://pan.baidu.com/s/${shareId}` };
    if (p === 'ali') return { provider: 'ali', url: `https://www.alipan.com/s/${shareId}` };
    return null;
  } catch (e) { return null; }
}

/**
 * 网盘选集 id 解出分享信息（用于分享内置字幕直读 /api/subtitle/share）。
 * 支持两种站端格式：
 *   - base64 JSON {providerId:'quark', shareId, fileId, playToken,...}（盘搜/推送链）
 *   - 语料星号格式 shareId*stoken*fid*shareFidToken*subFid*subShareFidToken
 * 返回 {provider, shareId, fid, stoken, subFid, subToken} 或 null
 */
export function decodePanInfo(epId) {
  const raw = String(epId || '');
  try {
    const json = JSON.parse(decodeURIComponent(escape(atob(raw))));
    const p = String(json.providerId || json.provider || '').toLowerCase();
    if ((p === 'quark' || p === 'uc') && json.shareId) {
      return { provider: p, shareId: String(json.shareId), fid: String(json.fileId || json.fid || ''), stoken: '', subFid: '', subToken: '' };
    }
  } catch (e) { /* 非盘搜 id，继续试星号格式 */ }
  const parts = raw.split('*');
  if (parts.length >= 5 && /^[0-9a-f]{8,}$/i.test(parts[0])) {
    return { provider: 'quark', shareId: parts[0], fid: parts[2] || '', stoken: parts[1] || '', subFid: parts[4] || '', subToken: parts[5] || '' };
  }
  return null;
}

export function buildProxyUrl(rawUrl, header, extraParams = '') {
  const headers = encodeURIComponent(JSON.stringify(header || {}));
  return `/api/stream?url=${encodeURIComponent(rawUrl)}&headers=${headers}${extraParams}`;
}

// 豆瓣等导航站的 msearch 条目没有详情和播放线路，点击按片名搜索。
// 注意：豆瓣脚本的 vod_id 是 "msearch:"+TYPE（分类数字），片名在 vod_name，
// 不能把 msearch 后缀当搜索词；优先 vod_name，后缀仅作无片名时的兜底，
// 且纯数字后缀不是片名，直接丢弃。
export function searchTitle(item) {
  const id = String(item?.vod_id ?? '');
  if (!id.startsWith('msearch:')) return '';
  const name = String(item?.vod_name || '').trim();
  if (name) return name;
  const suffix = id.slice(8).trim();
  return /^\d+$/.test(suffix) ? '' : suffix;
}

// 前端还会收到内置引擎的原始字段和本机保存的旧记录。保留签名和站点图片后缀，
// 只在实际展示时通过 posterUrl 转换，避免历史记录里保存代理地址。
export function posterSource(item, site) {
  const values = typeof item === 'string' ? [item] : [
    item?.vod_pic, item?.vodPic, item?.pic_url, item?.pic, item?.img, item?.cover,
    item?.poster, item?.image, item?.cover_url, item?.poster_url, item?.img_url,
    item?.image_url, item?.vod_pic_thumb, item?.thumbnail, item?.thumb
  ];
  const api = site?._extCmsBase || site?.api;
  const base = /^https?:\/\//i.test(api) ? api : undefined;
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const raw = value.trim();
    if (!raw || /^(?:0|null|undefined|none)$|^[?#]/i.test(raw)) continue;
    if (/^data:image\//i.test(raw) || /^\/(?:assets|api|imageProxy)(?:[/?]|$)/i.test(raw)) return raw;
    try {
      const url = !base && raw.startsWith('//') ? new URL('https:' + raw) : new URL(raw, base);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
      return /^https?:\/\//i.test(raw) ? raw : url.href;
    } catch { /* 尝试其他字段 */ }
  }
  return '';
}

// 识别豆瓣脚本的海报后缀，仅将其用于指定的公开图片域名。
export function posterUrl(raw) {
  const match = /^(https:\/\/img\d*\.doubanio\.com\/[^@\s]+)@Referer=https:\/\/movie\.douban\.com\/$/i.exec(raw);
  return match ? buildProxyUrl(match[1], { Referer: 'https://movie.douban.com/' }) : raw;
}

export function isHlsUrl(url, format) {
  return /\.m3u8/i.test(url) || /mpegurl|^(hls|m3u8)$/i.test(format || '');
}
