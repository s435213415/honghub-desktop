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
const OUTDIR = process.env.KH_SEED_OUT
  ? path.resolve(process.env.KH_SEED_OUT)
  : path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www', 'seed');
const OUT = path.join(OUTDIR, 'vod.jsonl');
const EPSDIR = path.join(OUTDIR, 'eps');

if (!fs.existsSync(SRC)) { console.error('  缺少 server/seed/vod.jsonl，无法生成内置片库'); process.exit(1); }

const lines = fs.readFileSync(SRC, 'utf8').split(/\r?\n/);
/* 1.7.162：出厂库曾按类封顶（先 220、后 600），理由是控制包体与增量失效。
   1.7.170：改为「无上限」——每类不再截断，server/seed/vod.jsonl 里所有合法条目全部打进包。
   实测全量也只有约 1.2MB（多带 600 余条 ≈ +0.2MB），包体代价可以忽略；
   而「内置片库种类少/资源少」是客户最直接的感知。需要临时限流时仍可用
   KH_SEED_PER_CAT=600 覆盖（0 或未设 = 不限）。 */
const _envCap = Number(process.env.KH_SEED_PER_CAT) || 0;
const PER_CAT = _envCap > 0 ? _envCap : Infinity;
const buckets = new Map();
let skip = 0;
let epsSeq = 0;
const epsFiles = [];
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
  /* 1.7.170：带上集数。旧实现只留主地址，内置库里的条目全是「单集直链」，
     客户在内置库里点开长剧/综艺看不到选集、也看不到「更新至第 N 集」，
     表现为「内置库资源少、只能看一集」。
     分集体积远大于条目本身（全量 26MB+），整包塞进 vod.jsonl 会让开鸿端冷启动
     解析 30MB、常驻堆 130MB 以上，低配盒子顶不住。所以拆开：
       vod.jsonl          —— 只带 epsN（集数）+ epsF（分集文件名），维持 5MB 级、秒开
       seed/eps/<n>.json  —— 每条的分集表，点开某部时按需取（离线也能取，不再依赖中枢） */
  const eps = Array.isArray(r.eps) ? r.eps.filter(function (e) {
    if (!e || !e.name) return false;
    return Array.isArray(e.urls) ? e.urls.length > 0 : !!e.url;
  }).map(function (e) {
    return { name: e.name, urls: Array.isArray(e.urls) ? e.urls.slice(0, 3) : [e.url] };
  }) : [];
  const rec = {
    id: r.id || '',
    title: r.title,
    category: r.category || '',
    subtitle: r.subtitle || '',
    urls: u,
    format: r.format || '',
    cover: r.cover || '',
    rating: r.rating,
    addedAt: r.addedAt
  };
  if (eps.length > 1) {
    const fn = (epsSeq++) + '.json';
    epsFiles.push([fn, JSON.stringify(eps)]);
    rec.epsN = eps.length;
    rec.epsF = fn;
  }
  arr.push(JSON.stringify(rec));
}
const out = [];
buckets.forEach(function (arr) { arr.forEach(function (l) { out.push(l); }); });

fs.mkdirSync(OUTDIR, { recursive: true });
fs.writeFileSync(OUT, out.join('\n') + '\n');

/* 分集表：整目录重写，避免换版后残留旧条目（旧 epsF 指向已不存在的条目） */
if (fs.existsSync(EPSDIR)) fs.rmSync(EPSDIR, { recursive: true, force: true });
fs.mkdirSync(EPSDIR, { recursive: true });
let epsBytes = 0;
for (const [fn, body] of epsFiles) {
  fs.writeFileSync(path.join(EPSDIR, fn), body);
  epsBytes += Buffer.byteLength(body);
}

const sz = fs.statSync(OUT).size;
const cats = {};
out.forEach(function (l) { try { const c = JSON.parse(l).category || '未分类'; cats[c] = (cats[c] || 0) + 1; } catch (e) {} });
console.log('  内置片库：' + out.length + ' 条 · ' + (sz / 1048576).toFixed(2) + ' MB → ' + path.relative(ROOT, OUT) +
  '（' + (isFinite(PER_CAT) ? ('每类上限 ' + PER_CAT) : '每类不限 · 全量入包') + (skip ? '；跳过 ' + skip + ' 条：禁用/无地址/格式坏' : '') + '）');
console.log('  内置分集：' + epsFiles.length + ' 条带选集 · ' + (epsBytes / 1048576).toFixed(2) + ' MB → ' + path.relative(ROOT, EPSDIR) + '（点开某部时按需取）');
console.log('  分类：' + Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; })
  .map(function (k) { return k + ' ' + cats[k]; }).join(' · '));