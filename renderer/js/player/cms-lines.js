// 一些 CMS 同时提供同一部剧的网页线路和 HLS 线路。仅当整组集名、次序均一致时，
// 首播才可以省掉网页解析，避免缺集、倒序或同名多季导致播错。
function episodeUrl(raw) {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    if (/(^|\.)(?:tvbox-engine\.invalid|tvbox-gateway\.invalid|localhost|pan\.quark\.cn|drive\.uc\.cn|pan\.baidu\.com|alipan\.com|aliyundrive\.com|115\.com|123pan\.com|cloud\.189\.cn|caiyun\.139\.com|pan\.xunlei\.com)$/i.test(url.hostname)) return null;
    return url;
  } catch { return null; }
}

function isMirror(page, direct) {
  const name = page?.name?.trim().toLowerCase();
  if (!name || /网盘|云盘|夸克|百度|阿里|天翼|移动|迅雷|光鸭|直播|quark|baidu|alipan|aliyun|^uc|^ali$|^pan|115|123盘|m3u8$/i.test(name)) return false;
  const label = direct?.name?.trim().toLowerCase();
  if (!label || !label.endsWith('m3u8') || label.slice(0, -4).replace(/[\s_-]+$/, '') !== name) return false;
  if (!page.eps?.length || page.eps.length !== direct.eps?.length) return false;
  const names = new Set();
  return page.eps.every((ep, index) => {
    const candidate = direct.eps[index];
    if (!ep?.name || names.has(ep.name) || ep.name !== candidate?.name) return false;
    names.add(ep.name);
    const original = episodeUrl(ep.id);
    const media = episodeUrl(candidate.id);
    if (!original || !media || original.host !== media.host || !/\.m3u8$/i.test(media.pathname)) return false;
    // 厂长的 /share/<影片>/<集> 与 /play/<影片>/<集>/index.m3u8 还能核对路径中的标识。
    const share = original.pathname.match(/^\/share\/(.+)\/?$/);
    const play = media.pathname.match(/^\/play\/(.+)\/index\.m3u8$/i);
    if (share && play) return share[1].replace(/\/$/, '') === play[1];
    return /\.(?:s?html?|php)$/i.test(original.pathname) ||
      (/\/(?:play|watch|share|video|vod)\//i.test(original.pathname) && !/\.\w+$/i.test(original.pathname));
  });
}

function cmsVod(payload) {
  return payload?.isCms === true && !payload.live && !['push', '__lives__'].includes(payload.siteKey);
}

// 保持线路索引和实际播放请求不变，原线路仍可手选或用于失败回退。
export function initialCmsLine(lines, payload) {
  if (!cmsVod(payload) || payload.resume || lines.length < 2) return 0;
  const index = lines.findIndex((line, i) => i > 0 && isMirror(lines[0], line));
  return index > 0 ? index : 0;
}

// 在集首/集尾只跳过当前线路的镜像，手动换线、自动容灾仍可访问所有线路。
export function adjacentLine(lines, index, step, payload) {
  for (let i = index + step; i >= 0 && i < lines.length; i += step) {
    if (cmsVod(payload) && (isMirror(lines[index], lines[i]) || isMirror(lines[i], lines[index]))) continue;
    return i;
  }
  return -1;
}
