# 鸿汇影 · 中枢守护（计划任务每 5 分钟跑一次）
# 作用：机器重启 / 中枢崩溃 / 端口被占死 时自动把 server\server.js 拉起来，
# 避免「开发机关机或重启 → 所有客户检查更新、采集、上报全断」这个单点。
# 判据：8787 无监听，或监听在但不响应 /health（挂死），两者都重启一次。
#
# 1.7.200 加固：
#   1) node 用绝对路径（计划任务里 PATH 常常不含 node，旧版靠 'node' 有概率拉不起来）
#   2) 工作目录改成 server，参数用 server.js（与手工重启口径一致）
#   3) 加锁：上一次守卫还没跑完就跳过，避免每 5 分钟重复拉起打出双进程抢 8787
#   4) 拉起失败等 20 秒重试一次，仍失败才记 FAIL 并以 1 退出（任务里能看到结果码）
#   5) 全程静默：只写 logs\hub-guard.log，不弹任何窗口（开发机与客户机都不打扰）

$ErrorActionPreference = 'SilentlyContinue'
$root = 'C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop'
$srv = Join-Path $root 'server'
$logDir = Join-Path $root 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir 'hub-guard.log'
$lock = Join-Path $logDir 'hub-guard.lock'

$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $node = $cmd.Source } else { $node = 'node' }
}

function Write-Log($msg) {
  $line = '{0} {1}' -f (Get-Date -Format 's'), $msg
  Add-Content -Path $log -Value $line -Encoding utf8
  # 日志超过 300 行只留最近 150 行，防止无限增长
  $c = @(Get-Content $log -ErrorAction SilentlyContinue)
  if ($c.Count -gt 300) { $c | Select-Object -Last 150 | Set-Content $log -Encoding utf8 }
}

function Get-HubAlive {
  $listen = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue).Count
  if ($listen -le 0) { return @{ alive = $false; listen = 0 } }
  try {
    $h = Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 6
    return @{ alive = [bool]($h -and $h.version); listen = $listen }
  } catch { return @{ alive = $false; listen = $listen } }
}

function Start-Hub {
  Start-Process -FilePath $node -ArgumentList 'server.js' -WorkingDirectory $srv -WindowStyle Hidden
  for ($i = 0; $i -lt 6; $i++) {
    Start-Sleep -Seconds 5
    try {
      $h = Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 6
      if ($h -and $h.version) { return ('v' + $h.version) }
    } catch { }
  }
  return $null
}

# 并发锁：10 分钟内已有一次守卫在跑就跳过（正常一轮不超过 40 秒，10 分钟是极端兜底）
if (Test-Path $lock) {
  $age = (Get-Date) - (Get-Item $lock).LastWriteTime
  if ($age.TotalMinutes -lt 10) { exit 0 }
}
Set-Content -Path $lock -Value (Get-Date -Format 's') -Encoding utf8
try {
  $st = Get-HubAlive
  if ($st.alive) { exit 0 }

  if ($st.listen -gt 0) {
    # 端口在但 health 不通 = 进程挂死，先杀掉再拉
    $pid8787 = (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
    if ($pid8787) {
      $p = Get-Process -Id $pid8787 -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -eq 'node') {
        Stop-Process -Id $pid8787 -Force
        Write-Log ('health 不通，杀掉 node PID ' + $pid8787)
      }
    }
    Start-Sleep -Seconds 2
  }

  $r1 = Start-Hub
  if ($r1) { Write-Log ('中枢未运行，已拉起 ' + $r1); exit 0 }

  Write-Log '第一次拉起未就绪，20 秒后重试'
  Start-Sleep -Seconds 20
  $r2 = Start-Hub
  if ($r2) { Write-Log ('重试拉起成功 ' + $r2); exit 0 }

  Write-Log 'FAIL 两次拉起都没起来，需要人工看 logs\server.out.log'
  exit 1
}
finally {
  Remove-Item $lock -Force -ErrorAction SilentlyContinue
}
