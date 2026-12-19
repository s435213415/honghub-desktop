/* scripts/verify-crash-guard.js —— 崩溃看门狗自测（1.7.163）
 *
 * 直接测 lib/crash-guard.js 的真实逻辑（主进程用的就是这份），
 * 覆盖：连崩判定窗口 / 置安全模式 / 放弃阈值 / 稳定复位 / 落盘与脏数据容错。
 *
 * 用法：node scripts/verify-crash-guard.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../lib/crash-guard');

let pass = 0, fail = 0;
function ck(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? ' · ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' · ' + extra : '')); }
}

const tmp = path.join(os.tmpdir(), 'kh-crash-guard-test-' + process.pid);
const file = path.join(tmp, 'crash-guard.json');
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}

console.log('[1] 首次崩溃：计数 1，不进安全模式');
let t0 = 1700000000000;
let s1 = G.bump({}, t0, 'render-process-gone', 'crashed');
ck(s1.count === 1, 'count=1', 'count=' + s1.count);
ck(!s1.safeMode, '未进安全模式');

console.log('[2] 窗口内第二次崩溃：进安全模式');
let s2 = G.bump(s1, t0 + 60 * 1000, 'render-process-gone', 'crashed');
ck(s2.count === 2, 'count=2', 'count=' + s2.count);
ck(s2.safeMode === true, '已置 safeMode=true');
ck(s2.safeAt === t0 + 60000, 'safeAt 记录触发时刻');

console.log('[3] 超出 10 分钟窗口：重新计数，不叠加');
let s3 = G.bump(s2, t0 + 60 * 1000 + G.WINDOW_MS + 1, 'render-process-gone', 'crashed');
ck(s3.count === 1, '窗口外重置为 1', 'count=' + s3.count);
ck(s3.safeMode === true, '已进过安全模式的标记保持（由 healthy 复位）');

console.log('[4] 安全模式下的放弃阈值');
ck(!G.shouldGiveUp({ safeMode: true, count: 2 }), '安全模式 2 次还不放弃');
ck(G.shouldGiveUp({ safeMode: true, count: 3 }), '安全模式 3 次放弃自动恢复');
ck(!G.shouldGiveUp({ safeMode: false, count: 9 }), '非安全模式不套用放弃阈值');

console.log('[5] 稳定运行复位');
let h = G.healthy(t0 + 999);
ck(h.count === 0 && h.safeMode === false, 'healthy() 清计数并退出安全模式');

console.log('[6] 落盘 / 读取 / 脏数据容错');
ck(G.write(file, s2) === true, '写入成功');
let back = G.read(file);
ck(back.count === 2 && back.safeMode === true, '读回一致');
fs.writeFileSync(file, '{ 这不是 JSON');
let bad = G.read(file);
ck(bad && typeof bad === 'object' && !bad.count, '脏文件按空状态处理，不抛异常');
ck(G.read(path.join(tmp, 'nope', 'x.json')).count === undefined, '文件不存在返回空对象');
ck(G.write(path.join(tmp, 'deep', 'a', 'b.json'), { count: 1 }) === true, '父目录不存在时自动创建');

console.log('[7] 完整链路模拟：连崩两次 → 安全模式 → 稳定 90 秒 → 复位');
let st = {};
st = G.bump(st, t0, 'render-process-gone', 'oom');
st = G.bump(st, t0 + 5000, 'render-process-gone', 'crashed');
ck(st.safeMode && st.count === 2, '连崩两次进安全模式');
st = G.bump(st, t0 + 10000, 'render-process-gone', 'crashed');
ck(G.shouldGiveUp(st), '安全模式下第 3 次崩溃 → 放弃');
st = G.healthy(t0 + 200000);
ck(!st.safeMode && st.count === 0, '下次启动若稳定则复位');

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败（临时文件已清理）');
process.exit(fail ? 1 : 0);