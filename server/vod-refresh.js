'use strict';
/* 鸿汇影 · 片库增量刷新（1.7.158，补「剧集更新跟不上」）
   ------------------------------------------------------------
   问题：1.7.153 的追更只覆盖「设备点过追剧」的片名，watchlist 一空就整轮跳过；
   片库其余 3000+ 部老剧的新集只能靠「自动扩容」重抓列表，命中不保证、也不会补分集。
   做法：按片库顺序滚动，每轮挑 batch 部「带采集来源标注」的片子，
        用 auto-follow 同一套 detail 回捞比集数，多了就合并回片库（自动记「更新至第 N 集」）。
   边界：不编造——回捞失败/来源站不在清单/集数没变多 都原样记进报告。
        游标存 server/data/vod-refresh-state.json，跑完一轮自动从头开始。
   环境变量：KH_VOD_REFRESH_MS=0 关闭定时；KH_VOD_REFRESH_BATCH 每轮部数；KH_VOD_REFRESH_MS 间隔。 */
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const STATE = path.join(DATA, 'vod-refresh-state.json');
const REPORT = path.join(DATA, 'vod-refresh-report.json');

/* 1.7.158b：每轮 120 → 400。旧值一小时只刷 240 条，3154 条的库一轮要 13 小时，
   日更剧最坏要等半天才出现新集 —— 这是「剧集更新跟不上」的直接原因。
   提到 400 后一轮约 4 小时（间隔仍是 30 分钟，不动采集站压力）。上限 500 不变。

   1.7.158e：再往上提「全库一起刷」没意义 —— 3050 条里真需要天天盯的只有 subtitle 带
   「更新至第N集」的约 400 部连载剧，其余 2600 多部已完结/无标注，刷了也变不出新集。
   改成两层：热集合（连载）每轮全量刷，冷集合（完结）走滚动游标。
   batch 500、间隔 15 分钟 → 日更剧最坏等待从 3.6 小时降到 15 分钟；
   每轮请求量 500 部（原 400/30 分钟），采集站总压力基本持平。 */
const DEFAULTS = { batch: 500, hotMax: 2000, intervalMs: 15 * 60 * 1000 };
/* 1.7.190：热集合（连载剧）每轮必须全量刷完。以前 hotTake = min(hot.length, batch=500)，
   而热集合已涨到 1266 部，一轮只刷 500 → 同一部连载剧最坏要等 45 分钟才查一次，
   和「每轮全量刷、最坏 15 分钟」的设计不符，客户看到的就是「追更慢/新集不更新」。
   现在热集合 ≤2000 部时一轮全部查完（1266 部 × 6~8 并发约 3~4 分钟），超过 2000 才滚动。 */
/* 站点 play_url 的硬上限：到 300 集的条目不再进热集合（1.7.164） */
const STATION_CAP = 300;

let running = false;
let lastRun = { at: null, ok: null, picked: null, updated: 0, error: null };
let timer = null;

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeState(s) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n', 'utf8'); } catch (e) {}
}

/* 只挑「采集：站名（vid）」这种能回源查询的条目。
   1.7.158e：按 subtitle 是否带「更新至」拆成热(n连载)/冷(完结)两组，标题去重。 */
function collectSplit() {
  const vodLibrary = require('./vod-library');
  const autoFollow = require('./auto-follow');
  const all = vodLibrary.readAll() || [];
  const hot = [];
  const cold = [];
  const seen = Object.create(null);
  for (const x of all) {
    if (!x || x.enabled === false) continue;
    const t = String(x.title || '').trim();
    if (!t || seen[t]) continue;
    if (!autoFollow.parseNote(x.note)) continue;
    seen[t] = 1;
    /* 1.7.164：站点把 play_url 截在 300 集的条目，再刷也不会涨（实测金牌调解/Running Man 都是 300）。
       把它们从「热集合」踢到冷集合，热集合留给真还在涨的连载剧 —— 否则每 15 分钟都被这几百条占满额度，
       追更看起来永远 updated 0。 */
    const epsN = Array.isArray(x.eps) ? x.eps.length : 1;
    if (/更新至|更新到/.test(String(x.subtitle || '')) && epsN < STATION_CAP) hot.push(t);
    else cold.push(t);
  }
  return { hot: hot, cold: cold, total: hot.length + cold.length };
}

function collectTitles() {
  const s = collectSplit();
  return s.hot.concat(s.cold);
}

async function runOnce(reason) {
  if (running) return { ok: false, error: '上一轮还在跑', running: true };
  running = true;
  const batch = Math.max(10, Math.min(500, Number(process.env.KH_VOD_REFRESH_BATCH) || DEFAULTS.batch));
  const t0 = Date.now();
  try {
    const split = collectSplit();
    if (!split.total) {
      lastRun = { at: new Date().toISOString(), ok: true, picked: 0, updated: 0, error: null };
      return Object.assign({ ok: true, picked: 0, note: '片库没有带采集来源标注的条目' }, lastRun);
    }
    const st = readState();
    /* 热集合：连载剧，每轮尽量全量刷（≤ hotMax 全刷，超过才按 hotCursor 滚动） */
    const HOT_MAX = Math.max(500, Number(DEFAULTS.hotMax) || 2000);
    let hotCursor = Number(st.hotCursor) || 0;
    if (hotCursor >= split.hot.length) hotCursor = 0;
    const hotTake = Math.min(split.hot.length, HOT_MAX);
    const hotPick = [];
    for (let i = 0; i < hotTake; i++) hotPick.push(split.hot[(hotCursor + i) % split.hot.length]);
    const hotFull = split.hot.length <= HOT_MAX;
    /* 冷集合：完结/无标注，独立按 batch（500）滚动，不能被热集合占满额度后永远停住
       （热集合 1266 > batch 500 时旧逻辑 coldTake=0，全库进度永久卡在 302/19612） */
    let cursor = Number(st.cursor) || 0;
    if (cursor >= split.cold.length) cursor = 0;
    const coldTake = Math.min(batch, split.cold.length);
    const coldPick = [];
    for (let i = 0; i < coldTake; i++) coldPick.push(split.cold[(cursor + i) % split.cold.length]);
    const picked = hotPick.concat(coldPick);
    if (!picked.length) {
      lastRun = { at: new Date().toISOString(), ok: true, picked: 0, updated: 0, error: null };
      return Object.assign({ ok: true, picked: 0, note: '本轮没有可刷新的条目' }, lastRun);
    }
    const autoFollow = require('./auto-follow');
    const rep = await autoFollow.refreshFollowed({ titles: picked, timeout: 10000, stationCap: STATION_CAP, concurrency: Number(process.env.KH_VOD_FOLLOW_CONC) || 8 });
    const updated = Array.isArray(rep.updated) ? rep.updated.length : 0;
    const nextHot = split.hot.length ? (hotFull ? 0 : (hotCursor + hotPick.length) % split.hot.length) : 0;
    const nextCursor = split.cold.length ? (cursor + coldTake) % split.cold.length : 0;
    const state = {
      cursor: nextCursor, hotCursor: nextHot,
      total: split.total, hotTotal: split.hot.length, coldTotal: split.cold.length,
      hotPicked: hotPick.length, coldPicked: coldPick.length, batch: picked.length,
      at: new Date().toISOString(), tookMs: Date.now() - t0,
      updated: updated, checked: rep.checked || 0,
      capped: (rep.capped || []).length, lineupd: (rep.lineupd || []).length,
      lastUpdated: (rep.updated || []).slice(0, 20)
    };
    writeState(state);
    try { fs.writeFileSync(REPORT, JSON.stringify(Object.assign({ reason: reason || '定时' }, state, { skippedSample: (rep.skipped || []).slice(0, 10), errors: (rep.errors || []).slice(0, 10) }), null, 2) + '\n', 'utf8'); } catch (e) {}
    /* 1.7.158c：原来 lastRun 只带 at/ok/picked/updated/error，接口里 checked 与
       tookMs 一直是空的，看板只能猜这轮跑了多久。补齐这两个字段。 */
    lastRun = { at: state.at, ok: true, picked: picked.length, checked: state.checked, updated: updated, tookMs: state.tookMs, error: null, capped: state.capped, lineupd: state.lineupd };
    console.log('[片库增量] ' + (reason || '定时') + ' 完成：本轮 ' + picked.length + ' 部（连载 ' + hotPick.length + ' + 完结 ' + coldPick.length + '），补新集 ' + updated + ' 部（其中末集/线路变化 ' + (rep.lineupd || []).length + '）· 站点满上限 ' + (rep.capped || []).length + ' 部，游标 ' + nextCursor + '/' + split.cold.length + '，' + state.tookMs + 'ms');
    return Object.assign({ ok: true }, lastRun, { cursor: nextCursor, total: split.total, hotTotal: split.hot.length });
  } catch (e) {
    const msg = String((e && e.message) || e);
    lastRun = { at: new Date().toISOString(), ok: false, picked: null, updated: 0, error: msg };
    console.log('[片库增量] 失败：' + msg);
    return { ok: false, error: msg };
  } finally {
    running = false;
  }
}

function status() {
  const st = readState();
  return {
    enabled: String(process.env.KH_VOD_REFRESH_MS || '') !== '0',
    batch: Number(process.env.KH_VOD_REFRESH_BATCH) || DEFAULTS.batch,
    intervalMs: Number(process.env.KH_VOD_REFRESH_MS) || DEFAULTS.intervalMs,
    running: running, lastRun: lastRun,
    cursor: st.cursor || 0, hotCursor: st.hotCursor || 0,
    total: st.total || 0, hotTotal: st.hotTotal || 0, coldTotal: st.coldTotal || 0,
    lastAt: st.at || null, lastUpdated: st.updated || 0, lastChecked: st.checked || 0
  };
}

function start() {
  const ms = Number(process.env.KH_VOD_REFRESH_MS);
  if (ms === 0) return { ok: true, disabled: true };
  /* 启动后 5 分钟先跑一轮，避免和自动扩容/追更同一秒抢同一批采集站 */
  const first = setTimeout(function () { runOnce('启动首轮'); }, 5 * 60 * 1000);
  if (first.unref) first.unref();
  timer = setInterval(function () { runOnce('定时'); }, ms > 0 ? ms : DEFAULTS.intervalMs);
  if (timer.unref) timer.unref();
  return { ok: true, intervalMs: ms > 0 ? ms : DEFAULTS.intervalMs };
}

module.exports = { runOnce, status, start, collectTitles };