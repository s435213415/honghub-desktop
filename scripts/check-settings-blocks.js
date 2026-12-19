#!/usr/bin/env node
'use strict';
/* 设置页区块回归门禁。
   背景：1.7.160 之前设置页只显示「网络与更新」一块，其余 5 块（版本状态 / 环境自检 /
   备份恢复 / 中枢地址 / 定时关闭）全部不渲染。根因是 kh-core.js 设置分支里一处三元
   运算符缺括号：`a + b + (function(){...})() ? '' : '...'`，因为 + 优先级高于 ?:，
   前面的整串拼接被当成条件，非空字符串恒为真，于是整个 845 行拼接返回 ''。
   不抛错、语法也合法，所以只有真渲染才能发现。
   本脚本用真实浏览器渲染设置页，双 UA（开鸿 ArkWeb / 桌面）各查 6 块是否都在，
   并校验软渲染按钮的平台裁剪。没有可用浏览器时按跳过处理，不阻断出包。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const URL = process.env.KH_URL || 'http://127.0.0.1:8787/';
const BLOCKS = ['setNet', 'setVer', 'setBoot', 'setBak', 'setHub', 'setMisc'];
const UA_HAP = 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6 Mobile';
const UA_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';

function findBrowser() {
  const cands = [
    process.env.KH_BROWSER_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium', '/usr/bin/google-chrome'
  ].filter(Boolean);
  return cands.find(p => { try { return fs.existsSync(p); } catch (e) { return false; } }) || null;
}

(async () => {
  const exe = findBrowser();
  let playwright;
  try { playwright = require('playwright-core'); } catch (e) { playwright = null; }
  if (!exe || !playwright) {
    console.log('  [跳过] 设置页区块回归：本机没有可用的浏览器或 playwright-core');
    process.exit(0);
  }

  const browser = await playwright.chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const fails = [];
  try {
    for (const [label, ua, expectSoftGpu] of [['开鸿 ArkWeb', UA_HAP, 0], ['桌面', UA_WIN, 1]]) {
      const ctx = await browser.newContext({ userAgent: ua, viewport: { width: 1440, height: 2200 } });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', e => errs.push(String(e && e.message || e)));
      await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2200);
      const r = await page.evaluate((ids) => {
        try { window.state.view = 'settings'; window.render(); } catch (e) { return { err: String(e && e.message || e) }; }
        const got = {};
        ids.forEach(i => { const el = document.getElementById(i); got[i] = el ? ((el.textContent || '').replace(/\s+/g, ' ').trim().length) : 0; });
        return { got, softGpu: document.getElementById('khSoftGpu') ? 1 : 0 };
      }, BLOCKS);
      await ctx.close();

      if (r.err) { fails.push(label + '：render 抛错 ' + r.err); continue; }
      const missing = BLOCKS.filter(id => !(r.got[id] > 0));
      if (missing.length) fails.push(label + '：缺失区块 ' + missing.join(',') + '（各块字数 ' + JSON.stringify(r.got) + '）');
      if (r.softGpu !== expectSoftGpu) fails.push(label + '：软渲染按钮期望 ' + expectSoftGpu + ' 实际 ' + r.softGpu + '（平台裁剪错了）');
      if (errs.length) fails.push(label + '：pageerror ' + errs.length + ' 条 ' + errs[0].slice(0, 120));
      if (!missing.length && r.softGpu === expectSoftGpu && !errs.length) {
        console.log('  [通过] 设置页区块（' + label + '）：6 块齐全，软渲染按钮 ' + r.softGpu);
      }
    }
  } finally {
    await browser.close();
  }

  if (fails.length) {
    console.log('  [失败] 设置页区块回归：');
    fails.forEach(f => console.log('    - ' + f));
    process.exit(1);
  }
  console.log('  [通过] 设置页区块回归（双端 6 块 + 平台裁剪）');
})().catch(e => {
  console.error('  [失败] 设置页区块回归异常：' + (e && e.message || e));
  process.exit(1);
});