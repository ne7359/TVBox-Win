'use strict';

// 只检查资源区提示。导航栏的登录按钮或影片简介里出现「登录」并不代表受限。
function woniuDetail(vod, page, hadLogin) {
  const notice = page('.pan-lock-title, .pan-lock-desc, .detail-panel-tag').text().replace(/\s+/g, '');
  if (!/登录后(?:才|即)?可(?:以)?(?:查看|获取|显示).{0,10}(?:网盘|链接|资源)|(?:请先|需要)登录.{0,8}(?:查看|获取|解锁)/.test(notice)) return vod;
  return { ...vod, loginRequired: true, loginProvider: 'woniu4k', loginRejected: hadLogin };
}

module.exports = { woniuDetail };
