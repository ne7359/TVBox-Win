'use strict';

// 清单已经由播放网关按最终跳转地址改写。只消费网关产生的媒体地址，不请求密钥和字幕。
function child(uri, kind) {
  if (!uri?.startsWith('/api/stream?')) return;
  const params = new URLSearchParams(uri.slice(uri.indexOf('?') + 1));
  if (params.get('hls') === kind) return params.get('url');
}

function parsePlaylist(text, position) {
  let variant, init, seconds = 0, duration, range, previous;
  const variants = [], segments = [], audio = new Map();
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    if (value.startsWith('#EXT-X-STREAM-INF:')) {
      variant = { bandwidth: Number(/(?:[:,])BANDWIDTH=(\d+)/.exec(value)?.[1]) || Infinity,
        audio: /[:,]AUDIO="([^"]+)"/.exec(value)?.[1] };
    } else if (value.startsWith('#EXT-X-MEDIA:') && /[:,]TYPE=AUDIO(?:,|$)/.test(value)) {
      const group = /[:,]GROUP-ID="([^"]+)"/.exec(value)?.[1];
      const url = child(/[:,]URI="([^"]+)"/.exec(value)?.[1], 'playlist');
      if (group && url && (!audio.has(group) || /[:,]DEFAULT=YES(?:,|$)/.test(value))) audio.set(group, url);
    } else if (value.startsWith('#EXT-X-MAP:')) {
      const url = child(/URI="([^"]+)"/.exec(value)?.[1], 'asset');
      const r = /BYTERANGE="(\d+)@(\d+)"/.exec(value);
      init = url && { url, range: r ? [+r[2], +r[2] + +r[1] - 1] : undefined };
    } else if (value.startsWith('#EXTINF:')) {
      duration = parseFloat(value.slice(8));
    } else if (value.startsWith('#EXT-X-BYTERANGE:')) {
      range = value.slice(17).split('@').map(Number);
    } else if (!value.startsWith('#')) {
      if (variant) {
        const url = child(value, 'playlist');
        if (url) variants.push({ url, ...variant });
        variant = null;
        continue;
      }
      if (!(duration > 0 && Number.isFinite(duration))) continue;
      const url = child(value, 'asset');
      let span;
      if (range) {
        const start = range[1] ?? (previous?.url === url ? previous.end + 1 : NaN);
        span = [start, start + range[0] - 1];
        previous = { url, end: span[1] };
      } else previous = undefined;
      seconds += duration;
      if (url && seconds > position && segments.length < 3) segments.push({ url, range: span, init });
      range = duration = undefined;
    }
  }
  if (variants.length) {
    const first = variants.sort((a, b) => a.bandwidth - b.bandwidth)[0];
    return { variant: first.url, audioUrl: audio.get(first.audio) };
  }
  if (!/^#EXT-X-(?:ENDLIST|PLAYLIST-TYPE:VOD)\s*$/m.test(text)) return {};
  return { segments };
}

async function prepareHls(url, seconds, get, first, nativeHls = false) {
  const resources = [];
  let audio;
  for (let depth = 0; depth < 3; depth++) {
    const manifest = first || await get(url, 'playlist');
    first = null;
    const text = manifest.buf.toString('utf8').trimStart();
    if (!text.startsWith('#EXTM3U')) return [];
    const { variant, segments, audioUrl } = parsePlaylist(text, seconds);
    resources.push(manifest);
    audio ||= audioUrl;
    if (variant) { url = variant; continue; }
    if (!segments?.length) return [];
    const fetched = new Set();
    async function warm(item) {
      for (const part of [item.init, item]) {
        if (!part) continue;
        const key = JSON.stringify([part.url, part.range]);
        if (fetched.has(key)) continue;
        fetched.add(key);
        resources.push(await get(part.url, 'asset', part.range));
      }
    }
    // 首片若无法预取，不为一张清单改变播放内核。分离音轨优先缓存默认音轨的起播片段。
    await warm(segments[0]);
    if (audio) {
      try {
        const playlist = await get(audio, 'playlist');
        const track = parsePlaylist(playlist.buf.toString('utf8'), seconds).segments;
        if (track?.length) {
          resources.push(playlist);
          await warm(track[0]);
        }
      } catch { /* 可选音轨失败不丢弃已就绪的画面。 */ }
    }
    // 原生解封装器在按时间定位前可能先探测开头两片。与起播片段共用同一份预算。
    const probe = nativeHls && seconds > 0 ? parsePlaylist(text, 0).segments.slice(0, 2) : [];
    for (const item of [...segments.slice(1), ...probe]) {
      try { await warm(item); } catch { break; }
    }
    return resources;
  }
  return [];
}

module.exports = { prepareHls, parsePlaylist };
