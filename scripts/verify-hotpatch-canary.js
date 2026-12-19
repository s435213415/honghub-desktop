/* 热补丁灰度 / 回滚自测（1.7.163）
   --------------------------------------------------------------
   真跑一遍服务端逻辑：发布 5% 灰度 → 200 台虚拟设备只有约 5% 命中 → 调到 0 全停
   → 调到 100 全量 → 回滚停用。跑完把 patches.json 还原，不留测试补丁。
   用法：node scripts/verify-hotpatch-canary.js
*/
'use strict';
const fs = require('fs');
const path = require('path');
const hp = require('../server/hotpatch');

const FILE = hp.FILE;
const bak = fs.existsSync(FILE) ? fs.readFileSync(FILE) : null;
const ID = 't-canary-' + Date.now().toString(36);
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ✓ ' + label + (extra ? ' · ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + label + (extra ? ' · ' + extra : '')); }
}
function hitRate(n, fpBase) {
  let hit = 0;
  for (let i = 0; i < n; i++) {
    const r = hp.check(Object.assign({ deviceId: 'dev-' + i + '-abc' }, fpBase));
    if (r && r.patch) hit++;
  }
  return hit;
}
function cleanup() {
  try {
    if (bak) fs.writeFileSync(FILE, bak);
    else if (fs.existsSync(FILE)) fs.unlinkSync(FILE);
    const dir = path.join(hp.DIR, 'files', ID);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) { console.log('清理失败：' + e.message); }
}

try {
  console.log('[1] 发布 5% 灰度补丁');
  const pub = hp.publish({
    id: ID, version: '1.7.163-test', rollout: 5,
    targets: { platform: ['windows'] },
    files: [{ path: 't.js', content: '/* canary test */' }],
    note: '灰度自测'
  });
  ok(pub.ok, '发布成功', pub.ok ? ('id=' + ID) : pub.error);
  if (!pub.ok) throw new Error('发布失败，后续测试跳过');
  ok(pub.patch.rollout === 5, 'rollout 落库 = 5', String(pub.patch.rollout));

  console.log('[2] 5% 灰度命中率（200 台虚拟设备，windows）');
  const h5 = hitRate(200, { platform: 'windows', version: '1.7.161', appCode: 1000275 });
  ok(h5 > 0 && h5 < 40, '命中数量落在 5% 量级', h5 + '/200');
  const h5b = hitRate(200, { platform: 'windows', version: '1.7.161', appCode: 1000275 });
  ok(h5 === h5b, '同一批设备重复查询结果稳定（不会跳变）', h5b + '/200');

  console.log('[3] 非目标平台不应命中');
  const hMac = hitRate(50, { platform: 'macos', version: '1.7.161' });
  ok(hMac === 0, 'macos 不命中', hMac + '/50');

  console.log('[4] 调到 0%（止血）');
  hp.setRollout(ID, 0);
  const h0 = hitRate(200, { platform: 'windows', version: '1.7.161' });
  ok(h0 === 0, '0% 时新设备全部不命中', h0 + '/200');

  console.log('[5] 调到 100%（全量）');
  hp.setRollout(ID, 100);
  const h100 = hitRate(200, { platform: 'windows', version: '1.7.161' });
  ok(h100 === 200, '100% 时全部命中', h100 + '/200');

  console.log('[6] 老客户端不带 deviceId 也要能拿到补丁（不能被灰度挡住）');
  hp.setRollout(ID, 5);
  const noDid = hp.check({ platform: 'windows', version: '1.7.161' });
  ok(!!noDid.patch, '无 deviceId → bucket 0 → 命中', noDid.patch ? noDid.patch.id : 'null');

  console.log('[7] 回滚');
  const rb = hp.rollback(ID);
  ok(rb.ok, '回滚返回成功', rb.note || '');
  hp.setRollout(ID, 100);
  const after = hp.check({ platform: 'windows', version: '1.7.161', deviceId: 'dev-1-abc' });
  ok(!after.patch || after.patch.id !== ID, '回滚后这条不再下发', after.patch ? after.patch.id : 'null');
} catch (e) {
  fail++;
  console.log('  ✗ 异常：' + ((e && e.message) || e));
} finally {
  cleanup();
  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败（测试数据已清理）');
  process.exit(fail ? 1 : 0);
}