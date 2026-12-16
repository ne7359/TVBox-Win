// build/running-app.nsh 只向目标程序的窗口发送带标记的 WM_CLOSE。
// 普通关闭、Alt+F4 和关闭到托盘保持原有行为。
function handleInstallerClose(win, quit) {
  if (process.platform !== 'win32') return;
  win.hookWindowMessage(0x0010, wParam => {
    if (wParam.readUInt32LE(0) === 0x54564258) quit();
  });
}

module.exports = { handleInstallerClose };
