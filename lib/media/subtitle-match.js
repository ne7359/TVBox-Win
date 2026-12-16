'use strict';

// 不把文件大小、分辨率、扩展名和网盘目录当作片名或集号。
const mediaSuffix = /\.(?:mp4|mkv|avi|ts|mov|flv|wmv|webm|m2ts|srt|vtt|ssa|ass|html?)$/i;
const releaseTag = /^(?:\d{3,4}[pi]|[248]k|uhd|web(?:rip|dl)?|dl|blu(?:ray)?|ray|remux|h|hevc|avc|[hx]26[45]|aac|ddp?|hdr\d*|dv|atmos|mkv|mp4|ts|mov|srt|chs|cht|chi|zh|en|eng|chinese|简中|繁中|简体|繁体|中字)$/i;
const yearPattern = /(?:^|\D)((?:19|20)\d{2})(?!\d)/;
function cleanName(value) {
  return String(value || '').normalize('NFKC').replace(/【[^】]*】|\[[^\]]*\]/g, tag => {
    const label = tag.slice(1, -1).trim();
    return /^(?:S\d{1,2}E\d{1,3}|EP?\d{1,3}|第\s*\d{1,3}\s*[集话]|\d{1,3}|(?:19|20)\d{2})$/i.test(label) ? ' ' + label + ' ' : ' ';
  }).trim().replace(mediaSuffix, '').trim();
}

function episodeOf(value) {
  const s = cleanName(value);
  let m = s.match(/S(\d{1,2})[\s._-]*E(\d{1,3})(?!\d)/i) ||
    s.match(/(?:^|\D)(\d{1,2})x(\d{1,3})(?!\d)/i) ||
    s.match(/第\s*(\d{1,2})\s*季\s*第?\s*(\d{1,3})\s*[集话]/);
  if (m) return { s: +m[1], e: +m[2], index: m.index };
  m = s.match(/第\s*(\d{1,3})\s*[集话]/) || s.match(/(?:^|[^a-z])EP?[\s._-]*(\d{1,3})(?!\d)/i) ||
    s.match(/^(\d{1,3})(?=$|[\s._-]+(?:[248]k|\d{3,4}p|uhd|web|bd|hdr|原画|高清|超清|简中|繁中|chs|cht|zh)(?![a-z0-9]))/i) ||
    s.match(/(?:^|[\s._-])(\d{2,3})(?=$|[\s._-]+(?:[248]k|\d{3,4}p|web|chs|cht|zh)(?![a-z0-9]))/i);
  return m ? { s: null, e: +m[1], index: m.index } : null;
}

function titlePart(text, episode) {
  const words = text.slice(0, episode?.index ?? text.length).split(/[\s._-]+/);
  const limit = words.findIndex(word => /^(?:19|20)\d{2}$/.test(word) || releaseTag.test(word));
  return words.slice(0, limit < 0 ? words.length : limit).join(' ').trim();
}
function titleKey(s) {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}
function useful(name) {
  const key = titleKey(name);
  return key.length >= 2 && !/^\d+$/.test(key) && !releaseTag.test(name) &&
    !/^(?:正片|全集|播放|电影|国语|高清|蓝光|未知影片|分享播放|第\d+集)$/i.test(key);
}

function parseTitleAndEpisode(epName, vodName) {
  const raw = cleanName(epName);
  const title = String(vodName || '').trim();
  const episode = episodeOf(raw);
  const year = raw.match(yearPattern)?.[1] || title.match(yearPattern)?.[1] || '';
  const stem = titlePart(raw, episode);
  const ascii = /^[a-z][a-z\d' &!:,]*$/i.test(stem) && useful(stem) ? stem : '';
  const normalized = cleanName(title).replace(/[\s(（._-]*(?:19|20)\d{2}[）)]?$/, '').trim();
  const cjk = !/^https?:\/\//i.test(title) && useful(normalized) ? normalized : '';
  return { ascii, cjk, episode, year };
}

function matchingCandidates(entries, episode, year, title) {
  const matches = [];
  for (const item of entries) {
    let file = item.slug.split('/').pop();
    try { file = decodeURIComponent(file.replace(/\+/g, ' ')); } catch { continue; }
    const raw = cleanName(file);
    const ep = episodeOf(raw);
    if (episode ? !ep || ep.e !== episode.e || (episode.s != null && ep.s !== episode.s) : ep) continue;
    const date = raw.match(yearPattern)?.[1];
    if (year && date !== year) continue;
    if (title != null && (!useful(title) || titleKey(titlePart(raw, ep)) !== titleKey(title))) continue;
    matches.push({ item, season: ep?.s, date });
  }
  const ambiguous = key => new Set(matches.map(m => m[key]).filter(v => v != null)).size > 1;
  if (ambiguous('season') || ambiguous('date')) return [];
  const chinese = m => /\[chi\]|zh-cn|zh-tw|chs|cht/i.test(m.item.slug);
  return matches.sort((a, b) => Number(chinese(b)) - Number(chinese(a))).map(m => m.item);
}

function selectCandidate(...args) {
  return matchingCandidates(...args)[0] || null;
}

// 在首批字幕交给播放器之前检查完整 SRT 的时间轴。也用于缓存命中。
function fitsDuration(cues, seconds) {
  if (!cues.length) return false;
  const last = cues.reduce((max, cue) => Math.max(max, cue.end), 0) / 1000;
  return Number.isFinite(seconds) && seconds > 0 && last > 0 &&
    last <= seconds + Math.min(60, Math.max(8, seconds * 0.02)) &&
    (seconds < 300 || last >= seconds * 0.7);
}

function containsChinese(cues) {
  const lines = cues.filter(cue => /\p{L}/u.test(cue.text));
  const chinese = lines.filter(cue => cue.text.split('\n').some(line =>
    /\p{Script=Han}/u.test(line) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(line)));
  return lines.length > 0 && chinese.length >= lines.length * 0.65;
}

module.exports = { parseTitleAndEpisode, selectCandidate, matchingCandidates, fitsDuration, containsChinese };
