#!/usr/bin/env node
'use strict';
/* 24 小时稳定性观察：每 5 分钟采样一次本机中枢 /health、/api/devices、/api/vod?limit=1。
   输出 dist/stability-24h.jsonl（追加），异常也落一条，不因单次失败退出。
   用法：node scripts/stability-24h.js [总时长分钟=1440] [间隔秒=300] */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'stability-24h.jsonl');
const BASE = process.env.KH_STABILITY_BASE || 'http://127.0.0.1:8787';
const TOTAL_MIN = Number(process.argv[2]) || 1440;
const EVERY_SEC = Number(process.argv[3]) || 300;
const endAt = Date.now() + TOTAL_MIN * 60000;

async function getJson(p) {
  const r = await fetch(BASE + p, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function sample() {
  const at = new Date().toISOString();
  const rec = { at };
  try {
    const h = await getJson('/health');
    rec.ok = h.ok === true;
    rec.buildId = h.buildId || '';
    rec.version = h.release && h.release.versionName || '';
    rec.manifest = h.manifest || 0;
    rec.diag = h.diagnostics || null;
    rec.auto = h.auto ? { enabled: h.auto.enabled, lastRunOk: h.auto.lastRunOk, lastRunAt: h.auto.lastRunAt } : null;
  } catch (e) { rec.ok = false; rec.healthError = String(e.message || e); }
  try { const d = await getJson('/api/devices'); rec.deviceCount = d.deviceCount; rec.activeDevices = d.activeDevices; } catch (e) { rec.devicesError = String(e.message || e); }
  try { const v = await getJson('/api/vod?limit=1'); rec.vodCount = v.total || v.count || 0; } catch (e) { rec.vodError = String(e.message || e); }
  try { fs.appendFileSync(OUT, JSON.stringify(rec) + '\n'); } catch (e) { /* 磁盘满等由下次继续 */ }
  return rec;
}

(async function main() {
  console.log('[stability-24h] 开始：' + new Date().toISOString() + ' · 至 ' + new Date(endAt).toISOString() + ' · 每 ' + EVERY_SEC + 's → ' + OUT);
  let n = 0, bad = 0;
  do {
    const r = await sample();
    n++; if (!r.ok) bad++;
    console.log('[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ok=' + r.ok + ' vod=' + (r.vodCount || '-') + ' dev=' + (r.deviceCount || '-') + (r.diag ? ' disk=' + r.diag.diskFreeMB + 'MB mem=' + r.diag.memUsedPct + '% alerts=' + r.diag.alerts : ''));
    if (Date.now() + EVERY_SEC * 1000 > endAt) break;
    await new Promise((res) => setTimeout(res, EVERY_SEC * 1000));
  } while (Date.now() < endAt);
  console.log('[stability-24h] 结束：样本 ' + n + ' · 异常 ' + bad);
})();