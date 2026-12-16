/**
 * 鸿汇影 · 开发端一键自检（改完就跑，不用出包）
 * ------------------------------------------------------------
 * 用法：
 *   node scripts/selfcheck.js              # 全跑，约 8-15 秒
 *   node scripts/selfcheck.js --no-net     # 跳过公网那两项（断网时用）
 *   node scripts/selfcheck.js --quiet      # 只打印失败项
 *
 * 它查的是「逻辑对不对」，不是「客户机上行不行」：
 *   1. 语法      server/*.js、client-auto-update.js、app/*.js、scripts/*.js 能否被解析
 *   2. 本机接口  /health /api/discover /remote-manifest*.json /vod-config.json
 *   3. 公网隔离  /api/discover 在公网必须 404；/remote-manifest.json 必须 200
 *   4. 通道硬闸  stable←dev 拒、dev←stable 拒、stable←stable 放行
 *   5. 局域网    discover-probe 能否找到本机中枢
 *   6. 交付干净  交付\当前版本 里不许有签名私钥 / 口令清单
 *
 * 退出码：0 全绿 / 1 有失败项 / 2 中枢没起（多半是没开开发端）
 * 日志同时写 logs/selfcheck-<年月日-时分>.txt
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;
const HUB = process.env.KH_HUB || 'http://127.0.0.1:8787';
const PUBLIC = process.env.KH_PUBLIC || 'https://desktop-cc04793.tailfd4f80.ts.net';
const NO_NET = process.argv.includes('--no-net');
const QUIET = process.argv.includes('--quiet');

const rows = [];
function add(level, name, detail) {
  rows.push({ level, name, detail: String(detail || '') });
  if (!QUIET || level === 'FAIL' || level === 'WARN') {
    const mark = level === 'PASS' ? '✓' : level === 'WARN' ? '!' : '✗';
    console.log('[' + mark + '] ' + name + (detail ? '  — ' + detail : ''));
  }
}
const pass = (n, d) => add('PASS', n, d);
const fail = (n, d) => add('FAIL', n, d);
const warn = (n, d) => add('WARN', n, d);

async function getJson(url, timeout) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout || 6000), redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
  return { status: r.status, text, json };
}

/* ---------------- 1. 语法 ---------------- */
function checkSyntax() {
  const targets = [];
  const push = (dir, filter) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    ents.forEach((e) => {
      if (e.isFile() && e.name.endsWith('.js') && (!filter || filter(e.name))) targets.push(path.join(dir, e.name));
    });
  };
  push(path.join(ROOT, 'server'));
  push(path.join(ROOT, 'app'), (n) => n.startsWith('kh-'));
  push(path.join(ROOT, 'scripts'), (n) => !n.startsWith('_'));   // 下划线开头的是临时诊断脚本，不算
  targets.push(path.join(ROOT, 'client-auto-update.js'));

  const bad = [];
  targets.forEach((f) => {
    try { execFileSync(NODE, ['--check', f], { stdio: 'pipe' }); }
    catch (e) { bad.push(path.relative(ROOT, f) + '：' + String(e.stderr || e.message).split('\n')[0].slice(0, 120)); }
  });
  if (bad.length) fail('语法检查（' + targets.length + ' 个文件）', bad.slice(0, 3).join(' ｜ ') + (bad.length > 3 ? ' 等 ' + bad.length + ' 个' : ''));
  else pass('语法检查', targets.length + ' 个 JS 文件全部可解析');
}

/* ---------------- 2. 本机接口 ---------------- */
async function checkLocal() {
  let health = null;
  try { health = await getJson(HUB + '/health'); }
  catch (e) { fail('中枢在线（' + HUB + '/health）', '连不上：' + e.message + '（开发端是不是没开？）'); return false; }
  if (health.status !== 200 || !health.json || health.json.ok !== true) {
    fail('中枢在线', 'HTTP ' + health.status);
    return false;
  }
  pass('中枢在线', 'buildId ' + (health.json.buildId || '?') + (health.json.devMode ? ' · devMode' : ''));

  try {
    const d = await getJson(HUB + '/api/discover');
    const urls = (d.json && d.json.urls) || [];
    if (d.status === 200 && urls.length) pass('局域网发现接口 /api/discover', urls.length + ' 个地址 · UDP ' + (d.json.udpPort || '?'));
    else fail('局域网发现接口 /api/discover', 'HTTP ' + d.status + ' urls=' + urls.length);
  } catch (e) { fail('局域网发现接口 /api/discover', e.message); }

  try {
    const m = await getJson(HUB + '/remote-manifest.json');
    const ch = m.json && m.json.channel;
    if (m.status === 200 && ch === 'stable') pass('客户清单 /remote-manifest.json', 'channel=stable · v' + (m.json.versionName || '?'));
    else fail('客户清单 /remote-manifest.json', 'HTTP ' + m.status + ' channel=' + ch);
  } catch (e) { fail('客户清单 /remote-manifest.json', e.message); }

  try {
    const d = await getJson(HUB + '/remote-manifest-dev.json');
    const ch = d.json && d.json.channel;
    if (d.status === 200 && ch === 'dev') pass('开发清单 /remote-manifest-dev.json', 'channel=dev · v' + (d.json.versionName || '?'));
    else if (d.status === 404 && ch === 'dev') pass('开发清单 /remote-manifest-dev.json', '404 且标 dev（没出过 dev 包，符合预期）');
    else fail('开发清单 /remote-manifest-dev.json', 'HTTP ' + d.status + ' channel=' + ch);
  } catch (e) { fail('开发清单 /remote-manifest-dev.json', e.message); }

  try {
    const v = await getJson(HUB + '/vod-config.json');
    const n = (v.json && (v.json.count || v.json.total)) || 0;
    if (v.status === 200 && n > 0) pass('片库 /vod-config.json', n + ' 条');
    else fail('片库 /vod-config.json', 'HTTP ' + v.status + ' count=' + n);
  } catch (e) { fail('片库 /vod-config.json', e.message); }
  return true;
}

/* ---------------- 3. 公网隔离 ---------------- */
async function checkPublic() {
  if (NO_NET) { warn('公网检查', '已用 --no-net 跳过'); return; }
  try {
    const d = await getJson(PUBLIC + '/api/discover', 12000);
    if (d.status === 404) pass('公网必须屏蔽 /api/discover', '404');
    else fail('公网必须屏蔽 /api/discover', 'HTTP ' + d.status + '（应为 404，公网不该广播地址）');
  } catch (e) { warn('公网 /api/discover', '请求失败（隧道没开？）：' + e.message); }

  try {
    const m = await getJson(PUBLIC + '/remote-manifest.json', 12000);
    const ch = m.json && m.json.channel;
    if (m.status === 200 && ch === 'stable') pass('公网客户清单', 'channel=stable · v' + (m.json.versionName || '?'));
    else fail('公网客户清单', 'HTTP ' + m.status + ' channel=' + ch);
  } catch (e) { warn('公网客户清单', '请求失败：' + e.message); }
}

/* ---------------- 4. 通道硬闸 ---------------- */
function checkChannelGate() {
  let m = null;
  try { m = require(path.join(ROOT, 'client-auto-update.js')); }
  catch (e) { fail('通道硬闸', 'client-auto-update.js 加载失败：' + e.message); return; }

  const man = (ch, ver) => ({ schema: 1, channel: ch, versionName: ver, baseUrl: PUBLIC, desktopUrl: PUBLIC + '/x.exe', desktopSha256: 'a'.repeat(64) });
  const st = (ch) => ({ current: '1.7.150', channel: ch, form: 'setup', mode: 'download' });

  const a = m.plan(man('dev', '9.9.9'), st('stable'));
  const b = m.plan(man('stable', '9.9.9'), st('dev'));
  const c = m.plan(man('stable', '1.7.150'), st('stable'));

  const okA = a.action === 'idle' && /通道不匹配/.test(a.reason || '');
  const okB = b.action === 'idle' && /通道不匹配/.test(b.reason || '');
  const okC = c.action !== 'idle';

  if (okA && okB && okC) pass('通道硬闸三条', 'stable←dev 拒 / dev←stable 拒 / stable←stable 放行');
  else fail('通道硬闸三条', 'stable←dev=' + a.action + ' dev←stable=' + b.action + ' stable←stable=' + c.action);
}

/* ---------------- 5. 局域网发现 ---------------- */
function checkDiscover(cb) {
  const probe = path.join(ROOT, 'scripts', 'discover-probe.js');
  execFile(NODE, [probe, '--wait', '2200'], { timeout: 15000, cwd: ROOT }, (err, stdout) => {
    const out = String(stdout || '');
    const mm = out.match(/共找到\s*(\d+)\s*个中枢/);
    if (mm && Number(mm[1]) > 0) pass('局域网发现（UDP 18787）', '找到 ' + mm[1] + ' 个中枢');
    else if (/没找到任何中枢/.test(out)) fail('局域网发现（UDP 18787）', '没找到（查防火墙 UDP 18787 入站）');
    else fail('局域网发现（UDP 18787）', (err && err.message) || out.trim().slice(0, 120));
    cb();
  });
}

/* ---------------- 6. 交付目录干净 ---------------- */
function checkDelivery() {
  const dir = 'C:\\Users\\admin\\Desktop\\鸿汇影项目\\交付\\当前版本';
  if (!fs.existsSync(dir)) { warn('交付目录', '没找到 ' + dir + '（还没出过包？）'); return; }
  const hits = [];
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    ents.forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/密钥|口令|\.pem$|\.pfx$|\.p12$/i.test(e.name)) hits.push(path.relative(dir, p));
    });
  };
  walk(dir);
  if (hits.length) fail('交付目录无密钥/口令', hits.slice(0, 3).join('、') + (hits.length > 3 ? ' 等 ' + hits.length + ' 个' : ''));
  else pass('交付目录无密钥/口令', '干净');
}

/* ---------------- 跑 ---------------- */
(async function main() {
  console.log('');
  console.log('鸿汇影 · 开发端自检   ' + new Date().toLocaleString('zh-CN'));
  console.log('工程 ' + ROOT);
  console.log('中枢 ' + HUB);
  console.log('------------------------------------------------------------');

  checkSyntax();
  const hubUp = await checkLocal();
  await checkPublic();
  checkChannelGate();
  await new Promise((r) => checkDiscover(r));
  checkDelivery();

  const nP = rows.filter((r) => r.level === 'PASS').length;
  const nW = rows.filter((r) => r.level === 'WARN').length;
  const nF = rows.filter((r) => r.level === 'FAIL').length;
  console.log('------------------------------------------------------------');
  console.log('合计 ' + rows.length + ' 项：✓ ' + nP + '   ! ' + nW + '   ✗ ' + nF + '   ' + (nF ? '【有红项，先修再出包】' : '【全绿，可以出包】'));

  const logDir = path.join(ROOT, 'logs');
  try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) {}
  const d = new Date();
  const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  const logFile = path.join(logDir, 'selfcheck-' + stamp + '.txt');
  const lines = rows.map((r) => '[' + (r.level === 'PASS' ? 'OK' : r.level) + '] ' + r.name + (r.detail ? '  — ' + r.detail : ''));
  lines.unshift('鸿汇影 · 开发端自检  ' + d.toLocaleString('zh-CN'), '中枢 ' + HUB, '');
  lines.push('', '合计：pass ' + nP + ' / warn ' + nW + ' / fail ' + nF);
  try { fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8'); console.log('日志：' + logFile); } catch (e) {}
  console.log('');

  process.exitCode = nF ? 1 : (hubUp ? 0 : 2);
})();