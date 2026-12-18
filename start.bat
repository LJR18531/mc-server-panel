@echo off
chcp 65001 >nul
rem 启动 MC 服务器管理面板（双击即可）
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 没找到 node，请先安装 Node.js 18+
  echo 或者使用免安装包（win-x64-portable / win-x64-sea），里面自带运行时。
  pause
  exit /b 1
)
node -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)"
if errorlevel 1 (
  echo 当前 Node 版本太旧，面板需要 Node.js 18 以上。
  node -v
  pause
  exit /b 1
)
if "%1"=="" (node server-panel.js --auto-port) else (node server-panel.js --server "%1" --auto-port)
pause
