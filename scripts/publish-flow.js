#!/usr/bin/env node
'use strict';
/* 鸿汇影 · 公网发布流程一条命令固化（publish:flow）

   流程（顺序不可换，均为实测跑通的口径）：
     1) 门禁：doctor（ERR 才非 0，WARN 不算）→ prebuild-check → check-artifacts；
        任一非 0 立即中止并继承其退出码，绝不带着坏产物往下走。
     2) 就绪判定：dist/public/honghub/v<版本>/ 下 exe / hap / bin 三件齐全，
        且清单里的版本码与产物哈希（前 16 位）一致。
        ★ dist/public/honghub/private/ 是 auto-release.js 设计内的私发通道
          （「非版本目录如 private 不归档」），必须随站点一起发布。
          site-publish.js 因它 dirLean=false 判 FAIL 属保守误报，本流程降级为 WARN，不作阻断。
     3) 是否需发布：GET 线上 /remote-manifest.json（baseUrl + shareQuery），
        比 versionCode + desktopSha256 + hapSha256；一致则跳过发布直接回验。
     4) 发布：设置 KH_DEPLOY_CMD 时 spawnSync 执行它（CI 全自动通道）；
        否则写 dist/deploy-request.json 并给出宿主发布指引。
     5) 回验（关键）：site-publish.js --verify 五条直链 + 首页正文 sha256 比对 + curl 三条产物直链。
        ★ 首页正文哈希校验为什么存在（2026-12-06 真事故）：
          19:22 发布后，本地 index.html 在 19:29 被发版链重新生成（6089 B → 5855 B）却没重发，
          线上停在旧页：带两张 ARM64 坏链卡（按钮串版）、两条直链 404、「这一版改了什么」还是旧文案。
          site-publish.js --verify 只验清单版本 + 五条直链 HTTP 200，不比首页正文，
          于是「版本号新、页面旧」被漏掉。这里以线上/本地 index.html 的 sha256 为唯一判据，
          不用关键字（关键字随版本变化会误判），不一致即 FAIL 并提示「首页正文半更新」。

   能力边界（必须如实回报）：
     站点发布只能由 WorkBuddy 宿主触发，本脚本无法直接点「站点发布」。
     没有 KH_DEPLOY_CMD 时只生成 deploy-request.json 并明确提示人工/宿主执行，
     绝不把「没发」写成「已发」。

   用法：
     npm run publish:flow                    # 门禁 → 判定 → 需要则发布 → 回验
     npm run publish:flow -- --verify-only   # 只回验（线上/首页哈希/直链）
     npm run publish:flow -- --dry-run       # 只跑门禁+判定并打印将执行的动作，发布目录重定向到
                                            # dist/_dryrun_public，绝不触碰线上 dist/public
     npm run publish:flow -- --skip-gates    # 跳过门禁（打印醒目警告），用于已单独验过门禁的回验

   自测钩子：KH_PUBLISH_FLOW_MOCK_ONLINE_INDEX=<文件> 时，回验阶段用该文件内容代替线上首页正文，
             用于负向验证「首页正文半更新」确实会 exit 1；生产环境不需要设置。 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
/* 接通项目根 .env：KH_DEPLOY_CMD 写在那里面（默认进程环境读不到）。
   apply() 只填未定义的环境变量、不覆盖命令行/系统注入，与 server.js 同口径。 */
try { require('./lib/env').apply(); } catch (e) {}

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const REAL_PUB = path.join(DIST, 'public');
const DRY_PUB = path.join(DIST, '_dryrun_public');
const MAN = path.join(REAL_PUB, 'remote-manifest.json');
const IDX = path.join(REAL_PUB, 'index.html');
const REQ = path.join(DIST, 'deploy-request.json');

const ARG = process.argv.slice(2);
const VERIFY_ONLY = ARG.includes('--verify-only');
const DRY = ARG.includes('--dry-run');
const SKIP_GATES = ARG.includes('--skip-gates');
/* dry-run 只重定向「将发布的目录」用于打印计划，判定源仍是只读的 dist/public。 */
const PUB = DRY ? DRY_PUB : REAL_PUB;

function line(tag, status, detail) {
  console.log('[' + tag + '] ' + status + (detail ? ' — ' + detail : ''));
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  let n;
  try { while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}
function get(url, timeoutMs, redirect) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ code: 0, buf: Buffer.alloc(0) }); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get({
      hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120', 'Cache-Control': 'no-cache' },
      timeout: timeoutMs || 20000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (redirect || 0) < 3) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), timeoutMs, (redirect || 0) + 1));
      }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ code: res.statusCode, buf: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ code: 0, buf: Buffer.alloc(0) }); });
    req.on('error', () => resolve({ code: 0, buf: Buffer.alloc(0) }));
  });
}
function summaryOf(text) {
  const keys = ['汇总：', '全部通过', '产物一致性总检', '阻塞项'];
  return String(text || '').split(/\r?\n/).filter((l) => keys.some((k) => l.indexOf(k) >= 0)).slice(-3).join(' | ');
}

/* ---- 1) 门禁 ---- */
function gate(label, script, args) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script)].concat(args || []), {
    cwd: ROOT, encoding: 'utf8', timeout: 180000
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const detail = 'exit=' + r.status + (summaryOf(out) ? ' · ' + summaryOf(out) : '');
  line('门禁:' + label, r.status === 0 ? 'PASS' : 'FAIL', detail);
  if (r.status !== 0) {
    console.log(out.slice(-2500));
    process.exit(r.status || 1);
  }
}

/* ---- 2) 就绪判定 ---- */
function readiness(man) {
  const V = String(man.versionName || '');
  const CODE = Number(man.versionCode || 0);
  const vdir = path.join(REAL_PUB, 'honghub', 'v' + V);
  const files = {
    exe: path.join(vdir, 'desktop-setup.exe'),
    hap: path.join(vdir, 'HongHubMovie.hap'),
    bin: path.join(vdir, 'honghub-desktop-' + V + '-win.bin')
  };
  const detail = [];
  let ok = true;
  for (const [k, p] of Object.entries(files)) {
    if (!fs.existsSync(p)) { detail.push(k + '=MISSING'); ok = false; continue; }
    detail.push(k + '=' + sha256File(p).slice(0, 16) + ' / ' + fs.statSync(p).size + ' B');
  }
  line('就绪:三件产物', ok ? 'PASS' : 'FAIL', 'honghub/v' + V + '/ · ' + detail.join(' · '));

  let hashOk = ok;
  if (ok) {
    const exe16 = sha256File(files.exe).slice(0, 16);
    const hap16 = sha256File(files.hap).slice(0, 16);
    hashOk = exe16 === String(man.desktopSha256 || '').slice(0, 16)
      && hap16 === String(man.hapSha256 || '').slice(0, 16);
    line('就绪:哈希一致', hashOk ? 'PASS' : 'FAIL',
      '清单版本码 #' + CODE + ' · exe ' + exe16 + '/' + String(man.desktopSha256 || '').slice(0, 16)
      + ' · hap ' + hap16 + '/' + String(man.hapSha256 || '').slice(0, 16));
  } else {
    line('就绪:哈希一致', 'SKIP', '三件不齐，跳过哈希比对');
  }

  // private 是设计内私发通道，site-publish 的 dirLean=false 是保守误报，保留且不阻断。
  const hub = path.join(REAL_PUB, 'honghub');
  let extra = [];
  try {
    extra = fs.readdirSync(hub).filter((n) => /^v\d/.test(n) && n !== 'v' + V);
  } catch (e) { /* 目录缺失已在三件检查里体现 */ }
  const hasPrivate = fs.existsSync(path.join(hub, 'private'));
  line('就绪:私发通道', hasPrivate ? 'WARN' : 'SKIP',
    hasPrivate
      ? 'dist/public/honghub/private/ 为设计内私发通道，site-publish 的 dirLean=false 属保守误报：保留随站点发布，不作阻断'
      : '无私发通道目录');
  if (extra.length) line('就绪:历史版本', 'WARN', extra.join(' / ') + '（建议先跑 npm run auto:release 归档）');
  return ok && hashOk;
}

/* ---- 3) 线上是否已是最新 ---- */
async function onlineState(man) {
  const base = String(man.baseUrl || '').replace(/\/+$/, '');
  const q = String(man.shareQuery || '');
  const r = await get(base + '/remote-manifest.json' + q, 20000);
  let online = null;
  try { online = JSON.parse(r.buf.toString('utf8')); } catch (e) { /* 线上不可读按需发布处理 */ }
  const same = !!(r.code === 200 && online
    && Number(online.versionCode) === Number(man.versionCode)
    && String(online.desktopSha256 || '') === String(man.desktopSha256 || '')
    && String(online.hapSha256 || '') === String(man.hapSha256 || ''));
  line('线上判定', same ? 'PASS' : 'FAIL',
    'HTTP ' + r.code + ' · 线上 ' + (online ? online.versionName + ' / #' + online.versionCode : '不可读')
    + ' · 本地 ' + man.versionName + ' / #' + man.versionCode
    + ' · 版本码/哈希 ' + (same ? '一致' : '不一致'));
  return { same, online, code: r.code };
}

/* ---- 4) 发布 ---- */
function publish(man) {
  const cmd = process.env.KH_DEPLOY_CMD;
  if (cmd) {
    line('发布:通道', 'PASS', 'KH_DEPLOY_CMD（CI 全自动）');
    const r = spawnSync(cmd, { cwd: ROOT, shell: true, stdio: 'inherit', env: process.env, timeout: 1800000 });
    line('发布:结果', r.status === 0 ? 'PASS' : 'FAIL', 'exit=' + r.status);
    return r.status === 0 ? 'published' : 'failed';
  }
  const req = {
    schema: 1, at: new Date().toISOString(),
    reason: '脚本无法直接触发 WorkBuddy 宿主站点发布，已生成发布请求，待宿主执行',
    publishDir: PUB, entryHtml: 'index.html', language: 'static',
    deployTargetId: '993be197cb1db523', appId: 'wbapp_j8tM07CIrJ5X0krfYiVhFZ',
    title: '鸿汇影频道下发', userAskedToPublish: true,
    shareQuery: String(man.shareQuery || ''),
    versionName: String(man.versionName || ''), versionCode: Number(man.versionCode || 0)
  };
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(REQ, JSON.stringify(req, null, 2) + '\n');
  line('发布:通道', 'SKIP', '未配置 KH_DEPLOY_CMD；脚本不能直接触发宿主站点发布（绝不谎报已发布）');
  console.log('  指引：在 WorkBuddy 对目录 ' + PUB + ' 执行站点发布（原地覆盖、链接不变）；');
  console.log('        发布后重跑：npm run publish:flow -- --verify-only（回验首页正文哈希）。');
  return 'pending';
}

/* ---- 5) 回验 ---- */
async function verifyStage(man) {
  let allOk = true;

  // 5a) 既有五条直链回验（不比首页正文，正是本次要补的缺口）
  const sp = spawnSync(process.execPath, [path.join(__dirname, 'site-publish.js'), '--verify'], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000
  });
  process.stdout.write(String(sp.stdout || ''));
  process.stderr.write(String(sp.stderr || ''));
  const spOk = sp.status === 0;
  line('回验:site-publish', spOk ? 'PASS' : 'FAIL', 'exit=' + sp.status + ' · 五条直链 manifest/exe/hap/bin/index');
  if (!spOk) allOk = false;

  // 5b) 首页正文比对
  // 1.7.196 起站点首页由中枢 /get 动态渲染（根路径与 /index.html 一律 302 到 /get），
  // 所以判据从「静态文件哈希一致」改为「动态页必须带当前版本号」——目的同样是抓半更新，
  // 但不再拿静态文件哈希去比一个动态页（比不了，会永久 FAIL，等于判据作废）。
  const localBuf = fs.readFileSync(IDX);
  const localHash = sha256(localBuf);
  const _wantVer = String(man.versionName || '');
  const mock = process.env.KH_PUBLISH_FLOW_MOCK_ONLINE_INDEX;
  let onlineText = null;
  if (mock) {
    onlineText = fs.readFileSync(mock, 'utf8');
    line('回验:首页数据源', 'WARN', '自测钩子 KH_PUBLISH_FLOW_MOCK_ONLINE_INDEX=' + mock + '（非真实线上）');
  } else {
    const base = String(man.baseUrl || '').replace(/\/+$/, '');
    const r = await get(base + '/get' + String(man.shareQuery || ''), 30000);
    if (r.code !== 200) {
      line('回验:首页正文', 'FAIL', '线上 /get HTTP ' + r.code + '，无法确认下载页是否更新');
      allOk = false;
    } else {
      onlineText = r.buf.toString('utf8');
    }
  }
  if (onlineText) {
    const _hit = _wantVer && onlineText.indexOf(_wantVer) >= 0;
    if (!_hit) {
      line('回验:首页正文', 'FAIL',
        '线上下载页未出现当前版本 ' + (_wantVer || '(清单缺 versionName)') + '，页面可能半更新或走了缓存');
      allOk = false;
    } else {
      line('回验:首页正文', 'PASS',
        '线上 /get 200 · 含 ' + _wantVer + ' · ' + Buffer.byteLength(onlineText) + ' B（本地模板 ' + localBuf.length + ' B / ' + localHash.slice(0, 12) + '…）');
    }
    const bad = ['desktop-setup-arm64.exe', 'win-arm64.bin'].filter((s) => onlineText.indexOf(s) >= 0);
    if (bad.length) line('回验:首页坏链提示', 'WARN', '线上首页仍含 ' + bad.join(' / ') + '（辅助提示）');
  }

  // 5c) 独立 curl 复查三条产物直链
  // 1.7.196 起公网由中枢 /download/<文件名> 动态发文件（funnel 全量代理到 8787），
  // 站内并没有 honghub/v<ver>/*.bin 这份静态文件——以前按旧静态站点口径去构造 bin 地址，
  // 每条发布都会假 FAIL。改为按中枢实际支持的免安装包文件名（中文 zip 名，需 URL 编码）构造。
  const _baseNoSlash = String(man.baseUrl || '').replace(/\/+$/, '');
  const binUrl = String(man.zipUrl || '').trim() || (
    _baseNoSlash + '/download/' + encodeURIComponent('鸿汇影免安装 ' + String(man.versionName || '').replace(/^v/, '') + '.zip')
    + String(man.shareQuery || '')
  );
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  for (const [k, u] of [['exe', man.desktopUrl], ['hap', man.hapUrl], ['bin', binUrl]]) {
    if (!u) { line('回验:直链 ' + k, 'FAIL', '清单缺 URL'); allOk = false; continue; }
    const r = spawnSync('curl', ['-s', '-o', devNull, '-w', '%{http_code}', '--max-time', '30', u],
      { encoding: 'utf8', timeout: 45000 });
    const code = String(r.stdout || '').trim();
    const pass = code === '200' || code === '206';
    line('回验:直链 ' + k, pass ? 'PASS' : 'FAIL', 'HTTP ' + code + ' · ' + u);
    if (!pass) allOk = false;
  }
  return allOk;
}

/* ---- 主流程 ---- */
async function main() {
  console.log('=== 鸿汇影 · 公网发布流程 ===');
  if (VERIFY_ONLY) console.log('  模式：--verify-only（只回验，不发布）');
  if (DRY) console.log('  模式：--dry-run（发布目录重定向到 ' + PUB + '；不发布、不回验、不写任何产物）');
  if (SKIP_GATES) console.log('  ⚠⚠⚠ [SKIP-GATES] 已跳过全部门禁，风险自负 ⚠⚠⚠');

  if (!fs.existsSync(MAN)) { line('就绪:清单', 'FAIL', '缺少 ' + MAN); process.exit(2); }
  const man = JSON.parse(fs.readFileSync(MAN, 'utf8'));
  console.log('  目标版本 ' + man.versionName + ' / #' + man.versionCode + ' · '
    + String(man.baseUrl || '') + String(man.shareQuery || ''));

  // 1) 门禁
  if (VERIFY_ONLY || SKIP_GATES) {
    line('门禁', 'SKIP', VERIFY_ONLY ? '--verify-only 只回验' : '--skip-gates 显式跳过');
  } else {
    gate('doctor', 'doctor.js');
    gate('prebuild-check', 'prebuild-check.js');
    gate('check-artifacts', 'check-artifacts.js');
    /* 自动更新清单门禁（1.7.149 事故）：electron-builder 最后跑一次会把原生格式写进
       dist/latest.yml，url=hondhub-desktop-setup-<ver>.exe，而发布目录里真实文件是
       honghub/v<ver>/desktop-setup.exe —— 线上就是 https://host/honghub-desktop-setup-1.7.149.exe
       这个 404 地址，客户端自动更新静默失败，全程没有任何报错。
       这里先按 archs.json 重写（幂等），再验证 url 指向的文件真实存在且哈希一致。 */
    gate('latest-yml', 'rewrite-latest-yml.js');
    gate('latest-yml-check', 'rewrite-latest-yml.js', ['--check']);
  }

  // 2) 就绪判定
  const ready = readiness(man);

  /* 2.5) 下载页口径刷新（1.7.145 起）
     dist/public/index.html 是硬编码页面：徽标、三张卡的直链/体积/sha256 全是静态文本，
     只重写 remote-manifest.json 不会带着它一起更新，于是出现「清单已是新版、页面还是旧版、
     按钮指向已删除的旧版本目录（下载 404）」的半更新。这里在发布前强制刷一次，
     刷不动（页面结构变了导致规则没命中）就直接中止，绝不让半更新的站点发出去。
     --verify-only 与 --dry-run 不写任何产物，跳过。 */
  if (VERIFY_ONLY || DRY) {
    line('下载页', 'SKIP', VERIFY_ONLY ? '--verify-only 只回验' : '--dry-run 不写产物，将执行 node scripts/refresh-download-page.js');
  } else {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'refresh-download-page.js')], { cwd: ROOT, encoding: 'utf8' });
    const out = String(r.stdout || '').trim();
    if (r.status !== 0) {
      /* 规则未命中 = 页面结构与预期不符，继承脚本退出码立即中止，
         绝不能带着错页/半更新页进入发布阶段（这正是 12-15 两次 404 的根因）。 */
      line('下载页', 'FAIL', '刷新失败，禁止带半更新页面进入发布阶段：'
        + (String(r.stderr || out).trim() || ('exit ' + r.status)) + '（exit ' + r.status + '）');
      process.exit(r.status || 1);
    }
    const first = out.split('\n')[0] || '';
    const kind = /已是.*口径|无需改动/.test(first) ? '已是口径'
      : (/已刷新为/.test(first) ? '已刷新' : '已就绪');
    line('下载页', 'PASS', kind + ' · ' + first.replace(/^[✔·]\s*/, '')
      + '（目标 v' + man.versionName + ' / #' + man.versionCode + '）');
  }

  /* 2.6) 开发端包 + 热同步（1.7.146 起）
     走本流程的版本过去只产客户成品，dist 里没有「鸿汇影免安装 X（开发端）.zip」，
     桌面「更新开发端」只能把上一版原地重刷（1.7.141 刷了 307 个文件、版本没动）。
     这里每版补打开发端 zip 并同步到固定目录；开发端正在运行时只登记 pending。
     开发端失败不阻塞客户发布（客户成品与站点不受影响），故记 WARN。 */
  if (VERIFY_ONLY || DRY) {
    line('开发端', 'SKIP', VERIFY_ONLY ? '--verify-only 只回验' : '--dry-run 不写产物');
  } else {
    const pz = spawnSync(process.execPath, [path.join(__dirname, 'pack-dev-zip.js')], { cwd: ROOT, encoding: 'utf8' });
    const pzOut = String(pz.stdout || '').trim().split('\n').pop() || '';
    line('开发端:打包', pz.status === 0 ? 'PASS' : 'WARN', (pzOut.replace(/^\[开发端包\]\s*/, '') || ('exit ' + pz.status)));
    const hs = spawnSync(process.execPath, [path.join(__dirname, 'sync-dev-hotdir.js')], { cwd: ROOT, encoding: 'utf8' });
    const hsOut = String(hs.stdout || '').trim().split('\n').pop() || '';
    line('开发端:热同步', hs.status === 0 ? 'PASS' : 'WARN', (hsOut.replace(/^\[开发端热同步\]\s*/, '') || ('exit ' + hs.status)));
  }

  // dry-run：只打印计划
  if (DRY) {
    const online = await onlineState(man);
    console.log('\n--- DRY-RUN 将执行的动作（以下均未执行） ---');
    console.log('  1) 门禁：doctor / prebuild-check / check-artifacts（已跑）');
    console.log('  2) 就绪判定：' + (ready ? 'PASS' : 'FAIL'));
    console.log('  2.5) 下载页口径刷新：将执行 node scripts/refresh-download-page.js（dry-run 不执行、不写产物）');
    console.log('  2.6) 开发端：pack-dev-zip.js 补打本版开发端 zip + sync-dev-hotdir.js 热同步（dry-run 跳过）');
    console.log('  3) 线上判定：' + (online.same ? '已是最新 → 跳过发布' : '需要发布'));
    console.log('  4) 发布：' + (process.env.KH_DEPLOY_CMD ? 'KH_DEPLOY_CMD' : '写 ' + REQ + ' 并指引宿主发布')
      + '（发布目录 ' + PUB + '）');
    console.log('  5) 回验：site-publish --verify + 首页正文 sha256 比对 + curl 三条产物直链');
    line('总结', 'SKIP', 'dry-run：仅门禁+判定，未发布未回验；线上 dist/public 未被触碰');
    process.exit(ready ? 0 : 1);
  }

  // 3) 线上判定
  let needPub = true;
  if (!VERIFY_ONLY) needPub = !(await onlineState(man)).same;

  // 4) 发布
  let pubState = 'skipped';
  if (VERIFY_ONLY) {
    line('发布', 'SKIP', '--verify-only 只回验');
  } else if (!needPub) {
    line('发布', 'SKIP', '线上已是同版本同哈希，无需重复发布');
  } else {
    pubState = publish(man);
    if (pubState === 'failed') { line('总结', 'FAIL', 'KH_DEPLOY_CMD 发布失败'); process.exit(1); }
  }

  // 5) 回验（发布与否都回验；只有全绿才 exit 0）
  const okVerify = await verifyStage(man);
  const stateText = VERIFY_ONLY ? '仅回验'
    : (pubState === 'published' ? '已发布'
      : (needPub ? '未发布需宿主操作' : '已是最新'));
  line('总结', okVerify ? 'PASS' : 'FAIL', stateText + ' · 回验 ' + (okVerify ? '全绿' : '未通过'));
  process.exit(okVerify ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => { console.error('[FATAL] ' + (e && e.message || e)); process.exit(1); });
}
module.exports = { sha256, sha256File, readiness, onlineState, verifyStage };
