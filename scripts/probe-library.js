/* 鸿汇影 · 点播库可播性体检（按「设备能不能真播」判，而不是按「清单能不能下」判）
   用法（工程根目录）： node scripts/probe-library.js [--json]
   判定口径：
     TS 明文     首分片首字节 0x47（MPEG-TS sync）且清单无 #EXT-X-KEY AES → 设备可播
     MP4/流      首分片以 0x00 0x00 0x00/0x01 开头（mp4 / mpeg4） → 设备可播
     JPEG 伪装   首字节 FF D8：采集站把图片当切片，hls.js 拿到解不出画面 → 设备播不了
     加密       清单带 #EXT-X-KEY:METHOD=AES-128/SAMPLE-AES → 设备播不了
     其它/失败   HTTP 非 200、无分片、超时等 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'server', 'data', 'vod.jsonl');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub-Probe/1.0';
const TIMEOUT = 12000;

function firstUrl(it) {
  const eps = Array.isArray(it.eps) && it.eps.length ? it.eps : null;
  const list = eps ? eps[0].urls : it.urls;
  return (list && list[0]) || '';
}

async function probeOne(it) {
  const u = firstUrl(it);
  if (!u) return { kind: '无地址' };
  try {
    const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT), redirect: 'follow' });
    if (!r.ok) return { kind: 'HTTP ' + r.status };
    const txt = await r.text();
    if (/#EXT-X-KEY[^\r\n]*METHOD=(AES-128|SAMPLE-AES)/i.test(txt)) return { kind: '加密' };
    if (/\.(mp4)(\?|$)/i.test(u) && txt.indexOf('#EXTM3U') < 0) return { kind: 'MP4 直链' };
    const seg = (txt.split(/\r?\n/).find((l) => l && l.trim() && l.trim().charAt(0) !== '#' && /^https?:|\.(ts|jpeg|jpg|m4s|mp4)/i.test(l.trim())) || '').trim();
    if (!seg) return { kind: '无分片' };
    const su = new URL(seg, u).href;
    const sr = await fetch(su, { headers: { 'User-Agent': UA, Range: 'bytes=0-3' }, signal: AbortSignal.timeout(TIMEOUT), redirect: 'follow' });
    if (!sr.ok && sr.status !== 206) return { kind: '分片 HTTP ' + sr.status };
    const b = new Uint8Array(await sr.arrayBuffer());
    if (b[0] === 0x47) return { kind: 'TS 明文', ok: true };
    if (b[0] === 0xff && b[1] === 0xd8) return { kind: 'JPEG 伪装' };
    if (b[0] === 0x00 && b[1] === 0x00) return { kind: 'MP4/流', ok: true };
    return { kind: '未知首字节 ' + b[0] };
  } catch (e) {
    return { kind: 'ERR ' + String((e && e.message) || e).slice(0, 40) };
  }
}

async function main() {
  let items = [];
  try {
    items = fs.readFileSync(FILE, 'utf8').split(/\r?\n/).filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) {
    console.error('读不到库文件：' + FILE);
    process.exit(1);
  }
  const out = [];
  const LIMIT = 6;
  let i = 0;
  await Promise.all(new Array(LIMIT).fill(0).map(async () => {
    while (i < items.length) {
      const cur = items[i++];
      const pr = await probeOne(cur);
      out.push({ title: cur.title, category: cur.category, eps: Array.isArray(cur.eps) ? cur.eps.length : 1, kind: pr.kind, ok: !!pr.ok });
    }
  }));
  out.sort((a, b) => (b.ok ? 1 : 0) - (a.ok ? 1 : 0));
  const stats = {};
  for (const x of out) stats[x.kind] = (stats[x.kind] || 0) + 1;
  if (process.argv.indexOf('--json') >= 0) {
    console.log(JSON.stringify({ total: out.length, ok: out.filter((x) => x.ok).length, stats, list: out }, null, 2));
    return;
  }
  console.log('库内 ' + out.length + ' 条 · 设备可播 ' + out.filter((x) => x.ok).length + ' 条');
  console.log('判定分布：' + Object.keys(stats).sort((a, b) => stats[b] - stats[a]).map((k) => k + ' ' + stats[k]).join(' / '));
  console.log('--- 可播 ---');
  out.filter((x) => x.ok).forEach((x) => console.log('  ✅ ' + x.kind + ' ｜' + x.category + '｜' + x.title + '（' + x.eps + ' 集）'));
  console.log('--- 不可播（前 12） ---');
  out.filter((x) => !x.ok).slice(0, 12).forEach((x) => console.log('  ✖ ' + x.kind + ' ｜' + x.category + '｜' + x.title));
}

main();
