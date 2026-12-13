@echo off
chcp 936 >nul
setlocal
set "SRC=C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop"
if defined KH_SRC if exist "%KH_SRC%\server\vod-collect.js" set "SRC=%KH_SRC%"
set "NODE="
if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"
if not defined NODE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE (
  echo [´íÎó] Ã»ÓÐÕÒµ½ node.exe
  exit /b 1
)
set "LOG=%SRC%\server\data\vod-collect.log"
cd /d "%SRC%"
"%NODE%" server\vod-collect.js --pages=5 --per-source=15 --limit=120 >> "%LOG%" 2>&1
exit /b %ERRORLEVEL%
