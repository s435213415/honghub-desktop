'use strict';
/* 鸿汇影 · 片库观测聚合（1.7.190）
   ------------------------------------------------------------
   以前看片库状态要拼四个接口：/api/vod/refresh、/api/vod/collect/status、/api/vod/health、
   siteScore 的 CLI。这里做成一屏：库规模、死链率趋势、探活 P95、每站成功/死链、熔断站、
   分集待补量、任务队列、种子与线上库的一致性。
   全部只读，不触发任何采集/体检动作。

   端点：GET /api/vod/ops */
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const HISTORY = path.join(DATA, 'vod-health-history.json');
const SEED = path.join(__dirname, 'seed', 'vod.jsonl');

let cache = { at: 0, lib: null, fill: null };

function rowsOf(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch (e) { return 0; }
}

function libStats() {
  if (Date.now() - cache.at < 30000 && cache.lib) return cache.lib;
  const lib = require('./vod-library');
  let all = [];
  try { all = lib.readAll() || []; } catch (e) { all = []; }
  const out = { total: all.length, enabled: 0, disabled: 0, dead: 0, byCat: {} };
  all.forEach((x) => {
    if (!x) return;
    if (x.enabled === false) out.disabled++; else out.enabled++;
    if (x.dead) out.dead++;
    const c = x.category || x.cat || '其它';
    out.byCat[c] = (out.byCat[c] || 0) + 1;
  });
  cache.lib = out; cache.at = Date.now();
  return out;
}

/* 分集待补：口径与 fillMissingEps 一致（1.7.194 起含「剧集/短剧/动画但完全没分集」的） */
function fillStats() {
  if (Date.now() - cache.at < 60000 && cache.fill) return cache.fill;
  const lib = require('./vod-library');
  const col = require('./vod-collect');
  const af = require('./auto-follow');
  let all = [];
  try { all = lib.readAll() || []; } catch (e) {}
  let apis = {};
  try { apis = af.siteApis() || {}; } catch (e) {}
  let candidates = 0; let checked = 0; let capped = 0; let noEps = 0;
  for (const x of all) {
    if (!x || x.enabled === false) continue;
    checked++;
    const src = af.parseNote(x.note);
    if (!src || !apis[src.site]) continue;
    const have = Array.isArray(x.eps) ? x.eps.length : 1;
    if ((!Array.isArray(x.eps) || !x.eps.length) && /剧集|短剧|动画|动漫|番/.test(String(x.category || ''))) noEps++;
    const di = col.declaredInfo({ subtitle: x.subtitle, remark: x.subtitle, eps: x.eps });
    const dec = di.unit === '期' ? 0 : di.n;
    const thin = (!Array.isArray(x.eps) || !x.eps.length) && (di.n >= 2 || /剧集|短剧|动画|动漫|番/.test(String(x.category || '')));
    if (!(dec > have || thin)) continue;
    /* 与 fillMissingEps 同口径：站点把 play_url 截在 300 集的不算可补 */
    if (dec >= 250 && have < dec * 0.9) { capped++; continue; }
    candidates++;
  }
  cache.fill = { candidates: candidates, scanned: checked, capped: capped, noEpsDrama: noEps };
  return cache.fill;
}

function p95(arr) {
  const a = arr.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return 0;
  return a[Math.min(a.length - 1, Math.floor(a.length * 0.95))];
}

function healthStats() {
  const h = require('./vod-health');
  const snap = h.read ? h.read() : {};
  const items = (snap && snap.items) || {};
  const ms = Object.keys(items).map((k) => Number(items[k] && items[k].ms)).filter((n) => Number.isFinite(n) && n > 0);
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(HISTORY, 'utf8')); } catch (e) { hist = []; }
  return {
    at: snap.at || null, total: snap.total || 0, alive: snap.ok || 0, dead: snap.dead || 0,
    deadRate: snap.deadRate || 0, disabled: snap.disabled || 0,
    probeMs: { avg: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : 0, p95: p95(ms), samples: ms.length },
    trend: (Array.isArray(hist) ? hist : []).slice(-20)
  };
}

function sites() {
  try {
    const s = require('./vod-collect').siteScore.snapshot();
    return (s.sites || []).map((x) => ({ name: x.name, status: x.status, score: x.score, runs: x.runs, okRuns: x.okRuns, failStreak: x.failStreak || 0, retryAt: x.retryAt || null, why: x.lastWhy || '', coolMin: x.coolMin || 0 }))
      .sort((a, b) => (b.score || 0) - (a.score || 0));
  } catch (e) { return []; }
}

/* 1.7.190c 站点口径统一：以前「清单 32 个」和「健康表 45 个（含历史已删站）」两个数对不上，
   面板上看着像丢站。这里把三份数据合成一份：清单站点（inCatalog）+ 状态 + 熔断态。 */
function siteCatalog() {
  let catalog = [];
  try { catalog = (require('./vod-collect').loadSources().sites || []).map((s) => ({ name: s.name || s.api, api: s.api })); } catch (e) {}
  let score = {};
  try { (require('./vod-collect').siteScore.snapshot().sites || []).forEach((x) => { score[x.name] = x; }); } catch (e) {}
  let cir = {};
  try { require('./vod-circuit').list().forEach((x) => { cir[x.site] = x; }); } catch (e) {}
  const names = catalog.map((c) => c.name);
  const rows = catalog.map((c) => {
    const s = score[c.name] || {};
    const ci = cir[c.name] || null;
    return {
      name: c.name, api: c.api, inCatalog: true,
      status: s.status || 'unknown', score: s.score || 0, runs: s.runs || 0, failStreak: s.failStreak || 0,
      retryAt: s.retryAt || null, why: s.why || '', coolMin: s.coolMin || 0,
      circuit: ci ? ci.state : 'closed'
    };
  });
  const historyOnly = Object.keys(score).filter((n) => names.indexOf(n) < 0)
    .map((n) => ({ name: n, inCatalog: false, status: score[n].status, score: score[n].score, failStreak: score[n].failStreak || 0 }));
  return {
    catalog: catalog.length, known: Object.keys(score).length,
    on: rows.filter((r) => r.status !== 'off').length, off: rows.filter((r) => r.status === 'off').length,
    rows: rows, historyOnly: historyOnly,
    note: 'catalog=采集清单里的站；historyOnly=曾经采过但不在这份清单里的站（历史记录，不参与采集）'
  };
}

/* 1.7.190c 补分集退避表：以前只在文件里，面板看不到也不知道卡在哪。这里给前 20 条 + 总数。 */
function retryStats() {
  let rt = {};
  try { rt = JSON.parse(fs.readFileSync(path.join(DATA, 'vod-fill-retry.json'), 'utf8')).items || {}; } catch (e) { rt = {}; }
  const keys = Object.keys(rt);
  if (!keys.length) return { total: 0, due: 0, items: [] };
  let title = {};
  try { (require('./vod-library').readAll() || []).forEach((x) => { if (x && x.id) title[String(x.id)] = x.title; }); } catch (e) {}
  const now = Date.now();
  const items = keys.map((k) => ({
    id: k, title: title[k] || '(已不在库)', fails: Number(rt[k].fails) || 0,
    why: String(rt[k].why || ''), nextAt: Number(rt[k].nextAt) || 0,
    due: (Number(rt[k].nextAt) || 0) <= now
  })).sort((a, b) => (b.fails - a.fails) || (a.nextAt - b.nextAt)).slice(0, 20);
  return { total: keys.length, due: keys.filter((k) => (Number(rt[k].nextAt) || 0) <= now).length, items: items };
}

function clearFillRetry() {
  try {
    const fp = path.join(DATA, 'vod-fill-retry.json');
    let n = 0;
    try { n = Object.keys(JSON.parse(fs.readFileSync(fp, 'utf8')).items || {}).length; } catch (e) {}
    fs.writeFileSync(fp, JSON.stringify({ at: new Date().toISOString(), items: {} }) + '\n', 'utf8');
    try { require('./vod-journal').record('fill-retry-clear', { cleared: n }); } catch (e) {}
    return { ok: true, cleared: n };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

/* 1.7.190c 快照清理：只留最近 12 份 / 7 天内，避免 data 目录无限长。 */
function cleanupSnapshots(keepDays) {
  try {
    const j = require('./vod-journal');
    const list = j.listSnapshots() || [];
    const days = Math.max(1, Number(keepDays) || 7);
    const floor = Date.now() - days * 24 * 3600 * 1000;
    let removed = 0;
    list.forEach((s, i) => {
      if (i < 3) return;                     /* 最近 3 份无论多老都留着 */
      /* 快照名形如 vod-20261222-103344-manual.jsonl，时间从名字里取（listSnapshots 不带 at） */
      const m = /^vod-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(s.name || '');
      const t = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
      if (!t || t >= floor) return;
      try { fs.unlinkSync(path.join(DATA, 'vod-snapshots', s.name)); removed++; } catch (e) {}
    });
    return { ok: true, kept: list.length - removed, removed: removed };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

function consistency() {
  const data = rowsOf(path.join(DATA, 'vod.jsonl'));
  const seed = rowsOf(SEED);
  let journal = 0;
  try { journal = fs.readFileSync(path.join(DATA, 'vod-journal.jsonl'), 'utf8').split('\n').filter(Boolean).length; } catch (e) {}
  return {
    dataRows: data, seedRows: seed, drift: data - seed,
    inSync: data === seed, journalRows: journal,
    note: '客户端只读中枢这一份库；seed 是出包时打进安装包的兜底库，drift>0 表示新采的片子还没进种子'
  };
}

function snapshot() {
  const out = { ok: true, at: new Date().toISOString(), library: libStats(), fill: fillStats(), retry: retryStats(), health: healthStats(), sites: sites(), circuits: [], tasks: null, refresh: null, collect: null, consistency: consistency(), journal: [], snapshots: [] };
  try { out.siteCatalog = siteCatalog(); } catch (e) { out.siteCatalog = null; }
  try { out.circuits = require('./vod-circuit').list(); } catch (e) {}
  try { out.tasks = require('./task-queue').status(); } catch (e) {}
  try { out.refresh = require('./vod-refresh').status(); } catch (e) {}
  try { out.collect = require('./vod-collect').status(); } catch (e) {}
  try { out.journal = require('./vod-journal').recent(10); out.snapshots = require('./vod-journal').listSnapshots().slice(0, 6); } catch (e) {}
  return out;
}

/* 种子同步：把线上库整份复制到 seed，出包时就有最新片库兜底。先拍快照再覆盖。 */
function syncSeed() {
  const j = require('./vod-journal');
  const snap = j.snapshot('before-seed-sync');
  const src = path.join(DATA, 'vod.jsonl');
  const dst = SEED;
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    const rows = rowsOf(dst);
    j.record('seed-sync', { rows: rows, snapshot: snap && snap.name });
    return { ok: true, rows: rows, snapshot: snap && snap.name };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

module.exports = { snapshot, syncSeed, libStats, fillStats, retryStats, clearFillRetry, cleanupSnapshots, siteCatalog, healthStats, consistency, HISTORY };
