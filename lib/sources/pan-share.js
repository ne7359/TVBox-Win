'use strict';
const { httpRequest, endpoints } = require('./http');
const { tryJsonParse } = require('./config');

// 网盘搜索适配器拿到分享页后，统一交给后端推送蜘蛛转存、枚举并生成可播放选集。
function pushEndpoint(action) {
  return `${endpoints.backendUrl}/spider/push/${action}`;
}

async function pushResolveDetail(shareUrl) {
  // 连接异常和 HTTP 200 空列表中的网络错误统一交给播放器重试一次。
  // 避免在单次 60 秒的详情请求内再叠加第二次推送解析。
  const r = await httpRequest(pushEndpoint('detail'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: shareUrl }),
    timeout: 55000,
    allowLoopback: true
  });
  const pj = tryJsonParse(r.body.toString('utf8'));
  const vod = pj && Array.isArray(pj.list) && pj.list[0];
  if (r.statusCode >= 400 || typeof vod?.vod_play_url !== 'string' || !vod.vod_play_url.trim()) {
    const reason = [pj?.message, pj?.msg, pj?.error].find(v => typeof v === 'string' && v.trim());
    const error = new Error(reason || '未解析到可播放文件');
    error.status = r.statusCode;
    throw error;
  }
  return vod;
}

async function pushPlay(id, flag = '') {
  const r = await httpRequest(pushEndpoint('play'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: String(id || ''), flag: String(flag || '') }),
    timeout: 90000,
    allowLoopback: true
  });
  const obj = tryJsonParse(r.body.toString('utf8'));
  if (obj && obj.url && typeof obj.url === 'string') return obj;
  // 后端 5xx 的 message 是具体原因（例如未登录 UC/夸克）；error 只是通用状态文本。
  throw new Error(String((obj && (obj.message || obj.msg || obj.error)) || `推送解析失败 (HTTP ${r.statusCode})`));
}

// 分享解析失败不生成虚假选集，避免把分享页当媒体；错误只返回可操作提示和原链接。
function shareFailure(error, url) {
  const message = String(error?.message || error).replace(/https?:\/\/\S+/gi, '');
  const network = [error?.code, error?.cause?.code, message].join(' ');
  let hint = '网盘分享未解析出可播放文件，请检查原分享或选择其他资源';
  if (/提取码|访问码|取件码/.test(message)) hint = '提取码缺失或错误，请检查分享链接';
  else if (error?.status === 401 || /登[录陆]|Cookie|凭据/i.test(message)) hint = '请先在设置中心登录对应网盘，再重试';
  else if ([404, 410].includes(error?.status) || /已失效|已取消|被取消|已删除|被牛吃|41011|\b404\b/.test(message)) hint = '该网盘分享已失效或已被取消，请选择其他资源';
  else if (/没有可播放|不含视频|无媒体|目录为空|空目录|文件夹为空|没有视频文件/.test(message)) hint = '该分享中没有可播放的视频，请选择其他资源';
  else if (/超时|timed?\s*out|ETIMEDOUT/i.test(network) || [408, 504].includes(error?.status)) hint = '网盘分享解析超时，请稍后重试';
  else if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS lookup failed|(?:域名|DNS)\s*解析失败|没有可用的公网解析结果/i.test(network)) {
    hint = '网盘域名解析失败，请稍后重试';
  } else if (/ECONN|EPIPE|ENETUNREACH|EHOSTUNREACH|ERR_NETWORK|UND_ERR_SOCKET/i.test(network) ||
      /socket (?:disconnected|hang up|closed)|connection[ _](?:reset|refused|aborted|closed)|network ?error|fetch failed/i.test(network) ||
      /网络(?:连接)?(?:异常|失败|错误)|连接(?:中断|断开|被?重置|被?拒绝)/.test(network) ||
      [502, 503].includes(error?.status)) hint = '网盘分享解析时网络连接中断，请稍后重试';
  else if (/暂不支持|不支持/.test(message)) hint = '当前播放器暂不支持该网盘类型，请选择其他资源';
  return { error: hint, ...(url ? { shareUrl: url } : {}) };
}

module.exports = { pushResolveDetail, pushPlay, shareFailure, pushEndpoint };
