/** 播放器入口：选集、挂载媒体、线路容灾、控制条和快捷键。 */
import { $, $$, el, toast, fmtTime } from './ui.js';
import { safeFetchJson, sharePlayError, parseLines, buildProxyUrl, isHlsUrl, decodePanShare, posterSource } from './spider.js';
import * as store from './store.js';
import { initAppearanceSync } from './appearance.js';
import { I } from './icons.js';
import { episodeLabel } from './episode-label.js';
import { infoPanel } from './player/info.js';
import { resolveEpisode, matchEpisode, playbackFailure, detailFailureNotice, loginPrompt, freshSpiderUrl, workHash, preferredTrack } from './player/playback-state.js';
import { createEpisodeResolver } from './player/episode-resolver.js';
import { createPrebuffer } from './player/prebuffer.js';
import { createRemuxPlayer, remuxFormat } from './player/remux.js';
import { createExternalAudio } from './player/external-audio.js';
import { createSubtitles } from './player/subtitles.js';
import { initPlaylist, refreshSideFavorite, preferLinesByLogin, warmPanLogin } from './player/playlist.js';
import { adjacentLine, initialCmsLine } from './player/cms-lines.js';
import { createTrackProbe } from './player/track-probe.js';
import { initQualityMenu } from './player/quality.js';
import { initViewMenu } from './player/view.js';

import { createPlaybackMonitor, createKeySeek, launchOffset, isPanProxy } from './player/playback-monitor.js';
import { readPayload } from './player-context.js';
import { logInfo } from './logger.js';

const payload = readPayload();
const episodeResolver = createEpisodeResolver(payload?.playUrl, {
  measure: () => engine.transferStats,
  options(data, hls) {
    const saved = episodeResume(S.lineIndex, S.epIndex + 1);
    const position = Math.max(saved, canSkip() ? segments.skipIntro : 0);
    const nativeHls = hls && chooseEngine({ preference: S.options.playerEngine,
      native: !!window.tvboxNative?.mpvOpen, hls, media: data.url, headers: data.header }) === 'mpv';
    return { position, nativeHls };
  }
});
const payloadValid = payload && payload.playUrl && (payload.ep || payload.mode === 'detail');
if (!payloadValid) {
  fatal('播放上下文缺失或已过期，请从主界面重新发起播放。');
}

if (window.__bootGuard !== false) {
  // 脚本错误兜底：避免卡死在"正在解析"
  window.addEventListener('error', (e) => {
    if (!window.__bootDone) {
      const fb = $('#fatalBox');
      if (fb && fb.classList.contains('hidden')) {
        fatal('播放器初始化异常：' + (e.message || 'unknown'));
      }
    }
  });
}

// ===================== 全局状态 =====================
import { createEngine, chooseEngine, recoverEngine, isHevcLikely } from './player/engine.js';
const video = $('#video');
const stage = $('#stage');
const mediaFrame = $('#mediaFrame');

const S = {
  lines: payload && payload.lines || [],
  lineIndex: payload && payload.lineIndex || 0,
  epIndex: payload && payload.epIndex || 0,
  siteKey: payload && payload.siteKey || '',
  siteName: payload && payload.siteName || '',
  vodId: payload?.vodId ?? payload?.vod?.vod_id ?? '',
  vod: { ...payload?.vod },
  startSeek: payload && payload.startSeek || 0,
  resumeNote: null,           // 待起播后展示的续播提示（doSelect 时作废）
  gen: 0,
  launchAt: launchOffset(payload?.openedAt),
  requestedAt: null,
  autoRetryUsed: false,
  linesTried: new Set(),
  audioBadLines: new Set(),   // 因音轨不可解码（无声）被自动放弃过的线路名（下标在详情刷新后会错位）
  audioAutoOff: false,        // 用户手动切回被放弃线路（要原画画质）：本片停用自动换线
  audioSwitchTried: new Set(), // 已确认不可用（音轨仍不可解/连续起播失败）的转码线名
  audioSwitchCtx: null,       // 自动换线前现场 {lineIndex,epIndex,pos}：目标线路失败时回退
  audioSwitchCooldown: new Map(), // 瞬时失败（解析超时等）的转码线名→冷却到期时间戳
  audioSwitchFailCount: 0,    // 本集连续起播失败次数（≥2 才停用自动换线）
  curProxyBase: '',
  curHeader: {},
  canplayed: false,
  audioTracks: [],
  audioIdx: -1,
  embeddedSubs: [],
  rot: 0,
  rate: 1,
  watchdog: 0,
  lastDetailRefresh: 0,
  histTimer: 0
};

const work = { siteKey: S.siteKey, vodId: S.vodId, sourceId: payload?.sourceId || '' };
S.vod.vod_pic = posterSource(S.vod) || store.findSavedPoster(work);
if (payload?.live || S.siteKey === '__lives__') $('#miniProgress').classList.add('hidden');

// 有些站点只在列表中提供海报。登录提示和详情重试也不能用空图片覆盖它。
function applyDetail(vod) {
  S.vod = {
    ...S.vod, ...vod,
    vod_name: payload.vodName || vod.vod_name || S.vod.vod_name,
    vod_pic: posterSource(vod) || S.vod.vod_pic
  };
}

// QTM 片头尾：上游预加载逻辑引用 segments/canSkip，这里用 QTM 的
// 按作品秒数（skipIntroSec/skipOutroSec）做适配，不引入上游弹窗。
const segments = {
  get skipIntro() { return skipIntroSec(); },
  get skipOutro() { return skipOutroSec(); }
};
function skipAllowed() {
  return !payload.live && S.siteKey !== '__lives__' && currentLine()?.name !== '直播' && !isAliPreview();
}
function canSkip() {
  if (!skipAllowed()) return false;
  if (!(segments.skipIntro > 0 || segments.skipOutro > 0)) return false;
  // 时长已知时片头+片尾必须小于总时长，避免短视频被整集跳过。
  return !Number.isFinite(video.duration) || video.duration <= 0 ||
    segments.skipIntro + segments.skipOutro + 10 < video.duration;
}
store.onBroadcast(({ type, data }) => {
  if (type === 'fav-updated') refreshSideFavorite(S, work);
  if (type === 'pre-resolve-changed' && S.options) {
    S.options.preResolveNext = store.getSettings().preResolveNext;
    if (!S.options.preResolveNext) episodeResolver.cancelNext();
    // 重新开启时立即评估预加载，不等下一次 timeupdate（隐藏窗口里
    // timeupdate 可能很稀疏，CI 冒烟曾因此在断言时还没发出解析请求）。
    else if (S.canplayed && !video.paused && !video.seeking && !payload.live &&
        S.siteKey !== '__lives__' && !isAliPreview() && S.stallAt == null) {
      episodeResolver.prepareNext(currentLine(), S.epIndex, video,
        segments.skipOutro && canSkip() ? segments.skipOutro : 0);
    }
  }
});
const instanceId = crypto.randomUUID();
function rememberTrack(patch) {
  const key = workHash(work);
  S.trackPrefs = { ...S.trackPrefs, ...patch };
  store.saveTrackPrefs(key, S.trackPrefs);
}
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
// ===================== UI 基础 =====================
function setLoadText(t) { $('#loadingText').textContent = t; }
function showLoad(show, text) {
  $('#loadingBox').classList.toggle('hidden', !show);
  $('#btnSkipSeek').classList.add('hidden');
  if (text) setLoadText(text);
}
function fatal(msg, login = null) {
  showLoad(false);
  $('#sideBody .ep-loading')?.replaceWith(el('div', { class: 'cm-note' }, '未能加载剧集'));
  $('#startOverlay').classList.add('hidden');
  $('#endedOverlay').classList.add('hidden');
  $('#fatalBox').classList.toggle('login-required', !!login);
  $('#fatalTitle').textContent = login?.title || '';
  $('#fatalTitle').classList.toggle('hidden', !login);
  $('#fatalText').textContent = login?.reason || msg;
  const open = $('#btnFatalLogin');
  open.classList.toggle('hidden', !login?.provider);
  open.onclick = !login?.provider ? null : async () => {
    const anchor = 'pan/' + login.provider;
    try {
      if (window.tvboxNative?.openSettings) await window.tvboxNative.openSettings(anchor);
      else window.open('/settings#tab=' + anchor, '_blank');
    } catch { toast('请在设置中心的「网盘账号」中登录。', 'warn'); }
  };
  $('#btnFatalRetry').textContent = login ? '登录后重试' : '重试播放';
  $('#btnFatalRetry').classList.toggle('primary', !login?.provider);
  $('#btnFatalRestart').classList.toggle('hidden', !payloadValid || !S?.lines?.length || !(S.startSeek > 4));
  $('#fatalBox').classList.remove('hidden');
}
function showDetailLogin(data) {
  const login = loginPrompt(data, S);
  if (!login) return false;
  const vod = data?.list?.[0];
  if (vod) applyDetail(vod);
  updateTitle();
  renderSidePanel();
  logDiag({ event:'detail_fail', reason:'login', provider:login.provider });
  fatal(login.reason, login);
  return true;
}
$('#btnFatalClose').addEventListener('click', () => window.close());
// 重试保留进度。无法定位的资源还可显式选择从头播放。
$('#btnFatalRetry').addEventListener('click', () => {
  if (!payloadValid) { window.close(); return; }
  if (!S.lines.length) { location.reload(); return; }
  $('#fatalBox').classList.add('hidden');
  S.linesTried.clear();
  S.autoRetryUsed = false;
  S.audioSwitchTried.clear();
  S.audioAutoOff = false;
  selectEp(S.lineIndex, S.epIndex, video.currentTime || S.startSeek || 0, false);
});
$('#btnFatalRestart').addEventListener('click', () => {
  S.linesTried.clear();
  S.autoRetryUsed = false;
  doSelect(0, { fromStart: true, refresh: true });
});
$('#btnFatalCopy').addEventListener('click', async () => {
  const ep = currentEp(), line = currentLine();
  const info = `QTM影视 播放失败诊断
错误：${[$('#fatalTitle').textContent, $('#fatalText').textContent].filter(Boolean).join(' · ')}
站点：${S.siteName || S.siteKey || ''}  线路：${(line && line.name) || ''}  集：${(ep && ep.name) || ''}
时间：${new Date().toLocaleString()}
会话编号 ${instanceId}（可在 play-debug.log 中对应查询）`;
  try { await navigator.clipboard.writeText(info); toast('诊断信息已复制', 'ok'); }
  catch (e) { toast('复制失败，请手动选择文本', 'err'); }
});
$('#btnClose').addEventListener('click', () => window.close());

// ===================== 播放诊断日志 =====================
// IPC 仅记录播放阶段与耗时，不发送直链、头或引擎响应。
function logDiag(fields, attempt = S) {
  const entry = {
    ...fields, session: instanceId, attempt: attempt.gen,
    site: S.siteKey, siteName: S.siteName, lineIndex: attempt.attemptLine ?? S.lineIndex,
    epIndex: attempt.attemptEp ?? S.epIndex, format: attempt.hlsMode ? 'hls' : S.mediaContainer,
    pan: !!attempt.panProxy, cacheHit: !!attempt.fromCache,
    durationMs: Math.round(performance.now() - (attempt.playStarted ?? S.launchAt))
  };
  window.tvboxNative?.logDiagnostic?.(entry).catch(() => {});
}

function playKey(line, ep) {
  return JSON.stringify([payload.playUrl, line.name, ep.id]);
}

function rememberPlay(key, data) {
  S.playCache ||= new Map();
  const at = Date.now();
  S.playCache.set(key, { at, deadline: linkDeadline(data.url, at), data });
  while (S.playCache.size > 8) S.playCache.delete(S.playCache.keys().next().value);
}


// ===================== 播放窗口设置（设置中心 → 播放窗口） ==============// 各功能按钮显隐 + 控制条自动隐藏时长 + OSD 显示时长，设置变更经广播实时生效
const PLAYER_UI_TARGETS = {
  ctrlBar: ['#ctrls'], progress: ['#progressWrap'], play: ['#btnPlay'],
  prevNext: ['#btnPrev', '#btnNext'], volume: ['.vol-wrap'], time: ['#timeLabel'],
  audio: ['#btnAudio'], subtitle: ['#btnSub'],
  speed: ['#btnSpeed'], skip: ['#btnSkip'], decode: ['#btnDecode'], pip: ['#btnPip'], shot: ['#btnShot'], rotate: ['#btnRotate'],
  fullscreen: ['#btnFs'], view: ['#btnView'], miniProgress: ['#miniProgress'],
  titlebar: ['#ptb'], pin: ['#btnPin'], info: ['#btnInfo'], panel: ['#btnPanel']
};
let playerUiHideMs = 2800;
let playerOsdMs = 1400;
function applyPlayerUi() {
  const settings = store.getSettings();
  const show = settings.playerUiShow || {};
  for (const [key, selectors] of Object.entries(PLAYER_UI_TARGETS)) {
    const off = show[key] === false;
    for (const sel of selectors) $$(sel).forEach(node => node.classList.toggle('ui-off', off));
  }
  const hideSec = Number(settings.playerUiHideSeconds);
  playerUiHideMs = Number.isFinite(hideSec) && hideSec >= 0 ? hideSec * 1000 : 2800;
  const osdSec = Number(settings.playerOsdSeconds);
  playerOsdMs = Number.isFinite(osdSec) && osdSec > 0 ? osdSec * 1000 : 1400;
  pokeUI();
}
store.onBroadcast((msg) => { if (msg && msg.type === 'player-ui-changed') applyPlayerUi(); });
// B 键开关迷你进度条（M 已被静音占用）：与设置中心开关共用
// playerUiShow.miniProgress，切换即持久化、即时生效，设置里同步可见
function toggleMiniProgress() {
  const show = { ...(store.getSettings().playerUiShow || {}) };
  const on = show.miniProgress === false;
  show.miniProgress = on;
  if (store.saveSettings({ playerUiShow: show })) {
    applyPlayerUi();
    store.broadcast('player-ui-changed', {});
    showOsd(on ? '迷你进度条 已开启' : '迷你进度条 已关闭');
  }
}

let osdTimer = 0;
function showOsd(text) {
  const osd = $('#osd');
  osd.textContent = text;
  osd.classList.remove('hidden');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd.classList.add('hidden'), playerOsdMs);
}

// 舞台正中提示（续播等强场景）：toast 锚在窗口底部（压在控制条上，
// 被感知为「不居中」），这类提示改在舞台双轴居中展示
let centerNoteTimer = 0;
function showCenterNote(text, ms = 2800) {
  let box = $('#centerNote');
  if (!box) {
    box = el('div', { id: 'centerNote' });
    $('#stage').appendChild(box);
  }
  box.textContent = text;
  box.classList.add('show');
  clearTimeout(centerNoteTimer);
  centerNoteTimer = setTimeout(() => box.classList.remove('show'), ms);
}

function updateTitle() {
  const ep = S.lines[S.lineIndex] && S.lines[S.lineIndex].eps[S.epIndex];
  const name = S.vod.vod_name || payload.vodName || '播放器';
  const label = episodeLabel(ep?.name);
  const title = ep ? name + ' · ' + label.title : name;
  $('#tbTitle').textContent = title;
  $('#tbTitle').title = ep ? name + ' · ' + ep.name : name;
  $('#fileMeta').textContent = label.meta;
  document.title = title;
}

// ===================== 服务探活 =====================
async function serviceReachable() {
  try {
    await fetch('/api/config', { method: 'HEAD', signal: AbortSignal.timeout(3000) });
    return true;   // 任何 HTTP 响应都算活着
  } catch (e) { return false; }
}

// ===================== 选集与播放（容灾阶梯） =====================
function currentLine() { return S.lines[S.lineIndex]; }
function isAliPreview() { return currentLine()?.name.startsWith('阿里云盘试看'); }
function currentEp() { const l = currentLine(); return l && l.eps[S.epIndex]; }

function episodeResume(li, ei) {
  const previous = store.findHistory(work);
  const saved = [previous, ...(previous?.episodes || [])].find(h => {
    const target = resolveEpisode(S.lines, h);
    return target && target.li === li && target.ei === ei;
  });
  return saved && saved.currentTime > 5 && (!saved.duration || saved.currentTime < saved.duration - 60)
    ? saved.currentTime : 0;
}

function selectEp(li, ei, startSeek, isUserAction = true) {
  if (!S.lines[li] || !S.lines[li].eps[ei]) { toast('线路/集数不存在', 'err'); return; }
  if (isUserAction) {
    S.linesTried.clear(); S.autoRetryUsed = false;
    if (S.audioBadLines.has(S.lines[li].name)) {
      S.audioAutoOff = true;
    } else {
      S.audioBadLines.clear(); S.audioAutoOff = false;
    }
    S.audioSwitchTried.clear(); S.audioSwitchCtx = null;
    S.audioSwitchCooldown.clear(); S.audioSwitchFailCount = 0;
  }
  if (isUserAction && startSeek === 0 && (li !== S.lineIndex || ei !== S.epIndex)) {
    startSeek = episodeResume(li, ei);
  }
  saveProgress();
  monitor.summary(li === S.lineIndex && ei === S.epIndex ? 'restart' : li !== S.lineIndex ? 'change_line' : 'change_episode');
  S.remuxDisabled = false;
  S.lineIndex = li; S.epIndex = ei;
  doSelect(startSeek || 0);
}

let playbackListeners;
async function doSelect(startSeek, { refresh = false, paused = false, fromStart = false, recovery, resumeCurrent = false } = {}) {
  monitor.summary('retry');
  keySeek.cancel();
  const gen = ++S.gen;
  S.attemptLine = S.lineIndex;
  S.attemptEp = S.epIndex;
  S.startSeek = startSeek;
  S.pausedAt = 0;
  S.renewOnWait = false;
  clearTimeout(S.renewTimer);
  S.videoCodec = null;
  S.transfer = S.cacheMiB = S.hwdec = null;
  S.subtitleDuration = null;
  S.lastPlayCacheKey = null;
  S.fromCache = false;
  S.preResolved = false;
  S.preparedBytes = 0;
  S.curProxyBase = '';
  S.dragMetrics=null;
  S.curHeader = {};
  S.panProxy = false;
  S.hlsMode = false;
  S.hlsGateway = false;
  S.introPending = !fromStart;
  S.resolveMs = S.mediaMs = undefined;
  S.histTimer = 0;
  playbackListeners?.abort();
  playbackListeners = new AbortController();
  trackProbe.reset();
  clearInterval(episodeTimer);
  $('#cancelNext').classList.add('hidden');
  $('#btnNextEp').textContent = '下一集';
  S.canplayed = false;
  S.progress = null;
  S.playStarted = performance.now();
  // 原始点击只属于首次启动。卡顿恢复、自动换线和手动重试从本次解析计时。
  S.requestedAt = gen === 1 ? S.launchAt : S.playStarted;
  S.startMs = null; S.frameMs = null;
  monitor.begin();
  S.options = store.getSettings();
  S.engineRecovery=recovery;
  video.style.setProperty('--cue-size', S.options.subSize ? Number(S.options.subSize) + 'px' : 'revert');
  S.trackPrefs = store.readJSON('tvboxw_tracks', {})[workHash(work)] || {};
  S.audioIdx = -1;
  S.audioTracks = []; S.embeddedSubs = []; S.mediaContainer = '';
  subtitles.reset();
  $('#btnAudio').classList.add('hidden');
  if (!fromStart && !startSeek && currentLine()?.eps.length > 1 && skipAllowed())
    startSeek = Math.max(0, skipIntroSec());
  S.skippedEnd = false;
  ExtAudio.stop();   // 换流/换集/换线：旧流的外置音频立即停
  prebuffer.stop();   // 换流/换集/换线：旧流的暂停预取立即停（已囤缓存保留，回看仍可命中）
  S.linesTried.add(S.lineIndex);
  clearTimeout(S.watchdog);
  clearTimeout(S.slowHintTimer);
  clearTimeout(seekHintTimer);
  seekHintShown = false;
  S.resumeNote = null;   // 换集/换线/重播：上一集的续播提示作废
  showLoad(true, '正在解析播放直链…');
  $('#endedOverlay').classList.add('hidden');
  $('#startOverlay').classList.add('hidden');
  $('#fatalBox').classList.add('hidden');
  const previousFrame = S.mpv?.canvas;
  unmountStream();
  updateTitle();
  renderSidePanel();

  // 看门狗：默认 90s。网盘原画多线程推流（GB 级 4K 文件）冷启动实测
  // 40~70s（含一次网关超时重试）——但目标 URL 在解析响应回来后才知道
  // （旧实现读上一集残留的 curProxyBase 判类，首播恒判普通流），故解析
  // 成功后再按返回的原始地址判断是否延长到 150s。
  S.watchdog = setTimeout(() => {
    if (gen === S.gen && !S.canplayed) {
      // 原生内核一直没起播（如 mac 宿主首次运行异常）：先按恢复链回退
      // （自动模式切 Chromium），而不是直接报加载超时让用户播不了。
      if (S.nativeTimeoutFallback?.()) return;
      fail('timeout', '加载超时');
    }
  }, 90000);

  const line = currentLine(), ep = currentEp();
  if (!line || !ep) return;

  const { signal } = playbackListeners;
  let link;
  try {
    const resumeNext = resumeCurrent && S.options.preResolveNext ? line.eps[S.epIndex + 1] : null;
    link = await episodeResolver.resolve(line, ep, { signal, refresh, resumeNext });
  } catch (e) {
    if (gen !== S.gen || signal.aborted) return;
    return fail('parse', `解析请求失败：${e.name === 'AbortError' ? '超时' : e.message || e}`);
  }
  if (gen !== S.gen || signal.aborted) return;
  const { data } = link;
  if (data?.code === 'YUEYUE_VERIFICATION_REQUIRED') return verificationRequired();
  if (!link.key) {
    const msg = S.siteKey === 'push' || S.siteKey === 'panresource'
      ? sharePlayError(data, '未返回可播放地址')
      : (data && (data.message || data.error || data.msg)) || '未返回可播放地址';
    return fail('parse', String(msg), undefined, loginPrompt(data, S, 'play'));
  }
  S.fromCache = !!link.fromCache;
  S.preResolved = !!link.prepared;
  S.preparedBytes = link.preparedBytes || 0;
  S.warm = link.warm;
  S.lastPlayCacheKey = link.key;
  S.linkDeadline = link.deadline;
  S.linkCreated = link.at;
  S.resolveMs = Math.round(performance.now() - S.playStarted);
  S.curHeader = data.header || {};
  // 在原始 URL 上识别网盘。编码后的查询参数里分隔符是 %2F。
  S.panProxy = isPanProxy(data.url);
  // UC TV 可能直接返回 CDN 地址，不能只凭本地 /proxy/ 路径识别。
  const drive = decodePanShare(ep.id)?.provider;
  const playback = (S.panProxy ? '&playback=' + instanceId + '.' + gen : '') +
    (drive ? '&drive=' + drive : '');
  S.curProxyBase = buildProxyUrl(data.url, S.curHeader, playback + (S.warm ? '&warm=' + encodeURIComponent(S.warm) : ''));
  if (S.panProxy && gen === S.gen && !S.canplayed) {
    clearTimeout(S.watchdog);
    S.watchdog = setTimeout(() => {
      if (gen === S.gen && !S.canplayed && !S.nativeTimeoutFallback?.())
        fail('timeout', '加载超时');
    }, 150000);
    S.slowHintTimer = setTimeout(() => {
      if (gen === S.gen && !S.canplayed) showLoad(true, '大文件冷启动中（4K 原画通常 30~60 秒），请稍候…');
    }, 20000);
  }
  const useHls = link.hls || isHlsUrl(data.url, data.format);
  // HEVC/4K 自动解码：疑似 HEVC/H.265/4K 时优先 libmpv（见 engine.js），
  // Chromium 解码失败也会自动切过来（browserError），无需实时转码。
  S.hevcLikely = isHevcLikely([data.url, data.format, data.codec, line.name, ep.name].join(' '));
  let driver = chooseEngine({ preference: S.options.playerEngine, native: !!window.tvboxNative?.mpvOpen,
    hls: useHls, media: data.url, headers: S.curHeader, recovery, hevc: S.hevcLikely });
  if (S.hevcLikely && driver === 'mpv' && S.options.playerEngine === 'browser' && !recovery?.forceMpv)
    toast('检测到 4K/HEVC 资源，已自动切换 libmpv 内核解码', '', 2800);
  S.hlsPlan = null;
  if (useHls && driver === 'mpv' && window.tvboxNative.hlsNeedsGateway) {
    const plan = await window.tvboxNative.hlsNeedsGateway(new URL(data.url).hostname).catch(() => null);
    if (gen !== S.gen || playbackListeners.signal.aborted) return;
    S.hlsPlan = plan && typeof plan === 'object' ? plan : null;
    // 网关取流、libmpv 解码（上游 v1.7.43）：指定网卡等路径不再被迫 Chromium。
    if (plan === true || S.hlsPlan?.mode === 'gateway') { S.curProxyBase += '&gateway=1'; S.hlsGateway = true; }
  }
  mountStream(gen, startSeek, useHls, data.subs, paused, driver, recovery, previousFrame);
}

// 原生内核切集时仍需新建解码器。预读命中后短暂保留已关闭实例的最后一帧，避免闪黑。
function holdEpisodeFrame(frame, signal) {
  frame.className = 'episode-frame';
  mediaFrame.append(frame);
  showLoad(false);
  const release = () => {
    if (!frame) return;
    clearTimeout(timer);
    frame.remove();
    frame = null;
    signal.removeEventListener('abort', release);
  };
  const timer = setTimeout(() => {
    release();
    if (!S.canplayed) showLoad(true, '正在加载视频流…');
  }, 1000);
  signal.addEventListener('abort', release, { once: true });
  return release;
}

function mountStream(gen, startSeek, useHls, extSubs, paused, driver, recovery, previousFrame) {
  const { signal } = playbackListeners;
  const proxyUrl = S.curProxyBase;
  const mountedAt = performance.now();
  S.hlsMode = !!useHls;   // 暂停预缓冲按此分流：HLS 调 hls.js 缓冲上限 / 直连走网关代拉
  let releaseFrame;
  if (S.preparedBytes && previousFrame?.dataset.surface && driver === 'mpv') {
    releaseFrame = holdEpisodeFrame(previousFrame, signal);
  } else showLoad(true, '正在加载视频流…');
  // 等媒体时长和首选轨道就绪后再匹配字幕，避免在线结果抢占内嵌轨。
  S.extSubApplied = false;
  subtitles.registerTracks(extSubs);

  const onCanPlay = () => {
    if (gen !== S.gen || S.canplayed) return;
    S.canplayed = true;
    S.nativeTimeoutFallback = null;
    if (useHls) attachQuality(engine.hls, S.mpv, signal);
    S.subtitleDuration = video.duration;
    monitor.ready();
    S.startMs = performance.now() - S.requestedAt;
    S.mediaMs = Math.round(performance.now() - mountedAt);
    if (S.mpv?.canvas.dataset.surface) releaseFrame?.();
    if (video.requestVideoFrameCallback) {
      const cb = video.requestVideoFrameCallback(() => {
        if (gen !== S.gen || signal.aborted) return;
        releaseFrame?.();
        S.frameMs = performance.now() - S.requestedAt;
        logDiag({ event: 'first_frame', frameMs: Math.round(S.frameMs) });
      });
      signal.addEventListener('abort', () => video.cancelVideoFrameCallback?.(cb), { once: true });
    }
    store.recordHealth(payload.stationId, true, S.startMs, true);
    S.audioSwitchCtx = null;   // 自动换线已成功起播：失败回退现场作废
    S.audioSwitchFailCount = 0;   // 起播成功：连续失败计数归零
    logDiag({
      event: 'play_ok', readyMs: Math.round(S.startMs), resolveMs: S.resolveMs, mediaMs: S.mediaMs,
      preparedBytes: S.preparedBytes || undefined,
      detailMs: gen === 1 ? S.detailMs : undefined,
      loginWaitMs: gen === 1 ? S.loginWaitMs : undefined
    });
    clearTimeout(S.watchdog);
    clearTimeout(S.slowHintTimer);
    showLoad(false);
    if (Number.isFinite(video.duration) && video.duration > 0) {
      const skipOpening = S.introPending && canSkip() && startSeek < segments.skipIntro;
      S.introPending = false;
      if (skipOpening) { startSeek = segments.skipIntro; S.resumeNote = null; }
      if (startSeek > 0) {
        const target = skipOpening ? startSeek : Math.min(startSeek, Math.max(0, video.duration - 5));
        // 浏览器 HLS 已从续播位置取片，避免再定位一次清空刚加载的画面。
        const positioned = engine.hls || (S.mpv && useHls && S.preparedBytes);
        if (!positioned || Math.abs(video.currentTime - target) > 0.25) {
          try { video.currentTime = target; } catch {}
        }
      }
    } else if (startSeek > 0) {
      video.addEventListener('loadedmetadata', () => {
        try { video.currentTime = Math.min(startSeek, Math.max(0, (video.duration || 1e9) - 5)); } catch (e) {}
      }, { once: true, signal });
    }
    // 续播提示在真正起播时才展示（提前弹会被加载罩层盖住、且 toast 贴底不显眼）
    if (S.resumeNote) { showCenterNote(S.resumeNote); S.resumeNote = null; }
    if (isAliPreview()) toast('当前为限时试看。完整播放请在设置中心配置阿里云盘后重新打开。', 'warn', 6000);
    applyRate();
    if (!paused) video.play().then(() => {
      if (!signal.aborted) $('#startOverlay').classList.add('hidden');
    }).catch(() => {
      if (!signal.aborted && !S.remuxActive && !pendingAudioSwitch) $('#startOverlay').classList.remove('hidden');
    });
    // canplay 后才落历史（避免失败播放留下 0 进度记录）
    const line2 = currentLine(), ep2 = currentEp();
    if (line2 && ep2 && !isAliPreview()) {
      S.progress = {
        sourceId: work.sourceId, playSession: instanceId + '-' + gen,
        vodId: S.vodId, vodName: S.vod.vod_name || '', vodPic: S.vod.vod_pic || '',
        siteKey: S.siteKey, siteName: S.siteName,
        lineIndex: S.lineIndex, lineName: line2.name, epIndex: S.epIndex,
        epName: ep2.name, epId: ep2.id,
        currentTime: Math.floor(startSeek || 0), duration: 0
      };
      store.savePlayHistory(S.progress);
      store.broadcast('history-updated', {});
    }
    restoreRememberedSub();
    saveProgress();
    // 单档普通 HLS 已由播放器解析过清单，无外挂音轨和字幕时避免在起播阶段重复取清单。
    const hls = engine.hls;
    const simpleHls = hls?.levels?.length === 1 && hls.levels[0].details?.live === false &&
      hls.allAudioTracks?.length === 0 && hls.allSubtitleTracks?.length === 0;
    const probe = S.mpv ? applyMediaTracks(S.mpv.meta, gen, currentRawUrl()) : simpleHls
      ? applyMediaTracks({container:'hls', audioTracks:[], subtitleTracks:[]}, gen, currentRawUrl())
      : trackProbe.probe();
    let subtitleTimer;
    Promise.race([probe, new Promise(resolve => { subtitleTimer = setTimeout(resolve, 2000); })])
      .then(() => { if (!signal.aborted && S.gen === gen) return subtitles.autoSubtitle(gen); })
      .catch(() => { if (!signal.aborted) logDiag({ event: 'sub_fail', stage: 'auto' }); })
      .finally(() => clearTimeout(subtitleTimer));
  };

  const preference=S.options.playerEngine;
  // 内核选择落诊断日志：HEVC 等解码失败时看 play-debug.log 这行，
  // 能分清是走了 Chromium（设置/私有 HLS 头）还是 libmpv 本身失败。
  logDiag({event:'engine_select',kind:driver,reason:preference||'auto',hevc:S.hevcLikely||undefined,
    stage:useHls?'hls':'direct',
    headers:Object.keys(S.curHeader||{}).map(k=>k.toLowerCase()).join(',')||undefined,
    plan:S.hlsPlan ? (S.hlsPlan.proxy?'proxy':S.hlsPlan.tun?'tun':S.hlsPlan.mode) : undefined});
  if (recovery?.software) S.options={...S.options,videoDecoder:'software'};
  S.disableSharedTexture=!!recovery?.texture;
  function nativeError(reason) {
    if (reason === 'verification') return verificationRequired();
    const started=S.canplayed;
    const next=recoverEngine({reason,started,preference,hls:useHls,hevc:S.hevcLikely,
      decoder:S.options.videoDecoder,shared:!S.disableSharedTexture,recovery});
    logDiag({event:'mpv_error',stage:started?'play':'open'});
    if (!next || (!started && S.preResolved && reason !== 'texture')) return fail('decode','原生播放器无法继续播放');
    const position=started ? video.currentTime : startSeek;
    const stayPaused=started ? video.paused : paused;
    const mode=next.browser?'browser':reason==='texture'?'texture':'software';
    logDiag({event:'mpv_fallback',reason:mode});
    if (next.browser) toast('原生内核播放失败，正在尝试兼容播放','warn',2800);
    else if (mode==='software') toast('正在尝试软件解码','warn',2400);
    saveProgress();
    doSelect(position,{paused:stayPaused,fromStart:true,recovery:next});
  }
  // 看门狗超时时若原生内核还没起播，走同一条恢复链（自动→Chromium）；
  // 返回是否已接管，手动 libmpv 模式不静默切换、仍报超时。
  S.nativeTimeoutFallback = driver==='mpv' ? () => {
    if (gen !== S.gen || S.canplayed) return false;
    const next=recoverEngine({reason:'timeout',started:false,preference,hls:useHls,hevc:S.hevcLikely,
      decoder:S.options.videoDecoder,shared:!S.disableSharedTexture,recovery});
    if (!next) return false;
    logDiag({event:'mpv_fallback',reason:next.browser?'browser':'software',stage:'timeout'});
    if (next.browser) toast('原生内核启动超时，正在尝试兼容播放','',2800);
    doSelect(startSeek,{paused,fromStart:true,recovery:next});
    return true;
  } : null;
  function browserError({code,playlist,missing,verification}) {
    if (verification) return verificationRequired();
    if (missing) return fail('unavailable', '当前线路没有提供可播放的视频（HTTP '+missing+'）');
    if (playlist) return fail('network','HLS 错误：'+playlist);
    if (S.remuxActive) return remux.fail('decode');
    if (S.canplayed && (S.renewOnWait || (Date.now()>=S.linkDeadline && Date.now()-S.linkCreated>60000))) return renewLink();
    if (S.canplayed) return code===2 ? fail('network','播放中网络连接中断') : fail('decode','播放中出错');
    if (code===3 || code===4) {
      // Chromium 无 HEVC 解码器是常见原因：有 libmpv 且没切过就自动切
      // libmpv 重试一次（forceMpv 防循环），而不是直接报错让用户换站。
      if (window.tvboxNative?.mpvOpen && !recovery?.forceMpv && !recovery?.browser) {
        logDiag({event:'hevc_fallback',reason:'browser_decode',code});
        toast('浏览器无法解码（可能为 HEVC/H.265），已自动切换 libmpv 内核','warn',3200);
        saveProgress();
        doSelect(startSeek,{paused,fromStart:true,recovery:{...recovery,forceMpv:true}});
        return;
      }
      return fail('decode','浏览器无法解码该资源（可能为 4K HEVC/H.265 等编码）');
    }
    fail('network','视频流加载失败');
  }
  const live = !!payload.live || S.siteKey === '__lives__';
  if (driver === 'browser' && useHls && !live) {
    let bufferTimer;
    const hint = '正在缓冲视频片段…';
    const clear = () => {
      clearTimeout(bufferTimer);
      if ($('#loadingText').textContent === hint) showLoad(false);
    };
    for (const event of ['playing', 'canplay', 'seeking', 'pause', 'ended']) {
      video.addEventListener(event, clear, { signal });
    }
    signal.addEventListener('abort', clear, { once: true });
    video.addEventListener('waiting', () => {
      clearTimeout(bufferTimer);
      bufferTimer = setTimeout(() => {
        if (S.canplayed && !video.paused && !video.seeking && video.readyState < 3 &&
            $('#loadingBox').classList.contains('hidden')) showLoad(true, hint);
      }, 1500);
    }, { signal });
  }
  // 旧实例的预读统计可能在新集解析开始之后才结算。
  const metrics = {gen, attemptLine:S.attemptLine, attemptEp:S.attemptEp, hlsMode:useHls,
    panProxy:S.panProxy, fromCache:S.fromCache, playStarted:S.playStarted};
  engine.mount(driver,{signal,url:proxyUrl,hls:useHls,ready:onCanPlay,
    startPosition:useHls && S.preparedBytes && S.introPending ? Math.max(startSeek, segments.skipIntro) : startSeek,
    live, diagnose:fields=>logDiag(fields, metrics),
    canChangeLine:()=>!S.canplayed && !payload.live && S.siteKey!=='__lives__' && findNextUntriedLine()>=0,
    notice(text) {
      if (!S.canplayed) setLoadText(text);
      else showOsd(text);
    },
    error:driver==='mpv'?nativeError:browserError,
    monitor:{
      log:fields=>logDiag({...fields,kind:S.remuxActive?'remux':'native',
        codec:S.remuxActive?'AAC':S.audioTracks[Math.max(0,S.audioIdx)]?.codec}),
      enabled:()=>S.canplayed && !ExtAudio.on && !pendingAudioSwitch && !S.remuxPending && !S.hlsMode &&
        (S.remuxActive || S.audioTracks.length>0 || !S.mediaContainer || S.mediaContainer==='unknown'),
      fallback(){
        if (S.remuxActive) return remux.fail('silent');
        logDiag({event:'audio_fallback',reason:'no_decoded_bytes'});
        ExtAudio.start();
      }
    }
  });
}

const engine=createEngine(video,S,()=>prebuffer.restoreHls());
function unmountStream() {
  endDrag(false);
  cancelAudioSwitch();
  remux.stop();
  S.remuxActive = S.remuxPending = false;
  engine.close();
}

function verificationRequired() {
  return fail('verification', '悦悦要求验证，未提供正片。请在悦悦完成验证后重试，或更换站点。');
}

function fail(kind, msg, stage, login = null) {
  if (S.gen <= 0 || S.failedGen === S.gen) return;
  S.failedGen = S.gen;
  const reason = login ? 'login' : playbackFailure(kind, msg);
  const mediaError = video.error?.code;
  const pos = pendingAudioSwitch?.pos ?? (S.startMs != null ? remux.position || 0 : S.startSeek || 0);
  saveProgress();
  monitor.summary('failure');
  S.canplayed = false;
  S.startSeek = pos;
  episodeResolver.cancelNext();
  playbackListeners?.abort();
  subtitles.reset();
  keySeek.cancel();
  clearTimeout(seekHintTimer);
  trackProbe.reset();
  prebuffer.stop();
  ExtAudio.stop();
  unmountStream();
  const failingGen = S.gen;
  const permanent = ['login', 'quota', 'unavailable', 'verification', 'quark_save'].includes(reason);
  if (S.startMs == null && !permanent && !S.preResolved) store.recordHealth(payload.stationId, false, performance.now() - S.playStarted, true);
  logDiag({
    event: 'play_fail', kind, reason, mediaError,
    stage: stage || (S.startMs != null ? 'playing' : S.resolveMs == null ? 'resolve' : 'buffer')
  });
  // 本次流播放失败：其解析结果视为可疑（令牌过期/会话被回收/wedge），
  // 清出复用缓存让下次重试走全量重解析拿新会话
  episodeResolver.invalidate(S.lastPlayCacheKey);
  S.lastPlayCacheKey = null;
  clearTimeout(S.watchdog);
  clearTimeout(S.slowHintTimer);
  // 站点验证和夸克原画、极速共用的转存失败都无法通过自动换线恢复。
  if (reason === 'verification' || reason === 'quark_save') {
    S.audioSwitchCtx = null;
    return fatal(msg);
  }
  // 预解析直链可能在切集前已被回收（包括首片 404）。先按正常选集重新取链一次。
  if (S.preResolved && S.startMs == null && !S.autoRetryUsed && !['login', 'quota'].includes(reason)) {
    S.autoRetryUsed = true;
    doSelect(S.startSeek, { refresh: true, recovery: S.engineRecovery });
    return;
  }
  // 自动换线切过去的转码线失败：回退原线路（静音可播优先于彻底失败）。
  // 起播失败多为冷启动超时等瞬时原因——首次冷却 2 分钟后自动重试，
  // 连续 2 次才停用自动换线（避免在多条转码线间来回死循环）
  if (S.audioSwitchCtx && S.audioSwitchCtx.lineIndex !== S.lineIndex) {
    const ctx = S.audioSwitchCtx;
    const failedName = currentLine().name;
    S.audioSwitchCtx = null;
    S.audioSwitchFailCount++;
    if (S.audioSwitchFailCount >= 2) {
      S.audioBadLines.add(failedName);
      S.audioAutoOff = true;
      S.audioSwitchTried.add(failedName);
      toast(`转码线路（${failedName}）连续起播失败，本集保持原线路静音播放`, 'warn', 3600);
    } else {
      S.audioSwitchCooldown.set(failedName, Date.now() + 120000);
      toast(`转码线路（${failedName}）起播失败，稍后自动重试；先回退原线路`, 'warn', 3600);
    }
    S.lineIndex = ctx.lineIndex;
    S.epIndex = ctx.epIndex;
    doSelect(ctx.pos);
    return;
  }
  // stoken / 过期 / 转存 → 刷新详情重试同集（60s 限流）
  if (reason === 'refresh' && Date.now() - S.lastDetailRefresh > 60000) {
    S.lastDetailRefresh = Date.now();
    toast('播放链接疑似过期，正在刷新选集…', 'warn', 2600);
    refreshLinesFromDetail(true).then((ok) => {
      if (S.gen !== failingGen || ok === null) return;
      if (ok) doSelect(pos > 3 ? pos : S.startSeek, { refresh: true });
      else if (!switchToNextLine(pos > 3 ? pos : 0)) fatal('播放失败：' + msg);
    });
    return;
  }

  // 解码错误跳过同线路重试；同线路只自动重试一次（每次用户选择/换集重置）。
  // 原实现以 gen 比对做守卫，而每次 doSelect 都会 ++gen，守卫永远成立——
  // 单线路死链（如失效的分享/网盘链接）会以网络全速无限重试（实测 2 分钟 3.8 万次请求）
  // 登录、额度、明确的分享失效不靠重试恢复。网盘已经长时间等待时优先换可用线路。
  const switchOnTimeout = S.panProxy && kind === 'timeout' && findNextUntriedLine() >= 0;
  // 旧直链失效时 Chromium 有时只报告 MEDIA_ERR_SRC_NOT_SUPPORTED。
  const staleLink = S.fromCache && S.startMs == null && mediaError === 4;
  if ((kind !== 'decode' || staleLink) && !permanent && !switchOnTimeout && !S.autoRetryUsed && stage !== 'seek') {
    S.autoRetryUsed = true;
    toast(`${msg}，正在自动重试…`, 'warn', 2200);
    doSelect(pos > 3 ? pos : S.startSeek, { refresh: true });
    return;
  }

  // 切换下一条未尝试线路
  if (switchToNextLine(pos > 3 ? pos : S.startSeek)) return;
  if (reason === 'login') return fatal(msg, login || loginPrompt({ message:msg }, S, 'play'));

  // 终态
  (async () => {
    const alive = await serviceReachable();
    if (S.gen !== failingGen) return;
    fatal(alive
      ? `播放失败：${msg}。已尝试全部可匹配的线路。可在右侧面板手动更换线路或站点。`
      : '本地服务未响应，请确认 QTM影视 应用正在运行。');
  })();
}
function switchLine(li) {
  if (li === S.lineIndex && S.canplayed) return;
  const index = matchEpisode(currentLine(), S.epIndex, S.lines[li]);
  if (index < 0) {
    toast('此线路没有匹配到当前集，已打开第一集，可在右侧重新选集', 'warn', 4000);
    selectEp(li, 0, 0);
    return;
  }
  const pos = pendingAudioSwitch?.pos ?? (S.canplayed ? remux.position : S.startSeek);
  // 刚开始播放也沿用当前进度，不读取另一条线路可能较晚的历史位置。
  selectEp(li, index, !video.ended && pos > 0 ? pos : null);
}
function switchToNextLine(seek) {
  const nextLi = findNextUntriedLine();
  if (nextLi < 0) return false;
  S.epIndex = matchEpisode(currentLine(), S.epIndex, S.lines[nextLi]);
  logInfo('Player', '切换到线路：' + S.lines[nextLi].name);
  S.lineIndex = nextLi;
  S.autoRetryUsed = false;
  doSelect(seek);
  return true;
}
function findNextUntriedLine() {
  for (let i = 0; i < S.lines.length; i++) {
    if (!S.linesTried.has(i) && matchEpisode(currentLine(), S.epIndex, S.lines[i]) >= 0) return i;
  }
  return -1;
}

/** 重拉详情补线路。reorder=true 时与 bootstrap 同口径重排（登录网盘线路
 * 优先），供链接过期自动换线路径用——否则重拉后的原始顺序会让 S.lineIndex
 * 指向另一条线，静默播错线。首集拉详情路径（S.lineIndex 语义=原始顺序）
 * 必须保持不重排。 */
async function refreshLinesFromDetail(reorder = false) {
  const gen = S.gen;
  try {
    const data = await safeFetchJson(freshSpiderUrl(payload.detailUrl), { id: S.vodId }, 45000);
    if (gen !== S.gen) return false;
    if (showDetailLogin(data)) return null; // 已给出登录指引，调用方不再覆盖
    const vod = (data.list || [])[0];
    if (!vod) return false;
    let lines = parseLines(vod);
    if (lines.length) {
      if (reorder) lines = await preferLinesByLogin(lines);
      if (gen !== S.gen) return false;
      if (reorder) {
        // 刷新后顺序和分享标识都可能改变，保留同名线路的同一集。
        const li = lines.findIndex(line => line.name === currentLine()?.name);
        const ei = matchEpisode(currentLine(), S.epIndex, lines[li]);
        if (ei < 0) return false;
        const tried = new Set([...S.linesTried].map(i => S.lines[i]?.name));
        S.linesTried = new Set(lines.flatMap((line, i) => tried.has(line.name) ? [i] : []));
        S.lineIndex = li;
        S.epIndex = ei;
      }
      S.vod.vod_pic = posterSource(vod) || S.vod.vod_pic;
      S.lines = lines; renderSidePanel(); return true;
    }
    return false;
  } catch (e) {
    if (gen === S.gen && showDetailLogin(e)) return null;
    return false;
  }
}

// ===================== 媒体轨（音轨 / 内嵌字幕） =====================
// Chromium 不带 AC-3/E-AC-3(Dolby)/DTS/TrueHD 专有音频解码器：这类音轨被静默丢弃，
// 画面正常播放但完全无声，且不触发 error 事件——必须主动嗅探编码给用户提示
function isUndecodableAudio(codec) {
  const s = String(codec || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^(AC3|EAC3|DTS|TRUEHD|MLP)/.test(s);
}
// 网盘线路命名约定：「极速/转码」线为网盘实时转码（H.264+AAC，浏览器可解）；
// 「原画/原盘」线为原盘直链（4K WEB-DL 常配 EAC3/DTS 音轨，浏览器解不了）
function lineProvider(name) { return String(name || '').replace(/\(.*$/, '').replace(/(原画|原盘|原代|极速|转码).*$/, '').trim(); }
function isTranscodeLine(name) {
  const n = String(name || '');
  // 「极速原画」是多线程原画直链（音轨仍不可解），要排除
  return /极速|转码/.test(n) && !/原画|原盘|原代/.test(n);
}
function pickTranscodeLineIdx() {
  const now = Date.now();
  const prov = lineProvider(S.lines[S.lineIndex] && S.lines[S.lineIndex].name);
  let fallback = -1;
  for (let i = 0; i < S.lines.length; i++) {
    const nm = S.lines[i].name;
    const cd = S.audioSwitchCooldown.get(nm);
    if (cd && cd > now) continue;   // 瞬时失败冷却中：跳过但可重试
    if (cd && cd <= now) S.audioSwitchCooldown.delete(nm);
    if (i === S.lineIndex || S.audioBadLines.has(nm) || S.audioSwitchTried.has(nm) || !S.lines[i].eps.length) continue;
    if (!isTranscodeLine(nm) || matchEpisode(currentLine(), S.epIndex, S.lines[i]) < 0) continue;
    if (prov && nm.startsWith(prov)) return i;   // 同网盘优先：夸克原画 → 夸克极速
    if (fallback < 0) fallback = i;
  }
  return fallback;
}
async function autoSwitchToDecodableLine(badCodecs) {
  if (S.audioAutoOff || S.remuxActive) return false;
  const gen = S.gen;
  for (;;) {
    const target = pickTranscodeLineIdx();
    if (target < 0) return false;
    const tgt = S.lines[target];
    const ei = matchEpisode(currentLine(), S.epIndex, tgt);
    // 先验证再切换：转码线解析失败（夸克转码对部分源不生效）时直接换下一个，
    // 否则会把本可静音播放的资源带进容灾阶梯，最终「全部线路失败」。
    // 失败分两类：解析超时/异常=瞬时（120s 冷却后可重试——慢隧道下解析
    // 偶发超时，永久拉黑会让整集卡在无声）；确认音轨不可解=永久跳过
    let ok = false;
    let resolveErr = false, verifiedPlay;
    toast(`正在尝试转码线路：${tgt.name}…`, 'warn', 2400);
    try {
      const data = await safeFetchJson(payload.playUrl, { flag: tgt.name, id: tgt.eps[ei].id }, 60000, playbackListeners.signal);
      if (gen !== S.gen || playbackListeners.signal.aborted) return true;
      if (data && typeof data.url === 'string' && /^https?:/i.test(data.url)) {
        ok = true;
        verifiedPlay = data;
        try {
          const u2 = `/api/media_tracks?url=${encodeURIComponent(data.url)}&headers=${encodeURIComponent(JSON.stringify(data.header || {}))}`;
          const m2 = await safeFetchJson(u2, null, 45000, playbackListeners.signal);
          if (m2 && Array.isArray(m2.audioTracks) && m2.audioTracks.length && m2.audioTracks.every((t) => isUndecodableAudio(t.codec))) ok = false;
        } catch (e3) { /* 嗅探失败不阻断：转码线通常为 AAC */ }
      } else {
        resolveErr = true;
      }
    } catch (e2) { resolveErr = true; }
    if (gen !== S.gen || playbackListeners.signal.aborted || S.remuxActive) return true;   // 验证期间用户已换集/换线：静默放弃（不弹红提示）
    if (!ok) {
      if (resolveErr) {
        S.audioSwitchCooldown.set(tgt.name, Date.now() + 120000);
        // 冷却中的候选都排空时安排稍后自动重试（嗅探缓存 5 分钟，代价小）
        if (pickTranscodeLineIdx() < 0) {
          const gen0 = S.gen, ru = currentRawUrl();
          setTimeout(() => { if (S.gen === gen0 && S.canplayed && currentRawUrl() === ru) trackProbe.probe(true); }, 125000);
        }
      } else {
        S.audioSwitchTried.add(tgt.name);   // 确认音轨不可解：永久跳过
      }
      continue;
    }
    episodeResolver.rememberVerified(tgt, tgt.eps[ei], verifiedPlay);
    S.audioBadLines.add(currentLine().name);
    S.audioIdx = -1;
    // 用切换当下的进度（验证可长达数分钟，期间原线路仍在静音播放；
    // 入口时刻的进度会丢掉这段已看内容）
    const posNow = video.currentTime || 0;
    S.audioSwitchCtx = { lineIndex: S.lineIndex, epIndex: S.epIndex, pos: posNow > 3 ? posNow : 0 };
    toast(`音轨 ${badCodecs.join('、')} 无法解码（无声），已切换到转码线路：${tgt.name}`, 'warn', 3200);
    S.lineIndex = target;
    S.epIndex = ei;
    doSelect(S.audioSwitchCtx.pos);
    return true;
  }
}
async function applyMediaTracks(meta, gen, rawUrl0) {
  if (gen !== S.gen || currentRawUrl() !== rawUrl0) return;
  S.audioTracks = (meta && meta.audioTracks) || [];
  S.mediaContainer = (meta && meta.container) || '';
  S.videoCodec = meta?.videoCodec;
  logDiag({ event: 'tracks', codec: S.audioTracks[0]?.codec, audioTracks: S.audioTracks.length, subtitleTracks: meta?.subtitleTracks?.length || 0 });
  S.embeddedSubs = (meta && meta.subtitleTracks) || [];
  $('#btnAudio').classList.toggle('hidden', S.audioTracks.length < 2);
  if (S.mpv) {
    const choice=preferredTrack(S.audioTracks, S.trackPrefs.audio || S.options.audioLang);
    S.audioIdx=S.audioTracks.findIndex(t=>t.selected);
    if (choice>=0 && choice!==S.audioIdx) switchAudioTrack(choice,true);
    if (S.embeddedSubs.length) {
      $('#btnSub').classList.add('active');
      renderSubMenu();
      if (!S.subtitleOff && !S.manualTrack && !S.extSubApplied && !subMemory()) {
        const idx = preferredTrack(S.embeddedSubs,S.trackPrefs.sub || S.options.subLang || 'zh','sub');
        if (idx>=0) extractEmbeddedSubtitle(S.embeddedSubs[idx],true);
      }
    }
    return;
  }
  const badCodecs = [...new Set(S.audioTracks.filter((t) => isUndecodableAudio(t.codec)).map((t) => t.codec).filter(Boolean))];
  const allUnsupported = badCodecs.length && S.audioTracks.every(t => isUndecodableAudio(t.codec));
  const preferred = preferredTrack(S.audioTracks, S.trackPrefs.audio || S.options.audioLang);
  if (allUnsupported && S.audioIdx < 0 && !video.webkitAudioDecodedByteCount) {
    startRemux(Math.max(0, preferred));
  }
  if (badCodecs.length && !S.remuxActive && !(allUnsupported && video.webkitAudioDecodedByteCount > 0)) {
    if (allUnsupported) {
      // 本地解码可以先行，转码线路验证慢时也不必一直无声。
      if (!S.hlsMode) ExtAudio.start();
      if (await autoSwitchToDecodableLine(badCodecs)) return;   // 已换线重挂载/验证中用户操作，丢弃本次嗅探结果
      if (S.hlsMode) toast('此 HLS 音轨无法解码，请切换其他线路', 'err', 4500);
    } else {
      // 混合音轨（部分可解 + EAC3/DTS）：Chromium 默认播第一个音轨，
      // 第一个不可解则必然无声——自动切到首个可解码音轨（用户尚未手动
      // 选轨、且非 HLS 时），不再让用户自己按 A 排查。
      // 其余情况（首轨本就可解/用户已手动选轨）声音无碍：不再弹提示
      // 打扰（实测反馈被当作异常）；真无声时 5s 无声检测会自动启用
      // 本地 ffmpeg 解码兜底，无需用户介入
      const goodIdx = S.audioTracks.findIndex((t) => !isUndecodableAudio(t.codec));
      const firstBad = S.audioTracks[0] && isUndecodableAudio(S.audioTracks[0].codec);
      if (firstBad && goodIdx > 0 && S.audioIdx < 0 && !isHlsUrl(currentRawUrl() || '')) {
        toast(`默认音轨为 ${S.audioTracks[0].codec}（浏览器无法解码、无声），已自动切换到音轨：${S.audioTracks[goodIdx].name || '#' + goodIdx}`, 'warn', 4000);
        S.audioSwitchCtx = null;   // 音轨内切换不涉换线，无回退现场
        switchAudioTrack(goodIdx, true);
      }
    }
  }
  if (S.embeddedSubs.length) {
    $('#btnSub').classList.add('active');
    showOsd(`检测到 ${S.embeddedSubs.length} 条内嵌字幕轨`);
    renderSubMenu();
  }
  await armSubtitleTap();
  if (gen !== S.gen || !S.canplayed) return;
  if (!S.subtitleOff && !S.translating && !S.manualTrack && !S.extSubApplied && !subMemory()) {
    const idx = preferredTrack(S.embeddedSubs, S.trackPrefs.sub || S.options.subLang || 'zh', 'sub');
    if (idx >= 0) extractEmbeddedSubtitle(S.embeddedSubs[idx], true);
  }
  if (!S.hlsMode && !S.remuxActive && S.audioIdx < 0) {
    const idx = preferredTrack(S.audioTracks, S.trackPrefs.audio || S.options.audioLang);
    if (idx > 0 && !isUndecodableAudio(S.audioTracks[idx].codec)) switchAudioTrack(idx, true);
  }
  // MKV：开启「随播随提」收集器（PGS 位图轨与超大文件的文字轨靠它）
}

function currentRawUrl() {
  // 从代理 URL 还原原始直链
  try {
    const u = new URL(S.curProxyBase, location.origin);
    return u.searchParams.get('url') || '';
  } catch (e) { return ''; }
}

let pendingAudioSwitch;
function cancelAudioSwitch() {
  if (!pendingAudioSwitch) return;
  clearTimeout(pendingAudioSwitch.timer);
  pendingAudioSwitch.controller.abort();
  pendingAudioSwitch = null;
}
function switchAudioTrack(idx, auto = false) {
  if (idx < 0 || idx >= S.audioTracks.length || idx === S.audioIdx || !S.canplayed || S.remuxPending) return;
  S.audioIdx = idx;
  if (!auto) rememberTrack({ audio: S.audioTracks[idx].lang || S.audioTracks[idx].name });
  if (S.mpv) { S.mpv.send('aid',S.audioTracks[idx].trackId); renderAudioMenu(); return; }
  if (S.remuxActive || isUndecodableAudio(S.audioTracks[idx].codec)) {
    if (startRemux(idx)) { renderAudioMenu(); return; }
    if (S.remuxActive) return remux.fail('switch');
  }
  const pos = pendingAudioSwitch?.pos ?? remux.position;
  const wasPaused = pendingAudioSwitch?.wasPaused ?? video.paused;
  cancelAudioSwitch();
  ExtAudio.stop();
  prebuffer.stop();
  const controller = new AbortController();
  const timer = setTimeout(() => fail('timeout', '音轨切换超时', 'audio'), S.panProxy ? 90000 : 45000);
  pendingAudioSwitch = { controller, timer, pos, wasPaused };
  const clean = S.curProxyBase.replace(/([?&])audio_track=\d+/g, '$1').replace(/[?&]$/, '');
  const sep2 = clean.includes('?') ? '&' : '?';
  prebuffer.restoreHls();
  engine.stopPlaylist();
  showLoad(true, `切换音轨：${S.audioTracks[idx].name || '#' + idx}…`);
  video.src = `${clean}${sep2}audio_track=${idx}`;
  video.addEventListener('loadedmetadata', () => {
    try { video.currentTime = pos; } catch (e) {}
    if (!wasPaused) video.play().catch(() => {});
  }, { once: true, signal: controller.signal });
  video.addEventListener('canplay', () => {
    cancelAudioSwitch();
    showLoad(false);
    if (isUndecodableAudio(S.audioTracks[idx].codec) && !video.webkitAudioDecodedByteCount) ExtAudio.start();
  }, { once: true, signal: controller.signal });
  showOsd(`音轨：${S.audioTracks[idx].name || '#' + idx}`);
  renderAudioMenu();
}

function cycleAudioTrack() {
  if (S.audioTracks.length < 2) return;
  switchAudioTrack((S.audioIdx + 1) % S.audioTracks.length);
}

// ===================== 菜单 =====================
function closeMenus() {
  const open = $$('.ctx-menu:not(.hidden)');
  open.forEach(m => {
    m.classList.add('hidden');
    document.querySelector(`[aria-controls="${m.id}"]`)?.setAttribute('aria-expanded', 'false');
  });
  if (open.length) pokeUI();
}
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.ctx-menu') && !e.target.closest('.cbtn')) closeMenus();
});

function toggleMenu(id, renderFn) {
  const menu = $(id);
  const was = !menu.classList.contains('hidden');
  closeMenus();
  if (!was) { renderFn(); menu.classList.remove('hidden'); }
}

// ===================== 片头/片尾（按影片记忆，优先于全局设置） =====================
let _skipCache = null;
function workSkip() {
  if (!_skipCache) {
    try { _skipCache = store.readJSON('tvboxw_skip', {})[workHash(work)] || {}; } catch (e) { _skipCache = {}; }
  }
  return _skipCache;
}
function skipIntroSec() {
  const w = workSkip();
  return w.intro != null ? Number(w.intro) || 0 : Number(S.options?.skipIntro) || 0;
}
function skipOutroSec() {
  const w = workSkip();
  return w.outro != null ? Number(w.outro) || 0 : Number(S.options?.skipOutro) || 0;
}
function saveWorkSkip(patch) {
  const all = store.readJSON('tvboxw_skip', {});
  const key = workHash(work);
  all[key] = { ...(all[key] || {}), ...patch };
  _skipCache = all[key];
  store.writeJSON('tvboxw_skip', all);
}
function fmtSkip(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}
function parseSkipInput(v) {
  v = String(v || '').trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v);
  const m = v.match(/^(?:(\d+):)?([0-5]?\d)$/);
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : null;
}
function renderSkipMenu() {
  const menu = $('#skipMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '片头 / 片尾设置（本片记忆）'));
  const cur = video.currentTime || 0;
  const dur = isFinite(video.duration) ? video.duration : 0;
  menu.append(el('div', { class: 'cm-note' },
    `当前 ${fmtSkip(cur)} / ${fmtSkip(dur)} · 片头 ${fmtSkip(skipIntroSec())} · 片尾 ${fmtSkip(skipOutroSec())}`));
  menu.append(el('div', { class: 'cm-item', onclick: () => {
    saveWorkSkip({ intro: Math.round(cur) }); showOsd('已设片头 ' + fmtSkip(cur)); renderSkipMenu();
  } }, '以当前播放位置设为片头'));
  menu.append(el('div', { class: 'cm-item', onclick: () => {
    if (!dur) { showOsd('尚未获取到总时长'); return; }
    saveWorkSkip({ outro: Math.max(0, Math.round(dur - cur)) });
    showOsd('已设片尾 ' + fmtSkip(dur - cur)); renderSkipMenu();
  } }, '以当前播放位置设为片尾'));
  const introIn = el('input', { class: 'cm-input', placeholder: '片头 如 1:30 或 90', value: fmtSkip(skipIntroSec()) });
  const outroIn = el('input', { class: 'cm-input', placeholder: '片尾 如 1:00 或 60', value: fmtSkip(skipOutroSec()) });
  menu.append(el('div', { class: 'cm-row' }, el('span', {}, '手动片头'), introIn));
  menu.append(el('div', { class: 'cm-row' }, el('span', {}, '手动片尾'), outroIn));
  menu.append(el('div', { class: 'cm-item', onclick: () => {
    const i = parseSkipInput(introIn.value), o = parseSkipInput(outroIn.value);
    if (i == null || o == null) { showOsd('时间格式不对，如 1:30'); return; }
    saveWorkSkip({ intro: i, outro: o }); showOsd('片头尾已保存'); renderSkipMenu();
  } }, '保存手动时间'));
  menu.append(el('div', { class: 'cm-item', onclick: () => {
    const all = store.readJSON('tvboxw_skip', {});
    delete all[workHash(work)];
    _skipCache = {};
    store.writeJSON('tvboxw_skip', all);
    showOsd('已清除本片设置'); renderSkipMenu();
  } }, '清除本片设置（用全局）'));
}

function renderAudioMenu() {
  const menu = $('#audioMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '音轨'));
  if (!S.audioTracks.length) {
    menu.append(el('div', { class: 'cm-note' }, '未检测到多音轨'));
    return;
  }
  S.audioTracks.forEach((t, i) => {
    const bad = !S.mpv && isUndecodableAudio(t.codec);
    menu.append(el('div', {
      class: `cm-item ${i === S.audioIdx ? 'active' : ''}`,
      onclick: () => { switchAudioTrack(i); closeMenus(); }
    }, el('span', { class: 'grow' }, t.name || t.desc || `音轨 ${i + 1}`),
      el('span', { class: 'muted', style: { fontSize: '11px' }, title: bad ? '此音轨需要本地音频解码' : null },
        `${t.lang || ''} ${t.codec || ''}${bad ? ' · 本地解码' : ''}`)));
  });
}

function renderSpeedMenu() {
  const menu = $('#speedMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '倍速'));
  for (const s of SPEEDS) {
    menu.append(el('div', {
      class: `cm-item ${Math.abs(S.rate - s) < 0.01 ? 'active' : ''}`,
      onclick: () => { applyRate(s); closeMenus(); }
    }, s === 1 ? '1.0x（正常）' : `${s}x`));
  }
}

// ===================== 控制条 =====================
const btnPlay = $('#btnPlay');
function togglePlay() {
  if (video.paused) video.play().catch(() => {});
  else video.pause();
}
video.addEventListener('play', () => { btnPlay.innerHTML = I.pause; $('#startOverlay').classList.add('hidden'); });
video.addEventListener('pause', () => { btnPlay.innerHTML = I.play; });
btnPlay.addEventListener('click', togglePlay);
$('#btnStartPlay').addEventListener('click', () => { video.play().catch(() => {}); });
$('#btnReplay').addEventListener('click', () => {
  $('#endedOverlay').classList.add('hidden');
  clearInterval(episodeTimer); S.skippedEnd = false;
  video.currentTime = skipIntroSec();
  video.play().catch(() => {});
});
$('#btnNextEp').addEventListener('click', () => nextEpisode(true));

function nextEpisode(user) {
  const line = currentLine();
  if (line && S.epIndex < line.eps.length - 1) {
    selectEp(S.lineIndex, S.epIndex + 1, 0);
    return;
  }
  const li = adjacentLine(S.lines, S.lineIndex, 1, payload);
  if (li >= 0) selectEp(li, 0, 0);
  else if (user) logInfo('Player', '已经是最后一集');
}
function prevEpisode() {
  if (S.epIndex > 0) selectEp(S.lineIndex, S.epIndex - 1, 0);
  else if (S.lineIndex > 0) {
    const li = adjacentLine(S.lines, S.lineIndex, -1, payload);
    if (li >= 0) selectEp(li, S.lines[li].eps.length - 1, 0);
  }
}
$('#btnNext').addEventListener('click', () => nextEpisode(true));
$('#btnPrev').addEventListener('click', prevEpisode);

const keySeek = createKeySeek(video, target => showOsd('定位到 ' + fmtTime(target)));
// 进度条
const progressWrap = $('#progressWrap');
let dragging = false;
let dragPointer, lastHint=-1;
let dragRatio = -1;
let dragRect = null;   // 拖动期间缓存 rect：每事件 getBoundingClientRect
                       // 会强制同步重排（拖动最高 120Hz）
function eventRatio(e) {
  const rect = (dragging && dragRect) ? dragRect : progressWrap.getBoundingClientRect();
  return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
}
// 拖动只更新预览并发送候选时间。松手才定位；取消手势不改变播放位置。
function updateDragPreview(ratio) {
  if (!isFinite(video.duration) || video.duration <= 0) return;
  const pct = ratio * 100;
  $('#pgPlayed').style.width = pct + '%';
  $('#pgKnob').style.left = pct + '%';
  $('#timeLabel').textContent = fmtTime(ratio * video.duration) + ' / ' + fmtTime(video.duration);
  const tip = $('#pgTip');
  tip.textContent = fmtTime(ratio * video.duration);
  tip.style.left = `${ratio * ((dragging && dragRect) ? dragRect : progressWrap.getBoundingClientRect()).width}px`;
  tip.classList.remove('hidden');
}
function commitSeek(ratio) {
  if (ratio < 0 || !isFinite(video.duration) || video.duration <= 0) return;
  try { video.currentTime = ratio * video.duration; } catch (e) {}
  updateProgressUI();
}
// Raw events may arrive much earlier than the compositor-coalesced pointermove
// on a busy video window. Only send changed positions, never start a seek here.
function hintDrag(e) {
  if (!dragging || e.pointerId!==dragPointer || !S.mpv || !Number.isFinite(video.duration)) return;
  const target=eventRatio(e)*video.duration;
  if (Math.abs(target-lastHint)<0.01) return;
  lastHint=target;
  S.mpv.send('drag-move',target);
}
progressWrap.addEventListener('pointerrawupdate',hintDrag);
progressWrap.addEventListener('pointerdown', (e) => {
  if (dragging || e.button!==0 || !isFinite(video.duration) || video.duration <= 0) return;
  episodeResolver.stopBuffering();
  keySeek.cancel();
  dragging = true;
  dragRect = progressWrap.getBoundingClientRect();   // 拖动期间复用，避免每事件同步重排
  dragRatio = eventRatio(e);
  dragPointer=e.pointerId;
  lastHint=-1;
  S.dragMetrics=null;
  S.mpv?.send('drag-begin');
  progressWrap.setPointerCapture(e.pointerId);
  updateDragPreview(dragRatio);
});
progressWrap.addEventListener('pointermove', (e) => {
  const ratio = eventRatio(e);
  if (dragging) {
    if (e.pointerId!==dragPointer) return;
    dragRatio = ratio;
    updateDragPreview(ratio);
    hintDrag(e);
    return;
  }
  const tip = $('#pgTip');
  if (isFinite(video.duration) && video.duration > 0) {
    tip.textContent = fmtTime(ratio * video.duration);
    tip.style.left = `${ratio * progressWrap.getBoundingClientRect().width}px`;
    tip.classList.remove('hidden');
  }
});
progressWrap.addEventListener('pointerleave', () => { if (!dragging) $('#pgTip').classList.add('hidden'); });
function endDrag(commit,e) {
  if (!dragging || (e && e.pointerId!==dragPointer)) return;
  if (commit) dragRatio=eventRatio(e);
  dragging = false;
  dragRect = null;
  $('#pgTip').classList.add('hidden');
  if (commit) commitSeek(dragRatio);
  else {
    S.mpv?.send('drag-cancel');
    updateProgressUI();
  }
  dragRatio = -1;
  pokeUI();
}
progressWrap.addEventListener('pointerup', e => endDrag(true,e));
progressWrap.addEventListener('pointercancel', e => endDrag(false,e));
progressWrap.addEventListener('lostpointercapture', e => endDrag(false,e));
window.addEventListener('blur', () => endDrag(false));

function updateProgressUI() {
  const d = video.duration;
  if (isFinite(d) && d > 0) {
    const pct = (video.currentTime / d) * 100;
    $('#pgPlayed').style.width = pct + '%';
    $('#pgKnob').style.left = pct + '%';
    $('#timeLabel').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
    const end = prebuffer.bufferedEnd();
    $('#pgBuffer').style.width = Math.min(100, end / d * 100) + '%';
    $('#miniProgressPlayed').style.transform = `scaleX(${Math.max(0, Math.min(1, video.currentTime / d))})`;
  } else {
    $('#pgBuffer').style.width = '0%';
    $('#pgPlayed').style.width = '0%';
    $('#pgKnob').style.left = '0%';
    $('#miniProgressPlayed').style.transform = 'scaleX(0)';
    $('#timeLabel').textContent = payload?.live || S.siteKey === '__lives__' ? '直播 / 实时' : '00:00 / --:--';
  }
}
video.addEventListener('timeupdate', () => {
  if (!dragging) updateProgressUI();
  // 进度节流保存（5s）
  if (!S.histTimer || Date.now() - S.histTimer > 5000) {
    S.histTimer = Date.now();
    saveProgress();
  }
});

// 看门狗按当前播放代次计时，避免把上次等待和切线解析时间算进新视频。
const monitor = createPlaybackMonitor(video, S, {
  log: logDiag,
  timeout(stage) {
    if (S.renewOnWait) return renewLink();
    fail('timeout', stage === 'seek' ? '定位长时间未完成' : '画面长时间无响应', stage);
  }
});
const monitorTimer = setInterval(monitor.check, 2500);
// 预加载评估不能只靠 timeupdate：隐藏窗口里该事件可能数秒才来一次
// （Windows CI 冒烟曾因此一直不触发下一集解析）。周期评估兜底，
// 同时重读开关设置，跨窗口广播偶发丢失也能自愈。
const preloadTimer = setInterval(() => {
  if (!S.options || !S.canplayed || video.paused || video.seeking || dragging ||
      S.remuxPending || pendingAudioSwitch || S.skippedEnd ||
      !Number.isFinite(video.duration) || video.duration <= 0) return;
  const enabled = store.getSettings().preResolveNext;
  if (enabled !== S.options.preResolveNext) {
    S.options.preResolveNext = enabled;
    if (!enabled) { episodeResolver.cancelNext(); return; }
  }
  if (S.options.preResolveNext && !payload.live && S.siteKey !== '__lives__' &&
      !isAliPreview() && S.stallAt == null) {
    const skipOutro = segments.skipOutro && canSkip() ? segments.skipOutro : 0;
    if (!(skipOutro && video.duration - video.currentTime <= skipOutro))
      episodeResolver.prepareNext(currentLine(), S.epIndex, video, skipOutro);
  }
}, 2000);
video.addEventListener('progress', updateProgressUI);

// 慢定位提示：网盘原画 seek 需要新建上游会话，长距离跳转 3s+ 无响应时
// 给出安抚文案（只补提示；seekHintShown 标记确保只收自己打开的加载层，
// 不与 mountStream 的加载态互踩）
let seekHintTimer = 0, seekHintShown = false;
video.addEventListener('seeking', () => {
  episodeResolver.stopBuffering();
  clearTimeout(seekHintTimer);
  seekHintTimer = setTimeout(() => {
    if (!video.seeking || S.remuxPending) return;
    seekHintShown = true;
    showLoad(true, S.hlsMode ? '正在加载 ' + fmtTime(video.currentTime) + ' 附近的视频片段…'
      : S.panProxy ? '正在定位，网盘原画长距离跳转可能需要一些时间…' : '正在定位到 ' + fmtTime(video.currentTime) + '…');
    $('#btnSkipSeek').classList.toggle('hidden', video.currentTime < 5);
    if (!S.panProxy || S.hlsMode) return;
    seekHintTimer = setTimeout(() => {
      if (S.canplayed && video.seeking && !S.remuxActive) startRemux(Math.max(0, S.audioIdx));
    }, 7000);
  }, 3000);
});
video.addEventListener('seeked', () => {
  clearTimeout(seekHintTimer);
  if (seekHintShown) { seekHintShown = false; showLoad(false); }
  if (!dragging) updateProgressUI();
});

function saveProgress() {
  if (!S.progress || !S.siteKey || S.vodId === '' || !S.canplayed || video.seeking || S.remuxPending || pendingAudioSwitch) return;
  // 自动跳尾也算看完。切集与关窗会再次保存，不能把完成状态退回到片尾开始处。
  store.updateHistoryProgress(S.progress, S.skippedEnd ? video.duration : video.currentTime, video.duration);
}

let episodeTimer;
function onEpisodeEnd() {
  saveProgress();
  monitor.summary('ended');
  const settings = store.getSettings();
  const line = currentLine();
  const hasNext = line && S.epIndex < line.eps.length - 1;
  const hasNextLine = !hasNext && adjacentLine(S.lines, S.lineIndex, 1, payload) >= 0;
  const shouldNext = !isAliPreview() && settings.autoNext !== false && (hasNext || (settings.autoNextMode === 'cross' && hasNextLine));
  if (shouldNext && !settings.nextDelay) return nextEpisode(false);
  if (isAliPreview()) showCenterNote('试看结束，请在设置中心配置阿里云盘后重新打开', 6000);
  else if (settings.closeOnEnd && !shouldNext) return window.close();
  $('#endedOverlay').classList.remove('hidden');
  $('#btnNextEp').textContent = hasNext ? '下一集' : '下一线路';
  $('#btnNextEp').classList.toggle('hidden', !hasNext && !hasNextLine);
  clearInterval(episodeTimer);
  if (shouldNext) {
    let seconds = Number(settings.nextDelay);
    $('#cancelNext').classList.remove('hidden');
    $('#btnNextEp').textContent = '继续播放 · ' + seconds + 's';
    episodeTimer = setInterval(() => {
      if (--seconds <= 0) { clearInterval(episodeTimer); nextEpisode(false); }
      else $('#btnNextEp').textContent = '继续播放 · ' + seconds + 's';
    }, 1000);
  }
}
$('#cancelNext').onclick = () => {
  clearInterval(episodeTimer);
  $('#cancelNext').classList.add('hidden');
  $('#btnNextEp').textContent = '继续播放';
};
video.addEventListener('ended', () => {
  if (S.canplayed && !S.skippedEnd) onEpisodeEnd();
});
video.addEventListener('timeupdate', () => {
  if (!S.canplayed || video.paused || video.seeking || dragging || S.remuxPending || pendingAudioSwitch ||
      !Number.isFinite(video.duration) || video.duration <= 0 || S.skippedEnd) return;
  // 有些点播流在起播后才报告时长。只在首次就绪时跳片头，手动回拖仍可看片头。
  if (S.introPending) {
    S.introPending = false;
    if (canSkip() && video.currentTime < segments.skipIntro) {
      try { video.currentTime = segments.skipIntro; } catch {}
      return;
    }
  }
  const skipOutro = segments.skipOutro && canSkip() ? segments.skipOutro : 0;
  if (skipOutro && video.duration - video.currentTime <= skipOutro) {
    S.skippedEnd = true;
    video.pause();
    onEpisodeEnd();
    return;
  }
  if (S.options.preResolveNext && !payload.live && S.siteKey !== '__lives__' && !isAliPreview() && S.stallAt == null) {
    episodeResolver.prepareNext(currentLine(), S.epIndex, video, skipOutro);
  }
});
window.addEventListener('pagehide', () => {
  episodeResolver.cancelNext();
  flushVolume();
  saveProgress();
  if (S.progress) store.broadcast('history-updated', {});
  monitor.summary('close');
  clearInterval(monitorTimer);
  clearInterval(preloadTimer);
  clearInterval(episodeTimer);
  clearTimeout(S.watchdog);
  clearTimeout(S.slowHintTimer);
  clearTimeout(S.renewTimer);
  clearTimeout(seekHintTimer);
  keySeek.cancel();
  playbackListeners?.abort();
  prebuffer.stop();
  unmountStream();
  S.canplayed = false;
  S.gen++;
  trackProbe.reset();
  ExtAudio.stop();
});

// 音量
const volSlider = $('#volSlider');
let lastVolume = Number(store.getSettings().volume) || 0.9;
let pendingVolume = null, volumeTimer = 0;
function flushVolume() {
  clearTimeout(volumeTimer);
  if (!pendingVolume) return;
  const { volume, muted, at } = pendingVolume;
  if (store.saveSettings({ volume, muted })) {
    pendingVolume = null;
    store.broadcast('volume-saved', { at });
  }
}
// 后开的窗口可能先关窗补存。只取消旧的待写值，不改变本窗口正在播放的音量。
store.onBroadcast(({ type, data }) => {
  if (type === 'volume-saved' && pendingVolume && data.at > pendingVolume.at) {
    clearTimeout(volumeTimer);
    pendingVolume = null;
  }
});
function setVolume(v, save = true) {
  v = Math.min(1, Math.max(0, v));
  if (v > 0) lastVolume = v;
  if (save) {
    pendingVolume = { volume: lastVolume, muted: v === 0, at: performance.timeOrigin + performance.now() };
    clearTimeout(volumeTimer);
    volumeTimer = setTimeout(flushVolume, 500);
  }
  video.volume = v;
  video.muted = v === 0;
  volSlider.value = Math.round(v * 100);
  $('#btnMute').innerHTML = v === 0 ? I.volumeMute : v < 0.5 ? I.volumeLow : I.volume;
}
volSlider.addEventListener('input', () => setVolume(volSlider.value / 100));
$('#btnMute').addEventListener('click', () => setVolume(video.muted || video.volume === 0 ? lastVolume : 0));
$('#btnMute').addEventListener('wheel', (e) => {
  e.preventDefault();
  setVolume(video.volume + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });

// 倍速
function applyRate(r) {
  if (r) { S.rate = r; store.writeJSON('tvbox_player_rate', r); }
  video.defaultPlaybackRate = S.rate;
  video.playbackRate = S.rate;
  $('#btnSpeed').textContent = S.rate === 1 ? '1.0x' : S.rate + 'x';
}
$('#btnSpeed').addEventListener('click', () => toggleMenu('#speedMenu', renderSpeedMenu));
$('#btnSkip').addEventListener('click', () => toggleMenu('#skipMenu', renderSkipMenu));
// ===================== 解码方式（自动/硬解/软解，切换需重启应用） =====================
let decodeInfo = { decodeMode: 'auto', hwAccelOff: false };
async function refreshDecodeBtn() {
  try {
    const info = await window.tvboxNative?.getAppInfo?.();
    if (info) decodeInfo = info;
  } catch (e) {}
  $('#btnDecode').textContent = decodeInfo.hwAccelOff ? '软解' : '硬解';
}
function renderDecodeMenu() {
  const menu = $('#decodeMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '解码方式'));
  menu.append(el('div', { class: 'cm-note' },
    `当前实际：${decodeInfo.hwAccelOff ? '软件解码（CPU）' : '硬件解码（GPU）'}。切换后应用自动重启，播放进度已保存。`));
  const opts = [
    ['auto', '自动（推荐）', '硬解优先，GPU 崩溃自动切软解'],
    ['hw', '硬件解码', 'GPU 解码，省 CPU、支持高码率 4K'],
    ['sw', '软件解码', 'CPU 解码，最稳，Server/老驱动推荐']
  ];
  for (const [mode, label, desc] of opts) {
    menu.append(el('div', {
      class: `cm-item ${decodeInfo.decodeMode === mode ? 'active' : ''}`,
      onclick: async () => {
        closeMenus();
        if (decodeInfo.decodeMode === mode) return;
        saveProgress();
        showOsd('正在切换解码方式并重启…');
        await window.tvboxNative?.setDecodeMode?.(mode);
      }
    }, el('span', { class: 'grow' }, label),
       el('span', { class: 'muted', style: { fontSize: '11px' } }, desc)));
  }
}
$('#btnDecode').addEventListener('click', () => toggleMenu('#decodeMenu', renderDecodeMenu));
refreshDecodeBtn();
S.rate = Number(store.readJSON('tvbox_player_rate', 1));
if (!SPEEDS.includes(S.rate)) S.rate = 1;
$('#btnSpeed').addEventListener('dblclick', () => applyRate(1));

// 菜单按钮
$('#btnSub').addEventListener('click', () => toggleMenu('#subMenu', renderSubMenu));
$('#btnAudio').addEventListener('click', () => toggleMenu('#audioMenu', renderAudioMenu));

// 画中画
$('#btnPip').addEventListener('click', async () => {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  } catch (e) { toast('画中画不可用：' + (e.message || e), 'err'); }
});

// 截图
$('#btnShot').addEventListener('click', takeScreenshot);
function takeScreenshot() {
  if (!video.videoWidth) { toast('视频尚未就绪', 'err'); return; }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(S.mpv?.canvas || video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (!blob) { toast('截图失败', 'err'); return; }
      const a = document.createElement('a');
      const ep = currentEp();
      const t = fmtTime(video.currentTime).replace(/:/g, '-');
      a.href = URL.createObjectURL(blob);
      a.download = `${(S.vod.vod_name || '截图').replace(/[\\/:*?"<>|]/g, '')}_${ep ? ep.name.replace(/[\\/:*?"<>|]/g, '') : ''}_${t}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      showOsd('📸 截图已保存');
    }, 'image/png');
  } catch (e) {
    toast('截图失败：' + (e.message || e), 'err');
  }
}

// 旋转
$('#btnRotate').addEventListener('click', rotate);
function setRotation(deg, announce = true) {
  S.rot = ((Number(deg) || 0) % 360 + 360) % 360;
  video.classList.remove('rot90', 'rot180', 'rot270');
  if (S.rot === 90) {
    video.classList.add('rot90');
    video.style.setProperty('--rot-scale', String(stage.clientHeight / Math.max(1, stage.clientWidth)));
  } else if (S.rot === 180) {
    video.classList.add('rot180');
  } else if (S.rot === 270) {
    video.classList.add('rot270');
    video.style.setProperty('--rot-scale', String(stage.clientHeight / Math.max(1, stage.clientWidth)));
  }
  if (announce) showOsd(`画面旋转 ${S.rot}°`);
  S.mpv?.resize();
  subtitles.syncRotation();
}
function rotate() {
  setRotation(S.rot + 90);
}

// 全屏
$('#btnFs').addEventListener('click', toggleFullscreen);
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});   // 全屏整个页面，顶部条才能浮层显示
}
function toggleWebFs() {
  document.documentElement.classList.toggle('is-webfs');
  pokeUI();
  showOsd(document.documentElement.classList.contains('is-webfs') ? '网页全屏' : '退出网页全屏');
}
document.addEventListener('fullscreenchange', () => {
  $('#btnFs').classList.toggle('active', !!document.fullscreenElement);
  pokeUI();   // 进/出全屏先显示控制条与顶部条，静止后自动隐藏
});

// 单击 / 双击：控制条已隐藏时单击先唤出控制条与顶部条，不暂停；已显示时单击暂停/播放
function isStageClick(e) {
  // MPV 会同步替换按钮内的 SVG（播放/暂停、静音图标）。事件冒泡到舞台时原图标已脱离按钮，
  // e.target.closest 查不到 #ctrls，会误判为舞台点击再切换一次（点了没反应）。按点击时的路径判断。
  return !e.composedPath().some(node => node.matches?.('#ctrls, .ctx-menu, #playInfo, .center-box, #centerNote'));
}
stage.addEventListener('click', (e) => {
  if (!isStageClick(e)) return;
  if ($('#ctrls').classList.contains('away')) { pokeUI(); return; }
  togglePlay();
});
stage.addEventListener('dblclick', (e) => {
  if (!isStageClick(e)) return;
  toggleFullscreen();
});

// 控制条自动隐藏
let hideTimer = 0;
function pokeUI() {
  $('#ctrls').classList.remove('away');
  document.body.classList.add('ui-visible');   // 网页全屏/全屏时顶部条随之显示
  window.tvboxNative?.setTitleBarOverlayVisible?.(true);
  stage.classList.remove('hide-cursor');
  clearTimeout(hideTimer);
  if (!playerUiHideMs) return;   // 0 = 永不自动隐藏
  hideTimer = setTimeout(() => {
    if (dragging || $$('.ctx-menu:not(.hidden)').length > 0) return;
    document.body.classList.remove('ui-visible');   // 顶部条静止后必隐藏（含暂停时）
    if (document.documentElement.classList.contains('is-webfs') || document.fullscreenElement) {
      window.tvboxNative?.setTitleBarOverlayVisible?.(false);   // 右上角窗口按钮一并隐藏
    }
    if (!video.paused) {
      $('#ctrls').classList.add('away');
      stage.classList.add('hide-cursor');
    }
  }, playerUiHideMs);
}
document.addEventListener('mousemove', pokeUI);   // 顶部条/选集面板上移动也算活动
stage.addEventListener('mousedown', pokeUI);
applyPlayerUi();

initViewMenu({
  stage, frame: mediaFrame,
  load: () => store.getPlayerView(),
  save: value => store.savePlayerView(value),
  toggleMenu, closeMenus, showOsd,
  onChange() {
    S.mpv?.resize();
    subtitles.syncRotation();
  },
  onRotate: rotate,
  onReset: () => setRotation(0, false)
});
const attachQuality = initQualityMenu({ toggleMenu, closeMenus, showOsd, onNativeChange() {
  $('#btnAudio').classList.toggle('hidden', S.audioTracks.length < 2);
  renderAudioMenu();
  renderSubMenu();
} });

// ===================== 快捷键 =====================
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (/input|textarea/i.test(tag || '')) return;
  if (e.key === ' ' && document.activeElement?.closest('.ctx-menu, .side button:focus-visible')) return;
  // 带 Ctrl/Alt/Meta 的组合键不抢：Ctrl+C 复制、Ctrl+S 保存等系统习惯
  // 操作不再误触单键快捷键（此前 Ctrl+C 会调出字幕菜单，实测反馈）
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  pokeUI();
  switch (e.key) {
    case ' ': case 'k': case 'K':
      e.preventDefault();
      if (!$('#startOverlay').classList.contains('hidden')) video.play().catch(() => {});
      else if (!$('#endedOverlay').classList.contains('hidden')) $('#btnReplay').click();
      else togglePlay();
      break;
    case 'ArrowLeft': case 'ArrowRight': {
      const step = (Number(S.options?.seekStep) || 5) * (e.key === 'ArrowLeft' ? -1 : 1);
      e.preventDefault();
      if (S.canplayed) keySeek.step(step);
      break;
    }
    case 'q': case 'Q': toggleStats(); break;
    case 'ArrowUp': e.preventDefault(); setVolume(video.volume + 0.1); showOsd(`音量 ${Math.round(video.volume * 100)}%`); break;
    case 'ArrowDown': e.preventDefault(); setVolume(video.volume - 0.1); showOsd(`音量 ${Math.round(video.volume * 100)}%`); break;
    case 'n': case 'N': nextEpisode(true); break;
    case 'p': case 'P': prevEpisode(); break;
    case 'f': case 'F': toggleFullscreen(); break;
    case 'a': case 'A': if (S.audioTracks.length >= 2) cycleAudioTrack(); break;
    case 'c': case 'C': $('#btnSub').click(); break;
    case 'm': case 'M': setVolume(video.muted || video.volume === 0 ? lastVolume : 0); break;
    case 's': case 'S': takeScreenshot(); break;
    case 'r': case 'R': rotate(); break;
    case 'v': case 'V': $('#btnView').click(); break;
    case 'b': case 'B': toggleMiniProgress(); break;
    case 'w': case 'W': toggleWebFs(); break;
    case 'i': case 'I': $('#btnPip').click(); break;
    case 'd': case 'D': downloadCurrent(); break;
    case 'e': case 'E': $('#sidePanel').classList.toggle('away'); break;
    case 'Escape':
      if ($$('.ctx-menu:not(.hidden)').length) closeMenus();
      else if (document.documentElement.classList.contains('is-webfs')) toggleWebFs();
      break;
  }
});

function downloadCurrent() {
  const raw = currentRawUrl();
  const ep = currentEp();
  if (!raw) return;
  if (/\.m3u8/i.test(raw)) { toast('HLS 直播流不支持下载', 'err'); return; }
  const m = raw.match(/\.(mp4|mkv|ts|flv|webm|mov|m4v)(\?|$)/i);
  if (!m) { toast('仅支持直链视频下载（mp4/mkv 等）', 'err'); return; }
  const a = document.createElement('a');
  a.href = S.curProxyBase;
  a.download = `${ep ? ep.name.replace(/[\\/:*?"<>|#]/g, '') : 'video'}.${m[1].toLowerCase()}`;
  if (window.tvboxNative?.downloads) {
    window.tvboxNative.downloads('add', { url: a.href, name: a.download }).then(() => toast('已加入下载队列，可在设置的下载管理中查看', 'ok')).catch(e => toast(e.message, 'err'));
  } else a.click();
}

// ===================== 启动 =====================
const prebuffer = createPrebuffer({ video, S, instanceId, getHls: () => engine.hls, updateProgressUI });
const subtitles = createSubtitles({
  video, stage, S, work, currentLine, currentEp, currentRawUrl,
  rememberTrack, showOsd, logDiag
});
const { renderSubMenu, restoreRememberedSub, armSubtitleTap, subMemory, extractEmbeddedSubtitle, shiftCues } = subtitles;
const trackProbe = createTrackProbe({ state: S, currentUrl: currentRawUrl, request: safeFetchJson, apply: applyMediaTracks, notify: toast });
const renderSidePanel = initPlaylist({ S, work, currentLine, currentEp, selectEp, switchLine });
const ExtAudio = createExternalAudio({ video, S, currentRawUrl, log: logDiag });

// 切换到单路原画时，从当前播放位置和所选音轨启动，不改变用户的线路。
const remux = createRemuxPlayer(video, {
  starting(position) {
    S.remuxActive = S.remuxPending = true;
    S.remuxAt = performance.now();
    S.pausedAt = 0;
    clearTimeout(seekHintTimer);
    seekHintShown = false;
    ExtAudio.stop();
    prebuffer.stop();
    cancelAudioSwitch();
    showLoad(true, '正在定位原画并转换音频…');
    $('#startOverlay').classList.add('hidden');
    $('#btnSkipSeek').classList.toggle('hidden', position < 5);
    logDiag({ event: 'remux_start', track: S.audioIdx, playSec: position });
  },
  ready(position, paused) {
    S.remuxPending = false;
    showLoad(false);
    monitor.ready();
    applyRate();
    logDiag({ event: 'remux_ready', track: S.audioIdx, playSec: position, waitMs: performance.now() - S.remuxAt });
    const started = S.remuxAt;
    video.requestVideoFrameCallback?.((_now, frame) => {
      if (!S.remuxActive || S.remuxAt !== started) return;
      logDiag({ event: 'remux_frame', playSec: frame.mediaTime, waitMs: performance.now() - started });
    });
    if (!paused) video.play().catch(() => {
      if (S.remuxActive && !S.remuxPending) $('#startOverlay').classList.remove('hidden');
    });
  },
  fallback(position, paused, reason) {
    // 同一次用户选择只试一轮，解码组件失效时保留原画和 PCM 兜底。
    S.remuxDisabled = true;
    logDiag({ event: 'remux_fallback', reason, playSec: position });
    doSelect(position, { paused, recovery:S.engineRecovery });
  }
});

function startRemux(index) {
  if (S.mpv || S.remuxPending || S.remuxDisabled || S.hlsMode || !S.panProxy || S.mediaContainer !== 'mkv' ||
      !S.audioTracks[index] || Number(S.trackPrefs.audioOffset)) return false;
  const format = remuxFormat(S.videoCodec);
  if (!format || !Number.isFinite(video.duration) || video.duration <= 0) return false;
  const position = pendingAudioSwitch?.pos ?? remux.position;
  const paused = pendingAudioSwitch?.wasPaused ?? video.paused;
  S.audioIdx = index;
  remux.open({ raw: currentRawUrl(), headers: S.curHeader, track: index, duration: video.duration, format }, position, paused);
  return true;
}

// 长暂停后优先使用现有缓存；没有缓冲、直链已过期或恢复后发生停顿时才重新解析。
function renewLink() {
  if (!S.canplayed || S.remuxPending) return;
  const position = pendingAudioSwitch?.pos ?? video.currentTime;
  S.renewOnWait = false;
  logDiag({ event: 'resume_refresh', playSec: position });
  saveProgress();
  S.autoRetryUsed = false;
  doSelect(position, { refresh: true, recovery:S.engineRecovery, resumeCurrent: true });
}
video.addEventListener('pause', () => {
  if (!video.ended && !S.skippedEnd) episodeResolver.stopBuffering();
  if (S.canplayed && !S.remuxPending && !pendingAudioSwitch && !video.ended) S.pausedAt = Date.now();
});
video.addEventListener('play', () => {
  const since = S.pausedAt;
  S.pausedAt = 0;
  if (!since || !S.canplayed || S.remuxPending || pendingAudioSwitch || !Number.isFinite(video.duration)) return;
  const pauseMs = Date.now() - since;
  if (S.options.preResolveNext && !payload.live && S.siteKey !== '__lives__' && !isAliPreview()) {
    episodeResolver.resumeAfterPause(pauseMs);
  }
  const expired = S.linkDeadline < S.linkCreated + 30 * 60e3 && Date.now() >= S.linkDeadline;
  if (pauseMs < 10 * 60e3 && !expired) return;
  S.renewOnWait = true;
  if (prebuffer.bufferedEnd() - video.currentTime < 2 || Date.now() >= S.linkDeadline) return renewLink();
  clearTimeout(S.renewTimer);
  S.renewTimer = setTimeout(() => { S.renewOnWait = false; }, 60000);
});
video.addEventListener('waiting', () => {
  episodeResolver.stopBuffering();
  if (!S.renewOnWait || video.seeking || video.paused) return;
  const generation = S.gen;
  setTimeout(() => {
    if (generation === S.gen && S.renewOnWait && !video.paused && !video.seeking && video.readyState < 3) renewLink();
  }, 2500);
});
$('#btnSkipSeek').addEventListener('click', e => {
  e.stopPropagation();
  if (!S.canplayed) return;
  S.autoRetryUsed = false;
  doSelect(0, { fromStart: true });
});

async function bootstrap() { window.__bootDone = true;
  initAppearanceSync();
  updateTitle();
  if (payload.mode === 'detail') renderSidePanel({ pending: true });
  if (payload.initUrl) safeFetchJson(payload.initUrl, {}, 15000).catch(() => {});
  applyRate();
  setVolume(store.getSettings().muted ? 0 : lastVolume, false);

  if (payload.mode === 'detail') {
    const detailStarted = performance.now();
    warmPanLogin(payload);
    setLoadText('正在准备播放…');
    let data = null;
    try {
      // CMS 的两个首播请求分别给网关预留 2 秒通信时间。临时网络故障只重试一次。
      const fetchDetail = attempt => safeFetchJson(payload.detailUrl, {
        id: payload.vodId, ...(payload.isCms && { vod_name: payload.vod?.vod_name, openAttempt:attempt+1 })
      }, payload.isCms ? (attempt === 0 ? 8500 : 14000) : 60000);
      let transientErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          setLoadText('站点响应较慢，自动重试中…');
          await new Promise(r => setTimeout(r, payload.isCms ? 350 : 2500));
        }
        try {
          data = await fetchDetail(attempt);
          if (showDetailLogin(data)) return;
          const retryable = detailFailureNotice(data);
          if (retryable) { transientErr = retryable; continue; }
          transientErr = null;
          break;
        } catch (e1) {
          if (showDetailLogin(e1)) return;
          transientErr = detailFailureNotice({ message: String(e1.message || e1) });
          if (!transientErr) throw e1;
        }
      }
      // 引擎明确错误必须如实透出：原实现把 {error:"九七未返回分享链接…"}
      // 吞成通用「未获取到影片详情」，掩盖了真实原因（实测反馈）
      const showShareCopy = (shareUrl) => {
        if (!/^https?:\/\//i.test(shareUrl || '')) return;
        const copy = $('#btnShareCopy');
        copy.classList.remove('hidden');
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(shareUrl); toast('分享链接已复制', 'ok'); }
          catch { toast('复制分享链接失败', 'err'); }
        };
      };
      if (data?.error || transientErr) {
        showShareCopy(data?.shareUrl || (S.siteKey === 'push' ? payload.vodId : ''));
        if (transientErr && S.siteKey === 'push') {
          throw new Error(/超时|timeout|abort|ETIMEDOUT/i.test(transientErr)
            ? '网盘分享解析超时，请稍后重试' : '网盘分享解析时网络连接中断，请稍后重试');
        }
        throw new Error(transientErr || String(data.error));
      }
      const vod = (data.list || [])[0];
      if (!vod) throw new Error((data && data.msg) || '未获取到影片详情');
      applyDetail(vod);
      S.lines = parseLines(vod);
      if (!S.lines.length) {
        // 站点页面偶发限流/反爬变体会产出 metadata-only 详情（实测同一部
        // 片半小时内忽有忽无，重放即恢复）——等 2.5s 重拉一次再定论
        // （引擎侧已不缓存无选集的详情，此处重试必走真实上游）
        await new Promise(r => setTimeout(r, 2500));
        const data2 = await safeFetchJson(freshSpiderUrl(payload.detailUrl), { id: payload.vodId }, 60000);
        if (showDetailLogin(data2)) return;
        const vod2 = data2 && Array.isArray(data2.list) && data2.list[0];
        const retry2 = detailFailureNotice(data2);
        if (retry2) throw new Error(retry2);
        if (data2 && data2.error) throw new Error(String(data2.error));
        if (vod2) {
          applyDetail(vod2);
          S.lines = parseLines(vod2);
        }
      }
      if (!S.lines.length) {
        logDiag({ event: 'detail_fail', reason: 'no_media' });
        // 站点已说明原因（人机验证/分享解析失败等）时如实透出，并提供复制分享链接
        showShareCopy(S.vod.shareUrl);
        return fatal(S.vod.error || '已获取影片信息，但站点没有返回可播放的选集。请稍后重试或更换站点。');
      }
      // 线路优选：已登录网盘的线路排前（哪个网盘的资源用哪个网盘的 cookie），
      // 未知/免登录线路居中，未登录网盘线路殿后；同组内保持站点原始顺序
      S.detailMs = Math.round(performance.now() - detailStarted);
      const sortStarted = performance.now();
      S.lines = await preferLinesByLogin(S.lines);
      S.loginWaitMs = Math.round(performance.now() - sortStarted);
      let resume = payload.resume;
      if (!resume) {
        const h = store.findHistory(work);
        if (h && h.currentTime > 5 && (!h.duration || h.currentTime < h.duration - 60)) resume = h;
      }
      const target = resolveEpisode(S.lines, resume);
      if (resume && !target) {
        toast('线路或剧集已变更，请在选集面板重新选择。旧进度已保留。', 'warn', 5500);
        showLoad(false);
        $('#sidePanel').classList.remove('away');
        renderSidePanel();
        return;
      }
      const { li, ei, seek } = target || { li: initialCmsLine(S.lines, payload), ei: 0, seek: 0 };
      selectEp(li, ei, seek > 5 ? seek : 0, false);
      if (seek > 5) S.resumeNote = '已从上次位置继续（' + fmtTime(seek) + '）';
    } catch (e) {
      if (showDetailLogin(e)) return;
      logDiag({ event: 'detail_fail', reason: playbackFailure('detail', e.message) });
      fatal(`选集获取失败：${e.message || e}`);
    }
  } else {
    if (!S.lines.length) {
      // 只有 ep 无 lines → 拉详情
      const ok = await refreshLinesFromDetail();
      if (ok === null) return;
      if (!ok) return fatal('缺少选集数据');
    }
    selectEp(S.lineIndex, S.epIndex, S.startSeek || 0, false);
  }


}

const toggleStats = infoPanel(video, S, () => ({
  nextBytes: episodeResolver.nextBytes, preloadStatus: episodeResolver.status,
  line: currentLine()?.name, buffered: prebuffer.bufferedEnd(), local: ExtAudio.on, scheduled: !!ExtAudio.nextStart, sub: S.subName,
  codec: engine.hls?.levels?.[engine.hls.currentLevel]?.videoCodec || S.videoCodec?.replace(/^V_MPEG[4H]\/ISO\//, ''),
  hls: (() => {
    const hls = engine.hls, diag = engine.diagnostics;
    if (!hls || !diag) return null;
    const index = hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
    const level = index >= 0 ? hls.levels?.[index] : null;
    const bitrate = level?.bitrate || level?.averageBitrate || 0;
    const label = level ? (level.height ? level.height + 'p' : bitrate ? Number((bitrate / 1e6).toFixed(2)) + ' Mbps' : '') : '';
    return {
      auto: hls.autoLevelEnabled !== false, level: label,
      bandwidth: diag.bandwidth || hls.bandwidthEstimate || 0,
      networkRetries: diag.networkRetries, mediaRecoveries: diag.mediaRecoveries
    };
  })()
}), (key, value) => {
  rememberTrack({ [key]: value });
  if (S.mpv) return S.mpv.send(key==='audioOffset'?'audio-delay':'sub-delay',Number(value));
  if (key === 'audioOffset' && ExtAudio.on) ExtAudio.resync();
  if (key === 'subOffset') for (const track of video.textTracks) if (track.mode !== 'disabled') shiftCues(track);
});
$('#playInfo').addEventListener('click', e => e.stopPropagation());
stage.addEventListener('wheel', e => {
  if (e.target.closest('.ctx-menu,#playInfo,#btnMute,.controls') || e.ctrlKey) return;
  e.preventDefault(); setVolume(video.volume + (e.deltaY < 0 ? 0.05 : -0.05));
  showOsd('音量 ' + Math.round(video.volume * 100) + '%');
}, { passive: false });
if (payloadValid) bootstrap();
