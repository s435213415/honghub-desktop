'use strict';
/* 源健康度主动探测（给设备端「实测可用 X 路」提供事实）
   与 scripts/verify-sources.js 的分工：
   - verify-sources.js 测的是 source-pool 候选池（找新源用，离线跑）；
   - 本模块测的是**当前 manifest 里真正下发的频道线路**，由中枢定时跑，结果落
     server/data/source-probe.json，设备端 /api/sources/probe 直接消费。
   设计原则与体检脚本一致：只报事实，超时/403/非 m3u8 一律记不可播，绝不把「没测」写成「可用」。 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const DATA = path.join(__dirname, 'data');
const MANIFEST = path.join(__dirname, 'manifest.json');
const OUT = path.join(DATA, 'source-probe.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

const CONCURRENCY = 8;      // 并发探测数
const TIMEOUT_MS = 6000;    // 单条 socket 超时
const HARD_MS = 8500;       // 硬超时：防 TCP 挂死
const MAX_PER_CHANNEL = 3;  // 每频道最多测 3 条线路
const MAX_URLS = 260;
const MIN_INTERVAL_MS = 10 * 60 * 1000; // 10 分钟内不重复整套探测（force 除外）

function readJson(f, def) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } }
function writeJson(f, o) {
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1), 'utf8'); } catch (e) {}
}

function getHead(url, timeoutMs, redirect) {
  redirect = redirect || 0;
  return new Promise(function (resolve) {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, why: 'bad-url', ms: 0 }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve({ ok: false, why: 'bad-protocol', ms: 0 });
    const started = Date.now();
    const mod = u.protocol === 'https:' ? https : http;
    let done = false;
    const finish = function (r) { if (!done) { done = true; resolve(r); } };
    let req;
    try {
      req = mod.get(url, {
        timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: { 'User-Agent': UA, 'Accept': '*/*', 'Range': 'bytes=0-4095' }
      }, function (res) {
        const code = res.statusCode || 0;
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        if (code >= 300 && code < 400 && res.headers.location && redirect < 3) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          return getHead(next, timeoutMs, redirect + 1).then(finish);
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', function (d) { buf += d; if (buf.length > 8192) res.destroy(); });
        const judge = function () {
          const ms = Date.now() - started;
          if (code < 200 || code >= 300) return finish({ ok: false, why: 'HTTP ' + code, code: code, ms: ms });
          const isM3u8 = /mpegurl/i.test(ct) || /#EXTM3U/.test(buf.slice(0, 4096)) || /\.m3u8(\?|$)/i.test(url);
          if (isM3u8) {
            if (!/#EXTM3U/.test(buf.slice(0, 4096))) return finish({ ok: false, why: '非 m3u8', code: code, ms: ms });
            return finish({ ok: true, why: 'm3u8', code: code, ms: ms, slow: ms > 3500 });
          }
          if (buf.length > 0) return finish({ ok: true, why: '直链', code: code, ms: ms, slow: ms > 3500 });
          return finish({ ok: false, why: '空响应', code: code, ms: ms });
        };
        res.on('end', judge);
        res.on('error', judge);
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) {} finish({ ok: false, why: 'timeout', ms: Date.now() - started }); });
      req.on('error', function (e) { finish({ ok: false, why: String((e && e.code) || (e && e.message) || 'error').slice(0, 32), ms: Date.now() - started }); });
    } catch (e) {
      finish({ ok: false, why: 'bad-url', ms: Date.now() - started });
    }
  });
}

function probeHard(url) {
  return Promise.race([
    getHead(url, TIMEOUT_MS),
    new Promise(function (resolve) { setTimeout(function () { resolve({ ok: false, why: 'hard-timeout', ms: HARD_MS }); }, HARD_MS); })
  ]);
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let idx = 0;
  const workers = new Array(Math.min(limit, list.length || 1)).fill(0).map(async function () {
    while (idx < list.length) {
      const me = idx++;
      out[me] = await fn(list[me], me);
    }
  });
  await Promise.all(workers);
  return out;
}

function collectChannels() {
  /* 探测对象必须和"设备上真正显示的频道"一致：
     1) 基线 = app/kh-config.js 里的 LIVE_CHANNELS（设备包内就是它）；
     2) 清单 = manifest.sources.channels 里同 id 的线路覆盖基线（applySourceData 的做法）；
     3) 清单里多出来的 id 也一并测（设备会在下次热更新里出现）。 */
  const m = readJson(MANIFEST, null);
  const mv = (m && m.sources && Number(m.sources.v)) || 0;
  const base = [];
  try {
    const txt = fs.readFileSync(path.join(__dirname, '../app/kh-config.js'), 'utf8');
    const mm = txt.match(/var LIVE_CHANNELS = \[[\s\S]*?\r?\n\];/);
    if (mm) {
      const code = mm[0].replace(/epg:\s*EPG_[A-Z0-9_]+/g, 'epg:""');
      const fn = new Function(code + ';return LIVE_CHANNELS;');
      (fn() || []).forEach(function (c) {
        if (c && c.id) base.push({ id: c.id, name: c.name, sources: c.sources || [] });
      });
    }
  } catch (e) {}
  const over = {};
  const extra = [];
  const chs = (m && m.sources && Array.isArray(m.sources.channels)) ? m.sources.channels : [];
  chs.forEach(function (c) {
    if (!c || typeof c.id !== 'string' || !Array.isArray(c.sources) || !c.sources.length) return;
    const ss = c.sources.filter(function (s) { return s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url); });
    if (!ss.length) return;
    over[c.id] = { id: c.id, name: c.name, sources: ss };
  });
  const merged = [];
  const seenId = {};
  base.forEach(function (c) {
    seenId[c.id] = 1;
    merged.push(over[c.id] || c);
  });
  chs.forEach(function (c) {
    if (c && c.id && !seenId[c.id] && over[c.id]) { seenId[c.id] = 1; extra.push(over[c.id]); }
  });
  const all = merged.concat(extra);

  const list = [];
  const seen = new Set();
  const urlsAll = [];
  all.forEach(function (ch) {
    const srcs = (ch.sources || []).filter(function (s) { return s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url); }).slice(0, MAX_PER_CHANNEL);
    const rows = [];
    srcs.forEach(function (s) {
      const url = s.url;
      if (!seen.has(url)) { seen.add(url); rows.push(url); urlsAll.push(url); }
    });
    if (srcs.length) list.push({ id: ch.id, name: ch.name, urls: rows, total: srcs.length });
  });
  return { version: mv, channels: list, urls: urlsAll };
}

let running = null;
let last = readJson(OUT, null);
let lastAt = last && last.atMs ? Number(last.atMs) : 0;

async function verify(opts) {
  opts = opts || {};
  if (running) return running;
  if (!opts.force && last && (Date.now() - lastAt) < MIN_INTERVAL_MS) {
    return Object.assign({ cached: true }, last);
  }
  const job = (async function () {
    const t0 = Date.now();
    const c = collectChannels();
    const results = await mapLimit(c.urls, CONCURRENCY, async function (u) { return probeHard(u); });
    const byUrl = {};
    c.urls.forEach(function (u, i) {
      const r = results[i] || { ok: false, why: 'no-result', ms: 0 };
      byUrl[u] = { ok: !!r.ok, ms: r.ms || 0, why: r.why || '', code: r.code || 0, slow: !!r.slow };
    });
    let okCount = 0, msSum = 0;
    const channels = c.channels.map(function (ch) {
      let ok = 0, bestMs = 0, bestUrl = '';
      ch.urls.forEach(function (u) {
        const r = byUrl[u];
        if (r && r.ok) {
          ok++;
          if (!bestMs || r.ms < bestMs) { bestMs = r.ms; bestUrl = u; }
        }
      });
      if (ok) { okCount++; msSum += bestMs; }
      return { id: ch.id, name: ch.name, ok: ok, total: ch.total, bestMs: bestMs, bestUrl: bestUrl, status: ok ? 'ok' : 'dead' };
    });
    const urlsOk = c.urls.filter(function (u) { return byUrl[u] && byUrl[u].ok; }).length;
    const rep = {
      schema: 1,
      ok: true,
      ready: true,
      at: new Date().toISOString(),
      atMs: Date.now(),
      tookMs: Date.now() - t0,
      sourceVersion: c.version,
      totals: {
        channels: channels.length,
        channelsOk: okCount,
        urls: c.urls.length,
        urlsOk: urlsOk,
        avgBestMs: okCount ? Math.round(msSum / okCount) : 0
      },
      channels: channels,
      urls: byUrl
    };
    last = rep; lastAt = rep.atMs;
    writeJson(OUT, rep);
    try { console.log('[源探测] v' + c.version + ' · 频道 ' + okCount + '/' + channels.length + ' 可用 · 线路 ' + urlsOk + '/' + c.urls.length + ' · 用时 ' + (rep.tookMs / 1000).toFixed(1) + 's'); } catch (e) {}
    return rep;
  })();
  running = job;
  try { return await job; } finally { running = null; }
}

function snapshot() {
  if (!last) return { ok: true, ready: false, note: '尚未运行源探测（POST /api/sources/probe 触发）' };
  return Object.assign({ cached: true }, last);
}

module.exports = { verify: verify, snapshot: snapshot, _collect: collectChannels };
