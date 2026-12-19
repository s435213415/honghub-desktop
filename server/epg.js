/* 1.7.166 真实节目单（EPG）
   先接央视官方 api.cntv.cn：CCTV-1~17、5+ 都有当天完整编排（标题/起止时间戳）。
   卫视/地方台等后续可再加 tvmao/tvsou 适配器；拿不到时前端继续用内置参考节目单，不阻塞播放。
   内存缓存 10 分钟（同一天的编排不会频繁变）。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const TTL = 10 * 60 * 1000;
const cache = new Map();   // key = id:YYYYMMDD -> {at, payload}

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

async function handle(req, res, u, send) {
  if (u.pathname !== '/api/epg') return false;
  const name = u.searchParams.get('name') || '';
  const c = u.searchParams.get('c') || cctvId(name);
  if (!c || !/^cctv\d{1,2}(plus)?$/.test(c)) {
    send(res, 200, { ok: false, unsupported: true, error: '暂只支持央视频道' });
    return true;
  }
  const date = /^\d{8}$/.test(u.searchParams.get('date') || '') ? u.searchParams.get('date') : ymd(new Date());
  const key = c + ':' + date;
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

module.exports = { handle, cctvId };