# 鸿汇影 · 一键抓日志（设备端 + 中枢 + 前端上报）
# 用法：pwsh -File ops\抓日志.ps1          # 全量
#       pwsh -File ops\抓日志.ps1 -NoDevice  # 不连设备
param(
  [switch]$NoDevice,
  [string]$Device = '192.168.1.9:10178',
  [string]$Hub = 'http://127.0.0.1:8787'
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$outDir = Join-Path $root "logs\诊断_$stamp"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$hdc = 'C:\Users\admin\Desktop\软件开发工具\command-line-tools\sdk\26.0.1\toolchains\hdc.exe'

function Say($m) { Write-Host "  $m" }

# 1) 设备端 hilog
if (-not $NoDevice) {
  if (Test-Path -LiteralPath $hdc) {
    Say '设备端 hilog 导出中…'
    $raw = & $hdc -t $Device shell "hilog -x" 2>&1
    $raw | Set-Content -LiteralPath (Join-Path $outDir 'device-hilog-all.txt') -Encoding utf8
    $raw | Select-String -Pattern 'JSAPP' | ForEach-Object { $_.Line } |
      Set-Content -LiteralPath (Join-Path $outDir 'device-jsapp.txt') -Encoding utf8
    $raw | Select-String -Pattern 'crash|Crash|Fault|SIGSEGV|uncaught|Uncaught|E A03d00' | ForEach-Object { $_.Line } |
      Set-Content -LiteralPath (Join-Path $outDir 'device-errors.txt') -Encoding utf8
    Say ("hilog {0} 行 / JS 输出 {1} 行 / 异常 {2} 行" -f `
      ($raw | Measure-Object).Count,
      (Get-Content -LiteralPath (Join-Path $outDir 'device-jsapp.txt') -ErrorAction SilentlyContinue | Measure-Object).Count,
      (Get-Content -LiteralPath (Join-Path $outDir 'device-errors.txt') -ErrorAction SilentlyContinue | Measure-Object).Count)
    # 设备信息
    & $hdc -t $Device shell "param get const.product.model; param get const.ohos.apiversion" 2>&1 |
      Set-Content -LiteralPath (Join-Path $outDir 'device-info.txt') -Encoding utf8
    foreach ($b in @('com.honghub.harmony', 'com.honghub.harmony.dev')) {
      & $hdc -t $Device shell "bm dump -n $b" 2>&1 | Select-String -Pattern 'versionName|versionCode' |
        ForEach-Object { "$b  $($_.Line.Trim())" } |
        Add-Content -LiteralPath (Join-Path $outDir 'device-info.txt') -Encoding utf8
    }
    # 现场截图
    & $hdc -t $Device shell "snapshot_display -f /data/local/tmp/_diag.jpeg" 2>&1 | Out-Null
    & $hdc -t $Device file recv /data/local/tmp/_diag.jpeg (Join-Path $outDir 'device-screen.jpeg') 2>&1 | Out-Null
  } else { Say "找不到 hdc：$hdc" }
} else { Say '已跳过设备端' }

# 2) 中枢在线状态
try {
  Invoke-RestMethod -Uri "$Hub/api/diagnose" -TimeoutSec 10 | ConvertTo-Json -Depth 8 |
    Set-Content -LiteralPath (Join-Path $outDir 'hub-diagnose.json') -Encoding utf8
  Say '中枢诊断已保存'
} catch { Say "中枢诊断取不到：$($_.Exception.Message)" }

# 3) 中枢本地记录
$data = Join-Path $root 'server\data'
foreach ($f in @('issues.json', 'issues-log.jsonl', 'reports-2026-12-14.jsonl', 'vod-fetch.log',
                 'vod-collect.log', 'manifest-precheck.log', 'catalog-cycle.json')) {
  $p = Join-Path $data $f
  if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $outDir -Force }
}
foreach ($f in @('hub-start.log', 'hub-start.err.log')) {
  $p = Join-Path $root $f
  if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $outDir -Force }
}
# 当日上报按日期兜底
Get-ChildItem -LiteralPath $data -Filter 'reports-*.jsonl' -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending | Select-Object -First 2 |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $outDir -Force }

# 4) 打 zip
$zip = Join-Path $root "logs\鸿汇影诊断包_$stamp.zip"
Compress-Archive -Path (Join-Path $outDir '*') -DestinationPath $zip -Force
$size = (Get-Item -LiteralPath $zip).Length
Say ("打包完成：{0} · {1:N1} KB" -f $zip, ($size / 1KB))
Remove-Item -LiteralPath $outDir -Recurse -Force
Write-Output $zip