/* 鸿汇影 · 页面型影视站适配器（1.7.195）
   背景：sizhengxt.com（金牌影院，前端 Next.js + 后端 mw-movie）没有苹果CMS 采集接口，
   片库和分集只能从页面 HTML 的 flight 数据里读；真正的 m3u8 走
   /api/mw-movie/anonymous/v2/video/episode/url 换，需要「应用签名」，且下发地址带
   auth_key 短时效（约 1 小时），入库后必然过期。
   所以这里只采「片库 + 分集元数据」：urls 填官方播放页（format=web），并打 noSrc:true。
   客户端拿到 noSrc 条目时优先跨站换源拿真实地址，换不到才落回网页入口。
   实测（2026-12-23）：
     列表 /vod/show/id/{1电影,2剧集,3综艺,4动画,88短剧}/page/N 每页 48 条，纯 SSR
     详情 /detail/{id} 内嵌 "vodName"/"vodPic"/"vodScore"/"vodSerial"/"episodeList"[{nid,name}] */
const http = require('http');
const https = require('https');
const lib = require('./vod-library');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SITES = {
  sizhengxt: {
    name: '金牌影院',
    base: 'https://sizhengxt.com',
    /* 这类站换域名很勤（实测 www.ivdy.com 302 到 2bwmv4.com，而 2bwmv4 直连超时）。
       按顺序试探，命中「列表页里真有 content-card」的那个才算可用；探测结果缓存 1 小时。 */
    mirrors: ['https://sizhengxt.com', 'https://www.ivdy.com', 'https://2bwmv4.com'],
    /* 站点分类 id → 库内分类（CATS） */
    cats: { 1: '电影', 2: '剧集', 3: '综艺', 4: '动画', 88: '短剧' },
    listPath: (cat, page) => '/vod/show/id/' + cat + '/page/' + page,
    detailPath: (id) => '/detail/' + id,
    playPath: (id, nid) => '/vod/play/' + id + '/sid/' + nid
  }
};

const baseCache = {};   /* 站点 key → { base, at } */
const deadUntil = {};   /* 域名 → 解禁时间戳（1.7.196：探测失败的域 30 分钟内不再白等一次超时） */
const DEAD_MS = 30 * 60 * 1000;

function siteOf(key) {
  const s = SITES[String(key || '').toLowerCase()];
  if (!s) throw new Error('未知页面站点：' + key);
  return s;
}

/* 探一次哪个域名现在能用；探测本身很便宜（每个域 1 次列表请求） */
async function pickBase(key, force) {
  const k = String(key || 'sizhengxt').toLowerCase();
  const site = siteOf(k);
  const hit = baseCache[k];
  if (!force && hit && Date.now() - hit.at < 3600 * 1000) return hit.base;
  const list = [site.base].concat(site.mirrors || []);
  const seen = {};
  for (const b of list) {
    if (!b || seen[b]) continue;
    seen[b] = 1;
    /* 刚失败的域先跳过，别为了一个已知不通的地址白等整段超时 */
    if (force !== true && deadUntil[b] && Date.now() < deadUntil[b]) continue;
    try {
      const html = await getText(b.replace(/\/+$/, '') + site.listPath(88, 1), 12000);
      if (/content-card|href="\/detail\//.test(html)) {
        baseCache[k] = { base: b.replace(/\/+$/, ''), at: Date.now() };
        delete deadUntil[b];
        return baseCache[k].base;
      }
      deadUntil[b] = Date.now() + DEAD_MS;
    } catch (e) { deadUntil[b] = Date.now() + DEAD_MS; /* 这个域不通就试下一个 */ }
  }
  /* 全都不通时，退回上次能用的域名（哪怕还在观察期），总比没有强 */
  return (hit && hit.base) || site.base;
}

function activeBase(key) {
  const k = String(key || 'sizhengxt').toLowerCase();
  return (baseCache[k] && baseCache[k].base) || siteOf(k).base;
}

function resetBase(key) {
  const k = String(key || 'sizhengxt').toLowerCase();
  delete baseCache[k];
}

/* 只收文本，不请求压缩（避免 br/gzip 解码依赖），10 秒超时；超限截断即收工 */
function getText(url, timeout, hop) {
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('bad url')); }
    const mod = u.protocol === 'https:' ? https : http;
    let done = false;
    let buf = '';
    const MAX = 3000000;
    const finish = function (err, txt) {
      if (done) return;
      done = true;
      if (err) reject(err); else resolve(txt || '');
    };
    const req = mod.get(url, {
      timeout: timeout || 12000,
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' }
    }, function (res) {
      /* 站点会把裸域 302 到 www 或镜像域，不跟随就会拿到空 body（实测 len=0） */
      const sc = Number(res.statusCode) || 0;
      if (sc >= 300 && sc < 400 && res.headers && res.headers.location) {
        res.resume();
        done = true;   /* 卡住本轮的 end/error，最终结果交给递归那次 resolve */
        const nextHop = (hop || 0) + 1;
        if (nextHop > 4) { reject(new Error('redirect too many')); return; }
        const to = new URL(res.headers.location, url).href;
        getText(to, timeout, nextHop).then(resolve, reject);
        return;
      }
      if (res.statusCode >= 400) { res.destroy(); return finish(new Error('HTTP ' + res.statusCode)); }
      res.setEncoding('utf8');
      res.on('data', function (d) {
        buf += d;
        if (buf.length >= MAX) { finish(null, buf); try { req.destroy(); } catch (e) {} }
      });
      res.on('end', function () { finish(null, buf); });
      res.on('error', function (e) { finish(e); });
      res.on('aborted', function () { finish(null, buf); });
    });
    req.on('timeout', function () { req.destroy(new Error('timeout')); });
    req.on('error', function (e) { finish(e); });
  });
}

function unesc(s) {
  return String(s || '').replace(/\\"/g, '"').replace(/\\u002F/g, '/');
}

/* 列表页：按 content-card 块切，块内取标题/备注/评分。
   单张卡片含超长 srcSet（多分辨率），实测能到 6KB 以上 —— 早期限定 3000 字会整页匹配失败。 */
function parseList(html, cat) {
  const out = [];
  const re = /<a class="content-card" href="\/detail\/(\d+)">([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const id = m[1];
    const blk = m[2];
    const title = (blk.match(/class="title-name"[^>]*>([^<]{1,60})</) || [])[1] || '';
    const remarks = (blk.match(/class="remarks"[^>]*>\(([^)<]{1,24})\)</) || [])[1] || '';
    const score = Number((blk.match(/class="[^"]*title-pf"[^>]*>([\d.]+)</) || [])[1]) || 0;
    const alt = (blk.match(/<img[^>]*alt="([^"]{1,60})"/) || [])[1] || '';
    if (!/^\d+$/.test(id)) continue;
    out.push({ id, title: title || alt, remarks, score, cat });
  }
  return out;
}

/* 备注 → 集数：(07集) (12全) (8/24) */
function epsFromRemarks(remarks) {
  const s = String(remarks || '');
  let m = s.match(/(\d{1,4})\s*(?:集|话)/);
  if (m) return { n: Number(m[1]), unit: '集' };
  m = s.match(/(\d{1,4})\s*全/);
  if (m) return { n: Number(m[1]), unit: '集' };
  m = s.match(/(\d{1,4})\s*\/\s*(\d{1,4})/);
  if (m) return { n: Number(m[2]), unit: '集' };
  return { n: 0, unit: '' };
}

/* 详情页：flight 是 \" 转义过的 JSON 串，先还原再按字段名取；episodeList 用括号配平扫 */
function parseDetail(html) {
  const u = unesc(html);
  const pick = function (k) {
    const m = u.match(new RegExp('"' + k + '"\\s*:\\s*"([^"]{0,400})"'));
    return m ? m[1] : '';
  };
  const num = function (k) {
    const m = u.match(new RegExp('"' + k + '"\\s*:\\s*(-?[\\d.]+)'));
    return m ? Number(m[1]) : 0;
  };
  const info = {
    name: pick('vodName'),
    pic: pick('vodPic'),
    year: pick('vodYear'),
    area: pick('vodArea'),
    cls: pick('vodClass'),
    actor: pick('vodActor'),
    director: pick('vodDirector'),
    remarks: pick('vodRemarks'),
    version: pick('vodVersion'),
    serial: num('vodSerial'),
    score: num('vodScore'),
    nids: []
  };
  const at = u.indexOf('"episodeList"');
  if (at >= 0) {
    const start = u.indexOf('[', at);
    let depth = 0;
    let end = -1;
    for (let i = start; i < u.length && i < start + 200000; i++) {
      const ch = u[i];
      if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    if (end > start) {
      try {
        const arr = JSON.parse(u.slice(start, end));
        for (const e of arr) {
          const nid = Number(e && e.nid);
          const nm = String((e && e.name) || '').trim().slice(0, 12);
          if (nid > 0) info.nids.push({ nid, name: nm || String(info.nids.length + 1) });
          if (info.nids.length >= 2000) break;
        }
      } catch (e) { /* 分集解析失败就当没拿到，不阻断入库 */ }
    }
  }
  return info;
}

/* 单条 → 库条目形态。noSrc:true 表示「只登记片库，播放走跨站换源」 */
function toItem(site, listRow, detail, baseOverride) {
  const b = String(baseOverride || site.base || '').replace(/\/+$/, '');
  const d = detail || {};
  const title = String(d.name || listRow.title || '').trim();
  if (!title) return null;
  const eps = epsFromRemarks(d.remarks || listRow.remarks);
  const total = Number(d.serial) || eps.n || (d.nids ? d.nids.length : 0);
  /* 分集要落到 eps（带集号）：只塞第一集到 urls 会让多集剧在库里变成「共 1 集」，
     客户端也就没法按集号跨站换源。集号优先取分集名里的数字，取不到用顺序号。 */
  const epsArr = [];
  if (d.nids && d.nids.length) {
    for (let i = 0; i < d.nids.length; i++) {
      const e = d.nids[i];
      const nm = String(e.name || '').trim() || String(i + 1);
      epsArr.push({ name: nm.slice(0, 20), no: lib.epNoOf(nm) || (i + 1), urls: [b + site.playPath(listRow.id, e.nid)] });
    }
  }
  const firstNid = d.nids && d.nids.length ? d.nids[0].nid : 0;
  const playUrl = epsArr.length ? epsArr[0].urls[0]
    : (firstNid ? b + site.playPath(listRow.id, firstNid) : b + site.detailPath(listRow.id));
  const cat = site.cats[listRow.cat] || '电影';
  const bits = [];
  if (d.year) bits.push(d.year);
  bits.push(cat);
  if (total > 0) bits.push('共 ' + total + ' 集');
  else if (d.remarks) bits.push(String(d.remarks).replace(/[()（）]/g, ''));
  const item = {
    title: title.slice(0, 60),
    category: cat,
    subtitle: bits.join(' · ').slice(0, 40),
    urls: [playUrl],
    format: 'web',
    noSrc: true,
    srcSite: site.key || 'sizhengxt',
    pageUrl: b + site.detailPath(listRow.id)
  };
  if (d.pic && /^https?:\/\//i.test(d.pic)) item.cover = d.pic;
  if (epsArr.length > 1) item.eps = epsArr;
  const score = Number(d.score) || Number(listRow.score) || 0;
  if (score > 0) item.rating = Math.min(10, score);
  if (d.actor) item.cast = d.actor.slice(0, 60);
  /* 1.7.196：导演单独入库，播放页给「导演」标签、搜索也能按导演名命中 */
  if (d.director) item.director = String(d.director).slice(0, 60);
  const tags = String(d.cls || '').split(/[,，\/]/).map((t) => t.trim()).filter(Boolean).slice(0, 4);
  if (tags.length) item.tags = tags;
  const noteBits = [];
  if (d.actor) noteBits.push('主演：' + d.actor);
  if (d.area) noteBits.push(d.area);
  if (total > 0) noteBits.push('共 ' + total + ' 集（本页只登记片库）');
  item.note = noteBits.join(' · ').slice(0, 120) || '本页只登记片库，播放自动换源';
  return item;
}

/* 抓一批：cats 传站点分类 id 数组，pages 每类页数。不写库，返回条目 + 统计
   1.7.195 起支持：
     pagesPerCat  每类推几页（优先于 pages，两参兼容）
     startPages   {分类:起始页}，全量断点续翻用
     skipKnown    {详情id: 已入库集数}，已知且未变则跳过详情请求（增量省 90% 流量）
     gapMs        两次详情请求之间的间隔（限速，避免被站方封）
     listGapMs    列表页之间的间隔
     detail       false = 只读列表不抓详情（全量建库用，200 次请求覆盖全站）
     restEvery / restMs  抓满 N 条详情就休息一会（实测连续 240 条后站点会进冷却期）
     maxItems     本轮条目上限（防长跑卡死） */
async function fetchItems(opts) {
  const o = opts || {};
  const key = String(o.site || 'sizhengxt').toLowerCase();
  const site = siteOf(key);
  const base = String(o.base || activeBase(key)).replace(/\/+$/, '');
  const cats = (Array.isArray(o.cats) && o.cats.length ? o.cats : [88]).map(Number).filter(function (c) { return site.cats[c]; });
  const gap = Math.max(0, Math.min(10000, Number(o.gapMs) || 0));
  const listGap = Math.max(0, Math.min(20000, Number(o.listGapMs) || 0));
  const restEvery = Math.max(0, Number(o.restEvery) || 0);
  const restMs = Math.max(0, Math.min(600000, Number(o.restMs) || 0));
  const withDetail = o.detail !== false;
  const coolMs = Math.max(2000, Math.min(120000, Number(o.coolMs) || 10000));
  const skipKnown = (o.skipKnown && typeof o.skipKnown === 'object') ? o.skipKnown : null;
  const maxItems = Math.max(0, Number(o.maxItems) || 0);
  const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  /* 站点有频率防护（实测 250ms 连发会 307 到 /GE/CC/VALIDATOR 或直接 403，冷却后自动恢复）。
     命中限流就等一段时间再试一次，仍失败才计为失败；连续失败还会触发更长的冷却。 */
  const fetchText = async function (url, timeout) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await getText(url, timeout); }
      catch (e) {
        lastErr = e;
        const msg = String((e && e.message) || '');
        if (attempt === 0 && /40[13]|429|5\d\d|redirect/.test(msg)) { await wait(coolMs); continue; }
        throw e;
      }
    }
    throw lastErr;
  };
  let failStreak = 0;
  let coolUsed = 0;
  const out = { site: key, cats: cats, listed: 0, detailOk: 0, detailFail: 0, skipped: 0, cools: 0, items: [], error: null, pages: {} };
  for (const cat of cats) {
    const from = Math.max(1, Number((o.startPages || {})[cat]) || 1);
    const span = Math.max(1, Number(o.pagesPerCat) || Number(o.pages) || 1);
    out.pages[cat] = { from: from, span: span, lastPage: 0, end: false };
    for (let p = from; p < from + span; p++) {
      if (maxItems && out.items.length >= maxItems) break;
      if (listGap && p > from) await wait(listGap);
      let html = '';
      try {
        html = await fetchText(base + site.listPath(cat, p), 20000);
      } catch (e) {
        out.error = out.error || ('列表 ' + cat + '/' + p + ' 失败：' + e.message);
        continue;
      }
      const rows = parseList(html, cat);
      out.listed += rows.length;
      out.pages[cat].lastPage = p;
      for (const row of rows) {
        if (maxItems && out.items.length >= maxItems) break;
        /* 列表备注已带集数，跟库里一致就不必抓详情页（一页 48 条 × 每条几百 KB，省下来很可观） */
        const declared = epsFromRemarks(row.remarks).n;
        /* 库里 eps 为 0 的（历史单集壳）不跳过：必须重抓一次把分集补进去 */
        if (skipKnown && Number(skipKnown[row.id]) > 0 && declared <= Number(skipKnown[row.id])) { out.skipped++; continue; }
        let d = null;
        if (withDetail) {
          try {
            if (gap) await wait(gap);
            /* 每抓满 restEvery 条主动歇一会：实测连续 240 条详情请求会让站点进入冷却期（403） */
            if (restEvery && restMs && out.detailOk && (out.detailOk % restEvery === 0)) {
              await wait(restMs);
              out.rests = (out.rests || 0) + 1;
            }
            d = parseDetail(await fetchText(base + site.detailPath(row.id), 20000));
            out.detailOk++;
            failStreak = 0;
          } catch (e) {
            out.detailFail++;
            failStreak++;
            out.error = out.error || ('详情 ' + row.id + ' 失败：' + e.message);
            /* 连续 3 条失败基本等于被限流：冷却 30 秒再往下走，最多 6 次，避免硬扛被封 */
            if (failStreak >= 3 && coolUsed < 6) {
              failStreak = 0; coolUsed++; out.cools++;
              await wait(30000);
            }
          }
        }
        const item = toItem(site, row, d, base);
        if (item) out.items.push(item);
      }
      /* 列表翻页到底：本页不足 8 条就当没更多 */
      if (rows.length < 8) { out.pages[cat].end = true; }
      /* 每翻完一页回吐进度：全量要跑几百页，中途被重启也能从这一页接着走 */
      if (typeof o.onPage === 'function') {
        try { o.onPage(cat, p, out.pages[cat].end, out); } catch (e) {}
      }
      if (out.pages[cat].end) break;
    }
  }
  return out;
}

/* 抓取并入库（走 vod-library.addMany，成人过滤/去重/规范化都在那一道） */
async function collect(opts) {
  const r = await fetchItems(opts);
  const rep = { ok: true, site: r.site, listed: r.listed, detailOk: r.detailOk, detailFail: r.detailFail };
  if (r.error) rep.error = r.error;
  if (!r.items.length) { rep.added = 0; rep.note = '没有抓到条目'; return rep; }
  try {
    const w = await lib.addMany(r.items);
    /* addMany 返回 { ok, added, updated, rejected, errors, count }；rejected 里含成人过滤与格式非法 */
    rep.added = Number(w && w.added) || 0;
    rep.updated = Number(w && w.updated) || 0;
    rep.rejected = Number(w && w.rejected) || 0;
    rep.count = Number(w && w.count) || r.items.length;
    try { rep.total = (lib.readAll() || []).length; } catch (e) { rep.total = 0; }
  } catch (e) {
    rep.ok = false;
    rep.error = e.message;
  }
  return rep;
}

/* ===== 自动抓取（1.7.195）=====
   语义：
     - 不限数量：全量一路翻到底（不设条目上限、不设页数上限），增量每类只翻最新 1 页
     - 只有两条非数量护栏：请求间隔（默认 250ms，礼貌抓取不封 IP）、连续 3 轮 0 条自动暂停并告警
     - 断点持久化：每翻完一页写一次 cursor，重启后从那一页接着走，不重头再来
     - 与主采集互斥：主采集（vod-collect）在跑就让路，不抢带宽
   状态文件：server/data/vod-htmlsite.json
   环境变量：KH_VOD_HTMLSITE=0 关闭；KH_VOD_HTMLSITE_INC_H=2 改增量周期（小时） */
const fs = require('fs');
const ndPath = require('path');

const HS_DATA = ndPath.join(__dirname, 'data');
const HS_STATE = ndPath.join(HS_DATA, 'vod-htmlsite.json');
const CAT_IDS = [1, 2, 3, 4, 88];

const HS_DEFAULTS = {
  enabled: true,
  incEveryMs: 2 * 3600 * 1000,      /* 增量：每 2 小时 */
  incPages: 2,                       /* 增量每类翻最新 2 页（96 条） */
  fullEveryMs: 24 * 3600 * 1000,     /* 全量：扫完一轮后隔 24 小时再来 */
  fullPagesPerRound: 40,             /* 全量每轮各类推 40 页（合计约 200 请求/轮，不触发限流） */
  partialWaitMs: 30 * 60 * 1000,     /* 全站没扫完时，30 分钟后接着下一块 */
  gapMs: 900,                        /* 详情请求间隔（250ms 会被限流，900ms 稳定） */
  listGapMs: 1200,                   /* 列表页间隔 */
  restEvery: 30,                     /* 每 30 条详情歇一次 */
  restMs: 90000,                     /* 歇 90 秒（站点按速率封，长跑必须喘气） */
  coolMs: 15000,                     /* 命中限流后的等待 */
  zeroStreakMax: 2,                  /* 1.7.196：连续 2 轮列表 0 条 → 暂停（原来 3 轮，最快 24 小时才发现改版） */
  banMs: 600000                      /* 1.7.196：403/封 IP 级冷却 10 分钟，再失败才换域名 */
};

function hsCfg(raw) {
  const o = Object.assign({}, HS_DEFAULTS, (raw && typeof raw === 'object') ? raw : {});
  if (String(process.env.KH_VOD_HTMLSITE || '') === '0') o.enabled = false;
  /* 1.7.197：客户版（electron 传 KH_CLIENT_ONLY=1）默认不跑页面源。
     这条线产出的条目没有可播直连源（原站网页 + 1 小时签名地址），只能进"待补源"候选池，
     对客户没有任何可用价值，却要占客户带宽、还可能被站点封 IP。
     客户机追新靠常规采集站（40+ 站，带直连 m3u8）；页面源由开发端跑，等别的站覆盖后自然合并出可播源。
     要在一台机器上强行打开：KH_VOD_HTMLSITE=1。 */
  if (String(process.env.KH_CLIENT_ONLY || '') === '1' && String(process.env.KH_VOD_HTMLSITE || '') !== '1') o.enabled = false;
  const incH = Number(process.env.KH_VOD_HTMLSITE_INC_H);
  if (isFinite(incH) && incH > 0) o.incEveryMs = incH * 3600 * 1000;
  return o;
}

function hsRead() {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(HS_STATE, 'utf8')); } catch (e) { s = null; }
  return (s && typeof s === 'object') ? s : {};
}

function hsWrite(s) {
  try {
    fs.mkdirSync(HS_DATA, { recursive: true });
    const tmp = HS_STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, HS_STATE);
  } catch (e) { /* 状态写不进去不影响抓取本身 */ }
}

function siteState(s, key) {
  s.sites = (s.sites && typeof s.sites === 'object') ? s.sites : {};
  const cur = (s.sites[key] && typeof s.sites[key] === 'object') ? s.sites[key] : {};
  const st = Object.assign({ cursor: {}, sweptAt: null, lastIncAt: null, lastFullAt: null, zeroStreak: 0, paused: false, pausedReason: '', last: null }, cur);
  st.cursor = (st.cursor && typeof st.cursor === 'object') ? st.cursor : {};
  s.sites[key] = st;
  return st;
}

/* 库里已知「详情 id → 集数」：增量阶段列表备注没变化就不抓详情页（省掉 90%+ 流量） */
function knownIndex(key) {
  const map = {};
  let all = [];
  try { all = lib.readAll() || []; } catch (e) { all = []; }
  for (const it of all) {
    if (!it || String(it.srcSite || '') !== key) continue;
    const m = String(it.pageUrl || '').match(/\/detail\/(\d+)/);
    if (!m) continue;
    const n = Array.isArray(it.eps) ? it.eps.length : 0;
    map[m[1]] = Math.max(n, Number(map[m[1]]) || 0);
  }
  return map;
}

let hsBusy = false;

async function runRound(kind, siteKey) {
  const mode = kind === 'full' ? 'full' : 'inc';
  const key = String(siteKey || 'sizhengxt').toLowerCase();
  siteOf(key);
  const cfg = hsCfg(hsRead().config);
  if (hsBusy) return { ok: false, skipped: true, error: '页面源上一轮还在跑' };
  /* 1.7.197：全量扫站只允许开发端做。
     理由（2026-12-23 实测）：full 为了压请求量只读列表、不抓详情，一次能推进 7000+ 条，
     但这些条目只有原站网页地址（1 小时过期）、sources 一路都没有，客户点开就是死路，
     而播放页还写着「点换源从别的站取线路」——没有线路可切，比搜不到更伤。
     全量属于"建待补源候选池"的开发端动作，客户机只跑增量（增量带详情，抓到的都能播）。 */
  if (mode === 'full' && String(process.env.KH_CLIENT_ONLY || '') === '1') {
    return { ok: false, skipped: true, error: '全量扫站仅开发端执行（客户机只跑增量追新）' };
  }
  try { if (require('./vod-collect').status().running) return { ok: false, skipped: true, error: '主采集进行中，让路' }; } catch (e) {}
  hsBusy = true;
  const startedAt = Date.now();
  const st0 = hsRead();
  const st = siteState(st0, key);
  if (st.paused) { hsBusy = false; return { ok: false, skipped: true, error: '已暂停：' + (st.pausedReason || '') }; }
  try {
    const known = mode === 'inc' ? knownIndex(key) : null;
    /* 这类站域名漂得快，开跑前先确认哪个域名现在能出页面（有缓存，1 小时内不重探） */
    try { await pickBase(key, false); } catch (e) {}
    const startPages = {};
    if (mode === 'full') for (const c of CAT_IDS) startPages[c] = Math.max(1, Number(st.cursor[c]) || 1);
    const onPage = function (cat, page, end) {
      const s = hsRead();
      const t = siteState(s, key);
      t.cursor[cat] = end ? 1 : page + 1;
      hsWrite(s);
    };
    const r = await fetchItems({
      site: key,
      cats: CAT_IDS,
      pagesPerCat: mode === 'full' ? (cfg.fullPagesPerRound || 40) : cfg.incPages,   /* 全量每轮各类推 40 页（整站分多轮打完，总量不设上限） */
      startPages: startPages,
      skipKnown: known,
      /* 全量只读列表（200 次请求盖住全站片库，几分钟跑完）；
         分集详情交给增量轮与后续慢补，避免把站点惹毛进冷却期 */
      detail: mode !== 'full',
      gapMs: cfg.gapMs,
      listGapMs: cfg.listGapMs,
      restEvery: cfg.restEvery,
      restMs: cfg.restMs,
      coolMs: (cfg.coolMs || 15000),
      onPage: onPage
    });
    let rep = { added: 0, updated: 0, rejected: 0 };
    let addErr = null;
    if (r.items.length) {
      /* 1.7.197：页面源（只登记片库、不落可播直连）产出的条目一律以下架状态入库，
         不论全量还是增量——它们的 urls 是原站网页、eps 里的地址带 1 小时签名，
         上架后客户点开就是死路。等别的站采到同片、合并出真实 sources，
         addMany 会用新条目整体替换（enabled 回到 true），那时才算能播、自动上架。 */
      for (const it of r.items) {
        if (it.noSrc === true && (!Array.isArray(it.sources) || it.sources.length === 0)) {
          it.enabled = false;
          it.note = String(it.note || '').slice(0, 100) + ' · 待补源（未上架）';
        }
      }
      try { rep = (await lib.addMany(r.items)) || rep; } catch (e) { addErr = String((e && e.message) || e); }
    }
    const allEnd = CAT_IDS.every(function (c) { return !!(r.pages[c] && r.pages[c].end); });
    const s = hsRead();
    const t = siteState(s, key);
    t.last = {
      kind: mode, at: new Date().toISOString(), ms: Date.now() - startedAt,
      listed: r.listed, detailOk: r.detailOk, detailFail: r.detailFail, skipped: r.skipped, cools: r.cools,
      items: r.items.length, added: Number(rep.added) || 0, updated: Number(rep.updated) || 0,
      rejected: Number(rep.rejected) || 0, error: r.error || addErr || null
    };
    if (mode === 'full') t.lastFullAt = t.last.at; else t.lastIncAt = t.last.at;
    if (mode === 'full' && allEnd) { t.sweptAt = t.last.at; for (const c of CAT_IDS) t.cursor[c] = 1; }
    if (!r.listed) {
      t.zeroStreak = (Number(t.zeroStreak) || 0) + 1;
      if (t.zeroStreak >= cfg.zeroStreakMax) {
        t.paused = true;
        t.pausedReason = '连续 ' + t.zeroStreak + ' 轮抓不到列表页（站点可能改版或被封），已自动暂停，人工核对后恢复';
        console.warn('[页面源] ' + t.pausedReason);
      }
    } else t.zeroStreak = 0;
    /* 一条列表都没抓到，且报错看着像域名失效/限流：清掉域名缓存，下一轮重新探测 */
    if (!r.listed && /40[13]|429|redirect|timeout|ENOTFOUND|ECONN/i.test(String(r.error || ''))) {
      if (/40[13]|429/.test(String(r.error || ''))) {
        /* 1.7.196：403/429 是站点级封禁，接着撞只会把封禁时间拉长。
           先长退避 10 分钟（这期间不换域名，同一套 CC 防护换域也一样挡），
           退避结束后仍不通再由上面的 resetBase 走换域名逻辑。 */
        t.cooldownUntil = Date.now() + (cfg.banMs || 600000);
        t.cooldownReason = '站点返回 ' + String(r.error || '').slice(0, 40) + '，已退避 10 分钟';
        console.warn('[页面源] ' + t.cooldownReason);
      } else {
        try { resetBase(key); } catch (e) {}
      }
    }
    hsWrite(s);
    console.log('[页面源] ' + mode + ' 完成：列表 ' + r.listed + ' · 详情 ' + r.detailOk + '/' + (r.detailOk + r.detailFail)
      + ' · 跳过已知 ' + r.skipped + ' · 入库新增 ' + (Number(rep.added) || 0) + ' · 更新 ' + (Number(rep.updated) || 0)
      + (allEnd && mode === 'full' ? ' · 全站已扫完' : '') + ' · ' + Math.round((Date.now() - startedAt) / 1000) + 's');
    return {
      ok: !!(r.listed || r.items.length), kind: mode, site: key,
      listed: r.listed, detailOk: r.detailOk, detailFail: r.detailFail, skipped: r.skipped, cools: r.cools,
      items: r.items.length, added: Number(rep.added) || 0, updated: Number(rep.updated) || 0,
      rejected: Number(rep.rejected) || 0, swept: !!(mode === 'full' && allEnd),
      ms: Date.now() - startedAt, error: r.error || addErr || null
    };
  } catch (e) {
    const s = hsRead();
    const t = siteState(s, key);
    t.zeroStreak = (Number(t.zeroStreak) || 0) + 1;
    t.last = { kind: mode, at: new Date().toISOString(), ms: Date.now() - startedAt, error: String((e && e.message) || e) };
    if (t.zeroStreak >= cfg.zeroStreakMax) {
      t.paused = true;
      t.pausedReason = '连续 ' + t.zeroStreak + ' 轮抓取异常，已自动暂停，人工核对后恢复';
    }
    hsWrite(s);
    console.warn('[页面源] ' + mode + ' 失败：' + String((e && e.message) || e));
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    hsBusy = false;
  }
}

let hsTimer = null;

function hsTick() {
  try {
    const s = hsRead();
    const cfg = hsCfg(s.config);
    if (!cfg.enabled || hsBusy) return;
    const st = siteState(hsRead(), 'sizhengxt');
    if (st.paused) return;
    /* 1.7.196：站点级封禁退避中，这一拍什么都不做 */
    if (st.cooldownUntil && Date.now() < Number(st.cooldownUntil)) return;
    const now = Date.now();
    const lastFull = st.lastFullAt ? Date.parse(st.lastFullAt) : 0;
    const lastInc = st.lastIncAt ? Date.parse(st.lastIncAt) : 0;
    /* 全站没扫完就 30 分钟接着下一块，扫完了才等 24 小时 */
    const fullIncomplete = CAT_IDS.some(function (c) { return (Number(st.cursor[c]) || 1) > 1; });
    const fullWait = fullIncomplete ? (cfg.partialWaitMs || 30 * 60 * 1000) : cfg.fullEveryMs;
    const fullDue = !lastFull || (now - lastFull >= fullWait);
    const incDue = !lastInc || (now - lastInc >= cfg.incEveryMs);
    if (fullDue) { Promise.resolve(runRound('full')).catch(function () {}); return; }
    if (incDue) { Promise.resolve(runRound('inc')).catch(function () {}); }
  } catch (e) { /* 单拍失败不影响服务 */ }
}

function start() {
  if (hsTimer) return hsTimer;
  const cfg = hsCfg(hsRead().config);
  const st = siteState(hsRead(), 'sizhengxt');
  console.log('[页面源] 自动抓取' + (cfg.enabled ? ('已排期：增量每 ' + Math.round(cfg.incEveryMs / 3600000) + ' 小时 · 全量每天一轮 · 不限数量') : '已关闭')
    + (st.paused ? '（当前暂停：' + st.pausedReason + '）' : ''));
  hsTimer = setInterval(hsTick, 5 * 60 * 1000);
  if (hsTimer.unref) hsTimer.unref();
  /* 启动 3 分钟后再首跑：避开开机自采集与更新检查同一段带宽 */
  const boot = setTimeout(hsTick, 3 * 60 * 1000);
  if (boot.unref) boot.unref();
  return hsTimer;
}

function status() {
  const s = hsRead();
  const cfg = hsCfg(s.config);
  const st = (s.sites && s.sites.sizhengxt) ? s.sites.sizhengxt : {};
  return {
    ok: true, enabled: cfg.enabled !== false, running: hsBusy,
    config: { incEveryMs: cfg.incEveryMs, incPages: cfg.incPages, fullEveryMs: cfg.fullEveryMs, gapMs: cfg.gapMs, listGapMs: cfg.listGapMs, restEvery: cfg.restEvery, restMs: cfg.restMs, zeroStreakMax: cfg.zeroStreakMax },
    site: Object.assign({ cursor: {}, zeroStreak: 0, paused: false }, st),
    localTime: new Date().toLocaleString('zh-CN')
  };
}

function update(patch) {
  const s = hsRead();
  s.config = Object.assign({}, hsCfg(s.config), patch || {});
  delete s.config.time;
  hsWrite(s);
  return status();
}

/* 站点改版/解封后人工恢复：清暂停与失败计数，cursor 保留（继续没扫完的位置） */
function resume(siteKey) {
  const s = hsRead();
  const t = siteState(s, String(siteKey || 'sizhengxt').toLowerCase());
  t.paused = false; t.pausedReason = ''; t.zeroStreak = 0;
  hsWrite(s);
  return status();
}

module.exports = {
  SITES, getText, parseList, parseDetail, toItem, fetchItems, collect, epsFromRemarks,
  pickBase, activeBase, resetBase,
  runRound, start, status, update, resume, knownIndex
};
