'use strict';

// 只检查资源区提示。导航栏的登录按钮或影片简介里出现「登录」并不代表受限。
function woniuDetail(vod, page, hadLogin) {
  const notice = page('.pan-lock-title, .pan-lock-desc, .detail-panel-tag').text().replace(/\s+/g, '');
  if (!/登录后(?:才|即)?可(?:以)?(?:查看|获取|显示).{0,10}(?:网盘|链接|资源)|(?:请先|需要)登录.{0,8}(?:查看|获取|解锁)/.test(notice)) return vod;
  return { ...vod, loginRequired: true, loginProvider: 'woniu4k', loginRejected: hadLogin };
}

// 木偶/玩偶详情页的网盘分享链接位置随模板变体不同：
// 旧模板在 .module-row-text 的 data-clipboard-text，新模板（语料规则同款）
// 在 .module-row-title 的 <p> 文本或 <a href>。统一从资源行区域提取，
// 文本里混排的「链接: … 提取码: xxxx」也认，百度/123 提取码拼回 pwd 参数。
function shareLinks(page) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const text = String(value || '');
    const pwd = /(?:提取码|访问码|pwd)\s*[=:：]?\s*([A-Za-z0-9]{4,})/i.exec(text)?.[1] || '';
    for (const m of text.matchAll(/(?:https?:\/\/|magnet:\?)[^\s"'<>]+/gi)) {
      let url = m[0].replace(/[）)】\]，。；、]+$/, '');
      if (pwd && /(?:pan\.baidu\.com|123(?:684|865|912|592|pan)\.(?:com|cn))\//i.test(url) &&
          !/[?&]pwd=/i.test(url)) {
        url += (url.includes('?') ? '&' : '?') + 'pwd=' + encodeURIComponent(pwd);
      }
      if (!seen.has(url)) { seen.add(url); out.push(url); }
    }
  };
  page('[data-clipboard-text]').each((_, el) => push(page(el).attr('data-clipboard-text')));
  page('.module-row-title p, .module-row-info p, .module-row-text p')
    .each((_, el) => push(page(el).text()));
  page('.module-row-title a[href], .module-row-info a[href], .module-row-text a[href]')
    .each((_, el) => push(page(el).attr('href')));
  return out;
}

// 详情已拿到分享链接但网盘解析没出选集（资源失效/需登录对应网盘/解析超时）时，
// 把真实原因和首条分享链接带回播放器（可复制），不再只剩「没有可播放选集」。
function panDetailResult(vod, links, resolved) {
  if (resolved && resolved.vod_play_url) {
    return { ...resolved, ...vod, vod_play_from: resolved.vod_play_from,
      vod_play_url: resolved.vod_play_url, vod_content: vod.vod_content || resolved.vod_content };
  }
  if (!links || !links.length) {
    return { ...vod, error: '详情页未找到网盘分享链接，资源可能已下架或站点模板已变化，请更换站点或稍后重试' };
  }
  return { ...vod, shareUrl: links[0],
    error: '已找到网盘分享链接，但解析选集失败（资源可能已失效，或需先在配置中心登录对应网盘）。可复制分享链接手动打开' };
}

// 悦悦有时先返回正常剧集地址，直到取回清单才出现验证提示片。
// 只判断实际媒体行，不能凭时长、分片数量或个别插播片段拦截正片。
function isYueYueVerificationPlaylist(lines, base) {
  let found = false;
  for (const line of lines) {
    const uri = line.trim();
    if (!uri || uri.startsWith('#')) continue;
    let path;
    try { path = new URL(uri, base).pathname; } catch { return false; }
    if (!/\/2023\/03\/301159\/xl01\/(?:output_\d+\.ts|index2\.m3u8)$/i.test(path)) return false;
    found = true;
  }
  return found;
}

// 解析接口直接返回结构化提示。清单请求另加响应头，供 HLS 加载器区分普通 403。
function yueyueVerification(reply) {
  const code = 'YUEYUE_VERIFICATION_REQUIRED';
  if (reply) reply.code(403).header('X-TVBox-Playback-Error', code);
  return { code, message: '悦悦要求验证，未提供正片。' };
}

module.exports = { woniuDetail, shareLinks, panDetailResult, isYueYueVerificationPlaylist, yueyueVerification };
