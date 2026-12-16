'use strict';
/* 配对码（借鉴 Jellyfin Quick Connect）：设备端免手填口令接入中枢
   --------------------------------------------------------------
   流程：
     1. 设备端（未配对的 App）POST /api/pair/request → 拿到 6 位配对码（3 分钟有效）
     2. 用户在电脑打开 设备面板（/admin/devices）→「配对码」区看到这枚码与设备信息 → 点「允许接入」
     3. 设备端每 2 秒 GET /api/pair/status?code= → 变成 approved 时一次性取回访问口令（ACCESS_TOKEN）
   安全口径：
     · 码 6 位数字、3 分钟过期、单次有效（取走口令即销毁）；
     · /api/pair/request 与 /api/pair/status 必须免口令（设备还没有口令）；
       但公网 Funnel 入口不放行（server.js 的 _funnel 闸仍在），只有局域网可用；
     · 允许接入只能在中枢本机/带口令的开发面板里点。
   状态文件：server/data/pair-codes.json（重启不丢未过期的码）。 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'pair-codes.json');
const TTL_MS = 3 * 60 * 1000;
const MAX_PENDING = 20;

let map = {};   // code → { code, at, expiresAt, name, ip, approved, approvedAt }
let saveTimer = null;

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (j && typeof j === 'object') map = j;
  } catch (e) { map = {}; }
}
function saveNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(map, null, 2)); } catch (e) {}
}
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(map, null, 2)); } catch (e) {} }, 1500);
  try { saveTimer.unref && saveTimer.unref(); } catch (e) {}
  saveTimer.unref && saveTimer.unref();
}
function sweep(now) {
  now = now || Date.now();
  let changed = false;
  for (const c of Object.keys(map)) {
    const v = map[c];
    if (!v || Number(v.expiresAt || 0) <= now) { delete map[c]; changed = true; }
  }
  if (changed) saveSoon();
}

function genCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(Math.floor(100000 + Math.random() * 900000));
    if (!map[c]) return c;
  }
  return String(Date.now()).slice(-6);
}

function create(opt) {
  opt = opt || {};
  sweep();
  const pending = Object.keys(map).filter((c) => map[c] && !map[c].approved).length;
  if (pending >= MAX_PENDING) return { ok: false, error: '待确认的配对码太多，请先在设备面板处理或稍后再试' };
  const code = genCode();
  const now = Date.now();
  map[code] = {
    code: code, at: now, expiresAt: now + TTL_MS,
    name: String(opt.name || '鸿汇影设备').slice(0, 40),
    ip: String(opt.ip || '').slice(0, 40),
    approved: false, approvedAt: 0
  };
  saveNow();
  return { ok: true, code: code, expiresIn: Math.round(TTL_MS / 1000) };
}

function status(code, accessToken) {
  sweep();
  const c = String(code || '').trim();
  const v = map[c];
  if (!v) return { ok: true, status: 'expired' };
  if (v.approved) {
    delete map[c];            // 一次性：口令取走即销毁
    saveNow();
    return { ok: true, status: 'approved', token: accessToken || '' };
  }
  return { ok: true, status: 'pending', expiresIn: Math.max(0, Math.round((Number(v.expiresAt) - Date.now()) / 1000)) };
}

function approve(code, accessToken) {
  sweep();
  const c = String(code || '').trim();
  const v = map[c];
  if (!v) return { ok: false, error: '配对码不存在或已过期（3 分钟有效）' };
  v.approved = true;
  v.approvedAt = Date.now();
  if (!accessToken) return { ok: false, error: '中枢未设置访问口令，无需配对，直接点验证并继续即可' };
  saveNow();
  return { ok: true, code: c, name: v.name || '' };
}

function list() {
  sweep();
  const now = Date.now();
  return Object.keys(map).map((c) => map[c])
    .filter((v) => v && !v.approved && Number(v.expiresAt) > now)
    .sort((a, b) => b.at - a.at)
    .map((v) => ({ code: v.code, name: v.name || '', ip: v.ip || '', at: v.at, expiresIn: Math.max(0, Math.round((v.expiresAt - now) / 1000)) }));
}

load();
try { const t = setInterval(() => sweep(), 20000); t.unref && t.unref(); } catch (e) {}

module.exports = { create, status, approve, list, _TTL_MS: TTL_MS };