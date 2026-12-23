/* 鸿汇影 · 片库可播性巡检（1.7.143）
   目的：库里有 899 条不等于客户能看到 899 条能播的。这里逐条验第一路源，
   给出「能播 / 死链」的真实口径，并按品类与来源分组，避免「客户看的少」只能靠猜。

   用法：
     node server/vod-audit.js [--concurrency=12] [--timeout=8000] [--sample=50]
     node server/vod-audit.js --prune   淘汰确认死链（等于把 enabled 置 false，不删数据）
*/
const fs = require('fs');
const path = require('path');
const collect = require('./vod-collect');
const vod = require('./vod-library');

function arg(name, def) {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--' + name) { const n = argv[i + 1]; return (n && n.charAt(0) !== '-') ? n : true; }
    if (argv[i].startsWith('--' + name + '=')) { const v = argv[i].slice(name.length + 3); return v === '' ? true : v; }
  }
  return def;
}

const CONC = Math.max(1, Number(arg('concurrency', 12)) || 12);
const TMO = Math.max(2000, Number(arg('timeout', 8000)) || 8000);
const PRUNE = !!arg('prune', false);

async function main() {
  const items = vod.readAll();
  console.log('片库 ' + items.length + ' 条 · 并发 ' + CONC + ' · 单路超时 ' + TMO + 'ms');
  const alive = [], dead = [];
  let i = 0, done = 0;
  async function worker() {
    while (i < items.length) {
      const it = items[i++];
      /* 1.7.197：网页源条目（webplay）urls 是播放页，直接探必然判死；改走中枢现解析 */
      if (it && it.webplay === true && Array.isArray(it.urls) && it.urls[0]) {
        let ok = false;
        let why = '网页源解析失败';
        try {
          const wr = await require('./vod-webresolve').resolve(it.urls[0], {});
          ok = !!wr.ok;
          why = ok ? ('网页源可解析 ' + wr.urls.length + ' 路') : (wr.error || why);
        } catch (e) { why = '解析异常'; }
        (ok ? alive : dead).push({ it, why });
        done++;
        if (done % 100 === 0) console.log('  进度 ' + done + '/' + items.length + ' · 可用 ' + alive.length);
        continue;
      }
      const urls = Array.isArray(it.urls) ? it.urls.slice(0, 3) : [];
      let ok = false, why = '无播放地址';
      for (const u of urls) {
        try {
          const r = await collect.probeOne(u, TMO);
          if (r && r.ok) { ok = true; why = r.why; break; }
          why = (r && r.why) || why;
        } catch (e) { why = '探活异常'; }
      }
      (ok ? alive : dead).push({ it, why });
      done++;
      if (done % 100 === 0) console.log('  进度 ' + done + '/' + items.length + ' · 可用 ' + alive.length);
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));

  const byCat = {};
  for (const it of items) {
    const c = it.category || '未分类';
    byCat[c] = byCat[c] || { all: 0, ok: 0 };
    byCat[c].all++;
  }
  for (const a of alive) { const c = a.it.category || '未分类'; byCat[c].ok++; }

  console.log('\n=== 可播性 ===');
  console.log('能播 ' + alive.length + ' / ' + items.length + '（' + Math.round(alive.length / items.length * 100) + '%）· 死链 ' + dead.length);
  console.log('\n品类：');
  Object.keys(byCat).sort((a, b) => byCat[b].all - byCat[a].all).forEach((c) => {
    const x = byCat[c];
    console.log('  ' + c + '：' + x.ok + '/' + x.all + ' 能播');
  });
  if (dead.length) {
    console.log('\n死链样本（最多 10 条）：');
    dead.slice(0, 10).forEach((d) => console.log('  · ' + d.it.title + ' [' + d.it.category + '] ' + d.why));
  }
  if (PRUNE && dead.length) {
    const patch = dead.map((d) => Object.assign({}, d.it, { enabled: false, note: String(d.it.note || '').slice(0, 100) + ' · 巡检死链 ' + new Date().toISOString().slice(0, 10) }));
    const r = vod.addMany(patch);
    console.log('\n已标记下架 ' + r.updated + ' 条 → 库内 ' + r.count + '（数据文件仍在，可回滚）');
  }
}

main().catch((e) => { console.error('失败：' + (e && e.message)); process.exit(1); });