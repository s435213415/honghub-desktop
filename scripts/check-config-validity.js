'use strict';
/*
 * 配置合法性预检（发版预检门禁）
 * 只做格式/引用校验，不打印任何密钥值：
 *  - .env：KEY=VALUE 语法、关键布尔/数字/URL 项
 *  - server/public-endpoint.json：JSON/协议/版本与 package.json 对齐
 *  - server/manifest.json：JSON/版本/资源结构
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errs = [];
const warns = [];
const fail = (m) => { errs.push(m); console.error('  [失败] ' + m); };
const pass = (m) => console.log('  [通过] ' + m);

function readJson(p, label) {
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { fail(label + ' 缺失：' + p); return null; }
  try { return JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { fail(label + ' JSON 无法解析：' + e.message); return null; }
}
const pkgVer = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch (e) { return ''; } })();

// 1) .env：仅在存在时校验，不输出任何值
const envPath = path.join(ROOT, '.env');
const env = {};
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) { fail('.env 第 ' + (i + 1) + ' 行不是 KEY=VALUE 格式'); return; }
    env[m[1]] = m[2];
  });
  if (env.KH_PUBLIC_BASE_URL !== undefined) {
    const v = String(env.KH_PUBLIC_BASE_URL).replace(/^['"]|['"]$/g, '');
    if (!/^https:\/\/[^/\s]+/i.test(v) || /127\.0\.0\.1|localhost|trycloudflare/i.test(v)) fail('.env KH_PUBLIC_BASE_URL 必须是有效 https 正式地址');
  }
  if (env.KH_DEV_MODE !== undefined && !/^(0|1|true|false|yes|no)$/i.test(String(env.KH_DEV_MODE).trim())) fail('.env KH_DEV_MODE 只接受 0/1/true/false');
  if (env.KH_AI_TIMEOUT_MS !== undefined) { const n = Number(env.KH_AI_TIMEOUT_MS); if (!Number.isFinite(n) || n < 1000) fail('.env KH_AI_TIMEOUT_MS 必须是 ≥1000 的数字'); }
  if (env.KH_AI_LOCKED !== undefined && !/^(0|1|true|false)$/i.test(String(env.KH_AI_LOCKED).trim())) fail('.env KH_AI_LOCKED 只接受 0/1/true/false');
  if (env.KH_AI_BASE_URL !== undefined && !/^https?:\/\//i.test(String(env.KH_AI_BASE_URL).replace(/^['"]|['"]$/g, ''))) fail('.env KH_AI_BASE_URL 必须是 http/https 地址');
  pass('.env 格式校验通过（' + Object.keys(env).length + ' 项）');
}

// 2) public-endpoint.json
const ep = readJson('server/public-endpoint.json', 'public-endpoint');
if (ep) {
  const base = String(ep.baseUrl || '').trim();
  if (!/^https:\/\//i.test(base) || /127\.0\.0\.1|localhost|trycloudflare/i.test(base)) fail('public-endpoint.baseUrl 必须是正式 https 地址');
  if (ep.versionName && pkgVer && ep.versionName !== pkgVer) fail('public-endpoint.versionName ' + ep.versionName + ' ≠ package.json ' + pkgVer);
  if (pkgVer && Number(ep.versionCode || 0) <= 0) fail('public-endpoint.versionCode 缺失或非法');
  if (ep.desktopUrl && !/^\/|^https?:\/\//i.test(String(ep.desktopUrl))) fail('public-endpoint.desktopUrl 格式非法');
  if (ep.hapUrl && !/^\/|^https?:\/\//i.test(String(ep.hapUrl))) fail('public-endpoint.hapUrl 格式非法');
  pass('public-endpoint 配置校验通过');
}

// 3) manifest.json
const mf = readJson('server/manifest.json', 'manifest');
if (mf) {
  const rel = mf.release && mf.release.latest;
  if (!rel || !rel.versionName || !Number(rel.versionCode)) fail('manifest.release.latest 缺少 versionName/versionCode');
  else {
    if (pkgVer && rel.versionName !== pkgVer) fail('manifest.release.latest.versionName ' + rel.versionName + ' ≠ package.json ' + pkgVer);
    if (rel.publishedAt && isNaN(Date.parse(rel.publishedAt))) fail('manifest.release.latest.publishedAt 不是合法时间');
  }
  if (!mf.sources || typeof mf.sources !== 'object' || (!Array.isArray(mf.sources) && Object.keys(mf.sources).length === 0)) fail('manifest.sources 为空或结构非法');
  pass('manifest 配置校验通过');
}

if (!errs.length) {
  console.log('[PASS] 配置合法性预检通过');
  process.exit(0);
}
console.error('[FAIL] 配置合法性预检失败 ' + errs.length + ' 项');
process.exit(1);