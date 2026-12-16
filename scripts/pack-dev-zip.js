#!/usr/bin/env node
'use strict';
/* 鸿汇影 · 开发端热替换包（打 zip）
   背景：开发端固定目录热同步（sync-dev-hotdir.js）和桌面「更新开发端」都只认
        dist 里的「鸿汇影免安装 <ver>（开发端）.zip」；而这张 zip 以前只在
        build-exe.js 里打，走 publish-flow 发版时根本不产出，于是开发端会一直
        停在旧版（实测 1.7.142–1.7.145 都没有开发端包，开发端卡在 1.7.141）。
   做法：直接拿 dist\win-unpacked（electron-builder 的解包产物）打包，命名与
        buildPortableZip 完全一致，几秒完成，可安全挂进发布流程。
   用法：node scripts/pack-dev-zip.js [--force]
   退出码：0 = 已生成或已存在；1 = 失败
*/
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const UNPACKED = path.join(DIST, 'win-unpacked');
const FORCE = process.argv.includes('--force');

function log(m) { console.log('[开发端包] ' + m); }

function ver() {
  try { return JSON.parse(fs.readFileSync(path.join(UNPACKED, 'resources', 'app', 'package.json'), 'utf8')).version || ''; }
  catch (e) { return ''; }
}

const v = ver();
if (!v) { log('dist\\win-unpacked 不存在或读不到版本，跳过（先跑 build-exe）'); process.exit(1); }

const zip = path.join(DIST, '鸿汇影免安装 ' + v + '（开发端）.zip');
if (fs.existsSync(zip) && !FORCE) { log('已存在，跳过：' + path.basename(zip)); process.exit(0); }

/* 1.7.151 双通道：开发端包内写 edition.json channel=dev，客户版包写 private/store。
   有了它，开发端即便用 --client 启动也只会查 /remote-manifest-dev.json，
   不会被客户版清单覆盖成成品包（反过来客户机也不会吃 dev 清单）。 */
const edPath = path.join(UNPACKED, 'resources', 'app', 'edition.json');
let edBackup = null;
try {
  if (fs.existsSync(edPath)) edBackup = fs.readFileSync(edPath);
  fs.writeFileSync(edPath, JSON.stringify({ schema: 1, edition: 'dev', channel: 'dev', version: v, issuedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
} catch (e) { log('写 edition.json 失败（不影响打包）：' + (e && e.message)); }

const seven = [
  path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
  path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'ia32', '7za.exe')
].find((p) => fs.existsSync(p));

let ok = false;
if (seven) {
  const r = spawnSync(seven, ['a', '-tzip', '-mx=5', '-bso0', '-bsp0', zip, UNPACKED], { stdio: 'ignore' });
  ok = r.status === 0;
}
if (!ok) {
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const ps = 'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    '[System.IO.Compression.ZipFile]::CreateFromDirectory(' + q(UNPACKED) + ',' + q(zip) +
    ',[System.IO.Compression.CompressionLevel]::Optimal,$false)';
  if (fs.existsSync(psExe)) {
    const r = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' });
    ok = r.status === 0;
  }
}

if (!ok || !fs.existsSync(zip)) {
  try { if (edBackup) fs.writeFileSync(edPath, edBackup); else if (fs.existsSync(edPath)) fs.unlinkSync(edPath); } catch (e) {}
  log('打包失败：' + zip);
  process.exit(1);
}
/* 打完把 edition.json 还原/删掉：dist\win-unpacked 是共享产物，别把 dev 标记留在里面 */
try { if (edBackup) fs.writeFileSync(edPath, edBackup); else if (fs.existsSync(edPath)) fs.unlinkSync(edPath); } catch (e) {}
const mb = (fs.statSync(zip).size / 1024 / 1024).toFixed(1);
log('已生成 ' + v + ' · ' + path.basename(zip) + ' · ' + mb + ' MB（含 edition.json：通道 dev）');

/* 顺带产一份 dist/remote-manifest-dev.json：中枢的 /remote-manifest-dev.json 就指着它。
   开发版的自动更新走本机 dist（dev-auto-update.js），所以这里只写通道与版本，
   故意不给公网下载地址——避免把开发端包当成客户包发出去。 */
try {
  let base = {};
  try { base = JSON.parse(fs.readFileSync(path.join(DIST, 'remote-manifest.json'), 'utf8')) || {}; } catch (e) { base = {}; }
  const dev = {
    schema: 1, channel: 'dev',
    versionName: v,
    versionCode: base.versionCode || null,
    generatedAt: new Date().toISOString(),
    note: '开发版通道：更新走本机 dist / 交付夹的开发端包，不提供公网下载'
  };
  fs.writeFileSync(path.join(DIST, 'remote-manifest-dev.json'), JSON.stringify(dev, null, 2) + '\n', 'utf8');
  log('已写 dist/remote-manifest-dev.json（channel=dev · ' + v + '）');
} catch (e) { log('写 dev 清单失败（不影响打包）：' + (e && e.message)); }
process.exit(0);