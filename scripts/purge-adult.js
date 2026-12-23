'use strict';
/* 一次性清扫片库里的成人内容（1.7.194）
   用法：
     node scripts/purge-adult.js           直接清理（先自动备份 vod.jsonl）
     node scripts/purge-adult.js --dry     只统计不写库
   客户机上执行一次即可；开发端（KH_KEEP_ADULT=1 / KH_DEV_MODE=1）会跳过。 */
const fs = require('fs');
const path = require('path');

const dry = process.argv.indexOf('--dry') >= 0;
const lib = require(path.join(__dirname, '..', 'server', 'vod-library'));
const adult = require(path.join(__dirname, '..', 'server', 'adult-filter'));

if (adult.keepAdult()) {
  console.log('当前是开发端（KH_KEEP_ADULT=1 或 KH_DEV_MODE=1），按设计不放行清理。');
  process.exit(0);
}

if (dry) {
  const items = lib.readAll();
  let n = 0, siteN = 0, titleN = 0;
  const bySite = {};
  items.forEach((x) => {
    if (adult.blockSite(adult.siteOfNote(x.note))) { siteN++; n++; const s = adult.siteOfNote(x.note) || '(无来源)'; bySite[s] = (bySite[s] || 0) + 1; }
    else if (adult.blockTitle(x.title)) { titleN++; n++; bySite['(标题命中)'] = (bySite['(标题命中)'] || 0) + 1; }
  });
  console.log('库内 ' + items.length + ' 条，待清 ' + n + ' 条（来源站命中 ' + siteN + ' / 标题命中 ' + titleN + '）');
  Object.keys(bySite).sort((a, b) => bySite[b] - bySite[a]).forEach((k) => console.log('  ' + k + '  ' + bySite[k]));
  process.exit(0);
}

/* 备份后清理 */
const FILE = lib.FILE;
if (fs.existsSync(FILE)) {
  const bak = FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(FILE, bak);
  console.log('已备份：' + bak);
}
const r = lib.purgeBlocked();
console.log(JSON.stringify(r, null, 2));
