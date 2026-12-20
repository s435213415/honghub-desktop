/* 端上采集器的离线自测（开发用，不进包）
   目的：在 Node 里跑 app/kh-net.js + app/kh-collect.js 的真实代码，
   用真实采集站验解析 / 去重 / 入库逻辑；Node 没有 CORS，能独立于 ArkWeb 判断逻辑对不对。
   用法：node scripts/test-collect-local.js [站点数] [页数] */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const maxSites = Number(process.argv[2]) || 2;
const pages = Number(process.argv[3]) || 1;

const sites = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/seed/vod-sources.json'), 'utf8')).sites || [];
const lib = [];
const store = {};

const ctx = {
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  fetch,
  AbortController,
  Promise,
  URL,
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  },
  /* 片库接口：与 kh-config.js / kh-admin.js 同名同义 */
  getRes: () => lib.slice(),
  khSaveResList: (list) => { lib.length = 0; for (const it of list) lib.push(it); },
  getStore: (k, d) => (k in store ? store[k] : d),
  setStore: (k, v) => { store[k] = v; },
  whSitesMap: () => ({}),
  toast: (m) => console.log('[toast]', m),
  render: () => {},
  KH_LIB_BYID: {}
};
ctx.window = ctx;
ctx.globalThis = ctx;

for (const f of ['app/kh-net.js', 'app/kh-collect.js']) {
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
}

ctx.window.KH_COLLECT_APIS = sites.slice(0, maxSites);

(async () => {
  const t0 = Date.now();
  const r = await ctx.window.khCollectRun({ maxSites, pages });
  const ms = Date.now() - t0;
  console.log('\n=== 结果 ===');
  console.log('耗时', ms, 'ms · 候选', r.total, '条 · 站点', r.sites.length, '个');
  for (const s of r.sites) console.log('  ', s.name, '→', s.n, '条', s.err ? ('· ' + s.err) : '');
  console.log('入库条数', lib.length);
  const pick = lib.slice(0, 3);
  for (const it of pick) {
    console.log('  ·', it.title, '|', it.category, '| 源', it.sources.length, '| 集', (it.eps || []).length, '| 封面', it.cover ? '有' : '无');
    console.log('    首源', it.sources[0] && it.sources[0].url);
  }
  const bad = lib.filter((x) => !x.sources.length || !x.sources[0].url || !/^https?:\/\//.test(x.sources[0].url));
  console.log('地址异常条目', bad.length);
  const multi = lib.filter((x) => (x.eps || []).length > 1).length;
  console.log('多集条目', multi, '/', lib.length);
  console.log('状态桶', ctx.window.khCollectStatus().runs, '轮');
})();