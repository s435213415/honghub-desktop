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
const siteScore = require('./vod-site-score');   /* 采集站打分与自动下线（1.7.132） */

const DEFAULTS = {
  limit: 4000,        /* 1.7.144：库上限 3000，一轮多抓做余量 */
  pages: 24,
  perSource: 700,
  perCategory: 600,   /* 1.7.144：六类满配可到 3600，实际看站点库容 */
  balanced: true,    /* 1.7.141：按品类轮转 + 缺口类别定向拉（t=<分类 id>） */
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
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: AbortSignal.timeout(timeout || 12000), redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 500 + attempt * 700));
    }
  }
  throw lastErr;
}

async function getHead(url, timeout) {
  const isM3u8 = /\.m3u8(\?|$)/i.test(url);
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: isM3u8 ? { 'User-Agent': UA } : { 'User-Agent': UA, Range: 'bytes=0-4095' },
        signal: AbortSignal.timeout(timeout || 8000),
        redirect: 'follow'
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      return { status: res.status, buf, isM3u8, contentType, finalUrl: res.url || url };
    } catch (e) {
      lastErr = e;
      if (attempt < 1) await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw lastErr;
}

/* 1.7.155：share/播放网页里常内嵌真实 m3u8（const url = "/xxx/index.m3u8?sign=…"），
   探活时顺手提取，能把「网页入口」升级成能直接播的 HLS。 */
function extractM3u8FromHtml(html, baseUrl) {
  const s = String(html || '');
  const pats = [
    /(?:const|let|var)\s+url\s*=\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /["']([^"']+\.m3u8(?:\?[^"']*)?)["']/i,
    /(https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?)/i
  ];
  for (const re of pats) {
    const m = re.exec(s);
    if (!m) continue;
    let u = String(m[1] || '').trim();
    if (!u) continue;
    try { u = new URL(u, baseUrl).href; } catch (e) { continue; }
    if (/^https?:\/\//i.test(u)) return u;
  }
  return '';
}

/* ---------------- 采集站（苹果CMS v10 JSON） ---------------- */
/* 1.7.141：封面与评分直接取站点字段，采集链不再丢图（此前入库只有播放地址，卡片只能走渐变占位） */
function picOf(v) {
  const s = String(v.vod_pic || v.vod_pic_thumb || v.vod_pic_slide || '').trim();
  return /^https?:\/\//i.test(s) ? s.slice(0, 400) : '';
}
function scoreOf(v) {
  const n = Number(v.vod_score);
  return isFinite(n) && n > 0 ? Math.min(10, Math.round(n * 10) / 10) : 0;
}

async function fetchPage(api, page, typeId) {
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  const t = (typeId == null || typeId === '') ? '' : '&t=' + encodeURIComponent(typeId);
  const txt = await getText(api + sep + 'ac=videolist&pg=' + page + t, 15000);
  let data;
  try { data = JSON.parse(txt); } catch (e) { throw new Error('不是合法 JSON'); }
  const list = Array.isArray(data.list) ? data.list : Array.isArray(data.data) ? data.data : [];
  return { list, total: Number(data.total) || 0, pagecount: Number(data.pagecount) || 0 };
}

/* 1.7.141：站点自己声明的分类表（苹果CMS 的 class 字段），用来给「缺口类别」定向发请求。
   站点各自的 type_id 编号五花八门，只能按分类名回推，不能写死 1/2/3/4。 */
const classCache = new Map();
async function classIds(api, cat) {
  let list = classCache.get(api);
  if (!list) {
    try {
      const sep = api.indexOf('?') >= 0 ? '&' : '?';
      const txt = await getText(api + sep + 'ac=list', 12000);
      const j = JSON.parse(txt);
      const arr = Array.isArray(j.class) ? j.class : Array.isArray(j.data && j.data.class) ? j.data.class : [];
      list = arr.map((x) => ({ id: String(x.type_id == null ? '' : x.type_id), name: String(x.type_name || '') }))
        .filter((x) => x.id && x.name);
    } catch (e) { list = []; }
    classCache.set(api, list);
  }
  return list.filter((x) => CAT_MAP.some(([re, c]) => c === cat && re.test(x.name)))
    /* 1.7.143：把分类名一起带出去 —— 站点里「电影/纪录片」这种混合分类，只有纯「纪录片」
       才敢整类归到纪录片，混合分类仍按片名判断，否则电影会被塞进纪录片。 */
    .map((x) => ({ id: x.id, name: x.name }));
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
      if (/^https?:\/\//i.test(x) && !/\.(jpg|jpeg|png|gif|webp|html?|css|js|json|xml|txt)(\?|$)/i.test(x) && urls.indexOf(x) < 0) urls.push(normalizeSrcUrl(x));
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

/* 1.7.134：把「站点播放页」地址还原成可直连的 HLS 清单（参见 app/kh-player.js 同名函数）。
   采集站普遍给 https://play.<站>/play/<id>，真实清单是同路径 + /index.m3u8；
   入库前就规范化，库内不再沉淀点不开的地址。 */
function normalizeSrcUrl(u) {
  if (!u || typeof u !== 'string') return u;
  const t = u.trim();
  if (!/^https?:\/\//i.test(t)) return t;
  if (/\.(m3u8|mp4|m4v|webm|ts|flv|mkv|mov)(\?|#|$)/i.test(t)) return t;
  const m = t.match(/^(https?:\/\/[^\/?#]+\/play\/[A-Za-z0-9_\-]+)\/?(?:\?[^#]*)?$/i);
  return m ? m[1] + '/index.m3u8' : t;
}

async function probeOne(url, timeout) {  try {
    const { status, buf, isM3u8, contentType: ctypeIn } = await getHead(url, timeout);
    if (status !== 200 && status !== 206) return { ok: false, why: 'HTTP ' + status };
    if (!buf.length) return { ok: false, why: '空响应' };
    if (isM3u8) {
      const txt = buf.toString('utf8');
      if (txt.indexOf('#EXTM3U') < 0) return { ok: false, why: '不是合法 m3u8' };
      /* 1.7.134 真机复测推翻旧结论：设备端 hls.js 能解 AES-128（清单/密钥/分片都带
         Access-Control-Allow-Origin: *），1.7.134 修好「播放页→index.m3u8」后实测 29 分钟
         正片连续播放、换集正常。原「加密即判死」把大批本来能播的源丢掉，正是「剧集少」
         的直接原因。改为：密钥可取且是 16/32 字节才放行，取不到才判死。 */
      const keyUri = (txt.match(/#EXT-X-KEY[^\r\n]*URI="([^"]+)"/i) || [])[1];
      if (keyUri && /METHOD=(AES-128|SAMPLE-AES)/i.test(txt)) {
        try {
          const keyUrl = new URL(keyUri, url).href;
          const kr = await fetch(keyUrl, {
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(timeout || 8000),
            redirect: 'follow'
          });
          if (kr.status !== 200 && kr.status !== 206) return { ok: false, why: '加密流密钥取不到 HTTP ' + kr.status };
          const kb = await kr.arrayBuffer();
          if (!kb.byteLength || kb.byteLength > 64) return { ok: false, why: '加密流密钥异常 ' + kb.byteLength + 'B' };
        } catch (e) {
          return { ok: false, why: '加密流密钥取不到' };
        }
      }
      /* 时长太短的多半是预告/花絮，别占名额（没有 ENDLIST 的直播清单不算时长） */
      let dur = 0;
      const segs = txt.match(/#EXTINF:([\d.]+)/g) || [];
      for (const s of segs) dur += parseFloat(s.slice(8)) || 0;
      if (dur && dur < 60) return { ok: false, why: '时长过短 ' + Math.round(dur) + 's' };
      /* 1.7.133：master 播放列表（多码率）本身没有分片，只看「首包是 #EXTM3U」会把
         「子清单全挂 / 子清单加密」的源放进库。这里往下追一层，按同样口径再验一次。 */
      if (/#EXT-X-STREAM-INF/i.test(txt)) {
        const child = (txt.split(/\r?\n/).find((l) => l && l.charAt(0) !== '#' && /\.m3u8/i.test(l)) || '').trim();
        if (!child) return { ok: false, why: 'master 清单没有子清单' };
        try {
          const sub = await probeOne(new URL(child, url).href, timeout);
          return sub.ok ? { ok: true, why: 'master→' + sub.why } : { ok: false, why: '子清单不可用：' + sub.why };
        } catch (e) {
          return { ok: false, why: '子清单地址异常' };
        }
      }
      /* 1.7.133：伪 m3u8 —— 有 #EXTM3U 但分片是图片、或压根没有分片行，播出来是黑屏/轮播图 */
      const segLine = txt.split(/\r?\n/).find((l) => l && l.charAt(0) !== '#' && /\.(ts|m4s)/i.test(l));
      if (!segLine) {
        const pic = txt.split(/\r?\n/).find((l) => l && l.charAt(0) !== '#' && /\.(jpe?g|png|webp|gif|bmp)/i.test(l));
        if (pic) return { ok: false, why: '伪 m3u8（分片是图片）' };
        if (!/#EXTINF/i.test(txt)) return { ok: false, why: '空清单（没有分片）' };
      }
      /* 首分片真取一段：清单能下 ≠ 分片能下，跨域/防盗链往往卡在这一层 */
      const seg = (segLine || '').trim();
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
    /* 1.7.155：以前非 m3u8 只看 HTTP 200 就标成 mp4，293 条 share 网页因此混进「视频」。
       现在按 Content-Type / 文件头判定；遇到网页先抠里面的 m3u8 升级，抠不到就拒收。 */
    const ctype = String(ctypeIn || '').toLowerCase();
    const head = buf.slice(0, 64).toString('utf8').trimStart().toLowerCase();
    const looksHtml = /text\/html|application\/xhtml/i.test(ctype) || head.indexOf('<!doctype') === 0 || head.indexOf('<html') === 0 || head.indexOf('<head') === 0;
    if (looksHtml) {
      const inner = extractM3u8FromHtml(buf.toString('utf8'), url);
      if (!inner || inner === url) return { ok: false, why: '网页非视频直链' };
      const sub = await probeOne(inner, timeout);
      return sub.ok ? { ok: true, why: '网页→' + sub.why, resolvedUrl: inner } : { ok: false, why: '网页内直链不可用：' + sub.why };
    }
    if (/^(image|text|application\/(json|javascript|xml))/i.test(ctype)) return { ok: false, why: '不是视频：' + ctype.slice(0, 30) };
    const isMp4Magic = buf.length >= 12 && (buf.slice(4, 8).toString('latin1') === 'ftyp' || buf.slice(0, 4).toString('hex') === '1a45dfa3' || buf.slice(0, 3).toString('latin1') === 'FLV');
    const okType = /^(video|audio)\//i.test(ctype) || /octet-stream/i.test(ctype) || isMp4Magic;
    const okExt = /\.(mp4|m4v|webm|mov|flv|mkv|ts)(\?|#|$)/i.test(url);
    if (!okType && !okExt) return { ok: false, why: '非视频内容（' + (ctype || '未知类型') + '）' };
    return { ok: true, why: /\.(mp4|m4v|mov)(\?|#|$)/i.test(url) ? 'mp4' : 'video' };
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
      /* 1.7.155：网页入口抠出了真实 m3u8，就用直链替换原网页地址 */
      if (pr.resolvedUrl) { urls[i] = pr.resolvedUrl; c.urls = urls.slice(); }
      if (i > 0) c.urls = [urls[i]].concat(urls.filter((u) => u !== urls[i] && u !== pr.resolvedUrl));
      return { ok: true, why: pr.why, url: urls[i] };
    }
    if (i === 0) firstWhy = pr.why;
  }
  return { ok: false, why: urls.length > 1 ? ('全部 ' + urls.length + ' 路都不可用（' + firstWhy + '）') : firstWhy };
}

/* 1.7.133：从标题/备注里读「更新至第 20 集」「20 集全」这类标称集数，用来判断列表给的分集是不是被截断了 */
function declaredEps(c) {
  const t = String((c.subtitle || '') + ' ' + (c.remark || ''));
  const m = t.match(/(\d{1,4})\s*(?:集|话|期)/) || t.match(/第\s*(\d{1,4})\s*(?:集|话|期)/);
  return m ? Math.min(3000, parseInt(m[1], 10) || 0) : 0;
}

/* 用苹果CMS 详情接口回捞全量分集。各站实现不统一（videodetail / detail / videolist + ids），
   依次试三种口径，谁先返回 vod_play_url 就用谁。 */
async function fetchDetail(api, ids, timeout) {
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  /* 1.7.143：实测 videodetail 对这批站只回骨架（有 vod_play_url 字段但为空/空串），
     排在第一位会白跑一整轮，所以 detail 优先。 */
  const acts = ['detail', 'videodetail', 'videolist'];
  for (const ac of acts) {
    try {
      const txt = await getText(api + sep + 'ac=' + ac + '&ids=' + encodeURIComponent(ids), timeout || 12000);
      let data;
      try { data = JSON.parse(txt); } catch (e) { continue; }
      const list = Array.isArray(data.list) ? data.list : Array.isArray(data.data) ? data.data : [];
      const v = list[0];
      if (!v || !String(v.vod_play_url || '').trim()) continue;
      const pe = parseEpisodes(v);
      if (pe.eps && pe.eps.length) return pe;
    } catch (e) { /* 试下一个口径 */ }
  }
  return null;
}

/* 列表接口给的分集不全时补一次详情；最多补 80 条、并发 4，避免拖垮采集节奏 */
async function fillEpisodes(items, timeout, limit) {
  const need = [];
  for (const c of items) {
    if (!c.api || !c.vid) continue;
    const dec = declaredEps(c);
    const have = Array.isArray(c.eps) ? c.eps.length : 1;
    /* 已接近解析上限（300）就不再回捞，否则综艺期号（第20261213期）会被当集数白跑一轮 */
    if (have >= 200) continue;
    /* 三种该补的情形：标称集数 > 现有；剧集类却只有 1 集；分集为空 */
    if ((dec && dec > have) || (!c.eps && dec === 0 && /剧|动漫|动漫|番|综艺|纪录/.test(c.category)) || (!c.eps && dec >= 2)) {
      need.push(c);
      if (need.length >= (limit || 80)) break;
    }
  }
  let filled = 0;
  await mapLimit(need, 4, async (c) => {
    try {
      const pe = await fetchDetail(c.api, c.vid, timeout);
      if (!pe || !pe.eps || !pe.eps.length) return;
      const have = Array.isArray(c.eps) ? c.eps.length : 1;
      if (pe.eps.length > have) {
        c.eps = pe.eps.length > 1 ? pe.eps : undefined;
        if (pe.eps[0] && pe.eps[0].urls && pe.eps[0].urls.length) c.urls = pe.eps[0].urls.slice(0, 3);
        filled++;
      }
    } catch (e) { /* 单条失败静默，不影响整轮采集 */ }
  });
  return { checked: need.length, filled };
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
  /* 健康度排序 + 下线过滤：连续 3 轮 0 产出的站不再白等超时，好站先跑 */
  const active = siteScore.rank(siteScore.filterActive(src.sites));
  const skipped = src.sites.filter(function (s) { return active.indexOf(s) < 0; }).map(function (s) { return s.name || s.api; });

  const report = { ok: true, at: new Date().toISOString(), sourcesFile: src.file, sites: active.length, listed: src.sites.length,
    offSkipped: skipped, perSite: [], picked: 0, probed: 0, alive: 0, imported: null };
  if (!active.length) {
    report.ok = false;
    report.error = '全部采集站都已下线（连续 ' + siteScore.OFF_STREAK + ' 轮 0 产出）；用 --sites-status 查看，--enable <站名> 恢复';
    return report;
  }
  const cands = [];
  const seen = new Set();
  const bucket = {};
  const quota = Math.max(4, Number(o.perCategory) || 40);

  /* 1.7.141：入库判据统一走 take()，按品类配额收，而不是「前 N 条收满就停」 */
  function take(v, rec, forceCat) {
    const pe = parseEpisodes(v);
    const urls = pe.urls;
    if (!urls.length) return false;
    const title = String(v.vod_name || '').trim();
    if (!title || seen.has(title)) return false;
    const category = forceCat || catOf(v);
    if ((bucket[category] || 0) >= quota) return false;
    seen.add(title);
    bucket[category] = (bucket[category] || 0) + 1;
    rec.usable++;
    cands.push({
      title,
      category,
      subtitle: [v.vod_year, v.vod_area, v.vod_remarks].filter(Boolean).join(' · ').slice(0, 40),
      urls,
      /* 1.7.141：封面/评分随片源落库，客户端不用再靠刮削兜底 */
      cover: picOf(v),
      rating: scoreOf(v),
      /* 只有真多集才下发 eps，单集片源保持旧形态，老客户端照常吃 */
      eps: pe.eps.length > 1 ? pe.eps : undefined,
      note: '采集：' + rec.name + '（' + (v.vod_id || '-') + '）',
      from: rec.name,
      /* 1.7.133：列表接口的 vod_play_url 常被截断（标着更新第 20 集，只给 3 集），
         记住 api + vod_id，探活通过后再用 ac=videodetail 回捞全量分集 */
      api: rec.api,
      vid: String(v.vod_id || ''),
      remark: String(v.vod_remarks || '')
    });
    return true;
  }

  /* 1.7.141：翻页按「页」为外层、站点为内层的轮转，避免排在前面的站把品类配额吃光、
   后面的站（火狐/金鹰）被记成 0 产出而被自动下线 */
  const recOf = new Map();
  for (const site of active) {
    const rec = { name: site.name || site.api, api: site.api, pages: 0, got: 0, usable: 0, dead: 0, error: '' };
    recOf.set(site.api, rec);
    report.perSite.push(rec);
  }
  const t0 = Date.now();
  for (let p = 1; p <= o.pages; p++) {
    for (const site of active) {
      const rec = recOf.get(site.api);
      try {
        const page = await fetchPage(site.api, p);
        rec.pages++;
        for (const v of page.list) {
          const pe = parseEpisodes(v);
          if (!pe.urls.length) continue;
          if (String(v.vod_name || '').trim()) rec.got++;
          if (rec.usable >= o.perSource) continue;
          take(v, rec);
        }
        if (page.pagecount && p >= page.pagecount) rec.error = rec.error || '';
      } catch (e) {
        rec.error = String((e && e.message) || e).slice(0, 60);
      }
    }
  }
  report.perSite.forEach((rec) => { rec.ms = Date.now() - t0; });

  /* 1.7.141：缺口类别定向补采 —— 站点分类表里按类名回推 type_id，
     直接请求该分类，把短剧/纪录片这类「翻页永远翻不到」的类目补起来 */
  if (o.balanced) {
    const gaps = (vod.CATS || ['电影', '动画', '短剧', '剧集', '纪录片', '综艺']).filter((c) => (bucket[c] || 0) < quota);
    report.byCategoryBefore = Object.assign({}, bucket);
    report.fills = [];
    for (const cat of gaps) {
      for (const site of active) {
        if ((bucket[cat] || 0) >= quota) break;
        const ids = await classIds(site.api, cat);
        if (!ids.length) continue;
        const rec = report.perSite.find((x) => x.api === site.api) || { name: site.name, usable: 0 };
        let added = 0;
        for (const cid of ids.slice(0, 3)) {
          const pure = String(cid.name).trim() === cat;
          for (let p = 1; p <= 2 && (bucket[cat] || 0) < quota; p++) {
            let page;
            try { page = await fetchPage(site.api, p, cid.id); } catch (e) { break; }
            for (const v of page.list) {
              const vc = catOf(v);
              if (!pure && vc !== cat) continue;   /* 混合分类里仍按片名判类 */
              if (take(v, rec, pure ? cat : '')) added++;
              if ((bucket[cat] || 0) >= quota) break;
            }
            if (page.pagecount && p >= page.pagecount) break;
          }
        }
        if (added) report.fills.push({ cat, site: rec.name, added });
      }
    }
  }
  report.byCategory = Object.assign({}, bucket);

  // 分类配额，避免全是电影（take() 已按 perCategory 收口，这里只做总量截断）
  const catCap = Math.max(quota, Math.round(o.limit / 2));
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

  // 1.7.141：类别优先轮转（保证每一类都进最终清单），类内再按来源轮转，避免全来自同一个站
  const byCat = {};
  for (const c of final) (byCat[c.category] = byCat[c.category] || []).push(c);
  const byCatFrom = {};
  for (const cat of Object.keys(byCat)) {
    const m = {};
    for (const c of byCat[cat]) (m[c.from] = m[c.from] || []).push(c);
    byCatFrom[cat] = Object.keys(m).map((k) => m[k]);
  }
  const picked = [];
  for (let round = 0; picked.length < o.limit; round++) {
    let added = false;
    for (const cat of Object.keys(byCatFrom)) {
      const groups = byCatFrom[cat];
      for (const g of groups) {
        if (round < g.length && picked.length < o.limit) { picked.push(g[round]); added = true; }
      }
    }
    if (!added) break;
  }
  report.picked = picked.length;
  report.pickedTitles = picked.map((c) => c.category + '｜' + c.title);

  /* 1.7.133：分集补齐 —— 列表接口只给前几集时，回捞详情把整季分集补齐 */
  if (!o.dry && picked.length && o.epsFill !== false) {
    try { report.epsFill = await fillEpisodes(picked, o.probeTimeout, 80); }
    catch (e) { report.epsFill = { error: String((e && e.message) || e) }; }
  }

  if (!o.dry && picked.length) {
    report.imported = vod.addMany(picked);
    const snap = vod.snapshot();
    report.snapshot = { v: snap.v, count: snap.count };
  }
  /* 本轮结果落健康度记录：连续 3 轮 0 产出/报错 → 自动下线，下一轮不再占用时间 */
  try {
    const d = siteScore.record(report.perSite);
    report.health = {
      recorded: report.perSite.length,
      off: Object.keys(d.sites).filter(function (k) { return d.sites[k].status === 'off'; })
    };
  } catch (e) { report.healthError = String((e && e.message) || e); }

  return report;
}

module.exports = { run, probeOne, extractM3u8FromHtml, siteScore, fillEpisodes, fetchDetail, parseEpisodes, declaredEps, fetchPage, classIds, catOf, picOf, scoreOf };

if (require.main === module) {
  /* 采集站健康度查看 / 恢复：--sites-status 或 --enable <站名> */
  if (argVal('sites-status', false)) {
    const s = siteScore.snapshot();
    console.log('采集站健康度：' + s.total + ' 个记录 · 已下线 ' + s.off + ' 个 · 更新 ' + (s.updatedAt || '-'));
    s.sites.forEach(function (x) {
      console.log('  ' + (x.status === 'off' ? '⛔' : '✅') + ' ' + x.name + ' · 得分 ' + x.score +
        ' · 成功 ' + x.okRuns + '/' + x.runs + ' 轮' + (x.failStreak ? (' · 连续失败 ' + x.failStreak) : '') +
        (x.lastWhy ? (' · ' + x.lastWhy) : ''));
    });
    process.exit(0);
  }
  const en = argVal('enable', false);
  if (en) {
    const r = siteScore.setStatus(en === true ? '' : String(en), 'on');
    if (r.ok) console.log('✅ 已恢复：' + r.name + ' → ' + r.status);
    else { console.error('❌ ' + r.error + (r.known ? ('\n可选：' + r.known.join(' / ')) : '')); process.exit(1); }
    process.exit(0);
  }
  const opt = {
    limit: Number(argVal('limit', DEFAULTS.limit)) || DEFAULTS.limit,
    pages: Number(argVal('pages', DEFAULTS.pages)) || DEFAULTS.pages,
    perSource: Number(argVal('per-source', DEFAULTS.perSource)) || DEFAULTS.perSource,
    perCategory: Number(argVal('per-category', DEFAULTS.perCategory)) || DEFAULTS.perCategory,
    balanced: argVal('no-balanced', false) ? false : true,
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
    if (r.byCategory) console.log('品类：' + Object.keys(r.byCategory).map((k) => k + ' ' + r.byCategory[k]).join(' · ') +
      (r.fills && r.fills.length ? (' | 定向补采：' + r.fills.map((f) => f.cat + '+' + f.added + '(' + f.site + ')').join(' ')) : ''));
    console.log('入库：' + r.picked + ' 条' + (r.imported ? ('（新增 ' + r.imported.added + ' / 更新 ' + r.imported.updated + ' / 拒绝 ' + r.imported.rejected + '）→ 库内 ' + r.imported.count + ' 条 · v=' + r.snapshot.v) : (r.dry ? '（--dry 未写库）' : '（0 条通过体检，未写库）')));
    if (r.epsFill) console.log('分集补齐：检查 ' + (r.epsFill.checked || 0) + ' 条 → 补全 ' + (r.epsFill.filled || 0) + ' 条');
    if (argVal('verbose', false)) r.pickedTitles.forEach((t) => console.log('   ' + t));
    process.exit(0);
  }).catch((e) => { console.error('采集异常：' + ((e && e.stack) || e)); process.exit(1); });
}

