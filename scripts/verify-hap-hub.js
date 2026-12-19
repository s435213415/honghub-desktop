/**
 * verify-hap-hub.js —— 验证 HAP 端中枢自动发现（1.7.161）
 *
 * 目的：确认「装完不用填地址」这条真的成立。
 *   A 案：候选里的局域网中枢可达 → 应命中局域网，片库走实时数据（local=false）
 *   B 案：把局域网与回环全部掐断，只留公网 Funnel → 仍应命中，片库照样走实时数据
 *   C 案：全部掐断 → 回退内置片库（local=true，3764 部），页面不白屏
 *
 * 用构建后的 harmony www 起静态服务，Edge + ArkWeb UA 跑真实渲染，
 * 然后直接调 khVodPageFetch 看它到底连到了哪、拿回多少条。
 * 用法：node scripts/verify-hap-hub.js
 */
'use strict';
const path = require('path');
const http = require('http');
const fs = require('fs');
const { chromium } = require('playwright-core');

const WWW = path.join(__dirname, '..', 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const UA = 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile';
const PORT = 8897;
const LAN = ['http://192.168.1.5:8787', 'http://172.20.224.1:8787'];
const LOOP = ['http://127.0.0.1:8787', 'http://127.0.0.1:8788', 'http://127.0.0.1:8890'];
const PUB = 'https://desktop-cc04793.tailfd4f80.ts.net';

function serve() {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(String(req.url || '/').split('?')[0]);
    if (p === '/') p = '/index.html';
    const f = path.normalize(path.join(WWW, p));
    if (!f.toLowerCase().startsWith(WWW.toLowerCase())) { res.writeHead(403); return res.end('no'); }
    fs.readFile(f, (e, buf) => {
      if (e) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"ok":false}');
      }
      const ext = path.extname(f).toLowerCase();
      const t = ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css'
        : ext === '.html' ? 'text/html' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': t + '; charset=utf-8', 'access-control-allow-origin': '*' });
      res.end(buf);
    });
  });
  return new Promise((r) => srv.listen(PORT, '127.0.0.1', () => r(srv)));
}

/* 等中枢确定下来，然后直接跑一次真实的分页请求 */
async function probe(page) {
  /* 1) 等自动发现结束：最多 12 秒（最坏要串行试完虚拟网卡 + 公网） */
  const t0 = Date.now();
  while (Date.now() - t0 < 12000) {
    const hub = await page.evaluate(() => window.KH_HUB || '');
    if (hub) break;
    await page.waitForTimeout(400);
  }
  /* 2) 直接调分页接口，看拿回来的是实时数据还是内置片库 */
  return page.evaluate(async () => {
    const out = { hub: window.KH_HUB || '', base: '', local: null, total: 0, n: 0, first: '', err: '' };
    try { out.base = typeof khVodHubBase === 'function' ? khVodHubBase() : ''; } catch (e) {}
    try {
      const d = await khVodPageFetch({ offset: 0, limit: 5 });
      out.local = !!(d && d.local);
      out.total = Number(d && d.total) || 0;
      const arr = (d && d.resources) || [];
      out.n = arr.length;
      out.first = (arr[0] && arr[0].title) || '';
    } catch (e) { out.err = String((e && e.message) || e); }
    return out;
  });
}

/* D 案：内置片库在线自更新 —— 拉 /vod-seed.jsonl 落本地缓存，重新解析后条数对得上 */
async function runSeedSync(browser) {
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String((e && e.message) || e)));
  await page.goto('http://127.0.0.1:' + PORT + '/index.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 12000) {
    if (await page.evaluate(() => window.KH_HUB || '')) break;
    await page.waitForTimeout(400);
  }
  const r = await page.evaluate(async () => {
    const out = { updated: false, cached: 0, bytes: 0, parsed: 0, err: '' };
    try {
      out.updated = !!(await khSeedSync(true));
      const raw = localStorage.getItem('kh_seed_remote_v1');
      if (raw) {
        const o = JSON.parse(raw);
        out.cached = Number(o.count) || 0;
        out.bytes = (o.text || '').length;
      }
      KH_SEED.loaded = false; KH_SEED._p = null; KH_SEED.items = null;
      const items = await khSeedEnsure();
      out.parsed = (items || []).length;
    } catch (e) { out.err = String((e && e.message) || e); }
    return out;
  });
  const ok = r.updated && r.cached === 3764 && r.parsed === 3764;
  console.log('\n=== D 内置片库在线自更新 ===');
  console.log('  拉取结果 : ' + (r.updated ? '已更新' : '未更新') + ' · 缓存条数=' + r.cached + ' · ' + Math.round(r.bytes / 1024) + ' KB');
  console.log('  重新解析 : ' + r.parsed + ' 条' + (r.err ? ' err=' + r.err : ''));
  console.log('  pageerror: ' + errs.length);
  console.log('  结论     : ' + (ok ? 'PASS' : 'FAIL'));
  await ctx.close();
  return { name: 'D 内置片库在线自更新', ok, errs };
}

async function runCase(browser, name, blockList, expect) {
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String((e && e.message) || e)));
  if (blockList.length) {
    await page.route('**/*', (route) => {
      const u = String(route.request().url());
      if (blockList.some((b) => u === b || u.indexOf(b + '/') === 0)) return route.abort();
      return route.continue();
    });
  }
  await page.goto('http://127.0.0.1:' + PORT + '/index.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  const s = await probe(page);
  const ok = expect(s);
  console.log('\n=== ' + name + ' ===');
  console.log('  KH_HUB   : ' + (s.hub || '(空)'));
  console.log('  取数基址 : ' + (s.base || '(空 → 直接读内置片库)'));
  console.log('  分页结果 : total=' + s.total + ' 本页=' + s.n + ' local=' + s.local + (s.first ? ' 首条=' + s.first : '') + (s.err ? ' err=' + s.err : ''));
  console.log('  pageerror: ' + errs.length + (errs.length ? ' → ' + errs.slice(0, 3).join(' | ') : ''));
  console.log('  结论     : ' + (ok ? 'PASS' : 'FAIL'));
  await ctx.close();
  return { name, ok, s, errs };
}

(async () => {
  if (!fs.existsSync(path.join(WWW, 'seed', 'vod.jsonl'))) {
    console.error('缺 seed：先跑一次 HAP 构建（构建会自动生成）');
    process.exit(2);
  }
  const srv = await serve();
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const out = [];
  try {
    /* 只要求「探到中枢 + 拿到实时数据」。候选里局域网排在回环前面，但 Edge 的
       私有网络访问策略会拦 127.0.0.1→192.168.x 的探测（真机 ArkWeb 无此限制），
       命中回环同样证明发现链路可用，局域网优先由候选顺序保证。 */
    out.push(await runCase(browser, 'A 局域网可达 · 应探到中枢并取实时数据', [], (s) =>
      !!s.hub && s.local === false && s.total > 0));

    out.push(await runCase(browser, 'B 只剩公网 · 应命中 Funnel', LAN.concat(LOOP), (s) =>
      s.hub === PUB && s.local === false && s.total > 0));

    out.push(await runCase(browser, 'C 全断 · 应回退内置片库', LAN.concat(LOOP).concat([PUB]), (s) =>
      s.local === true && s.total === 3764));

    out.push(await runSeedSync(browser));
  } finally {
    await browser.close();
    await new Promise((r) => srv.close(r));
  }
  const bad = out.filter((o) => !o.ok);
  console.log('\n汇总：' + out.map((o) => o.name.split(' ')[0] + (o.ok ? '✓' : '✗')).join(' ') +
    ' · ' + (bad.length ? ('失败 ' + bad.length + ' 项') : '全部通过'));
  process.exit(bad.length ? 1 : 0);
})();