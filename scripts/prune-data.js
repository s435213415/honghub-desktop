#!/usr/bin/env node
'use strict';
/* 数据与日志卫生（1.7.200）。之前各目录只增不减：
     server\data\vod-snapshots  232MB / 6 个（每次改片库先拍全量，38MB 一个）
     server\data\snapshots      6MB / 25 个（含 broken-*.html 崩溃现场）
     logs                       10MB / 278 个（最老的还在 12-14）
     server\data\logs\diag      设备诊断包解下来的现场
   规则：片库快照留 7 天、日志留 14 天（要留更久用 --snap-days/--log-days）。
   默认 dry-run，--apply 才真删；每天 04:10 由计划任务 HongHub-Data-Prune 跑一次。

   用法：
     node scripts/prune-data.js                    # 看会删什么
     node scripts/prune-data.js --apply            # 真删
     node scripts/prune-data.js --apply --snap-days=14 --log-days=30
*/
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
function argNum(name, def) {
  const a = argv.find(function (x) { return x.indexOf('--' + name + '=') === 0; });
  const n = a ? Number(a.split('=')[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : def;
}
const SNAP_DAYS = argNum('snap-days', 7);
const LOG_DAYS = argNum('log-days', 14);
const NOW = Date.now();

/* 不动的文件：守护日志自己做行数裁剪；.gitkeep 是占位 */
const KEEP = new Set(['hub-guard.log', '.gitkeep', 'app.html', 'harmony.html']);

const TARGETS = [
  { dir: path.join(ROOT, 'server', 'data', 'vod-snapshots'), days: SNAP_DAYS, label: '片库快照' },
  { dir: path.join(ROOT, 'server', 'data', 'snapshots'), days: SNAP_DAYS, label: '页面/机器快照' },
  { dir: path.join(ROOT, 'server', 'data', 'logs', 'diag'), days: LOG_DAYS, label: '设备诊断现场' },
  { dir: path.join(ROOT, 'logs'), days: LOG_DAYS, label: '日志' },
  { dir: path.join(ROOT, 'server', 'logs'), days: LOG_DAYS, label: '服务日志' }
];

let totalFreed = 0;
let totalCount = 0;
for (const t of TARGETS) {
  if (!fs.existsSync(t.dir)) continue;
  let list = [];
  try { list = fs.readdirSync(t.dir); } catch (e) { continue; }
  const dead = [];
  let bytes = 0;
  for (const f of list) {
    if (KEEP.has(f)) continue;
    const p = path.join(t.dir, f);
    let st = null;
    try { st = fs.statSync(p); } catch (e) { continue; }
    if (!st.isFile()) continue;
    const ageDays = (NOW - st.mtimeMs) / 86400000;
    if (ageDays <= t.days) continue;
    dead.push({ p: p, f: f, mb: st.size / 1048576, d: ageDays });
    bytes += st.size;
  }
  if (!dead.length) {
    console.log('  [data-prune] ' + t.label + '：' + list.length + ' 个，全部在 ' + t.days + ' 天内，不动');
    continue;
  }
  dead.sort(function (a, b) { return b.d - a.d; });
  console.log('  [data-prune] ' + t.label + '：留 ' + (list.length - dead.length) + ' 个 · ' +
    (APPLY ? '删除' : '可删') + ' ' + dead.length + ' 个 · ' + (bytes / 1048576).toFixed(1) + ' MB' +
    '（最老 ' + Math.round(dead[0].d) + ' 天：' + dead[0].f + '）');
  totalCount += dead.length;
  totalFreed += bytes;
  if (!APPLY) continue;
  for (const d of dead) {
    try { fs.unlinkSync(d.p); } catch (e) { console.log('    删除失败 ' + d.f + '：' + e.message); }
  }
}
console.log('  [data-prune] ' + (APPLY ? '完成' : '汇总（dry-run，加 --apply 才删）') + '：' +
  totalCount + ' 个文件 · ' + (totalFreed / 1048576).toFixed(1) + ' MB · 规则 快照 ' + SNAP_DAYS + ' 天 / 日志 ' + LOG_DAYS + ' 天');
