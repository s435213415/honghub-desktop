'use strict';
/* 1.7.165 缺口报告：把「搜了但片库没有」的词记下来。
   采集不再靠拍脑袋找源，直接按客户真搜不到的片名去定向补 —— 这是最省力的扩库指南。
   只追加写 JSONL，按天聚合读出，文件超过 2MB 自动裁到最近 2000 行。 */
const fs = require('fs');
const path = require('path');

const FP = path.join(__dirname, 'data', 'search-miss.jsonl');
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 2000;

function record(q, extra) {
  const kw = String(q || '').trim().slice(0, 60);
  if (!kw) return;
  const row = { t: new Date().toISOString(), q: kw };
  if (extra && extra.cat) row.cat = String(extra.cat).slice(0, 20);
  try {
    fs.appendFileSync(FP, JSON.stringify(row) + '\n');
    const st = fs.statSync(FP);
    if (st.size > MAX_BYTES) {
      const lines = fs.readFileSync(FP, 'utf8').split('\n').filter(Boolean).slice(-MAX_LINES);
      fs.writeFileSync(FP, lines.join('\n') + '\n');
    }
  } catch (e) { /* 记录失败不影响搜索 */ }
}

function readRows(days) {
  const n = Math.max(1, Math.min(90, Number(days) || 7));
  const since = Date.now() - n * 86400000;
  let rows = [];
  try {
    const txt = fs.readFileSync(FP, 'utf8');
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch (e) { continue; }
      const t = Date.parse(r && r.t) || 0;
      if (t >= since && r.q) rows.push(r);
    }
  } catch (e) { rows = []; }
  return rows;
}

function gaps(days, top) {
  const rows = readRows(days);
  const map = new Map();
  for (const r of rows) {
    const k = String(r.q).toLowerCase();
    const cur = map.get(k) || { q: r.q, n: 0, lastAt: '' };
    cur.n++;
    if (String(r.t) > cur.lastAt) cur.lastAt = String(r.t);
    map.set(k, cur);
  }
  const list = Array.from(map.values()).sort((a, b) => b.n - a.n).slice(0, Math.max(1, Math.min(200, Number(top) || 40)));
  return { ok: true, days: Number(days) || 7, totalRows: rows.length, unique: map.size, gaps: list };
}

module.exports = { record, gaps, FILE: FP };