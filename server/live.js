/* 1.7.166 直播源接入（多源）
   源站：iptv.clbug.com（社区维护，19 个 IPv4 分类）+ iptv-org 的公开 m3u（cn / hk / tw / zho）。
   问题：clbug 400+ 条里约三成已死；iptv-org 是国外托管，能拉清单但未必能出流。
   做法：中枢统一「拉清单 → 清单探活 → 首分片探活 → 按分片耗时排序」，只下发真能播的；
        结果缓存 30 分钟，冷启 ~30s，之后开面板即出。 */
const fs = require('fs');
const path = require('path');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const CLBUG_REF = 'https://iptv.clbug.com/';
const CLBUG_BASE = 'https://iptv.clbug.com/';
const IPTVORG = 'https://iptv-org.github.io/iptv/';
const PROBE_CONC = 24;

/* clbug 分类 → 前端直播面板既有分组 */
const CLBUG_CATS = [
  ['央视频道', '央视频道'], ['卫视频道', '卫视频道'], ['地方频道', '网络直播'],
  ['电影频道', '影视剧场'], ['综艺频道', '影视剧场'], ['春晚频道', '影视剧场'],
  ['儿童频道', '少儿动画'], ['纪录频道', '纪录科教'], ['戏曲频道', '影视剧场'],
  ['体育频道', '体育竞技'], ['解说频道', '体育竞技'], ['音乐频道', '音乐娱乐'],
  ['游戏频道', '网络直播'], ['数字频道', '网络直播'], ['直播中国', '网络直播'],
  ['其他频道', '网络直播']
];
/* iptv-org 的 group-title 是英文的，映射到中文分组 */
const EN_GROUP = {
  news: '新闻资讯', movies: '影视剧场', series: '影视剧场', entertainment: '影视剧场',
  kids: '少儿动画', animation: '少儿动画', documentary: '纪录科教', education: '纪录科教',
  science: '纪录科教', culture: '纪录科教', music: '音乐娱乐', sports: '体育竞技',
  business: '财经生活', lifestyle: '财经生活', travel: '财经生活', weather: '财经生活',
  shop: '财经生活', religious: '网络直播', general: '网络直播', family: '网络直播',
  classic: '影视剧场', legislative: '新闻资讯', outdoor: '纪录科教', auto: '网络直播', undefined: '网络直播'
};
const PLAYLISTS = [
  { id: 'iptvorg-cn', url: IPTVORG + 'countries/cn.m3u', group: 'auto', deep: true },
  { id: 'iptvorg-hk', url: IPTVORG + 'countries/hk.m3u', group: '中国港澳台地区', deep: true },
  { id: 'iptvorg-tw', url: IPTVORG + 'countries/tw.m3u', group: '中国港澳台地区', deep: true },
  { id: 'iptvorg-zho', url: IPTVORG + 'languages/zho.m3u', group: 'auto', deep: true },
  /* 分类清单量较大（新闻 1k+、电影 700+），只做清单级探活，不逐分片拉，避免几千次外连 */
  { id: 'iptvorg-movies', url: IPTVORG + 'categories/movies.m3u', group: '影视剧场', deep: false },
  { id: 'iptvorg-news', url: IPTVORG + 'categories/news.m3u', group: '新闻资讯', deep: false },
  { id: 'iptvorg-doc', url: IPTVORG + 'categories/documentary.m3u', group: '纪录科教', deep: false }
];
/* 全球总清单 1.1 万条 / 2.6MB，不适合全量探活和塞进首页；只做内存索引，按搜索词返回 */
const GLOBAL_URL = IPTVORG + 'index.m3u';
const GLOBAL_TTL = 6 * 60 * 60 * 1000;
let globalCache = { at: 0, items: [], building: null };
const DEAD_NAMES = /支持作者|请作者|打赏|广告位|公告|测试频道|加群|^\s*$/i;

const TTL = 30 * 60 * 1000;
let CACHE = { at: 0, payload: null, building: null };

function mapGroup(raw) {
  var g = String(raw || '').split(';')[0].trim();
  if (!g) return '网络直播';
  if (EN_GROUP[g.toLowerCase()]) return EN_GROUP[g.toLowerCase()];
  /* 已经是中文分组（clbug / 部分 zho 源）就直接用 */
  if (/[\u4e00-\u9fa5]/.test(g)) return g.slice(0, 10);
  return '网络直播';
}

function parseM3U(text, opt) {
  opt = opt || {};
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attr = (k) => { const m = line.match(new RegExp(k + '="([^"]*)"')); return m ? m[1] : ''; };
      let name = (line.split(',').slice(1).join(',') || '').trim();
      name = name.replace(/\s*\((?:[^()]*?(?:p|HD|SD|UHD|4K))\)\s*$/i, '').trim();  /* 去掉结尾的 (1080p) */
      cur = {
        name: name.slice(0, 28),
        logo: attr('tvg-logo'),
        tvg: attr('tvg-id') || attr('tvg-name'),
        group: opt.group && opt.group !== 'auto' ? opt.group : mapGroup(attr('group-title'))
      };
    } else if (/^https?:\/\//i.test(line) && cur) { out.push({ ...cur, url: line }); cur = null; }
  }
  return out;
}

async function fetchText(url, extraHeaders) {
  const headers = Object.assign({ 'user-agent': UA }, extraHeaders || {});
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.text();
}

async function fetchClbugCat(cat) {
  try {
    const url = CLBUG_BASE + 'download.php?type=ipv4&category=' + encodeURIComponent(cat) + '&format=m3u';
    return parseM3U(await fetchText(url, { referer: CLBUG_REF }));
  } catch (e) { return []; }
}

async function probe(url, deep) {
  if (deep === undefined) deep = true;
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(4500) });
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const ok = r.status >= 200 && r.status < 400 && /mpegurl|m3u8|mp4|octet-stream|video\//.test(ct);
    if (!ok) { try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {} return { ok: false, ms: 9999 }; }
    /* 深度探活：清单能拉不等于能播（实测有「清单 223ms、分片 38 秒」的源），
       再拉首个分片。大分类清单（数千条）只做浅探活，避免几千次分片外连。 */
    if (deep && /mpegurl|m3u8/.test(ct)) {
      let txt = '';
      try { txt = await r.text(); } catch (e) { txt = ''; }
      const segs = String(txt).split(/\r?\n/).map((s) => s.trim())
        .filter((s) => s && s.charAt(0) !== '#' && /\.(ts|m4s|mp4|aac)(\?|$)/i.test(s));
      if (segs.length) {
        const seg = new URL(segs[segs.length - 1], url).toString();
        const t1 = Date.now();
        try {
          const rs = await fetch(seg, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(5000) });
          if (!(rs.status >= 200 && rs.status < 400)) return { ok: false, ms: 9999 };
          try {
            if (rs.body && rs.body.getReader) { const rd = rs.body.getReader(); await rd.read(); try { rd.cancel(); } catch (e) {} }
            else if (rs.body && rs.body.cancel) rs.body.cancel();
          } catch (e) {}
          return { ok: true, ms: Date.now() - t1 };
        } catch (e) { return { ok: false, ms: 9999 }; }
      }
    } else {
      try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {}
    }
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) { return { ok: false, ms: 9999 }; }
}

async function build() {
  const t0 = Date.now();
  const raw = [];

  for (let i = 0; i < CLBUG_CATS.length; i += 5) {
    const chunk = CLBUG_CATS.slice(i, i + 5);
    const rs = await Promise.all(chunk.map((c) => fetchClbugCat(c[0])));
    rs.forEach((list, k) => list.forEach((x) => raw.push({ ...x, group: chunk[k][1], src: 'clbug' })));
  }
  const clbugRaw = raw.length;

  const lists = await Promise.all(PLAYLISTS.map((p) => fetchText(p.url).then((t) => parseM3U(t, p)).catch(() => [])));
  lists.forEach((list, k) => list.forEach((x) => raw.push({ ...x, src: PLAYLISTS[k].id, deep: PLAYLISTS[k].deep })));
  const orgRaw = raw.length - clbugRaw;

  /* TVBox/影视仓多仓同步落盘的直播表（server/tvbox-sync.js）。
     这些源未经分片深度验证，只走清单级探活，避免客户导入大仓后几千次分片请求。 */
  let tvboxRaw = 0;
  try {
    const extraFile = path.join(__dirname, 'data', 'live-extra.json');
    const extra = JSON.parse(fs.readFileSync(extraFile, 'utf8'));
    if (Array.isArray(extra.channels)) {
      for (const c of extra.channels) {
        if (c && c.name && c.url) { raw.push({ name: c.name, group: c.group || '多仓直播', logo: c.logo || '', tvg: '', url: c.url, src: 'tvbox', deep: false }); tvboxRaw++; }
      }
    }
  } catch (e) {}

  /* 同 URL 去重（不同清单会重复收录同一路流） */
  const byUrl = new Map();
  for (const c of raw) {
    if (!c.url || !c.name || DEAD_NAMES.test(c.name)) continue;
    if (!byUrl.has(c.url)) byUrl.set(c.url, c);
  }
  const uniq = [...byUrl.values()];

  const verdict = new Map();
  let idx = 0;
  async function worker() {
    while (idx < uniq.length) {
      const c = uniq[idx++];
      verdict.set(c.url, await probe(c.url, c.deep !== false));
    }
  }
  await Promise.all(Array.from({ length: 32 }, worker));

  const alive = uniq.filter((c) => verdict.get(c.url).ok);
  const fast = alive.filter((c) => verdict.get(c.url).ms < 3500);
  const useList = fast.length >= alive.length * 0.5 ? fast : alive;

  const byName = new Map();
  for (const c of useList) {
    const key = c.name.replace(/\s+/g, '').toLowerCase();
    if (!byName.has(key)) byName.set(key, { name: c.name, group: c.group, logo: c.logo || '', tvg: c.tvg || '', urls: [], ms: [], srcs: [] });
    const t = byName.get(key);
    if (t.urls.length < 3 && t.urls.indexOf(c.url) < 0) { t.urls.push(c.url); t.ms.push(verdict.get(c.url).ms); t.srcs.push(c.src); }
  }
  const channels = [...byName.values()].map((c) => {
    const pairs = c.urls.map((u, i) => ({ u, ms: c.ms[i], src: c.srcs[i] })).sort((a, b) => a.ms - b.ms);
    return { name: c.name, group: c.group, logo: c.logo, tvg: c.tvg, urls: pairs.map((p) => p.u), ms: pairs.map((p) => p.ms), srcs: pairs.map((p) => p.src) };
  });

  return {
    ok: true,
    sources: ['iptv.clbug.com', 'iptv-org/cn', 'iptv-org/hk', 'iptv-org/tw', 'iptv-org/zho', 'tvbox-subs'],
    fetched: raw.length,
    clbugRaw, orgRaw, tvboxRaw,
    alive: alive.length,
    total: channels.length,
    elapsedMs: Date.now() - t0,
    generatedAt: new Date().toISOString(),
    channels
  };
}

/* 全球总清单：1.1 万条不探活、不全量下发，只在用户搜索时做内存过滤 */
async function globalIndex() {
  if (globalCache.items.length && Date.now() - globalCache.at < GLOBAL_TTL) return globalCache.items;
  if (!globalCache.building) {
    globalCache.building = fetchText(GLOBAL_URL)
      .then((t) => {
        const items = parseM3U(t, { group: 'auto' });
        globalCache = { at: Date.now(), items, building: null };
        return items;
      })
      .catch((e) => { globalCache.building = null; throw e; });
  }
  return globalCache.building;
}
async function searchGlobal(q, limit) {
  const kw = String(q || '').trim().toLowerCase();
  if (kw.length < 2) return { ok: true, total: 0, rows: [] };
  const items = await globalIndex();
  const tokens = kw.split(/\s+/).filter(Boolean);
  const rows = [];
  for (const c of items) {
    const hay = (c.name + ' ' + c.group + ' ' + (c.tvg || '')).toLowerCase();
    let hit = true;
    for (const tk of tokens) { if (hay.indexOf(tk) < 0) { hit = false; break; } }
    if (!hit) continue;
    rows.push({ name: c.name, group: c.group, logo: c.logo, url: c.url });
    if (rows.length >= limit) break;
  }
  return { ok: true, total: rows.length, indexed: items.length, rows };
}

async function handle(req, res, u, send) {
  if (u.pathname === '/api/live/global' && req.method === 'GET') {
    try {
      const limit = Math.min(60, Math.max(5, Number(u.searchParams.get('limit')) || 40));
      send(res, 200, await searchGlobal(u.searchParams.get('q'), limit));
    } catch (e) {
      send(res, 200, { ok: false, error: String((e && e.message) || e), rows: [] });
    }
    return true;
  }
  /* 老路径 /api/live/clbug 继续保留，内容已升级为多源合并 */
  if (u.pathname !== '/api/live/clbug' && u.pathname !== '/api/live/all') return false;
  const fresh = CACHE.payload && Date.now() - CACHE.at < TTL;
  if (fresh && u.searchParams.get('refresh') !== '1') {
    send(res, 200, CACHE.payload);
    return true;
  }
  if (!CACHE.building) {
    CACHE.building = build()
      .then((p) => { CACHE = { at: Date.now(), payload: p, building: null }; return p; })
      .catch((e) => { CACHE.building = null; throw e; });
  }
  try {
    send(res, 200, await CACHE.building);
  } catch (e) {
    if (CACHE.payload) send(res, 200, CACHE.payload);
    else send(res, 503, { ok: false, error: String((e && e.message) || e) });
  }
  return true;
}

module.exports = { handle, parseM3U };