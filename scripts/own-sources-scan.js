// 按现有 26 源的真实 api 路径原样探活（不做路径改写）
'use strict';
const fs = require('fs');
const path = require('path');
const DATA = path.resolve(__dirname, '..', 'server', 'data');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36';

async function get(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': UA, accept: 'application/json,text/plain,*/*' } });
    const txt = await r.text();
    return { status: r.status, txt, ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, txt: '', ms: Date.now() - t0, err: e.name === 'AbortError' ? 'timeout' : ((e.cause && e.cause.code) || e.message) };
  } finally { clearTimeout(t); }
}
function joinQ(u, q) { return u + (u.includes('?') ? '&' : '?') + q; }

(async () => {
  const j = JSON.parse(fs.readFileSync(path.join(DATA, 'vod-sources.json'), 'utf8'));
  const sites = j.sites || [];
  const rows = [];
  let i = 0;
  async function worker() {
    while (i < sites.length) {
      const s = sites[i++];
      const api = s.api;
      const rec = { name: s.name, api, status: '', classes: 0, total: 0, play: 0, ms: 0, note: '' };
      const r1 = await get(joinQ(api, 'ac=list'), 8000);
      let j1 = null; try { j1 = JSON.parse(r1.txt); } catch (e) {}
      rec.status = r1.status || r1.err || 'x';
      if (j1) {
        const cls = j1.class || (j1.data && j1.data.class) || [];
        rec.classes = Array.isArray(cls) ? cls.length : 0;
        rec.total = Number(j1.total || 0) || 0;
        const r2 = await get(joinQ(api, 'ac=videolist&pg=1'), 10000);
        let j2 = null; try { j2 = JSON.parse(r2.txt); } catch (e) {}
        const list = (j2 && (j2.list || (j2.data && j2.data.list))) || [];
        rec.play = list.filter((v) => /https?:\/\//.test(v.vod_play_url || '')).length;
        if (!rec.total) rec.total = Number((j2 && j2.total) || 0) || 0;
        rec.note = rec.play > 0 ? 'OK' : '无播放地址';
      } else {
        rec.note = r1.err || ('HTTP ' + r1.status + ' 非JSON');
      }
      rec.ms = r1.ms;
      rows.push(rec);
    }
  }
  await Promise.all(Array.from({ length: 10 }, worker));
  rows.sort((a, b) => (b.play - a.play));
  console.log('名称'.padEnd(12), '状态'.padEnd(8), '类', '总数'.padEnd(8), '可播样本', '耗时');
  for (const r of rows) console.log(String(r.name).padEnd(12), String(r.status).padEnd(8), String(r.classes).padEnd(3), String(r.total).padEnd(8), String(r.play).padEnd(6), r.ms + 'ms', r.note);
  const ok = rows.filter((r) => r.play > 0);
  console.log('\n当前可实测可用：%d / %d 站', ok.length, rows.length);
  fs.writeFileSync(path.join(DATA, 'own-sources-scan.json'), JSON.stringify({ at: new Date().toISOString(), rows }, null, 1));
})();