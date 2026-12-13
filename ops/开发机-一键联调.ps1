# 开发机一键联调（鸿汇影 / KaihongOS 真机）
#
# 作用：把这台 Windows 变成"开发机"，一条命令完成
#   1) 连上开鸿设备（hdc over TCP）
#   2) 确保桌面中枢在 0.0.0.0:8787 跑着，并打印局域网地址与访问口令
#   3) 出包（可选）+ 装机 + 启动
#
# 用法（在 PowerShell 7 里，任意目录）：
#   .\开发机-一键联调.ps1                     # 默认 dev 联调包，自动出包
#   .\开发机-一键联调.ps1 -Variant client     # 装客户版
#   .\开发机-一键联调.ps1 -NoBuild            # 不出包，直接装 dist 里现成的
#   .\开发机-一键联调.ps1 -StartHubOnly       # 只把中枢拉起来
#   .\开发机-一键联调.ps1 -Device 192.168.1.9:10178

[CmdletBinding()]
param(
  [string]$Device = '192.168.1.9:10178',
  [ValidateSet('client', 'dev')][string]$Variant = 'dev',
  [switch]$NoBuild,
  [switch]$StartHubOnly,
  [switch]$NoLaunch
)

$ErrorActionPreference = 'Stop'

$Repo   = 'C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop'
$Hdc    = 'C:\Users\admin\Desktop\软件开发工具\command-line-tools\sdk\26.0.1\toolchains\hdc.exe'
$TokenF = Join-Path $Repo 'server\data\access-token.txt'
$HapMap = @{
  client = @{ file = 'honghub-harmony.hap';     bundle = 'com.honghub.harmony' }
  dev    = @{ file = 'honghub-harmony-dev.hap'; bundle = 'com.honghub.harmony.dev' }
}

function Step($n, $t) { Write-Host ''; Write-Host "[$n] $t" -ForegroundColor Cyan }
function Ok($t)   { Write-Host "    ✓ $t" -ForegroundColor Green }
function Warn($t) { Write-Host "    ! $t" -ForegroundColor Yellow }
function Die($t)  { Write-Host "    ✗ $t" -ForegroundColor Red; exit 1 }

# ---------- 0. 工具链自检 ----------
Step 0 '工具链自检'
if (-not (Test-Path -LiteralPath $Hdc))    { Die "找不到 hdc：$Hdc" }
if (-not (Test-Path -LiteralPath $Repo))   { Die "找不到工程：$Repo" }
Ok "hdc        $Hdc"
Ok "工程       $Repo"
$nodeV = (& node -v) 2>$null
if (-not $nodeV) { Die 'PATH 里没有 node，装 Node 18+ 后重试' }
Ok "node       $nodeV"

# ---------- 1. 设备连接 ----------
Step 1 "连接设备 $Device"
$targets = (& $Hdc list targets) 2>$null
if ($targets -notmatch [regex]::Escape($Device)) {
  Warn "未在 hdc 列表里，尝试 tcp 连接…"
  & $Hdc tconn $Device | Out-Null
  Start-Sleep -Seconds 2
  $targets = (& $Hdc list targets) 2>$null
}
if ($targets -notmatch [regex]::Escape($Device)) {
  Die "连不上 $Device。检查：设备已开机 / 同一网段 / 开发者模式已开 / 设备侧 hdc 监听已开"
}
Ok "已连接 $Device"
$devType = (& $Hdc -t $Device shell 'param get const.product.devicetype') 2>$null
$devName = (& $Hdc -t $Device shell 'param get const.product.name') 2>$null
Ok ("设备       " + ($devName -replace '\s+', ' ') + ' / ' + ($devType -replace '\s+', ' '))

# ---------- 2. 中枢 ----------
Step 2 '桌面中枢（0.0.0.0:8787）'
$hubOk = $false
try {
  $r = Invoke-WebRequest "http://127.0.0.1:8787/api/capabilities?token=$((Get-Content -LiteralPath $TokenF -Raw).Trim())" -TimeoutSec 4 -UseBasicParsing
  $hubOk = ($r.StatusCode -eq 200)
} catch { $hubOk = $false }

if (-not $hubOk) {
  Warn '中枢没在跑，正在后台拉起…'
  $env:KH_HOST = '0.0.0.0'
  Start-Process -FilePath 'node' -ArgumentList 'server.js' `
    -WorkingDirectory (Join-Path $Repo 'server') -WindowStyle Hidden
  Start-Sleep -Seconds 4
  try {
    $r = Invoke-WebRequest "http://127.0.0.1:8787/api/capabilities?token=$((Get-Content -LiteralPath $TokenF -Raw).Trim())" -TimeoutSec 5 -UseBasicParsing
    $hubOk = ($r.StatusCode -eq 200)
  } catch { $hubOk = $false }
}
if (-not $hubOk) { Die '中枢没能起来（8787 被占？端口权限？看 server\data 下的日志）' }
$token = (Get-Content -LiteralPath $TokenF -Raw).Trim()
$lan = (Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.IPAddress -like '192.168.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
        Select-Object -First 1).IPAddress
if (-not $lan) { $lan = '192.168.1.5' }
Ok "中枢        http://${lan}:8787"
Ok "访问口令    $token"
Ok '设备端填：设置 → 中枢地址 = 上面这条；口令 = 上面这串'

if ($StartHubOnly) { Write-Host ''; Write-Host '中枢已就绪，按 -StartHubOnly 只做这一步。' -ForegroundColor Cyan; exit 0 }

# ---------- 3. 出包 ----------
$v = $HapMap[$Variant]
$hapPath = Join-Path $Repo ('dist\' + $v.file)
Step 3 "出包（$Variant）"
if ($NoBuild) {
  if (-not (Test-Path -LiteralPath $hapPath)) { Die "没有现成包：$hapPath（去掉 -NoBuild 重跑）" }
  Warn '按 -NoBuild 跳过构建，用现成包'
} else {
  Push-Location $Repo
  try {
    & node scripts/check-static.js 2>&1 | Select-Object -Last 2 | ForEach-Object { Write-Host "    $_" }
    & node scripts/hap-cli.js build $Variant 2>&1 | Select-Object -Last 2 | ForEach-Object { Write-Host "    $_" }
    if ($LASTEXITCODE -ne 0) { Die '出包失败' }
  } finally { Pop-Location }
}
if (-not (Test-Path -LiteralPath $hapPath)) { Die "产物不存在：$hapPath" }
$hap = Get-Item -LiteralPath $hapPath
$sha = (Get-FileHash -LiteralPath $hapPath -Algorithm SHA256).Hash.Substring(0, 16).ToLower()
Ok ("产物        " + $hap.Name + ' · ' + $hap.Length + ' B · sha256 ' + $sha + '…')

# ---------- 4. 装机 ----------
Step 4 "装机（$($v.bundle)）"
& $Hdc -t $Device shell "aa force-stop $($v.bundle)" | Out-Null
$out = (& $Hdc -t $Device install -r $hapPath) 2>&1 | Out-String
if ($out -notmatch 'successfully') { Die ("安装失败：" + $out.Trim()) }
Ok '已安装'

if (-not $NoLaunch) {
  & $Hdc -t $Device shell "aa start -b $($v.bundle) -a EntryAbility" | Out-Null
  Start-Sleep -Seconds 5
  Ok '已启动'
}

# ---------- 5. 验收清单 ----------
Step 5 '开发机验收清单（照着走一遍）'
@(
  '① 设备端运维条「中枢」显示你电脑的 192.168.x.x:8787，不是 127.0.0.1',
  '② 顶部黄色「部分云端内容未同步」横幅消失 = 中枢链路通',
  '③ 直播页点 CCTV-1 能出画；右上角标签是「直播主源」而不是「片源不可用」',
  '④ 连播 5 分钟画面不停（F8 起每 8 秒无新帧会自动原地重开）',
  '⑤ 声音连续、不一顿一顿（若顿，先确认是不是在看 8.8Mbps 的 CCTV-1）',
  '⑥ 问题页能看到诊断：冻结次数 / 拉黑片源 / 最近错误码'
) | ForEach-Object { Write-Host "    $_" }

Write-Host ''
Write-Host '开发机就绪。' -ForegroundColor Green
Write-Host "  中枢  http://${lan}:8787  口令 $token"
Write-Host "  设备  $Device  包 $($v.bundle)（$Variant）"
