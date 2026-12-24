/* 真相源守护：server/manifest.json 与 server/feature-version.json 的版本
   不得低于 package.json（本次出包版本）。
   1.7.205 期间出现「清单被连时间戳一起复制回旧版本」的问题，导致出包读到 1.7.204；
   出包脚本里虽有自愈，但只在实际出包那一刻生效。本脚本常驻兜底：
   任何时候跑一次，就把清单/快照拉回到不低于 package.json 的版本。
   用法：node scripts/truth-guard.js [--quiet] */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PCM = path.join(ROOT, 'package.json');
const MF = path.join(ROOT, 'server', 'manifest.json');
const STAMP = path.join(ROOT, 'server', 'feature-version.json');
const FEATS = path.join(ROOT, 'features', 'manifest.json');
const LOGDIR = path.join(ROOT, 'server', 'data');
const LOG = path.join(LOGDIR, 'truth-guard.log');
const QUIET = process.argv.indexOf('--quiet') >= 0;

function say(s) {
  if (!QUIET) console.log(s);
  try {
    fs.mkdirSync(LOGDIR, { recursive: true });
    fs.appendFileSync(LOG, '[' + new Date().toISOString() + '] ' + s.replace(/\r?\n/g, ' ') + '\n', 'utf8');
  } catch (e) {}
}
function jread(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } }
function jwrite(p, o) {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function main() {
  const pkg = jread(PCM, null);
  if (!pkg || !pkg.version) { say('[truth-guard] 读不到 package.json，跳过'); return 0; }
  const pkgVer = String(pkg.version);
  const pkgCode = Number(pkg.versionCode) || 0;
  const m = jread(MF, null);
  if (!m || !m.release || !m.release.latest) { say('[truth-guard] 读不到 manifest.release.latest，跳过'); return 0; }

  const lat = m.release.latest;
  const curCode = Number(lat.versionCode) || 0;
  let fixed = false;

  if (curCode < pkgCode || String(lat.versionName) !== pkgVer) {
    say('[truth-guard] 发现降级：manifest v' + (lat.versionName || '空') + '/#' + curCode +
        ' < package.json v' + pkgVer + '/#' + pkgCode + ' → 拉回');
    lat.versionName = pkgVer;
    lat.versionCode = pkgCode;
    if (!lat.publishedAt) lat.publishedAt = new Date().toISOString();
    m.release.generatedAt = new Date().toISOString();
    m.release.truthGuard = { at: new Date().toISOString(), from: curCode, to: pkgCode };
    if (m.release.hap) {
      if ((Number(m.release.hap.versionCode) || 0) < pkgCode) {
        m.release.hap.versionName = pkgVer;
        m.release.hap.versionCode = pkgCode;
      }
    }
    jwrite(MF, m);
    fixed = true;
  }

  const feats = jread(FEATS, null);
  if (Array.isArray(feats)) {
    const h = crypto.createHash('sha256').update(JSON.stringify(feats)).digest('hex');
    const st = jread(STAMP, {});
    if (!st || String(st.versionName) !== pkgVer || Number(st.versionCode) !== pkgCode || st.hash !== h.slice(0, 16)) {
      const next = Object.assign({}, st, {
        versionName: pkgVer,
        versionCode: pkgCode,
        publishedAt: (m.release.latest && m.release.latest.publishedAt) || st.publishedAt || null,
        count: feats.length,
        ids: feats.map((f) => String((f && f.id) || '')),
        hash: h.slice(0, 16),
        fullHash: h
      });
      jwrite(STAMP, next);
      say('[truth-guard] 功能快照已对齐 v' + pkgVer + '/#' + pkgCode + '（' + feats.length + ' 项 · ' + next.hash + '）');
      fixed = true;
    }
  }

  if (!fixed) say('[truth-guard] 正常：v' + pkgVer + '/#' + pkgCode + ' 一致');
  return 0;
}

process.exit(main());
