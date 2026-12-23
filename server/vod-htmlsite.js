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
    key: 'sizhengxt',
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
  },
  /* 1.7.197：茶杯狐官网（苹果CMS 重写静态站）。为什么加它：站点稳定（列表/详情/播放页全 200，
     52–58KB，58–970ms）、结构最规整、体量 33.6 万条（电影 1460 页 / 剧集 400 / 综艺 112 / 动漫 187，
     每页 156 条），比金牌大 40 倍。播放页里直接给 ffzy 系 m3u8（实测清单 200、可播，
     但分片偶有 8s+ 慢、两路里会有一路死），所以走「分集存播放页 URL + 播放时现取直链」，
     不预存直链（避免过期与两路只剩一路的坑）。
     分集 0-based：第 1 集是 /play/{id}-0-0.html，与详情页 nids 的 nid 一致。 */
  xfxfxs: {
    key: 'xfxfxs',
    name: '茶杯狐',
    kind: 'maccms',
    base: 'https://www.xfxfxs.com',
    mirrors: ['https://www.xfxfxs.com', 'https://xfxfxs.com'],
    cats: { 1: '电影', 2: '剧集', 3: '综艺', 4: '动画' },
    listPath: (cat, page) => (page <= 1 ? '/frim/index' + cat + '.html' : '/frim/index' + cat + '-' + page + '.html'),
    detailPath: (id) => '/movie/index' + id + '.html',
    playPath: (id, ep) => '/play/' + id + '-0-' + ep + '.html'
  },
  /* 1.7.198：金牌影院的公开镜像站 jpai2.cc —— 和 sizhengxt 同源片库，但模板不一样，
     关键是**播放页静态就带 player_aaaa**（{"url":"https://v.lzcdn27.com/…/index.m3u8"}），
     一次请求就能拿到直链，不需要签名接口（sizhengxt 那条路走死就是因为要 mw-movie 签名）。
     实测（2026-12-23）：
       列表 /fenlei/{cat}（第 2 页起 /fenlei/{cat}/{page}）每页 48 条，分类 1电影 2剧集 3动画 4综艺 5短剧
         （42 是「即将上映」，没有线路，不采）
       详情 /ce/{id}：h1 片名、og:image 封面、/chi/{id}/{sid}/{n} 分集
       播放 /chi/{id}/{sid}/{n}：player_aaaa.url + link_next，lzcdn 系 CDN（清单 200、无 KEY、223 片）
     分集存播放页 URL（web 型），播放时由 vod-webresolve 现取直链。 */
  jpai: {
    key: 'jpai',
    name: '金牌影院镜像',
    kind: 'jpai',
    base: 'https://www.jpai2.cc',
    mirrors: ['https://www.jpai2.cc', 'https://jpai2.cc'],
    cats: { 1: '电影', 2: '剧集', 3: '动画', 4: '综艺', 5: '短剧' },
    listPath: (cat, page) => (page <= 1 ? '/fenlei/' + cat : '/fenlei/' + cat + '/' + page),
    detailPath: (id) => '/ce/' + id,
    playPath: (id, n, sid) => '/chi/' + id + '/' + (sid || 1) + '/' + n
  }
};

/* 站点分类 id 列表：从 site.cats 推，不再写死（金牌含短剧 88，茶杯狐只有 1–4） */
function catIdsOf(site) {
  return Object.keys((site && site.cats) || {}).map(Number).filter(function (n) { return n > 0; });
}

const baseCache = {};   /* 站点 key → { base, at } */
const deadUntil = {};   /* 域名 → 解禁时间戳（1.7.196：探测失败的域 30 分钟内不再白等一次超时） */
const DEAD_MS = 30 * 60 * 1000;

function siteOf(key) {
  const k = String(key || '').toLowerCase();
  const s = SITES[k];
  if (!s) throw new Error('未知页面站点：' + key);
  if (!s.key) s.key = k;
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
      const probeCat = catIdsOf(site)[0] || 1;
      const html = await getText(b.replace(/\/+$/, '') + site.listPath(probeCat, 1), 12000);
      if (/content-card|module-item|href="\/detail\/|href="\/movie\/index|href="\/ce\/\d+"/.test(html)) {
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
function parseList(html, cat, site) {
  if (site && site.kind === 'maccms') return parseListMac(html, cat);
  if (site && site.kind === 'jpai') return parseListJpai(html, cat);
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

/* 茶杯狐（苹果CMS 重写）列表页：按 <div class="module-item"> 切块，块内取 id/title/封面/备注。
   实测单块约 700 字，含懒加载封面 data-src（真址）与 src（占位 loading.png）。
   封面域是 http://web.feifeiacc.vip 这类，入库时统一升级到 https，避免客户机混合内容被拦。 */
function parseListMac(html, cat) {
  const out = [];
  const chunks = String(html || '').split('<div class="module-item">');
  for (let i = 1; i < chunks.length; i++) {
    const b = chunks[i].slice(0, 1600);
    const href = b.match(/href="\/movie\/index(\d+)\.html"/);
    if (!href) continue;
    let title = (b.match(/class="module-item-title"[^>]*title="([^"]{1,80})"/) || [])[1] || '';
    if (!title) title = (b.match(/alt="([^"]{1,80})"/) || [])[1] || '';
    if (!title) title = (b.match(/class="module-item-title"[^>]*>([^<]{1,80})</) || [])[1] || '';
    let pic = (b.match(/data-src="([^"]+)"/) || [])[1] || '';
    if (!pic) pic = (b.match(/<img[^>]+src="(https?:[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i) || [])[1] || '';
    if (/^http:\/\//i.test(pic)) pic = pic.replace(/^http:/i, 'https:');
    const remarks = (b.match(/class="module-item-text"[^>]*>([^<]{0,24})</) || [])[1] || '';
    out.push({ id: href[1], title: title.trim(), remarks: remarks.trim(), score: 0, pic: pic, cat: cat });
  }
  return out;
}

/* 茶杯狐详情页：h1 是片名、og:image 是封面、video-info-itemtitle 后面跟「导演：/更新：」、
   contentLocation 是地区、module-player-list 里是全部 /play/{id}-{线路}-{集}.html。
   分集的 nid 直接用集序号（0-based），与 site.playPath(id, ep) 对齐。 */
function parseDetailMac(html) {
  const h = String(html || '');
  /* 人名清洗：这类站输出带 &nbsp; 与前导 "/ "（多人用 / 分隔），还有「内详」这类占位词 */
  const clean = function (s) {
    let t = String(s || '').replace(/&nbsp;/gi, ' ').replace(/\u00a0/g, ' ');
    t = t.replace(/^[\s/、,，|]+/, '').replace(/[\s]*\/[\s]*/g, '、').replace(/\s+/g, ' ').trim();
    if (/^(内详|暂无|未知|无)$/.test(t)) return '';
    return t;
  };
  const info = { name: '', pic: '', year: '', area: '', cls: '', actor: '', director: '', remarks: '', version: '', serial: 0, score: 0, nids: [] };
  const h1 = h.match(/<h1[^>]*>([\s\S]{0,80}?)<\/h1>/i);
  if (h1) info.name = h1[1].replace(/<[^>]+>/g, '').trim();
  const og = h.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
  if (og) info.pic = /^http:\/\//i.test(og[1]) ? og[1].replace(/^http:/i, 'https:') : og[1];
  if (!info.pic) {
    const im = h.match(/<img[^>]+(?:data-src|src)="(https?:[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);
    if (im) info.pic = /^http:\/\//i.test(im[1]) ? im[1].replace(/^http:/i, 'https:') : im[1];
  }
  const field = function (label) {
    const m = h.match(new RegExp('video-info-itemtitle">' + label + '[：:]</span>([\\s\\S]{0,240}?)</div>'));
    if (!m) return '';
    return m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  };
  info.director = clean(field('导演'));
  info.remarks = field('更新');
  const area = h.match(/itemprop="contentLocation">([^<]{1,20})</);
  if (area) info.area = area[1].trim();
  const y = h.match(/(?:于|年份[：:])\s*((?:19|20)\d{2})\s*年/);
  if (y) info.year = y[1];
  if (!info.year) {
    const y2 = h.match(/itemprop="datePublished"[^>]*content="((?:19|20)\d{2})/);
    if (y2) info.year = y2[1];
  }
  const actor = h.match(/video-info-itemtitle">主演[：:]<\/span>([\s\S]{0,300}?)<\/div>/);
  if (actor) info.actor = clean(actor[1].replace(/<[^>]+>/g, ' ')).slice(0, 80);
  const cls = h.match(/video-info-itemtitle">类型[：:]<\/span>([\s\S]{0,200}?)<\/div>/);
  if (cls) info.cls = cls[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  /* 分集：只取线路 0（xfxfxs 每片一般 1–2 条线路，0 号最全），按集序号去重排序 */
  const seen = {};
  const re = /<a[^>]+href="\/play\/\d+-(\d+)-(\d+)\.html"[^>]*>([^<]{0,14})<\/a>/g;
  let m;
  while ((m = re.exec(h))) {
    if (m[1] !== '0') continue;
    const ep = Number(m[2]);
    if (!isFinite(ep) || ep < 0 || seen[ep]) continue;
    seen[ep] = 1;
    const nm = String(m[3] || '').trim();
    info.nids.push({ nid: ep, name: nm || ('第' + (ep + 1) + '集') });
    if (info.nids.length >= 2000) break;
  }
  info.nids.sort(function (a, b) { return a.nid - b.nid; });
  info.serial = info.nids.length;
  return info;
}

/* 金牌镜像（jpai2）列表页：卡片是 <a class="card-animated …" href="/ce/{id}"> 紧跟 <img alt="片名" src="封面">。
   没有「备注」字段，更新到第几集只写在详情页，所以这里 remarks 留空，靠详情页补。 */
function parseListJpai(html, cat) {
  const out = [];
  const parts = String(html || '').split(/href="\/ce\/(\d+)"/);
  const seen = {};
  for (let i = 1; i < parts.length - 1; i += 2) {
    const id = parts[i];
    if (!/^\d+$/.test(id) || seen[id]) continue;
    seen[id] = 1;
    const b = String(parts[i + 1] || '').slice(0, 1500);
    const alt = (b.match(/alt="([^"]{1,60})"/) || [])[1] || '';
    if (!alt) continue;
    let pic = (b.match(/<img[^>]+src="(https?:[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i) || [])[1] || '';
    if (/^http:\/\//i.test(pic)) pic = pic.replace(/^http:/i, 'https:');
    const rem = (b.match(/(更新至\s*第?\s*\d+\s*集|全\s*\d+\s*集|完结|连载中)/) || [])[1] || '';
    out.push({ id: id, title: alt.trim(), remarks: rem, score: 0, pic: pic, cat: cat });
  }
  return out;
}

/* 金牌镜像详情页：h1 片名、og:image 封面、title 里带年份、正文「更新至第07集」、
   分集是 /chi/{id}/{sid}/{n}。只取 sid 最小的一条线路（多线路时 1 号通常最全）。 */
function parseDetailJpai(html, id) {
  const h = String(html || '');
  const info = { name: '', pic: '', year: '', area: '', cls: '', actor: '', director: '', remarks: '', version: '', serial: 0, score: 0, nids: [] };
  const h1 = h.match(/<h1[^>]*>([\s\S]{0,80}?)<\/h1>/i);
  if (h1) info.name = h1[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
  const og = h.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
  if (og && og[1]) info.pic = /^http:\/\//i.test(og[1]) ? og[1].replace(/^http:/i, 'https:') : og[1];
  const ti = (h.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
  const y = ti.match(/((?:19|20)\d{2})/);
  if (y) info.year = y[1];
  const rem = h.match(/(更新至\s*第?\s*\d+\s*集|全\s*\d+\s*集|已完结|连载中)/);
  if (rem) info.remarks = rem[1];
  const ar = h.match(/<title>[^<]*_([^<_]{2,8})_金牌影院/);
  if (ar) info.cls = ar[1];
  /* 分集：按 sid 分组，取最小 sid。
     实测分集链接的 a 标签里是 svg 图标 + 数字，`>文本</a>` 这种整块匹配会漏，所以只认 href，
     集名统一用「第N集」（站上本来就是纯数字角标，没有单独的集名）。 */
  if (/^\d+$/.test(String(id))) {
    const re = new RegExp('href="/chi/' + id + '/(\\d+)/(\\d+)"', 'g');
    const byLine = {};
    let m;
    while ((m = re.exec(h))) {
      const sid = Number(m[1]);
      const n = Number(m[2]);
      if (!sid || !n) continue;
      if (!byLine[sid]) byLine[sid] = {};
      if (byLine[sid][n]) continue;
      byLine[sid][n] = { nid: n, sid: sid, name: '第' + n + '集' };
      if (Object.keys(byLine[sid]).length >= 2000) break;
    }
    const sids = Object.keys(byLine).map(Number).sort(function (a, b) { return a - b; });
    if (sids.length) {
      const best = byLine[sids[0]];
      info.nids = Object.keys(best).map(function (k) { return best[k]; })
        .sort(function (a, b) { return a.nid - b.nid; });
    }
  }
  info.serial = info.nids.length;
  return info;
}

/* 备注 → 集数：(07集) (12全) (8/24) */
function epsFromRemarks(remarks) {  const s = String(remarks || '');
  let m = s.match(/(\d{1,4})\s*(?:集|话)/);
  if (m) return { n: Number(m[1]), unit: '集' };
  m = s.match(/(\d{1,4})\s*全/);
  if (m) return { n: Number(m[1]), unit: '集' };
  m = s.match(/(\d{1,4})\s*\/\s*(\d{1,4})/);
  if (m) return { n: Number(m[2]), unit: '集' };
  return { n: 0, unit: '' };
}

/* 详情页：flight 是 \" 转义过的 JSON 串，先还原再按字段名取；episodeList 用括号配平扫 */
function parseDetail(html, site) {
  if (site && site.kind === 'maccms') return parseDetailMac(html);
  if (site && site.kind === 'jpai') return parseDetailJpai(html, arguments[2]);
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
      epsArr.push({ name: nm.slice(0, 20), no: lib.epNoOf(nm) || (i + 1), urls: [b + site.playPath(listRow.id, e.nid, e.sid)] });
    }
  }
  const firstNid = d.nids && d.nids.length ? d.nids[0].nid : 0;
  const playUrl = epsArr.length ? epsArr[0].urls[0]
    : (firstNid ? b + site.playPath(listRow.id, firstNid, (d.nids[0] && d.nids[0].sid)) : b + site.detailPath(listRow.id));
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
  else if (listRow.pic && /^https?:\/\//i.test(listRow.pic)) item.cover = listRow.pic;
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
  const cats = (Array.isArray(o.cats) && o.cats.length ? o.cats : catIdsOf(site)).map(Number).filter(function (c) { return site.cats[c]; });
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
  const t0 = Date.now();
  const budgetMs = Math.max(0, Number(o.budgetMs) || 0);
  const out = { site: key, cats: cats, listed: 0, detailOk: 0, detailFail: 0, skipped: 0, cools: 0, items: [], error: null, pages: {} };
  for (const cat of cats) {
    const from = Math.max(1, Number((o.startPages || {})[cat]) || 1);
    const span = Math.max(1, Number(o.pagesPerCat) || Number(o.pages) || 1);
    out.pages[cat] = { from: from, span: span, lastPage: 0, end: false };
    for (let p = from; p < from + span; p++) {
      if (maxItems && out.items.length >= maxItems) break;
      /* 时间预算：全量一轮翻几百页会跑十几分钟，把增量/追更全挤在门外。
         到点就收工，cursor 已按页落盘，下一轮从断点接着翻。 */
      if (budgetMs && Date.now() - t0 > budgetMs) { out.budgetStop = true; break; }
      if (listGap && p > from) await wait(listGap);
      let html = '';
      try {
        html = await fetchText(base + site.listPath(cat, p), 20000);
      } catch (e) {
        out.error = out.error || ('列表 ' + cat + '/' + p + ' 失败：' + e.message);
        continue;
      }
      const rows = parseList(html, cat, site);
      out.listed += rows.length;
      out.pages[cat].lastPage = p;
      /* 1.7.197：详情改成并发抓。旧版一条一条串行 + 每 30 条歇 90 秒，
         首轮 288 条要跑二十多分钟，追新严重滞后；现在并发 2 路、休息放宽到每 40 条 60 秒，
         首轮压到 5 分钟内，跑过几轮后（已知条目跳过详情）单轮只剩 1–2 分钟。 */
      const pending = [];
      let knownHit = 0;
      for (const row of rows) {
        if (maxItems && (out.items.length + pending.length) >= maxItems) break;
        /* 列表备注已带集数，跟库里一致就不必抓详情页（一页 48 条 × 每条几百 KB，省下来很可观） */
        const declared = epsFromRemarks(row.remarks).n;
        /* 库里 eps 为 0 的（历史单集壳）不跳过：必须重抓一次把分集补进去 */
        if (skipKnown && Number(skipKnown[row.id]) > 0 && declared <= Number(skipKnown[row.id])) { out.skipped++; knownHit++; continue; }
        /* 1.7.198：增量轮不再顺手补分集 —— 全量刚入的几千条 eps=0 条目会把它拖成二十分钟长跑，
           分集补齐交给 runWatch（按 id 轮转，每轮 60 部），追新才跑得快。
           注意这里不累加 knownHit：eps=0 说明这片还没抓到分集，不能当成"追到底"的依据。 */
        if (o.skipNoEps && skipKnown && skipKnown[row.id] !== undefined && !(Number(skipKnown[row.id]) > 0)) { out.skipped++; continue; }
        pending.push(row);
      }
      /* 1.7.198 追新到底：列表按更新时间倒序，整页都是库里已有的片就说明再往后都是旧片，
         不必按固定页数硬翻。热门档期一小时上新过百条也不会漏（原来只翻第 1 页 = 每类 72 条封顶）。 */
      if (o.stopOnKnown && rows.length && !pending.length && knownHit > 0) {
        out.pages[cat].end = true;
        out.pages[cat].knownStop = true;
        if (typeof o.onPage === 'function') { try { o.onPage(cat, p, true, out); } catch (e) {} }
        break;
      }
      const conc = Math.max(1, Math.min(4, Number(o.detailConcurrency) || 2));
      let pi = 0;
      let lastRestAt = Date.now();
      const detailWorker = async function () {
        while (pi < pending.length) {
          const row = pending[pi++];
          let d = null;
          if (withDetail) {
            try {
              if (gap) await wait(gap);
              /* 每抓满 restEvery 条主动歇一会：实测连续几百条详情请求会让站点进入冷却期（403）。
                 1.7.198 改成时间闸门：并发下多个 worker 同时满足取模条件会叠着休息，改成
                 「距上次休息超过 restMs 才休一次」，实际休息次数可控。 */
              if (restEvery && restMs && out.detailOk && (out.detailOk % restEvery === 0) && (Date.now() - lastRestAt) >= restMs) {
                lastRestAt = Date.now();
                await wait(restMs);
                out.rests = (out.rests || 0) + 1;
              }
              d = parseDetail(await fetchText(base + site.detailPath(row.id), 20000), site, row.id);
              out.detailOk++;
              failStreak = 0;
            } catch (e) {
              out.detailFail++;
              failStreak++;
              out.error = out.error || ('详情 ' + row.id + ' 失败：' + e.message);
              /* 连续 3 条失败基本等于被限流：冷却 15 秒再往下走，最多 6 次，避免硬扛被封 */
              if (failStreak >= 3 && coolUsed < 6) {
                failStreak = 0; coolUsed++; out.cools++;
                await wait(coolMs);
              }
            }
          }
          const item = toItem(site, row, d, base);
          if (item) out.items.push(item);
        }
      };
      const workers = [];
      for (let wi = 0; wi < Math.min(conc, pending.length); wi++) workers.push(detailWorker());
      if (workers.length) await Promise.all(workers);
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
/* 站点分类 id 已改为按站点推（catIdsOf），此处不再保留全局分类表 */

const HS_DEFAULTS = {
  enabled: true,
  incEveryMs: 2 * 3600 * 1000,      /* 增量：每 2 小时 */
  incPages: 3,                       /* 增量每类最多翻 3 页，且「整页都是已有片」就提前收工（追新到底，不再按 1 页封顶） */
  incMaxItems: 300,                  /* 增量单轮详情上限：一轮最多抓 300 部（约 3 分钟）。该站一天新上百部，多余的交下一轮 + 补分集兜底 */
  fullEveryMs: 24 * 3600 * 1000,     /* 全量：扫完一轮后隔 24 小时再来 */
  fullPagesPerRound: 150,            /* 全量每轮各类推 150 页（列表页只 52–58KB、不抓详情） */
  fullBudgetMs: 8 * 60 * 1000,       /* 全量单轮最多跑 8 分钟就收工，给追新和追更腾出档期 */
  partialWaitMs: 20 * 60 * 1000,     /* 全站没扫完时，20 分钟后接着下一块（原 30 分钟太慢：电影 1460 页要扫一个多月） */
  watchEveryMs: 30 * 60 * 1000,      /* 追更 / 补分集：每 30 分钟一轮（实测 60 部 3.5 分钟，一天能补 2800 部） */
  watchPerRound: 60,                 /* 每轮查 60 部（详情页约 50KB、间隔 900ms ≈ 1 分钟），一昼夜约 360 部 */
  gapMs: 900,                        /* 详情请求间隔（250ms 会被限流，900ms 稳定） */
  listGapMs: 1200,                   /* 列表页间隔 */
  restEvery: 120,                    /* 每 120 条详情歇一次（实测连续 240 条才进冷却期，留一半余量） */
  restMs: 30000,                     /* 歇 30 秒 */
  detailConcurrency: 2,              /* 详情并发路数：2 路实测不触发限流，首轮快一倍 */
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
  const st = Object.assign({ cursor: {}, sweptAt: null, lastIncAt: null, lastFullAt: null, lastWatchAt: null, lastEpsAt: null, watchCursor: 0, epsCursor: 0, lastWatch: null, lastEps: null, zeroStreak: 0, paused: false, pausedReason: '', last: null }, cur);
  st.cursor = (st.cursor && typeof st.cursor === 'object') ? st.cursor : {};
  s.sites[key] = st;
  return st;
}

/* 库里已知「详情 id → 集数」：增量阶段列表备注没变化就不抓详情页（省掉 90%+ 流量） */
function knownIndex(key) {
  const map = {};
  let all = [];
  try { all = lib.readAll() || []; } catch (e) { all = []; }
  /* 详情 id 的正则按站点走：金牌 /detail/{id}、茶杯狐 /movie/index{id}.html */
  const re = String(key) === 'xfxfxs' ? /\/movie\/index(\d+)\.html/ : /\/detail\/(\d+)/;
  for (const it of all) {
    if (!it || String(it.srcSite || '') !== key) continue;
    const m = String(it.pageUrl || '').match(re);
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
  const site = siteOf(key);
  const cats = catIdsOf(site);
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
    if (mode === 'full') for (const c of cats) startPages[c] = Math.max(1, Number(st.cursor[c]) || 1);
    const onPage = function (cat, page, end) {
      const s = hsRead();
      const t = siteState(s, key);
      t.cursor[cat] = end ? 1 : page + 1;
      hsWrite(s);
    };
    const r = await fetchItems({
      site: key,
      cats: cats,
      pagesPerCat: mode === 'full' ? (cfg.fullPagesPerRound || 150) : (cfg.incPages || 3),   /* 全量每轮各类推 150 页（整站分多轮打完，总量不设上限） */
      startPages: startPages,
      skipKnown: known,
      /* 追新：整页都是已有片就提前收工，页数只当上限 */
      stopOnKnown: mode === 'inc',
      /* 分集补齐交给 runWatch，增量轮不顺手抓 eps=0 的老条目，否则一轮变二十分钟 */
      skipNoEps: mode === 'inc',
      /* 全量只读列表（200 次请求盖住全站片库，几分钟跑完）；
         分集详情交给增量轮与后续慢补，避免把站点惹毛进冷却期 */
      detail: mode !== 'full',
      gapMs: cfg.gapMs,
      listGapMs: cfg.listGapMs,
      restEvery: cfg.restEvery,
      restMs: cfg.restMs,
      detailConcurrency: cfg.detailConcurrency,
      coolMs: (cfg.coolMs || 15000),
      budgetMs: mode === 'full' ? (cfg.fullBudgetMs || 8 * 60 * 1000) : 0,
      maxItems: mode === 'inc' ? (cfg.incMaxItems || 300) : 0,
      onPage: onPage
    });
    let rep = { added: 0, updated: 0, rejected: 0 };
    let addErr = null;
    if (r.items.length) {
      /* 1.7.197：页面源条目分两种处置
         ① 能现取直链的站（金牌/茶杯狐，播放页里有真 m3u8，见 vod-webresolve 白名单）：
            打 webplay 标记并正常上架，客户端点播放时先问中枢把播放页换成直链再起播；
            体检（vod-health）对这类条目走解析探活，不会误判成死链。
         ② 其余只登记片库的条目一律下架：它们连网页都没有可解析的流，上架后客户点开就是死路。
            等别的站采到同片、合并出真实 sources，addMany 整体替换时 enabled 才会回到 true。 */
      let webR = null;
      try { webR = require('./vod-webresolve'); } catch (e) { webR = null; }
      for (const it of r.items) {
        const pageU = (Array.isArray(it.urls) && it.urls[0]) ? String(it.urls[0]) : '';
        const canResolve = !!(webR && it.format === 'web' && pageU && webR.hostAllowed(pageU));
        /* 1.7.198：全量轮只读列表，多集剧能推出「共 N 集」但拿不到真分集。
           这种条目上架后客户点开只有第 1 集，比搜不到更伤 —— 先压住不上架，
           等 runWatch 抓到真分集（有 eps 数组）再自动上架。
           剧集/动画一律按多集处理（列表备注经常连集数都不写），综艺按实际标了集数才判。 */
        const claims = /共\s*(\d{1,4})\s*集/.exec(String(it.note || ''));
        const isSeries = /剧集|动画/.test(String(it.category || ''));
        const multiNoEps = !!(canResolve && ((claims && Number(claims[1]) > 1) || isSeries)
          && (!Array.isArray(it.eps) || it.eps.length <= 1));
        if (multiNoEps) {
          it.webplay = true;
          it.enabled = false;
          it.note = String(it.note || '').slice(0, 96) + ' · 待补分集（未上架）';
        } else if (canResolve) {
          it.webplay = true;
          it.enabled = true;
          it.note = String(it.note || '').slice(0, 96) + ' · 播放时解析';
        } else if (it.noSrc === true && (!Array.isArray(it.sources) || it.sources.length === 0)) {
          it.enabled = false;
          it.note = String(it.note || '').slice(0, 100) + ' · 待补源（未上架）';
        }
      }
      try { rep = (await lib.addMany(r.items)) || rep; } catch (e) { addErr = String((e && e.message) || e); }
    }
    const allEnd = cats.every(function (c) { return !!(r.pages[c] && r.pages[c].end); });
    const s = hsRead();
    const t = siteState(s, key);
    t.last = {
      kind: mode, at: new Date().toISOString(), ms: Date.now() - startedAt,
      listed: r.listed, detailOk: r.detailOk, detailFail: r.detailFail, skipped: r.skipped, cools: r.cools,
      items: r.items.length, added: Number(rep.added) || 0, updated: Number(rep.updated) || 0,
      rejected: Number(rep.rejected) || 0, error: r.error || addErr || null
    };
    if (mode === 'full') t.lastFullAt = t.last.at; else t.lastIncAt = t.last.at;
    if (mode === 'full' && allEnd) { t.sweptAt = t.last.at; for (const c of cats) t.cursor[c] = 1; }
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

/* ===== 追更（1.7.198）=====
   场景：一部剧先入库 12 集，过一周更新到 20 集，但增量轮只翻列表第 1–3 页，
   早已离开最新页的剧再也刷不到 —— 客户看到的一直是 12 集。
   做法：按详情 id 顺序轮转，定期重抓「看起来没完结」的剧的详情页，分集变多就地补进库。
   候选排序用 id 而不是入库时间，保证每部剧都能轮到（状态文件记 watchCursor）。
   每轮只查 20 部（详情页 50KB、间隔 900ms），跑完一轮自动从头再来。 */
let watchBusy = false;

function catIdOf(site, catName) {
  const cats = (site && site.cats) || {};
  for (const id of Object.keys(cats)) if (String(cats[id]) === String(catName)) return Number(id);
  return Number(Object.keys(cats)[0]) || 1;
}

async function runWatch(siteKey, limit, mode) {
  const md = mode === 'eps' ? 'eps' : 'up';
  const key = String(siteKey || 'xfxfxs').toLowerCase();
  const site = siteOf(key);
  if (watchBusy) return { ok: false, skipped: true, error: '追更上一轮还在跑' };
  watchBusy = true;
  const startedAt = Date.now();
  const cfg = hsCfg(hsRead().config);
  const re = key === 'xfxfxs' ? /\/movie\/index(\d+)\.html/ : /\/detail\/(\d+)/;
  const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  try {
    /* 手动触发时常常正好撞上增量/全量轮：页面源不能并发抓，但也不该让用户点了就失败。
       等最多 3 分钟，让当前轮跑完再接手（实测增量轮 3–5 分钟）。 */
    let waited = 0;
    while (hsBusy && waited < 180000) { await wait(3000); waited += 3000; }
    if (hsBusy) return { ok: false, skipped: true, error: '采集轮还在跑，等它收工后再试' };
    let all = [];
    try { all = lib.readAll() || []; } catch (e) { all = []; }
    const cand = [];
    for (const it of all) {
      if (!it || String(it.srcSite || '') !== key) continue;
      const m = String(it.pageUrl || '').match(re);
      if (!m) continue;
      const had = Array.isArray(it.eps) ? it.eps.length : 0;
      const isMovie = String(it.category || '') === '电影';
      if (md === 'eps') {
        /* 补分集：剧集/动画/综艺，但库里还没有真分集（eps 为空或只有 1 集）。
           全量轮只读列表，这类条目全压成「共 N 集」却没有分集，客户点开只有第 1 集。 */
        if (isMovie || had > 1) continue;
      } else {
        /* 追更：已有分集、且看起来没完结的剧，问站点有没有更新 */
        if (had <= 1) continue;
        const txt = String(it.subtitle || '') + ' ' + String(it.note || '') + ' ' + String(it.remarks || '');
        if (/完结|全\d{1,4}集|大结局/.test(txt)) continue;
      }
      cand.push({ id: Number(m[1]), it: it });
    }
    cand.sort(function (a, b) { return a.id - b.id; });
    const s0 = hsRead();
    const t = siteState(s0, key);
    const curField = md === 'eps' ? 'epsCursor' : 'watchCursor';
    const cur = Number(t[curField]) || 0;
    let start = 0;
    while (start < cand.length && cand[start].id <= cur) start++;
    let wrapped = false;
    if (start >= cand.length) { start = 0; wrapped = true; }
    const slice = cand.slice(start, start + Math.max(1, Math.min(80, Number(limit) || cfg.watchPerRound || 20)));
    const out = { ok: true, site: key, mode: md, candidates: cand.length, checked: 0, updated: 0, failed: 0, wrapped: wrapped, ms: 0, epsAdded: 0 };
    if (!slice.length) { out.note = md === 'eps' ? '没有待补分集的剧' : '没有待追更的剧'; out.ms = Date.now() - startedAt; return out; }
    try { await pickBase(key, false); } catch (e) {}
    const base = activeBase(key);
    let lastId = wrapped ? 0 : cur;
    for (const c of slice) {
      try {
        const html = await getText(base + site.detailPath(c.id), 20000);
        const d = parseDetail(html, site, c.id);
        out.checked++;
        lastId = c.id;
        const had = Array.isArray(c.it.eps) ? c.it.eps.length : 0;
        const nowN = (d.nids && d.nids.length) || Number(d.serial) || 0;
        /* 集数变多要补；「分集早就有但还被压着下架」的也要重建一次，把上架状态修正过来 */
        if (nowN > had || (c.it.enabled === false && nowN > 1)) {
          const row = { id: c.id, title: c.it.title, remarks: d.remarks || '', pic: c.it.cover || '', cat: catIdOf(site, c.it.category) };
          const item = toItem(site, row, d, base);
          if (item) {
            /* 继承可播判定；补分集补到了就立刻放上架（原来一律继承旧 enabled，补完还是下架，等于白补） */
            if (c.it.webplay === true) {
              item.webplay = true;
              const epsN = Array.isArray(item.eps) ? item.eps.length : 0;
              const needEps = /剧集|动画/.test(String(item.category || ''));
              item.enabled = (epsN > 1) || !needEps;
              item.note = String(item.note || '').replace(/ · (待补源（未上架）|待补分集（未上架）|播放时解析)$/, '').slice(0, 94)
                + (item.enabled ? ' · 播放时解析' : ' · 待补分集（未上架）');
            } else {
              item.enabled = (c.it.enabled !== false);
            }
            if (c.it.srcSite) item.srcSite = c.it.srcSite;
            await lib.addMany([item]);
            out.updated++;
            out.epsAdded += (nowN - had);
          }
        }
      } catch (e) {
        out.failed++;
      }
      if (cfg.gapMs) await wait(cfg.gapMs);
    }
    const s = hsRead();
    const t2 = siteState(s, key);
    t2[curField] = lastId;
    if (md === 'eps') {
      t2.lastEpsAt = new Date().toISOString();
      t2.lastEps = { at: t2.lastEpsAt, candidates: out.candidates, checked: out.checked, updated: out.updated, failed: out.failed, epsAdded: out.epsAdded, ms: Date.now() - startedAt };
    } else {
      t2.lastWatchAt = new Date().toISOString();
      t2.lastWatch = { at: t2.lastWatchAt, candidates: out.candidates, checked: out.checked, updated: out.updated, failed: out.failed, epsAdded: out.epsAdded, ms: Date.now() - startedAt };
    }
    hsWrite(s);
    out.ms = Date.now() - startedAt;
    console.log('[' + (md === 'eps' ? '补分集' : '追更') + '] ' + key + '：查 ' + out.checked + ' 部 · 补集 ' + out.updated + ' 部（+' + out.epsAdded + ' 集）· 失败 ' + out.failed + ' · ' + Math.round(out.ms / 1000) + 's');
    return out;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    watchBusy = false;
  }
}

function hsTick() {
  try {
    const s = hsRead();
    const cfg = hsCfg(s.config);
    if (!cfg.enabled || hsBusy) return;
    const now = Date.now();
    /* 1.7.197：多站轮转（金牌 + 茶杯狐）。一拍只跑一个站，避免两条抓取同时怼带宽；
       每站各自有 cursor / 冷却 / 暂停，互不影响。全量优先（有站没扫完先补），其次增量。 */
    let pickFull = '';
    let pickInc = '';
    let pickWatch = '';
    let pickEps = '';
    for (const k of Object.keys(SITES)) {
      const st = siteState(s, k);
      if (st.paused) continue;
      /* 1.7.196：站点级封禁退避中，这一站这一拍跳过 */
      if (st.cooldownUntil && now < Number(st.cooldownUntil)) continue;
      const cats = catIdsOf(SITES[k]);
      const lastFull = st.lastFullAt ? Date.parse(st.lastFullAt) : 0;
      const lastInc = st.lastIncAt ? Date.parse(st.lastIncAt) : 0;
      const lastWatch = st.lastWatchAt ? Date.parse(st.lastWatchAt) : 0;
      const lastEps = st.lastEpsAt ? Date.parse(st.lastEpsAt) : 0;
      /* 全站没扫完就 20 分钟接着下一块，扫完了才等 24 小时 */
      const fullIncomplete = cats.some(function (c) { return (Number(st.cursor[c]) || 1) > 1; });
      const fullWait = fullIncomplete ? (cfg.partialWaitMs || 20 * 60 * 1000) : cfg.fullEveryMs;
      /* 1.7.198 优先级：追新（客户可感知）> 补分集（全量入库的壳条目要先有分集才能上架）> 追更 > 全量建库。
         之前全量优先 + 单轮 600 页跑十几分钟，把增量和追更全饿死了。 */
      if (!pickInc && (!lastInc || now - lastInc >= cfg.incEveryMs)) { pickInc = k; continue; }
      if (!pickEps && (!lastEps || now - lastEps >= (cfg.watchEveryMs || 4 * 3600 * 1000))) { pickEps = k; continue; }
      if (!pickWatch && (!lastWatch || now - lastWatch >= (cfg.watchEveryMs || 4 * 3600 * 1000))) { pickWatch = k; continue; }
      if (!pickFull && (!lastFull || now - lastFull >= fullWait)) pickFull = k;
    }
    hsWrite(s);   /* siteState 可能新建了站点节点，落一次盘 */
    if (pickInc) { Promise.resolve(runRound('inc', pickInc)).catch(function () {}); return; }
    if (pickEps) { Promise.resolve(runWatch(pickEps, cfg.watchPerRound, 'eps')).catch(function () {}); return; }
    if (pickWatch) { Promise.resolve(runWatch(pickWatch, cfg.watchPerRound, 'up')).catch(function () {}); return; }
    if (pickFull) { Promise.resolve(runRound('full', pickFull)).catch(function () {}); }
  } catch (e) { /* 单拍失败不影响服务 */ }
}

function start() {
  if (hsTimer) return hsTimer;
  const cfg = hsCfg(hsRead().config);
  const s0 = hsRead();
  const brief = Object.keys(SITES).map(function (k) {
    const st = siteState(s0, k);
    return SITES[k].name + (st.paused ? '（暂停）' : '');
  }).join(' + ');
  console.log('[页面源] 自动抓取' + (cfg.enabled ? ('已排期：' + brief + ' · 增量每 ' + Math.round(cfg.incEveryMs / 3600000) + ' 小时 · 全量每天一轮 · 不限数量') : '已关闭'));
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
  const keys = Object.keys(SITES);
  const sites = {};
  for (const k of keys) sites[k] = siteState(s, k);
  return {
    ok: true, enabled: cfg.enabled !== false, running: hsBusy,
    config: { incEveryMs: cfg.incEveryMs, incPages: cfg.incPages, fullEveryMs: cfg.fullEveryMs, fullPagesPerRound: cfg.fullPagesPerRound, watchEveryMs: cfg.watchEveryMs, watchPerRound: cfg.watchPerRound, gapMs: cfg.gapMs, listGapMs: cfg.listGapMs, restEvery: cfg.restEvery, restMs: cfg.restMs, zeroStreakMax: cfg.zeroStreakMax },
    sites: sites,
    siteKeys: keys,
    site: sites[keys[0]],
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
  runRound, runWatch, start, status, update, resume, knownIndex
};
