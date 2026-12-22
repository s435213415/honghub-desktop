/* 交付物收拢（出包后不再把版本夹堆在桌面）
   背景：build-exe.js / auto-release.js 习惯把成品写到桌面
         「鸿汇影·开发端_vX」「鸿汇影·客户成品_vX」，每出一版桌面就多两个夹。
   本脚本把这两个夹收进项目目录：
     当前版本 → 交付\当前版本\（平铺成品）+ 当前版本\_配套\（签名密钥、启动脚本等子目录）
     历史版本 → 交付\历史版本\v<版本>\（整体保留原夹结构）
   桌面不再保留任何版本夹。移动不删除，随时可从历史版本取回。

   调用位置：package.json 的 pack / pack:release 末尾（在 sync-dev-hotdir 之后）。
*/
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const DESK = path.join(os.homedir(), 'Desktop');
const PROJ = path.join(DESK, '鸿汇影项目');
const CUR_DIR = path.join(PROJ, '交付', '当前版本');
const CUR_EXTRA = path.join(CUR_DIR, '_配套');
const HIS_DIR = path.join(PROJ, '交付', '历史版本');
/* 1.7.134：交付分两层，客户夹只放「客户能直接双击的成品」。
   此前开发端 exe / 开发端 zip / 启动开发者端.cmd / 安装后转开发端.cmd 与客户 Setup 平铺在
   同一个夹里，打开一看全是「开发端」，客户/自己都分不清（用户反馈「这是开发版」）。
   开发端件一律进 交付\开发端\v<版本>\。 */
const DEV_ROOT = path.join(PROJ, '交付', '开发端');
const CARGO_RE = /^(鸿汇影桌面版 开发端|启动开发者端|安装后转开发端|密钥与口令清单)/i;

const VER_RE = /^鸿汇影·(开发端|客户成品)_v([\d.]+)$/;

/* 签名材料（私钥 / 口令 / 证书目录）— 交付目录里一律不能留，发现就隔离到 _不进交付。
   1.7.149 事故：_配套 曾长期收签名密钥 + 明文口令；1.7.151 又因开发端夹整体搬进
   交付\开发端\vX 把「签名密钥」「密钥与口令清单」带进了交付目录。 */
const SECRET_DIR_RE = /签名|sign|keys|证书|cert/i;
const SECRET_FILE_RE = /\.(p12|jks|keystore)$/i;
function isSecretFile(name) { return SECRET_FILE_RE.test(name) || /^(签名口令|密钥与口令清单).*\.txt$/i.test(name); }
function quarantineItem(src, name) {
  const quarantine = path.join(PROJ, '_不进交付', '签名材料_自动隔离');
  ensure(quarantine);
  moveInto(src, quarantine);
  log('[门禁] 「' + name + '」疑似签名材料，已隔离 → _不进交付\\签名材料_自动隔离');
}

function log(m) { console.log('[交付收拢] ' + m); }
function curVersion() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DIST, 'release.json'), 'utf8'));
    return String(j.versionName || '');
  } catch (e) { return ''; }
}
function ensure(d) { fs.mkdirSync(d, { recursive: true }); }
function moveInto(src, dir) {
  ensure(dir);
  let dst = path.join(dir, path.basename(src));
  if (fs.existsSync(dst)) {
    /* 同名同体积 = 同一件（HAP 每次打包尺寸一致但哈希会变，这里以新件为准直接覆盖） */
    try {
      fs.rmSync(dst, { recursive: true, force: true });
    } catch (e) {
      dst = path.join(dir, path.basename(src, path.extname(src)) + '_' + Date.now() + path.extname(src));
    }
  }
  fs.renameSync(src, dst);
  return dst;
}

function moveTo(src, dstFile) {
  ensure(path.dirname(dstFile));
  if (fs.existsSync(dstFile)) { try { fs.rmSync(dstFile, { recursive: true, force: true }); } catch (e) {} }
  fs.renameSync(src, dstFile);
  return dstFile;
}

/* 交付卫生门禁（1.7.149）：交付目录是要往外发的，签名私钥绝不能躺在这里。
   历史版本夹曾各自带一份 签名密钥\keys\sign-keys\*.p12 + 明文口令，
   共 6 个版本 × 4 份，等于把私钥散发了 6 次。这里每次都扫一遍，发现就报错。 */
function guardNoSecrets() {
  const DLV = path.join(PROJ, '交付');
  if (!fs.existsSync(DLV)) { log('[门禁] 交付目录不存在，跳过'); return; }
  const bad = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const it of ents) {
      /* 1.7.192：隔离区自己就放在交付目录下（_不进交付\签名材料_自动隔离），
         里面的东西本来就是「被移出交付」的，再扫它会把门禁变成死循环（永远报错、永远要人再去挪一次）。 */
      if (it.isDirectory() && it.name === '_不进交付') continue;
      const p = path.join(dir, it.name);
      if (it.isDirectory()) { walk(p, depth + 1); continue; }
      if (/\.(p12|jks|keystore)$/i.test(it.name) || /^(签名口令|密钥与口令清单).*\.txt$/i.test(it.name)) bad.push(p);
    }
  };
  walk(DLV, 0);
  if (bad.length) {
    log('[门禁] 交付目录里发现签名材料 ' + bad.length + ' 个，必须移出后再交付：');
    for (const b of bad.slice(0, 10)) log('   - ' + b.replace(DLV, '交付'));
    process.exitCode = 3;
  } else {
    log('[门禁] 交付目录无签名私钥/口令，通过');
  }
}

/* 客户夹只留当前版本：平铺的历史 exe/zip 归到 交付\历史版本\_散件
   1.7.149 前 145~148 共 8 个文件躺在「当前版本」里，拿包极易点错旧版。 */
function tidyFlat(cur) {
  if (!fs.existsSync(CUR_DIR)) return;
  let spread = 0;
  const FOLDER_RE = /^鸿汇影·(客户成品|开发端)_v(1\.7\.\d+)$/;
  for (const it of fs.readdirSync(CUR_DIR, { withFileTypes: true })) {
    /* 历史版本夹也一并搬走：_v1.7.140 / _v1.7.145 留在「当前版本」里同样会拿错 */
    if (it.isDirectory()) {
      const fm = it.name.match(FOLDER_RE);
      if (!fm || fm[2] === cur) continue;
      try { moveTo(path.join(CUR_DIR, it.name), path.join(HIS_DIR, it.name)); spread++; }
      catch (e) { log('历史夹归档失败：' + it.name + ' · ' + e.message); }
      continue;
    }
    if (it.name === '这个夹子是什么.txt') {
      try { moveTo(path.join(CUR_DIR, it.name), path.join(HIS_DIR, '_散件', it.name)); spread++; }
      catch (e) { log('过时说明归档失败：' + it.name + ' · ' + e.message); }
      continue;
    }
    const m = it.name.match(/1\.7\.(\d+)/);
    if (!m || '1.7.' + m[1] === cur) continue;
    try { moveTo(path.join(CUR_DIR, it.name), path.join(HIS_DIR, '_散件', it.name)); spread++; }
    catch (e) { log('散件归档失败：' + it.name + ' · ' + e.message); }
  }
  return spread;
}

/* 当前版本元数据必须跟 dist/release.json 一致。
   以前 交付\当前版本\release.json 长期停在旧版本（1.7.171），备份盘按它取版本号，
   结果 1.7.172~174 全被塞进 v1.7.171 文件夹。每次收拢都重写，杜绝再混。 */
function syncCurrentMeta(cur) {
  try {
    const src = path.join(DIST, 'release.json');
    if (!fs.existsSync(src) || !fs.existsSync(CUR_DIR)) return false;
    const meta = JSON.parse(fs.readFileSync(src, 'utf8'));
    if (String(meta.versionName || '') !== String(cur)) {
      log('[门禁] dist/release.json 版本 ' + meta.versionName + ' 与当前 ' + cur + ' 不一致，跳过元数据覆盖');
      return false;
    }
    const dst = path.join(CUR_DIR, 'release.json');
    fs.copyFileSync(src, dst);
    log('当前版本元数据已对齐：交付\\当前版本\\release.json → ' + cur);
    return true;
  } catch (e) {
    log('当前版本元数据对齐失败：' + e.message);
    return false;
  }
}
(function main() {
  guardNoSecrets();
  if (!fs.existsSync(DESK)) { log('无桌面目录，跳过'); return; }
  const cur = curVersion();
  if (!cur) { log('读不到当前版本（dist/release.json），跳过'); return; }

  const dirs = fs.readdirSync(DESK, { withFileTypes: true })
    .filter((d) => d.isDirectory() && VER_RE.test(d.name))
    .map((d) => ({ name: d.name, full: path.join(DESK, d.name), m: d.name.match(VER_RE) }));

  if (!dirs.length) {
    const s1 = tidyFlat(cur) || 0;
    syncCurrentMeta(cur);
    log('桌面没有版本夹，已整齐' + (s1 ? '（客户夹历史散件归档 ' + s1 + ' 项）' : ''));
    return;
  }

  let curMoved = 0, hisMoved = 0;
  const DEV_DIR = path.join(DEV_ROOT, 'v' + cur);
  for (const d of dirs) {
    const kind = d.m[1], ver = d.m[2];
    if (ver === cur) {
      /* 当前版本：开发端件 → 交付\开发端\vX；客户成品平铺到 当前版本\；子目录进 _配套\ */
      const items = fs.readdirSync(d.full, { withFileTypes: true });
      for (const it of items) {
        const src = path.join(d.full, it.name);
        /* 签名材料优先拦截：不管来自客户成品夹还是开发端夹，都不能进交付目录 */
        if ((it.isDirectory() && SECRET_DIR_RE.test(it.name)) || (!it.isDirectory() && isSecretFile(it.name))) {
          quarantineItem(src, (it.isDirectory() ? '子目录' : '文件') + '「' + it.name + '」');
        } else if (kind === '开发端') {
          if (/\.hap$/i.test(it.name)) moveTo(src, path.join(DEV_DIR, 'HongHubMovie-dev.hap'));
          else moveInto(src, DEV_DIR);
        } else if (it.isDirectory()) {
          moveInto(src, CUR_EXTRA);
        } else if (CARGO_RE.test(it.name)) {
          /* 客户夹里混进来的开发端件（历史遗留）也一并挪走 */
          moveInto(src, DEV_DIR);
        } else {
          moveInto(src, CUR_DIR);
        }
        curMoved++;
      }
      try { fs.rmdirSync(d.full); } catch (e) { log('夹未空，保留：' + d.name); }
      log('当前版本 ' + d.name + ' → 交付\\当前版本 / 交付\\开发端（' + items.length + ' 项）');
    } else {
      const dst = path.join(HIS_DIR, 'v' + ver);
      moveInto(d.full, dst);
      hisMoved++;
      log('历史版本 ' + d.name + ' → 交付\\历史版本\\v' + ver);
    }
  }
  /* 扫尾：客户夹顶层若还躺着开发端件（上一版遗留），搬到 交付\开发端\vX */
  let swept = 0;
  for (const it of fs.existsSync(CUR_DIR) ? fs.readdirSync(CUR_DIR, { withFileTypes: true }) : []) {
    if (it.isDirectory() || !CARGO_RE.test(it.name)) continue;
    if (isSecretFile(it.name)) { quarantineItem(path.join(CUR_DIR, it.name), '文件「' + it.name + '」'); continue; }
    moveInto(path.join(CUR_DIR, it.name), DEV_DIR);
    swept++;
  }
  if (swept) log('客户夹扫尾：搬走开发端件 ' + swept + ' 项 → 交付\\开发端\\v' + cur);
  /* 扫尾 2：_配套 里的 dev HAP 也算开发端件，客户夹不再留可安装的开发端包 */
  const devHap = path.join(CUR_EXTRA, 'HongHubMovie-dev.hap');
  if (fs.existsSync(devHap)) {
    try { moveTo(devHap, path.join(DEV_DIR, 'HongHubMovie-dev.hap')); log('_配套 里的 HongHubMovie-dev.hap → 交付\\开发端\\v' + cur); } catch (e) {}
  }
  /* 扫尾 3：走 --no-release 重建时 auto-release 不跑，桌面开发端夹里会缺 dev HAP；
     从 dist 兜底补一份，保证 交付\开发端\vX\HongHubMovie-dev.hap 始终在（客户夹不放 dev HAP）。 */
  try {
    const devHapInDev = path.join(DEV_DIR, 'HongHubMovie-dev.hap');
    const devHapInDist = path.join(DIST, 'HongHubMovie-dev.hap');
    if (!fs.existsSync(devHapInDev) && fs.existsSync(devHapInDist)) {
      ensure(DEV_DIR);
      fs.copyFileSync(devHapInDist, devHapInDev);
      log('开发端夹缺 dev HAP，已从 dist 补入：交付\\开发端\\v' + cur + '\\HongHubMovie-dev.hap');
    }
  } catch (e) {}
  log('完成：当前版本收拢 ' + curMoved + ' 项，历史版本归档 ' + hisMoved + ' 个夹');
  const spread = tidyFlat(cur) || 0;
  if (spread) log('客户夹只留 ' + cur + '，历史散件/旧夹 ' + spread + ' 项 → 交付\\历史版本');
  syncCurrentMeta(cur);
})();
