<#
  自测用 · 一条命令把客户端部署到开鸿设备并截图
  做的事：连设备 → 装客户端 HAP → 启动 → 截图回本机 → 打印包信息
  用法：
    .\自测-部署设备.ps1                       # 用默认客户端包
    .\自测-部署设备.ps1 -Device 192.168.1.9:10178
    .\自测-部署设备.ps1 -Hap "D:\某个新包.hap" -NoInstall   # 只重启+截图
#>
param(
    [string]$Device = "192.168.1.9:10178",
    [string]$Hap = "C:\Users\admin\Desktop\鸿汇影项目\交付\HAP下发\HongHubMovie-121.hap",
    [string]$Bundle = "com.honghub.harmony",
    [string]$Ability = "EntryAbility",
    [switch]$NoInstall
)

$ErrorActionPreference = "Stop"
$hdc = "C:\Users\admin\Desktop\软件开发工具\command-line-tools\sdk\26.0.1\toolchains\hdc.exe"
$shotDir = "C:\Users\admin\Desktop\鸿汇影项目\截图"
if (-not (Test-Path $hdc)) { Write-Host "找不到 hdc：$hdc" -ForegroundColor Red; exit 1 }
New-Item -ItemType Directory -Force -Path $shotDir | Out-Null

Write-Host "[1/4] 连接设备 $Device ..." -ForegroundColor Cyan
& $hdc tconn $Device | Out-Null
$targets = & $hdc list targets
if ($targets -notmatch [regex]::Escape($Device)) {
    Write-Host "设备未就绪。检查：设备开机、开发者模式、与电脑同一网段。" -ForegroundColor Red
    & $hdc list targets
    exit 1
}
Write-Host "      已连接" -ForegroundColor Green

if (-not $NoInstall) {
    Write-Host "[2/4] 安装 $([System.IO.Path]::GetFileName($Hap)) ..." -ForegroundColor Cyan
    if (-not (Test-Path $Hap)) { Write-Host "找不到 HAP：$Hap" -ForegroundColor Red; exit 1 }
    & $hdc -t $Device install -r $Hap
} else {
    Write-Host "[2/4] 跳过安装" -ForegroundColor DarkGray
}

Write-Host "[3/4] 启动 $Bundle ..." -ForegroundColor Cyan
& $hdc -t $Device shell aa start -b $Bundle -a $Ability | Out-Null
Start-Sleep -Seconds 4

Write-Host "[4/4] 截图 ..." -ForegroundColor Cyan
$stamp = Get-Date -Format "MMdd_HHmmss"
$local = Join-Path $shotDir ("部署_{0}.jpeg" -f $stamp)
& $hdc -t $Device shell snapshot_display -f /data/local/tmp/deploy.jpeg | Out-Null
& $hdc -t $Device file recv /data/local/tmp/deploy.jpeg $local | Out-Null

Write-Host ""
Write-Host "=== 完成 ===" -ForegroundColor Cyan
Write-Host "截图：$local" -ForegroundColor Green
Write-Host "设备当前状态："
& $hdc -t $Device shell aa dump -l | Select-String "mission name|bundle name|state #" | Select-Object -First 6
