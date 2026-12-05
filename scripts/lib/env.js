'use strict';
/* 轻量 .env 读取：不引入 dotenv，避免为一段配置增加运行时依赖。 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

/* .env 定位：显式文件 > 本仓库 .env > 同级/邻居 HongHubMovie 工程 .env。
   签名口令 OH_KEY_PWD 一直放在深开鸿工程里，构建脚本却在桌面工程里，
   只认 ROOT/.env 会让每次出包都卡在「缺少 OH_KEY_PWD」。 */
function envCandidates() {
  const home = os.homedir();
  /* KH_ENV_FILE 显式指定优先级最高：跨平台机器上不再依赖 WorkBuddy 的目录布局。 */
  const list = [];
  if (process.env.KH_ENV_FILE) list.push(process.env.KH_ENV_FILE);
  list.push(path.join(ROOT, '.env'), path.join(ROOT, '..', 'HongHubMovie', '.env'));
  try {
    for (const d of fs.readdirSync(path.join(home, 'WorkBuddy')) .sort().reverse()) {
      list.push(path.join(home, 'WorkBuddy', d, 'HongHubMovie', '.env'));
    }
  } catch (e) { /* 无 WorkBuddy 目录时忽略 */ }
  list.push(path.join(home, 'Desktop', 'HongHubMovie', '.env'));
  return list;
}

function loadEnv(file) {
  if (!file) {
    const found = envCandidates().find(p => fs.existsSync(p));
    if (!found) return {};
    file = found;
  }
  const p = file;
  const out = {};
  if (!fs.existsSync(p)) return out;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    const k = s.slice(0, i).trim();
    let v = s.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (k) out[k] = v;
  }
  return out;
}

// 环境变量优先于 .env，命令行注入不会被本地文件覆盖
function apply(file) {
  const e = loadEnv(file);
  for (const k of Object.keys(e)) if (process.env[k] === undefined) process.env[k] = e[k];
  return e;
}

// 定位 hdc：显式 KH_HDC > PATH > 已安装 SDK 的 toolchains。
// 深开鸿 SDK 自带 hdc.exe，但默认不加入 PATH；只找 PATH 会误报「未安装」。
function findHdc() {
  const win = process.platform === 'win32';
  const exe = win ? 'hdc.exe' : 'hdc';
  const explicit = process.env.KH_HDC;
  if (explicit) return fs.existsSync(explicit) ? explicit : explicit;
  const probe = spawnSync(win ? 'where' : 'which', [exe], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (!probe.error && probe.status === 0 && String(probe.stdout || '').trim()) return exe;
  const home = os.homedir();
  const bases = [
    process.env.OH_SDK_HOME, process.env.OHOS_SDK_HOME, process.env.HOS_SDK_HOME,
    process.env.OH_TOOLCHAIN,
    path.join(home, 'Desktop', 'command-line-tools'),
    path.join(home, 'command-line-tools'),
    path.join('/opt', 'ohos', 'command-line-tools'),
    path.join(ROOT, '..', 'command-line-tools'),
    path.join(home, 'AppData', 'Local', 'Huawei', 'Sdk', 'command-line-tools'),
    path.join(home, 'AppData', 'Local', 'OpenHarmony', 'Sdk'),
    path.join(home, 'OpenHarmony', 'Sdk')
  ].filter(Boolean);
  for (const base of bases) {
    const sdkDir = path.join(base, 'sdk');
    let versions = [];
    try { versions = fs.readdirSync(sdkDir); } catch (e) { /* 无 sdk/ 分层 */ }
    // 高版本优先
    for (const v of versions.sort().reverse()) {
      const p = path.join(sdkDir, v, 'toolchains', exe);
      if (fs.existsSync(p)) return p;
    }
    for (const p of [path.join(base, 'toolchains', exe), path.join(sdkDir, 'toolchains', exe)]) {
      if (fs.existsSync(p)) return p;
    }
  }
  return exe; // 回落为命令名，由调用方明确报 SKIP，绝不假装可用
}

/* 定位 python 绝对路径：开机自启的 watcher 用系统 node 启动，PATH 里没有
   WorkBuddy 私有 python，裸 `python` 会 ENOENT（曾导致自动发版 4 连败）。
   优先级：显式 PYTHON_BIN > 系统 PATH(python/py) > 本机稳定 runtime > WorkBuddy 私有。
   返回绝对路径（存在即返回），找不到时回退 'python' 让调用方明确报错。 */
function findPython() {
  /* 显式配置优先。KH_PYTHON 给跨平台使用，PYTHON_BIN 保留旧调用方兼容。 */
  for (const key of ['KH_PYTHON', 'PYTHON_BIN']) {
    const v = process.env[key];
    if (!v) continue;
    if (fs.existsSync(v)) return v;
    return v; // 显式配置即使当前不存在也交给调用方明确报错，不偷偷回落
  }
  const win = process.platform === 'win32';
  const home = os.homedir();
  const privateCandidates = [
    path.join(home, 'HongHubServer', 'runtime', 'python', 'python.exe'),
    path.join(home, 'HongHubTools', 'python', 'python.exe'),
    path.join(home, 'HongHubTools', 'python', 'bin', 'python3')
  ];
  try {
    for (const d of fs.readdirSync(path.join(home, '.workbuddy', 'binaries', 'python', 'versions')).sort().reverse()) {
      privateCandidates.push(path.join(home, '.workbuddy', 'binaries', 'python', 'versions', d, 'python.exe'));
    }
  } catch (e) {}
  /* PATH 探测：POSIX 优先 python3（很多 Linux / KaihongOS 已不再提供 python 命令）。 */
  const fromPath = () => {
    for (const cmd of ['python3', 'python', 'py']) {
      const probe = spawnSync(win ? 'where' : 'which', [cmd], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      if (!probe.error && probe.status === 0) {
        const first = String(probe.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
        if (first && fs.existsSync(first)) return first;
      }
    }
    return null;
  };
  /* 平台分支（保护 Windows 发版链）：POSIX 上 PATH 优先，clone 即用；
     Win32 上私有 runtime 优先——开机自启 watcher 的 PATH 无私有 python，一刀切重排会破坏发版。 */
  if (!win) {
    const p = fromPath();
    if (p) return p;
    for (const c of privateCandidates) if (fs.existsSync(c)) return c;
  } else {
    for (const c of privateCandidates) if (fs.existsSync(c)) return c;
    const p = fromPath();
    if (p) return p;
  }
  return 'python3'; /* 兜底命令名；调用方 spawn 失败会明确报错 */
}

/* 定位 java：显式 KH_JAVA > JAVA_HOME/bin > OH_TOOLCHAIN/bin > PATH > 兜底命令名。
   doctor 用；Python 侧 resign_hap.py 有独立实现。 */
function findJava() {
  const win = process.platform === 'win32';
  const exe = win ? 'java.exe' : 'java';
  const explicit = process.env.KH_JAVA;
  if (explicit) return explicit;
  const home = os.homedir();
  const bases = [
    process.env.JAVA_HOME,
    process.env.OH_TOOLCHAIN,
    process.env.OH_SDK_HOME,
    path.join(home, 'command-line-tools'),
    path.join('/opt', 'ohos', 'command-line-tools')
  ].filter(Boolean);
  for (const base of bases) {
    for (const p of [path.join(base, 'bin', exe), path.join(base, exe)]) {
      if (fs.existsSync(p)) return p;
    }
  }
  const probe = spawnSync(win ? 'where' : 'which', [exe], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (!probe.error && probe.status === 0 && String(probe.stdout || '').trim()) return exe;
  return 'java';
}

/* 定位 hvigorw：显式 KH_HVIGORW > OH_TOOLCHAIN/bin > 平台默认(~/command-line-tools/bin) > PATH > ''。
   build-dev-hap.js / 文档校验用；找不到返回空串由调用方明确报错。 */
function findHvigor() {
  const win = process.platform === 'win32';
  const exe = win ? 'hvigorw.bat' : 'hvigorw';
  const explicit = process.env.KH_HVIGORW;
  if (explicit) return explicit;
  const home = os.homedir();
  const bases = [
    process.env.OH_TOOLCHAIN,
    process.env.OH_SDK_HOME,
    path.join(home, 'command-line-tools'),
    path.join('/opt', 'ohos', 'command-line-tools')
  ].filter(Boolean);
  for (const base of bases) {
    for (const p of [path.join(base, 'bin', exe), path.join(base, exe)]) {
      if (fs.existsSync(p)) return p;
    }
  }
  const probe = spawnSync(win ? 'where' : 'which', [exe], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (!probe.error && probe.status === 0 && String(probe.stdout || '').trim()) return exe;
  return '';
}

/* 桌面交付目录：显式 KH_DESKTOP_DIR > os.homedir()/Desktop > <ROOT>/out/delivery。
   候选目录不存在时回落到 out/delivery 并保证目录存在（POSIX 上 ~/Desktop 常不存在）。 */
function desktopDir() {
  const candidates = [process.env.KH_DESKTOP_DIR, path.join(os.homedir(), 'Desktop')].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.statSync(c).isDirectory()) return c; } catch (e) {}
  }
  const fallback = path.join(ROOT, 'out', 'delivery');
  try { fs.mkdirSync(fallback, { recursive: true }); } catch (e) {}
  return fallback;
}

/* 镜像站目录：显式 KH_MIRROR_DIR > os.homedir()/HongHubServer/site。 */
function mirrorDir() {
  return process.env.KH_MIRROR_DIR || path.join(os.homedir(), 'HongHubServer', 'site');
}

function isWindows() { return process.platform === 'win32'; }

module.exports = { ROOT, loadEnv, apply, findHdc, findPython, findJava, findHvigor, desktopDir, mirrorDir, isWindows };
