import { djb2 } from '../ui.js';

export function resolveEpisode(lines, h) {
  if (!h) return null;
  const matches = lines.map((line, i) => ({ line, i })).filter(({ line }) => line.name === h.lineName);
  if (!h.lineName && lines[h.lineIndex]) matches.push({ line: lines[h.lineIndex], i: h.lineIndex });
  for (const { line, i } of matches) {
    let ep = h.epId ? line.eps.findIndex(e => e.id === h.epId) : -1;
    if (ep < 0 && h.epName && line.eps.filter(e => e.name === h.epName).length === 1) ep = line.eps.findIndex(e => e.name === h.epName);
    if (ep < 0 && !h.epName && !h.epId && !h.lineName && line.eps[h.epIndex]) ep = h.epIndex;
    if (ep >= 0) return { li: i, ei: ep, seek: Math.max(0, Number(h.startSeek ?? h.currentTime) || 0) };
  }
  return null;
}

// 错误原文可能含分享地址或账号信息，诊断只记录分类。
export function playbackFailure(kind, message) {
  const text = String(message || '');
  if (/未登录|请(?:先|重新|再次).{0,24}登录|(?:还没有|未)配置.{0,20}(?:token|cookie)|(?:cookie|登录状态|登录凭据).{0,10}(?:失效|过期)/i.test(text)) return 'login';
  if (/额度不足|超出.{0,8}(?:额度|配额)|容量不足|空间不足|配额已用完/.test(text)) return 'quota';
  if (/分享.{0,20}(?:已失效|已被取消|不含视频|不存在)|未返回分享链接|资源已删除|已停止分享/.test(text)) return 'unavailable';
  if (/stoken|过期|转存/i.test(text)) return 'refresh';
  if (/超时|abort|timeout/i.test(text)) return 'timeout';
  if (/没有可播放|未解析出可播放|未返回可播放地址|未获取到影片详情|未返回选集|没有解析出线路/.test(text)) return 'no_media';
  if (/network|econn|socket|fetch|连接中断/i.test(text)) return 'network';
  return kind;
}

export function episodeNumber(name) {
  const text = String(name || '').normalize('NFKC')
    .replace(/^\[\s*[\d.]+\s*[kmgt]i?b\s*\]\s*/i, '')
    .replace(/【[^】]*】$/g, '').replace(/\.(?:mp4|mkv|avi|srt|ass|vtt|ssa)$/i, '').trim();
  const pair = text.match(/S(\d{1,2})[\s._-]*E(\d{1,3})(?!\d)/i)
    || text.match(/(?:^|\D)(\d{1,2})x(\d{1,3})(?!\d)/i)
    || text.match(/第\s*(\d{1,2})\s*季\s*第?\s*(\d{1,3})\s*[集话]/);
  if (pair) return { season: Number(pair[1]), episode: Number(pair[2]) };
  const single = text.match(/第\s*(\d{1,3})\s*[集话]/)
    || text.match(/(?:^|[^a-z])EP?[\s._-]*(\d{1,3})(?!\d)/i)
    || text.match(/^(\d{1,3})(?=$|[\s._-]+(?:[248]k|\d{3,4}p|uhd|web|zh|chs|cht)(?![a-z0-9]))/i);
  return single ? { episode: Number(single[1]) } : null;
}

// 不同网盘可能倒序、缺集或合并多季。只有唯一匹配才允许沿用播放进度。
export function matchEpisode(line, index, target) {
  const current = line?.eps[index];
  if (!current || !target?.eps?.length) return -1;
  if (target === line) return index;
  const from = episodeNumber(current.name);
  const unique = predicate => {
    const i = target.eps.findIndex(predicate);
    return i >= 0 && target.eps.findLastIndex(predicate) === i ? i : -1;
  };
  const name = current.name && unique(ep => ep.name === current.name);
  if (Number.isInteger(name) && name >= 0) return name;
  const sameNumber = ep => {
    const to = episodeNumber(ep.name);
    return from && to && from.episode === to.episode &&
      (from.season == null || to.season == null || from.season === to.season);
  };
  if (current.id) {
    const byId = unique(ep => ep.id === current.id && (!from || !episodeNumber(ep.name) || sameNumber(ep)));
    if (byId >= 0) return byId;
  }
  if (from) return unique(sameNumber);
  return line.eps.length === 1 && target.eps.length === 1 && !episodeNumber(target.eps[0].name) ? 0 : -1;
}

// 只改写本机外部源 API。原始签名直链和内置站点参数保持不变。
export function freshSpiderUrl(url) {
  if (!url?.startsWith('/api/ext/spider/')) return url;
  const u = new URL(url, 'http://localhost');
  u.searchParams.set('refresh', '1');
  return u.pathname + u.search;
}

// 普通链接沿用半小时复用窗口。明确给出过期时间时预留一分钟。
export function linkDeadline(url, at) {
  const limit = at + 30 * 60e3;
  try {
    const params = new URL(url).searchParams;
    for (const name of ['expires', 'expire', 'Expires', 'exp', 'deadline']) {
      const value = params.get(name);
      if (!/^(?:\d{10}|\d{13})$/.test(value || '')) continue;
      const expiry = Number(value) * (value.length === 10 ? 1000 : 1);
      return Math.min(limit, expiry - 60000);
    }
  } catch {}
  return limit;
}

export function workHash(work) {
  return djb2(JSON.stringify([work.sourceId, work.siteKey, String(work.vodId)])).toString(36);
}
export function subtitleKey(work, line, ep) {
  const ident = JSON.stringify([line?.name, ep?.name, ep?.id]);
  return 'tvbox_sub_v2_' + workHash(work) + '_' + djb2(ident).toString(36);
}
export function preferredTrack(tracks, language, kind) {
  if (!language) return -1;
  const exact = tracks.findIndex(t => [t.name, t.title, t.lang].includes(language));
  if (exact >= 0) return exact;
  const re = { zh: /中文|汉语|国语|普通话|简体|繁体|chi|zho|^zh/i, en: /英|eng|^en/i, ja: /日|jpn|^ja/i, yue: /粤|yue|cant/i }[language];
  return re ? tracks.findIndex(t => re.test([t.name, t.title, t.lang].join(' ')) && (kind !== 'sub' || t.isText !== false || /PGS/i.test(t.codec))) : -1;
}
