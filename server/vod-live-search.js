'use strict';
/* 1.7.165 实时搜源（借鉴 LibreTV 的“边搜边出”）：
   本地片库搜不到时，前端调 /api/search-live?q=xxx，中枢并发打所有在线苹果CMS采集站，
   把结果按「标题+年份」合并成一张卡（线路并集），前端点开即可播。
   只读、不落库；站点来自 server/data/vod-sources.json，冷却/下线的站跳过。

   设计要点：
   - 并发 10、单站 6 秒超时、整体 9 秒封顶（超时返回已完成的部分，前端先渲染）
   - 同一关键词 5 分钟内复用结果，避免客户连点把源打挂
   - 任何站点异常都只算该站失败，不影响其它站
*/
const fs = require('fs');
const path = require('path');
const netProxy = require('./net-proxy');

const DATA = path.join(__dirname, 'data');
const SRC_FP = path.join(DATA, 'vod-sources.json');
const SCORE_FP = path.join(DATA, 'vod-sites-score.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const CONCURRENCY = 10;
const SITE_TIMEOUT = 6000;
const TOTAL_BUDGET = 9000;
const CACHE_TTL = 5 * 60 * 1000;
const CACHE_MAX = 120;

const _cache = new Map();

function readJson(fp, def) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return def; }
}

function siteList() {
  const j = readJson(SRC_FP, {});
  const arr = Array.isArray(j) ? j : (Array.isArray(j.sites) ? j.sites : []);
  const out = [];
  for (const s of arr) {
    if (!s) continue;
    if (typeof s === 'string') { out.push({ name: s, api: s }); continue; }
    const api = String(s.api || s.url || '').trim();
    if (!/^https?:\/\//i.test(api)) continue;
    out.push({ name: String(s.name || api).slice(0, 40), api, headers: s.headers, ua: s.ua, referer: s.referer });
  }
  return out;
}

/* 冷却中/已下线的站不参与实时搜索：它们的列表接口刚刚失败过，再打只会拖慢整体 */
function offSites() {
  const j = readJson(SCORE_FP, {});
  const sites = (j && j.sites) || {};
  const off = new Set();
  for (const k of Object.keys(sites)) {
    const r = sites[k] || {};
    if (String(r.status || '') === 'off') off.add(String(r.name || k));
    else if (String(r.status || '') === 'cool') off.add(String(r.name || k));
  }
  return off;
}

function headersFor(site) {
  const h = { 'User-Agent': UA, Accept: '*/*' };
  if (site && site.ua) h['User-Agent'] = String(site.ua);
  if (site && site.referer) {
    h.Referer = String(site.referer);
    try { h.Origin = new URL(String(site.referer)).origin; } catch (e) {}
  }
  if (site && site.headers && typeof site.headers === 'object') {
    for (const k of Object.keys(site.headers)) if (site.headers[k] != null) h[k] = String(site.headers[k]);
  }
  return h;
}

function titleKey(t) {
  return String(t || '')
    .replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）\[\]【】]/g, '')
    .replace(/第[一二三四五六七八九十百零\d]+季/g, '')
    .toLowerCase()
    .slice(0, 40);
}

/* 苹果CMS 的 vod_play_url 形如「第01集$http://a.m3u8#第02集$http://b.m3u8」，
   也可能整段是 HTML 或空；只取 http(s) 的第一条能播的地址。 */
function firstPlayUrl(v) {
  const raw = String((v && (v.vod_play_url || v.vod_url)) || '');
  if (!raw) return '';
  const segs = raw.split('#');
  for (const seg of segs) {
    const i = seg.indexOf('$');
    const u = (i >= 0 ? seg.slice(i + 1) : seg).trim();
    if (/^https?:\/\//i.test(u)) return u;
  }
  const m = /(https?:\/\/[^\s"'<>#]+)/i.exec(raw);
  return m ? m[1] : '';
}

function picOf(v) {
  const s = String((v && (v.vod_pic || v.vod_pic_thumb || v.vod_pic_slide)) || '').trim();
  return /^https?:\/\//i.test(s) ? s.slice(0, 400) : '';
}

async function querySite(site, q, deadline) {
  const sep = site.api.indexOf('?') >= 0 ? '&' : '?';
  const url = site.api + sep + 'ac=videolist&wd=' + encodeURIComponent(q) + '&pg=1';
  const left = Math.max(1200, deadline - Date.now());
  const timeout = Math.min(SITE_TIMEOUT, left);
  const r = await netProxy.request(url, {
    headers: headersFor(site),
    timeout: timeout,
    signal: AbortSignal.timeout(timeout),
    redirect: 'follow'
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const txt = await r.text();
  let data;
  try { data = JSON.parse(txt); } catch (e) { throw new Error('不是合法 JSON'); }
  const list = Array.isArray(data.list) ? data.list : (Array.isArray(data.data) ? data.data : null);
  if (!list) throw new Error('缺少 list');
  const rows = [];
  for (const v of list) {
    const title = String((v && (v.vod_name || v.vod_title)) || '').trim();
    if (!title) continue;
    const play = firstPlayUrl(v);
    if (!play) continue;
    rows.push({
      title: title.slice(0, 80),
      year: String((v.vod_year || '') || '').slice(0, 8),
      area: String((v.vod_area || '') || '').slice(0, 16),
      remarks: String((v.vod_remarks || '') || '').slice(0, 40),
      rating: Math.min(10, Number(v.vod_score) || 0),
      pic: picOf(v),
      play,
      site: site.name
    });
  }
  return rows;
}

function wrapCover(pic, host, proto, title) {
  if (!pic) return '';
  return proto + '://' + host + '/cover?u=' + encodeURIComponent(pic) + '&t=' + encodeURIComponent(title || '');
}

async function run(q, opt) {
  const kw = String(q || '').trim();
  if (kw.length < 1) return { ok: false, error: '请输入关键词' };
  const key = kw.toLowerCase();
  const hit = _cache.get(key);
  if (hit && hit.at + CACHE_TTL > Date.now()) return Object.assign({ cached: true }, hit.body);

  const t0 = Date.now();
  const deadline = t0 + TOTAL_BUDGET;
  const off = offSites();
  const all = siteList();
  const list = all.filter((s) => !off.has(s.name));
  const limit = Math.max(1, Math.min(80, Number(opt && opt.limit) || 40));

  const groups = new Map();
  let ok = 0, failed = 0;
  let idx = 0;

  const worker = async () => {
    while (idx < list.length) {
      const site = list[idx++];
      if (Date.now() > deadline) return;
      let rows;
      try { rows = await querySite(site, kw, deadline); ok++; }
      catch (e) { failed++; continue; }
      for (const row of rows) {
        const k = titleKey(row.title) + '|' + row.year;
        let g = groups.get(k);
        if (!g) {
          g = { title: row.title, year: row.year, area: row.area, remarks: row.remarks, rating: row.rating, pic: row.pic, sources: [] };
          groups.set(k, g);
        }
        if (!g.pic && row.pic) g.pic = row.pic;
        if (!g.area && row.area) g.area = row.area;
        if (!g.remarks && row.remarks) g.remarks = row.remarks;
        if (row.rating > g.rating) g.rating = row.rating;
        if (!g.sources.some((s) => s.url === row.play)) g.sources.push({ label: row.site, url: row.play });
      }
    }
  };
  const ws = [];
  for (let i = 0; i < Math.min(CONCURRENCY, list.length); i++) ws.push(worker());
  await Promise.all(ws);

  const rows = Array.from(groups.values())
    .sort((a, b) => (b.sources.length - a.sources.length) || (b.rating - a.rating))
    .slice(0, limit);

  const body = {
    ok: true,
    q: kw,
    total: groups.size,
    rows: rows,
    sites: { total: list.length, ok: ok, failed: failed, skippedOff: all.length - list.length },
    elapsedMs: Date.now() - t0
  };
  if (body.total > 0) {
    if (_cache.size > CACHE_MAX) _cache.delete(_cache.keys().next().value);
    _cache.set(key, { at: Date.now(), body: body });
  }
  return body;
}

/* 前端要的形态：把封面换成中枢代理地址，并补一个稳定 id 供收藏/分享 */
function decorate(rows, req) {
  const host = String((req.headers && req.headers.host) || '') || '127.0.0.1';
  const proto = String((req.headers && req.headers['x-forwarded-proto']) || 'http');
  return (rows || []).map((r, i) => {
    const id = 'lv' + require('crypto').createHash('md5').update(String(r.title) + '|' + String(r.year)).digest('hex').slice(0, 10);
    return Object.assign({}, r, {
      id: id,
      live: true,
      cover: wrapCover(r.pic, host, proto, r.title),
      srcCount: (r.sources || []).length
    });
  });
}

module.exports = { run, decorate, titleKey };