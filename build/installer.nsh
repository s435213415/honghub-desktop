; 鸿汇影 · 安装/卸载补丁（electron-builder custom macro）
; --------------------------------------------------------------
; 1) 卸载项补 InstallLocation：模板只写 INSTALL_REGISTRY_KEY，Windows「应用和功能」里的位置列是空的
; 2) 卸载末尾先把工作目录切出安装目录再删空目录，避免卸载器自身占用导致 $INSTDIR 留一个空壳
; 3) 1.7.88（台账 #160）卸载前自动备份个人数据 → 询问是否删除 → 清理开机自启注册表残留
;
; 备份放在「文档\鸿汇影·卸载备份\v<版本>」（同版本多次卸载依次生成 -1、-2 后缀），
; 里面是 Roaming 下的用户数据（收藏 / 历史 / 设置 / 自建站点 / 影视仓）与安装目录 server\data。
; 注意：这里按「当前登录用户」的 $PROFILE 取数据，而不是 $APPDATA —— 卸载器若被提到管理员权限，
;       $APPDATA 会指向管理员账户，备份就会拷错人的数据。

!ifndef KH_BAK_ROOT
!define KH_BAK_ROOT "$DOCUMENTS\鸿汇影·卸载备份"
!endif
!ifndef KH_UD_NAME
!define KH_UD_NAME "鸿汇影桌面版"
!endif
; 数据源单独做成可覆盖 define，scripts/test-installer-nsh.js 会在临时目录里真跑一遍卸载流程
!ifndef KH_UD_SRC
!define KH_UD_SRC "$PROFILE\AppData\Roaming\${KH_UD_NAME}"
!endif
!ifndef KH_DEV_SRC
!define KH_DEV_SRC "$PROFILE\AppData\Roaming\HongHub-Desktop-Dev"
!endif

; ============ 0) 安装前置检查（1.7.141 · 台账 #64 / #68 / #78） ============
; 目的：把「双击没反应 / 装到一半失败 / 装完一播就报错」在装之前就说清楚。
; 判据与 boot-check.js 保持一致（MIN_WIN_BUILD = 17763）。
; 都不做硬拦截：一律给「仍然继续」的口子——判据可能误判，把人彻底挡住比放行更糟。
; 静默安装（/S）跳过所有提示，避免无人值守时卡在弹窗上。
!macro customInit
  ${IfNot} ${Silent}
    ; --- 32 位 Windows：64 位包在 32 位系统上连解压都起不来 ---
    ReadEnvStr $1 "PROCESSOR_ARCHITEW6432"
    ReadEnvStr $2 "PROCESSOR_ARCHITECTURE"
    StrCmp $1 "AMD64" kh_arch_ok
    StrCmp $1 "ARM64" kh_arch_ok
    StrCmp $2 "AMD64" kh_arch_ok
    StrCmp $2 "ARM64" kh_arch_ok
      MessageBox MB_YESNO|MB_ICONSTOP "这台电脑是 32 位系统，鸿汇影只提供 64 位版本。$\r$\n$\r$\n32 位 Windows 无法运行 64 位程序，安装会失败——不是你操作错了。$\r$\n$\r$\n建议换一台 64 位系统的电脑（在「设置 → 系统 → 关于」里可以看到「系统类型」）。$\r$\n$\r$\n仍要继续安装吗？" IDYES kh_arch_ok
      Abort
    kh_arch_ok:

    ; --- Windows 版本下限：10 的 1809 版 = build 17763 ---
    ReadRegStr $3 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
    StrCmp $3 "" kh_win_ok
    IntCmp $3 17763 kh_win_ok kh_win_low kh_win_ok
    kh_win_low:
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "这台电脑的 Windows 版本偏低（build $3）。$\r$\n$\r$\n鸿汇影要求 Windows 10 1809（build 17763）及以上，装上也大概率打不开。$\r$\n$\r$\n建议先升级 Windows（推荐 Win10 22H2 或 Win11）。$\r$\n$\r$\n仍要继续安装吗？" IDYES kh_win_ok
      Abort
    kh_win_ok:

    ; --- 媒体组件：N 版 / 精简版 / Ghost 系统缺 mfplat 等，装完能进界面但一播就报错 ---
    IfFileExists "$SYSDIR\mfplat.dll" kh_media_ok
    IfFileExists "$SYSDIR\mfreadwrite.dll" kh_media_ok
      MessageBox MB_OK|MB_ICONINFORMATION "提示：这台电脑缺少系统媒体组件（常见于 N 版或精简版系统）。$\r$\n$\r$\n安装可以进行，但装完可能出现「界面能打开、一点播放就报错」或「有画面没声音」。$\r$\n$\r$\n修复办法：装一次「媒体功能包（Media Feature Pack）」；精简版/Ghost 系统建议换原版系统。$\r$\n$\r$\n装好后可在「设置 → 本机环境自检」里复查。"
    kh_media_ok:
  ${EndIf}
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
!macroend

; ============ 安装前关闭旧进程（1.7.191 · 只关安装目录下的） ============
; electron-builder 模板用 StartsWith($INSTDIR) 判进程，但前缀不带反斜杠：
; 开发端目录 honghub-desktop-dev 与客户端 honghub-desktop 同前缀，
; 装一次客户端会把开发端一起关掉（1.7.190 实测复现，用户正在用的开发面板被切断）。
; 这里覆盖模板钩子，改成「安装目录 + 反斜杠」精确前缀，开发端不再被误杀。
!macro customCheckAppRunning
  ${If} ${FileExists} "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    DetailPrint "正在关闭安装目录下正在运行的旧版本…"
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$root='$INSTDIR\'; Get-CimInstance Win32_Process | Where-Object { $$_.Path -and $$_.Path.StartsWith($$root,'CurrentCultureIgnoreCase') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $0
    Sleep 600
  ${Else}
    ; 极老系统没有 PowerShell：退回按可执行文件名关闭（模板旧行为）
    nsExec::Exec `"$SYSDIR\cmd.exe" /C taskkill /IM "${APP_EXECUTABLE_FILENAME}" /F`
    Pop $0
    Sleep 600
  ${EndIf}
!macroend

!macro customUnInstall
  ; ============ 1) 备份个人数据 ============
  StrCpy $0 "${KH_BAK_ROOT}\v${VERSION}"
  StrCpy $1 0

  kh_bak_pick:
    IntCmp $1 0 kh_bak_probe kh_bak_suffix kh_bak_suffix
  kh_bak_suffix:
    StrCpy $0 "${KH_BAK_ROOT}\v${VERSION}-$1"
  kh_bak_probe:
    IfFileExists "$0\*.*" 0 kh_bak_ready
    IntOp $1 $1 + 1
    IntCmp $1 20 kh_bak_ready kh_bak_pick kh_bak_pick
  kh_bak_ready:

  CreateDirectory "$0"
  ClearErrors
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c xcopy "${KH_UD_SRC}" "$0\用户数据" /E /I /Q /Y'
  Pop $2
  ClearErrors
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c xcopy "$INSTDIR\server\data" "$0\中枢数据" /E /I /Q /Y'
  Pop $3

  ; 备份说明（UTF-16LE + BOM 写，记事本/写字板打开必定不乱码）
  FileOpen $4 "$0\说明.txt" w
  FileWriteByte $4 255
  FileWriteByte $4 254
  FileWriteUTF16LE $4 "鸿汇影 · 卸载备份$\r$\n$\r$\n"
  FileWriteUTF16LE $4 "本目录是卸载 ${VERSION} 时自动留下的个人数据备份。$\r$\n$\r$\n"
  FileWriteUTF16LE $4 "用户数据：收藏 / 稍后看 / 观看历史 / 续播进度 / 自建站点 / 影视仓 / 场景预设 / 设置项$\r$\n"
  FileWriteUTF16LE $4 "中枢数据：安装目录 server\data 里的清单、快照与日志$\r$\n$\r$\n"
  FileWriteUTF16LE $4 "怎么找回：$\r$\n"
  FileWriteUTF16LE $4 "1. 重新安装鸿汇影（版本不限），先启动一次再退出；$\r$\n"
  FileWriteUTF16LE $4 "2. 用应用内「设置 · 备份与恢复 → 导入备份」选择本目录下的 JSON 备份；$\r$\n"
  FileWriteUTF16LE $4 "3. 若没有 JSON，把「用户数据」目录整体覆盖回 %APPDATA%\${KH_UD_NAME} 再启动。$\r$\n$\r$\n"
  FileWriteUTF16LE $4 "同一版本多次卸载会依次生成 v${VERSION}、v${VERSION}-1、v${VERSION}-2……，后缀越大越新。$\r$\n"
  FileWriteUTF16LE $4 "本备份不会被卸载流程删除；不需要时请自行删除。$\r$\n"
  FileClose $4

  ; ============ 2) 询问是否删除个人数据（静默卸载默认保留） ============
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONQUESTION "个人数据已备份到：$\r$\n$0$\r$\n$\r$\n要一并删除本机上的个人数据吗？$\r$\n$\r$\n是 = 删除（备份文件仍保留，可随时找回）$\r$\n否 = 保留，重装后自动读回" IDYES kh_del_data
  ${EndIf}
  Goto kh_keep_data

  kh_del_data:
    RMDir /r "${KH_UD_SRC}"
    RMDir /r "${KH_DEV_SRC}"
    Goto kh_clean_autostart

  kh_keep_data:
    ; 个人数据留在原处，卸载不碰

  ; ============ 3) 清理开机自启残留 ============
  ; Electron 的 setLoginItemSettings 写的是 HKCU Run，卸载器不会自动清；
  ; 值名可能是产品名，也可能是 electron.app.<name>，四种都删一遍（不存在时删除不报错）。
  kh_clean_autostart:
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${KH_UD_NAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.${KH_UD_NAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "honghub-desktop"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.honghub-desktop"

  ; ============ 4) 切出安装目录再删空壳 ============
  SetOutPath "$TEMP"
  ; server 是安装目录里的运行时数据（清单/快照/日志），已备份到「中枢数据」，这里整棵删掉，
  ; 否则 RMDir "$INSTDIR" 会因为目录非空失败，卸载后留下 …\server 空壳。
  RMDir /r "$INSTDIR\server"
  RMDir "$INSTDIR"
!macroend
