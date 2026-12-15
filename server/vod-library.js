/* 鸿汇影 · 中枢点播库（VOD）
   目的：把「资源 0 部」变成可填的库——中枢维护片单，设备端用现成的「远程配置」通道自动入库。
   数据：server/data/vod.jsonl，一行一部，字段见 normItem()。
   下发：GET /vod-config.json（公开 + CORS，设备端 remoteFetchAndApply 直接吃）
        GET /api/vod（带口令，给人看统计）
        POST /api/vod/import（带口令，批量导入：{items:[...]} 或直接数组）
   上限：MAX 条，设备端 RES_MAX 与这里同值（app/kh-config.js）。
        体积口径：单条均 3.1KB（含分集），1000 条约 3MB，设备端 localStorage 写入实测可行；
        再加要同步抬 RES_MAX，否则服务端多发、设备端截断。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(__dirname, 'data', 'vod.jsonl');
const MAX = 3000;   // 1.7.143 起 300 → 1000，1.7.144 起 1000 → 3000（分集改为按需下发后体积可承受）；改这里必须同步改 app/kh-config.js 的 RES_MAX
const CATS = ['电影', '动画', '短剧', '剧集', '纪录片', '综艺'];

function bad(why) { const e = new Error(why); e.code = 'VOD_INVALID'; return e; }

/* 一条记录的合法形态：{ id, title, category, subtitle, urls[1..3], eps?, note, enabled }
   urls 只收 http/https，且去掉重复；title 去首尾空格并裁到 60 字。
   1.7.126 起支持 eps（分集）：[{ name, urls[1..3] }]，只有真多集才存。
   有 eps 时 urls 表示「首集的三路地址」，老客户端只吃 urls 也能照常播第一集。 */
function normEps(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const name = String(e.name == null ? '' : e.name).trim().slice(0, 20) || ('第' + (out.length + 1) + '集');
    const src = Array.isArray(e.urls) ? e.urls : (e.url ? [e.url] : []);
    const us = [];
    for (const u of src) {
      const s = String(u == null ? '' : u).trim();
      if (!/^https?:\/\//i.test(s)) continue;
      if (us.indexOf(s) < 0) us.push(s);
      if (us.length >= 3) break;
    }
    if (!us.length) continue;
    out.push({ name, urls: us });
    if (out.length >= 300) break;
  }
  return out;
}
function normItem(raw) {
  if (!raw || typeof raw !== 'object') throw bad('条目不是对象');
  const title = String(raw.title == null ? '' : raw.title).trim().slice(0, 60);
  if (!title) throw bad('缺少 title');
  const rawUrls = Array.isArray(raw.urls) ? raw.urls : (raw.url ? [raw.url] : []);
  const urls = [];
  for (const u of rawUrls) {
    const s = String(u == null ? '' : u).trim();
    if (!/^https?:\/\//i.test(s)) continue;
    if (urls.indexOf(s) < 0) urls.push(s);
    if (urls.length >= 3) break;
  }
  const eps = normEps(raw.eps);
  /* 只给了分集、没给 urls 的导入也能收：拿首集地址当主源 */
  if (!urls.length && eps.length) for (const u of eps[0].urls) { if (urls.length < 3) urls.push(u); }
  if (!urls.length) throw bad('缺少可用的 http(s) 片源地址');
  let category = String(raw.category == null ? '' : raw.category).trim();
  if (CATS.indexOf(category) < 0) category = '电影';
  const id = String(raw.id || '').trim() ||
    crypto.createHash('sha1').update(title + '|' + urls[0]).digest('hex').slice(0, 12);
  const out = {
    id,
    title,
    category,
    subtitle: String(raw.subtitle == null ? '' : raw.subtitle).trim().slice(0, 40),
    urls,
    note: String(raw.note == null ? '' : raw.note).trim().slice(0, 120),
    enabled: raw.enabled !== false,
    addedAt: Number(raw.addedAt) || Date.now()
  };
  /* 单集不写 eps，保持库文件与下发体积不变 */
  if (eps.length > 1) out.eps = eps;
  /* 1.7.141：封面与评分（采集站 vod_pic / vod_score），只收 http(s) 与 0–10 的有效值 */
  const cover = String(raw.cover == null ? '' : raw.cover).trim();
  if (/^https?:\/\//i.test(cover)) out.cover = cover.slice(0, 400);
  const rating = Number(raw.rating);
  if (isFinite(rating) && rating > 0) out.rating = Math.min(10, Math.round(rating * 10) / 10);
  return out;
}

function readAll() {
  let text = '';
  try { text = fs.readFileSync(FILE, 'utf8'); } catch (e) { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    try { out.push(normItem(JSON.parse(l))); } catch (e) { /* 坏行跳过，不拖垮整个库 */ }
  }
  return out;
}

function writeAll(items) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const body = items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : '');
  fs.writeFileSync(FILE, body, 'utf8');
}

/* 设备端吃的形态：和「远程配置」的 resources 段完全一致 → 零客户端改动即可入库
   1.7.144：片库往三千条走，分集数组（长剧 300 集 ≈ 30KB/条）不能整包下发，
   否则单份快照就是十几 MB、设备端 localStorage 还写不下。
   这里只下发 epsN（集数）；设备点开某部时再走 /vod-item.json?id= 取完整分集。 */
function snapshot() {
  const items = readAll().filter((x) => x.enabled !== false);
  const resources = items.slice(0, MAX).map((x) => {
    const r = {
      title: x.title,
      category: x.category,
      subtitle: x.subtitle || ('中枢点播 · ' + x.category),
      urls: x.urls,
      note: x.note || '来自中枢点播库'
    };
    const epsN = Array.isArray(x.eps) ? x.eps.length : 0;
    if (epsN > 1) r.epsN = epsN;
    /* 1.7.141：封面/评分一起下发，设备端卡片不再全走渐变占位 */
    if (x.cover) r.cover = x.cover;
    if (x.rating) r.rating = x.rating;
    return r;
  });
  const v = crypto.createHash('sha1')
    .update(resources.map((r) => r.title + '|' + r.urls[0] + '|' + (r.epsN || 0) + '|' + (r.cover ? String(r.cover).slice(-8) : '') + (r.rating || 0)).join('\n'))
    .digest('hex').slice(0, 10);
  return {
    schema: 1,
    app: 'HongHubMovie',
    kind: 'vod-library',
    v,
    count: resources.length,
    total: readAll().length,
    max: MAX,
    categories: CATS,
    generatedAt: new Date().toISOString(),
    resources
  };
}

/* 批量导入：按 title + 首源去重（同一条重复导入只更新，不重复计数） */
function addMany(list) {
  if (!Array.isArray(list)) throw bad('items 必须是数组');
  const items = readAll();
  const idx = new Map();
  items.forEach((x, i) => idx.set(x.id, i));
  let added = 0, updated = 0, rejected = 0;
  const errors = [];
  for (const raw of list) {
    let it;
    try { it = normItem(raw); } catch (e) {
      rejected++;
      if (errors.length < 5) errors.push(String((e && e.message) || e));
      continue;
    }
    if (idx.has(it.id)) {
      it.addedAt = items[idx.get(it.id)].addedAt;
      items[idx.get(it.id)] = it;
      updated++;
    } else {
      idx.set(it.id, items.length);
      items.push(it);
      added++;
    }
  }
  writeAll(items.slice(0, MAX));
  return { ok: true, added, updated, rejected, errors, count: Math.min(items.length, MAX) };
}

function removeIds(ids) {
  const set = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x)));
  const items = readAll();
  const keep = items.filter((x) => !set.has(x.id) && !set.has(x.title));
  writeAll(keep);
  return { ok: true, removed: items.length - keep.length, count: keep.length };
}

/* 1.7.144：单条完整记录（含分集），供设备点开某部时按需取，避免整包下发分集 */
function itemById(id) {
  const key = String(id || '');
  if (!key) return null;
  const items = readAll();
  const it = items.find((x) => x.id === key) || items.find((x) => x.title === key);
  if (!it || it.enabled === false) return null;
  return it;
}

module.exports = { snapshot, addMany, removeIds, readAll, itemById, MAX, CATS, FILE };

