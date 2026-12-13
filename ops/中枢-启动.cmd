@echo off
rem HongHub desktop hub launcher (auto-start + auto-restart)
rem Called by Startup\zhongshu-silent.vbs with a hidden window.
rem Keep this file ASCII-only: cmd.exe reads it as ANSI, Chinese characters break parsing.
setlocal
set KH_HOST=0.0.0.0
set NODE_OPTIONS=
cd /d "C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop\server"

:loop
netstat -ano | findstr /r /c:"LISTENING.*:8787" >nul 2>&1
if %errorlevel%==0 (
  echo [hub] port 8787 already listening, retry in 60s
  timeout /t 60 /nobreak >nul
  goto loop
)

echo [hub] starting on 0.0.0.0:8787
node server.js
echo [hub] exited with code %errorlevel%, restart in 60s
timeout /t 60 /nobreak >nul
goto loop
