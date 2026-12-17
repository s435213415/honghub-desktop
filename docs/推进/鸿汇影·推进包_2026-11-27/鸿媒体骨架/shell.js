// 鸿媒体 · S6 播放壳（最小可跑链路）
// 源文件 → probe/decide → 可播直接放；需 remux/transcode 走 S4 队列 → S5 verify → 本机 HTTP 播放页
// 只读本地文件，默认只监听 127.0.0.1；不接正式版、不改鸿汇影发版链。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { probe, loadTable, decide } = require('./decide-core.js');
const { openQueue, FFMPEG } = require('./transcode-queue.js');
const { verifyFile, verifyJob } = require('./verify.js');

const HTML_HEAD = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>鸿媒体 · 播放壳</title>
<style>
  :root{color-scheme:dark} body{margin:0;background:#0d1117;color:#e6edf3;font:14px/1.5 "Microsoft YaHei",system-ui,sans-serif}
  .wrap{max-width:1100px;margin:0 auto;padding:20px}
  .bar{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:14px}
  .brand{font-size:18px;font-weight:700}
  .badge{padding:3px 10px;border-radius:999px;font-weight:600;font-size:12px}
  .ok{background:#123d24;color:#7ee787;border:1px solid #2ea04366}
  .warn{background:#3d2b12;color:#f2cc60;border:1px solid #d2992266}
  .err{background:#3d1515;color:#ff7b72;border:1px solid #f8514966}
  .muted{color:#8b949e}.small{font-size:12px}
  .card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px;margin:10px 0}
  video{width:100%;max-height:70vh;background:#000;border-radius:8px}
  .rules{display:flex;gap:8px;flex-wrap:wrap}
  .rule{padding:3px 8px;border-radius:6px;font-size:12px;border:1px solid #30363d}
  .rule.pass{color:#7ee787;border-color:#2ea04366}.rule.fail{color:#ff7b72;border-color:#f8514966}
  code{background:#0d1117;border:1px solid #30363d;border-radius:4px;padding:1px 5px}
</style></head><body><div class="wrap">`;

const HTML_TAIL = `</div></body></html>`;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderPage(state) {
  const dec = state.decision || {};
  const decisionLabel = { playable: '直接可播', remux: '换封装后播放', transcode: '转码后播放', unsupported: '不支持' }[dec.decision] || dec.decision || '未判定';
  const badgeClass = state.error ? 'err' : 'ok';
  const rules = (dec.rules || []).map(r => `<span class="rule ${r.ok ? 'pass' : 'fail'}" title="${esc(r.expected)} → ${esc(r.got)}">${esc(r.id)} ${r.ok ? '✓' : '✗'}</span>`).join('');
  const ver = state.verify || {};
  const video = state.mediaUrl
    ? `<div class="card"><video id="player" controls autoplay muted playsinline src="${esc(state.mediaUrl)}">${state.subtitleUrl ? `<track kind="subtitles" src="${esc(state.subtitleUrl)}" srclang="zh" label="字幕" default>` : ''}</video></div>
       <div class="muted small" id="playStatus">加载中…</div>`
    : `<div class="card err">${esc(state.error || '没有可播放的媒体')}</div>`;
  return HTML_HEAD + `
    <div class="bar">
      <span class="brand">鸿媒体 · 播放壳</span>
      <span class="badge ${badgeClass}">${esc(decisionLabel)}</span>
      <span class="muted small">${esc(state.tableId || '')} @${esc((state.tableHash || '').slice(0, 12))}</span>
    </div>
    <div class="card">
      <div><b>${esc(state.fileName || '')}</b></div>
      <div class="muted small">${esc(dec.reason || '')}</div>
      <div class="rules" style="margin-top:8px">${rules}</div>
      ${state.job ? `<div class="small" style="margin-top:8px">队列：${esc(state.job.decision)} · ${esc(state.job.status)}${state.job.lastError ? ' · ' + esc(state.job.lastError) : ''}</div>` : ''}
      ${ver && !ver.skipped ? `<div class="small" style="margin-top:4px">校验：<span class="${ver.pass ? 'ok' : 'err'}" style="padding:1px 6px;border-radius:4px">${ver.pass ? '通过' : '失败'}</span>${state.mediaName ? ' · 产物 ' + esc(state.mediaName) : ''}</div>` : ''}
      ${ver && ver.skipped ? `<div class="small" style="margin-top:4px">校验：源文件直接可播，无需转码产物校验</div>` : ''}
    </div>
    ${video}
    <div class="muted small" style="margin-top:12px">本地播放壳 · 仅监听本机 · <a href="/api/state" style="color:#58a6ff">/api/state</a></div>
    <script>
      (function(){
        var v=document.getElementById('player'), s=document.getElementById('playStatus');
        if(!v||!s) return;
        v.addEventListener('loadeddata',function(){ s.textContent='已就绪 '+v.videoWidth+'x'+v.videoHeight+' · 时长 '+Number(v.duration||0).toFixed(2)+'s'; });
        v.addEventListener('error',function(){ s.textContent='播放失败：'+(v.error?v.error.message||('code '+v.error.code):'未知错误'); s.style.color='#ff7b72'; });
        v.play().catch(function(){ s.textContent='已加载，点击播放'; });
      })();
    </script>` + HTML_TAIL;
}

function sendJson(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
  res.end(b);
}

function serveMedia(req, res, file) {
  if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end('media not found'); return; }
  const st = fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  const mime = { '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.ts': 'video/mp2t', '.avi': 'video/x-msvideo' }[ext] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : st.size - 1;
      if (!m[1] && m[2]) { const n = Number(m[2]); start = Math.max(0, st.size - n); end = st.size - 1; }
      if (isNaN(start) || isNaN(end) || start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); res.end(); return; }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, {
        'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Cache-Control': 'no-store',
      });
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

function attachSubtitles(state, opts) {
  if (!state.mediaPath) return;
  const mp = probe(state.mediaPath);
  if (!mp.ok || !mp.subtitleTracks) return;
  try {
    fs.mkdirSync(opts.outDir, { recursive: true });
    const vtt = path.join(opts.outDir, path.basename(state.mediaPath, path.extname(state.mediaPath)) + '.vtt');
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', state.mediaPath, '-map', '0:s:0', '-f', 'webvtt', vtt], { timeout: 20000 });
    if (fs.existsSync(vtt) && fs.statSync(vtt).size > 0) {
      state.subtitlePath = vtt;
      state.subtitleUrl = '/subtitles';
      state.subtitleTracks = mp.subtitleTracks;
      state.subtitleCodecs = mp.subtitleCodecs;
    }
  } catch (e) {}
}

async function prepare(opts) {
  const file = path.resolve(opts.file);
  if (!fs.existsSync(file)) throw new Error('输入文件不存在：' + file);
  const capPath = path.resolve(opts.capPath);
  const cap = loadTable(capPath);
  const p = probe(file);
  const dec = decide(p, cap);
  const state = {
    file, fileName: path.basename(file), capPath, outDir: opts.outDir,
    tableId: dec.tableId, tableHash: dec.tableHash, decision: dec,
    mediaPath: null, mediaName: null, mediaUrl: null, subtitlePath: null, subtitleUrl: null,
    subtitleTracks: 0, subtitleCodecs: [], job: null, verify: null, error: null,
  };

  if (dec.decision === 'playable') {
    state.mediaPath = file;
    state.mediaName = path.basename(file);
    state.mediaUrl = '/media';
    state.verify = { pass: true, skipped: true, reason: '源文件直接可播' };
    attachSubtitles(state, opts);
    return state;
  }
  if (dec.decision === 'unsupported') {
    state.error = dec.reason || '探测失败，无法播放';
    return state;
  }

  const q = openQueue({ outDir: opts.outDir, capPath, maxAttempts: opts.maxAttempts || 2, concurrency: opts.concurrency || 1 });
  const add = q.add(file);
  if (!add.ok) { state.error = add.error; return state; }
  state.job = add.job;
  if (add.job.status === 'pending') await q.run();
  state.job = q.state.jobs.find(j => j.id === add.job.id) || add.job;
  if (state.job.status !== 'done') {
    state.error = '转码未完成：' + (state.job.lastError || state.job.status);
    return state;
  }
  const ver = verifyJob(state.job, capPath);
  state.verify = ver;
  if (!ver.pass) { state.error = '产物校验失败：' + (ver.checks || []).filter(c => !c.ok).map(c => c.id + '=' + c.got).join('，'); return state; }
  state.mediaPath = state.job.output;
  state.mediaName = path.basename(state.job.output);
  state.mediaUrl = '/media';
  attachSubtitles(state, opts);
  return state;
}

async function startShell(opts) {
  const state = await prepare(opts);
  const host = opts.host || '127.0.0.1';
  const port = opts.port === 0 || opts.port === '0' ? 0 : Number(opts.port || 8798);
  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); res.end('bad'); return; }
    if (u.pathname === '/health') return sendJson(res, 200, { ok: true, app: 'hong-media-shell', decision: state.decision && state.decision.decision, error: state.error });
    if (u.pathname === '/api/state') {
      return sendJson(res, 200, {
        fileName: state.fileName, tableId: state.tableId, tableHash: state.tableHash,
        decision: state.decision && state.decision.decision, reason: state.decision && state.decision.reason,
        failedRules: state.decision && state.decision.failedRules, rules: state.decision && state.decision.rules,
        job: state.job ? { id: state.job.id, decision: state.job.decision, status: state.job.status, output: state.job.output, lastError: state.job.lastError } : null,
        verify: state.verify, mediaName: state.mediaName, mediaUrl: state.mediaUrl,
        subtitleUrl: state.subtitleUrl, subtitleTracks: state.subtitleTracks, subtitleCodecs: state.subtitleCodecs,
        error: state.error,
      });
    }
    if (u.pathname === '/media') return serveMedia(req, res, state.mediaPath);
    if (u.pathname === '/subtitles') {
      if (!state.subtitlePath || !fs.existsSync(state.subtitlePath)) { res.writeHead(404); res.end('subtitles not found'); return; }
      const b = fs.readFileSync(state.subtitlePath);
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
      res.end(b);
      return;
    }
    if (u.pathname === '/' || u.pathname === '/index.html') {
      const b = Buffer.from(renderPage(state), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
      res.end(b);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const addr = server.address();
  return { server, state, url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}/`, port: addr.port };
}

module.exports = { prepare, startShell, renderPage };

// ---------- CLI ----------
if (require.main === module) {
  const argv = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    args[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  if (!args.file) {
    console.error('用法：node shell.js --file <视频文件> [--cap <设备能力表.json>] [--out <转码输出目录>] [--port 8798] [--host 127.0.0.1]');
    process.exit(2);
  }
  const outDir = args.out ? path.resolve(args.out) : path.join(__dirname, 'out-shell');
  const capPath = args.cap ? path.resolve(args.cap) : path.join(__dirname, 'tables', 'device-capabilities.json');
  startShell({
    file: args.file, capPath, outDir,
    port: args.port || 8798, host: args.host || '127.0.0.1',
    maxAttempts: Number(args['max-attempts'] || 2), concurrency: Number(args.concurrency || 1),
  }).then(({ server, state, url }) => {
    const d = state.decision || {};
    console.log('鸿媒体播放壳已启动：' + url);
    console.log('判定：' + d.decision + (state.job ? ` → 队列 ${state.job.decision}/${state.job.status}` : '') + (state.verify && !state.verify.skipped ? ` → 校验 ${state.verify.pass ? '通过' : '失败'}` : ''));
    console.log('媒体：' + (state.mediaPath || '(无)'));
    if (state.error) console.log('错误：' + state.error);
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  }).catch((e) => { console.error('启动失败：' + (e && e.message || e)); process.exit(1); });
}