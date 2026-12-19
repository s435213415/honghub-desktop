#!/usr/bin/env node
'use strict';
/* 验证 HAP 内置片库真的可用：把构建后的 www 起静态服务，用 Edge 以 ArkWeb UA 打开，
   清空中枢地址模拟「连不上中枢」，直接调 khSeedPage / khVodPageFetch 看能不能出片。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const WWW = path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 8898;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.jsonl': 'application/x-ndjson' };

const srv = http.createServer(function (req, res) {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(WWW, p);
  if (!fp.startsWith(WWW) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    /* 静态服务没有 /api/*：回一段合法 JSON，免得前端 r.json() 抛错污染 pageerror 判据 */
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"ok":false}');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

(async function () {
  await new Promise(function (r) { srv.listen(PORT, '127.0.0.1', r); });
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Linux; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) ArkWeb/4.1 Chrome/114.0.0.0 Safari/537.36 KaihongOS'
  });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', function (e) { errs.push(String(e && e.message || e)); });
  await page.addInitScript(function () { window.KH_HUB = ''; });   // 模拟没有中枢
  /* 真正隔离：khVodHubBase() 会在 KH_HUB 为空时回退到默认中枢地址，
     所以还要把片库接口本身打到失败，才等价于「设备连不上中枢」。 */
  await page.route('**/vod-page.json*', function (route) {
    route.fulfill({ status: 503, contentType: 'application/json', body: '{"ok":false}' });
  });
  await page.goto('http://127.0.0.1:' + PORT + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const r = await page.evaluate(async function () {
    const out = { seedCapable: false, hasFns: {}, total: 0, cats: {}, pageCount: 0, pageTotal: 0, titles: [], viaFetchTotal: 0, viaFetchLocal: false, searchHit: 0, err: '' };
    try {
      out.seedCapable = (typeof khSeedCapable === 'function') && khSeedCapable();
      out.hasFns = { khSeedPage: typeof khSeedPage, khSeedEnsure: typeof khSeedEnsure, khVodPageFetch: typeof khVodPageFetch };
      const all = await khSeedEnsure();
      out.total = all.length;
      for (const it of all) { out.cats[it.category] = (out.cats[it.category] || 0) + 1; }
      const pg = await khSeedPage({ limit: 5, cat: '电影' });
      out.pageCount = pg.resources.length; out.pageTotal = pg.total;
      out.titles = pg.resources.map(function (x) { return x.title; });
      const vf = await khVodPageFetch({ limit: 3 });
      out.viaFetchTotal = vf.total; out.viaFetchLocal = !!vf.local;
      const s = await khSeedPage({ limit: 5, q: 'Running' });
      out.searchHit = s.total;
    } catch (e) { out.err = String(e && e.message || e); }
    return out;
  });
  console.log('  ArkWeb 环境识别: ' + r.seedCapable);
  console.log('  函数就位: ' + JSON.stringify(r.hasFns));
  console.log('  内置片库总数: ' + r.total);
  console.log('  分类分布: ' + Object.keys(r.cats).sort(function (a, b) { return r.cats[b] - r.cats[a]; }).map(function (k) { return k + ' ' + r.cats[k]; }).join(' · '));
  console.log('  「电影」分类第一页: ' + r.pageCount + ' 条 / 共 ' + r.pageTotal + ' 部 → ' + r.titles.join('、'));
  console.log('  khVodPageFetch 无中枢回退: total=' + r.viaFetchTotal + ' · local=' + r.viaFetchLocal);
  console.log('  搜索「Running」命中: ' + r.searchHit);
  if (r.err) console.log('  异常: ' + r.err);
  console.log('  pageerror: ' + (errs.length ? errs.join(' | ') : '0'));
  const ok = r.total > 3000 && r.pageTotal > 100 && r.pageCount === 5 && r.viaFetchLocal && errs.length === 0;
  console.log(ok ? '  [通过] 内置片库可用，装完不联网也能翻片库' : '  [失败] 内置片库没生效');
  await browser.close();
  srv.close();
  process.exit(ok ? 0 : 1);
})().catch(function (e) { console.error('验证失败: ' + (e && e.message || e)); srv.close(); process.exit(1); });