#!/usr/bin/env node
'use strict';
/* 桌面资料自动刷新（scripts/desktop-docs.js）
   目的：把「桌面\鸿汇影·文档资料」三份说明里的【自动版本块】在每次发版时重写一遍，
   让用户手里的资料永远跟当前产物/签名链/下发链接一致，不用手改、不会过期。
   版本块用固定标记包起来，标记之外的人工内容一字不动。

   1.7.116 修：三份文档此前写的是同一段文本，导航/更新说明/发布手册内容一字不差。
   现在按文档种类分别生成——导航讲「东西在哪」，更新说明讲「这版改了什么」，
   发布手册讲「怎么传、怎么验、怎么退」。

   用法：node scripts/desktop-docs.js        （发版链路 auto-release.js 会自动调用）
*/
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');

const BEGIN = '<!-- KH_AUTO_BEGIN 以下为本版自动信息，随发版重写，手改会被覆盖 -->';
const END = '<!-- KH_AUTO_END -->';

const DOC_NAMES = [
  '鸿汇影·文件导航.txt',
  '鸿汇影·开发端文件更新说明.txt',
  '鸿汇影·上传发布操作手册.txt',
];
const DOC_KINDS = ['nav', 'update', 'publish'];

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const nf = (n) => Number(n).toLocaleString('en-US');
const mb = (n) => (n / 1048576).toFixed(1);

function pick(cands) {
  for (const p of cands) {
    try { if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) {}
  }
  return null;
}

/* 下发地址以随包正式端点为准（WorkBuddy 稳定源）；临时隧道只作联调，不能写进交付资料。
   历史坑：过去这里读镜像站 current-url.txt，隧道一重启文档里的链接就全失效。 */
function publicEndpoint() {
  try {
    const ep = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'public-endpoint.json'), 'utf8'));
    if (ep.baseUrl && /^https?:\/\//.test(ep.baseUrl)) {
      return { base: ep.baseUrl.replace(/\/+$/, ''), query: String(ep.shareQuery || '') };
    }
  } catch (e) {}
  return { base: '', query: '' };
}

/* 本版改动从 scripts/release-notes.json 取，发版时人工登记一次，文档自动跟着走。 */
function releaseNotes(ver) {
  try {
    const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'release-notes.json'), 'utf8'));
    return Array.isArray(all[ver]) ? all[ver] : [];
  } catch (e) { return []; }
}

function collect(VER, desktop, dist) {
  const v = 'v' + VER;
  return {
    v,
    setup: pick([path.join(dist, 'public', 'honghub', v, 'desktop-setup.exe'),
      path.join(dist, 'desktop-setup.exe'),
      path.join(desktop, '鸿汇影·客户成品_' + v, '鸿汇影桌面版 Setup ' + VER + '.exe')]),
    zip: pick([path.join(dist, 'public', 'honghub', v, 'honghub-desktop-' + VER + '-win.bin'),
      path.join(desktop, '鸿汇影·客户成品_' + v, '鸿汇影免安装 ' + VER + '.zip')]),
    hap: pick([path.join(dist, 'public', 'honghub', v, 'HongHubMovie.hap'),
      path.join(dist, 'HongHubMovie.hap'),
      path.join(desktop, '鸿汇影·客户成品_' + v, 'HongHubMovie.hap')]),
    setupArm: pick([path.join(dist, 'public', 'honghub', v, 'desktop-setup-arm64.exe'),
      path.join(dist, '鸿汇影桌面版 Setup ' + VER + '-arm64.exe'),
      path.join(desktop, '鸿汇影·客户成品_' + v, '鸿汇影桌面版 Setup ' + VER + '-arm64.exe')]),
    zipArm: pick([path.join(dist, 'public', 'honghub', v, 'honghub-desktop-' + VER + '-win-arm64.bin'),
      path.join(desktop, '鸿汇影·客户成品_' + v, '鸿汇影免安装 ' + VER + '-arm64.zip'),
      path.join(dist, '鸿汇影桌面版 Setup ' + VER + '-arm64.zip')]),
    dev: pick([path.join(dist, '鸿汇影桌面版 开发端 ' + VER + '.exe'),
      path.join(desktop, '鸿汇影·开发端_' + v, '鸿汇影桌面版 开发端 ' + VER + '.exe')]),
    devHap: pick([path.join(dist, 'honghub-harmony-dev.hap'),
      path.join(desktop, '鸿汇影·开发端_' + v, 'HongHubMovie-开发端.hap')]),
    clientHap: pick([path.join(dist, 'public', 'honghub', v, 'HongHubMovie.hap'),
      path.join(dist, 'honghub-harmony.hap')]),
    ep: publicEndpoint(),
  };
}

/* 扫描「桌面\鸿汇影项目」根目录的资料，让报告与台账自动进导航，不用手补 */
function projectMaterials(desktop, limit) {
  const dir = path.join(desktop, '鸿汇影项目');
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && /\.(md|xlsx|txt|csv)$/i.test(e.name))
      .map(e => {
        const p = path.join(dir, e.name);
        const st = fs.statSync(p);
        return { name: e.name, size: st.size, mtime: st.mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch (err) {
    return null;
  }
  const shown = list.slice(0, limit || 10);
  const rows = shown.map(it => {
    const d = it.mtime.toISOString().slice(0, 10);
    const kb = Math.max(1, Math.round(it.size / 1024));
    return '  ' + it.name + '  ' + d + '  ' + kb + ' KB';
  });
  if (list.length > shown.length) rows.push('  另有 ' + (list.length - shown.length) + ' 份未列出，直接打开目录查看');
  return rows;
}

function buildBlock(env, kind) {
  const { VER, CODE, desktop, dist } = env;
  const { v, setup, zip, setupArm, zipArm, hap, dev, devHap, clientHap, ep } = collect(VER, desktop, dist);
  const size = (p) => (p ? nf(fs.statSync(p).size) + ' B (' + mb(fs.statSync(p).size) + ' MB)' : '未找到');
  const hash = (p) => (p ? sha256(p) : '—');

  const rows = [];
  rows.push('【本版信息 · ' + v + ' / #' + CODE + '】');
  rows.push('说明：本块由发版链路自动生成（scripts/auto-release.js → scripts/desktop-docs.js），换版自动更新，不用手改。');
  rows.push('本块是唯一权威：正文里出现的旧版本号、旧哈希属于当时的历史记录，一律以本块为准。');
  rows.push('');

  if (kind === 'nav') {
    /* 导航：只解决「东西在哪」，不重复讲改动和发布流程 */
    rows.push('一、桌面四个夹子分别装什么');
    const pkgDesc = [setup && 'Setup x64', zip && '免安装 x64', setupArm && 'Setup arm64', zipArm && '免安装 arm64'].filter(Boolean).join(' / ') || '暂无 Windows 包';
    rows.push('  鸿汇影·客户成品_' + v + '   ' + pkgDesc + ' + HAP，只放成品');
    rows.push('  鸿汇影·开发端_' + v + '     开发端 exe、签名密钥、快捷方式脚本，不下发');
    rows.push('  鸿汇影·文档资料          本文件、开发端说明、发布手册（三份都由发版自动刷新）');
    rows.push('  鸿汇影·历史归档          旧版本整夹留存，需要回退时取用');
    rows.push('  鸿汇影项目\\             体检表、排期表、台账、备份、待上架材料');
    rows.push('');
    rows.push('二、当前产物指纹');
    rows.push('  Setup x64   ' + size(setup) + '  sha256 ' + hash(setup));
    rows.push('  免安装 x64   ' + size(zip) + '  sha256 ' + hash(zip));
    rows.push('  Setup arm64 ' + size(setupArm) + '  sha256 ' + hash(setupArm));
    rows.push('  免安装 arm64 ' + size(zipArm) + '  sha256 ' + hash(zipArm));
    rows.push('  客户 HAP   ' + size(hap) + '  sha256 ' + hash(hap));
    rows.push('  开发端 exe ' + size(dev) + '  sha256 ' + hash(dev));
    rows.push('  开发端 HAP ' + size(devHap) + '  sha256 ' + hash(devHap) + '（仅本机）');
    rows.push('');
    rows.push('三、鸿汇影项目\\ 里的资料（自动扫描，最新在前）');
    const mats = projectMaterials(desktop, 10);
    if (mats) {
      if (mats.length) mats.forEach(m => rows.push(m));
      else rows.push('  目录为空');
    } else {
      rows.push('  未找到「' + path.join(desktop, '鸿汇影项目') + '」目录');
    }
    rows.push('  说明：只列根目录的 md/xlsx/txt/csv，按修改时间倒序；备份\\ 与归档\\ 不展开。');
    rows.push('');
    rows.push('四、客户从哪下载');
    if (ep.base) {
      rows.push('  稳定源：' + ep.base + '/?' + ep.query.replace(/^\?/, ''));
      rows.push('  安装包 ' + ep.base + '/honghub/' + v + '/desktop-setup.exe' + ep.query);
      rows.push('  鸿蒙HAP ' + ep.base + '/honghub/' + v + '/HongHubMovie.hap' + ep.query);
      rows.push('  客户应用页与 6 个外链 kh-*.js 同目录发布，缺一个就是空壳；无 sharecode 返回 403 是门禁，不是故障。');
    } else {
      rows.push('  正式下发端点未配置，先看 server/public-endpoint.json；本机隧道只作联调，不作分发依据。');
    }
    rows.push('');
    rows.push('五、想核对文件有没有被改动');
    rows.push('  certutil -hashfile "文件名" SHA256');
    rows.push('  与本块 sha256 一致即为同一份文件；不一致先怀疑下载不完整，再怀疑被替换。');
  }

  if (kind === 'update') {
    /* 更新说明：只解决「这版跟上一版差在哪」 */
    rows.push('一、本版改了什么');
    const notes = releaseNotes(VER);
    if (notes.length) notes.forEach((n, i) => rows.push('  ' + (i + 1) + '. ' + n));
    else rows.push('  scripts/release-notes.json 里没有登记 ' + v + ' 的改动，以产物指纹与门禁结果为准。');
    rows.push('');
    rows.push('二、本版产物指纹（与上一版对比看这里）');
    rows.push('  Setup x64   ' + size(setup) + '  sha256 ' + hash(setup));
    rows.push('  免安装 x64   ' + size(zip) + '  sha256 ' + hash(zip));
    rows.push('  Setup arm64 ' + size(setupArm) + '  sha256 ' + hash(setupArm));
    rows.push('  免安装 arm64 ' + size(zipArm) + '  sha256 ' + hash(zipArm));
    rows.push('  客户 HAP   ' + size(hap) + '  sha256 ' + hash(hap));
    rows.push('  开发端 exe ' + size(dev) + '  sha256 ' + hash(dev));
    rows.push('  开发端 HAP ' + size(devHap) + '  sha256 ' + hash(devHap) + '（仅本机，不下发）');
    rows.push('');
    rows.push('三、安装与覆盖');
    rows.push('  Windows：直接装新版覆盖即可，配置与媒体库索引保留在用户目录，不会被覆盖清空。');
    rows.push('  鸿蒙：签名链为 OpenHarmony 官方发布证书链（official-openharmony），与旧版同链可直接覆盖；');
    rows.push('        装过 v1.7.45 及更早自签版本的设备需先卸载再装。');
    rows.push('  真机状态：1.7.117 已在 192.168.1.9（OpenHarmony 6.1.0.35 / x86_64 / API11 · high 档 · 源清单 v41）');
    rows.push('        实机启动与直播播放正常；中枢上报、邮箱展示、档位/客户代号待局域网链路放行后复验，换设备以 hdc list targets 为准。');
    rows.push('');
    rows.push('四、已知未修');
    rows.push('  投屏面板设备名仍显示「未命名设备」：设备到 PC 的 TCP 9911 被 Windows 防火墙拦住（需管理员放行），');
    rows.push('  UDP 发现正常。放行命令见发布手册「已知故障」一节。');
  }

  if (kind === 'publish') {
    /* 发布手册：只解决「怎么传、怎么验、怎么退」 */
    rows.push('一、上传前先跑三个门禁（全过再传，别靠肉眼）');
    rows.push('  node scripts\\doctor.js            环境与依赖（ERR 必须为 0）');
    rows.push('  node scripts\\prebuild-check.js    出包前置 22 项');
    rows.push('  node scripts\\check-artifacts.js   产物一致性（16 项，含 HAP 与 archs.json 对齐）');
    rows.push('');
    rows.push('二、上传');
    if (ep.base) {
      rows.push('  1) node scripts\\build-archs.js      按架构重写 latest.yml / latest-arm64.yml');
      rows.push('  2) node scripts\\auto-release.js     回灌 dist/public、镜像站、桌面四夹并重算 sha256');
      rows.push('  3) 站点侧：' + ep.base);
      rows.push('     路径约定 /honghub/' + v + '/，需同时存在 desktop-setup.exe、HongHubMovie.hap、');
      rows.push('     honghub-desktop-' + VER + '-win.bin；remote-manifest.json 放站点根。');
      rows.push('  4) 传完用浏览器无痕窗口打开一次，确认 403/404 不是自己漏传。');
    } else {
      rows.push('  正式端点未配置（server/public-endpoint.json），先补 baseUrl 与 shareQuery 再发。');
    }
    rows.push('');
    rows.push('三、上传后验收');
    rows.push('  node scripts\\check-artifacts.js     确认回灌后仍 16 项全过');
    rows.push('  certutil -hashfile 与下方指纹逐个对齐');
    rows.push('  Setup x64   ' + size(setup) + '  sha256 ' + hash(setup));
    rows.push('  Setup arm64 ' + size(setupArm) + '  sha256 ' + hash(setupArm));
    rows.push('  免安装 x64   ' + size(zip) + '  sha256 ' + hash(zip));
    rows.push('  免安装 arm64 ' + size(zipArm) + '  sha256 ' + hash(zipArm));
    rows.push('  客户 HAP   ' + size(hap) + '  sha256 ' + hash(hap));
    rows.push('');
    rows.push('四、出问题怎么退');
    rows.push('  桌面端：把上一版 exe/zip 从「鸿汇影·历史归档」取回重发即可，用户覆盖安装；');
    rows.push('          latest.yml 同步改回上一版体积与哈希，否则自动更新会把用户又拉回坏版本。');
    rows.push('  鸿蒙：同签名链可覆盖降级安装；跨大版本降级失败时先卸载再装。');
    rows.push('');
    rows.push('五、已知故障与处置');
    rows.push('  投屏面板「未命名设备」：设备侧 TCP 连不上 PC 9911。管理员执行一次');
    rows.push('    netsh advfirewall firewall add rule name="HongHub-DLNA-9911" dir=in action=allow protocol=TCP localport=9911 profile=any');
    rows.push('  自动更新不触发：先确认 latest.yml 与 latest-arm64.yml 指向的体积和实际包一致（架构别串）。');
    rows.push('  本机文件播不了：1.7.116 起走内置流服务，若仍报 URL safety check，说明包是旧版。');
  }

  rows.push('');
  rows.push('生成时间：' + new Date().toISOString().slice(0, 10));
  return [BEGIN, ...rows, END].join('\r\n');
}

function applyToDoc(file, block, meta) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return false; }
  const before = text;
  /* 1) 先剥掉旧块（不管它落在哪），保证块永远只出现一次、且固定在标题下方 */
  let stripped = text;
  for (let guard = 0; guard < 5; guard += 1) {
    const bi = stripped.indexOf(BEGIN);
    const ei = stripped.indexOf(END);
    if (bi < 0 || ei < bi) break;
    let tail = stripped.slice(ei + END.length);
    stripped = stripped.slice(0, bi) + tail.replace(/^\r?\n/, '');
  }
  /* 2) 标题行里的版本号跟着换版走（文档开头的 (v1.7.46 / #1000160) 不再是死数字） */
  if (meta && meta.VER) {
    stripped = stripped.replace(/(v\d+\.\d+\.\d+ \/ #\d+)/, 'v' + meta.VER + ' / #' + meta.CODE);
  }
  /* 3) 块固定在「第一行真正有内容的标题」之后（跳过 ====/---- 这类装饰线），
        插入前把正文残留空行归一，保证反复跑不产生多余空行 */
  let off = 0;
  let cut = 0;
  const lines = stripped.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    off += raw.length + 1;
    if (/[0-9A-Za-z\u4e00-\u9fa5]/.test(raw.replace(/\r$/, ''))) { cut = off; break; }
  }
  if (!cut) cut = stripped.indexOf('\n') + 1;
  const tail = stripped.slice(cut).replace(/^(?:\r?\n)+/, '');
  const next = stripped.slice(0, cut) + block.replace(/\r?\n/g, '\r\n') + '\r\n\r\n' + tail;
  if (next !== before) { fs.writeFileSync(file, next, 'utf8'); return true; }
  return false;
}

function refresh(opts) {
  const o = Object.assign({
    desktop: path.join(os.homedir(), 'Desktop'),
    dist: path.join(__dirname, '..', 'dist'),
    dry: false,
  }, opts || {});
  const manifest = JSON.parse(fs.readFileSync(path.join(o.dist, 'remote-manifest.json'), 'utf8'));
  const VER = o.version || String(manifest.versionName || '');
  const CODE = o.versionCode || manifest.versionCode;
  const docDir = path.join(o.desktop, '鸿汇影·文档资料');
  const changed = [];
  if (!o.dry) fs.mkdirSync(docDir, { recursive: true });
  DOC_NAMES.forEach((name, idx) => {
    const kind = DOC_KINDS[idx] || 'nav';
    const block = buildBlock({ VER, CODE, desktop: o.desktop, dist: o.dist }, kind);
    const f = path.join(docDir, name);
    if (o.dry) { console.log('  [预演] 将刷新 ' + name + '（' + kind + '）'); return; }
    if (!fs.existsSync(f)) {
      fs.writeFileSync(f, '鸿汇影 · ' + name.replace(/^鸿汇影·|\.txt$/g, '') + '（自动维护）\r\n' + block + '\r\n', 'utf8');
      changed.push(name + '(新建)');
      return;
    }
    if (applyToDoc(f, block, { VER, CODE })) changed.push(name);
  });
  console.log('  桌面资料：' + (changed.length ? '已刷新 ' + changed.join('、') : '已是当前版本，无需改动') + '（v' + VER + '）');

  // 交付索引同批重写：一~四段自动，五、已知未闭环 人工区原样保留
  try {
    require(path.join(__dirname, 'desktop-handover.js'))
      .generate({ desktop: o.desktop, dist: o.dist, version: VER, versionCode: CODE, dry: o.dry });
  } catch (e) {
    console.log('  交付索引：跳过（' + e.message + '）');
  }
  return changed;
}

module.exports = { refresh, buildBlock, DOC_NAMES, DOC_KINDS, releaseNotes };

if (require.main === module) {
  try {
    refresh({ dry: process.argv.includes('--dry') });
  } catch (e) {
    console.error('桌面资料刷新失败：' + e.message);
    process.exit(1);
  }
}
