#!/usr/bin/env node
'use strict';
/* 发版链补齐变体 HAP：build-exe 只签客户版，dev 与 store 变体若缺会导致
   auto-release 一致性总检失败（dev 版本码 ≠ 发版+100）或商店包落后一个版本。
   用法：node scripts/sign-variants.js */
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
function run(script, env, required) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script)], {
    cwd: ROOT, stdio: 'inherit', env: Object.assign({}, process.env, env)
  });
  if (r.status !== 0) {
    if (required) { console.error('[sign-variants] ' + script + ' 失败，中止发版'); process.exit(1); }
    console.warn('[sign-variants] ' + script + ' 失败（非致命，继续）');
  }
}
console.log('=== 补签开发端 HAP 变体（版本码 +100）===');
run('hap-sign.js', { KH_HAP_VARIANT: 'dev' }, true);
console.log('=== 补签商店纯净 HAP 变体 ===');
run('build-store-hap.js', {}, false);
console.log('=== 变体 HAP 补签完成 ===');
