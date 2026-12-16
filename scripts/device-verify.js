#!/usr/bin/env node
'use strict';
/* 设备验证记录（发版门禁的唯一写入方）
   流水线 oneclick-release.js 的 deviceVerifyState() 只认 dist/.device-verified.json：
   ok=true、version=本版、24 小时内，缺一条就跳过 7/8 与 7.1/8。

   两种通道：
     1) hdc 真机（默认）：本机装有 hdc、设备在线时走真机冒烟。当前设备（KaihongOS 笔记本）
        没开 hdc 调试口，hdc list targets 为 [Empty]，走不通。
     2) 设备浏览器实测（--browser）：用户在设备浏览器里打开中枢网页
        http://<本机局域网IP>:8787/?token=... 实际播放 + 选集，确认正常后由操作者记录。
        本脚本会先核对客观证据：server/data/ua-seen.jsonl 最近 24 小时内必须有
        非回环 IP（设备）访问记录，否则拒绝写入——防止拍脑袋放行。

   用法：
     node scripts/device-verify.js --browser --confirm "设备浏览器播放正常、选集170集全显示"
     node scripts/device-verify.js --status      # 只看记录状态，不写
   本脚本不删任何东西；记录文件只覆盖 dist/.device-verified.json。
*/
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const REC = path.join(DIST, '.device-verified.json');
const UA_SEEN = path.join(ROOT, 'server', 'data', 'ua-seen.jsonl');
const ARGS = process.argv.slice(2);
const BROWSER = ARGS.includes('--browser');
const STATUS = ARGS.includes('--status');

function argVal(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 && ARGS[i + 1] && !ARGS[i + 1].startsWith('--') ? ARGS[i + 1] : '';
}
function versionInfo() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return { version: String(pkg.version || ''), versionCode: Number(pkg.versionCode || 0) || undefined };
}
function latestDeviceHits() {
  /* 最近 24 小时内、来自非回环 IP 的访问记录（设备真的连上过中枢的客观证据） */
  const cut = Date.now() - 24 * 3600 * 1000;
  let lines = [];
  try { lines = fs.readFileSync(UA_SEEN, 'utf8').split(/\r?\n/).filter(Boolean).slice(-400); } catch (e) { return []; }
  const out = [];
  for (const ln of lines) {
    let o = null;
    try { o = JSON.parse(ln); } catch (e) { continue; }
    if (!o || !o.at || !o.ip) continue;
    if (/^(127\.|::1$|localhost)/.test(String(o.ip))) continue;
    if (Date.parse(o.at) < cut) continue;
    out.push({ at: o.at, ip: o.ip, path: o.path || '', ua: String(o.ua || '').slice(0, 120) });
  }
  return out;
}

function main() {
  const { version, versionCode } = versionInfo();
  const cur = fs.existsSync(REC) ? (() => { try { return JSON.parse(fs.readFileSync(REC, 'utf8')); } catch (e) { return null; } })() : null;
  if (STATUS) {
    console.log('当前版本：v' + version + (versionCode ? ' #' + versionCode : ''));
    console.log('已有记录：' + (cur ? JSON.stringify(cur) : '无（dist/.device-verified.json 不存在）'));
    return 0;
  }
  if (!version) { console.error('读不到 package.json version，拒绝写记录'); return 2; }
  if (!BROWSER) {
    console.log(versionInfo() ? '' : '');
    console.log('[设备验证] 当前只实现了「设备浏览器实测」通道（--browser）。');
    console.log('[设备验证] hdc 真机通道：本机 hdc 列表为空（设备没有可用的调试口），需要时再补。');
    console.log('[设备验证] 用法：node scripts\\device-verify.js --browser --confirm "设备实测结论"');
    return 1;
  }
  const confirm = argVal('--confirm');
  if (!confirm || confirm.length < 4) {
    console.error('[设备验证] 缺少 --confirm "实测结论"（写清在设备上验证了什么），拒绝写记录');
    return 2;
  }
  const hits = latestDeviceHits();
  if (!hits.length) {
    console.error('[设备验证] 拒绝写入：server/data/ua-seen.jsonl 最近 24 小时内没有非回环设备访问记录，设备根本没连过中枢');
    return 3;
  }
  const last = hits[hits.length - 1];
  const rec = {
    ok: true,
    version: version,
    ...(versionCode ? { versionCode } : {}),
    at: new Date().toISOString(),
    mode: 'browser',
    confirm,
    evidence: { ip: last.ip, at: last.at, path: last.path, ua: last.ua, hits24h: hits.length }
  };
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(REC, JSON.stringify(rec, null, 2) + '\n', 'utf8');
  console.log('[设备验证] 已记录：v' + version + ' · ' + rec.mode + ' · ' + rec.at);
  console.log('[设备验证] 实测结论：' + confirm);
  console.log('[设备验证] 客观证据：' + last.ip + ' 于 ' + last.at + ' 访问 ' + (last.path || '/') + '（24h 内 ' + hits.length + ' 条）');
  console.log('[设备验证] 写入：' + REC);
  return 0;
}

process.exitCode = main();