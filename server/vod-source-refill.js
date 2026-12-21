'use strict';
/* 采集站候选池自动补位
   清单：server/data/vod-source-candidates.json（公开目录整理，未实测不直接启用）
   在线站不足时，逐个实测候选站（返回 JSON、片单非空、至少一条有播放地址），
   通过后自动写进 vod-sources.json，下一轮采集直接生效；健康时只巡检不扩容。
   报告：server/data/vod-source-refill.json */
const fs = require('fs');
const path = require('path');
const netProxy = require('./net-proxy');

const DATA = path.join(__dirname, 'data');
const SRCFILE = path.join(DATA, 'vod-sources.json');
const CANDFILE = path.join(DATA, 'vod-source-candidates.json');
const REPORT = path.join(DATA, 'vod-source-refill.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub-Collector/1.0';

const DEFAULTS = {
  minActive: 8,     /* 在线站少于 8 个就补 */
  minSites: 12,     /* 清单总站数少于 12 个就补 */
  targetSites: 18,  /* 补到最多 18 个站 */
  maxAdd: 6,        /* 一次最多补 6 个 */
  timeout: 8000,
  concurrency: 5
};

function readJson(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dft; }
}

function normApi(api) {
  const t = String(api || '').trim();
  if (!t) return '';
  try {
    const u = new URL(t);
    u.hash = '';
    return (u.origin + u.pathname.replace(/\/+$/, '') + u.search).toLowerCase();
  } catch (e) {
    return t.replace(/\/+$/, '').toLowerCase();
  }
}

function loadSources() {
  const j = readJson(SRCFILE, null);
  if (j && Array.isArray(j.sites)) return j;
  return { schema: 1, sites: [] };
}

function activeCount(sites) {
  let siteScore = null;
  try { siteScore = require('./vod-site-score'); } catch (e) { siteScore = null; }
  let on = 0;
  for (const s of sites || []) {
    const name = s && (s.name || s.api);
    if (!siteScore) { on++; continue; }
    const st = siteScore.statusOf(name);
    if (!st.exists || st.status !== 'off') on++;
  }
  return on;
}

async function probeOne(c, timeout) {
  const api = String(c.api || '');
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  const url = api + sep + 'ac=videolist&pg=1';
  const t0 = Date.now();
  try {
    const res = await netProxy.request(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json,*/*' },
      timeout: timeout || DEFAULTS.timeout,
      signal: AbortSignal.timeout(timeout || DEFAULTS.timeout),
      redirect: 'follow'
    });
    if (!res.ok) return { name: c.name, api, ok: false, why: 'HTTP ' + res.status, ms: Date.now() - t0 };
    let j;
    try { j = await res.json(); } catch (e) { return { name: c.name, api, ok: false, why: '不是合法 JSON', ms: Date.now() - t0 }; }
    const list = Array.isArray(j && j.list) ? j.list : Array.isArray(j && j.data) ? j.data : [];
    if (!list.length) return { name: c.name, api, ok: false, why: '片单为空', ms: Date.now() - t0 };
    const withUrl = list.filter((v) => v && String(v.vod_play_url || '').trim()).length;
    if (!withUrl) return { name: c.name, api, ok: false, why: '片单无播放地址', ms: Date.now() - t0 };
    return { name: c.name, api, ok: true, why: '片单 ' + list.length + ' 条（含播放地址 ' + withUrl + '）', ms: Date.now() - t0, sample: String(list[0].vod_name || '').slice(0, 16) };
  } catch (e) {
    return { name: c.name, api, ok: false, why: String((e && e.message) || e).slice(0, 50), ms: Date.now() - t0 };
  }
}

async function mapLimit(items, limit, fn) {
  const out = [];
  let i = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(new Array(n).fill(0).map(async () => {
    while (i < items.length) {
      const cur = i++;
      out.push(await fn(items[cur]));
    }
  }));
  return out;
}

function slotsNeeded(sites, on, o) {
  /* 在线不足优先补（不受 targetSites 硬顶限制，避免清单很长但大半下线时补不进来） */
  if (on < o.minActive) return Math.max(0, Math.min(o.maxAdd, o.minActive - on));
  /* 清单本身太少再补到 minSites */
  if (sites.length < o.minSites) return Math.max(0, Math.min(o.maxAdd, o.minSites - sites.length));
  return 0;
}

/* opts: force=true 即使站够也实测一遍；apply 默认 true（只在确实缺站时写清单） */
async function refill(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const src = loadSources();
  const sites = src.sites || [];
  const on = activeCount(sites);
  const need = slotsNeeded(sites, on, o);
  const candidateDoc = readJson(CANDFILE, { candidates: [] });
  const cands = Array.isArray(candidateDoc.candidates) ? candidateDoc.candidates : [];

  if (!o.force && need <= 0) {
    const rep = {
      at: new Date().toISOString(), skipped: true, why: '在线站充足（' + on + ' 个在线 / ' + sites.length + ' 个清单）',
      sites: sites.length, on, need: 0, probed: 0, okCount: 0, added: [], candidates: cands.length
    };
    writeReport(rep);
    return Object.assign({ ok: true }, rep);
  }

  const existing = new Set(sites.map((s) => normApi(s.api)));
  const todo = cands.filter((c) => c && c.api && !existing.has(normApi(c.api)));
  const results = await mapLimit(todo, o.concurrency, (c) => probeOne(c, o.timeout));
  const good = results.filter((x) => x.ok).sort((a, b) => a.ms - b.ms);

  const added = [];
  if (o.apply !== false && need > 0 && good.length) {
    for (const g of good.slice(0, need)) {
      if (existing.has(normApi(g.api))) continue;
      sites.push({ name: g.name, api: g.api });
      existing.add(normApi(g.api));
      added.push({ name: g.name, api: g.api });
    }
    if (added.length) {
      const next = Object.assign({}, src, { sites, updatedAt: new Date().toISOString(), lastRefillAt: new Date().toISOString() });
      try {
        fs.mkdirSync(DATA, { recursive: true });
        fs.writeFileSync(SRCFILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
      } catch (e) { /* 写清单失败时下次重试 */ }
    }
  }

  const rep = {
    at: new Date().toISOString(), skipped: false, sites: sites.length, on: activeCount(sites), need,
    candidates: cands.length, probed: results.length, okCount: good.length, added,
    available: good.map((x) => ({ name: x.name, api: x.api, ms: x.ms, why: x.why })),
    all: results
  };
  writeReport(rep);
  return Object.assign({ ok: true }, rep);
}

function writeReport(rep) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify(rep, null, 2) + '\n', 'utf8');
  } catch (e) {}
}

function status() {
  const src = loadSources();
  const sites = src.sites || [];
  const cand = readJson(CANDFILE, { candidates: [] });
  const last = readJson(REPORT, null);
  return {
    ok: true, sites: sites.length, on: activeCount(sites), candidates: (cand.candidates || []).length,
    thresholds: { minActive: DEFAULTS.minActive, minSites: DEFAULTS.minSites, targetSites: DEFAULTS.targetSites, maxAdd: DEFAULTS.maxAdd },
    last: last ? { at: last.at, skipped: !!last.skipped, probed: last.probed, ok: last.okCount, added: (last.added || []).map((x) => x.name) } : null
  };
}

module.exports = { refill, status, probeOne, normApi, DEFAULTS };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--status')) {
    console.log(JSON.stringify(status(), null, 2));
    process.exit(0);
  }
  const force = args.includes('--force');
  const apply = !args.includes('--dry');
  refill({ force, apply }).then((r) => {
    console.log('采集站补位：' + (r.skipped ? '跳过（' + r.why + '）' : ('实测 ' + r.probed + ' 个候选 → 可用 ' + r.okCount + ' 个 → 新增 ' + (r.added || []).length + ' 个站')));
    (r.added || []).forEach((x) => console.log('  ➕ ' + x.name + ' ' + x.api));
    (r.available || []).slice(0, 10).forEach((x) => console.log('  ✅ 可用：' + x.name + ' · ' + x.why + ' · ' + x.ms + 'ms'));
    process.exit(r.ok ? 0 : 1);
  }).catch((e) => { console.error('补位异常：' + ((e && e.stack) || e)); process.exit(1); });
}
