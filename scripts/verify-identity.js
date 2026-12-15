#!/usr/bin/env node
/* 鸿汇影 · 包身份校验（1.7.141 · 台账 #79）
   --------------------------------------------------------------
   为什么要有这一步：客户版与开发端在界面上几乎一样，只有包身份不同——
   HAP 的 bundleName、exe 的 CLIENT_ONLY、版本号。以前发错包只能靠人眼看哈希，
   2026-12 就出过一次「客户 HAP 实际是 .dev 身份」的情况。

   本脚本只读校验，不需要先打包，跑一次就能确认「现在这套产物是什么身份」：
     1) dist 下每个 .hap 的 bundleName 是否和文件名说的一致；
     2) harmony/AppScope/app.json5 的身份与版本号是否与 package.json 对齐；
     3) 客户版产物哈希是否与 dist/client 指纹文件一致（交付夹有没有被换过）；
     4) 工作区 electron-main.js 的 CLIENT_ONLY 是否已还原成 false
        （打包脚本会把 win-unpacked 改成客户态，忘了还原就会出现"开发端其实是客户版"）。

   退出码：0 全部通过 / 1 有失败项 / 2 环境缺失无法校验。
   用法：node scripts/verify-identity.js [--json]
*/
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const JSON_OUT = process.argv.includes('--json');

const result = { ok: true, checkedAt: new Date().toISOString(), items: [] };

function add(level, name, detail, fix) {
  result.items.push({ level, name, detail, fix: fix || '' });
  if (level === 'fail') result.ok = false;
}

function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (e) {
    return '';
  }
}

/* ---- 最小 zip 读取：.hap 就是 zip，只需要取出 module.json ----
   不引第三方依赖（项目里没有 unzip 库，Windows 也没有 unzip 命令）。 */
function readZipEntry(buf, wantName) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (name === wantName || name.endsWith('/' + wantName)) {
      const lh = localOff;
      if (buf.readUInt32LE(lh) !== 0x04034b50) return null;
      const lNameLen = buf.readUInt16LE(lh + 26);
      const lExtraLen = buf.readUInt16LE(lh + 28);
      const dataStart = lh + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(dataStart, dataStart + compSize);
      try {
        if (method === 0) return data;
        if (method === 8) return zlib.inflateRawSync(data);
      } catch (e) { return null; }
      return null;
    }
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return null;
}

function hapBundleName(file) {
  try {
    const buf = fs.readFileSync(file);
    const raw = readZipEntry(buf, 'module.json');
    if (!raw) return { err: '包内找不到 module.json' };
    const j = JSON.parse(raw.toString('utf8'));
    const app = (j && j.app) || {};
    const mod = (j && j.module) || {};
    return {
      bundleName: String(app.bundleName || ''),
      versionName: String(app.versionName || mod.versionName || ''),
      versionCode: String(app.versionCode || mod.versionCode || '')
    };
  } catch (e) {
    return { err: String((e && e.message) || e) };
  }
}

/* ---- 1) HAP 身份 ---- */
const HAP_EXPECT = [
  { file: 'HongHubMovie.hap', bundle: 'com.honghub.harmony', label: '客户 HAP' },
  { file: 'HongHubMovie-dev.hap', bundle: 'com.honghub.harmony.dev', label: '开发端 HAP' },
  { file: 'HongHubMovie-store.hap', bundle: 'com.honghub.store', label: '商店 HAP' }
];

let pkg = {};
try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch (e) {}

for (const h of HAP_EXPECT) {
  const f = path.join(DIST, h.file);
  if (!fs.existsSync(f)) { add('skip', h.label, 'dist 下没有 ' + h.file + '（可能本版没出这个变体）'); continue; }
  const r = hapBundleName(f);
  if (r.err) { add('fail', h.label, h.file + ' 读不出来：' + r.err, '确认 HAP 是完整包（重新 hap:build）'); continue; }
  if (r.bundleName !== h.bundle) {
    add('fail', h.label + ' 身份不对',
      h.file + ' 的 bundleName 是 ' + (r.bundleName || '(空)') + '，应为 ' + h.bundle,
      '检查 harmony/AppScope/app.json5 的 bundleName 后重新出包');
  } else if (pkg.version && r.versionName && r.versionName !== pkg.version) {
    /* 商店变体不是每版都重出，落后只提醒；客户/开发端落后说明出包漏了，算失败 */
    const lv = h.bundle === 'com.honghub.store' ? 'warn' : 'fail';
    add(lv, h.label + ' 版本号不一致',
      h.file + ' 是 ' + r.versionName + '，package.json 是 ' + pkg.version,
      '跑一次 version:sync 或重新 hap:build');
  } else {
    add('ok', h.label, h.file + ' · ' + r.bundleName + ' · v' + (r.versionName || '?') + ' #' + (r.versionCode || '?'));
  }
}

/* ---- 2) 鸿蒙工程身份（决定下一次客户 HAP 会是什么身份） ---- */
try {
  const appJson = fs.readFileSync(path.join(ROOT, 'harmony', 'AppScope', 'app.json5'), 'utf8');
  const bn = (appJson.match(/bundleName"?\s*:\s*['"]([^'"]+)['"]/) || [])[1] || '';
  const vn = (appJson.match(/versionName"?\s*:\s*['"]([^'"]+)['"]/) || [])[1] || '';
  if (bn === 'com.honghub.harmony.dev') {
    add('warn', '鸿蒙工程当前是开发端身份',
      'harmony/AppScope/app.json5 = ' + bn + '，直接出客户 HAP 会得到 .dev 身份包',
      '出客户 HAP 前改成 com.honghub.harmony（或让 hap:build 按变体自动切）');
  } else if (bn !== 'com.honghub.harmony') {
    add('fail', '鸿蒙工程身份异常', 'harmony/AppScope/app.json5 = ' + (bn || '(空)'), '应为 com.honghub.harmony');
  } else if (pkg.version && vn && vn !== pkg.version) {
    add('warn', '鸿蒙工程版本号落后', 'app.json5 = ' + vn + '，package.json = ' + pkg.version, '跑 version:sync 对齐');
  } else {
    add('ok', '鸿蒙工程身份', bn + ' · v' + (vn || '?'));
  }
} catch (e) {
  add('skip', '鸿蒙工程身份', '读不到 harmony/AppScope/app.json5：' + ((e && e.message) || e));
}

/* ---- 3) 客户版产物哈希 vs 指纹文件 ---- */
for (const arch of ['x64', 'arm64']) {
  const fpFile = path.join(DIST, 'client', '.client-build-' + arch + '.json');
  if (!fs.existsSync(fpFile)) { add('skip', '客户版指纹 ' + arch, '没有 .client-build-' + arch + '.json'); continue; }
  let fp = {};
  try { fp = JSON.parse(fs.readFileSync(fpFile, 'utf8')); } catch (e) { add('fail', '客户版指纹 ' + arch, '指纹文件读不出来'); continue; }
  if (pkg.version && fp.version && fp.version !== pkg.version) {
    add('skip', '客户版指纹 ' + arch + ' 陈旧', '指纹是 v' + fp.version + '，当前 v' + pkg.version + '（本版没出 ' + arch + ' 包）');
    continue;
  }
  const parts = [['setup', fp.setup], ['zip', fp.zip]];
  for (const [kind, meta] of parts) {
    if (!meta || !meta.file) continue;
    const f = path.join(DIST, 'client', meta.file);
    if (!fs.existsSync(f)) { add('fail', '客户版产物缺失', meta.file + ' 不在 dist/client（指纹里有、文件没了）', '重新 pack'); continue; }
    const h = sha256(f);
    if (h !== meta.sha256) {
      add('fail', '客户版产物被替换过', meta.file + ' 哈希与指纹不一致', '重新 pack，或更新指纹后再发');
    } else {
      add('ok', '客户版 ' + kind + ' ' + arch, meta.file + ' · ' + h.slice(0, 12) + '… · ' + (meta.size || '').toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' B');
    }
  }
}

/* ---- 4) 工作区 CLIENT_ONLY 是否已还原 ---- */
try {
  const em = fs.readFileSync(path.join(ROOT, 'electron-main.js'), 'utf8');
  const m = em.match(/const CLIENT_ONLY = (true|false);/);
  if (!m) add('warn', '工作区 CLIENT_ONLY', 'electron-main.js 里没找到 CLIENT_ONLY 定义', '检查是否被改名');
  else if (m[1] === 'true') add('fail', '工作区被改成客户态', 'electron-main.js 现在是 CLIENT_ONLY = true', '打包脚本忘了还原：改回 false 再提交');
  else add('ok', '工作区 CLIENT_ONLY', 'false（开发端）');
} catch (e) {
  add('skip', '工作区 CLIENT_ONLY', '读不到 electron-main.js');
}

/* ---- 输出 ---- */
if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const icon = { ok: '✓', warn: '!', fail: '✗', skip: '-' };
  console.log('包身份校验 · ' + (pkg.version ? 'v' + pkg.version : ''));
  console.log('');
  for (const it of result.items) {
    console.log(' ' + (icon[it.level] || '?') + ' ' + it.name + ' — ' + it.detail);
    if (it.fix && it.level !== 'ok') console.log('     → ' + it.fix);
  }
  const bad = result.items.filter((i) => i.level === 'fail').length;
  const warn = result.items.filter((i) => i.level === 'warn').length;
  console.log('');
  console.log(result.ok ? (warn ? '通过，但有 ' + warn + ' 项提醒' : '全部通过') : '有 ' + bad + ' 项失败，先处理再发版');
}

process.exit(result.ok ? 0 : 1);