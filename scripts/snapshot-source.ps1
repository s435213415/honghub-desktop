# 生成源码快照 zip（排除 node_modules / dist / releases / 构建缓存）
param(
  [string]$Src = "C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop",
  [string]$OutDir = "C:\Users\admin\Desktop\鸿汇影项目\源码快照",
  [string]$Ver = "1.7.125"
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$stamp = Get-Date -Format 'yyyy-MM-dd_HHmm'
$name = "鸿汇影·源码_v$Ver`_$stamp.zip"
$zipPath = Join-Path $OutDir $name
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

$skipDirs = @('node_modules','dist','releases','.git','.cache','.tmp','temp','out','build-tmp','.gradle','oh_modules','.hvigor')
$skipExt  = @('.log','.zip','.exe','.blockmap','.msi','.7z','.rar')

$srcLen = $Src.TrimEnd('\').Length + 1
$files = Get-ChildItem -LiteralPath $Src -Recurse -File -Force | Where-Object {
  $rel = $_.FullName.Substring($srcLen)
  $parts = $rel -split '\\'
  $bad = $false
  foreach ($d in $skipDirs) { if ($parts -contains $d) { $bad = $true; break } }
  if ($bad) { $false }
  elseif ($skipExt -contains $_.Extension.ToLower()) { $false }
  else { $true }
}

$zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
try {
  foreach ($f in $files) {
    $rel = "honghub-src/" + $f.FullName.Substring($srcLen).Replace('\','/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $rel, 'Optimal') | Out-Null
  }
} finally { $zip.Dispose() }

$i = Get-Item -LiteralPath $zipPath
$h = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
"源码快照: $zipPath"
"文件数: $($files.Count)  大小: $($i.Length) B ({0:N2} MB)  SHA256前16: {1}" -f ($i.Length/1MB), $h.Substring(0,16)
"$h  $name" | Set-Content -LiteralPath ($zipPath + '.sha256') -Encoding ASCII
