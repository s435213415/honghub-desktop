<#
  自测用 · 启动桌面中枢（局域网模式，口令固定）
  用途：让开鸿设备能连上本机中枢，且口令每次不变，设备端只需配一次。
  用法：在 PowerShell 里执行  .\自测-启动中枢.ps1
        加 -Port 8787 可换端口；-Token 可换口令。
#>
param(
    [int]$Port = 8787,
    [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$serverDir = "C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop\server"

# 真实口令不写死：优先用 -Token 传入，未传则读本机 server\data\access-token.txt
if ([string]::IsNullOrWhiteSpace($Token)) {
    $tokFile = Join-Path $serverDir 'data\access-token.txt'
    if (Test-Path $tokFile) { $Token = (Get-Content $tokFile -Raw).Trim() }
    if ([string]::IsNullOrWhiteSpace($Token)) { $Token = 'TEST-0000-0000-0000' }
}

if (-not (Test-Path $serverDir)) { Write-Host "找不到中枢目录：$serverDir" -ForegroundColor Red; exit 1 }

# 固定口令 + 允许局域网访问（默认只绑 127.0.0.1 时设备永远连不上）
$env:KH_HOST = "0.0.0.0"
$env:KH_ACCESS_TOKEN = $Token
$env:PORT = "$Port"

# 打印本机可用网卡地址，设备端要填的就是它
$ips = Get-NetIPAddress -AddressFamily IPv4 |
       Where-Object { $_.IPAddress -notmatch '^127\.' -and $_.PrefixOrigin -ne 'WellKnown' } |
       Select-Object -ExpandProperty IPAddress

Write-Host ""
Write-Host "=== 鸿汇影中枢（自测模式）===" -ForegroundColor Cyan
Write-Host "监听端口 : $Port"
Write-Host "访问口令 : $Token"
Write-Host "设备端中枢地址（任选一个同网段的）：" -ForegroundColor Yellow
foreach ($ip in $ips) { Write-Host ("   http://{0}:{1}" -f $ip, $Port) -ForegroundColor Green }
Write-Host ""
Write-Host "提示：设备端在 设置 → 中枢地址 填上面的地址，设置 → 局域网访问口令 填口令，各点一次保存。" -ForegroundColor DarkGray
Write-Host "按 Ctrl+C 停止中枢。" -ForegroundColor DarkGray
Write-Host ""

Set-Location $serverDir
node server.js
