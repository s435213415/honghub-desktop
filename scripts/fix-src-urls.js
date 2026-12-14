/* 1.7.134 片源地址修复：把库内「站点播放页」地址还原成可直连的 HLS 清单。
   现状（2026-12-14 真机实测）：hhuus 类采集站入库的是 https://play.hhuus.com/play/<id>，
   播放器把它直接当 <video>.src → MEDIA_ERR_SRC_NOT_SUPPORTED(code=4) → 自动换线反复重开，
   三端都表现为「同一片子反复几秒不前进」。真实清单是该页面地址 + /index.m3u8。

   用法：
     node scripts/fix-src-urls.js --dry     # 只探测与统计，不写盘
     node scripts/fix-src-urls.js           # 探测通过才改写，写盘前自动备份
   规则：只改「/play/<id>」这一种形态；探测要求 200/206 且正文首包是 #EXTM3U。 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'server', 'data', 'vod.jsonl');
const DRY = process.argv.includes('--dry');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

const PLAY_PAGE = /^(https?:\/\/[^\/?#]+\/play\/[A-Za-z0-9_\-]+)\/?(?:\?[^#]*)?$/i;
const HAS_MEDIA = /\.(m3u8|mp4|m4v|webm|ts|flv|mkv|mov)(\?|#|$)/i;

function normalize(u) {
  if (!u || typeof u !== 'string') return u;
  const t = u.trim();
  if (!/^https?:\/\//i.test(t)) return t;
  if (HAS_MEDIA.test(t)) return t;
  const m = t.match(PLAY_PAGE);
  return m ? m[1] + '/index.m3u8' : t;
}

async function probe(u, timeout) {
  try {
    const r = await fetch(u, {
      headers: { 'User-Agent': UA, Range: 'bytes=0-4095' },
      signal: AbortSignal.timeout(timeout || 12000),
      redirect: 'follow',
    });
    if (r.status !== 200 && r.status !== 206) return { ok: false, why: 'HTTP ' + r.status };
    const txt = await r.text();
    if (txt.indexOf('#EXTM3U') < 0) return { ok: false, why: '不是合法 m3u8' };
    const enc = /#EXT-X-KEY[^\r\n]*METHOD=(AES-128|SAMPLE-AES)/i.test(txt);
    return { ok: true, why: enc ? 'm3u8(AES-128)' : 'm3u8', enc };
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e).slice(0, 40) };
  }
}

(async () => {
  if (!fs.existsSync(FILE)) { console.error('找不到 ' + FILE); process.exit(2); }
  const raw = fs.readFileSync(FILE, 'utf8');
  const lines = raw.split('\n');
  const cache = new Map();      // 原地址 → 探测结果
  const replaced = new Map();   // 原地址 → 新地址
  const failed = [];
  let touchedItems = 0;

  const all = [];
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    let o;
    try { o = JSON.parse(l); } catch (e) { return; }
    all.push({ i, o });
  });

  // 收集所有待探测地址
  const pending = new Set();
  for (const { o } of all) {
    const push = (u) => { const n = normalize(u); if (n && n !== u) pending.add(u); };
    (o.urls || []).forEach(push);
    (o.eps || []).forEach((e) => (e.urls || []).forEach(push));
  }
  console.log('库条目 ' + all.length + ' 条，待规范化地址 ' + pending.size + ' 个');

  // 并发探测
  const list = Array.from(pending);
  const CONC = 6;
  let cursor = 0;
  let done = 0;
  async function worker() {
    while (cursor < list.length) {
      const u = list[cursor++];
      const nu = normalize(u);
      const r = await probe(nu);
      done++;
      if (r.ok) { cache.set(u, r); replaced.set(u, nu); }
      else failed.push({ from: u, to: nu, why: r.why });
      if (done % 10 === 0 || done === list.length) process.stdout.write('  探测进度 ' + done + '/' + list.length + '\n');
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));

  const encCount = Array.from(cache.values()).filter((r) => r.enc).length;
  console.log('探测通过 ' + replaced.size + ' 个（其中 AES-128 加密 ' + encCount + ' 个），失败 ' + failed.length + ' 个');
  failed.slice(0, 8).forEach((f) => console.log('  ✗ ' + f.why + '  ' + f.from));

  // 改写
  const outLines = lines.map((l) => {
    if (!l.trim()) return l;
    let o;
    try { o = JSON.parse(l); } catch (e) { return l; }
    let hit = false;
    const mapU = (u) => {
      if (typeof u === 'string' && replaced.has(u)) { hit = true; return replaced.get(u); }
      return u;
    };
    if (Array.isArray(o.urls)) o.urls = o.urls.map(mapU);
    if (Array.isArray(o.eps)) o.eps.forEach((e) => { if (e && Array.isArray(e.urls)) e.urls = e.urls.map(mapU); });
    if (!hit) return l;
    touchedItems++;
    return JSON.stringify(o);
  });

  console.log('受影响条目 ' + touchedItems + ' 条');
  if (DRY) { console.log('--dry 模式，未写盘'); return; }
  if (!touchedItems) { console.log('无需改写'); return; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const bak = FILE + '.bak-' + stamp;
  fs.copyFileSync(FILE, bak);
  fs.writeFileSync(FILE, outLines.join('\n'), 'utf8');
  console.log('已写盘；备份 ' + path.basename(bak));
})();