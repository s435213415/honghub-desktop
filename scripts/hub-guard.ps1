# 鸿汇影 · 中枢守护（计划任务每 5 分钟跑一次）
# 作用：机器重启 / 中枢崩溃 / 端口被占死 时自动把 node server\server.js 拉起来，
# 避免「开发机关机或重启 → 所有客户检查更新、采集、上报全断」这个单点。
# 判据：8787 无监听，或监听在但不响应 /health（挂死），两者都重启一次。

$ErrorActionPreference = 'SilentlyContinue'
$root = 'C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop'
$logDir = Join-Path $root 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir 'hub-guard.log'

function Write-Log($msg) {
  $line = '{0} {1}' -f (Get-Date -Format 's'), $msg
  Add-Content -Path $log -Value $line -Encoding utf8
  # 日志超过 300 行只留最近 150 行，防止无限增长
  $c = @(Get-Content $log -ErrorAction SilentlyContinue)
  if ($c.Count -gt 300) { $c | Select-Object -Last 150 | Set-Content $log -Encoding utf8 }
}

$listen = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue).Count
$alive = $false
if ($listen -gt 0) {
  try {
    $h = Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 6
    if ($h -and $h.version) { $alive = $true }
  } catch { $alive = $false }
}

if ($alive) { exit 0 }

if ($listen -gt 0 -and -not $alive) {
  # 端口在但 health 不通 = 进程挂死，先杀掉再拉
  $pid8787 = (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
  if ($pid8787) {
    $p = Get-Process -Id $pid8787 -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $pid8787 -Force; Write-Log ('health 不通，杀掉 node PID ' + $pid8787) }
  }
  Start-Sleep -Seconds 2
}

Start-Process -FilePath 'node' -ArgumentList 'server\server.js' -WorkingDirectory $root -WindowStyle Hidden
Write-Log ('中枢未运行，已拉起 node server\server.js')
Start-Sleep -Seconds 10
try {
  $h2 = Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 8
  Write-Log ('拉起结果：v' + $h2.version)
} catch {
  Write-Log ('拉起失败：' + $_.Exception.Message)
  exit 1
}