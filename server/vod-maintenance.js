'use strict';
/* 鸿汇影 · 片库无人值守维护（1.7.190c）
   ------------------------------------------------------------
   把「片库维护」从靠人记着点，改成中枢自己按点跑：
     02:00  体检高峰：抽 2000 条（补齐 6h×400 覆盖不到的角落，全库 3 天一轮）
     03:10  种子同步：先拍快照，再把线上库整份复制进 seed（出包即有最新兜底库）
     03:20  快照清理：最近 3 份必留，其余只留 7 天内
     03:25  每日库快照：出问题可回退到当天
     每 6h  下线站半开复检：只跑 1 页 / 60 条，试探那几个连续 0 产出的站有没有活过来
     每 6h  体检：抽 400 条（按最久未检排序）
     每 30m 告警：坏站 ≥3 / 死链率 >15% / 追更连续失败 3 次 / 熔断 ≥2 / 种子漂移 >200
   全部动作都只动「启停状态 + 种子副本」，不删片、不改分集；写之前都有快照。
   环境变量：KH_VOD_MAINT=0 关闭全部维护排期；KH_MAINT_HEALTH_LIMIT / KH_MAINT_PEAK_LIMIT 调抽样量。

   端点：GET /api/vod/maintenance、POST /api/vod/maintenance/run {kind} */
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const STATE = path.join(DATA, 'vod-maintenance.json');

const timers = [];
let started = false;
let last = {};              /* kind -> {at, ok, detail} */

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch (e) { return {}; } }
function writeState(o) { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(o, null, 2) + '\n', 'utf8'); } catch (e) {} }
function mark(kind, ok, detail) {
  last[kind] = { at: new Date().toISOString(), ok: !!ok, detail: detail || '' };
  const s = readState();
  s[kind] = last[kind];
  writeState(s);
}
function atHM(h, m) {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function daily(h, m, kind, fn) {
  const tick = function () {
    Promise.resolve().then(fn).catch(function (e) { mark(kind, false, '异常：' + String((e && e.message) || e)); })
      .then(function () { const t = setTimeout(tick, atHM(h, m) - Date.now()); if (t.unref) t.unref(); timers.push(t); });
  };
  const t0 = setTimeout(tick, atHM(h, m) - Date.now());
  if (t0.unref) t0.unref();
  timers.push(t0);
  return { kind: kind, next: new Date(atHM(h, m)).toISOString() };
}
function every(ms, kind, fn, firstDelay) {
  const run = function () { Promise.resolve().then(fn).catch(function (e) { mark(kind, false, '异常：' + String((e && e.message) || e)); }); };
  if (firstDelay) { const t = setTimeout(run, firstDelay); if (t.unref) t.unref(); timers.push(t); }
  const iv = setInterval(run, ms);
  if (iv.unref) iv.unref();
  timers.push(iv);
  return { kind: kind, everyMs: ms };
}

/* ---------------- 具体动作 ---------------- */
async function healthRound(limit) {
  const h = require('./vod-health');
  if (h.status().running) { mark('health', false, '体检正在跑，跳过'); return { ok: false, skipped: true }; }
  const r = await h.run({ limit: limit, concurrency: 20 });
  mark('health', r && r.ok, r && r.ok ? ('抽检 ' + r.total + ' · 可播 ' + r.alive + ' · 死链 ' + r.dead + '（' + r.deadRate + '%）· 下架 ' + (r.disabled || 0)) : String((r && r.error) || '未知'));
  return r;
}
async function seedSync() {
  const r = require('./vod-ops').syncSeed();
  mark('seed', r && r.ok, r && r.ok ? ('seed 已同步 ' + r.rows + ' 行（快照 ' + (r.snapshot || '-') + '）') : String((r && r.error) || '未知'));
  return r;
}
function snapshotDaily() {
  const r = require('./vod-journal').snapshot('daily');
  mark('snapshot', r && r.ok, r && r.ok ? ('快照 ' + r.name) : String((r && r.error) || '未知'));
  return r;
}
function cleanup() {
  const r = require('./vod-ops').cleanupSnapshots(7);
  mark('cleanup', r && r.ok, r && r.ok ? ('保留 ' + r.kept + ' 份 · 清掉 ' + r.removed + ' 份') : String((r && r.error) || '未知'));
  return r;
}

/* 直播源池：以前只有客户端来请求才构建，没人开直播页就一直是几天前的旧表。
   这里每 6 小时主动重建一次（多源合并 + 逐条探活），再从候选池给全灭的频道补位。 */
async function liveRefresh() {
  const live = require('./live');
  const r = await live.refresh({});
  let rf = null;
  try { rf = await require('./live-probe').refill({ limit: 8 }); } catch (e) { rf = { error: String((e && e.message) || e) }; }
  /* 清单一侧的源状态跟着回写：否则死源会永远挂在「源问题」里（见 source-manifest-sync 注释） */
  let sy = null;
  try { sy = await require('./source-manifest-sync').sync({}); } catch (e) { sy = { ok: false, error: String((e && e.message) || e) }; }
  const added = (rf && (rf.added || rf.recovered || rf.fixed)) || 0;
  const syTxt = sy && sy.ok
    ? (' · 清单校源 死源 ' + (sy.dead || 0) + ' / 修正 ' + (sy.fixedOk || 0) + (sy.channelsDropped && sy.channelsDropped.length ? (' · 下线 ' + sy.channelsDropped.join('、')) : ''))
    : (' · 清单校源异常：' + ((sy && sy.error) || '未知'));
  mark('live', !!(r && r.ok), (r && r.ok)
    ? ('频道 ' + r.channels + ' · 源 ' + r.alive + '/' + r.total + ' · 补位 ' + added + (rf && rf.error ? (' · 补位异常：' + rf.error) : '') + ' · ' + Math.round((r.elapsedMs || 0) / 1000) + 's' + syTxt)
    : String((r && r.error) || '未知'));
  return { ...r, sync: sy };
}

/* 下线站半开复检：只挑「已到冷却点」的站，跑一次很轻的采集（1 页 / 60 条），
   成功了 siteScore 会自动把站恢复成 on，失败继续 off 并进入下一档冷却。 */
function siteRecheck() {
  try {
    const sc = require('./vod-collect').siteScore;
    const snap = sc.snapshot();
    const due = (snap.sites || []).filter(function (x) { return x.status === 'off' && sc.isDueForRetry({ status: x.status, lastAt: x.lastAt, failStreak: x.failStreak }, Date.now()); });
    if (!due.length) { mark('sites', true, '没有到冷却点的下线站'); return { ok: true, due: 0 }; }
    const names = due.map(function (x) { return x.name; });
    const q = require('./task-queue').push('下线站半开复检（' + names.length + ' 站）', async function () {
      const col = require('./vod-collect');
      const r = await col.run({ pages: 1, perSource: 20, perCategory: 60, limit: 60, probeMax: 60, probeTimeout: 4000, concurrency: 8 });
      return { ok: r && r.ok !== false, added: (r && r.imported && r.imported.added) || 0 };
    }, { pri: 6, reason: 'site recheck' });
    mark('sites', true, '复检 ' + names.length + ' 站（' + names.join('、') + '）已排队 ' + (q && q.id || ''));
    return { ok: true, due: names.length, queued: q && q.id || null };
  } catch (e) { mark('sites', false, String((e && e.message) || e)); return { ok: false, error: String((e && e.message) || e) }; }
}

/* 告警：只在真的越线时推，靠 alerts-center 自己去重合并 */
function alertCheck() {
  const items = [];
  try {
    const ops = require('./vod-ops').snapshot();
    const lib = ops.library || {};
    const site = ops.siteCatalog || {};
    const h = ops.health || {};
    const rf = ops.refresh || {};
    const circ = (ops.circuits || []).filter(function (x) { return x.state !== 'closed'; });
    if ((site.off || 0) >= 3) items.push({ code: 'vod-sites-off', level: 'warn', detail: '下线采集站 ' + site.off + ' 个（清单 ' + site.catalog + ' 站）', source: 'vod' });
    if ((h.total || 0) >= 200 && Number(h.deadRate) > 15) items.push({ code: 'vod-deadrate-high', level: 'critical', detail: '死链率 ' + h.deadRate + '%（抽检 ' + h.total + '）', source: 'vod' });
    else if ((h.total || 0) >= 200 && Number(h.deadRate) > 8) items.push({ code: 'vod-deadrate-warn', level: 'warn', detail: '死链率 ' + h.deadRate + '%（抽检 ' + h.total + '）', source: 'vod' });
    if ((rf.failStreak || 0) >= 3) items.push({ code: 'vod-refresh-fail', level: 'warn', detail: '追更连续失败 ' + rf.failStreak + ' 次：' + String((rf.lastRun && rf.lastRun.error) || ''), source: 'vod' });
    if (circ.length >= 2) items.push({ code: 'vod-circuit-multi', level: 'warn', detail: '熔断站 ' + circ.length + ' 个：' + circ.map(function (x) { return x.site; }).join('、'), source: 'vod' });
    const cs = ops.consistency || {};
    if (Math.abs(Number(cs.drift) || 0) > 200) items.push({ code: 'vod-seed-drift', level: 'warn', detail: '线上库与种子差 ' + cs.drift + ' 条（data ' + cs.dataRows + ' / seed ' + cs.seedRows + '）', source: 'vod' });
    const rt = ops.retry || {};
    if ((rt.total || 0) > 100) items.push({ code: 'vod-fill-retry-many', level: 'info', detail: '补分集退避表 ' + rt.total + ' 条（到期 ' + rt.due + '）', source: 'vod' });
    if ((lib.dead || 0) > 500) items.push({ code: 'vod-dead-many', level: 'info', detail: '已下架死链 ' + lib.dead + ' 条', source: 'vod' });
    /* 1.7.190d 死链率跳升：连续两轮体检相比涨超 5 个点才报，避免小样本抖动天天响 */
    const tr = h.trend || [];
    if (tr.length >= 2) {
      const a = Number(tr[tr.length - 2].deadRate) || 0;
      const b = Number(tr[tr.length - 1].deadRate) || 0;
      if ((Number(tr[tr.length - 1].total) || 0) >= 200 && (b - a) > 5) {
        items.push({ code: 'vod-deadrate-jump', level: 'warn', detail: '死链率跳升 ' + a + '% → ' + b + '%（抽检 ' + tr[tr.length - 1].total + '）', source: 'vod' });
      }
    }
    const activeNow = items.map(function (x) { return x.code; });
    if (items.length) { try { require('./alerts-center').push(items); } catch (e) {} }
    /* 1.7.190d 自愈关单：上一轮报过、这一轮指标已恢复的，自动从告警中心摘掉，
       面板不再长期挂着已经不存在的问题。 */
    const st = readState();
    const prev = Array.isArray(st.activeAlerts) ? st.activeAlerts : [];
    const gone = prev.filter(function (c) { return activeNow.indexOf(c) < 0; });
    let closed = 0;
    if (gone.length) {
      try { closed = (require('./alerts-center').resolve(gone, '指标已恢复').closed) || 0; } catch (e) {}
    }
    st.activeAlerts = activeNow;
    writeState(st);
    mark('alert', true, (items.length ? ('推送 ' + items.length + ' 条：' + activeNow.join(',')) : '全部指标正常') + (closed ? (' · 自动关单 ' + closed + ' 条') : ''));
    return { ok: true, raised: items.length, closed: closed, items: items };
  } catch (e) { mark('alert', false, String((e && e.message) || e)); return { ok: false, error: String((e && e.message) || e) }; }
}

/* ---------------- 排期 ---------------- */
function start() {
  if (process.env.KH_VOD_MAINT === '0') return { ok: true, disabled: true };
  if (started) return { ok: true, already: true };
  started = true;
  const healthLimit = Math.max(50, Number(process.env.KH_MAINT_HEALTH_LIMIT) || 400);
  const peakLimit = Math.max(200, Number(process.env.KH_MAINT_PEAK_LIMIT) || 2000);
  const plan = [];
  plan.push(daily(2, 0, 'health-peak', function () { return healthRound(peakLimit).then(function (r) { if (r && r.ok) mark('health-peak', true, '抽检 ' + r.total + ' · 死链率 ' + r.deadRate + '%'); }); }));
  plan.push(daily(3, 10, 'seed', seedSync));
  plan.push(daily(3, 20, 'cleanup', cleanup));
  plan.push(daily(3, 25, 'snapshot', snapshotDaily));
  plan.push(every(6 * 3600 * 1000, 'health', function () { return healthRound(healthLimit); }, 8 * 60 * 1000));
  plan.push(every(6 * 3600 * 1000, 'sites', siteRecheck, 12 * 60 * 1000));
  plan.push(every(6 * 3600 * 1000, 'live', liveRefresh, 3 * 60 * 1000));
  plan.push(every(30 * 60 * 1000, 'alert', alertCheck, 40 * 1000));
  console.log('[片库维护] 已排期：02:00 体检高峰 ' + peakLimit + ' 条 · 03:10 种子同步 · 03:20 快照清理 · 03:25 日快照 · 每 6h 体检 ' + healthLimit + ' 条 + 下线站复检 + 直播源池刷新 · 每 30 分钟告警');
  return { ok: true, plan: plan };
}

function status() {
  const s = readState();
  return {
    ok: true, enabled: process.env.KH_VOD_MAINT !== '0', started: started,
    last: s,
    plan: [
      { kind: 'health-peak', when: '每日 02:00', desc: '体检高峰 2000 条' },
      { kind: 'seed', when: '每日 03:10', desc: '线上库同步进 seed（先快照）' },
      { kind: 'cleanup', when: '每日 03:20', desc: '快照保留 7 天（最近 3 份必留）' },
      { kind: 'snapshot', when: '每日 03:25', desc: '每日库快照' },
      { kind: 'health', when: '每 6 小时', desc: '体检 400 条（最久未检优先）' },
      { kind: 'sites', when: '每 6 小时', desc: '下线站半开复检（1 页 / 60 条）' },
      { kind: 'live', when: '每 6 小时', desc: '直播源池重建 + 全灭频道补位' },
      { kind: 'alert', when: '每 30 分钟', desc: '坏站 / 死链率跳升 / 追更失败 / 熔断 / 种子漂移告警（恢复自动关单）' }
    ]
  };
}

async function runNow(kind) {
  const k = String(kind || '');
  if (k === 'health') return healthRound(Math.max(50, Number(process.env.KH_MAINT_HEALTH_LIMIT) || 400));
  if (k === 'health-peak') return healthRound(Math.max(200, Number(process.env.KH_MAINT_PEAK_LIMIT) || 2000));
  if (k === 'seed') return seedSync();
  if (k === 'snapshot') return snapshotDaily();
  if (k === 'cleanup') return cleanup();
  if (k === 'sites') return siteRecheck();
  if (k === 'live') return liveRefresh();
  if (k === 'alert') return alertCheck();
  return { ok: false, error: '未知任务：' + k };
}

module.exports = { start, status, runNow, alertCheck, siteRecheck, healthRound, seedSync, cleanup, liveRefresh };
