// 采集站批量探活：只保留真正能吃「苹果CMS v10」接口的站
// 用法：node scripts/source-scan.js [--in data/candidates.json] [--out data/source-scan.json] [--concurrency 20]
'use strict';
const fs = require('fs');
const path = require('path');

const SERVER = path.resolve(__dirname, '..', 'server');
const DATA = path.join(SERVER, 'data');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const CONC = Number(arg('concurrency', 20));
const OUT = path.resolve(SERVER, arg('out', 'data/source-scan.json'));
const IN = arg('in', '');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

function walk(o, set) {
  if (typeof o === 'string') {
    const m = o.match(/https?:\/\/[^\s"'<>\\]+/);
    if (m && /provide\/vod|api\.php/i.test(m[0])) set.add(m[0].replace(/["',].*$/, '').replace(/\/+$/, ''));
    return;
  }
  if (Array.isArray(o)) { o.forEach((x) => walk(x, set)); return; }
  if (o && typeof o === 'object') {
    for (const k of ['api', 'url', 'base', 'host', 'link', 'site']) if (typeof o[k] === 'string') walk(o[k], set);
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, set);
  }
}

function collect() {
  const set = new Set();
  const add = (u) => { if (typeof u === 'string' && /^https?:\/\//i.test(u)) set.add(u.replace(/\/+$/, '')); };
  // 1) 现有上线源
  try {
    const f = JSON.parse(fs.readFileSync(path.join(DATA, 'vod-sources.json'), 'utf8'));
    const list = Array.isArray(f) ? f : f.sources || f.list || [];
    list.forEach((s) => add(s.api || s.url));
  } catch (e) {}
  // 2) 历史探活结果
  for (const fn of fs.readdirSync(DATA)) {
    if (!/probe.*\.json$/i.test(fn) || fn === 'source-scan.json') continue;
    try { walk(JSON.parse(fs.readFileSync(path.join(DATA, fn), 'utf8')), set); } catch (e) {}
  }
  // 3) 外部候选清单
  if (IN) {
    const p = path.resolve(SERVER, IN);
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const arr = Array.isArray(j) ? j : j.candidates || j.apis || [];
      arr.forEach((x) => add(typeof x === 'string' ? x : x && (x.api || x.url)));
    } catch (e) { console.error('候选清单读取失败：', IN, e.message); }
  }
  return [...set];
}

function normApi(u) {
  u = u.trim().replace(/\/+$/, '');
  if (!/api\.php/i.test(u)) u = u.replace(/\/provide\/vod$/i, '/api.php/provide/vod');
  if (!/provide\/vod/i.test(u)) u = u.replace(/\/api\.php$/i, '/api.php/provide/vod');
  return u.replace(/\/+$/, '');
}

async function getJson(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'application/json,text/plain,*/*', 'accept-language': 'zh-CN,zh;q=0.9' },
    });
    const txt = await r.text();
    return { status: r.status, txt };
  } catch (e) {
    return { status: 0, txt: '', err: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally { clearTimeout(t); }
}

function pickArr(j) {
  if (!j || typeof j !== 'object') return null;
  for (const k of ['list', 'data', 'result', 'rows']) if (Array.isArray(j[k])) return j[k];
  return null;
}

async function probeOne(raw) {
  const api = normApi(raw);
  const rec = { api, host: (api.match(/^https?:\/\/([^/]+)/) || [])[1] || api, ok: 0, http: 0, classes: 0, total: 0, sample: null, playUrls: 0, ms: 0, err: '' };
  const t0 = Date.now();

  // 第一步：分类表
  let r = await getJson(api + '?ac=list', 8000);
  let j = null;
  try { j = JSON.parse(r.txt); } catch (e) {}
  if (!j) { // 有些站不认 ac 参数，直接裸请求
    r = await getJson(api, 8000);
    try { j = JSON.parse(r.txt); } catch (e) {}
  }
  rec.http = r.status || 0;
  rec.ms = Date.now() - t0;
  if (!j) { rec.err = r.err || ('HTTP ' + r.status + ' 非JSON'); return rec; }

  const classes = j.class || j.classes || (j.data && (j.data.class || j.data.classes)) || [];
  rec.classes = Array.isArray(classes) ? classes.length : 0;
  rec.total = Number(j.total || (j.data && j.data.total) || 0) || 0;

  // 第二步：抽一页片子，必须带播放地址
  const r2 = await getJson(api + '?ac=videolist&pg=1', 10000);
  let j2 = null;
  try { j2 = JSON.parse(r2.txt); } catch (e) {}
  const list = (j2 && pickArr(j2)) || [];
  rec.sample = list.length;
  let withPlay = 0;
  for (const v of list.slice(0, 20)) {
    const pu = v.vod_play_url || (v.vod_play_url_1) || '';
    if (pu && /https?:\/\//.test(pu)) withPlay++;
  }
  rec.playUrls = withPlay;
  if (!rec.total && j2) rec.total = Number(j2.total || (j2.data && j2.data.total) || 0) || 0;

  rec.ok = rec.classes > 0 && withPlay > 0 ? 1 : 0;
  if (!rec.ok && !rec.err) rec.err = rec.classes ? '有分类但无播放地址' : '无分类表';
  rec.ms = Date.now() - t0;
  return rec;
}

async function run() {
  const cands = collect();
  console.log('候选接口 %d 个，并发 %d', cands.length, CONC);
  const out = [];
  let i = 0;
  async function worker() {
    while (i < cands.length) {
      const idx = i++;
      const raw = cands[idx];
      let rec;
      try { rec = await probeOne(raw); } catch (e) { rec = { api: raw, ok: 0, err: e.message }; }
      out.push(rec);
      console.log('[%d/%d] %s %s classes=%d sample=%d play=%d total=%d %dms %s',
        idx + 1, cands.length, rec.ok ? 'OK  ' : 'fail', rec.host, rec.classes, rec.sample, rec.playUrls, rec.total, rec.ms, rec.err || '');
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, cands.length) }, worker));
  out.sort((a, b) => (b.ok - a.ok) || (b.total - a.total));
  const good = out.filter((x) => x.ok);
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), total: out.length, ok: good.length, rows: out }, null, 1));
  console.log('\n==== 可用 %d / %d ====', good.length, out.length);
  for (const g of good) console.log('%-40s classes=%-3d total=%-7d play=%-2d', g.host, g.classes, g.total, g.playUrls);
  console.log('结果写入 %s', OUT);
}
run().catch((e) => { console.error(e); process.exit(1); });