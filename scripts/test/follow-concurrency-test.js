/* 1.7.158c 单测：追更并发改造
   原来 refreshFollowed 是纯串行 for 循环 + 单条 12s 超时，400 部最坏 80 分钟，
   比 30 分钟一轮的间隔还长。改成受控并发后要保证三件事：
     ① 真的并行（总耗时接近 单条耗时 × 条数 / 并发数）
     ② 并发数受控（不超上限，否则会打死采集站）
     ③ 写片库仍然串行（addMany 不同时进）
   全部用假 collector / 假 library，不碰外网、不写真实片库。 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS  ' + label + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async function () {
  try {
    /* 先把真实模块拿到手，再覆写它的导出函数 —— auto-follow 里 require 的是
       同一个模块对象，覆写对它是可见的，不用真去打采集站。 */
    const collector = require(path.join(ROOT, 'server', 'vod-collect.js'));
    const vodLibrary = require(path.join(ROOT, 'server', 'vod-library.js'));
    const autoFollow = require(path.join(ROOT, 'server', 'auto-follow.js'));

    const N = 8;
    const CONC = 4;
    const LATENCY = 40;         /* 每条 detail 假耗时 */
    const titles = [];
    const lib = [];
    for (let i = 0; i < N; i++) {
      const t = '__conc_test_' + i;
      titles.push(t);
      lib.push({
        id: 'id' + i, title: t, enabled: true,
        note: '采集：光速资源（' + (100 + i) + '）',
        eps: [{ urls: ['http://x/1.m3u8'] }, { urls: ['http://x/2.m3u8'] }],
        urls: ['http://x/1.m3u8']
      });
    }

    let inflight = 0, peak = 0, calls = 0;
    collector.fetchDetail = async function (api, vid) {
      calls++;
      inflight++; peak = Math.max(peak, inflight);
      await sleep(LATENCY);
      inflight--;
      /* 偶数号分集变多（2 → 4），奇数号没变，用来验证两条分支都对 */
      const idx = Number(vid) - 100;
      const n = idx % 2 === 0 ? 4 : 2;
      const eps = [];
      for (let k = 0; k < n; k++) eps.push({ urls: ['http://y/' + k + '.m3u8'] });
      return { eps: eps };
    };
    vodLibrary.readAll = function () { return lib; };

    let addCalls = 0, addConcurrent = 0, addPeak = 0;
    vodLibrary.addMany = async function (list) {
      addCalls++;
      addConcurrent++; addPeak = Math.max(addPeak, addConcurrent);
      await sleep(10);
      addConcurrent--;
      return { added: 0, updated: list.length };
    };

    const t0 = Date.now();
    const rep = await autoFollow.refreshFollowed({ titles: titles, concurrency: CONC });
    const took = Date.now() - t0;

    console.log('  —— 实测：' + N + ' 部 / 并发 ' + CONC + ' / 单条 ' + LATENCY + 'ms → ' + took + 'ms，峰值并发 ' + peak);

    ok(calls === N, 'N 部全部回捞过', 'calls=' + calls);
    ok(rep.checked === N, 'report.checked = ' + N, 'checked=' + rep.checked);
    /* 串行要 8×40=320ms；并发 4 应接近 80–140ms */
    ok(took < 220, '确认真并行（耗时远小于串行的 ' + (N * LATENCY) + 'ms）', took + 'ms');
    ok(peak <= CONC, '并发不超过上限 ' + CONC, 'peak=' + peak);
    ok(peak >= 2, '确实产生了并发（不是退化成串行）', 'peak=' + peak);
    ok(addPeak === 1, '写片库始终串行（addMany 不并发）', 'addPeak=' + addPeak);
    ok(addCalls === 4, '4 部有新集 → 4 次写库', 'addCalls=' + addCalls);
    ok(rep.updated.length === 4, '4 部记进 updated', 'len=' + rep.updated.length);
    ok(rep.errors.length === 0, '没有异常', 'errors=' + rep.errors.length);
    ok(rep.updated.every(u => u.from === 2 && u.to === 4), '集数 2 → 4 记录正确');
    ok(rep.skipped.length === 4, '4 部没变多 → 记 skipped', 'skipped=' + rep.skipped.length);
    ok(rep.skipped.every(s => /分集没变多/.test(s.why || '')), '跳过原因写明「分集没变多」');

    /* 并发上限 1 时应退化成串行，耗时约 N×LATENCY */
    const t1 = Date.now();
    await autoFollow.refreshFollowed({ titles: titles, concurrency: 1 });
    const took1 = Date.now() - t1;
    ok(took1 > took * 2, 'concurrency=1 明显比并发慢（受控有效）', took1 + 'ms vs ' + took + 'ms');
  } catch (e) {
    fail++;
    console.log('  FAIL 异常：' + (e && e.stack || e));
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();