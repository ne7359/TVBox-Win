/**
 * TVBox Win — Electron 主进程入口
 * 职责：应用生命周期 / 主窗口·播放器窗口·设置窗口 / 托盘 / 单实例
 * 服务端（内嵌网关 + 后端引擎）由 ./server 与 ./backend-bridge 承担
 */
const { app, BrowserWindow, Tray, Menu, shell, ipcMain, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const appProtocol = require('./protocol');
appProtocol.register(require('electron').protocol);
const BASE_URL = () => appProtocol.ORIGIN;
// The desktop never inherits the loopback addresses used by integration tests.
const legacyPort = Number(process.env.TVBOX_WIN_PORT);
delete process.env.TVBOX_WIN_BACKEND_PORT;
delete process.env.TVBOX_WIN_PORT;
const updater = require('./updater');
const { handleInstallerClose } = require('./installer-close');
const { playbackLog, playbackLogLevel, logPreview } = require('./diagnostics');
const logger = require('./logger');

const APP_NAME = 'QTM影视';

// 开发实例与打包实例隔离：app.getName() 在 dev 态同样返回 productName，
// 若不隔离，打包版驻留托盘时会持有单实例锁导致开发实例静默退出
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'tvbox-win-dev'));
}

const legacyUserData = app.getPath('userData');
let mainWindow = null;
let tray = null;
let quitting = false;
// 首次启动迁移旧配置时就可能写日志，此时用户设置尚未加载。
let logReady = false;
const pendingLogs = [];

// ---------- 数据目录（全部收敛到 exe 同目录 data/；dev = 项目根） ----------
// 打包后目标：exe 目录之外不落任何数据 ——
//   data/wexfnwconfig.json  后端配置（源站点启停/网盘 Cookie 等）
//   data/logs | resp_cache | vod_cache | data/   日志与缓存
//   data/profile/           Chromium userData（localStorage 源列表/收藏/历史、缓存、Cookie）
let _dataRootCache = null;
function exeBaseDir() {
  // 便携版 exe 解压运行：PORTABLE_EXECUTABLE_DIR 才是用户可见的 exe 所在目录
  return process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
}

function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-probe-${Date.now()}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (e) { return false; }
}

/** 旧版 userData（%APPDATA%）里的 localStorage/Cookie 等搬到 exe 目录 profile */
function migrateOldProfile(newDataRoot) {
  const NAMES = ['Local Storage', 'Session Storage', 'IndexedDB', 'Network'];
  try {
    const oldUD = app.getPath('userData');   // 重定向前 = %APPDATA%\TVBox Win
    if (!fs.existsSync(oldUD)) return;
    const newProfile = path.join(newDataRoot, 'profile');
    if (fs.existsSync(path.join(newProfile, 'Local Storage'))) return;   // 已迁移过
    for (const name of NAMES) {
      const src = path.join(oldUD, name);
      if (!fs.existsSync(src)) continue;
      try { fs.cpSync(src, path.join(newProfile, name), { recursive: true, force: false }); } catch (e) {}
    }
    logLine(`[Migrate] userData(localStorage 等) -> ${newProfile}`);
  } catch (e) { logLine('[Migrate] profile failed: ' + e.message, 'warn'); }
}

// 打包版：把 userData 重定向进 exe 目录（必须在 ready 前设置）。
// exe 目录不可写时保持默认 %APPDATA%（保底可用优先）。
if (app.isPackaged && process.platform === 'win32') {
  const portableData = path.join(exeBaseDir(), 'data');
  if (dirWritable(portableData)) {
    migrateOldProfile(portableData);
    app.setPath('userData', path.join(portableData, 'profile'));
  }
}

function dataRoot() {
  if (!app.isPackaged) return path.join(__dirname, '..');
  if (_dataRootCache) return _dataRootCache;
  // macOS：.app 包内不可写数据（签名/只读），统一用 userData
  const preferred = process.platform === 'darwin'
    ? path.join(app.getPath('userData'), 'appdata')
    : path.join(exeBaseDir(), 'data');
  if (dirWritable(preferred)) {
    _dataRootCache = preferred;
  } else {
    // exe 在 Program Files 等无写权限位置 → 回退 userData（保持可用优先）
    _dataRootCache = path.join(app.getPath('userData'), 'appdata');
    logLine(`[DataDir] ${preferred} 不可写，回退 ${_dataRootCache}`, 'warn');
  }
  try { fs.mkdirSync(_dataRootCache, { recursive: true }); } catch (e) {}
  migrateLegacyData(_dataRootCache);
  return _dataRootCache;
}

/** 旧版数据在 userData/appdata，升级后自动搬迁核心数据（跳过可再生缓存） */
function migrateLegacyData(newRoot) {
  try {
    const oldRoot = path.join(legacyUserData, 'appdata');
    if (!fs.existsSync(oldRoot) || oldRoot === newRoot) return;
    if (fs.existsSync(path.join(newRoot, '.legacy-migrated'))) return;
    for (const name of ['wexfnwconfig.json', 'appFlags.json']) {
      const src = path.join(oldRoot, name);
      if (fs.existsSync(src) && !fs.existsSync(path.join(newRoot, name))) {
        fs.copyFileSync(src, path.join(newRoot, name));
        logLine(`[Migrate] ${name} -> ${newRoot}`);
      }
    }
    const oldData = path.join(oldRoot, 'data');
    if (fs.existsSync(oldData)) {
      const dst = path.join(newRoot, 'data');
      fs.mkdirSync(dst, { recursive: true });
      for (const f of fs.readdirSync(oldData)) {
        const target = path.join(dst, f);
        if (!fs.existsSync(target)) {
          const file = path.join(oldData, f);
          if (fs.statSync(file).isFile()) fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
        }
      }
    }
    fs.writeFileSync(path.join(newRoot, '.legacy-migrated'), '1');
  } catch (e) { logLine('[Migrate] failed: ' + e.message, 'warn'); }
}

// ---------- 文件日志（打包后无控制台，日志落盘便于诊断） ----------
function logLine(msg, level = 'info', root = null) {
  if (!logReady && !root) {
    if (pendingLogs.length < 50) pendingLogs.push([msg, level]);
    return false;
  }
  try { return logger.writeMain(level, msg, { root: root || dataRoot() }); }
  catch (e) { return false; }
}
const origLog = console.log, origWarn = console.warn, origErr = console.error;
const origDebug = console.debug || origLog;
const fmtArg = (x) => {
  if (typeof x === 'string') return x;
  try { return JSON.stringify(x); } catch (e) { return '[unserializable]'; }
};
const emitConsole = (level, sink, args) => {
  const s = args.map(fmtArg).join(' ');
  sink(s);
  logLine(s, level);
};
console.debug = (...a) => emitConsole('debug', origDebug, a);
console.log = (...a) => emitConsole('info', origLog, a);
console.warn = (...a) => emitConsole('warn', origWarn, a);
console.error = (...a) => emitConsole('error', origErr, a);

function applyLogSettings(settings) {
  logger.configure(settings && typeof settings === 'object' ? settings : {});
  logReady = true;
  for (const [message, level] of pendingLogs.splice(0)) {
    logger.writeMain(level, message, { root: dataRoot() });
  }
}
// ---------- GPU 选择：排除虚拟显卡，强制 Chromium 使用真实硬件（否则无视频硬解，HEVC/4K 不可播） ----------
const GPU_CACHE_TTL = 30 * 86400e3;   // 显卡很少变：结果缓存 30 天，冷启动免跑 PowerShell（慢机省 1-6s）
function pickRealGpu() {
  if (process.platform !== 'win32') return null;   // macOS 直接用系统 GPU，不做虚拟显卡探测
  if (process.env.TVBOX_GPU_VENDOR && process.env.TVBOX_GPU_DEVICE) {
    return { vendor: process.env.TVBOX_GPU_VENDOR, device: process.env.TVBOX_GPU_DEVICE };
  }
  // 命中缓存（未过期）直接用
  try {
    const cached = readFlags().gpu;
    if (cached && cached.vendor && cached.device && Date.now() - (cached.at || 0) < GPU_CACHE_TTL) {
      console.log(`[GPU] 使用缓存显卡 ${cached.vendor}:${cached.device}（${Math.round((Date.now() - cached.at) / 86400e3)} 天前探测）`);
      return { vendor: cached.vendor, device: cached.device };
    }
  } catch (e) {}
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPClass -eq "Display" } | ForEach-Object { $_.PNPDeviceID }'
    ], { timeout: 6000, encoding: 'utf8', windowsHide: true });
    const ids = String(out).split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('PCI\\VEN_'));
    for (const id of ids) {
      const m = id.match(/VEN_([0-9A-Fa-f]{4})&DEV_([0-9A-Fa-f]{4})/i);
      if (m) {
        const found = { vendor: '0x' + m[1].toUpperCase(), device: '0x' + m[2].toUpperCase() };
        try { writeFlags({ gpu: { ...found, at: Date.now() } }); } catch (e) {}
        return found;
      }
    }
  } catch (e) { /* 探测失败则不干预 */ }
  return null;
}
const realGpu = pickRealGpu();
if (realGpu) {
  app.commandLine.appendSwitch('gpu-vendor-id', realGpu.vendor);
  app.commandLine.appendSwitch('gpu-device-id', realGpu.device);
  console.log(`[GPU] 使用真实显卡 ${realGpu.vendor}:${realGpu.device}（虚拟显卡已排除，视频硬解可用）`);
}

// ---------- 首运初始化：随包资源落到可写数据目录 ----------
function firstRunSetup() {
  if (!app.isPackaged) return;
  try {
    const bundledData = path.join(app.getAppPath(), 'data');
    const dst = path.join(dataRoot(), 'data');
    fs.mkdirSync(dst, { recursive: true });
    if (fs.existsSync(bundledData)) {
      for (const f of fs.readdirSync(bundledData)) {
        const target = path.join(dst, f);
        if (!fs.existsSync(target)) {
          try { fs.copyFileSync(path.join(bundledData, f), target); logLine(`[Init] 预置 ${f} -> 数据目录`); } catch (e) {}
        }
      }
    }
  } catch (e) {}
}

// ---------- 单实例 ----------
const stopDev = !app.isPackaged && process.argv.includes('--tvbox-quit');
const gotLock = app.requestSingleInstanceLock({stopDev});
if (!gotLock || stopDev) {
  app.quit();
} else {
  app.on('second-instance', (_e,_args,_cwd,extra) => {
    if (!app.isPackaged && extra?.stopDev) { quitting=true; app.quit(); return; }
    showMainWindow('second-instance');
  });
}

// ---------- 任务栏/通知身份（缺省时 Windows 通知可能显示为 electron.exe） ----------
app.setAppUserModelId('com.tvbox.win');

// ---------- 权限收敛：渲染层只放行媒体（画中画/音视频），其余一律拒绝 ----------
const { session } = require('electron');
try {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'audio', 'video', 'clipboard-read'].includes(permission));
  });
} catch (e) {}

// ---------- WCO 标题栏明暗跟随外观主题（浅色主题下深色标题栏会割裂） ----------
const TITLEBAR_THEMES = {
  cinema: { color: '#141519', symbolColor: '#faf9f8' },
  journal: { color: '#f4f3eb', symbolColor: '#1b352c' },
  ocean: { color: '#0f1826', symbolColor: '#dceaff' },
  black: { color: '#0a0a0a', symbolColor: '#fafafa' },
  light: { color: '#fafafb', symbolColor: '#1d1d1f' }
};
appProtocol.handleApp(ipcMain,'app:titlebar-overlay-visible', (e, visible) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  try {
    win.setTitleBarOverlay(visible
      ? { ...overlayTheme }
      : { color: '#00000000', symbolColor: '#00000000', height: overlayTheme.height });
  } catch (err) {}
});
appProtocol.handleApp(ipcMain,'app:set-titlebar-theme', (_e, mode) => {
  const t = Object.hasOwn(TITLEBAR_THEMES, mode) ? TITLEBAR_THEMES[mode] : TITLEBAR_THEMES.cinema;
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.setTitleBarOverlay({ ...t, height: overlayTheme.height }); } catch (err) {}
  }
});

// ---------- 崩溃兜底：渲染进程崩溃自动重载（限 3 次防死循环），未捕获异常落盘不闪退 ----------
const rendererReloads = new WeakMap();
app.on('render-process-gone', (_e, wc, details) => {
  logLine(`[Crash] renderer gone: ${details.reason} exitCode=${details.exitCode}`, 'warn');
  try {
    const win = BrowserWindow.fromWebContents(wc);
    if (!win || win.isDestroyed()) return;
    const n = (rendererReloads.get(win) || 0) + 1;
    rendererReloads.set(win, n);
    if (n <= 3) {
      logLine(`[Crash] 重载窗口（第 ${n} 次）`, 'warn');
      wc.reload();
    } else {
      dialog.showErrorBox('QTM影视', '界面进程反复崩溃，已停止自动恢复。\n请重启应用；若持续出现请查看日志目录中的 main.log。');
    }
  } catch (err) {}
});
app.on('child-process-gone', (_e, details) => {
  logLine(`[Crash] child-process gone: ${details.type} reason=${details.reason}`, 'warn');
  if (details.type === 'GPU' && details.reason === 'crashed' && decodeMode === 'auto') {
    writeFlags({ decodeMode: 'sw', disableHwAccel: true });
    logLine('[Crash] GPU 崩溃，已自动关闭硬件加速，下次启动生效');
    dialog.showMessageBox({
      type: 'warning', title: 'QTM影视',
      message: '显卡加速进程崩溃，已自动关闭硬件加速。',
      detail: '请重启 QTM影视 后继续播放；如需恢复硬件加速，可在托盘菜单里重新开启。',
      buttons: ['立即重启', '稍后']
    }).then(({ response }) => {
      if (response === 0) { quitting = true; app.relaunch(); app.quit(); }
    }).catch(() => {});
  }
});
process.on('uncaughtException', (err) => {
  try { logLine(`[Crash] uncaughtException: ${err && err.stack || err}`, 'error'); } catch (e) {}
});
process.on('unhandledRejection', (reason) => {
  try { logLine(`[Crash] unhandledRejection: ${reason && reason.stack || reason}`, 'error'); } catch (e) {}
});

// ---------- 窗口创建 ----------
const overlayTheme = { ...TITLEBAR_THEMES.cinema, height: 38 };

// ---------- 窗口状态记忆：尺寸/位置/最大化持久化，多显示器拔插后校验可见性 ----------
const { screen } = require('electron');
function savedWindowBounds(kind) {
  try { return (readFlags().windows || {})[kind] || null; } catch (e) { return null; }
}
/** 用记忆的 bounds 覆盖默认值；越界（拔掉的显示器）则退回默认 */
function applySavedBounds(opts, kind) {
  const saved = savedWindowBounds(kind);
  if (!saved || !saved.w || !saved.h) return opts;
  const visible = screen.getAllDisplays().some(d => {
    const wa = d.workArea;
    return saved.x >= wa.x - 8 && saved.y >= wa.y - 8 &&
           saved.x + saved.w <= wa.x + wa.width + 8 && saved.y + saved.h <= wa.y + wa.height + 8;
  });
  if (!visible) return opts;
  return { ...opts, x: saved.x, y: saved.y, width: saved.w, height: saved.h };
}
/** 记录窗口状态变化（500ms 防抖落盘，关闭时立即保存最大化状态） */
function trackWindowBounds(win, kind) {
  let timer = null;
  const save = (immediate) => {
    const write = () => {
      try {
        if (win.isDestroyed()) return;
        const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
        writeFlags({ windows: { ...(readFlags().windows || {}), [kind]: { x: b.x, y: b.y, w: b.width, h: b.height } } });
      } catch (e) {}
    };
    if (immediate) write();
    else { clearTimeout(timer); timer = setTimeout(write, 500); }
  };
  win.on('resize', () => save(false));
  win.on('move', () => save(false));
  win.on('close', () => save(true));
}
/** Ctrl+滚轮/Ctrl+加减缩放会破版且无重置入口：三窗口一律锁定 100% */
function lockZoom(win) {
  try { win.webContents.setZoomLimit(1, 1); } catch (e) {}
}

/** 首次显示必须抢到前台：ready-to-show 里仅 show() 在 Windows 下不保证激活
 * （主窗仍持焦点时新窗会压在主窗后面，点卡片「播放页不弹出」即此因）。
 * 与托盘唤回/设置唤回/focus-player 同一套路：restore + show + focus，仍未获焦再 moveTop 兜底 */
function showRaised(win) {
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    setImmediate(() => {
      try {
        if (!win.isDestroyed() && !win.isFocused()) { win.moveTop(); win.focus(); }
      } catch (e) {}
    });
  } catch (e) {}
}

/** 可靠唤回主窗口：托盘点击 / 重复启动 / second-instance 统一走这里 */
function showMainWindow(reason) {
  console.log(`[SecondInstance] showMainWindow reason=${reason} hasWin=${!!mainWindow}`);
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
    // 兜底：某些 Windows 状态下 show 后仍不在前台，再 restore 一次
    if (mainWindow.isMinimized()) mainWindow.restore();
  } catch (e) {
    console.error('[SecondInstance] show failed:', e.message);
  }
}

// 三个窗口统一使用相同的预加载、标题栏、导航处理和位置记忆。
function createWindow(kind, title, url, bounds) {
  const win = new BrowserWindow(applySavedBounds({
    ...bounds, title,
    show: false,
    backgroundColor: '#101115',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // mac mpv 开关：宿主随包存在即默认启用，TVBOX_MAC_MPV=0 强制关、
      // =1 强制开。把主进程的判定传给 preload，preload 据此决定是否暴露
      // mpvOpen；判定逻辑统一在 main/mpv.js 的 macMpvEnabled。
      additionalArguments: require('./mpv').macMpvEnabled() ? ['--tvbox-mac-mpv=1'] : [],
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    },
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayTheme
  }, kind));
  win.__kind = kind;
  handleInstallerClose(win, () => {
    if (quitting) return;
    quitting = true;
    updater.skipInstallOnQuit();
    setImmediate(() => app.quit());
  });
  lockZoom(win);
  trackWindowBounds(win, kind);
  win.webContents.setWindowOpenHandler(({ url }) => handleOpen(url));
  win.webContents.on('will-navigate', (event, target) => {
    if (appProtocol.applicationPage(target)) return;
    event.preventDefault();
    openExternal(target);
  });
  if (kind !== 'player') win.once('ready-to-show', () => showRaised(win));
  win.loadURL(url);
  if (kind === 'player') showRaised(win);
  return win;
}

function createMainWindow() {
  const win = createWindow('main', APP_NAME, BASE_URL() + '/?win=main', {
    width: 1360, height: 860, minWidth: 980, minHeight: 620
  });
  win.on('close', (e) => {
    const toTray = shouldCloseToTray();
    console.log(`[Close] close 事件触发 quitting=${quitting} toTray=${toTray}`);
    if (!quitting && toTray) {
      e.preventDefault();
      win.hide();
      // 首次进托盘给一次气泡提示，避免用户以为没退出去
      if (!readFlags().closeHintShown) {
        writeFlags({ closeHintShown: true });
        try {
          if (tray) tray.displayBalloon({
            iconType: 'info',
            title: 'QTM影视 仍在运行',
            content: '应用已最小化到系统托盘（右下角图标）。点击托盘图标或再次启动程序即可回到窗口。'
          });
        } catch (err) {}
      }
    }
  });

  win.on('closed', () => { mainWindow = null; });
  return win;
}

function createPlayerWindow(url) {
  const win = createWindow('player', 'QTM影视 播放器', url, {
    width: 1280, height: 780, minWidth: 900, minHeight: 560
  });
  win.on('closed', () => notifyPlayerCount());
  notifyPlayerCount();
  return win;
}

// ---------- 播放器窗口管理（主页一键唤回） ----------
function playerWindows() {
  return BrowserWindow.getAllWindows().filter(w => w.__kind === 'player' && !w.isDestroyed());
}

/** 播放器窗口数量变化 → 通知主页（按钮显隐） */
function notifyPlayerCount() {
  try {
    const n = playerWindows().length;
    const mw = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    if (mw) mw.webContents.send('player-windows', n);
  } catch (e) {}
}

function createSettingsWindow(anchor) {
  const existing = BrowserWindow.getAllWindows().find(w => w.__kind === 'settings');
  if (existing) {
    if (anchor) existing.webContents.executeJavaScript(
      `window.__gotoTab && window.__gotoTab(${JSON.stringify(anchor)})`).catch(() => {});
    existing.show(); existing.focus();
    return existing;
  }
  const url = BASE_URL() + '/settings' + (anchor ? '#tab=' + anchor : '');
  return createWindow('settings', APP_NAME + ' · 设置中心', url, {
    width: 1180, height: 800, minWidth: 860, minHeight: 580
  });
}

function openExternal(url) {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
}

// ---------- window.open 分流：播放器页 → 播放器窗口；外链 → 系统浏览器 ----------
function handleOpen(url) {
  try {
    const u = new URL(url, BASE_URL());
    if (appProtocol.applicationPage(u) && (u.pathname==='/player'||u.pathname==='/player.html')) {
      createPlayerWindow(u.href);
      return { action: 'deny' };
    }
    openExternal(u.href);
  } catch (e) { /* ignore */ }
  return { action: 'deny' };
}

// ---------- 托盘 ----------
function flagsPath() { return path.join(dataRoot(), 'appFlags.json'); }

function readFlags() {
  try {
    const p = flagsPath();
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
  } catch (e) {}
  return {};
}

function writeFlags(patch) {
  try {
    const flags = { ...readFlags(), ...patch };
    fs.writeFileSync(flagsPath(), JSON.stringify(flags, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

// 硬件加速开关：GPU 进程崩溃后自动关闭（Server 系统/老驱动常见），托盘菜单可手动切换
// 解码模式：auto=硬解优先、GPU 崩溃自动切软解；hw=强制硬解；sw=强制软解
const decodeMode = ['hw', 'sw'].includes(readFlags().decodeMode)
  ? readFlags().decodeMode
  : (readFlags().disableHwAccel ? 'sw' : 'auto');
const hwAccelOff = decodeMode === 'sw';
// 网络模式（1.9.23）：启动时读入并传给网关与后端引擎，改设置后重启生效。
// smart=物理网卡优先、失败再试虚拟网卡/系统；physical=仅物理直连；system=跟随系统。
process.env.TVBOX_NETWORK_MODE = ['smart','physical','system'].includes(readFlags().networkMode)
  ? readFlags().networkMode : 'smart';
if (hwAccelOff) {
  app.disableHardwareAcceleration();
  try { logLine('[GPU] 软件解码（硬件加速已关闭）'); } catch (e) {}
}

// 默认：点 ✕ 最小化到托盘（引擎保持可用、下次打开秒开）；设置里可改回直接退出
function shouldCloseToTray() {
  return readFlags().closeToTray !== false;
}

function createTray() {
  try {
    // 托盘用 16px 原生小图（原 192px 大图运行时缩放发糊）
    let img = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'assets', 'tray-16.png'));
    if (img.isEmpty()) img = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'assets', 'icon-192.png'));
    tray = new Tray(img);
    tray.setToolTip(APP_NAME);
    const menu = Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { label: '设置中心', click: () => createSettingsWindow() },
      { label: '检查更新', click: async () => {
        const s = await updater.check(false);
        if (s.status === 'none' && typeof tray.displayBalloon === 'function') {
          tray.displayBalloon({ title: 'QTM影视', content: `已是最新版本（v${app.getVersion()}）`, iconType: 'info' });
        }
        // 发现新版本/下载完成时由 updater 自行气泡提示，无需在此重复
      } },
      { type: 'separator' },
      { label: '打开数据目录', click: () => {
        try { shell.openPath(dataRoot()); } catch (e) {}
      } },
      { label: '打开日志目录', click: () => {
        try { fs.mkdirSync(path.join(dataRoot(), 'logs'), { recursive: true }); } catch (e) {}
        shell.openPath(path.join(dataRoot(), 'logs'));
      } },
      { type: 'separator' },
      { label: hwAccelOff ? '切换为硬件解码（需重启）' : '切换为软件解码（需重启）', click: () => {
        writeFlags({ decodeMode: hwAccelOff ? 'hw' : 'sw', disableHwAccel: !hwAccelOff });
        quitting = true; app.relaunch(); app.quit();
      } },
      { label: '退出', click: () => { quitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => showMainWindow('tray-click'));
    tray.on('double-click', () => showMainWindow('tray-double-click')); } catch (e) {
    console.error('[Main] tray failed:', e.message);
  }
}

// ---------- IPC ----------
let profileStore;
ipcMain.on('app:profile', (e, request) => {
  try {
    if (!appProtocol.applicationFrame(e)) throw Error('非应用窗口');
    const result = profileStore(request);
    if (request?.op === 'put' && request.key === 'tvboxw_settings' && result?.ok) {
      applyLogSettings(request.value);
    }
    e.returnValue = result;
  } catch (err) { e.returnValue = { error: err.message }; }
});

appProtocol.handleApp(ipcMain,'app:info', () => ({
  name: APP_NAME,
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  isPackaged: app.isPackaged,
  baseUrl: BASE_URL(),
  dataDir: dataRoot(),
  loginItemEnabled: app.getLoginItemSettings().openAtLogin
, decodeMode, hwAccelOff }));

// ---------- 日志 / 数据目录（后台可视化） ----------
appProtocol.handleApp(ipcMain,'app:read-log', async () => {
  async function tail(name) {
    let handle;
    try {
      handle = await fs.promises.open(path.join(dataRoot(), 'logs', name), 'r');
      const { size } = await handle.stat();
      const len = Math.min(size, 200 * 1024);
      const buffer = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buffer, 0, len, size - len);
      return (len < size ? '…仅显示最后 200 KiB\n' : '') + logPreview(name, buffer.toString('utf8', 0, bytesRead), len < size);
    } catch (e) { return e.code === 'ENOENT' ? '' : '读取失败：' + e.message; }
    finally { await handle?.close(); }
  }
  const [main, backend, play] = await Promise.all(['main.log', 'backend.log', 'play-debug.log'].map(tail));
  return { main, backend, play };
});

appProtocol.handleApp(ipcMain,'app:log-diagnostic', (_e, entry) => {
  try {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const clean = playbackLog(entry, app.getVersion());
    const level = playbackLogLevel(clean);
    if (!logger.allows(level)) return true;
    clean.level = level;
    const line = `[${new Date().toISOString()}] ${JSON.stringify(clean)}`;
    logger.writeLine('play', level, line, { root: dataRoot() });
    return true;
  } catch (e) { return false; }
});

// 渲染层只发送受控的级别、组件和短消息；地址、凭据和长标识由主日志统一脱敏。
ipcMain.on('app:log-event', (e, entry) => {
  try {
    if (!appProtocol.applicationFrame(e) || !entry || typeof entry !== 'object') return;
    const level = logger.normalizeLevel(entry.level, 'info');
    const component = String(entry.component || 'Renderer').replace(/[^a-zA-Z0-9_.\-\u4e00-\u9fff]/g, '').slice(0, 32) || 'Renderer';
    const message = String(entry.message == null ? '' : entry.message).slice(0, 600);
    if (!message) return;
    logger.writeMain(level, message, { component, root: dataRoot() });
  } catch {}
});

appProtocol.handleApp(ipcMain,'app:open-path', (_e, which) => {
  const dir = which === 'logs' ? path.join(dataRoot(), 'logs') : dataRoot();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) {}
  return shell.openPath(dir);
});

appProtocol.handleApp(ipcMain,'app:open-external', (_e, url) => openExternal(url));
appProtocol.handleApp(ipcMain,'app:set-login-item', (_e, enable) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enable, path: process.execPath });
    return app.getLoginItemSettings().openAtLogin;
  } catch (err) { return false; }
});

appProtocol.handleApp(ipcMain,'app:set-flag', (_e, { key, value }) => writeFlags({ [key]: value }));
appProtocol.handleApp(ipcMain,'app:set-decode-mode', (_e, mode) => {
  if (!['auto', 'hw', 'sw'].includes(mode)) return false;
  writeFlags({ decodeMode: mode, disableHwAccel: mode === 'sw' });
  quitting = true; app.relaunch(); app.quit();
  return true;
});
appProtocol.handleApp(ipcMain,'app:open-settings', (_e, anchor) => { createSettingsWindow(anchor); });
appProtocol.handleApp(ipcMain,'app:quit', () => { quitting = true; app.quit(); });

// 播放器窗口：唤回 / 计数（主页按钮显隐）
appProtocol.handleApp(ipcMain,'app:focus-player', () => {
  const wins = playerWindows();
  for (const w of wins) {
    try {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    } catch (e) {}
  }
  return wins.length;
});
appProtocol.handleApp(ipcMain,'app:cache', async(e, action) => {
  const dir = path.join(dataRoot(), 'resp_cache');
  let bytes = 0;
  const names = await fs.promises.readdir(dir).catch(() => []);
  for (const name of names) {
    if (!/^[a-f0-9]{40}\.(bin|meta\.json|json)$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (action === 'clear') await fs.promises.unlink(file);
      else bytes += (await fs.promises.stat(file)).size;
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  return { bytes };
});
appProtocol.handleApp(ipcMain,'app:pin', e => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || !playerWindows().includes(win)) return false;
  win.setAlwaysOnTop(!win.isAlwaysOnTop());
  return win.isAlwaysOnTop();
});
appProtocol.handleApp(ipcMain,'app:player-count', () => playerWindows().length);
appProtocol.handleApp(ipcMain,'app:hls-needs-gateway', (_e, hostname) =>
  require('./gateway/outbound').nativeHlsPlan(hostname));

// ---------- 生命周期 ----------
let desktopStarted=false;
app.whenReady().then(async () => {
  if (!gotLock || stopDev) return;   // 抢锁失败的实例：app.quit() 是异步的，这里必须守住，防止抢先起服务/窗口
  const root = dataRoot();
  logger.setRoot(root);
  try {
    profileStore = require('./profile').profile(root);
    applyLogSettings(profileStore({ op: 'get', key: 'tvboxw_settings' }).value || {});
  } catch (e) {
    console.error('[Boot] 用户数据初始化失败:', e.message);
    dialog.showErrorBox('TVBox Win 启动失败', `${e.message}`);
    app.quit();
    return;
  }
  firstRunSetup();
  logLine(`[Boot] TVBox Win 启动: gpu=${realGpu ? realGpu.vendor + ':' + realGpu.device : '默认'} packaged=${app.isPackaged} version=${app.getVersion()} userData=${app.getPath('userData')}`);
  const { startServer } = require('./server');
  const backendBridge = require('./backend-bridge');
  backendBridge.init({ dataRoot: root });
  try {
    await startServer({ dataRoot: root, profile: profileStore });
    require('./source-import').initSourceImport({ ipcMain });
    require('./backup-import').initBackupImport({
      ipcMain,
      root,
      profile: profileStore,
      onProfileImported: () => {
        try {
          applyLogSettings(profileStore({ op: 'get', key: 'tvboxw_settings' }).value || {});
        } catch {}
      }
    });
    appProtocol.install(session.defaultSession);
    require('./mpv').init(ipcMain, app.getPath('temp'));
  } catch (e) {
    console.error('[Boot] 服务启动失败:', e.message);
    // 端口链全部被占用等致命启动错误：必须给出可见提示，否则双击无窗永久挂死
    dialog.showErrorBox('QTM影视 启动失败', `${e.message}`);
    app.quit();
    return;
  }
  require('./downloads').initDownloads({ ipcMain, root: dataRoot(), downloadsDir: app.getPath('downloads') });
  try {
    await require('./legacy-storage').migrate({session:session.defaultSession,BrowserWindow,root,
      port:Number.isInteger(legacyPort) && legacyPort>0 && legacyPort<=65535 ? legacyPort : 8990});
  } catch (e) { logLine('[Migrate] 旧版页面存储迁移失败 ' + e.message, 'warn'); }
  backendBridge.start();

  mainWindow = createMainWindow();
  desktopStarted=true;
  createTray();
  updater.init({ getTray: () => tray, log: logLine });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
    else showMainWindow('activate');
  });
});

app.on('before-quit', () => { quitting = true; });

app.on('window-all-closed', () => {
  if (!desktopStarted) return;
  if (process.platform !== 'darwin') app.quit();
});

app.on('quit', () => {
  require('./mpv').stopAll();
  try { require('./backend-bridge').stop(); } catch (e) {}
  try { require('./server').stopServer(); } catch (e) {}
});
