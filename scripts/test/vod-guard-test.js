/* 1.7.158b 单测：探针新增的三道门
   ① 清单 >200KB / >2000 片 → heavy 标记（降权，不砍库）
   ② 分片域与清单域不同 → hostDiff 标记（vN.ppqrrs → vN.wujintsbf 那批的特征）
   ③ 首分片超过 12 秒才回第一字节 → 判不可用（起播必卡）
   全部用本地假源，不碰外网。 */
const http = require('http');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { probeOne, probeItem } = require(path.join(ROOT, 'server', 'vod-collect.js'));

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS  ' + label + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

function mkServer(handler) {
  return new Promise((res) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => res({ s, port: s.address().port }));
  });
}

const SEG = Buffer.alloc(1024, 7);

function playlist(segUrl, count, pad) {
  let t = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-PLAYLIST-TYPE:VOD\n';
  const tail = pad ? ('?' + 'x'.repeat(pad)) : '';
  for (let i = 0; i < count; i++) t += '#EXTINF:2.000000,\n' + segUrl + tail + '\n';
  return t + '#EXT-X-ENDLIST\n';
}

(async () => {
  /* A. 正常小清单 + 同域分片 */
  const a = await mkServer((req, res) => {
    if (/index\.m3u8/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(playlist('http://127.0.0.1:' + a.port + '/a1.ts', 30));
    } else { res.writeHead(206, { 'Content-Type': 'video/mp2t' }); res.end(SEG); }
  });
  console.log('假源 A 端口 ' + a.port);

  /* B. 超长清单：800 片但每行长 URL，体积 >200KB（只靠体积触发 heavy） */
  const b = await mkServer((req, res) => {
    if (/index\.m3u8/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(playlist('http://127.0.0.1:' + b.port + '/b1.ts', 800, 260));
    } else { res.writeHead(206, { 'Content-Type': 'video/mp2t' }); res.end(SEG); }
  });
  console.log('假源 B 端口 ' + b.port);

  /* C. 首分片极慢：收到请求后等 12.6 秒才回 */
  const c = await mkServer((req, res) => {
    if (/index\.m3u8/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(playlist('http://127.0.0.1:' + c.port + '/c1.ts', 40));
    } else {
      setTimeout(() => { res.writeHead(206, { 'Content-Type': 'video/mp2t' }); res.end(SEG); }, 12600);
    }
  });
  console.log('假源 C 端口 ' + c.port + '（首分片延迟 12.6s）');

  /* D. 清单在这里，分片指向 A（换域） */
  const d = await mkServer((req, res) => {
    if (/index\.m3u8/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(playlist('http://127.0.0.1:' + a.port + '/a1.ts', 30));
    } else { res.writeHead(404); res.end(); }
  });
  console.log('假源 D 端口 ' + d.port);

  console.log('\n--- ① 正常小清单 ---');
  const ra = await probeOne('http://127.0.0.1:' + a.port + '/index.m3u8', 8000);
  ok(ra.ok === true, '可用', 'why=' + ra.why);
  ok(ra.heavy === false, 'heavy=false');
  ok(ra.hostDiff === false, 'hostDiff=false');
  ok(Number.isFinite(ra.fragMs), 'fragMs 已记录', ra.fragMs + 'ms');
  ok(ra.listKB > 0 && ra.listKB < 200, 'listKB 合理', ra.listKB + 'KB');

  console.log('\n--- ② 超长清单：800 片 / 体积 >200KB ---');
  const rb = await probeOne('http://127.0.0.1:' + b.port + '/index.m3u8', 8000);
  ok(rb.ok === true, '仍判可用（只降权不砍库）', 'why=' + rb.why);
  ok(rb.heavy === true, 'heavy=true 已标记（体积门禁生效）');
  ok(rb.segs === 800, '片数识别正确', 'segs=' + rb.segs);
  ok(rb.listKB > 200, '体积超过 200KB', rb.listKB + 'KB');

  console.log('\n--- ③ 首分片 12.6 秒 ---');
  const rc = await probeOne('http://127.0.0.1:' + c.port + '/index.m3u8', 20000);
  ok(rc.ok === false, '判不可用');
  ok(/过慢/.test(String(rc.why)), '原因是「首分片过慢」', rc.why);
  ok(Number.isFinite(rc.fragMs) && rc.fragMs > 12000, '耗时被量出来', rc.fragMs + 'ms');

  console.log('\n--- ④ 分片换域 ---');
  const rd = await probeOne('http://127.0.0.1:' + d.port + '/index.m3u8', 8000);
  ok(rd.ok === true, '可用', 'why=' + rd.why);
  ok(rd.hostDiff === true, 'hostDiff=true 已标记', 'fragHost=' + rd.fragHost);

  console.log('\n--- ⑤ probeItem 透传（含 heavy 降权） ---');
  const item1 = { urls: ['http://127.0.0.1:' + b.port + '/index.m3u8', 'http://127.0.0.1:' + a.port + '/index.m3u8'] };
  const rp1 = await probeItem(item1, 8000);
  ok(rp1.ok === true, '两路都可用');
  ok(item1.urls[0].indexOf(String(a.port)) >= 0, '小清单那路被提到首位（heavy 降权生效）', item1.urls[0]);
  ok(rp1.heavy === false, '选中路 heavy=false');

  const item2 = { urls: ['http://127.0.0.1:' + c.port + '/index.m3u8'] };
  const rp2 = await probeItem(item2, 20000);
  ok(rp2.ok === false, '单路过慢源判不可用');

  [a, b, c, d].forEach((x) => x.s.close());
  console.log('\n结果：' + (fail ? ('失败 ' + fail + ' 条 / 通过 ' + pass + ' 条') : ('全部通过（' + pass + ' 条）')));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('脚本异常', e); process.exit(2); });