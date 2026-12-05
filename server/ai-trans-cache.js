/**
 * 鸿汇影 · 字幕翻译结果缓存（#114 扩展）
 * --------------------------------------------------------------
 *  - 目的：整条字幕重复台词很多（"谢谢""好"），翻一次就够，别重复烧 Token。
 *  - 键：sha1(目标语言 + \u0001 + 原文)，只存译文本身，不存上下文、不存令牌。
 *  - 落盘：server/data/ai-trans-cache.json；有上限、按最后命中时间淘汰，写盘去抖。
 *  - 只服务开发端（由 server.js 的 DEV_MODE 门控在路由层拦截），不随成品包下发。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = path.join(__dirname, 'data');
const FP = path.join(DATA, 'ai-trans-cache.json');
const MAX = Math.max(200, Number(process.env.KH_TRANS_CACHE_MAX || 8000));

let map = null;          /* { key: { t: 译文, at: 毫秒 } } */
let hits = 0, misses = 0;
let dirty = false, timer = null;

function key(text, lang) {
  return crypto.createHash('sha1').update(String(lang || '') + '\u0001' + String(text || '')).digest('hex').slice(0, 32);
}

function load() {
  if (map) return map;
  map = {};
  try {
    const raw = JSON.parse(fs.readFileSync(FP, 'utf8'));
    if (raw && typeof raw === 'object' && raw.map && typeof raw.map === 'object') map = raw.map;
  } catch (e) { map = {}; }
  return map;
}

function prune() {
  const ks = Object.keys(map);
  if (ks.length <= MAX) return;
  ks.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
  const drop = ks.length - MAX;
  for (let i = 0; i < drop; i++) delete map[ks[i]];
}

function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(FP, JSON.stringify({ schema: 1, map, updatedAt: new Date().toISOString() }));
  } catch (e) { /* 缓存写失败不影响主流程 */ }
}

function schedule() {
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => { timer = null; flush(); }, 1500);
  if (timer.unref) timer.unref();
}

/** 批量查缓存：返回 { hit: { i: 译文 }, miss: [{ i, t }] } */
function lookupBatch(items, lang) {
  const m = load();
  const hit = {}, miss = [];
  (items || []).forEach((it) => {
    const k = key(it.t, lang);
    const row = m[k];
    if (row && row.t) { hit[it.i] = row.t; hits++; } else { miss.push(it); misses++; }
  });
  return { hit, miss };
}

/** 批量写缓存：pairs = [{ text, out }] */
function rememberBatch(pairs, lang) {
  const m = load();
  const now = Date.now();
  (pairs || []).forEach((p) => {
    if (!p || !p.text || !p.out) return;
    m[key(p.text, lang)] = { t: String(p.out), at: now };
  });
  prune();
  schedule();
}

function stats() {
  const m = load();
  return { entries: Object.keys(m).length, hits, misses, max: MAX, file: FP };
}

module.exports = { key, lookupBatch, rememberBatch, stats, flush };
