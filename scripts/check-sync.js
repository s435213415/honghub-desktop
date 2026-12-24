#!/usr/bin/env node
'use strict';
/* 鸿汇影 · 两端一致性自检（出包前必跑）
   ---------------------------------------------------------------
   前端只有 app/ 一份源码，桌面端与开鸿 HAP 各自打包。一旦"改完只打了一端"，
   或产物命名错位，两端就会悄悄不一致 —— 2026-12-17 查到：HAP 里多 600 行注入、
   带进 296 KB 的 kh-app.js.bak，且通用名 honghub-harmony.hap 被商店净化版覆盖
   （bundle=com.honghub.store），按老习惯分发会装错包。

   ｜检查五件事
   1) 版本链：复用 scripts/version.js --check（7 处版本号是否同号）
   2) 产物命名：每个 .hap 的 bundleName 必须与文件名后缀对应
      （-store → com.honghub.store；-dev → com.honghub.harmony.dev；通用名 → com.honghub.harmony）
   3) HAP 内容：读最新且命名正确的 HAP，把 rawfile/www 与源码逐行比对
   4) 打包卫生：包内不许有 *.bak-*、*.map、*.log
   5) 商店版预期差异：KH_STORE 包会剔除内置站点/频道/解析器、改写接口示例，
      这些差异是合规预期，不判失败

   用法：node scripts/check-sync.js        （退出码 0=通过，1=有问题）
   选项：--dir  强制比对生成目录而不是 HAP
   */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const WWW = path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
const DIST = path.join(ROOT, 'dist');
const THRESHOLD = 5;
const STORE_EXPECT = ['kh-src.js', 'kh-config.js', 'kh-app.js', 'kh-core.js'];
const FORCE_DIR = process.argv.includes('--dir');

/* ---------- 极简 zip 读取（deflate/store，HAP 场景足够） ---------- */
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > Math.max(0, buf.length - 70000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const list = [];
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    list.push({ name, method, csize, lho });
    off += 46 + nlen + elen + clen;
  }
  return list;
}
function zipRead(buf, ent) {
  const lho = ent.lho;
  if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) return null;
  const nlen = buf.readUInt16LE(lho + 26);
  const elen = buf.readUInt16LE(lho + 28);
  const start = lho + 30 + nlen + elen;
  const data = buf.subarray(start, start + ent.csize);
  try { return ent.method === 0 ? data : zlib.inflateRawSync(data); } catch (e) { return null; }
}

function readLines(p) { try { return fs.readFileSync(p, 'utf8').split(/\r?\n/); } catch (e) { return null; } }
function diffLines(a, b) {
  const sa = new Set(a), sb = new Set(b);
  let onlyApp = 0, onlyWww = 0;
  a.forEach(function (l) { if (!sb.has(l)) onlyApp++; });
  b.forEach(function (l) { if (!sa.has(l)) onlyWww++; });
  return { onlyApp, onlyWww };
}
function fmtKB(n) { return (n / 1024).toFixed(1) + ' KB'; }
function expectBundle(name) {
  const n = name.toLowerCase();
  if (/-store/.test(n)) return 'com.honghub.store';
  if (/-dev/.test(n)) return 'com.honghub.harmony.dev';
  return 'com.honghub.harmony';
}

const problems = [];

/* ---------- 1) 版本链 ---------- */
console.log('== 1) 版本链（scripts/version.js --check）==');
try {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'version.js'), '--check'], { encoding: 'utf8', timeout: 30000 });
  String(out || '').split(/\r?\n/).filter(Boolean).slice(-3).forEach(function (l) { console.log('   ' + l); });
  if (/不一致|MISMATCH|✗/i.test(out)) problems.push('版本链不一致');
} catch (e) {
  const msg = String((e && (e.stdout || e.message)) || '').slice(0, 300);
  console.log('   ' + msg.replace(/\r?\n/g, '\n   '));
  problems.push('version.js --check 未通过');
}

/* ---------- 2) 产物命名 + 收集可用包 ---------- */
console.log('\n== 2) 产物命名（文件名 ↔ bundleName）==');
const haps = fs.existsSync(DIST)
  ? fs.readdirSync(DIST).filter(function (n) { return /\.hap$/i.test(n); })
      .map(function (n) { const p = path.join(DIST, n); let mt = 0; try { mt = fs.statSync(p).mtimeMs; } catch (e) {} return { name: n, path: p, mt }; })
      .sort(function (a, b) { return b.mt - a.mt; })
  : [];

const usable = [];
haps.forEach(function (h) {
  const buf = fs.readFileSync(h.path);
  const ents = zipEntries(buf) || [];
  const e = ents.filter(function (x) { return x.name === 'module.json'; })[0];
  let bundle = '?', vn = '?', vc = '?';
  if (e) {
    const t = zipRead(buf, e);
    if (t) {
      try {
        const j = JSON.parse(t.toString('utf8'));
        const a = j.app || {};
        bundle = a.bundleName || '?'; vn = a.versionName || '?'; vc = a.versionCode || '?';
      } catch (err) {}
    }
  }
  const want = expectBundle(h.name);
  const ok = bundle === want;
  console.log('   [' + (ok ? 'OK  ' : 'MISS') + '] ' + h.name.padEnd(26) + ' bundle=' + bundle + ' v' + vn + '/' + vc + (ok ? '' : '  ← 期望 ' + want));
  if (!ok) problems.push('产物命名不符：' + h.name + ' 实际 ' + bundle + '，应为 ' + want);
  h.bundle = bundle; h.versionName = vn; h.versionCode = vc;
  if (ok) usable.push(h);
});

/* ---------- 2.5) 产物不能互为硬链接 ----------
   1.7.158 踩过：honghub-harmony.hap 与 honghub-harmony-store.hap 共享 inode，
   resign 写 -store 名字时把通用名一起截断成了商店净化版。出包前必须一人一个 inode。

   2026-12-24 修正判据：Windows 上 NTFS 的 ino 是 64 位文件索引，取出后按 Number
   会超出 2^53 被截断，两个毫不相干的 HAP 会碰撞成同一个数（实测 honghub-harmony.hap
   与 kaihongcinema-harmony.hap 都变成 18295873486584270）→ 天天误报「互为硬链接」，
   真出问题时反而被当成已知噪音。改用 bigint 取 ino，并且 nlink<=1 直接跳过：
   链接数为 1 说明没有第二个名字指向这个文件，不可能是硬链接。 */
console.log('\n== 2.5) 产物 inode 独立性 ==');
const inoMap = {};
haps.forEach(function (h) {
  let st = null; try { st = fs.statSync(h.path, { bigint: true }); } catch (e) { return; }
  if (!st || !st.ino) return;
  if (typeof st.nlink === 'bigint' && st.nlink <= 1n) return;
  const k = String(st.ino);
  if (inoMap[k]) {
    console.log('   [FAIL] ' + inoMap[k] + ' ≡ ' + h.name + '（同一 inode）');
    problems.push('产物互为硬链接：' + inoMap[k] + ' 与 ' + h.name + ' 共享 inode，写一个会连带改另一个');
  } else inoMap[k] = h.name;
});
console.log('   ' + haps.length + ' 个 HAP / ' + (Object.keys(inoMap).length || haps.length) + ' 个独立文件');

/* ---------- 3) 内容比对 ---------- */
let source = null;
if (!FORCE_DIR && usable.length) {
  const h = usable[0];
  const buf = fs.readFileSync(h.path);
  const ents = zipEntries(buf) || [];
  const map = {};
  ents.forEach(function (e) { map[e.name] = e; });
  source = {
    label: 'HAP ' + h.name + '（' + new Date(h.mt).toLocaleString('zh-CN', { hour12: false }) + ' · ' + fmtKB(buf.length) + '）',
    read: function (n) { const e = map['resources/rawfile/www/' + n]; if (!e) return null; const d = zipRead(buf, e); return d ? d.toString('utf8') : null; },
    junk: ents.map(function (e) { return e.name; }).filter(function (n) { return /\.bak[-.]|\.bak$|\.map$|\.log$/i.test(n); })
  };
}
if (!source) {
  if (!fs.existsSync(WWW)) {
    console.log('\n== 3) 内容同步 ==\n   ⚠ dist 下没有合规 HAP，生成目录也不存在（还没打过包）');
  } else {
    source = {
      label: '生成目录 rawfile/www（未找到合规 HAP）',
      read: function (n) { try { return fs.readFileSync(path.join(WWW, n), 'utf8'); } catch (e) { return null; } },
      junk: fs.readdirSync(WWW).filter(function (n) { return /\.bak[-.]|\.bak$|\.map$|\.log$/i.test(n); })
    };
  }
}

if (source) {
  const isStore = /window\.KH_STORE\s*=\s*true/.test(source.read('index.html') || '');
  console.log('\n== 3) 内容同步（app/ → ' + source.label + '）==');
  console.log('   版本类型：' + (isStore ? '商店纯净版（内置站点/频道/解析器已剔除）' : '完整版'));

  const names = fs.readdirSync(APP)
    .filter(function (n) { return /\.(html|js|css)$/i.test(n) && !/\.bak-/i.test(n); })
    .sort();

  names.forEach(function (n) {
    const a = readLines(path.join(APP, n));
    const textB = source.read(n);
    if (!a) return;
    if (textB == null) { console.log('   [MISS] ' + n + ' 包内缺这个文件'); problems.push('包内缺 ' + n); return; }
    const b = textB.split(/\r?\n/);
    const d = diffLines(a, b);
    const total = d.onlyApp + d.onlyWww;
    const expected = isStore && STORE_EXPECT.indexOf(n) >= 0;
    const st = total <= THRESHOLD ? 'OK' : (expected ? 'INFO' : 'DIFF');
    console.log('   [' + st.padEnd(4) + '] ' + n.padEnd(20) + ' 本地 ' + a.length + ' 行 / 包内 ' + b.length + ' 行 · 差异 ' + total +
      '（本地独有 ' + d.onlyApp + '，包内独有 ' + d.onlyWww + '）· ' + fmtKB(fs.statSync(path.join(APP, n)).size) + ' vs ' + fmtKB(Buffer.byteLength(textB)) + (expected ? ' · 商店净化预期' : ''));
    if (st === 'DIFF') problems.push(n + ' 未同步（差异 ' + total + ' 行）');
  });

  console.log('\n== 4) 打包卫生 ==');
  if (!source.junk.length) console.log('   干净');
  source.junk.forEach(function (n) { console.log('   [JUNK] ' + n); problems.push('包内含杂物：' + n); });
}

/* ---------- 结论 ---------- */
console.log('\n== 结论 ==');
if (!problems.length) {
  console.log('   ✅ 两端一致、版本同号、产物命名正确、打包干净，可以出包');
  process.exit(0);
}
problems.forEach(function (p) { console.log('   ✗ ' + p); });
console.log('\n   处理：改完源码 → npm run pack（桌面）→ node scripts/build-store-hap.js（商店 HAP）');
console.log('         或 python harmony/build_hap.py（侧载完整 HAP），再跑本脚本直到全 OK。');
process.exit(1);