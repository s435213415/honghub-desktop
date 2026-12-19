/* 1.7.166 真实节目单（EPG）
   适配器：
   1) 央视 api.cntv.cn：CCTV-1~17、5+ 全天编排，稳定 JSON；
   2) 卫视/部分数字台 tvmao：频道索引页拿「台名→代码」，再抓当天节目页解析时间轴。
   地方台/港台/其它源拿不到时返回 unsupported，前端继续用内置参考节目单，不阻塞播放。
   编排缓存 10 分钟；tvmao 频道代码表缓存 24 小时。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const TTL = 10 * 60 * 1000;
const MAP_TTL = 24 * 60 * 60 * 1000;
const cache = new Map();        // key = source:id:YYYYMMDD -> {at, payload}
let tvMap = { at: 0, data: {} };

/* “CCTV-13 新闻” / “CCTV13” / “CCTV 5+” → cntv 频道 id */
function cctvId(name) {
  const s = String(name || '').toUpperCase();
  if (!/CCTV|中央/.test(s)) return '';
  if (/5\s*\+/.test(s)) return 'cctv5plus';
  const m = s.match(/(\d{1,2})/);
  if (!m) return '';
  const n = Number(m[1]);
  if (n < 1 || n > 17) return '';
  return 'cctv' + n;
}

function ymd(d) {
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

async function fetchCntv(id, date) {
  const url = 'https://api.cntv.cn/epg/epginfo?serviceId=tvcctv&c=' + encodeURIComponent(id) + '&d=' + date;
  const r = await fetch(url, { headers: { 'user-agent': UA, referer: 'https://tv.cctv.com/' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('cntv http ' + r.status);
  const j = await r.json();
  const ch = j && j[id];
  if (!ch || !Array.isArray(ch.program)) throw new Error('cntv 无节目数据');
  const nowSec = Math.floor(Date.now() / 1000);
  const programs = ch.program.map((p) => ({
    title: String(p.t || '').trim(),
    start: Number(p.st) || 0,
    end: Number(p.et) || 0,
    showTime: String(p.showTime || '')
  })).filter((p) => p.title && p.start && p.end);

  let cur = null, next = null;
  for (let i = 0; i < programs.length; i++) {
    const p = programs[i];
    if (nowSec >= p.start && nowSec < p.end) { cur = p; next = programs[i + 1] || null; break; }
    if (!cur && p.start > nowSec) { next = p; break; }   /* 凌晨无当前档时给最近一档 */
  }
  return {
    ok: true,
    source: 'cntv',
    id,
    channel: ch.channelName || id,
    date,
    serverTime: nowSec,
    now: cur ? { title: cur.title, start: cur.start, end: cur.end, showTime: cur.showTime, pct: Math.min(100, Math.max(0, (nowSec - cur.start) / (cur.end - cur.start) * 100)) } : null,
    next: next ? { title: next.title, start: next.start, end: next.end, showTime: next.showTime } : null,
    programs
  };
}

function weekday17(d) { const w = d.getDay(); return w === 0 ? 7 : w; }

async function fetchText(url, referer) {
  const r = await fetch(url, {
    headers: { 'user-agent': UA, referer: referer || 'https://www.tvmao.com/' },
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.text();
}

/* 卫视索引：按当前星期/小时的「正在播出」聚合页里带全部卫视代码，一次抓全（约 40+） */
async function tvmaoMap() {
  if (Date.now() - tvMap.at < MAP_TTL && Object.keys(tvMap.data).length) return tvMap.data;
  const now = new Date();
  const url = 'https://www.tvmao.com/program/duration/satellite/w' + weekday17(now) + '-h' + now.getHours() + '.html';
  const html = await fetchText(url);
  const data = {};
  const re = /href="\/program_satellite\/([A-Z0-9_]+)-w\d+\.html"[^>]*title="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) data[m[2].trim()] = m[1];
  if (Object.keys(data).length < 10) throw new Error('tvmao 映射解析过少');
  tvMap = { at: Date.now(), data };
  return data;
}

function normName(s) {
  return String(s || '').replace(/[\s·\-—_()（）高清4KHD]/gi, '').toLowerCase();
}
function matchTvCode(map, name) {
  if (map[name]) return { code: map[name], chName: name };
  const key = normName(name);
  if (!key) return null;
  /* 精确归一化 → 包含匹配（“北京卫视高清”/“北京卫视”），取键最长的，避免“东方”误配“东方购物” */
  let best = null, bestLen = 0;
  for (const chName of Object.keys(map)) {
    const k = normName(chName);
    if (!k) continue;
    if (k === key) return { code: map[chName], chName };
    if ((k.length >= 3 && (k.indexOf(key) >= 0 || key.indexOf(k) >= 0)) && k.length > bestLen) {
      best = { code: map[chName], chName }; bestLen = k.length;
    }
  }
  return best;
}

function parseTvmaoSchedule(html, date) {
  const items = [];
  const blocks = String(html).split(/<li[\s>]/).slice(1);
  for (const block of blocks) {
    const tm = block.match(/class="pm"[^>]*>\s*(\d{2}):(\d{2})/);
    if (!tm) continue;
    const tt = block.match(/class="p_show"[\s\S]*?<a[^>]*title="([^"]+)"/);
    if (!tt) continue;
    const title = tt[1].replace(/\(\d+\)$/, '').replace(/第?\d+集$/, '').trim();
    if (!title || /^(明日|查看更多|精彩看点)$/.test(title)) continue;
    const d = new Date(date);
    d.setHours(Number(tm[1]), Number(tm[2]), 0, 0);
    items.push({ title, start: Math.floor(d.getTime() / 1000), showTime: tm[1] + ':' + tm[2] });
  }
  /* 跨午夜：页面尾部小时间（00-05 点）实际属于次日 */
  for (let i = 1; i < items.length; i++) {
    if (items[i].start < items[i - 1].start - 2 * 3600) items[i].start += 86400;
  }
  for (let i = 0; i < items.length; i++) {
    items[i].end = items[i + 1] ? items[i + 1].start : items[i].start + 1800;
  }
  return items;
}

async function fetchTvmao(name) {
  const map = await tvmaoMap();
  const hit = matchTvCode(map, name);
  if (!hit) return { unsupported: true };
  const now = new Date();
  const url = 'https://www.tvmao.com/program_satellite/' + hit.code + '-w' + weekday17(now) + '.html';
  const html = await fetchText(url);
  const programs = parseTvmaoSchedule(html, now);
  if (!programs.length) throw new Error('tvmao 节目解析为空');
  const nowSec = Math.floor(Date.now() / 1000);
  let cur = null, next = null;
  for (let i = 0; i < programs.length; i++) {
    const p = programs[i];
    if (nowSec >= p.start && nowSec < p.end) { cur = p; next = programs[i + 1] || null; break; }
    if (!cur && p.start > nowSec) { next = p; break; }
  }
  if (!cur) return { unsupported: true, reason: '当前时段不在页面节目表内' };
  return {
    ok: true, source: 'tvmao', id: hit.code, channel: hit.chName,
    date: ymd(now), serverTime: nowSec,
    now: { title: cur.title, start: cur.start, end: cur.end, showTime: cur.showTime, pct: Math.min(100, Math.max(0, (nowSec - cur.start) / (cur.end - cur.start) * 100)) },
    next: next ? { title: next.title, start: next.start, end: next.end, showTime: next.showTime } : null,
    programs
  };
}

async function handle(req, res, u, send) {
  if (u.pathname !== '/api/epg') return false;
  const name = u.searchParams.get('name') || '';
  const c = u.searchParams.get('c') || cctvId(name);
  const date = /^\d{8}$/.test(u.searchParams.get('date') || '') ? u.searchParams.get('date') : ymd(new Date());

  if (c && /^cctv\d{1,2}(plus)?$/.test(c)) {
    const key = 'cntv:' + c + ':' + date;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) { send(res, 200, hit.payload); return true; }
    try {
      const p = await fetchCntv(c, date);
      cache.set(key, { at: Date.now(), payload: p });
      send(res, 200, p);
    } catch (e) {
      if (hit) send(res, 200, hit.payload);
      else send(res, 502, { ok: false, error: String((e && e.message) || e) });
    }
    return true;
  }

  /* 非央视：尝试 tvmao 卫视映射；不支持就明确返回，让前端用参考节目单 */
  const key = 'tvmao:' + normName(name) + ':' + date;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) { send(res, 200, hit.payload); return true; }
  try {
    const p = await fetchTvmao(name);
    if (p.unsupported) { send(res, 200, { ok: false, unsupported: true, error: '暂无该台真实节目单' }); return true; }
    cache.set(key, { at: Date.now(), payload: p });
    send(res, 200, p);
  } catch (e) {
    if (hit) send(res, 200, hit.payload);
    else send(res, 200, { ok: false, unsupported: true, error: String((e && e.message) || e) });
  }
  return true;
}

module.exports = { handle, cctvId };