<#
  鸿汇影 · 源码自动同步（本机工程 → 共享盘 D:）
  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File 源码自动同步.ps1             # 只镜像源码
    powershell -NoProfile -ExecutionPolicy Bypass -File 源码自动同步.ps1 -Snapshot    # 镜像 + 有改动就打个源码快照 zip
  说明：
    - 纯 .NET 逐文件比对复制（长度 + 修改时间），不依赖 robocopy，中文路径稳；
    - 共享盘没插、源码目录不在 → 记一行日志后安静退出；
    - 单实例锁，定时任务重叠时后一轮直接让路；
    - 只在真有新增 / 更新 / 清理时写日志，平时不刷屏。
#>
param([switch]$Snapshot)

$Src     = 'C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop'
$Root    = 'D:\USB盘备份_20261211\鸿汇影'
$Dst     = Join-Path $Root '01_源码\honghub-src'
$LogDir  = Join-Path $Root '00_索引'
$Log     = Join-Path $LogDir '_自动同步日志.txt'
$SnapDir = Join-Path $Root '01_源码\源码快照'
$ExclTop = @('node_modules','dist','releases','logs','.git','__pycache__','.kh-dev-hap-build','.kh-build-tmp','.bak_103','.bak_104','.bak_samples_1.7.102')
$utf8    = New-Object System.Text.UTF8Encoding($false)

function Write-SyncLog([string]$msg) {
  try {
    if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    [System.IO.File]::AppendAllText($Log, $line + "`r`n", $utf8)
  } catch { }
}

function Test-Excluded([string]$relPath) {
  $top = ($relPath -split '[\\/]')[0]
  if ($ExclTop -contains $top) { return $true }
  if ($relPath -match '\.log$') { return $true }
  return $false
}

if (-not (Test-Path -LiteralPath $Dst)) { Write-SyncLog '跳过：共享盘 D 盘未就绪'; exit 0 }
if (-not (Test-Path -LiteralPath $Src)) { Write-SyncLog "跳过：源码目录不存在 $Src"; exit 0 }

$lockPath = Join-Path $env:TEMP 'honghub-src-sync.lock'
try { $lock = [System.IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
catch { exit 0 }

try {
  $srcFiles = @(Get-ChildItem -LiteralPath $Src -Recurse -File -Force -ErrorAction SilentlyContinue |
                Where-Object { -not (Test-Excluded $_.FullName.Substring($Src.Length + 1)) })

  $rel = @{}
  foreach ($f in $srcFiles) { $rel[$f.FullName.Substring($Src.Length + 1).ToLower()] = $f }

  $copied = 0; $failed = 0
  foreach ($f in $srcFiles) {
    $r = $f.FullName.Substring($Src.Length + 1)
    $target = Join-Path $Dst $r
    $need = $true
    if (Test-Path -LiteralPath $target) {
      $ti = Get-Item -LiteralPath $target -Force
      if ($ti.Length -eq $f.Length -and [math]::Abs(($ti.LastWriteTimeUtc - $f.LastWriteTimeUtc).TotalSeconds) -lt 3) { $need = $false }
    }
    if ($need) {
      try {
        $td = [System.IO.Path]::GetDirectoryName($target)
        if (-not (Test-Path -LiteralPath $td)) { New-Item -ItemType Directory -Path $td -Force | Out-Null }
        Copy-Item -LiteralPath $f.FullName -Destination $target -Force -ErrorAction SilentlyContinue
        $copied++
      } catch { $failed++ }
    }
  }

  $deleted = 0
  $dstFiles = @(Get-ChildItem -LiteralPath $Dst -Recurse -File -Force -ErrorAction SilentlyContinue)
  foreach ($d in $dstFiles) {
    $r = $d.FullName.Substring($Dst.Length + 1)
    if (-not $rel.ContainsKey($r.ToLower())) {
      try { Remove-Item -LiteralPath $d.FullName -Force; $deleted++ } catch { }
    }
  }

  if ($copied -or $deleted -or $failed) {
    $parts = @()
    if ($copied) { $parts += "更新 $copied 个" }
    if ($deleted) { $parts += "清理 $deleted 个" }
    if ($failed) { $parts += "失败 $failed 个" }
    Write-SyncLog ('已同步：' + ($parts -join ' · '))
  }

  # ---- 文档 / 验证报告同步（1.7.158 起追加）--------------------------------
  # 原来只镜像 01_源码，03_文档 全靠手动拷，导致 12-05 以后的新报告一直没进共享盘。
  # 这里只做增量复制：源有新的/变大的就拷过去，D 盘已有的一律不删（03_文档 是人工
  # 整理好的目录树，删错就找不回来了）。备份文件（*.bak*）不参与同步。
  $docJobs = @(
    @{ Src = 'C:\Users\admin\Desktop\鸿汇影项目\验证';  Dst = Join-Path $Root '03_文档\02_报告';        Ext = @('.txt','.md','.png','.zip') },
    @{ Src = 'C:\Users\admin\Desktop\鸿汇影·文档资料';  Dst = Join-Path $Root '03_文档\鸿汇影·文档资料'; Ext = @('.txt','.md','.html','.xlsx','.pdf','.docx') }
  )
  $docCopied = 0
  foreach ($j in $docJobs) {
    if (-not (Test-Path -LiteralPath $j.Src)) { continue }
    if (-not (Test-Path -LiteralPath $j.Dst)) { New-Item -ItemType Directory -Path $j.Dst -Force | Out-Null }
    $docFiles = @(Get-ChildItem -LiteralPath $j.Src -File -Force -ErrorAction SilentlyContinue |
                  Where-Object { $j.Ext -contains $_.Extension -and $_.Name -notlike '*.bak*' })
    foreach ($f in $docFiles) {
      $t = Join-Path $j.Dst $f.Name
      $need = $true
      if (Test-Path -LiteralPath $t) {
        $ti = Get-Item -LiteralPath $t -Force
        if ($ti.Length -eq $f.Length -and [math]::Abs(($ti.LastWriteTimeUtc - $f.LastWriteTimeUtc).TotalSeconds) -lt 3) { $need = $false }
      }
      if ($need) {
        try { Copy-Item -LiteralPath $f.FullName -Destination $t -Force -ErrorAction Stop; $docCopied++ } catch { }
      }
    }
  }
  if ($docCopied) { Write-SyncLog "文档已同步：更新 $docCopied 个" }

  if ($Snapshot) {
    if (-not (Test-Path -LiteralPath $SnapDir)) { New-Item -ItemType Directory -Path $SnapDir -Force | Out-Null }
    $last = Get-ChildItem -LiteralPath $SnapDir -Filter '鸿汇影·源码_*.zip' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $newest = $srcFiles | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $last -or ($newest -and $newest.LastWriteTime -gt $last.LastWriteTime)) {
      $ver = 'unknown'
      try { $ver = (Get-Content -LiteralPath (Join-Path $Src 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch { }
      $name = '鸿汇影·源码_v{0}_{1}_{2}.zip' -f $ver, (Get-Date -Format 'yyyy-MM-dd'), (Get-Date -Format 'HHmm')
      $out  = Join-Path $SnapDir $name
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $zip = [System.IO.Compression.ZipFile]::Open($out, 'Create')
      try {
        foreach ($f in $srcFiles) {
          $r = $f.FullName.Substring($Src.Length + 1)
          $null = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $f.FullName, ($r -replace '\\','/'), [System.IO.Compression.CompressionLevel]::Optimal)
        }
      } finally { $zip.Dispose() }
      $h  = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLower()
      $mb = [math]::Round((Get-Item -LiteralPath $out).Length / 1MB, 2)
      [System.IO.File]::WriteAllText($out + '.sha256', "$h  $name`r`n", $utf8)
      Write-SyncLog ("已打源码快照 {0}（{1} MB · sha256 {2}）" -f $name, $mb, $h.Substring(0, 12))
    }
  }
} catch {
  Write-SyncLog ('异常：' + $_.Exception.Message)
} finally {
  $lock.Close()
  Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
}
exit 0
