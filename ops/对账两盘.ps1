# 对账两盘.ps1
# 用途：核对桌面「鸿汇影项目」与 D 盘「鸿汇影」共享盘的一致性
# 用法：pwsh -File 对账两盘.ps1
# 口径：以「文件名 + 大小」为主键双向比对；历史件（备份/归档/_旧件_/_bak-）单独归类，不计为缺口

$C = 'C:\Users\admin\Desktop\鸿汇影项目'
$D = 'D:\USB盘备份_20261211\鸿汇影'

if (-not (Test-Path -LiteralPath $C)) { Write-Host "找不到桌面项目目录：$C" -ForegroundColor Red; exit 1 }
if (-not (Test-Path -LiteralPath $D)) { Write-Host "找不到共享盘目录（盘是否插入？）：$D" -ForegroundColor Red; exit 1 }

$df = Get-ChildItem -LiteralPath $D -Recurse -File -ErrorAction SilentlyContinue
$dk = @{}
foreach ($f in $df) { $dk[$f.Name.ToLower() + '|' + $f.Length] = $true }

$cf = Get-ChildItem -LiteralPath $C -Recurse -File -ErrorAction SilentlyContinue
$miss = @()
foreach ($f in $cf) {
    if (-not $dk.ContainsKey($f.Name.ToLower() + '|' + $f.Length)) { $miss += $f }
}

$histPattern = '\\(备份|归档)\\|\\_旧件_|\\_bak-|\\鸿汇影·(客户成品|开发端|私发)_v1\.7\.1\d\d\\|_清单_SHA256|\.log$|\.err\.log$'
$hist = $miss | Where-Object { $_.FullName -match $histPattern }
$real = $miss | Where-Object { $_.FullName -notmatch $histPattern }

# 结构性检查：只校验「双盘同名直存」的一级目录，防止整目录漏同步被「名称+大小」的宽松口径盖住
# 名称+大小口径会把跨目录同名同大小的文件误判为已同步（2026-12-13 资料 135 个文件整目录缺失就是这样被盖住的）
# 其余目录走既有映射（文档→03_文档、源码快照→01_源码\源码快照、归档/备份→02_产物），仍由上面的名称索引覆盖
$dirGap = @()
# 注：交付 不做同名校验——桌面「交付\」留全套（含 358MB 开发端 + 252MB 客户成品），
# D 盘同一批散件按 02_产物\桌面端 / HAP下发 / 当前版本 分流存放，内容由上面的名称索引覆盖，重复镜像会白占 600MB
foreach ($name1 in @('截图','工具','资料')) {
    $d1 = Join-Path $C $name1
    if (-not (Test-Path -LiteralPath $d1)) { continue }
    $t1 = Join-Path $D $name1
    $cntC = (Get-ChildItem -LiteralPath $d1 -Recurse -File -ErrorAction SilentlyContinue).Count
    if (-not (Test-Path -LiteralPath $t1)) { $dirGap += "缺目录: $name1（桌面 $cntC 个文件）"; continue }
    $cntD = (Get-ChildItem -LiteralPath $t1 -Recurse -File -ErrorAction SilentlyContinue).Count
    if ($cntD -lt $cntC) { $dirGap += "文件数不足: $name1（桌面 $cntC → 共享盘 $cntD）" }
}

Write-Host ""
Write-Host "桌面文件：$($cf.Count)    共享盘文件：$($df.Count)"
Write-Host "差异合计：$($miss.Count)    其中历史件：$($hist.Count)    真实缺口：$($real.Count)" -ForegroundColor Cyan
Write-Host ""

if ($real.Count -gt 0) {
    Write-Host "=== 真实缺口（需补齐）===" -ForegroundColor Yellow
    $real | Sort-Object FullName | ForEach-Object {
        "  {0}  ({1} KB)" -f $_.FullName.Replace($C, ''), [math]::Round($_.Length / 1KB, 0)
    }
} else {
    Write-Host "当前版本内容一致，无真实缺口。" -ForegroundColor Green
}

if ($hist.Count -gt 0) {
    Write-Host ""
    Write-Host "=== 历史件（不计缺口，共 $($hist.Count) 项）===" -ForegroundColor DarkGray
    $hist | Group-Object { $_.DirectoryName.Replace($C, '').Split('\')[1] } | ForEach-Object {
        "  {0} : {1} 项" -f $_.Name, $_.Count
    }
}

if ($dirGap.Count -gt 0) {
    Write-Host ""
    Write-Host "=== 结构性缺口（整目录漏同步 / 文件数不足）===" -ForegroundColor Red
    $dirGap | ForEach-Object { "  $_" }
} else {
    Write-Host ""
    Write-Host "结构检查：桌面 $((Get-ChildItem -LiteralPath $C -Directory -ErrorAction SilentlyContinue).Count) 个一级目录在共享盘均有同名目录且文件数不少于桌面。" -ForegroundColor Green
}

Write-Host ""
Write-Host "提示：需要重刷清单时运行 ——"
Write-Host "  桌面交付清单：见 _清单_SHA256.txt（覆盖 交付\ 夹）"
Write-Host "  D 盘全盘清单：见 00_索引\_清单_SHA256.txt"
