/* 采集站健康打分与自动下线（1.7.132）
   借鉴 iptv-org「源站自身可发现、可打分、失效自动降权换站」，落到采集侧：
   - 每轮采集结束，按站记录本轮产出（got / usable）与错误，保留近 20 轮；
   - 连续 3 轮「有错误或 0 产出」→ status=off，下次采集跳过，不再白等超时；
   - 任意一轮恢复正常产出 → 自动回 on（不要求人工恢复）；
   - score = 近 20 轮成功轮数占比；按 score 倒序给采集顺序，好的站先跑。
   记录落 server/data/vod-sites-score.json；人工恢复用 vod-collect --enable <站名>。 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'vod-sites-score.json');
const KEEP_RUNS = 20;
const OFF_STREAK = 3;

function read() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (j && j.sites && typeof j.sites === 'object') return j;
  } catch (e) {}
  return { schema: 1, updatedAt: null, sites: {} };
}

function write(d) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(d, null, 2));
    return true;
  } catch (e) { return false; }
}

function keyOf(site) {
  return String((site && (site.name || site.api)) || '').trim();
}

/* 记录一轮采集结果。runs: [{name, api, got, usable, error}] */
function record(runs) {
  const d = read();
  const at = new Date().toISOString();
  (runs || []).forEach(function (r) {
    const k = keyOf(r);
    if (!k) return;
    const cur = d.sites[k] || {
      name: k, api: r.api || '', runs: [], okRuns: 0, failStreak: 0, status: 'on', lastAt: null, lastWhy: ''
    };
    /* 有出流体检结果时按「真能播的条数」算健康，避免列表能拉但全是死流的站永远不下线 */
    const produced = (r.alive !== undefined && r.alive !== null) ? Number(r.alive) : Number(r.usable || r.got || 0);
    const explicit = typeof r.healthy === 'boolean';
    const ok = explicit ? r.healthy : (!r.error && produced > 0);
    const why = String(r.error || r.why || (produced > 0 ? '' : ('本轮 0 出流（候选 ' + Number(r.got || 0) + ' 条）'))).slice(0, 80);
    cur.runs.push({ at: at, ok: ok ? 1 : 0, got: Number(r.got || 0), usable: Number(r.usable || 0), alive: (r.alive !== undefined ? Number(r.alive) : null),
      why: ok ? '' : why });
    if (cur.runs.length > KEEP_RUNS) cur.runs.splice(0, cur.runs.length - KEEP_RUNS);
    cur.okRuns = cur.runs.filter(function (x) { return x.ok; }).length;
    cur.failStreak = ok ? 0 : (Number(cur.failStreak || 0) + 1);
    cur.lastAt = at;
    cur.lastWhy = ok ? '' : why;
    if (cur.failStreak >= OFF_STREAK) cur.status = 'off';
    else if (ok && cur.status === 'off') cur.status = 'on';
    if (!cur.api && r.api) cur.api = r.api;
    d.sites[k] = cur;
  });
  d.updatedAt = at;
  d.offStreak = OFF_STREAK;
  d.keepRuns = KEEP_RUNS;
  write(d);
  return d;
}

function scoreOf(rec) {
  const runs = (rec && rec.runs) || [];
  if (!runs.length) return 0;
  return Math.round((rec.okRuns || 0) / runs.length * 1000) / 10;
}

/* 1.7.158d：采集顺序同时看「分集完整率」。
   实测各站无分集率差异极大（百度 2%、大众 5% vs 虎牙 78%、好看 83%），
   只按存活打分会把「列表能拉但全是残缺连播」的站排在前面，片库就被灌满没有选集的条目。
   完整率从 vod.jsonl 的 note（采集：站名（源站id））现算，5 分钟缓存。 */
const VOD_FILE = path.join(__dirname, 'data', 'vod.jsonl');
let _qCache = { at: 0, map: null };
function completenessMap() {
  if (_qCache.map && Date.now() - _qCache.at < 5 * 60 * 1000) return _qCache.map;
  const map = {};
  try {
    const lines = fs.readFileSync(VOD_FILE, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l) continue;
      let o; try { o = JSON.parse(l); } catch (e) { continue; }
      const m = /采集：(.+?)（\d+）/.exec(o.note || '');
      if (!m) continue;
      const k = m[1].trim();
      if (!map[k]) map[k] = { n: 0, noEps: 0 };
      map[k].n++;
      if (!o.eps || !o.eps.length) map[k].noEps++;
    }
  } catch (e) { /* 片库读不到就不参与排序 */ }
  _qCache = { at: Date.now(), map };
  return map;
}
function completenessOf(name) {
  const r = completenessMap()[String(name || '').trim()];
  if (!r || !r.n) return 0.5;   /* 没数据给中间值 */
  return 1 - r.noEps / r.n;
}

/* 按健康度 + 分集完整率倒序排：好站先跑，坏站靠后；不改变清单里的其它字段 */
function rank(sites) {
  const d = read();
  return (sites || []).slice().sort(function (a, b) {
    const ra = d.sites[keyOf(a)] || null;
    const rb = d.sites[keyOf(b)] || null;
    const sa = ra ? scoreOf(ra) : 50;   /* 没跑过的站排中间，先给机会 */
    const sb = rb ? scoreOf(rb) : 50;
    const va = sa * 0.6 + completenessOf(keyOf(a)) * 100 * 0.4;
    const vb = sb * 0.6 + completenessOf(keyOf(b)) * 100 * 0.4;
    return vb - va;
  });
}

/* 采集前过滤：status=off 的站默认跳过；过了冷却期会放出来复检一次，
   复检成功自动回 on，失败继续 off 并重新计时 —— 否则下线的站永远没机会恢复。

   1.7.165 阶梯冷却（借鉴 LibreTV 的源健康度阶梯）：以前所有站统一 6 小时，
   结果「偶尔抽风」的站和「已经死透」的站一样被反复放出来浪费采集时间。
   现在按连续失败台阶拉长：30 分钟 → 2 小时 → 8 小时 → 24 小时封顶。
   台阶 = 当前 failStreak 超过下线阈值多少级。 */
const OFF_COOLDOWN_TIERS_MIN = [30, 120, 480, 1440];
const OFF_COOLDOWN_MS = (function () {
  const m = Number(process.env.KH_SITE_OFF_COOLDOWN_MIN);
  return (isFinite(m) && m > 0 ? m : OFF_COOLDOWN_TIERS_MIN[0]) * 60 * 1000;
})();

function cooldownMsOf(rec) {
  const streak = Number((rec && rec.failStreak) || 0);
  let level = Math.max(0, streak - OFF_STREAK);      /* 刚下线=0 级；再多失败一级就拉长一档 */
  if (level >= OFF_COOLDOWN_TIERS_MIN.length) level = OFF_COOLDOWN_TIERS_MIN.length - 1;
  const base = OFF_COOLDOWN_TIERS_MIN[level];
  /* 环境变量只覆盖第一档，其余按倍数放大，保持阶梯形状 */
  if (OFF_COOLDOWN_MS !== OFF_COOLDOWN_TIERS_MIN[0] * 60 * 1000) {
    return OFF_COOLDOWN_MS * Math.pow(4, level);
  }
  return base * 60 * 1000;
}

function retryAtOf(rec) {
  if (!rec || rec.status !== 'off') return null;
  const t = Date.parse(rec.lastAt || '');
  return isFinite(t) ? new Date(t + cooldownMsOf(rec)).toISOString() : new Date(0).toISOString();
}

function isDueForRetry(rec, now) {
  if (!rec || rec.status !== 'off') return false;
  const t = Date.parse(rec.lastAt || '');
  return !isFinite(t) || ((now || Date.now()) - t) >= cooldownMsOf(rec);
}

function filterActive(sites, now) {
  const d = read();
  return (sites || []).filter(function (s) {
    const r = d.sites[keyOf(s)];
    if (!(r && r.status === 'off')) return true;
    return isDueForRetry(r, now || Date.now());
  });
}

function statusOf(name) {
  const d = read();
  const r = d.sites[String(name || '').trim()];
  if (!r) return { exists: false, status: 'unknown', retryAt: null };
  return { exists: true, status: r.status || 'on', failStreak: r.failStreak || 0, retryAt: retryAtOf(r) };
}

function setStatus(name, status) {
  const d = read();
  const k = String(name || '').trim();
  if (!k) return { ok: false, error: '缺少站名' };
  const cur = d.sites[k];
  if (!cur) return { ok: false, error: '没有该站的记录：' + k, known: Object.keys(d.sites) };
  cur.status = status === 'on' ? 'on' : 'off';
  if (cur.status === 'on') { cur.failStreak = 0; }
  d.updatedAt = new Date().toISOString();
  write(d);
  return { ok: true, name: k, status: cur.status };
}

/* 1.7.190c：让下线站立刻进入「待复检」——把 lastAt 往前挪到冷却点之前。
   下一轮采集就会把它放出来，配合熔断半开（只放 10 条）试水，不用等到下一个冷却周期。 */
function markDue(name) {
  const d = read();
  const keys = name ? [String(name).trim()] : Object.keys(d.sites).filter(function (k) { return d.sites[k] && d.sites[k].status === 'off'; });
  let n = 0;
  keys.forEach(function (k) {
    const cur = d.sites[k];
    if (!cur || cur.status !== 'off') return;
    cur.lastAt = new Date(Date.now() - cooldownMsOf(cur) - 60 * 1000).toISOString();
    n++;
  });
  d.updatedAt = new Date().toISOString();
  write(d);
  return { ok: true, due: n, names: keys.slice(0, 20) };
}

function snapshot() {  const d = read();
  const list = Object.keys(d.sites).map(function (k) {
    const r = d.sites[k];
    return {
      name: r.name, api: r.api, status: r.status || 'on',
      score: scoreOf(r), okRuns: r.okRuns || 0, runs: (r.runs || []).length,
      failStreak: r.failStreak || 0, lastAt: r.lastAt, lastWhy: r.lastWhy || '',
      retryAt: retryAtOf(r),
      coolMin: Math.round(cooldownMsOf(r) / 60000),
      lastGot: (r.runs && r.runs.length) ? r.runs[r.runs.length - 1].got : null
    };
  }).sort(function (a, b) { return b.score - a.score; });
  return { ok: true, updatedAt: d.updatedAt, offStreak: d.offStreak || OFF_STREAK, keepRuns: d.keepRuns || KEEP_RUNS,
    total: list.length, off: list.filter(function (x) { return x.status === 'off'; }).length, sites: list };
}

module.exports = { FILE, record, rank, filterActive, setStatus, markDue, snapshot, scoreOf, statusOf, retryAtOf, isDueForRetry, completenessOf, cooldownMsOf, OFF_STREAK, KEEP_RUNS, OFF_COOLDOWN_MS, OFF_COOLDOWN_TIERS_MIN };
