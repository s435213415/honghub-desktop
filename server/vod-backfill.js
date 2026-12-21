#!/usr/bin/env node
/* 鸿汇影 · 片库回捞补齐（1.7.142）
   用途：不重新采集，按库内每条 note 里的「站点 + vod_id」回站点详情接口，补两件事——
     1) 缺封面的条目补 vod_pic（顺带补 vod_score）
     2) 标称集数明显多于实际分集的条目补全 eps
   用法（工程根）：
     node server/vod-backfill.js --dry            只统计不写库
     node server/vod-backfill.js --only=cover     只补封面
     node server/vod-backfill.js --only=eps       只补分集
   口径：站点接口按苹果CMS v10 的 ac=videodetail&ids=<vod_id> 取详情。 */
const fs = require('fs');
const path = require('path');
const vod = require('./vod-library');
const collect = require('./vod-collect');
const netProxy = require('./net-proxy');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const has = (n) => argv.some((a) => a === '--' + n || a.indexOf('--' + n + '=') === 0);
const val = (n, d) => {
  const a = argv.find((x) => x.indexOf('--' + n + '=') === 0);
  return a ? a.slice(n.length + 3) : d;
};
const DRY = has('dry');
const ONLY = val('only', '');           // '' | cover | eps
const CONC = Number(val('concurrency', 6)) || 6;
const TIMEOUT = Number(val('timeout', 12000)) || 12000;
const LIMIT = Number(val('limit', 0)) || 0;   // >0 时只跑前 N 条，用于小批验证命中率

function loadSites() {
  const f = path.join(__dirname, 'data', 'vod-sources.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  const sites = Array.isArray(j) ? j : (j.sites || []);
  const m = new Map();
  for (const s of sites) if (s && s.name && s.api) m.set(String(s.name).trim(), String(s.api));
  return m;
}

/* note 形如「采集：非凡2（12030）」 */
function parseNote(note) {
  const m = String(note || '').match(/采集[:：]\s*(.+?)\s*[（(]\s*([^）)]*)\s*[）)]/);
  return m ? { site: m[1].trim(), vid: m[2].trim() } : null;
}

function declaredEps(sub) {
  const m = String(sub || '').match(/第\s*(\d+)\s*集/);
  return m ? Number(m[1]) : 0;
}

async function getJson(url) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const r = await netProxy.request(url, { timeout: TIMEOUT, signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0 HongHub-Backfill/1.0' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(tm); }
}

async function detail(api, vid) {
  /* 各站详情接口不统一：视频实测 videodetail 只回骨架（没图没分集），detail 才有全文 */
  const acts = ['detail', 'videodetail', 'videolist'];
  for (const ac of acts) {
    const sep = api.indexOf('?') >= 0 ? '&' : '?';
    try {
      const j = await getJson(api + sep + 'ac=' + ac + '&ids=' + encodeURIComponent(vid));
      const list = Array.isArray(j.list) ? j.list : (Array.isArray(j.data) ? j.data : []);
      const v = list[0];
      if (v && (v.vod_pic || v.vod_play_url)) return v;
    } catch (e) { /* 换下一个写法 */ }
  }
  return null;
}

function picOf(v) {
  const s = String(v.vod_pic || v.vod_pic_thumb || '').trim();
  return /^https?:\/\//i.test(s) ? s.slice(0, 400) : '';
}
function scoreOf(v) {
  const n = Number(v.vod_score);
  return isFinite(n) && n > 0 ? Math.min(10, Math.round(n * 10) / 10) : 0;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(new Array(n).fill(0).map(async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

async function main() {
  const sites = loadSites();
  const all = vod.readAll();
  const wantCover = ONLY !== 'eps';
  const wantEps = ONLY !== 'cover';

  const todo = [];
  for (const it of all) {
    const p = parseNote(it.note);
    if (!p || !p.vid) continue;
    const api = sites.get(p.site);
    if (!api) continue;
    const needCover = wantCover && !it.cover;
    const decl = declaredEps(it.subtitle);
    /* have 用「实际可用地址数」：eps 为空时旧写法恒等于 1，和真实可用集数脱节 */
    const have = it.eps ? it.eps.length : ((Array.isArray(it.urls) ? it.urls.length : 1) || 1);
    /* 1.7.158o：旧判据是「副标题写了第 N 集，且比现有分集多 3 集以上」。
       实测 1737 条无分集条目里 1728 条的副标题根本没有「第 N 集」这种写法
       （都是「2026 · 中国大陆 · 全集完结」），判据恒不成立，等于一条都补不到。
       改成按内容类型判断：剧集/短剧/动画/综艺天然多集，只要现在只有 1 个地址就回源站试一次；
       副标题自称「全集/完结」的也一并试（有不少短剧被采集站归到电影分类）。 */
    const MULTI_EP_CAT = /^(剧集|短剧|动画|动漫|电视剧|综艺)$/;
    const fullClaim = /全集|完结|全\s*\d+\s*集/.test(String(it.subtitle || ''));
    const needEps = wantEps && (
      (decl >= 3 && decl - have >= 3) ||
      (have <= 1 && (MULTI_EP_CAT.test(String(it.category || '').trim()) || fullClaim))
    );
    if (needCover || needEps) todo.push({ it, api, vid: p.vid, needCover, needEps, decl, have });
  }

  console.log('片库 ' + all.length + ' 条 · 待回捞 ' + todo.length + ' 条' +
    '（补封面 ' + todo.filter((x) => x.needCover).length + ' · 补分集 ' + todo.filter((x) => x.needEps).length + '）');
  if (LIMIT > 0 && todo.length > LIMIT) { todo.length = LIMIT; console.log('本次只跑前 ' + LIMIT + ' 条（--limit）'); }
  if (DRY || !todo.length) return;

  let okCover = 0, okRate = 0, okEps = 0, fail = 0;
  const updates = [];
  const res = await mapLimit(todo, CONC, async (x) => {
    try {
      const v = await detail(x.api, x.vid);
      if (!v) { fail++; return null; }
      /* 基线字段必须全带：addMany 是整条替换，少带哪个字段就等于把那个字段清空
         （第一版漏了 eps，直接把 136 条长剧的分集抹掉了，这里必须保留原值） */
      const patch = {
        id: x.it.id, title: x.it.title, category: x.it.category, subtitle: x.it.subtitle,
        urls: x.it.urls, note: x.it.note, enabled: x.it.enabled, addedAt: x.it.addedAt
      };
      if (x.it.eps && x.it.eps.length > 1) patch.eps = x.it.eps;
      if (x.it.cover) patch.cover = x.it.cover;
      if (x.it.rating) patch.rating = x.it.rating;
      let touched = false;
      if (x.needCover) {
        const pic = picOf(v);
        if (pic) { patch.cover = pic; okCover++; touched = true; }
      }
      const sc = scoreOf(v);
      if (sc > 0 && !x.it.rating) { patch.rating = sc; okRate++; touched = true; }
      if (x.needEps) {
        const pe = collect.parseEpisodes(v);
        if (pe && pe.eps && pe.eps.length > (x.it.eps ? x.it.eps.length : 1)) {
          patch.eps = pe.eps;
          if (pe.urls && pe.urls.length && !x.it.urls.length) patch.urls = pe.urls.slice(0, 3);
          okEps++; touched = true;
        }
      }
      if (!touched) return null;
      updates.push(patch);
      return patch;
    } catch (e) { fail++; return null; }
  });

  const got = res.filter(Boolean);
  if (!got.length) { console.log('没有可写入的补丁'); return; }
  const r = vod.addMany(got);
  const snap = vod.snapshot();
  console.log('回捞结果：补到封面 ' + okCover + ' 条 · 补到评分 ' + okRate + ' 条 · 补全分集 ' + okEps + ' 条 · 失败/无变化 ' + fail + ' 条');
  console.log('写库：新增 ' + r.added + ' / 更新 ' + r.updated + ' / 拒绝 ' + r.rejected + ' → 库内 ' + snap.count + ' 条 · v=' + snap.v);
}

main().catch((e) => { console.error('回捞异常：' + ((e && e.stack) || e)); process.exit(1); });