'use strict';

// 只使用本次在阿里云盘发起、由用户在手机确认的登录任务。
// ck、t 和确认结果均留在引擎进程内，二维码图片由引擎统一生成。
async function requestQr(task) {
  const endpoint = task ? 'query.do?appName=aliyun_drive&fromSite=52&_bx_v=2.2.3' : 'generate.do';
  const fields = new URLSearchParams({
    appName: 'aliyun_drive', fromSite: '52', appEntrance: 'web', isMobile: 'false',
    lang: 'zh_CN', returnUrl: '', bizParams: '', _bx_v: '2.2.3'
  });
  if (task) {
    fields.set('t', task.t);
    fields.set('ck', task.ck);
    fields.set('navlanguage', 'zh-CN');
  }
  try {
    const response = await fetch('https://passport.aliyundrive.com/newlogin/qrcode/' + endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Referer: 'https://passport.aliyundrive.com/', Origin: 'https://passport.aliyundrive.com' },
      body: fields
    });
    if (response.ok) {
      const result = await response.json();
      if (!result.hasError && result.content?.data) return result.content.data;
    }
  } catch { /* 不回传上游响应或解析异常中的登录参数 */ }
  throw Error('阿里云盘扫码服务暂不可用，请重试');
}

async function startQr() {
  const { codeContent, ck, t } = await requestQr();
  if (!ck || !t || !/^https:\/\//i.test(codeContent)) throw Error('阿里云盘未返回有效二维码');
  return { qrUrl: codeContent, ck, t, message: '请使用阿里云盘 App 扫码，并在手机上确认登录' };
}

function terminal(status, msg) {
  return { code: 0, terminal: true, status, msg };
}

async function pollQr(task, confirm) {
  const data = await requestQr(task);
  switch (data.qrCodeStatus) {
    case 'NEW':
      return { code: 0, status: 'waiting', msg: task.message };
    case 'SCANED':
    case 'SCANNED':
      return { code: 0, status: 'scanned', msg: '已扫码，请在手机上确认登录' };
    case 'CANCELED':
    case 'CANCELLED':
      return terminal('error', '已取消阿里云盘登录，可重新扫码');
    case 'EXPIRED':
      return terminal('expired', '二维码已过期，请重新扫码');
    case 'CONFIRMED': {
      let token;
      try {
        const { pds_login_result: login } = JSON.parse(Buffer.from(data.bizExt, 'base64').toString('utf8'));
        token = login?.refreshToken || login?.refresh_token;
      } catch { /* 响应无效，保留之前的账号 */ }
      if (typeof token !== 'string' || !token.trim()) return terminal('error', '确认结果无有效凭据，请重新扫码');
      try {
        await confirm(token.trim());
        return terminal('success', '阿里云盘登录成功，凭据已保存');
      } catch {
        return terminal('error', '阿里云盘登录未完成，请重新扫码');
      }
    }
    default:
      return terminal('error', '无法确认阿里云盘登录状态，请重新扫码');
  }
}

module.exports = { startQr, pollQr, terminal };
