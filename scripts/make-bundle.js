#!/usr/bin/env node
/* 离线代码兜底包（git bundle）
 *
 * 为什么要有：开发机 push 到 GitHub 时常被墙，一旦远端不可达、本地仓库又只有这一份，
 * 版本就只剩「本机磁盘上的工作区」可依赖。bundle 是一个单文件的完整仓库快照，
 * 换机器 / 断网时 `git clone D:\honghub-<ver>.bundle <目录>` 就能拿回全部历史（含当前 HEAD）。
 *
 * 用法：
 *   node scripts/make-bundle.js                 # 版本号取 package.json
 *   node scripts/make-bundle.js 1.7.190         # 指定版本号
 *   node scripts/make-bundle.js --no-archive    # 不归档旧 bundle
 *
 * 产物：
 *   D:\honghub-<ver>.bundle      完整历史（HEAD + main 两个 ref，clone 后自动 checkout）
 *   D:\honghub-bundles.txt       追加一行：时间 / 版本 / commit / 大小 / sha256
 *   D:\鸿汇影归档\bundle\        最近 3 份之外的旧 bundle 移到这里
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = 'D:\\';
const KEEP = 3;
const ARCHIVE_DIR = path.join('D:\\', '鸿汇影归档', 'bundle');
const LIST = path.join(OUT_DIR, 'honghub-bundles.txt');

function sh(args, opts) {
  return execFileSync('git', args, Object.assign({ cwd: ROOT, encoding: 'utf8' }, opts || {})).trim();
}

function main() {
  const argv = process.argv.slice(2);
  const noArchive = argv.includes('--no-archive');
  const verArg = argv.find((a) => !a.startsWith('--'));
  let ver = verArg;
  if (!ver) {
    try { ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; }
    catch (e) { ver = 'dev'; }
  }
  const head = sh(['rev-parse', '--short', 'HEAD']);
  const branch = sh(['rev-parse', '--abbrev-ref', 'HEAD']);
  const out = path.join(OUT_DIR, 'honghub-' + ver + '.bundle');

  if (fs.existsSync(out)) fs.unlinkSync(out);
  /* 同时打包 HEAD 与当前分支：只写 refs/heads/main 时，clone 会因为远端 HEAD 指向 master 而不 checkout */
  sh(['bundle', 'create', out, 'HEAD', branch]);
  /* git bundle verify 把结论写在 stderr，退出码才是权威判据 */
  const v = require('child_process').spawnSync('git', ['bundle', 'verify', out], { cwd: ROOT, encoding: 'utf8' });
  if (v.status !== 0) throw new Error('bundle verify 未通过：' + String(v.stderr || v.stdout || '').trim());

  const buf = fs.readFileSync(out);
  const sha = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
  const mb = (buf.length / 1048576).toFixed(2);
  const line = [new Date().toISOString(), 'v' + ver, head, mb + 'MB', sha].join(' | ');
  fs.appendFileSync(LIST, line + '\n', 'utf8');

  let archived = [];
  if (!noArchive) {
    const all = fs.readdirSync(OUT_DIR)
      .filter((f) => /^honghub-.*\.bundle$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(OUT_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    all.slice(KEEP).forEach((x) => {
      fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
      const dst = path.join(ARCHIVE_DIR, x.f);
      try { fs.renameSync(path.join(OUT_DIR, x.f), dst); archived.push(x.f); } catch (e) {}
    });
  }

  console.log('[bundle] ' + out);
  console.log('[bundle] 版本 v' + ver + ' · commit ' + head + ' · ' + mb + 'MB');
  console.log('[bundle] sha256 ' + sha);
  console.log('[bundle] 校验通过（完整历史，clone 后自动 checkout ' + branch + '）');
  if (archived.length) console.log('[bundle] 旧包归档 ' + archived.join('、') + ' → ' + ARCHIVE_DIR);
  console.log('[bundle] 恢复方式：git clone "' + out + '" honghub-restore');
}

try { main(); } catch (e) { console.error('[bundle] 失败：' + (e && e.message || e)); process.exit(1); }
