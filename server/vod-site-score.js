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

/* 按健康度倒序排：好站先跑，坏站靠后；不改变清单里的其它字段 */
function rank(sites) {
  const d = read();
  return (sites || []).slice().sort(function (a, b) {
    const ra = d.sites[keyOf(a)] || null;
    const rb = d.sites[keyOf(b)] || null;
    const sa = ra ? scoreOf(ra) : 50;   /* 没跑过的站排中间，先给机会 */
    const sb = rb ? scoreOf(rb) : 50;
    return sb - sa;
  });
}

/* 采集前过滤：status=off 的站默认跳过；但过了冷却期（默认 6 小时）会放出来复检一次，
   复检成功自动回 on，失败继续 off 并重新计时 —— 否则下线的站永远没机会恢复。 */
const OFF_COOLDOWN_MS = (function () {
  const m = Number(process.env.KH_SITE_OFF_COOLDOWN_MIN);
  return (isFinite(m) && m > 0 ? m : 360) * 60 * 1000;
})();

function retryAtOf(rec) {
  if (!rec || rec.status !== 'off') return null;
  const t = Date.parse(rec.lastAt || '');
  return isFinite(t) ? new Date(t + OFF_COOLDOWN_MS).toISOString() : new Date(0).toISOString();
}

function isDueForRetry(rec, now) {
  if (!rec || rec.status !== 'off') return false;
  const t = Date.parse(rec.lastAt || '');
  return !isFinite(t) || ((now || Date.now()) - t) >= OFF_COOLDOWN_MS;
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

function snapshot() {
  const d = read();
  const list = Object.keys(d.sites).map(function (k) {
    const r = d.sites[k];
    return {
      name: r.name, api: r.api, status: r.status || 'on',
      score: scoreOf(r), okRuns: r.okRuns || 0, runs: (r.runs || []).length,
      failStreak: r.failStreak || 0, lastAt: r.lastAt, lastWhy: r.lastWhy || '',
      retryAt: retryAtOf(r),
      lastGot: (r.runs && r.runs.length) ? r.runs[r.runs.length - 1].got : null
    };
  }).sort(function (a, b) { return b.score - a.score; });
  return { ok: true, updatedAt: d.updatedAt, offStreak: d.offStreak || OFF_STREAK, keepRuns: d.keepRuns || KEEP_RUNS,
    total: list.length, off: list.filter(function (x) { return x.status === 'off'; }).length, sites: list };
}

module.exports = { FILE, record, rank, filterActive, setStatus, snapshot, scoreOf, statusOf, retryAtOf, isDueForRetry, OFF_STREAK, KEEP_RUNS, OFF_COOLDOWN_MS };
