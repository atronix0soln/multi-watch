@echo off
title multi-watch
cd /d "%~dp0"
chcp 65001 >nul

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is not installed. Opening the download page...
  echo  Install the LTS version, then double-click this file again.
  start "" "https://nodejs.org/"
  pause
  exit /b 1
)

rem Also installs when a newer version added something (torrent support: webtorrent).
set NEED_INSTALL=
if not exist "node_modules\" set NEED_INSTALL=1
if not exist "node_modules\webtorrent\" set NEED_INSTALL=1
if defined NEED_INSTALL (
  echo  Installing multi-watch, this takes a minute...
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo  Install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

set OPEN_BROWSER=1
echo  Starting multi-watch... keep this window open while you watch. Close it to stop.
node server\index.js
pause
