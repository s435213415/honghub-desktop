/* HLS 分片加速代理（1.7.160）
   背景：片库 3698 部里 3602 部（97.4%）只有一条源，换源救不了；而多数采集源把片子切成
   2 秒一片、单片 TTFB 3~5 秒。hls.js 对单码率 VOD 是「顺序拉片」，一片没到就不发下一片，
   于是 2 秒的片长永远追不上 3 秒的响应 —— 播放器停在 1~2 秒，画面不出帧。
   同一源用 3 并发实测能从 120KB/s 提到 540KB/s，所以这里把拉片搬到中枢：
   前端只请求本机 127.0.0.1，中枢按「当前片 + 后 10 片」并发预取并缓存，前端命中即秒回。

   接口：
   /api/hlsp?u=<b64url 清单地址>&h=<b64url 请求头 JSON>   清单（master/media 都走这里，自动改写 URI）
   /api/hseg?p=<b64url 清单地址>&i=<分片序号>             分片（按清单登记的顺序取，带预取）
   只代理 http(s) 的 m3u8/mts 资源，缓存有上限，避免变成开放代理或吃爆内存。 */
const http = require('http');
const https = require('https');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PREFETCH = 10;          /* 当前片之后预取多少片 */
const CONC = 4;               /* 预取并发 */
const TIMEOUT = 20000;
const CACHE_MAX_BYTES = 160 * 1024 * 1024;
const CACHE_TTL = 10 * 60 * 1000;
const PL_MAX = 40;            /* 同时记住多少条清单上下文 */

const PL = new Map();         /* key -> {segs, cache:Map<i,Buffer>, inflight:Map<i,Promise>, bytes, at} */
let cacheBytes = 0;

function b64e(s) { return Buffer.from(String(s), 'utf8').toString('base64url'); }
function b64d(s) { try { return Buffer.from(String(s), 'base64url').toString('utf8'); } catch (e) { return ''; } }

/* hls.js / 原生媒体请求不能像 khFetch 一样统一注入 X-KH-Access-Token，
   局域网开启口令后，首条清单和服务端重写出的子清单/分片都必须把 token 放在 query 上。 */
function withToken(u, token) {
  if (!token) return u;
  return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

function fetchBuf(url, headers) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('地址不合法')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('只支持 http(s)'));
    const mod = u.protocol === 'https:' ? https : http;
    /* 复用连接：同一个源站连续拉片能省掉每次 TLS/握手，这是 TTFB 的大头 */
    const agent = u.protocol === 'https:' ? agentHttps : agentHttp;
    const r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''), method: 'GET', agent: agent,
      headers: Object.assign({ 'User-Agent': UA, 'Accept': '*/*', 'Accept-Encoding': 'identity', 'Connection': 'keep-alive' }, headers || {}),
      timeout: TIMEOUT
    }, (resp) => {
      const code = resp.statusCode || 0;
      if (code >= 300 && code < 400 && resp.headers.location) {
        resp.resume();
        const nx = new URL(resp.headers.location, url).toString();
        return fetchBuf(nx, headers).then(resolve, reject);
      }
      const chunks = [];
      let n = 0;
      resp.on('data', (c) => {
        n += c.length;
        if (n > 64 * 1024 * 1024) { resp.destroy(new Error('单文件过大')); return; }
        chunks.push(c);
      });
      resp.on('end', () => resolve({ status: code, body: Buffer.concat(chunks), headers: resp.headers }));
      resp.on('error', reject);
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    r.end();
  });
}
const agentHttp = new http.Agent({ keepAlive: true, maxSockets: 16 });
const agentHttps = new https.Agent({ keepAlive: true, maxSockets: 16 });

function abs(u, base) { try { return new URL(u, base).toString(); } catch (e) { return u; } }

function proxyManifest(target, hdr, token) {
  return withToken('/api/hlsp?u=' + b64e(target) + '&h=' + b64e(JSON.stringify(hdr || {})), token);
}
/* 加密源的 #EXT-X-KEY 与 fMP4 的 #EXT-X-MAP 指向的是二进制（key / init 段），
   不能按清单处理：早期把它们也塞进 /api/hlsp，接口一看内容不是 #EXTM3U 就回 502，
   播放器拿不到 key 直接黑屏（2026-12-18 v.gsuus.com 的 AES-128 源实测）。 */
function proxyBin(target, hdr, token) {
  return withToken('/api/hlsp?u=' + b64e(target) + '&h=' + b64e(JSON.stringify(hdr || {})) + '&k=1', token);
}
function proxySeg(pkey, i, token) {
  return withToken('/api/hseg?p=' + pkey + '&i=' + i, token);
}

function evict() {
  if (cacheBytes <= CACHE_MAX_BYTES) return;
  /* 先按清单整体老化，再按片淘汰：删最老的清单，直到回落到上限内 */
  const list = Array.from(PL.entries()).sort((a, b) => a[1].at - b[1].at);
  for (const [k, v] of list) {
    if (cacheBytes <= CACHE_MAX_BYTES * 0.8) break;
    cacheBytes -= v.bytes;
    PL.delete(k);
  }
}

function plGet(pkey) {
  const pl = PL.get(pkey);
  if (!pl) return null;
  if (Date.now() - pl.at > CACHE_TTL) { cacheBytes -= pl.bytes; PL.delete(pkey); return null; }
  pl.at = Date.now();
  return pl;
}
function plSet(pkey, segs) {
  const old = PL.get(pkey);
  if (old) cacheBytes -= old.bytes;
  if (PL.size >= PL_MAX) {
    const first = Array.from(PL.entries()).sort((a, b) => a[1].at - b[1].at)[0];
    if (first) { cacheBytes -= first[1].bytes; PL.delete(first[0]); }
  }
  const pl = { segs: segs, cache: new Map(), inflight: new Map(), bytes: 0, at: Date.now() };
  PL.set(pkey, pl);
  return pl;
}

async function getSeg(pkey, i) {
  const pl = plGet(pkey);
  if (!pl) throw new Error('清单上下文已失效（过期或重启），请重新起播');
  const hit = pl.cache.get(i);
  if (hit) return hit;
  if (pl.inflight.has(i)) return pl.inflight.get(i);
  const url = pl.segs[i];
  if (!url) throw new Error('分片序号越界');
  const p = fetchBuf(url, pl.headers).then((r) => {
    if (r.status !== 200 || !r.body.length) throw new Error('分片 ' + i + ' HTTP ' + r.status);
    if (pl.cache.size < 4000) {
      pl.cache.set(i, r.body);
      pl.bytes += r.body.length;
      cacheBytes += r.body.length;
      evict();
    }
    return r.body;
  }).finally(() => { pl.inflight.delete(i); });
  pl.inflight.set(i, p);
  return p;
}

/* 收到第 i 片请求时，把 i+1..i+PREFETCH 用 CONC 并发推下去（结果进缓存，供后续秒回） */
function prefetch(pkey, i) {
  const pl = plGet(pkey);
  if (!pl) return;
  const end = Math.min(pl.segs.length, i + 1 + PREFETCH);
  let started = 0;
  for (let j = i + 1; j < end && started < PREFETCH; j++) {
    if (pl.cache.has(j) || pl.inflight.has(j)) continue;
    started++;
    getSeg(pkey, j).catch(() => {});
  }
}

function rewriteManifest(txt, base, hdr, token) {
  const isMaster = /#EXT-X-STREAM-INF/.test(txt);
  const lines = txt.split(/\r?\n/);
  const segUrls = [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let L = lines[i];
    const t = L.trim();
    if (!t) { out.push(L); continue; }
    if (t.charAt(0) === '#') {
      if (/URI="/.test(L)) {
        L = L.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + proxyBin(abs(u, base), hdr, token) + '"');
      }
      out.push(L);
      continue;
    }
    const target = abs(t, base);
    if (isMaster) {
      out.push(proxyManifest(target, hdr, token));
    } else {
      segUrls.push(target);
      out.push(proxySeg(b64e(base), segUrls.length - 1, token));
    }
  }
  return { text: out.join('\n'), isMaster: isMaster, segUrls: segUrls, base: base };
}

async function handle(req, res, u, send, cors) {
  const p = u.pathname;
  const authToken = String((req.headers && req.headers['x-kh-access-token']) || u.searchParams.get('token') || '');
  if (p === '/api/hlsp') {
    const target = b64d(u.searchParams.get('u') || '');
    let hdr = {};
    try { hdr = JSON.parse(b64d(u.searchParams.get('h') || '') || '{}'); } catch (e) { hdr = {}; }
    if (!/^https?:\/\//i.test(target)) { cors(res); send(res, 400, { ok: false, error: 'u 要是 http(s) 清单地址' }); return; }
    try {
      const r = await fetchBuf(target, hdr);
      if (r.status !== 200) { cors(res); send(res, 502, { ok: false, error: '源返回 HTTP ' + r.status }); return; }
      /* k=1：这是 AES key 或 fMP4 init 段，二进制原样透传，不能当清单解析 */
      if (u.searchParams.get('k') === '1') {
        cors(res);
        res.writeHead(200, {
          'Content-Type': String(r.headers['content-type'] || 'application/octet-stream'),
          'Content-Length': r.body.length,
          'Cache-Control': 'private, max-age=300'
        });
        res.end(r.body);
        return;
      }
      const txt = r.body.toString('utf8');
      if (!/^\s*#EXTM3U/.test(txt)) { cors(res); send(res, 502, { ok: false, error: '不是 m3u8' }); return; }
      const rw = rewriteManifest(txt, target, hdr, authToken);
      if (!rw.isMaster) {
        const pl = plSet(b64e(target), rw.segUrls);
        pl.headers = hdr;
      }
      cors(res);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': Buffer.byteLength(rw.text),
        'Cache-Control': 'no-cache'
      });
      res.end(rw.text);
      /* master 没有分片，media 的第一片顺手预取，起播快一点 */
      if (!rw.isMaster && rw.segUrls.length) prefetch(b64e(target), -1);
    } catch (e) {
      cors(res); send(res, 502, { ok: false, error: String(e && e.message || e) });
    }
    return;
  }

  if (p === '/api/hseg') {
    const pkey = String(u.searchParams.get('p') || '');
    const i = Number(u.searchParams.get('i'));
    if (!pkey || !isFinite(i) || i < 0) { cors(res); send(res, 400, { ok: false, error: '缺 p / i' }); return; }
    try {
      const buf = await getSeg(pkey, i);
      prefetch(pkey, i);
      cors(res);
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
      res.end(buf);
    } catch (e) {
      cors(res); send(res, 502, { ok: false, error: String(e && e.message || e) });
    }
    return;
  }
  cors(res); send(res, 404, { ok: false, error: 'no route' });
}

function stats() {
  return { playlists: PL.size, cacheMB: Math.round(cacheBytes / 1048576), capMB: Math.round(CACHE_MAX_BYTES / 1048576) };
}

module.exports = { handle, stats };