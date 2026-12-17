/* vod-collect 首分片耗时 & 多路选优 单测（本地假源，不碰外网）
   跑法：node scripts/vod-probe-test.js
   断言：慢源能测出耗时 / 两路时选快的 / 全死报 ok:false / 快源比慢源快一个量级 */
const http = require('http');
const path = require('path');
const SRC = path.join(__dirname, '..', '..', 'server', 'vod-collect.js');
const { probeOne, probeItem } = require(SRC);

const SEG = Buffer.alloc(1024, 0x47); // 1KB 假 ts 包
const M3U8 = (seg) => '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:600.0,\n' + seg + '\n#EXT-X-ENDLIST\n';

const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/slow.m3u8') { res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); return res.end(M3U8('/slow.ts')); }
  if (u === '/fast.m3u8') { res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); return res.end(M3U8('/fast.ts')); }
  if (u === '/slow.ts') { return setTimeout(() => { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.end(SEG); }, 1400); }
  if (u === '/fast.ts') { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); return res.end(SEG); }
  if (u === '/dead.m3u8') { res.writeHead(404); return res.end('nope'); }
  res.writeHead(404); res.end();
});

let fails = 0;
function ok(cond, msg, extra) {
  if (cond) console.log('  PASS  ' + msg + (extra ? '  ' + extra : ''));
  else { console.log('  FAIL  ' + msg + (extra ? '  ' + extra : '')); fails++; }
}

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const B = 'http://127.0.0.1:' + port;
  console.log('假源端口 ' + port);

  const slow = await probeOne(B + '/slow.m3u8', 8000);
  ok(slow.ok === true, '慢源仍判可用（不砍库）', 'why=' + slow.why);
  ok(typeof slow.fragMs === 'number' && slow.fragMs >= 1200, '慢源首分片耗时被测出', 'fragMs=' + slow.fragMs);

  const fast = await probeOne(B + '/fast.m3u8', 8000);
  ok(fast.ok === true && fast.fragMs < 600, '快源耗时正常', 'fragMs=' + fast.fragMs);
  ok(fast.fragMs < slow.fragMs, '快源明显快于慢源', fast.fragMs + ' < ' + slow.fragMs);

  const c1 = { urls: [B + '/slow.m3u8', B + '/fast.m3u8'] };
  const r1 = await probeItem(c1, 8000);
  ok(r1.ok === true, '两路可用 → 通过');
  ok(r1.url.indexOf('/fast.m3u8') >= 0, '选中快的那一路（慢的在前面也不选它）', 'url=' + r1.url);
  ok(c1.urls[0].indexOf('/fast.m3u8') >= 0, '快路被提到 urls[0]', 'urls[0]=' + c1.urls[0]);
  ok(c1.urls.length === 2, '另一路保留当备用', 'len=' + c1.urls.length);

  const c2 = { urls: [B + '/slow.m3u8', B + '/dead.m3u8'] };
  const r2 = await probeItem(c2, 8000);
  ok(r2.ok === true && r2.url.indexOf('/slow.m3u8') >= 0, '只有慢源可用时仍用它（不因慢而丢片）');

  const c3 = { urls: [B + '/dead.m3u8'] };
  const r3 = await probeItem(c3, 8000);
  ok(r3.ok === false, '全死 → ok:false', 'why=' + r3.why);

  console.log(fails ? ('\n结果：' + fails + ' 条失败') : '\n结果：全部通过');
  server.close();
  process.exit(fails ? 1 : 0);
});