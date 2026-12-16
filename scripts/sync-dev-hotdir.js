/* 开发端固定目录热同步（出包即换版）
   背景：开发端用免安装形态跑在固定目录（默认 %USERPROFILE%\Apps\HongHub-Dev\win-unpacked），
         以前每出一版都要手动解压 + 手工保留 server\data，很麻烦。
   做法：把 dist 里最新的「鸿汇影免安装 X（开发端）.zip」解到临时目录，
         再把文件逐个覆盖到固定目录，但**跳过** server\data —— 采集库与配置原地不动。

   调用位置：package.json 的 pack / pack:release 末尾，出包完成即自动换版。
   退出码：0 = 已同步 / 无需同步；2 = 目录被占用（已写 pending）；1 = 失败
   环境变量：KH_DEV_HOTDIR（固定目录）、KH_DEV_HOTSKIP=1（本次跳过）
*/
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const HOT = process.env.KH_DEV_HOTDIR || path.join(os.homedir(), 'Apps', 'HongHub-Dev', 'win-unpacked');
const APP = path.join(HOT, 'resources', 'app');
const EXE = path.join(HOT, '鸿汇影桌面版.exe');
const STATE = path.join(DIST, 'dev-hotdir.json');
/* 这几个子树整体跳过：数据与用户配置不能跟着包走 */
const SKIP = ['resources\\app\\server\\data'];

function log(m) { console.log('[开发端热同步] ' + m); }
function writeState(o) {
  try { fs.writeFileSync(STATE, JSON.stringify(Object.assign({ at: new Date().toISOString() }, o), null, 2)); } catch (e) {}
}
function verNum(v) {
  const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}
function cmpVer(a, b) {
  const x = verNum(a), y = verNum(b);
  for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] - y[i]; }
  return 0;
}
function latestZip() {
  if (!fs.existsSync(DIST)) return '';
  const list = fs.readdirSync(DIST)
    .filter((n) => /^鸿汇影免安装 .*（开发端）\.zip$/.test(n))
    .map((n) => ({ n, t: fs.statSync(path.join(DIST, n)).mtimeMs, v: verNum(n) }))
    /* 按版本号从高到低（不再按修改时间：旧开发端包解压/复制后 mtime 可能更新，会把源码/热目录降级） */
    .sort((a, b) => (b.v[0] - a.v[0]) || (b.v[1] - a.v[1]) || (b.v[2] - a.v[2]));
  return list.length ? path.join(DIST, list[0].n) : '';
}
function readVer(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || ''; } catch (e) { return ''; }
}
/* 独占打开主程序：能打开 = 没在跑；打不开 = 正在运行（Windows 锁住 exe） */
function isRunning() {
  if (!fs.existsSync(EXE)) return false;
  try { const fd = fs.openSync(EXE, 'r+'); fs.closeSync(fd); return false; }
  catch (e) { return true; }
}
function unzipTo(zip, dst) {
  /* Windows PowerShell 5.1 的 ExtractToDirectory 只有两个参数，不能传 overwrite，目标必须为空目录 */
  const ps = 'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    "[System.IO.Compression.ZipFile]::ExtractToDirectory('" + zip.replace(/'/g, "''") + "', '" + dst.replace(/'/g, "''") + "')";
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'pipe' });
}
function copyTree(src, dst, rel) {
  let n = 0, skipped = 0;
  for (const it of fs.readdirSync(src, { withFileTypes: true })) {
    const r = rel ? rel + '\\' + it.name : it.name;
    if (SKIP.some((s) => r.toLowerCase() === s.toLowerCase() || r.toLowerCase().startsWith(s.toLowerCase() + '\\'))) { skipped++; continue; }
    const s = path.join(src, it.name), d = path.join(dst, it.name);
    if (it.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      const sub = copyTree(s, d, r);
      n += sub.n; skipped += sub.skipped;
    } else {
      try { fs.copyFileSync(s, d); n++; } catch (e) { log('覆盖失败（可忽略单文件）：' + r + ' · ' + e.code); }
    }
  }
  return { n, skipped };
}

(function main() {
  if (String(process.env.KH_DEV_HOTSKIP || '') === '1') { log('按 KH_DEV_HOTSKIP=1 跳过'); return; }
  if (!fs.existsSync(HOT)) { log('固定目录不存在，跳过：' + HOT); writeState({ ok: false, reason: 'no-hotdir' }); return; }

  const zip = latestZip();
  if (!zip) { log('dist 里没有开发端免安装包，跳过'); writeState({ ok: false, reason: 'no-zip' }); return; }

  /* 安全闸：包里版本低于当前源码版本时绝不覆盖热目录（热目录与源码有硬链接，覆盖会反向把源码降级） */
  const zipName0 = path.basename(zip);
  let rootVer = '';
  try { rootVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || ''; } catch (e) {}
  if (rootVer && cmpVer(zipName0, rootVer) < 0) {
    log('跳过：dist 最新开发端包 ' + zipName0 + ' 低于当前源码版本 ' + rootVer + '（不降级热目录）');
    writeState({ ok: false, reason: 'stale-zip', zip: zipName0, rootVersion: rootVer, hotdir: HOT });
    return;
  }

  const cur = readVer(APP);
  const zipName = path.basename(zip);

  if (isRunning()) {
    log('开发端正在运行，登记 pending：' + zipName + '（退出后再次出包或手动跑本脚本即生效）');
    writeState({ ok: false, reason: 'running', pending: zipName, current: cur, hotdir: HOT });
    process.exitCode = 2;
    return;
  }

  const tmp = path.join(os.tmpdir(), 'honghub-dev-unzip-' + Date.now());
  try {
    fs.mkdirSync(tmp, { recursive: true });
    unzipTo(zip, tmp);
    const src = path.join(tmp, 'win-unpacked');
    if (!fs.existsSync(src)) throw new Error('包内缺少 win-unpacked 目录');
    const r = copyTree(src, HOT, '');
    const now = readVer(APP);
    log('完成：' + (cur || '?') + ' → ' + (now || '?') + ' · 覆盖 ' + r.n + ' 个文件 · 保留数据 ' + r.skipped + ' 个子树 · ' + HOT);
    writeState({ ok: true, from: cur, to: now, zip: zipName, files: r.n, hotdir: HOT });
  } catch (e) {
    log('失败：' + (e.message || e));
    writeState({ ok: false, reason: 'failed', msg: String(e.message || e), pending: zipName, current: cur });
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
})();