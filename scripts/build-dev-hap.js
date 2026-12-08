#!/usr/bin/env node
'use strict';
/* 鸿汇影 · 独立开发端 HAP 构建器
   目的：出「点开图标就是开发端面板」的独立 App，WebView 直指本机中枢 /admin，
   不用浏览器、不用输地址。复用 harmony 工程的签名链与 official profile，
   在隔离目录改 bundle / 名称 / 入口页后由 hvigor + resign_hap.py 出包，不污染主工程。

   用法：node scripts/build-dev-hap.js [--shell-only]
   --shell-only 只生成隔离工程与源码，不跑 hvigor/签名（便于离线检查）
*/
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const khEnv = require('./lib/env');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'harmony');
/* WORK can be overridden by KH_DEV_HAP_WORK: hvigor rejects non-ASCII project paths. */
const WORK = process.env.KH_DEV_HAP_WORK || path.join(ROOT, '.kh-dev-hap-build');
const SHELL_ONLY = process.argv.includes('--shell-only');

/* 独立 bundle：与观影 dev 版（com.honghub.harmony.dev）并存，装一个不顶另一个。
   profile 的 bundle-name 会在隔离目录按此值重新生成。 */
const BUNDLE = (process.env.KH_DEV_HAP_BUNDLE || 'com.honghub.devtools').trim();
/* 中枢地址可配：换端口只设 KH_HUB_URL 重建，不必改源码。 */
const HUB_URL = (process.env.KH_HUB_URL || 'http://127.0.0.1:8787/admin').replace(/\/+$/, '');

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} }
function copyDir(a, b, skip) {
  fs.mkdirSync(b, { recursive: true });
  for (const e of fs.readdirSync(a, { withFileTypes: true })) {
    if (skip && skip(e.name)) continue;
    const s = path.join(a, e.name), d = path.join(b, e.name);
    if (e.isDirectory()) copyDir(s, d, skip);
    else fs.copyFileSync(s, d);
  }
}
const SKIP = new Set(['.hvigor', 'node_modules', 'build', 'signing', '__pycache__']);

console.log('=== 1/5 隔离复制 harmony 工程 ===');
rmrf(WORK);
copyDir(SRC, WORK, (n) => SKIP.has(n));
console.log('  → ' + WORK);

console.log('=== 2/5 改 bundle / 名称 ===');
const appJson = path.join(WORK, 'AppScope', 'app.json5');
let a = fs.readFileSync(appJson, 'utf8');
a = a.replace(/("bundleName"\s*:\s*")[^"]*(")/, '$1' + BUNDLE + '$2');
fs.writeFileSync(appJson, a);
const appStr = path.join(WORK, 'AppScope', 'resources', 'base', 'element', 'string.json');
fs.writeFileSync(appStr, JSON.stringify({ string: [{ name: 'app_name', value: '鸿汇影·开发端' }] }, null, 2));
const entStr = path.join(WORK, 'entry', 'src', 'main', 'resources', 'base', 'element', 'string.json');
fs.writeFileSync(entStr, JSON.stringify({ string: [
  { name: 'module_desc', value: '鸿汇影开发端面板' },
  { name: 'EntryAbility_desc', value: '开发端运维面板' },
  { name: 'EntryAbility_label', value: '鸿汇影·开发端' }
] }, null, 2));
console.log('  bundle=' + BUNDLE + '  名称=鸿汇影·开发端');

console.log('=== 3/5 写 DevPage（直连 /admin）===');
const DEV_PAGE = `import webview from '@ohos.web.webview';
import common from '@ohos.app.ability.common';
import promptAction from '@ohos.promptAction';

/* 鸿汇影 · 独立开发端面板
   中枢必须在同一台开鸿设备上先跑起来（sh scripts/start-dev-kaihong.sh），
   本页只做一件事：把 WebView 指向本机中枢 /admin（地址见 hubUrl）。
   失败时给出明确原因和重试，不再让用户对着白页猜。 */
@Entry
@Component
struct DevPage {
  controller: webview.WebviewController = new webview.WebviewController();
  @State hubUrl: string = '${HUB_URL}';
  @State title: string = '鸿汇影·开发端';
  @State progress: number = 0;
  @State errText: string = '';
  private uiCtx: common.UIAbilityContext | null = null;

  aboutToAppear(): void {
    try { this.uiCtx = getContext(this) as common.UIAbilityContext; } catch (e) {}
  }

  private reload(): void {
    this.errText = '';
    this.progress = 0;
    try { this.controller.loadUrl(this.hubUrl); } catch (e) {
      this.errText = '无法加载中枢地址：' + String((e && (e as Error).message) || e);
    }
  }

  build() {
    Column() {
      Row({ space: 8 }) {
        Text(this.title).fontSize(15).fontColor('#dfe4ea').layoutWeight(1)
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(this.hubUrl).fontSize(11).fontColor('#6b7684').maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Button('重试').fontSize(13).fontColor('#ffffff').backgroundColor('#2E86C1')
          .height(32).onClick(() => this.reload())
      }
      .width('100%').height(44).padding({ left: 12, right: 12 })
      .backgroundColor('#1e2228').alignItems(VerticalAlign.Center)

      if (this.progress > 0 && this.progress < 100) {
        Row().width(String(this.progress) + '%').height(2)
          .backgroundColor('#2E86C1').alignSelf(ItemAlign.Start)
      }

      Stack() {
        Web({ src: this.hubUrl, controller: this.controller })
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(false)
          .imageAccess(true)
          .mixedMode(MixedMode.All)
          .cacheMode(CacheMode.Default)
          .darkMode(WebDarkMode.Off)
          .forceDarkAccess(false)
          .onPageBegin(() => { this.errText = ''; })
          .onProgressChange((e) => { this.progress = Number(e.newProgress) || 0; })
          .onTitleReceive((e) => { this.title = String(e.title || '鸿汇影·开发端'); })
          .onPageEnd(() => { this.progress = 100; })
          .onErrorReceive((e) => {
            if (e && e.error) {
              this.errText = '连不上本机中枢。请先在开鸿终端执行 sh scripts/start-dev-kaihong.sh，再点「重试」。';
              try {
                promptAction.showToast({ message: '开发端中枢未启动', duration: 2500 });
              } catch (x) {}
            }
          })
          .onHttpErrorReceive((e) => {
            if (e && e.response && Number(e.response.getResponseCode()) >= 400) {
              this.errText = '中枢返回 HTTP ' + String(e.response.getResponseCode()) +
                '。确认中枢已启动且 KH_DEV_MODE=1，再点「重试」。';
            }
          })
          .width('100%').height('100%')

        if (this.errText !== '') {
          Column() {
            Text('开发端中枢未就绪').fontSize(18).fontWeight(FontWeight.Bold)
              .fontColor('#dfe4ea').margin({ bottom: 12 })
            Text(this.errText).fontSize(13).fontColor('#9aa4b2')
              .textAlign(TextAlign.Center).maxLines(4).margin({ bottom: 18 })
            Button('重试').fontSize(14).fontColor('#ffffff').backgroundColor('#2E86C1')
              .height(40).onClick(() => this.reload())
          }
          .width('100%').height('100%').justifyContent(FlexAlign.Center)
          .padding({ left: 24, right: 24 }).backgroundColor('#14161a')
        }
      }
      .width('100%').layoutWeight(1)
    }
    .width('100%').height('100%').backgroundColor('#14161a')
  }
}
`;
const pagesDir = path.join(WORK, 'entry', 'src', 'main', 'ets', 'pages');
fs.mkdirSync(pagesDir, { recursive: true });
fs.writeFileSync(path.join(pagesDir, 'DevPage.ets'), DEV_PAGE, 'utf8');
const mainPages = path.join(WORK, 'entry', 'src', 'main', 'resources', 'base', 'profile', 'main_pages.json');
fs.writeFileSync(mainPages, JSON.stringify({ src: ['pages/DevPage'] }, null, 2));

console.log('=== 4/5 入口指向 DevPage ===');
const ability = path.join(WORK, 'entry', 'src', 'main', 'ets', 'entryability', 'EntryAbility.ets');
let e = fs.readFileSync(ability, 'utf8');
e = e.replace(/loadContent\(\s*'pages\/Index'/, "loadContent('pages/DevPage'");
fs.writeFileSync(ability, e);
if (!/pages\/DevPage/.test(e)) throw new Error('EntryAbility 入口未替换成功');

console.log('=== 5/5 精简（删掉客户前端，包体更小）===');
const www = path.join(WORK, 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
if (fs.existsSync(www)) {
  rmrf(www);
  fs.mkdirSync(www, { recursive: true });
  /* 签名链要求壳包内有 www/index.html 且带 KH_HARMONY 适配标记。
     DevPage 不加载这个占位页（它直连中枢 /admin），这里只为通过签名门禁。 */
  const PLACEHOLDER = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN"><head><meta charset="UTF-8"><title>鸿汇影·开发端</title>',
    '<script>var KH_HARMONY = 1; /* 签名链适配标记；面板由中枢 /admin 提供，本页不加载 */</script>',
    '</head><body><p>开发端面板由本机中枢提供，请用 DevPage 打开 /admin。</p></body></html>',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(www, 'index.html'), PLACEHOLDER, 'utf8');
}
console.log('  已精简 www/（' + fs.readdirSync(www).length + ' 项保留）');

if (SHELL_ONLY) {
  console.log('[shell-only] 隔离工程已就绪：' + WORK);
  process.exit(0);
}

console.log('=== 6/5 hvigor 编译未签名壳包 ===');
/* 平台差异收敛到 env 抽象的 findHvigor()：显式 KH_HVIGORW > OH_TOOLCHAIN/bin > ~/command-line-tools/bin > PATH，
   Win32 返回 hvigorw.bat、POSIX 返回 hvigorw；换机后不再写死任何本机绝对路径。
   从绝对路径反推 SDK base（<base>/bin/hvigorw[.bat] → <base>）供 OH_SDK_HOME 使用；
   若只拿到 PATH 命令名则沿用调用方已有的 OH_SDK_HOME。 */
const hvigor = khEnv.findHvigor();
if (!hvigor) throw new Error('未找到 hvigorw：可设 KH_HVIGORW / OH_TOOLCHAIN 指向本机 DevEco 工具链');
const hvAbs = path.isAbsolute(hvigor) && fs.existsSync(hvigor) ? hvigor : '';
const BASE = hvAbs ? path.dirname(path.dirname(hvAbs)) : '';
const hvEnv = Object.assign({}, process.env);
if (BASE) hvEnv.OH_SDK_HOME = path.join(BASE, 'sdk');
const hv = spawnSync(hvigor, ['--mode', 'module', '-p', 'product=default', 'assembleHap', '--no-daemon'],
  { cwd: WORK, env: hvEnv, stdio: 'inherit', shell: true });
if (hv.status !== 0) throw new Error('hvigor 编译失败（exit ' + hv.status + '）');

console.log('=== 7/7 复制签名材料到隔离工程并改独立 bundle ===');
const signSrc = path.join(SRC, 'signing');
const signDst = path.join(WORK, 'signing');
rmrf(signDst);
fs.mkdirSync(path.join(signDst, 'keys', 'sign'), { recursive: true });
/* 必须真复制而非 symlink：下面要改副本里的 BUNDLE_DEV 常量，绝不能碰到主仓脚本。 */
let rs = fs.readFileSync(path.join(signSrc, 'resign_hap.py'), 'utf8');
const rsBefore = rs;
rs = rs.replace(/BUNDLE_DEV\s*=\s*"[^"]*"/, 'BUNDLE_DEV = "' + BUNDLE + '"');
if (rs === rsBefore) throw new Error('隔离副本 resign_hap.py 的 BUNDLE_DEV 未找到，无法改独立 bundle');
fs.writeFileSync(path.join(signDst, 'resign_hap.py'), rs, 'utf8');
copyDir(path.join(signSrc, 'keys-official'), path.join(signDst, 'keys-official'));
/* profile 的 bundle-name 绑定在 p7b 里，且 p7b 存在时脚本直接复用 → 必须删掉旧 dev profile
   让 ensure_official_keys 按新 bundle 重新 sign-profile，否则装机身份仍是旧 bundle。 */
for (const f of ['profile-release-dev.p7b', 'profile-release-dev.json']) {
  const p = path.join(signDst, 'keys-official', f);
  if (fs.existsSync(p)) { fs.rmSync(p); console.log('  删除旧 profile：' + f); }
}
console.log('  签名材料已复制到隔离目录 · bundle=' + BUNDLE);

console.log('=== 8/8 official 链签名 ===');
const khJava = process.env.KH_JAVA || process.env.JAVA_HOME;
const env = Object.assign({}, process.env, {
  KH_HAP_VARIANT: 'dev',
  KH_HAP_CHAIN: 'official',
  KH_HAP_SHELL: path.join(WORK, 'entry', 'build', 'default', 'outputs', 'default', 'entry-default-unsigned.hap'),
  KH_HAP_ROOT: ROOT,
  /* 面板壳不是开发端观影包：dist 单独放隔离目录，别覆盖仓库 dist 的 dev 产物 */
  KH_HAP_DIST: path.join(WORK, 'dist'),
  OH_SDK_HOME: path.join(BASE, 'sdk')
});
if (khJava && !env.KH_JAVA) env.KH_JAVA = khJava;
const py = process.env.KH_PYTHON || 'python';
const sg = spawnSync(py, ['signing/resign_hap.py'], { cwd: WORK, env: env, stdio: 'inherit', shell: true });
if (sg.status !== 0) throw new Error('隔离工程签名失败（exit ' + sg.status + '）');

const hapOut = path.join(WORK, 'signing', 'keys', 'sign', 'HongHubMovie-dev.hap');
if (!fs.existsSync(hapOut)) throw new Error('签名产物不存在：' + hapOut);
console.log('完成：' + hapOut + '  (' + fs.statSync(hapOut).size + ' B)');
console.log('bundle=' + BUNDLE + ' · hubUrl=' + HUB_URL + ' · dist 输出在隔离工程 ' + path.join(WORK, 'dist'));

/* 交付：KH_DEV_HAP_DELIVER=1 时按版本号命名落到交付夹，供一体包 frames/ 与真机安装使用。
   命名带端口中继标记，避免和客户端 dev 包（HongHubMovie-dev.hap）混。 */
if (process.env.KH_DEV_HAP_DELIVER === '1') {
  const crypto = require('crypto');
  let ver = '0.0.0';
  try {
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'manifest.json'), 'utf8'));
    const sec = (mf.release && (mf.release.hap || mf.release.latest)) || {};
    ver = String(sec.versionName || ver);
  } catch (e) {}
  const port = (HUB_URL.match(/:(\d+)/) || [])[1] || '';
  const deliv = process.env.KH_DEV_HAP_DELIVERY || path.join(os.homedir(), 'Desktop', '鸿汇影项目', '交付', '开鸿端');
  fs.mkdirSync(deliv, { recursive: true });
  const name = '鸿汇影运维面板_v' + ver + (port ? '_' + port : '') + '.hap';
  const dst = path.join(deliv, name);
  fs.copyFileSync(hapOut, dst);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(dst)).digest('hex');
  fs.writeFileSync(dst + '.sha256', sha + '\n', 'utf8');
  console.log('已交付：' + dst + '  (' + fs.statSync(dst).size + ' B · sha256 ' + sha.slice(0, 16) + '…)');
}
