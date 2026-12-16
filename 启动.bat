@echo off
chcp 65001 >nul 2>&1
title TVBox Win 启动器
cd /d "%~dp0"

echo ============================================
echo   TVBox Win — Windows 桌面版启动器
echo ============================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [!] 未检测到 Node.js。
  echo     请先安装 Node.js LTS：https://nodejs.org
  echo     安装后重新双击本脚本即可。
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [i] 首次运行：安装依赖（约 1-3 分钟）...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [!] npm install 失败，尝试使用国内镜像...
    call npm install --no-audit --no-fund --registry=https://registry.npmmirror.com
  )
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [i] Electron 内核缺失，尝试补装（使用 npmmirror 镜像）...
  set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
  call npx install-electron
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [!] Electron 内核安装失败，请检查网络后重试。
  pause
  exit /b 1
)

call npm run build:native
if errorlevel 1 (
  echo [!] 原生播放器准备失败，请检查网络和 .NET Framework 编译器。
  pause
  exit /b 1
)
echo [i] 正在启动 TVBox Win ...
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
echo [i] 已启动。首次冷启动后端引擎约需 5~20 秒，窗口显示「服务正常」即可使用。
timeout /t 3 >nul
exit /b 0
