#!/usr/bin/env node
'use strict';
/* 客户包前端实渲染验收：把「鸿汇影免安装 1.7.160.zip」里的 app 目录起本地静态服务，
   用真实浏览器打开客户版前端，切到设置页，检查 6 个区块是否都渲染。
   这验证的是「发出去的那个包里的文件」，不是源码仓库。 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..', 'dist', '_verify-unpacked', 'win-unpacked', 'resources', 'app');
const PORT = 8899;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

const srv = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/') p = '/app/index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('404'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});

(async () => {
  await new Promise(r => srv.listen(PORT, '127.0.0.1', r));
  const b = await chromium.launch({ executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  try {
    const p = await b.newPage({ viewport: { width: 1440, height: 2400 } });
    const errs = [];
    p.on('pageerror', e => errs.push(String(e && e.message || e)));
    await p.goto('http://127.0.0.1:' + PORT + '/app/index.html', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(3000);
    const entered = await p.evaluate(() => {
      try {
        if (typeof window.state === 'undefined' || typeof window.render !== 'function') return { ok: false, r: 'state/render 未就绪（可能被客户版守卫拦住）' };
        window.state.view = 'settings';
        window.render();
        return { ok: true };
      } catch (e) { return { ok: false, r: String(e && e.message || e) }; }
    });
    await p.waitForTimeout(1500);
    const info = await p.evaluate(() => {
      const ids = ['setNet', 'setVer', 'setBoot', 'setBak', 'setHub', 'setMisc'];
      const got = {};
      ids.forEach(i => { const el = document.getElementById(i); got[i] = el ? (el.textContent || '').replace(/\s+/g, ' ').trim().length : 0; });
      const verLine = (document.getElementById('setVer') || {}).textContent || '';
      return {
        got,
        softGpu: document.getElementById('khSoftGpu') ? 1 : 0,
        mainLen: (document.getElementById('main') || {}).innerHTML ? document.getElementById('main').innerHTML.length : 0,
        verText: verLine.replace(/\s+/g, ' ').trim().slice(0, 90)
      };
    });
    await p.screenshot({ path: path.join(__dirname, '..', 'dist', 'package-settings-verify.png'), fullPage: true });
    console.log(JSON.stringify({ entered, ...info, pageerrs: errs.length }, null, 1));
    const missing = ['setNet', 'setVer', 'setBoot', 'setBak', 'setHub', 'setMisc'].filter(i => !(info.got[i] > 0));
    console.log(missing.length ? ('结论：缺块 ' + missing.join(',')) : '结论：6 块全部渲染');
  } finally {
    await b.close();
    srv.close();
  }
})().catch(e => { console.error(e); try { srv.close(); } catch (x) {} process.exit(1); });