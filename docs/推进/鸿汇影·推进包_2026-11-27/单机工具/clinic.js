// 鸿工具 · 复诊材料整理器（方向七）MVP —— clinic.js
// 只整理、不判断、不推荐用药：把「症状 / 用药 / 检查」三栏整理成一页纸（可打印 HTML），医生 3 分钟能看完。
// 用法：
//   node clinic.js template --out 复诊记录.json          生成填写模板
//   node clinic.js export   --in 复诊记录.json --out 复诊一页纸.html
// 退出码：0 成功 / 2 参数错 / 3 数据结构错
'use strict';
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--')) { const key = k.slice(2); a[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'; }
    else a._.push(k);
  }
  return a;
}
const die = (m, c = 2) => { console.error(m); process.exit(c); };
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TEMPLATE = {
  "患者": "（姓名或 initials）", "年龄": "", "就诊科室": "", "复诊日期": "2026-12-05", "主诉（一句话）": "",
  "症状": [
    { "时间": "2026-10", "部位": "", "描述": "什么时候开始、什么感觉、什么情况加重/减轻", "程度1-10": "" },
    { "时间": "", "部位": "", "描述": "", "程度1-10": "" }
  ],
  "用药": [
    { "名称": "", "剂量": "", "频次": "", "起止": "", "效果（自己感觉）": "", "不良反应": "" }
  ],
  "检查": [
    { "日期": "", "项目": "", "结果（只抄报告原文）": "", "单位": "", "参考范围": "", "机构": "" }
  ],
  "想问医生的问题": ["", ""],
  "备注": "本页只整理原始记录，不做任何诊断、判断或用药建议。"
};

function validate(d) {
  const errs = [];
  if (!d || typeof d !== 'object') return ['根节点必须是对象'];
  for (const k of ['症状', '用药', '检查']) if (!Array.isArray(d[k])) errs.push('「' + k + '」必须是数组');
  if (d['想问医生的问题'] !== undefined && !Array.isArray(d['想问医生的问题'])) errs.push('「想问医生的问题」必须是数组');
  return errs;
}

function table(headers, rows, keys) {
  const has = rows.some(r => keys.some(k => String(r[k] || '').trim()));
  if (!has) return '<p class="empty">（未填写）</p>';
  let h = '<table><thead><tr>' + headers.map(x => '<th>' + esc(x) + '</th>').join('') + '</tr></thead><tbody>';
  for (const r of rows) h += '<tr>' + keys.map(k => '<td>' + esc(r[k]) + '</td>').join('') + '</tr>';
  return h + '</tbody></table>';
}

function render(d) {
  const info = ['患者', '年龄', '就诊科室', '复诊日期'].map(k => '<span class="kv"><b>' + esc(k) + '</b> ' + esc(d[k]) + '</span>').join('　');
  const q = (d['想问医生的问题'] || []).filter(x => String(x).trim());
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>复诊一页纸 ' + esc(d['复诊日期'] || '') + '</title>' +
'<style>' +
'body{font-family:"Microsoft YaHei",system-ui,sans-serif;color:#1d2433;margin:0;padding:18px 22px;font-size:12.5px;line-height:1.5}' +
'h1{font-size:18px;margin:0 0 6px}.meta{color:#555;margin:0 0 10px}.kv{margin-right:14px}' +
'h2{font-size:14px;margin:14px 0 6px;padding-left:8px;border-left:4px solid #e8542f}' +
'table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{border:1px solid #c9cfdb;padding:5px 7px;vertical-align:top;word-break:break-word}th{background:#f3f5f9;text-align:left;font-weight:600}' +
'.chief{background:#fff6ec;border:1px solid #f1d4b5;padding:8px 10px;border-radius:6px}' +
'ol.q{margin:4px 0 0 18px;padding:0}.empty{color:#888;margin:4px 0}' +
'.notice{margin-top:16px;padding:8px 10px;border:1px dashed #c9cfdb;color:#555;font-size:11.5px;border-radius:6px}' +
'@media print{body{padding:0;font-size:11.5px}h2{break-after:avoid}table{break-inside:avoid}}' +
'</style></head><body>' +
'<h1>复诊材料整理 · 一页纸</h1>' +
'<p class="meta">' + info + '　生成时间 ' + new Date().toISOString().slice(0, 10) + '</p>' +
'<div class="chief"><b>主诉：</b>' + esc(d['主诉（一句话）'] || '（未填）') + '</div>' +
'<h2>一、症状（按时间）</h2>' + table(['时间', '部位', '描述', '程度 1-10'], d['症状'], ['时间', '部位', '描述', '程度1-10']) +
'<h2>二、用药（名称 / 剂量 / 频次 / 起止 / 效果 / 不良反应）</h2>' + table(['名称', '剂量', '频次', '起止', '效果（自己感觉）', '不良反应'], d['用药'], ['名称', '剂量', '频次', '起止', '效果（自己感觉）', '不良反应']) +
'<h2>三、检查（只抄报告原文）</h2>' + table(['日期', '项目', '结果（报告原文）', '单位', '参考范围', '机构'], d['检查'], ['日期', '项目', '结果（只抄报告原文）', '单位', '参考范围', '机构']) +
'<h2>四、想问医生的问题</h2>' + (q.length ? '<ol class="q">' + q.map(x => '<li>' + esc(x) + '</li>').join('') + '</ol>' : '<p class="empty">（未填）</p>') +
'<div class="notice">' + esc(d['备注'] || '本页只整理原始记录，不做任何诊断、判断或用药建议。') + '</div>' +
'</body></html>';
}

const a = parseArgs(process.argv);
const c = a._[0];

/* 一页纸本来是给浏览器打印的，医院电脑常常不让装东西、也不熟打印设置。
   这里直接调系统自带的 Edge 无头打印成 PDF，省掉一步手工操作。 */
function findEdge() {
  const cands = [
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Microsoft\\Edge\\Application\\msedge.exe')
  ];
  return cands.find(p => p && fs.existsSync(p)) || '';
}

function printToPdf(htmlPath, pdfPath) {
  const edge = findEdge();
  if (!edge) return { ok: false, err: '未找到 Microsoft Edge' };
  const url = 'file:///' + htmlPath.replace(/\\/g, '/').replace(/ /g, '%20').replace(/#/g, '%23');
  try {
    require('child_process').execFileSync(edge, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', '--print-to-pdf=' + pdfPath, url], { stdio: 'ignore', timeout: 45000 });
  } catch (e) { return { ok: false, err: e.message }; }
  return fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 0 ? { ok: true } : { ok: false, err: 'PDF 未生成' };
}

function loadRecords(dir) {
  if (!fs.existsSync(dir)) die('目录不存在：' + dir);
  return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.json')).map(f => {
    const full = path.join(dir, f);
    try { return { file: f, data: JSON.parse(fs.readFileSync(full, 'utf8')) }; }
    catch (e) { console.log('  [跳过] ' + f + '：' + e.message); return null; }
  }).filter(Boolean);
}

if (c === 'template') {
  if (!a.out) die('template 需要 --out');
  fs.writeFileSync(path.resolve(a.out), JSON.stringify(TEMPLATE, null, 2), 'utf8');
  console.log('模板已生成：' + a.out + '\n  填完后：node clinic.js export --in ' + path.basename(a.out) + ' --out 复诊一页纸.html');
} else if (c === 'export') {
  if (!a.in || !a.out) die('export 需要 --in 与 --out');
  if (!fs.existsSync(a.in)) die('文件不存在：' + a.in);
  let d; try { d = JSON.parse(fs.readFileSync(a.in, 'utf8')); } catch (e) { die('JSON 解析失败：' + e.message, 3); }
  const errs = validate(d); if (errs.length) { console.error('数据结构不对：\n  ' + errs.join('\n  ')); process.exit(3); }
  const html = render(d);
  const outHtml = path.resolve(a.out);
  fs.writeFileSync(outHtml, html, 'utf8');
  const filled = ['症状', '用药', '检查'].map(k => k + ' ' + d[k].filter(r => Object.values(r).some(v => String(v || '').trim())).length + ' 条').join(' · ');
  console.log('已生成：' + a.out + '  ' + html.length + ' B\n  ' + filled + (Array.isArray(d['想问医生的问题']) ? ' · 问题 ' + d['想问医生的问题'].filter(x => String(x).trim()).length + ' 条' : ''));
  if (a.pdf !== undefined) {
    const pdfOut = path.resolve(a.pdf && a.pdf !== 'true' ? a.pdf : a.out.replace(/\.[^.\\/]+$/, '') + '.pdf');
    const r = printToPdf(outHtml, pdfOut);
    console.log(r.ok ? '  PDF 已生成：' + pdfOut + '  ' + fs.statSync(pdfOut).size + ' B（直接打印或发给医生）'
      : '  PDF 生成失败：' + r.err + '（HTML 仍在，可用浏览器 Ctrl+P）');
  }
} else if (c === 'remind') {
  /* 一页纸导出后没有下文，下次复诊还得自己记。按「复诊日期」字段算剩余天数。 */
  const days = Number(a.days) || 14;
  const recs = a.in ? [{ file: path.basename(a.in), data: JSON.parse(fs.readFileSync(path.resolve(a.in), 'utf8')) }] : loadRecords(path.resolve(a.dir || '.'));
  if (!recs.length) die('没有找到记录（--in 单份 或 --dir 目录）');
  const now = new Date(); const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const rows = [];
  for (const r of recs) {
    const dstr = String(r.data['复诊日期'] || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dstr)) { console.log('  [跳过] ' + r.file + '：复诊日期为空或格式不对'); continue; }
    const left = Math.round((new Date(dstr + 'T00:00:00') - today) / 86400000);
    rows.push({ file: r.file, dstr, left, name: r.data['患者'] || '' });
  }
  rows.sort((x, y) => x.left - y.left);
  for (const x of rows) {
    const tag = x.left < 0 ? '已过期 ' + (-x.left) + ' 天' : x.left === 0 ? '就是今天' : '剩 ' + x.left + ' 天';
    if (x.left > days) continue;
    console.log(tag.padEnd(12) + x.dstr + '  ' + x.name + '  ' + x.file);
  }
  const inWindow = rows.filter(x => x.left <= days);
  console.log(inWindow.length ? '共 ' + inWindow.length + ' 份在提醒窗口（' + days + ' 天）内' : '未来 ' + days + ' 天没有复诊安排（全部 ' + rows.length + ' 份记录）');
} else if (c === 'compare') {
  /* 复诊是连续的：这次和上次比，症状/用药有没有变化，全靠人脑记很容易漏。
     只做并列对照，不下任何结论。 */
  const dir = path.resolve(a.dir || '.');
  const recs = loadRecords(dir);
  if (recs.length < 2) die('至少需要两份记录才能对比（当前 ' + recs.length + ' 份）', 3);
  const keyed = recs.map(r => ({ ...r, d: String(r.data['复诊日期'] || '') })).sort((x, y) => x.d.localeCompare(y.d));
  const names = d => (d['用药'] || []).map(m => String(m['名称'] || '').trim()).filter(Boolean);
  const parts = d => (d['症状'] || []).map(s => String(s['部位'] || '').trim()).filter(Boolean);
  console.log('对比 ' + keyed.length + ' 份记录（按复诊日期升序）');
  let prev = null;
  for (const r of keyed) {
    const d = r.data;
    console.log('\n■ ' + (r.d || '（无日期）') + '  ' + (d['患者'] || '') + '  [' + r.file + ']');
    console.log('  症状 ' + (d['症状'] || []).length + ' 条 / 用药 ' + names(d).length + ' 种 / 检查 ' + (d['检查'] || []).length + ' 项');
    console.log('  主诉：' + (d['主诉（一句话）'] || '（未填）'));
    if (prev) {
      const added = names(d).filter(n => !names(prev.data).includes(n));
      const dropped = names(prev.data).filter(n => !names(d).includes(n));
      const newPart = parts(d).filter(p => !parts(prev.data).includes(p));
      console.log('  相比上一份：新增用药 ' + (added.join('、') || '无') + ' / 停用 ' + (dropped.join('、') || '无') + ' / 新出现部位 ' + (newPart.join('、') || '无'));
    }
    prev = r;
  }
  console.log('\n以上只做条目并列，不含任何判断或建议。');
} else die('用法：node clinic.js template --out <json>  |  export --in <json> --out <html> [--pdf]  |  remind --dir <目录> [--days 14]  |  compare --dir <目录>');
