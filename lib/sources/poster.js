'use strict';

const posterFields = [
  'vod_pic', 'vodPic', 'pic_url', 'pic', 'img', 'cover', 'poster', 'image',
  'cover_url', 'poster_url', 'img_url', 'image_url', 'vod_pic_thumb', 'thumbnail', 'thumb'
];

// 只解析已有的图片地址。保留原始绝对地址上的签名和豆瓣 @Referer 后缀。
function posterUrl(item, base, { rootRelative = false } = {}) {
  for (const field of posterFields) {
    const value = item?.[field];
    if (typeof value !== 'string') continue;
    const raw = value.trim();
    if (!raw || /^(?:0|null|undefined|none)$|^[?#]/i.test(raw)) continue;
    if (/^data:image\//i.test(raw) || /^\/(?:api\/stream\?|(?:api\/)?imageProxy(?:[/?]|$))/i.test(raw)) return raw;
    try {
      const absolute = /^https?:\/\//i.test(raw);
      const origin = /^https?:\/\//i.test(base) ? base : undefined;
      // CMS 常把 upload/… 存为相对站点根目录的路径。显式 ./ 和 ../ 仍按接口目录解析。
      const relative = rootRelative && origin && !raw.startsWith('.') ? new URL('/', origin) : origin;
      const url = !origin && raw.startsWith('//') ? new URL('https:' + raw) : new URL(raw, relative);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
      return absolute ? raw : url.href;
    } catch { /* 某个字段损坏时继续尝试其他图片字段 */ }
  }
  return '';
}

function normalizePosters(list, base, options) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const pic = posterUrl(item, base, options);
    if (pic || item.vod_pic) item.vod_pic = pic;
  }
}

module.exports = { posterFields, posterUrl, normalizePosters };
