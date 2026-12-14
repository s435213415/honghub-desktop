@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ==========================================
echo   鸿汇影·未来立项排期   飞书 到 本地 一键同步
echo   源：飞书工作簿 YI8psnbzqh32RNtQOsAcxCkOnHd（唯一真源）
echo   逻辑：导出 - 校验包结构 - 六处内容签名比对 - 变化才备份覆盖
echo ==========================================
echo.

rem ---------- 定位 python ----------
set "PY="
for /d %%D in ("%LOCALAPPDATA%\Doubao\User Data\sandbox_runtime\bases\*") do (
  if exist "%%D\python\python.exe" if not defined PY set "PY=%%D\python\python.exe"
)

if not defined PY (
  for /f "delims=" %%P in ('where python 2^>nul') do (
    echo %%P | findstr /i /c:"WindowsApps" >nul
    if errorlevel 1 if not defined PY set "PY=%%P"
  )
)

if not defined PY goto :nopy
"%PY%" --version >nul 2>&1
if errorlevel 1 goto :nopy
goto :haspy

:nopy
echo [错误] 找不到可用的 python.exe
echo   办法1 先启动豆包客户端，再双击本脚本
echo   办法2 安装 Python 3，安装时勾选 Add python.exe to PATH
echo   办法3 直接双击 C:\Users\admin\Desktop\鸿汇影项目\工具\同步本地排期表.py
echo.
pause
exit /b 1

:haspy
echo python：%PY%
echo.

rem ---------- 定位同步脚本：共享盘工具目录优先，其次桌面 ----------
set "SCRIPT=%~dp0..\..\..\工具\同步本地排期表.py"
if not exist "%SCRIPT%" set "SCRIPT=%USERPROFILE%\Desktop\鸿汇影项目\工具\同步本地排期表.py"
if not exist "%SCRIPT%" set "SCRIPT=C:\Users\admin\Desktop\鸿汇影项目\工具\同步本地排期表.py"
if not exist "%SCRIPT%" (
  echo [错误] 找不到 同步本地排期表.py
  echo        请确认「鸿汇影项目\工具」目录完整（共享盘或桌面均可）。
  echo.
  pause
  exit /b 1
)

echo 开始同步 ...
echo.
"%PY%" "%SCRIPT%"
set "RC=%ERRORLEVEL%"

if not "%RC%"=="0" (
  echo.
  echo [失败] 同步未完成。脚本覆盖前会先备份并校验包结构，失败时所有副本保持原样。
  echo        常见原因：豆包客户端未启动，lark-cli 取不到授权。
  echo.
  pause
  exit /b 1
)

echo.
echo 完成。若内容与已有副本一致，则不会产生任何改动，也不会留下备份文件。
echo 要改排期内容请改飞书表，改完再双击本脚本同步一次。
echo.
pause