/* 1.7.158b 播放上报闭环单测：fail×3 → 建单；firstFrame → 关单。
   为了不污染真实台账，跑之前备份 issues.json / play.jsonl，跑完还原。 */
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, '..', '..');
const DATA = path.join(SRC, 'server', 'data');
const ISSUE = path.join(DATA, 'issues.json');
const PLAY = path.join(DATA, 'play.jsonl');

const bakIssue = fs.existsSync(ISSUE) ? fs.readFileSync(ISSUE) : null;
const bakPlay = fs.existsSync(PLAY) ? fs.readFileSync(PLAY) : null;

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  PASS ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
}

try {
  const catalog = require(path.join(SRC, 'server', 'catalog.js'));
  ok(typeof catalog.ingestPlay === 'function', 'ingestPlay 可调用');

  const ID = 'movie:__loop_test_158b__';

  const r1 = catalog.ingestPlay({ catalogId: ID, action: 'fail', errorCode: 'all-sources-failed' });
  ok(r1.ok === true && !r1.issueOpened, '第 1 次 fail：只记埋点，不建单');

  const r2 = catalog.ingestPlay({ catalogId: ID, action: 'fail', errorCode: 'all-sources-failed' });
  ok(r2.ok === true && !r2.issueOpened, '第 2 次 fail：仍未到阈值');

  const r3 = catalog.ingestPlay({ catalogId: ID, action: 'fail', errorCode: 'all-sources-failed' });
  ok(!!r3.issueOpened, '第 3 次 fail：立即建单（issueOpened=' + r3.issueOpened + '）');

  const issues1 = JSON.parse(fs.readFileSync(ISSUE, 'utf8'));
  const opened = (issues1.list || []).filter(i => i.catalogId === ID && i.status !== 'resolved');
  ok(opened.length === 1, '台账里恰好 1 张未结单');
  ok(opened[0] && /3 次失败/.test(opened[0].reason || ''), '单子原因带失败次数：' + (opened[0] && opened[0].reason));
  ok(opened[0] && opened[0].type === 'platform', '点播单按 platform 归类');

  const r4 = catalog.ingestPlay({ catalogId: ID, action: 'fail', errorCode: 'all-sources-failed' });
  ok(!r4.issueOpened, '建单后计数清零，第 4 次 fail 不重复开单');

  const r5 = catalog.ingestPlay({ catalogId: ID, action: 'firstFrame', latencyMs: 900 });
  ok(r5.ok === true, 'firstFrame 上报被接受');

  const issues2 = JSON.parse(fs.readFileSync(ISSUE, 'utf8'));
  const still = (issues2.list || []).filter(i => i.catalogId === ID && i.status !== 'resolved');
  ok(still.length === 0, 'firstFrame 成功后该单自动关闭');
  const closed = (issues2.list || []).filter(i => i.catalogId === ID && i.resolvedBy === 'play-firstframe-ok');
  ok(closed.length === 1, '关单依据记为 play-firstframe-ok');

  const plays = fs.readFileSync(PLAY, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const mine = plays.filter(p => p.catalogId === ID);
  ok(mine.length === 5, 'play.jsonl 落 5 条（3 fail + 1 额外 fail + 1 firstFrame），实际 ' + mine.length);

  const bad = catalog.ingestPlay({ catalogId: '', action: 'fail' });
  ok(bad.ok === false, '空 catalogId 被拒');
  const badAct = catalog.ingestPlay({ catalogId: 'movie:x', action: 'hack' });
  ok(badAct.ok === false, '非法 action 被拒');
} catch (e) {
  fail++;
  console.log('  FAIL 异常：' + (e && e.stack || e));
} finally {
  try {
    if (bakIssue) fs.writeFileSync(ISSUE, bakIssue); else fs.unlinkSync(ISSUE);
    if (bakPlay) fs.writeFileSync(PLAY, bakPlay); else fs.unlinkSync(PLAY);
    console.log('  [cleanup] issues.json / play.jsonl 已还原');
  } catch (e) { console.log('  [cleanup] 还原失败：' + e.message); }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);