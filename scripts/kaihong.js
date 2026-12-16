#!/usr/bin/env node
'use strict';
/* 开鸿签名「不用记」入口。
   用法：
     node scripts/kaihong.js            查状态（默认）
     node scripts/kaihong.js status     同上
     node scripts/kaihong.js sign       签正式包（release 链，缺件会说清缺什么）
     node scripts/kaihong.js sign-dev   签调试侧载包（kaihong 链，包名临时借 com.kaihong.movie）

   设计目标：把「哪条链能用、缺什么、下一步做什么」直接打出来，不依赖人记住命令与文件位置。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SIGN = path.join(ROOT, 'harmony', 'signing');
const KEYS = path.join(SIGN, 'keys-kaihong');
const PY = path.join(SIGN, 'resign_hap.py');
const DIST = path.join(ROOT, 'dist');
const VERIFY_DIR = 'C:\\Users\\admin\\Desktop\\鸿汇影项目\\验证';

const PYTHON = process.env.PYTHON_BIN || 'python';
const TOOLCHAIN = process.env.OH_TOOLCHAIN ||
  'C:\\Users\\admin\\Desktop\\软件开发工具\\command-line-tools';
const JAR = path.join(TOOLCHAIN, 'sdk', '26.0.1', 'toolchains', 'lib', 'hap-sign-tool.jar');
const JAVA = path.join(TOOLCHAIN, 'tool', 'jre', 'bin', 'java.exe');

const C = {
  ok: (s) => '\x1b[32m' + s + '\x1b[0m',
  bad: (s) => '\x1b[31m' + s + '\x1b[0m',
  warn: (s) => '\x1b[33m' + s + '\x1b[0m',
  dim: (s) => '\x1b[90m' + s + '\x1b[0m',
  bold: (s) => '\x1b[1m' + s + '\x1b[0m',
};

function hr(t) {
  console.log('');
  console.log(C.bold('── ' + t + ' ' + '─'.repeat(Math.max(4, 46 - t.length * 2))));
}

function readEnvPwd() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return '';
  const m = /^KH_KAIHONG_PWD=(.*)$/m.exec(fs.readFileSync(p, 'utf8'));
  return m ? m[1].trim() : '';
}

/** 跑一次链自检，返回 {ok, lines, problems} */
function checkChain(chain, bundle) {
  const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' });
  if (bundle) env.KH_HAP_BUNDLE = bundle;
  const r = spawnSync(PYTHON, [PY, '--check', '--chain=' + chain], {
    cwd: ROOT, env, encoding: 'utf8',
  });
  const out = ((r.stdout || '') + (r.stderr || ''));
  const problems = out.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('✘'))
    .map((l) => l.replace(/^✘\s*/, ''));
  return { ok: problems.length === 0, problems, raw: out };
}

function hapInfo(file) {
  try {
    const buf = fs.readFileSync(file);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    return { size: buf.length, sha, mtime: fs.statSync(file).mtime };
  } catch (e) { return null; }
}

function status() {
  const pwd = readEnvPwd();
  console.log(C.bold('鸿汇影 · 开鸿签名状态'));
  console.log(C.dim('  ' + new Date().toLocaleString('zh-CN')));
  console.log(C.dim('  工程 ' + ROOT));

  hr('三条签名链');

  const official = checkChain('official');
  console.log('  ' + (official.ok ? C.ok('[可用]') : C.bad('[不可]')) + ' official' +
    C.dim('   SDK 公开密钥 · 只能自家设备装，客户机报「未知来源」'));

  const dbg = checkChain('kaihong', 'com.kaihong.movie');
  console.log('  ' + (dbg.ok ? C.ok('[可用]') : C.bad('[不可]')) + ' kaihong' +
    C.dim('   深开鸿平台证书 · 包名 com.kaihong.movie · 客户机认，需开发者模式'));
  if (!dbg.ok) dbg.problems.forEach((p) => console.log('         ' + C.bad('✘ ' + p)));

  const rel = checkChain('kaihong-release', 'com.kaihong.movie');
  console.log('  ' + (rel.ok ? C.ok('[可用]') : C.warn('[缺件]')) + ' kaihong-release' +
    C.dim(' 正式分发包 · 链当前绑定 com.kaihong.movie'));
  if (!rel.ok) rel.problems.forEach((p) => console.log('         ' + C.warn('✘ ' + p)));

  hr('证书有效期');
  const cerPath = path.join(KEYS, 'app.cer');
  if (fs.existsSync(cerPath)) {
    // 用 Git 自带 openssl 读到期日（比 keytool 输出好解析）
    const ssl = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
    let until = '';
    if (fs.existsSync(ssl)) {
      const r = spawnSync(ssl, ['x509', '-in', cerPath, '-noout', '-enddate'], { encoding: 'utf8' });
      const m = /notAfter=(.*)/.exec((r.stdout || ''));
      if (m) {
        const d = new Date(m[1].trim());
        if (!isNaN(d)) until = d.toISOString().slice(0, 10);
      }
    }
    console.log('  调试证书 app.cer   ' + (until ? C.ok('到 ' + until) : C.dim('已读到，有效期解析失败')));
  } else {
    console.log('  ' + C.bad('  调试证书 app.cer 不存在'));
  }
  const relCer = path.join(KEYS, 'app-release.cer');
  console.log('  正式证书 app-release.cer  ' +
    (fs.existsSync(relCer) ? C.ok('已就位') : C.warn('未就位')));

  hr('产物');
  const cands = [
    { f: path.join(DIST, 'HongHubMovie.hap'), tag: 'dist（客户版·自签）' },
    { f: path.join(VERIFY_DIR, '鸿汇影_1.7.149_开鸿平台签名_客户侧载.hap'), tag: '验证目录（平台调试签名）' },
  ];
  for (const c of cands) {
    const i = hapInfo(c.f);
    if (i) {
      console.log('  ' + C.dim(c.tag));
      console.log('    ' + path.basename(c.f) + '  ' + i.size.toLocaleString() + ' B  ' +
        i.mtime.toLocaleString('zh-CN') + '  ' + C.dim('sha256 ' + i.sha.slice(0, 16) + '…'));
    }
  }

  hr('下一步');
  if (!rel.ok && rel.problems.some((p) => p.includes('app-release.cer'))) {
    console.log('  只有一件事：申请 release 证书');
    console.log('  1) 把 ' + C.bold('harmony\\signing\\keys-kaihong\\com.honghub.harmony-release.csr'));
    console.log('     提交到 developer.kaihong.com');
    console.log('  2) 填表要点：包名 com.honghub.harmony · app-feature 选 ' + C.bold('hos_normal_app') +
      ' · 设备范围留空');
    console.log('  3) 拿到后：证书改名 app-release.cer、profile 改名 profile-release.p7b');
    console.log('     都放进 keys-kaihong\\ ，然后双击「开鸿·签正式包.cmd」');
  } else if (rel.ok) {
    console.log('  正式链已齐。双击「开鸿·签正式包.cmd」出包，或跑：node scripts\\kaihong.js sign');
  }
  if (!pwd) console.log('  ' + C.bad('注意：.env 里没有 KH_KAIHONG_PWD，签名会用不了自持私钥'));
  console.log('');
}

function signRelease() {
  const r = checkChain('kaihong-release', 'com.kaihong.movie');
  if (!r.ok) {
    console.log(C.bad('正式链还缺材料，先补齐再来：'));
    r.problems.forEach((p) => console.log('  ✘ ' + p));
    console.log('');
    console.log('缺 app-release.cer 就去 platform 申请，详见 桌面\\鸿汇影项目\\资料\\开鸿Release证书申请_2026-12-15.md');
    process.exitCode = 2;
    return;
  }
  runSign('kaihong-release', null, 'HongHubMovie.hap');
}

function signDev() {
  console.log(C.warn('调试包：包名临时借用 com.kaihong.movie，签完 app.json5 会自动复原'));
  runSign('kaihong', 'com.kaihong.movie', '鸿汇影_dev_开鸿平台签名.hap');
}

function runSign(chain, bundle, outName) {
  const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', KH_HAP_CHAIN: chain });
  if (bundle) env.KH_HAP_BUNDLE = bundle;
  const t0 = Date.now();
  const r = spawnSync(PYTHON, [PY], { cwd: ROOT, env, stdio: 'inherit' });
  if (r.status !== 0) {
    console.log(C.bad('签名失败（exit=' + r.status + '）'));
    process.exitCode = 3;
    return;
  }
  const out = path.join(DIST, 'HongHubMovie.hap');
  const i = hapInfo(out);
  console.log('');
  console.log(C.ok('签名完成') + C.dim('  用时 ' + Math.round((Date.now() - t0) / 1000) + 's'));
  if (i) console.log('  ' + out + '\n  ' + i.size.toLocaleString() + ' B · sha256 ' + i.sha);

  if (fs.existsSync(JAR) && fs.existsSync(JAVA)) {
    const v = spawnSync(JAVA, ['-jar', JAR, 'verify-app', '-inFile', out,
      '-outCertChain', path.join(require('os').tmpdir(), 'v.cer'),
      '-outProfile', path.join(require('os').tmpdir(), 'v.p7b')], { encoding: 'utf8' });
    const t = ((v.stdout || '') + (v.stderr || ''));
    const okv = /verify-app success/.test(t);
    const pt = (/profile type is:\s*(\w+)/.exec(t) || [])[1] || '?';
    console.log('  ' + (okv ? C.ok('验签通过') : C.bad('验签失败')) + C.dim(' · profile type=' + pt));
    if (!okv) console.log(C.dim(t.split(/\r?\n/).slice(-8).join('\n')));
  }
  if (outName && outName !== 'HongHubMovie.hap' && fs.existsSync(out)) {
    fs.mkdirSync(VERIFY_DIR, { recursive: true });
    const tgt = path.join(VERIFY_DIR, outName);
    fs.copyFileSync(out, tgt);
    console.log('  已复制到 ' + tgt);
  }
}

const cmd = (process.argv[2] || 'status').toLowerCase();
if (cmd === 'status' || cmd === 'check') status();
else if (cmd === 'sign') signRelease();
else if (cmd === 'sign-dev' || cmd === 'signdev') signDev();
else {
  console.log('用法：node scripts/kaihong.js [status|sign|sign-dev]');
  process.exitCode = 1;
}