'use strict';
/* 网页源实时解析（1.7.197）
   背景：金牌影院（sizhengxt）与茶杯狐（xfxfxs）没有苹果CMS 采集接口，播放页里才给真正的
   m3u8 直链，而且直链带时效签名/会轮换域名，所以片库只能存「播放页 URL」（format:'web'）。
   播放前由中枢现抓播放页、抽出 m3u8、探活，再把可播地址交给播放器。

   安全：只解析白名单域名（防 SSRF 被拿来打内网）；返回的直链不再校验来源，因为播放器会直连。
   缓存：同一播放页 10 分钟内不重复抓（同一集反复起播/换源时省一次 0.5–1.3s 的页面请求）。 */

const http = require('http');
const https = require('https');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* 允许解析的播放页域名（含已知镜像）。新增页面站点时同步加到这里。
   注意：金牌影院（sizhengxt / ivdy / 2bwmv4）**不在**白名单 —— 实测它的播放页 195KB
   纯 SSR，正文里既没有 m3u8 也没有 player_aaaa，取流走 /api/mw-movie/... 且要应用签名，
   服务端解析不出来。金牌条目只能等别的站采到同片、合并出真实 sources，保持「待补源」下架。 */
const HOSTS = [
  'xfxfxs.com', 'www.xfxfxs.com',
  /* 1.7.198：jpai2.cc（金牌影院的公开镜像）播放页静态带 player_aaaa，
     里面直接是 v.lzcdn27.com 这类 CDN 的 master m3u8（实测 200 / 无 KEY / 223 片）。 */
  'jpai2.cc', 'www.jpai2.cc'
];

const TTL_MS = 10 * 60 * 1000;
const FAIL_TTL_MS = 60 * 1000;
const cache = new Map();   /* pageUrl → { urls, at, ok } */

function hostAllowed(u) {
  let host = '';
  try { host = new URL(u).hostname.toLowerCase(); } catch (e) { return false; }
  return HOSTS.indexOf(host) >= 0;
}

function fetchText(u, timeoutMs, referer) {
  return new Promise(function (resolve, reject) {
    let mod;
    try { mod = new URL(u); } catch (e) { reject(new Error('URL 不合法')); return; }
    const lib = mod.protocol === 'https:' ? https : http;
    const req = lib.get(u, {
      headers: { 'User-Agent': UA, Referer: referer || (mod.protocol + '//' + mod.host + '/'), Accept: '*/*' },
      timeout: timeoutMs || 15000
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        fetchText(next, timeoutMs, referer).then(resolve).catch(reject);
        return;
      }
      const buf = [];
      res.on('data', function (d) { buf.push(d); });
      res.on('end', function () {
        resolve({ code: res.statusCode, type: String(res.headers['content-type'] || ''), body: Buffer.concat(buf) });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

/* 从播放页 HTML 抽 m3u8。这类站会把 JSON 里的 / 转义成 \/，先还原再抽 */
function pickM3u8(html) {
  const h = String(html || '').replace(/\\\//g, '/');
  const out = [];
  const seen = {};
  const re = /https?:\/\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/g;
  let m;
  while ((m = re.exec(h))) {
    let u = m[0];
    /* 末尾可能粘上标点 */
    u = u.replace(/[),.;]+$/, '');
    if (seen[u]) continue;
    seen[u] = 1;
    out.push(u);
    if (out.length >= 8) break;
  }
  return out;
}

/* 有些站（jpai2 这类金牌镜像）把本集地址写在 player_aaaa 里，且同一段还带 url_next（下一集）。
   直接全文扫 m3u8 会把「下一集」也当成候选，起播可能串集，所以优先精确读 player_aaaa.url。 */
function pickPlayerJson(html) {
  const h = String(html || '').replace(/\\\//g, '/');
  const m = h.match(/player_aaaa\s*=\s*(\{[\s\S]{0,4000}?\})\s*<\/script>/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[1]);
    if (o && typeof o.url === 'string' && /\.m3u8(\?|$)/.test(o.url)) return o;
  } catch (e) { /* JSON 不完整就退回全文扫描 */ }
  return null;
}

/* 探活：清单能取到且真是 #EXTM3U 才算可播。deep=true 时再展开子清单取首片（慢，仅诊断用） */
async function probe(u, deep) {
  try {
    const r = await fetchText(u, 12000);
    const txt = r.body.toString('utf8');
    if (r.code !== 200 || !/^#EXTM3U/.test(txt.trim())) return { ok: false, why: '不是 m3u8（HTTP ' + r.code + '）' };
    const isMaster = /^#EXT-X-STREAM-INF/m.test(txt);
    if (!isMaster) {
      const segs = txt.split('\n').filter(function (l) { return l.trim() && l.charAt(0) !== '#'; });
      if (!segs.length) return { ok: false, why: '清单没有分片' };
      return { ok: true, master: false, segs: segs.length, ms: 0 };
    }
    if (!deep) return { ok: true, master: true, segs: 0 };
    /* master：展开第一路子清单 */
    const sub = txt.split('\n').filter(function (l) { return l.trim() && l.charAt(0) !== '#'; })[0];
    if (!sub) return { ok: false, why: 'master 没有子清单' };
    const su = sub.indexOf('http') === 0 ? sub : u.replace(/[^/]*$/, '') + sub;
    const r2 = await fetchText(su, 12000);
    const t2 = r2.body.toString('utf8');
    if (r2.code !== 200 || !/^#EXTM3U/.test(t2.trim())) return { ok: false, why: '子清单取不到' };
    const segs2 = t2.split('\n').filter(function (l) { return l.trim() && l.charAt(0) !== '#'; });
    if (!segs2.length) return { ok: false, why: '子清单没有分片' };
    return { ok: true, master: true, segs: segs2.length };
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e) };
  }
}

/* 主入口：播放页 → 可播直链列表 */
async function resolve(pageUrl, opts) {
  const o = opts || {};
  const u = String(pageUrl || '').trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: '不是网页地址：' + u };
  if (!hostAllowed(u)) return { ok: false, error: '不在解析白名单：' + u };

  const hit = cache.get(u);
  if (!o.force && hit && Date.now() - hit.at < (hit.ok ? TTL_MS : FAIL_TTL_MS)) {
    return Object.assign({}, hit, { cached: true });
  }

  const t0 = Date.now();
  let html = '';
  try {
    const r = await fetchText(u, o.timeoutMs || 15000);
    if (r.code !== 200) {
      const bad = { ok: false, urls: [], error: '播放页 HTTP ' + r.code, at: Date.now() };
      cache.set(u, bad);
      return bad;
    }
    html = r.body.toString('utf8');
  } catch (e) {
    const bad = { ok: false, urls: [], error: '播放页抓取失败：' + String((e && e.message) || e), at: Date.now() };
    cache.set(u, bad);
    return bad;
  }

  const found = (function () {
    const pj = pickPlayerJson(html);
    if (pj) return [pj.url];   /* 精确到本集，别把 url_next 当成本集 */
    return pickM3u8(html);
  })();
  if (!found.length) {
    const bad = { ok: false, urls: [], error: '播放页里没找到 m3u8（可能改版）', at: Date.now() };
    cache.set(u, bad);
    return bad;
  }

  /* 探活：通常 2 路，逐路看清单；一路都不通就当不可播，避免把死链塞给播放器 */
  const good = [];
  const bads = [];
  for (const x of found) {
    const p = await probe(x, o.deep === true);
    if (p.ok) good.push({ url: x, master: !!p.master, segs: p.segs || 0 });
    else bads.push({ url: x, why: p.why });
  }
  const out = {
    ok: good.length > 0,
    page: u,
    urls: good.map(function (g) { return g.url; }),
    lines: good,
    dead: bads,
    tookMs: Date.now() - t0,
    at: Date.now()
  };
  if (!out.ok) out.error = '解析出的 ' + found.length + ' 路全部探活失败';
  cache.set(u, out);
  return out;
}

function clearCache() { cache.clear(); }

module.exports = { resolve, probe, pickM3u8, hostAllowed, HOSTS, clearCache };
