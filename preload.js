/**
 * TVBox Win — preload（contextIsolation 安全桥）
 * 仅暴露受控的最小能力集给渲染层。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tvboxNative', {
  isElectron: true,
  profile: (request) => ipcRenderer.sendSync('app:profile', request),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  openSettings: (anchor) => ipcRenderer.invoke('app:open-settings', anchor || null),
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  setLoginItem: (enable) => ipcRenderer.invoke('app:set-login-item', enable),
  setFlag: (key, value) => ipcRenderer.invoke('app:set-flag', { key, value }),
  setDecodeMode: (mode) => ipcRenderer.invoke('app:set-decode-mode', mode),
  setTitleBarTheme: (mode) => ipcRenderer.invoke('app:set-titlebar-theme', mode),
  setTitleBarOverlayVisible: (v) => ipcRenderer.invoke('app:titlebar-overlay-visible', v),
  readLog: () => ipcRenderer.invoke('app:read-log'),
  logDiagnostic: (entry) => ipcRenderer.invoke('app:log-diagnostic', entry),
  openPath: (which) => ipcRenderer.invoke('app:open-path', which),
  quit: () => ipcRenderer.invoke('app:quit'),
  focusPlayer: () => ipcRenderer.invoke('app:focus-player'),
  downloads: (action,payload) => ipcRenderer.invoke('app:downloads',action,payload),
  cache: action => ipcRenderer.invoke('app:cache',action),
  pin: () => ipcRenderer.invoke('app:pin'),
  getPlayerCount: () => ipcRenderer.invoke('app:player-count'),
  onPlayerWindows: (cb) => ipcRenderer.on('player-windows', (_e, n) => cb(n)),
  // 自动更新（GitHub Releases）：状态推送 + 手动检查 / 重启安装
  updateGetState: () => ipcRenderer.invoke('app:update-state'),
  updateCheck: () => ipcRenderer.invoke('app:update-check'),
  updateInstall: () => ipcRenderer.invoke('app:update-install'),
  onUpdateState: (cb) => ipcRenderer.on('app:update-state', (_e, s) => cb(s))
});
