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
const DIGEST_FILE = path.join(DATA, 'alerts-digest.json');     // 1.7.148：活跃告警台账 + 摘要队列 + 上次摘要时刻

const LEVELS = { critical: 0, warn: 1, info: 2 };
/* 1.7.89（台账 #161 / 清单 61）：外发域名白名单。空表 = 全拒（安全默认），
   本机回环始终允许；只允许 https，明文 http 要 allowHttp 显式打开。 */
const DEFAULTS = { enabled: false, minLevel: 'critical', webhookUrl: '', dedupeMin: 30, digestMin: 30, recoverNotify: true, allowHosts: [], allowHttp: false };

/* 演练/自检类告警不对外发：source-play-fail 演练、自检 smoke 都会造 warn，
   这类是"我们自己按响的铃"，推给他只会变成噪音。 */
function isDrill(a) {
  const t = String(a.detail || '') + ' ' + String(a.code || '') + ' ' + String(a.source || '');
  return /演练|drill|自检|selftest|smoke/i.test(t);
}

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
  next.digestMin = Math.max(0, Math.min(1440, Number(next.digestMin) === undefined ? DEFAULTS.digestMin : Number(next.digestMin)));
  next.recoverNotify = next.recoverNotify === undefined ? DEFAULTS.recoverNotify : !!next.recoverNotify;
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
/* 1.7.190d 告警自愈关单：指标回到正常后把注入的告警摘掉，
   否则面板会长期挂着「已经不存在的问题」（比如日志早已清理还在报 44MB）。
   只处理注入类（source 非 report 的本地隐患），不动设备上报链路。 */
function resolve(codes, why) {
  const want = new Set((Array.isArray(codes) ? codes : [codes]).map(function (c) { return String(c || ''); }).filter(Boolean));
  if (!want.size) return { ok: true, closed: 0 };
  const arr = readInjected();
  const keep = [];
  const closed = [];
  arr.forEach(function (x) {
    if (x && want.has(String(x.code))) closed.push(x.code);
    else keep.push(x);
  });
  if (closed.length) {
    jwrite(INJECT_FILE, keep.slice(0, INJECT_KEEP));
    try { require('./vod-journal').record('alert-resolved', { codes: closed, why: String(why || '指标恢复') }); } catch (e) {}
  }
  return { ok: true, closed: closed.length, codes: closed };
}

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

/* 1.7.148 告警收敛。改之前实测到的病：client-play-fail 在 12:34–12:42 每分钟推一条连推 9 条，
   而 alerts-state.json 里 sentAt 却是空的——去重键是"纯 code"，multiple 设备/多轮复检会互相把键
   洗掉，等于没去重。
   现在的分层：
     critical  → 立刻推；键 = code@主机，dedupeMin 内同键只推一次
     warn      → 不逐条推，进摘要队列，每 digestMin 分钟合成一条「几类 / 共几次」
     info      → 只进面板
     演练/自检 → 一律不外发（isDrill）
     恢复      → 上一轮在台账里、这一轮消失 → 合并推一条「已恢复」
*/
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
  const digestMs = Math.max(0, Number(cfg.digestMin || 0)) * 60 * 1000;
  const minOrder = LEVELS[cfg.minLevel];
  const host = os.hostname();
  const dig = jread(DIGEST_FILE, {}) || {};
  const active = (dig.active && typeof dig.active === 'object') ? dig.active : {};
  const queue = (dig.queue && typeof dig.queue === 'object') ? dig.queue : {};
  /* 1.7.151 告警去重记账：每类 warn 已经推到哪个次数（notified[code].n）。
     只有「新出现」或「次数真的增加」才重新入队，持续存在的老告警不再每轮重复推。 */
  const notified = (dig.notified && typeof dig.notified === 'object') ? dig.notified : {};
  let lastDigestAt = Number(dig.lastDigestAt) || 0;

  const all = (graded.deduped || []).filter(function (a) { return a && a.code && !isDrill(a); });
  /* gradeAlerts 聚合时会把累计次数抹平成 1，摘要里的"共 N 次"要从原始注入表取真值 */
  const injCount = {};
  readInjected().forEach(function (x) { if (x && x.code) injCount[String(x.code)] = Number(x.n) || 1; });
  const present = {};
  const critDue = [];

  all.forEach(function (a) {
    const code = String(a.code).slice(0, 40);
    present[code] = true;
    const at = Number(a.lastAt || a.firstAt || now) || now;
    if (active[code]) {
      active[code].lastAt = Math.max(Number(active[code].lastAt) || 0, at);
      if (a.level === 'critical') active[code].level = 'critical';
    } else {
      active[code] = { level: a.level === 'critical' ? 'critical' : (a.level === 'warn' ? 'warn' : 'info'), firstAt: at, lastAt: at };
    }
    if (a.level === 'critical') {
      if (LEVELS.critical <= minOrder) {
        const key = code + '@' + host;
        const last = Number(sentAt[key] || 0);
        if (!last || now - last >= dedupeMs) critDue.push(a);
      }
    } else if (a.level === 'warn') {
      /* 1.7.151 止「告警乱发」：以前每轮都把还在持续的老 warn 重新塞回队列，摘要发出、队列清空后
         下一轮又塞回来 → 同一条 mem-high 每 30 分钟推一次飞书，没完没了。
         现在看累计次数 curN：只有没推过（新出现）或 curN 比上次推过的次数大，才按增量入队；
         没增量的持续告警只在面板显示，不再外发。恢复后清账，下次再犯重新通知。 */
      const curN = Math.max(Number(a.count) || 0, Number(injCount[code]) || 0, Number(a.n) || 1);
      const seen = notified[code] ? (Number(notified[code].n) || 0) : 0;
      if (curN > seen) {
        const q = queue[code] || { n: 0, firstAt: at, lastAt: at, total: curN };
        q.n = Math.max(Number(q.n) || 0, curN - seen);
        q.total = Math.max(Number(q.total) || 0, curN);
        q.lastAt = Math.max(Number(q.lastAt) || 0, at);
        q.firstAt = Math.min(Number(q.firstAt) || at, at);
        queue[code] = q;
      }
    }
  });

  /* 恢复：上一轮在台账、这一轮没出现 */
  const recovered = [];
  Object.keys(active).forEach(function (code) {
    if (present[code]) return;
    if (cfg.recoverNotify) recovered.push({ code: code, firstAt: active[code].firstAt });
    delete active[code];
    delete queue[code];
    delete notified[code];
  });

  let sent = 0;
  const pushOut = async function (text, meta) {
    const r = await postJson(cfg.webhookUrl, shapeFor(cfg.webhookUrl, text));
    recordOutbox(Object.assign({ at: Date.now(), ok: !!r.ok, status: r.status || 0, error: r.error || '', body: r.body || '' }, meta));
    if (r.ok) sent += 1;
    return !!r.ok;
  };

  /* 1) critical 逐条 */
  for (const a of critDue.slice(0, 8)) {
    const ok = await pushOut(textOf(a), { kind: 'alert', code: String(a.code).slice(0, 40), level: 'critical' });
    if (ok) sentAt[String(a.code).slice(0, 40) + '@' + host] = Date.now();
  }

  /* 2) 恢复：合并一条 */
  if (recovered.length) {
    const lines = recovered.slice(0, 10).map(function (x) {
      const mins = Math.max(0, Math.round((now - (Number(x.firstAt) || now)) / 60000));
      return '- ' + x.code + '（持续约 ' + mins + ' 分钟）';
    });
    const txt = '【鸿汇影·恢复】' + recovered.length + ' 项告警已恢复\n' + lines.join('\n') +
      (recovered.length > 10 ? '\n…另有 ' + (recovered.length - 10) + ' 项' : '') +
      '\n时间：' + new Date(now).toLocaleString('zh-CN', { hour12: false }) + '\n主机：' + host;
    const ok = await pushOut(txt, { kind: 'recover', code: 'recover', level: 'info' });
    if (ok) recovered.forEach(function (x) { delete sentAt[String(x.code) + '@' + host]; });
  }

  /* 3) warn 摘要：到点且队列非空才发一条 */
  const qCodes = Object.keys(queue);
  if (digestMs > 0 && qCodes.length && (now - lastDigestAt >= digestMs)) {
    const items = qCodes.map(function (c) { return { code: c, n: Number(queue[c].n) || 1 }; });
    const totalN = items.reduce(function (s, x) { return s + x.n; }, 0);
    items.sort(function (a, b) { return b.n - a.n; });
    const span = Math.max(1, Math.round((now - (lastDigestAt || now - digestMs)) / 60000));
    const lines = items.slice(0, 8).map(function (x) { return '- ' + x.code + '：' + x.n + ' 次'; });
    const txt = '【鸿汇影·汇总】近 ' + span + ' 分钟 ' + items.length + ' 类告警 · 共 ' + totalN + ' 次\n' +
      lines.join('\n') + (items.length > 8 ? '\n…另有 ' + (items.length - 8) + ' 类' : '') +
      '\n（单条不单独推送，详情看运维面板）\n时间：' + new Date(now).toLocaleString('zh-CN', { hour12: false }) + '\n主机：' + host;
    const ok = await pushOut(txt, { kind: 'digest', code: 'digest', level: 'warn' });
    if (ok) {
      lastDigestAt = now;
      /* 已推次数记账：下次只有比这个数更大才再推 */
      Object.keys(queue).forEach(function (k) {
        const q = queue[k];
        const prev = notified[k] ? (Number(notified[k].n) || 0) : 0;
        notified[k] = { n: Math.max(prev + (Number(q.n) || 1), Number(q.total) || 0), at: now };
        delete queue[k];
      });
    }
  }

  if (!lastDigestAt) lastDigestAt = now;

  /* 只留最近 7 天，避免状态文件无限长 */
  const keepAfter = now - 7 * 24 * 3600 * 1000;
  Object.keys(sentAt).forEach(function (k) { if (Number(sentAt[k] || 0) < keepAfter) delete sentAt[k]; });
  Object.keys(notified).forEach(function (k) { if ((Number(notified[k] && notified[k].at) || 0) < keepAfter) delete notified[k]; });
  const maxAt = Math.max(lastSeenAt, ...(graded.deduped || []).map(function (a) { return Number(a.lastAt || 0); }), now - 1000);
  lastSeenAt = maxAt;
  jwrite(STATE_FILE, { lastSeenAt: lastSeenAt, at: Date.now(), sentAt: sentAt });
  jwrite(DIGEST_FILE, { active: active, queue: queue, notified: notified, lastDigestAt: lastDigestAt, at: now });
  return { sent: sent, due: critDue.length, recovered: recovered.length, queued: Object.keys(queue).length };
}

function start(intervalMs) {
  if (timer) return false;
  timer = setInterval(function () { dispatchOnce().catch(function () {}); }, Math.max(30000, Number(intervalMs || 60 * 1000)));
  try { timer.unref && timer.unref(); } catch (e) {}
  return true;
}

module.exports = { list, config, saveConfig, sendTest, dispatchOnce, start, push, resolve };


