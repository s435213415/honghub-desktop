/**
 * 鸿汇影 · 客户版静默升级（1.7.95 / 台账 P1-07 + P1-08）
 * -------------------------------------------------------------------------
 * 与开发端 dev-auto-update.js 完全分开：
 *   开发端 = 扫本机 dist / 桌面交付夹的开发端安装包（本机自用）
 *   客户版 = 只认云端清单 remote-manifest.json，按版本号 + SHA256 校验后安装
 *
 * 三段开关（userData/kh-auto-update.json 的 mode）：
 *   off        不检查（默认关闭时也不会联网）
 *   check      只检查并提示「有新版本」
 *   download   检查 + 后台下载 + 校验 SHA256，下好提示「重启安装」
 *   install    检查 + 下载 + 校验 + 静默覆盖安装并自动重启（仅 Setup 安装目录）
 *
 * 失败与回退（P1-08）：
 *   · SHA256 不符 → 删包，不安装，attempts+1，按 1h / 6h / 24h 退避
 *   · 免安装 zip 目录 → 降级为「只提示」，不执行静默覆盖（NSIS 解压到解压目录会搞乱）
 *   · 安装后启动版本没变 → 记 lastInstallNoChange，停止自动安装，只提示，避免重启死循环
 *   · 任何异常都不删旧版、不阻塞启动
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

/* 兜底地址：老站点（wbapp）已弃用，这里换成现在真正在用的公网中枢。
   正常情况下根本用不到——下面 resolveEndpoint 会读包内自带的端点文件。 */
const DEFAULT_MANIFEST = 'https://desktop-cc04793.tailfd4f80.ts.net/remote-manifest.json';
const BACKOFF_MS = [0, 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];

/* 包内自带的分发端点（resources/app/server/public-endpoint.json，asar 关闭，随包一起发）。
   2026-12-16 修：以前这里只认写死的老站点，老站点下线后客户机检查更新会静默 404，
   表现为「永远提示已是最新」，日志也不说原因。改成按端点文件派生，端点缺失才退回兜底地址。 */
function readEndpoint() {
  const cands = [
    path.join(__dirname, 'server', 'public-endpoint.json'),
    path.join(__dirname, '..', 'server', 'public-endpoint.json'),
    path.join(__dirname, 'public-endpoint.json')
  ];
  for (const p of cands) {
    try {
      const o = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (o && String(o.baseUrl || '').trim()) return o;
    } catch (e) { /* 下一个 */ }
  }
  return null;
}

/* 1.7.117 P1-04：私发独立更新通道。edition.json 由 build-client-exe.js 写进包根（与本文件同目录）；
   channel=private → 只认 honghub/private/remote-manifest.json，失败不回退公共通道——
   回退会让公共 A 包把 B/C 水印包静默覆盖掉，宁可检查失败退避重试。
   开发端 / 老包没有 edition.json → 维持原公共清单，行为不变。 */
function channelManifestUrl() {
  const ep = readEndpoint();
  const base = String((ep && ep.baseUrl) || '').replace(/\/+$/, '');
  const q = String((ep && ep.shareQuery) || '');
  const ch = localChannel();
  if (ch === 'dev') {
    /* 1.7.151 双通道：开发版只认 dev 清单，绝不落回客户版清单 */
    if (base) return base + '/remote-manifest-dev.json' + q;
    const u = new URL(DEFAULT_MANIFEST);
    u.pathname = '/remote-manifest-dev.json';
    return u.toString();
  }
  const priv = ch === 'private' || ch === 'store';
  if (base) return base + (priv ? '/honghub/private/remote-manifest.json' : '/remote-manifest.json') + q;
  if (priv) {
    const u = new URL(DEFAULT_MANIFEST);
    u.pathname = '/honghub/private/remote-manifest.json';
    return u.toString();
  }
  return DEFAULT_MANIFEST;
}

/* 本机通道（1.7.151）：edition.json 的 channel 字段说了算。
   客户包 = private / store / 缺省 stable；开发端包 = dev。
   没 edition.json 的老包/旧开发端一律当 stable，行为与以前一致。 */
function localChannel() {
  try {
    const ed = JSON.parse(fs.readFileSync(path.join(__dirname, 'edition.json'), 'utf8'));
    const c = String(ed.channel || '');
    if (c === 'dev' || c === 'private' || c === 'store') return c;
  } catch (e) { /* 无 edition.json：老包 / 老开发端 */ }
  return 'stable';
}

let ctx = null;   // { app, spawn, notify } 由 start() 注入，便于纯 node 单测

/* ---------------- 纯函数（单测入口） ---------------- */
function cmp(a, b) {
  const pa = String(a || '').split('.').map((x) => Number(x) || 0);
  const pb = String(b || '').split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/* 只接受 https，且 host 必须和清单 baseUrl 同源（防清单被换行劫持）。
   1.7.147：kind='zip' 时允许免安装包——没签名的 Setup 会被 SmartScreen 直接拦，
   免安装 zip 由程序自己下载解压（不经过浏览器，文件没有 MOTW），是零成本的自动更新路径。 */
function checkDownloadUrl(url, baseUrl, kind) {
  const wantZip = String(kind || '') === 'zip';
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return { ok: false, reason: '下载地址不合法' }; }
  if (u.protocol !== 'https:') return { ok: false, reason: '下载地址不是 https，拒绝' };
  if (wantZip) {
    if (!/\.(zip|bin)$/i.test(u.pathname)) return { ok: false, reason: '下载地址不是 .zip/.bin，拒绝' };
  } else if (!/\.exe$/i.test(u.pathname)) {
    return { ok: false, reason: '下载地址不是 .exe，拒绝' };
  }
  try {
    const b = new URL(String(baseUrl || ''));
    if (b.host && b.host.toLowerCase() !== u.host.toLowerCase()) {
      return { ok: false, reason: '下载域名与清单域名不同（' + u.host + ' ≠ ' + b.host + '），拒绝' };
    }
  } catch (e) { /* 清单没 baseUrl 时跳过同源校验，只靠 SHA256 */ }
  return { ok: true, host: u.host, file: path.basename(u.pathname) || (wantZip ? 'update.zip' : 'setup.exe') };
}

function sha256File(fp) {
  const buf = fs.readFileSync(fp);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* 计划：清单 + 本机状态 → 该做什么
   1.7.147：形态决定下载什么。免安装目录只认 portableUrl（zip），
   绝不拿 Setup.exe 去覆盖解压目录（NSIS 会把它自己那套目录结构铺进去）；
   清单还没备好免安装包时降级为只提示，宁可不动。 */
function plan(manifest, state) {
  const cur = String((state && state.current) || '');
  const news = String((manifest && manifest.versionName) || '');
  /* 1.7.151 双通道硬闸：dev 清单不许装到客户机，stable 清单也不许装到开发机。
     清单没写 channel 的老清单按 stable 处理，不影响存量发布。 */
  const mine = String((state && state.channel) || localChannel());
  const mch = String((manifest && manifest.channel) || 'stable');
  if (mch !== mine) {
    return { action: 'idle', current: cur, reason: '通道不匹配（本机 ' + mine + ' / 清单 ' + mch + '），不装' };
  }
  /* 1.7.147：发布方可显式压住某个通道（hold=true）。私发通道在没出 B/C 包时会这样标记，
     这里做一道硬拦——即便清单里的版本号被误写高，也不许动。 */
  if (manifest && manifest.hold === true) {
    return { action: 'idle', current: cur, reason: '发布方暂缓下发：' + String(manifest.holdReason || '') };
  }
  if (!news) return { action: 'idle', reason: '清单没有版本号' };
  if (cmp(news, cur) <= 0) return { action: 'uptodate', current: cur, remote: news };
  const portable = String((state && state.form) || '') === 'portable';
  if (portable && !(manifest.portableUrl && manifest.portableSha256)) {
    return { action: 'notice', remote: news, current: cur, reason: '清单未提供免安装包，暂只提示' };
  }
  const src = portable
    ? { kind: 'zip', url: manifest.portableUrl, sha: manifest.portableSha256, size: manifest.portableSize }
    : { kind: 'exe', url: manifest.desktopUrl, sha: manifest.desktopSha256, size: manifest.desktopSize };
  const url = checkDownloadUrl(src.url, manifest.baseUrl, src.kind);
  if (!url.ok) return { action: 'error', reason: url.reason };
  if (!src.sha) return { action: 'error', reason: '清单缺 SHA256，拒绝下载' };
  const mode = ['off', 'check', 'download', 'install'].indexOf(state && state.mode) >= 0 ? state.mode : 'download';
  if (mode === 'off') return { action: 'idle', reason: '自动检查已关闭', remote: news };
  if (mode === 'check') return { action: 'notice', remote: news, current: cur };
  return {
    action: mode === 'install' ? 'install' : 'download',
    remote: news, current: cur,
    url: src.url, sha256: src.sha, kind: src.kind,
    size: Number(src.size) || 0, file: url.file
  };
}

/* 退避：连续失败 1 次等 1 小时，2 次等 6 小时，3 次以上等 24 小时 */
function nextDelay(attempts) {
  const n = Math.max(0, Math.min(BACKOFF_MS.length - 1, Number(attempts) || 0));
  return BACKOFF_MS[n];
}

/* ---------------- 运行时 ---------------- */
function statePath() {
  const dir = ctx && ctx.dir ? ctx.dir : path.join(os.tmpdir(), 'kh-auto-update');
  return path.join(dir, 'kh-auto-update.json');
}

function readState() {
  const dft = { schema: 1, mode: 'download', attempts: 0, lastCheck: '', lastResult: '', current: '', form: '' };
  try { return Object.assign(dft, JSON.parse(fs.readFileSync(statePath(), 'utf8'))); } catch (e) { return dft; }
}

function writeState(s) {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(Object.assign({ schema: 1 }, s), null, 2));
  } catch (e) { /* 写不进去不影响升级 */ }
}

function emit(type, payload) {
  try { if (ctx && typeof ctx.notify === 'function') ctx.notify(type, payload); } catch (e) {}
}

function fetchJson(url, cb) {
  let done = false;
  const finish = (err, obj) => { if (done) return; done = true; cb(err, obj); };
  try {
    const mod = /^https:/i.test(url) ? require('https') : require('http');
    const req = mod.get(url, { timeout: 15000, headers: { 'user-agent': 'HongHubAutoUpdate/1.0', 'cache-control': 'no-cache' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return finish(new Error('HTTP ' + res.statusCode)); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 512 * 1024) { try { res.destroy(); } catch (e) {} finish(new Error('清单过大')); } });
      res.on('end', () => {
        try { finish(null, JSON.parse(body)); } catch (e) { finish(new Error('清单不是合法 JSON')); }
      });
      res.on('error', finish);
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} finish(new Error('清单请求超时')); });
    req.on('error', (e) => finish(e));
  } catch (e) { finish(e); }
}

function download(url, dest, cb, opts) {
  let done = false;
  const finish = (err) => { if (done) return; done = true; cb(err); };
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (e) {}
  /* 1.7.182：.part 按目标包 SHA 前 12 位分文件，避免旧版本残片被新版本 Range 续传拼出坏包 */
  const shaKey = opts && opts.sha256 ? String(opts.sha256).slice(0, 12) : '';
  const part = dest + (shaKey ? ('.' + shaKey) : '') + '.part';
  /* 断点续传（1.7.132）：上次中断留下的 .part 直接接着下，不再从 0 重来。
     弱网重下 105MB 是最贵的失败成本，这里用 Range + 追加写把它消掉。 */
  let from = 0;
  try { if (fs.existsSync(part)) from = fs.statSync(part).size; } catch (e) { from = 0; }
  let best = from, hardFails = 0, retries = 0;
  const go = (start) => {
    const headers = { 'user-agent': 'HongHubAutoUpdate/1.0' };
    if (start > 0) headers.range = 'bytes=' + start + '-';
    let req = null, out = null, stallTimer = null, lastData = Date.now(), settled = false;
    const stopTimers = () => { if (stallTimer) { clearInterval(stallTimer); stallTimer = null; } };
    /* 1.7.182 断线自动续传：Tailscale 公网漏斗/弱网会在下载几 MB 后 ECONNRESET。
       以前一次 reset 就整轮失败；现在只要 .part 还在变长就立刻按 Range 从断点续，不丢已下字节。
       连续 6 次没有任何新增字节（或累计 200 次）才判失败。 */
    const retry = (err) => {
      if (settled || done) return;
      settled = true; stopTimers();
      try { res && res.destroy(); } catch (e) {}
      const afterOut = () => {
        let cur = 0; try { cur = fs.statSync(part).size; } catch (e2) { cur = 0; }
        if (cur > best) { best = cur; hardFails = 0; } else hardFails++;
        if (hardFails >= 6 || retries >= 200) return finish(err);
        retries++;
        setTimeout(() => go(cur), Math.min(4000, 500 * retries));
      };
      if (out && !out.writableEnded) { try { out.end(afterOut); } catch (e3) { afterOut(); } }
      else afterOut();
    };
    let res = null;
    try {
      req = require('https').get(url, { timeout: 300000, headers: headers }, (r) => {
        res = r;
        if ([301, 302, 303, 307, 308].indexOf(r.statusCode) >= 0 && r.headers.location) {
          r.resume(); settled = true; stopTimers();
          let abs; try { abs = new URL(r.headers.location, url).toString(); } catch (e) { return finish(new Error('跳转地址非法')); }
          if (!/^https:/i.test(abs)) return finish(new Error('跳转后不是 https，拒绝'));
          done = true;   // 交给下一跳
          return download(abs, dest, cb, opts);
        }
        /* 416：本地 .part 比远端还大（多半是旧版本残片），清掉重下 */
        if (r.statusCode === 416) {
          r.resume(); settled = true; stopTimers();
          try { fs.unlinkSync(part); } catch (e) {}
          done = true;
          return download(url, dest, cb, opts);
        }
        if (r.statusCode !== 200 && r.statusCode !== 206) { r.resume(); settled = true; stopTimers(); return finish(new Error('HTTP ' + r.statusCode)); }
        const append = (r.statusCode === 206 && start > 0);
        /* 续传请求却回 200（服务端不支持 Range）：必须清空重下，否则前后段重复拼接 */
        if (start > 0 && !append) { try { fs.unlinkSync(part); } catch (e) {} }
        out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
        r.on('data', () => { lastData = Date.now(); });
        r.pipe(out);
        r.on('error', (e) => retry(e));
        r.on('aborted', () => retry(new Error('连接被中断')));
        r.on('close', () => { if (!r.complete) retry(new Error('连接提前关闭')); });
        out.on('finish', () => {
          if (settled || done) return;
          settled = true; stopTimers();
          try { fs.renameSync(part, dest); } catch (e) { return finish(e); }
          finish(null);
        });
        out.on('error', (e) => { if (!(settled || done)) { settled = true; stopTimers(); finish(e); } });
        /* 卡死看护：45 秒没有任何新字节就主动断开，按已落盘大小续传 */
        stallTimer = setInterval(() => { if (Date.now() - lastData > 45000) retry(new Error('下载停滞超时')); }, 15000);
      });
      req.on('timeout', () => { try { req.destroy(new Error('下载超时')); } catch (e) {} });
      req.on('error', (e) => retry(e));
    } catch (e) { retry(e); }
  };
  go(from);
}

function isSetupDir(appDir) {
  try { return fs.readdirSync(appDir).some((f) => /^Uninstall.*\.exe$/i.test(f)); } catch (e) { return false; }
}

/* ---------------- 免安装包自覆盖（1.7.147） ----------------
   背景：没买代码签名证书，Setup.exe 一落地就被 SmartScreen 拦，「静默覆盖安装」这条路走不通。
   但程序自己用 http 下载的文件不带 Mark-of-the-Web，解压替换不会触发任何拦截。
   于是给免安装目录单独一条更新路径：下载 zip → 解压到 userData → 由外部进程（新包自带的 exe
   以 ELECTRON_RUN_AS_NODE 跑）在旧进程退出后覆盖 → 启动 → 自检，失败自动回滚。
   旧进程不能覆盖自己，所以必须把「替换」这件事交给已退出主进程后的另一个进程。 */

/** 解压 zip（只支持 store / deflate，够覆盖我们自己打的包），防路径穿越 */
function unzipTo(zipPath, outDir) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  const floor = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是合法 zip（找不到目录尾）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const root = path.resolve(outDir) + path.sep;
  fs.mkdirSync(outDir, { recursive: true });
  let p = cdOff, files = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const flag = buf.readUInt16LE(p + 8);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    /* 中文 Windows 打的 zip（7z / NSIS 之类）往往不设 UTF-8 标志位，文件名是 GBK。
       直接按 utf8 解会得到一堆乱码目录，覆盖后目标目录里全是垃圾名，所以这里按标志位分流。 */
    let name;
    const nameBuf = buf.slice(p + 46, p + 46 + nameLen);
    if (flag & 0x0800) name = nameBuf.toString('utf8');
    else {
      try { name = new TextDecoder('gbk').decode(nameBuf); }
      catch (e) { name = nameBuf.toString('utf8'); }
    }
    p += 46 + nameLen + extraLen + cmtLen;
    if (!name || /\/$/.test(name) || /\\$/.test(name)) continue;
    const target = path.resolve(outDir, name);
    if (target !== path.resolve(outDir) && target.indexOf(root) !== 0) throw new Error('zip 含非法路径：' + name);
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('局部文件头损坏：' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(start, start + compSize);
    let out;
    if (method === 0) out = raw;
    else if (method === 8) out = zlib.inflateRawSync(raw);
    else throw new Error('不支持的压缩方式 ' + method + '：' + name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, out);
    files++;
  }
  return files;
}

/* zip 里可能带一层顶层目录（「鸿汇影 1.7.147\...」），统一压平到真正的程序根 */
function flattenRoot(dir) {
  for (let i = 0; i < 2; i++) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return dir; }
    const visible = names.filter((n) => n !== '__MACOSX' && !/^\.DS_Store$/i.test(n));
    if (visible.length !== 1) break;
    const sub = path.join(dir, visible[0]);
    try { if (!fs.statSync(sub).isDirectory()) break; } catch (e) { break; }
    dir = sub;
  }
  return dir;
}

/* 找到目录里的主程序 exe（排除 Uninstall / 更新器之类） */
function findMainExe(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return null; }
  const cands = names.filter((n) => /\.exe$/i.test(n) && !/^uninstall/i.test(n));
  if (!cands.length) return null;
  const exact = cands.find((n) => /^鸿汇影.*\.exe$/i.test(n));
  return exact || cands[0];
}

/* 替换器脚本：由新包 exe 以 ELECTRON_RUN_AS_NODE 执行，旧进程已退出，此时能安全覆盖 */
const APPLY_JS = String.raw`
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process');
const P = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const log = [];
function say(s) { log.push(new Date().toISOString() + ' ' + s); try { fs.appendFileSync(P.log, log[log.length - 1] + '\n'); } catch (e) {} }
function waitFor(ms, fn) { return new Promise((res) => { const t0 = Date.now(); const tick = () => { let ok = false; try { ok = fn(); } catch (e) { ok = false; } if (ok) return res(true); if (Date.now() - t0 > ms) return res(false); setTimeout(tick, 500); }; tick(); }); }
function canWrite(fp) { try { const t = fp + '.lockprobe'; fs.renameSync(fp, t); fs.renameSync(t, fp); return true; } catch (e) { return false; } }
function copyDir(from, to) { fs.mkdirSync(to, { recursive: true }); fs.cpSync(from, to, { recursive: true, force: true, errorOnExist: false }); }

(async () => {
  try {
    say('替换器启动，等待旧进程退出：' + P.appDir);
    const exePath = path.join(P.appDir, P.exeName);
    const okGone = await waitFor(P.waitOldMs || 120000, () => canWrite(exePath));
    if (!okGone) { say('旧进程一直没退出，放弃替换（保持现状，不改任何文件）'); fs.writeFileSync(P.result, JSON.stringify({ ok: false, reason: '旧进程未退出' })); process.exit(0); }
    say('旧进程已退出，开始备份');
    fs.mkdirSync(P.backupDir, { recursive: true });
    for (const n of [P.exeName, 'resources']) {
      const src = path.join(P.appDir, n);
      if (fs.existsSync(src)) { try { copyDir(src, path.join(P.backupDir, n)); } catch (e) { say('备份 ' + n + ' 失败：' + e.message); } }
    }
    say('备份完成，开始覆盖');
    copyDir(P.staging, P.appDir);
    say('覆盖完成，启动新版本');
    const child = cp.spawn(exePath, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    const ok = await waitFor(P.selfCheckMs || 90000, () => fs.existsSync(P.okFile));
    if (ok) {
      say('新版本启动自检通过');
      fs.writeFileSync(P.result, JSON.stringify({ ok: true, version: P.target }));
    } else {
      say('新版本自检超时，开始回滚');
      try { cp.execSync('taskkill /F /IM "' + P.exeName + '" /T', { stdio: 'ignore' }); } catch (e) {}
      await new Promise((r) => setTimeout(r, 1500));
      copyDir(P.backupDir, P.appDir);
      say('回滚完成，重新启动旧版本');
      try { const c2 = cp.spawn(exePath, [], { detached: true, stdio: 'ignore' }); c2.unref(); } catch (e) { say('启动旧版失败：' + e.message); }
      fs.writeFileSync(P.result, JSON.stringify({ ok: false, reason: '新版本启动后自检超时，已回滚' }));
    }
  } catch (e) {
    say('替换器异常：' + (e && e.stack || e));
    try { fs.writeFileSync(P.result, JSON.stringify({ ok: false, reason: String(e && e.message || e) })); } catch (e2) {}
  }
  process.exit(0);
})();
`;

/** 准备并拉起免安装自覆盖。返回 { ok, staged, spawned } —— 不自己退出，由调用方 quit */
function applyPortableUpdate(zipPath, o) {
  const appDir = String(o.appDir || '');
  const cur = String(o.current || '');
  const target = String(o.target || '');
  const relaunch = String(o.relaunch || '');
  const dataDir = String(o.dataDir || ctx.dir || path.join(os.tmpdir(), 'kh-auto-update'));
  const work = path.join(dataDir, 'updates');
  fs.mkdirSync(work, { recursive: true });
  /* 清掉上一轮遗留的 staging（里面有上次运行过的 exe，删不掉就跳过，不影响本次） */
  try {
    fs.readdirSync(work).filter((n) => /^\.kh-staging-/.test(n)).forEach((n) => {
      try { fs.rmSync(path.join(work, n), { recursive: true, force: true }); } catch (e) {}
    });
  } catch (e) {}
  const staging = path.join(work, '.kh-staging-' + (target || 'new'));
  const n = unzipTo(zipPath, staging);
  const flat = flattenRoot(staging);
  const mainExe = findMainExe(flat);
  if (!mainExe) throw new Error('免安装包解压后找不到主程序 exe');
  /* 客户版是 asar:false 打的，程序在 resources/app 目录里；开发端或改配置后可能是 app.asar 文件，两种都认 */
  const hasApp = fs.existsSync(path.join(flat, 'resources', 'app.asar')) || fs.existsSync(path.join(flat, 'resources', 'app'));
  if (!hasApp) throw new Error('免安装包不完整（resources 下既没有 app.asar 也没有 app 目录）');
  const backupDir = path.join(work, '.kh-backup-' + (cur || 'old'));
  const okFile = path.join(dataDir, 'update-ok.json');
  const result = path.join(work, 'update-result.json');
  const logFile = path.join(work, 'update.log');
  try { fs.unlinkSync(okFile); } catch (e) {}       // 自检标记必须先清掉，否则新版本没起来也会误判成功
  try { fs.unlinkSync(result); } catch (e) {}
  const applyJs = path.join(work, 'apply-portable.js');
  fs.writeFileSync(applyJs, APPLY_JS);
  const pending = {
    appDir: appDir, exeName: path.basename(relaunch || mainExe), staging: flat,
    backupDir: backupDir, okFile: okFile, result: result, log: logFile,
    target: target, waitOldMs: 120000, selfCheckMs: 90000
  };
  const pendingFile = path.join(work, 'pending.json');
  fs.writeFileSync(pendingFile, JSON.stringify(pending, null, 1));
  /* 用新包的 exe 当 Node 跑替换器：它此刻还在 staging 里，没有运行过，可以安全执行 */
  const stagingExe = path.join(flat, mainExe);
  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  const spawnFn = (ctx && typeof ctx.spawn === 'function') ? ctx.spawn : require('child_process').spawn;
  const child = spawnFn(stagingExe, [applyJs, pendingFile], { detached: true, stdio: 'ignore', env: env, windowsHide: true });
  if (child && child.unref) child.unref();
  return { ok: true, staged: flat, files: n, spawned: true, log: logFile, result: result };
}

function installSilent(file, appDir, relaunch) {
  const cmd = 'timeout /t 3 /nobreak >nul & "' + file + '" /S /D=' + appDir +
    ' & timeout /t 2 /nobreak >nul & start "" "' + relaunch + '"';
  ctx.spawn('cmd.exe', ['/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/* 主流程：检查一次 */
function checkOnce(opts) {
  const o = opts || {};
  const st = readState();
  st.current = String(o.current || st.current || '');
  /* 形态决定下载与安装方式：有 Uninstall*.exe 是 Setup 装出来的，否则按免安装处理 */
  const appDir0 = String(o.appDir || '');
  st.form = String(o.form || (appDir0 ? (isSetupDir(appDir0) ? 'setup' : 'portable') : (st.form || 'setup')));
  st.channel = String(o.channel || st.channel || localChannel());
  const manifestUrl = String(o.manifestUrl || st.manifestUrl || channelManifestUrl());
  return new Promise((resolve) => {
    fetchJson(manifestUrl, (err, m) => {
      st.lastCheck = new Date().toISOString();
      if (err) {
        st.attempts = (Number(st.attempts) || 0) + 1;
        st.lastResult = '检查失败：' + err.message;
        writeState(st);
        emit('check-failed', { reason: err.message, attempts: st.attempts });
        return resolve({ ok: false, reason: err.message, attempts: st.attempts, retryIn: nextDelay(st.attempts) });
      }
      const p = plan(m, st);
      st.lastResult = p.action;
      if (p.action !== 'download' && p.action !== 'install') {
        st.attempts = 0;
        writeState(st);
        if (p.action === 'notice' || p.action === 'uptodate') emit(p.action === 'notice' ? 'update-available' : 'uptodate', { remote: p.remote || '', current: p.current || '' });
        return resolve({ ok: true, plan: p });
      }
      st.attempts = 0;
      writeState(st);
      const dir = String(o.updateDir || st.updateDir || path.join(os.tmpdir(), 'kh-updates'));
      st.updateDir = dir;
      const dest = path.join(dir, p.file);
      /* 包级增量复用（1.7.132）：本地已有同版本且 SHA256 相符的安装包，直接跳过下载。
         与 blockmap 同源思路但零风险——块级拼装留到下一轮，这里先把「重复下整包」消掉。 */
      let reused = false;
      try {
        if (fs.existsSync(dest)) {
          const h = sha256File(dest);
          if (h && h.toLowerCase() === String(p.sha256).toLowerCase()) reused = true;
        }
      } catch (e0) {}
      if (reused) {
        emit('reuse', { version: p.remote, file: dest });
        st.lastResult = '本地已有同版本安装包，复用不重下';
        writeState(st);
      } else {
        emit('download-start', { remote: p.remote, url: p.url });
      }
      const afterDownload = (e2) => {
        if (e2) {
          st.attempts = 1;
          st.lastResult = '下载失败：' + e2.message;
          writeState(st);
          emit('download-failed', { reason: e2.message });
          return resolve({ ok: false, reason: e2.message, attempts: 1, retryIn: nextDelay(1) });
        }
        let got = '';
        try { got = sha256File(dest); } catch (e3) { got = ''; }
        if (got.toLowerCase() !== String(p.sha256).toLowerCase()) {
          try { fs.unlinkSync(dest); } catch (e4) {}
          st.attempts = 1;
          st.lastResult = 'SHA256 不符，已删除安装包';
          writeState(st);
          emit('verify-failed', { expect: p.sha256, got: got });
          return resolve({ ok: false, reason: 'SHA256 不符（期望 ' + p.sha256.slice(0, 12) + '… 实得 ' + got.slice(0, 12) + '…），已删除安装包', attempts: 1 });
        }
        st.lastResult = '已下载并校验通过 v' + p.remote;
        writeState(st);
        emit('ready', { version: p.remote, file: dest });
        if (p.action === 'install' && o.autoInstall !== false) {
          const appDir = String(o.appDir || '');
          /* 免安装目录：走 zip 自覆盖（1.7.147）——不碰 Setup，不需要签名 */
          if (p.kind === 'zip') {
            if (!appDir) return resolve({ ok: true, plan: p, ready: true, installed: false, reason: '缺少程序目录，无法自覆盖' });
            if (st.lastInstallNoChange) {
              emit('install-skipped', { reason: '上次安装后版本没变，已停止自动安装（只提示）' });
              return resolve({ ok: true, plan: p, ready: true, installed: false, reason: '上次安装未生效，停止自动安装' });
            }
            try {
              const r = applyPortableUpdate(dest, {
                appDir: appDir, current: st.current, target: p.remote,
                relaunch: o.relaunch, dataDir: (ctx && ctx.dir) || o.updateDir
              });
              st.lastResult = '已拉起免安装自覆盖 v' + p.remote;
              writeState(st);
              emit('install-launched', { version: p.remote, staging: r.staged, log: r.log });
              setTimeout(() => { try { ctx.app.quit(); } catch (e) { process.exit(0); } }, 900);
              return resolve({ ok: true, plan: p, ready: true, installed: true, mode: 'portable-copy' });
            } catch (e5) {
              st.lastResult = '自覆盖准备失败：' + (e5 && e5.message || e5);
              writeState(st);
              emit('install-skipped', { reason: String(e5 && e5.message || e5) });
              return resolve({ ok: true, plan: p, ready: true, installed: false, reason: String(e5 && e5.message || e5) });
            }
          }
          if (!appDir || !isSetupDir(appDir)) {
            emit('install-skipped', { reason: '当前是免安装版目录，已降级为「下载好等你手动装」' });
            return resolve({ ok: true, plan: p, ready: true, installed: false, reason: '免安装版目录，不执行静默覆盖' });
          }
          if (st.lastInstallNoChange) {
            emit('install-skipped', { reason: '上次安装后版本没变，已停止自动安装（只提示）' });
            return resolve({ ok: true, plan: p, ready: true, installed: false, reason: '上次安装未生效，停止自动安装' });
          }
          installSilent(dest, appDir, String(o.relaunch || ''));
          st.lastResult = '已触发静默安装 v' + p.remote;
          writeState(st);
          return resolve({ ok: true, plan: p, ready: true, installed: true });
        }
        resolve({ ok: true, plan: p, ready: true, installed: false });
      };
      if (reused) { afterDownload(null); return; }
      download(p.url, dest, afterDownload, { sha256: p.sha256 });
    });
  });
}

/* 启动后自检：上次装了但版本没变 → 记下来，停止自动安装 */
function detectInstallNoChange(current, state) {
  const st = state || readState();
  const pending = String(st.lastResult || '');
  if (/已触发静默安装 v/.test(pending)) {
    const want = pending.replace(/.*v/, '');
    st.lastInstallNoChange = (cmp(current, want) < 0);
    st.lastResult = st.lastInstallNoChange ? '上次安装未生效（仍为 v' + current + '）' : '升级已完成 v' + current;
    writeState(st);
  }
  return st;
}

function start(opts) {
  ctx = {
    app: opts.app, spawn: opts.spawn, notify: opts.notify,
    dir: opts.dir || (opts.app && opts.app.getPath ? opts.app.getPath('userData') : path.join(os.tmpdir(), 'kh-auto-update'))
  };
  const st = readState();
  if (String(st.mode) === 'off') return { ok: false, reason: '自动检查已关闭' };
  const cur = String(opts.version || '');
  const appDir = String(opts.appDir || '');
  const form = String(opts.form || (appDir ? (isSetupDir(appDir) ? 'setup' : 'portable') : 'setup'));
  detectInstallNoChange(cur, st);
  const interval = Math.max(30, Number(opts.intervalMin || 360)) * 60 * 1000;
  const first = setTimeout(() => { checkOnce({ current: cur, appDir: appDir, form: form, relaunch: opts.relaunch, updateDir: opts.updateDir, autoInstall: opts.autoInstall }); }, Number(opts.firstDelayMs || 180000));
  if (first.unref) first.unref();
  const timer = setInterval(() => { checkOnce({ current: cur, appDir: appDir, form: form, relaunch: opts.relaunch, updateDir: opts.updateDir, autoInstall: opts.autoInstall }); }, interval);
  if (timer.unref) timer.unref();
  return { ok: true, intervalMin: Math.round(interval / 60000), mode: st.mode, form: form };
}

module.exports = {
  cmp, checkDownloadUrl, sha256File, plan, nextDelay, checkOnce, detectInstallNoChange, start, readState, writeState,
  channelManifestUrl, DEFAULT_MANIFEST,
  unzipTo, flattenRoot, findMainExe, isSetupDir, applyPortableUpdate, download
};
