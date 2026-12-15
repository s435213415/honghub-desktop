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
function exportPack(extra) {
  const outDir = (() => {
    try { return require('electron').app.getPath('desktop'); } catch (e) { return path.join(os.homedir(), 'Desktop'); }
  })();
  ensureDir(outDir);
  ensureDir(diagDir());
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  /* 文件名带「版本 + 架构 + 是否转译」：客户把包发过来，看名字就知道是哪种机器出的，
     不用先解压翻 system.json。ARM64 上跑 x64 包会写成 x64-on-arm64。 */
  const si = sysInfo(extra && extra.sys);
  const verTag = String(si.version || '').replace(/[^0-9.]/g, '');
  const archTag = si.archEmulated ? (si.arch + '-on-' + si.hostArch) : (si.arch || 'unknown');
  const file = path.join(outDir, '鸿汇影诊断_' + (verTag ? 'v' + verTag + '_' : '') + archTag + '_' + stamp + '.zip');

  const entries = [];
  entries.push({ name: 'system.json', data: Buffer.from(JSON.stringify(si, null, 2), 'utf8') });

  if (extra && extra.issues != null) {
    entries.push({ name: 'issues.json', data: Buffer.from(scrub(JSON.stringify(extra.issues, null, 2)), 'utf8') });
  }
  if (extra && extra.state) {
    entries.push({ name: 'page-state.json', data: Buffer.from(scrub(JSON.stringify(extra.state, null, 2)), 'utf8') });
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

  setupInfoFiles().forEach((x) => entries.push(x));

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

module.exports = {
  setUserData, installConsoleHook, installCrashHooks, onRendererGone,
  renderLog, exportPack, scrub, scrubUrl, buildZip, logDir, writeCrash
};