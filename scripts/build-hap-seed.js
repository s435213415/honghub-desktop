#!/usr/bin/env node
'use strict';
/* 生成 HAP 内置片库：server/seed/vod.jsonl → harmony/.../rawfile/www/seed/vod.jsonl
   为什么要这一步：HAP 原来是 2.4 MB 空壳，片库全靠中枢喂，装到没有中枢、或中枢不可达
   的设备上就是「共 0 部」。带影视资源版把出厂种子库打进包，装完不联网也能翻、能搜、能播。
   只保留前端渲染与播放要用到的字段，去掉 note（采集来源）等占体积的元数据。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'server', 'seed', 'vod.jsonl');
const OUTDIR = path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www', 'seed');
const OUT = path.join(OUTDIR, 'vod.jsonl');

if (!fs.existsSync(SRC)) { console.error('  缺少 server/seed/vod.jsonl，无法生成内置片库'); process.exit(1); }

const lines = fs.readFileSync(SRC, 'utf8').split(/\r?\n/);
/* 1.7.162：出厂库按类封顶。全量 3869 条 / 1.2MB 打进 HAP，每改一条片库
   整个包就变一次，增量更新等于永远失效；设备首屏也白白拉一堆用不上的条目。
   1.7.163：客户反馈「内置片库种类少、资源少」——每类 220 条太空，按类顶到 600
   （源里不够 600 的类就全量带），出厂约 3200 条 / 1MB，六类都满；剩下仍由中枢实时拉。 */
const PER_CAT = Math.max(20, Number(process.env.KH_SEED_PER_CAT) || 600);
const buckets = new Map();
let skip = 0;
for (const ln of lines) {
  const t = ln.trim();
  if (!t) continue;
  let r = null;
  try { r = JSON.parse(t); } catch (e) { skip++; continue; }
  if (!r || r.enabled === false || !r.title) { skip++; continue; }
  const u = (typeof r.urls === 'string' && r.urls)
    ? r.urls
    : (Array.isArray(r.urls) ? r.urls[0] : (r.url || ''));
  if (!u) { skip++; continue; }
  const cat = r.category || '未分类';
  if (!buckets.has(cat)) buckets.set(cat, []);
  const arr = buckets.get(cat);
  if (arr.length >= PER_CAT) continue;
  arr.push(JSON.stringify({
    id: r.id || '',
    title: r.title,
    category: r.category || '',
    subtitle: r.subtitle || '',
    urls: u,
    format: r.format || '',
    cover: r.cover || '',
    rating: r.rating,
    addedAt: r.addedAt
  }));
}
const out = [];
buckets.forEach(function (arr) { arr.forEach(function (l) { out.push(l); }); });

fs.mkdirSync(OUTDIR, { recursive: true });
fs.writeFileSync(OUT, out.join('\n') + '\n');

const sz = fs.statSync(OUT).size;
const cats = {};
out.forEach(function (l) { try { const c = JSON.parse(l).category || '未分类'; cats[c] = (cats[c] || 0) + 1; } catch (e) {} });
console.log('  内置片库：' + out.length + ' 条 · ' + (sz / 1048576).toFixed(2) + ' MB → ' + path.relative(ROOT, OUT) +
  '（每类上限 ' + PER_CAT + (skip ? '；跳过 ' + skip + ' 条：禁用/无地址/格式坏' : '') + '）');
console.log('  分类：' + Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; })
  .map(function (k) { return k + ' ' + cats[k]; }).join(' · '));