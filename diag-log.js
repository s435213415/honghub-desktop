'use strict';
/**
 * 诊断日志模块（1.7.133 新增）
 *
 * 职责：
 *   1) 把主进程 console 输出写盘：<userData>/logs/app-YYYYMMDD.log，单文件 5MB 轮转，保留 7 天
 *   2) 崩溃落盘：uncaughtException / unhandledRejection / render-process-gone / 子进程异常退出
 *   3) 一键导出诊断包：日志 + 系统信息 + 崩溃记录 + 渲染层上报，打成 zip 到桌面
 *   4) 脱敏：URL 里的 token/key/sign 等参数、本机家目录路径
 *
 * 不依赖第三方包：zip 用 store（不压缩）方式自写，几十行足够，避免引打包依赖。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP_DAYS = 7;
const KEEP_PACKS = 3;
const SECRET_KEYS = /^(token|access_?token|key|apikey|api_key|sign|signature|sig|auth|password|passwd|pwd|secret|sharecode)$/i;

let installed = false;
let stream = null;
let streamDay = '';
let streamBytes = 0;
let userDataDir = '';

function setUserData(dir) {
  userDataDir = dir;
}

function baseDir() {
  return userDataDir || (() => { try { return require('electron').app.getPath('userData'); } catch (e) { return path.join(os.homedir(), '.honghub'); } })();
}
function logDir() { return path.join(baseDir(), 'logs'); }
function diagDir() { return path.join(baseDir(), 'diag'); }

function dayKey(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate());
}

/* ---------------- 脱敏 ---------------- */

function scrubUrl(u) {
  const s = String(u || '');
  try {
    const m = s.match(/^([a-z]+:\/\/[^?#]*)(\?[^#]*)?(#.*)?$/i);
    if (!m) return s;
    if (!m[2]) return s;
    const q = m[2].slice(1).split('&').map((kv) => {
      const i = kv.indexOf('=');
      if (i < 0) return kv;
      const k = kv.slice(0, i);
      return SECRET_KEYS.test(decodeURIComponent(k)) ? k + '=***' : kv;
    }).join('&');
    return m[1] + '?' + q + (m[3] || '');
  } catch (e) { return s; }
}

function scrub(text) {
  let s = String(text == null ? '' : text);
  // URL 里的敏感参数
  s = s.replace(/https?:\/\/[^\s"'<>]+/gi, (m) => scrubUrl(m));
  // 家目录与用户名
  try { s = s.split(os.homedir()).join('<home>'); } catch (e) {}
  try { if (os.userInfo().username) s = s.split('\\' + os.userInfo().username).join('\\<user>'); } catch (e) {}
  return s;
}

/* ---------------- 写盘与轮转 ---------------- */

function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch (e) {}
}

function openStream() {
  const day = dayKey();
  if (stream && streamDay === day) return stream;
  try { if (stream) stream.end(); } catch (e) {}
  ensureDir(logDir());
  streamDay = day;
  const file = path.join(logDir(), 'app-' + day + '.log');
  try { streamBytes = fs.existsSync(file) ? fs.statSync(file).size : 0; } catch (e) { streamBytes = 0; }
  try {
    stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', () => { stream = null; });
  } catch (e) { stream = null; }
  return stream;
}

function rotateIfNeeded() {
  if (streamBytes <= MAX_BYTES) return;
  const day = dayKey();
  const cur = path.join(logDir(), 'app-' + day + '.log');
  const seq = path.join(logDir(), 'app-' + day + '.1.log');
  try { if (stream) stream.end(); } catch (e) {}
  stream = null;
  try { if (fs.existsSync(seq)) fs.unlinkSync(seq); fs.renameSync(cur, seq); } catch (e) {}
  streamBytes = 0;
  openStream();
}

function pruneOld() {
  ensureDir(logDir());
  const cut = Date.now() - KEEP_DAYS * 86400000;
  let files = [];
  try { files = fs.readdirSync(logDir()); } catch (e) { return; }
  for (const f of files) {
    if (!/^app-\d{8}(\.\d+)?\.log$/.test(f) && !/^crash-.*\.log$/.test(f)) continue;
    const p = path.join(logDir(), f);
    try { if (fs.statSync(p).mtimeMs < cut) fs.unlinkSync(p); } catch (e) {}
  }
}

function writeLine(level, args) {
  openStream();
  if (!stream) return;
  let msg = '';
  try {
    msg = args.map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }).join(' ');
  } catch (e) { msg = '<序列化失败>'; }
  const line = '[' + new Date().toISOString() + '] [' + level + '] ' + scrub(msg) + '\n';
  try {
    stream.write(line);
    streamBytes += Buffer.byteLength(line);
    rotateIfNeeded();
  } catch (e) {}
}

/** 劫持 console，保留原输出（开发时仍能在控制台看到） */
function installConsoleHook() {
  if (installed) return;
  installed = true;
  const map = { log: 'I', info: 'I', warn: 'W', error: 'E' };
  for (const k of Object.keys(map)) {
    const orig = console[k].bind(console);
    console[k] = (...args) => {
      try { writeLine(map[k], args); } catch (e) {}
      return orig(...args);
    };
  }
  pruneOld();
}

/** 崩溃与异常落盘 */
function installCrashHooks() {
  process.on('uncaughtException', (err) => {
    writeLine('F', ['uncaughtException', err]);
    writeCrash('uncaughtException', err);
  });
  process.on('unhandledRejection', (reason) => {
    writeLine('F', ['unhandledRejection', reason]);
    writeCrash('unhandledRejection', reason);
  });
}

function writeCrash(kind, err) {
  ensureDir(logDir());
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(logDir(), 'crash-' + stamp + '.log');
  const text = [
    '时间: ' + new Date().toISOString(),
    '类型: ' + kind,
    '版本: ' + (() => { try { return require(path.join(baseDir(), '..', 'app', 'package.json')).version; } catch (e) { return '?'; } })(),
    '平台: ' + process.platform + ' ' + process.arch + ' · Electron ' + process.versions.electron + ' · Node ' + process.versions.node,
    '---',
    scrub(err && (err.stack || err.message) || String(err))
  ].join('\n');
  try { fs.writeFileSync(file, text, 'utf8'); } catch (e) {}
}

/** 渲染进程崩溃/无响应（由主进程 hook 调用） */
function onRendererGone(details) {
  writeCrash('render-process-gone', new Error(JSON.stringify(details || {})));
}

/* ---------------- 最小 zip 写入（store） ---------------- */

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xFF];
  return (crc ^ -1) >>> 0;
}

/** entries: [{name, data:Buffer}] → Buffer */
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.data;
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);   // UTF-8 文件名
    head.writeUInt16LE(0, 8);        // store
    head.writeUInt16LE(0, 10);       // time
    head.writeUInt16LE(0, 12);       // date
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    chunks.push(head, name, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, name]));

    offset += head.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([Buffer.concat(chunks), centralBuf, end]);
}

/* ---------------- 诊断包导出 ---------------- */

function sysInfo(extra) {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')); } catch (e) {}
  /* 1.7.146：process.arch 只说明「这个进程是几位」，在 ARM64 机器上跑 x64 包它照样报 x64，
     于是诊断包里看不出客户到底是真 x64 还是 ARM 转译。Windows 用 PROCESSOR_ARCHITEW6432
     才能拿到宿主真身（有值即说明当前进程在转译层里跑）。 */
  const rawHost = String(process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE || '')
    .toLowerCase().replace('amd64', 'x64').replace('arm64', 'arm64');
  const emulated = !!(process.env.PROCESSOR_ARCHITEW6432 &&
    process.env.PROCESSOR_ARCHITEW6432 !== process.env.PROCESSOR_ARCHITECTURE);
  const hostArch = rawHost || (process.platform === 'win32' ? 'unknown' : process.arch);
  const info = {
    app: pkg.name || 'honghub-desktop',
    version: pkg.version || '',
    appCode: pkg.khAppCode || '',
    time: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    hostArch: hostArch,
    archEmulated: emulated,
    cpuModel: ((os.cpus() || [])[0] || {}).model || '',
    osRelease: os.release(),
    totalMemGB: +(os.totalmem() / 1073741824).toFixed(1),
    freeMemGB: +(os.freemem() / 1073741824).toFixed(1),
    cpus: os.cpus().length,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    userData: '<userdata>',
    host: os.hostname().replace(/[A-Za-z0-9_-]{3,}/g, (m) => m.slice(0, 2) + '***')
  };
  if (extra && typeof extra === 'object') Object.assign(info, extra);
  return info;
}

/**
 * 导出诊断包
 *  extra: 渲染层带来的 issues / 当前页面 / 版本等
 * 返回 { ok, file, bytes, entries }
 */
/* 诊断包内容（不落盘）：exportPack 与自动回传共用，避免两处各写一遍导致内容不一致 */
function collectEntries(extra) {
  const si = sysInfo(extra && extra.sys);
  const entries = [];
  entries.push({ name: 'system.json', data: Buffer.from(JSON.stringify(si, null, 2), 'utf8') });

  if (extra && extra.issues != null) {
    entries.push({ name: 'issues.json', data: Buffer.from(scrub(JSON.stringify(extra.issues, null, 2)), 'utf8') });
  }
  if (extra && extra.state) {
    entries.push({ name: 'page-state.json', data: Buffer.from(scrub(JSON.stringify(extra.state, null, 2)), 'utf8') });
  }
  /* 1.7.148：自动回传时带上触发原因，中枢侧按 reason 归类（crash / render-gone / feedback / update-fail） */
  if (extra && extra.report) {
    entries.push({ name: 'report.json', data: Buffer.from(scrub(JSON.stringify(extra.report, null, 2)), 'utf8') });
  }

  // 日志文件（近 7 天，最多 10 个，单包总量封顶 20MB）
  let total = 0;
  let files = [];
  try { files = fs.readdirSync(logDir()).filter((f) => /\.log$/.test(f)); } catch (e) {}
  files.sort().reverse();
  for (const f of files.slice(0, 10)) {
    const p = path.join(logDir(), f);
    try {
      const st = fs.statSync(p);
      if (total + st.size > 20 * 1024 * 1024) continue;
      entries.push({ name: 'logs/' + f, data: fs.readFileSync(p) });
      total += st.size;
    } catch (e) {}
  }

  // 1.7.171（维护项 #7）：Electron 原生崩溃转储（.dmp）——渲染/GPU 进程硬崩溃时 JS 层拿不到，
  // 只有 crashReporter 落的文件能证明"卡死过一次"。最多 2 个、单包封顶 5MB，防包体失控。
  try {
    let cdTotal = 0;
    for (const f of electronCrashDumps().slice(0, 2)) {
      try {
        const st = fs.statSync(f);
        if (st.size > 5 * 1024 * 1024 || cdTotal + st.size > 5 * 1024 * 1024) continue;
        entries.push({ name: 'crash-dumps/' + path.basename(f), data: fs.readFileSync(f) });
        cdTotal += st.size;
      } catch (e) {}
    }
  } catch (e) {}

  setupInfoFiles().forEach((x) => entries.push(x));
  return { si: si, entries: entries };
}

/* 1.7.171：本机 Electron 崩溃转储目录里最新的几个文件（按修改时间倒序）。
   纯 Node 环境（脚本自测）没有 electron，直接返回空数组。 */
function electronCrashDumps() {
  let dir = '';
  try { dir = require('electron').app.getPath('crashDumps'); } catch (e) { return []; }
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const out = [];
  for (const n of names) {
    const p = path.join(dir, n);
    try { const st = fs.statSync(p); if (st.isFile()) out.push({ p: p, t: st.mtimeMs }); } catch (e) {}
  }
  out.sort((a, b) => b.t - a.t);
  return out.slice(0, 6).map((x) => x.p);
}

/* 只出 buffer 不落盘：自动回传走这条，避免每次上报都在桌面堆 zip */
function buildPackBuffer(extra) {
  let pack;
  try { pack = collectEntries(extra); } catch (e) { return { ok: false, error: '收集失败：' + e.message }; }
  let buf;
  try { buf = buildZip(pack.entries); } catch (e) { return { ok: false, error: '打包失败：' + e.message }; }
  return { ok: true, buf: buf, si: pack.si, entries: pack.entries.length };
}

function exportPack(extra) {
  const outDir = (() => {
    try { return require('electron').app.getPath('desktop'); } catch (e) { return path.join(os.homedir(), 'Desktop'); }
  })();
  ensureDir(outDir);
  ensureDir(diagDir());
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  /* 文件名带「版本 + 架构 + 是否转译」：客户把包发过来，看名字就知道是哪种机器出的，
     不用先解压翻 system.json。ARM64 上跑 x64 包会写成 x64-on-arm64。 */
  let pack;
  try { pack = collectEntries(extra); } catch (e) { return { ok: false, error: '收集失败：' + e.message }; }
  const si = pack.si;
  const entries = pack.entries;
  const verTag = String(si.version || '').replace(/[^0-9.]/g, '');
  const archTag = si.archEmulated ? (si.arch + '-on-' + si.hostArch) : (si.arch || 'unknown');
  const file = path.join(outDir, '鸿汇影诊断_' + (verTag ? 'v' + verTag + '_' : '') + archTag + '_' + stamp + '.zip');

  let buf;
  try { buf = buildZip(entries); } catch (e) { return { ok: false, error: '打包失败：' + e.message }; }
  try { fs.writeFileSync(file, buf); } catch (e) { return { ok: false, error: '写入失败：' + e.message }; }

  // 只留最近 3 个包
  try {
    const olds = fs.readdirSync(outDir).filter((f) => /^鸿汇影诊断_.*\.zip$/.test(f)).sort().reverse();
    for (const f of olds.slice(KEEP_PACKS)) { try { fs.unlinkSync(path.join(outDir, f)); } catch (e) {} }
    const ours = fs.readdirSync(diagDir()).filter((f) => /\.zip$/.test(f)).sort().reverse();
    for (const f of ours.slice(KEEP_PACKS)) { try { fs.unlinkSync(path.join(diagDir(), f)); } catch (e) {} }
  } catch (e) {}
  try { fs.copyFileSync(file, path.join(diagDir(), path.basename(file))); } catch (e) {}

  return { ok: true, file: file, bytes: buf.length, entries: entries.length };
}

/** 附带的环境信息文件 */
function setupInfoFiles() {
  const out = [];
  const files = [
    ['crash-log.json', path.join(baseDir(), 'crash-log.json')],
    ['crash-flag.json', path.join(baseDir(), 'crash-flag.json')],
    ['package.json', path.join(__dirname, 'package.json')]
  ];
  for (const [name, p] of files) {
    try {
      if (fs.existsSync(p)) out.push({ name: 'state/' + name, data: fs.readFileSync(p) });
    } catch (e) {}
  }
  return out;
}

/** 记录一条渲染层日志（IPC 调用） */
function renderLog(level, msg, meta) {
  const lv = String(level || 'I').toUpperCase().slice(0, 1);
  let tail = '';
  try { if (meta) tail = ' ' + JSON.stringify(meta); } catch (e) {}
  writeLine(lv === 'E' ? 'E' : lv === 'W' ? 'W' : 'I', ['[render]', msg, tail]);
}

/* ---------------- 1.7.148 自动回传 ----------------
   客户不会主动导包，出问题时得自己送：打包 → POST 到本机中枢 /api/diag/upload →
   失败落 pending 目录，启动后与每轮定时再补传。
   本机中枢（127.0.0.1:8787）收下即可在运维面板看到；要不要再推飞书由中枢的告警通道决定，
   那边已经做了收敛（严重才逐条推、警告走 30 分钟汇总），不会因为回传把群刷屏。 */
const REPORT_MIN_GAP = 10 * 60 * 1000;   // 同一原因 10 分钟内只报一次
const PENDING_KEEP = 5;                  // 补传队列最多留 5 个，避免占盘
const reporter = { hub: '', fallbackHub: '', deviceId: 'unknown', timer: null, flushing: false, lastAt: {} };

function pendingDir() { return path.join(diagDir(), 'pending'); }

/* POST 一个 zip 到中枢。用原生 http/https，不依赖 fetch —— 主进程里 fetch 版本随 Electron 变，靠不住 */
function uploadPack(buf, si, hub, deviceId) {
  return new Promise(function (resolve) {
    const base = String(hub || '').replace(/\/+$/, '');
    if (!base) return resolve({ ok: false, error: '没有中枢地址' });
    let u;
    try {
      const q = '?deviceId=' + encodeURIComponent(deviceId || 'unknown')
        + '&version=' + encodeURIComponent(String(si.version || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24))
        + '&arch=' + encodeURIComponent(String(si.arch || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24));
      u = new URL(base + '/api/diag/upload' + q);
    } catch (e) { return resolve({ ok: false, error: '中枢地址不合法' }); }
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': buf.length,
        'User-Agent': 'HongHub-Diag/1.0',
        'x-kh-device': String(deviceId || 'unknown'),
        'x-kh-arch': String(si.arch || '')
      },
      timeout: 20000
    }, function (res) {
      let t = '';
      res.on('data', function (c) { if (t.length < 1024) t += c; });
      res.on('end', function () { resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: t.slice(0, 300) }); });
    });
    req.on('timeout', function () { req.destroy(new Error('上传超时')); });
    req.on('error', function (e) { resolve({ ok: false, error: e.message }); });
    req.write(buf);
    req.end();
  });
}

function queuePending(buf, si, reason) {
  try {
    ensureDir(pendingDir());
    const ts = Date.now();
    fs.writeFileSync(path.join(pendingDir(), ts + '.zip'), buf);
    fs.writeFileSync(path.join(pendingDir(), ts + '.json'), JSON.stringify({
      at: ts, reason: String(reason || ''), bytes: buf.length,
      si: { version: si.version, arch: si.arch, hostArch: si.hostArch, archEmulated: si.archEmulated, platform: si.platform }
    }, null, 2));
    /* 只留最近的几个，按时间排序删老的 */
    const zips = fs.readdirSync(pendingDir()).filter(function (f) { return /\.zip$/.test(f); }).sort().reverse();
    zips.slice(PENDING_KEEP).forEach(function (f) {
      try { fs.unlinkSync(path.join(pendingDir(), f)); } catch (e) {}
      try { fs.unlinkSync(path.join(pendingDir(), f.replace(/\.zip$/, '.json'))); } catch (e) {}
    });
    return true;
  } catch (e) { return false; }
}

/* 补传：把 pending 里还没送出去的一个个试。成功即删，失败留下次 */
async function flushPending() {
  if (reporter.flushing || !reporter.hub) return { ok: true, sent: 0, skipped: '未就绪' };
  reporter.flushing = true;
  let sent = 0, failed = 0;
  try {
    let zips = [];
    try { zips = fs.readdirSync(pendingDir()).filter(function (f) { return /\.zip$/.test(f); }).sort(); } catch (e) { zips = []; }
    for (const z of zips) {
      const p = path.join(pendingDir(), z);
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(path.join(pendingDir(), z.replace(/\.zip$/, '.json')), 'utf8')); } catch (e) {}
      let buf;
      try { buf = fs.readFileSync(p); } catch (e) { continue; }
      const r = await uploadPack(buf, (meta && meta.si) || {}, reporter.hub, reporter.deviceId);
      if (r.ok) {
        sent += 1;
        try { fs.unlinkSync(p); } catch (e) {}
        try { fs.unlinkSync(path.join(pendingDir(), z.replace(/\.zip$/, '.json'))); } catch (e) {}
        writeLine('I', ['[diag] 补传成功：' + z + ' · ' + buf.length + ' B']);
      } else { failed += 1; }
    }
  } finally { reporter.flushing = false; }
  return { ok: true, sent: sent, failed: failed };
}

/* 采集并上报。reason 用于中枢归档与本地节流：crash / render-gone / feedback / update-fail / mem-high */
async function autoReport(reason, extra) {
  const key = String(reason || 'manual');
  const now = Date.now();
  const last = Number(reporter.lastAt[key] || 0);
  if (last && now - last < REPORT_MIN_GAP) return { ok: false, skipped: '同原因 10 分钟内已报过' };
  reporter.lastAt[key] = now;

  const built = buildPackBuffer(Object.assign({}, extra || {}, {
    report: { reason: key, at: new Date().toISOString(), hub: reporter.hub }
  }));
  if (!built.ok) { writeLine('E', ['[diag] 打包失败：' + built.error]); return { ok: false, error: built.error }; }

  const r = await uploadPack(built.buf, built.si, reporter.hub, reporter.deviceId);
  if (r.ok) {
    writeLine('I', ['[diag] 已回传诊断包：' + key + ' · ' + built.buf.length + ' B · HTTP ' + r.status]);
    return { ok: true, reason: key, bytes: built.buf.length, status: r.status };
  }
  /* 主地址（公网）不通时试备用（本机回环）：客户在弱网/域名挂掉时，本机至少留一份，
     本机中枢起了就能在运维面板翻到，不至于什么都查不到。 */
  let r2 = null;
  if (reporter.fallbackHub && reporter.fallbackHub !== reporter.hub) {
    r2 = await uploadPack(built.buf, built.si, reporter.fallbackHub, reporter.deviceId);
    if (r2.ok) {
      writeLine('W', ['[diag] 主地址失败（' + (r.error || ('HTTP ' + r.status)) + '），已回落本机：' + key + ' · ' + built.buf.length + ' B']);
      return { ok: true, reason: key, bytes: built.buf.length, status: r2.status, fallback: true };
    }
  }
  const queued = queuePending(built.buf, built.si, key);
  writeLine('W', ['[diag] 回传失败（' + (r.error || ('HTTP ' + r.status)) + '），' + (queued ? '已排队等补传' : '排队也失败') + '：' + key]);
  return { ok: false, reason: key, bytes: built.buf.length, error: r.error || ('HTTP ' + r.status), queued: queued };
}

/* 每天自报一条（桌面端补齐）：此前只有客户点「导出诊断包」或播放报错才留记录，
   中枢里只有开鸿端有日志，Windows 客户机长期是空的。这里让桌面端也每天上来一条，
   装好就知道「谁装了、什么系统、能不能硬解、有没有报错」。按日期落标记，跨重启不重复；
   传不出去走 pending 队列等补传。 */
async function maybeDailyReport() {
  try {
    if (!reporter.hub) return { ok: false, error: '无中枢地址' };
    const today = new Date().toISOString().slice(0, 10);
    const flag = path.join(diagDir(), 'last-daily.txt');
    let last = '';
    try { last = String(fs.readFileSync(flag, 'utf8') || '').trim(); } catch (e) {}
    if (last === today) return { ok: true, skipped: '今日已报' };
    const r = await autoReport('auto-daily', { platform: 'desktop' });
    if (r && (r.ok || r.queued)) { try { ensureDir(diagDir()); fs.writeFileSync(flag, today, 'utf8'); } catch (e) {} }
    return r;
  } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
}

/* 主进程启动后调一次：登记中枢地址与设备号，20 秒后补传一次，之后每 10 分钟补传 */
function startAutoReport(o) {
  const opt = o || {};
  reporter.hub = String(opt.hub || reporter.hub || '').replace(/\/+$/, '');
  reporter.fallbackHub = String(opt.fallbackHub || reporter.fallbackHub || '').replace(/\/+$/, '');
  reporter.deviceId = String(opt.deviceId || reporter.deviceId || 'unknown');
  if (!reporter.hub) return false;
  if (reporter.timer) return true;
  setTimeout(function () {
    maybeDailyReport().catch(function () {});
    flushPending().catch(function () {});
  }, 20000);
  reporter.timer = setInterval(function () {
    maybeDailyReport().catch(function () {});
    flushPending().catch(function () {});
  }, 10 * 60 * 1000);
  try { reporter.timer.unref && reporter.timer.unref(); } catch (e) {}
  writeLine('I', ['[diag] 自动回传已启用 → ' + reporter.hub + '（设备 ' + reporter.deviceId + '）']);
  return true;
}

function reportStatus() {
  let n = 0;
  try { n = fs.readdirSync(pendingDir()).filter(function (f) { return /\.zip$/.test(f); }).length; } catch (e) { n = 0; }
  return { hub: reporter.hub, fallbackHub: reporter.fallbackHub, deviceId: reporter.deviceId, pending: n, lastAt: reporter.lastAt };
}

module.exports = {
  setUserData, installConsoleHook, installCrashHooks, onRendererGone,
  renderLog, exportPack, scrub, scrubUrl, buildZip, logDir, writeCrash,
  /* 1.7.148 自动回传 */
  buildPackBuffer, uploadPack, autoReport, startAutoReport, flushPending, reportStatus, pendingDir, maybeDailyReport
};