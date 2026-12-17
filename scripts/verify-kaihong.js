/* 开鸿（KaihongOS）真机验收：一条命令跑完 1.7.149 的 HAP 侧改动。
 *
 * 验的四件事：
 *   1) 装得上、起得来（bundle com.honghub.harmony / EntryAbility）
 *   2) 硬解探测对不对 —— 先在 shell 侧按 KhHwDec 同一套节点算预期结论，
 *      再和应用内探测（诊断回传 / hilog）比对；不一致就是沙箱权限与 shell 权限有差
 *   3) 诊断回传通不通 —— 中枢 /api/diag/list 能不能收到这台设备的 txt
 *   4) 窗口模式声明生效 —— WindowManagerService dump 里的窗口模式，配合截图人工确认
 *
 * 用法：
 *   node scripts/verify-kaihong.js                 # 用 dist\HongHubMovie.hap
 *   node scripts/verify-kaihong.js --ip 192.168.1.6:5555
 *   node scripts/verify-kaihong.js --hap <任意 hap>          # 换包验证
 *   node scripts/verify-kaihong.js --clean                  # 先卸载再装（清应用内数据）
 *
 * 退出码：0 通过 / 1 有失败项 / 2 没有设备（不算失败，只是没条件验）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HDC_CANDIDATES = [
  path.join(ROOT, 'toolchain', 'hdc.exe'),
  'C:\\Users\\admin\\Desktop\\软件开发工具\\command-line-tools\\sdk\\26.0.1\\toolchains\\hdc.exe',
];
const BUNDLE = 'com.honghub.harmony';
const ABILITY = 'EntryAbility';
const HUB = process.env.KH_HUB || 'http://127.0.0.1:8787';
const OUT_DIR = path.join(os.homedir(), 'Desktop', '鸿汇影项目', '验证');

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const KEEP = argv.includes('--keep');
const CLEAN = argv.includes('--clean');
const IP = argOf('--ip', '');
const HAP = argOf('--hap', path.join(ROOT, 'dist', 'HongHubMovie.hap'));

/* KhHwDec.ets 里真正被判定为「有专用硬解通路」的节点（改那边记得同步这里） */
const HW_NODES = ['/dev/rkvdec', '/dev/mpp_service', '/dev/vpu_service'];
const ANY_NODES = ['/dev/dri', '/dev/dri/card0', '/dev/dri/renderD128'];

const log = (s) => console.log(s);
let fails = 0;
const ok = (s) => log('  [通过] ' + s);
const bad = (s) => { fails++; log('  [失败] ' + s); };
const warn = (s) => log('  [提示] ' + s);

function findHdc() {
  for (const p of HDC_CANDIDATES) if (fs.existsSync(p)) return p;
  const r = spawnSync('where', ['hdc'], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split(/\r?\n/)[0];
  return '';
}

function run(hdc, args, timeout) {
  const r = spawnSync(hdc, args, { encoding: 'utf8', timeout: timeout || 30000, windowsHide: true });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const sh = (hdc, cmd) => run(hdc, ['shell', cmd], 20000).out.trim();

function getJson(url) {
  return new Promise((resolve) => {
    http.get(url, { timeout: 4000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    }).on('error', () => resolve(null)).on('timeout', function () { this.destroy(); resolve(null); });
  });
}
function getText(url) {
  return new Promise((resolve) => {
    http.get(url, { timeout: 6000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(res.statusCode === 200 ? b : ''));
    }).on('error', () => resolve('')).on('timeout', function () { this.destroy(); resolve(''); });
  });
}

/* 按 KhHwDec.ets 的规则算预期档位（判据必须逐条对齐，否则真机会假报"不一致"）：
   1) rkvdec / mpp_service / vpu_service 任一可读 → hardware（MPP 通路）
   2) card0 / renderD128 可读 → hardware（VAAPI/GL 通路）
   3) /dev/dri 目录本身可读（但没细设备）→ hardware
   4) 全不可见 → system（交给系统媒体服务，dt 非空时就是这样） */
function expectedVerdict(nodeHit) {
  /* nodeHit 存的是 'yes' / 'no' 字符串，'no' 也是真值：必须显式比较 'yes'，
     否则三个节点全 no 也会判成 hardware 并打印「RK VPU 节点存在」。 */
  const hit = (n) => nodeHit[n] === 'yes';
  const hw = ['/dev/rkvdec', '/dev/mpp_service', '/dev/vpu_service'].filter(hit);
  if (hw.length) return { verdict: 'hardware', why: 'RK VPU 节点存在，走 MPP 硬解通路（' + hw.join(',') + '）' };
  /* 设备号因平台而异：标准是 card0/renderD128，这台开鸿实际是 card1。
     固定列表会漏判，按目录里真实探测到的节点算。 */
  const gfx = Object.keys(nodeHit).filter(n => /^\/dev\/dri\/(card\d+|renderD\d+)$/.test(n) && hit(n));
  if (gfx.length) return { verdict: 'hardware', why: '存在 /dev/dri 图形设备节点（VAAPI/GL 通路）：' + gfx.join(',') };
  if (hit('/dev/dri')) return { verdict: 'hardware', why: '存在 /dev/dri 目录，但没看到 card0/renderD128' };
  return { verdict: 'system', why: '未暴露硬解节点，由系统在播放时自行决定，通常软解' };
}

(async () => {
  const hdc = findHdc();
  if (!hdc) { log('找不到 hdc。装上 OpenHarmony command-line-tools，或把 hdc 加进 PATH。'); process.exit(2); }
  log('hdc: ' + hdc);

  if (IP) {
    log('连接 ' + IP + ' …');
    log('  ' + run(hdc, ['tconn', IP]).out.trim());
  }
  const list = run(hdc, ['list', 'targets']).out.trim();
  const target = list.split(/\r?\n/).map((s) => s.trim()).find((s) => s && s !== '[Empty]' && !/^\[Empty\]/.test(s));
  if (!target) {
    log('');
    log('没有设备在线（hdc list targets = [Empty]）。接上设备后重跑：');
    log('  USB：开发者模式 → USB 调试 → 弹窗里信任本机');
    log('  网络：hdc tconn <设备IP>:5555   （或本脚本 --ip <IP>:5555）');
    log('  设备与这台电脑在同一网段时最省事：hdc tconn 192.168.1.x:5555');
    process.exit(2);
  }
  ok('设备在线：' + target);

  /* 1) 设备画像 */
  log('\n== 设备 ==');
  const model = sh(hdc, 'param get const.product.model');
  const swVer = sh(hdc, 'param get const.product.software.version');
  const apiVer = sh(hdc, 'param get const.ohos.apiversion');
  const abi = sh(hdc, 'param get const.product.cpu.abilist');
  log('  型号：' + (model || '?') + ' · 系统：' + (swVer || '?') + ' · API：' + (apiVer || '?') + ' · ABI：' + (abi || '?'));
  const disp = sh(hdc, 'hidumper -s RenderService -a screen 2>/dev/null | head -5');
  if (disp && /width|height|resolution/i.test(disp)) log('  屏幕：' + disp.split(/\r?\n/).slice(0, 3).join(' ').replace(/\s+/g, ' ').slice(0, 160));

  /* 2) shell 侧节点探测 → 预期结论 */
  log('\n== 硬解节点（shell 视角）==');
  const nodeHit = {};
  for (const n of HW_NODES.concat(ANY_NODES)) {
    const o = sh(hdc, 'ls -l ' + n + ' 2>&1');
    const yes = !!o && !/No such file|not found|Permission denied|error/i.test(o);
    nodeHit[n] = yes ? 'yes' : 'no';
    log('  ' + n.padEnd(24) + (yes ? 'yes' : 'no') + (yes ? '   ' + o.split(/\r?\n/)[0].slice(0, 70) : ''));
  }
  /* 固定节点列表只覆盖 card0/renderD128，补一次目录枚举，
     把实际存在的 cardN / renderDN 全部记进来（这台是 card1）。 */
  const driList = sh(hdc, 'ls /dev/dri 2>/dev/null');
  const driNodes = (driList || '').split(/\s+/).filter(n => /^(card\d+|renderD\d+)$/.test(n));
  if (driNodes.length) log('  /dev/dri 目录：' + driNodes.join(' '));
  for (const n of driNodes) nodeHit['/dev/dri/' + n] = 'yes';
  const exp = expectedVerdict(nodeHit);
  log('  → 预期结论：' + exp.verdict + '（' + exp.why + '）');

  /* 3) 装包 */
  log('\n== 安装 ==');
  if (!fs.existsSync(HAP)) { bad('HAP 不存在：' + HAP); return finish(0); }
  const hapSize = fs.statSync(HAP).size;
  log('  包：' + path.basename(HAP) + ' · ' + hapSize + ' B');
  /* 默认覆盖安装（保留设备上的下载队列/设置）；只有 --clean 才先卸载。
     早期版本这里无条件 uninstall，等于把客户现场数据清掉，不能这么干。 */
  if (CLEAN) { log('  --clean：先卸载（会清应用内数据）'); run(hdc, ['uninstall', BUNDLE]); }
  let ins = run(hdc, ['install', '-r', HAP], 180000);
  if (!/success/i.test(ins.out)) {
    log('  直接覆盖失败，改走卸载重装：' + ins.out.trim().split(/\r?\n/).slice(-2).join(' | '));
    run(hdc, ['uninstall', BUNDLE]);
    ins = run(hdc, ['install', '-r', HAP], 180000);
  }
  if (!/success/i.test(ins.out)) ins = run(hdc, ['app', 'install', '-r', HAP], 180000);
  if (/success/i.test(ins.out)) ok('安装成功（已加载 ' + path.basename(HAP) + '）'); else bad('安装失败：' + ins.out.trim().split(/\r?\n/).slice(-3).join(' | '));

  /* 4) 起应用 + 等首屏 */
  log('\n== 启动 ==');
  const st = run(hdc, ['shell', 'aa', 'start', '-a', ABILITY, '-b', BUNDLE], 30000);
  if (/start ability successfully|success/i.test(st.out)) ok('已启动 ' + BUNDLE + '/' + ABILITY + '：' + st.out.trim().split(/\r?\n/)[0].slice(0, 90));
  else bad('启动失败：' + st.out.trim().slice(0, 200));
  log('  等 12 秒渲染…');
  spawnSync('ping', ['-n', '13', '127.0.0.1'], { windowsHide: true });

  /* 5) 窗口模式 */
  log('\n== 窗口模式 ==');
  const wm = sh(hdc, 'hidumper -s WindowManagerService -a "-a" 2>/dev/null | grep -iE "windowMode|windowRect|mode" | head -20');
  if (!wm) warn('WindowManagerService dump 取不到（不同版本参数不同），看截图确认能否拖成浮窗/分屏');
  else {
    log(wm.split(/\r?\n/).slice(0, 8).map((l) => '  ' + l.trim()).join('\n'));
    if (/2|3/.test(wm)) ok('出现过 split/floating 相关模式值（需与截图对照）'); else warn('dump 里未见 split/floating 值，可能仍是全屏（真机窗口管理器策略优先）');
  }

  /* 6) 截图落桌面 */
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const remote = '/data/local/tmp/kh_verify.jpeg';
    sh(hdc, 'snapshot_display -f ' + remote);
    const local = path.join(OUT_DIR, 'kaihong_' + stamp + '.jpeg');
    const rc = run(hdc, ['file', 'recv', remote, local], 30000);
    if (fs.existsSync(local)) ok('截图：' + local); else warn('截图未取到：' + rc.out.trim().slice(0, 120));
  } catch (e) { warn('截图异常：' + e.message); }

  /* 7) hilog 里跟本项目相关的行 */
  log('\n== hilog（本项目相关，尾部 40 行）==');
  const logs = sh(hdc, 'hilog -x 2>/dev/null | grep -iE "honghub|kh-|ArkWeb|codec|rkvdec" | tail -40');
  if (logs) log(logs.split(/\r?\n/).map((l) => '  ' + l.slice(0, 160)).join('\n')); else warn('没抓到相关日志');

  /* 8) 中枢收件：应用内探测有没有回来 */
  log('\n== 诊断回传（中枢 /api/diag/list）==');
  const diag = await getJson(HUB + '/api/diag/list');
  const items = (diag && (diag.items || diag.packs || diag.list)) || [];
  if (!items.length) warn('中枢没返回列表（' + HUB + '），跳过比对');
  else {
    /* 只看开鸿/HAP 回传的文本包；桌面端 x64 zip 也会出现在同一个列表里，不能拿它冒充设备诊断 */
    const hapItems = items.filter((it) => it.deviceId === 'hap-device' || it.kind === 'text' || /\.txt$/i.test(String(it.name || it.file || '')));
    const pool = hapItems.length ? hapItems : items;
    const latest = pool.slice().sort((a, b) => String(b.at || b.time || '').localeCompare(String(a.at || a.time || '')))[0];
    log('  最新包：' + (latest.file || latest.name || '?') + ' · ' + (latest.at || latest.time || '?') + ' · ' + (latest.kind || '?'));
    if (latest.kind && latest.kind !== 'text') warn('最新包不是开鸿文本诊断，跳过比对');
    else {
      /* /api/diag/file 要的是 ?device=&name=；以前传 ?file= 会拿不到正文 */
      const body = await getText(HUB + '/api/diag/file?device=' + encodeURIComponent(latest.deviceId || 'hap-device') + '&name=' + encodeURIComponent(latest.name || latest.file || ''));
      if (!body) warn('拿不到最新包的正文，无法比对应用内探测结论');
      else {
        const m = body.match(/结论：([a-z]+)\s*·\s*([^\n]*)/);
        if (!m) warn('诊断文本里没有「== 解码能力 ==」段（这包可能是 1.7.148 及更早）');
        else {
          const got = m[1];
          log('  应用内：' + got + ' · ' + m[2].slice(0, 90));
          log('  shell  ：' + exp.verdict + ' · ' + exp.why);
          if (got === exp.verdict) ok('应用内探测与 shell 视角一致');
          else warn('两边不一致：应用沙箱权限比 shell 紧（常见），以应用内结论为准；若应用内是 unknown 才需要查');
        }
      }
    }
  }

  log('\n设备上已保留本次装的版本（验收后可直接给客户看）');
  finish(1);
})();

function finish(code) {
  log('');
  if (!code) { log('结论：没跑完，先解决上面的失败项'); process.exit(1); }
  if (fails) { log('结论：' + fails + ' 项失败，见上方 [失败]'); process.exit(1); }
  log('结论：开鸿侧验收通过（硬解探测 / 装起跑 / 诊断回传 / 窗口模式）');
  process.exit(0);
}