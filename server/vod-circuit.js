'use strict';
/* 鸿汇影 · 采集站熔断（1.7.190）
   ------------------------------------------------------------
   siteScore 解决的是「跨轮」的健康度（连续 3 轮 0 产出就下线、冷却后复检）。
   但在「一轮之内」，一个站如果瞬间大面积超时（反爬、封 IP、证书过期），
   它的几百条候选还会一条条去撞探活，把整轮时间拖死，也让别的站排不上队。
   这里补的是轮内熔断：同一站在本轮探活里连续失败 N 条且 0 通过，就开闸跳过该站剩余候选。

   1.7.190c 半开：冷却到点不再直接放全量，而是先「半开」——只放最多 10 条候选探一探：
   连续 2 条通过 → 立即关闸恢复；连续 3 条失败 → 冷却时间翻倍（60min→120→240，封顶 6h）。
   既不会因为一次抖动把好站关一小时，也不会因为一个站已经死透而每轮都白等。

   端点：GET /api/vod/circuits、POST /api/vod/circuits/reset */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'vod-circuit.json');
const OPEN_MS = Math.max(5, Number(process.env.KH_CIRCUIT_MIN) || 60) * 60 * 1000;
const MAX_MS = 6 * 60 * 60 * 1000;
const HALF_OK = 2;      /* 半开期连续通过几条算恢复 */
const HALF_DEAD = 3;    /* 半开期连续失败几条算仍死 */
const HALF_CAP = 10;    /* 半开期最多放多少条候选 */

function read() {
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return (j && j.sites) || {}; } catch (e) { return {}; }
}
function write(sites) {
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify({ at: new Date().toISOString(), sites: sites || {} }) + '\n', 'utf8'); } catch (e) {}
}
function durOf(x) {
  const opens = Math.max(1, Number((x && x.opens) || 1));
  return Math.min(MAX_MS, OPEN_MS * Math.pow(2, opens - 1));
}

/* closed / open / half */
function modeOf(site) {
  const s = String(site || '-');
  const all = read();
  const x = all[s];
  if (!x) return 'closed';
  const now = Date.now();
  if (Number(x.until) > now && !x.half) return 'open';
  if (!x.half) { x.half = true; x.halfOk = 0; x.halfDead = 0; x.halfAt = new Date().toISOString(); write(all); return 'half'; }
  if (Number(x.halfOk) >= HALF_OK) { delete all[s]; write(all); return 'closed'; }
  if (Number(x.halfDead) >= HALF_DEAD) return 'open';
  return 'half';
}
function isOpen(site) { return modeOf(site) === 'open'; }
function isHalf(site) { return modeOf(site) === 'half'; }

function open(site, why, stats) {
  const s = String(site || '-');
  const all = read();
  const prev = all[s] || {};
  const opens = (Number(prev.opens) || 0) + 1;
  all[s] = {
    until: Date.now() + Math.min(MAX_MS, OPEN_MS * Math.pow(2, opens - 1)),
    at: new Date().toISOString(), why: String(why || '').slice(0, 120),
    dead: (stats && stats.dead) || 0, alive: (stats && stats.alive) || 0, opens: opens
  };
  write(all);
  try { require('./vod-journal').record('circuit-open', { site: s, why: all[s].why, until: new Date(all[s].until).toISOString(), opens: opens }); } catch (e) {}
  return all[s];
}
function close(site) {
  const s = String(site || '');
  const all = read();
  if (s) { const had = !!all[s]; delete all[s]; write(all); return { ok: true, site: s, cleared: had ? 1 : 0 }; }
  const n = Object.keys(all).length; write({}); return { ok: true, cleared: n };
}

/* 半开期的探测结果回写：通过 2 条即恢复，失败 3 条即翻倍冷却 */
function noteProbe(site, ok) {
  const s = String(site || '-');
  const all = read();
  const x = all[s];
  if (!x || !x.half) return { ok: true, ignored: true };
  if (ok) { x.halfOk = (Number(x.halfOk) || 0) + 1; x.halfDead = 0; }
  else { x.halfDead = (Number(x.halfDead) || 0) + 1; x.halfOk = 0; }
  if (x.halfOk >= HALF_OK) {
    delete all[s]; write(all);
    try { require('./vod-journal').record('circuit-half-ok', { site: s, ok: x.halfOk }); } catch (e) {}
    return { ok: true, state: 'closed' };
  }
  if (x.halfDead >= HALF_DEAD) {
    const opens = (Number(x.opens) || 1) + 1;
    x.opens = opens; x.half = false; x.halfOk = 0; x.halfDead = 0;
    x.until = Date.now() + Math.min(MAX_MS, OPEN_MS * Math.pow(2, opens - 1));
    x.why = '半开复检连续失败 ' + HALF_DEAD + ' 条';
    x.at = new Date().toISOString();
    write(all);
    try { require('./vod-journal').record('circuit-reopen', { site: s, until: new Date(x.until).toISOString(), opens: opens }); } catch (e) {}
    return { ok: true, state: 'open' };
  }
  write(all);
  return { ok: true, state: 'half', halfOk: x.halfOk, halfDead: x.halfDead };
}

function list() {
  const all = read();
  const now = Date.now();
  return Object.keys(all).map((s) => {
    const x = all[s];
    return {
      site: s, until: x.until, live: Number(x.until) > now, why: x.why, opens: x.opens || 1, at: x.at,
      state: Number(x.until) > now && !x.half ? 'open' : 'half',
      halfOk: x.halfOk || 0, halfDead: x.halfDead || 0
    };
  }).sort((a, b) => b.until - a.until);
}

/* 只挡「完全开闸」的站；半开的站放回来，但由采集器限量探（HALF_CAP） */
function filterSites(sites) {
  const keep = []; const skip = []; const half = [];
  (sites || []).forEach((s) => {
    const name = (s && (s.name || s.api)) || '-';
    const m = modeOf(name);
    if (m === 'open') skip.push(name);
    else { keep.push(s); if (m === 'half') half.push(name); }
  });
  return { keep: keep, skip: skip, half: half };
}

module.exports = { isOpen, isHalf, modeOf, open, close, noteProbe, list, filterSites, FILE, OPEN_MS, HALF_CAP, HALF_OK, HALF_DEAD, MAX_MS };
