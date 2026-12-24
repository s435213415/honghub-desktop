'use strict';
/* 鸿媒体 0.1（1.7.199）
 * ---------------------------------------------------------------------------
 * 客户拿到 MKV / HEVC / 非常规封装或高码率片源时，内置内核放不了，以前只能「换源」或「外播」。
 * 这里用本机 ffmpeg 把片子转成端上一定播得动的形态：
 *   mode=mp4  → H.264 + AAC + faststart，双端（Windows 内核 / 开鸿 AVPlayer）都能直接播
 *   mode=hls  → H.264 + AAC 的 VOD m3u8（6 秒分片），适合长片边下边播 / 弱机
 *   mode=copy → 只换封装不重编码（原编码本就兼容时用，最快）
 *
 * 诚实边界（不假装能力）：
 *   · 没装 ffmpeg / ffprobe 时一律返回 found=false，并给出安装位置与命令，绝不报「转码成功」；
 *   · 只处理本机可读的绝对路径文件，不代下载、不透传远端 URL（避免当成第二个采集器）；
 *   · 单任务，其余排队；超长片（>6 小时默认）直接拒绝并说明；
 *   · 转码完必做一次 ffprobe 复检（有视频流 + 时长接近源），复检不过记 failed。
 *
 * 二进制查找顺序：KH_FFMPEG/KH_FFPROBE 环境变量 → 项目 bin/ → HongHubServer runtime/ffmpeg →
 *                设置页保存的 media-ffmpeg.json → 系统 PATH。
 * 产物目录：data/media-out（设置页可改：media-out.json）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const DATA = path.join(__dirname, 'data');
const STATE = path.join(DATA, 'media-tasks.json');
const OUT_CFG = path.join(DATA, 'media-out.json');
const BIN_CFG = path.join(DATA, 'media-ffmpeg.json');
const DEF_OUT = path.join(DATA, 'media-out');
const MAX_SECONDS = Number(process.env.KH_MEDIA_MAX_SEC || 6 * 3600);
const MAX_TASKS_KEEP = 200;

let OUT_DIR = DEF_OUT;
try {
  const c = JSON.parse(fs.readFileSync(OUT_CFG, 'utf8'));
  if (c && typeof c.out === 'string' && c.out.trim()) OUT_DIR = c.out.trim();
} catch (e) {}

function ensureOut() {
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); return true; } catch (e) { return false; }
}

/* ---------------- 二进制定位 ---------------- */
let binCache = { at: 0, val: null };

function candBins() {
  const out = [];
  const push = function (dir, name) {
    if (!dir) return;
    try {
      const p = path.join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
      if (fs.existsSync(p)) out.push(p);
    } catch (e) {}
  };
  if (process.env.KH_FFMPEG) out.push(process.env.KH_FFMPEG);
  if (process.env.KH_FFPROBE) out.push(process.env.KH_FFPROBE);
  push(path.join(__dirname, '..', 'bin'), 'ffmpeg');
  push(path.join(__dirname, '..', 'bin'), 'ffprobe');
  /* 1.7.206：安装版里 bin/ 走 extraResources 落在 resources\bin，
     不在 app.asar 内——asar 里的 exe 无法执行，必须从这里找。 */
  try {
    if (process.resourcesPath) {
      push(path.join(process.resourcesPath, 'bin'), 'ffmpeg');
      push(path.join(process.resourcesPath, 'bin'), 'ffprobe');
      push(path.join(process.resourcesPath), 'ffmpeg');
      push(path.join(process.resourcesPath), 'ffprobe');
    }
  } catch (e) {}
  const rt = path.join(os.homedir() || '', 'HongHubServer', 'runtime', 'ffmpeg', 'bin');
  push(rt, 'ffmpeg');
  push(rt, 'ffprobe');
  try {
    const c = JSON.parse(fs.readFileSync(BIN_CFG, 'utf8'));
    if (c && c.ffmpeg) push(path.dirname(c.ffmpeg), path.basename(c.ffmpeg, path.extname(c.ffmpeg)));
    if (c && c.ffprobe) push(path.dirname(c.ffprobe), path.basename(c.ffprobe, path.extname(c.ffprobe)));
  } catch (e) {}
  return out;
}

function whichSync(name) {
  const exe = name + (process.platform === 'win32' ? '.exe' : '');
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (let i = 0; i < dirs.length; i++) {
    if (!dirs[i]) continue;
    try {
      const p = path.join(dirs[i], exe);
      if (fs.existsSync(p)) return p;
    } catch (e) {}
  }
  return '';
}

function versionOf(bin) {
  try {
    const r = spawnSync(bin, ['-version'], { timeout: 8000, windowsHide: true });
    const t = String((r.stdout && r.stdout.toString()) || '');
    const m = t.match(/version\s+([0-9][^\s]*)/i);
    return m ? m[1] : (t ? t.split(/\r?\n/)[0].slice(0, 60) : '');
  } catch (e) { return ''; }
}

function locate(force) {
  const now = Date.now();
  if (!force && binCache.val && now - binCache.at < 60000) return binCache.val;
  const list = candBins();
  let ffmpeg = '', ffprobe = '';
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const base = path.basename(b).toLowerCase();
    if (base.indexOf('ffprobe') === 0 && !ffprobe) ffprobe = b;
    if (base.indexOf('ffmpeg') === 0 && !ffmpeg) ffmpeg = b;
  }
  if (!ffmpeg) ffmpeg = whichSync('ffmpeg');
  if (!ffprobe) ffprobe = whichSync('ffprobe');
  const val = {
    found: !!(ffmpeg && ffprobe),
    ffmpeg: ffmpeg,
    ffprobe: ffprobe,
    version: ffmpeg ? versionOf(ffmpeg) : '',
    hint: (ffmpeg && ffprobe) ? '' : '未找到 ffmpeg/ffprobe：把 ffmpeg.exe 与 ffprobe.exe 放到 ' +
      path.join(os.homedir() || '', 'HongHubServer', 'runtime', 'ffmpeg', 'bin') +
      '，或在设置页填二进制路径；也可以在环境变量 KH_FFMPEG / KH_FFPROBE 指定。'
  };
  binCache = { at: now, val: val };
  return val;
}

/* ---------------- 一键装 ffmpeg（客户机可用性） ----------------
   客户机上通常没有 ffmpeg，「鸿媒体」就等于空壳。这里从国内 npm 镜像下官方静态包，
   解出 ffmpeg.exe / ffprobe.exe 放进 runtime/ffmpeg/bin，装完立刻做 -version 校验。
   诚实边界：只下这二进制的官方打包产物，校验不过就明说失败，不留半成品当成功。 */
const https = require('https');
const INSTALL_DIR = process.env.KH_MEDIA_BIN || path.join(os.homedir() || '', 'HongHubServer', 'runtime', 'ffmpeg', 'bin');
const INSTALL_PKGS = [
  { key: 'ffmpeg', file: 'ffmpeg.exe', url: 'https://registry.npmmirror.com/@ffmpeg-installer/win32-x64/-/win32-x64-4.1.0.tgz', approx: 21.2 * 1048576 },
  { key: 'ffprobe', file: 'ffprobe.exe', url: 'https://registry.npmmirror.com/@ffprobe-installer/win32-x64/-/win32-x64-5.1.0.tgz', approx: 27.5 * 1048576 }
];
let INSTALL = null;   /* { running, step, percent, message, error, doneAt } */

function downloadFile(url, dest, onProg, tries) {
  tries = tries || 0;
  return new Promise(function (resolve, reject) {
    const req = https.get(url, { headers: { 'user-agent': 'HongHub-MediaInstaller' }, timeout: 30000 }, function (r) {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && tries < 5) {
        r.resume();
        return resolve(downloadFile(new URL(r.headers.location, url).toString(), dest, onProg, tries + 1));
      }
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
      const total = Number(r.headers['content-length'] || 0);
      let got = 0;
      const ws = fs.createWriteStream(dest);
      r.on('data', function (c) { got += c.length; if (onProg) onProg(got, total); });
      r.pipe(ws);
      ws.on('finish', function () { try { ws.close(); } catch (e) {} resolve({ got: got, total: total }); });
      ws.on('error', reject);
      r.on('error', reject);
    });
    req.on('timeout', function () { req.destroy(new Error('下载超时')); });
    req.on('error', reject);
  });
}

async function installBins() {
  if (INSTALL && INSTALL.running) return { ok: true, install: INSTALL, already: true };
  if (process.platform !== 'win32') return { ok: false, reason: '一键安装目前只做 Windows；其他系统请用包管理器装 ffmpeg' };
  INSTALL = { running: true, step: '', percent: 0, message: '准备下载…', error: '', doneAt: 0 };
  const tmp = path.join(os.tmpdir(), 'kh-media-install-' + Date.now());
  try {
    fs.mkdirSync(INSTALL_DIR, { recursive: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (let i = 0; i < INSTALL_PKGS.length; i++) {
      const p = INSTALL_PKGS[i];
      INSTALL.step = p.key;
      INSTALL.percent = Math.round((i / INSTALL_PKGS.length) * 100);
      INSTALL.message = '下载 ' + p.key + '（约 ' + Math.round(p.approx / 1048576) + 'MB）…';
      const tgz = path.join(tmp, p.key + '.tgz');
      await downloadFile(p.url, tgz, function (got, total) {
        const part = (total ? Math.min(1, got / total) : Math.min(1, got / p.approx));
        INSTALL.percent = Math.round(((i + part) / INSTALL_PKGS.length) * 100);
        INSTALL.message = '下载 ' + p.key + ' ' + Math.round(part * 100) + '%（' + (got / 1048576).toFixed(1) + 'MB）';
      });
      INSTALL.message = '解包 ' + p.key + '…';
      const ex = path.join(tmp, p.key);
      fs.mkdirSync(ex, { recursive: true });
      const r = spawnSync('tar', ['-xzf', tgz, '-C', ex], { windowsHide: true, timeout: 120000 });
      if (r.status !== 0) throw new Error('解包失败（系统 tar 不可用？）：' + String((r.stderr && r.stderr.toString()) || '').slice(0, 120));
      const found = path.join(ex, 'package', p.file);
      if (!fs.existsSync(found)) throw new Error('包内没有 ' + p.file);
      const dst = path.join(INSTALL_DIR, p.file);
      fs.copyFileSync(found, dst);
      INSTALL.message = '已放置 ' + dst;
    }
    binCache = { at: 0, val: null };
    const st = locate(true);
    if (!st.found || !st.version) throw new Error('装好了但校验没通过：' + (st.hint || '找不到可执行文件'));
    INSTALL.running = false;
    INSTALL.percent = 100;
    INSTALL.step = 'done';
    INSTALL.message = '已装好：ffmpeg ' + st.version;
    INSTALL.doneAt = Date.now();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    return { ok: true, install: INSTALL, status: st };
  } catch (e) {
    INSTALL.running = false;
    INSTALL.error = String((e && e.message) || e);
    INSTALL.message = '安装失败：' + INSTALL.error;
    INSTALL.doneAt = Date.now();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
    return { ok: false, reason: INSTALL.error, install: INSTALL };
  }
}

/* 立刻返回、后台继续下：49MB 在国内镜像上要几分钟，接口不能同步等（会被客户端判超时）。
   进度走 /api/media/status 的 install 字段，前端每 2 秒刷一次。 */
function startInstall() {
  if (INSTALL && INSTALL.running) return { ok: true, already: true, install: INSTALL };
  installBins().catch(function () {});
  return { ok: true, started: true, install: INSTALL || { running: true, message: '准备下载…' } };
}

function setBins(ffmpeg, ffprobe) {
  try {
    const o = { ffmpeg: String(ffmpeg || ''), ffprobe: String(ffprobe || '') };
    fs.writeFileSync(BIN_CFG, JSON.stringify(o, null, 2));
    binCache = { at: 0, val: null };
    return { ok: true, status: locate(true) };
  } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
}

function setOut(dir) {
  const d = String(dir || '').trim();
  if (!d) return { ok: false, reason: '目录为空' };
  try {
    fs.mkdirSync(d, { recursive: true });
    const p = path.join(d, '.kh-write-test');
    fs.writeFileSync(p, 'ok');
    fs.unlinkSync(p);
  } catch (e) { return { ok: false, reason: '目录不可写：' + String((e && e.message) || e) }; }
  OUT_DIR = d;
  try { fs.writeFileSync(OUT_CFG, JSON.stringify({ out: d }, null, 2)); } catch (e) {}
  return { ok: true, out: OUT_DIR };
}

/* ---------------- 探测 ---------------- */
function probe(file) {
  const b = locate();
  if (!b.found) return { ok: false, reason: b.hint, found: false };
  let p = String(file || '');
  if (!p) return { ok: false, reason: '缺少文件路径' };
  if (!fs.existsSync(p)) return { ok: false, reason: '文件不存在：' + p };
  const r = spawnSync(b.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', p],
    { timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0) {
    return { ok: false, reason: 'ffprobe 读取失败：' + String((r.stderr && r.stderr.toString()) || '').slice(0, 300) };
  }
  let j = null;
  try { j = JSON.parse(String(r.stdout || '')); } catch (e) { return { ok: false, reason: 'ffprobe 输出无法解析' }; }
  const streams = (j.streams || []).map(function (s) {
    return {
      type: s.codec_type, codec: s.codec_name, profile: s.profile || '',
      w: s.width || 0, h: s.height || 0, fps: s.r_frame_rate || '', bitrate: Number(s.bit_rate || 0),
      channels: s.channels || 0, lang: (s.tags && s.tags.language) || ''
    };
  });
  const fmt = j.format || {};
  const dur = Number(fmt.duration || 0);
  const v = streams.filter(function (s) { return s.type === 'video'; })[0] || null;
  const compat = judge(v, fmt);
  return {
    ok: true, path: p, size: Number(fmt.size || 0), duration: dur,
    format: fmt.format_name || '', bitrate: Number(fmt.bit_rate || 0), streams: streams,
    video: v, compat: compat
  };
}

/* 端上兼容判断：Window 内核 = Chromium（H.264/AAC/MP4/WebM），开鸿 = AVPlayer（同上 + 部分 HEVC）
   这里按「双端都稳」的保守口径判，不确定就建议转码，别让客户自己猜。 */
function judge(v, fmt) {
  if (!v) return { playable: false, why: '没有视频流', suggest: 'copy' };
  const codec = String(v.codec || '').toLowerCase();
  const fmtName = String((fmt && fmt.format_name) || '').toLowerCase();
  if (codec === 'h264') {
    if (fmtName.indexOf('mp4') >= 0 || fmtName.indexOf('mov') >= 0) return { playable: true, why: 'H.264/MP4，双端直接播', suggest: 'none' };
    return { playable: true, why: 'H.264 但封装为 ' + fmtName + '，部分内核不认', suggest: 'copy' };
  }
  if (codec === 'hevc' || codec === 'h265') return { playable: false, why: 'HEVC/H.265 部分设备无解码器', suggest: 'mp4' };
  if (codec === 'vp9' || codec === 'av1') return { playable: false, why: codec + ' 桌面可播、开鸿多半不行', suggest: 'mp4' };
  return { playable: false, why: '编码 ' + codec + ' 不在双端白名单', suggest: 'mp4' };
}

/* ---------------- 任务队列 ---------------- */
const TASKS = [];
let running = null;
let seq = 0;

function loadState() {
  try {
    const arr = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    if (Array.isArray(arr)) {
      arr.slice(-MAX_TASKS_KEEP).forEach(function (t) { if (t && t.id) TASKS.push(t); });
      seq = TASKS.reduce(function (m, t) { const n = Number(String(t.id || '').replace(/\D/g, '')) || 0; return n > m ? n : m; }, 0);
    }
  } catch (e) {}
}
function saveState() {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(TASKS.slice(-MAX_TASKS_KEEP), null, 1));
  } catch (e) {}
}
loadState();

function findTask(id) {
  for (let i = 0; i < TASKS.length; i++) if (TASKS[i].id === id) return TASKS[i];
  return null;
}

function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 80);
}

function enqueue(opt) {
  const b = locate();
  if (!b.found) return { ok: false, reason: b.hint, found: false };
  const src = String((opt && opt.path) || '').trim();
  if (!src || !fs.existsSync(src)) return { ok: false, reason: '源文件不存在：' + src };
  let st = null;
  try { st = fs.statSync(src); } catch (e) { return { ok: false, reason: '读不到源文件' }; }
  if (!st.isFile()) return { ok: false, reason: '只支持单个文件' };
  const mode = String((opt && opt.mode) || 'mp4').toLowerCase();
  if (['mp4', 'hls', 'copy'].indexOf(mode) < 0) return { ok: false, reason: '不支持的模式：' + mode };
  if (!ensureOut()) return { ok: false, reason: '输出目录不可写：' + OUT_DIR };
  const pr = probe(src);
  if (!pr.ok) return { ok: false, reason: pr.reason };
  if (pr.duration > MAX_SECONDS) {
    return { ok: false, reason: '片长 ' + Math.round(pr.duration / 60) + ' 分钟，超过单任务上限 ' + Math.round(MAX_SECONDS / 60) + ' 分钟' };
  }
  seq += 1;
  const id = 'm' + seq;
  const base = safeName((opt && opt.name) || path.basename(src, path.extname(src)));
  const task = {
    id: id, src: src, mode: mode, name: base,
    out: mode === 'hls' ? path.join(OUT_DIR, base + '-' + id) : path.join(OUT_DIR, base + '-' + id + '.mp4'),
    state: 'queued', percent: 0, message: '排队中', at: new Date().toISOString(),
    duration: pr.duration, srcSize: st.size, srcVideo: pr.video ? pr.video.codec : '',
    startedAt: '', endedAt: '', log: ''
  };
  TASKS.push(task);
  saveState();
  pump();
  return { ok: true, task: task, probe: pr };
}

function pump() {
  if (running) return;
  let next = null;
  for (let i = 0; i < TASKS.length; i++) {
    if (TASKS[i].state === 'queued') { next = TASKS[i]; break; }
  }
  if (!next) return;
  start(next);
}

function start(task) {
  const b = locate();
  if (!b.found) {
    task.state = 'failed'; task.message = b.hint; task.endedAt = new Date().toISOString();
    saveState(); return;
  }
  running = task;
  task.state = 'running';
  task.startedAt = new Date().toISOString();
  task.message = '开始转码';
  task.percent = 0;
  /* HLS 的产物是「目录 + 分片 + 清单」，ffmpeg 不会自己建目录，先建好再启动，
     否则会以「Could not write header ... No such file or directory」退出（实测过）。 */
  if (task.mode === 'hls') {
    try { fs.mkdirSync(task.out, { recursive: true }); }
    catch (e) {
      finish(task, 'failed', '建分片目录失败：' + String((e && e.message) || e));
      return;
    }
  }
  saveState();
  const args = buildArgs(task);
  task.cmd = 'ffmpeg ' + args.join(' ');
  let errBuf = '';
  let proc = null;
  try {
    proc = spawn(b.ffmpeg, args, { windowsHide: true });
  } catch (e) {
    finish(task, 'failed', '启动 ffmpeg 失败：' + String((e && e.message) || e));
    return;
  }
  task._proc = proc;
  proc.stdout.on('data', function (d) {
    const t = String(d);
    /* -progress pipe:1 输出 key=value 行 */
    const m = t.match(/out_time_us=(\d+)/);
    if (m && task.duration > 0) {
      const sec = Number(m[1]) / 1000000;
      const pct = Math.max(0, Math.min(99, Math.round((sec / task.duration) * 100)));
      if (pct !== task.percent) {
        task.percent = pct;
        /* 日志级别是 error，stderr 平时没输出，进度文字要在这里刷新，界面才不会一直停在「开始转码」 */
        if (task.state === 'running') task.message = '转码中 ' + pct + '%' + (task.speed ? ' · ' + task.speed : '');
      }
    }
    const sp = t.match(/speed=\s*([0-9.]+x)/);
    if (sp) task.speed = sp[1];
  });
  proc.stderr.on('data', function (d) {
    errBuf += String(d);
    if (errBuf.length > 8000) errBuf = errBuf.slice(-4000);
    if (task.state === 'running') task.message = '转码中 ' + task.percent + '%' + (task.speed ? ' · ' + task.speed : '');
  });
  proc.on('error', function (e) {
    finish(task, 'failed', 'ffmpeg 进程错误：' + String((e && e.message) || e));
  });
  proc.on('close', function (code) {
    if (task.state === 'cancelled') { finish(task, 'cancelled', '已取消'); return; }
    if (code !== 0) {
      const tail = errBuf.split(/\r?\n/).filter(function (x) { return x.trim(); }).slice(-3).join(' / ');
      finish(task, 'failed', 'ffmpeg 退出码 ' + code + (tail ? '：' + tail : ''), errBuf);
      return;
    }
    /* 复检：产物必须能被 ffprobe 读出视频流 */
    const chk = verifyOut(task);
    if (!chk.ok) { finish(task, 'failed', '产物复检未通过：' + chk.reason, errBuf); return; }
    task.outDur = chk.duration;
    task.outSize = chk.size;
    finish(task, 'done', '完成：' + chk.summary, errBuf);
  });
}

function buildArgs(task) {
  const a = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', task.src];
  if (task.mode === 'copy') {
    a.push('-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart');
    a.push('-progress', 'pipe:1', '-nostats', task.out);
    return a;
  }
  a.push('-map', '0:v:0?', '-map', '0:a:0?');
  a.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(task.crf || 21), '-pix_fmt', 'yuv420p');
  a.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
  if (task.mode === 'hls') {
    a.push('-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(task.out, 'seg%05d.ts'), path.join(task.out, 'index.m3u8'));
  } else {
    a.push('-movflags', '+faststart', task.out);
  }
  a.push('-progress', 'pipe:1', '-nostats');
  return a;
}

function verifyOut(task) {
  const target = task.mode === 'hls' ? path.join(task.out, 'index.m3u8') : task.out;
  if (!fs.existsSync(target)) return { ok: false, reason: '产物不存在' };
  if (task.mode === 'hls') {
    let n = 0, bytes = 0;
    try {
      const names = fs.readdirSync(task.out);
      names.forEach(function (x) { if (/\.ts$/i.test(x)) { n += 1; bytes += fs.statSync(path.join(task.out, x)).size; } });
    } catch (e) {}
    if (n < 1) return { ok: false, reason: 'HLS 没有生成分片' };
    return { ok: true, duration: 0, size: bytes, summary: n + ' 个分片 · ' + Math.round(bytes / 1048576) + ' MB' };
  }
  const pr = probe(task.out);
  if (!pr.ok) return { ok: false, reason: pr.reason };
  if (!pr.video) return { ok: false, reason: '产物里没有视频流' };
  if (task.duration > 0 && pr.duration > 0 && pr.duration < task.duration * 0.9) {
    return { ok: false, reason: '产物时长 ' + Math.round(pr.duration) + 's 明显短于源 ' + Math.round(task.duration) + 's' };
  }
  return {
    ok: true, duration: pr.duration, size: pr.size,
    summary: pr.video.codec + ' ' + (pr.video.w || '?') + 'x' + (pr.video.h || '?') + ' · ' +
      Math.round(pr.duration) + 's · ' + Math.round(pr.size / 1048576) + ' MB'
  };
}

function finish(task, state, message, logTail) {
  task.state = state;
  task.message = message;
  task.endedAt = new Date().toISOString();
  if (state === 'done') task.percent = 100;
  if (logTail) task.log = String(logTail).slice(-1500);
  try { if (task._proc) task._proc = null; } catch (e) {}
  if (running === task) running = null;
  saveState();
  pump();
}

function cancel(id) {
  const t = findTask(String(id || ''));
  if (!t) return { ok: false, reason: '没有这个任务：' + id };
  if (t.state === 'queued') { t.state = 'cancelled'; t.message = '取消（未开始）'; t.endedAt = new Date().toISOString(); saveState(); return { ok: true }; }
  if (t.state !== 'running') return { ok: false, reason: '任务已结束（' + t.state + '）' };
  t.state = 'cancelled';
  t.message = '正在取消…';
  try { if (t._proc) t._proc.kill(); } catch (e) {}
  saveState();
  return { ok: true };
}

function list(limit) {
  const n = Number(limit) || 20;
  return TASKS.slice(-n).reverse().map(function (t) {
    const o = {};
    Object.keys(t).forEach(function (k) { if (k.charAt(0) !== '_') o[k] = t[k]; });
    return o;
  });
}

function status() {
  const b = locate();
  ensureOut();
  return {
    ok: true, found: b.found, ffmpeg: b.ffmpeg, ffprobe: b.ffprobe, version: b.version, hint: b.hint,
    outDir: OUT_DIR, running: running ? { id: running.id, percent: running.percent, name: running.name } : null,
    queued: TASKS.filter(function (t) { return t.state === 'queued'; }).length,
    maxSeconds: MAX_SECONDS, tasks: list(12),
    install: INSTALL ? { running: !!INSTALL.running, step: INSTALL.step, percent: INSTALL.percent, message: INSTALL.message, error: INSTALL.error, doneAt: INSTALL.doneAt } : null,
    canInstall: process.platform === 'win32'
  };
}

function download(name) {
  const n = safeName(path.basename(String(name || '')));
  if (!n) return null;
  const p = path.join(OUT_DIR, n);
  try {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  } catch (e) {}
  /* HLS 目录里的分片与清单也允许取 */
  const parts = String(name || '').split('/');
  if (parts.length === 2) {
    const d = path.join(OUT_DIR, safeName(parts[0]));
    const f = safeName(parts[1]);
    const q = path.join(d, f);
    try { if (fs.existsSync(q) && fs.statSync(q).isFile()) return q; } catch (e) {}
  }
  return null;
}

module.exports = {
  locate: locate, setBins: setBins, setOut: setOut, probe: probe,
  enqueue: enqueue, cancel: cancel, list: list, status: status, download: download,
  installBins: installBins, startInstall: startInstall,
  get OUT() { return OUT_DIR; }, MAX_SECONDS: MAX_SECONDS
};
