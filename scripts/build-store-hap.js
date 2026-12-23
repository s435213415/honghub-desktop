#!/usr/bin/env node
'use strict';
/* 1.7.108 商店纯净 HAP：同步 app→harmony www → store 二次净化 → 复用现有证书重签 → 产出 -store HAP。
   注意：当前用工程自签证书（keys/），上架深开鸿需换「开鸿发布签名」后重跑本脚本。
   用法：node scripts/build-store-hap.js   （需 OH_KEY_PWD 或 .env；KH_HAP_ALLOW_STALE=1） */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const WWW = path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
const DIST = path.join(ROOT, 'dist');
const PY = require('./lib/env').findPython();
const log = (...a) => console.log(...a);
if (!fs.existsSync(WWW)) { console.error('www 目录不存在'); process.exit(1); }

// 1) 用 build_hap.py 生成 HAP 前端：app/ 全量拷贝 + 开鸿适配注入（窗口桥、安全区、中枢地址）。
//    旧实现直接 fs.copyFileSync(app→www)，绕过了注入，导致商店 HAP 里是桌面版前端
//    （KH_DESKTOP、无 KH_HUB_DEFAULT、无窗口桥），设备上打不开面板也连不上本机中枢。
const wwwBak = path.join(os.tmpdir(), 'khstore-www-' + Date.now());
fs.cpSync(WWW, wwwBak, { recursive: true });
const pyBuild = spawnSync(PY, [path.join(ROOT, 'harmony', 'build_hap.py')], {
  cwd: ROOT, stdio: 'inherit',
  env: Object.assign({}, process.env, { KH_STORE: '1', KH_DEVUI: '' })
});
if (pyBuild.status !== 0) {
  fs.rmSync(WWW, { recursive: true, force: true });
  fs.cpSync(wwwBak, WWW, { recursive: true });
  throw new Error('build_hap.py 失败（exit ' + pyBuild.status + '）');
}
const files = fs.readdirSync(APP).filter((f) => f === 'index.html' || /^kh-.*\.js$/.test(f));
log('[1/3] 已用 build_hap.py 生成 www（含开鸿注入）· 核对 ' + files.length + ' 个文件');

// 2) store 净化（与 build-client-exe 的 store 段同口径）
try {
  const idxPath = path.join(WWW, 'index.html');
  let pg = fs.readFileSync(idxPath, 'utf8');
  pg = pg.replace(/(<script id="kh-sources" type="application\/json">)[\s\S]*?(<\/script>)/,
    '$1{"v":0,"updatedAt":"","count":0,"sites":[],"channels":[],"parses":[]}$2');
  pg = pg.replace(/<script[^>]*src="kh-src\.js"[^>]*>\s*<\/script>/, '');
  /* 1.7.170：原来按 `<script src="kh-hap-bridge.js"></script>` 精确匹配，
     index.html 给这两个脚本加了 defer 之后匹配不到 → 断言必挂，商店版 HAP 从 1.7.x 起一直出不来。
     这里改成容忍任意属性（defer/async/跨域等），注入位置仍在 kv-hap-bridge 之前。 */
  pg = pg.replace(/<script([^>]*)src="kh-hap-bridge\.js"([^>]*)><\/script>/,
    '<script>window.KH_STORE=true;</script>\n<script$1src="kh-hap-bridge.js"$2></script>');
  if (!pg.includes('window.KH_STORE=true')) throw new Error('store 旗标注入失败');
  /* 1.7.118：档位随包。桌面 store 的 edition 由 build-client-exe 注入，HAP store 以前没有，
     设备上报的 edition / customer 恒为空串。这里补同一口径。 */
  if (!pg.includes('window.KH_EDITION=')) {
    pg = pg.replace('<script>window.KH_STORE=true;</script>',
      '<script>window.KH_STORE=true;</script>\n' +
      '<script>window.KH_EDITION="store";window.KH_EDITION_CUSTOMER="";</script>');
    if (!pg.includes('window.KH_EDITION=')) throw new Error('store 档位注入失败');
  }
  fs.writeFileSync(idxPath, pg);
  const srcJs = path.join(WWW, 'kh-src.js');
  if (fs.existsSync(srcJs)) fs.writeFileSync(srcJs, '/* store: 影视仓解析器已剔除 */\n');
  /* 1.7.199：商店版不带出厂片库（影视资源过不了审），也不带分集表 */
  fs.rmSync(path.join(WWW, 'seed'), { recursive: true, force: true });
  const cfgPath = path.join(WWW, 'kh-config.js');
  let cf = fs.readFileSync(cfgPath, 'utf8');
  for (const name of ['BUILTIN_SITES', 'SEED_SITES', 'SEED_WH_APIS', 'LIVE_CHANNELS'])
    cf = cf.replace(new RegExp('var ' + name + ' = \\[[\\s\\S]*?\\];'), 'var ' + name + ' = [];');
  fs.writeFileSync(cfgPath, cf);
  for (const f of files) {
    const p = path.join(WWW, f);
    let t = fs.readFileSync(p, 'utf8');
    const b = t;
    t = t.replace(/api\.php\/provide\/vod/g, '（接口示例已移除）').replace(/api\?ac=videolist/g, '（接口示例已移除）');
    if (t !== b) fs.writeFileSync(p, t);
  }
  log('[2/3] www store 净化完成');

  // 3) 用 store 变体重签：resign_hap.py 走独立 bundle com.honghub.store，
  //    直接产出 -store 产物名与 .hap-build-store.json，绝不覆盖私发 client 产物。
  const env = Object.assign({}, process.env, { KH_HAP_ALLOW_STALE: '1', KH_HAP_VARIANT: 'store' });
  const rs = spawnSync(PY, [path.join(ROOT, 'harmony', 'signing', 'resign_hap.py')], { cwd: ROOT, env, stdio: 'inherit' });
  if (rs.status !== 0) throw new Error('resign_hap.py exit=' + rs.status);
  for (const n of ['honghub-harmony-store.hap', 'HongHubMovie-store.hap']) {
    const p = path.join(DIST, n);
    if (fs.existsSync(p)) log('[3/3] store HAP: ' + n + ' · ' + fs.statSync(p).size + ' B');
  }
  log('提示：当前为工程自签（bundle com.honghub.store）；上架深开鸿前换开鸿发布签名后重跑本脚本。');
} finally {
  // 还原 www 为构建前的私发前端，避免污染下一次私发 HAP
  try {
    fs.rmSync(WWW, { recursive: true, force: true });
    if (fs.existsSync(wwwBak)) {
      fs.cpSync(wwwBak, WWW, { recursive: true });
      fs.rmSync(wwwBak, { recursive: true, force: true });
    }
    log('[恢复] www 已还原为构建前的前端');
  } catch (e) { log('[恢复] 失败：' + e.message); }
}