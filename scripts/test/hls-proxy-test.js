/* HLS 代理 + TS 时间戳归一回归测试（1.7.185）
   覆盖：断点 TS 分片 PTS 连续、DISCONTINUITY 移除、Content-Type、
   EXT-X-MEDIA 子清单按清单代理、代理 URL 不再把 token 拼进子地址。 */
'use strict';
const assert = require('assert');
const http = require('http');
const proxy = require('../../server/hls-proxy.js');
const norm = require('../../server/hls-ts-normalize.js');

function writeTs(buf, o, v) {
  v = ((v % 8589934592) + 8589934592) % 8589934592;
  buf[o] = (buf[o] & 0xF1) | ((Math.floor(v / 1073741824) & 0x07) << 1);
  buf[o + 1] = Math.floor(v / 4194304) & 0xFF;
  buf[o + 2] = ((Math.floor(v / 32768) & 0x7F) << 1) | 0x01;
  buf[o + 3] = Math.floor(v / 128) & 0xFF;
  buf[o + 4] = ((v & 0x7F) << 1) | 0x01;
}

function tsPacket(pid, pusi, payload) {
  const b = Buffer.alloc(188);
  b[0] = 0x47;
  b[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1F);
  b[2] = pid & 0xFF;
  b[3] = 0x10;
  Buffer.from(payload).copy(b, 4);
  return b;
}

function patPacket(pmtPid) {
  const s = [0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, (pmtPid >> 8) & 0x1F, pmtPid & 0xFF, 0, 0, 0, 0];
  return tsPacket(0, true, [0x00].concat(s));
}

function pmtPacket(pmtPid, videoPid, audioPid) {
  const s = [0x02, 0xB0, 0x17, 0x00, 0x01, 0xC1, 0x00, 0x00,
    (videoPid >> 8) & 0x1F, videoPid & 0xFF, 0xF0, 0x00,
    0x1B, (videoPid >> 8) & 0x1F, videoPid & 0xFF, 0xF0, 0x00,
    0x0F, (audioPid >> 8) & 0x1F, audioPid & 0xFF, 0xF0, 0x00, 0, 0, 0, 0];
  return tsPacket(pmtPid, true, [0x00].concat(s));
}

function pesPacket(pid, sid, ptsTicks, dtsTicks) {
  const po = 4;
  const payload = Buffer.alloc(188 - po);
  payload[0] = 0x00; payload[1] = 0x00; payload[2] = 0x01; payload[3] = sid;
  payload[4] = 0; payload[5] = 0;
  payload[6] = 0x80;
  const hasDts = dtsTicks !== undefined && dtsTicks !== null;
  payload[7] = hasDts ? 0xC0 : 0x80;
  payload[8] = hasDts ? 10 : 5;
  writeTs(payload, 9, ptsTicks);
  if (hasDts) writeTs(payload, 14, dtsTicks);
  return tsPacket(pid, true, payload);
}

function makeSegment(ptsBase) {
  const parts = [
    patPacket(0x1000),
    pmtPacket(0x1000, 0x100, 0x101),
    pesPacket(0x100, 0xE0, ptsBase, ptsBase - 3600),
    pesPacket(0x101, 0xC0, ptsBase + 1800),
  ];
  const b = Buffer.concat(parts);
  const ins = norm.inspect(b);
  assert(ins && ins.n === 2, '合成 TS 应解析出 2 条 PES');
  assert(ins.firstVideo >= 0 && ins.firstAudio >= 0, '应识别视频/音频 PID');
  return b;
}

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (r) => {
      const chunks = [];
      r.on('data', (d) => chunks.push(d));
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64url'); }

(async () => {
  /* 1) 归一化模块本身 */
  const src = makeSegment(90000 * 10);
  const out = norm.rewriteSegment(src, 90000 * 5);
  const ins = norm.inspect(out);
  /* 以最小 DTS 对齐累计起点（视频有 B 帧时 DTS 比 PTS 早 3600 ticks，避免首片 DTS 回绕） */
  assert.strictEqual(ins.min, 90000 * 5, '最小 DTS 应平移到目标起点');
  assert.strictEqual(ins.firstVideo, 90000 * 5 + 3600, '视频 PTS 应保持与 DTS 的 40ms 偏移');
  assert.strictEqual(ins.firstAudio, 90000 * 5 + 5400, '音频 PTS 应与视频 PTS 保持 20ms 偏移');
  assert.strictEqual(ins.max - ins.min, 5400, '段内音画时间差应保持不变');
  assert.strictEqual(ins.n, 2);

  /* 2) 假源 + 代理端到端 */
  const origin = http.createServer((req, res) => {
    if (req.url === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end([
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="中文",URI="/audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="a"',
        '/media.m3u8',
        '',
      ].join('\n'));
      return;
    }
    if (req.url === '/audio.m3u8' || req.url === '/media.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end([
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:5',
        '#EXTINF:5.0,',
        'seg0.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:5.0,',
        'seg1.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:5.0,',
        'seg2.ts',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'));
      return;
    }
    const m = /^\/seg(\d)\.ts$/.exec(req.url);
    if (m) {
      /* 故意让三段 PTS 跳变，模拟多片源硬拼 */
      const bases = [90000, 90000 * 12, 90000 * 27];
      const b = makeSegment(bases[Number(m[1])]);
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': b.length });
      res.end(b);
      return;
    }
    res.writeHead(404); res.end('no');
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  const originPort = origin.address().port;

  const send = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  const cors = () => {};
  const agent = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    proxy.handle(req, res, u, send, cors);
  });
  await new Promise((r) => agent.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + agent.address().port;

  const master = `http://127.0.0.1:${originPort}/master.m3u8`;
  let r = await get(base + '/api/hlsp?u=' + b64(master) + '&h=' + b64('{}'));
  assert.strictEqual(r.status, 200);
  const mt = r.body.toString();
  assert(mt.includes('/api/hlsp?u='), 'EXT-X-MEDIA 子清单应走 hlsp 而不是 hseg');
  assert(!/^\/api\/hseg.*audio/m.test(mt), '音频子清单不应被当分片代理');
  assert(!/token=/.test(mt), '重写后的地址不应带 token');

  const mediaPath = mt.split('\n').find((l) => l.startsWith('/api/hlsp?'));
  assert(mediaPath, '主清单应包含媒体清单地址');
  r = await get(base + mediaPath);
  assert.strictEqual(r.status, 200);
  const media = r.body.toString();
  assert(!media.includes('#EXT-X-DISCONTINUITY'), '多断点 VOD 清单应移除 DISCONTINUITY');
  const segs = media.split('\n').filter((l) => l.startsWith('/api/hseg?'));
  assert.strictEqual(segs.length, 3, '应重写出 3 个分片地址');
  assert(!/token=/.test(media), '分片地址不应带 token');

  for (let i = 0; i < 3; i++) {
    const sr = await get(base + segs[i]);
    assert.strictEqual(sr.status, 200);
    assert.strictEqual(sr.headers['content-type'], 'video/mp2t');
    const si = norm.inspect(sr.body);
    assert.strictEqual(si.n, 2);
    assert.strictEqual(si.min, i * 5 * 90000, `第 ${i} 段最小 DTS 起点应为累计时长`);
    assert.strictEqual(si.firstVideo, i * 5 * 90000 + 3600, '每段视频 PTS 应保持同样偏移');
    assert.strictEqual(si.max - si.min, 5400, '段内音画时间差应保持不变');
  }
  const st = proxy.stats();
  assert.strictEqual(st.playlists, 1);
  assert(st.entries >= 3);

  agent.close(); origin.close();
  console.log('PASS HLS 代理 + TS 归一：断点移除、PTS 连续、子清单与分片类型正确');
})().catch((e) => {
  console.error('FAIL', e && e.stack ? e.stack : e);
  process.exit(1);
});