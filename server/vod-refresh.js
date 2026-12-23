'use strict';
/* 鸿汇影 · 片库增量刷新（1.7.158 起，1.7.190 收敛为「热冷分层 + 分集回捞 + 新剧发现」）
   ------------------------------------------------------------
   问题：1.7.153 的追更只覆盖「设备点过追剧」的片名，watchlist 一空就整轮跳过；
   片库其余几千部老剧的新集只能靠「自动扩容」重抓列表，命中不保证、也不会补分集。

   1.7.190 的取数策略（这是「追更慢」的最终解法）：
   - 热集合：subtitle 带「更新至第 N 集」且分集 < 300 的连载剧，每轮全量刷（上限 hotMax=2000）；
   - 冷集合：已完结/无标注，按「上次体检时间」从早到晚排队，每部最多 3 天刷一次
     （KH_VOD_COLD_MS 可调）—— 完结剧天天刷也变不出新集，只会占掉探活额度；
   - 每轮追更后：补 30 条缺集（按缺集比例从高到低），每 4 轮发现一次新剧。
   边界：不编造。回捞失败、来源站不在清单、集数没变多，都原样记报告，失败的走退避重试。

   环境变量：KH_VOD_REFRESH_MS=0 关定时；KH_VOD_REFRESH_BATCH 每轮冷集合条数；
            KH_VOD_COLD_MS 冷集合间隔(默认 3 天)；KH_VOD_FILL_BATCH 每轮补分集条数；
            KH_VOD_SELFHEAL=0 关闭失败自愈重试。 */
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const STATE = path.join(DATA, 'vod-refresh-state.json');
const REPORT = path.join(DATA, 'vod-refresh-report.json');
const RETRY = path.join(DATA, 'vod-fill-retry.json');

const DEFAULTS = { batch: 1500, hotMax: 2000, intervalMs: 15 * 60 * 1000 };
const STATION_CAP = 300;
/* 1.7.194：补分集按「预计可补集数」降序（见 fillMissingEps），每轮默认 60 条（原 30）。
   片库实测 8940 条剧集/短剧/动画没有分集，30 条/轮要补 5 天，60 条/轮 ≈ 2.5 天。 */
const FILL_BATCH_DEFAULT = 60;
const NOCHG_MAX = 3;
const NOCHG_COOLDOWN = 7 * 24 * 3600 * 1000;

let running = false;
let lastRun = { at: null, ok: null, picked: null, updated: 0, error: null };
let timer = null;
let failStreak = 0;
let lastHeal = { at: null, tries: 0, nextAt: null };

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeState(s) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n', 'utf8'); } catch (e) {}
}

/* ---------------- 退避重试台账（补分集失败不每轮硬撞） ---------------- */
function readRetry() {
  try { const j = JSON.parse(fs.readFileSync(RETRY, 'utf8')); return (j && j.items) || {}; } catch (e) { return {}; }
}
function writeRetry(items) {
  try { fs.writeFileSync(RETRY, JSON.stringify({ at: new Date().toISOString(), items: items || {} }) + '\n', 'utf8'); } catch (e) {}
}
const RETRY_STEPS = [6 * 3600 * 1000, 24 * 3600 * 1000, 72 * 3600 * 1000];

/* ---------------- 取数计划：热集合全量 + 冷集合按时间轮转 ---------------- */
function coldGapMs() {
  const n = Number(process.env.KH_VOD_COLD_MS);
  return n > 0 ? n : 3 * 24 * 3600 * 1000;
}

/* 返回 { hotPick, coldPick, hotTotal, coldTotal, total, coldEligible }，元素都是片名。 */
function collectPlan(batch, hotMax) {
  const vodLibrary = require('./vod-library');
  const autoFollow = require('./auto-follow');
  const all = vodLibrary.readAll() || [];
  const hot = []; const cold = [];
  const seen = Object.create(null);
  for (const x of all) {
    if (!x || x.enabled === false) continue;
    const t = String(x.title || '').trim();
    if (!t || seen[t]) continue;
    if (!autoFollow.parseNote(x.note)) continue;
    seen[t] = 1;
    const epsN = Array.isArray(x.eps) ? x.eps.length : 1;
    const last = Number(x.checkedAt) || 0;
    /* 站点把 play_url 截在 300 集的条目，再刷也不会涨，全部归冷集合 */
    if (/更新至|更新到/.test(String(x.subtitle || '')) && epsN < STATION_CAP) hot.push({ t: t, last: last });
    else cold.push({ t: t, last: last });
  }
  hot.sort((a, b) => a.last - b.last);     /* 越久没查的越先查 */
  cold.sort((a, b) => a.last - b.last);
  const HM = Math.max(200, Number(hotMax) || DEFAULTS.hotMax);
  const hotPick = hot.slice(0, Math.min(hot.length, HM)).map((x) => x.t);
  const gap = coldGapMs();
  const now = Date.now();
  const eligible = cold.filter((x) => !x.last || (now - x.last) >= gap);
  const coldPick = eligible.slice(0, Math.max(0, Number(batch) || DEFAULTS.batch)).map((x) => x.t);
  return { hotPick: hotPick, coldPick: coldPick, hotTotal: hot.length, coldTotal: cold.length, coldEligible: eligible.length, total: hot.length + cold.length };
}

/* 兼容旧导出：全量片名（热在前、冷在后） */
function collectTitles() {
  const p = collectPlan(Infinity, DEFAULTS.hotMax);
  return p.hotPick.concat(p.coldPick);
}

/* ---------------- 分集回捞 ---------------- */
/* 采集入库时常只拿到列表页那 3 集（站点把 vod_play_url 截断），客户看到「更新到 20 集、
   点开只有 3 集」。每轮补一小批，按「缺集比例」排序，差的多的先补。
   失败的进退避台账：6h → 24h → 72h，别每轮都去撞同一个坏源。 */
async function fillMissingEps(limit) {
  const out = { checked: 0, filled: 0, candidates: 0, skippedRetry: 0, cappedSkip: 0, error: null };
  try {
    const lib = require('./vod-library');
    const col = require('./vod-collect');
    const af = require('./auto-follow');
    const apis = af.siteApis();
    const all = lib.readAll() || [];
    const retry = readRetry();
    const now = Date.now();
    const todo = [];
    for (const x of all) {
      if (!x || x.enabled === false) continue;
      const src = af.parseNote(x.note);
      if (!src || !apis[src.site]) continue;
      const have = Array.isArray(x.eps) ? x.eps.length : 1;
      /* 1.7.194：期号不当集数用。综艺「更新至 2017 期」是累计编号，和分集数组比会造上千集假缺口。 */
      const di = col.declaredInfo({ subtitle: x.subtitle, remark: x.subtitle, eps: x.eps });
      const dec = di.unit === '期' ? 0 : di.n;
      /* 1.7.194：thin 原来只认「有更新至N集标注」的，实测片库 8940 条剧集/短剧/动画完全没有分集
         （列表阶段只拿到单集链接），这些永远不会进补集队列 —— 客户点开就是「只有一集」。
         现在按分类也纳入，交给详情回捞去补。 */
      const isDrama = /剧集|短剧|动画|动漫|番/.test(String(x.category || ''));
      const thin = (!Array.isArray(x.eps) || !x.eps.length) && (di.n >= 2 || isDrama);
      if (!((dec > have) || thin)) continue;
      /* 站点把 play_url 截在 300 集（实测大量条目标称 300、实际只给 3 集），这类回捞一百次
         也不会变多 —— 直接把「标称接近 300 而实际很少」的排除，别占补分集配额和退避表。 */
      if (dec >= STATION_CAP - 50 && have < dec * 0.9) { out.cappedSkip++; continue; }
      const key = String(x.id || x.title);
      const rt = retry[key];
      if (rt && Number(rt.nextAt) > now) { out.skippedRetry++; continue; }
      x.api = apis[src.site];
      x.vid = src.vid;
      /* gain = 这一趟预计能补进多少集。没有标称集数的剧集类给 0.5 的底分，
         保证它们也能轮到，但不挤掉「标称 120 只有 1 集」这种一次能补上百集的。 */
      const gain = dec > 0 ? Math.max(0, dec - have) : (have <= 1 ? 0.5 : 0);
      todo.push({ x: x, key: key, ratio: dec ? dec / Math.max(1, have) : 0.5, dec: dec, gap: Math.max(0, dec - have), gain: gain });
    }
    out.candidates = todo.length;
    if (!todo.length) return out;
    /* 1.7.194：按「预计可补集数」降序 —— 缺得最多的先补，短剧/漫剧这种标称上百集却只有 1 集的排最前。
       同分时按比例、再按标称集数。 */
    todo.sort((a, b) => (b.gain - a.gain) || (b.ratio - a.ratio) || (b.dec - a.dec));
    out.picked = todo.slice(0, limit || 60).length;
    const batch = todo.slice(0, limit || 60).map((o) => o.x);
    const keyOf = new Map(batch.map((x) => [String(x.id || x.title), String(x.id || x.title)]));
    const before = new Map(batch.map((x) => [String(x.id), Array.isArray(x.eps) ? x.eps.length : 1]));
    const r = await col.fillEpisodes(batch, 12000, batch.length, null);
    out.checked = (r && r.checked) || 0;
    /* 只统计「分集真变多」的，别把写库条数当成补全数 */
    const changed = batch.filter((x) => (Array.isArray(x.eps) ? x.eps.length : 1) > (before.get(String(x.id)) || 1));
    out.grew = changed.length;
    if (changed.length) {
      const w = await lib.addMany(changed.map((x) => {
        const c = Object.assign({}, x);
        delete c.api; delete c.vid;
        return c;
      }));
      out.filled = changed.length;
      out.updated = (w && w.updated) || 0;
      changed.forEach((x) => { delete retry[String(x.id)]; });
    }
    /* 1.7.190c 多站同剧择优：本站详情里补不出更多分集，多半是站点供给不足（标称 187 只给 186）。
       这时按片名去别的站搜同一部剧，谁集数多就用谁的 —— 不再死磕原来那个站。 */
    const swapIds = new Set(((r && r.failed) || [])
      .filter((f) => /详情无分集|集数未变多/.test(String((f && f.why) || '')))
      .map((f) => String(f.id)));
    const changedIds = new Set(changed.map((x) => String(x.id)));
    const swapTry = batch.filter((x) => swapIds.has(String(x.id)) && !changedIds.has(String(x.id))).slice(0, 8);
    if (swapTry.length) {
      out.swapTried = swapTry.length;
      const swapped = [];
      await Promise.all(swapTry.map(async (x) => {
        try {
          const have = Array.isArray(x.eps) ? x.eps.length : 1;
          const alt = await col.bestEpsAcrossSites(x.title, have, 8000, 12);
          if (alt && alt.eps.length > have) {
            x.eps = alt.eps;
            if (alt.urls && alt.urls.length) x.urls = alt.urls.slice(0, 3);
            x.altSrc = alt.site;
            swapped.push(x);
          }
        } catch (e) { /* 换站也失败就照常进退避，不因一条影响整轮 */ }
      }));
      if (swapped.length) {
        await lib.addMany(swapped.map((x) => {
          const c = Object.assign({}, x);
          delete c.api; delete c.vid;
          return c;
        }));
        out.swapped = swapped.length;
        out.filled = (out.filled || 0) + swapped.length;
        swapped.forEach((x) => { delete retry[String(x.id)]; swapIds.delete(String(x.id)); });
        try { require('./vod-journal').record('eps-swap', { tried: swapTry.length, got: swapped.length }); } catch (e) {}
      }
    }
    /* 失败退避：只有「真的没拿到」才算失败。实测大量条目的是站点标称 187 集、play_url 只给 186 集，
       详情回捞成功但集数没变多 —— 这不是我们的错，也不该进 6h/24h 重试表，否则退避表会被它塞满。 */
    (r && Array.isArray(r.failed) ? r.failed : []).forEach((f) => {
      if (swapIds.has(String(f.id))) return;
      /* 1.7.194：「详情给不出更多」原来只计数不进退避，于是每轮都重新排到前 30 白跑一趟。
         现在记 nocht 计数，连着 NOCHG_MAX 轮都一样就冷却 7 天（站点分集确实到头了）。 */
      if (String(f.why || '') === '集数未变多') {
        out.noChange = (out.noChange || 0) + 1;
        const nk = keyOf.get(String(f.id)) || String(f.id);
        const nc = retry[nk] || { fails: 0 };
        nc.nochg = (Number(nc.nochg) || 0) + 1;
        nc.at = new Date().toISOString();
        if (nc.nochg >= NOCHG_MAX) {
          nc.nextAt = now + NOCHG_COOLDOWN;
          nc.why = '站点分集已到底（连续 ' + nc.nochg + ' 轮未变多）';
          out.nochgCool = (out.nochgCool || 0) + 1;
        }
        retry[nk] = nc;
        return;
      }
      const key = keyOf.get(String(f.id)) || String(f.id);
      if (!key) return;
      const cur = retry[key] || { fails: 0 };
      cur.fails = (Number(cur.fails) || 0) + 1;
      cur.why = String(f.why || '').slice(0, 60);
      cur.at = new Date().toISOString();
      const step = RETRY_STEPS[Math.min(RETRY_STEPS.length - 1, cur.fails - 1)];
      cur.nextAt = now + (cur.fails > RETRY_STEPS.length ? 30 * 24 * 3600 * 1000 : step);
      retry[key] = cur;
    });
    writeRetry(retry);
    out.retryHold = Object.keys(retry).length;
    try { require('./vod-journal').record('eps-fill', { checked: out.checked, grew: out.grew, candidates: out.candidates, skippedRetry: out.skippedRetry }); } catch (e) {}
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
}

/* ---------------- 追更顺带发现新剧 ---------------- */
/* 每 4 轮（≈1 小时）让采集器跑一次轻量发现：只翻第 1 页、只收最近 24 小时有更新的条目。
   采集器在跑时排进任务队列（不再直接丢弃）。 */
function discoverOpts() {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  return { pages: 1, since: since, nativeCats: false, perSource: 150, perCategory: 300, probeMax: 400, probeTimeout: 4000, concurrency: 16 };
}

async function discoverNew(roundNo) {
  const out = { ran: false, ok: false, added: 0, queued: false, error: null };
  if (roundNo % 4 !== 0) return out;
  try {
    const col = require('./vod-collect');
    out.ran = true;
    if (col.status && col.status().running) {
      const q = require('./task-queue').push('发现新剧（追更顺带）', async () => {
        const r = await col.run(discoverOpts());
        return { ok: r && r.ok !== false, added: (r && r.imported && r.imported.added) || 0 };
      }, { pri: 5, reason: 'collector busy during refresh' });
      out.queued = !!(q && q.ok);
      out.error = '采集器在跑，已排队';
      return out;
    }
    const r = await col.run(discoverOpts());
    out.ok = !!(r && r.ok);
    out.added = (r && r.imported && Number(r.imported.added)) || (r && Number(r.added)) || 0;
    if (!out.ok) out.error = (r && r.error) || '未知';
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  return out;
}

/* 追更后给被查过的条目打「已检查时间」，冷集合的 3 天轮转就靠它 */
function touchChecked(titles, at) {
  try {
    const lib = require('./vod-library');
    const all = lib.readAll() || [];
    const want = new Set(titles || []);
    const ids = all.filter((x) => x && x.enabled !== false && want.has(String(x.title || '').trim())).map((x) => x.id);
    if (ids.length) lib.setFlags(ids, { checkedAt: at });
  } catch (e) {}
}

async function runOnce(reason) {
  if (running) return { ok: false, error: '上一轮还在跑', running: true };
  running = true;
  const t0 = Date.now();
  const batch = Math.max(10, Math.min(6000, Number(process.env.KH_VOD_REFRESH_BATCH) || DEFAULTS.batch));
  try {
    const plan = collectPlan(batch, DEFAULTS.hotMax);
    if (!plan.total) {
      lastRun = { at: new Date().toISOString(), ok: true, picked: 0, updated: 0, error: null };
      return Object.assign({ ok: true, picked: 0, note: '片库没有带采集来源标注的条目' }, lastRun);
    }
    const st = readState();
    const picked = plan.hotPick.concat(plan.coldPick);
    if (!picked.length) {
      lastRun = { at: new Date().toISOString(), ok: true, picked: 0, updated: 0, error: null };
      return Object.assign({ ok: true, picked: 0, note: '冷集合都在 3 天冷却内，本轮只待热集合' }, lastRun);
    }
    const autoFollow = require('./auto-follow');
    const rep = await autoFollow.refreshFollowed({ titles: picked, timeout: 10000, stationCap: STATION_CAP, concurrency: Number(process.env.KH_VOD_FOLLOW_CONC) || 8 });
    const updated = Array.isArray(rep.updated) ? rep.updated.length : 0;
    touchChecked(picked, Date.now());
    const roundNo = (Number(st.roundNo) || 0) + 1;
    const epsFill = await fillMissingEps(Number(process.env.KH_VOD_FILL_BATCH) || FILL_BATCH_DEFAULT);
    const discover = await discoverNew(roundNo);
    const state = {
      roundNo: roundNo, mode: 'hot-cold',
      total: plan.total, hotTotal: plan.hotTotal, coldTotal: plan.coldTotal, coldEligible: plan.coldEligible,
      hotPicked: plan.hotPick.length, coldPicked: plan.coldPick.length, batch: picked.length,
      at: new Date().toISOString(), tookMs: Date.now() - t0,
      updated: updated, checked: rep.checked || 0,
      capped: (rep.capped || []).length, lineupd: (rep.lineupd || []).length,
      epsFill: epsFill, discover: discover,
      lastUpdated: (rep.updated || []).slice(0, 20)
    };
    writeState(state);
    try { fs.writeFileSync(REPORT, JSON.stringify(Object.assign({ reason: reason || '定时' }, state, { skippedSample: (rep.skipped || []).slice(0, 10), errors: (rep.errors || []).slice(0, 10) }), null, 2) + '\n', 'utf8'); } catch (e) {}
    lastRun = { at: state.at, ok: true, picked: picked.length, checked: state.checked, updated: updated, tookMs: state.tookMs, error: null, capped: state.capped, lineupd: state.lineupd, epsFilled: (epsFill && epsFill.filled) || 0, discovered: (discover && discover.added) || 0 };
    failStreak = 0;
    console.log('[片库增量] ' + (reason || '定时') + ' 完成：本轮 ' + picked.length + ' 部（连载 ' + plan.hotPick.length + ' + 完结 ' + plan.coldPick.length + '，完结可查 ' + plan.coldEligible + '），补新集 ' + updated + ' 部（末集/线路变化 ' + (rep.lineupd || []).length + '）· ' + state.tookMs + 'ms');
    if (epsFill && (epsFill.filled || epsFill.error)) console.log('[分集回捞] 查 ' + (epsFill.checked || 0) + ' 部，补全 ' + (epsFill.filled || 0) + ' 部，退避中 ' + (epsFill.skippedRetry || 0) + ' 部' + (epsFill.error ? '，异常：' + epsFill.error : ''));
    if (discover && discover.ran) console.log('[发现新剧] ' + (discover.ok ? ('入库 ' + discover.added + ' 部') : ('跳过/失败：' + discover.error)));
    return Object.assign({ ok: true }, lastRun, { roundNo: roundNo, total: plan.total });
  } catch (e) {
    const msg = String((e && e.message) || e);
    failStreak++;
    lastRun = { at: new Date().toISOString(), ok: false, picked: null, updated: 0, error: msg, failStreak: failStreak };
    console.log('[片库增量] 失败(' + failStreak + ')：' + msg);
    /* 1.7.190 自愈：失败不等人点，5 分钟后自己重试，最多连试 3 次，然后按 15 分钟定时再试 */
    if (failStreak <= 3 && String(process.env.KH_VOD_SELFHEAL || '') !== '0') {
      const delay = 5 * 60 * 1000;
      lastHeal = { at: new Date().toISOString(), tries: failStreak, nextAt: new Date(Date.now() + delay).toISOString() };
      const rt = setTimeout(function () { runOnce('自愈重试' + failStreak).catch(function () {}); }, delay);
      if (rt.unref) rt.unref();
      try { require('./vod-journal').record('self-heal', { reason: '追更失败', tries: failStreak, afterMs: delay, error: msg }); } catch (e2) {}
    }
    return { ok: false, error: msg, failStreak: failStreak };
  } finally {
    running = false;
  }
}

let planCache = { at: 0, plan: null };

function status() {
  const st = readState();
  /* 冷/热集合规模按当前库现算（20 秒缓存），否则面板显示的是上一轮存下来的旧数 */
  if (Date.now() - planCache.at > 20000) {
    try { planCache = { at: Date.now(), plan: collectPlan(Number(process.env.KH_VOD_REFRESH_BATCH) || DEFAULTS.batch, DEFAULTS.hotMax) }; }
    catch (e) { planCache = { at: Date.now(), plan: null }; }
  }
  const pl = planCache.plan || {};
  return {
    enabled: String(process.env.KH_VOD_REFRESH_MS || '') !== '0',
    batch: Number(process.env.KH_VOD_REFRESH_BATCH) || DEFAULTS.batch,
    intervalMs: Number(process.env.KH_VOD_REFRESH_MS) || DEFAULTS.intervalMs,
    coldGapMs: coldGapMs(),
    running: running, lastRun: lastRun, failStreak: failStreak, lastHeal: lastHeal,
    roundNo: st.roundNo || 0, mode: st.mode || 'hot-cold',
    total: pl.total || st.total || 0, hotTotal: pl.hotTotal || st.hotTotal || 0,
    coldTotal: pl.coldTotal || st.coldTotal || 0, coldEligible: pl.coldEligible || 0,
    planHot: (pl.hotPick || []).length, planCold: (pl.coldPick || []).length,
    hotPicked: st.hotPicked || 0, coldPicked: st.coldPicked || 0,
    lastAt: st.at || null, lastUpdated: st.updated || 0, lastChecked: st.checked || 0,
    lastEpsFill: st.epsFill || null, lastDiscover: st.discover || null
  };
}

function start() {
  const ms = Number(process.env.KH_VOD_REFRESH_MS);
  if (ms === 0) return { ok: true, disabled: true };
  const first = setTimeout(function () { runOnce('启动首轮').catch(function () {}); }, 5 * 60 * 1000);
  if (first.unref) first.unref();
  timer = setInterval(function () { runOnce('定时').catch(function () {}); }, ms > 0 ? ms : DEFAULTS.intervalMs);
  if (timer.unref) timer.unref();
  return { ok: true, intervalMs: ms > 0 ? ms : DEFAULTS.intervalMs };
}

module.exports = { runOnce, status, start, collectTitles, collectPlan, fillMissingEps, RETRY };
