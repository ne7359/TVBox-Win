'use strict';

// Only the authenticated PC API receives the account cookie. In particular,
// the returned signed media URL and any CDN redirects never receive it here.
async function shareOriginal(client, uc, token, config) {
  const api = new URL(config.shareDownloadUrl);
  if (api.origin !== 'https://pc-api.uc.cn' || api.pathname !== '/1/clouddrive/file/download' ||
      api.username || api.password) throw Error('UC 接口地址无效');
  const cookie = await uc.cookie();
  if (!cookie) throw Error('请先登录 UC 网盘');
  const reply = await client.post(api.href, {
    fids: [token.fid], fids_token: [token.shareFidToken], pwd_id: token.shareId,
    stoken: token.stoken, speedup_session: ''
  }, {headers: {...uc.shareDownloadHeaders(), Cookie:cookie}, timeout:15000,
    maxRedirects:0, validateStatus:()=>true});
  if (reply.status===401 || +reply.data?.code===401) throw Error('UC 登录已失效，请重新登录');
  if (reply.status===403 || +reply.data?.code===403) throw Error('UC 未授权此文件的直接下载，请切换至 UC 原画线路');
  let file = reply.data?.data ?? reply.data;
  if (Array.isArray(file)) file=file[0];
  if (Array.isArray(file?.list)) file=file.list[0];
  if (reply.status!==200 || !file?.download_url) throw Error('UC 未返回原画直链，请切换至 UC 原画线路');
  const url = new URL(file.download_url);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('UC 媒体地址无效');
  const expected = Number(file.size);
  // Some signed URLs point to a short placeholder even with a 200 response
  // from the API. Check length with one byte before accepting the original.
  if (Number.isSafeInteger(expected) && expected>0) {
    const probe=await client.get(url.href, {headers:{Range:'bytes=0-0','User-Agent':config.driveUserAgent},
      timeout:10000, maxRedirects:4, responseType:'stream', validateStatus:()=>true});
    try {
      if (probe.status!==200 && probe.status!==206) throw Error('UC 原画直链不可用，请切换至 UC 原画线路');
      const total=probe.status===206
        ? Number(/^bytes \d+-\d+\/(\d+)$/i.exec(probe.headers['content-range']||'')?.[1])
        : Number(probe.headers['content-length']);
      if (total>0 && total!==expected)
        throw Error('UC 返回的内容大小与原文件不符，可能是短预览。请切换至 UC 原画线路');
    } finally { probe.data?.destroy?.(); }
  }
  return url.href;
}

function bestAvailable(streams) {
  // A file may have several TV renditions. Order in the response is not a
  // quality guarantee. Only use URLs the provider marks as available.
  const score = x => Number(x.width)*Number(x.height) ||
    ({'4k':8294400,'2k':3686400,super:2073600,high:921600,normal:409920,low:230400}[x.resolution] || 0);
  return (Array.isArray(streams) ? streams : []).filter(x =>
    /^https?:\/\//i.test(x?.url||'') && ![false,0,'0','false'].includes(x.accessable) &&
    ![false,0,'0','false'].includes(x.accessible)).sort((a,b)=>score(b)-score(a))[0]?.url || '';
}
module.exports={shareOriginal,bestAvailable};
