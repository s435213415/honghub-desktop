/* 1.7.190d 直播清单源状态同步器
 *
 * 背景：manifest.json 里 sources.channels 的 status 是「上次写进去那一刻」的快照，
 * 之后再没人回写。于是一条早就 404 / 域名解析失败的源会永远挂着 slow，
 * 运维面板「源问题」也就永远显示那几条已经不存在的问题（实测：浙江/广西/新疆/Bread TV 四条）。
 *
 * 做法：
 *   1. 只挑 status !== 'ok' 的源做一次真实探测（2.5s 超时，拉 master 清单），量 TTFB；
 *   2. 慢源（通但 > 2500ms）→ slow，死源（404 / 连不上 / DNS 失败 / 超时）→ dead，并记 why；
 *   3. 同一频道若还有活源，死源直接移出（留 why 到 removed 备查）；全死则用 source-probe 的活源补，补不到就把频道标 dead、不再下发；
 *   4. 写盘前备份 manifest，version 自增，updatedAt 刷新。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const DIR = __dirname;
const MANIFEST = path.join(DIR, 'manifest.json');
const PROBE = path.join(DIR, 'data', 'source-probe.json');
const SLOW_MS = 2500;
const TIMEOUT_MS = 2500;

function probeUrl(url) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, ms: 0, why: 'URL 非法' }); }
    const mod = u.protocol === 'https:' ? https : http;
    const t0 = Date.now();
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    let req;
    try {
      req = mod.get(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 HongHub-Probe/1.0', Accept: '*/*' },
        timeout: TIMEOUT_MS, rejectUnauthorized: false
      }, (res) => {
        const ms = Date.now() - t0;
        if (res.statusCode >= 400) {
          res.resume();
          return finish({ ok: false, ms: ms, code: res.statusCode, why: 'HTTP ' + res.statusCode });
        }
        let n = 0;
        res.on('data', (b) => { n += b.length; if (n >= 2048) { res.destroy(); finish({ ok: true, ms: ms, size: n }); } });
        res.on('end', () => finish({ ok: true, ms: ms, size: n }));
        res.on('error', (e) => finish({ ok: false, ms: ms, why: '读取中断：' + (e.code || e.message) }));
      });
    } catch (e) {
      return finish({ ok: false, ms: Date.now() - t0, why: String(e && e.message || e) });
    }
    req.on('timeout', () => { req.destroy(); finish({ ok: false, ms: Date.now() - t0, why: '连接超时 ' + TIMEOUT_MS + 'ms' }); });
    req.on('error', (e) => {
      const c = String((e && e.code) || '');
      const why = /ENOTFOUND|EAI_AGAIN/.test(c) ? '域名解析失败（' + c + '）'
        : /ECONNREFUSED/.test(c) ? '连接被拒绝（端口没开）'
          : /ETIMEDOUT|ECONNRESET/.test(c) ? '连接超时（' + c + '）'
            : '请求失败：' + (c || (e && e.message) || '未知');
      finish({ ok: false, ms: Date.now() - t0, why: why });
    });
  });
}

function classify(r) {
  if (!r) return { status: 'slow', why: '未探测' };
  if (!r.ok) return { status: 'dead', why: r.why || '不可用' };
  if (r.ms > SLOW_MS) return { status: 'slow', why: '首字节 ' + r.ms + 'ms' };
  return { status: 'ok', ms: r.ms };
}

function readJson(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }

function probeIndex(probe) {
  const idx = new Map();   /* url -> {ok,ms,why} */
  const byName = new Map(); /* 频道名 -> [url] */
  if (!probe || typeof probe !== 'object') return { idx, byName };
  Object.keys(probe.urls || {}).forEach((u) => {
    const v = probe.urls[u] || {};
    idx.set(u, { ok: !!v.ok, ms: Number(v.ms) || 0, why: v.why || (v.ok ? '' : '探测失败') });
  });
  (probe.channels || []).forEach((c) => {
    if (!c || !c.name) return;
    const arr = byName.get(c.name) || [];
    if (c.bestUrl && (c.ok || 0) > 0) arr.push(c.bestUrl);
    byName.set(c.name, arr);
  });
  return { idx, byName };
}

async function probeAll(urls, concurrency) {
  const out = new Map();
  const list = urls.slice();
  const workers = Array.from({ length: Math.max(1, concurrency || 6) }, async () => {
    while (list.length) {
      const u = list.shift();
      out.set(u, await probeUrl(u));
    }
  });
  await Promise.all(workers);
  return out;
}

async function sync(opts) {
  const o = opts || {};
  const m = readJson(MANIFEST, null);
  if (!m || !m.sources || !Array.isArray(m.sources.channels)) return { ok: false, error: 'manifest 不可读或没有 sources.channels' };
  const probe = readJson(PROBE, null);
  const { byName } = probeIndex(probe);

  /* 1) 收集需要复测的源：非 ok 的全部 + 没有 status 的 */
  const todo = new Set();
  m.sources.channels.forEach((ch) => (ch.sources || []).forEach((s) => {
    if (!s.status || s.status !== 'ok') todo.add(s.url);
  }));
  const probed = await probeAll([...todo].filter(Boolean), 6);
  const log = { checked: probed.size, fixedOk: 0, stillSlow: 0, dead: 0, added: 0, channelsDropped: [], channelsFilled: [] };

  /* 2) 回写状态；死源移出（留 trace） */
  const removed = [];
  m.sources.channels.forEach((ch) => {
    const keep = [];
    (ch.sources || []).forEach((s) => {
      const r = probed.get(s.url);
      if (!r) { keep.push(s); return; }             // 本来就是 ok，不动
      const c = classify(r);
      if (c.status === 'ok') { s.status = 'ok'; s.ms = c.ms; delete s.why; log.fixedOk++; keep.push(s); return; }
      if (c.status === 'slow') { s.status = 'slow'; s.ms = r.ms; s.why = c.why; log.stillSlow++; keep.push(s); return; }
      log.dead++;
      removed.push({ channel: ch.name, url: s.url, why: c.why, at: new Date().toISOString() });
      /* 死源：同一频道还有活源就丢掉它，否则先留着占位，下面补源 */
    });
    ch.sources = keep;
  });

  /* 3) 给「0 活源」的频道补源（用 source-probe 的活源；没有再试一次现探） */
  for (const ch of m.sources.channels) {
    const alive = (ch.sources || []).filter((s) => s.status === 'ok' || s.status === 'slow');
    if (alive.length >= 1) continue;
    const cands = (byName.get(ch.name) || []).filter((u) => !(ch.sources || []).some((s) => s.url === u));
    let filled = false;
    for (const u of cands.slice(0, 3)) {
      const r = await probeUrl(u);
      const c = classify(r);
      if (c.status === 'ok' || c.status === 'slow') {
        ch.sources.push({ label: ch.name + ' · 补源', url: u, status: c.status, ms: r.ms, why: c.why || undefined, at: new Date().toISOString() });
        log.added++; filled = true;
        break;
      }
    }
    if (filled) log.channelsFilled.push(ch.name);
  }

  /* 4) 补完还是 0 源 → 标 dead，不再下发 */
  const dropped = [];
  m.sources.channels = m.sources.channels.filter((ch) => {
    const alive = (ch.sources || []).filter((s) => s.status === 'ok' || s.status === 'slow');
    if (alive.length) { delete ch.dead; ch.sourceCount = ch.sources.length; return true; }
    ch.dead = true;
    ch.deadWhy = '所有源均不可用且补源失败';
    dropped.push(ch.name);
    return false;
  });
  log.channelsDropped = dropped;

  if (!log.checked && !log.added && !dropped.length && !removed.length) {
    return { ok: true, changed: false, ...log };
  }
  if (o.dry) return { ok: true, dry: true, removed, ...log };

  /* 5) 落盘（先备份） */
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  try { fs.writeFileSync(path.join(DIR, 'manifest.before-source-sync-' + ts + '.json'), JSON.stringify(m, null, 2)); } catch (e) {}
  m.sources.v = (Number(m.sources.v) || 0) + 1;
  m.sources.updatedAt = new Date().toISOString();
  m.sources.channelCount = m.sources.channels.length;
  m.sources.removed = (m.sources.removed || []).concat(removed).slice(-200);
  fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 2) + '\n', 'utf8');
  return { ok: true, changed: true, ...log, removed };
}

module.exports = { sync, probeUrl, classify };
