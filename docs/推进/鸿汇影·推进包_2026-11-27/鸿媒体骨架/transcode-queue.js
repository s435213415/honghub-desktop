// 鸿媒体 · S4 转码队列
// 消费 decide-core 的判定：playable 跳过；remux 只换封装；transcode 转 H.264/Main + AAC 的 MP4。
// 队列状态落盘（JSON 原子写入），支持中断恢复（running -> pending）、失败重试、并发消费。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { probe, loadTable, decide } = require('./decide-core.js');

const FFMPEG = process.env.FFMPEG || 'C:\\Users\\admin\\HongHubTools\\ffmpeg\\ffmpeg.exe';

function nowIso() { return new Date().toISOString(); }

function loadState(stateFile) {
  if (!fs.existsSync(stateFile)) return { version: 1, updatedAt: nowIso(), jobs: [] };
  const raw = fs.readFileSync(stateFile, 'utf8');
  const st = JSON.parse(raw);
  if (!st || !Array.isArray(st.jobs)) throw new Error('队列状态文件格式不对：' + stateFile);
  return st;
}

function saveState(stateFile, state) {
  state.updatedAt = nowIso();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = stateFile + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, stateFile);
}

// 上次进程被杀时留下的 running 任务，启动时退回 pending 重新排
function resetInterrupted(state) {
  let n = 0;
  for (const j of state.jobs || []) {
    if (j.status === 'running') {
      j.status = 'pending';
      j.lastError = '中断恢复：上次运行未结束，重新排队';
      n++;
    }
  }
  return n;
}

function safeBase(input) {
  return path.basename(input, path.extname(input)).replace(/[\\/:*?"<>|]+/g, '_');
}

function buildScaleFilter(probeInfo, cap) {
  const max = (cap && cap.maxRes) || [1920, 1080];
  if (!probeInfo || !probeInfo.width || !probeInfo.height) return null;
  if (probeInfo.width <= max[0] && probeInfo.height <= max[1]) return null;
  // 只在超限时缩放，宁小勿大
  return `scale=w='min(iw,${max[0]})':h='min(ih,${max[1]})':force_original_aspect_ratio=decrease`;
}

function buildFfmpegArgs(job) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', job.input];
  if (job.decision === 'remux') {
    // 字幕轨统一转 mov_text 后再封进 MP4；没有字幕轨时 0:s? 只是可选映射，不会报错
    args.push('-map', '0:v:0', '-map', '0:a?', '-map', '0:s?', '-c', 'copy', '-c:s', 'mov_text', '-movflags', '+faststart', job.output);
    return args;
  }
  args.push('-map', '0:v:0', '-map', '0:a?', '-map', '0:s?', '-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-preset', 'veryfast', '-crf', '23');
  if (job.scaleFilter) args.push('-vf', job.scaleFilter);
  args.push('-c:a', 'aac', '-b:a', '128k', '-c:s', 'mov_text', '-movflags', '+faststart', job.output);
  return args;
}

function openQueue(opts) {
  const options = Object.assign({}, opts);
  if (!options.outDir) throw new Error('openQueue 需要 outDir');
  if (!options.capPath) throw new Error('openQueue 需要 capPath');
  const outDir = path.resolve(options.outDir);
  const stateFile = path.resolve(options.stateFile || path.join(outDir, 'queue-state.json'));
  const capPath = path.resolve(options.capPath);
  const ffmpegBin = options.ffmpegBin || FFMPEG;
  const maxAttempts = Number(options.maxAttempts || 2);
  const concurrency = Math.max(1, Number(options.concurrency || 1));
  const timeoutMs = Number(options.timeoutMs || 10 * 60 * 1000);

  fs.mkdirSync(outDir, { recursive: true });
  const state = loadState(stateFile);
  const recovered = resetInterrupted(state);
  saveState(stateFile, state);
  const cap = loadTable(capPath);

  function add(file) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) return { ok: false, error: '输入不存在：' + abs };

    const p = probe(abs);
    const d = decide(p, cap);
    const id = crypto.createHash('sha1').update(abs + '|' + d.tableHash).digest('hex').slice(0, 12);
    let job = state.jobs.find(j => j.id === id);
    if (job) {
      let requeued = false;
      if (job.status === 'failed') {
        job.status = 'pending';
        job.attempts = 0;
        job.lastError = null;
        job.startedAt = null;
        job.finishedAt = null;
        job.durationMs = null;
        job.exitCode = null;
        saveState(stateFile, state);
        requeued = true;
      }
      return { ok: true, job, existing: true, requeued };
    }

    job = {
      id,
      input: abs,
      decision: d.decision,
      status: d.decision === 'playable' ? 'skipped' : (d.decision === 'unsupported' ? 'unsupported' : 'pending'),
      output: null,
      attempts: 0,
      maxAttempts,
      lastError: null,
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      exitCode: null,
      tableId: d.tableId,
      tableHash: d.tableHash.slice(0, 12),
      failedRules: d.failedRules || [],
      reason: d.reason,
      suggest: d.suggest,
      probe: p.ok ? {
        container: p.container, vcodec: p.vcodec, vprofile: p.vprofile, pixFmt: p.pixFmt,
        width: p.width, height: p.height, vbitrate: p.vbitrate, acodec: p.acodec,
        subtitleTracks: p.subtitleTracks, subtitleCodecs: p.subtitleCodecs,
      } : { error: p.error },
    };

    if (d.decision === 'remux' || d.decision === 'transcode') {
      const suffix = d.decision === 'remux' ? '_remux' : '_h264';
      job.output = path.join(outDir, safeBase(abs) + suffix + '.mp4');
      job.scaleFilter = d.decision === 'transcode' ? buildScaleFilter(p, cap.ok ? cap.data : null) : null;
      job.ffmpegArgs = buildFfmpegArgs(job);
    }
    state.jobs.push(job);
    saveState(stateFile, state);
    return { ok: true, job, existing: false };
  }

  function finishJob(job, ok, message) {
    job.finishedAt = nowIso();
    job.durationMs = job.startedAt ? (Date.now() - new Date(job.startedAt).getTime()) : null;
    if (ok) {
      job.status = 'done';
      job.exitCode = 0;
      job.lastError = null;
      return;
    }
    job.lastError = message;
    // 还没到重试上限就放回 pending，让同一轮 worker 继续重试
    job.status = job.attempts < job.maxAttempts ? 'pending' : 'failed';
  }

  function runJob(job) {
    return new Promise((resolve) => {
      job.status = 'running';
      job.attempts = (job.attempts || 0) + 1;
      job.startedAt = nowIso();
      job.exitCode = null;
      job.lastError = null;
      saveState(stateFile, state);

      const args = job.ffmpegArgs || buildFfmpegArgs(job);
      let child;
      let settled = false;
      let stderr = '';
      let timer = null;
      const done = (ok, msg) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        finishJob(job, ok, msg);
        saveState(stateFile, state);
        resolve();
      };

      try {
        child = spawn(ffmpegBin, args, { windowsHide: true });
      } catch (e) {
        done(false, '启动 ffmpeg 失败：' + (e.message || e));
        return;
      }
      if (child.stderr) child.stderr.on('data', d => { if (stderr.length < 8000) stderr += d.toString(); });
      if (child.on) child.on('error', e => done(false, 'ffmpeg 执行错误：' + (e.message || e)));
      child.on('close', (code) => {
        if (settled) return;
        const okFile = fs.existsSync(job.output) && fs.statSync(job.output).size > 0;
        if (code === 0 && okFile) done(true, null);
        else {
          const tail = (stderr || '').trim().split(/\r?\n/).slice(-3).join(' | ');
          done(false, `ffmpeg 退出码 ${code}${okFile ? '' : '，输出文件缺失或为空'}${tail ? '：' + tail : ''}`);
        }
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          try { child.kill(); } catch (e) {}
          done(false, `处理超时（${timeoutMs}ms），已终止 ffmpeg`);
        }, timeoutMs);
      }
    });
  }

  async function run(onEvent) {
    const emit = typeof onEvent === 'function' ? onEvent : () => {};
    const summary = () => {
      const c = {};
      for (const j of state.jobs) c[j.status] = (c[j.status] || 0) + 1;
      return { total: state.jobs.length, byStatus: c, recovered };
    };

    async function worker() {
      while (true) {
        const job = state.jobs.find(j => j.status === 'pending');
        if (!job) return;
        emit('start', job);
        await runJob(job);
        emit('finish', job);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    saveState(stateFile, state);
    return summary();
  }

  function plan(file) {
    const r = add(file);
    if (!r.ok) return r;
    const j = r.job;
    return Object.assign({}, r, {
      ffmpegArgs: j.decision === 'remux' || j.decision === 'transcode' ? (j.ffmpegArgs || buildFfmpegArgs(j)) : null,
    });
  }

  return { state, stateFile, outDir, capPath, cap, add, plan, run, summary: () => { const c = {}; for (const j of state.jobs) c[j.status] = (c[j.status] || 0) + 1; return { total: state.jobs.length, byStatus: c, recovered }; } };
}

module.exports = { openQueue, buildFfmpegArgs, buildScaleFilter, loadState, saveState, resetInterrupted, FFMPEG };

// ---------- CLI ----------
if (require.main === module) {
  const argv = process.argv.slice(2);
  const args = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--')) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args[k.slice(2)] = next; i++; }
      else args[k.slice(2)] = 'true';
    } else files.push(k);
  }
  if (!files.length) {
    console.error('用法：node transcode-queue.js <视频文件>... [--cap <设备能力表.json>] [--out <输出目录>] [--state <队列状态.json>] [--max-attempts 2] [--concurrency 1] [--ffmpeg <ffmpeg.exe>] [--dry-run] [--json]');
    process.exit(2);
  }
  const outDir = args.out ? path.resolve(args.out) : path.join(__dirname, 'out');
  const capPath = args.cap ? path.resolve(args.cap) : path.join(__dirname, 'tables', 'device-capabilities.json');
  const q = openQueue({
    outDir,
    stateFile: args.state ? path.resolve(args.state) : path.join(outDir, 'queue-state.json'),
    capPath,
    ffmpegBin: args.ffmpeg ? path.resolve(args.ffmpeg) : FFMPEG,
    maxAttempts: Number(args['max-attempts'] || 2),
    concurrency: Number(args.concurrency || 1),
    timeoutMs: Number(args['timeout-ms'] || 10 * 60 * 1000),
  });
  if (!q.cap.ok) console.error('注意：能力表 ' + q.cap.reason + ' → 按保守档判断');
  for (const f of files) {
    const r = q.add(f);
    if (!r.ok) { console.error('[跳过] ' + f + '：' + r.error); continue; }
    const j = r.job;
    const label = { playable: '直接可播（不入队）', remux: '换封装', transcode: '需转码', unsupported: '不支持' }[j.decision] || j.decision;
    console.log(`[入队] ${path.basename(j.input)} → ${label}  status=${j.status}${j.output ? '  out=' + j.output : ''}`);
  }
  if (args['dry-run']) {
    for (const j of q.state.jobs) {
      if (j.decision === 'remux' || j.decision === 'transcode') console.log(j.id, JSON.stringify(j.ffmpegArgs || buildFfmpegArgs(j)));
    }
    if (args.json) console.log(JSON.stringify(q.state, null, 2));
    process.exit(0);
  }
  q.run((ev, j) => {
    if (ev === 'start') console.log(`[开始] ${path.basename(j.input)} (${j.decision}, 第 ${j.attempts + 1}/${j.maxAttempts} 次)`);
    if (ev === 'finish') console.log(`[${j.status === 'done' ? '完成' : j.status === 'pending' ? '重试排队' : '失败'}] ${path.basename(j.input)}${j.lastError ? '：' + j.lastError : ''}${j.status === 'done' ? ' → ' + j.output : ''}`);
  }).then((sum) => {
    console.log('队列汇总：' + JSON.stringify(sum.byStatus));
    if (args.json) console.log(JSON.stringify({ summary: sum, jobs: q.state.jobs }, null, 2));
    const failed = (sum.byStatus.failed || 0) > 0;
    process.exit(failed ? 2 : 0);
  }).catch((e) => {
    console.error('队列运行失败：' + (e && e.message || e));
    process.exit(1);
  });
}