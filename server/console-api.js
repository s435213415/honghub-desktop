/* 鸿汇影 · 本机控制台后端（开发端自用，不随客户包暴露）
   提供三件事：
     1) /api/console/status  一屏看全：版本、三件套哈希、公网三链自检、设备版本分布、最近出包
     2) /api/console/build   一键出客户包 / 出开发端包 / 体检，日志落到 logs\ui-*
     3) /api/console/log     读构建日志尾部，供页面轮询
   安全：只允许本机回环或 DEV_MODE 访问，公网一律 404。 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const LOGS = path.join(ROOT, 'logs');
const DATA = path.join(__dirname, 'data');

let RUNNING = null;          // { target, file, startedAt, child }
let PUB_CACHE = { at: 0, data: null };
const PUB_TTL = 20000;

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readJson(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dflt; }
}
function stat(p) {
  try { const s = fs.statSync(p); return { size: s.size, at: s.mtime.toISOString(), mtimeMs: s.mtimeMs }; } catch (e) { return null; }
}
function shaOf(name) {
  try {
    const t = fs.readFileSync(path.join(DIST, name + '.sha256'), 'utf8').trim();
    const m = t.match(/[a-f0-9]{64}/i);
    return m ? m[0].toLowerCase() : '';
  } catch (e) { return ''; }
}
/* ---------- 公网三链自检：HEAD 三个客户直链，看能不能真下到 ---------- */
function head(url, timeout) {
  return new Promise(function (resolve) {
    const t0 = Date.now();
    let u;
    try { u = new URL(url); } catch (e) { resolve({ ok: false, code: 0, ms: 0 }); return; }
    const req = https.request({ method: 'GET', hostname: u.hostname, path: u.pathname + u.search, timeout: timeout || 8000, headers: { 'User-Agent': 'HongHub-Console', Range: 'bytes=0-0' } }, function (r) {
      r.resume();
      /* Range 请求只回 1 字节，真实大小在 Content-Range 的 /总数 里 */
      const cr = String(r.headers['content-range'] || '');
      const m = cr.match(/\/(\d+)\s*$/);
      const total = m ? Number(m[1]) : Number(r.headers['content-length'] || 0);
      resolve({ ok: r.statusCode >= 200 && r.statusCode < 400, code: r.statusCode, ms: Date.now() - t0, size: total, total: total });
    });
    req.on('timeout', function () { req.destroy(); resolve({ ok: false, code: 0, ms: Date.now() - t0, note: '超时' }); });
    req.on('error', function (e) { resolve({ ok: false, code: 0, ms: Date.now() - t0, note: e.code || e.message }); });
    req.end();
  });
}
function getText(url, timeout) {
  return new Promise(function (resolve) {
    const t0 = Date.now();
    let u;
    try { u = new URL(url); } catch (e) { resolve({ ok: false, code: 0, ms: 0, text: '' }); return; }
    const req = https.request({ method: 'GET', hostname: u.hostname, path: u.pathname + u.search, timeout: timeout || 10000, headers: { 'User-Agent': 'HongHub-Console' } }, function (r) {
      let buf = '';
      r.setEncoding('utf8');
      r.on('data', function (c) { if (buf.length < 500000) buf += c; });
      r.on('end', function () { resolve({ ok: r.statusCode >= 200 && r.statusCode < 400, code: r.statusCode, ms: Date.now() - t0, text: buf }); });
    });
    req.on('timeout', function () { req.destroy(); resolve({ ok: false, code: 0, ms: Date.now() - t0, note: '超时', text: '' }); });
    req.on('error', function (e) { resolve({ ok: false, code: 0, ms: Date.now() - t0, note: e.code || e.message, text: '' }); });
    req.end();
  });
}
/* 自检不只是"能不能打开"：还要看挂出去的到底是不是客户该拿的那三个包、大小和哈希跟清单对不对得上。
   之前 /get 把开发端包当客户包挂出去、desktop-setup.exe 别名指向旧包，都是能打开但内容错的，
   只看状态码根本发现不了。 */
function checkPublic(base, ver) {
  if (PUB_CACHE.data && Date.now() - PUB_CACHE.at < PUB_TTL) return Promise.resolve(PUB_CACHE.data);
  const b = String(base || '').replace(/\/+$/, '');
  if (!b) return Promise.resolve([]);
  const mf = readJson(path.join(DIST, 'remote-manifest.json'), {}) || {};
  const wantSize = {
    desktop: Number(mf.desktopSize || 0),
    portable: Number(mf.portableSize || 0),
    hap: Number(mf.hapSize || 0)
  };
  const sizeNote = function (got, want) {
    if (!want) return { ok: got > 0, detail: got > 0 ? (got + ' B（清单没写大小，无法比对）') : '拿不到大小' };
    if (got === want) return { ok: true, detail: got + ' B · 与清单一致' };
    return { ok: false, detail: '实际 ' + got + ' B，清单 ' + want + ' B，差 ' + (got - want) + ' B（客户端会校验失败）' };
  };
  const urls = [
    { label: '下载页 /get', url: b + '/get' },
    { label: '更新清单', url: b + '/remote-manifest.json' },
    { label: '安装包', url: b + '/download/desktop-setup.exe', sizeOf: 'desktop' },
    { label: '免安装包', url: b + '/download/' + encodeURIComponent('鸿汇影免安装 ' + ver + '.zip'), sizeOf: 'portable' },
    { label: '开鸿包', url: b + '/download/HongHubMovie.hap', sizeOf: 'hap' }
  ];
  const pageChk = getText(urls[0].url).then(function (r) {
    if (!r.ok) return { label: '下载页内容', ok: false, code: r.code, ms: r.ms, detail: r.note || '页面打不开' };
    const m = r.text.match(/window\.DL\s*=\s*(\{[\s\S]*?\});/);
    if (!m) return { label: '下载页内容', ok: false, ms: r.ms, detail: '页面里没有下载数据' };
    let dl = {};
    try { dl = JSON.parse(m[1]); } catch (e) { return { label: '下载页内容', ok: false, ms: r.ms, detail: '下载数据解析失败' }; }
    const s = dl.setup || {}, z = dl.zip || {}, h = dl.hap || {};
    const bad = [];
    if (!/^鸿汇影桌面版 Setup \d+\.\d+\.\d+\.exe$/.test(s.name || '')) bad.push('安装包名不规范：' + (s.name || '空'));
    if (!/^鸿汇影免安装 \d+\.\d+\.\d+\.zip$/.test(z.name || '')) bad.push('免安装包名不规范（可能是开发端包）：' + (z.name || '空'));
    if (!/^(HongHubMovie|honghub-harmony)\.hap$/.test(h.name || '')) bad.push('开鸿包名不规范：' + (h.name || '空'));
    if (!s.sha) bad.push('安装包没有哈希');
    if (!z.sha) bad.push('免安装包没有哈希');
    if (s.sha && mf.desktopSha256 && s.sha !== String(mf.desktopSha256)) bad.push('安装包哈希与清单不符');
    if (z.sha && mf.portableSha256 && z.sha !== String(mf.portableSha256)) bad.push('免安装包哈希与清单不符');
    return { label: '下载页内容', ok: bad.length === 0, ms: r.ms, detail: bad.length ? bad.join('；') : '三件名称与哈希都对得上' };
  });
  const rest = Promise.all(urls.map(function (x) {
    return head(x.url).then(function (r) {
      const item = Object.assign({}, x, r);
      if (x.sizeOf) {
        const note = sizeNote(r.total || 0, wantSize[x.sizeOf] || 0);
        item.ok = r.ok && note.ok;
        item.detail = note.detail;
      } else if (r.ok) {
        item.detail = 'HTTP ' + r.code;
      }
      return item;
    });
  }));
  return Promise.all([pageChk, rest]).then(function (pair) {
    const list = pair[1].slice();
    list.splice(1, 0, pair[0]);
    PUB_CACHE = { at: Date.now(), data: list };
    return list;
  });
}
/* ---------- 设备版本分布 ---------- */
function deviceStats() {
  const p = path.join(DATA, 'devices.jsonl');
  const out = { total: 0, byVersion: {}, byPlatform: {}, note: '按真实客户端去重，不含测试、浏览器探活和系统模板' };
  const rel = readJson(path.join(DIST, 'release.json'), {}) || {};
  const curCode = Number(rel.versionCode || 0);
  const curName = String(rel.versionName || '');
  let opt = null;
  try { opt = require('./device-optimizer'); } catch (e) { opt = null; }
  let lines = [];
  try {
    const buf = fs.readFileSync(p, 'utf8').trim().split('\n');
    lines = buf.slice(-3000);
  } catch (e) { return out; }
  const seen = {};
  lines.reverse().forEach(function (ln) {
    let o; try { o = JSON.parse(ln); } catch (e) { return; }
    const id = o.deviceId || o.id || o.fp || o.machine || '';
    if (!id) return;
    /* 设备总数只算真正装了客户端并上报的实体机：过滤掉 HeadlessChrome / 测试 ID /
       浏览器页面探活，并按物理机指纹归并（同一台开鸿重装留下的多个 deviceId 算一台）。 */
    if (opt && opt.isRealClient && !opt.isRealClient(o)) return;
    const phys = (opt && opt.physicalKeyOf) ? opt.physicalKeyOf(o) : id;
    /* 版本名藏在 UA 里："...鸿汇影桌面版/1.7.150 Chrome/..."。
       有名字用名字；只有版本号且正好等于当前版本号，就按当前版本名算（否则同一个版本会分列成
       "v1.7.150" 和 "#1000264" 两行，看着像两台不同版本）；其余只能显示 #码。 */
    const ua = String(o.os || o.ua || o.osFullName || '');
    const m = ua.match(/鸿汇影桌面版\/([\d.]+)/);
    const code = Number(o.versionCode || o.appCode || 0);
    let v;
    if (m) v = 'v' + m[1];
    else if (code && curCode && code === curCode) v = 'v' + curName;
    else if (code) v = '#' + code;
    else v = '未知';
    const pf = o.platform || o.kind || '未知';
    if (!seen[phys]) seen[phys] = { v: v, p: pf };
  });
  Object.keys(seen).forEach(function (k) {
    out.total += 1;
    out.byVersion[seen[k].v] = (out.byVersion[seen[k].v] || 0) + 1;
    out.byPlatform[seen[k].p] = (out.byPlatform[seen[k].p] || 0) + 1;
  });
  return out;
}
/* ---------- 最近出包：logs 目录里最新的构建记录 ---------- */
function recentBuilds(n) {
  try {
    return fs.readdirSync(LOGS)
      .filter(function (f) { return /^(oneclick|pack-dev|ui-|doctor)/.test(f) && /\.txt$/.test(f); })
      .map(function (f) { const s = stat(path.join(LOGS, f)); return { name: f, at: s ? s.at : '', size: s ? s.size : 0 }; })
      .sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); })
      .slice(0, n || 5);
  } catch (e) { return []; }
}
/* ---------- 历史版本：出事了要把某台机器装回旧版 ---------- */
function listArchives() {
  const d = path.join(DIST, '_archive_public_versions');
  try {
    return fs.readdirSync(d)
      .filter(function (n) { return /^v\d+\.\d+\.\d+$/.test(n); })
      .sort().reverse().slice(0, 12)
      .map(function (n) {
        const dir = path.join(d, n);
        let setup = '';
        try { setup = fs.readdirSync(dir).filter(function (f) { return /Setup.*\.exe$/i.test(f); })[0] || ''; } catch (e) {}
        return { version: n.replace(/^v/, ''), setup: setup, hasSetup: !!setup };
      });
  } catch (e) { return []; }
}
function stageArchive(ver, cb) {
  const v = String(ver || '').replace(/^v/, '');
  const hit = listArchives().filter(function (x) { return x.version === v; })[0];
  if (!hit || !hit.setup) return cb({ ok: false, error: '这个版本没有可用的安装包' });
  const outDir = path.join(require('os').homedir(), 'Desktop', '鸿汇影·回装 ' + v);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}
  const src = path.join(DIST, '_archive_public_versions', 'v' + v, hit.setup);
  /* 拷出来重命名成看得懂的名字，别让对方收到一个 desktop-setup.exe */
  const nice = path.join(outDir, '鸿汇影桌面版 Setup ' + v + '.exe');
  try { fs.copyFileSync(src, nice); } catch (e) { return cb({ ok: false, error: '复制失败：' + e.message }); }
  cb({ ok: true, dir: outDir, file: path.basename(nice), version: v });
}

/* ---------- 状态 ---------- */
function status(host, buildIdValue, cb) {
  const art = readJson(path.join(DIST, 'release.json'), {}) || {};
  const mf = readJson(path.join(DIST, 'remote-manifest.json'), {}) || {};
  const ep = readJson(path.join(__dirname, 'public-endpoint.json'), {}) || {};
  const a = art.artifacts || {};
  const ver = art.versionName || mf.versionName || '';
  const zipName = '鸿汇影免安装 ' + ver + '.zip';
  const out = {
    ok: true,
    version: { name: ver, code: art.versionCode || mf.versionCode || 0, buildId: buildIdValue || '' },
    endpoint: { baseUrl: ep.baseUrl || '', distribution: ep.distribution || '' },
    artifacts: {
      desktop: Object.assign({ file: (a.desktop && a.desktop.file) || 'desktop-setup.exe' }, (a.desktop || {}), { exists: !!stat(path.join(DIST, '鸿汇影桌面版 Setup ' + ver + '.exe')), shaFile: shaOf('鸿汇影桌面版 Setup ' + ver + '.exe') }),
      portable: Object.assign({ file: zipName }, { size: (stat(path.join(DIST, zipName)) || {}).size || 0, sha256: mf.portableSha256 || shaOf(zipName), exists: !!stat(path.join(DIST, zipName)) }),
      hap: Object.assign({}, (a.hap || {}), {
        /* 页面和 /download 对外给的是 HongHubMovie.hap（release.json 里记录的是 honghub-harmony.hap），
           这里统一显示对外那个名字，避免看着像两个文件 */
        file: 'HongHubMovie.hap',
        size: (stat(path.join(DIST, 'HongHubMovie.hap')) || {}).size || (a.hap && a.hap.size) || 0,
        exists: !!stat(path.join(DIST, 'HongHubMovie.hap'))
      })
    },
    /* 开发端自用包（含"（开发端）"那份）：只在控制台看得到，公网永远 404 */
    devZip: (function () {
      let names = [];
      try { names = fs.readdirSync(DIST).filter(function (n) { return /（开发端）\.zip$/.test(n); }); } catch (e) { names = []; }
      if (!names.length) return { exists: false };
      names.sort(function (a, b) { return (stat(path.join(DIST, b)) || {}).mtimeMs - (stat(path.join(DIST, a)) || {}).mtimeMs; });
      const n = names[0];
      const s = stat(path.join(DIST, n)) || {};
      return { exists: true, file: n, size: s.size || 0, at: s.at || '', mb: s.size ? (s.size / 1048576).toFixed(1) : '' };
    })(),
    devices: deviceStats(),
    builds: recentBuilds(6),
    archives: listArchives(),
    running: RUNNING ? { target: RUNNING.target, file: RUNNING.file, startedAt: RUNNING.startedAt } : null,
    uptimeSec: Math.round(process.uptime()),
    memMB: Math.round(process.memoryUsage().rss / 1048576)
  };
  checkPublic(ep.baseUrl, ver).then(function (checks) {
    out.public = { baseUrl: ep.baseUrl || '', checks: checks };
    cb(out);
  }).catch(function () {
    out.public = { baseUrl: ep.baseUrl || '', checks: [] };
    cb(out);
  });
}
/* ---------- 构建 ---------- */
const TARGETS = {
  client: { script: 'scripts/oneclick-release.js', args: ['--skip-hap'], note: '出客户三件套（约 3-4 分钟）' },
  dev: { script: 'scripts/pack-dev-zip.js', args: ['--force'], note: '出开发端自用包（约 1-2 分钟）' },
  check: { script: 'scripts/doctor.js', args: [], note: '出包前体检' },
  /* 只读：核对 7 处版本号是否一致，不改任何文件 */
  vercheck: { script: 'scripts/version.js', args: ['--check'], note: '版本号一致性检查（只读）' },
  /* 危险动作：升一个版本号并立刻出客户包。桌面那个 .cmd 走的也是这个脚本，含 hold 保护。 */
  bump: { script: 'scripts/bump-release.js', args: [], note: '升版本并出客户包（约 4-6 分钟，会给所有客户推新版）' },
  device: {
    exe: 'C:\\Users\\admin\\Desktop\\软件开发工具\\command-line-tools\\sdk\\26.0.1\\toolchains\\hdc.exe',
    args: ['install', '-r', path.join(ROOT, 'dist', 'HongHubMovie.hap')],
    note: '把开鸿包装到设备（需要设备已连上）'
  }
};
function build(target, cb) {
  const t = TARGETS[target];
  if (!t) return cb({ ok: false, error: '未知目标：' + target });
  if (RUNNING) return cb({ ok: false, error: '已有任务在跑：' + RUNNING.target });
  /* 装设备前先问一句有没有板子：没连上就直接说清楚，别让用户点完盯着日志等半天 */
  if (target === 'device') {
    let txt = '';
    try {
      const r = require('child_process').spawnSync(t.exe, ['list targets'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      txt = String((r.stdout || '') + (r.stderr || '')).trim();
    } catch (e) { txt = ''; }
    if (!txt || /\[Empty\]/i.test(txt)) {
      return cb({ ok: false, error: '没检测到开发板。用 USB 连上设备、开发者模式打开、hdc list targets 能看到序列号后，再点这个按钮。' });
    }
  }
  try { fs.mkdirSync(LOGS, { recursive: true }); } catch (e) {}
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(LOGS, 'ui-' + stamp + '-' + target + '.txt');
  const child = spawn(t.exe || process.execPath, t.exe ? t.args : [path.join(ROOT, t.script)].concat(t.args), {
    cwd: ROOT, windowsHide: true,
    env: Object.assign({}, process.env, { KH_DEV_MODE: '1' })
  });
  const sink = fs.createWriteStream(file, { flags: 'a' });
  child.stdout.pipe(sink);
  child.stderr.pipe(sink);
  RUNNING = { target: target, file: path.relative(ROOT, file), startedAt: new Date().toISOString(), child: child, code: null };
  child.on('close', function (code) {
    try { sink.write('\n[控制台] 退出码 ' + code + '\n'); sink.end(); } catch (e) {}
    RUNNING.code = code;
    setTimeout(function () { if (RUNNING && RUNNING.child === child) RUNNING = null; }, 5000);
  });
  cb({ ok: true, target: target, file: path.relative(ROOT, file), note: t.note });
}
function logTail(name, tail, cb) {
  const safe = path.basename(String(name || ''));
  if (!/^[\w.\-]+\.txt$/.test(safe)) return cb(null);
  let text = '';
  try { text = fs.readFileSync(path.join(LOGS, safe), 'utf8'); } catch (e) { return cb(null); }
  const lines = text.split(/\r?\n/);
  const n = Math.max(20, Math.min(600, Number(tail) || 200));
  cb(lines.slice(-n).join('\n'));
}
/* ---------- 路由 ---------- */
function route(req, res, u, opts) {
  const isLocal = !!(opts && opts.isLocal);
  const devMode = !!(opts && opts.devMode);
  if (!isLocal && !devMode) { json(res, 404, { ok: false, error: 'not found' }); return true; }
  const p = u.pathname;
  if (p === '/api/console/status' && req.method === 'GET') {
    status(req.headers.host, (opts && opts.buildId) || '', function (o) { json(res, 200, o); });
    return true;
  }
  if (p === '/api/console/build' && req.method === 'POST') {
    let body = '';
    req.on('data', function (c) { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', function () {
      let t = '';
      try { t = (JSON.parse(body || '{}') || {}).target || ''; } catch (e) {}
      build(t, function (o) { json(res, o.ok ? 200 : 400, o); });
    });
    return true;
  }
  if (p === '/api/console/stage' && req.method === 'POST') {
    let body = '';
    req.on('data', function (c) { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', function () {
      let v = '';
      try { v = (JSON.parse(body || '{}') || {}).version || ''; } catch (e) {}
      stageArchive(v, function (o) { json(res, o.ok ? 200 : 400, o); });
    });
    return true;
  }
  if (p === '/api/console/log' && req.method === 'GET') {
    logTail(u.searchParams.get('name'), u.searchParams.get('tail'), function (text) {
      if (text === null) { json(res, 404, { ok: false, error: 'no log' }); return; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
    });
    return true;
  }
  json(res, 404, { ok: false, error: 'not found' });
  return true;
}

module.exports = { route: route };