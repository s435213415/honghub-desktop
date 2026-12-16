'use strict';
/* 1.7.154 开发端一键体检
   输出每个检查项：版本一致性 / 中枢端口 / hdc 调试桥 / 安装包完整性 / 签名材料 / 缓存体积 / 磁盘剩余空间 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SERVER_DIR = __dirname;
const ROOT = path.join(SERVER_DIR, '..');
const DATA_DIR = path.join(SERVER_DIR, 'data');

function readJson(fp) { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return null; } }
function exists(fp) { try { return fs.existsSync(fp); } catch (e) { return false; } }
function sizeOf(fp) {
  let total = 0, count = 0;
  const walk = (p, depth) => {
    if (depth > 4) return;
    let st; try { st = fs.statSync(p); } catch (e) { return; }
    if (st.isFile()) { total += st.size; count++; return; }
    if (st.isDirectory()) {
      let list; try { list = fs.readdirSync(p); } catch (e) { return; }
      for (const n of list) walk(path.join(p, n), depth + 1);
    }
  };
  if (exists(fp)) walk(fp, 0);
  return { bytes: total, files: count };
}
function mb(n) { return (n / 1024 / 1024).toFixed(1); }
function sha256(fp) {
  return new Promise((resolve) => {
    try {
      const h = crypto.createHash('sha256');
      fs.createReadStream(fp).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', () => resolve(''));
    } catch (e) { resolve(''); }
  });
}
function httpGet(url, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.get(url, { timeout: timeoutMs || 2500 }, (res) => {
        let b = ''; res.setEncoding('utf8');
        res.on('data', (d) => { b += d; if (b.length > 20000) req.destroy(); });
        res.on('end', () => fin({ status: res.statusCode, body: b }));
      });
      req.on('timeout', () => { try { req.destroy(); } catch (e) {} fin({ status: 0, body: '' }); });
      req.on('error', () => fin({ status: 0, body: '' }));
    } catch (e) { fin({ status: 0, body: '' }); }
  });
}

async function run() {
  const at = Date.now();
  const checks = [];
  const add = (id, name, ok, detail, warn) => { checks.push({ id, name, ok: !!ok, warn: !!warn && !!ok, detail: String(detail || '') }); };

  /* 1. 版本一致性 */
  try {
    const pkg = readJson(path.join(ROOT, 'package.json')) || {};
    const rel = readJson(path.join(ROOT, 'dist', 'release.json')) || {};
    const fv = readJson(path.join(SERVER_DIR, 'feature-version.json')) || {};
    const parts = ['中枢 ' + (pkg.version || '?'), '发行包 ' + (rel.versionName || '?') + '（#' + (rel.versionCode || '?') + '）', '功能清单 ' + (fv.count === undefined ? '?' : fv.count + ' 项')];
    const allSame = pkg.version && rel.versionName && pkg.version === rel.versionName;
    add('version', '版本一致性', !!allSame, parts.join(' · ') + (allSame ? '' : '　⚠ 版本号不一致，需要重新出包'));
  } catch (e) { add('version', '版本一致性', false, String(e && e.message || e)); }

  /* 2. 中枢端口/自身健康 */
  try {
    const port = Number(process.env.PORT || 8787);
    const r = await httpGet('http://127.0.0.1:' + port + '/health', 2500);
    let ok = false, info = '';
    try { const j = JSON.parse(r.body || '{}'); ok = r.status === 200 && j.ok === true; info = j.app ? (j.app + ' ' + (j.version || '')) : ''; } catch (e) {}
    add('port', '中枢端口 ' + port, ok, ok ? '本机健康检查正常' + (info ? '（' + info + '）' : '') : '访问 http://127.0.0.1:' + port + '/health 失败（中枢可能没启动）');
  } catch (e) { add('port', '中枢端口', false, String(e && e.message || e)); }

  /* 3. hdc 调试桥 */
  try {
    const hp = require('./hap-push.js');
    const hdc = hp._findHdc ? hp._findHdc() : '';
    let ver = '', ok = false, detail = '';
    if (!hdc) detail = '没找到 hdc（开鸿 SDK 命令行工具），设备推送不可用';
    else {
      const r = spawnSync(hdc, ['-v'], { timeout: 5000, windowsHide: true, encoding: 'buffer' });
      ver = String(r.stdout || '').replace(/\0/g, '').trim().split(/\r?\n/)[0] || '';
      ok = r.status === 0;
      if (ok) { const inf = hp.info(); detail = (ver || 'hdc 可用') + ' · 已记录设备 ' + ((inf.devices || []).length) + ' 台'; }
      else detail = 'hdc 存在但运行失败：' + hdc;
    }
    add('hdc', 'hdc 调试桥', ok, detail);
  } catch (e) { add('hdc', 'hdc 调试桥', false, String(e && e.message || e)); }

  /* 4. 安装包完整性（正式 + 调试 + sha256） */
  try {
    const rel = readJson(path.join(ROOT, 'dist', 'release.json')) || {};
    const list = [
      { label: '正式版 HAP', fp: path.join(ROOT, 'dist', 'HongHubMovie.hap') },
      { label: '调试版 HAP', fp: path.join(ROOT, 'dist', 'HongHubMovie-dev.hap') },
      { label: '桌面安装包', fp: path.join(ROOT, 'dist', '鸿汇影桌面版 Setup ' + (rel.versionName || '') + '.exe') }
    ];
    const bad = [], good = [];
    for (const it of list) {
      if (!exists(it.fp)) { bad.push(it.label + '缺失'); continue; }
      const sz = fs.statSync(it.fp).size;
      if (sz < 50000) { bad.push(it.label + '体积异常'); continue; }
      good.push(it.label + ' ' + mb(sz) + 'MB');
    }
    /* 有官方 sha256 则校验正式 HAP */
    let shaMsg = '';
    const hap = list[0].fp;
    const expect = rel.artifacts && rel.artifacts.hap && rel.artifacts.hap.sha256;
    if (exists(hap) && expect) {
      const got = await sha256(hap);
      if (got && got !== expect) { bad.push('正式 HAP 校验和不一致'); shaMsg = '（校验失败）'; }
      else if (got) shaMsg = '（sha256 校验通过）';
    }
    add('packages', '安装包完整性', bad.length === 0, bad.length ? bad.join('；') : good.join(' · ') + shaMsg);
  } catch (e) { add('packages', '安装包完整性', false, String(e && e.message || e)); }

  /* 5. 签名材料 */
  try {
    const need = [
      path.join(ROOT, 'harmony', 'signing', 'keys', 'sign-keys', 'app-key.p12'),
      path.join(ROOT, 'harmony', 'signing', 'keys-official', 'profile-release.p7b'),
      path.join(ROOT, 'harmony', 'signing', 'keys-kaihong', 'profile-release.p7b')
    ];
    const miss = need.filter((p) => !exists(p)).map((p) => path.basename(p));
    const hasCerts = exists(path.join(ROOT, 'certs'));
    add('signing', '签名材料', miss.length === 0, miss.length ? '缺少：' + miss.join('、') : '密钥库 / 正式与开鸿 profile / 证书目录齐全' + (hasCerts ? '' : '（certs 目录不存在）'), !hasCerts);
  } catch (e) { add('signing', '签名材料', false, String(e && e.message || e)); }

  /* 6. 缓存 / 日志 / 排障文件体积 */
  try {
    const dirs = [
      { name: '中枢日志', fp: path.join(ROOT, 'logs') },
      { name: '排障截图', fp: path.join(DATA_DIR, 'device-diag') },
      { name: '诊断包', fp: path.join(DATA_DIR, 'diag-packs') },
      { name: '数据缓存', fp: path.join(DATA_DIR, 'cache') }
    ];
    const parts = []; let total = 0;
    for (const d of dirs) { const s = sizeOf(d.fp); total += s.bytes; parts.push(d.name + ' ' + mb(s.bytes) + 'MB'); }
    let jan = null; try { jan = require('./log-janitor.js').last(); } catch (e) {}
    const janTxt = jan ? (' · 上次自动清理：压缩 ' + (jan.compressed || 0) + ' 个，删除 ' + (jan.deleted || 0) + ' 个') : '';
    const big = total > 300 * 1024 * 1024;
    add('cache', '缓存与日志体积', true, '合计 ' + mb(total) + 'MB（' + parts.join('，') + '）' + janTxt + (big ? '　⚠ 偏大，可执行一次日志清理' : ''), big);
  } catch (e) { add('cache', '缓存与日志体积', false, String(e && e.message || e)); }

  /* 7. 磁盘剩余空间 */
  try {
    const st = fs.statfsSync ? fs.statfsSync(ROOT) : null;
    const free = st ? Number(st.bavail) * Number(st.bsize) : 0;
    const gb = free / 1024 / 1024 / 1024;
    const ok = free > 1024 * 1024 * 1024, warn = ok && free < 5 * 1024 * 1024 * 1024;
    add('disk', '磁盘剩余空间', ok, st ? ('所在磁盘剩余 ' + gb.toFixed(1) + ' GB' + (warn ? '　⚠ 低于 5GB，建议清理' : '')) : '当前系统读不到磁盘信息', warn);
  } catch (e) { add('disk', '磁盘剩余空间', false, String(e && e.message || e)); }

  const fail = checks.filter((c) => !c.ok).length;
  const warns = checks.filter((c) => c.ok && c.warn).length;
  return { ok: fail === 0, at: at, checks: checks, summary: { total: checks.length, pass: checks.length - fail, fail: fail, warn: warns },
    text: (fail ? '有 ' + fail + ' 项异常' : '全部通过') + (warns ? '，' + warns + ' 项提醒' : '') };
}

module.exports = { run };