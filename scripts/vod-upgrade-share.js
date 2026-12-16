/* 1.7.155 历史 share 网页升级：vod.jsonl 里主源是 /share/ 的条目，
   抓网页里的真实 m3u8（const url = "/xxx/index.m3u8?sign=…"），探活通过就替换成直链。
   用法：node scripts/vod-upgrade-share.js [--dry] [--limit=50] */
const fs = require('fs');
const path = require('path');
const vod = require('../server/vod-library');
const collector = require('../server/vod-collect');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const LIM = Number((argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || 0;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub-Collector/1.0';

async function fetchHtml(url) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, signal: AbortSignal.timeout(10000), redirect: 'follow' });
      if (!r.ok) return '';
      return await r.text();
    } catch (e) {
      if (i === 1) return '';
      await new Promise((rs) => setTimeout(rs, 500));
    }
  }
  return '';
}

(async () => {
  const all = vod.readAll();
  const targets = all.filter((x) => {
    const u = String((x.urls && x.urls[0]) || '');
    return /\/share\//i.test(u) || /\.(html?|php)(\?|#|$)/i.test(u);
  });
  const list = LIM > 0 ? targets.slice(0, LIM) : targets;
  console.log('待升级网页入口：' + targets.length + ' 条，本轮处理 ' + list.length + ' 条');
  let idx = 0, upgraded = 0, failed = 0;
  const changed = [];
  async function worker() {
    while (idx < list.length) {
      const x = list[idx++];
      const u = x.urls[0];
      try {
        const html = await fetchHtml(u);
        const inner = collector.extractM3u8FromHtml(html, u);
        if (!inner) { failed++; continue; }
        const pr = await collector.probeOne(inner, 8000);
        if (!pr.ok) { failed++; continue; }
        const next = { id: x.id, title: x.title, category: x.category, format: 'm3u8', subtitle: x.subtitle, urls: [inner], note: x.note, cover: x.cover, rating: x.rating, addedAt: x.addedAt, enabled: x.enabled };
        if (Array.isArray(x.eps) && x.eps.length > 1) next.eps = x.eps;
        changed.push(next);
        upgraded++;
        console.log('✅ ' + x.title + ' → ' + inner.slice(0, 100));
      } catch (e) {
        failed++;
      }
      if ((upgraded + failed) % 25 === 0) console.log('…进度 ' + (upgraded + failed) + '/' + list.length + ' 成功 ' + upgraded);
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker));
  console.log('结果：成功升级 ' + upgraded + ' 条，抓不到直链/不可用 ' + failed + ' 条');
  if (!DRY && changed.length) {
    const r = vod.addMany(changed);
    const s = vod.snapshot();
    const fc = {};
    (s.resources || []).forEach((r0) => { fc[r0.format || 'm3u8'] = (fc[r0.format || 'm3u8'] || 0) + 1; });
    console.log('入库：更新 ' + r.updated + ' / 新增 ' + r.added + ' → 库内 ' + r.count + ' 条 · v=' + s.v);
    console.log('类型分布：' + Object.keys(fc).map((k) => k + ' ' + fc[k]).join(' · '));
  } else {
    console.log(DRY ? '（--dry 未写库）' : '没有可升级条目');
  }
  process.exit(0);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });