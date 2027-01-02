/**
 * TVBox Win — 自动更新（electron-updater + GitHub Releases）
 * 发布位置：本仓库（已公开）的 Releases，客户端无需 token
 * 生效条件：打包版 NSIS 安装版；开发模式与 portable（绿色版）自动降级为 unsupported，
 *           由设置页回退到「备用更新源 JSON」手动检查。
 * 策略：发现新版本 → 后台静默下载 → 退出时自动安装（autoInstallOnAppQuit），
 *       用户也可在设置页/托盘手动触发「重启立即安装」。
 */
const {handleApp}=require('./protocol');
const { app, ipcMain, BrowserWindow, Notification } = require('electron');

let autoUpdater = null;
let trayGetter = null;
let logFn = () => {};
let started = false;

// 状态机：idle|checking|available|none|downloading|downloaded|error|unsupported
let state = { status: 'idle', version: '', notes: '', percent: 0, message: '' };
const setState = (patch) => {
  state = { ...state, ...patch };
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send('app:update-state', state); } catch (e) {}
  }
};

function log(msg) {
  try { logFn(`[Updater] ${msg}`); } catch (e) {}
}

// portable（绿色版）运行时带此环境变量；开发模式 !app.isPackaged
function isSupported() {
  return app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
}

function notifyReady(version) {
  // 托盘气泡优先（主窗口可能驻留托盘），无托盘时退回系统通知
  const body = `v${version} 已下载完成，退出应用时将自动安装；也可到「设置中心 → 版本更新」立即重启安装。`;
  try {
    const tray = trayGetter && trayGetter();
    if (tray) {
      if (typeof tray.displayBalloon === 'function') {
        tray.displayBalloon({ title: 'QTM影视 新版本已就绪', content: body, iconType: 'info' });
        return;
      }
    }
  } catch (e) {}
  try {
    if (Notification.isSupported()) new Notification({ title: 'QTM影视 新版本已就绪', body }).show();
  } catch (e) {}
}

async function check(silent = true) {
  if (!isSupported() || !autoUpdater) return state;
  setState({ status: 'checking', message: '' });
  try {
    const r = await autoUpdater.checkForUpdates();
    const v = r && r.update && r.update.version;
    if (v && v !== app.getVersion()) log(`检查完成：远端 v${v}，本地 v${app.getVersion()}`);
    return state;
  } catch (e) {
    // 静默检查失败不打扰用户（国内直连 GitHub 可能超时），仅记日志
    log(`检查失败：${e.message}${silent ? '（静默）' : ''}`);
    setState({ status: 'error', message: e.message });
    return state;
  }
}

function install() {
  if (state.status !== 'downloaded') return;
  log('用户触发重启安装');
  autoUpdater.quitAndInstall(true, true);   // 静默安装并重新启动
}

function init(opts = {}) {
  trayGetter = opts.getTray || null;
  logFn = opts.log || logFn;
  // IPC：设置页（renderer/settings.js）经 preload 调用
  handleApp(ipcMain,'app:update-state', () => state);
  handleApp(ipcMain,'app:update-check', () => check(false));
  handleApp(ipcMain,'app:update-install', () => install());

  if (!isSupported()) {
    setState({ status: 'unsupported', message: '当前为绿色版/开发模式，自动更新不可用' });
    return;
  }
  try {
    autoUpdater = require('electron-updater').autoUpdater;
  } catch (e) {
    setState({ status: 'unsupported', message: 'electron-updater 缺失' });
    return;
  }
  autoUpdater.autoDownload = true;            // 发现新版本后台直接下载
  autoUpdater.autoInstallOnAppQuit = true;    // 下载完成后退出应用即自动安装
  autoUpdater.logger = { info: log, warn: log, error: log, debug: () => {} };

  autoUpdater.on('checking-for-update', () => setState({ status: 'checking' }));
  autoUpdater.on('update-available', (i) => {
    log(`发现新版本 v${i && i.version}`);
    setState({ status: 'available', version: i && i.version, notes: (i && i.releaseNotes) || '', message: '' });
  });
  autoUpdater.on('update-not-available', (i) => {
    setState({ status: 'none', version: (i && i.version) || app.getVersion(), message: '' });
  });
  autoUpdater.on('download-progress', (p) => {
    setState({ status: 'downloading', percent: Math.round(p.percent || 0) });
  });
  autoUpdater.on('update-downloaded', (i) => {
    log(`新版本 v${i && i.version} 下载完成，退出时自动安装`);
    setState({ status: 'downloaded', version: i && i.version, percent: 100 });
    notifyReady(i && i.version);
  });
  autoUpdater.on('error', (e) => {
    // 下载/安装阶段出错：仅标记，不弹窗打扰；下次启动或手动检查会重试
    log(`更新过程出错：${e.message}`);
    setState({ status: 'error', message: e.message });
  });

  // 启动后延迟静默检查一次：错开起播关键路径，避免抢占网关/引擎启动的 IO 与网络
  if (!started) {
    started = true;
    setTimeout(() => check(true), 30 * 1000).unref?.();
  }
}

// 安装器正在接管升级。退出时不能再次启动后台已经下载的安装包。
function skipInstallOnQuit() {
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
}

module.exports = { init, check, install, skipInstallOnQuit, state: () => state };
