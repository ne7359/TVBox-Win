@echo off
chcp 65001 >nul 2>&1
title TVBox Win 停止器
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo 未找到当前目录的开发版，请通过托盘菜单退出。
  exit /b 1
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0." --tvbox-quit
exit /b 0
