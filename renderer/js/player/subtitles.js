import { $, el, toast } from '../ui.js';
import { safeFetchJson, decodePanInfo } from '../spider.js';
import * as store from '../store.js';
import { PgsDecoder, pgsBlockInfo } from './pgs.js';
import { subtitleKey, episodeNumber, preferredTrack } from './playback-state.js';
import { decodeSubBuffer, fmtVttTime, toVTT, subtitleEvents, rememberedSubtitle, matchesChineseTrack } from './subtitle-formats.js';

// 字幕轨道、轮询和图片缓存只属于当前播放器，不在多个窗口间共享。
export function createSubtitles({
  video, stage, S, work, currentLine, currentEp, currentRawUrl,
  rememberTrack, showOsd, logDiag
}) {
  let available = [];
  let autoEpoch = 0;
  function cancelSubtitleRequests() {
    autoEpoch++;
    S.translating = false;
    S.externalCtl?.abort();
    S.shareCtl?.abort();
    S.externalCtl = S.shareCtl = null;
    S.subCtl?.abort();
    S.onlineCtl?.abort();
    S.subCtl = S.onlineCtl = null;
    S.subExtracting = false;
  }
  function reset() {
    cancelSubtitleRequests();
    releaseSubtitleTap();
    clearSubTracks();
    available = [];
    S.subtitleOff = !!S.trackPrefs.off;
    S.manualTrack = false;
    updateSubBtn('none');
  }
  window.addEventListener('pagehide', () => { cancelSubtitleRequests(); releaseSubtitleTap(); });
  function subMemoryKey() { return subtitleKey(work, currentLine(), currentEp()); }
  function subMemory() { return rememberedSubtitle(store.readJSON(subMemoryKey(), null)); }
  function clearChoice() {
    cancelSubtitleRequests();
    S.subtitleOff = true;
    rememberTrack({ off: true, sub: '' });
    clearSubTracks();
    store.writeJSON(subMemoryKey(), null);
    updateSubBtn('none');
    renderSubMenu();
  }

  function clearSubTracks() {
    S.mpv?.send('sid','no');
    for (const t of video.querySelectorAll('track')) {
      try { if (t.src && t.src.startsWith('blob:')) URL.revokeObjectURL(t.src); } catch (e) {}
      t.remove();
    }
    clearEmbeddedTextTrack();   // 渐进挂载的 JS TextTrack 不在 DOM 里，单独清
    stopPgsSubtitle();          // PGS 位图覆盖层
    stopTapTextSubtitle();      // 随播随提的文字轨轮询
  }

  function mountVtt(name, vtt) {
    clearSubTracks();
    if(S.mpv) { S.mpv.send('sub',vtt); return; }
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = name;
    track.default = true;
    track.src = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
    const show = () => { if (track.isConnected) track.track.mode = 'showing'; };
    track.addEventListener('load', () => { shiftCues(track.track); show(); }, { once: true });
    video.appendChild(track);
    setTimeout(show, 150);
  }

  function rememberVtt(name, vtt) {
    if (vtt.length < 400e3 && S.siteKey && S.vodId) store.writeJSON(subMemoryKey(), { name, vtt, source: 'selected' });
  }
  function applySubtitle(name, subText, automatic = false) {
    const vtt = toVTT(subText);
    if (automatic && !matchesChineseTrack(vtt, mediaDuration())) return false;
    if (S.subtitleOff) rememberTrack({ off: false });
    S.subtitleOff = false;
    S.manualTrack = !automatic;
    S.extSubApplied = true;
    cancelSubtitleRequests();
    mountVtt(name, vtt);
    if (!automatic) rememberVtt(name, vtt);
    updateSubBtn('external', name);
    showOsd('字幕：' + name);
    return true;
  }

  function updateSubBtn(state, name) {
    S.subName = name;
    const btn = $('#btnSub');
    btn.classList.toggle('active', state === 'external');
    btn.title = name ? `字幕（C）· 当前：${name}` : '字幕（C）';
  }

  async function loadSubFromText(name, buf) {
    const text = decodeSubBuffer(buf);
    applySubtitle(name, text);
  }

  async function loadSubFromUrl(url, name, opts = {}) {
    const { gen = S.gen, quiet } = opts;
    if (!quiet) { cancelSubtitleRequests(); S.manualTrack = true; }
    S.externalCtl?.abort();
    const ctl = S.externalCtl = new AbortController();
    try {
      // 字幕 CDN 常校验 Referer/Cookie/UA（网盘外链尤甚）：必须与视频流一致带
      // S.curHeader——缺了会 403/挂起，串行队列被单个死链拖死。
      // 分享字幕直读（/api/subtitle/share）返回的已是本网关代理地址，直接用
      const proxied = url.startsWith('/api/')
        ? url
        : `/api/stream?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader || {}))}`;
      // 死链封顶 20s：此前 fetch 无超时，首条挂链会把整条串行队列无限拖住
      const timer = setTimeout(() => ctl.abort(), 20000);
      let buf;
      try {
        const res = await fetch(proxied, { signal: ctl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        buf = await res.arrayBuffer();
      } finally { clearTimeout(timer); }
      if (gen !== S.gen || S.externalCtl !== ctl) return false;   // 下载期间已换集/换线：丢弃
      if (quiet && (S.manualTrack || S.subtitleOff)) return false;
      if (!applySubtitle(name || '网络字幕', decodeSubBuffer(buf), quiet)) return false;
      renderSubMenu();
      return true;
    } catch (e) {
      if (gen !== S.gen || S.externalCtl !== ctl) return false;
      const msg = e.name === 'AbortError' ? '超时(20s)' : String(e.message || e);
      logDiag({ event: 'sub_fail' });
      if (!quiet) toast(`字幕加载失败：${msg}`, 'err');
      return false;
    } finally {
      if (S.externalCtl === ctl) S.externalCtl = null;
    }
  }

  function mediaDuration() {
    return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : S.subtitleDuration;
  }

  function registerTracks(subs) {
    available = Array.isArray(subs) ? subs.filter(s => s && typeof s.url === 'string' && s.url) : [];
  }

  // 片源明确关联的字幕优先。只有与当前集相符且内容是中文的轨道才自动挂载。
  async function autoSubtitle(gen) {
    if (S.translating || S.manualTrack || S.onlineCtl || S.externalCtl || S.shareCtl) return;
    const epoch = ++autoEpoch;
    const current = () => epoch === autoEpoch && S.canplayed && gen === S.gen && !S.manualTrack &&
      !S.subtitleOff && !S.subExtracting && !S.extSubApplied;
    if (!current() || subMemory() || Array.from(video.textTracks).some(t => t.mode === 'showing' && /^(subtitles|captions)$/.test(t.kind))) return;
    const ep = currentEp();
    if (!ep) return;
    const pan = ep.id ? decodePanInfo(ep.id) : null;
    if (!available.length && pan) {
      const q = new URLSearchParams({
        provider: pan.provider, shareId: pan.shareId, fid: pan.fid || '',
        subFid: pan.subFid || '', subToken: pan.subToken || '', stoken: pan.stoken || '',
        name: ep.name || ''
      });
      const ctl = S.shareCtl = new AbortController();
      try {
        const out = await safeFetchJson('/api/subtitle/share?' + q, null, 95000, ctl.signal);
        if (!current() || S.shareCtl !== ctl) return;
        registerTracks(out?.subs);
        if (!available.length) logDiag({ event: 'share_sub_miss', provider: pan.provider });
      } catch {
        if (!current() || S.shareCtl !== ctl) return;
        logDiag({ event: 'share_sub_miss', provider: pan.provider, kind: 'request' });
      } finally {
        if (S.shareCtl === ctl) S.shareCtl = null;
      }
    }
    const wanted = episodeNumber(ep.name);
    const possible = available.filter(track => {
      const number = episodeNumber(track.name);
      if (!number) return true;
      return wanted && number.episode === wanted.episode &&
        (wanted.season == null || number.season == null || wanted.season === number.season);
    });
    const chinese = track => /中文|简体|繁体|简中|繁中|中字|\b(?:zh|chi|zho|chs|cht)\b/i.test([track.name, track.lang].join(' '));
    possible.sort((a, b) => Number(chinese(b)) - Number(chinese(a)));
    for (const track of possible.slice(0, 4)) {
      if (!current()) return;
      if (await loadSubFromUrl(track.url, track.name || '片源字幕', { gen, quiet: true })) return;
    }
    if (current() && S.options.onlineChinese !== false) await onlineSubtitle(gen, false);
  }

  // 机翻是本次播放的显式操作，切集、关闭或另选一轨都会取消。
  async function onlineSubtitle(gen, translate) {
    const ep = currentEp();
    if (!ep || gen !== S.gen) return;
    const duration = mediaDuration();
    if (!S.canplayed || !Number.isFinite(duration) || duration <= 0) {
      if (translate) toast('请等待视频时长加载完成后再试', 'warn', 3000);
      return;
    }
    if (translate) cancelSubtitleRequests();
    else if (S.subtitleOff || S.manualTrack || S.extSubApplied || S.onlineCtl || subMemory()) return;
    const q = new URLSearchParams({
      title: S.vod?.vod_name || '', ep: ep.name || '',
      series: currentLine()?.eps?.length > 1 ? '1' : '0', duration: String(duration),
      translate: translate ? '1' : '0'
    });
    const ctl = S.onlineCtl = new AbortController();
    const current = () => gen === S.gen && S.onlineCtl === ctl;
    const onlineAt = performance.now();
    const timer = setTimeout(() => ctl.abort(), 180000);
    const state = { list: [], seen: new Set() };
    const name = translate ? '在线 · 中文（本集机翻）' : '在线 · 中文';
    const kind = translate ? 'translate' : 'chinese';
    S.translating = translate;
    if (translate) { renderSubMenu(); showOsd('正在查找本集匹配的英文字幕…'); }
    try {
      const res = await fetch('/api/subtitle/online?' + q, { signal: ctl.signal });
      if (!res.ok) throw Error('HTTP ' + res.status);
      let complete = false, mounted = false;
      for await (const msg of subtitleEvents(res.body)) {
        if (!current()) return;
        if (msg.type === 'done') { complete = true; continue; }
        if (!msg.blocks?.length) continue;
        if (!mounted) {
          if (!translate && (S.extSubApplied || S.subExtracting || S.manualTrack || S.subtitleOff || subMemory())) return;
          const track = video.addTextTrack('subtitles', name, 'zh-CN');
          clearSubTracks();
          embeddedTextTrack = track;
          track.mode = 'showing';
          if (translate) {
            if (S.subtitleOff) rememberTrack({ off: false });
            S.manualTrack = true;
            S.subtitleOff = false;
          }
          S.subExtracting = true;
          mounted = true;
          updateSubBtn('external', name);
          logDiag({ event: 'online_sub_first', kind, waitMs: Math.round(performance.now() - onlineAt) });
        }
        addEmbeddedCues(state, 'embedded', msg.blocks);
        if (S.mpv) {
          const lines = state.list.map(cue=>{
            const times=cueTimes.get(cue) || [cue.startTime,cue.endTime];
            return fmtVttTime(times[0])+' --> '+fmtVttTime(times[1])+'\n'+cue.text+'\n';
          });
          S.mpv.send('sub','WEBVTT\n\n'+lines.join('\n'));
        }
      }
      if (!current()) return;
      if (!complete || !state.list.length) throw Error('在线源无可用字幕');
      logDiag({ event: 'online_sub_hit', kind, cues: state.list.length });
    } catch (e) {
      if (!current()) return;
      if (state.list.length) {
        logDiag({ event: 'online_sub_partial', kind, cues: state.list.length });
      } else {
        const failure = e.name === 'AbortError' ? 'timeout' : /匹配|未搜到|缺少有效/.test(e.message) ? 'no_match' : 'request';
        logDiag({ event: 'online_sub_miss', kind, reason: failure });
      }
      if (translate) toast(e.name === 'AbortError' ? '字幕翻译超时' : e.message || '本集字幕翻译失败', 'err', 4000);
    } finally {
      clearTimeout(timer);
      if (current()) {
        S.subExtracting = S.translating = false;
        S.onlineCtl = null;
        renderSubMenu();
      }
    }
  }

  async function importFile(file) {
    if (!file) return;
    cancelSubtitleRequests();
    const gen = S.gen, epoch = autoEpoch;
    S.manualTrack = true;
    const bytes = await file.arrayBuffer();
    if (gen !== S.gen || epoch !== autoEpoch) return;
    await loadSubFromText(file.name, bytes);
    renderSubMenu();
  }
  $('#subFileInput').addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';
    await importFile(file);
  });
  stage.addEventListener('dragover', e => e.preventDefault());
  stage.addEventListener('drop', e => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (/\.(srt|ass|ssa|vtt)$/i.test(file.name)) importFile(file);
    else toast('请拖入 .srt / .ass / .ssa / .vtt 字幕文件', 'err');
  });

  function restoreRememberedSub() {
    if (!S.siteKey || !S.vodId || S.subExtracting || S.subtitleOff || S.manualTrack) return;
    const saved = subMemory();
    if (saved?.vtt) {
      S.manualTrack = true;
      mountVtt(saved.name, saved.vtt);
      updateSubBtn('external', saved.name + '（记忆）');
    }
  }

  function renderSubMenu() {
    const menu = $('#subMenu');
    menu.innerHTML = '';
    menu.append(el('div', { class: 'cm-title' }, '字幕',
      el('span', { class: 'grow' }),
      el('span', { style: { cursor: 'pointer' }, onclick: clearChoice }, '关闭字幕')));
    if (S.subtitleOff) menu.append(el('div', { class: 'cm-item', onclick: () => {
      rememberTrack({ off: false, sub: '' }); S.subtitleOff = false; S.manualTrack = false; S.extSubApplied = false;
      renderSubMenu();
      const idx = preferredTrack(S.embeddedSubs, S.trackPrefs.sub || S.options.subLang || 'zh', 'sub');
      if (idx >= 0) extractEmbeddedSubtitle(S.embeddedSubs[idx], true);
      else autoSubtitle(S.gen);
    } }, '恢复自动字幕'));
    const online = el('button', {
      class: 'cm-item', type: 'button', id: 'translateEpisode',
      onclick: () => {
        if (!S.translating) { onlineSubtitle(S.gen, true); return; }
        cancelSubtitleRequests();
        if (S.subName === '在线 · 中文（本集机翻）') {
          clearSubTracks();
          updateSubBtn('none');
        }
        renderSubMenu();
      }
    }, S.translating ? '取消本集机翻' : '手动机翻英文字幕（仅本集）');
    menu.append(online, el('div', { class: 'cm-note' },
      S.options?.onlineChinese === false ? '已关闭在线自动搜索' : '在线自动加载只使用匹配的中文字幕'));
    if (S.subName) menu.append(el('div', { class: 'cm-note' }, '当前字幕 · ' + S.subName));
    for (const [i, item] of available.entries()) {
      menu.append(el('div', {
        class: 'cm-item', onclick: () => loadSubFromUrl(item.url, item.name || '片源字幕')
      }, el('span', { class: 'grow' }, item.name || '片源字幕 ' + (i + 1))));
    }
    if (S.embeddedSubs.length) {
      const allGraphic = S.embeddedSubs.every((t) => t.isText === false);
      const anyPgs = S.embeddedSubs.some((t) => t.isText === false && /PGS/i.test(t.codec || ''));
      menu.append(el('div', { class: 'cm-note' }, allGraphic
        ? (anyPgs ? `内嵌字幕轨 ${S.embeddedSubs.length} 条均为图形字幕（PGS 位图，按原始排版叠加显示，随播放同步）` : `内嵌字幕轨 ${S.embeddedSubs.length} 条均为图形字幕（暂不支持）`)
        : `内嵌字幕轨 ${S.embeddedSubs.length} 条（点击加载；超大文件随播放同步提取）`));
      const list = el('div', { class: 'cm-scroll' });   // 全部轨可滚动：原盘常带十几种语言
      for (const t of S.embeddedSubs) {
        const pgs = t.isText === false && /PGS/i.test(t.codec || '');
        const other = t.isText === false && !pgs;
        list.append(el('div', {
          class: 'cm-item',
          onclick: () => extractEmbeddedSubtitle(t)
        }, el('span', { class: 'grow' }, `${t.name || t.title || t.lang || '轨道 ' + t.trackId}${pgs ? '（图形）' : other ? '（图形·暂不支持）' : ''}`),
          el('span', { class: 'muted', style: { fontSize: '11px' } }, t.codec || t.lang || '')));
      }
      menu.append(list);
      menu.append(el('div', { class: 'cm-sep' }));
    }
    menu.append(el('div', { class: 'cm-item', onclick: () => $('#subFileInput').click() }, '📂 打开本地字幕…'));
    menu.append(el('div', { class: 'cm-note' }, '也可以直接把字幕文件拖进播放器'));
    menu.append(el('div', { class: 'cm-sep' }));
    const input = el('input', { class: 'cm-input', placeholder: '粘贴字幕 URL（.srt/.ass/.vtt）' });
    menu.append(input);
    menu.append(el('div', { class: 'cm-item', onclick: async () => {
      const u = input.value.trim();
      if (!u) return;
      const ok = await loadSubFromUrl(u, 'URL 字幕');
      if (ok) renderSubMenu();
    } }, '⬇ 从 URL 加载'));
  }

  // ===== 内嵌字幕渐进挂载：提取是分钟级（多 GB 全文件流式扫描），但字幕不必等扫完——
  // 网关把解析出的字幕块按 NDJSON 流式推送，这里用 TextTrack.addCue 即到即挂
  // （VTTCue 可运行时插入），扫到哪显示到哪：体感从「等好几分钟」变「几秒出字幕」
  let embeddedTextTrack = null;
  function clearEmbeddedTextTrack() {
    if (!embeddedTextTrack) return;
    try { for (const cue of Array.from(embeddedTextTrack.cues || [])) embeddedTextTrack.removeCue(cue); embeddedTextTrack.mode = 'disabled'; } catch {}
    embeddedTextTrack = null;
  }
  const cueTimes = new WeakMap();
  function shiftCues(track) {
    if (!track?.cues) return;
    const delta = Number(S.trackPrefs?.subOffset) || 0;
    for (const cue of Array.from(track.cues)) {
      const base = cueTimes.get(cue) || [cue.startTime, cue.endTime];
      cueTimes.set(cue, base);
      cue.startTime = Math.max(0, base[0] + delta);
      cue.endTime = Math.max(cue.startTime + 0.001, base[1] + delta);
    }
  }
  function addEmbeddedCues(state, trackRef, blocks) {
    for (const b of blocks) {
      const key = b.ms + '|' + b.text;
      if (state.seen.has(key)) continue;   // 重叠窗口/重复推送去重
      state.seen.add(key);
      const start = Math.max(0, b.ms) / 1000;
      let cue;
      const end = Number(b.end) > Number(b.ms) ? Number(b.end) / 1000 : start + 5;
      try { cue = new VTTCue(start, end, String(b.text).replace(/\r/g, '')); } catch (e) { continue; }
      state.list.push(cue);
      const liveTrack = trackRef === 'embedded' ? embeddedTextTrack : trackRef;
      if (!liveTrack) continue;
      try { liveTrack.addCue(cue); } catch (e) { continue; }
    }
    // 相邻修正（窗口乱序到达，全量重排最稳）：prev.end 收紧到 next.start，避免重叠双显
    for (const cue of state.list) {
      const base = cueTimes.get(cue);
      if (base) { cue.startTime = base[0]; cue.endTime = base[1]; cueTimes.delete(cue); }
    }
    state.list.sort((a, b) => a.startTime - b.startTime);
    for (let i = 1; i < state.list.length; i++) {
      const prev = state.list[i - 1], cur = state.list[i];
      if (prev.endTime > cur.startTime) {
        try { prev.endTime = Math.max(prev.startTime + 0.3, cur.startTime); } catch (e) {}
      }
    }
    if (S.trackPrefs?.subOffset) shiftCues(trackRef === 'embedded' ? embeddedTextTrack : trackRef);
  }
  // 仅完整提取的内嵌字幕可写入按集记忆，在线字幕不落盘。
  function saveEmbeddedMemory(name, cueList) {
    const sorted = [...cueList].map(c => cueTimes.has(c) ? { startTime: cueTimes.get(c)[0], endTime: cueTimes.get(c)[1], text: c.text } : c).sort((a, b) => a.startTime - b.startTime);
    const out = ['WEBVTT', ''];
    for (let i = 0; i < sorted.length; i++) {
      const s = sorted[i].startTime;
      const nextS = i + 1 < sorted.length ? sorted[i + 1].startTime : s + 4;
      const e = Math.min(nextS, s + 10, Math.max(0.5, sorted[i].endTime));
      out.push(`${fmtVttTime(s)} --> ${fmtVttTime(e)}`, sorted[i].text, '');
    }
    rememberVtt(name, out.join('\n'));
  }

  async function extractEmbeddedSubtitle(track, auto = false) {
    cancelSubtitleRequests();
    S.subtitleOff = false;
    S.manualTrack = true;
    if (!auto) rememberTrack({ off: false, sub: track.lang || track.name || track.title });
    if(S.mpv) {
      clearSubTracks();
      S.extSubApplied=true;
      S.mpv.send('sid',track.trackId);
      updateSubBtn('external',track.name || track.lang);
      renderSubMenu();
      return;
    }
    const raw = currentRawUrl();
    if (!raw) return;
    const gen = S.gen;
    // 静默开始：字幕上来本身就是反馈，只在出错时提示。
    // 整轨清理（含记忆字幕的 blob track）：手动点提取 = 明确要用提取结果，防双显
    clearSubTracks();
    // PGS 图形字幕是位图，没有文字可提：改为随播随提 + 画布叠加，原生排版显示
    if (track.isText === false) {
      if (/PGS/i.test(track.codec || '') && S.mediaContainer === 'mkv') { startPgsSubtitle(track); renderSubMenu(); return; }
      toast(`暂不支持 ${track.codec || '该'} 图形字幕（目前支持 PGS 位图字幕）`, 'err', 5000);
      return;
    }
    // 网盘 MKV 已有随播收集器时复用实际播放字节，避免整文件并发扫描与画面争带宽。
    if (S.panProxy && S.mediaContainer === 'mkv' && subTap?.url === raw && subTap.ready) {
      startTapTextSubtitle(track, true);
      renderSubMenu();
      return;
    }
    try { embeddedTextTrack = video.addTextTrack('subtitles', `内嵌字幕${track.lang ? ' · ' + track.lang : ''}`, track.lang || ''); } catch (e) {}
    if (!embeddedTextTrack) { toast('无法创建字幕轨', 'err'); return; }
    embeddedTextTrack.mode = 'showing';
    S.subExtracting = true;   // canplay 的记忆字幕挂载让位（否则 restoreRememberedSub 会清掉本轨）
    const state = { list: [], seen: new Set() };
    const ctl = new AbortController();
    S.subCtl = ctl;
    // 提取器截止 20 分钟：客户端超时留到 25 分钟，避免渲染层先放弃
    const timer = setTimeout(() => ctl.abort(), 1500000);
    try {
      const u = `/api/subtitle/embed?url=${encodeURIComponent(raw)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader))}&track=${track.trackId}`;
      const res = await fetch(u, { signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('ndjson')) {
        // 兜底：老格式（一次性 JSON）
        const out = await res.json();
        if (gen !== S.gen || S.subCtl !== ctl) return;
        if (out && out.text) { applySubtitle(`内嵌 · ${out.name || track.name || '轨道'}`, out.text); renderSubMenu(); }
        else toast(`提取失败：${(out && out.error) || '未知错误'}`, 'err', 4000);
        return;
      }
      let doneMsg;
      for await (const msg of subtitleEvents(res.body)) {
        if (gen !== S.gen || S.subCtl !== ctl) return;
        if (msg.type === 'blocks') addEmbeddedCues(state, 'embedded', msg.blocks);
        else if (msg.type === 'done') doneMsg = msg;
      }
      if (gen !== S.gen || S.subCtl !== ctl) return;
      const name = '内嵌 · ' + (doneMsg?.name || track.name || '轨道');
      // 网关缓存命中时只回送完整字幕，不会再发送 blocks。
      if (!state.list.length) {
        if (doneMsg?.text) { applySubtitle(name, doneMsg.text); renderSubMenu(); }
        else toast('提取完成但没有可显示的字幕内容', 'err', 4000);
        return;
      }
      updateSubBtn('external', name);
      saveEmbeddedMemory(name, state.list);
      showOsd(`字幕：${name}`);
      renderSubMenu();
    } catch (e) {
      if (gen !== S.gen || S.subCtl !== ctl) return;
      // 保留轨号和编码，不记录直链。
      logDiag({ event: 'sub_extract_fail', track: track.trackId, codec: track.codec || '', partial: state.list.length });
      // 整轨提取不可用（文件超过提取上限 / 超时 / 断流…）且已有部分也没挂上：改随播随提——
      // 不再整文件扫描，播放器读到哪字幕出到哪
      if (!state.list.length && S.mediaContainer === 'mkv' && subTap && subTap.url === currentRawUrl()) {
        logDiag({ event: 'sub_tap_fallback', track: track.trackId, codec: track.codec || '' });
        startTapTextSubtitle(track);
        renderSubMenu();
        return;
      }
      if (state.list.length) {
        // 中断但已有部分字幕：保留已挂载内容继续可看
        toast(`提取中断（已挂载 ${state.list.length} 条，先看已扫到的部分）：${e.message || e}`, 'err', 6000);
        // 部分覆盖写入记忆会让下次播放的未覆盖区间永远无字幕且不会重新提取
        updateSubBtn('external', `内嵌 · ${track.name || '轨道'}（部分）`);
      } else {
        toast(`提取失败：${e.message || e}`, 'err');
      }
    } finally {
      clearTimeout(timer);
      if (gen === S.gen && S.subCtl === ctl && !subTap?.mode) S.subExtracting = false;
    }
  }

  // ===================== 内嵌字幕「随播随提」 =====================
  // 网关在 MKV 字节流经过流代理时顺手解析出字幕块（/api/subtitle/tap/*），这里轮询取用。
  // 零额外流量、不受文件大小限制，读到哪字幕出到哪。两类轨靠它出字幕：
  //   · PGS 图形字幕（位图）：解码成位图画到覆盖层上，按原始排版叠加显示
  //   · 超大文件（超过整轨提取上限）的文字轨：整轨提取被拒，改随播放渐进挂载
  // 收集器在嗅探到内嵌字幕轨时开启（开启瞬间回放缓存里已流过的字节），换流时释放
  let subTap = null;   // { url, tracks, mode: 'pgs' | 'text', trackId, cursors: Map(轨号→已取到的 seq), timer, polling }
  // 开启（或重新开启）收集器；resolve(true) 表示网关已就绪。focus：选定要显示的轨号，之后只收这一条轨
  function tapOpen(tap) {
    return fetch('/api/subtitle/tap/start?owner=' + tap.owner, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tap.focus != null ? { url: tap.url, tracks: tap.tracks, focus: tap.focus } : { url: tap.url, tracks: tap.tracks })
    }).then((r) => r.ok).catch(() => false);
  }
  async function armSubtitleTap() {
    const raw = currentRawUrl();
    if (!raw || S.mediaContainer !== 'mkv' || !S.embeddedSubs.length) return;
    if (subTap && subTap.url === raw) return;
    releaseSubtitleTap();
    const gen = S.gen;
    const tap = subTap = { owner: crypto.randomUUID(), url: raw, tracks: S.embeddedSubs.map((t) => ({ id: t.trackId, codec: t.codec || '' })), mode: '', trackId: 0, cursors: new Map(), timer: 0, polling: false };
    const ok = await tapOpen(tap);
    if (subTap !== tap || gen !== S.gen) return;
    if (!ok) { subTap = null; return; }   // 网关不支持：图形字幕/回退不可用，选轨时提示
    tap.ready = true;
    if (tap.mode) tapSchedulePoll(tap);   // 开启期间用户已选轨：补上轮询
  }
  function releaseSubtitleTap() {
    const tap = subTap;
    subTap = null;
    if (!tap) return;
    clearInterval(tap.timer);
    try {
      fetch('/api/subtitle/tap/stop?owner=' + tap.owner, { keepalive: true, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: tap.url }) }).catch(() => {});
    } catch (e) {}
  }
  function tapSchedulePoll(tap) {
    clearInterval(tap.timer);
    tap.timer = setInterval(() => tapPoll(tap), 700);
    tapPoll(tap);
  }
  function tapStopPoll(tap) {
    clearInterval(tap.timer);
    tap.mode = '';
    tap.trackId = 0;
    // 不再显示任何轨：解除「只收选定轨」，恢复全收——之后换轨时各轨数据才是连续的
    if (tap.focus != null) { tap.focus = null; tapOpen(tap); }
  }
  // 选定要显示的轨：通知收集器此后只收这一条轨（原盘 remux 常带十余条 PGS 轨，全部保留会在
  // 长片中途撞上内存上限、挤掉最早的字幕）。选轨前各轨已收到的数据保留，换轨后仍可用
  function tapFocus(tap, trackId) {
    if (tap.focus === trackId) return;
    tap.focus = trackId;
    tapOpen(tap);
  }
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  // 取当前轨自上次之后的新字幕块。游标按轨各记一份：换轨时从头取，已取过的轨互不影响
  async function tapPoll(tap) {
    if (subTap !== tap || !tap.mode || tap.polling) return;
    const mode = tap.mode, trackId = tap.trackId;
    tap.polling = true;
    try {
      const after = tap.cursors.get(trackId) || 0;
      const r = await fetch(`/api/subtitle/tap/cues?url=${encodeURIComponent(tap.url)}&track=${trackId}&after=${after}`);
      if (subTap !== tap || tap.mode !== mode || tap.trackId !== trackId) return;   // 期间已换轨/停用：丢弃
      if (r.status === 404) {
        // 收集器已过期（长时间没有字节流经过）。重新开启（新收集器从头计序号）后继续；连续失败才停
        if (tap.reopening) { tapStopPoll(tap); toast('内嵌字幕收集器已失效', 'warn', 3000); return; }
        tap.reopening = true;
        const ok = await tapOpen(tap);
        tap.reopening = false;
        if (subTap === tap && tap.mode === mode) {
          if (!ok) { tapStopPoll(tap); toast('内嵌字幕收集器已失效', 'warn', 3000); return; }
          tap.cursors.set(trackId, 0);
        }
        return;
      }
      if (!r.ok) return;   // 网络抖动：下个周期再取
      const j = await r.json();
      if (subTap !== tap || tap.mode !== mode || tap.trackId !== trackId) return;
      tap.cursors.set(trackId, j.next);
      const blocks = [];
      const decoder = new TextDecoder();
      for (const ev of j.events) {
        if (ev.track !== trackId) continue;
        const bytes = b64ToBytes(ev.b64);
        if (mode === 'pgs') pgsAddCue(ev.ms, bytes);
        else if (tapTextState) blocks.push({ ms: ev.ms, end: ev.end, text: decoder.decode(bytes) });
      }
      if (blocks.length) addEmbeddedCues(tapTextState, 'embedded', blocks);
    } catch (e) {
      // 网络异常：下个周期再取
    } finally {
      tap.polling = false;
    }
  }

  // ---- 文字轨回退：整轨提取不可用时，随播放渐进挂载（与在线字幕同一套 TextTrack 机制）----
  let tapTextState = null;
  function startTapTextSubtitle(track, pan = false) {
    const tap = subTap && subTap.url === currentRawUrl() ? subTap : null;
    clearSubTracks();
    try { embeddedTextTrack = video.addTextTrack('subtitles', `内嵌 · ${track.name || '轨道'}`, track.lang || ''); } catch (e) {}
    if (!embeddedTextTrack) { toast('无法创建字幕轨', 'err'); return; }
    embeddedTextTrack.mode = 'showing';
    S.subExtracting = true;   // 让位机制：迟到的在线/记忆字幕不覆盖本轨
    tapTextState = { list: [], seen: new Set() };
    const name = `内嵌 · ${track.name || '轨道'}（随播放同步）`;
    updateSubBtn('external', name);
    if (!pan) toast('文件较大，内嵌字幕改为随播放同步加载', 'warn', 4000);   // 明确告知：整轨提取被拒，不是无声失败
    showOsd(`字幕：${name}`);
    if (tap) { tap.mode = 'text'; tap.trackId = track.trackId; tap.cursors.set(track.trackId, 0); tapSchedulePoll(tap); tapFocus(tap, track.trackId); }
  }
  function stopTapTextSubtitle() {
    tapTextState = null;
    if (subTap && subTap.mode === 'text') tapStopPoll(subTap);
  }

  // ---- PGS 图形字幕：位图叠加在画面上（画布与 <video> 同框、同一套旋转，并按当前画面适配方式绘制）----
  const PgsSub = { on: false, cues: [], cache: new Map(), cur: null, raf: 0, pre: null };
  let pgsCanvas = null;
  function pgsCanvasEl() {
    if (pgsCanvas) return pgsCanvas;
    pgsCanvas = document.createElement('canvas');
    pgsCanvas.className = 'pgs-canvas';
    pgsCanvas.id = 'pgsCanvas';
    video.after(pgsCanvas);   // 图形字幕紧随视频，保留上层控件的绘制顺序。
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(() => { if (PgsSub.on && PgsSub.cur) pgsRender(PgsSub.cur); });
      observer.observe(stage);
      if (video.parentElement) observer.observe(video.parentElement);
    }
    return pgsCanvas;
  }
  function pgsSyncTransform() {
    const c = pgsCanvasEl();
    c.classList.remove('rot90', 'rot180', 'rot270');
    for (const k of ['rot90', 'rot180', 'rot270']) if (video.classList.contains(k)) c.classList.add(k);
    c.style.setProperty('--rot-scale', video.style.getPropertyValue('--rot-scale') || '1');
  }
  function startPgsSubtitle(track) {
    stopPgsSubtitle();
    const tap = subTap && subTap.url === currentRawUrl() ? subTap : null;
    PgsSub.on = true;
    PgsSub.cur = null;
    pgsSyncTransform();
    pgsCanvasEl().style.display = 'block';
    pgsRender(null);
    pgsTick();
    S.subExtracting = true;   // 让位机制：迟到的在线/记忆字幕不清掉本轨
    const name = `内嵌 · ${track.name || track.lang || '图形字幕'}`;
    updateSubBtn('external', name);
    showOsd(`字幕：${name}（图形字幕，随播放同步）`);
    if (tap) { tap.mode = 'pgs'; tap.trackId = track.trackId; tap.cursors.set(track.trackId, 0); tapSchedulePoll(tap); tapFocus(tap, track.trackId); }
    else toast('图形字幕显示需要网关支持（收集器未开启）', 'err', 5000);
  }
  function stopPgsSubtitle() {
    if (!PgsSub.on) return;
    PgsSub.on = false;
    cancelAnimationFrame(PgsSub.raf);
    PgsSub.cues = []; PgsSub.cache.clear(); PgsSub.cur = null; PgsSub.pre = null;
    if (pgsCanvas) {
      pgsCanvas.style.display = 'none';
      try { pgsCanvas.getContext('2d').clearRect(0, 0, pgsCanvas.width, pgsCanvas.height); } catch (e) {}
    }
    if (subTap && subTap.mode === 'pgs') tapStopPoll(subTap);
    S.subExtracting = false;
  }
  // 一个显示集 = 一条字幕。清屏块（0 个对象）只负责收束上一条的结束时间；没有清屏块的
  // 字幕流由下一条的开始时间收束。多路字节流可能乱序/重复到达：按开始时间有序插入 + 去重
  function pgsAddCue(ms, bytes) {
    const info = pgsBlockInfo(bytes);
    if (!info) return;
    const s = ms / 1000;
    const cues = PgsSub.cues;
    let lo = 0, hi = cues.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cues[mid].s < s) lo = mid + 1; else hi = mid; }
    if (info.count === 0) {
      for (let k = lo - 1; k >= 0; k--) if (cues[k].e == null) { cues[k].e = s; break; }
      return;
    }
    if (cues[lo] && Math.abs(cues[lo].s - s) < 1e-6) return;
    cues.splice(lo, 0, { s, e: null, bytes, info });
  }
  function pgsFind(t) {
    const cues = PgsSub.cues;
    if (!cues.length) return null;
    let lo = 0, hi = cues.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cues[mid].s <= t) lo = mid + 1; else hi = mid; }
    const c = cues[lo - 1];
    if (!c) return null;
    // 结束时间未知（下一条还没到）：最多显示 6s，等清屏块/下一条到了再收紧
    const e = c.e != null ? c.e : (cues[lo] ? Math.min(cues[lo].s, c.s + 6) : c.s + 6);
    return t < e ? c : null;
  }
  // 解出一个显示集 → 离屏画布（按画布尺寸摆好各对象），LRU 缓存
  function pgsCompose(cue) {
    const hit = PgsSub.cache.get(cue);
    if (hit) return hit;
    const d = new PgsDecoder();
    let frame = null;
    try {
      if (!cue.info.hasData) {
        // 「调色板更新」之类的显示集不带位图：先把最近一条自带位图的前序块喂给解码器
        const cues = PgsSub.cues;
        const i = cues.indexOf(cue);
        for (let k = i - 1; k >= 0 && k >= i - 4; k--) if (cues[k].info.hasData) { d.decode(cues[k].bytes); break; }
      }
      frame = d.decode(cue.bytes);
    } catch (e) {}
    if (!frame || !frame.objects.length) return null;
    const comp = document.createElement('canvas');
    comp.width = frame.width; comp.height = frame.height;
    const cx = comp.getContext('2d');
    for (const o of frame.objects) { try { cx.putImageData(new ImageData(o.rgba, o.width, o.height), o.x, o.y); } catch (e) {} }
    if (PgsSub.cache.size >= 8) PgsSub.cache.delete(PgsSub.cache.keys().next().value);
    PgsSub.cache.set(cue, comp);
    return comp;
  }
  // 整幅合成缩放到画面内容区，与 <video> 当前的 contain / cover / 拉伸模式一致。
  function pgsRender(cue) {
    const c = pgsCanvasEl();
    const host = video.parentElement || stage;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(1, Math.round(host.clientWidth * dpr)), H = Math.max(1, Math.round(host.clientHeight * dpr));
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    if (!cue) return;
    const comp = pgsCompose(cue);
    if (!comp) return;
    const fit = host.dataset.fit || 'contain';
    if (fit === 'stretch') {
      ctx.drawImage(comp, 0, 0, W, H);
      return;
    }
    const vw = video.videoWidth || comp.width, vh = video.videoHeight || comp.height;
    const sc = (fit === 'cover' ? Math.max : Math.min)(W / vw, H / vh), dw = vw * sc, dh = vh * sc;
    ctx.drawImage(comp, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }
  function pgsTick() {
    if (!PgsSub.on) return;
    const cue = pgsFind(video.currentTime - (S.trackPrefs?.subOffset || 0));
    if (cue !== PgsSub.cur) {
      PgsSub.cur = cue;
      pgsRender(cue);
    }
    // 当前字幕显示期间，把下一条先解好（切换时不占帧）
    const cues = PgsSub.cues;
    if (cue) {
      const i = cues.indexOf(cue);
      const next = cues[i + 1];
      if (next && next !== PgsSub.pre && !PgsSub.cache.has(next) && next.s - video.currentTime < 12) {
        PgsSub.pre = next;
        setTimeout(() => { if (PgsSub.on) { try { pgsCompose(next); } catch (e) {} } }, 40);
      }
    }
    PgsSub.raf = requestAnimationFrame(pgsTick);
  }

  function syncRotation() {
    if (!PgsSub.on) return;
    pgsSyncTransform();
    if (PgsSub.cur) pgsRender(PgsSub.cur);
  }
  return {
    reset, renderSubMenu, registerTracks, autoSubtitle, restoreRememberedSub,
    armSubtitleTap, extractEmbeddedSubtitle, subMemory, syncRotation, shiftCues
  };
}
