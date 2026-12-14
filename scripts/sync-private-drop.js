#!/usr/bin/env node
/**
 * sync-private-drop.js
 * 把「私发测试」取件口同步到当前版本：重建硬链接 + 刷新校验值与版本号。
 *
 * 用法：
 *   node scripts/sync-private-drop.js            # 用 交付\当前版本 里的版本
 *   node scripts/sync-private-drop.js --dry      # 只看会做什么
 *
 * 做的事：
 *   1. 读 交付\当前版本\release.json 拿版本号
 *   2. 清掉 01/02 子夹里的旧文件，按当前版本重建 NTFS 硬链接（不占双份空间）
 *   3. 重算 sha256，重写 校验值.txt
 *   4. 把 话术.txt / 这个夹子是什么.txt 里的版本号刷成本版
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const DRY = process.argv.includes('--dry');

const PROJECT_DELIVERY = path.join(os.homedir(), 'Desktop', '鸿汇影项目', '交付');
const CUR = path.join(PROJECT_DELIVERY, '当前版本');
const DROP = path.join(os.homedir(), 'Desktop', '鸿汇影·私发测试');
const WIN_DIR = path.join(DROP, '01_发给 Windows 测试者');
const DEV_DIR = path.join(DROP, '02_发给开鸿设备测试者');

function die(msg) {
  console.error('[失败] ' + msg);
  process.exit(1);
}
function log(msg) {
  console.log(msg);
}

function sha256(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}

function readVersion() {
  // 以当前版本目录里 Setup 文件名解析为准（最不容易过期）
  const files = fs.readdirSync(CUR);
  const exe = files.find((f) => /^鸿汇影桌面版 Setup \d+\.\d+\.\d+\.exe$/.test(f));
  if (exe) return exe.match(/(\d+\.\d+\.\d+)/)[1].replace(/\.exe$/, '');
  // 退回 release.json（注意字段是 versionName）
  const rj = path.join(CUR, 'release.json');
  if (fs.existsSync(rj)) {
    const j = JSON.parse(fs.readFileSync(rj, 'utf8'));
    const v = j.versionName || j.version || j.appVersion;
    if (v) return String(v).replace(/^v/i, '');
  }
  die('无法确定版本号：当前版本目录里没有 Setup 也没有可用 release.json');
}

function findInCur(patterns, label) {
  const files = fs.readdirSync(CUR);
  for (const p of patterns) {
    const hit = files.find((f) => p.test(f));
    if (hit) return path.join(CUR, hit);
  }
  die('当前版本里找不到' + label + '：' + patterns.map(String).join(' | '));
}

function clearDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = fs.lstatSync(p);
    if (st.isDirectory()) continue;
    if (!DRY) fs.unlinkSync(p);
    log('  删旧：' + f);
  }
}

function link(src, destName, destDir) {
  const dest = path.join(destDir, destName);
  if (fs.existsSync(dest)) {
    if (!DRY) fs.unlinkSync(dest);
  }
  if (!DRY) fs.linkSync(src, dest);
  log('  链接：' + destName + '  ←  ' + path.basename(src) + ' (' + fs.statSync(src).size.toLocaleString() + ' B)');
  return dest;
}

function main() {
  if (!fs.existsSync(CUR)) die('找不到交付当前版本目录：' + CUR);
  const ver = readVersion();
  log('=== 私发同步 ===  目标版本 v' + ver);

  const setup = findInCur([new RegExp('^鸿汇影桌面版 Setup ' + ver + '\\.exe$'), /^鸿汇影桌面版 Setup .*\.exe$/], '客户 Setup');
  const zip = findInCur([new RegExp('^鸿汇影免安装 ' + ver + '\\.zip$'), /^鸿汇影免安装 .*\.zip$/], '免安装 zip');
  const hap = findInCur([/^HongHubMovie\.hap$/], '客户 HAP');

  fs.mkdirSync(WIN_DIR, { recursive: true });
  fs.mkdirSync(DEV_DIR, { recursive: true });

  log('[1] 清空旧件');
  clearDir(WIN_DIR);
  clearDir(DEV_DIR);

  log('[2] 重建硬链接');
  link(setup, '鸿汇影桌面版 Setup ' + ver + '.exe', WIN_DIR);
  link(zip, '（可选）鸿汇影免安装 ' + ver + '.zip', WIN_DIR);
  link(hap, 'HongHubMovie.hap', DEV_DIR);

  log('[3] 客户下载说明（硬链接回源）');
  const readme = path.join(CUR, '客户下载说明.txt');
  if (fs.existsSync(readme)) link(readme, '客户下载说明.txt', DROP);

  if (DRY) {
    log('（--dry 模式，未写文件）');
    return;
  }

  log('[4] 重写校验值.txt');
  const rows = [
    ['鸿汇影桌面版 Setup ' + ver + '.exe', setup],
    ['HongHubMovie.hap', hap],
    ['鸿汇影免安装 ' + ver + '.zip（可选形态）', zip],
  ];
  const lines = ['鸿汇影 v' + ver + ' · 私发测试件校验值', '生成时间：' + new Date().toISOString().slice(0, 10), ''];
  for (const [name, p] of rows) {
    lines.push(name);
    lines.push('  ' + fs.statSync(p).size.toLocaleString('en-US') + ' 字节');
    lines.push('  ' + sha256(p));
    lines.push('');
  }
  lines.push('校验：certutil -hashfile "文件名" SHA256');
  fs.writeFileSync(path.join(DROP, '校验值.txt'), lines.join('\n') + '\n', 'utf8');

  log('[5] 刷文本里的版本号');
  for (const f of ['发给测试者的话术.txt', '这个夹子是什么.txt']) {
    const p = path.join(DROP, f);
    if (!fs.existsSync(p)) continue;
    let s = fs.readFileSync(p, 'utf8');
    const before = s;
    s = s.replace(/(鸿汇影(?:桌面版)?\s*(?:Setup\s*)?1\.\d+\.\d+)/g, (m) => m.replace(/1\.\d+\.\d+$/, ver));
    s = s.replace(/(免安装\s+)1\.\d+\.\d+/g, (_, a) => a + ver);
    s = s.replace(/(本版\s+)1\.\d+\.\d+/g, (_, a) => a + ver);
    s = s.replace(/(鸿汇影\s+)1\.\d+\.\d+(\s*测试版)/g, (_, a, b) => a + ver + b);
    if (s !== before) {
      fs.writeFileSync(p, s, 'utf8');
      log('  ' + f + ' → v' + ver);
    }
  }

  log('=== 完成：私发夹已是 v' + ver + ' ===');
  log('00_取件口：' + DROP);
}

main();