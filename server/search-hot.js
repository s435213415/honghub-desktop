/* 鸿汇影 · 搜索热词（1.7.153 借鉴 #16 搜索联想 + 热词）
   记录设备/网页在 /vod-page.json 里真实搜过的关键词，按次数排序；
   没人搜过时用片库里评分最高的片名兜底（如实来自片库，不编造全网热搜）。
   数据：server/data/search-hot.json */
'use strict';
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'search-hot.json');
let counts = null;
let saveTimer = null;

function load() {
  if (counts) return counts;
  counts = {};
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (o && o.counts && typeof o.counts === 'object') {
      for (const k of Object.keys(o.counts)) {
        const n = Number(o.counts[k]) || 0;
        if (k && n > 0) counts[k] = n;
      }
    }
  } catch (e) { /* 首次运行没有文件 */ }
  return counts;
}

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const top = {};
      Object.keys(load()).sort((a, b) => counts[b] - counts[a]).slice(0, 300).forEach((k) => { top[k] = counts[k]; });
      fs.writeFileSync(FILE, JSON.stringify({ updatedAt: new Date().toISOString(), counts: top }) + '\n', 'utf8');
    } catch (e) { /* 写失败不影响搜索 */ }
  }, 1500);
  if (saveTimer.unref) saveTimer.unref();
}

function norm(q) {
  let s = String(q == null ? '' : q).trim().replace(/\s+/g, ' ').slice(0, 24);
  if (!s) return '';
  /* 纯 1 个字母不记（输入过程噪音）；拼音首字母 2 位以上可以记，但不进热词榜（见 top） */
  if (s.length < 2) return '';
  return s;
}

function record(q) {
  const k = norm(q);
  if (!k) return;
  const c = load();
  c[k] = (c[k] || 0) + 1;
  saveSoon();
}

/* 真实搜索热词：只取含中文或 3 个字符以上、非纯拼音首字母的词 */
function top(n) {
  const c = load();
  const keys = Object.keys(c).filter((k) => /[\u4e00-\u9fa5]/.test(k) || k.length >= 3);
  keys.sort((a, b) => (c[b] - c[a]) || (b.length - a.length));
  return keys.slice(0, Math.max(0, Number(n) || 8)).map((kw) => ({ kw, count: c[kw] }));
}

/* 兜底热词：片库里评分最高 / 最新入库的片名（只要中文片名） */
function fallback(n, library) {
  n = Math.max(0, Number(n) || 8);
  let items = [];
  try { items = library && typeof library.readAll === 'function' ? library.readAll() : []; } catch (e) { items = []; }
  const seen = new Set();
  const arr = [];
  for (const x of items) {
    if (!x || x.enabled === false) continue;
    const t = String(x.title || '').trim();
    if (!t || t.length > 18 || !/[\u4e00-\u9fa5]/.test(t)) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    arr.push(x);
  }
  arr.sort((a, b) => ((b.rating || 0) - (a.rating || 0)) || ((b.addedAt || 0) - (a.addedAt || 0)));
  return arr.slice(0, n).map((x) => ({ kw: x.title.trim(), count: 0 }));
}

function hot(n, library) {
  n = Math.max(1, Math.min(20, Number(n) || 8));
  const out = [];
  const seen = new Set();
  for (const it of top(n)) {
    const k = it.kw.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k); out.push({ kw: it.kw, count: it.count });
  }
  if (out.length < n) {
    for (const it of fallback(n, library)) {
      const k = it.kw.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k); out.push(it);
      if (out.length >= n) break;
    }
  }
  return out.slice(0, n);
}

module.exports = { record, top, fallback, hot, FILE };