'use strict';
/* 开鸿设备一键推送升级 + 远程排障（中枢 hdc 通道）
   背景：开鸿系统只有 APK 安装器、没有 HAP 安装界面，第三方 App 也没有 INSTALL_BUNDLE 权限，
   所以鸿汇影在设备上没法自己装自己的新 HAP。中枢跑在电脑上，电脑能通过局域网 hdc 连到设备，
   由中枢来干这件事最顺：自动认出同网的开鸿设备 IP → 找到它的 hdc 端口（重启后端口会变，自动扫）
   → hdc install -r 覆盖安装 HAP（不清数据）→ 启动 App → 回报前后版本。

   支持两个包（可共存）：
     customer → 正式版 com.honghub.harmony       dist/HongHubMovie.hap
     dev      → 调试版 com.honghub.harmony.dev   dist/HongHubMovie-dev.hap
   mode= customer | dev | both

   另带“远程排障”：一键对设备截屏 + 抓 App 运行日志，回传到设备面板里直接看。

   入口（均仅 DEV_MODE 开放）：
     POST /api/devices/hap-push                { ip?, mode? }   → { ok, jobId }
     GET  /api/devices/hap-push/status?id=                        → 任务进度（步骤日志）
     GET  /api/devices/hap-push/info                              → hdc 是否可用 / 候选设备 / 待推包信息
     POST /api/devices/diag-capture            { ip? }            → { ok, jobId }
     GET  /api/devices/diag-capture/status?id=                    → 排障任务（含截图 dataURL 与日志）
   设备 IP 从哪来：任何带鸿汇影/开鸿 UA 的请求打到中枢时记一笔（App 每 60 秒轮询队列，很快就能学到）；
   也可以由页面手动填 IP。端口先试上次成功后缓存的，不行再把这台机器的端口扫一遍找 hdc。 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'hap-push.json');
const DIAG_DIR = path.join(DATA_DIR, 'device-diag');
const DIAG_PACK_DIR = path.join(DATA_DIR, 'diag-packs');
const ABILITY = 'EntryAbility';
const STATE_TTL_MS = 30 * 24 * 3600 * 1000;   // 30 天内打过中枢的设备 IP 仍算候选
const ONLINE_MS = 150 * 1000;                 // 心跳/请求 150 秒内算在线（App 每 60 秒心跳一次）
const LAN_SCAN_PORTS = String(process.env.KH_HDC_SCAN_PORTS || '10178,8710,5555')
  .split(',').map((x) => Number(String(x).trim())).filter((n) => n > 0 && n < 65536);
let lastLanScan = null;

const PACKAGES = {
  customer: { key: 'customer', label: '正式版', bundle: 'com.honghub.harmony', hap: path.join(ROOT, 'dist', 'HongHubMovie.hap') },
  dev:      { key: 'dev',      label: '调试版', bundle: 'com.honghub.harmony.dev', hap: path.join(ROOT, 'dist', 'HongHubMovie-dev.hap') }
};
const DEFAULT_BUNDLE = PACKAGES.customer.bundle;

/* ---------------- 状态（候选设备 + 上次推送结果） ---------------- */
let state = { devices: {}, lastJob: null };
let saveTimer = null;

function loadState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (j && typeof j === 'object') {
      state = { devices: (j.devices && typeof j.devices === 'object') ? j.devices : {}, lastJob: j.lastJob || null };
      lastLanScan = j.lastLanScan || null;
    }
  } catch (e) { /* 第一次跑没有文件，正常 */ }
}
function saveState(now) {
  const doSave = () => {
    saveTimer = null;
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(Object.assign({}, state, { lastLanScan: lastLanScan }), null, 2)); } catch (e) { /* 只读环境不影响推送本身 */ }
  };
  if (now) { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } doSave(); return; }
  if (saveTimer) return;
  saveTimer = setTimeout(doSave, 5000);
  try { saveTimer.unref && saveTimer.unref(); } catch (e) {}
}
loadState();

/* ---------------- 小工具 ---------------- */
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function normIp(x) {
  let s = String(x || '').trim();
  if (s.indexOf('::ffff:') === 0) s = s.slice(7);
  return s;
}
function isLanIp(ip) {
  if (!net.isIPv4(ip)) return false;
  const p = ip.split('.').map(Number);
  if (p[0] === 10) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  return false;
}

/* ---------------- hdc 定位 ---------------- */
function findHdc() {
  const win = process.platform === 'win32';
  const exe = win ? 'hdc.exe' : 'hdc';
  const explicit = process.env.KH_HDC;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = os.homedir();
  const bases = [
    process.env.OH_SDK_HOME, process.env.OHOS_SDK_HOME, process.env.HOS_SDK_HOME, process.env.OH_TOOLCHAIN,
    path.join(home, 'Desktop', '软件开发工具', 'command-line-tools'),
    path.join(home, 'Desktop', 'command-line-tools'),
    path.join(home, 'command-line-tools'),
    path.join('/opt', 'ohos', 'command-line-tools'),
    path.join(home, 'AppData', 'Local', 'Huawei', 'Sdk', 'command-line-tools'),
    path.join(home, 'AppData', 'Local', 'OpenHarmony', 'Sdk')
  ].filter(Boolean);
  for (const base of bases) {
    const sdkDir = path.join(base, 'sdk');
    let versions = [];
    try { versions = fs.readdirSync(sdkDir); } catch (e) {}
    for (const v of versions.sort().reverse()) {
      const p = path.join(sdkDir, v, 'toolchains', exe);
      if (fs.existsSync(p)) return p;
    }
    for (const p of [path.join(base, 'toolchains', exe), path.join(sdkDir, 'toolchains', exe)]) {
      if (fs.existsSync(p)) return p;
    }
  }
  /* 最后才用 PATH 找：Windows 上 where 输出是控制台代码页（GBK），Node 按 UTF-8 读会把中文路径读成乱码；
     先查已知安装路径（上面）即可命中。Linux/macOS 的 which 输出 UTF-8，无此问题。 */
  const probe = spawnSync(win ? 'where' : 'which', [exe], { encoding: 'buffer', timeout: 4000, windowsHide: true });
  if (!probe.error && probe.status === 0 && probe.stdout) {
    const raw = win ? new TextDecoder('gbk').decode(probe.stdout) : probe.stdout.toString('utf8');
    const first = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }
  return '';
}

/* 异步跑一条命令（不阻塞中枢事件循环；之前用 spawnSync 装包时整个看板会卡住几十秒） */
function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child;
    const finish = (code) => {
      if (done) return; done = true;
      resolve({ code: code === undefined ? -1 : code, out: out.trim() });
    };
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) { resolve({ code: -1, out: String((e && e.message) || e) }); return; }
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      out += '\n[超时 ' + Math.round(timeoutMs / 1000) + ' 秒]';
      finish(-2);
    }, timeoutMs || 30000);
    child.stdout.on('data', (d) => { out += String(d); if (out.length > 20000) out = out.slice(-20000); });
    child.stderr.on('data', (d) => { out += String(d); if (out.length > 20000) out = out.slice(-20000); });
    child.on('error', (e) => { clearTimeout(timer); out += String((e && e.message) || e); finish(-1); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === null ? -1 : code); });
  });
}

async function listTargets(hdc) {
  const r = await run(hdc, ['list', 'targets'], 8000);
  return r.out.split(/\r?\n/).map((s) => s.trim())
    .filter((l) => l && !/Empty/i.test(l) && /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(l));
}
async function shellOk(hdc, target) {
  const r = await run(hdc, ['-t', target, 'shell', 'echo KH_HDC_OK'], 8000);
  return /KH_HDC_OK/.test(r.out);
}
async function connectTarget(hdc, ip, port) {
  const want = ip + ':' + port;
  let ts = await listTargets(hdc);
  if (ts.includes(want) && await shellOk(hdc, want)) return want;
  await run(hdc, ['tconn', want], 8000);
  for (let i = 0; i < 8; i++) {
    await sleep(450);
    ts = await listTargets(hdc);
    const hit = ts.find((x) => x === want) || ts.find((x) => x.indexOf(ip + ':') === 0);
    if (hit && await shellOk(hdc, hit)) return hit;
  }
  return '';
}

/* 全端口扫描这台机器的开放 TCP 端口（关着的口立刻回绝，实际很快；过滤口靠 timeout 兜底） */
function scanPorts(ip, opt) {
  opt = opt || {};
  const timeout = opt.timeout || 400;
  const concurrency = opt.concurrency || 1000;
  const MAX = 65535;
  return new Promise((resolve) => {
    const open = [];
    let next = 1, active = 0, finished = false;
    const finishAll = () => { if (!finished) { finished = true; resolve(open.slice().sort((a, b) => a - b)); } };
    const launch = () => {
      while (active < concurrency && next <= MAX) {
        const port = next++;
        active++;
        let settled = false;
        const s = new net.Socket();
        const done = (ok) => {
          if (settled) return; settled = true;
          try { s.destroy(); } catch (e) {}
          active--;
          if (ok) open.push(port);
          if (next <= MAX) launch();
          else if (active === 0) finishAll();
        };
        s.setTimeout(timeout);
        s.once('connect', () => done(true));
        s.once('timeout', () => done(false));
        s.once('error', () => done(false));
        try { s.connect(port, ip); } catch (e) { done(false); }
      }
    };
    launch();
  });
}

function rememberPort(ip, port, extra) {
  const cur = state.devices[ip] || {};
  state.devices[ip] = Object.assign({}, cur, extra || {}, {
    port: Number(port) || cur.port || 0,
    lastSeen: Math.max(Number(cur.lastSeen || 0), (extra && extra.lastSeen) || Date.now())
  });
  saveState();
}
function tcpOpen(ip, port, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const s = new net.Socket();
    const fin = (ok) => {
      if (done) return; done = true;
      try { s.destroy(); } catch (e) {}
      resolve(ok);
    };
    s.setTimeout(timeoutMs || 350);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
    try { s.connect(port, ip); } catch (e) { fin(false); }
  });
}
function lanPrefixes() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    Object.keys(ifs).forEach((k) => {
      (ifs[k] || []).forEach((a) => {
        if (!a || a.family !== 'IPv4' || a.internal) return;
        if (!isLanIp(a.address)) return;
        const p = String(a.address).split('.');
        /* 小网段（/24 常见）按前三段扫；172.16-31 大网也扫 /24 当前段 */
        const pref = p.slice(0, 3).join('.');
        if (out.indexOf(pref) < 0) out.push(pref);
      });
    });
  } catch (e) {}
  return out;
}
/* 1.7.154 局域网自动扫描：对同网段 254 台主机的常见 hdc 端口并发探测，没有缓存 IP 也能自动发现设备 */
async function scanLanHdc(hdc, log) {
  const started = Date.now();
  const prefixes = lanPrefixes();
  const found = [];
  const openTargets = [];
  if (!prefixes.length) { lastLanScan = { at: Date.now(), ms: 0, prefixes: [], ports: LAN_SCAN_PORTS, open: [], found: [], error: '没有局域网网卡' }; return []; }
  const hosts = [];
  prefixes.forEach((pref) => { for (let i = 1; i <= 254; i++) hosts.push(pref + '.' + i); });
  for (const port of LAN_SCAN_PORTS) {
    let idx = 0;
    const worker = async () => {
      while (idx < hosts.length) {
        const ip = hosts[idx++];
        if (await tcpOpen(ip, port, 320)) openTargets.push({ ip: ip, port: port });
      }
    };
    await Promise.all(Array.from({ length: 254 }, () => worker()));
  }
  const seenIp = {};
  for (const o of openTargets) {
    if (seenIp[o.ip]) continue;
    const t = await connectTarget(hdc, o.ip, o.port);
    if (t) {
      seenIp[o.ip] = true;
      rememberPort(o.ip, o.port, { lastSeen: Date.now(), source: 'lan', lastVia: 'lan' });
      found.push(o.ip);
      if (log) log('ok', o.ip + '：局域网扫描发现开鸿设备（hdc ' + t + '）');
    }
  }
  lastLanScan = { at: Date.now(), ms: Date.now() - started, prefixes: prefixes, ports: LAN_SCAN_PORTS, open: openTargets.slice(0, 40), found: found };
  saveState();
  return found;
}

/* 找到并连上某台设备的 hdc 端口：上次缓存的优先，不行再扫 */
async function ensureDevice(hdc, ip, log) {
  const known = state.devices[ip];
  const cachedPort = known && Number(known.port) || 0;
  const remember = (target) => {
    const realPort = Number(String(target).split(':')[1]) || cachedPort || 0;
    rememberPort(ip, realPort, {});
    return target;
  };
  if (cachedPort) {
    log('info', ip + '：先试上次的调试口 ' + cachedPort + ' …');
    const t = await connectTarget(hdc, ip, cachedPort);
    if (t) { remember(t); log('ok', ip + '：已连上 hdc（' + t + '）'); return t; }
    log('info', ip + '：' + cachedPort + ' 连不上（设备重启后端口会变），开始扫端口…');
  } else {
    log('info', ip + '：扫描端口找 hdc 调试口（约十几秒）…');
  }
  const opened = await scanPorts(ip);
  log('info', ip + '：开放端口 ' + (opened.length ? opened.join(', ') : '无'));
  for (const port of opened) {
    const t = await connectTarget(hdc, ip, port);
    if (t) {
      remember(t);
      log('ok', ip + '：已连上 hdc（' + t + '）');
      return t;
    }
  }
  return '';
}

async function readVersion(hdc, target, bundle) {
  const b = bundle || DEFAULT_BUNDLE;
  const r = await run(hdc, ['-t', target, 'shell', 'bm dump -n ' + b], 15000);
  /* bm dump 里前面有一堆空壳条目（versionCode 0 / versionName ""），要挑第一个非空版本号 */
  let v = '', c = '';
  const re = /"versionName"\s*:\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(r.out))) { if (m[1]) { v = m[1]; break; } }
  const re2 = /"versionCode"\s*:\s*(\d+)/g;
  while ((m = re2.exec(r.out))) { if (m[1] && m[1] !== '0') { c = m[1]; break; } }
  return { v, c };
}

/* ---------------- 设备 IP 学习 ---------------- */
function deviceOnline(d, now) {
  const t = Number((d && (d.lastBeatAt || d.lastSeen)) || 0);
  return !!t && (Date.now() - t < ONLINE_MS);
}
function noteClient(req) {
  try {
    const ip = normIp(req && req.socket && req.socket.remoteAddress);
    if (!isLanIp(ip)) return;
    const ua = String((req.headers && req.headers['user-agent']) || '');
    if (!/ArkWeb|OpenHarmony|HarmonyOS|KaihongOS/i.test(ua)) return;
    const cur = state.devices[ip] || {};
    /* 保留心跳带来的型号/版本等字段，只刷新在线时间与 UA */
    state.devices[ip] = Object.assign({}, cur, {
      port: cur.port || 0, lastSeen: Date.now(), ua: String(cur.ua || '').slice(0, 110) || ua.slice(0, 110),
      uaFresh: ua.slice(0, 110), lastVia: 'ua'
    });
    saveState();
  } catch (e) {}
}
/* 1.7.154 设备心跳：App 每 60 秒 POST /api/device/heartbeat。
   带 deviceId / 设备名 / 版本 / 型号 / IP；同一 deviceId 换 IP 时自动顶掉旧 IP。 */
function noteHeartbeat(payload, remoteIp) {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};
    let ip = normIp(p.ip || remoteIp);
    if (!isLanIp(ip)) ip = normIp(remoteIp);
    if (!isLanIp(ip)) return { ok: false, error: 'not a lan ip' };
    const deviceId = String(p.deviceId || '').slice(0, 80);
    if (deviceId) {
      Object.keys(state.devices).forEach((k) => {
        if (k !== ip && state.devices[k] && state.devices[k].deviceId === deviceId) {
          delete state.devices[k];
        }
      });
    }
    const cur = state.devices[ip] || {};
    const now = Date.now();
    state.devices[ip] = Object.assign({}, cur, {
      port: cur.port || 0,
      lastSeen: now,
      lastBeatAt: now,
      deviceId: deviceId || cur.deviceId || '',
      name: String(p.name || p.model || p.marketName || cur.name || '').slice(0, 80),
      model: String(p.model || p.marketName || cur.model || '').slice(0, 80),
      platform: String(p.platform || cur.platform || '').slice(0, 24),
      osVersion: String(p.osVersion || cur.osVersion || '').slice(0, 60),
      appVersion: String(p.appVersion || cur.appVersion || '').slice(0, 40),
      appCode: Number(p.appCode || cur.appCode || 0) || 0,
      ua: String(p.ua || cur.ua || '').slice(0, 160),
      /* 编解码能力表：设备自报「能播什么」，中枢据此判断该给它推哪条线路 */
      codec: (p.codec && typeof p.codec === 'object')
        ? {
          h264: String(p.codec.h264 || '').slice(0, 8),
          hevc: String(p.codec.hevc || '').slice(0, 8),
          vp9: String(p.codec.vp9 || '').slice(0, 8),
          av1: String(p.codec.av1 || '').slice(0, 8),
          mkv: String(p.codec.mkv || '').slice(0, 8)
        }
        : (cur.codec || null),
      lastVia: 'heartbeat',
      source: cur.source || 'heartbeat'
    });
    saveState();
    return { ok: true, ip: ip, online: true, at: now };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
function listDevices() {
  const now = Date.now();
  return Object.keys(state.devices || {})
    .filter((ip) => isLanIp(ip) && state.devices[ip] && (now - Number(state.devices[ip].lastSeen || 0) < STATE_TTL_MS))
    .map((ip) => {
      const d = state.devices[ip] || {};
      const online = deviceOnline(d, now);
      return {
        ip: ip, port: Number(d.port || 0) || 0,
        online: online, status: online ? '在线' : '离线',
        lastSeen: Number(d.lastSeen || 0) || 0,
        lastBeatAt: Number(d.lastBeatAt || 0) || 0,
        deviceId: d.deviceId || '', name: d.name || '', model: d.model || '',
        platform: d.platform || '', osVersion: d.osVersion || '',
        appVersion: d.appVersion || '', appCode: d.appCode || 0,
        source: d.source || d.lastVia || '', ua: d.uaFresh || d.ua || ''
      };
    })
    .sort((a, b) => (Number(b.online) - Number(a.online)) || (b.lastSeen - a.lastSeen));
}

function candidates(manualIp) {
  const list = [];
  const add = (ip) => { ip = normIp(ip); if (isLanIp(ip) && list.indexOf(ip) < 0) list.push(ip); };
  if (manualIp) { add(manualIp); return list; }
  const now = Date.now();
  const all = listDevices();
  const online = all.filter((d) => d.online);
  if (online.length) { online.forEach((d) => add(d.ip)); return list; }
  /* 没在线设备时只回退最近 24 小时内上报过的一台，避免向多台早已离线的旧 IP 盲推 */
  const recent = all.filter((d) => now - d.lastSeen < 24 * 3600 * 1000)[0];
  if (recent) add(recent.ip);
  return list;
}

/* ---------------- 推送任务 ---------------- */
let jobs = {};          // id → job（内存里保留最近 10 个）
let currentJobId = '';
let busy = false;

function newJob() {
  return { id: 'hp' + Date.now().toString(36) + Math.floor(Math.random() * 900 + 100), state: 'running', startedAt: Date.now(), finishedAt: 0, steps: [], devices: [] };
}
function pushLog(job, level, text) {
  job.steps.push({ at: Date.now(), level: level || 'info', text: String(text || '') });
  if (job.steps.length > 120) job.steps = job.steps.slice(-120);
}

function resolveHap(wantPath) {
  let p = wantPath ? String(wantPath) : PACKAGES.customer.hap;
  if (!path.isAbsolute(p)) p = path.join(ROOT, p);
  try {
    const real = fs.realpathSync(p);
    const dist = fs.realpathSync(path.join(ROOT, 'dist'));
    if (real.indexOf(dist + path.sep) !== 0 && real !== dist) return null;   // 只允许推 dist 目录里的包
    return real;
  } catch (e) { return null; }
}

function hapInfo(key) {
  const P = PACKAGES[key || 'customer'] || PACKAGES.customer;
  try {
    const st = fs.statSync(P.hap);
    return { key: P.key, label: P.label, bundle: P.bundle, path: P.hap, name: path.basename(P.hap), size: st.size, mtime: st.mtimeMs };
  } catch (e) { return null; }
}

function modeKeys(mode) {
  const m = String(mode || 'customer').toLowerCase();
  if (m === 'both' || m === 'all') return ['customer', 'dev'];
  if (PACKAGES[m]) return [m];
  return null;
}

function startPush(opt) {
  opt = opt || {};
  if (busy) return { ok: false, error: '已有一个推送任务在跑，等它结束再来' };
  const hdc = findHdc();
  if (!hdc) return { ok: false, error: '这台电脑上没找到 hdc（开鸿 SDK 命令行工具），无法推送' };
  let keys = modeKeys(opt.mode);
  let customHap = '';
  if (!keys) {
    if (opt.hap) { keys = ['customer']; customHap = resolveHap(opt.hap); if (!customHap) return { ok: false, error: '找不到要推送的 HAP 包' }; }
    else return { ok: false, error: 'mode 只能是 customer / dev / both' };
  }
  const plan = [];
  for (const k of keys) {
    const P = PACKAGES[k];
    const hap = (k === 'customer' && customHap) ? customHap : P.hap;
    if (!fs.existsSync(hap)) return { ok: false, error: '找不到要推送的 ' + P.label + ' HAP 包：' + path.basename(hap) + '（dist 目录里没有）' };
    plan.push({ pkg: P, hap: hap });
  }
  const manual = String(opt.ip || '').trim();
  if (manual && !isLanIp(normIp(manual))) return { ok: false, error: '设备 IP 格式不对，应像 192.168.x.x' };
  const ips = candidates(manual);
  const job = newJob();
  jobs[job.id] = job;
  currentJobId = job.id;
  busy = true;
  (async () => {
    try {
      for (const s of plan) {
        const st0 = fs.statSync(s.hap);
        pushLog(job, 'info', '要推送的包：' + s.pkg.label + ' · ' + path.basename(s.hap) + ' · ' + Math.round(st0.size / 1024) + ' KB · 修改时间 ' + new Date(st0.mtimeMs).toLocaleString('zh-CN', { hour12: false }));
      }
      let targets = ips;
      if (!targets.length) {
        /* 还没有心跳/缓存 IP 时：先看 hdc 当前已连设备，再自动扫描局域网常见 hdc 端口（1.7.154） */
        const ts = await listTargets(hdc);
        ts.forEach((t) => { const ip = t.split(':')[0]; if (ips.indexOf(ip) < 0) ips.push(ip); });
        targets = ips;
      }
      if (!targets.length) {
        pushLog(job, 'info', '没有缓存的设备 IP，正在自动扫描局域网找开鸿设备（常见 hdc 端口 ' + LAN_SCAN_PORTS.join('/') + '，约 3–8 秒）…');
        const found = await scanLanHdc(hdc, (lv, tx) => pushLog(job, lv, tx));
        if (found.length) targets = found;
      }
      if (!targets.length) {
        pushLog(job, 'error', '局域网里没扫到开鸿设备：确认设备与这台电脑同一 Wi-Fi、已打开开发者选项里的网络/无线调试，或手动填设备 IP 再推。');
        job.state = 'error'; return;
      }
      pushLog(job, 'info', '候选设备：' + targets.join('、'));
      let okCount = 0;
      for (const ip of targets) {
        const dev = { ip: ip, target: '', packages: [], ok: false, error: '' };
        job.devices.push(dev);
        try {
          const target = await ensureDevice(hdc, ip, (lv, tx) => pushLog(job, lv, tx));
          if (!target) {
            dev.error = '这台设备的 hdc 调试口没开或连不上';
            pushLog(job, 'warn', ip + '：没找到可用的 hdc 调试口（设备可能没开开发者模式/网络调试），跳过');
            continue;
          }
          dev.target = target;
          for (const s of plan) {
            const pk = { key: s.pkg.key, label: s.pkg.label, bundle: s.pkg.bundle, before: null, after: null, ok: false, error: '' };
            dev.packages.push(pk);
            const before = await readVersion(hdc, target, s.pkg.bundle);
            pk.before = before;
            if (before.v) pushLog(job, 'info', ip + '：' + s.pkg.label + '当前装了 ' + before.v + '（#' + before.c + '）');
            else pushLog(job, 'info', ip + '：' + s.pkg.label + '当前没读到已装版本（可能还没装过）');
            pushLog(job, 'info', ip + '：正在推送安装' + s.pkg.label + '（覆盖安装，不清数据）…');
            const ins = await run(hdc, ['-t', target, 'install', '-r', s.hap], 240000);
            if (!(ins.code === 0 && /success/i.test(ins.out))) {
              pk.error = '安装失败：' + ins.out.slice(0, 240);
              pushLog(job, 'error', ip + '：' + pk.error);
              continue;
            }
            pushLog(job, 'ok', ip + '：' + s.pkg.label + '安装成功，正在启动…');
            const st = await run(hdc, ['-t', target, 'shell', 'aa start -a ' + ABILITY + ' -b ' + s.pkg.bundle], 20000);
            await sleep(1200);
            const after = await readVersion(hdc, target, s.pkg.bundle);
            pk.after = after;
            if (/successfully/i.test(st.out) || st.code === 0) pushLog(job, 'ok', ip + '：已启动' + s.pkg.label + (after.v ? ' · 现在版本 ' + after.v + '（#' + after.c + '）' : ''));
            else pushLog(job, 'warn', ip + '：' + s.pkg.label + '安装成功但启动回报异常：' + st.out.slice(0, 160));
            pk.ok = true; okCount++; dev.ok = true;
            if (s.pkg.key === 'customer' && after.v) {
              rememberPort(ip, Number(String(target).split(':')[1]) || 0, { appVersion: after.v, appCode: Number(after.c) || 0 });
            }
          }
        } catch (e) {
          dev.error = String((e && e.message) || e);
          pushLog(job, 'error', ip + '：异常 ' + dev.error);
        }
      }
      if (okCount > 0) { job.state = 'done'; pushLog(job, 'ok', '完成：成功推送 ' + okCount + ' 个包'); }
      else { job.state = 'error'; pushLog(job, 'error', '没有设备推送成功'); }
    } catch (e) {
      job.state = 'error';
      pushLog(job, 'error', '任务异常：' + String((e && e.message) || e));
    } finally {
      job.finishedAt = Date.now();
      busy = false;
      state.lastJob = job;
      saveState(true);
      const ids = Object.keys(jobs);
      if (ids.length > 10) ids.sort((a, b) => jobs[a].startedAt - jobs[b].startedAt).slice(0, ids.length - 10).forEach((k) => { delete jobs[k]; });
    }
  })();
  return { ok: true, jobId: job.id };
}

function getJob(id) {
  if (id && jobs[id]) return jobs[id];
  if (currentJobId && jobs[currentJobId]) return jobs[currentJobId];
  return state.lastJob || null;
}

/* ---------------- 远程排障：截屏 + 抓 App 日志 ---------------- */
let diagJobs = {};
let diagCurrentId = '';
let diagBusy = false;

function startDiag(opt) {
  opt = opt || {};
  if (diagBusy) return { ok: false, error: '已有一个排障任务在跑，等它结束再来' };
  const hdc = findHdc();
  if (!hdc) return { ok: false, error: '这台电脑上没找到 hdc（开鸿 SDK 命令行工具）' };
  const manual = String(opt.ip || '').trim();
  if (manual && !isLanIp(normIp(manual))) return { ok: false, error: '设备 IP 格式不对，应像 192.168.x.x' };
  const job = { id: 'dc' + Date.now().toString(36) + Math.floor(Math.random() * 900 + 100), state: 'running', startedAt: Date.now(), finishedAt: 0, steps: [], result: null };
  diagJobs[job.id] = job;
  diagCurrentId = job.id;
  diagBusy = true;
  (async () => {
    try {
      let ips = candidates(manual);
      if (!ips.length) {
        const ts = await listTargets(hdc);
        ts.forEach((t) => { const ip = t.split(':')[0]; if (ips.indexOf(ip) < 0) ips.push(ip); });
      }
      if (!ips.length) {
        const found = await scanLanHdc(hdc, (lv, tx) => pushLog(job, lv, tx));
        if (found.length) ips = found;
      }
      if (!ips.length) {
        pushLog(job, 'error', '没找到同网的开鸿设备：先在设备上连一次中枢，或手动填设备 IP 再来。');
        job.state = 'error'; return;
      }
      const ip = ips[0];
      pushLog(job, 'info', '排障设备：' + ip);
      const target = await ensureDevice(hdc, ip, (lv, tx) => pushLog(job, lv, tx));
      if (!target) {
        pushLog(job, 'error', ip + '：hdc 调试口没开或连不上');
        job.state = 'error'; return;
      }
      const versions = {};
      for (const k of ['customer', 'dev']) {
        const b = PACKAGES[k].bundle;
        const v = await readVersion(hdc, target, b);
        versions[k] = Object.assign({ bundle: b, label: PACKAGES[k].label }, v);
        pushLog(job, 'info', PACKAGES[k].label + (v.v ? '：' + v.v + '（#' + v.c + '）' : '：未安装'));
      }
      /* 截图 */
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const remoteShot = '/data/local/tmp/kh_diag_' + Date.now() + '.jpeg';
      const shotRes = await run(hdc, ['-t', target, 'shell', 'snapshot_display -f ' + remoteShot], 20000);
      let localShot = '';
      let shotDataUrl = '';
      try { fs.mkdirSync(DIAG_DIR, { recursive: true }); } catch (e) {}
      localShot = path.join(DIAG_DIR, ip + '-' + stamp + '.jpeg');
      const recv = await run(hdc, ['-t', target, 'file', 'recv', remoteShot, localShot], 25000);
      if (fs.existsSync(localShot) && fs.statSync(localShot).size > 1000) {
        shotDataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(localShot).toString('base64');
        pushLog(job, 'ok', '截图成功（' + Math.round(fs.statSync(localShot).size / 1024) + ' KB）');
      } else {
        pushLog(job, 'warn', '截图失败：' + (shotRes.out || recv.out || '未生成文件').slice(0, 160));
      }
      /* 抓日志（两个包各自取最近 120 行） */
      const logs = [];
      for (const k of ['customer', 'dev']) {
        const b = PACKAGES[k].bundle;
        const rp = '/data/app/el2/100/base/' + b + '/haps/entry/files/diag/app.log';
        const r = await run(hdc, ['-t', target, 'shell', 'tail -n 120 ' + rp], 20000);
        const txt = (r.out || '').replace(/\r/g, '');
        if (txt && !/No such file|not found|Permission denied/i.test(txt.slice(0, 120))) {
          logs.push({ key: k, label: PACKAGES[k].label, bundle: b, path: rp, text: txt.slice(-24000) });
          pushLog(job, 'ok', PACKAGES[k].label + '日志：抓到 ' + txt.split('\n').filter(Boolean).length + ' 行');
        } else {
          pushLog(job, 'info', PACKAGES[k].label + '日志：没抓到（没装或没有日志文件）');
        }
      }
      job.result = { ip: ip, target: target, at: Date.now(), versions: versions, shot: shotDataUrl ? { file: localShot, dataUrl: shotDataUrl } : null, logs: logs };
      if (shotDataUrl || logs.length) { job.state = 'done'; pushLog(job, 'ok', '排障完成'); }
      else { job.state = 'error'; pushLog(job, 'error', '截图和日志都没抓到'); }
    } catch (e) {
      job.state = 'error';
      pushLog(job, 'error', '任务异常：' + String((e && e.message) || e));
    } finally {
      job.finishedAt = Date.now();
      diagBusy = false;
      const ids = Object.keys(diagJobs);
      if (ids.length > 6) ids.sort((a, b) => diagJobs[a].startedAt - diagJobs[b].startedAt).slice(0, ids.length - 6).forEach((k) => { delete diagJobs[k]; });
    }
  })();
  return { ok: true, jobId: job.id };
}

function getDiagJob(id) {
  if (id && diagJobs[id]) return diagJobs[id];
  if (diagCurrentId && diagJobs[diagCurrentId]) return diagJobs[diagCurrentId];
  return null;
}

/* 1.7.154 一键诊断包：截屏 + 两包 App 日志 + 版本/设备信息 → server/data/diag-packs/*.zip */
let packBusy = false;
async function createDiagPack(opt) {
  opt = opt || {};
  if (packBusy) throw new Error('已有一个诊断包在生成，请稍等几秒');
  const hdc = findHdc();
  if (!hdc) throw new Error('这台电脑上没找到 hdc，无法生成诊断包');
  const manual = String(opt.ip || '').trim();
  if (manual && !isLanIp(normIp(manual))) throw new Error('设备 IP 格式不对，应像 192.168.x.x');
  packBusy = true;
  const steps = [];
  const work = path.join(DIAG_PACK_DIR, '_work-' + Date.now());
  try {
    let ips = candidates(manual);
    if (!ips.length) {
      const ts = await listTargets(hdc);
      ts.forEach((t) => { const ip = t.split(':')[0]; if (ips.indexOf(ip) < 0) ips.push(ip); });
    }
    if (!ips.length) {
      const found = await scanLanHdc(hdc, (lv, tx) => steps.push(tx));
      if (found.length) ips = found;
    }
    if (!ips.length) throw new Error('没找到同网开鸿设备：确认设备同一 Wi-Fi 并开了网络调试，或手动填设备 IP');
    const ip = ips[0];
    steps.push('诊断设备：' + ip);
    const target = await ensureDevice(hdc, ip, (lv, tx) => steps.push(tx));
    if (!target) throw new Error(ip + '：hdc 调试口没开或连不上');
    fs.mkdirSync(work, { recursive: true });
    const versions = {};
    for (const k of ['customer', 'dev']) {
      const b = PACKAGES[k].bundle;
      const v = await readVersion(hdc, target, b);
      versions[k] = Object.assign({ bundle: b, label: PACKAGES[k].label }, v);
      steps.push(PACKAGES[k].label + (v.v ? '：' + v.v + '（#' + v.c + '）' : '：未安装'));
    }
    /* 截图 */
    const remoteShot = '/data/local/tmp/kh_pack_' + Date.now() + '.jpeg';
    const shotRes = await run(hdc, ['-t', target, 'shell', 'snapshot_display -f ' + remoteShot], 20000);
    const localShot = path.join(work, 'screenshot.jpeg');
    const recv = await run(hdc, ['-t', target, 'file', 'recv', remoteShot, localShot], 25000);
    let hasShot = false;
    if (fs.existsSync(localShot) && fs.statSync(localShot).size > 1000) { hasShot = true; steps.push('截图成功'); }
    else { try { fs.rmSync(localShot, { force: true }); } catch (e) {} steps.push('截图失败：' + (shotRes.out || recv.out || '未生成文件').slice(0, 120)); }
    /* 两包日志 */
    const logs = {};
    for (const k of ['customer', 'dev']) {
      const b = PACKAGES[k].bundle;
      const rp = '/data/app/el2/100/base/' + b + '/haps/entry/files/diag/app.log';
      const r = await run(hdc, ['-t', target, 'shell', 'tail -n 400 ' + rp], 20000);
      const txt = (r.out || '').replace(/\r/g, '');
      if (txt && !/No such file|not found|Permission denied/i.test(txt.slice(0, 120))) {
        logs[k] = { bundle: b, label: PACKAGES[k].label, path: rp, lines: txt.split('\n').filter(Boolean).length, text: txt.slice(-48000) };
        fs.writeFileSync(path.join(work, k + '.log'), txt, 'utf8');
        steps.push(PACKAGES[k].label + '日志：' + logs[k].lines + ' 行');
      } else {
        steps.push(PACKAGES[k].label + '日志：没抓到（没装或没有日志文件）');
      }
    }
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const report = [
      '鸿汇影 · 一键诊断包',
      '生成时间：' + now.toLocaleString('zh-CN', { hour12: false }),
      '设备 IP：' + ip + '　hdc：' + target,
      '正式版：' + (versions.customer.v ? versions.customer.v + '（#' + versions.customer.c + '）' : '未安装'),
      '调试版：' + (versions.dev.v ? versions.dev.v + '（#' + versions.dev.c + '）' : '未安装'),
      '截图：' + (hasShot ? 'screenshot.jpeg' : '未抓到'),
      '日志：' + ['customer', 'dev'].map((k) => logs[k] ? (logs[k].label + ' ' + logs[k].lines + ' 行 → ' + k + '.log') : (PACKAGES[k].label + ' 未抓到')).join('；'),
      '',
      '--- 采集步骤 ---',
      steps.join('\n')
    ].join('\n');
    fs.writeFileSync(path.join(work, 'report.txt'), report, 'utf8');
    const files = fs.readdirSync(work).filter((f) => fs.statSync(path.join(work, f)).isFile());
    const name = 'diag-' + ip + '-' + stamp + '.zip';
    const zipPath = path.join(DIAG_PACK_DIR, name);
    fs.mkdirSync(DIAG_PACK_DIR, { recursive: true });
    const seven = path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
    let zipped = false;
    if (process.platform === 'win32' && fs.existsSync(seven)) {
      const zr = spawnSync(seven, ['a', '-tzip', '-mx=5', '-bso0', '-bsp0', zipPath].concat(files), { cwd: work, timeout: 60000, windowsHide: true });
      zipped = zr.status === 0 && fs.existsSync(zipPath);
    }
    if (!zipped) {
      /* 兜底：Windows 自带 Compress-Archive */
      const list = files.map((f) => '"' + path.join(work, f).replace(/"/g, '') + '"').join(',');
      const ps = 'Compress-Archive -Force -Path ' + list + ' -DestinationPath "' + zipPath + '"';
      const pr = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 60000, windowsHide: true });
      zipped = pr.status === 0 && fs.existsSync(zipPath);
    }
    if (!zipped) throw new Error('诊断包压缩失败');
    const size = fs.statSync(zipPath).size;
    steps.push('已生成压缩包：' + name + '（' + Math.round(size / 1024) + ' KB）');
    return { ok: true, ip: ip, target: target, at: Date.now(), name: name, file: zipPath, size: size, versions: versions,
      hasScreenshot: hasShot, logs: Object.keys(logs).map((k) => ({ key: k, label: logs[k].label, lines: logs[k].lines })), steps: steps };
  } finally {
    packBusy = false;
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) {}
  }
}

/* 实机版本覆盖（#60）：开鸿把「兼容层」的 6.1 / API12 报给三方应用，
   真实系统版本只有 hdc 能读到。这里带缓存跑一次 hdc，给设备台账补上真值，
   不改设备自报字段（自报值仍是页面实际运行环境，两个口径并存不冲突）。 */
let realCache = { at: 0, data: null, running: false };
const REAL_TTL = 90 * 1000;
function realInfoSync() {
  const now = Date.now();
  if (realCache.data && now - realCache.at < REAL_TTL) return realCache.data;
  if (realCache.running) return realCache.data;
  realCache.running = true;
  Promise.resolve().then(async () => {
    try {
      const hdc = findHdc();
      if (!hdc) throw new Error('no hdc');
      const targets = await listTargets(hdc);
      const t = (targets || [])[0];
      if (!t) throw new Error('no device');
      const ver = await run(hdc, ['-t', t, 'shell', 'param get const.product.software.version'], 8000);
      const api = await run(hdc, ['-t', t, 'shell', 'param get const.ohos.apiversion'], 8000);
      const disk = await run(hdc, ['-t', t, 'shell', 'param get const.product.cpu.abilist'], 8000);
      realCache = {
        at: Date.now(),
        data: {
          ok: true, target: t,
          version: String(ver.out || '').trim(),
          api: String(api.out || '').trim(),
          abi: String(disk.out || '').trim(),
          at: Date.now()
        }
      };
    } catch (e) {
      realCache = { at: Date.now(), data: realCache.data || { ok: false, reason: String((e && e.message) || e) } };
    } finally {
      realCache.running = false;
    }
  });
  return realCache.data;
}

function info() {
  const hdc = findHdc();
  let hdcOk = false;
  if (hdc) { try { hdcOk = spawnSync(hdc, ['-v'], { timeout: 5000, windowsHide: true }).status === 0; } catch (e) {} }
  const devices = listDevices();
  return {
    ok: true, hdc: hdcOk ? hdc : '', hdcPath: hdc,
    hap: hapInfo('customer'),
    packages: { customer: hapInfo('customer'), dev: hapInfo('dev') },
    devices: devices, lastLanScan: lastLanScan,
    busy: busy, diagBusy: diagBusy, lastJob: state.lastJob || null
  };
}

module.exports = { noteClient, noteHeartbeat, listDevices, scanLanHdc, createDiagPack, startPush, getJob, info, startDiag, getDiagJob, realInfoSync, _findHdc: findHdc, _scanPorts: scanPorts, _resolveHap: resolveHap };