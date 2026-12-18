#!/usr/bin/env node
'use strict';
require('./lib/platform').skipWindowsOnly('Windows exe 图标改写 (patch-exe-icon)');
/**
 * 固化 exe 图标改写（幂等）
 * --------------------------------------------------------------
 * 背景：package.json 里 "signAndEditExecutable": false —— 没有代码签名证书时，
 *       electron-builder 不会去编辑可执行文件资源段，于是 **exe 图标不会随构建更新**，
 *       每次都停留在首次构建写入的默认 Electron 图标，而且构建过程不报任何错。
 *       上一版是手工 rcedit 补的，一旦有人清了 dist/win-unpacked 重打就丢。
 *
 * 本脚本把这一步固化进出包链：按「exe sha256 + ico sha256」记录一次改写结果，
 * 重复调用直接跳过，不会反复膨胀资源段。
 *
 * 用法：
 *   node scripts/patch-exe-icon.js                       # 默认目标 dist/win-unpacked/鸿汇影桌面版.exe
 *   node scripts/patch-exe-icon.js --exe <path> --icon <path>
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXE = path.join(ROOT, 'dist', 'win-unpacked', '鸿汇影桌面版.exe');
const DEFAULT_ICON = path.join(ROOT, 'assets', 'icon.ico');
const STAMP = path.join(ROOT, 'dist', '.icon-patched.json');

function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function log(s) { console.log('[图标] ' + s); }

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function findRcedit() {
  const cands = [];
  const cache = process.env.ELECTRON_BUILDER_CACHE ||
    path.join(process.env.LOCALAPPDATA || process.env.APPDATA || '', 'electron-builder', 'Cache');
  const wcs = path.join(cache, 'winCodeSign');
  if (fs.existsSync(wcs)) {
    for (const d of fs.readdirSync(wcs).sort().reverse()) {
      for (const n of ['rcedit-x64.exe', 'rcedit.exe']) {
        const p = path.join(wcs, d, n);
        if (fs.existsSync(p)) cands.push(p);
      }
    }
  }
  cands.push(path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe'));
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

function main() {
  const exe = path.resolve(arg('exe', DEFAULT_EXE));
  const icon = path.resolve(arg('icon', DEFAULT_ICON));

  if (!fs.existsSync(exe)) { console.error('[图标] 目标 exe 不存在：' + exe); process.exit(1); }
  if (!fs.existsSync(icon)) { console.error('[图标] 图标不存在：' + icon); process.exit(1); }

  const exeShaBefore = sha(exe);
  const iconSha = sha(icon);
  /* 版本号也参与幂等判断：只改图标时代码换版本会漏更新属性 */
  const ver = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch (e) { return ''; } })();

  // 幂等：上次改写后 exe 的 sha 与当前一致，且图标与版本号未变 → 跳过
  // 注意比较的是「改写后」的 sha：改写前 sha 每轮都会变，用它判断永远不会命中。
  try {
    if (fs.existsSync(STAMP)) {
      const s = JSON.parse(fs.readFileSync(STAMP, 'utf8'));
      if (s.exeSha === exeShaBefore && s.iconSha === iconSha && (s.metaVer || '') === ver) {
        log('PASSED 已是最新图标与版本信息，跳过改写（' + path.basename(exe) + '）');
        return;
      }
    }
  } catch (e) { /* 标记损坏则照常改写 */ }

  const rcedit = findRcedit();
  if (!rcedit) {
    console.error('[图标] 未找到 rcedit（electron-builder 缓存缺失）');
    if (process.env.KH_CI === '1') {
      console.log('[图标] CI 下降级跳过 exe 图标固化：包内 icon.ico 已同步，功能不受影响');
      process.exit(0);
    }
    process.exit(1);
  }

  const sizeBefore = fs.statSync(exe).size;
  /* 1.7.105：只改图标不改属性时，免安装包里的主程序右键「属性 → 详细信息」还是 Electron 默认的
     Copyright (C) 2015 GitHub, Inc.，发给别人很扎眼。既然 rcedit 已经在手，顺手把版本信息一起写正。 */
  const metaArgs = [];
  if (ver) {
    metaArgs.push('--set-file-version', ver, '--set-product-version', ver);
  }
  for (const [k, v] of [
    ['ProductName', '鸿汇影桌面版'],
    ['CompanyName', 'HongHub'],
    ['FileDescription', '鸿汇影桌面版 · 本地影视播放器'],
    ['LegalCopyright', 'Copyright © 2026 HongHub'],
    ['InternalName', 'HongHub'],
    ['OriginalFilename', '鸿汇影桌面版.exe']
  ]) {
    metaArgs.push('--set-version-string', k, v);
  }
  /* rcedit 改写 200MB 级 exe 时会偶发 "Unable to commit changes"：杀软实时扫描或刚由
     electron-builder 写完的文件句柄还没释放。这是瞬时锁，不是构建错误——1.7.158 出包时
     就因此整条构建链中断过一次，手动重跑立刻通过。这里重试 3 次（2s/5s 退避），
     三次都失败才判定真失败。 */
  const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) {} };
  const RETRY_WAITS = [0, 2000, 5000];
  let r = null;
  for (let attempt = 0; attempt < RETRY_WAITS.length; attempt++) {
    if (RETRY_WAITS[attempt]) {
      console.error(`[图标] ${RETRY_WAITS[attempt] / 1000}s 后重试（第 ${attempt + 1}/${RETRY_WAITS.length} 次）`);
      sleepSync(RETRY_WAITS[attempt]);
    }
    r = spawnSync(rcedit, [exe, '--set-icon', icon, ...metaArgs], { encoding: 'utf8' });
    if (r.status === 0) {
      if (attempt > 0) console.error('[图标] 重试成功（原因为文件瞬时被占用）');
      break;
    }
    const msg = String(r.stderr || r.stdout || r.error || '').trim().slice(0, 160);
    console.error(`[图标] 第 ${attempt + 1} 次改写失败：${msg}`);
  }
  if (!r || r.status !== 0) {
    console.error('[图标] rcedit 连续 ' + RETRY_WAITS.length + ' 次失败，已放弃');
    console.error('[图标] 若 exe 正被运行中的进程占用，请先停止程序和本地服务再执行');
    process.exit(1);
  }

  const sizeAfter = fs.statSync(exe).size;
  const exeShaAfter = sha(exe);
  fs.mkdirSync(path.dirname(STAMP), { recursive: true });
  fs.writeFileSync(STAMP, JSON.stringify({
    exe: path.basename(exe),
    icon: path.relative(ROOT, icon),
    iconSha: iconSha,
    exeSha: exeShaAfter,
    exeShaBefore: exeShaBefore,
    sizeBefore: sizeBefore,
    sizeAfter: sizeAfter,
    metaVer: ver,
    at: new Date().toISOString()
  }, null, 2) + '\n');

  log('PASSED exe 图标与版本信息已改写  ' + path.basename(exe) +
    '  ' + sizeBefore + ' → ' + sizeAfter + ' B（+' + (sizeAfter - sizeBefore) + '）' + (ver ? ' · v' + ver : ''));
  log('rcedit: ' + rcedit);
}

main();
