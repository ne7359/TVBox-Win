'use strict';
const { httpRequest, endpoints } = require('./http');
const { tryJsonParse } = require('./config');

// 网盘搜索适配器拿到分享页后，统一交给后端推送蜘蛛转存、枚举并生成可播放选集。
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
    // 网络类瞬时故障重试一次短超时；超大分享的合法慢解析仍按原超时处理。
    const flaky = /请求超时|socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE/i.test(String(e.message || e));
    if (!flaky) throw e;
    r = await attempt(20000);
  }
  if (r.statusCode >= 400) throw new Error(`推送解析 HTTP ${r.statusCode}`);
  const pj = tryJsonParse(r.body.toString('utf8'));
  const vod = pj && Array.isArray(pj.list) && pj.list[0];
  if (!vod || !vod.vod_play_url) {
    throw new Error(String(pj?.message || pj?.msg || pj?.error || '未解析到可播放文件'));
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
  const message = String(error?.message || error);
  let hint = '网盘分享未解析出可播放文件，请检查原分享或选择其他资源';
  if (/已失效|已取消|被取消|已删除|被牛吃|41011|404/.test(message)) hint = '该网盘分享已失效或已被取消，请选择其他资源';
  else if (/没有可播放|不含视频|无媒体/.test(message)) hint = '该分享中没有可播放的视频，请选择其他资源';
  else if (/提取码/.test(message)) hint = '提取码缺失或错误，请检查分享链接';
  else if (/登录|Cookie|凭据/i.test(message)) hint = '请先在设置中心登录对应网盘，再重试';
  else if (/超时|timeout|ECONN|socket hang up/i.test(message)) hint = '网盘分享解析超时，请稍后重试';
  else if (/暂不支持|不支持/.test(message)) hint = '当前播放器暂不支持该网盘类型，请选择其他资源';
  return { error: hint, ...(url ? { shareUrl: url } : {}) };
}

module.exports = { pushResolveDetail, pushPlay, shareFailure, pushEndpoint };
