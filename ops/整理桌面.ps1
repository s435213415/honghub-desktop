# 鸿汇影 - 桌面自动归类
# 规则：桌面根出现「鸿汇影·开发端_vX.Y.Z」「鸿汇影·客户成品_vX.Y.Z」-> 当前版本进「交付\当前版本」，其余进「归档\桌面旧版本_日期」；
#       过期的开发端快捷方式进「归档\桌面旧版本_日期\_快捷方式」。幂等：没有可动的就什么都不做。
$ErrorActionPreference = 'Stop'
$desk = [Environment]::GetFolderPath('Desktop')
$proj = Join-Path $desk '鸿汇影项目'
$log  = Join-Path $proj '工具\整理桌面.log'
function W($m){ $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m; Add-Content -Path $log -Value $line -Encoding UTF8 }
if(-not (Test-Path $proj)){ exit 0 }

# 当前版本：优先工程 package.json，其次交付\当前版本里的最大版本号
$ver = $null
$pj = 'C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop\package.json'
if(Test-Path $pj){ try{ $ver = (Get-Content $pj -Raw | ConvertFrom-Json).version }catch{} }
if(-not $ver){
  $curDir = Join-Path $proj '交付\当前版本'
  if(Test-Path $curDir){
    $vs = Get-ChildItem $curDir -Directory | ForEach-Object { if($_.Name -match '_v(\d+\.\d+\.\d+)$'){ [version]$Matches[1] } } | Sort-Object -Unique
    if($vs){ $ver = ($vs | Select-Object -Last 1).ToString() }
  }
}
if(-not $ver){ W '跳过：无法确定当前版本'; exit 0 }

$cur = Join-Path $proj '交付\当前版本'
$old = Join-Path $proj ('归档\桌面旧版本_' + (Get-Date -Format 'yyyy-MM-dd'))
$lnkOld = Join-Path $old '_快捷方式'

$moved = 0
foreach($d in Get-ChildItem $desk -Directory | Where-Object { $_.Name -match '^鸿汇影·(开发端|客户成品)_v(\d+\.\d+\.\d+)$' }){
  $dver = $Matches[2]
  if($dver -eq $ver){
    if(-not (Test-Path $cur)){ New-Item -ItemType Directory -Path $cur -Force | Out-Null }
    $t = Join-Path $cur $d.Name
    if(Test-Path $t){ W ('保留桌面（目标已存在）: ' + $d.Name); continue }
    Move-Item $d.FullName $t; W ('当前版本 -> 交付\当前版本 : ' + $d.Name); $moved++
  } else {
    if(-not (Test-Path $old)){ New-Item -ItemType Directory -Path $old -Force | Out-Null }
    $t = Join-Path $old $d.Name
    if(Test-Path $t){ W ('保留桌面（归档已存在）: ' + $d.Name); continue }
    Move-Item $d.FullName $t; W ('归档 -> ' + (Split-Path $old -Leaf) + ' : ' + $d.Name); $moved++
  }
}

foreach($f in Get-ChildItem $desk -File -Filter '*.lnk' | Where-Object { $_.Name -match '^鸿汇影·开发端 (\d+\.\d+\.\d+)\.lnk$' }){
  if($Matches[1] -eq $ver){ continue }
  if(-not (Test-Path $lnkOld)){ New-Item -ItemType Directory -Path $lnkOld -Force | Out-Null }
  Move-Item $f.FullName (Join-Path $lnkOld $f.Name) -Force; W ('过期快捷方式归档: ' + $f.Name); $moved++
}

if($moved -eq 0){ W ('无需整理（当前版本 ' + $ver + '）') } else { W ('本次整理 ' + $moved + ' 项（当前版本 ' + $ver + '）') }
