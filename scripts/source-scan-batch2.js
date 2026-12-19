// 对一批新候选（含 /at/json 变体）探活，输出可直连的 JSON 接口
'use strict';
const fs = require('fs');
const path = require('path');
const DATA = path.resolve(__dirname, '..', 'server', 'data');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36';

const CAND = [
  ['巨量资源', 'https://api.juliang.live/api/provide/vod'],
  ['巨量·智能线路', 'https://api.juliang.live/api/provide/vod/from/jlm3u8'],
  ['豪华资源', 'https://hhzyapi.com/api.php/provide/vod'],
  ['红牛资源', 'https://www.hongniuzy2.com/api.php/provide/vod'],
  ['360资源站', 'https://360zyzz.com/api.php/provide/vod'],
  ['速播资源新', 'https://subocj.com/api.php/provide/vod'],
  ['豆瓣资源', 'https://caiji.dbzy5.com/api.php/provide/vod'],
  ['天涯资源新', 'https://tyyszy.com/api.php/provide/vod'],
  ['无尽资源', 'https://api.wujinapi.me/api.php/provide/vod'],
  ['量子资源', 'https://cj.lziapi.com/api.php/provide/vod'],
  ['索尼资源', 'https://suoniapi.com/api.php/provide/vod'],
  ['暴风资源', 'https://bfzyapi.com/api.php/provide/vod'],
  ['闪电资源', 'https://sdzyapi.com/api.php/provide/vod'],
  ['奶香香资源', 'https://naixxzy.com/api.php/provide/vod'],
  ['奥斯卡资源', 'https://aosikazy.com/api.php/provide/vod'],
  ['西瓜资源', 'https://caiji.xgzyapi.com/api.php/provide/vod'],
  ['魔都资源', 'https://www.mdzyapi.com/api.php/provide/vod'],
  ['新浪资源', 'https://api.xinlangapi.com/xinlangapi.php/provide/vod'],
  ['如意资源', 'https://cj.rycjapi.com/api.php/provide/vod'],
  ['ikun资源', 'https://ikunzyapi.com/api.php/provide/vod'],
  ['快车资源', 'https://caiji.kuaichezy.org/api.php/provide/vod'],
  ['电影天堂资源', 'https://caiji.dyttzyapi.com/api.php/provide/vod'],
  ['极速资源', 'https://jszyapi.com/api.php/provide/vod'],
  ['非凡资源', 'https://api.ffzyapi.com/api.php/provide/vod'],
  ['茅台资源', 'https://caiji.maotaizy.cc/api.php/provide/vod'],
  ['玉兔资源', 'https://apiyutu.com/api.php/provide/vod'],
  ['爱奇艺资源', 'https://www.iqiyizyapi.com/api.php/provide/vod'],
  ['优酷资源', 'https://api.ukuapi.com/api.php/provide/vod'],
  ['非凡2新', 'https://caiji.ffzyapi.com/api.php/provide/vod'],
  ['小猫咪资源', 'https://caiji.xiaomaomizy.com/api.php/provide/vod'],
  ['花花资源', 'https://cj.huahuazy.com/api.php/provide/vod'],
  ['电影天堂', 'https://www.dyttzyapi.com/api.php/provide/vod'],
];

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
const q = (u, s) => u + (u.includes('?') ? '&' : '?') + s;

async function probe(name, base) {
  const variants = [base, base.replace(/\/+$/, '') + '/at/json'];
  for (const b of variants) {
    const r = await get(q(b, 'ac=list'), 9000);
    let j = null; try { j = JSON.parse(r.txt); } catch (e) {}
    if (!j) continue;
    const cls = j.class || (j.data && j.data.class) || [];
    let total = Number(j.total || 0) || 0;
    const r2 = await get(q(b, 'ac=videolist&pg=1'), 12000);
    let j2 = null; try { j2 = JSON.parse(r2.txt); } catch (e) {}
    const list = (j2 && (j2.list || (j2.data && j2.data.list))) || [];
    const play = list.filter((v) => /https?:\/\//.test(v.vod_play_url || '')).length;
    if (!total) total = Number((j2 && j2.total) || 0) || 0;
    return { name, base, api: b, classes: Array.isArray(cls) ? cls.length : 0, total, sample: list.length, play, ms: r.ms, ok: play > 0 ? 1 : 0, note: play > 0 ? 'OK' : '无播放地址' };
  }
  const r = await get(q(base, 'ac=list'), 9000);
  return { name, base, api: base, classes: 0, total: 0, sample: 0, play: 0, ms: r.ms, ok: 0, note: r.err || ('HTTP ' + r.status + ' 非JSON') };
}

(async () => {
  const rows = [];
  let i = 0;
  async function w() { while (i < CAND.length) { const [n, u] = CAND[i++]; const rec = await probe(n, u); rows.push(rec); console.log('%s %s classes=%d total=%d play=%d %dms %s', rec.ok ? 'OK  ' : 'fail', n, rec.classes, rec.total, rec.play, rec.ms, rec.note); } }
  await Promise.all(Array.from({ length: 8 }, w));
  rows.sort((a, b) => b.ok - a.ok || b.total - a.total);
  fs.writeFileSync(path.join(DATA, 'source-scan-new-1219.json'), JSON.stringify({ at: new Date().toISOString(), rows }, null, 1));
  console.log('\n可用 %d / %d', rows.filter((x) => x.ok).length, rows.length);
  for (const r of rows.filter((x) => x.ok)) console.log('  %s  total=%d  api=%s', r.name, r.total, r.api);
})();