#!/usr/bin/env node
'use strict';
/* 片库可播性抽样探活：随机取 N 条，按播放器真实取法（GET + Range）探首字节。
   用途：回答「库里 3869 部，到底多少真能看」。不做任何写操作。 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'server', 'seed', 'vod.jsonl');
const N = Number(process.argv[2] || 80);
const TIMEOUT = Number(process.argv[3] || 6000);

const rows = fs.readFileSync(SRC, 'utf8').split(/\r?\n/).filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch (e) { return null; } })
  .filter((r) => r && r.enabled !== false && r.title);

function pick(arr, n) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, n);
}

function urlOf(r) {
  const u = (typeof r.urls === 'string' && r.urls) ? r.urls : (Array.isArray(r.urls) ? r.urls[0] : (r.url || ''));
  return String(u || '');
}

function probe(url) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { resolve({ ok: false, code: 'bad-url' }); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const t0 = Date.now();
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'Range': 'bytes=0-2047', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHubProbe/1.0', 'Accept': '*/*' },
      timeout: TIMEOUT, rejectUnauthorized: false
    }, (res) => {
      const code = res.statusCode || 0;
      const ct = String(res.headers['content-type'] || '');
      let got = 0;
      res.on('data', (c) => { got += c.length; if (got >= 1024) res.destroy(); });
      res.on('end', () => resolve({ ok: code >= 200 && code < 400 && got > 0, code, ct, ms: Date.now() - t0, bytes: got }));
      res.on('close', () => resolve({ ok: code >= 200 && code < 400 && got > 0, code, ct, ms: Date.now() - t0, bytes: got }));
      res.on('error', () => resolve({ ok: code >= 200 && code < 400, code, ct, ms: Date.now() - t0, bytes: got }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 'timeout', ms: Date.now() - t0 }); });
    req.on('error', (e) => resolve({ ok: false, code: 'err:' + (e.code || e.message), ms: Date.now() - t0 }));
    req.end();
  });
}

(async () => {
  const sample = pick(rows, N);
  const byCat = {}, byHost = {}, rowsOut = [];
  let ok = 0;
  const CONC = 8;
  for (let i = 0; i < sample.length; i += CONC) {
    const chunk = sample.slice(i, i + CONC);
    const res = await Promise.all(chunk.map((r) => probe(urlOf(r)).then((p) => ({ r, p }))));
    for (const { r, p } of res) {
      const cat = r.category || '未分类';
      let host = '';
      try { host = new URL(urlOf(r)).host; } catch (e) { host = '?'; }
      byCat[cat] = byCat[cat] || { n: 0, ok: 0 };
      byCat[cat].n++; if (p.ok) byCat[cat].ok++;
      byHost[host] = byHost[host] || { n: 0, ok: 0, codes: {} };
      byHost[host].n++; if (p.ok) byHost[host].ok++;
      byHost[host].codes[String(p.code)] = (byHost[host].codes[String(p.code)] || 0) + 1;
      if (p.ok) ok++;
      rowsOut.push({ cat, host, title: r.title, ok: p.ok, code: p.code, ms: p.ms, ct: p.ct || '' });
    }
  }
  const pct = (a, b) => b ? Math.round(a / b * 100) : 0;
  console.log('样本 ' + sample.length + ' / 库 ' + rows.length + ' · 可播 ' + ok + ' (' + pct(ok, sample.length) + '%)');
  console.log('\n[按类]');
  Object.keys(byCat).sort((a, b) => byCat[b].n - byCat[a].n).forEach((k) => {
    const v = byCat[k];
    console.log('  ' + k.padEnd(6) + ' ' + String(v.ok).padStart(3) + '/' + String(v.n).padStart(3) + '  ' + pct(v.ok, v.n) + '%');
  });
  console.log('\n[按站点]');
  Object.keys(byHost).sort((a, b) => byHost[b].n - byHost[a].n).forEach((k) => {
    const v = byHost[k];
    console.log('  ' + k.padEnd(34) + ' ' + String(v.ok).padStart(3) + '/' + String(v.n).padStart(3) + '  ' + pct(v.ok, v.n) + '%  ' + JSON.stringify(v.codes));
  });
  const outFile = path.join(ROOT, 'logs', 'probe-' + new Date().toISOString().slice(0, 10) + '.jsonl');
  try { fs.appendFileSync(outFile, rowsOut.map((x) => JSON.stringify(x)).join('\n') + '\n'); console.log('\n明细：' + path.relative(ROOT, outFile)); } catch (e) {}
})();