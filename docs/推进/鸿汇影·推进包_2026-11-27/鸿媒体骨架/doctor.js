// 鸿媒体 · doctor 一键自检（新工程排期 N10）
// 检：ffprobe 可用 / 两张底表存在且可读 / 两张能力表 JSON 实测状态 / 输出目录可写 / 磁盘余量。一条命令给结论，退出码即健康度。
// 用法：node doctor.js [--tables <后期排期表.xlsx 或其所在目录>] [--out <输出目录>]
// 退出码：0 全绿 / 1 有黄项 / 2 有红项

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

function parseArgs(argv) {
  const a = {};
  for (let i = 2; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    a[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return a;
}
const args = parseArgs(process.argv);

const CANDIDATES = [
  process.env.FFPROBE,
  path.join(__dirname, 'ffprobe.exe'),
  'C:\\Users\\admin\\HongHubTools\\ffmpeg\\ffprobe.exe',
].filter(Boolean);

const rows = [];
const push = (level, item, detail) => { rows.push({ level, item, detail }); };
const fmtGB = b => (b / 1024 ** 3).toFixed(1) + ' GB';

// ① ffprobe
let ffprobe = null;
for (const c of CANDIDATES) { if (fs.existsSync(c)) { ffprobe = c; break; } }
if (ffprobe) {
  try {
    const v = execFileSync(ffprobe, ['-version'], { encoding: 'utf8', timeout: 8000 }).split('\n')[0];
    push('GREEN', 'ffprobe', v.replace(/^ffprobe version /, '') + '  ← ' + ffprobe);
  } catch (e) {
    push('RED', 'ffprobe', '存在但无法执行：' + e.message.split('\n')[0]);
  }
} else {
  push('RED', 'ffprobe', '未找到（已搜：' + CANDIDATES.join(' ; ') + '）');
}

// ② 两张底表（G3 的实物）
// 2026-11-27 桌面整理后：排期表已移入 桌面\鸿汇影项目\，这里按新位置找，找不到再退回桌面根
const DIR_CANDIDATES = [
  args.tables,
  'C:\\Users\\admin\\Desktop\\鸿汇影项目',
  'C:\\Users\\admin\\Desktop',
].filter(Boolean);
const xlsx = (() => {
  for (const c of DIR_CANDIDATES) {
    try { if (fs.existsSync(c) && fs.statSync(c).isDirectory()) { const f = path.join(c, '鸿汇影·后期排期表.xlsx'); if (fs.existsSync(f)) return f; } else if (fs.existsSync(c)) return c; } catch (e) {}
  }
  return path.join(DIR_CANDIDATES[0], '鸿汇影·后期排期表.xlsx');
})();
if (!fs.existsSync(xlsx)) {
  push('RED', '底表文件', '未找到 ' + xlsx);
} else {
  const buf = fs.readFileSync(xlsx);
  // 最小 zip 读取：从中央目录找到 xl/workbook.xml，解压后按 UTF-8 找 sheet 名
  const zlib = require('zlib');
  const readZipEntry = (name) => {
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) return null;
    const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
    let p = cdOff;
    for (let k = 0; k < count; k++) {
      const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
      const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
      const lho = buf.readUInt32LE(p + 42);
      const nm = buf.toString('utf8', p + 46, p + 46 + nlen);
      p += 46 + nlen + elen + clen;
      if (nm !== name) continue;
      const lnlen = buf.readUInt16LE(lho + 26), lelen = buf.readUInt16LE(lho + 28);
      const start = lho + 30 + lnlen + lelen;
      const raw = buf.subarray(start, start + csize);
      return method === 0 ? raw : zlib.inflateRawSync(raw);
    }
    return null;
  };
  const wbXml = readZipEntry('xl/workbook.xml');
  const isZip = wbXml !== null;
  const text = isZip ? wbXml.toString('utf8') : '';
  const hasCap = text.includes('设备能力表');
  const hasFmt = text.includes('格式兼容表');
  if (!isZip) push('RED', '底表文件', '不是合法 xlsx（读不到 xl/workbook.xml）');
  else if (!hasCap || !hasFmt) push('RED', '底表文件', '缺少子表：' + [!hasCap && '设备能力表', !hasFmt && '格式兼容表'].filter(Boolean).join('、'));
  else {
    const st = fs.statSync(xlsx);
    push('GREEN', '底表文件', '两张子表都在  ' + path.basename(xlsx) + '  ' + st.size + ' B  ' + st.mtime.toISOString().slice(0, 10));
  }
}

// ②-b 机器可读能力表（decide-core / transcode-queue 实际消费的两张 JSON）：按 measured 与条目数判断实测状态
const capTables = [
  { label: 'Windows 能力表', file: path.join(__dirname, 'tables', 'device-capabilities.json') },
  { label: '开鸿能力表', file: path.join(__dirname, 'tables', 'device-kaihong-box.json') },
];
for (const t of capTables) {
  if (!fs.existsSync(t.file)) { push('RED', t.label, '未找到 ' + t.file); continue; }
  try {
    const d = JSON.parse(fs.readFileSync(t.file, 'utf8'));
    const cOk = Object.keys(d.containers || {}).filter(k => d.containers[k] === 'ok').length;
    const vOk = Object.keys(d.vcodecs || {}).length;
    const aOk = Object.keys(d.acodecs || {}).filter(k => d.acodecs[k] === 'ok').length;
    const measured = String(d.measured || 'pending');
    const pending = !measured || measured === 'pending';
    const enough = cOk >= 1 && vOk >= 1;
    const detail = `${d.name || path.basename(t.file)} · measured=${measured} · 可播容器 ${cOk} / 视频编码 ${vOk} / 音频 ${aOk}`;
    if (pending || !enough) push('YELLOW', t.label, detail + '（仍待实测，G3 要求实测后落表）');
    else push('GREEN', t.label, detail);
  } catch (e) {
    push('RED', t.label, '无法读取/解析：' + (e.message || e).split('\n')[0] + ' ← ' + t.file);
  }
}

// ③ 输出目录可写
const outDir = args.out || path.join(os.homedir(), 'Desktop', '鸿汇影项目', '推进', '鸿媒体输出');
try {
  fs.mkdirSync(outDir, { recursive: true });
  const probe = path.join(outDir, '.doctor-probe-' + process.pid);
  fs.writeFileSync(probe, 'ok');
  const back = fs.readFileSync(probe, 'utf8');
  fs.unlinkSync(probe);
  if (back === 'ok') push('GREEN', '输出目录可写', outDir);
  else push('RED', '输出目录可写', '写入后读回不一致 ' + outDir);
} catch (e) {
  push('RED', '输出目录可写', outDir + '  ' + e.message.split('\n')[0]);
}

// ④ 磁盘余量
try {
  const drv = path.parse(outDir).root;
  const wmic = process.platform === 'win32'
    ? execFileSync('powershell', ['-NoProfile', '-Command', `(Get-PSDrive -Name '${drv.replace('\\','').replace(':','')}').Free`], { encoding: 'utf8', timeout: 10000 }).trim()
    : execFileSync('df', ['-k', outDir], { encoding: 'utf8' }).split('\n')[1].split(/\s+/)[3] + 'K';
  const bytes = process.platform === 'win32' ? Number(wmic) : Number(wmic.replace('K', '')) * 1024;
  if (bytes > 20 * 1024 ** 3) push('GREEN', '磁盘余量', drv + ' 剩余 ' + fmtGB(bytes));
  else if (bytes > 5 * 1024 ** 3) push('YELLOW', '磁盘余量', drv + ' 剩余 ' + fmtGB(bytes) + '（转码建议 ≥20 GB）');
  else push('RED', '磁盘余量', drv + ' 剩余 ' + fmtGB(bytes) + '（不足 5 GB，不能跑转码）');
} catch (e) {
  push('YELLOW', '磁盘余量', '无法读取：' + e.message.split('\n')[0]);
}

// 结论
const red = rows.filter(r => r.level === 'RED').length;
const yellow = rows.filter(r => r.level === 'YELLOW').length;
const icon = { GREEN: '[通过]', YELLOW: '[注意]', RED: '[缺项]' };
console.log('鸿媒体 doctor · ' + new Date().toISOString().slice(0, 19).replace('T', ' '));
for (const r of rows) console.log('  ' + icon[r.level] + ' ' + r.item.padEnd(10) + r.detail);
console.log(red ? ('结论：有 ' + red + ' 项缺，先补再开工。') : yellow ? ('结论：能开工，' + yellow + ' 项注意。') : '结论：全绿。');
process.exit(red ? 2 : yellow ? 1 : 0);
