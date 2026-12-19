/* 1.7.166 直播源接入：iptv.clbug.com（社区维护的 IPv4 直播源站）
   站上 19 个分类各给一份 m3u，但直连播放地址 30% 已死、还有「支持作者」这种引流项，
   照搬进来会让直播面板一半是黑屏。这里在中枢做一次「拉清单 + 逐条探活」，
   只把真能出流的频道发给前端，并缓存 30 分钟，避免每次开面板都等十几秒。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const REF = 'https://iptv.clbug.com/';
const BASE = 'https://iptv.clbug.com/';

/* 分类 → 前端直播面板既有分组，避免多出十几个孤立分组 */
const CATS = [
  ['央视频道', '央视频道'], ['卫视频道', '卫视频道'], ['地方频道', '网络直播'],
  ['电影频道', '影视剧场'], ['综艺频道', '影视剧场'], ['春晚频道', '影视剧场'],
  ['儿童频道', '少儿动画'], ['纪录频道', '纪录科教'], ['戏曲频道', '影视剧场'],
  ['体育频道', '体育竞技'], ['解说频道', '体育竞技'], ['音乐频道', '音乐娱乐'],
  ['游戏频道', '网络直播'], ['数字频道', '网络直播'], ['直播中国', '网络直播'],
  ['其他频道', '网络直播']
];
/* 站上拿不到数据的分类先不请求：香港/台湾/澳门当前返回 503，省一轮空跑 */
const DEAD_NAMES = /支持作者|请作者|打赏|广告位|公告|测试频道|飞机|加群/i;

const TTL = 30 * 60 * 1000;
let CACHE = { at: 0, payload: null, building: null };

function parseM3U(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attr = (k) => { const m = line.match(new RegExp(k + '="([^"]*)"')); return m ? m[1] : ''; };
      cur = {
        name: (line.split(',').slice(1).join(',') || '').trim(),
        logo: attr('tvg-logo'),
        group: attr('group-title'),
        tvg: attr('tvg-id') || attr('tvg-name')
      };
    } else if (/^https?:\/\//i.test(line) && cur) { out.push({ ...cur, url: line }); cur = null; }
  }
  return out;
}

async function fetchCat(cat) {
  const url = BASE + 'download.php?type=ipv4&category=' + encodeURIComponent(cat) + '&format=m3u';
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, referer: REF }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return [];
    return parseM3U(await r.text());
  } catch (e) { return []; }
}

async function probe(url) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(4500) });
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const ok = r.status >= 200 && r.status < 400 && /mpegurl|m3u8|mp4|octet-stream|video\//.test(ct);
    if (!ok) { try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {} return { ok: false, ms: Date.now() - t0 }; }
    /* 清单能拉不等于能播：真实教训是「清单 223ms 回来、分片却 38 秒不出画面」。
       这里顺手把首个 .ts/.m4s 分片也拉一下，按分片响应快慢排序才靠谱。 */
    if (/mpegurl|m3u8/.test(ct)) {
      let txt = '';
      try { txt = await r.text(); } catch (e) { txt = ''; }
      const segs = String(txt).split(/\r?\n/).map((s) => s.trim()).filter((s) => s && s.charAt(0) !== '#' && /\.(ts|m4s|mp4|aac)(\?|$)/i.test(s));
      if (segs.length) {
        const seg = new URL(segs[segs.length - 1], url).toString();
        const t1 = Date.now();
        try {
          const rs = await fetch(seg, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(5000) });
          if (!(rs.status >= 200 && rs.status < 400)) return { ok: false, ms: Date.now() - t0 };
          /* 只读一小段就掐断，别把整片拖下来 */
          try { if (rs.body && rs.body.getReader) { const rd = rs.body.getReader(); await rd.read(); try { rd.cancel(); } catch (e) {} } else if (rs.body && rs.body.cancel) rs.body.cancel(); } catch (e) {}
          return { ok: true, ms: Date.now() - t1 };
        } catch (e) { return { ok: false, ms: Date.now() - t0 }; }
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
  for (let i = 0; i < CATS.length; i += 5) {
    const chunk = CATS.slice(i, i + 5);
    const rs = await Promise.all(chunk.map((c) => fetchCat(c[0])));
    rs.forEach((list, k) => list.forEach((x) => raw.push({ ...x, group: chunk[k][1] })));
  }
  /* 同 URL 去重；同名合并成多线路 */
  const byUrl = new Map();
  for (const c of raw) {
    if (!c.url || DEAD_NAMES.test(c.name) || !c.name) continue;
    if (!byUrl.has(c.url)) byUrl.set(c.url, c);
  }
  const uniq = [...byUrl.values()];
  const verdict = new Map();
  let idx = 0;
  async function worker() {
    while (idx < uniq.length) {
      const c = uniq[idx++];
      verdict.set(c.url, await probe(c.url));
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker));
  /* 探活带耗时：同一频道多条线路按「清单响应快慢」排，最顺的当主源。
     清单都要 3.5 秒以上的线基本是卡死源，除非只剩它，否则不进列表。 */
  const alive = uniq.filter((c) => verdict.get(c.url).ok);
  const fast = alive.filter((c) => verdict.get(c.url).ms < 3500);
  const useList = fast.length >= alive.length * 0.5 ? fast : alive;
  const byName = new Map();
  for (const c of useList) {
    const key = c.name.replace(/\s+/g, '');
    if (!byName.has(key)) byName.set(key, { name: c.name, group: c.group, logo: c.logo || '', tvg: c.tvg || '', urls: [], ms: [] });
    const t = byName.get(key);
    if (t.urls.length < 3 && t.urls.indexOf(c.url) < 0) { t.urls.push(c.url); t.ms.push(verdict.get(c.url).ms); }
  }
  const channels = [...byName.values()].map((c) => {
    const pairs = c.urls.map((u, i) => ({ u, ms: c.ms[i] })).sort((a, b) => a.ms - b.ms);
    return { name: c.name, group: c.group, logo: c.logo, tvg: c.tvg, urls: pairs.map((p) => p.u), ms: pairs.map((p) => p.ms) };
  });
  return {
    ok: true,
    source: 'iptv.clbug.com',
    fetched: raw.length,
    alive: alive.length,
    total: channels.length,
    elapsedMs: Date.now() - t0,
    generatedAt: new Date().toISOString(),
    channels
  };
}

async function handle(req, res, u, send) {
  if (u.pathname !== '/api/live/clbug') return false;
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
    const p = await CACHE.building;
    send(res, 200, p);
  } catch (e) {
    if (CACHE.payload) send(res, 200, CACHE.payload);
    else send(res, 503, { ok: false, error: String((e && e.message) || e) });
  }
  return true;
}

module.exports = { handle };