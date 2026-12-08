/* 交付索引自动生成（scripts/desktop-handover.js）
   目的：把「桌面\鸿汇影项目\鸿汇影·交付索引_日期.md」从手写改成发版自动重写。
   规则：
     一 ~ 四 段从磁盘实况 + remote-manifest + release-notes 生成，每次发版重写；
     五、已知未闭环 是人工维护区，生成时原样搬过来，脚本不覆盖内容；
     旧索引搬进 备份\交付索引历史\，不删除任何东西。
   用法：
     node scripts\desktop-handover.js            # 生成/更新今天的索引
     node scripts\desktop-handover.js --dry      # 只打印将要写什么，不落盘
   产物：
     桌面\鸿汇影项目\鸿汇影·交付索引_YYYY-MM-DD.md
*/

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const MAX_HASH_BYTES = 300 * 1024 * 1024; // 超过就不实时算，交给 .sha256 附属文件
const KEEP_SECTION = '## 五、已知未闭环';

const nf = (n) => Number(n).toLocaleString('en-US');
const today = () => {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function hash8(file, size) {
  // 优先读同名 .sha256 附属文件，避免重复计算大包
  try {
    const t = fs.readFileSync(file + '.sha256', 'utf8').trim();
    const m = t.match(/[a-f0-9]{64}/i);
    if (m) return m[0].slice(0, 8);
  } catch (e) { /* 没有附属文件就走实时计算 */ }
  if (size > MAX_HASH_BYTES) return '—';
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex').slice(0, 8);
}

function listFiles(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
  return ents
    .filter((e) => e.isFile() && !/\.sha256$/i.test(e.name) && !/^\./.test(e.name))
    .map((e) => {
      const p = path.join(dir, e.name);
      const st = fs.statSync(p);
      return { name: e.name, p, size: st.size, mtime: st.mtime };
    })
    .sort((a, b) => b.size - a.size || a.name.localeCompare(b.name, 'zh'));
}

function subdirSummary(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return []; }
  return ents
    .filter((e) => e.isDirectory() && !/^\./.test(e.name))
    .map((e) => {
      const p = path.join(dir, e.name);
      let count = 0;
      let bytes = 0;
      const walk = (d) => {
        let list;
        try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (err) { return; }
        for (const it of list) {
          const q = path.join(d, it.name);
          if (it.isDirectory()) walk(q);
          else { count += 1; try { bytes += fs.statSync(q).size; } catch (err) { /* 跳过无权限 */ } }
        }
      };
      walk(p);
      return { name: e.name, count, bytes };
    });
}

function folderBlock(title, note, dir) {
  const rows = [];
  rows.push('### ' + title);
  if (note) rows.push(note);
  rows.push('');
  const files = listFiles(dir);
  if (!files) {
    rows.push('> 目录不存在：`' + dir + '`');
    rows.push('');
    return rows;
  }
  if (!files.length) {
    rows.push('> 目录为空');
    rows.push('');
    return rows;
  }
  rows.push('| 文件 | 体积 | sha256 前 8 |');
  rows.push('|---|---|---|');
  for (const f of files) {
    rows.push('| ' + f.name + ' | ' + nf(f.size) + ' B | ' + hash8(f.p, f.size) + ' |');
  }
  const subs = subdirSummary(dir);
  if (subs.length) {
    const desc = subs.map((s) => s.name + '\\（' + s.count + ' 文件 / ' + (s.bytes / 1048576).toFixed(1) + ' MB）');
    rows.push('');
    rows.push('子目录：' + desc.join('、') + '。');
  }
  rows.push('');
  return rows;
}

function projectBlock(dir) {
  const rows = [];
  rows.push('### 根目录的资料与台账（按修改时间倒序）');
  rows.push('');
  let files = [];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(md|xlsx|txt|csv)$/i.test(e.name))
      .filter((e) => !/^鸿汇影·交付索引_/.test(e.name)) // 不把索引自身列进去
      .map((e) => {
        const p = path.join(dir, e.name);
        const st = fs.statSync(p);
        return { name: e.name, size: st.size, mtime: st.mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch (e) {
    rows.push('> 目录不存在：`' + dir + '`');
    rows.push('');
    return rows;
  }
  if (!files.length) {
    rows.push('> 暂无资料');
  } else {
    rows.push('| 文件 | 大小 | 更新时间 |');
    rows.push('|---|---|---|');
    for (const f of files) {
      const d = f.mtime.toISOString().slice(0, 10);
      rows.push('| ' + f.name + ' | ' + Math.max(1, Math.round(f.size / 1024)) + ' KB | ' + d + ' |');
    }
  }
  rows.push('');
  rows.push('`备份\\` 存历次改前副本，`归档\\` 存整夹旧版本，脚本不展开、不改动。');
  const subs = subdirSummary(dir).filter((s) => !/^(备份|归档)$/.test(s.name));
  if (subs.length) {
    rows.push('');
    rows.push('子目录：' + subs.map((s) => s.name + '\\（' + s.count + ' 文件 / ' + (s.bytes / 1048576).toFixed(1) + ' MB）').join('、') + '。');
  }
  rows.push('');
  return rows;
}

function endpoint() {
  try {
    const ep = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'public-endpoint.json'), 'utf8'));
    if (ep && ep.baseUrl) return { base: ep.baseUrl.replace(/\/$/, ''), query: ep.shareQuery || '' };
  } catch (e) { /* 端点缺失时下面给提示 */ }
  return { base: '', query: '' };
}

function releaseNotes(ver) {
  try {
    const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'release-notes.json'), 'utf8'));
    const v = all[ver];
    return Array.isArray(v) ? v : [];
  } catch (e) {
    return [];
  }
}

function manifest(dist) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dist, 'remote-manifest.json'), 'utf8'));
  } catch (e) {}
  // 兜底：本地没跑过 site-publish 时，dist/remote-manifest.json 不存在，
  // 直接读 server/manifest.json 的 release.latest，避免写出 v0.0.0
  try {
    const sm = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'manifest.json'), 'utf8'));
    const r = sm.release || {};
    const l = r.latest || {};
    return { versionName: l.versionName, versionCode: l.versionCode };
  } catch (e) {
    return {};
  }
}

/* 把上一版索引里的人工段落原样搬过来（只搬，不改） */
function keepSection(file) {
  if (!file || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const i = text.indexOf(KEEP_SECTION);
  if (i < 0) return null;
  const rest = text.slice(i + KEEP_SECTION.length);
  const j = rest.search(/\n##\s/);
  return (j < 0 ? KEEP_SECTION + rest : KEEP_SECTION + rest.slice(0, j)).replace(/\s+$/, '');
}

function build(opts) {
  const o = opts || {};
  const desktop = o.desktop || path.join(os.homedir(), 'Desktop');
  const dist = o.dist || path.join(ROOT, 'dist');
  const m = manifest(dist);
  const VER = String(o.version || m.versionName || '0.0.0');
  const CODE = o.versionCode || m.versionCode || '—';
  const v = 'v' + VER;
  const stamp = today();

  const projectDir = path.join(desktop, '鸿汇影项目');
  const rows = [];

  rows.push('# 鸿汇影 · 交付索引（' + stamp + ' · ' + v + ' / #' + CODE + '）');
  rows.push('');
  rows.push('> 本文件由 `scripts\\desktop-handover.js` 自动生成：一 ~ 四 段每次发版按磁盘实况重写，**不要手改**；');
  rows.push('> 「五、已知未闭环」是人工维护区，脚本原样保留，可以直接编辑。');
  rows.push('> 成品全部收在 鸿汇影项目\\交付\\ 下的夹子里，资料与表在 `' + projectDir + '\\`。');
  rows.push('> 产物的权威指纹以各夹内 `.sha256` 与《文件导航》自动块为准，本索引只做位置与指纹对照。');
  rows.push('');
  rows.push('---');
  rows.push('');

  /* 一、交付六个夹子（12-08 起全部收在 交付\ 下） */
  rows.push('## 一、交付六个夹子');
  rows.push('');
  rows.push(...folderBlock(
    '1. 交付\\桌面端\\鸿汇影·客户成品_' + v + '\\',
    '只放客户能直接用的成品，不含开发端与运维界面。',
    path.join(projectDir, '交付', '桌面端', '鸿汇影·客户成品_' + v)
  ));
  rows.push(...folderBlock(
    '2. 交付\\桌面端\\鸿汇影·开发端_' + v + '\\',
    '开发端 exe、签名密钥、快捷方式脚本，**整夹不下发**；密钥只在这里和工程目录。',
    path.join(projectDir, '交付', '桌面端', '鸿汇影·开发端_' + v)
  ));
  rows.push(...folderBlock(
    '3. 交付\\桌面端\\鸿汇影·私发_' + v + '\\',
    '私发对象单独取用，与客户夹同一批产物。',
    path.join(projectDir, '交付', '桌面端', '鸿汇影·私发_' + v)
  ));
  rows.push(...folderBlock(
    '4. 交付\\待上架\\鸿汇影·商店版_' + v + '\\',
    '商店版 HAP 与上架材料（元数据、协议、隐私、截图）。',
    path.join(projectDir, '交付', '待上架', '鸿汇影·商店版_' + v)
  ));
  rows.push(...folderBlock(
    '5. 交付\\开鸿端\\',
    '开鸿侧 HAP（开发端 / 面板入口壳）与开发运维一体包。',
    path.join(projectDir, '交付', '开鸿端')
  ));
  rows.push(...folderBlock(
    '6. 交付\\HAP下发\\',
    '直接发给设备方的 HAP（客户版 / 开发端）。',
    path.join(projectDir, '交付', 'HAP下发')
  ));

  /* 二、项目目录 */
  rows.push('## 二、鸿汇影项目\\');
  rows.push('');
  rows.push(...projectBlock(projectDir));

  /* 三、下发渠道 */
  const ep = endpoint();
  rows.push('## 三、下发渠道');
  rows.push('');
  if (ep.base) {
    rows.push('- 稳定源：`' + ep.base + '/' + ep.query + '`');
    rows.push('- 安装包：`' + ep.base + '/honghub/' + v + '/desktop-setup.exe' + ep.query + '`');
    rows.push('- 鸿蒙 HAP：`' + ep.base + '/honghub/' + v + '/HongHubMovie.hap' + ep.query + '`');
    rows.push('- 更新清单：`' + ep.base + '/remote-manifest.json' + ep.query + '`');
  } else {
    rows.push('- 正式端点未配置，先补 `server\\public-endpoint.json` 的 baseUrl 与 shareQuery。');
  }
  rows.push('- 本机中枢：`server\\server.js`，默认 `127.0.0.1:8787`；局域网需 `KH_HOST=0.0.0.0` + 访问口令。');
  rows.push('- 开鸿侧中枢：`127.0.0.1:18887`（一体包启动脚本、面板壳 HAP、开鸿开发端 HAP 均按此出包）；Windows 桌面端仍 `8787`。');
  rows.push('- 无 `sharecode` 返回 403 是门禁，不是故障。');
  rows.push('');

  /* 四、本版改了什么 */
  rows.push('## 四、' + v + ' 这轮改了什么');
  rows.push('');
  const notes = releaseNotes(VER);
  if (notes.length) {
    notes.forEach((n, i) => rows.push((i + 1) + '. ' + n));
  } else {
    rows.push('`scripts\\release-notes.json` 里没有登记 ' + v + ' 的改动，以产物指纹与门禁结果为准。');
  }
  rows.push('');

  /* 五、人工区 */
  const prev = keepSection(o.prevFile);
  rows.push(prev || [
    KEEP_SECTION,
    '',
    '| 项 | 状态 | 说明 |',
    '|---|---|---|',
    '| （待补） | 待补 | 首次自动生成，本条留给人工维护，脚本不会覆盖。 |',
  ].join('\n'));
  rows.push('');

  return { text: rows.join('\n'), VER, CODE, projectDir, stamp };
}

function generate(opts) {
  const o = opts || {};
  const desktop = o.desktop || path.join(os.homedir(), 'Desktop');
  const dry = !!o.dry;
  const projectDir = path.join(desktop, '鸿汇影项目');

  // 找现有索引：优先用调用方指定的，否则取目录里最新的一份
  let prevFile = o.prevFile;
  if (!prevFile) {
    try {
      const cands = fs.readdirSync(projectDir)
        .filter((n) => /^鸿汇影·交付索引_.*\.md$/.test(n))
        .map((n) => path.join(projectDir, n))
        .sort((a, b) => fs.statSync(b).mtime - fs.statSync(a).mtime);
      prevFile = cands[0];
    } catch (e) { prevFile = null; }
  }

  const built = build({ desktop, dist: o.dist, version: o.version, versionCode: o.versionCode, prevFile });
  const target = path.join(projectDir, '鸿汇影·交付索引_' + built.stamp + '.md');

  if (dry) {
    console.log('  [预演] 将写入 ' + target + '（' + built.text.length + ' 字符，源索引：' + (prevFile || '无') + '）');
    return { target, changed: true, dry: true };
  }

  fs.mkdirSync(projectDir, { recursive: true });

  // 同日重跑：先把旧内容备份，再覆盖
  if (fs.existsSync(target)) {
    const old = fs.readFileSync(target, 'utf8');
    if (old !== built.text) {
      const histDir = path.join(projectDir, '备份', '交付索引历史');
      fs.mkdirSync(histDir, { recursive: true });
      const hhmm = new Date().toTimeString().slice(0, 5).replace(':', '');
      const bak = path.join(histDir, '鸿汇影·交付索引_' + built.stamp + '_bak-' + hhmm + '.md');
      fs.copyFileSync(target, bak);
    }
  }

  fs.writeFileSync(target, built.text, 'utf8');

  // 只保留最新一份在根目录，旧日期的搬进 备份\交付索引历史\
  let moved = 0;
  const histDir = path.join(projectDir, '备份', '交付索引历史');
  try {
    const old = fs.readdirSync(projectDir)
      .filter((n) => /^鸿汇影·交付索引_.*\.md$/.test(n))
      .map((n) => path.join(projectDir, n))
      .filter((p) => path.resolve(p) !== path.resolve(target));
    if (old.length) {
      fs.mkdirSync(histDir, { recursive: true });
      for (const p of old) {
        const dest = path.join(histDir, path.basename(p));
        if (!fs.existsSync(dest)) { fs.renameSync(p, dest); moved += 1; }
      }
    }
  } catch (e) { /* 归档失败不影响索引本身 */ }

  console.log('  交付索引：已写入 ' + path.basename(target)
    + '（v' + built.VER + ' / #' + built.CODE + '）'
    + (moved ? '，旧索引 ' + moved + ' 份移入 备份\\交付索引历史\\' : ''));
  return { target, changed: true, moved };
}

module.exports = { generate, build };

if (require.main === module) {
  try {
    generate({ dry: process.argv.includes('--dry') });
  } catch (e) {
    console.error('交付索引生成失败：' + e.message);
    process.exit(1);
  }
}
