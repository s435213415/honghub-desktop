/* 单测汇总：把 scripts/test/*-test.js 逐个跑一遍，任一失败即非零退出。
   用法：npm test
   约定：新增单测文件命名 xxx-test.js 放本目录即自动纳入，不用改这个文件。
   这些都是本地假源/纯逻辑断言，不依赖外网，适合放进出包前门禁。 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const files = fs.readdirSync(__dirname).filter(f => /-test\.js$/.test(f)).sort();
if (!files.length) {
  console.log('scripts/test 下没有找到 *-test.js');
  process.exit(1);
}

let failed = 0;
for (const f of files) {
  console.log('\n===== ' + f + ' =====');
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; console.log('>>> ' + f + ' 失败 (exit=' + r.status + ')'); }
}

console.log('\n==========================');
console.log(failed ? '有 ' + failed + '/' + files.length + ' 个测试文件失败' : '全部 ' + files.length + ' 个测试文件通过');
process.exit(failed ? 1 : 0);