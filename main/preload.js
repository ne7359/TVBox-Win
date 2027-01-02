/**
 * TVBox Win — preload（contextIsolation 安全桥）
 * 仅暴露受控的最小能力集给渲染层。
 */
const { contextBridge, ipcRenderer, sharedTexture, webUtils } = require('electron');

// Draw within the isolated preload world. Only timing notifications cross
// contextBridge, never the texture, its handle, or a buffer of pixels.
let output, frameCallback;
const receivesTextures = !!sharedTexture?.setSharedTextureReceiver;
if (receivesTextures) sharedTexture.setSharedTextureReceiver(async ({importedSharedTexture: texture},id,serial)=>{
  let frame;
  try {
    if (!output || output.id!==id || serial<=output.serial || !output.canvas.isConnected) return;
    const {canvas,ctx}=output;
    frame=texture.getVideoFrame();
    if (canvas.width!==frame.displayWidth || canvas.height!==frame.displayHeight) {
      canvas.width=frame.displayWidth;
      canvas.height=frame.displayHeight;
    }
    ctx.drawImage(frame,0,0);
    output.serial=serial;
    frameCallback?.(id,{kind:'frame'});
  } catch (e) {
    console.warn('[D3D11] Canvas unavailable',e.message);
    frameCallback?.(id,{kind:'texture-error'});
  } finally {
    frame?.close();
    texture.release();
  }
});

contextBridge.exposeInMainWorld('tvboxNative', {
  isElectron: true,
  hlsNeedsGateway: hostname => ipcRenderer.invoke('app:hls-needs-gateway', hostname),
  // libmpv 原生宿主：Windows 始终可用；macOS 宿主随包存在即默认暴露 mpvOpen
  // （TVBOX_MAC_MPV=0 可强制关；开关状态由 main.js 经 additionalArguments
  // 传入，沙箱 preload 读不到环境变量）。走哪个内核由设置「播放内核」决定，
  // 宿主失败自动回退 Chromium。
  ...(process.platform === 'win32' ||
      (process.platform === 'darwin' && process.argv.includes('--tvbox-mac-mpv=1'))
    ? { mpvOpen: async (media,hls,allowTexture,preferences) => {
    const canvas=document.querySelector('.mpv-output');
    const shared=!!(allowTexture && receivesTextures && canvas);
    const id=await ipcRenderer.invoke('mpv:open',media,hls,shared,preferences);
    if(shared && id && canvas.isConnected)
      output={id,canvas,ctx:canvas.getContext('2d',{alpha:false}),serial:0};
    return id;
  } } : {}),
  mpvControl: (id,key,value) => ipcRenderer.send('mpv:control',id,key,value),
  onMpv: cb => {
    frameCallback=cb;
    const listener = (_e,id,data) => cb(id,data);
    ipcRenderer.on('mpv:event',listener);
    return () => {
      if(frameCallback===cb) { frameCallback=null;output=null; }
      ipcRenderer.removeListener('mpv:event',listener);
    };
  },
  profile: (request) => ipcRenderer.sendSync('app:profile', request),
  // 本地导入时取所选文件路径，只用于记录配置所在目录（同目录 py/ 文件夹）
  getPathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  importSources: (url) => ipcRenderer.invoke('app:import-sources', url),
  createPanSource: (draft) => ipcRenderer.invoke('app:create-pan-source', draft),
  importBackup: (kind, text) => ipcRenderer.invoke('app:import-backup', kind, text),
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
  logEvent: (entry) => ipcRenderer.send('app:log-event', entry),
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
