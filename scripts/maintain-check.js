#!/usr/bin/env node
/* 鸿汇影 · 维护巡检（每日跑一次，结果落 server/data/maintain-check.json，运维看板直接读）
 *
 * 覆盖开发端「维护项」里最容易真出事、且能自动判定的七类：
 *   1) 发布包一致性：release.json / remote-manifest.json / 公网实际文件 三者版本、体积、sha256 必须一致
 *      （1.7.170 就踩过：公网目录放的是开发端包、清单哈希滞后、指针还指 1.7.166，全靠人眼发现）
 *   2) C 盘余量：低于 20GB 告警，低于 10GB 严重（外发前必须先清，客户下载会失败）
 *   3) 公网证书到期：<14 天告警（证书一过期，所有客户检查更新/下载全断）
 *   4) HAP 体积预算：>12MB 告警（内置分集已占 25.7MB 压缩后，再涨就得拆包）
 *   5) 备份盘：D 盘在线 + 代码 bundle 新鲜度（>3 天未更新告警）
 *   6) 上报体量：reports.jsonl 行数/体积，>30MB 提示归档
 *   7) 过期计划任务：1.7.16x 遗留的 Disabled 任务堆积
 *
 * 用法：node scripts/maintain-check.js [--json]
 * 退出码：0 = 有告警但无严重项；1 = 有严重项（可被计划任务当失败处理）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const tls = require('tls');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'server', 'data');
const OUT = path.join(DATA, 'maintain-check.json');

const LIMIT = {
  diskFreeGB: 20,        // C 盘告警线
  diskCriticalGB: 10,    // C 盘严重线
  certDays: 14,          // 证书剩余天数告警线
  hapMB: 12,             // HAP 体积预算
  bundleDays: 3,         // 代码 bundle 新鲜度
  reportsMB: 30          // 上报文件体积线
};

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}
function sizeOf(p) { try { return fs.statSync(p).size; } catch (e) { return 0; } }
function sha256(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch (e) { return null; }
}
function diskFreeGB(drive) {
  try {
    if (typeof fs.statfsSync === 'function') {
      /* 注意：必须传 "D:\\"（盘符 + 冒号 + 反斜杠），只传 "D\" 会让 statfs 抛错并误报「盘不在线」 */
      const s = fs.statfsSync(drive + ':\\');
      return Math.round((s.bavail * s.bsize) / 1073741824 * 10) / 10;
    }
  } catch (e) {}
  return null;
}

const items = [];
function add(level, key, title, detail, fix) {
  items.push({ level, key, title, detail, fix: fix || '' });
}

/* ---------- 1) 发布包一致性 ---------- */
const release = readJson(path.join(ROOT, 'dist', 'release.json'), {});
const manifest = readJson(path.join(ROOT, 'dist', 'remote-manifest.json'), {});
const endpoint = readJson(path.join(ROOT, 'server', 'public-endpoint.json'), {});
const art = (release && release.artifacts) || {};
const relVer = (release && (release.versionName || (release.release && release.release.latest && release.release.latest.versionName))) || '';

const distDesktop = path.join(ROOT, 'dist', 'desktop-setup.exe');
const distHap = path.join(ROOT, 'dist', 'HongHubMovie.hap');

function cmpPkg(name, localPath, declaredSize, declaredSha, mfSize, mfSha) {
  const realSize = sizeOf(localPath);
  const realSha = sha256(localPath);
  if (!realSize) { add('bad', 'pkg-' + name, name + ' 缺失', 'dist 里找不到该产物，客户会下载失败', '重新出包'); return; }
  if (declaredSize && realSize !== declaredSize) {
    add('bad', 'pkg-size-' + name, name + ' 体积与 release.json 不符',
      '实际 ' + realSize + ' B，清单写 ' + declaredSize + ' B（多半是客户版/开发版搞混）', '重出包并回写 release.json');
  }
  if (mfSize && realSize !== mfSize) {
    add('bad', 'pkg-mfsize-' + name, name + ' 体积与公网清单不符',
      '实际 ' + realSize + ' B，remote-manifest 写 ' + mfSize + ' B（客户按清单校验会拒绝安装）', '刷新 dist/remote-manifest.json');
  }
  if (declaredSha && realSha && declaredSha !== realSha) {
    add('bad', 'pkg-sha-' + name, name + ' sha256 与 release.json 不符', '实际 ' + realSha.slice(0, 16) + '…，清单 ' + String(declaredSha).slice(0, 16) + '…', '重出包并回写');
  }
  if (mfSha && realSha && mfSha !== realSha) {
    add('bad', 'pkg-mfsha-' + name, name + ' sha256 与公网清单不符', '实际 ' + realSha.slice(0, 16) + '…，清单 ' + String(mfSha).slice(0, 16) + '…', '刷新清单');
  }
}
cmpPkg('desktop', distDesktop, art.desktop && art.desktop.size, art.desktop && art.desktop.sha256, manifest.desktopSize, manifest.desktopSha256);
cmpPkg('hap', distHap, art.hap && art.hap.size, art.hap && art.hap.sha256, manifest.hapSize, manifest.hapSha256);

/* 公网指针是否指向当前版本 */
const dUrl = String(endpoint.desktopUrl || '');
const hUrl = String(endpoint.hapUrl || '');
if (relVer) {
  if (dUrl && dUrl.indexOf(relVer) < 0) add('warn', 'ptr-desktop', '公网桌面版指针不是当前版本', dUrl + '（当前 ' + relVer + '）', '改 server/public-endpoint.json');
  if (hUrl && hUrl.indexOf(relVer) < 0) add('warn', 'ptr-hap', '公网 HAP 指针不是当前版本', hUrl + '（当前 ' + relVer + '）', '改 server/public-endpoint.json');
}
if (relVer && manifest.versionName && manifest.versionName !== relVer) {
  add('bad', 'ver-drift', '公网清单版本与本地版本不一致', '清单 ' + manifest.versionName + ' / 本地 ' + relVer, '重新发布');
}

/* 客户端「下载」按钮落点：必须是免登录的公网 /get 客户下载页
   （1.7.171 实测：旧值指向 WorkBuddy 空间文档，客户点下载只会跳到微信登录页） */
{
  const sm = readJson(path.join(ROOT, 'server', 'manifest.json'), {});
  const dp = String((sm.release && sm.release.latest && sm.release.latest.downloadPage) || '');
  const base = String(endpoint.baseUrl || '').trim().replace(/\/+$/, '');
  if (!dp) add('warn', 'dlpage-empty', '客户端下载页地址为空', 'server/manifest.json release.latest.downloadPage 为空，点下载无反应', '补 ' + (base ? base + '/get' : '<baseUrl>/get'));
  else if (/workbuddy\.cn/i.test(dp)) add('bad', 'dlpage-workbuddy', '客户端下载页指向需登录的 WorkBuddy 文档', dp + ' —— 客户点「下载」会跳微信登录页', '改 server/manifest.json release.latest.downloadPage 为 ' + (base ? base + '/get' : '<baseUrl>/get'));
  else if (base && dp !== base + '/get') add('warn', 'dlpage-mismatch', '客户端下载页与公网地址不一致', dp + '（应为 ' + base + '/get）', '按 baseUrl 回写 downloadPage');
  else add('info', 'dlpage-ok', '客户端下载页正常', dp);
}

/* ---------- 4) HAP 体积预算 ---------- */
const hapMB = sizeOf(distHap) / 1048576;
if (hapMB > LIMIT.hapMB) add('warn', 'hap-budget', 'HAP 体积超预算', hapMB.toFixed(1) + ' MB > ' + LIMIT.hapMB + ' MB，内置片库该拆包了', '拆分集包');

/* ---------- 2) C 盘余量 ---------- */
const cFree = diskFreeGB('C');
if (cFree !== null) {
  if (cFree < LIMIT.diskCriticalGB) add('bad', 'disk-c', 'C 盘余量严重不足', cFree + ' GB < ' + LIMIT.diskCriticalGB + ' GB，出包与下载都会失败', '清理 & 迁 D 盘');
  else if (cFree < LIMIT.diskFreeGB) add('warn', 'disk-c', 'C 盘余量偏低', cFree + ' GB < ' + LIMIT.diskFreeGB + ' GB', '跑一键清理');
}

/* ---------- 5) 备份盘 ---------- */
const dFree = diskFreeGB('D');
if (dFree === null) {
  add('bad', 'disk-d', '备份盘（D:）不在线', '同步任务会静默失败', '插回硬盘 / 检查盘符');
} else {
  const bundle = path.join('D:\\', 'honghub-' + (relVer || 'latest') + '.bundle');
  const bundleSize = sizeOf(bundle);
  if (!bundleSize) {
    add('warn', 'bundle-missing', '代码离线 bundle 缺失', 'D:\\ 下没有 ' + path.basename(bundle) + '，push 被墙时无兜底', '跑 git bundle create');
  } else {
    const days = (Date.now() - fs.statSync(bundle).mtimeMs) / 86400000;
    if (days > LIMIT.bundleDays) add('warn', 'bundle-old', '代码 bundle 已 ' + Math.floor(days) + ' 天未更新', 'push 一直失败时它就是唯一代码备份', '重新生成 bundle');
  }
}

/* ---------- 6) 上报体量（按天分片：reports.jsonl + reports-YYYY-MM-DD.jsonl） ---------- */
let repMB = 0;
let repLines = 0;
try {
  fs.readdirSync(DATA).filter((f) => /^reports.*\.jsonl$/.test(f)).forEach((f) => {
    const p = path.join(DATA, f);
    repMB += sizeOf(p);
    try { repLines += fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length; } catch (e) {}
  });
  repMB = repMB / 1048576;
} catch (e) {}
if (repMB > LIMIT.reportsMB) add('warn', 'reports-big', '上报文件体积偏大', repMB.toFixed(1) + ' MB / ' + repLines + ' 条 > ' + LIMIT.reportsMB + ' MB', '归档 30 天前数据');

/* ---------- 7) 过期计划任务 ---------- */
try {
  const out = execFileSync('schtasks', ['/query', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 15000 });
  const dead = out.split(/\r?\n/).filter((l) => /HongHub(Rebuild|Release|Verify)16[0-9]/i.test(l) && /Disabled/i.test(l));
  if (dead.length) add('info', 'tasks-stale', '有过期计划任务残留', dead.length + ' 个 1.7.16x 遗留任务处于 Disabled', 'schtasks /delete 清理');
} catch (e) {}

/* ---------- 3) 公网证书到期 ---------- */
const base = String(endpoint.baseUrl || '');
function certDays(host) {
  return new Promise((resolve) => {
    let done = false;
    const sock = tls.connect({ host, port: 443, servername: host, timeout: 8000 }, () => {
      try {
        const c = sock.getPeerCertificate();
        const exp = c && c.valid_to ? new Date(c.valid_to) : null;
        done = true;
        sock.end();
        resolve(exp ? Math.round((exp - Date.now()) / 86400000) : null);
      } catch (e) { done = true; sock.end(); resolve(null); }
    });
    sock.on('error', () => { if (!done) { done = true; resolve(null); } });
    sock.on('timeout', () => { if (!done) { done = true; sock.destroy(); resolve(null); } });
  });
}

/* ---------- 汇总 ---------- */
function summarize(extraItems) {
  const all = items.concat(extraItems || []);
  const bad = all.filter((x) => x.level === 'bad').length;
  const warn = all.filter((x) => x.level === 'warn').length;
  const out = {
    ok: bad === 0,
    level: bad ? 'bad' : (warn ? 'warn' : 'good'),
    checkedAt: Date.now(),
    host: os.hostname(),
    version: relVer,
    stats: {
      desktopSize: sizeOf(distDesktop), desktopSha: sha256(distDesktop),
      hapSize: sizeOf(distHap), hapMB: Math.round(hapMB * 10) / 10,
      diskC: cFree, diskD: dFree, reportsLines: repLines, reportsMB: Math.round(repMB * 10) / 10
    },
    items: all
  };
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  } catch (e) {}
  return out;
}

(async () => {
  if (base) {
    try {
      const host = new URL(base).hostname;
      const days = await certDays(host);
      if (days === null) add('warn', 'cert-unknown', '公网证书状态未知', '连不上 ' + host + '（funnel 未开或断网）', '检查 tailscale funnel');
      else if (days < 0) add('bad', 'cert-expired', '公网证书已过期', host + ' 已过期 ' + Math.abs(days) + ' 天，客户检查更新全断', '续期证书');
      else if (days < LIMIT.certDays) add('warn', 'cert-soon', '公网证书即将到期', host + ' 还剩 ' + days + ' 天', '提前续期');
      else add('info', 'cert-ok', '公网证书正常', host + ' 还剩 ' + days + ' 天');
    } catch (e) {
      add('warn', 'cert-unknown', '公网证书状态未知', String(e.message || e), '检查 funnel');
    }
  } else {
    add('warn', 'cert-nobase', '未配置公网地址', 'public-endpoint.json 里 baseUrl 为空，客户无法脱中枢更新', '配置 baseUrl');
  }

  const res = summarize();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const tag = { bad: '❌', warn: '⚠️', info: 'ℹ️' };
    console.log('鸿汇影维护巡检 · ' + new Date().toLocaleString('zh-CN', { hour12: false }) + ' · ' + (res.ok ? '通过' : '有问题'));
    res.items.forEach((i) => console.log('  ' + (tag[i.level] || '·') + ' ' + i.title + ' — ' + i.detail));
    console.log('结果已写入 ' + OUT);
  }
  process.exit(res.ok ? 0 : 1);
})();