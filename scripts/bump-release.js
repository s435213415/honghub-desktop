#!/usr/bin/env node
'use strict';
/* 一键「升一个版本号 + 立刻出客户包」。

   为什么必须绑在一起：
   scripts/version.js --bump 会把 dist 里的发布清单也改成新版本号，但二进制还是旧的那份。
   这个空档里如果有客户刚好检查更新，会看到「有新版本」→ 下载旧包 → 清单里的 SHA256 正好也是
   旧包的 → 校验通过 → 装上去版本号显示新的、内容还是旧的，也就是一次假升级。
   所以顺序是：先给清单挂暂缓下发（hold，客户端认这个字段）→ 再 bump → 再出包（出包会整份重写清单，
   hold 自然消失）→ 最后兜底检查一次 hold 有没有残留。

   用法：node scripts/bump-release.js            patch 位 +1（1.7.150 → 1.7.151）
        node scripts/bump-release.js --minor    次版本 +1
        node scripts/bump-release.js --major    主版本 +1
   跑完约 4~6 分钟，中间别关窗口。 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST_MF = path.join(ROOT, 'dist', 'remote-manifest.json');
const ARGS = process.argv.slice(2);
const KIND = ARGS.includes('--major') ? 'major' : (ARGS.includes('--minor') ? 'minor' : 'patch');

function log(s) { console.log('[升版] ' + s); }

function run(script, args) {
  log('执行 node ' + script + ' ' + args.join(' '));
  const r = spawnSync(process.execPath, [path.join(ROOT, script)].concat(args), {
    cwd: ROOT, stdio: 'inherit',
    env: Object.assign({}, process.env, { KH_DEV_MODE: '1' })
  });
  return r.status == null ? 1 : r.status;
}

/* 1. 挂暂缓下发 */
let holdSet = false;
try {
  if (fs.existsSync(DIST_MF)) {
    const j = JSON.parse(fs.readFileSync(DIST_MF, 'utf8'));
    j.hold = true;
    j.holdReason = '正在出新版，完成后自动恢复';
    fs.writeFileSync(DIST_MF, JSON.stringify(j, null, 2) + '\n');
    holdSet = true;
    log('已挂暂缓下发（hold）：出包过程中客户不会看到"新号旧包"');
  } else {
    log('没找到 dist/remote-manifest.json：可能还没出过包，跳过 hold');
  }
} catch (e) { log('挂 hold 跳过：' + e.message); }

/* 2. 升版本号（--bump 或 --bump=minor/major） */
const bumpArg = (KIND === 'patch') ? '--bump' : ('--bump=' + KIND);
const c1 = run('scripts/version.js', [bumpArg]);
if (c1 !== 0) {
  log('升版本号失败（退出码 ' + c1 + '）。清单仍挂着 hold，客户会看到"暂缓下发"；修好后重跑本脚本即可。');
  process.exit(c1 || 1);
}

/* 3. 出客户包 */
const c2 = run('scripts/oneclick-release.js', ['--skip-hap']);
if (c2 !== 0) {
  log('出包失败（退出码 ' + c2 + '）。清单可能仍挂着 hold，客户会看到"暂缓下发"，不会下到错误包。');
  process.exit(c2 || 1);
}

/* 4. 交付收拢：把桌面刚生成的版本夹收进 鸿汇影项目\交付\，桌面不留版本夹。
     双保险：oneclick 里也有这一步，这里再跑一次是幂等的（没可动的就什么都不做）。 */
const c3 = run('scripts/tidy-delivery.js', []);
if (c3 !== 0) log('交付收拢告警（不影响发版）：桌面可能还留着版本夹，可手动跑 node scripts/tidy-delivery.js');

/* 5. 兜底：清单里不该再有 hold */
try {
  const j = JSON.parse(fs.readFileSync(DIST_MF, 'utf8'));
  if (j.hold) {
    delete j.hold;
    delete j.holdReason;
    fs.writeFileSync(DIST_MF, JSON.stringify(j, null, 2) + '\n');
    log('出包后清单仍带 hold，已清除');
  }
  log('完成：新版本 ' + (j.versionName || '?') + ' · #' + (j.versionCode || '?'));
  log('下一步：打开 http://127.0.0.1:8787/get 看三件是不是新的，再决定要不要通知客户。');
} catch (e) {
  log('收尾检查失败：' + e.message);
  if (holdSet) log('如果客户反馈"暂缓下发"，把 dist/remote-manifest.json 里的 hold 字段删掉即可。');
}