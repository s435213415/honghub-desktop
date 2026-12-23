#!/usr/bin/env node
'use strict';
/* 鸿汇影桌面端出包流水线（1.7.180 修复顺序）
   旧 pack:release 把 archive-release 放在 build-exe 内部、客户版 build-client-exe 之前，
   版本 bump 后必因「客户版指纹还是上一版」exit 1，整条链断在客户包之前。
   这里按正确顺序串起来：
     version(可选 bump) → 证据门禁 → 开发端 build-exe（跳过早期归档）→ 变体 HAP
     → 客户纯净版 build-client-exe → 终版归档 → auto-release（站点/清单/桌面交付）
     → 开发端热同步 → 交付收拢
   用法：node scripts/pack-release.js [--bump]
*/
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const BUMP = process.argv.includes('--bump');

const steps = [];
function step(label, script, argv, extraEnv) {
  steps.push({ label, script, argv: argv || [], env: extraEnv || {} });
}
if (BUMP) step('版本号 +1', 'version.js', ['--bump']);
step('证据门禁', 'check-alert-evidence.js');
step('开发端桌面出包（含 HAP / 清单）', 'build-exe.js', ['--no-bump'], { KH_SKIP_EARLY_ARCHIVE: '1' });
step('补签 dev / store HAP 变体', 'sign-variants.js');
step('客户纯净版 Setup + 免安装 zip', 'build-client-exe.js');
step('终版归档与可回滚索引', 'archive-release.js');
step('同步站点 / 清单 / 桌面交付', 'auto-release.js');
step('开发端固定目录热同步', 'sync-dev-hotdir.js');
step('交付收拢', 'tidy-delivery.js');
step('下载站历史版本收敛（保留最近 5 个）', 'prune-site.js', ['--apply']);

console.log('=== 鸿汇影出包流水线 ' + new Date().toLocaleString('zh-CN') + (BUMP ? '（升版）' : '（不升版）') + ' ===');
for (let i = 0; i < steps.length; i++) {
  const s = steps[i];
  console.log('\n>>> [' + (i + 1) + '/' + steps.length + '] ' + s.label);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', s.script)].concat(s.argv), {
    cwd: ROOT,
    stdio: 'inherit',
    env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', KH_LOCAL_BUILD: '0' }, s.env)
  });
  if (r.status !== 0) {
    console.error('\n✗ 步骤失败：' + s.label + '（exit=' + r.status + '），流水线中止');
    process.exit(r.status || 1);
  }
}
console.log('\n✓ 出包流水线全部完成');