// 鸿媒体 · 决策内核（S2 probe + S3 tables/decide + N4 可复现 + N5 保守降级 + N8 remux 优先）
// 原则：前四步只读；任何判断都带「表版本 hash + 命中规则 id」；表缺失/损坏一律退最保守档并标 assumed。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const FFPROBE = process.env.FFPROBE || 'C:\\Users\\admin\\HongHubTools\\ffmpeg\\ffprobe.exe';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

// ---------- S2 probe：ffprobe → 统一参数对象（任何输入都输出同一组字段） ----------
function probe(file) {
  const out = { file, ok: false, error: null };
  try {
    const raw = execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { encoding: 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024 });
    const j = JSON.parse(raw);
    const v = (j.streams || []).find(s => s.codec_type === 'video') || null;
    const a = (j.streams || []).filter(s => s.codec_type === 'audio');
    const s = (j.streams || []).filter(s => s.codec_type === 'subtitle');
    const fmt = j.format || {};
    const fmtName = String(fmt.format_name || '');
    // ffprobe 对 mp4 报 "mov,mp4,m4a,3gp,3g2,mj2"，对 mkv 报 "matroska,webm"：按包含关系归一
    const ext = path.extname(file).slice(1).toLowerCase();
    let container = ext || fmtName.split(',')[0] || 'unknown';
    if (/mp4/.test(fmtName)) container = 'mp4';
    // ffprobe 对 mkv 和 webm 都报 matroska,webm；只能按扩展名区分，避免 webm 被误标成 mkv
    else if (/matroska/.test(fmtName)) container = ext === 'webm' ? 'webm' : 'mkv';
    else if (/webm/.test(fmtName)) container = 'webm';
    else if (/mpegts/.test(fmtName)) container = 'ts';
    else if (/avi/.test(fmtName)) container = 'avi';
    else if (fmtName.split(',')[0]) container = fmtName.split(',')[0];
    const fmtBitrate = Number(fmt.bit_rate) || 0;
    const streamBitrate = v ? Number(v.bit_rate || (v.tags && (v.tags.BPS || v.tags['BPS-eng'])) ) : 0;
    Object.assign(out, {
      ok: true,
      container,
      duration: Number(fmt.duration) || 0,
      size: Number(fmt.size) || 0,
      bitrate: fmtBitrate,
      vcodec: v ? v.codec_name : null,
      vprofile: v && v.profile ? v.profile : null,
      pixFmt: v && v.pix_fmt ? v.pix_fmt : null,
      width: v ? v.width : 0, height: v ? v.height : 0,
      // 流级码率缺失（mkv 常见）就退到封装级总码率，仍记下来源，不猜
      vbitrate: streamBitrate || fmtBitrate,
      vbitrateFrom: streamBitrate ? 'stream' : (fmtBitrate ? 'format' : 'unknown'),
      fps: v && v.r_frame_rate ? v.r_frame_rate : null,
      acodec: a.length ? a[0].codec_name : null,
      achannels: a.length ? a[0].channels : 0,
      sampleRate: a.length ? Number(a[0].sample_rate) : 0,
      audioTracks: a.length, subtitleTracks: s.length,
      subtitleCodecs: s.map(x => x.codec_name),
    });
  } catch (e) {
    out.error = (e.message || String(e)).split('\n')[0];
  }
  return out;
}

// ---------- S3 tables：读两张表，带版本 hash；坏了就说坏了 ----------
function loadTable(file) {
  if (!fs.existsSync(file)) return { ok: false, reason: 'missing', file, hash: null, data: null };
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { return { ok: false, reason: 'unreadable:' + e.code, file, hash: null, data: null }; }
  const hash = sha256(buf);
  try {
    const data = JSON.parse(buf.toString('utf8'));
    if (!data || typeof data !== 'object' || !data.schema) return { ok: false, reason: 'bad-schema', file, hash, data: null };
    return { ok: true, reason: null, file, hash, data };
  } catch (e) { return { ok: false, reason: 'corrupt:' + e.message.split('\n')[0], file, hash, data: null }; }
}

// 最保守档：表读不到时用它；永远 assumed=true
const FALLBACK = {
  schema: 'device-capabilities/1', id: 'fallback-safe', name: '保守档（表缺失）',
  containers: { mp4: 'ok' },
  vcodecs: { h264: { profiles: ['Constrained Baseline', 'Baseline', 'Main'], pix: ['yuv420p'] } },
  maxBitrate: 8_000_000, maxRes: [1920, 1080],
  acodecs: { aac: 'ok' }, subtitles: ['mov_text'],
};

// ---------- decide：一条片子对一台设备 ----------
function decide(p, capTable) {
  const rules = [];
  const hit = (id, dim, expected, got, ok) => rules.push({ id, dim, expected, got, ok });
  const assumed = !capTable.ok;
  const cap = capTable.ok ? capTable.data : FALLBACK;
  const tableHash = capTable.ok ? capTable.hash : 'fallback:' + sha256(JSON.stringify(FALLBACK)).slice(0, 16);
  const tableId = cap.id || 'unknown';

  if (!p.ok) {
    return { decision: 'unsupported', assumed: true, tableId, tableHash, rules, reason: '探测失败，无法判断：' + p.error, suggest: '先用 doctor 查 ffprobe，再重试' };
  }

  // ① 容器：对不上但编码都在 → remux（只换壳，画质不变）
  const cStatus = (cap.containers || {})[p.container];
  const containerOk = cStatus === 'ok';
  hit('R1-container', 'container', Object.keys(cap.containers || {}).join('/'), p.container, containerOk);

  // ② 视频编码
  const v = (cap.vcodecs || {})[p.vcodec];
  let vOk = false, vDetail = null;
  if (v) {
    vOk = (!v.profiles || v.profiles.includes(p.vprofile)) && (!v.pix || v.pix.includes(p.pixFmt));
    vDetail = { profiles: v.profiles, pix: v.pix };
  }
  hit('R2-vcodec', 'vcodec', v ? Object.keys(cap.vcodecs).join('/') + ' ' + JSON.stringify(vDetail) : Object.keys(cap.vcodecs || {}).join('/'), p.vcodec + '/' + p.vprofile + '/' + p.pixFmt, vOk);

  // ③ 码率 / 分辨率
  const brOk = p.vbitrate > 0 ? p.vbitrate <= cap.maxBitrate : true;
  hit('R3-bitrate', 'bitrate', p.vbitrate > 0 ? '<= ' + cap.maxBitrate : '(码率未知，放行)', p.vbitrate > 0 ? p.vbitrate + ' ' + p.vbitrateFrom : 'unknown', brOk);
  const resOk = p.width <= cap.maxRes[0] && p.height <= cap.maxRes[1];
  hit('R4-resolution', 'resolution', '<= ' + cap.maxRes.join('x'), p.width + 'x' + p.height, resOk);

  // ④ 音频 / 字幕
  const aOk = !p.acodec || (cap.acodecs || {})[p.acodec] === 'ok';
  hit('R5-acodec', 'acodec', Object.keys(cap.acodecs || {}).join('/'), p.acodec, aOk);
  const subOk = p.subtitleTracks === 0 || p.subtitleCodecs.every(c => (cap.subtitles || []).includes(c));
  hit('R6-subtitle', 'subtitle', (cap.subtitles || []).join('/'), p.subtitleCodecs.join('/') || '-', subOk);

  // 判定：失败项里有没有编码级问题（编码/码率/分辨率/音频）→ 转码；只有容器/字幕 → 换封装；全过 → 直接播
  const hard = rules.filter(r => !r.ok && ['R2-vcodec', 'R3-bitrate', 'R4-resolution', 'R5-acodec'].includes(r.id));
  const soft = rules.filter(r => !r.ok && ['R1-container', 'R6-subtitle'].includes(r.id));
  let decision, suggest;
  if (!hard.length && !soft.length) { decision = 'playable'; suggest = '直接播，不动文件'; }
  else if (!hard.length) { decision = 'remux'; suggest = '只换封装 / 转字幕，画质不变（remux 优先）'; }
  else { decision = 'transcode'; suggest = '需转码：' + hard.map(r => r.dim).join('、') + ' 不满足'; }

  const failedRules = rules.filter(r => !r.ok).map(r => r.id);
  const reason = assumed
    ? '【保守档判断】设备能力表缺失/损坏（' + capTable.reason + '），按最低配置给结论：' + suggest
    : suggest + (failedRules.length ? '（未过：' + failedRules.join(', ') + '）' : '');

  return { decision, assumed, tableId, tableHash, rules, failedRules, reason, suggest };
}

module.exports = { probe, loadTable, decide, FALLBACK, FFPROBE };

// ---------- CLI ----------
if (require.main === module) {
  const args = {}; for (let i = 2; i < process.argv.length; i++) { const k = process.argv[i]; if (k.startsWith('--')) { args[k.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : 'true'; } }
  const files = process.argv.slice(2).filter(x => !x.startsWith('--') && !Object.values(args).includes(x));
  if (!files.length) { console.error('用法：node decide-core.js <视频文件>... [--cap <device-capabilities.json>] [--json]'); process.exit(2); }
  const cap = loadTable(args.cap || path.join(__dirname, 'tables', 'device-capabilities.json'));
  if (!cap.ok) console.error('注意：设备能力表 ' + cap.reason + ' → ' + cap.file + '\n       本次按保守档判断，结果带 assumed=true\n');
  let worst = 0;
  for (const f of files) {
    const p = probe(f);
    const d = decide(p, cap);
    const flag = { playable: '直接可播', remux: '换封装', transcode: '需转码', unsupported: '不支持' }[d.decision];
    console.log((p.ok ? p.container + ' ' + p.vcodec + (p.vprofile ? '/' + p.vprofile : '') + ' ' + p.pixFmt + ' ' + p.width + 'x' + p.height + ' ' + Math.round(p.vbitrate / 1000) + 'k ' + (p.acodec || '-') + ' sub' + p.subtitleTracks : '探测失败') + '\n  → ' + flag + (d.assumed ? '（保守档）' : '') + '  ' + d.reason + '\n  表 ' + d.tableId + ' @' + d.tableHash.slice(0, 12) + '  规则 ' + d.rules.map(r => r.id.split('-')[0] + (r.ok ? '✓' : '✗')).join(' '));
    if (args.json) console.log(JSON.stringify({ probe: p, decision: d }, null, 2));
    if (d.decision === 'unsupported') worst = 3; else if (d.decision === 'transcode' && worst < 2) worst = 2; else if (d.decision === 'remux' && worst < 1) worst = 1;
  }
  process.exit(worst);
}
