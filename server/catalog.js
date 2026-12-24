/**
 * HongHub · 资源目录与自动跟进引擎（catalog / probe / play / issues）
 * --------------------------------------------------------------
 * 目标：客户端「看得见所有频道与平台」，播不了自动回传，开发者端自动跟进到解决。
 *
 * 全自动闭环（默认开启，无需人工）：
 *   探测全量资源 → 生成统一目录（带版本号，客户端可增量热更新）
 *   → 吃客户端播放埋点 → 失败率超阈值自动建单
 *   → 频道类自动换可用源并回写清单 → 复探测验证 → 自动关单
 *   → 平台类不可修复则自动标记限流展示并继续跟踪
 *   → 每 7 天自动出覆盖度周报
 *
 * 零依赖；所有落盘在 server/data/。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const SERVER_DIR = __dirname;
const DATA_DIR = path.join(SERVER_DIR, 'data');
const MANIFEST_FILE = path.join(SERVER_DIR, 'manifest.json');
const CATALOG_FILE = path.join(DATA_DIR, 'catalog.json');
const PLAY_FILE = path.join(DATA_DIR, 'play.jsonl');
const ISSUE_FILE = path.join(DATA_DIR, 'issues.json');
const ISSUE_LOG = path.join(DATA_DIR, 'issues-log.jsonl');
const WEEKLY_FILE = path.join(DATA_DIR, 'weekly.json');
const LAST_CYCLE = path.join(DATA_DIR, 'catalog-cycle.json');
const KEEP_PLAY = 20000;
const SNAP_PREFIX = 'catalog-snapshot-';
const SNAP_KEEP = Math.max(1, Number(process.env.KH_SNAPSHOT_KEEP || 30));

let devops = null;
try { devops = require('./devops'); } catch (e) { devops = null; }

try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* 只读环境 */ }

function now() { return Date.now(); }
function iso(t) { return new Date(t || now()).toISOString(); }
function clip(s, n) { return String(s == null ? '' : s).slice(0, n); }
function readJson(file, def) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; } }
function writeJson(file, obj) {
  try { fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n'); return true; } catch (e) { return false; }
}
function append(file, obj) {
  try { fs.appendFileSync(file, JSON.stringify(obj) + '\n'); return true; } catch (e) { return false; }
}
function tail(file, n) {
  try {
    const all = fs.readFileSync(file, 'utf8').trim().split('\n');
    return all.slice(-n).filter(Boolean).map(function (l) { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}
function auditOk(a) { try { if (devops) devops.audit('catalog.' + a); } catch (e) {} }
function metric(type, fields) { try { if (devops) devops.metric(type, fields); } catch (e) {} }

/* 内容快照按 hash 去重累积，无上限会越攒越多；只保留最近 SNAP_KEEP 份，超出删最旧。
   仅作用于 catalog-snapshot-*.json，不碰当前 catalog.json、catalog-cycle.json 与 backups 目录；
   被删的旧版本在 diff 时由「无该版本快照」兜底提示。 */
function pruneSnapshots() {
  let files = [];
  try {
    files = fs.readdirSync(DATA_DIR)
      .filter(function (n) { return n.indexOf(SNAP_PREFIX) === 0 && n.endsWith('.json'); })
      .map(function (n) { const p = path.join(DATA_DIR, n); let mt = 0; try { mt = fs.statSync(p).mtimeMs; } catch (e) {} return { name: n, path: p, mt: mt }; });
  } catch (e) { return { ok: false, removed: 0, error: String(e && e.message || e) }; }
  files.sort(function (a, b) { return a.mt - b.mt; });
  const excess = files.slice(0, Math.max(0, files.length - SNAP_KEEP));
  let removed = 0;
  excess.forEach(function (f) { try { fs.unlinkSync(f.path); removed++; } catch (e) {} });
  return { ok: true, kept: files.length - removed, removed: removed, keep: SNAP_KEEP };
}

/* ---------------- 目录构建 ---------------- */
function readManifest() { return readJson(MANIFEST_FILE, { sources: { channels: [], sites: [] }, release: {} }); }
function siteId(name) { return 'site:' + crypto.createHash('sha1').update(String(name)).digest('hex').slice(0, 8); }

function normalize(manifest) {
  const chs = (manifest.sources && manifest.sources.channels) || [];
  const sites = (manifest.sources && manifest.sources.sites) || [];
  const items = [];
  chs.forEach(function (ch) {
    items.push({
      id: 'ch:' + (ch.id || ch.name),
      type: 'channel',
      name: ch.name,
      group: ch.group || '其他',
      region: 'cn',
      sourceCount: (ch.sources || []).length,
      sources: (ch.sources || []).map(function (s, i) { return { label: s.label || ('源' + (i + 1)), url: s.url, status: s.status || 'unknown' }; })
    });
  });
  sites.forEach(function (s) {
    const reg = s.region || (s.mode === 'oversea' ? 'oversea' : 'cn');
    items.push({
      id: siteId(s.name),
      type: 'platform',
      name: s.name,
      group: s.cat || '其他平台',
      region: reg,
      url: s.url,
      mode: s.mode || 'pc',
      entryOnly: s.entryOnly !== false,   // 官方入口默认只跳转播放，不抓流
      official: s.official !== false,
      note: s.note || ''
    });
  });
  return items;
}
function catalogVersion(items) { return 'c' + crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0, 10); }

/* ---------------- 可达性探测 ---------------- */
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* 单次请求，读完首块就断（只为判断可达与内容类型） */
function probeOnce(url, ms, headers) {
  return new Promise(function (resolve) {
    let done = false, started = now();
    const finish = function (r) { if (done) return; done = true; resolve(r); };
    let req;
    try {
      const mod = String(url).indexOf('https:') === 0 ? https : http;
      req = mod.get(url, { timeout: ms, headers: headers }, function (res) {
        const code = res.statusCode || 0;
        let head = '';
        res.setEncoding('latin1');
        res.on('data', function (c) {
          if (head.length < 64) head += c;
          if (head.length >= 16) { try { res.destroy(); } catch (e) { } finish({ code: code, ms: now() - started, err: null, head: head }); }
        });
        res.on('end', function () { finish({ code: code, ms: now() - started, err: null, head: head }); });
        res.on('error', function () { finish({ code: code, ms: now() - started, err: null, head: head }); });
        /* 服务器一直吐数据但不结束：给 1.2 秒兜底，拿到 head 就走 */
        setTimeout(function () { if (!done) { try { res.destroy(); } catch (e) { } finish({ code: code, ms: now() - started, err: null, head: head }); } }, Math.min(1200, ms));
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) { } finish({ code: 0, ms: now() - started, err: 'timeout' }); });
      req.on('error', function (e) { finish({ code: 0, ms: now() - started, err: clip(e && e.code || e && e.message || 'error', 40) }); });
    } catch (e) {
      finish({ code: 0, ms: now() - started, err: clip(e && e.message || 'bad-url', 40) });
    }
  });
}

/* 流媒体探测：两段式。
   1.7.147：原来一律带 Range: bytes=0-0 + 自定义 UA（HongHub-Probe/1.0），
   IPTV / m3u8 服务器普遍不认——要么对 Range 回 416/405，要么直接掐非常规 UA 的连接，
   结果把活的源判成死的。改成先用浏览器 UA、不带 Range 请求；只有 403/405/416
   这类"可能是 Range 惹的"才补一次带 Range 的重试。 */
async function probeStream(url, ms) {
  const base = { 'User-Agent': BROWSER_UA, 'Accept': '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' };
  let r = await probeOnce(url, ms, base);
  if (!r.err && r.code && [403, 405, 416, 400].indexOf(r.code) >= 0) {
    const r2 = await probeOnce(url, ms, Object.assign({}, base, { Range: 'bytes=0-0' }));
    if (!r2.err && r2.code && r2.code < 400) { r2.via = 'range'; return r2; }
    r.via = 'no-range';
  }
  r.via = r.via || 'plain';
  return r;
}

function probe(url, timeout, opts) {
  const html = !!(opts && opts.html);
  const ms = timeout || 4000;
  if (!html) return probeStream(url, ms);
  return new Promise(function (resolve) {
    let done = false, started = now();
    const finish = function (r) { if (done) return; done = true; resolve(r); };
    let req;
    try {
      const mod = String(url).indexOf('https:') === 0 ? https : http;
      // 网页入口用浏览器 UA、不要 Range（Range 会被不少站点判成 416/403，误报成"坏源"）
      const headers = { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,*/*' };
      req = mod.get(url, { timeout: ms, headers: headers }, function (res) {
        const code = res.statusCode || 0;
        res.destroy();
        finish({ code: code, ms: now() - started, err: null });
      });
      req.on('timeout', function () { req.destroy(); finish({ code: 0, ms: now() - started, err: 'timeout' }); });
      req.on('error', function (e) { finish({ code: 0, ms: now() - started, err: clip(e && e.code || e && e.message || 'error', 40) }); });
    } catch (e) {
      finish({ code: 0, ms: now() - started, err: clip(e && e.message || 'bad-url', 40) });
    }
  });
}
function statusOf(r) {
  if (r.err === 'timeout') return 'slow';
  if (!r.code) return 'dead';
  if (r.code >= 200 && r.code < 400) return 'ok';
  if (r.code === 403 || r.code === 451 || r.code === 401) return 'blocked';
  if (r.code >= 500 || r.code === 404 || r.code === 410) return 'dead';
  return 'degraded';
}
async function mapLimit(list, limit, fn) {
  const out = [];
  let i = 0;
  const workers = new Array(Math.min(limit, list.length || 1)).fill(0).map(async function () {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/* ---------------- 1.7.158：首片实测 ----------------
   清单 200 只说明 m3u8 文件能拿到，不代表能播：很多源"清单秒回、首个分片拉不动"，
   设备上表现为 hls.js 报 E-UNKNOWN / 反复换台（实测 10 秒只下到 1 片）。
   这里对可达的线路再走一步：拉清单 → 取第一个分片 → Range 拉 64 KB，
   把"首片首字节耗时 / 是否真拿到数据"记成 fragMs / fragOk，供选源打分用。
   只报事实：拿不到就记 false，不猜。 */
function fetchTextOnce(url, ms, maxBytes) {
  return new Promise(function (resolve) {
    let done = false, started = now();
    const finish = function (r) { if (done) return; done = true; resolve(r); };
    let req;
    try {
      const mod = String(url).indexOf('https:') === 0 ? https : http;
      req = mod.get(url, {
        timeout: ms,
        rejectUnauthorized: false,
        headers: { 'User-Agent': BROWSER_UA, 'Accept': '*/*', 'Accept-Encoding': 'identity' }
      }, function (res) {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, url).toString(); } catch (e) { return finish({ code: code, err: 'bad-redirect', text: '', ms: now() - started }); }
          return fetchTextOnce(next, ms, maxBytes).then(finish);
        }
        let buf = '', n = 0;
        res.setEncoding('utf8');
        res.on('data', function (c) {
          n += c.length;
          if (n > (maxBytes || 262144)) { try { res.destroy(); } catch (e) {} finish({ code: code, err: null, text: buf, ms: now() - started }); return; }
          buf += c;
        });
        res.on('end', function () { finish({ code: code, err: null, text: buf, ms: now() - started }); });
        res.on('error', function () { finish({ code: code, err: null, text: buf, ms: now() - started }); });
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) {} finish({ code: 0, err: 'timeout', text: '', ms: now() - started }); });
      req.on('error', function (e) { finish({ code: 0, err: clip((e && e.code) || (e && e.message) || 'error', 32), text: '', ms: now() - started }); });
    } catch (e) {
      finish({ code: 0, err: 'bad-url', text: '', ms: now() - started });
    }
  });
}

function m3u8FirstVariant(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^#EXT-X-STREAM-INF/i.test(lines[i].trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j].trim();
        if (t && t[0] !== '#') { try { return new URL(t, baseUrl).toString(); } catch (e) { return ''; } }
      }
    }
  }
  return '';
}

function m3u8FirstSegment(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t && t[0] !== '#') { try { return new URL(t, baseUrl).toString(); } catch (e) { return ''; } }
  }
  return '';
}

/* 首个分片的"起播耗时"：请求 → 首块数据到本地 */
function fragFirstByte(url, ms) {
  return new Promise(function (resolve) {
    let done = false, started = now(), ttfb = 0;
    const finish = function (r) { if (done) return; done = true; resolve(r); };
    let req;
    try {
      const mod = String(url).indexOf('https:') === 0 ? https : http;
      req = mod.get(url, {
        timeout: ms,
        rejectUnauthorized: false,
        headers: { 'User-Agent': BROWSER_UA, 'Accept': '*/*', 'Range': 'bytes=0-65535' }
      }, function (res) {
        const code = res.statusCode || 0;
        let got = 0;
        res.on('data', function (c) {
          if (!ttfb) ttfb = now() - started;
          got += c.length;
          if (got >= 4096) { try { res.destroy(); } catch (e) {} finish({ ok: true, ms: ttfb, bytes: got, code: code }); }
        });
        res.on('end', function () { finish({ ok: got > 0 && code > 0 && code < 400, ms: ttfb || (now() - started), bytes: got, code: code }); });
        res.on('error', function () { finish({ ok: got > 0, ms: ttfb || (now() - started), bytes: got, code: code }); });
        /* 挂住不动：1.2 s 内首字节都不到就当首片失败，别把慢源拖成整轮超时 */
        setTimeout(function () { if (!done) { try { res.destroy(); } catch (e) {} finish({ ok: false, ms: ttfb || (now() - started), bytes: got, code: code, why: 'stall' }); } }, Math.min(1200, ms));
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) {} finish({ ok: false, ms: now() - started, bytes: 0, why: 'timeout' }); });
      req.on('error', function (e) { finish({ ok: false, ms: now() - started, bytes: 0, why: clip((e && e.code) || (e && e.message) || 'error', 24) }); });
    } catch (e) {
      finish({ ok: false, ms: now() - started, bytes: 0, why: 'bad-url' });
    }
  });
}

async function probeFirstFrag(url, ms) {
  const t = Number(ms) || 3800;
  const r1 = await fetchTextOnce(url, t, 262144);
  const txt = String(r1.text || '');
  if (!/#EXTM3U/.test(txt.slice(0, 4096))) return { ok: false, why: r1.err || 'no-m3u8', ms: r1.ms || 0 };
  let listUrl = url, body = txt, listMs = r1.ms || 0;
  const variant = m3u8FirstVariant(body, url);
  if (variant) {
    const r2 = await fetchTextOnce(variant, t, 262144);
    if (!/#EXTM3U/.test(String(r2.text || '').slice(0, 4096))) return { ok: false, why: r2.err || 'variant-fail', ms: (r1.ms || 0) + (r2.ms || 0) };
    listUrl = variant; body = r2.text; listMs += (r2.ms || 0);
  }
  const seg = m3u8FirstSegment(body, listUrl);
  if (!seg) return { ok: false, why: 'no-segment', ms: listMs };
  const f = await fragFirstByte(seg, t);
  return {
    ok: !!f.ok,
    ms: f.ms || 0,
    bytes: f.bytes || 0,
    why: f.ok ? 'frag-ok' : (f.why || ('frag-' + (f.code || 'fail'))),
    listMs: listMs,
    fragUrl: seg
  };
}

/* 只测"已判可达"的线路，每频道最多 2 条、总量封顶，避免把一轮巡检拖长 */
async function probeFrags(items, timeout) {
  const picked = [];
  /* 本次实测前先清掉上一轮的痕迹：状态已变（死源复活/活源变慢）的路线不能留着旧结论 */
  items.forEach(function (it) {
    if (it.type !== 'channel') return;
    (it.sources || []).forEach(function (s) { delete s.fragOk; delete s.fragMs; delete s.fragBytes; delete s.fragWhy; delete s.fragCheckedAt; });
  });
  items.forEach(function (it) {
    if (it.type !== 'channel') return;
    (it.sources || []).forEach(function (s) {
      if (s.status === 'ok' && picked.length < 80 && typeof s.url === 'string') picked.push(s);
    });
  });
  const res = await mapLimit(picked.slice(0, 80), 8, function (s) { return probeFirstFrag(s.url, timeout); });
  let ok = 0, fail = 0;
  picked.slice(0, 80).forEach(function (s, i) {
    const r = res[i] || { ok: false, why: 'no-result', ms: 0 };
    s.fragOk = !!r.ok;
    s.fragMs = r.ms || 0;
    s.fragBytes = r.bytes || 0;
    s.fragWhy = r.why || '';
    s.fragCheckedAt = iso();
    if (r.ok) ok++; else fail++;
  });
  return { checked: ok + fail, fragOk: ok, fragFail: fail };
}

async function probeAll(items, timeout) {
  const jobs = [];
  items.forEach(function (it) {
    if (it.type === 'channel') {
      (it.sources || []).forEach(function (s, i) { jobs.push({ it: it, s: s, i: i }); });
    } else if (it.url) {
      jobs.push({ it: it, s: { url: it.url, label: '主页' }, i: 0 });
    }
  });
  const res = await mapLimit(jobs, 10, async function (j) {
    const r = await probe(j.s.url, timeout, { html: j.it.type !== 'channel' });
    return { j: j, r: r };
  });
  items.forEach(function (it) { if (it.type === 'channel') { it.sources.forEach(function (s) { s.status = 'never'; s.ms = 0; }); } });
  res.forEach(function (x) {
    const it = x.j.it;
    if (it.type === 'channel') {
      const s = it.sources[x.j.i];
      s.status = statusOf(x.r);
      s.ms = x.r.ms;
      s.code = x.r.code;
      s.error = x.r.err;
      s.checkedAt = iso();
    } else {
      let st = statusOf(x.r);
      // 平台是「官方入口」而非直播流：403/404/DNS 不通只说明本机网络或站点防抓，
      // 浏览器里点开仍可能正常，因此单列为 limited（受限入口），不算坏源。
      if (st === 'dead' || st === 'blocked' || st === 'degraded') st = 'limited';
      it.status = st;
      it.ms = x.r.ms;
      it.code = x.r.code;
      it.error = x.r.err;
      it.checkedAt = iso();
    }
  });
  items.forEach(function (it) {
    if (it.type === 'channel') {
      const ss = it.sources || [];
      const best = ss.find(function (s) { return s.status === 'ok'; }) || ss.find(function (s) { return s.status === 'slow'; }) || ss[0];
      it.status = best ? best.status : 'dead';
      it.ms = best ? best.ms || 0 : 0;
      it.checkedAt = iso();
      it.preferred = ss.indexOf(best);
    }
  });
  items.forEach(function (it) { if (it.type === 'platform') it.sourceCount = 1; });
  return items;
}

/* ---------------- 播放埋点 ---------------- */
const ERROR_CODES = ['timeout', '404', '403', 'decode', 'dns', 'no-player', 'region', 'other'];
/* 1.7.158b 闭环：原来 fail 只落 play.jsonl，建单要等 /api/catalog/run 凑够
   「24h ≥5 样本且失败率 ≥30%」，点播条目又不在 catalog 探测名单里，结果是
   「中枢会自动建单换源」这句话半真 —— 收到、但没单。现在补两侧：
   · fail 同一部片 24h 内累计 3 次 → 立即建单（不必等探测跑批）；
   · firstFrame 成功 → 关掉该片未结的单（正向信号原来完全没有）。
   计数只在内存里（进程重启归零），够用且不写脏数据。 */
const PLAY_FAIL_OPEN_N = 3;
const PLAY_FAIL_WINDOW_MS = 24 * 3600 * 1000;
const _playFail = {};

function catalogTitleOf(id) {
  try {
    if (id.indexOf('movie:') !== 0) return id;
    const key = id.slice(6);
    const p = path.join(DATA_DIR, 'vod.jsonl');
    if (!fs.existsSync(p)) return id;
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].indexOf(key) < 0) continue;
      try { const o = JSON.parse(lines[i]); if (o.id === key) return o.title || key; } catch (e) {}
    }
  } catch (e) {}
  return id;
}

function ingestPlay(raw) {
  const id = clip(raw && raw.catalogId, 64);
  if (!id) return { ok: false, error: '缺少 catalogId' };
  const action = clip(raw.action, 16) || 'open';
  if (!['open', 'start', 'firstFrame', 'fail', 'exit'].includes(action)) return { ok: false, error: 'action 非法' };
  const rec = {
    at: now(), catalogId: id, type: clip(raw.type, 16) || (id.indexOf('ch:') === 0 ? 'channel' : 'platform'),
    action: action, errorCode: action === 'fail' ? (ERROR_CODES.includes(raw.errorCode) ? raw.errorCode : 'other') : null,
    latencyMs: Math.max(0, Math.min(600000, Number(raw.latencyMs) || 0)),
    region: clip(raw.region, 24) || 'cn', device: clip(raw.deviceId, 40), app: clip(raw.appVersion, 24)
  };
  append(PLAY_FILE, rec);

  let issue = null;
  if (action === 'fail') {
    const t = Date.now();
    let s = _playFail[id];
    if (!s || t - s.first > PLAY_FAIL_WINDOW_MS) { s = _playFail[id] = { n: 0, first: t }; }
    s.n += 1; s.last = t;
    if (s.n >= PLAY_FAIL_OPEN_N) {
      try {
        const d = loadIssues();
        const errs = {}; errs[rec.errorCode || 'other'] = s.n;
        issue = openIssue(d, {
          id: id, type: rec.type, name: catalogTitleOf(id), group: '播放失败'
        }, '客户端连播 ' + s.n + ' 次失败（' + (rec.errorCode || 'other') + '）', {
          samples: s.n, failureRate: 100, errors: errs
        });
        saveIssues(d);
        s.n = 0; s.first = t;   /* 建单后清零，避免继续每次失败重复叠加 */
      } catch (e) {}
    }
  } else if (action === 'firstFrame') {
    try {
      const d = loadIssues();
      const is = (d.list || []).find(function (i) { return i.catalogId === id && i.status !== 'resolved'; });
      if (is) { resolveIssue(d, is, 'play-firstframe-ok'); saveIssues(d); }
      if (_playFail[id]) _playFail[id].n = 0;
    } catch (e) {}
  }
  const out = { ok: true, recorded: true, id: id };
  if (issue) { out.issueOpened = issue.id; out.issueReason = issue.reason; }
  return out;
}
function aggregatePlay(days) {
  const since = now() - (Number(days) || 1) * 86400000;
  const recs = tail(PLAY_FILE, KEEP_PLAY).filter(function (r) { return r.at >= since; });
  const map = {};
  recs.forEach(function (r) {
    const m = map[r.catalogId] || (map[r.catalogId] = { catalogId: r.catalogId, type: r.type, samples: 0, opens: 0, starts: 0, fails: 0, errors: {}, regions: {}, latency: [], last: 0 });
    m.samples += 1;
    if (r.action === 'open') m.opens += 1;
    if (r.action === 'start' || r.action === 'firstFrame') m.starts += 1;
    if (r.action === 'fail') { m.fails += 1; m.errors[r.errorCode || 'other'] = (m.errors[r.errorCode || 'other'] || 0) + 1; }
    m.regions[r.region || 'cn'] = (m.regions[r.region || 'cn'] || 0) + 1;
    if (r.latencyMs) m.latency.push(r.latencyMs);
    m.last = Math.max(m.last, r.at);
  });
  Object.keys(map).forEach(function (k) {
    const m = map[k];
    m.failRate = m.samples ? Math.round((m.fails / m.samples) * 1000) / 10 : 0;
    m.avgLatency = m.latency.length ? Math.round(m.latency.reduce(function (a, b) { return a + b; }, 0) / m.latency.length) : 0;
    delete m.latency;
  });
  const tops = Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return b.fails - a.fails; }).slice(0, 10);
  return { days: Number(days) || 1, total: recs.length, items: Object.keys(map).length, byId: map, topFailing: tops };
}

/* ---------------- 问题单（全自动状态机） ---------------- */
function loadIssues() { const d = readJson(ISSUE_FILE, { list: [] }); return Array.isArray(d.list) ? d : { list: [] }; }
function saveIssues(d) { writeJson(ISSUE_FILE, d); }
function findIssue(d, catalogId) { return (d.list || []).find(function (i) { return i.catalogId === catalogId && i.status !== 'resolved'; }); }

function openIssue(d, item, reason, extra) {
  let is = findIssue(d, item.id);
  if (is) {
    is.lastAt = now(); is.reason = reason;
    is.samples += extra && extra.samples || 0;
    is.failureRate = extra && extra.failureRate != null ? extra.failureRate : is.failureRate;
    is.errors = Object.assign(is.errors || {}, extra && extra.errors || {});
    is.regions = Object.assign(is.regions || {}, extra && extra.regions || {});
    return is;
  }
  is = {
    id: 'iss-' + crypto.createHash('sha1').update(item.id + ':' + now()).digest('hex').slice(0, 10),
    catalogId: item.id, type: item.type, name: item.name, group: item.group,
    status: 'open', auto: true, reason: reason,
    samples: extra && extra.samples || 0, failureRate: extra && extra.failureRate != null ? extra.failureRate : null,
    errors: (extra && extra.errors) || {}, regions: (extra && extra.regions) || {},
    firstAt: now(), lastAt: now(), attempts: 0, fixes: []
  };
  d.list.unshift(is);
  append(ISSUE_LOG, { at: now(), act: 'open', id: is.id, catalogId: is.catalogId, reason: reason });
  metric('issue', { act: 'open', type: item.type, id: is.catalogId });
  return is;
}
function resolveIssue(d, is, how) {
  is.status = 'resolved'; is.resolvedAt = now(); is.lastAt = now(); is.resolvedBy = how || 'auto-probe-ok';
  append(ISSUE_LOG, { at: now(), act: 'resolve', id: is.id, catalogId: is.catalogId, how: is.resolvedBy });
  metric('issue', { act: 'resolve', type: is.type, id: is.catalogId });
}

/* ---------------- 自动修复：频道换源 ---------------- */
/* 1.7.147：原逻辑只在「已有源」里挑一个可用的提到首位；国内 CCTV 这类
   整台源全灭时它无能为力（返回"暂无可用源"）。现在补一条路：
   全灭时从 domestic-feed 候选池取实测能出 #EXTM3U 的新源写进清单。 */
async function fixChannelSource(item) {
  const m = readManifest();
  const chs = (m.sources && m.sources.channels) || [];
  const hit = chs.find(function (c) { return ('ch:' + (c.id || c.name)) === item.id; });
  if (!hit) return { ok: false, action: 'none', detail: '清单中未找到该频道' };
  const okIdx = (item.sources || []).findIndex(function (s) { return s.status === 'ok'; });
  if (okIdx < 0) {
    /* 全灭 → 从候选池补源（候选来自 domestic-feed，已按 #EXTM3U 实测过一轮） */
    let feed = null;
    try { feed = require('./domestic-feed'); } catch (e) { feed = null; }
    if (!feed) return { ok: false, action: 'none', detail: '暂无可用源（候选池不可用）' };
    const cands = feed.pick(hit.name, (hit.sources || []).map(function (s) { return s.url; }));
    if (!cands.length) {
      return { ok: false, action: 'none', detail: '暂无可用源（候选池里也没有该频道）' };
    }
    let picked = null, tried = 0;
    for (const c of cands) {
      tried++;
      let r = null;
      try { r = await feed.probePlayable(c.url); } catch (e) { r = { ok: false }; }
      if (r && r.ok) { picked = c; break; }
    }
    if (!picked) {
      return { ok: false, action: 'none', detail: '暂无可用源（候选 ' + tried + ' 条实探均不通）' };
    }
    const fresh = {
      label: '直播主源', url: picked.url, status: 'ok',
      addedBy: 'domestic-feed', addedAt: iso()
    };
    const old = (hit.sources || [])
      .filter(function (s) { return s.status !== 'dead' && s.url !== picked.url; })
      .map(function (s) { return Object.assign({}, s, { label: s.label || '备用源' }); });
    hit.sources = [fresh].concat(old).slice(0, 5);
    hit.sourceCount = hit.sources.length;
    try { fs.copyFileSync(MANIFEST_FILE, path.join(DATA_DIR, 'manifest.before-auto-fix.json')); } catch (e) {}
    const src2 = m.sources;
    src2.v = (Number(src2.v) || 0) + 1;
    src2.updatedAt = iso();
    m.sources = src2;
    writeJson(MANIFEST_FILE, m);
    return { ok: true, action: 'add-source', detail: '从候选池补入新源（' + picked.src + '），清单版本升到 ' + src2.v, url: picked.url };
  }
  if (okIdx === 0) return { ok: false, action: 'none', detail: '首选源已可用，无需切换' };
  const list = (hit.sources || []).slice();
  const pick = list.splice(okIdx, 1)[0];
  pick.label = pick.label || '直播主源';
  const reordered = [pick].concat(list);
  reordered.forEach(function (s, i) {
    s.label = i === 0 ? '直播主源' : ('备用源 ' + (i + 1));
    if (i > 0) s.status = 'dead';
  });
  hit.sources = reordered;
  hit.sourceCount = reordered.length;
  try { fs.copyFileSync(MANIFEST_FILE, path.join(DATA_DIR, 'manifest.before-auto-fix.json')); } catch (e) {}
  const src = m.sources;
  src.v = (Number(src.v) || 0) + 1;
  src.updatedAt = iso();
  m.sources = src;
  writeJson(MANIFEST_FILE, m);
  return { ok: true, action: 'switch-source', detail: '已把可用源提到首位（' + (pick.label || '可用源') + '），清单版本升到 ' + src.v, from: list.length + 1 + '源' };
}
async function verifyChannel(item, ms) {
  const m = readManifest();
  const chs = (m.sources && m.sources.channels) || [];
  const hit = chs.find(function (c) { return ('ch:' + (c.id || c.name)) === item.id; });
  if (!hit || !(hit.sources || [])[0]) return false;
  const r = await probe(hit.sources[0].url, ms || 4000);
  return statusOf(r) === 'ok';
}

/* ---------------- 一轮自动巡检 ---------------- */
/* 1.7.210+ 单飞：看板「立即跑一轮采集」和 15 分钟定时轮次会撞车，两轮并发探测会让源站压力翻倍、
   问题单互相覆盖（19:26 那批误判死源就是这么叠出来的）。只放行一轮，撞车的调用等同一轮结果，不排队不叠加。 */
let __cycleInFlight = null;
async function runCycle(opts) {
  if (__cycleInFlight) {
    auditOk('cycle-skip in-flight');
    const st = await __cycleInFlight;
    return Object.assign({}, st, { skipped: true, reason: '上一轮还在跑，已复用这轮结果' });
  }
  const p = runCycleInner(opts);
  __cycleInFlight = p;
  try { return await p; } finally { __cycleInFlight = null; }
}
async function runCycleInner(opts) {
  opts = opts || {};  const timeout = Number(opts.timeout) || 4000;
  const doProbe = opts.probe !== false;
  const started = now();
  // 0) 全网抓源：先把"坏频道"的替源抓回来写进清单，再做本轮探测
  let huntResult = null;
  if (opts.hunt !== false) {
    try {
      huntResult = await require('./source-hunter').hunt({ max: Number(opts.huntMax) || 8, probeMs: timeout + 1000 });
      if (huntResult && huntResult.added && huntResult.added.length) {
        auditOk('hunt +' + huntResult.added.length + ' source(s)');
        metric('hunt', { added: huntResult.added.length, pool: huntResult.pool.total });
      }
    } catch (e) {
      huntResult = { error: clip(e && e.message, 80) };
      auditOk('hunt-error ' + clip(e && e.message, 60));
    }
  }
  const manifest = readManifest();
  const items = normalize(manifest);
  if (doProbe) await probeAll(items, timeout);
  /* 1.7.158：手动巡检（/api/... 触发或带 frag）才补首片实测；自动 15 分钟一轮不跑，省源站带宽 */
  let fragResult = null;
  if (doProbe && opts.frag === true) {
    try { fragResult = await probeFrags(items, Number(opts.fragTimeout) || 3800); }
    catch (e) { fragResult = { error: clip((e && e.message) || 'frag-error', 80) }; }
  }
  const version = catalogVersion(items);
  const totals = { items: items.length, channels: 0, platforms: 0, ok: 0, slow: 0, dead: 0, blocked: 0, degraded: 0, limited: 0 };
  const groups = {};
  items.forEach(function (it) {
    totals[it.type === 'channel' ? 'channels' : 'platforms'] += 1;
    const st = it.status || 'dead';
    totals[st === 'unknown' ? 'dead' : st] = (totals[st === 'unknown' ? 'dead' : st] || 0) + 1;
    groups[it.group] = (groups[it.group] || 0) + 1;
  });
  const play = aggregatePlay(1);
  const d = loadIssues();

  /* 1.7.210：单轮探测失败不再直接开单。中枢刚重启 / 宽带抖动的窗口里，一轮探活会把整排
     卫视频道同时判 dead，看板上就像「全网关单」，14 分钟后复检又全绿（2026-12-24 19:26 → 19:40 实例）。
     现在先对失败频道做一次独立复测（并发 6、2.5s、隔开抓源压力），复测通过就按 ok 处理且不开单；
     复测也失败才建单，真死频道只是晚几十秒被发现。 */
  const deadNow = items.filter(function (it) { return it.status === 'dead' || it.status === 'blocked'; });
  if (doProbe && deadNow.length) {
    try {
      const rs = await mapLimit(deadNow, 6, async function (it) {
        try { return await verifyChannel(it, 2500); } catch (e) { return false; }
      });
      let healed = 0;
      deadNow.forEach(function (it, i) {
        if (!rs[i]) return;
        it.status = 'ok';
        it.statusNote = '复测通过（上一轮瞬时失败）';
        totals.dead = Math.max(0, totals.dead - 1);
        totals.ok += 1;
        healed += 1;
      });
      if (healed) auditOk('probe-recheck healed ' + healed + '/' + deadNow.length);
    } catch (e) {
      auditOk('recheck-error ' + clip(e && e.message, 60));
    }
  }

  // 1) 自动建单：探测失败或近 24h 失败率 ≥ 30% 且样本 ≥ 5
  items.forEach(function (it) {
    const p = play.byId[it.id];
    const badProbe = it.status === 'dead' || it.status === 'blocked';
    const badPlay = p && p.samples >= 5 && p.failRate >= 30;
    if (badProbe || badPlay) {
      openIssue(d, it, badProbe ? ('探测' + it.status) : ('播放失败率 ' + p.failRate + '%'), p ? { samples: p.samples, failureRate: p.failRate, errors: p.errors, regions: p.regions } : {});
    } else if (d.list.some(function (i) { return i.catalogId === it.id && i.status !== 'resolved'; }) && it.status === 'ok') {
      const is = d.list.find(function (i) { return i.catalogId === it.id && i.status !== 'resolved'; });
      resolveIssue(d, is, 'probe-ok');
    }
  });

  // 2) 自动修复：仅对频道类，换源后立即复探测验证
  const fixActions = [];
  if (opts.fix !== false) {
    for (const is of d.list.filter(function (i) { return i.status === 'open' && i.type === 'channel'; })) {
      const it = items.find(function (x) { return x.id === is.catalogId; });
      if (!it || it.status === 'ok') continue;
      is.attempts += 1;
      const fx = await fixChannelSource(it);
      is.fixes.push({ at: now(), action: fx.action, detail: fx.detail, ok: !!fx.ok });
      if (fx.ok) {
        const okVerify = await verifyChannel(it);
        is.fixes[is.fixes.length - 1].verified = okVerify;
        if (okVerify) { resolveIssue(d, is, 'auto-switch-source'); }
        fixActions.push({ id: is.id, catalogId: is.catalogId, action: fx.action, verified: okVerify });
      } else {
        is.status = is.attempts >= 3 ? 'tracking' : 'open';
        is.lastAt = now();
      }
    }
    for (const is of d.list.filter(function (i) { return i.status === 'open' && i.type === 'platform'; })) {
      is.attempts += 1;
      is.lastAt = now();
      is.status = is.attempts >= 3 ? 'tracking' : 'open';
      if (is.attempts >= 3) is.note = '平台侧限制（地区/防盗链），已自动降级展示并持续跟踪；不涉及绕过';
    }
  }

  const summary = {
    at: now(), startedAt: started, tookMs: now() - started, version: version,
    totals: totals, groups: groups,
    play: { total: play.total, items: play.items, topFailing: play.topFailing.map(function (x) { return { catalogId: x.catalogId, fails: x.fails, failRate: x.failRate }; }) },
    issues: {
      open: d.list.filter(function (i) { return i.status === 'open'; }).length,
      tracking: d.list.filter(function (i) { return i.status === 'tracking'; }).length,
      resolved: d.list.filter(function (i) { return i.status === 'resolved'; }).length,
      autoFixedThisRun: fixActions.filter(function (f) { return f.verified; }).length
    },
    fixes: fixActions, auto: true, manual: 0,
    frag: fragResult,
    hunt: huntResult ? {
      added: (huntResult.added || []).length,
      checked: huntResult.checkedChannels || 0,
      pool: huntResult.pool ? huntResult.pool.total : 0,
      cached: huntResult.pool ? !!huntResult.pool.cached : null,
      error: huntResult.error || null
    } : null
  };
  const catalog = {
    schema: 2, version: version, generatedAt: iso(), sourceManifestVersion: manifest.sources ? manifest.sources.v : null,
    totals: totals, groups: Object.keys(groups).map(function (k) { return { name: k, count: groups[k] }; }),
    items: items.map(function (it) { return Object.assign({}, it, { failRate: (play.byId[it.id] || {}).failRate || 0, samples: (play.byId[it.id] || {}).samples || 0 }); })
  };
  writeJson(CATALOG_FILE, catalog);
  writeJson(path.join(DATA_DIR, 'catalog-snapshot-' + String(version).slice(0, 24) + '.json'), catalog);
  pruneSnapshots();
  saveIssues(d);
  writeJson(LAST_CYCLE, summary);
  metric('catalog', { items: totals.items, ok: totals.ok, dead: totals.dead, open: summary.issues.open, fixed: summary.issues.autoFixedThisRun });
  auditOk('cycle ' + version + ' · ok=' + totals.ok + '/' + totals.items + ' · fixed=' + summary.issues.autoFixedThisRun);
  weekly(false);
  return summary;
}

/* ---------------- 周报 ---------------- */
function weekly(force) {
  const old = readJson(WEEKLY_FILE, null);
  if (!force && old && now() - (old.at || 0) < 7 * 86400000) return old;
  const items = (readJson(CATALOG_FILE, { items: [] }).items || []);
  const d = loadIssues();
  const play = aggregatePlay(7);
  const byGroup = {};
  items.forEach(function (it) {
    const g = byGroup[it.group] || (byGroup[it.group] = { total: 0, ok: 0 });
    g.total += 1; if (it.status === 'ok') g.ok += 1;
  });
  const rep = {
    at: now(), windowDays: 7,
    coverage: {
      items: items.length,
      channels: items.filter(function (i) { return i.type === 'channel'; }).length,
      platforms: items.filter(function (i) { return i.type === 'platform'; }).length,
      available: items.filter(function (i) { return i.status === 'ok'; }).length,
      unavailable: items.filter(function (i) { return i.status !== 'ok'; }).length
    },
    byGroup: Object.keys(byGroup).map(function (k) { return { group: k, total: byGroup[k].total, ok: byGroup[k].ok }; }),
    deadTop: items.filter(function (i) { return i.status === 'dead' || i.status === 'blocked'; })
      .slice(0, 20).map(function (i) { return { name: i.name, type: i.type, status: i.status }; }),
    play: { total: play.total, items: play.items, top: play.topFailing.slice(0, 10) },
    issues: { open: d.list.filter(function (i) { return i.status === 'open'; }).length, tracking: d.list.filter(function (i) { return i.status === 'tracking'; }).length, resolved: d.list.filter(function (i) { return i.status === 'resolved'; }).length },
    auto: true
  };
  writeJson(WEEKLY_FILE, rep);
  try {
    const md = ['# 鸿汇影资源覆盖周报', '', '生成：' + iso(rep.at), '',
      '- 资源总数：' + rep.coverage.items + '（频道 ' + rep.coverage.channels + ' / 平台 ' + rep.coverage.platforms + '）',
      '- 可用：' + rep.coverage.available + ' · 不可用：' + rep.coverage.unavailable, '',
      '## 分组覆盖'].concat(rep.byGroup.map(function (g) { return '- ' + g.group + '：' + g.ok + '/' + g.total; }))
      .concat(['', '## 失效 Top 20'].concat(rep.deadTop.map(function (x) { return '- ' + x.name + '（' + x.type + '，' + x.status + '）'; })))
      .concat(['', '## 播放失败 Top', ''].concat(rep.play.top.map(function (x) { return '- ' + x.catalogId + '：失败 ' + x.fails + ' 次，失败率 ' + x.failRate + '%'; })))
      .join('\n') + '\n';
    fs.writeFileSync(path.join(DATA_DIR, 'weekly.md'), md);
  } catch (e) {}
  return rep;
}

/* ---------------- 第三方站点接入（自定义网址 / 批量导入 / 移除） ---------------- */
function normUrl(u) {
  const s = String(u || '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(s)) return null;
  try { const x = new URL(s); return x.toString(); } catch (e) { return null; }
}
function addSites(list) {
  const m = readManifest();
  m.sources = m.sources || {};
  m.sources.sites = m.sources.sites || [];
  const have = new Set(m.sources.sites.map(function (s) { return String(s.url || '').replace(/\/+$/, '').toLowerCase(); }));
  const names = new Set(m.sources.sites.map(function (s) { return String(s.name || '').toLowerCase(); }));
  const added = [], skipped = [];
  (Array.isArray(list) ? list : [list]).forEach(function (raw) {
    const item = typeof raw === 'string' ? { url: raw } : (raw || {});
    const url = normUrl(item.url);
    if (!url) { skipped.push({ url: item.url || '', reason: '只接受 http/https 网址' }); return; }
    const key = url.replace(/\/+$/, '').toLowerCase();
    if (have.has(key)) { skipped.push({ url: url, reason: '已存在' }); return; }
    let name = clip(item.name, 40);
    if (!name) { try { name = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { name = '第三方站点'; } }
    if (names.has(name.toLowerCase())) name = name + ' · ' + new URL(url).hostname;
    const rec = {
      name: name, url: url, color: clip(item.color, 12) || '#3B456B',
      cat: clip(item.cat, 24) || '第三方站点',
      region: clip(item.region, 16) || 'cn',
      mode: clip(item.mode, 10) || 'pc',
      entryOnly: item.entryOnly !== false,
      official: item.official !== false,
      note: clip(item.note, 80) || '第三方站点：仅跳转官方页面，不做抓流与绕过',
      addedBy: 'api', addedAt: iso()
    };
    m.sources.sites.push(rec);
    have.add(key); names.add(String(name).toLowerCase());
    added.push({ id: siteId(name), name: name, url: url, cat: rec.cat });
  });
  if (added.length) {
    try { fs.copyFileSync(MANIFEST_FILE, path.join(DATA_DIR, 'manifest.before-site-add.json')); } catch (e) {}
    m.sources.v = (Number(m.sources.v) || 0) + 1;
    m.sources.updatedAt = iso();
    m.sources.siteCount = m.sources.sites.length;
    writeJson(MANIFEST_FILE, m);
    auditOk('site.add ' + added.length + ' → v' + m.sources.v);
    metric('site', { act: 'add', n: added.length });
  }
  return { ok: true, added: added.length, skipped: skipped.length, items: added, skipDetail: skipped, manifestVersion: m.sources.v, totalSites: m.sources.sites.length };
}
function removeSite(key) {
  const m = readManifest();
  const sites = (m.sources && m.sources.sites) || [];
  const k = String(key || '').trim();
  const idx = sites.findIndex(function (s) { return siteId(s.name) === k || String(s.name) === k || String(s.url) === k; });
  if (idx < 0) return { ok: false, error: '未找到该站点' };
  const gone = sites.splice(idx, 1)[0];
  try { fs.copyFileSync(MANIFEST_FILE, path.join(DATA_DIR, 'manifest.before-site-remove.json')); } catch (e) {}
  m.sources.v = (Number(m.sources.v) || 0) + 1;
  m.sources.updatedAt = iso();
  m.sources.siteCount = sites.length;
  writeJson(MANIFEST_FILE, m);
  auditOk('site.remove ' + gone.name);
  metric('site', { act: 'remove', n: 1 });
  return { ok: true, removed: gone.name, totalSites: sites.length, manifestVersion: m.sources.v };
}
function updateSite(key, patch) {
  const m = readManifest();
  const sites = (m.sources && m.sources.sites) || [];
  const k = String(key || '').trim();
  const idx = sites.findIndex(function (s) { return siteId(s.name) === k || String(s.name) === k || String(s.url) === k; });
  if (idx < 0) return { ok: false, error: '未找到该站点' };
  const s = sites[idx];
  const before = JSON.parse(JSON.stringify(s));
  const p = (patch && typeof patch === 'object') ? patch : {};
  const u = p.url ? normUrl(p.url) : '';
  if (p.url && !u) return { ok: false, error: 'url 只接受 http/https' };
  if (p.name) s.name = clip(p.name, 24);
  if (u) s.url = u;
  if (p.cat) s.cat = clip(p.cat, 20);
  if (p.tag) s.tag = clip(p.tag, 2);
  if (p.prov) s.prov = clip(p.prov, 8);
  if (p.color && /^#[0-9a-fA-F]{6}$/.test(String(p.color))) s.color = String(p.color);
  if (p.mobile) { const mu = normUrl(p.mobile); if (mu) s.mobile = mu; }
  if (p.mode && ['wap', 'native', 'oversea'].indexOf(String(p.mode)) >= 0) s.mode = String(p.mode);
  try { fs.copyFileSync(MANIFEST_FILE, path.join(DATA_DIR, 'manifest.before-site-update.json')); } catch (e) {}
  m.sources.v = (Number(m.sources.v) || 0) + 1;
  m.sources.updatedAt = iso();
  m.sources.siteCount = sites.length;
  writeJson(MANIFEST_FILE, m);
  auditOk('site.update ' + s.name);
  metric('site', { act: 'update', n: 1 });
  return { ok: true, site: s, before: before, totalSites: sites.length, manifestVersion: m.sources.v };
}

function listSites() {
  const m = readManifest();
  const sites = (m.sources && m.sources.sites) || [];
  return {
    ok: true, total: sites.length, manifestVersion: m.sources && m.sources.v,
    sites: sites.map(function (s) {
      return { id: siteId(s.name), name: s.name, url: s.url, cat: s.cat, prov: s.prov || '', tag: s.tag || '', color: s.color || '', region: s.region || (s.mode === 'oversea' ? 'oversea' : 'cn'), mode: s.mode, entryOnly: s.entryOnly !== false, addedBy: s.addedBy || 'builtin' };
    })
  };
}

/* ---------------- 运行时自动调度 ---------------- */
let timer = null;
let lastRun = null;
function startAuto(intervalMs) {
  const ms = Math.max(60000, Number(intervalMs) || 15 * 60000);
  if (timer) return timer;
  const tick = function () { runCycle().catch(function (e) { auditOk('cycle-error ' + clip(e && e.message, 60)); }); };
  setTimeout(tick, 2000);
  timer = setInterval(tick, ms);
  if (timer.unref) timer.unref();
  return { intervalMs: ms };
}

module.exports = {
  normalize, probe, probeAll, runCycle, startAuto, ingestPlay, aggregatePlay,
  probeFirstFrag, probeFrags,
  addSites, removeSite, updateSite, listSites,
  catalog: function () { return readJson(CATALOG_FILE, { schema: 2, items: [], totals: {}, version: null }); },
  diff: function (since) {
    const cur = readJson(CATALOG_FILE, { items: [] });
    if (!since) return { version: cur.version, since: null, added: [], removed: [], changed: [] };
    const old = readJson(path.join(DATA_DIR, 'catalog-snapshot-' + String(since).slice(0, 24) + '.json'), null);
    if (!old) return { version: cur.version, since: since, added: [], removed: [], changed: [], note: '无该版本快照，请全量拉取' };
    const o = {}; (old.items || []).forEach(function (i) { o[i.id] = i; });
    const n = {}; (cur.items || []).forEach(function (i) { n[i.id] = i; });
    return {
      version: cur.version, since: since,
      added: Object.keys(n).filter(function (k) { return !o[k]; }),
      removed: Object.keys(o).filter(function (k) { return !n[k]; }),
      changed: Object.keys(n).filter(function (k) { return o[k] && (o[k].status !== n[k].status); }).map(function (k) { return { id: k, status: n[k].status, prev: o[k].status }; })
    };
  },
  snapshot: function (ver) {
    const cur = readJson(CATALOG_FILE, null);
    if (cur && ver) writeJson(path.join(DATA_DIR, 'catalog-snapshot-' + String(ver).slice(0, 24) + '.json'), cur);
    pruneSnapshots();
    return true;
  },
  playStats: aggregatePlay,
  issues: function () {
    const d = loadIssues();
    return {
      ok: true,
      summary: {
        open: d.list.filter(function (i) { return i.status === 'open'; }).length,
        tracking: d.list.filter(function (i) { return i.status === 'tracking'; }).length,
        resolved: d.list.filter(function (i) { return i.status === 'resolved'; }).length,
        total: d.list.length, auto: d.list.filter(function (i) { return i.auto; }).length
      },
      list: d.list.slice(0, 200)
    };
  },
  issueAction: function (id, action) {
    const d = loadIssues();
    const is = (d.list || []).find(function (i) { return i.id === id; });
    if (!is) return { ok: false, error: '未找到该问题单' };
    if (action === 'resolve') { resolveIssue(d, is, 'manual-override'); }
    else if (action === 'reprobe') { is.lastAt = now(); is.note = '已排入下一轮自动探测'; }
    saveIssues(d);
    return { ok: true, id: id, status: is.status };
  },
  weekly: weekly,
  lastCycle: function () { return readJson(LAST_CYCLE, null); },
  overview: function () {
    const c = readJson(CATALOG_FILE, null);
    const d = loadIssues();
    const lc = readJson(LAST_CYCLE, null);
    return {
      catalogVersion: c && c.version || null,
      generatedAt: c && c.generatedAt || null,
      totals: c && c.totals || { items: 0, channels: 0, platforms: 0, ok: 0, dead: 0 },
      issues: {
        open: d.list.filter(function (i) { return i.status === 'open'; }).length,
        tracking: d.list.filter(function (i) { return i.status === 'tracking'; }).length,
        resolved: d.list.filter(function (i) { return i.status === 'resolved'; }).length
      },
      lastCycle: lc
    };
  },
  ERROR_CODES: ERROR_CODES
};
