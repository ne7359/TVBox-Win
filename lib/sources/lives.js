'use strict';
const { httpRequest, decodeText, requestHeaders } = require('./http');
const liveHealth = require('./live-health');
const logger = require('../../main/logger');

function addLiveWarning(list, message) {
  list.push(message);
  logger.writeMain('warn', '[Live] ' + message);
}

const LIVES_MAX_GROUPS = 40;
const LIVES_MAX_CHANNELS = 4000;
const LIVES_MAX_SOURCES = 20;
const ADDRESS_RE = /^(https?|rtmp|rtsp|rtp|udp|file):\/\//i;

function stripDecorator(raw) {
  return String(raw || '')
    .replace(/^[\s•·・*\-—]+/, '')
    .replace(/[「」【】《》[\]（）()]/g, '')
    .trim();
}

function normalizeGroup(raw, fallback = '其它') {
  const name = stripDecorator(raw);
  if (!name) return normalizeGroup(fallback, '其它');
  if (/^(未分组|其他|其它|默认|default|undefined|null)$/i.test(name)) return '其它';
  if (/^游戏/.test(name)) return '游戏赛事';
  if (/^影视/.test(name)) return '影视轮播';
  if (/^咪咕/.test(name)) return '咪咕移动';
  return name;
}

function normalizeChannelKey(name) {
  return String(name || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•・\-_—]+/g, '')
    .replace(/[()（）[\]【】]/g, '');
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

function headersOf(live, url, headerRules) {
  const headers = normalizeHeaders(live && live.headers);
  if (live && live.ua) headers['User-Agent'] = String(live.ua);
  return url ? requestHeaders(url, headerRules, headers) : headers;
}

/* ================================================================
 * Lives parsing (m3u / txt(#genre#) / json gathers)
 * ================================================================ */
function parseM3UChannels(text, groupName) {
  const out = [];
  const fallback = normalizeGroup(groupName || '直播');
  let pending = null;
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const body = line.slice(line.indexOf(':') + 1);
      const comma = body.lastIndexOf(',');
      const attrs = comma >= 0 ? body.slice(0, comma) : body;
      const label = comma >= 0 ? body.slice(comma + 1).trim() : '';
      const pick = (key) => {
        const match = attrs.match(new RegExp(key + '="([^"]*)"', 'i'));
        return match ? match[1].trim() : '';
      };
      pending = {
        name: pick('tvg-name') || label,
        logo: pick('tvg-logo'),
        group: pick('group-title')
      };
      continue;
    }
    if (line.startsWith('#')) continue;
    if (!pending) {
      if (/^https?:\/\//i.test(line)) {
        out.push({ name: line.split('/').pop().slice(0, 40) || '未命名频道', logo: '', group: fallback, url: line });
      }
      continue;
    }
    out.push({
      name: pending.name || line,
      logo: pending.logo || '',
      group: normalizeGroup(pending.group, fallback),
      url: line
    });
    pending = null;
  }
  return out.filter(channel => channel.url && channel.name);
}

function parseTxtChannels(text, groupName) {
  const out = [];
  let group = normalizeGroup(groupName || '直播');
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (/#genre#?/i.test(line)) {
      group = normalizeGroup(line.split(',')[0], group);
      continue;
    }
    if (line.startsWith('#')) continue;
    const comma = line.indexOf(',');
    if (comma <= 0) continue;
    const name = line.slice(0, comma).trim();
    const value = line.slice(comma + 1).trim();
    if (!name || !value) continue;
    if (ADDRESS_RE.test(value)) {
      out.push({ name, logo: '', group, url: value });
      continue;
    }
    for (const part of value.split('#')) {
      const url = part.trim();
      if (ADDRESS_RE.test(url)) out.push({ name, logo: '', group, url });
    }
  }
  return out;
}

function parseJsonLives(obj, fallbackName) {
  const groups = [];
  const pushChannels = (groupName, channels) => {
    const list = [];
    for (const rawChannel of channels || []) {
      if (!rawChannel) continue;
      const channel = typeof rawChannel === 'string'
        ? (() => { const i = rawChannel.indexOf(','); return i > 0
            ? { name: rawChannel.slice(0,i).trim(), url: rawChannel.slice(i+1).trim() }
            : { name: '未命名频道', url: rawChannel.trim() }; })()
        : rawChannel;
      const urls = Array.isArray(channel.urls) ? channel.urls : [channel.url];
      for (const value of urls) {
        const url = String(value || '').trim();
        if (ADDRESS_RE.test(url)) {
          list.push({
            name: String(channel.name || '未命名频道').trim(),
            logo: String(channel.logo || channel.pic || ''),
            group: normalizeGroup(channel.group || groupName, fallbackName || '直播'),
            url
          });
        }
      }
    }
    if (list.length) groups.push({ name: normalizeGroup(groupName, fallbackName), channels: list });
  };
  if (Array.isArray(obj?.lives)) {
    for (const group of obj.lives) {
      const groupName = group?.group || group?.name || fallbackName || '直播';
      if (Array.isArray(group?.channels)) pushChannels(groupName, group.channels);
    }
  } else if (Array.isArray(obj?.channels)) {
    pushChannels(obj.group || fallbackName || '直播', obj.channels);
  } else if (Array.isArray(obj)) {
    pushChannels(fallbackName || '直播', obj);
  }
  return groups;
}

function parseLiveContent(text, name) {
  const trimmed = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];
  if (/#EXTM3U|#EXTINF/i.test(trimmed)) return parseM3UChannels(trimmed, name);
  if (/#genre#?/i.test(trimmed)) return parseTxtChannels(trimmed, name);
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return parseJsonLives(JSON.parse(trimmed), name).flatMap(group => group.channels);
    } catch {}
  }
  const urls = trimmed.split(/\r?\n/).map(line => line.trim()).filter(line => /^https?:\/\//i.test(line));
  return urls.length > 3
    ? urls.slice(0, 300).map((url, index) => ({
      name: '频道' + (index + 1),
      logo: '',
      group: normalizeGroup(name, '直播'),
      url
    }))
    : [];
}

/* ================================================================
 * Cross-source merge and health-aware ordering
 * ================================================================ */
function lineKey(line) {
  const headers = Object.entries(line.headers || {})
    .map(([key, value]) => [key.toLowerCase(), String(value)])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return line.url + '\n' + JSON.stringify(headers);
}

function isGenericGroup(name) {
  return /^(?:直播|其它|其他|默认)$/.test(name);
}

function mergeChannels(rawChannels) {
  const byChannel = new Map();
  for (const channel of rawChannels || []) {
    const url = String(channel?.url || '').trim();
    if (!url || !ADDRESS_RE.test(url)) continue;
    const name = String(channel.name || '').trim() || '未命名频道';
    const key = normalizeChannelKey(name) || name;
    const group = normalizeGroup(channel.group, channel.source || '直播');
    let entry = byChannel.get(key);
    if (!entry) {
      entry = { name, group, logo: channel.logo || '', url, lines: [] };
      byChannel.set(key, entry);
    } else {
      if (isGenericGroup(entry.group) && !isGenericGroup(group)) entry.group = group;
      if (!entry.logo && channel.logo) entry.logo = channel.logo;
    }
    const headers = normalizeHeaders(channel.headers);
    const line = { url, source: String(channel.source || '').trim(), headers };
    if (!entry.lines.some(existing => lineKey(existing) === lineKey(line))) entry.lines.push(line);
  }

  const groups = new Map();
  let total = 0;
  for (const channel of byChannel.values()) {
    if (!channel.lines.length) continue;
    channel.url = channel.lines[0].url;
    channel.lines = channel.lines.slice(0, 12);
    let group = groups.get(channel.group);
    if (!group) {
      group = { name: channel.group, channels: [] };
      groups.set(channel.group, group);
    }
    group.channels.push(channel);
  }

  const ordered = [...groups.values()].map(group => {
    group.channels.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return group;
  }).sort((a, b) => {
    if (a.name === '其它') return 1;
    if (b.name === '其它') return -1;
    return b.channels.length - a.channels.length || a.name.localeCompare(b.name, 'zh-CN');
  });

  const out = [];
  for (const group of ordered) {
    if (out.length >= LIVES_MAX_GROUPS || total >= LIVES_MAX_CHANNELS) break;
    const channels = group.channels.slice(0, LIVES_MAX_CHANNELS - total);
    if (!channels.length) continue;
    out.push({ name: group.name, channels });
    total += channels.length;
  }
  return out;
}

async function collectLiveGroups(entries, headerRules = []) {
  const liveWarnings = [];
  const results = await Promise.allSettled((entries || []).slice(0, LIVES_MAX_SOURCES).map(async (live) => {
    if (!live) return [];
    // 直播源可直接列出分组/频道（channels/groups），不必再给列表地址。
    if (!live.url && (Array.isArray(live.channels) || Array.isArray(live.groups) || Array.isArray(live.lives))) {
      const name = String(live.name || live.group || '直播').trim() || '直播';
      const obj = Array.isArray(live.groups) ? { lives: live.groups }
        : Array.isArray(live.lives) ? live : { group: name, channels: live.channels };
      return parseJsonLives(obj, name).flatMap(group => group.channels)
        .map(channel => ({ ...channel, source: name, headers: headersOf(live, channel.url, headerRules) }));
    }
    if (!live.url) return [];
    const name = String(live.name || '直播').trim() || '直播';
    const headers = headersOf(live);
    const response = await httpRequest(String(live.url), {
      headers,
      headerRules,
      timeout: 12000
    });
    if (response.statusCode >= 400) throw new Error(`HTTP ${response.statusCode}`);
    return parseLiveContent(decodeText(response.body, response.headers), name)
      .map(channel => ({ ...channel, source: name, headers: headersOf(live, channel.url, headerRules) }));
  }));

  const all = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'rejected') {
      addLiveWarning(liveWarnings, `直播源「${(entries[i] && entries[i].name) || i}」加载失败: ${(result.reason && result.reason.message) || result.reason}`);
      continue;
    }
    if (!result.value || !result.value.length) {
      addLiveWarning(liveWarnings, `直播源「${(entries[i] && entries[i].name) || i}」内容为空或格式不支持`);
      continue;
    }
    all.push(...result.value);
  }
  return { groups: mergeChannels(all), liveWarnings };
}

function getLives(state) {
  if (state.livesPromise) return state.livesPromise;
  state.livesPromise = collectLiveGroups(state.config.lives, state.headerRules || [])
    .catch(() => ({ groups: [], liveWarnings: [] }))
    .then(({ groups, liveWarnings }) => {
      state.livesGroups = groups;
      if (liveWarnings?.length) state.warnings = (state.warnings || []).concat(liveWarnings);
      if (!groups.length) {
        state.livesPromise = null;
        if (state.byKey.delete('__lives__')) {
          state.sites = state.sites.filter(site => !site._virtualLives);
          if (state.stats) {
            state.stats.total = Math.max(0, state.stats.total - 1);
            state.stats.playable = Math.max(0, state.stats.playable - 1);
            state.stats.hasLives = false;
          }
        }
      }
      return groups;
    });
  return state.livesPromise;
}

/* ================================================================
 * Lives engine
 * ================================================================ */
function channelToVod(gi, ci, channel) {
  return {
    vod_id: `g${gi}-${ci}`,
    vod_name: channel.name,
    vod_pic: channel.logo || '',
    vod_remarks: '直播'
  };
}

function channelLines(channel) {
  if (Array.isArray(channel?.lines) && channel.lines.length) return channel.lines;
  if (!channel?.url) return [];
  return [{ url: channel.url, source: '', headers: {} }];
}

function lineLabels(lines) {
  const used = new Map();
  return lines.map((line, index) => {
    const base = String(line.source || '').trim() || `线路${index + 1}`;
    const count = (used.get(base) || 0) + 1;
    used.set(base, count);
    return count === 1 ? base : `${base} (${count})`;
  });
}

function warmGroup(group) {
  if (!liveHealth.isConfigured() || !group || !Array.isArray(group.channels)) return;
  const entries = [];
  for (const channel of group.channels.slice(0, 60)) {
    for (const line of channelLines(channel)) {
      entries.push(line);
      if (entries.length >= liveHealth.MAX_URLS) break;
    }
    if (entries.length >= liveHealth.MAX_URLS) break;
  }
  if (entries.length) liveHealth.probe(entries, { timeout: 4000, maxUrls: liveHealth.MAX_URLS }).catch(() => {});
}

function findLine(groups, url, flag) {
  let fallback = null;
  for (const group of groups || []) {
    for (const channel of group.channels || []) {
      for (const line of channelLines(channel)) {
        if (line.url !== url) continue;
        if (!fallback) fallback = line;
        if (flag && line.source === flag) return line;
      }
    }
  }
  return fallback;
}

async function livesEngineCall(state, site, action, payload, options = {}) {
  let groups;
  if (site._virtualLives) {
    groups = await getLives(state);
  } else {
    if (!state.siteLives) state.siteLives = new Map();
    let cached = state.siteLives.get(site.key);
    if (!cached) {
      const liveEntries = (site._liveUrls?.length ? site._liveUrls : [site._liveUrl || site.api])
        .map(url => ({
          name: site.name || '直播', url,
          ua: (site.ext && site.ext.ua) || '',
          headers: (site.ext && site.ext.headers) || {}
        }));
      const result = await collectLiveGroups(liveEntries, state.headerRules || []);
      cached = result.groups;
      if (cached.length) state.siteLives.set(site.key, cached);
    }
    groups = cached;
  }
  if (!groups?.length) throw new Error('直播源不可用（列表为空或格式不支持）');

  const PAGE = 60;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    const cls = groups.map((group, i) => ({ type_id: `g${i}`, type_name: group.name }));
    const first = groups[0];
    return { class: cls, list: first.channels.slice(0, PAGE).map((channel, ci) => channelToVod(0, ci, channel)) };
  }
  if (action === 'category') {
    const gi0 = parseInt(String(payload.tid || '').replace(/^g/, ''), 10) || 0;
    const gi = Math.min(gi0, groups.length - 1);
    const group = groups[gi];
    const pg = Number(payload.pg) || 1;
    const start = (pg - 1) * PAGE;
    warmGroup(group);
    return {
      list: group.channels.slice(start, start + PAGE).map((channel, ci) => channelToVod(gi, start + ci, channel)),
      pagecount: Math.ceil(group.channels.length / PAGE)
    };
  }
  if (action === 'detail') {
    const match = /^g(\d+)-(\d+)$/.exec(String(payload.id || ''));
    if (!match) throw new Error('无效的频道 id');
    const gi = parseInt(match[1], 10);
    const ci = parseInt(match[2], 10);
    const group = groups[gi];
    const channel = group && group.channels[ci];
    if (!channel) throw new Error('频道不存在');

    const lines = channelLines(channel);
    if (lines.length && liveHealth.isConfigured()) {
      await liveHealth.probe(lines, {
        force: options.refresh === true,
        timeout: 4000,
        maxUrls: 8
      }).catch(() => {});
    }
    const ordered = liveHealth.rankEntries(lines);
    const labels = lineLabels(ordered);
    const safeName = String(channel.name || '直播').replace(/[$#]/g, ' ');
    return {
      list: [{
        vod_id: payload.id,
        vod_name: channel.name,
        vod_pic: channel.logo || '',
        vod_remarks: group.name,
        type_name: group.name,
        vod_play_from: labels.join('$$$'),
        vod_play_url: ordered.map(line => `${safeName}$${line.url}`).join('$$$')
      }]
    };
  }
  if (action === 'play') {
    const url = String(payload.id || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('无效的直播地址');
    const line = findLine(groups, url, String(payload.flag || ''));
    return { url, header: line?.headers || {} };
  }
  if (action === 'search') {
    const wd = String(payload.wd || '').toLowerCase();
    const out = [];
    for (let gi = 0; gi < groups.length && out.length < 100; gi++) {
      groups[gi].channels.forEach((channel, ci) => {
        if (out.length < 100 && channel.name.toLowerCase().includes(wd)) {
          out.push(channelToVod(gi, ci, channel));
        }
      });
    }
    return { list: out };
  }
  throw new Error('未知操作: ' + action);
}

module.exports = {
  getLives,
  collectLiveGroups,
  livesEngineCall,
  parseM3UChannels,
  parseTxtChannels,
  parseJsonLives,
  parseLiveContent,
  normalizeGroup,
  normalizeChannelKey,
  mergeChannels,
  channelLines
};
