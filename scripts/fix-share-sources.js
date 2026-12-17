/* 1.7.158 存量清洗：把片库里「首源是分享页（/share/<hash>）」的条目重新按 vid 拉一次详情，
   换成真 m3u8 组。分享页是 HTML，播放器加载必报 MEDIA_ERR_SRC_NOT_SUPPORTED。
   用法：node scripts/fix-share-sources.js [--dry] [--data <dir>]
   不编造：拿不到 m3u8 就原样留着并打印，不删片、不改片名。 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const di = argv.indexOf('--data');
const DATA = di >= 0 ? path.resolve(argv[di + 1]) : path.join(ROOT, 'server', 'data');

const VOD = path.join(DATA, 'vod.jsonl');
const SRC = path.join(DATA, 'vod-sources.json');

function loadSites() {
  try {
    const j = JSON.parse(fs.readFileSync(SRC, 'utf8'));
    const a = Array.isArray(j) ? j : (j.sites || []);
    const map = {};
    a.forEach((s) => { if (s && s.name && s.api) map[String(s.name).trim()] = String(s.api).trim(); });
    return map;
  } catch (e) { return {}; }
}
function parseNote(note) {
  const m = /采集[：:]\s*([^（(]+)\s*[（(]\s*(\d+)\s*[)）]/.exec(String(note || ''));
  return m ? { site: m[1].trim(), vid: m[2] } : null;
}
function firstUrl(o) {
  const u = Array.isArray(o.urls) ? o.urls : [];
  return String(u[0] || '');
}

(async function main() {
  const collector = require(path.join(ROOT, 'server', 'vod-collect.js'));
  const apis = loadSites();
  const lines = fs.readFileSync(VOD, 'utf8').split('\n').filter((x) => x.trim());
  let total = 0, bad = 0, fixed = 0, failed = 0, skipped = 0;
  const out = [];

  for (const line of lines) {
    total++;
    let o;
    try { o = JSON.parse(line); } catch (e) { out.push(line); continue; }
    if (!/\/share\//i.test(firstUrl(o))) { out.push(line); continue; }
    bad++;
    const src = parseNote(o.note);
    if (!src || !apis[src.site]) { skipped++; console.log('  [跳过] ' + o.title + ' · 无可用采集站（' + (src ? src.site : '无来源') + '）'); out.push(line); continue; }
    try {
      const d = await collector.fetchDetail(apis[src.site], src.vid, 15000);
      const eps = (d && Array.isArray(d.eps)) ? d.eps : [];
      const urls = eps.length && eps[0].urls ? eps[0].urls : [];
      const good = urls.filter((u) => !/\/share\//i.test(u));
      if (!good.length) { failed++; console.log('  [仍未取到] ' + o.title + ' · 详情里只有分享页'); out.push(line); continue; }
      const next = Object.assign({}, o, { urls: good.slice(0, 3) });
      if (eps.length > 1) {
        next.eps = eps.map((e) => ({ name: e.name, urls: (e.urls || []).filter((u) => !/\/share\//i.test(u)).slice(0, 3) }))
          .filter((e) => e.urls.length);
        if (next.eps.length <= 1) delete next.eps;
        else next.urls = next.eps[0].urls.slice(0, 3);
      }
      fixed++;
      console.log('  [修复] ' + o.title + ' → ' + next.urls[0]);
      out.push(JSON.stringify(next));
    } catch (e) {
      failed++;
      console.log('  [失败] ' + o.title + ' · ' + String((e && e.message) || e));
      out.push(line);
    }
  }

  console.log('\n总 ' + total + ' 条 · 分享页 ' + bad + ' 条 · 修复 ' + fixed + ' · 失败 ' + failed + ' · 跳过 ' + skipped);
  if (!DRY && fixed) {
    const bak = VOD + '.bak-share-' + Date.now();
    fs.copyFileSync(VOD, bak);
    fs.writeFileSync(VOD, out.join('\n') + '\n', 'utf8');
    console.log('已写回 ' + VOD + '（备份 ' + path.basename(bak) + '）');
  } else if (DRY) {
    console.log('（--dry 未写盘）');
  } else {
    console.log('没有可修复的条目，未改文件');
  }
})();