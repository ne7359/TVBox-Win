// 只解析展示信息。站点的原始标题、选集顺序与播放 ID 留在播放模型中。
export function episodeLabel(raw) {
  const original = String(raw ?? '').trim();
  const file = original.replace(/【[^】]*】\s*$/, '');
  const code = file.match(/(?:^|[^a-z\d])(?:S(\d{1,3})[. _-]*)?E(?:P)?[. _-]*(\d{1,5})(?!\d)/i);
  const cn = file.match(/第\s*(\d{1,5})\s*[集话期]/);
  const number = code?.[2] || cn?.[1];
  const season = code?.[1] || file.match(/第\s*(\d+)\s*季/)?.[1];
  const resolution = file.match(/(?:4320p|2160p|1080[pi]|720p|480p|[248]K(?![a-z\d]))/i)?.[0].toUpperCase();
  const quality = ({'4320P':'8K','2160P':'4K'})[resolution] || resolution;
  const codec = /(?:HEVC|[hx][. ]?265)/i.test(file) ? 'HEVC'
    : /(?:AVC|[hx][. ]?264)/i.test(file) ? 'H.264' : /\bAV1\b/i.test(file) ? 'AV1' : '';
  const size = file.match(/(?:^|[\s[(【])(\d+(?:\.\d+)?)\s*([kmgt]i?b)(?=[\s\])】]|$)/i);
  const hdr = file.match(/HDR10\+?|HDR|Dolby[ .]Vision|杜比视界/i)?.[0];
  const meta = [quality, hdr, codec, size && size[1] + ' ' + size[2].toUpperCase()].filter(Boolean);
  const series = season ? '第 ' + Number(season) + ' 季' : '';
  const episode = number ? '第 ' + Number(number) + ' ' + (cn ? cn[0].slice(-1) : '集') : '';
  // 短标题和带剧情名的条目仍用原文，切勿把年份、片名中的数字当作集号。
  const formatted = !!episode && !!(code || (cn && (meta.length || /\.(mp4|mkv|ts|avi|mov)/i.test(file))));
  return {
    title: formatted ? [series, episode].filter(Boolean).join(' · ') : original,
    episode, series, formatted, meta: meta.join(' · '), original
  };
}
