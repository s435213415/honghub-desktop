/* 鸿汇影 · 中枢点播库（VOD）
   目的：把「资源 0 部」变成可填的库——中枢维护片单，设备端用现成的「远程配置」通道自动入库。
   数据：server/data/vod.jsonl，一行一部，字段见 normItem()。
   下发：GET /vod-config.json（公开 + CORS，老客户端整包快照，最多 LEGACY_SNAPSHOT_CAP 条）
        GET /vod-page.json（公开 + CORS，1.7.152 起：按需分页/搜索，库多大都能翻到头）
        GET /api/vod（带口令，给人看统计）
        POST /api/vod/import（带口令，批量导入：{items:[...]} 或直接数组）
   上限：1.7.152 起 MAX = 0 表示片库本身不设上限；单次快照/单页仍按条数截，避免设备端存不下。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const adult = require('./adult-filter');   /* 1.7.194：客户版成人内容硬过滤，入库唯一出口兜底 */

const FILE = path.join(__dirname, 'data', 'vod.jsonl');
const MAX = 0;   /* 0 = 不设上限。老 /vod-config.json 快照另见 LEGACY_SNAPSHOT_CAP，按需分页走 query() */
const LEGACY_SNAPSHOT_CAP = 20000;  /* 整包快照只给老客户端/离线缓存兜底用；完整片库走 /vod-page.json 分页。
   1.7.158：片库已到 3154 部，3000 上限会把新增的 154 部卡在服务端，设备端计数永久对不上（实测 2786 vs 3154）。
   1.7.164：与前端 RES_MAX 对齐抬到 20000；库本身 MAX=0 不封顶，超出 20000 的部分仍能通过分页/搜索取到。 */
const CATS = ['电影', '动画', '短剧', '剧集', '纪录片', '综艺'];
/* 1.7.155 资源类型：视频直链（m3u8/mp4）+ 入口型（web 网页 / pan 网盘 / magnet 磁力 / embed 网页嵌） */
const FORMATS = ['m3u8', 'mp4', 'web', 'pan', 'magnet', 'embed'];
const FORMAT_LABELS = { m3u8: 'HLS 直链', mp4: 'MP4 直链', web: '网页入口', pan: '网盘', magnet: '磁力', embed: '网页嵌' };
function classifyUrl(u) {
  const s = String(u || '').trim();
  if (/^magnet:\?/i.test(s)) return 'magnet';
  if (/\.m3u8(\?|#|$)/i.test(s)) return 'm3u8';
  if (/\.(mp4|m4v|webm|mov|flv|mkv|ts)(\?|#|$)/i.test(s)) return 'mp4';
  let host = '';
  try { host = new URL(s).hostname.toLowerCase(); } catch (e) {}
  if (host && (/(^|\.)(pan\.baidu\.com|pan\.quark\.cn|aliyundrive\.com|alipan\.com|115\.com|cloud\.189\.cn|weiyun\.com|lanzou[a-z]?\.com)$/.test(host) || /^(pan|yun|cloud)\./.test(host))) return 'pan';
  if (/\/share\//i.test(s) || /\.(html?|php|aspx)(\?|#|$)/i.test(s)) return 'web';
  return 'mp4';
}
function normFormat(raw, urls) {
  let f = String(raw || '').trim().toLowerCase();
  if (!FORMATS.includes(f)) f = classifyUrl(urls && urls[0]);
  return f;
}

function bad(why) { const e = new Error(why); e.code = 'VOD_INVALID'; return e; }
/* 片名归一化键（合并去重用，不入库）。
   1.7.198：季数写法统一 —— 《庆余年 第二季》《庆余年第2季》《庆余年 Season 2》《庆余年2》
   以前是四个不同的键，同片在库里堆成好几条，客户搜出来一堆「共 12 集」的重复条目。
   现在全部归到「庆余年#2」。末尾纯数字只在剧集/动画/短剧里当季号（电影不碰，
   否则《流浪地球2》会被并进《流浪地球》）。 */
function titleKey(title, category) {
  let s = String(title == null ? '' : title).toLowerCase().replace(/[\s·:：\-—_()（）【】\[\]《》"'’“”]/g, '');
  /* 1.7.206（#114）：先剥尾部的「版本 / 画质 / 集数进度」噪声，再判季号。
     采集站同一部剧常带这些尾巴：《开端 全集》《开端 更新至15集》《开端 HD》《开端 国语版》
     以前是四个不同的键，库里同片堆四条，客户搜出好几份「共 15 集」。
     只剥末尾、只剥这张白名单里的词，最多三轮；剥完不能为空——
     宁可少合并，也不能把《名侦探柯南 剧场版》并成《名侦探柯南》。 */
  const NOISE_TAIL = [
    /(?:更新至|更至|全|共)([0-9]{1,4})(?:集|话|期)$/,
    /(?:全集|完结|已完结|大结局)$/,
    /(?:国语|粤语|英语|日语|韩语)(?:版|中字)?$/,
    /(?:中文字幕|中字|双语|国粤双语|中英双字)$/,
    /(?:未删减|完整版|导演剪辑版|加长版)$/,
    /(?:超清|高清|蓝光|bluray|hd|fhd|uhd|4k|8k)$/,
    /(?:1080p|720p|2160p|480p)$/,
    /(?:抢先版|枪版|tc版|ts版|hdrip|webrip|webdl)$/
  ];
  for (let round = 0; round < 3; round++) {
    let hitOne = false;
    for (const re of NOISE_TAIL) {
      const m = s.match(re);
      if (m && m.index > 0) { s = s.slice(0, m.index); hitOne = true; break; }
    }
    if (!hitOne) break;
  }
  let season = 0;
  const take = function (re, pick) {
    const m = s.match(re);
    if (!m) return false;
    const n = pick(m);
    if (!(n > 0)) return false;
    season = n;
    s = s.slice(0, m.index);
    return true;
  };
  if (!take(/第([0-9一二三四五六七八九十百零两]{1,4})(?:季|部|期)$/, function (m) { return /^[0-9]+$/.test(m[1]) ? Number(m[1]) : cnToNum(m[1]); })) {
    if (!take(/(?:season|the)([0-9]{1,2})$/, function (m) { return Number(m[1]); })) {
      take(/s([0-9]{1,2})$/, function (m) { return Number(m[1]); });
    }
  }
  if (!season && /剧集|动画|短剧/.test(String(category || ''))) {
    const m = s.match(/^(.+?)([0-9]{1,2})$/);
    if (m && m[1]) { season = Number(m[2]); s = m[1]; }
  }
  return season > 0 ? (s + '#' + season) : s;
}

/* 一条记录的合法形态：{ id, title, category, subtitle, urls[1..3], eps?, note, enabled }
   urls 只收 http/https，且去掉重复；title 去首尾空格并裁到 60 字。
   1.7.126 起支持 eps（分集）：[{ name, no, urls[1..3] }]，只有真多集才存。
   1.7.195 起分集带 no（集号）：跨站合并、补集、续播都按集号对齐，不再靠「数组第几个」——
   某站缺一集时，旧逻辑会把后面每集都错位一位（客户点第 5 集播出第 4 集）。
   有 eps 时 urls 表示「首集的三路地址」，老客户端只吃 urls 也能照常播第一集。 */
/* 从分集名解析集号：第01集 / 12 / EP12 / S01E12 / 第1-2集 都按首个数字取。
   解析不出（预告、花絮、正片）返回 0，由调用方按位置兜底。 */
/* 1.7.196：中文数字集号（第十二集 / 第二十三话 / 第一百零五期）。
   以前只吃阿拉伯数字，这类站点的分集名会全部解析不出集号、错按顺序兜底。 */
function cnToNum(str) {
  const s = String(str || '').replace(/[零〇○]/g, '零').replace(/两/g, '二');
  if (!s) return 0;
  const D = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0, cur = 0;
  for (const ch of s) {
    if (ch === '百') { total += (cur || 1) * 100; cur = 0; }
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
    else if (ch === '零') { cur = 0; }
    else if (D[ch] != null) cur = D[ch];
    else return 0;
  }
  return total + cur;
}
function epNoOf(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s) return 0;
  let m = /第\s*([一二三四五六七八九十百零两〇]{1,8})\s*[集话期回]/.exec(s);
  if (m) { const n = cnToNum(m[1]); if (n > 0) return n; }
  m = /第\s*(\d{1,4})\s*[集话期回]/.exec(s);
  if (m) return Number(m[1]) || 0;
  m = /(?:S\d{1,2})?E(?:P)?\s*\.?\s*(\d{1,4})/i.exec(s);
  if (m) return Number(m[1]) || 0;
  m = /(\d{1,4})/.exec(s);
  if (m) return Number(m[1]) || 0;
  return 0;
}
/* 集号全有效且不重复时按集号升序重排：采集站里确实存在「20→19→…→01」倒序下发的，
   不纠正的话选集里第 1 个按钮是最后一集。有任何集号缺失/重复就保持原顺序，不做猜测。 */
function sortEpsByNo(list) {
  if (!Array.isArray(list) || list.length < 2) return list || [];
  const seen = new Set();
  for (const e of list) {
    if (!e || !(e.no > 0)) return list;
    if (seen.has(e.no)) return list;
    seen.add(e.no);
  }
  return list.slice().sort((a, b) => a.no - b.no);
}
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
    const rawNo = Number(e.no);
    const no = (isFinite(rawNo) && rawNo > 0) ? Math.min(9999, Math.floor(rawNo)) : (epNoOf(name) || (out.length + 1));
    out.push({ name, no, urls: us });
    /* 1.7.195：上限 300 → 2000，与采集侧 parseEpisodes 对齐。旧值会把长综艺/长篇动画
       （Running Man 700+ 期这类）在入库这一步砍到 300 集，客户看起来就是「后面全丢了」。 */
    if (out.length >= 2000) break;
  }
  return sortEpsByNo(out);
}
function normItem(raw) {
  if (!raw || typeof raw !== 'object') throw bad('条目不是对象');
  const title = String(raw.title == null ? '' : raw.title).trim().slice(0, 60);
  if (!title) throw bad('缺少 title');
  const rawUrls = Array.isArray(raw.urls) ? raw.urls : (raw.url ? [raw.url] : []);
  const urls = [];
  for (const u of rawUrls) {
    const s = String(u == null ? '' : u).trim();
    /* 1.7.155：除 http(s) 外，磁力入口收 magnet:? */
    if (!/^https?:\/\//i.test(s) && !/^magnet:\?/i.test(s)) continue;
    if (urls.indexOf(s) < 0) urls.push(s);
    if (urls.length >= 3) break;
  }
  const eps = normEps(raw.eps);
  /* 只给了分集、没给 urls 的导入也能收：拿首集地址当主源 */
  if (!urls.length && eps.length) for (const u of eps[0].urls) { if (urls.length < 3) urls.push(u); }
  if (!urls.length) throw bad('缺少可用的片源地址（http(s) 或 magnet:）');
  let category = String(raw.category == null ? '' : raw.category).trim();
  if (CATS.indexOf(category) < 0) category = '电影';
  const format = normFormat(raw.format || raw.kind || raw.fmt, urls);
  const id = String(raw.id || '').trim() ||
    crypto.createHash('sha1').update(title + '|' + urls[0]).digest('hex').slice(0, 12);
  const out = {
    id,
    title,
    category,
    format,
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
  /* 1.7.164：站点原生二级分类（动作片 / 国产剧 / 日韩动漫 …）。以前 normItem 不认 tags，
     采集侧写了这字段，读库时也被丢掉，前端标签筛选只剩「自建」一个值。
     这里原样保留，toResource 会带出去给分类页做二级筛选。 */
  const tags = (Array.isArray(raw.tags) ? raw.tags : [])
    .map((t) => String(t == null ? '' : t).trim().slice(0, 12)).filter(Boolean);
  if (tags.length) out.tags = Array.from(new Set(tags)).slice(0, 4);
  const cast = String(raw.cast == null ? '' : raw.cast).trim();
  if (cast) out.cast = cast.slice(0, 60);
  /* 1.7.196：导演字段原样保留（页面源详情里有，以前入库即丢） */
  const director = String(raw.director == null ? '' : raw.director).trim();
  if (director) out.director = director.slice(0, 60);
  /* 1.7.197：webplay = 「播放时现取直链」的页面源条目（金牌 / 茶杯狐）。
     这个标记决定体检怎么判活（走现解析而不是直接探 urls[0]，否则必然判死、三振下架），
     以前没放行，标记写进去读库就丢，等于白写。 */
  if (raw.webplay === true) out.webplay = true;
  /* 1.7.190：状态类字段必须原样保留。以前 normItem 只认白名单字段，体检写进去的
     dead / checkedAt / degraded 在读库时被直接丢掉 —— 下架标记、追更轮转、线路降权全部白写。 */
  if (raw.dead === true) {
    out.dead = true;
    out.deadAt = String(raw.deadAt || '').slice(0, 30);
    out.deadWhy = String(raw.deadWhy || '').slice(0, 80);
  }
  if (raw.disabledWhy) out.disabledWhy = String(raw.disabledWhy).slice(0, 80);
  if (Number(raw.checkedAt) > 0) out.checkedAt = Number(raw.checkedAt);
  if (raw.degraded === true) {
    out.degraded = true;
    out.degradedAt = String(raw.degradedAt || '').slice(0, 30);
    out.degradedFrom = String(raw.degradedFrom || '').slice(0, 400);
    out.degradedTo = String(raw.degradedTo || '').slice(0, 400);
  }
  if (raw.restoredAt) out.restoredAt = String(raw.restoredAt).slice(0, 30);
  if (Number(raw.fragMs) > 0) out.fragMs = Number(raw.fragMs);
  if (raw.heavy === true) out.heavy = true;
  if (raw.hostDiff === true) out.hostDiff = true;
  /* 1.7.194：合集识别结果。packed=true 表示「标称 N 集、实际整部打包成一个点播流」，
     界面要写「全 N 集 · 一集到底」，不能让客户以为是丢集。durMs 兼作「已探测过」的标记。 */
  if (raw.packed === true) out.packed = true;
  else if (raw.packed === false) out.packed = false;
  if (Number(raw.durMs) > 0) out.durMs = Number(raw.durMs);
  if (Number(raw.packedEps) > 0) out.packedEps = Number(raw.packedEps);
  /* 1.7.196：partial=true 表示「标称 N 集、但一条流只够 M 集」（部分集/仅一集），
     界面照实写「约 M 集」，不能再写成全集。 */
  if (raw.partial === true) out.partial = true;
  if (Number(raw.partialEps) > 0) out.partialEps = Number(raw.partialEps);
  /* 1.7.195：页面型源（只登记片库、不供直连片源）。urls 存官方播放页、format=web，
     noSrc 让客户端优先跨站换源拿真地址，换不到才落回网页入口；pageUrl 留原站详情页便于排查。 */
  if (raw.noSrc === true) {
    out.noSrc = true;
    out.srcSite = String(raw.srcSite == null ? '' : raw.srcSite).slice(0, 20);
    const pu = String(raw.pageUrl == null ? '' : raw.pageUrl).trim();
    if (/^https?:\/\//i.test(pu)) out.pageUrl = pu.slice(0, 400);
  }
  return out;
}

/* 1.7.190：片库归档自愈。手动/脚本把 vod.jsonl 改成 vod.<yyyyMMdd-HHmmss>.jsonl 后，
   索引只会读 vod.jsonl，客户侧看到的片库会直接缩水（2026-12-22 实测 21832 部 → 41 部）。
   这里在模块加载时把同目录下这种归档文件合并回 vod.jsonl（按 id 去重、当前文件覆盖归档），
   合并后把归档改名成 *.merged.jsonl，避免重复合并。 */
function mergeArchives(dir, file) {
  dir = dir || path.dirname(FILE);
  file = file || FILE;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const merged = [];
  const archs = names.filter((n) => /^vod\.\d{8}-\d{6}\.jsonl$/.test(n));
  if (!archs.length) return merged;
  const map = new Map();
  const readLines = (f) => { try { return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) { return []; } };
  for (const n of archs) for (const l of readLines(path.join(dir, n))) {
    try { const o = JSON.parse(l); const id = String(o.id || '').trim(); if (id) map.set(id, l); } catch (e) {}
  }
  for (const l of readLines(file)) {
    try { const o = JSON.parse(l); const id = String(o.id || '').trim(); if (id) map.set(id, l); } catch (e) {}
  }
  try {
    fs.writeFileSync(file, [...map.values()].join('\n') + '\n', 'utf8');
    for (const n of archs) { try { fs.renameSync(path.join(dir, n), path.join(dir, n.replace(/\.jsonl$/, '.merged.jsonl'))); } catch (e) {} merged.push(n); }
    console.log('[片库自愈] 已合并归档 ' + merged.join(', ') + '，现有 ' + map.size + ' 部');
  } catch (e) { console.error('[片库自愈] 合并失败：' + e.message); }
  return merged;
}
mergeArchives();

/* 1.7.152：片库不设上限后每次分页都整文件解析会拖慢设备端翻页，按 mtime+size 缓存解析结果 */
let _readCache = { key: '', items: [] };
function readAll() {
  let st;
  try { st = fs.statSync(FILE); } catch (e) { return []; }
  const key = st.mtimeMs + ':' + st.size;
  if (_readCache.key === key) return _readCache.items;
  /* 1.7.196：单文件全量解析的耗时护栏。25259 条实测 857ms，条数再翻一倍就过 1.7s，
     届时首屏会明显发涩——超阈值就在日志里点名，别等客户先发现。 */
  const _t0 = Date.now();
  let text = '';
  try { text = fs.readFileSync(FILE, 'utf8'); } catch (e) { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    try { out.push(normItem(JSON.parse(l))); } catch (e) { /* 坏行跳过，不拖垮整个库 */ }
  }
  _readCache = { key, items: out };
  const _cost = Date.now() - _t0;
  if (_cost > 1500) {
    try { console.warn('[片库] 单文件全量解析 ' + _cost + 'ms / ' + out.length + ' 条，已过安全线，建议切分片'); } catch (e) {}
  }
  return out;
}

function writeAll(items) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const body = items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : '');
  fs.writeFileSync(FILE, body, 'utf8');
  _readCache = { key: '', items: [] };  /* 写完清缓存，下一次 readAll 重新读盘 */
}

/* 一条库记录 → 设备端吃的 resources 形态（和「远程配置」完全一致） */
function toResource(x) {
  const fmt = x.format || classifyUrl(x.urls && x.urls[0]);
  const r = {
    title: x.title,
    category: x.category,
    format: fmt,
    formatLabel: FORMAT_LABELS[fmt] || '视频',
    subtitle: x.subtitle || ('中枢点播 · ' + x.category),
    urls: x.urls,
    note: x.note || '来自中枢点播库'
  };
  const epsN = Array.isArray(x.eps) ? x.eps.length : 0;
  if (epsN > 1) r.epsN = epsN;
  if (x.cover) r.cover = x.cover;
  if (x.rating) r.rating = x.rating;
  /* 1.7.158：把真实标签/主演带出去。此前前端拿到的是 makeRes 的默认值 ['自建']，
     结果 3154 条中枢片全被标成「自建」，分类页标签筛选只剩一个值、点了也不过滤。 */
  if (Array.isArray(x.tags) && x.tags.length) r.tags = x.tags.slice(0, 4).map((t) => String(t).slice(0, 12));
  if (x.cast) r.cast = String(x.cast).slice(0, 60);
  /* 1.7.195：页面型源只登记片库。带出去让客户端详情页提示「播放自动换源」，
     并且不要把它当成可直连的 web 片源去体检/预探。 */
  if (x.noSrc === true) {
    r.noSrc = true;
    r.srcSite = x.srcSite || '';
    if (x.pageUrl) r.pageUrl = x.pageUrl;
  }
  /* 1.7.198：网页型源（茶杯狐这类）要点了才去解析真 m3u8，卡片上标个「首播解析」，
     免得客户以为点开卡住。带 webplay 出去，前端只做提示、不参与选源。 */
  if (x.webplay === true) r.webplay = true;
  /* 1.7.198：把入库时间带给设备端，首页才能按真实时间排「最新上线」 */
  if (x.addedAt) r.addedAt = String(x.addedAt);
  return r;
}

function hashOf(resources) {
  return crypto.createHash('sha1')
    .update(resources.map((r) => r.title + '|' + r.urls[0] + '|' + (r.format || '') + '|' + (r.epsN || 0) + '|' + (r.cover ? String(r.cover).slice(-8) : '') + (r.rating || 0)).join('\n'))
    .digest('hex').slice(0, 10);
}

/* 整包快照（老客户端 / 离线缓存兜底）。1.7.152 起只在 MAX > 0 时按 MAX 截，否则按 LEGACY_SNAPSHOT_CAP 截；
   完整片库请走 query()（/vod-page.json），库多大都能一页页翻完。 */
function snapshot() {
  const all = readAll();
  const items = all.filter((x) => x.enabled !== false);
  const cap = MAX > 0 ? MAX : LEGACY_SNAPSHOT_CAP;
  const resources = items.slice(0, cap).map(toResource);
  /* 1.7.198：最近更新流。客户最常问「有没有新片」，以前得自己翻分类。
     按 addedAt 倒序取 60 条单独带出去（只多十几 KB），前端首页做成一行「最新上线」。
     不带 hash，避免为了这 60 条让整包指纹变化。 */
  let latest = [];
  try {
    latest = items.slice()
      .sort(function (a, b) { return String(b.addedAt || '').localeCompare(String(a.addedAt || '')); })
      .slice(0, 60).map(toResource);
  } catch (e) { latest = []; }
  return {
    schema: 1,
    app: 'HongHubMovie',
    kind: 'vod-library',
    v: hashOf(resources),
    count: resources.length,
    total: items.length,
    max: MAX,
    categories: CATS,
    generatedAt: new Date().toISOString(),
    latest,
    resources
  };
}

/* 从 subtitle 里取年份（采集站格式如「2010 · 韩国 · 更新至…」/「2024 · 大陆 · 全40集」） */
function yearOf(x) {
  const s = String((x && x.subtitle) || '');
  const m = /(?:^|[^0-9])((?:19|20)\d{2})(?![0-9])/.exec(s);
  return m ? Number(m[1]) : 0;
}
function matchYear(y, key) {
  if (!key || key === '全部') return true;
  /* 1.7.158 修复：「2010 以前」也含 "2010"，必须排在 2010–2019 之前判定，
     否则永远落进 2010–2019 分支（实测 96 部被错报成 294 部）。 */
  if (key.indexOf('以前') >= 0) return y > 0 && y < 2010;
  if (key.indexOf('2020') >= 0) return y >= 2020;
  if (key.indexOf('2010') >= 0) return y >= 2010 && y <= 2019;
  return true;
}

/* 拼音首字母（与前端 kh-core.js 的 pyInitials 同口径）：纯字母关键词匹配片名首字母，
   例如 lj → 亮剑、qyn → 庆余年。按需计算并缓存，无第三方依赖。 */
const PY_BOUNDS = [['a','阿'],['b','八'],['c','嚓'],['d','哒'],['e','妸'],['f','发'],['g','旮'],['h','哈'],['j','讥'],['k','咔'],['l','垃'],['m','妈'],['n','拿'],['o','噢'],['p','啪'],['q','期'],['r','然'],['s','撒'],['t','塌'],['w','挖'],['x','昔'],['y','压'],['z','匝']];
let _pyCollator = null;
const _pyCache = new Map();
function pyInitials(str) {
  const s = String(str || '');
  if (_pyCache.has(s)) return _pyCache.get(s);
  let out = '';
  try {
    if (!_pyCollator) _pyCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin');
    for (const ch of s) {
      if (/[a-z0-9]/i.test(ch)) { out += ch.toLowerCase(); continue; }
      if (!/[\u4e00-\u9fa5]/.test(ch)) continue;
      let letter = '';
      for (let b = PY_BOUNDS.length - 1; b >= 0; b--) {
        if (_pyCollator.compare(ch, PY_BOUNDS[b][1]) >= 0) { letter = PY_BOUNDS[b][0]; break; }
      }
      out += letter;
    }
  } catch (e) { out = ''; }
  if (_pyCache.size > 4000) _pyCache.clear();
  _pyCache.set(s, out);
  return out;
}

/* 1.7.152 按需分页/搜索：筛选 + 排序 + 切片。返回值形态和 snapshot 同构，前端映射逻辑可复用。
   opt: { offset, limit(默认120，最大500), cat, year, q, sort('hot'|'new'|'') } */
function query(opt) {
  const o = opt || {};
  const offset = Math.max(0, Math.floor(Number(o.offset) || 0));
  const limit = Math.min(500, Math.max(1, Math.floor(Number(o.limit) || 120)));
  const all = readAll().filter((x) => x.enabled !== false);
  const catCounts = {};
  CATS.forEach((c) => { catCounts[c] = 0; });
  all.forEach((x) => { if (catCounts[x.category] != null) catCounts[x.category]++; });

  let items = all;
  const cat = String(o.cat || '').trim();
  if (cat && cat !== '全部') items = items.filter((x) => x.category === cat);
  const yr = String(o.year || '').trim();
  if (yr && yr !== '全部') items = items.filter((x) => matchYear(yearOf(x), yr));
  /* 1.7.164 二级分类：按原生分类（tags）统计一份可点清单，再按选中项过滤。
     统计放在筛选之前，切二级分类时上方可选清单不会自己缩没。 */
  const tagSel = String(o.tag || '').trim();
  const tagMap = {};
  items.forEach((x) => {
    (Array.isArray(x.tags) ? x.tags : []).forEach((t) => { if (t) tagMap[t] = (tagMap[t] || 0) + 1; });
  });
  const tagCounts = Object.keys(tagMap)
    .map((t) => ({ tag: t, n: tagMap[t] }))
    .sort((a, b) => (b.n - a.n) || a.tag.localeCompare(b.tag, 'zh'))
    .slice(0, 60);
  if (tagSel && tagSel !== '全部') items = items.filter((x) => Array.isArray(x.tags) && x.tags.indexOf(tagSel) >= 0);
  const q = String(o.q || '').trim().toLowerCase();
  if (q) {
    const qs = q.split(/\s+/).filter(Boolean);
    items = items.filter((x) => {
      /* 1.7.165：把主演（cast）纳入搜索面。此前只搜标题/副标题/分类/备注，
         片库里明明存了 vod_actor，客户搜「沈腾」「吴京」却永远 0 条。 */
      const hay = ((x.title || '') + ' ' + (x.subtitle || '') + ' ' + (x.category || '') + ' ' + (x.note || '') + ' ' + (x.cast || '')).toLowerCase();
      let py = null;
      for (const w of qs) {
        if (hay.indexOf(w) >= 0) continue;
        /* 纯字母词再按拼音首字母匹配片名（Lj / qyn 这种搜索词） */
        if (/^[a-z]{2,}$/.test(w)) {
          if (py === null) py = pyInitials(x.title || '');
          if (py && py.indexOf(w) >= 0) continue;
        }
        return false;
      }
      return true;
    });
  }
  const sort = String(o.sort || '').trim();
  if (sort === 'hot') {
    items = items.slice().sort((a, b) => ((b.rating || 0) - (a.rating || 0)) || ((b.addedAt || 0) - (a.addedAt || 0)));
  } else if (sort === 'new') {
    items = items.slice().sort((a, b) => ((b.addedAt || 0) - (a.addedAt || 0)));
  }
  /* 1.7.165 同名合并（借鉴 LibreTV 的跨源聚合卡）：同一部片在不同采集站会各存一条，
     列表里重复十几遍、换源还得手动找。merge=1 时按「片名+年份」并成一张卡，
     线路取并集（前端片源条直接能切），主条目用集数最多的那条。
     默认关闭：分页总数、收藏/历史 id 都按原条目走，不开就不会被影响。 */
  const mergeOn = o.merge === true || String(o.merge || '') === '1' || String(o.merge || '') === 'true';
  let page;
  let total = items.length;
  let mergedGroups = 0;
  if (mergeOn) {
    const groups = new Map();
    /* 1.7.195：分组键里的年份改用 yearOf(subtitle) 解析。旧代码取 x.year，而 normItem 从来不存
       year 字段 → 恒为空字符串，等于所有同名剧全并成一张卡（2010 版和 2024 版混在一起）。
       现在同片名不同年份分开显示，与入库合并口径一致。 */
    const keyOf = (x) => {
      const t = String(x.title || '').toLowerCase()
        .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
        .replace(/第[一二三四五六七八九十百\d]+季/g, '')
        .replace(/[\s·:：\-—_.,，。!！?？'"“”‘’|/\\]/g, '');
      return t + '|' + String(yearOf(x) || '');
    };
    for (const x of items) {
      const k = keyOf(x);
      const g = groups.get(k);
      const epsN = (Array.isArray(x.eps) && x.eps.length > 1) ? x.eps.length : ((epInfo(x) || {}).n || 0);
      if (!g) {
        groups.set(k, { head: x, epsN, n: 1, urls: (x.urls || []).slice(0, 4) });
      } else {
        g.n++;
        (x.urls || []).forEach((u) => { if (u && g.urls.indexOf(u) < 0 && g.urls.length < 6) g.urls.push(u); });
        if (epsN > g.epsN) { g.epsN = epsN; g.head = x; }
      }
    }
    mergedGroups = groups.size;
    const glist = Array.from(groups.values());
    total = glist.length;
    page = glist.slice(offset, offset + limit).map((g) => {
      const head = Object.assign({}, g.head);
      head.urls = g.urls;
      const r = toResource(head);
      if (g.n > 1) r.srcCount = g.n;
      return r;
    });
  } else {
    page = items.slice(offset, offset + limit).map(toResource);
  }
  return {
    schema: 1,
    app: 'HongHubMovie',
    kind: 'vod-library-page',
    v: hashOf(page),
    ok: true,
    offset,
    limit,
    count: page.length,
    total,
    merged: mergeOn ? 1 : 0,
    groups: mergeOn ? mergedGroups : 0,
    totalAll: all.length,
    max: MAX,
    categories: CATS,
    catCounts,
    tagCounts,
    generatedAt: new Date().toISOString(),
    resources: page
  };
}

/* 1.7.195 筛选项字典：分类条数、年份桶、排序、格式全部由中枢按真实数据算好下发。
   起因：年份 chips 和排序项一直硬编码在客户端，采集站一换、库内年份分布变了，
   界面上就出现「2010 以前」点进去 0 部，或者新分类根本不出现。字典跟数据走才不会再错。 */
function filterDict() {
  const all = readAll().filter((x) => x.enabled !== false);
  const catMap = {};
  CATS.forEach((c) => { catMap[c] = 0; });
  const yearMap = { '2020 及以后': 0, '2010–2019': 0, '2010 以前': 0, '未知年份': 0 };
  const fmtMap = {};
  all.forEach((x) => {
    if (catMap[x.category] != null) catMap[x.category]++;
    const y = yearOf(x);
    if (y >= 2020) yearMap['2020 及以后']++;
    else if (y >= 2010) yearMap['2010–2019']++;
    else if (y > 0) yearMap['2010 以前']++;
    else yearMap['未知年份']++;
    const f = x.format || 'm3u8';
    fmtMap[f] = (fmtMap[f] || 0) + 1;
  });
  return {
    ok: true,
    schema: 1,
    kind: 'vod-filters',
    total: all.length,
    cats: CATS.map((c) => ({ key: c, label: c, n: catMap[c] })).filter((x) => x.n > 0),
    years: ['2020 及以后', '2010–2019', '2010 以前'].map((k) => ({ key: k, label: k, n: yearMap[k] })),
    yearsUnknown: yearMap['未知年份'],
    sorts: [{ key: 'hot', label: '按热度' }, { key: 'new', label: '最新入库' }],
    formats: Object.keys(fmtMap).map((f) => ({ key: f, label: FORMAT_LABELS[f] || f, n: fmtMap[f] }))
      .sort((a, b) => b.n - a.n),
    generatedAt: new Date().toISOString()
  };
}

/* ---------------- 1.7.153 新集上线提醒（借鉴 #18） ----------------
   采集/导入重复命中同一条目时，比对集数（分集数组长度或 subtitle 里的「更新至第N集/期」）：
   变多了就记一条更新事件，按片名存最近一次：{ at, label, eps }。设备追剧订阅按片名来查。 */
const UPDATES_FILE = path.join(__dirname, 'data', 'vod-updates.json');
function epInfo(x) {
  const epsN = Array.isArray(x.eps) && x.eps.length > 1 ? x.eps.length : 0;
  if (epsN > 0) return { n: epsN, unit: '集', src: 'eps' };
  const s = String((x && x.subtitle) || '');
  let m = /更新至第?\s*(\d+)\s*集/.exec(s);
  if (m) return { n: Number(m[1]), unit: '集', src: 'sub' };
  m = /更新至第?\s*(\d+)\s*期/.exec(s);
  if (m) return { n: Number(m[1]), unit: '期', src: 'sub' };
  m = /更新至?\s*(\d{8})/.exec(s);
  if (m) return { n: Number(m[1]), unit: '期', src: 'sub' };
  m = /全\s*(\d+)\s*集/.exec(s);
  if (m) return { n: Number(m[1]), unit: '集', src: 'sub' };
  return null;
}
function diffUpdate(oldX, newX) {
  const a = epInfo(oldX), b = epInfo(newX);
  const an = a ? a.n : 0, bn = b ? b.n : 0;
  const oldSub = String((oldX && oldX.subtitle) || ''), newSub = String((newX && newX.subtitle) || '');
  if (bn > an && (b.unit === '集')) {
    const delta = an > 0 ? (bn - an) : 0;
    return { label: '更新至第 ' + bn + ' 集' + (delta > 0 ? '（新增 ' + delta + ' 集）' : ''), eps: bn, kind: 'eps', from: an, to: bn };
  }
  if (bn > an) {
    const delta = an > 0 ? (bn - an) : 0;
    return { label: '更新至第 ' + bn + ' 期' + (delta > 0 ? '（新增 ' + delta + ' 期）' : ''), eps: bn, kind: 'eps', from: an, to: bn };
  }
  if (newSub !== oldSub && /更新/.test(newSub)) {
    const tail = newSub.split('·').map((s) => s.trim()).filter(Boolean).pop() || newSub;
    return { label: '更新：' + tail.slice(0, 30), eps: bn, kind: 'sub', from: an, to: bn };
  }
  return null;
}
function readUpdates() {
  try {
    const o = JSON.parse(fs.readFileSync(UPDATES_FILE, 'utf8'));
    if (o && o.items && typeof o.items === 'object') return o;
  } catch (e) { /* 无文件 */ }
  return { schema: 1, updatedAt: null, items: {} };
}
function writeUpdates(o) {
  try {
    fs.mkdirSync(path.dirname(UPDATES_FILE), { recursive: true });
    o.updatedAt = new Date().toISOString();
    fs.writeFileSync(UPDATES_FILE, JSON.stringify(o) + '\n', 'utf8');
  } catch (e) { /* 写失败不影响片库 */ }
}
function recordUpdates(events) {
  if (!events || !events.length) return;
  const o = readUpdates();
  const at = Date.now();
  for (const ev of events) {
    if (!ev || !ev.title) continue;
    o.items[ev.title] = { title: ev.title, at, label: ev.label, eps: ev.eps || 0, kind: ev.kind || 'eps', from: ev.from || 0, to: ev.to || 0 };
  }
  /* 只留最近 90 天 / 最多 500 条 */
  const cutoff = at - 90 * 24 * 3600 * 1000;
  const all = Object.values(o.items).filter((x) => x && Number(x.at) >= cutoff);
  all.sort((a, b) => Number(b.at) - Number(a.at));
  const kept = {};
  all.slice(0, 500).forEach((x) => { kept[x.title] = x; });
  o.items = kept;
  writeUpdates(o);
}
/* 给设备端用：只要 titles 里点名的那些片的最新更新（titles 为空则返回全部最近更新） */
function updatesFor(titles) {
  const o = readUpdates();
  const want = Array.isArray(titles) ? titles.filter(Boolean) : null;
  const out = {};
  const src = o.items || {};
  if (!want || !want.length) {
    for (const t of Object.keys(src)) out[t] = src[t];
  } else {
    for (const t of want) {
      const key = String(t);
      if (src[key]) { out[key] = src[key]; continue; }
      /* 宽容匹配：设备端标题可能带空格/全半角差异 */
      const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
      const nk = norm(key);
      for (const k2 of Object.keys(src)) { if (norm(k2) === nk) { out[key] = src[k2]; break; } }
    }
  }
  return { ok: true, now: Date.now(), updates: out, total: Object.keys(src).length };
}

/* 同一部片的多来源合并：URL 最多留 6 路（线路并集越多，换源成功的概率越高），
   分集按集号并集（1.7.195），封面评分补空 */
/* 1.7.195 分集按集号并集：以前是「谁集数多就整份替换」，被替换的那份里
   本站已经能播的地址就丢了，而且两边编号体系不同时会整体错位。
   现在以集号为主键取并集：同名集号合并线路（已有地址排前），对方没给的集号补回来。
   护栏：两边最大集号差太多（>1.6 倍 + 5）时说明不是同一套编号（合集流量站 vs 分集站），
   这时只取集数更全的一份，不硬拼。 */
function mergeEpsAsUnion(oldEps, newEps) {
  const a = Array.isArray(oldEps) ? oldEps : [];
  const b = Array.isArray(newEps) ? newEps : [];
  if (!a.length) return sortEpsByNo(b.slice());
  if (!b.length) return a;
  const maxA = Math.max.apply(null, a.map((e) => (e && e.no) || 0));
  const maxB = Math.max.apply(null, b.map((e) => (e && e.no) || 0));
  const bigger = Math.max(maxA, maxB), smaller = Math.min(maxA, maxB);
  if (smaller > 0 && bigger > smaller * 1.6 + 5) return (b.length >= a.length) ? b : a;
  const keyOf = (e, i) => (e && e.no > 0) ? ('n' + e.no) : ('i' + i);
  const oldMap = new Map();
  a.forEach((e, i) => { oldMap.set(keyOf(e, i), e); });
  const out = b.map((e, i) => {
    const o = oldMap.get(keyOf(e, i));
    if (!o) return e;
    const urls = (o.urls || []).slice();
    (e.urls || []).forEach((u) => { if (urls.indexOf(u) < 0 && urls.length < 3) urls.push(u); });
    return { name: e.name, no: e.no, urls };
  });
  /* 对方缺的集号补回来（避免「新的更全」把旧站独有的几集冲掉） */
  const have = new Set(out.map((e, i) => keyOf(e, i)));
  a.forEach((e, i) => { const k = keyOf(e, i); if (!have.has(k)) { out.push(e); have.add(k); } });
  const sorted = sortEpsByNo(out);
  return sorted;
}
function mergeInto(existing, incoming) {
  const urls = (existing.urls || []).slice();
  (incoming.urls || []).forEach((u) => { if (urls.indexOf(u) < 0 && urls.length < 6) urls.push(u); });
  existing.urls = urls;
  const merged = mergeEpsAsUnion(existing.eps, incoming.eps);
  if (merged && merged.length) existing.eps = merged;
  if (!existing.cover && incoming.cover) existing.cover = incoming.cover;
  if (!existing.rating && incoming.rating) existing.rating = incoming.rating;
  if ((!existing.subtitle || !String(existing.subtitle).trim()) && incoming.subtitle) existing.subtitle = incoming.subtitle;
  if (!existing.note && incoming.note) existing.note = incoming.note;
  return existing;
}

/* 批量导入：按「片名 + 年份」归并（同片不同站只更新、不新增）；id 相同直接覆盖更新。
   1.7.152 起不再按 MAX 截断；2026-12-17 起同名片源合并多路地址，避免片库里同一部剧重复出现。
   1.7.195：合并键加年份。旧逻辑只按片名合并，2010 版和 2024 版同名剧会被并成一条、
   线路混在一起（点开一部片，换源换到另一部剧）；同名不同年现在分开存。
   一方没有年份时仍按片名兜底，但只在候选唯一时合并，不猜。 */
function addMany(list) {
  if (!Array.isArray(list)) throw bad('items 必须是数组');
  const items = readAll();
  const idx = new Map();
  const byTY = new Map();         /* 片名|年份 → 下标 */
  const byTitleAll = new Map();   /* 片名 → 下标列表（无年份兜底用） */
  items.forEach((x, i) => {
    idx.set(x.id, i);
    const tk = titleKey(x.title, x.category);
    if (!tk) return;
    const y = yearOf(x);
    if (y > 0) { const k = tk + '|' + y; if (!byTY.has(k)) byTY.set(k, i); }
    const arr = byTitleAll.get(tk);
    if (arr) arr.push(i); else byTitleAll.set(tk, [i]);
  });
  let added = 0, updated = 0, rejected = 0;
  const errors = [];
  const updEvents = [];
  for (const raw of list) {
    let it;
    try { it = normItem(raw); } catch (e) {
      rejected++;
      if (errors.length < 5) errors.push(String((e && e.message) || e));
      continue;
    }
    /* 1.7.194：客户版成人内容兜底 —— 采集 / 手动导入 / 追更补集 / TVBox 订阅 / 旧库迁移
       全部汇到 addMany()，在这里拦一次，任何入口都漏不进客户版片库。
       开发端自留：KH_KEEP_ADULT=1（或开发端 KH_DEV_MODE=1）放行，只进本机库。 */
    if (adult.blocked(it.title, it.note)) {
      rejected++;
      if (errors.length < 5) errors.push('成人内容已拦截（标题或来源站命中过滤规则）');
      continue;
    }
    if (idx.has(it.id)) {
      const oldX = items[idx.get(it.id)];
      it.addedAt = oldX.addedAt;
      const ev = diffUpdate(oldX, it);
      if (ev) updEvents.push(Object.assign({ title: it.title }, ev));
      items[idx.get(it.id)] = it;
      updated++;
    } else {
      const tk = titleKey(it.title, it.category);
      const y = yearOf(it);
      let hit = -1;
      if (tk) {
        if (y > 0 && byTY.has(tk + '|' + y)) hit = byTY.get(tk + '|' + y);
        if (hit < 0) {
          const cand = (byTitleAll.get(tk) || []).filter((i2) => !(yearOf(items[i2]) > 0 && y > 0));
          if (cand.length === 1) hit = cand[0];
        }
      }
      if (hit >= 0) {
        const ev = diffUpdate(items[hit], it);
        if (ev) updEvents.push(Object.assign({ title: it.title }, ev));
        mergeInto(items[hit], it);
        updated++;
      } else {
        if (tk) {
          const arr = byTitleAll.get(tk);
          if (arr) arr.push(items.length); else byTitleAll.set(tk, [items.length]);
          if (y > 0) { const k2 = tk + '|' + y; if (!byTY.has(k2)) byTY.set(k2, items.length); }
        }
        idx.set(it.id, items.length);
        items.push(it);
        added++;
      }
    }
  }
  writeAll(items);
  try { recordUpdates(updEvents); } catch (e) { /* 更新提醒失败不影响导入 */ }
  return { ok: true, added, updated, rejected, errors, count: items.length, epsUpdates: updEvents.length };
}

/* 1.7.194：清扫库内已经存在的成人内容（升级后跑一次，把历史污染清掉）。
   客户版才有实际动作；开发端（KH_KEEP_ADULT=1 / KH_DEV_MODE=1）直接跳过。 */
function purgeBlocked() {
  if (adult.keepAdult()) return { ok: true, skipped: true, removed: 0, reason: '开发端放行，不清理' };
  const items = readAll();
  const keep = [];
  let removed = 0;
  const bySite = {};
  items.forEach((x) => {
    if (adult.blocked(x.title, x.note)) {
      removed++;
      const s = adult.siteOfNote(x.note) || '(无来源)';
      bySite[s] = (bySite[s] || 0) + 1;
    } else { keep.push(x); }
  });
  if (removed) writeAll(keep);
  return { ok: true, removed, before: items.length, after: keep.length, bySite };
}

/* 1.7.194：导出给客户的 seed 兜底库 —— 强制过滤，不受 KH_KEEP_ADULT 开关影响。
   开发机片库同时是外发源，自留内容绝不能经由 seed 进客户包。 */
function exportFiltered(dst) {
  const items = readAll();
  const keep = items.filter((x) => !adult.blockedStrict(x.title, x.note));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = dst + '.tmp';
  fs.writeFileSync(tmp, keep.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, dst);
  return { ok: true, total: items.length, kept: keep.length, dropped: items.length - keep.length };
}

/* 一次性整理历史重复：同片同年版只留最早一条，多路地址/分集合并进去。
   1.7.195：与 addMany 同口径加年份，不再把同名不同年的剧并成一条。 */
function dedupeByTitle() {
  const items = readAll();
  const before = items.length;
  const out = [];
  const map = new Map();
  for (const x of items) {
    const tk = titleKey(x.title, x.category) || x.id;
    const y = yearOf(x);
    const k = y > 0 ? (tk + '|' + y) : tk;
    if (map.has(k)) mergeInto(out[map.get(k)], x);
    else { map.set(k, out.length); out.push(x); }
  }
  if (out.length !== before) writeAll(out);
  return { ok: true, before, after: out.length, removed: before - out.length };
}

/* 1.7.198 同片跨类合并：解决「同一部剧在首页出现两张封面」。
   成因：合并键是「片名|年份」，但库里 4.8 万条几乎都没有 year 字段，只能走
   「同名候选唯一才合并」的兜底；同一部剧被不同采集站标成 剧集/动画/短剧 时就成了两条。
   规则：按 titleKey 分组，主记录取分集最多（其次线路最多），其它成员的分集/线路/封面/演员并进来，
   再删掉多余条目；两边都有年份且年份不同的不合并（防 2010 版和 2024 版混成一条）。 */
function mergeByTitleKey(opts) {
  const o = opts || {};
  const items = readAll();
  const before = items.length;
  const groups = new Map();
  items.forEach((x) => {
    const tk = titleKey(x.title, x.category);
    if (!tk) return;
    if (!groups.has(tk)) groups.set(tk, []);
    groups.get(tk).push(x);
  });
  const drop = new Set();
  const changes = [];
  let skipped = 0;
  for (const arr of groups.values()) {
    if (arr.length < 2) continue;
    arr.sort(function (a, b) {
      return ((b.eps || []).length - (a.eps || []).length) || ((b.urls || []).length - (a.urls || []).length);
    });
    const head = arr[0];
    const hy = yearOf(head);
    for (let i = 1; i < arr.length; i++) {
      const other = arr[i];
      const oy = yearOf(other);
      if (hy > 0 && oy > 0 && hy !== oy) { skipped++; continue; }
      mergeInto(head, other);
      drop.add(other.id);
      if (changes.length < 40) changes.push({ keep: head.title + '(' + head.category + ')', drop: other.title + '(' + other.category + ')' });
    }
  }
  if (o.dryRun) return { ok: true, dryRun: true, before, after: before - drop.size, removed: drop.size, skipped, samples: changes };
  if (drop.size) writeAll(items.filter((x) => !drop.has(x.id)));
  return { ok: true, before, after: before - drop.size, removed: drop.size, skipped, samples: changes };
}

function removeIds(ids) {  const set = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x)));
  const items = readAll();
  const keep = items.filter((x) => !set.has(x.id) && !set.has(x.title));
  writeAll(keep);
  return { ok: true, removed: items.length - keep.length, count: keep.length };
}

/* 1.7.190：批量打标记（死链自动淘汰用）。ids 支持 id / title，patch 直接并到条目上。
   只合并、不新建：命不中就跳过，绝不因为体检结果反向往库里塞脏数据。 */
function setFlags(ids, patch) {
  const set = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x)).filter(Boolean));
  if (!set.size || !patch || typeof patch !== 'object') return { ok: true, changed: 0 };
  const items = readAll();
  let changed = 0;
  items.forEach((x) => {
    if (!x) return;
    if (!set.has(String(x.id)) && !set.has(String(x.title))) return;
    Object.keys(patch).forEach((k) => { x[k] = patch[k]; });
    changed++;
  });
  if (changed) writeAll(items);
  return { ok: true, changed };
}

/* 1.7.190：按 id 精确写字段（线路降权要改 urls 顺序，setFlags 只适合开关类标记）。
   patch 里的 id 一律忽略，避免一次写错把主键改掉。 */
function patchItems(ids, patch) {
  const set = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x)).filter(Boolean));
  if (!set.size || !patch || typeof patch !== 'object') return { ok: true, changed: 0 };
  const items = readAll();
  let changed = 0;
  items.forEach((x) => {
    if (!x || !set.has(String(x.id))) return;
    Object.keys(patch).forEach((k) => { if (k !== 'id') x[k] = patch[k]; });
    changed++;
  });
  if (changed) writeAll(items);
  return { ok: true, changed };
}


/* 2026-12-16 修复「播放页没有选集」：快照里不下发 id，设备端按 title|urls[0] 现算
   res_<base36>（见 app/kh-core.js 的 hashId），再拿这个 id 请求 /vod-item.json。
   服务端原先只认自己那套 sha1 短 id，接口一律 404「没有这条片子」，分集永远拉不到。
   这里照抄设备端算法，两个 id 都能命中。 */
function clientId(title, url) {
  const s = String(title || '') + '|' + String(url || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return 'res_' + (h >>> 0).toString(36);
}
function itemById(id) {
  const key = String(id || '');
  if (!key) return null;
  const items = readAll();
  const it = items.find((x) => x.id === key) ||
    items.find((x) => x.title === key) ||
    items.find((x) => clientId(x.title, x.urls && x.urls[0]) === key);
  if (!it || it.enabled === false) return null;
  return it;
}

module.exports = { snapshot, query, filterDict, addMany, removeIds, setFlags, patchItems, readAll, itemById, updatesFor, readUpdates, epInfo, epNoOf, diffUpdate, mergeEpsAsUnion, dedupeByTitle, mergeByTitleKey, purgeBlocked, exportFiltered, titleKey, MAX, LEGACY_SNAPSHOT_CAP, CATS, FORMATS, FORMAT_LABELS, classifyUrl, FILE, UPDATES_FILE, mergeArchives };