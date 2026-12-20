'use strict';
/* 1.7.171（维护项 #62）：直播源「分片级」探活 + 源池自动补给。
 *
 * 为什么要有这个：原来 live.js 的深度探活只拉清单里**最后一个**分片，判据是"这条 URL 通不通"。
 * 实测有两类假活：
 *   1) 清单 200、分片全 403（防盗链/限 IP）——客户点进去黑屏十几秒才换源；
 *   2) 头部分片好、尾部分片 404（切片没跟上）——播到一半卡死。
 * 这里改成"清单 → 取头/中/尾三个分片各拉 2KB"，过半数可用才算活，并记下每条分片的 HTTP 状态码，
 * 拿来区分 403（受限）、404（缺片）、超时（慢源）。
 *
 * 补给：探活失败的频道，从 source-pool.json 里按台名匹配候选源，逐个分片级探活，
 * 通过的才写进 catalog（去重、每频道最多加 2 条），写前备份 catalog。
 */
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const CATALOG = path.join(DATA, 'catalog.json');
const POOL = path.join(DATA, 'source-pool.json');
const BACKUPS = path.join(DATA, 'catalog-backups');
const REPORT = path.join(DATA, 'live-probe.json');
const EXTRA = path.join(DATA, 'live-extra.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function readJson(f, def) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; }
}

function resolveUrl(u, base) {
  try { return new URL(u, base).toString(); } catch (e) { return ''; }
}

function segList(text, base) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach(function (raw) {
    const s = raw.trim();
    if (!s || s.charAt(0) === '#') return;
    const abs = resolveUrl(s, base);
    if (abs && out.indexOf(abs) < 0) out.push(abs);
  });
  return out;
}

/* master playlist（多码率）→ 第一个子清单地址；不是 master 返回空串 */
function pickVariant(text, base) {
  const ls = String(text || '').split(/\r?\n/).map(function (s) { return s.trim(); });
  for (let i = 0; i < ls.length; i++) {
    if (!/^#EXT-X-STREAM-INF/i.test(ls[i])) continue;
    for (let j = i + 1; j < ls.length; j++) {
      if (ls[j] && ls[j].charAt(0) !== '#') return resolveUrl(ls[j], base);
    }
  }
  return '';
}

async function getText(url, timeoutMs) {
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs || 5000)
    });
    let text = '';
    try { text = await r.text(); } catch (e) {}
    return { status: r.status, ct: String(r.headers.get('content-type') || '').toLowerCase(), text: text };
  } catch (e) {
    return { status: 0, ct: '', text: '', err: (e && e.name) || 'error' };
  }
}

/* 单个分片：只要前 2KB，判断"能不能真取到字节"而不是"HEAD 是否 200" */
async function probeSeg(url, timeoutMs) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, range: 'bytes=0-2047' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs || 5000)
    });
    let bytes = 0;
    try { const b = await r.arrayBuffer(); bytes = b.byteLength; } catch (e) {}
    return {
      status: r.status, ms: Date.now() - t0, bytes: bytes,
      ok: r.status >= 200 && r.status < 400 && bytes > 0
    };
  } catch (e) {
    return { status: 0, ms: Date.now() - t0, bytes: 0, ok: false, err: (e && e.name) || 'error' };
  }
}

/* 分片级探活：清单可达 → 展开 master → 取头/中/尾三个分片各拉 2KB → 过半可用才算活 */
async function probeDeep(url) {
  const t0 = Date.now();
  if (!/^https?:\/\//i.test(String(url || ''))) {
    return { ok: false, url: url, reason: '地址不是 http(s)' };
  }
  const head = await getText(url, 5000);
  if (!head.status) return { ok: false, url: url, reason: '清单拉取失败（' + (head.err || '网络错误') + '）', code: 0, ms: Date.now() - t0 };
  if (head.status >= 400) return { ok: false, url: url, reason: '清单 HTTP ' + head.status, code: head.status, ms: Date.now() - t0 };
  if (/video\/|octet-stream/.test(head.ct)) {
    return { ok: true, url: url, kind: 'direct', code: head.status, ms: Date.now() - t0 };
  }
  if (String(head.text || '').indexOf('#EXTM3U') < 0) {
    return { ok: false, url: url, reason: '不是 m3u8 清单（Content-Type ' + (head.ct || '未知') + '）', code: head.status, ms: Date.now() - t0 };
  }

  let base = url;
  let list = segList(head.text, base);
  const variant = pickVariant(head.text, base);
  if (variant) {
    const sub = await getText(variant, 5000);
    if (!sub.status || sub.status >= 400 || String(sub.text || '').indexOf('#EXTM3U') < 0) {
      return { ok: false, url: url, reason: '多码率子清单不可用（HTTP ' + (sub.status || '—') + '）', code: sub.status || 0, ms: Date.now() - t0 };
    }
    base = variant;
    list = segList(sub.text, base);
  }
  if (!list.length) {
    return { ok: false, url: url, reason: '清单里没有分片', code: head.status, ms: Date.now() - t0 };
  }

  /* 头 / 中 / 尾 各一片：只看第一个，尾部缺片的源会被误判为活 */
  const picks = [];
  [list[0], list[Math.floor(list.length / 2)], list[list.length - 1]].forEach(function (u) {
    if (u && picks.indexOf(u) < 0) picks.push(u);
  });
  const segs = [];
  for (const s of picks) segs.push(await probeSeg(s));
  const okN = segs.filter(function (x) { return x.ok; }).length;
  const good = okN >= Math.max(1, Math.ceil(picks.length / 2));
  const codes = segs.map(function (x) { return x.status || '超时'; }).join('/');
  return {
    ok: good,
    url: url,
    kind: 'hls',
    code: head.status,
    ms: Date.now() - t0,
    master: !!variant,
    segmentCount: list.length,
    segOk: okN,
    segChecked: segs.length,
    segCodes: codes,
    segs: segs.map(function (x) { return { status: x.status, ms: x.ms, bytes: x.bytes, ok: x.ok }; }),
    reason: good ? '' : ('分片 ' + okN + '/' + segs.length + ' 可用（状态 ' + codes + '）')
  };
}

function lineAlive(s) {
  const st = String((s && s.status) || '');
  return !st || st === 'ok';
}

/* 台名归一化：只留字母数字汉字，'CCTV-1 综合' 与 'CCTV1综合' 视为同一台。
   池里条目命名五花八门，纯靠 scoreWithAlias 会大量漏配。 */
function normName(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_·:：|/\\（）()【】\[\]，,。.]/g, '');
}

function sameChannel(a, b, scoreFn) {
  if (scoreFn && scoreFn(a, b) > 0) return true;
  const x = normName(a), y = normName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  /* 短名（MTV / CCTV1）必须完整包含，避免 "1" 这种碎片命中一切 */
  if (x.length >= 3 && y.length >= 3) return x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
  return false;
}

/* 候选源池：source-pool（爬来的站源）+ live-extra（1200 条公开频道表），去重合并 */
function candidatePool() {
  const out = [];
  const seen = {};
  function push(list) {
    (list || []).forEach(function (x) {
      const u = String((x && x.url) || '');
      if (!u || seen[u]) return;
      seen[u] = 1;
      out.push({ url: u, name: String((x && x.name) || '') });
    });
  }
  push(readJson(POOL, { items: [] }).items);
  push(readJson(EXTRA, { channels: [] }).channels);
  return out;
}

/* 探活失败（或无线路）的频道，从池里补候选源；逐个分片级验证，通过的才写入 */
async function refill(opts) {
  const o = opts || {};
  const maxChannels = Math.max(1, Math.min(60, Number(o.limit) || 8));
  const maxCandidates = Math.max(1, Math.min(20, Number(o.candidates) || 6));
  const perChannel = Math.max(1, Math.min(4, Number(o.perChannel) || 2));

  const c = readJson(CATALOG, null);
  if (!c || !Array.isArray(c.items)) return { ok: false, error: '读取 catalog.json 失败' };
  const pool = readJson(POOL, { items: [] });
  const poolItems = candidatePool();
  if (!poolItems.length) return { ok: false, error: '源池为空，先跑一次源池扫描' };

  let hunter = null;
  try { hunter = require('./source-hunter'); } catch (e) { hunter = null; }
  const score = (hunter && hunter.scoreWithAlias)
    ? function (a, b) { try { return hunter.scoreWithAlias(a, b) || 0; } catch (e) { return 0; } }
    : function () { return 0; };

  const channels = c.items.filter(function (it) { return it.type === 'channel'; });
  const dead = channels.filter(function (it) {
    const srcs = Array.isArray(it.sources) ? it.sources : [];
    if (!srcs.length) return true;
    return !srcs.some(lineAlive);
  }).slice(0, maxChannels);

  const t0 = Date.now();
  const detail = [];
  let addedTotal = 0;

  for (const ch of dead) {
    const srcs = Array.isArray(ch.sources) ? ch.sources : [];
    const have = srcs.map(function (s) { return String((s && s.url) || ''); });
    const cands = poolItems
      .filter(function (p) { return p && p.url && have.indexOf(String(p.url)) < 0; })
      .map(function (p) { return { url: String(p.url), name: String(p.name || ''), hit: sameChannel(ch.name, p.name, score) }; })
      .filter(function (p) { return p.hit; })
      .slice(0, maxCandidates);

    const okUrls = [];
    for (const cand of cands) {
      if (okUrls.length >= perChannel) break;
      const r = await probeDeep(cand.url);
      if (r.ok) okUrls.push({ url: cand.url, ms: r.ms || 0, segOk: r.segOk || 0 });
    }
    if (okUrls.length) {
      okUrls.forEach(function (u) {
        srcs.push({ label: '池补给', url: u.url, status: 'ok', ms: u.ms, segOk: u.segOk, from: 'pool', addedAt: new Date().toISOString() });
      });
      ch.sources = srcs;
      ch.sourceCount = srcs.length;
      addedTotal += okUrls.length;
    }
    detail.push({ id: ch.id, name: ch.name, tried: cands.length, added: okUrls.length });
  }

  if (addedTotal) {
    try {
      fs.mkdirSync(BACKUPS, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      fs.copyFileSync(CATALOG, path.join(BACKUPS, 'catalog-refill-' + stamp + '.json'));
      c.generatedAt = new Date().toISOString();
      fs.writeFileSync(CATALOG, JSON.stringify(c, null, 2), 'utf8');
    } catch (e) {
      return { ok: false, error: '写回 catalog 失败：' + ((e && e.message) || e) };
    }
  }

  const rep = {
    at: new Date().toISOString(),
    ms: Date.now() - t0,
    deadChannels: dead.length,
    addedSources: addedTotal,
    detail: detail
  };
  try { fs.writeFileSync(REPORT, JSON.stringify(rep, null, 2), 'utf8'); } catch (e) {}
  return Object.assign({ ok: true }, rep);
}

function lastReport() {
  return readJson(REPORT, null) || { ok: false, error: '还没跑过分片探活补给' };
}

module.exports = { probeDeep, refill, lastReport };