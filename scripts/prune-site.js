#!/usr/bin/env node
'use strict';
/* 下载站历史版本保留策略（1.7.200）。
   背景：C:\Users\admin\HongHubServer\site\honghub 之前堆了 52 个版本、12.94GB，
   每个版本都是完整一套包（Setup + 免安装 + 三变体 HAP，约 250–290MB），
   C 盘长期被占满。dist-prune / prune-and-archive 只管 dist，没人管这里。

   规则：按版本号倒序保留最近 KEEP 个（默认 5 = 当前版 + 上一版 + 3 个体验版），
   private 目录（内部测试包）永远不删。默认 dry-run，--apply 才真删。

   用法：
     node scripts/prune-site.js                  # 只看会删什么
     node scripts/prune-site.js --apply          # 真删，保留 4 个
     node scripts/prune-site.js --apply --keep=6 # 保留 6 个
     KH_SITE_HONGHUB=D:\site\honghub 覆盖目录
*/
const fs = require('fs');
const path = require('path');

const SITE = process.env.KH_SITE_HONGHUB || 'C:\\Users\\admin\\HongHubServer\\site\\honghub';
const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const keepArg = argv.find(function (a) { return a.indexOf('--keep=') === 0; });
const KEEP = Math.max(2, Number(keepArg ? keepArg.split('=')[1] : 5) || 5);

function vnum(n) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(n));
  if (!m) return -1;
  return Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]);
}
function du(p) {
  let s = 0;
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return 0; }
  if (!st.isDirectory()) return st.size;
  let list = [];
  try { list = fs.readdirSync(p); } catch (e) { return 0; }
  for (const f of list) s += du(path.join(p, f));
  return s;
}

if (!fs.existsSync(SITE)) {
  console.log('  [site-prune] 下载站目录不存在，跳过：' + SITE);
  process.exit(0);
}
const dirs = fs.readdirSync(SITE, { withFileTypes: true })
  .filter(function (d) { return d.isDirectory(); })
  .map(function (d) { return d.name; })
  .filter(function (n) { return vnum(n) > 0; })
  .sort(function (a, b) { return vnum(b) - vnum(a); });

const keep = dirs.slice(0, KEEP);
const drop = dirs.slice(KEEP);
console.log('  [site-prune] 目录：' + SITE);
console.log('  [site-prune] 保留最近 ' + keep.length + ' 个版本：' + (keep.join(' / ') || '（无）'));
if (!drop.length) {
  console.log('  [site-prune] 没有需要清理的历史版本');
  process.exit(0);
}
let bytes = 0;
for (const n of drop) bytes += du(path.join(SITE, n));
console.log('  [site-prune] ' + (APPLY ? '清理' : '可清理') + ' ' + drop.length + ' 个：' +
  drop.join(' / ') + ' · 约 ' + (bytes / 1073741824).toFixed(2) + ' GB');
if (!APPLY) {
  console.log('  [site-prune] dry-run：加 --apply 才会真的删');
  process.exit(0);
}
let freed = 0, failed = 0;
for (const n of drop) {
  const p = path.join(SITE, n);
  const sz = du(p);
  try {
    fs.rmSync(p, { recursive: true, force: true });
    freed += sz;
  } catch (e) {
    failed++;
    console.log('  [site-prune] 删除失败 ' + n + '：' + e.message);
  }
}
console.log('  [site-prune] 完成：释放 ' + (freed / 1073741824).toFixed(2) + ' GB' +
  (failed ? (' · 失败 ' + failed + ' 个') : '') + ' · 剩余 ' + fs.readdirSync(SITE, { withFileTypes: true }).filter(function (d) { return d.isDirectory(); }).length + ' 个目录');
