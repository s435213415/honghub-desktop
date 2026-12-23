'use strict';
/* 片库自动扩容定时器
   配置文件：server/data/vod-auto-collect.json  { enabled, hour, minute, nextAt }
   - 默认每天 03:30 跑一轮 vod-collect，1.7.164 起「不设上限」：总量/每站/每类全 0 = 不封顶，
     并打开原生分类扫库（长尾类目入库），与桌面「一键扩容片库」全量档同语义
   - 每 30 秒检查一次；用户改 hour/minute 后无需重启，下一拍自动重算 nextAt
   - 环境变量：KH_VOD_AUTO_COLLECT=0 关闭；KH_VOD_AUTO_COLLECT_HOUR / _MINUTE 临时覆盖
   - 成功后把 server/data/vod.jsonl 同步到 server/seed/vod.jsonl
*/
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const FILE = path.join(DATA, 'vod-auto-collect.json');
const VOD = path.join(DATA, 'vod.jsonl');
const SEED = path.join(__dirname, 'seed', 'vod.jsonl');

const DEFAULTS = { enabled: true, hour: 3, minute: 30 };

function clampInt(v, min, max, dft) {
  const n = Number(v);
  if (!isFinite(n)) return dft;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseTime(s) {
  const m = String(s || '').trim().match(/^([01]?\d|2[0-3])\s*[:：.]\s*([0-5]?\d)$/);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

function computeNext(hour, minute, from) {
  const base = new Date(from || Date.now());
  const t = new Date(base.getTime());
  t.setHours(hour, minute, 0, 0);
  if (t.getTime() <= base.getTime()) t.setDate(t.getDate() + 1);
  return t.toISOString();
}

function normalize(raw) {
  const o = Object.assign({}, DEFAULTS, (raw && typeof raw === 'object') ? raw : {});
  if (o.time) {
    const p = parseTime(o.time);
    if (p) { o.hour = p.hour; o.minute = p.minute; }
  }
  o.hour = clampInt(process.env.KH_VOD_AUTO_COLLECT_HOUR != null && process.env.KH_VOD_AUTO_COLLECT_HOUR !== '' ? process.env.KH_VOD_AUTO_COLLECT_HOUR : o.hour, 0, 23, DEFAULTS.hour);
  o.minute = clampInt(process.env.KH_VOD_AUTO_COLLECT_MINUTE != null && process.env.KH_VOD_AUTO_COLLECT_MINUTE !== '' ? process.env.KH_VOD_AUTO_COLLECT_MINUTE : o.minute, 0, 59, DEFAULTS.minute);
  o.enabled = String(process.env.KH_VOD_AUTO_COLLECT || '') === '0' ? false : o.enabled !== false;
  delete o.time;
  return o;
}

function readConfig() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { raw = null; }
  const cfg = normalize(raw);
  if (!raw || !raw.nextAt || Number(raw.hour) !== cfg.hour || Number(raw.minute) !== cfg.minute || raw.enabled !== cfg.enabled) {
    cfg.nextAt = cfg.enabled ? computeNext(cfg.hour, cfg.minute) : null;
    writeConfig(cfg);
  }
  return cfg;
}

function writeConfig(cfg) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({
      enabled: cfg.enabled !== false,
      hour: cfg.hour,
      minute: cfg.minute,
      nextAt: cfg.nextAt || null,
      updatedAt: new Date().toISOString(),
      lastRunAt: cfg.lastRunAt || null,
      lastOk: cfg.lastOk == null ? null : cfg.lastOk,
      lastError: cfg.lastError || null,
      lastPicked: cfg.lastPicked || null
    }, null, 2) + '\n', 'utf8');
  } catch (e) { /* 状态写不进去不影响服务 */ }
}

function update(patch) {
  const cur = readConfig();
  const p = patch || {};
  const next = Object.assign({}, cur);
  if (p.time) {
    const t = parseTime(p.time);
    if (!t) return { ok: false, error: '时间格式应为 HH:MM（例如 03:30）' };
    next.hour = t.hour; next.minute = t.minute;
  }
  if (p.hour != null) next.hour = clampInt(p.hour, 0, 23, next.hour);
  if (p.minute != null) next.minute = clampInt(p.minute, 0, 59, next.minute);
  if (p.enabled != null) next.enabled = p.enabled !== false && p.enabled !== 'false' && p.enabled !== 0 && p.enabled !== '0';
  next.nextAt = next.enabled ? computeNext(next.hour, next.minute) : null;
  writeConfig(next);
  return { ok: true, config: next };
}

let running = false;
let timer = null;
let lastRun = { at: null, ok: null, error: null, picked: null };

async function runNow(why) {
  if (running) return { ok: false, error: '正在采集，跳过' };
  /* 已有采集在跑（手动一键扩容 / 启动自采集）时不要硬撞成“上一轮失败”。 */
  try {
    if (require('./vod-collect').status().running) {
      /* 1.7.194：原来是直接跳过。追新 3 小时才一轮，撞上一次 14 分钟的采集就要再等 3 小时，
         客户侧表现就是「新剧集没跟上」。改为排进采集任务队列（pri 5），当前采集一结束立刻补跑。
         最多重排 3 次，避免极端情况下自激。 */
      const tries = Number(runNow._queued || 0);
      if (tries < 3) {
        runNow._queued = tries + 1;
        try {
          require('./task-queue').push('自动追新', function () {
            return Promise.resolve(runNow('排队补跑')).finally(function () { runNow._queued = 0; });
          }, { pri: 5, reason: '追新撞上采集，排队补跑' });
          console.log('[自动追新] 采集进行中，已排队（第 ' + (tries + 1) + ' 次），本轮结束后补跑');
        } catch (e) { runNow._queued = 0; }
      }
      return { ok: false, queued: true, skipped: true, error: '采集进行中，追新已排队，本轮结束后自动补跑' };
    }
  } catch (e) {}
  running = true;
  lastRun.at = new Date().toISOString();
  try {
    /* 在线采集站不足时，先从候选池实测补位（站够则立即跳过，不拖慢采集） */
    try {
      const refill = require('./vod-source-refill');
      const rf = await refill.refill({ apply: true });
      if (rf && !rf.skipped) {
        console.log('[自动扩容] 采集站补位：实测 ' + (rf.probed || 0) + ' 个候选 → 可用 ' + (rf.okCount || 0) + ' 个 → 新增 ' + ((rf.added || []).length) + ' 个');
      }
    } catch (e) { console.warn('[自动扩容] 采集站补位跳过：' + ((e && e.message) || e)); }
    const collector = require('./vod-collect');
    console.log('[自动扩容] 开始采集（' + (why || '手动') + '）');
    /* 1.7.164：自动入库不再设上限。原来这轮写死 limit 120 / pages 2 / perSource 30 / perCategory 40，
       每天 03:30 最多只补 120 条 —— 客户看到的「片少、跟不上节奏」一半来自这里。
       现在与一键扩容同语义：四项全 0 = 不封顶，并打开原生分类扫库（长尾类目才进得来）。 */
    const r = await collector.run({
      limit: 0,
      pages: 0,
      perSource: 0,
      perCategory: 0,
      nativeCats: true,
      nativePerClass: 1200,   /* 与全量深采一致：每类每轮 60 页/1200 条，断点续采继续往后翻 */
      nativeMax: 0,
      balanced: true,
      probe: true
    });
    const ok = !!(r && r.ok !== false);
    lastRun.ok = ok;
    lastRun.error = ok ? null : String((r && r.error) || '采集失败');
    lastRun.picked = r && typeof r.picked === 'number' ? r.picked : null;
    if (ok) {
      try {
        /* 1.7.194：seed 是跟着客户包走的兜底库，必须强制过滤（不受 KH_KEEP_ADULT 影响）。 */
        const ex = require('./vod-library').exportFiltered(SEED);
        if (ex && ex.dropped) console.log('[自动扩容] seed 已过滤导出：丢 ' + ex.dropped + ' 条（成人内容 / 黑名单站）');
      } catch (e) { console.warn('[自动扩容] 同步 seed 失败：' + (e && e.message || e)); }
    }
    const cfg = readConfig();
    cfg.lastRunAt = lastRun.at;
    cfg.lastOk = lastRun.ok;
    cfg.lastError = lastRun.error;
    cfg.lastPicked = lastRun.picked;
    cfg.nextAt = cfg.enabled ? computeNext(cfg.hour, cfg.minute) : null;
    writeConfig(cfg);
    console.log('[自动扩容] 完成：ok=' + ok + ' picked=' + lastRun.picked + (lastRun.error ? (' err=' + lastRun.error) : ''));
    return { ok: ok, picked: lastRun.picked, error: lastRun.error };
  } catch (e) {
    lastRun.ok = false;
    lastRun.error = String((e && e.message) || e);
    const cfg = readConfig();
    cfg.lastRunAt = lastRun.at;
    cfg.lastOk = false;
    cfg.lastError = lastRun.error;
    cfg.nextAt = cfg.enabled ? computeNext(cfg.hour, cfg.minute) : null;
    writeConfig(cfg);
    console.warn('[自动扩容] 失败：' + lastRun.error);
    return { ok: false, error: lastRun.error };
  } finally {
    running = false;
  }
}

function status() {
  const cfg = readConfig();
  return Object.assign({}, cfg, {
    running: running,
    lastRun: lastRun,
    localTime: new Date().toLocaleString('zh-CN')
  });
}

const bootAt = Date.now();
let lastAttemptAt = 0;

function tick() {
  try {
    const cfg = readConfig();
    if (!cfg.enabled) return;
    /* 采集（手动一键扩容/自采集/补全分集）还在跑时先等着：下一拍再检查，不把正常排队记成失败 */
    try { if (require('./vod-collect').status().running) return; } catch (e) {}
    const now = Date.now();
    if (cfg.nextAt && now >= Date.parse(cfg.nextAt)) { lastAttemptAt = now; return runNow('定时'); }
    /* 1.7.158d 补跑：只在固定时刻跑，白天开机的机器永远等不到。
       距上次采集超过 26 小时就补一轮，启动满 3 分钟后才动手（别和用户的播放抢带宽），
       同一轮失败后 6 小时内不再重复试。 */
    const last = cfg.lastRunAt ? Date.parse(cfg.lastRunAt) : 0;
    const stale = !last || (now - last > 26 * 3600 * 1000);
    if (stale && (now - Math.max(last, lastAttemptAt) > 6 * 3600 * 1000) && (now - bootAt > 3 * 60 * 1000)) {
      lastAttemptAt = now;
      console.log('[自动扩容] 距上次采集已超 26 小时（或从未采集），超期补跑一轮');
      return runNow('超期补跑');
    }
  } catch (e) { /* 定时器单次失败不影响服务 */ }
}

function start() {
  if (timer) return timer;
  const cfg = readConfig();
  console.log('[自动扩容] 已排期：每天 ' + String(cfg.hour).padStart(2, '0') + ':' + String(cfg.minute).padStart(2, '0')
    + (cfg.enabled ? (' · 下次 ' + new Date(cfg.nextAt).toLocaleString('zh-CN')) : ' · 已关闭'));
  timer = setInterval(tick, 30 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

/* 自动追新：每 3 小时只抓各站最新 4 页（新剧/电影/动画/短剧/综艺/纪录片一视同仁），
   不跑原生分类深采，不与全量深采抢库；已有片名自动跳过，只看真正新上架的片。 */
let freshRunning = false;
async function runFresh(why) {
  if (running || freshRunning) return { ok: false, skipped: true, error: '正在采集，跳过追新' };
  freshRunning = true;
  try {
    const collector = require('./vod-collect');
    const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const r = await collector.run({
      limit: 0, pages: 4, perSource: 0, perCategory: 0,
      nativeCats: false, nativePerClass: 0, nativeMax: 0,
      balanced: false, probe: true, since
    });
    const ok = !!(r && r.ok !== false);
    const picked = r && typeof r.picked === 'number' ? r.picked : 0;
    console.log('[自动追新] ' + (why || '定时') + ' 完成 ok=' + ok + ' picked=' + picked);
    return { ok, picked, error: ok ? null : String((r && r.error) || '追新失败') };
  } catch (e) {
    console.warn('[自动追新] 失败：' + ((e && e.message) || e));
    return { ok: false, error: String((e && e.message) || e) };
  } finally { freshRunning = false; }
}

module.exports = { start, status, update, runNow, runFresh, readConfig, parseTime, computeNext };
