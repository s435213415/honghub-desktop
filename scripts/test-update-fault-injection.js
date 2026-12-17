#!/usr/bin/env node
'use strict';
/* 更新包多源自动换源 · 故障注入回归
   起本地 HTTP 故障源：A=HTTP 500，B=挂起超时，C=返回错包（SHA 不符），D=正常包。
   断言 tryDownloadAll 依次换源、记录每次失败原因、最终拿到正确包，且临时坏包被清掉。 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const us = require('../server/update-sources');

const GOOD = Buffer.from('KH-UPDATE-FAULT-INJECTION-GOOD-PACKAGE-1.7.156\n'.repeat(200));
const BAD = Buffer.alloc(GOOD.length, 0x58); /* 同体积不同内容，确保命中 SHA 校验分支 */
const GOOD_SHA = crypto.createHash('sha256').update(GOOD).digest('hex');
let pass = 0, fail = 0;
const ok = (cond, msg) => { console.log((cond ? '  [PASS] ' : '  [FAIL] ') + msg); cond ? pass++ : fail++; };

function download(url, dest, cb) {
  let done = false;
  const fin = (e, n) => { if (!done) { done = true; cb(e, n); } };
  const req = http.get(url, (res) => {
    if (res.statusCode !== 200) { res.resume(); return fin(new Error('HTTP ' + res.statusCode)); }
    const ws = fs.createWriteStream(dest);
    res.pipe(ws);
    ws.on('finish', () => { try { ws.close(() => fin(null, fs.statSync(dest).size)); } catch (e) { fin(null, fs.statSync(dest).size); } });
    ws.on('error', fin);
  });
  req.on('error', fin);
  req.setTimeout(400, () => { req.destroy(); fin(new Error('timeout')); });
}

(async function main() {
  let mode = 'faults';
  const srv = http.createServer((req, res) => {
    if (req.url === '/good') { res.writeHead(200, { 'Content-Length': GOOD.length }); res.end(GOOD); return; }
    if (mode === 'allfail') { res.writeHead(503); res.end('down'); return; }
    if (req.url === '/500') { res.writeHead(500); res.end('boom'); return; }
    if (req.url === '/hang') { return; /* 故意不响应，触发超时 */ }
    if (req.url === '/bad') { res.writeHead(200, { 'Content-Length': BAD.length }); res.end(BAD); return; }
    res.writeHead(404); res.end('nf');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-upd-fi-'));
  const cands = [
    { url: base + '/500', label: 'A-500', sha256: GOOD_SHA, size: GOOD.length },
    { url: base + '/hang', label: 'B-timeout', sha256: GOOD_SHA, size: GOOD.length },
    { url: base + '/bad', label: 'C-corrupt', sha256: GOOD_SHA, size: GOOD.length },
    { url: base + '/good', label: 'D-good', sha256: GOOD_SHA, size: GOOD.length }
  ];
  console.log('=== 更新包多源故障注入 ===');
  const r = await new Promise((resolve) => us.tryDownloadAll(cands, { dir, download }, (err, out) => resolve({ err, out })));
  ok(!r.err && !!r.out, '故障注入后仍下载成功（err=' + (r.err && r.err.message || '-') + '）');
  ok(r.out && r.out.from === 'D-good', '自动换到最后一个正常源（from=' + (r.out && r.out.from) + '）');
  ok(r.out && r.out.attempts.length === 3, '前 3 个故障源均被记录并跳过（attempts=' + (r.out && r.out.attempts.length) + '）');
  const why = (r.out ? r.out.attempts : []).map((a) => a.label + ':' + a.error).join(' | ');
  ok(/A-500.*HTTP 500/.test(why) && /B-timeout.*timeout/.test(why) && /C-corrupt.*SHA256/.test(why), '失败原因逐条准确：' + why);
  ok(r.out && fs.readFileSync(r.out.file).equals(GOOD), '落盘文件内容与正常源一致');
  ok(r.out && !fs.existsSync(r.out.file + '.part'), '换源后无残留 .part 半包');

  // 全部失效：应给出一份可读 attempts，供客户端状态条显示
  mode = 'allfail';
  const r2 = await new Promise((resolve) => us.tryDownloadAll(cands.slice(0, 3), { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'kh-upd-fi2-')), download }, (err, out) => resolve({ err, out })));
  ok(!!r2.err && Array.isArray(r2.err.attempts) && r2.err.attempts.length === 3, '全部源失效时报错并附 3 条尝试明细（' + (r2.err && r2.err.message) + '）');
  srv.close();
  console.log('\n=== 结果：' + pass + '/' + (pass + fail) + ' 通过 ===');
  process.exit(fail ? 1 : 0);
})();