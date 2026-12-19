'use strict';
/* 1.7.158o 离线下载（多格式）
   ---------------------------------------------------------------------------
   背景：片库 3553 条里 3551 条是 m3u8，原来点「下载」只回一句「切片清单不支持」。
   两条路统一进同一个下载目录：
     A. HLS（m3u8）→ 每片 .ts 拉到本地，生成指向本地分片的 index.m3u8，
        播放仍走 HLS，不解码、不转码、不需要 ffmpeg。
     B. 单文件（mp4 / mkv / webm / mov / avi / flv / ts ...）→ 流式落盘成 video.<ext>。
   能播与不能播要分开说：
     · 本地 HLS、mp4、webm、m4v → 内置播放器直接播
     · mkv / avi / flv / rmvb 等 → 浏览器内核放不了，下完提示用「外播」交给本机播放器
   限制（如实拒绝，不假装成功）：直播流、#EXT-X-KEY 加密源、#EXT-X-MAP(fMP4) 暂不下载。
   存储：%APPDATA%\honghub-desktop\downloads\<片ID>\e<集号>\
*/
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { URL } = require('url');

/* 可配置存储根：默认 %APPDATA%\honghub-desktop\downloads，设置页可改到其它盘 */
const DEF_ROOT = path.join(
  process.env.APPDATA || process.env.XDG_DATA_HOME || path.join(os.homedir() || '.', '.honghub'),
  'honghub-desktop', 'downloads'
);
const ROOT_CFG = path.join(__dirname, '..', 'data', 'dl-root.json');
let DL_ROOT = DEF_ROOT;
try {
  const _rc = JSON.parse(fs.readFileSync(ROOT_CFG, 'utf8'));
  if (_rc && typeof _rc.root === 'string' && _rc.root.trim()) DL_ROOT = _rc.root.trim();
} catch (e) {}
function getRoot() { return DL_ROOT; }
function testWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.kh-write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { ok: true };
  } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
}
function dirBytes(dir) {
  let n = 0;
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return st.size;
    const names = fs.readdirSync(dir);
    for (let i = 0; i < names.length; i++) n += dirBytes(path.join(dir, names[i]));
  } catch (e) {}
  return n;
}
function moveAll(from, to) {
  let moved = 0, failed = 0;
  try {
    if (!fs.existsSync(from) || path.resolve(from) === path.resolve(to)) return { moved: moved, failed: failed };
    const names = fs.readdirSync(from);
    for (let i = 0; i < names.length; i++) {
      const s = path.join(from, names[i]), d = path.join(to, names[i]);
      try {
        const srcBytes = dirBytes(s);
        fs.cpSync(s, d, { recursive: true, force: true });
        const dstBytes = dirBytes(d);
        /* 只有目的端字节数不小于源才删源：宁可不搬，也绝不丢片 */
        if (srcBytes > 0 && dstBytes < srcBytes) { failed++; continue; }
        fs.rmSync(s, { recursive: true, force: true });
        moved++;
      } catch (e) { failed++; }
    }
  } catch (e) { failed++; }
  return { moved: moved, failed: failed };
}
function setRoot(dir, move) {
  const p = String(dir || '').trim();
  if (!p) return { ok: false, reason: '路径为空' };
  if (!path.isAbsolute(p)) return { ok: false, reason: '请填绝对路径，例如 D:\\鸿汇影下载' };
  if (/^[A-Za-z]:$/.test(p)) return { ok: false, reason: '别选盘符根目录，建个专用文件夹更稳妥' };
  const w = testWritable(p);
  if (!w.ok) return { ok: false, reason: '这个目录写不进去：' + w.reason };
  const old = DL_ROOT;
  let mig = null;
  if (move && path.resolve(p) !== path.resolve(old)) mig = moveAll(old, p);
  DL_ROOT = p;
  try {
    fs.mkdirSync(path.dirname(ROOT_CFG), { recursive: true });
    fs.writeFileSync(ROOT_CFG, JSON.stringify({ root: p, at: Date.now() }, null, 2));
  } catch (e) {}
  return { ok: true, root: p, from: old, moved: mig };
}
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CONC = 3;
/* 2 秒一片的源，2 小时电影就是 3600 片；短剧合集更长。上限按「11 小时 / 2 秒片」给足，
   真正的约束是磁盘余量（见 runJob 里的 minFreeMB 预检），不是片数。 */
const MAX_SEG = 20000;
/* 下载期间至少给系统留这么多磁盘，宁可拒单也不要把客户盘写满 */
const MIN_FREE_MB = 800;
const MAX_BYTES = 4 * 1024 * 1024 * 1024;
const SEG_TIMEOUT = 20000;
const FILE_EXT = /^\.?(mp4|mkv|webm|m4v|mov|avi|flv|ts|wmv|rmvb|rm|mpg|mpeg|3gp)$/i;
/* 浏览器内核（Chromium）能直接播的容器：其余下完只能外播 */
const INBROWSE_EXT = { mp4: 1, webm: 1, m4v: 1 };
const JOBS = new Map();

function safeName(s) {
  const t = String(s == null ? 'item' : s).replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').replace(/^_+|_+$/g, '');
  return (t || 'item').slice(0, 64);
}
function dirOf(id, ep) { return path.join(DL_ROOT, safeName(id), 'e' + (Number(ep) || 0)); }
function keyOf(id, ep) { return safeName(id) + '#' + (Number(ep) || 0); }

function baseOpt(u, headers, timeout) {
  return {
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + (u.search || ''),
    method: 'GET',
    headers: Object.assign({ 'User-Agent': UA, 'Accept': '*/*', 'Accept-Encoding': 'identity' }, headers || {}),
    timeout: timeout || SEG_TIMEOUT
  };
}

function fetchBuf(url, headers, timeout, redirect) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('地址不合法')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('只支持 http(s)'));
    const mod = u.protocol === 'https:' ? https : http;
    const r = mod.request(baseOpt(u, headers, timeout), (resp) => {
      if ([301, 302, 303, 307, 308].indexOf(resp.statusCode) >= 0 && resp.headers.location && (redirect || 0) < 5) {
        const nx = new URL(resp.headers.location, url).toString();
        resp.resume();
        return fetchBuf(nx, headers, timeout, (redirect || 0) + 1).then(resolve, reject);
      }
      const chunks = [];
      let n = 0;
      resp.on('data', (c) => {
        n += c.length;
        if (n > MAX_BYTES) { resp.destroy(new Error('超过单文件上限')); return; }
        chunks.push(c);
      });
      resp.on('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks) }));
      resp.on('error', reject);
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    r.end();
  });
}

/* 流式落盘：mp4 动辄几百 MB，不能全塞内存 */
function fetchToFile(url, dest, headers, redirect) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('地址不合法')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('只支持 http(s)'));
    const mod = u.protocol === 'https:' ? https : http;
    const r = mod.request(baseOpt(u, headers, 0), (resp) => {
      if ([301, 302, 303, 307, 308].indexOf(resp.statusCode) >= 0 && resp.headers.location && (redirect || 0) < 5) {
        const nx = new URL(resp.headers.location, url).toString();
        resp.resume();
        return fetchToFile(nx, dest, headers, (redirect || 0) + 1).then(resolve, reject);
      }
      if (resp.statusCode !== 200) { resp.resume(); return reject(new Error('HTTP ' + resp.statusCode)); }
      const ws = fs.createWriteStream(dest);
      let n = 0;
      let dead = false;
      resp.on('data', (c) => {
        n += c.length;
        if (n > MAX_BYTES && !dead) { dead = true; try { resp.destroy(); ws.destroy(); } catch (e) {} reject(new Error('超过单文件上限')); }
      });
      resp.on('error', (e) => { if (!dead) { dead = true; try { ws.destroy(); } catch (x) {} reject(e); } });
      ws.on('error', (e) => { if (!dead) { dead = true; try { resp.destroy(); } catch (x) {} reject(e); } });
      ws.on('close', () => { if (!dead) resolve({ bytes: n, type: resp.headers['content-type'] || '' }); });
      resp.pipe(ws);
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    r.end();
  });
}

function parseM3u8(txt, base) {
  const lines = String(txt || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
  const segs = [];
  let dur = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^#EXTINF:/.test(l)) {
      const m = l.match(/^#EXTINF:\s*([\d.]+)/);
      dur = m ? parseFloat(m[1]) : 0;
    } else if (l.charAt(0) !== '#') {
      let abs = l;
      try { abs = new URL(l, base).toString(); } catch (e) { continue; }
      segs.push({ url: abs, dur: dur || 4 });
      dur = 0;
    }
  }
  return segs;
}

function extOf(url, contentType) {
  let p = '';
  try { p = new URL(url).pathname; } catch (e) {}
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(p || '');
  if (m && FILE_EXT.test(m[1])) return m[1].toLowerCase();
  const ct = String(contentType || '').toLowerCase();
  if (/mp4/.test(ct)) return 'mp4';
  if (/webm/.test(ct)) return 'webm';
  if (/matroska/.test(ct)) return 'mkv';
  if (/quicktime/.test(ct)) return 'mov';
  if (/x-flv|flash/.test(ct)) return 'flv';
  if (/mpegts|mp2t/.test(ct)) return 'ts';
  return 'mp4';
}

function readMeta(id, ep) {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(id, ep), 'meta.json'), 'utf8')); } catch (e) { return null; }
}
function isDone(id, ep) {
  const d = dirOf(id, ep);
  const meta = readMeta(id, ep);
  if (!meta) return false;
  try {
    if (meta.kind === 'file') {
      return !!(meta.file && fs.existsSync(path.join(d, meta.file)) && fs.statSync(path.join(d, meta.file)).size > 1024);
    }
    if (!fs.existsSync(path.join(d, 'index.m3u8'))) return false;
    if (!meta.segs) return false;
    const files = fs.readdirSync(d).filter(function (f) { return /^seg_\d+\.ts$/.test(f); });
    return files.length >= meta.segs;
  } catch (e) { return false; }
}

/* 本地可播地址：HLS 给清单，单文件给直链 */
function localUrl(id, ep) {
  const meta = readMeta(id, ep);
  if (!meta) return '';
  const pre = '/dl/' + encodeURIComponent(safeName(id)) + '/e' + (Number(ep) || 0) + '/';
  if (meta.kind === 'file') return pre + encodeURIComponent(meta.file || 'video.mp4');
  return pre + 'index.m3u8';
}

function list() {
  const out = [];
  try {
    if (!fs.existsSync(DL_ROOT)) return out;
    fs.readdirSync(DL_ROOT).forEach(function (pid) {
      const pdir = path.join(DL_ROOT, pid);
      let isDir = false;
      try { isDir = fs.statSync(pdir).isDirectory(); } catch (e) {}
      if (!isDir) return;
      fs.readdirSync(pdir).forEach(function (ed) {
        if (!/^e\d+$/.test(ed)) return;
        const ep = Number(ed.slice(1));
        const meta = readMeta(pid, ep);
        if (!meta) return;
        const d = path.join(pdir, ed);
        let bytes = 0;
        try {
          fs.readdirSync(d).forEach(function (f) {
            if (/^seg_\d+\.ts$/.test(f) || (meta.file && f === meta.file)) {
              try { bytes += fs.statSync(path.join(d, f)).size; } catch (e) {}
            }
          });
        } catch (e) {}
        const ext = meta.kind === 'file' ? String(meta.ext || 'mp4').toLowerCase() : 'hls';
        out.push({
          id: pid, ep: ep, title: meta.title || pid, kind: meta.kind || 'hls',
          ext: ext, segs: meta.segs || 0, bytes: bytes, at: meta.at || 0,
          ready: isDone(pid, ep),
          inbrowse: meta.kind === 'hls' ? true : !!INBROWSE_EXT[ext],
          url: isDone(pid, ep) ? localUrl(pid, ep) : ''
        });
      });
    });
  } catch (e) {}
  return out;
}

function remove(id, ep) {
  try { fs.rmSync(dirOf(id, ep), { recursive: true, force: true }); return { ok: true }; }
  catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
}

async function runJob(id, ep, srcUrl, title, headers) {
  const k = keyOf(id, ep);
  const d = dirOf(id, ep);
  const job = JOBS.get(k) || {};
  const set = function (o) { Object.assign(job, o); JOBS.set(k, job); };
  set({ state: 'run', phase: '探测', total: 0, done: 0, bytes: 0, err: '', at: Date.now() });
  try {
    /* 先看头部：是 m3u8 走 HLS，否则按单文件流式下。
       m3u8 一定很小，先整段读进来；单文件只读头部判断，不重复下。 */
    const head = await fetchBuf(srcUrl, headers, SEG_TIMEOUT);
    if (head.status !== 200) throw new Error('源返回 HTTP ' + head.status);
    const headTxt = head.body.slice(0, 512).toString('utf8');
    const ct = String(head.headers['content-type'] || '');
    const isHls = /^\s*#EXTM3U/.test(headTxt) || /mpegurl/i.test(ct);

    fs.mkdirSync(d, { recursive: true });

    if (!isHls) {
      /* ---------- B. 单文件 ---------- */
      const ext = extOf(srcUrl, ct);
      const file = 'video.' + ext;
      set({ phase: '下载', kind: 'file', total: 1, done: 0 });
      /* 头部已拿到一部分，单文件不能用它拼（会被截断），重新流式下一遍 */
      const r = await fetchToFile(srcUrl, path.join(d, file), headers, 0);
      if (!r.bytes) throw new Error('下到 0 字节');
      fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({
        id: id, ep: Number(ep) || 0, title: title || id, kind: 'file', ext: ext, file: file,
        segs: 0, bytes: r.bytes, at: Date.now(), src: String(srcUrl).slice(0, 400)
      }, null, 1), 'utf8');
      set({ state: 'done', phase: '完成', done: 1, total: 1, bytes: r.bytes });
      return { ok: true, kind: 'file', ext: ext, bytes: r.bytes, inbrowse: !!INBROWSE_EXT[ext] };
    }

    /* ---------- A. HLS ---------- */
    let txt = head.body.toString('utf8');
    let base = srcUrl;
    if (/#EXT-X-STREAM-INF/.test(txt)) {
      const ls = txt.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
      let pick = '';
      let bestBw = -1;
      for (let i = 0; i < ls.length; i++) {
        if (/^#EXT-X-STREAM-INF/.test(ls[i])) {
          const bw = Number((ls[i].match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
          for (let j = i + 1; j < ls.length; j++) {
            if (ls[j].charAt(0) !== '#') { if (bw >= bestBw) { bestBw = bw; pick = ls[j]; } break; }
          }
        }
      }
      if (!pick) throw new Error('master 清单里没有可用码流');
      const subUrl = new URL(pick, base).toString();
      const sub = await fetchBuf(subUrl, headers, SEG_TIMEOUT);
      if (sub.status !== 200) throw new Error('子清单 HTTP ' + sub.status);
      txt = sub.body.toString('utf8');
      base = subUrl;
    }
    if (/#EXT-X-KEY/.test(txt)) throw new Error('该源带 AES 加密，暂不支持整片下载');
    if (/#EXT-X-MAP/.test(txt)) throw new Error('该源是 fMP4 封装，暂不支持整片下载');
    const segs = parseM3u8(txt, base);
    if (!segs.length) throw new Error('清单里没有分片（可能是直播流）');
    if (segs.length > MAX_SEG) throw new Error('分片过多（' + segs.length + '），超出上限 ' + MAX_SEG);
    /* 磁盘预检：按源清单里的 BANDWIDTH/码率估体积，估不出来就按 400KB/片粗算 */
    const estPerSeg = (function () {
      const bw = Number((txt.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
      const dur = Number((txt.match(/#EXTINF:([\d.]+)/) || [])[1] || 2) || 2;
      return bw > 0 ? (bw / 8) * dur : 400 * 1024;
    })();
    const estMB = Math.round((segs.length * estPerSeg) / 1048576);
    const freeMB = (function () {
      try { const st = fs.statfsSync ? fs.statfsSync(d) : null; return st ? Math.round((st.bavail * st.bsize) / 1048576) : -1; } catch (e) { return -1; }
    })();
    if (freeMB >= 0 && estMB + MIN_FREE_MB > freeMB) {
      throw new Error('空间不够：这集约 ' + estMB + 'MB，' + DL_ROOT + ' 只剩 ' + freeMB + 'MB（需预留 ' + MIN_FREE_MB + 'MB）');
    }
    set({ estMB: estMB, freeMB: freeMB });

    /* 保留已下好的分片做断点续传：慢源下一集几十分钟，中断一次不能从头再来。
       只有「换了片源地址」才清空，避免续传张冠李戴。 */
    let keepOld = false;
    try {
      const oldMeta = JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8'));
      keepOld = !oldMeta.src || String(oldMeta.src) === String(srcUrl).slice(0, 400);
    } catch (e) { keepOld = false; }
    try {
      const olds = fs.readdirSync(d);
      olds.forEach(function (f) {
        if (f === 'index.m3u8' || f === 'meta.json') { try { fs.unlinkSync(path.join(d, f)); } catch (e) {} }
        else if (/^seg_\d+\.ts$/.test(f)) {
          if (keepOld) {
            try { if (fs.statSync(path.join(d, f)).size < 1024) fs.unlinkSync(path.join(d, f)); } catch (e) { try { fs.unlinkSync(path.join(d, f)); } catch (e2) {} }
          } else { try { fs.unlinkSync(path.join(d, f)); } catch (e) {} }
        }
      });
    } catch (e) {}

    const hasSeg = function (i) {
      try { return fs.statSync(path.join(d, 'seg_' + String(i).padStart(5, '0') + '.ts')).size > 1024; } catch (e) { return false; }
    };
    let preDone = 0;
    for (let i = 0; i < segs.length; i++) if (hasSeg(i)) preDone++;
    set({ phase: '分片', kind: 'hls', total: segs.length, done: preDone, bytes: 0, resumed: preDone > 0 });
    let bytes = 0;
    let firstErr = null;
    const segPath = function (i) { return path.join(d, 'seg_' + String(i).padStart(5, '0') + '.ts'); };
    let todo = [];
    for (let i = 0; i < segs.length; i++) if (!hasSeg(i)) todo.push(i);
    let doneN = segs.length - todo.length;
    set({ done: doneN, bytes: 0 });

    /* 慢源单轮必然掉片，给三轮机会；每片自己再退避重试三次。
       仍然缺的保留已下分片、如实报缺多少，用户再点一次就接着下（断点续传）。 */
    for (let round = 0; round < 3 && todo.length; round++) {
      let cursor = 0;
      const worker = async function () {
        while (cursor < todo.length) {
          const my = todo[cursor++];
          const seg = segs[my];
          let ok = false;
          for (let attempt = 0; attempt < 3 && !ok; attempt++) {
            try {
              const r = await fetchBuf(seg.url, headers, SEG_TIMEOUT);
              if (r.status === 200 && r.body.length > 0) {
                fs.writeFileSync(segPath(my), r.body);
                bytes += r.body.length;
                ok = true;
                doneN++;
              } else if (attempt >= 1) {
                firstErr = firstErr || ('分片 ' + my + ' HTTP ' + r.status);
              }
            } catch (e) {
              if (attempt >= 1) firstErr = firstErr || ('分片 ' + my + ' ' + String(e && e.message || e));
            }
            if (!ok) await new Promise(function (rs) { setTimeout(rs, 400 * (attempt + 1)); });
          }
          set({ done: doneN, bytes: bytes });
        }
      };
      const workers = [];
      for (let w = 0; w < Math.min(CONC, todo.length); w++) workers.push(worker());
      await Promise.all(workers);
      todo = todo.filter(function (i) { return !hasSeg(i); });
    }

    if (todo.length) {
      throw new Error('还差 ' + todo.length + '/' + segs.length + ' 片' + (firstErr ? '（' + firstErr + '）' : '') + '，已下的分片保留，再点一次会接着下');
    }

    const out = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
    segs.forEach(function (s, i) {
      out.push('#EXTINF:' + (Number(s.dur) || 4).toFixed(6) + ',');
      out.push('seg_' + String(i).padStart(5, '0') + '.ts');
    });
    out.push('#EXT-X-ENDLIST');
    fs.writeFileSync(path.join(d, 'index.m3u8'), out.join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({
      id: id, ep: Number(ep) || 0, title: title || id, kind: 'hls',
      segs: segs.length, bytes: bytes, at: Date.now(), src: String(srcUrl).slice(0, 400)
    }, null, 1), 'utf8');
    set({ state: 'done', phase: '完成', done: segs.length, total: segs.length, bytes: bytes });
    return { ok: true, kind: 'hls', segs: segs.length, bytes: bytes, inbrowse: true };
  } catch (e) {
    set({ state: 'fail', err: String(e && e.message || e) });
    return { ok: false, reason: String(e && e.message || e) };
  }
}

function start(o) {
  const id = String((o && o.id) || '');
  const ep = Number((o && o.ep) || 0);
  const srcUrl = String((o && o.url) || '');
  if (!id || !/^https?:\/\//i.test(srcUrl)) return Promise.resolve({ ok: false, reason: '缺参数' });
  if (isDone(id, ep)) return Promise.resolve({ ok: true, already: true, url: localUrl(id, ep) });
  const k = keyOf(id, ep);
  const cur = JOBS.get(k);
  if (cur && cur.state === 'run') return Promise.resolve({ ok: true, running: true, done: cur.done, total: cur.total });
  const headers = (o && o.headers) && typeof o.headers === 'object' ? o.headers : null;
  runJob(id, ep, srcUrl, o && o.title, headers);
  return Promise.resolve({ ok: true, started: true });
}

function progress(id, ep) {
  const k = keyOf(id, ep);
  const j = JOBS.get(k) || {};
  return {
    state: j.state || (isDone(id, ep) ? 'done' : 'idle'),
    phase: j.phase || '', kind: j.kind || '', done: j.done || 0, total: j.total || 0,
    bytes: j.bytes || 0, err: j.err || '', ready: isDone(id, ep), url: localUrl(id, ep)
  };
}

function api(req, res, u, send, cors) {
  const act = String(u.searchParams.get('act') || 'list');
  const id = String(u.searchParams.get('id') || '');
  const ep = Number(u.searchParams.get('ep') || 0);
  cors(res);
  if (act === 'root') return send(res, 200, { ok: true, root: DL_ROOT, def: DEF_ROOT });
  if (act === 'setroot') {
    const p = String(u.searchParams.get('path') || '');
    const mv = u.searchParams.get('move') === '1';
    return send(res, 200, Object.assign({ ok: true }, setRoot(p, mv)));
  }
  if (act === 'list') {
    const items = list();
    let bytes = 0;
    items.forEach(function (x) { bytes += x.bytes || 0; });
    return send(res, 200, { ok: true, root: DL_ROOT, bytes: bytes, count: items.length, items: items });
  }
  if (act === 'progress') return send(res, 200, Object.assign({ ok: true }, progress(id, ep)));
  if (act === 'remove') return send(res, 200, Object.assign({ ok: true }, remove(id, ep), { url: '' }));
  if (act === 'start') {
    const url = String(u.searchParams.get('url') || '');
    const title = String(u.searchParams.get('title') || '');
    let headers = null;
    try { const h = u.searchParams.get('headers'); if (h) headers = JSON.parse(h); } catch (e) { headers = null; }
    return start({ id: id, ep: ep, url: url, title: title, headers: headers }).then(function (r) {
      send(res, 200, Object.assign({ ok: true }, r));
    }).catch(function (e) {
      send(res, 500, { ok: false, reason: String(e && e.message || e) });
    });
  }
  send(res, 400, { ok: false, error: '未知 act' });
}

/* /dl/<id>/e<n>/<file>：本地 m3u8、分片、单文件视频 */
function serve(req, res, u, send) {
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 4) return send(res, 404, { ok: false, error: '路径不完整' });
  const id = safeName(decodeURIComponent(parts[1]));
  const em = /^e(\d+)$/.exec(parts[2] || '');
  if (!em) return send(res, 404, { ok: false, error: '集号不合法' });
  const ep = Number(em[1]);
  const file = decodeURIComponent(parts.slice(3).join('/'));
  if (!/^[A-Za-z0-9_.-]+$/.test(file)) return send(res, 403, { ok: false, error: '文件名不合法' });
  const full = path.join(dirOf(id, ep), file);
  if (full.indexOf(path.resolve(DL_ROOT)) !== 0) return send(res, 403, { ok: false, error: '越界' });
  fs.stat(full, function (err, st) {
    if (err || !st.isFile()) { send(res, 404, { ok: false, error: '没有这个文件' }); return; }
    const type = /\.m3u8$/i.test(file) ? 'application/vnd.apple.mpegurl; charset=utf-8'
      : /\.ts$/i.test(file) ? 'video/mp2t'
        : /\.mp4$/i.test(file) ? 'video/mp4'
          : /\.webm$/i.test(file) ? 'video/webm'
            : /\.m4v$/i.test(file) ? 'video/x-m4v'
              : 'application/octet-stream';
    /* 视频直链要支持 Range，否则原生播放器拖动进度会失败 */
    const range = String(req.headers.range || '');
    const common = {
      'Content-Type': type,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000'
    };
    const rm = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (rm) {
      let start = rm[1] === '' ? Math.max(0, st.size - Number(rm[2] || 0)) : Number(rm[1]);
      let end = rm[1] === '' ? st.size - 1 : (rm[2] === '' ? st.size - 1 : Number(rm[2]));
      if (!isFinite(start) || start < 0) start = 0;
      if (!isFinite(end) || end >= st.size) end = st.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); res.end(); return; }
      res.writeHead(206, Object.assign({}, common, {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
        'Content-Length': (end - start + 1)
      }));
      fs.createReadStream(full, { start: start, end: end }).pipe(res);
      return;
    }
    res.writeHead(200, Object.assign({}, common, { 'Content-Length': st.size }));
    fs.createReadStream(full).pipe(res);
  });
}

module.exports = { list: list, start: start, progress: progress, remove: remove, api: api, serve: serve, isDone: isDone, localUrl: localUrl, get ROOT() { return DL_ROOT; }, getRoot: getRoot, setRoot: setRoot, DEF_ROOT: DEF_ROOT };