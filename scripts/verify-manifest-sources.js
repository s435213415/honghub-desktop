/* 复验 manifest 里每个频道的源，产出真实的「频道覆盖度」；
   顺带清洗被文本格式污染的 URL（分号拼接、空格）。 */
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const MAN = path.join('server', 'manifest.json');
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function follow(url, d) {
  d = d || 0;
  return new Promise((resolve) => {
    if (d > 4) return resolve({ code: 0, err: 'loop' });
    let done = false;
    const fin = (r) => { if (!done) { done = true; resolve(r); } };
    let req;
    try {
      const mod = String(url).startsWith('https:') ? https : http;
      req = mod.get(url, { timeout: 4200, headers: { 'User-Agent': BROWSER, 'Accept': '*/*' } }, (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].indexOf(code) >= 0 && res.headers.location) {
          res.resume(); done = true;
          let abs; try { abs = new URL(res.headers.location, url).toString(); } catch (e) { return resolve({ code, err: 'bad-loc' }); }
          return resolve(follow(abs, d + 1));
        }
        let head = '';
        res.setEncoding('latin1');
        res.on('data', (c) => { if (head.length < 120) head += c; if (head.length >= 90) { try { res.destroy(); } catch (e) { } fin({ code, head }); } });
        res.on('end', () => fin({ code, head }));
        res.on('error', () => fin({ code, head }));
        setTimeout(() => { if (!done) { try { res.destroy(); } catch (e) { } fin({ code, head }); } }, 1600);
      });
      req.on('timeout', () => { try { req.destroy(); } catch (e) { } fin({ code: 0, err: 'timeout' }); });
      req.on('error', (e) => fin({ code: 0, err: e.code || e.message }));
    } catch (e) { fin({ code: 0, err: e.message }); }
  });
}

(async () => {
  const man = JSON.parse(fs.readFileSync(MAN, 'utf8'));
  const chs = man.sources.channels;

  /* 清洗：文本格式里用 ; 拼两条 URL 的情况 */
  let cleaned = 0;
  for (const ch of chs) {
    for (const s of ch.sources) {
      const u = String(s.url || '').trim();
      const first = u.split(/[;\s]+/)[0];
      if (first !== u && /^https?:\/\//.test(first)) { s.url = first; cleaned++; }
    }
  }
  if (cleaned) { fs.writeFileSync(MAN, JSON.stringify(man, null, 2) + '\n', 'utf8'); console.log('清洗被拼接的 URL ' + cleaned + ' 条\n'); }

  const report = [];
  let chOk = 0;
  for (const ch of chs) {
    const rows = [];
    for (const s of ch.sources) {
      const r = await follow(s.url);
      const hls = /#EXTM3U/.test(r.head || '');
      const ok = !r.err && r.code >= 200 && r.code < 400 && hls;
      rows.push({ url: s.url, ok, code: r.code, err: r.err || '', hls });
      s.status = ok ? 'ok' : (r.err === 'timeout' ? 'slow' : 'dead');
    }
    const n = rows.filter((x) => x.ok).length;
    if (n > 0) chOk++;
    report.push({ id: ch.id, name: ch.name, total: rows.length, ok: n, rows });
  }

  console.log('===== 频道覆盖度实测 =====');
  console.log('频道 ' + chs.length + ' 个 · 至少一条活源 ' + chOk + ' 个 = ' + (chOk / chs.length * 100).toFixed(1) + '%\n');
  for (const r of report) {
    const mark = r.ok > 0 ? '✅' : '❌';
    console.log(mark + ' ' + r.name.padEnd(16) + ' ' + r.ok + '/' + r.total
      + (r.ok === 0 ? '   ' + r.rows.map((x) => (x.err || x.code) + (x.hls ? 'H' : '')).join(' ') : ''));
  }

  fs.writeFileSync(MAN, JSON.stringify(man, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join('server', 'data', 'manifest-coverage.json'),
    JSON.stringify({ at: new Date().toISOString(), channels: chs.length, covered: chOk, report }, null, 1));
  console.log('\n状态已回写 manifest，报告 → server/data/manifest-coverage.json');
})();