/* HLS 分片加速代理（1.7.160，1.7.185 全面修复）
   背景：采集源把片子切成 2 秒一片、单片 TTFB 3~5 秒，hls.js 顺序拉片跟不上；
   这里把拉片搬到中枢，前端只请求 127.0.0.1，中枢按「当前片 + 后 6 片」并发预取并缓存。

   接口：
   /api/hlsp?u=<b64url 清单地址>&h=<b64url 请求头 JSON>   清单（master/media 自动改写 URI）
     可选 k=1：AES key / fMP4 init 等二进制原样透传
   /api/hseg?p=<b64url 清单地址>&i=<序号>&s=<b64url 分片地址>&r=<start-end>&t=<startTicks>
     分片按 s（完整地址）取，直播清单滑动后同一个 i 也不会串片；r 支持 EXT-X-BYTERANGE；t 为时间戳归一目标

   1.7.185 修复项：
   - 点播多段拼接清单（#EXT-X-DISCONTINUITY）在代理侧按 EXTINF 归一 TS 的 PTS/DTS/PCR 并去掉断点标记
   - 直播清单原地合并、按分片 URL 缓存，刷新后不串片；缓存淘汰只删分片不删清单上下文
   - #EXT-X-MEDIA 等子清单走清单代理，不再被当二进制；支持 BYTERANGE；按真实内容返回 Content-Type
   - 目标地址校验/请求头白名单/重定向上限，避免成为局域网开放代理；口令不再拼进 URL（由播放器 xhrSetup 带头） */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const tsNorm = require('./hls-ts-normalize');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PREFETCH = 6;           /* 点播当前片之后最多预取多少片（真正并发由 CONC 限制） */
const CONC = 4;               /* 同时拉片上限 */
const MANIFEST_TIMEOUT = 11000; /* 与播放器 manifestLoadingTimeOut(12s) 对齐：代理先返回明确错误 */
const SEG_TIMEOUT = 12000;      /* 与播放器 fragLoadingTimeOut(14s) 对齐，避免客户端已放弃代理还在拉 */
const CACHE_MAX_BYTES = 160 * 1024 * 1024;
const CACHE_TTL = 10 * 60 * 1000;
const PL_MAX = 40;            /* 同时记住多少条清单上下文（只存地址，不占多少内存） */
const MAX_REDIRECTS = 5;
const MAX_FILE = 64 * 1024 * 1024;
const SUPPORTED_CT = new Set(['video/mp2t', 'video/mp4', 'audio/mp4', 'audio/aac', 'audio/mpeg', 'video/webm', 'application/octet-stream']);

const PL = new Map();         /* key -> {segs, cache:Map<segKey,{buf,ct,bytes,t}>, inflight:Map, bytes, at, live, normTs, headers, allowPrivate} */
let cacheBytes = 0;

function b64e(s) { return Buffer.from(String(s), 'utf8').toString('base64url'); }
function b64d(s) { try { return Buffer.from(String(s), 'base64url').toString('utf8'); } catch (e) { return ''; } }

/* 新客户端把口令放 X-KH-Access-Token 请求头，不再拼进 URL；
   旧客户端（1.7.184 及以前）仍用 ?token= 访问，这里只在「旧方式进来」时把 token 续写到子 URL，保证兼容。 */
function withToken(u, token) {
  if (!token) return u;
  return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

function sanitizeHeaders(hdr) {
  const out = {};
  if (!hdr || typeof hdr !== 'object') return out;
  const allow = /^(referer|origin|user-agent|cookie|authorization|accept|accept-language|x-requested-with)$/i;
  let n = 0;
  for (const k of Object.keys(hdr)) {
    if (n >= 12) break;
    if (!allow.test(k)) continue;
    let v = String(hdr[k] == null ? '' : hdr[k]).replace(/[\r\n]/g, '');
    if (!v || v.length > 2048) continue;
    out[k] = v;
    n++;
  }
  return out;
}

function stripSensitive(hdr) {
  const out = {};
  for (const k of Object.keys(hdr || {})) if (!/^(cookie|authorization)$/i.test(k)) out[k] = hdr[k];
  return out;
}

function isLoopbackAddr(a) {
  const s = String(a || '').replace(/^::ffff:/i, '');
  return s === '::1' || /^127\./.test(s);
}

function isPrivateIp(addr) {
  const a = String(addr || '').replace(/^::ffff:/i, '').toLowerCase();
  if (net.isIPv4(a)) {
    const p = a.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (a === '::' || a === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(a)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(a)) return true;
  if (/^ff/.test(a)) return true;
  return false;
}

const dnsCache = new Map();
function resolveHost(host) {
  const now = Date.now();
  const hit = dnsCache.get(host);
  if (hit && now - hit.at < 60000) return Promise.resolve(hit.addrs);
  return dns.promises.lookup(host, { all: true, verbatim: true }).then((list) => {
    const addrs = (list || []).map((x) => x.address).filter(Boolean);
    dnsCache.set(host, { at: now, addrs });
    if (dnsCache.size > 200) dnsCache.delete(dnsCache.keys().next().value);
    return addrs;
  });
}

async function assertSafeTarget(rawUrl, allowPrivate) {
  let u;
  try { u = new URL(rawUrl); } catch (e) { throw new Error('地址不合法'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http(s)');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('地址不合法');
  if (host === 'localhost' || /\.(local|internal|localhost)$/i.test(host)) {
    if (!allowPrivate) throw new Error('禁止访问本机或内网地址');
    return;
  }
  if (net.isIP(host)) {
    if (!allowPrivate && isPrivateIp(host)) throw new Error('禁止访问本机或内网地址');
    return;
  }
  let addrs = [];
  try { addrs = await resolveHost(host); } catch (e) { throw new Error('域名解析失败'); }
  if (!addrs.length) throw new Error('域名解析失败');
  if (!allowPrivate && addrs.some(isPrivateIp)) throw new Error('禁止访问本机或内网地址');
}

function fetchBuf(rawUrl, headers, timeoutMs, opts) {
  opts = opts || {};
  return assertSafeTarget(rawUrl, !!opts.allowPrivate).then(() => new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch (e) { return reject(new Error('地址不合法')); }
    const mod = u.protocol === 'https:' ? https : http;
    const agent = u.protocol === 'https:' ? agentHttps : agentHttp;
    const hdr = Object.assign({ 'User-Agent': UA, 'Accept': '*/*', 'Accept-Encoding': 'identity', 'Connection': 'keep-alive' }, sanitizeHeaders(headers));
    if (opts.range) hdr.Range = 'bytes=' + opts.range[0] + '-' + opts.range[1];
    const r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''), method: 'GET', agent: agent,
      autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 300,
      headers: hdr, timeout: timeoutMs || MANIFEST_TIMEOUT
    }, (resp) => {
      const code = resp.statusCode || 0;
      if (code >= 300 && code < 400 && resp.headers.location) {
        resp.resume();
        if ((opts.redirects || 0) >= MAX_REDIRECTS) return reject(new Error('重定向次数过多'));
        let nx;
        try { nx = new URL(resp.headers.location, rawUrl).toString(); } catch (e) { return reject(new Error('重定向地址不合法')); }
        let same = false;
        try { same = new URL(nx).origin === u.origin; } catch (e) {}
        const nh = same ? headers : stripSensitive(headers);
        return fetchBuf(nx, nh, timeoutMs, {
          allowPrivate: opts.allowPrivate, redirects: (opts.redirects || 0) + 1, range: opts.range
        }).then(resolve, reject);
      }
      const chunks = [];
      let n = 0;
      resp.on('data', (c) => {
        n += c.length;
        if (n > MAX_FILE) { resp.destroy(new Error('单文件过大')); return; }
        chunks.push(c);
      });
      resp.on('end', () => resolve({ status: code, body: Buffer.concat(chunks), headers: resp.headers }));
      resp.on('error', reject);
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    r.end();
  }));
}
const agentHttp = new http.Agent({ keepAlive: true, maxSockets: 16 });
const agentHttps = new https.Agent({ keepAlive: true, maxSockets: 16 });

function abs(u, base) { try { return new URL(u, base).toString(); } catch (e) { return u; } }

function proxyManifest(target, hdr, token) {
  return withToken('/api/hlsp?u=' + b64e(target) + '&h=' + b64e(JSON.stringify(hdr || {})), token);
}
/* 加密源的 #EXT-X-KEY 与 fMP4 的 #EXT-X-MAP 指向的是二进制（key / init 段），
   不能按清单处理，否则会按文本解析返回 502。 */
function proxyBin(target, hdr, token) {
  return withToken('/api/hlsp?u=' + b64e(target) + '&h=' + b64e(JSON.stringify(hdr || {})) + '&k=1', token);
}
function segKey(spec) {
  return spec.url + '|' + (spec.range ? spec.range[0] + '-' + spec.range[1] : '');
}
function proxySeg(pkey, i, spec, token) {
  let u = '/api/hseg?p=' + pkey + '&i=' + i + '&s=' + b64e(spec.url);
  if (spec.range) u += '&r=' + spec.range[0] + '-' + spec.range[1];
  if (spec.startTicks != null) u += '&t=' + spec.startTicks;
  return withToken(u, token);
}

function dropCacheEntry(pl, key) {
  const v = pl.cache.get(key);
  if (!v) return;
  pl.cache.delete(key);
  pl.bytes -= v.bytes || 0;
  cacheBytes -= v.bytes || 0;
  if (pl.bytes < 0) pl.bytes = 0;
  if (cacheBytes < 0) cacheBytes = 0;
}
function dropPl(key) {
  const pl = PL.get(key);
  if (!pl) return;
  for (const k of Array.from(pl.cache.keys())) dropCacheEntry(pl, k);
  PL.delete(key);
}
function sweep() {
  const now = Date.now();
  for (const [k, pl] of Array.from(PL.entries())) {
    if (now - pl.at > CACHE_TTL && !pl.inflight.size) dropPl(k);
  }
}
/* 只淘汰分片，不删正在播放的清单上下文；并且保护当前清单最近用的几片。 */
function evict(protectKey) {
  if (cacheBytes <= CACHE_MAX_BYTES) return;
  const target = CACHE_MAX_BYTES * 0.75;
  const list = Array.from(PL.entries()).sort((a, b) => a[1].at - b[1].at);
  for (const [k, pl] of list) {
    if (cacheBytes <= target) return;
    if (k === protectKey) continue;
    const keys = Array.from(pl.cache.keys()).sort((a, b) => (pl.cache.get(a).t || 0) - (pl.cache.get(b).t || 0));
    for (const ck of keys) {
      if (cacheBytes <= target) return;
      dropCacheEntry(pl, ck);
    }
  }
  if (cacheBytes <= target) return;
  const pl = PL.get(protectKey);
  if (!pl) return;
  const keys = Array.from(pl.cache.keys()).sort((a, b) => (pl.cache.get(a).t || 0) - (pl.cache.get(b).t || 0));
  const keep = 4;
  for (let i = 0; i < keys.length - keep && cacheBytes > target; i++) dropCacheEntry(pl, keys[i]);
  if (cacheBytes > target) {
    for (const ck of Array.from(pl.cache.keys()).sort((a, b) => (pl.cache.get(a).t || 0) - (pl.cache.get(b).t || 0))) {
      if (cacheBytes <= target) break;
      dropCacheEntry(pl, ck);
    }
  }
}

function plGet(pkey) {
  const pl = PL.get(pkey);
  if (!pl) return null;
  if (Date.now() - pl.at > CACHE_TTL && !pl.inflight.size) { dropPl(pkey); return null; }
  pl.at = Date.now();
  return pl;
}
function plSet(pkey, segs, opts) {
  opts = opts || {};
  let pl = PL.get(pkey);
  if (pl) {
    if (pl.live && opts.live) {
      /* 直播清单滑动刷新：沿用同一个上下文，缓存按分片 URL 存，不会把旧片映射错 */
      pl.segs = segs;
      pl.at = Date.now();
      const alive = new Set(segs.map(segKey));
      for (const ck of Array.from(pl.cache.keys())) if (!alive.has(ck)) dropCacheEntry(pl, ck);
      return pl;
    }
    const same = !pl.live && !opts.live && segs.length === pl.segs.length
      && segs.every((s, i) => segKey(s) === segKey(pl.segs[i]));
    if (same && pl.normTs === !!opts.normTs) { pl.at = Date.now(); return pl; }
    dropPl(pkey);
  }
  if (PL.size >= PL_MAX) {
    const victim = Array.from(PL.entries()).filter(([k]) => k !== pkey)
      .sort((a, b) => a[1].at - b[1].at)[0];
    if (victim) dropPl(victim[0]);
  }
  const np = {
    segs: segs, cache: new Map(), inflight: new Map(), bytes: 0,
    at: Date.now(), live: !!opts.live, normTs: !!opts.normTs, headers: {}, allowPrivate: false
  };
  PL.set(pkey, np);
  return np;
}

function pickContentType(ct, url, buf) {
  const raw = String(ct || '').split(';')[0].trim().toLowerCase();
  if (buf && buf.length > 200) {
    if (buf[0] === 0x47 && (buf.length < 376 || buf[188] === 0x47)) return 'video/mp2t';
    if (buf.toString('ascii', 4, 8) === 'ftyp') return raw.startsWith('audio/') ? 'audio/mp4' : 'video/mp4';
    if (buf[0] === 0xFF && (buf[1] & 0xF6) === 0xF0) return 'audio/aac';
  }
  if (raw && raw !== 'application/octet-stream' && raw !== 'binary/octet-stream' && SUPPORTED_CT.has(raw)) return raw;
  if (/\.(m4s|mp4)(\?|$)/i.test(url)) return 'video/mp4';
  if (/\.aac(\?|$)/i.test(url)) return 'audio/aac';
  if (/\.ts(\?|$)/i.test(url)) return 'video/mp2t';
  return raw || 'application/octet-stream';
}

async function getSegSpec(pkey, spec) {
  const pl = plGet(pkey);
  if (!pl) {
    const e = new Error('清单上下文已失效（过期或重启），请重新起播');
    e.code = 'CTX_EXPIRED';
    throw e;
  }
  const key = segKey(spec);
  const hit = pl.cache.get(key);
  if (hit) { hit.t = Date.now(); return hit; }
  if (pl.inflight.has(key)) return pl.inflight.get(key);
  const p = fetchBuf(spec.url, pl.headers, SEG_TIMEOUT, { range: spec.range || null, allowPrivate: pl.allowPrivate }).then((r) => {
    if (r.status !== 200 && r.status !== 206) throw new Error('分片 HTTP ' + r.status);
    let body = r.body;
    if (spec.range && r.status === 200) {
      const s = spec.range[0], e = spec.range[1];
      if (body.length <= e) throw new Error('分片字节范围越界');
      body = body.subarray(s, e + 1);
    }
    if (!body.length) throw new Error('分片为空');
    let ct = pickContentType(r.headers && r.headers['content-type'], spec.url, body);
    if (pl.normTs && spec.startTicks != null && spec.norm !== false) {
      const nb = tsNorm.rewriteSegment(body, spec.startTicks);
      if (nb) { body = nb; ct = 'video/mp2t'; }
    }
    const val = { buf: body, ct: ct, bytes: body.length, t: Date.now() };
    if (PL.get(pkey) === pl && pl.cache.size < 4000) {
      pl.cache.set(key, val);
      pl.bytes += val.bytes;
      cacheBytes += val.bytes;
      evict(pkey);
    }
    return val;
  }).finally(() => { try { pl.inflight.delete(key); } catch (e) {} });
  pl.inflight.set(key, p);
  return p;
}

/* 收到第 i 片请求时，按剩余并发额度预取后续片；直播不做预取（索引会滑动）。 */
function prefetch(pkey, i) {
  const pl = plGet(pkey);
  if (!pl || pl.live) return;
  const room = Math.max(0, CONC - pl.inflight.size);
  if (!room) return;
  const end = Math.min(pl.segs.length, i + 1 + PREFETCH);
  let started = 0;
  for (let j = i + 1; j < end && started < room; j++) {
    const spec = pl.segs[j];
    if (!spec) continue;
    const key = segKey(spec);
    if (pl.cache.has(key) || pl.inflight.has(key)) continue;
    started++;
    getSegSpec(pkey, spec).catch(() => {});
  }
}

function rewriteUriLine(L, base, hdr, token) {
  if (!/URI="/.test(L)) return L;
  const trim = L.trim();
  const asBin = /^#EXT-X-(KEY|SESSION-KEY|MAP|PART|PRELOAD-HINT)/i.test(trim);
  return L.replace(/URI="([^"]+)"/g, (m, u) => {
    const target = abs(u, base);
    return 'URI="' + (asBin ? proxyBin(target, hdr, token) : proxyManifest(target, hdr, token)) + '"';
  });
}

function parseByteRange(spec, lastEnd) {
  const m = /^(\d+)(?:@(\d+))?$/.exec(String(spec || '').trim());
  if (!m) return null;
  const len = Number(m[1]);
  const start = m[2] != null ? Number(m[2]) : (lastEnd >= 0 ? lastEnd + 1 : 0);
  if (!isFinite(len) || !isFinite(start) || len <= 0 || len > MAX_FILE) return null;
  return [start, start + len - 1];
}

function rewriteManifest(txt, base, hdr, token) {
  const isMaster = /#EXT-X-(STREAM-INF|I-FRAME-STREAM-INF)/.test(txt);
  const isLive = !isMaster && !/#EXT-X-ENDLIST/i.test(txt);
  const lines = txt.split(/\r?\n/);
  if (isMaster) {
    const out = [];
    for (const L0 of lines) {
      const L = L0;
      const t = L.trim();
      if (!t) { out.push(L); continue; }
      if (t.charAt(0) === '#') { out.push(rewriteUriLine(L, base, hdr, token)); continue; }
      out.push(proxyManifest(abs(t, base), hdr, token));
    }
    return { text: out.join('\n'), isMaster: true, live: false, segs: [], normTs: false };
  }

  /* media 清单第一遍：收集分片、时长、字节范围、断点/加密/init 标记 */
  const segs = [];
  let lastDur = 0, pendingDur = 0, pendingRange = null, lastEnd = -1;
  let pendingDisc = false, hasDisc = false, encrypted = false, hasMap = false;
  for (const L0 of lines) {
    const t = L0.trim();
    if (!t) continue;
    if (t.charAt(0) === '#') {
      if (/^#EXTINF:/i.test(t)) {
        const d = parseFloat(t.slice(8));
        if (isFinite(d) && d > 0) pendingDur = d;
      } else if (/^#EXT-X-DISCONTINUITY(?::|$)/i.test(t) && !/^#EXT-X-DISCONTINUITY-SEQUENCE/i.test(t)) {
        pendingDisc = true; hasDisc = true;
      } else if (/^#EXT-X-KEY:/i.test(t)) {
        if (!/METHOD=NONE/i.test(t)) encrypted = true;
      } else if (/^#EXT-X-MAP:/i.test(t)) {
        hasMap = true;
      } else if (/^#EXT-X-BYTERANGE:/i.test(t)) {
        pendingRange = parseByteRange(t.split(':')[1], lastEnd);
        if (pendingRange) lastEnd = pendingRange[1];
      }
      continue;
    }
    const dur = pendingDur > 0 ? pendingDur : (lastDur || 2);
    lastDur = dur;
    segs.push({
      url: abs(t, base),
      range: pendingRange,
      dur: dur,
      disc: pendingDisc,
      norm: true
    });
    pendingDur = 0; pendingRange = null; pendingDisc = false;
  }
  const looksFmp4 = segs.some((s) => /\.(m4s|mp4|m4a|aac)(\?|$)/i.test(s.url));
  const normTs = !isLive && hasDisc && !encrypted && !hasMap && !looksFmp4 && segs.length > 0;
  let acc = 0;
  for (const s of segs) {
    s.startTicks = normTs ? Math.round(acc * 90000) : null;
    s.norm = normTs;
    acc += s.dur;
  }

  /* 第二遍：输出改写后的清单 */
  const out = [];
  let segIdx = 0;
  for (const L0 of lines) {
    const t = L0.trim();
    if (!t) { out.push(L0); continue; }
    if (t.charAt(0) === '#') {
      if (/^#EXT-X-BYTERANGE:/i.test(t)) continue;          /* 代理已按 range 返回精确字节，不让 hls.js 再切 */
      if (normTs && /^#EXT-X-(DISCONTINUITY(-SEQUENCE)?|PROGRAM-DATE-TIME):/i.test(t)) continue;
      if (normTs && /^#EXT-X-DISCONTINUITY$/i.test(t)) continue;
      out.push(rewriteUriLine(L0, base, hdr, token));
      continue;
    }
    const s = segs[segIdx];
    if (!s) continue;
    out.push(proxySeg(b64e(base), segIdx, s, token));
    segIdx++;
  }
  return { text: out.join('\n'), isMaster: false, live: isLive, segs: segs, normTs: normTs };
}

async function handle(req, res, u, send, cors) {
  const p = u.pathname;
  const allowPrivate = isLoopbackAddr(req.socket && req.socket.remoteAddress);
  const legacyToken = (!req.headers['x-kh-access-token'] && u.searchParams.get('token')) ? String(u.searchParams.get('token')) : '';
  if (p === '/api/hlsp') {
    const target = b64d(u.searchParams.get('u') || '');
    let hdr = {};
    try { hdr = JSON.parse(b64d(u.searchParams.get('h') || '') || '{}'); } catch (e) { hdr = {}; }
    hdr = sanitizeHeaders(hdr);
    if (!/^https?:\/\//i.test(target)) { cors(res); send(res, 400, { ok: false, error: 'u 要是 http(s) 清单地址' }); return; }
    try {
      sweep();
      const r = await fetchBuf(target, hdr, MANIFEST_TIMEOUT, { allowPrivate: allowPrivate });
      if (r.status !== 200) { cors(res); send(res, 502, { ok: false, error: '源返回 HTTP ' + r.status }); return; }
      if (u.searchParams.get('k') === '1') {
        const ct = pickContentType(r.headers && r.headers['content-type'], target, r.body);
        cors(res);
        res.writeHead(200, {
          'Content-Type': ct, 'Content-Length': r.body.length,
          'Cache-Control': 'private, max-age=300'
        });
        res.end(r.body);
        return;
      }
      const txt = r.body.toString('utf8');
      if (!/^\s*#EXTM3U/.test(txt)) { cors(res); send(res, 502, { ok: false, error: '不是 m3u8' }); return; }
      const rw = rewriteManifest(txt, target, hdr, legacyToken);
      if (!rw.isMaster) {
        const pkey = b64e(target);
        const pl = plSet(pkey, rw.segs, { live: rw.live, normTs: rw.normTs });
        pl.headers = hdr;
        pl.allowPrivate = allowPrivate;
      }
      cors(res);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': Buffer.byteLength(rw.text),
        'Cache-Control': 'no-cache'
      });
      res.end(rw.text);
      if (!rw.isMaster && rw.segs.length) prefetch(b64e(target), -1);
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
      sweep();
      let spec = null;
      const sParam = u.searchParams.get('s');
      if (sParam) {
        const url = b64d(sParam);
        if (!/^https?:\/\//i.test(url)) { cors(res); send(res, 400, { ok: false, error: 's 要是 http(s) 分片地址' }); return; }
        let range = null;
        const rParam = u.searchParams.get('r');
        if (rParam) {
          const m = /^(\d+)-(\d+)$/.exec(rParam);
          if (!m || Number(m[2]) < Number(m[1]) || (Number(m[2]) - Number(m[1]) + 1) > MAX_FILE) {
            cors(res); send(res, 400, { ok: false, error: 'r 字节范围不合法' }); return;
          }
          range = [Number(m[1]), Number(m[2])];
        }
        let startTicks = null;
        const tParam = u.searchParams.get('t');
        if (tParam != null && tParam !== '' && isFinite(Number(tParam))) startTicks = Number(tParam);
        spec = { url: url, range: range, startTicks: startTicks, norm: startTicks != null };
      } else {
        const pl0 = plGet(pkey);
        if (!pl0) throw new Error('清单上下文已失效（过期或重启），请重新起播');
        spec = pl0.segs[i];
      }
      if (!spec) { cors(res); send(res, 400, { ok: false, error: '分片序号越界' }); return; }
      if (spec.startTicks == null) {
        const pl0 = PL.get(pkey);
        if (pl0 && pl0.normTs && pl0.segs[i] && pl0.segs[i].startTicks != null) spec.startTicks = pl0.segs[i].startTicks;
        else spec.norm = false;
      }
      if (!(PL.get(pkey) && PL.get(pkey).normTs)) spec.norm = false;
      const val = await getSegSpec(pkey, spec);
      prefetch(pkey, i);
      cors(res);
      res.writeHead(200, {
        'Content-Type': val.ct || 'video/mp2t',
        'Content-Length': val.buf.length,
        'Cache-Control': 'no-cache'
      });
      res.end(val.buf);
    } catch (e) {
      cors(res); send(res, 502, { ok: false, error: String(e && e.message || e) });
    }
    return;
  }
  cors(res); send(res, 404, { ok: false, error: 'no route' });
}

function stats() {
  let entries = 0;
  for (const pl of PL.values()) entries += pl.cache.size;
  return { playlists: PL.size, entries: entries, cacheMB: Math.round(cacheBytes / 1048576), capMB: Math.round(CACHE_MAX_BYTES / 1048576) };
}

module.exports = { handle, stats, rewriteManifest, pickContentType };