/* 告警中心：把「只在接口里有、没人看见」的告警变成能看、能确认、能外发的通道。
   组成三块：
   1) list()       —— 聚合 health-monitor 的快照与最近告警，按 critical/warn/info 分级去重
   2) config 读写   —— 开关、最低外发级别、Webhook 地址、去重窗（落 server/data/alerts-config.json）
   3) dispatch()   —— 定时把「新出现且达到最低级别」的告警推给 Webhook，结果留痕在 alerts-outbox.json
   约束：不自动恢复任何发版行为，只做通知；外发失败只记录，不影响中枢运行。 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(__dirname, 'data');
const CFG_FILE = path.join(DATA, 'alerts-config.json');
const CFG_SEED = [path.join(DATA, 'alerts-config.default.json'),
  path.join(__dirname, 'seed', 'alerts-config.default.json')]
  .find(function (p) { try { return fs.existsSync(p); } catch (e) { return false; } }) || path.join(DATA, 'alerts-config.default.json');   // 出厂配置：新装客户机首次启动时落成 CFG_FILE
const STATE_FILE = path.join(DATA, 'alerts-state.json');
const OUTBOX_FILE = path.join(DATA, 'alerts-outbox.json');
const INJECT_FILE = path.join(DATA, 'alerts-injected.json');   // 问题上报链路喂进来的告警
const INJECT_KEEP = 120;

const LEVELS = { critical: 0, warn: 1, info: 2 };
/* 1.7.89（台账 #161 / 清单 61）：外发域名白名单。空表 = 全拒（安全默认），
   本机回环始终允许；只允许 https，明文 http 要 allowHttp 显式打开。 */
const DEFAULTS = { enabled: false, minLevel: 'critical', webhookUrl: '', dedupeMin: 30, allowHosts: [], allowHttp: false };

function normHosts(v) {
  const out = [];
  (Array.isArray(v) ? v : String(v || '').split(/[\r\n,，;；]+/)).forEach(function (x) {
    const h = String(x || '').trim().toLowerCase();
    if (h && out.indexOf(h) < 0 && out.length < 32) out.push(h.slice(0, 80));
  });
  return out;
}
/* 与前端 KHP2.hostAllowed 同一口径，服务端自己实现一份，避免依赖前端模块 */
function hostAllowed(url, hosts, allowHttp) {
  const s = String(url || '').trim();
  if (!s) return { ok: false, error: '地址为空' };
  let u;
  try { u = new URL(s); } catch (e) { return { ok: false, error: '地址不合法' }; }
  const host = String(u.hostname || '').toLowerCase();
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (u.protocol !== 'https:' && !loopback && !allowHttp) return { ok: false, error: '非 https，且未允许明文外发' };
  const list = normHosts(hosts);
  if (!list.length) return loopback ? { ok: true, host: host, loopback: true } : { ok: false, error: '白名单为空（安全默认全拒）' };
  for (let i = 0; i < list.length; i++) {
    const rule = list[i];
    if (rule === host) return { ok: true, host: host, rule: rule };
    if (rule.indexOf('*.') === 0) {
      const suffix = rule.slice(1);
      if (host.length > suffix.length && host.slice(-suffix.length) === suffix) return { ok: true, host: host, rule: rule };
    }
  }
  return { ok: false, error: '域名不在白名单：' + host };
}

function ensureDir() { try { fs.mkdirSync(DATA, { recursive: true }); } catch (e) {} }
function jread(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }
function jwrite(p, v) { ensureDir(); try { fs.writeFileSync(p, JSON.stringify(v, null, 2), 'utf8'); return true; } catch (e) { return false; } }

function config() {
  /* 1.7.145：客户版出厂配置。客户机自带中枢，错误在本机就收下，再由本地中枢直接推飞书群——
     飞书 Webhook 是出站请求，不需要我们有公网入口。装好即生效，不用客户配任何东西。
     只做兜底：用户在本机改过 alerts-config.json 就以用户的为准。 */
  let base = jread(CFG_FILE, null);
  if (!base || typeof base !== 'object') {
    const seed = jread(CFG_SEED, null);
    if (seed && typeof seed === 'object') {
      try { jwrite(CFG_FILE, seed); } catch (e) {}
      base = seed;
    }
  }
  const merged = Object.assign({}, DEFAULTS, base || {});
  return Object.assign(merged, { allowHosts: normHosts(merged.allowHosts) });
}
function saveConfig(patch) {
  const next = Object.assign({}, config(), patch || {});
  next.webhookUrl = String(next.webhookUrl || '').trim();
  next.minLevel = LEVELS[next.minLevel] !== undefined ? next.minLevel : DEFAULTS.minLevel;
  next.dedupeMin = Math.max(1, Math.min(1440, Number(next.dedupeMin) || DEFAULTS.dedupeMin));
  next.allowHosts = normHosts(next.allowHosts);
  next.allowHttp = !!next.allowHttp;
  jwrite(CFG_FILE, next);
  return next;
}

/* 聚合：优先用 healthMonitor 的实时与最近告警，拿不到就返回空壳而不是报错 */
function readInjected() {
  const arr = jread(INJECT_FILE, []);
  return Array.isArray(arr) ? arr : [];
}
/* 外部告警入口：同 code 合并，保留首次/最近时间与累计次数；
   问题上报的跨设备高频错误由此进入告警中心，Webhook 才会真的响。 */
function push(items) {
  const now = Date.now();
  const arr = readInjected();
  let changed = 0;
  (items || []).forEach(function (a) {
    if (!a || !a.code) return;
    const code = String(a.code).slice(0, 40);
    const lastAt = Number(a.lastAt || a.lastSeen || now) || now;
    const hit = arr.find(function (x) { return x.code === code; });
    if (hit) {
      hit.n = (hit.n || 1) + 1;
      hit.lastAt = Math.max(Number(hit.lastAt) || 0, lastAt);
      if (a.detail) hit.detail = String(a.detail).slice(0, 160);
      if (a.level === 'critical' || (a.level === 'warn' && hit.level !== 'critical')) hit.level = a.level;
      changed += 1;
    } else {
      arr.unshift({ level: a.level === 'critical' ? 'critical' : (a.level === 'warn' ? 'warn' : 'info'),
        code: code, detail: String(a.detail || '').slice(0, 160),
        firstAt: lastAt, lastAt: lastAt, n: 1, source: a.source || 'report' });
      changed += 1;
    }
  });
  if (changed) jwrite(INJECT_FILE, arr.slice(0, INJECT_KEEP));
  return { ok: true, changed: changed, total: arr.length };
}

function list() {
  let snap = {};
  let recent = [];
  let graded = { levels: { critical: [], warn: [], info: [] }, total: 0, healthy: true, deduped: [] };
  try { snap = require('./health-monitor').snapshot(); } catch (e) { snap = {}; }
  try { recent = require('./health-monitor').recent(120); } catch (e) { recent = []; }
  try { graded = require('./devops').gradeAlerts((snap.alerts || []).concat(recent, readInjected()), {}); } catch (e) {}
  const cfg = config();
  const outbox = jread(OUTBOX_FILE, []).slice(0, 12);
  return {
    ok: true,
    at: new Date().toISOString(),
    health: {
      cpu: snap.cpu, mem: snap.mem, diskFreeMB: snap.diskFreeMB, uptimeSec: snap.uptimeSec,
      ok: snap.ok !== false
    },
    totals: {
      critical: graded.levels.critical.length,
      warn: graded.levels.warn.length,
      info: graded.levels.info.length,
      total: graded.total,
      healthy: graded.healthy
    },
    alerts: graded.deduped || [],
    config: cfg,
    outbox: outbox
  };
}

/* 发一条 Webhook。用 http/https 原生模块，避免依赖 fetch 在 Electron 下不可用 */
function postJson(url, payload, timeoutMs) {
  return new Promise(function (resolve) {
    let u;
    try { u = new URL(url); } catch (e) { resolve({ ok: false, error: '地址不合法' }); return; }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'User-Agent': 'HongHub-DevOps/1.0' },
      timeout: timeoutMs || 8000
    }, function (res) {
      let txt = '';
      res.on('data', function (c) { if (txt.length < 2048) txt += c; });
      res.on('end', function () { resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: txt.slice(0, 300) }); });
    });
    req.on('timeout', function () { req.destroy(new Error('超时')); });
    req.on('error', function (e) { resolve({ ok: false, error: e.message }); });
    req.write(body);
    req.end();
  });
}

/* 1.7.145：不同 IM 的 Webhook 报文格式不一样，塞同一种 body 过去只会 400。
   飞书群机器人要 msg_type/content，企业微信群机器人要 msgtype/text.content，
   其它（自建网关）沿用老的扁平结构。 */
function shapeFor(url, text) {
  let host = '';
  try { host = new URL(String(url || '')).hostname.toLowerCase(); } catch (e) { host = ''; }
  if (host.indexOf('feishu.cn') >= 0 || host.indexOf('larksuite') >= 0) {
    return { msg_type: 'text', content: { text: String(text || '') } };
  }
  if (host.indexOf('qyapi.weixin.qq.com') >= 0) {
    return { msgtype: 'text', text: { content: String(text || '') } };
  }
  return { text: String(text || '') };
}

function recordOutbox(entry) {
  const arr = jread(OUTBOX_FILE, []);
  arr.unshift(entry);
  jwrite(OUTBOX_FILE, arr.slice(0, 60));
}

function textOf(a) {
  return '【鸿汇影·' + (a.level === 'critical' ? '严重' : a.level === 'warn' ? '警告' : '提示') + '】' +
    (a.code || '未命名告警') + '\n' + (a.detail || '') + '\n时间：' + new Date(a.lastAt || Date.now()).toLocaleString('zh-CN', { hour12: false }) +
    '\n主机：' + os.hostname();
}

/* 手动测试：忽略开关与级别，直接发一条样例。白名单照旧生效——测试也不能绕过外发边界 */
async function sendTest(urlOverride) {
  const cfg = config();
  const url = String(urlOverride || cfg.webhookUrl || '').trim();
  if (!url) return { ok: false, error: '还没填 Webhook 地址' };
  const gate = hostAllowed(url, cfg.allowHosts, cfg.allowHttp);
  if (!gate.ok) {
    recordOutbox({ at: Date.now(), kind: 'test', url: url.replace(/\/\/[^/]+\//, '//***/'), ok: false, status: 0, error: '白名单拒绝：' + gate.error, body: '' });
    return { ok: false, error: '白名单拒绝：' + gate.error, host: gate.host || '' };
  }
  const payload = shapeFor(url, '【鸿汇影·测试】告警通道联通性测试\n主机：' + os.hostname());
  const r = await postJson(url, payload);
  recordOutbox({ at: Date.now(), kind: 'test', url: url.replace(/\/\/[^/]+\//, '//***/'), ok: !!r.ok, status: r.status || 0, error: r.error || '', body: r.body || '' });
  return Object.assign({ url: url.replace(/\/\/[^/]+\//, '//***/') }, r);
}

/* 定时派发：只在 critical/warn 达到「最低外发级别」时才推，且同 code 在去重窗内只推一次 */
let timer = null;
let stateCache = jread(STATE_FILE, {}) || {};
let lastSeenAt = Number(stateCache.lastSeenAt) || 0;
/* 1.7.145 修：以前去重靠「告警自身时间戳 > 上次水位」，而 gradeAlerts 每轮会把聚合项的
   lastAt 重新盖成当前时间，于是同一条 client-* 告警每分钟重推一次（实测 9 条/9 分钟）。
   改为按 code 记「上次成功发送时刻」，与告警时间戳解耦。 */
let sentAt = Object.assign({}, stateCache.sentAt || {});

async function dispatchOnce() {
  const cfg = config();
  if (!cfg.enabled || !cfg.webhookUrl) return { sent: 0, skipped: '未启用或无地址' };
  const gate = hostAllowed(cfg.webhookUrl, cfg.allowHosts, cfg.allowHttp);
  if (!gate.ok) {
    recordOutbox({ at: Date.now(), kind: 'alert', code: 'webhook-blocked', level: 'warn', ok: false, status: 0, error: '白名单拒绝：' + gate.error, body: '' });
    return { sent: 0, skipped: '白名单拒绝：' + gate.error };
  }
  let graded;
  try {
    graded = require('./devops').gradeAlerts(
      (require('./health-monitor').snapshot().alerts || [])
        .concat(require('./health-monitor').recent(120), readInjected()), {});
  }
  catch (e) { return { sent: 0, skipped: '取不到告警' }; }
  const now = Date.now();
  const dedupeMs = cfg.dedupeMin * 60 * 1000;
  const minOrder = LEVELS[cfg.minLevel];
  const due = (graded.deduped || []).filter(function (a) {
    if (LEVELS[a.level] > minOrder) return false;
    const code = String(a.code || '');
    if (!code) return false;
    const last = Number(sentAt[code] || 0);
    if (last && now - last < dedupeMs) return false;   // 去重窗内已推过
    return true;
  });
  let sent = 0;
  for (const a of due.slice(0, 10)) {
    const r = await postJson(cfg.webhookUrl, shapeFor(cfg.webhookUrl, textOf(a)));
    recordOutbox({ at: Date.now(), kind: 'alert', code: a.code, level: a.level, ok: !!r.ok, status: r.status || 0, error: r.error || '', body: r.body || '' });
    if (r.ok) {
      sent += 1;
      sentAt[String(a.code || '')] = Date.now();
    }
  }
  /* 只留最近 7 天，避免状态文件无限长 */
  const keepAfter = now - 7 * 24 * 3600 * 1000;
  Object.keys(sentAt).forEach(function (k) { if (Number(sentAt[k] || 0) < keepAfter) delete sentAt[k]; });
  const maxAt = Math.max(lastSeenAt, ...(graded.deduped || []).map(function (a) { return Number(a.lastAt || 0); }), now - 1000);
  lastSeenAt = maxAt;
  jwrite(STATE_FILE, { lastSeenAt: lastSeenAt, at: Date.now(), sentAt: sentAt });
  return { sent: sent, due: due.length };
}

function start(intervalMs) {
  if (timer) return false;
  timer = setInterval(function () { dispatchOnce().catch(function () {}); }, Math.max(30000, Number(intervalMs || 60 * 1000)));
  try { timer.unref && timer.unref(); } catch (e) {}
  return true;
}

module.exports = { list, config, saveConfig, sendTest, dispatchOnce, start, push };


