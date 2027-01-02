// 字幕编码和时间轴格式转换，独立于 DOM 与播放器生命周期。
function decodeSubBuffer(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) {}
  try { return new TextDecoder('gbk').decode(buf); } catch (e) {}
  return new TextDecoder('utf-8').decode(buf);
}

function fmtVttTime(sec) {
  const total = Math.max(0, Math.round(sec * 1000));
  const parts = [Math.floor(total / 3600000), Math.floor(total / 60000) % 60, Math.floor(total / 1000) % 60];
  return parts.map(n => String(n).padStart(2, '0')).join(':') + '.' + String(total % 1000).padStart(3, '0');
}

function toVTT(text) {
  text = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
  if (/^\s*WEBVTT/i.test(text)) return text;
  // SRT
  if (/-->/.test(text) && /，|,/.test(text.split('\n')[0] || '') !== undefined) {
    const blocks = text.split(/\n\s*\n/);
    const out = ['WEBVTT', ''];
    let any = false;
    for (const b of blocks) {
      const lines = b.split('\n').filter(l => l.trim());
      const tIdx = lines.findIndex(l => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(l));
      if (tIdx < 0) continue;
      any = true;
      const timing = lines[tIdx].replace(/,/g, '.');
      const body = lines.slice(tIdx + 1).join('\n').replace(/<[^>]+>/g, '');
      out.push(timing, body, '');
    }
    if (any) return out.join('\n');
  }
  // ASS / SSA
  if (/\[Events\]/i.test(text)) {
    const out = ['WEBVTT', ''];
    let format = null, any = false;
    for (const line of text.split('\n')) {
      if (/^Format:/i.test(line)) {
        format = line.replace(/^Format:/i, '').split(',').map(s => s.trim().toLowerCase());
      } else if (/^Dialogue:/i.test(line) && format) {
        const parts = line.replace(/^Dialogue:/i, '').split(',');
        const si = format.indexOf('start'), ei = format.indexOf('end'), ti = format.indexOf('text');
        if (si < 0 || ei < 0 || ti < 0) continue;
        const parse = (t) => {
          const m = t.trim().match(/(\d+):(\d+):(\d+)[.,](\d+)/);
          return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / (m[4].length === 2 ? 100 : 1000) : 0;
        };
        const start = parse(parts[si]), end = parse(parts[ei]);
        const body = parts.slice(ti).join(',').replace(/\{\\[^}]*\}/g, '').replace(/\\N/gi, '\n');
        if (body.trim()) { any = true; out.push(`${fmtVttTime(start)} --> ${fmtVttTime(end)}`, body.trim(), ''); }
      }
    }
    if (any) return out.join('\n');
  }
  return 'WEBVTT\n\n' + text;
}

export { decodeSubBuffer, fmtVttTime, toVTT };

// 两类渐进字幕都使用 NDJSON。TextDecoder 负责跨分片字符，最后一行不要求换行。
export async function* subtitleEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let tail = '';
  let complete = false;
  try {
    while (!complete) {
      const { value, done } = await reader.read();
      complete = done;
      const lines = (tail + decoder.decode(value, { stream: !done })).split('\n');
      tail = done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.type === 'error') throw new Error(event.error);
        if (event?.type === 'blocks' || event?.type === 'done') yield event;
      }
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// 在线结果只使用经当前播放器时长校验的会话缓存。旧版把自动机翻也写成了永久字幕。
export function rememberedSubtitle(saved) {
  if (!saved?.vtt || saved.source === 'online') return null;
  if (!saved.source && /^在线\s*[·•]/.test(saved.name || '')) return null;
  return saved;
}

// 外挂可能没有语言标签。自动加载前核实字幕正文，拒绝返回的网页、纯外语和越界时间轴。
// 手动选择的本地文件、URL 和其他语言的轨道不受此限制。
export function matchesChineseTrack(vtt, duration) {
  const limit = duration + Math.min(60, Math.max(8, duration * 0.02));
  let rows = 0, chinese = 0, last = 0;
  for (const block of vtt.split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(line => line.includes('-->'));
    if (i < 0) continue;
    const end = lines[i].match(/-->\s*(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{1,3})/);
    if (!end) continue;
    last = Math.max(last, (Number(end[1]) || 0) * 3600 + Number(end[2]) * 60 + Number(end[3]) + Number('0.' + end[4]));
    const body = lines.slice(i + 1).join('').replace(/<[^>]*>/g, '');
    if (!/\p{L}/u.test(body)) continue;
    rows++;
    if (body.split('\n').some(line => /\p{Script=Han}/u.test(line) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(line))) chinese++;
  }
  return Number.isFinite(duration) && duration > 0 && rows > 0 && chinese >= rows * 0.65 &&
    last > 0 && last <= limit && (duration < 300 || last >= duration * 0.7);
}
