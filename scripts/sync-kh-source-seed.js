#!/usr/bin/env node
'use strict';
/* 鸿汇影 · 把中枢的在线采集站清单同步进开鸿端前端常量
   背景（1.7.212）：开鸿端没有中枢时，采集站只有 kh-config.js 里硬编码的那 9 条，
   而中枢 server/data/vod-sources.json 里已经有 30+ 个实测能出片单的站。
   端上要「不连中枢也能采」，这份清单就必须打进包里；手抄两遍必然漂移，
   所以做成构建期同步：中枢清单是真相源，前端常量由本脚本重写。

   用法：node scripts/sync-kh-source-seed.js [--check]
         不带参数＝重写常量；--check＝只比对，不一致退出码 1（门禁用）。 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'server', 'data', 'vod-sources.json');
const TARGET = path.join(ROOT, 'app', 'kh-config.js');
const CHECK = process.argv.includes('--check');

function loadSites() {
  const j = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const out = [];
  const seen = new Set();
  for (const s of (Array.isArray(j.sites) ? j.sites : [])) {
    const name = String(s.name || '').trim();
    const api = String(s.api || s.url || '').trim();
    if (!name || !/^https?:\/\//i.test(api)) continue;
    if (seen.has(api)) continue;
    seen.add(api);
    out.push([name, api]);
  }
  return out;
}

function render(sites) {
  const lines = sites.map((s) => "  ['" + s[0].replace(/'/g, "\\'") + "','" + s[1] + "']");
  return 'var SEED_WH_APIS = [\n' + lines.join(',\n') + '\n];';
}

const sites = loadSites();
if (!sites.length) {
  console.error('[采集站同步] 真相源里没读到任何站：' + path.relative(ROOT, SRC));
  process.exit(1);
}
const block = render(sites);
const src = fs.readFileSync(TARGET, 'utf8');
const re = /var SEED_WH_APIS = \[[\s\S]*?\n\];/;
const m = re.exec(src);
if (!m) {
  console.error('[采集站同步] 在前端没找到 SEED_WH_APIS 块：' + path.relative(ROOT, TARGET));
  process.exit(1);
}
if (m[0] === block) {
  console.log('[采集站同步] 一致 · ' + sites.length + ' 个站');
  process.exit(0);
}
if (CHECK) {
  const have = (m[0].match(/\['/g) || []).length;
  console.error('[采集站同步] 不一致：前端常量 ' + have + ' 个站，中枢清单 ' + sites.length + ' 个站');
  console.error('  修法：node scripts/sync-kh-source-seed.js');
  process.exit(1);
}
fs.writeFileSync(TARGET, src.replace(re, block), 'utf8');
console.log('[采集站同步] 已写入 ' + sites.length + ' 个站 → ' + path.relative(ROOT, TARGET));
