#!/usr/bin/env node
'use strict';
/* 告警证据门禁（2026-12-18 立）
   ---------------------------------------------------------------
   背景：VC++ 运行库那条自检是 100% 误报 —— 本程序纯 JS + Electron，
   包内 .node 原生模块 0 个、二进制引用命中 0，而干净 Win11 默认不带那三个
   DLL，于是每台新客户机首启必看红条。

   规则（详见根目录 AGENTS.md 第 1 节）：boot-check.js 里每条 warn/block
   都必须在下面 REGISTRY 里登记，并写清「为什么它该报警」。没登记就出包
   失败。新增告警 = 必须先解释清楚证据，不能凭感觉加。

   这个脚本只做一件事：把「凭感觉加告警」变成「加不进去」。
   运行：node scripts/check-alert-evidence.js
   退出码 0 = 通过，1 = 有未登记告警。 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TARGET = path.join(ROOT, 'boot-check.js');

/* 每条登记都要回答：干净系统上会不会命中？命中时功能真的坏吗？
   只写「理论上可能」的，一律降级成 info，不许待在这里。 */
const REGISTRY = {
  ARCH32: {
    level: 'block',
    why: '32 位系统物理上跑不了 64 位程序，命中即不可用，无歧义',
    cleanSystemHits: true,
    functionBreaks: true
  },
  ARM64: {
    level: 'warn',
    why: 'Windows on ARM 走模拟层，能装但启动与解码偏慢、个别解码器缺失，属真实风险',
    cleanSystemHits: false,
    functionBreaks: false
  },
  WINOLD: {
    level: 'block',
    why: 'Electron 45 所用 Chromium 的 API 下限是 Win10 1809(build 17763)，低于此版本启动即崩',
    cleanSystemHits: false,
    functionBreaks: true
  },
  MEDIA: {
    level: 'warn',
    why: 'N 版/精简版缺 mfplat 等媒体组件时确实「有画面没声音」或一点播放就报错，装 Media Feature Pack 可修',
    cleanSystemHits: false,
    functionBreaks: true
  },
  POLICY: {
    level: 'warn',
    why: 'AppLocker / SRP 会静默拦掉未签名程序，表现就是双击没反应；判据要求真的配了规则才算命中',
    cleanSystemHits: false,
    functionBreaks: true
  },
  NOWRITE: {
    level: 'warn',
    why: '数据目录不可写会让设置、收藏、历史全部存不住，退出即丢',
    cleanSystemHits: false,
    functionBreaks: true
  }
  /* 已删除，且不得再以 warn/block 形式加回：
     VCRT —— 缺 VC++ 运行库。探测值保留在 facts.vc / 诊断报告里，
     但 required 恒为 false。理由见 electron-main.js 与 AGENTS.md 第 1 节。 */
};

function fail(msg) {
  console.error('  [ERR ] ' + msg);
  process.exitCode = 1;
}

function ok(msg) {
  console.log('  [OK  ] ' + msg);
}

function main() {
  console.log('=== 告警证据门禁 ===');
  if (!fs.existsSync(TARGET)) {
    fail('找不到 boot-check.js：' + TARGET);
    return;
  }
  const src = fs.readFileSync(TARGET, 'utf8');

  /* 抓所有 add('warn'|'block', 'CODE', ...) */
  const re = /add\(\s*'(warn|block)'\s*,\s*'([A-Z0-9_]+)'/g;
  const found = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    found.push({ level: m[1], code: m[2], index: m.index });
  }

  if (!found.length) {
    ok('没有 warn/block 级告警（异常，但不算失败）');
    return;
  }

  const seen = new Set();
  let bad = 0;
  for (const it of found) {
    const reg = REGISTRY[it.code];
    if (!reg) {
      bad++;
      fail('未登记告警 ' + it.code + '（' + it.level + '）—— 先在 scripts/check-alert-evidence.js 的 REGISTRY 里写清证据，或降级为 info');
      continue;
    }
    if (reg.level !== it.level) {
      bad++;
      fail(it.code + ' 登记级别是 ' + reg.level + '，代码里却是 ' + it.level);
      continue;
    }
    if (!reg.why || reg.why.length < 12) {
      bad++;
      fail(it.code + ' 的登记理由太短，等于没写');
      continue;
    }
    if (!seen.has(it.code)) {
      ok(it.code + '（' + it.level + '）已登记：' + reg.why.slice(0, 42) + (reg.why.length > 42 ? '…' : ''));
      seen.add(it.code);
    }
  }

  /* VC++ 那条的回归保护：不允许再以 warn/block 出现 */
  if (/add\(\s*'(warn|block)'\s*,\s*'VCRT'/.test(src)) {
    fail('VCRT 告警被重新引入 —— 本程序不依赖 VC++ 运行库，见 AGENTS.md 第 1 节');
    bad++;
  } else {
    ok('VCRT 未以 warn/block 形式出现（符合预期）');
  }

  console.log(bad ? ('\n结论：' + bad + ' 处不合规，出包已阻止') : '\n结论：通过');
  if (bad) process.exitCode = 1;
}

main();