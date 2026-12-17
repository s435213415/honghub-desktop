// 鸿媒体 · S5 校验
// 对 S4 产物做复检：文件存在/非空 → ffprobe 能读 → 按目标设备能力表 decide 必须 playable → 时长/轨道齐全。
// 不依赖转码队列的“成功”回执，只认输出文件本身。
'use strict';
const fs = require('fs');
const path = require('path');
const { probe, loadTable, decide } = require('./decide-core.js');

function verifyFile(file, capPath, opts) {
  const options = opts || {};
  const checks = [];
  const add = (id, ok, expected, got, detail) => checks.push({ id, ok, expected, got, detail: detail || null });
  const outPath = path.resolve(file);
  let cap = null;
  if (capPath) cap = loadTable(path.resolve(capPath));
  else cap = { ok: false, reason: 'no-cap-path', file: null, hash: null, data: null };

  if (!fs.existsSync(outPath)) {
    add('F1-exists', false, '输出文件存在', '缺失', outPath);
    return { file: outPath, pass: false, checks, error: '输出文件不存在' };
  }
  const st = fs.statSync(outPath);
  add('F2-size', st.size > 0, '> 0 B', st.size + ' B');
  if (st.size === 0) return { file: outPath, pass: false, checks, error: '输出文件为空' };

  const p = probe(outPath);
  add('F3-probe', p.ok, 'ffprobe 可读', p.ok ? 'ok' : p.error);
  if (!p.ok) return { file: outPath, pass: false, checks, outputProbe: p, error: 'ffprobe 读取失败' };

  const d = decide(p, cap);
  add('F4-decision', d.decision === 'playable', 'playable', d.decision, d.reason);
  add('F5-container', p.container === 'mp4', 'mp4', p.container);
  add('F6-vcodec', p.vcodec === 'h264', 'h264', String(p.vcodec));
  if (options.expectedAudioTracks !== undefined) {
    add('F7-audio', p.audioTracks >= options.expectedAudioTracks, '音频轨 >= ' + options.expectedAudioTracks, String(p.audioTracks));
  } else {
    add('F7-audio', !!p.acodec, '有音频轨', p.acodec || '无');
  }
  if (options.expectedSubtitleTracks > 0) {
    add('F9-subtitle', p.subtitleTracks >= options.expectedSubtitleTracks, '字幕轨 >= ' + options.expectedSubtitleTracks + '（' + options.expectedSubtitleTracks + ' 条源字幕）', String(p.subtitleTracks) + ' 条 [' + (p.subtitleCodecs || []).join('/') + ']');
  }

  const expectedDur = Number(options.expectedDuration || 0);
  if (expectedDur > 0 && p.duration > 0) {
    const tol = Math.max(0.5, expectedDur * 0.1);
    const diff = Math.abs(p.duration - expectedDur);
    add('F8-duration', diff <= tol, `≈ ${expectedDur.toFixed(2)}s (±${tol.toFixed(2)})`, p.duration.toFixed(2) + 's', 'diff=' + diff.toFixed(3) + 's');
  }

  const pass = checks.every(c => c.ok);
  return {
    file: outPath,
    pass,
    checks,
    tableId: d.tableId,
    tableHash: d.tableHash,
    failedRules: d.failedRules || [],
    outputProbe: {
      container: p.container, vcodec: p.vcodec, vprofile: p.vprofile, pixFmt: p.pixFmt,
      width: p.width, height: p.height, vbitrate: p.vbitrate, acodec: p.acodec,
      duration: p.duration, size: p.size,
      subtitleTracks: p.subtitleTracks, subtitleCodecs: p.subtitleCodecs,
    },
  };
}

function verifyJob(job, capPath) {
  if (!job) return { jobId: null, pass: false, error: '缺少任务' };
  if (job.decision === 'playable') return { jobId: job.id, input: job.input, pass: true, skipped: true, reason: '直接可播，无需校验产物' };
  if (job.decision === 'unsupported') return { jobId: job.id, input: job.input, pass: false, skipped: true, reason: '源文件探测失败，无产物' };
  if (!job.output) return { jobId: job.id, input: job.input, pass: false, error: '任务没有产物路径' };
  let inP = null;
  try { inP = probe(job.input); } catch (e) {}
  const r = verifyFile(job.output, capPath, {
    expectedDuration: inP ? (inP.duration || 0) : 0,
    expectedSubtitleTracks: inP ? (inP.subtitleTracks || 0) : 0,
    expectedAudioTracks: inP ? (inP.audioTracks || 0) : undefined,
  });
  return Object.assign({ jobId: job.id, input: job.input, status: job.status, decision: job.decision }, r);
}

function verifyState(stateFile, capPath, opts) {
  const options = opts || {};
  const st = JSON.parse(fs.readFileSync(path.resolve(stateFile), 'utf8'));
  const jobs = (st.jobs || []).filter(j => options.includeSkipped || (j.decision !== 'playable' && j.decision !== 'unsupported'));
  const results = jobs.map(j => verifyJob(j, capPath));
  const passed = results.filter(r => r.pass).length;
  return {
    date: new Date().toISOString().slice(0, 10),
    stateFile: path.resolve(stateFile),
    capPath: capPath ? path.resolve(capPath) : null,
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  };
}

module.exports = { verifyFile, verifyJob, verifyState };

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
  if (!args.state && !files.length) {
    console.error('用法：node verify.js --state <queue-state.json> [--cap <设备能力表.json>] [--json] [--report <报告.json>]\n      或：node verify.js <产物文件>... [--cap <设备能力表.json>]');
    process.exit(2);
  }
  const capPath = args.cap ? path.resolve(args.cap) : path.join(__dirname, 'tables', 'device-capabilities.json');
  let report;
  if (args.state) {
    report = verifyState(args.state, capPath, { includeSkipped: args['include-skipped'] === 'true' });
  } else {
    const results = files.map(f => verifyFile(f, capPath, {}));
    report = { date: new Date().toISOString().slice(0, 10), total: results.length, passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass).length, results };
  }

  for (const r of report.results) {
    if (r.skipped) { console.log(`[跳过] ${path.basename(r.input || r.file || '')}：${r.reason}`); continue; }
    console.log(`[${r.pass ? '通过' : '失败'}] ${path.basename(r.file || r.output || r.input || '')}${r.outputProbe ? `  ${r.outputProbe.container} ${r.outputProbe.vcodec}/${r.outputProbe.vprofile} ${r.outputProbe.pixFmt} ${r.outputProbe.width}x${r.outputProbe.height} ${r.outputProbe.acodec} ${Number(r.outputProbe.duration).toFixed(2)}s` : ''}`);
    for (const c of r.checks || []) if (!c.ok) console.log(`    ✗ ${c.id} 期望=${c.expected} 实际=${c.got}${c.detail ? ' ' + c.detail : ''}`);
  }
  console.log(`校验汇总：total ${report.total} / passed ${report.passed} / failed ${report.failed}`);
  if (args.report) {
    const rp = path.resolve(args.report);
    fs.mkdirSync(path.dirname(rp), { recursive: true });
    fs.writeFileSync(rp, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log('报告：' + rp);
  }
  if (args.json) console.log(JSON.stringify(report, null, 2));
  process.exit(report.failed > 0 ? 2 : 0);
}