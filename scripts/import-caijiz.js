/* 从菜鸡站（caijiz.com）导入影视采集接口到候选池
   用法：node scripts/import-caijiz.js [--max-pages 18] [--apply]
   默认只写入 server/data/caijiz-import.json；加 --apply 才合并进 vod-source-candidates.json。
   只导入公开列出的苹果CMS JSON 采集接口地址，不启用、不抓取片源，实测通过后才由 vod-source-refill 补位。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'server', 'data', 'caijiz-import.json');
const CAND = path.join(ROOT, 'server', 'data', 'vod-source-candidates.json');
const BASE = 'https://www.caijiz.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub-Importer/1.0';

function argVal(name, dft) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dft;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

async function get(url, timeout) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeout || 15000), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(new Array(n).fill(0).map(async () => {
    while (i < items.length) {
      const cur = i++;
      try { out[cur] = await fn(items[cur]); } catch (e) { out[cur] = null; }
    }
  }));
  return out;
}

/* 把详情页里的各种接口地址收敛成统一的 JSON 采集入口 */
function normEndpoint(raw) {
  let u;
  try { u = new URL(raw); } catch (e) { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  /* 菜鸡站部分条目隐藏了域名（****.com）、示例写了 localhost，这类不能直接进候选池 */
  if (!u.hostname || u.hostname === 'localhost' || /\*/.test(u.hostname)) return '';
  if (!/provide\/vod/i.test(u.pathname)) return '';
  if (/xml|xmlsea|\.xml/i.test(u.pathname) || /xml/i.test(u.search)) return '';
  let p = u.pathname.replace(/\/{2,}/g, '/');
  p = p.replace(/\/+$/, '');
  /* 去掉 /at/json、/at/josn 之类格式后缀；保留 /from/<播放器标识> 线路 */
  p = p.replace(/\/at\/[a-z0-9_]+$/i, '');
  if (!/provide\/vod/i.test(p)) return '';
  p = p.replace(/\/+$/, '') + '/';
  return u.origin + p;
}

function extractTitle(html, fallback) {
  const m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || /<title>([^<]+?)-\s*菜鸡站<\/title>/i.exec(html);
  if (!m) return fallback;
  return m[1].replace(/<[^>]+>/g, '').trim().slice(0, 40) || fallback;
}

(async () => {
  const maxPages = Number(argVal('max-pages', 18)) || 18;
  const apply = !!argVal('apply', false);

  /* 1) 遍历影视分类列表页，收集详情页链接和站点简称（列表页 JSON-LD 里有 name） */
  const detailNames = new Map();
  const listUrls = [BASE + '/movies/', ...Array.from({ length: Math.max(0, maxPages - 1) }, (_, i) => BASE + '/movies/index_' + (i + 2) + '.html')];
  let pagesOk = 0;
  for (const lu of listUrls) {
    try {
      const html = await get(lu);
      pagesOk++;
      const re = /\{"@type":"ListItem","position":\d+,"name":"([^"]+)","url":"(https:\/\/www\.caijiz\.com\/show\/\d+\.html)"/g;
      let m;
      while ((m = re.exec(html))) detailNames.set(m[2], m[1]);
      const re2 = /https?:\/\/www\.caijiz\.com\/show\/(\d+)\.html/gi;
      while ((m = re2.exec(html))) {
        const u = BASE + '/show/' + m[1] + '.html';
        if (!detailNames.has(u)) detailNames.set(u, '');
      }
      await new Promise((r) => setTimeout(r, 120));
    } catch (e) { console.warn('列表失败 ' + lu + '：' + e.message); }
  }

  /* 2) 并发抓详情页，提取可用 JSON 采集接口 */
  const urls = Array.from(detailNames.keys());
  console.log('列表页 ' + pagesOk + '/' + listUrls.length + ' → 详情页 ' + urls.length + ' 个');
  const results = await mapLimit(urls, 5, async (u) => {
    const html = await get(u);
    const name = detailNames.get(u) || extractTitle(html, u);
    const cands = new Set();
    const re = /https?:\/\/[^\s"'<>\\]+?provide\/vod[^\s"'<>\\]*/gi;
    let m;
    while ((m = re.exec(html))) {
      const ep = normEndpoint(m[0].replace(/&amp;/g, '&'));
      if (ep) cands.add(ep);
    }
    /* 同一站常同时列出 /api.php/provide/vod 和 /api.php/provide/vod/from/xxx，优先基础入口，其次保留 from 线路 */
    const list = Array.from(cands);
    const base = list.filter((x) => !/\/from\//i.test(x));
    const picked = (base[0] || list[0] || '');
    return { name, page: u, api: picked, all: list };
  });

  const ok = results.filter((x) => x && x.api);
  /* 同一站点常有多条 /from/xxx 线路，只保留一条最通用的（优先不带 /from 的基础入口） */
  const byHost = new Map();
  for (const x of ok) {
    let host = '';
    try { host = new URL(x.api).hostname.toLowerCase(); } catch (e) { continue; }
    const prev = byHost.get(host);
    const better = !prev || (/\/from\//i.test(prev.api) && !/\/from\//i.test(x.api)) || (x.api.length < prev.api.length && /\/from\//i.test(prev.api) === /\/from\//i.test(x.api));
    if (better) byHost.set(host, x);
  }
  const entries = Array.from(byHost.values()).map((x) => ({ name: x.name, api: x.api, page: x.page }));

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ schema: 1, at: new Date().toISOString(), source: BASE, details: urls.length, entries }, null, 2) + '\n');
  console.log('提取到 JSON 采集接口 ' + entries.length + ' 个 → ' + path.relative(ROOT, OUT));

  if (apply) {
    let doc = { schema: 1, candidates: [] };
    try { doc = JSON.parse(fs.readFileSync(CAND, 'utf8')); } catch (e) {}
    if (!Array.isArray(doc.candidates)) doc.candidates = [];
    const have = new Set(doc.candidates.map((c) => String(c.api || '').replace(/\/+$/, '').toLowerCase()));
    let added = 0;
    for (const e of entries) {
      const k = e.api.replace(/\/+$/, '').toLowerCase();
      if (have.has(k)) continue;
      doc.candidates.push({ name: e.name, api: e.api, from: 'caijiz.com' });
      have.add(k);
      added++;
    }
    doc.updatedAt = new Date().toISOString();
    fs.writeFileSync(CAND, JSON.stringify(doc, null, 2) + '\n');
    console.log('合并进候选池：新增 ' + added + ' 个 → 现有 ' + doc.candidates.length + ' 个');
  } else {
    console.log('未加 --apply，只写入导入报告，不改候选池');
  }
})().catch((e) => { console.error('导入异常：' + ((e && e.stack) || e)); process.exit(1); });