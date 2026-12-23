'use strict';
/* 鸿汇影 · 片库体检（1.7.164）
   干一件事：拿库里的真实条目逐条探活，把「死链 / 半死链」找出来。

   为什么需要它：采集入库时探活通过，不代表客户机网络下也能播（运营商、CORS、防盗链、
   播放页二次解析都会变）。外发客户版前必须在这台机器上跑一遍，确认死链率可控。

   用法：
     const h = require('./vod-health');
     await h.run({ limit: 0, concurrency: 20, remove: false })   // limit 0 = 全库
   产物：
     server/data/vod-health.json   { at, total, ok, dead, deadRate, items:{ id:{ok,ms,why,at} } }
   端点（server.js 已挂）：
     GET  /api/vod/health            读最近一次结果
     POST /api/vod/health/run        { limit, concurrency, remove }
*/
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const FILE = path.join(DATA, 'vod-health.json');
const REPORT = path.join(DATA, '片库体检报告.txt');
const HISTORY = path.join(DATA, 'vod-health-history.json');

let running = false;
let last = { at: null, total: 0, ok: 0, dead: 0, deadRate: 0, tookMs: 0, remove: false, error: null };

/* 1.7.190：体检台账。每跑一轮追加一条，面板看死链率趋势用（不再只有「最近一次」）。 */
function appendHistory(row) {
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(HISTORY, 'utf8')); } catch (e) { hist = []; }
  if (!Array.isArray(hist)) hist = [];
  hist.push(row);
  if (hist.length > 50) hist = hist.slice(hist.length - 50);
  try { fs.writeFileSync(HISTORY, JSON.stringify(hist) + '\n', 'utf8'); } catch (e) {}
}

/* 1.7.190 死链自动淘汰：单轮体检判死不算数（一次网络抖动就会误杀），
   连续 STRIKES_MAX 轮都探不通才下架；恢复可播就清零。 */
const STRIKE_FP = path.join(DATA, 'vod-health-strikes.json');
const DEADLIST_FP = path.join(DATA, 'vod-deadlist.json');
const STRIKES_MAX = Math.max(2, Number(process.env.KH_HEALTH_STRIKES) || 2);
let healthTimer = null;

function readStrikes() {
  try {
    const j = JSON.parse(fs.readFileSync(STRIKE_FP, 'utf8'));
    return (j && j.items && typeof j.items === 'object') ? j.items : {};
  } catch (e) { return {}; }
}
function writeStrikes(items) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(STRIKE_FP, JSON.stringify({ at: new Date().toISOString(), items: items || {} }) + '\n', 'utf8');
  } catch (e) {}
}
function appendDeadlist(rows) {
  let cur = [];
  try { const j = JSON.parse(fs.readFileSync(DEADLIST_FP, 'utf8')); cur = Array.isArray(j.items) ? j.items : []; } catch (e) { cur = []; }
  const seen = new Set(cur.map((x) => String(x && x.id)));
  rows.forEach((r) => { if (r && r.id && !seen.has(String(r.id))) { cur.push(r); seen.add(String(r.id)); } });
  if (cur.length > 5000) cur = cur.slice(cur.length - 5000);
  try { fs.writeFileSync(DEADLIST_FP, JSON.stringify({ at: new Date().toISOString(), count: cur.length, items: cur }) + '\n', 'utf8'); } catch (e) {}
}

function read() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function write(o) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(o) + '\n', 'utf8'); } catch (e) {}
}
function status() {
  const r = read();
  return {
    ok: true, running: running,
    at: r.at || null, total: r.total || 0, alive: r.ok || 0, dead: r.dead || 0,
    deadRate: r.deadRate || 0, tookMs: r.tookMs || 0, remove: !!r.remove,
    last: last
  };
}

async function run(opt) {
  const o = opt || {};
  if (running) return { ok: false, error: '体检正在跑，等这一轮结束' };
  running = true;
  const t0 = Date.now();
  try {
    const lib = require('./vod-library');
    const collector = require('./vod-collect');
    /* 1.7.195：noSrc 是「只登记片库、播放走跨站换源」的条目，它的地址是官方播放页、
       本来就不该直连探测。放进来必然判死，几轮后会把整批页面源条目下架。 */
    const items = (lib.readAll() || []).filter((x) => x && x.enabled !== false && (x.urls || []).length && x.noSrc !== true);
    const limit = Number(o.limit) > 0 ? Math.floor(Number(o.limit)) : items.length;
    const conc = Math.max(1, Math.min(40, Number(o.concurrency) || 20));
    const timeout = Math.max(2000, Math.min(15000, Number(o.timeout) || 6000));
    const mark = read().items || {};
    /* 1.7.190：按「上次体检时间」从早到晚排队，而不是永远抽前 400 条。
       6 小时一轮 × 400 条 = 全库 23k 要 14 天才能覆盖一遍，等于大部分条目从没被体检验过。 */
    const sample = items.map(function (x) {
      const p = mark[x.id];
      const t = p && p.at ? Date.parse(p.at) : 0;
      return { x: x, t: isFinite(t) ? t : 0 };
    }).sort(function (a, b) { return a.t - b.t; }).slice(0, limit).map(function (o2) { return o2.x; });
    const strikes = readStrikes();
    const toDisable = [];
    const deadList = [];
    const downgrades = [];
    let okN = 0, deadN = 0, cursor = 0;

    async function worker() {
      while (cursor < sample.length) {
        const it = sample[cursor++];
        let r;
        const s = Date.now();
        /* 1.7.197：网页源条目（webplay）的 urls 是播放页，直接探必然判死、三振就下架；
           这类条目改走现解析，解析出至少一路才算健康（与客户端起播走的是同一条路）。 */
        if (it && it.webplay === true && Array.isArray(it.urls) && it.urls[0]) {
          try {
            const wr = await require('./vod-webresolve').resolve(it.urls[0], {});
            r = wr.ok
              ? { ok: true, url: wr.urls[0], why: '网页源解析 ' + wr.urls.length + ' 路' }
              : { ok: false, why: String(wr.error || '网页源解析失败') };
          } catch (e) { r = { ok: false, why: '解析异常：' + String((e && e.message) || e) }; }
        } else {
          try { r = await collector.probeItem(it, timeout, { deep: true }); } catch (e) { r = { ok: false, why: String((e && e.message) || e) }; }
        }
        const ms = Date.now() - s;
        const good = !!(r && r.ok);
        mark[it.id] = { ok: good, ms: ms, why: good ? '' : String((r && r.why) || ''), at: new Date().toISOString() };
        if (good) {
          okN++;
          if (strikes[it.id]) delete strikes[it.id];
          /* 1.7.190：主线路探不通、备用线路能播 —— 不是死链，把可用线路提到首位并标降权。
             以前这种情况只在探活里「临时通过」，库里线路顺序不变，客户端仍先打那条死线路。 */
          if (r.degraded && Array.isArray(it.urls) && it.urls.length > 1 && it.urls[0] !== r.url) {
            downgrades.push({ id: it.id, title: it.title, urls: it.urls.slice(0, 3), from: String(it.urls[0] || ''), to: r.url });
          }
        } else {
          deadN++;
          strikes[it.id] = (Number(strikes[it.id]) || 0) + 1;
          if (strikes[it.id] >= STRIKES_MAX && toDisable.length < 3000) {
            toDisable.push({ id: it.id, title: it.title, cat: it.category || it.cat, strikes: strikes[it.id], why: String((r && r.why) || '') });
          }
          if (deadList.length < 300) deadList.push({ id: it.id, title: it.title, cat: it.category || it.cat, url: (it.urls || [])[0] || '', why: String((r && r.why) || '') });
        }
      }
    }
    const ws = [];
    for (let i = 0; i < Math.min(conc, sample.length); i++) ws.push(worker());
    await Promise.all(ws);

    /* 可选：把确认死链的条目直接从库里摘掉（默认不动，先看报告再决定） */
    let removed = 0;
    if (o.remove && deadList.length) {
      try { removed = lib.removeIds(deadList.map((d) => d.id)) || 0; }
      catch (e) { /* removeIds 不在就跳过，不因清理失败丢报告 */ }
    }
    /* 1.7.190：连续 STRIKES_MAX 轮探不通 → 下架（enabled=false + dead 标记），不出现在客户片库里；
       采集补位会在后续轮次把这部分缺口用别的站补回来。默认开启，传 autoDisable:false 可只体检不动库。 */
    writeStrikes(strikes);
    let disabled = 0, disabledIds = [];
    if (o.autoDisable !== false && toDisable.length) {
      try {
        const r = lib.setFlags(toDisable.map((d) => d.id), {
          enabled: false, dead: true, deadAt: new Date().toISOString(),
          deadWhy: '体检连续 ' + STRIKES_MAX + ' 轮不可播'
        });
        disabled = (r && r.changed) || 0;
        disabledIds = toDisable.map((d) => d.id);
        appendDeadlist(toDisable.map((d) => ({ id: d.id, title: d.title, cat: d.cat, strikes: d.strikes, why: d.why, at: new Date().toISOString() })));
      } catch (e) { /* 下架失败不影响体检结论 */ }
    }

    /* 1.7.190：降权落库（只改线路顺序，不删片、不动分集） */
    let degraded = 0;
    if (downgrades.length) {
      try {
        const lib2 = require('./vod-library');
        for (const d of downgrades.slice(0, 800)) {
          const r2 = lib2.patchItems([d.id], { urls: d.urls, degraded: true, degradedAt: new Date().toISOString(), degradedFrom: d.from, degradedTo: d.to });
          if (r2 && r2.changed) degraded++;
        }
      } catch (e) { /* 单条失败不影响体检结论 */ }
    }

    const tookMs = Date.now() - t0;
    const out = {
      at: new Date().toISOString(), total: sample.length, ok: okN, dead: deadN,
      deadRate: sample.length ? Math.round((deadN / sample.length) * 1000) / 10 : 0,
      tookMs: tookMs, remove: !!o.remove, removed: removed,
      disabled: disabled, degraded: degraded, strikesMax: STRIKES_MAX,
      values: toDisable.slice(0, 30).map(function (d) { return { id: d.id, title: d.title, why: d.why }; }),
      deadList: deadList, items: mark
    };
    write(out);
    try { require('./vod-journal').record('health', { total: out.total, dead: out.dead, deadRate: out.deadRate, disabled: disabled, degraded: degraded, tookMs: tookMs }); } catch (e) {}
    appendHistory({ at: out.at, total: out.total, ok: out.ok, dead: out.dead, deadRate: out.deadRate, tookMs: tookMs, disabled: disabled, degraded: degraded });
    try {
      const lines = ['鸿汇影 · 片库体检报告', '时间：' + new Date(out.at).toLocaleString('zh-CN', { hour12: false }),
        '抽检 ' + out.total + ' 部 · 可播 ' + out.ok + ' · 死链 ' + out.dead + ' · 死链率 ' + out.deadRate + '% · 耗时 ' + Math.round(tookMs / 1000) + 's',
        (disabled ? ('本轮自动下架（连续 ' + STRIKES_MAX + ' 轮不可播）：' + disabled + ' 部') : '（本轮没有新增可下架条目）'),
        o.remove ? ('已剔除死链条目：' + removed + ' 部') : '', ''];
      deadList.slice(0, 100).forEach((d, i) => lines.push((i + 1) + '. [' + (d.cat || '-') + '] ' + d.title + ' · ' + d.why + ' · ' + d.url));
      fs.writeFileSync(REPORT, lines.join('\n') + '\n', 'utf8');
    } catch (e) { /* 报告写不出不影响返回 */ }

    last = { at: out.at, total: out.total, ok: out.ok, dead: out.dead, deadRate: out.deadRate, tookMs: tookMs, remove: !!o.remove, disabled: disabled, error: null };
    return { ok: true, total: out.total, alive: okN, dead: deadN, deadRate: out.deadRate, disabled: disabled, disabledIds: disabledIds.slice(0, 50), removed: removed, tookMs: tookMs, deadList: deadList.slice(0, 30) };
  } catch (e) {
    last = { at: new Date().toISOString(), total: 0, ok: 0, dead: 0, deadRate: 0, tookMs: Date.now() - t0, remove: false, error: String((e && e.message) || e) };
    return { ok: false, error: last.error };
  } finally {
    running = false;
  }
}

function isBad(id) {
  const m = read().items || {};
  const x = m[id];
  return !!(x && x.ok === false);
}

/* 1.7.190：体检从「手动跑一次」变成常驻巡检。默认每 6 小时抽 400 部，
   连续 2 轮探不通的自动下架（见 run 里的 autoDisable），片库因此会自己变干净。
   设 KH_HEALTH_MS=0 关闭定时。 */
function start() {
  try {
    const ms = Number(process.env.KH_HEALTH_MS);
    if (ms === 0) return { ok: true, disabled: true };
    const every = ms > 0 ? ms : 6 * 60 * 60 * 1000;
    if (healthTimer) return { ok: true, intervalMs: every, already: true };
    const limit = Math.max(50, Number(process.env.KH_HEALTH_LIMIT) || 400);
    const first = setTimeout(function () { run({ limit: limit }).catch(function () {}); }, 3 * 60 * 1000);
    if (first.unref) first.unref();
    healthTimer = setInterval(function () { run({ limit: limit }).catch(function () {}); }, every);
    if (healthTimer.unref) healthTimer.unref();
    return { ok: true, intervalMs: every, limit: limit };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

module.exports = { run, status, read, isBad, start, FILE, REPORT, STRIKE_FP, DEADLIST_FP };