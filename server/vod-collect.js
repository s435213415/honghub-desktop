/* 鸿汇影 · 点播采集器（Node 22 内置 fetch 版）
   作用：拉「采集站（苹果CMS v10 协议）」片单 → 逐条探活 → 写进中枢点播库 vod.jsonl。
   为什么：设备端 getRes() 只吃 50 条，手填填不满；采集站一次能给几十上百条，但死链多，
   所以必须先探活再入库，宁少勿烂。

   用法（工程根目录）：
     node server/vod-collect.js                        默认：每站 2 页、每站最多 12 条、总量 50、逐条探活
     node server/vod-collect.js --limit=40 --pages=1
     node server/vod-collect.js --no-probe             只做格式过滤，快但会进死链
     node server/vod-collect.js --sources=路径.json
     node server/vod-collect.js --dry                  只打印不写库
     node server/vod-collect.js --verbose              打印每一条入库片名

   采集站清单：{"sites":[{"name":"…","api":"https://…/api.php/provide/vod/"}]}
   默认依次读 server/data/vod-sources.json → 用户导入配置/影视仓-合并全部.json → 用户导入配置/影视仓-采集接口.json
*/
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const vod = require('./vod-library');

const DEFAULTS = {
  limit: 50,
  pages: 2,
  perSource: 12,
  probe: true,
  probeTimeout: 8000,
  concurrency: 8,
  dry: false,
  sourcesFile: ''
};

const DEFAULT_SOURCES = [
  path.join(__dirname, 'data', 'vod-sources.json'),
  path.join(ROOT, '用户导入配置', '影视仓-合并全部.json'),
  path.join(ROOT, '用户导入配置', '影视仓-采集接口.json')
];

const CAT_MAP = [
  [/动画|动漫|番剧/i, '动画'],
  [/短剧/i, '短剧'],
  [/纪录/i, '纪录片'],
  [/综艺|真人秀/i, '综艺'],
  [/剧|电视|连续/i, '剧集'],
  [/电影|片/i, '电影']
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub-Collector/1.0';

function argVal(name, def) {
  const argv = process.argv.slice(2);
  /* 兼容三种写法：--dry / --limit=50 / --limit 50
     早先只认前两种，写成 `--per-source 20` 时 argVal 返回 true，Number(true)=NaN，
     于是悄悄退回默认值，日志里表现为「每站取 19 条、只收 1 条」。 */
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--' + name) {
      const nxt = argv[i + 1];
      return (nxt && nxt.charAt(0) !== '-') ? nxt : true;
    }
    if (a.startsWith('--' + name + '=')) {
      const v = a.slice(name.length + 3);
      return v === '' ? true : v;
    }
  }
  return def;
}

async function getText(url, timeout) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: AbortSignal.timeout(timeout || 12000), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.text();
}

async function getHead(url, timeout) {
  const isM3u8 = /\.m3u8(\?|$)/i.test(url);
  const res = await fetch(url, {
    headers: isM3u8 ? { 'User-Agent': UA } : { 'User-Agent': UA, Range: 'bytes=0-4095' },
    signal: AbortSignal.timeout(timeout || 8000),
    redirect: 'follow'
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, isM3u8 };
}

/* ---------------- 采集站（苹果CMS v10 JSON） ---------------- */
async function fetchPage(api, page) {
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  const txt = await getText(api + sep + 'ac=videolist&pg=' + page, 15000);
  let data;
  try { data = JSON.parse(txt); } catch (e) { throw new Error('不是合法 JSON'); }
  const list = Array.isArray(data.list) ? data.list : Array.isArray(data.data) ? data.data : [];
  return { list, total: Number(data.total) || 0, pagecount: Number(data.pagecount) || 0 };
}

/* 苹果CMS v10 的 vod_play_url 是「多播放组用 $$$ 分隔、组内用 # 分集、每集写作 集名$地址」。
   1.7.126 之前把前三段直接当「三路备用」，于是剧集类片源永远只有第 1 集、选集入口无从谈起
   （真机表现：播放页只显示「更新第10集」，点了也没有别的集可换）。
   现在按组分集解析：挑可用集数最多的那一组，逐集收 名称 + 最多 3 路地址。 */
function parseEpisodes(v) {
  const raw = String(v.vod_play_url || '');
  let best = null;
  for (const group of raw.split('$$$')) {
    const eps = [];
    for (const seg of String(group || '').split('#')) {
      const s = seg.trim();
      if (!s) continue;
      const idx = s.indexOf('$');
      const name = (idx >= 0 ? s.slice(0, idx) : '').trim();
      const tail = idx >= 0 ? s.slice(idx + 1) : s;
      const urls = [];
      for (const u of tail.split('$')) {
        const x = u.trim();
        /* 1.7.130：不少采集站的分集地址不带扩展名（/share/<hash>、/play?id=…），
         旧正则要求 .m3u8/.mp4 结尾，把这些集整段丢掉 —— 结果「标着更新第 20 集，
         进去只有 1 集、右侧没有选集」。这里放宽：http(s) 且不是图片/网页即收。 */
      if (/^https?:\/\//i.test(x) && !/\.(jpg|jpeg|png|gif|webp|html?|css|js|json|xml|txt)(\?|$)/i.test(x) && urls.indexOf(x) < 0) urls.push(x);
        if (urls.length >= 3) break;
      }
      if (!urls.length) continue;
      eps.push({ name: name.slice(0, 20) || ('第' + (eps.length + 1) + '集'), urls });
      if (eps.length >= 300) break;
    }
    if (eps.length && (!best || eps.length > best.length)) best = eps;
  }
  if (!best) return { eps: [], urls: [] };
  return { eps: best, urls: best[0].urls.slice(0, 3) };
}
/* 兼容旧调用点：只要首集的三路地址 */
function playUrls(v) {
  return parseEpisodes(v).urls;
}

function catOf(v) {
  const t = String(v.type_name || v.vod_class || v.vod_type_name || '');
  for (const [re, cat] of CAT_MAP) if (re.test(t)) return cat;
  return '电影';
}

async function probeOne(url, timeout) {  try {
    const { status, buf, isM3u8 } = await getHead(url, timeout);
    if (status !== 200 && status !== 206) return { ok: false, why: 'HTTP ' + status };
    if (!buf.length) return { ok: false, why: '空响应' };
    if (isM3u8) {
      const txt = buf.toString('utf8');
      if (txt.indexOf('#EXTM3U') < 0) return { ok: false, why: '不是合法 m3u8' };
      /* 2026-12-13 真机实测：采集站大量片源是 AES-128 加密（#EXT-X-KEY:METHOD=AES-128,URI="enc.key"），
         开鸿侧播放器走 VOD 路径不解密 → 能点开但 00:00/00:00 黑屏。探活只看「首包是 #EXTM3U」
         会把这类片全部放进库，所以这里直接判死，宁可少收也不收放不了的。 */
      if (/#EXT-X-KEY[^\r\n]*METHOD=(AES-128|SAMPLE-AES)/i.test(txt)) return { ok: false, why: '加密流（AES-128，设备播不了）' };
      /* 时长太短的多半是预告/花絮，别占名额（没有 ENDLIST 的直播清单不算时长） */
      let dur = 0;
      const segs = txt.match(/#EXTINF:([\d.]+)/g) || [];
      for (const s of segs) dur += parseFloat(s.slice(8)) || 0;
      if (dur && dur < 60) return { ok: false, why: '时长过短 ' + Math.round(dur) + 's' };
      /* 首分片真取一段：清单能下 ≠ 分片能下，跨域/防盗链往往卡在这一层 */
      const seg = (txt.split(/\r?\n/).find((l) => l && l.charAt(0) !== '#' && /\.(ts|m4s)/i.test(l)) || '').trim();
      if (seg) {
        try {
          const segUrl = new URL(seg, url).href;
          const sr = await fetch(segUrl, {
            headers: { 'User-Agent': UA, Range: 'bytes=0-1023' },
            signal: AbortSignal.timeout(timeout || 8000),
            redirect: 'follow'
          });
          if (sr.status !== 200 && sr.status !== 206) return { ok: false, why: '首分片 HTTP ' + sr.status };
        } catch (e) {
          return { ok: false, why: '首分片取不到：' + String((e && e.message) || e).slice(0, 30) };
        }
      }
      return { ok: true, why: 'm3u8' + (dur ? ' ' + Math.round(dur) + 's' : '') };
    }
    return { ok: true, why: 'mp4' };
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e).slice(0, 40) };
  }
}

/* 一条片可能带 1~3 路源，以前只探第一路 —— 第一路是加密流就整条丢掉，
   于是「库里 51 条、能播 13 条」。改成逐路试：任一路通过体检就把该路提到首位，
   其余线路原样保留当备用，可用片数量直接上一次台阶。 */
async function probeItem(c, timeout) {
  const urls = Array.isArray(c.urls) ? c.urls.slice(0, 3) : [];
  let firstWhy = '没有可用线路';
  for (let i = 0; i < urls.length; i++) {
    const pr = await probeOne(urls[i], timeout);
    if (pr.ok) {
      if (i > 0) c.urls = [urls[i]].concat(urls.filter((u) => u !== urls[i]));
      return { ok: true, why: pr.why, url: urls[i] };
    }
    if (i === 0) firstWhy = pr.why;
  }
  return { ok: false, why: urls.length > 1 ? ('全部 ' + urls.length + ' 路都不可用（' + firstWhy + '）') : firstWhy };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(new Array(n).fill(0).map(async () => {
    while (i < items.length) {
      const cur = i++;
      out[cur] = await fn(items[cur], cur);
    }
  }));
  return out;
}

function loadSources(file) {
  const tries = file ? [file] : DEFAULT_SOURCES;
  for (const f of tries) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const sites = (Array.isArray(j) ? j : j.sites || []).filter((s) => s && s.api && /^https?:\/\//i.test(s.api));
      if (sites.length) return { file: f, sites };
    } catch (e) { /* 换下一个 */ }
  }
  return { file: null, sites: [] };
}

async function run(opt) {
  const o = Object.assign({}, DEFAULTS, opt || {});
  const src = loadSources(o.sourcesFile);
  if (!src.sites.length) return { ok: false, error: '没有可用的采集站清单', sourcesFile: null, sites: 0, perSite: [], picked: 0 };

  const report = { ok: true, at: new Date().toISOString(), sourcesFile: src.file, sites: src.sites.length, perSite: [], picked: 0, probed: 0, alive: 0, imported: null };
  const cands = [];
  const seen = new Set();

  for (const site of src.sites) {
    const rec = { name: site.name || site.api, api: site.api, pages: 0, got: 0, usable: 0, dead: 0, error: '' };
    try {
      for (let p = 1; p <= o.pages; p++) {
        const page = await fetchPage(site.api, p);
        rec.pages++;
        for (const v of page.list) {
          const pe = parseEpisodes(v);
          const urls = pe.urls;
          if (!urls.length) continue;
          const title = String(v.vod_name || '').trim();
          if (!title || seen.has(title)) continue;
          rec.got++;
          if (rec.usable >= o.perSource) continue;
          seen.add(title);
          rec.usable++;
          cands.push({
            title,
            category: catOf(v),
            subtitle: [v.vod_year, v.vod_area, v.vod_remarks].filter(Boolean).join(' · ').slice(0, 40),
            urls,
            /* 只有真多集才下发 eps，单集片源保持旧形态，老客户端照常吃 */
            eps: pe.eps.length > 1 ? pe.eps : undefined,
            note: '采集：' + rec.name + '（' + (v.vod_id || '-') + '）',
            from: rec.name
          });
        }
        if (page.pagecount && p >= page.pagecount) break;
      }
    } catch (e) {
      rec.error = String((e && e.message) || e).slice(0, 60);
    }
    report.perSite.push(rec);
  }

  // 分类配额，避免全是电影
  const catCap = Math.max(4, Math.round(o.limit / 4));
  const catCount = {};
  const pool = [];
  for (const c of cands) {
    catCount[c.category] = catCount[c.category] || 0;
    if (catCount[c.category] >= catCap) continue;
    catCount[c.category]++;
    pool.push(c);
    if (pool.length >= o.limit * 2) break;
  }

  let final = pool;
  if (o.probe) {
    const results = await mapLimit(pool, o.concurrency, async (c) => ({ c, pr: await probeItem(c, o.probeTimeout) }));
    report.probed = results.length;
    report.alive = results.filter((x) => x.pr.ok).length;
    results.forEach((r) => {
      if (r.pr.ok) return;
      const s = report.perSite.find((x) => x.name === r.c.from);
      if (s) s.dead = (s.dead || 0) + 1;
      /* 死因归类：加密 / 时长 / 首分片 / HTTP / 其它 —— 只看「死链 N」分不清该放宽哪一条 */
      const why = String(r.pr.why || '未知');
      const key = /加密/.test(why) ? '加密流' : /时长/.test(why) ? '时长过短'
        : /首分片/.test(why) ? '首分片失败' : /HTTP/.test(why) ? '清单 HTTP 异常'
        : /全部 \d+ 路/.test(why) ? '多路全废' : /m3u8/.test(why) ? '不是合法 m3u8' : '其它';
      report.reasons = report.reasons || {};
      report.reasons[key] = (report.reasons[key] || 0) + 1;
    });
    final = results.filter((x) => x.pr.ok).map((x) => x.c);
  }

  // 来源轮转，避免全来自同一个站
  const byFrom = {};
  for (const c of final) (byFrom[c.from] = byFrom[c.from] || []).push(c);
  const names = Object.keys(byFrom);
  const picked = [];
  for (let round = 0; picked.length < o.limit; round++) {
    let added = false;
    for (const n of names) {
      if (round < byFrom[n].length && picked.length < o.limit) { picked.push(byFrom[n][round]); added = true; }
    }
    if (!added) break;
  }
  report.picked = picked.length;
  report.pickedTitles = picked.map((c) => c.category + '｜' + c.title);

  if (!o.dry && picked.length) {
    report.imported = vod.addMany(picked);
    const snap = vod.snapshot();
    report.snapshot = { v: snap.v, count: snap.count };
  }
  return report;
}

module.exports = { run, probeOne };

if (require.main === module) {
  const opt = {
    limit: Number(argVal('limit', DEFAULTS.limit)) || DEFAULTS.limit,
    pages: Number(argVal('pages', DEFAULTS.pages)) || DEFAULTS.pages,
    perSource: Number(argVal('per-source', DEFAULTS.perSource)) || DEFAULTS.perSource,
    probe: argVal('no-probe', false) ? false : true,
    dry: !!argVal('dry', false),
    sourcesFile: argVal('sources', '') || ''
  };
  run(opt).then((r) => {
    if (!r.ok) { console.error('采集失败：' + r.error); process.exit(1); }
    console.log('采集站：' + r.sourcesFile + '（' + r.sites + ' 个）');
    r.perSite.forEach((s) => console.log('  ' + (s.error ? '❌ ' : '✅ ') + s.name + (s.error ? (' ' + s.error) : (' 取 ' + s.got + ' / 可用 ' + s.usable + (s.dead ? (' / 死链 ' + s.dead) : '')))));
    if (r.probed) console.log('探活：' + r.probed + ' 条 → 活 ' + r.alive + ' 条' +
      (r.reasons ? '（' + Object.keys(r.reasons).sort((a, b) => r.reasons[b] - r.reasons[a]).map((k) => k + ' ' + r.reasons[k]).join(' / ') + '）' : ''));
    console.log('入库：' + r.picked + ' 条' + (r.imported ? ('（新增 ' + r.imported.added + ' / 更新 ' + r.imported.updated + ' / 拒绝 ' + r.imported.rejected + '）→ 库内 ' + r.imported.count + ' 条 · v=' + r.snapshot.v) : (r.dry ? '（--dry 未写库）' : '（0 条通过体检，未写库）')));
    if (argVal('verbose', false)) r.pickedTitles.forEach((t) => console.log('   ' + t));
    process.exit(0);
  }).catch((e) => { console.error('采集异常：' + ((e && e.stack) || e)); process.exit(1); });
}
