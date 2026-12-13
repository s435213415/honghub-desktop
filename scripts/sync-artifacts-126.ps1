# 鸿汇影 · 本轮产物对齐（1.7.125 · 分集/编码提示）
# 把 dist 五件复制到桌面 4 处 + 共享盘 3 处，并重写 .sha256
$ErrorActionPreference = 'Stop'
$p = "C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop"
$ver = "1.7.125"

$clientHap = "$p\dist\HongHubMovie.hap"
$devHap    = "$p\dist\HongHubMovie-dev.hap"
$setup     = "$p\dist\client\鸿汇影桌面版 Setup $ver.exe"
$zip       = "$p\dist\client\鸿汇影免安装 $ver.zip"
$devExe    = "$p\dist\鸿汇影桌面版 开发端 $ver.exe"

$targets = @(
  @{ kind = 'client'; dir = "C:\Users\admin\Desktop\鸿汇影·客户成品_v$ver" },
  @{ kind = 'dev';    dir = "C:\Users\admin\Desktop\鸿汇影·开发端_v$ver" },
  @{ kind = 'hap';    dir = "C:\Users\admin\Desktop\鸿汇影项目\交付\HAP下发" },
  @{ kind = 'desk';   dir = "C:\Users\admin\Desktop\鸿汇影项目\交付\桌面端" },
  @{ kind = 'client'; dir = "D:\USB盘备份_20261211\鸿汇影\02_产物\鸿汇影·客户成品_v$ver" },
  @{ kind = 'dev';    dir = "D:\USB盘备份_20261211\鸿汇影\02_产物\鸿汇影·开发端_v$ver" },
  @{ kind = 'hap';    dir = "D:\USB盘备份_20261211\鸿汇影\02_产物\HAP下发" }
)

function Put($src, $dir, $name) {
  $dst = Join-Path $dir $name
  Copy-Item -LiteralPath $src -Destination $dst -Force
  $h = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLower()
  $len = (Get-Item -LiteralPath $dst).Length
  "$h  $name" | Set-Content -LiteralPath ($dst + '.sha256') -Encoding ASCII
  "  $dir\$name  $len B  $($h.Substring(0,12))"
}

foreach ($t in $targets) {
  if (-not (Test-Path -LiteralPath $t.dir)) { "跳过（不存在）：" + $t.dir; continue }
  "";"=== $($t.dir) ==="
  switch ($t.kind) {
    'client' {
      Put $clientHap $t.dir "HongHubMovie.hap"
      Put $clientHap $t.dir "honghub-harmony.hap"
      Put $setup $t.dir ("鸿汇影桌面版 Setup " + $ver + ".exe")
      Put $zip $t.dir ("鸿汇影免安装 " + $ver + ".zip")
    }
    'dev' {
      Put $devExe $t.dir ("鸿汇影桌面版 开发端 " + $ver + ".exe")
      Put $devHap $t.dir "HongHubMovie-dev.hap"
      Put $devHap $t.dir "honghub-harmony-dev.hap"
      Put $clientHap $t.dir "HongHubMovie.hap"
    }
    'hap' {
      Put $clientHap $t.dir "HongHubMovie.hap"
      Put $devHap $t.dir "HongHubMovie-dev.hap"
    }
    'desk' {
      Put $setup $t.dir ("鸿汇影桌面版 Setup " + $ver + ".exe")
      Put $zip $t.dir ("鸿汇影免安装 " + $ver + ".zip")
      Put $devExe $t.dir ("鸿汇影桌面版 开发端 " + $ver + ".exe")
    }
  }
}
""
"完成。"
