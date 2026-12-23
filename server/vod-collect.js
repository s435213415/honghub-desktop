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
const netProxy = require('./net-proxy');         /* 采集代理：可选出口，仅代理采集站接口 */
const adult = require('./adult-filter');         /* 1.7.194：标题级 + 源站级成人过滤（分类名闸门可被绕过） */

/* 1.7.190i：成人分类一律不入库。
   综合站（百度资源 54 类里有 6 类是伦理/三级，虎牙 44 类里有伦理片）本身是合规影视站，
   但夹着这几类；以前按原生分类整表扫，这些类直接进了片库并随中枢分发给客户。
   按站点声明的分类名拦，比按片名猜准：分类名是站方自己标的。 */
const BLOCK_CAT_RE = /伦理|三级|情色|成人|自拍|偷拍|无码|有码|午夜|写真|福利|里番|H漫|激情|色情|裸|AV/i;
function isBlockedCat(name) { return BLOCK_CAT_RE.test(String(name || '')); }

const DEFAULTS = {
  /* 1.7.164：片库不设上限。limit / perSource / perCategory 全设 0 = 不封顶，
     能收多少取决于站点真有多少片；唯一的时间边界是 pages 与 nativePerClass 两个「深度」参数。 */
  limit: 0,
  pages: 0,              /* 0 = 翻到站点 pagecount 为止（内部最多 60 页，防个别站无 pagecount 死循环） */
  perSource: 0,
  perCategory: 0,
  balanced: true,    /* 1.7.141：按品类轮转 + 缺口类别定向拉（t=<分类 id>）；不设上限时自动跳过 */
  nativeCats: true,  /* 1.7.164：按站点原生分类表逐类扫一遍（长尾类目靠它才进得来） */
  nativePerClass: 1200,  /* 每个原生分类的深度（时间成本，不是条数上限）；全部类目加深到 60 页/1200 条 */
  nativeMax: 0,          /* 0 = 原生分类扫库的总量也不设上限 */
  probe: true,
  probeTimeout: 5000,    /* 1.7.164：8s→5s。慢源本来就不该占首页，压超时等于顺带筛掉 */
  concurrency: 20,       /* 1.7.164：探活并发 8→20 —— 采集时长的大头全在探活 */
  dry: false,
  sourcesFile: '',
  /* 1.7.165 增量采集：只收 vod_time 不早于该日期的条目（配合 --pages=3 就是「抓最近更新」，
     不必每轮全量翻到底）。留空=全量。 */
  since: ''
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

/* 1.7.158b：首分片耗时上限。清单 200 但分片要拉十几秒的源（实测 vN.ppqrrs 系的
   分片站 https 通道整段淘汰：TCP 能连、15s 零字节、换 http 才通），用户点开就是
   「缓冲中」。与其让它占着首页推荐位，不如入库阶段就判不可用。 */
const FRAG_SLOW_MS = 12000;
/* 清单体积上限：单集 158 分钟 / 4743 片 / 507KB 的清单，hls.js 首次解析要 8.7 秒，
   用户侧就是白屏。超限只降权（heavy 标记）不删库，重活交给排序。 */
const LIST_HEAVY_KB = 200;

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

/* 采集请求头：默认带 UA/Accept，站点可在 vod-sources.json 里单独配 headers / referer / ua。
   有些采集 API 会校验 Referer/Origin/自定义 Header，统一从站点配置读取，接口换鉴权时只改清单不改代码。 */
function headersFor(site) {
  const h = { 'User-Agent': UA, Accept: '*/*' };
  if (site && typeof site === 'object') {
    if (site.ua) h['User-Agent'] = String(site.ua);
    if (site.referer) {
      h.Referer = String(site.referer);
      try { h.Origin = new URL(String(site.referer)).origin; } catch (e) {}
    }
    if (site.headers && typeof site.headers === 'object') {
      for (const k of Object.keys(site.headers)) {
        if (site.headers[k] != null) h[k] = String(site.headers[k]);
      }
    }
  }
  return h;
}

async function getText(url, timeout, site) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await netProxy.request(url, { headers: headersFor(site), timeout: timeout || 12000, signal: AbortSignal.timeout(timeout || 12000), redirect: 'follow' });
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status);
        /* 429/503：优先听 Retry-After，限流时退避更久，避免越采越封；其它 4xx 不重试（401/403/404 重试也没用） */
        if (res.status === 429 || res.status === 503) {
          if (attempt < 3) {
            const ra = Number(res.headers.get('retry-after'));
            const wait = isFinite(ra) && ra > 0 ? Math.min(5000, ra * 1000) : 1200 * (attempt + 1);
            await new Promise((r) => setTimeout(r, wait));
            continue;
          }
        } else if (res.status >= 400 && res.status < 500 && res.status !== 408) {
          err.noRetry = true;
        }
        throw err;
      }
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (e && e.noRetry) break;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 700 * Math.pow(2, attempt)));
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

async function fetchPage(api, page, typeId, site) {
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  const t = (typeId == null || typeId === '') ? '' : '&t=' + encodeURIComponent(typeId);
  const txt = await getText(api + sep + 'ac=videolist&pg=' + page + t, 15000, site);
  let data;
  try { data = JSON.parse(txt); } catch (e) { throw new Error('不是合法 JSON'); }
  /* 接口结构校验：HTTP 200 但返回 HTML 验证页 / 错误 JSON 时直接报错，
     让站点健康打分记失败并自动下线，而不是当作「本轮 0 条」静默漏掉。 */
  if (!data || typeof data !== 'object') throw new Error('接口返回为空');
  const hasList = Array.isArray(data.list) || Array.isArray(data.data);
  if (!hasList) throw new Error('接口返回结构异常（缺少 list/data）');
  const list = Array.isArray(data.list) ? data.list : data.data;
  return { list, total: Number(data.total) || 0, pagecount: Number(data.pagecount) || 0 };
}

/* 1.7.141：站点自己声明的分类表（苹果CMS 的 class 字段），用来给「缺口类别」定向发请求。
   站点各自的 type_id 编号五花八门，只能按分类名回推，不能写死 1/2/3/4。 */
const classCache = new Map();
/* 1.7.164：分类表整表返回（不只按 6 大类回推）。原生分类扫库要用全部 20~60 个二级分类。 */
async function classListOf(api, site) {
  let list = classCache.get(api);
  if (!list) {
    try {
      const sep = api.indexOf('?') >= 0 ? '&' : '?';
      const txt = await getText(api + sep + 'ac=list', 12000, site);
      const j = JSON.parse(txt);
      const arr = Array.isArray(j.class) ? j.class : Array.isArray(j.data && j.data.class) ? j.data.class : [];
      list = arr.map((x) => ({ id: String(x.type_id == null ? '' : x.type_id), name: String(x.type_name || '') }))
        .filter((x) => x.id && x.name);
    } catch (e) { list = []; }
    classCache.set(api, list);
  }
  return list;
}
async function classIds(api, cat, site) {
  return (await classListOf(api, site))
    .filter((x) => CAT_MAP.some(([re, c]) => c === cat && re.test(x.name)))
    /* 1.7.143：把分类名一起带出去 —— 站点里「电影/纪录片」这种混合分类，只有纯「纪录片」
       才敢整类归到纪录片，混合分类仍按片名判断，否则电影会被塞进纪录片。 */
    .map((x) => ({ id: x.id, name: x.name }));
}

/* 苹果CMS v10 的 vod_play_url 是「多播放组用 $$$ 分隔、组内用 # 分集、每集写作 集名$地址」。
   1.7.126 之前把前三段直接当「三路备用」，于是剧集类片源永远只有第 1 集、选集入口无从谈起
   （真机表现：播放页只显示「更新第10集」，点了也没有别的集可换）。
   现在按组分集解析：挑可用集数最多的那一组，逐集收 名称 + 最多 3 路地址。 */
/* 1.7.158：非凡2 这类站把「分享页」和「真 m3u8」拆成两组（vod_play_from = feifan$$$ffm3u8），
   两组集数一样多。原来按「组内集数最多」选，平手时取到第一组 → 采进片库的是
   https://vod.ffzy-bofang.com/share/<hash> 这种分享页，播放器直接
   MEDIA_ERR_SRC_NOT_SUPPORTED（实测客户机首页推荐「超正的我们」就是这条）。
   现在先按「可播性」打分再比集数：/share/ 记 -10，.m3u8 记 +3，其它记 +1。 */
function groupPlayability(eps) {
  let sc = 0;
  for (const e of eps) {
    for (const u of (e.urls || [])) {
      if (/\/share\//i.test(u)) sc -= 10;
      else if (/\.m3u8(\?|$)/i.test(u)) sc += 3;
      else sc += 1;
    }
  }
  return sc;
}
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
      /* 同一集里若既有分享页又有直链，把能播的排前面 */
      if (urls.length > 1) {
        const playable = urls.filter((u) => !/\/share\//i.test(u));
        if (playable.length) urls.splice(0, urls.length, ...playable.concat(urls.filter((u) => /\/share\//i.test(u))));
      }
      /* 1.7.195：分集带集号（no）。跨站合并/补集按集号对齐，不再靠数组位置——
         某站缺一集时旧逻辑会把后面每集错位一位。 */
      const _epName = name.slice(0, 20) || ('第' + (eps.length + 1) + '集');
      eps.push({ name: _epName, no: vod.epNoOf(_epName) || (eps.length + 1), urls });
      /* 1.7.170：原来 300 集就截断，长综艺/长篇剧（Running Man 700+ 期）入库后选集翻不到头。
         放到 2000 集，正常剧集/综艺都够用，也防住异常站返回上万条把内存打爆。 */
      if (eps.length >= 2000) break;
    }
    if (eps.length) {
      const sc = groupPlayability(eps);
      if (!best || sc > best.score || (sc === best.score && eps.length > best.eps.length)) best = { eps, score: sc };
    }
  }
  if (!best) return { eps: [], urls: [] };
  return { eps: best.eps, urls: best.eps[0].urls.slice(0, 3) };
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

/* deep=true 时多验中段/末段分片（体检用）：挡住「首片能播、中段 404」的假活源。
   采集入库仍走浅探，避免一轮请求量翻三倍。 */
async function probeOne(url, timeout, deep) {
  try {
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
          return sub.ok
            ? { ok: true, why: 'master→' + sub.why, fragMs: sub.fragMs, fragHost: sub.fragHost, hostDiff: sub.hostDiff, listKB: sub.listKB, segs: sub.segs, heavy: sub.heavy }
            : { ok: false, why: '子清单不可用：' + sub.why };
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
      /* 首分片真取一段：清单能下 ≠ 分片能下，跨域/防盗链往往卡在这一层。
         1.7.158：只判状态码不够 —— 源站限速时 200 也会拖 8 秒，用户点开就是转圈。
         这里把首分片耗时一并带回（fragMs），多路源由 probeItem 选最快的先给。 */
      const seg = (segLine || '').trim();
      const listKB = Math.round(Buffer.byteLength(txt, 'utf8') / 1024);
      const segCount = segs.length;
      const meta = { listKB: listKB, segs: segCount, heavy: listKB > LIST_HEAVY_KB || segCount > 2000 };
      if (seg) {
        try {
          const segUrl = new URL(seg, url).href;
          const t0 = Date.now();
          const sr = await fetch(segUrl, {
            headers: { 'User-Agent': UA, Range: 'bytes=0-1023' },
            signal: AbortSignal.timeout(timeout || 8000),
            redirect: 'follow'
          });
          const fragMs = Date.now() - t0;
          if (sr.status !== 200 && sr.status !== 206) return { ok: false, why: '首分片 HTTP ' + sr.status, fragMs: fragMs };
          /* 1.7.190：假分片判定。2026-12-22 体检 150 部里有 43 部死链（28.7%），
             绝大多数是「清单 200、分片其实是图片」（暴风 bdzybf22 这批 b2/b3 域）。
             以前只看分片 HTTP 状态，图片也是 200，于是死链整批入库、客户点开黑屏。
             这里按 Content-Type + 首字节再确认一次，图片/网页/JSON 一律判死。 */
          try {
            const segType = String(sr.headers.get('content-type') || '').toLowerCase();
            const ab = await sr.arrayBuffer();
            const b = new Uint8Array(ab || []);
            const magicTs = b.length > 0 && b[0] === 0x47;                                  /* TS 同步字节 */
            const magicFtyp = b.length > 11 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70; /* ftyp */
            const magicStyp = b.length > 7 && b[4] === 0x73 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;  /* styp */
            const magicFlv = b.length > 2 && b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56;                     /* FLV */
            const videoMagic = magicTs || magicFtyp || magicStyp || magicFlv;
            if (/^image\//i.test(segType) && !videoMagic) return { ok: false, why: '伪分片（分片是图片 ' + segType.slice(0, 24) + '）', fragMs: fragMs };
            if (/text\/html|application\/(json|javascript|xml)/i.test(segType) && !videoMagic) return { ok: false, why: '伪分片（分片返回 ' + segType.slice(0, 24) + '）', fragMs: fragMs };
            /* 未知类型且首字节既不是 TS/FTYP 也不是 FLV：多半是被拦后返回的占位图，判死 */
            if (!segType && !videoMagic) return { ok: false, why: '伪分片（无类型且非视频头）', fragMs: fragMs };
            if (!videoMagic && /^image\//i.test(segType)) return { ok: false, why: '伪分片（分片是图片）', fragMs: fragMs };
          } catch (e) { /* 读不到分片体时按原逻辑放行，交给播放端兜底 */ }
          /* 1.7.158b：分片域与清单域不同时单独记一笔。vN.ppqrrs → vN.wujintsbf 这一批
             就是靠这个特征整批失效的：清单常年 200，分片域 https 早已不通。 */
          let fragHost = '';
          let listHost = '';
          try { fragHost = new URL(segUrl).host; listHost = new URL(url).host; } catch (e2) {}
          const hostDiff = !!fragHost && fragHost !== listHost;
          /* 1.7.158b：分片 200 但十几秒才回第一个字节，等于起播必卡 —— 按不可用处理 */
          if (fragMs > FRAG_SLOW_MS) {
            return { ok: false, why: '首分片过慢 ' + fragMs + 'ms（阈值 ' + FRAG_SLOW_MS + '）', fragMs: fragMs, fragHost: fragHost, hostDiff: hostDiff, listKB: listKB, segs: segCount };
          }
          /* 1.7.190 分片级探活（deep）：首片通不代表整集能看。抽中段 + 末段各取 1KB，
             状态码/文件头/类型三样都要对。只给体检用（采集入库仍浅探，不翻三倍请求）。 */
          if (deep && segCount >= 6) {
            const allSegs = txt.split(/\r?\n/).filter(function (l) { return l && l.charAt(0) !== '#' && /\.(ts|m4s)/i.test(l); }).map(function (l) { return l.trim(); });
            const picks = [allSegs[Math.floor(allSegs.length / 2)], allSegs[allSegs.length - 1]].filter(Boolean);
            for (let si = 0; si < picks.length; si++) {
              const sUrl = new URL(picks[si], url).href;
              let dr;
              try {
                dr = await fetch(sUrl, { headers: { 'User-Agent': UA, Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(timeout || 8000), redirect: 'follow' });
              } catch (e) { return { ok: false, why: '中段分片取不到', fragMs: fragMs, listKB: listKB, segs: segCount }; }
              if (dr.status !== 200 && dr.status !== 206) return { ok: false, why: '中段分片 HTTP ' + dr.status, fragMs: fragMs, listKB: listKB, segs: segCount };
              let db = new Uint8Array(0);
              try { db = new Uint8Array(await dr.arrayBuffer()); } catch (e) {}
              const dct = String(dr.headers.get('content-type') || '').toLowerCase();
              const dmagic = (db.length > 0 && db[0] === 0x47) || (db.length > 11 && db[4] === 0x66 && db[5] === 0x74 && db[6] === 0x79 && db[7] === 0x70)
                || (db.length > 7 && db[4] === 0x73 && db[5] === 0x74 && db[6] === 0x79 && db[7] === 0x70)
                || (db.length > 2 && db[0] === 0x46 && db[1] === 0x4c && db[2] === 0x56);
              if (!db.length) return { ok: false, why: '中段分片空响应', fragMs: fragMs, listKB: listKB, segs: segCount };
              if (/^image\/|text\/html|application\/json/i.test(dct) && !dmagic) return { ok: false, why: '中段伪分片（' + dct.slice(0, 20) + '）', fragMs: fragMs, listKB: listKB, segs: segCount };
              if (!dmagic && !/^video\/|octet-stream/i.test(dct)) return { ok: false, why: '中段分片非视频内容', fragMs: fragMs, listKB: listKB, segs: segCount };
            }
          }
          return Object.assign({ ok: true, why: 'm3u8' + (dur ? ' ' + Math.round(dur) + 's' : '') + (deep ? ' · 分片抽检通过' : ''), fragMs: fragMs, fragHost: fragHost, hostDiff: hostDiff }, meta);
        } catch (e) {
          return Object.assign({ ok: false, why: '首分片取不到：' + String((e && e.message) || e).slice(0, 30) }, meta);
        }
      }
      return Object.assign({ ok: true, why: 'm3u8' + (dur ? ' ' + Math.round(dur) + 's' : '') }, meta);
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
async function probeItem(c, timeout, opts) {
  const urls = Array.isArray(c.urls) ? c.urls.slice(0, 3) : [];
  const deep = !!(opts && opts.deep);
  const passed = [];
  let firstWhy = '没有可用线路';
  for (let i = 0; i < urls.length; i++) {
    const pr = await probeOne(urls[i], timeout, deep);
    if (pr.ok) passed.push({ i: i, pr: pr, url: pr.resolvedUrl || urls[i] });
    else if (i === 0) firstWhy = pr.why;
  }
  if (!passed.length) {
    return { ok: false, why: urls.length > 1 ? ('全部 ' + urls.length + ' 路都不可用（' + firstWhy + '）') : firstWhy };
  }
  /* 1.7.158：多路都能通时，选「首分片最快」的那路打头。
     以前是谁先谁上，遇到状态码 200、片段却要拉 7~8 秒的源，用户点开就是转圈。
     没有 fragMs 的（mp4 直链、未取分片）按最慢处理，但仍可作为唯一可用路。 */
  passed.sort(function (a, b) {
    /* 1.7.158b：超长清单（>200KB / >2000 片）先排后面 —— 首次解析要 8 秒，起播体感最差 */
    const ha = a.pr.heavy ? 1 : 0;
    const hb = b.pr.heavy ? 1 : 0;
    if (ha !== hb) return ha - hb;
    const ma = Number.isFinite(a.pr.fragMs) ? a.pr.fragMs : 999999;
    const mb = Number.isFinite(b.pr.fragMs) ? b.pr.fragMs : 999999;
    return ma - mb;
  });
  const win = passed[0];
  /* 网页入口抠出了真实 m3u8，就用直链替换原网页地址；选中路提到首位，其余保留当备用 */
  const winUrl = win.url;
  urls[win.i] = winUrl;
  c.urls = [winUrl].concat(urls.filter(function (u) { return u !== winUrl; }));
  /* 1.7.190：主线路挂了、靠备用线路救回来的，标一档降权（不是死链，但用户可能遇到一次换线） */
  return { ok: true, why: win.pr.why, url: winUrl, lineIdx: win.i, degraded: win.i > 0, fragMs: win.pr.fragMs, fragHost: win.pr.fragHost, hostDiff: win.pr.hostDiff, listKB: win.pr.listKB, segs: win.pr.segs, heavy: !!win.pr.heavy };
}

/* 1.7.133：从标题/备注里读「更新至第 20 集」「20 集全」这类标称集数，用来判断列表给的分集是不是被截断了 */
/* 1.7.194：把「集数」和「期数」分开返回。
   综艺的「更新至 2017 期」是累计期号，跟分集数组长度比会造出上千集的假缺口，
   把真正只缺几集的连载剧挤出每轮 30 条的补集配额。 */
function declaredInfo(c) {
  const t = String((c.subtitle || '') + ' ' + (c.remark || ''));
  /* 1.7.195：先认「(12/24)」这种进度写法（金牌影院/部分苹果CMS 站的下发格式）。
     它只出现在括号里，和日期 2023/12/01 不会混。总集数取分母，已更集数取分子。 */
  const pair = t.match(/[（(]\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*[）)]/);
  if (pair) {
    const total = Math.min(3000, parseInt(pair[2], 10) || 0);
    if (total > 0) return { n: total, unit: '集', now: Math.min(3000, parseInt(pair[1], 10) || 0) };
  }
  const m = t.match(/(\d{1,4})\s*(集|话|期)/) || t.match(/第\s*(\d{1,4})\s*(集|话|期)/);
  const n = m ? Math.min(3000, parseInt(m[1], 10) || 0) : 0;
  return { n: n, unit: m ? m[2] : '' };
}

function declaredEps(c) {
  return declaredInfo(c).n;
}

/* 用苹果CMS 详情接口回捞全量分集。各站实现不统一（videodetail / detail / videolist + ids），
   依次试三种口径，谁先返回 vod_play_url 就用谁。 */
async function fetchDetail(api, ids, timeout, site) {
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  /* 1.7.143：实测 videodetail 对这批站只回骨架（有 vod_play_url 字段但为空/空串），
     排在第一位会白跑一整轮，所以 detail 优先。 */
  const acts = ['detail', 'videodetail', 'videolist'];
  for (const ac of acts) {
    try {
      const txt = await getText(api + sep + 'ac=' + ac + '&ids=' + encodeURIComponent(ids), timeout || 12000, site);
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
async function fillEpisodes(items, timeout, limit, siteMap) {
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
  const failed = [];
  /* 1.7.194：顺手记站点体检台账（哪个站详情给得出分集 / 哪个给不出），供补集排队时避坑。 */
  const stats = require('./vod-site-stats');
  /* 1.7.198：siteMap 的 value 是站对象，直接拼进台账会记成 "[object Object]"（实测真出现过，
     fail=123 全记在同一个假站名下）。这里统一取 name。 */
  const siteOf = function (c) {
    try {
      const s = siteMap && siteMap.get && siteMap.get(c.api);
      if (s && typeof s === 'object') return String(s.name || '');
      const t = String(s || c.site || '');
      return t === '[object Object]' ? '' : t;
    } catch (e) { return ''; }
  };
  /* 1.7.194：并发 4 → 8。补分集是纯等待（站点详情接口 1-3 秒），这条路不碰播放带宽，
     8 路能把 8214 条待补从 2.5 天压到 1.2 天左右。 */
  await mapLimit(need, 8, async (c) => {
    const sn = siteOf(c);
    try {
      const pe = await fetchDetail(c.api, c.vid, timeout, siteMap && siteMap.get(c.api));
      if (!pe || !pe.eps || !pe.eps.length) { failed.push({ id: c.id || c.title, why: '详情无分集' }); try { stats.recordEps(sn, false); } catch (e0) {} return; }
      const have = Array.isArray(c.eps) ? c.eps.length : 1;
      if (pe.eps.length > have) {
        c.eps = pe.eps.length > 1 ? pe.eps : undefined;
        if (pe.eps[0] && pe.eps[0].urls && pe.eps[0].urls.length) c.urls = pe.eps[0].urls.slice(0, 3);
        filled++;
        try { stats.recordEps(sn, true); } catch (e0) {}
      } else {
        /* 1.7.198：这里原来一律记 fail，导致 29 个站 eps.ok 全是 0、站点评分失真。
           实际「详情能返回分集，只是没比库里更多」说明该站详情接口是好的（源站本身没更新），
           体检台账要按 ok 记；只有「详情取不到 / 抛错」才算这个站不行。 */
        failed.push({ id: c.id || c.title, why: '集数未变多' });
        try { stats.recordEps(sn, pe.eps.length >= 1); } catch (e0) {}
      }
    } catch (e) {
      /* 单条失败静默，不影响整轮采集；但要记下来给退避重试用 */
      failed.push({ id: c.id || c.title, why: String((e && e.message) || e).slice(0, 40) });
      try { stats.recordEps(sn, false); } catch (e0) {}
    }
  });
  return { checked: need.length, filled: filled, failed: failed };
}

/* 1.7.190c 多站同剧择优：同一部剧在不同采集站的集数差很多（A 站 186 集、B 站 190 集）。
   本站在详情接口里补不出更多分集时，按片名去其它站搜同一部剧，取集数最多的那份合并进来。
   只在「同片名」命中时采用，不做模糊匹配，避免把翻拍/同名不同剧混进来。 */
async function searchSiteEps(site, title, timeout) {
  const sep = site.api.indexOf('?') >= 0 ? '&' : '?';
  const tk = vod.titleKey(title);
  if (!tk) return null;
  const acts = ['detail', 'videolist'];
  let best = null;
  for (const ac of acts) {
    try {
      const txt = await getText(site.api + sep + 'ac=' + ac + '&wd=' + encodeURIComponent(title), timeout || 8000, site);
      let data; try { data = JSON.parse(txt); } catch (e) { continue; }
      const list = Array.isArray(data.list) ? data.list : (Array.isArray(data.data) ? data.data : (Array.isArray(data.videos) ? data.videos : []));
      for (const v of list) {
        if (vod.titleKey(v.vod_name) !== tk) continue;
        const pe = parseEpisodes(v);
        if (pe && pe.eps && pe.eps.length && (!best || pe.eps.length > best.eps.length)) {
          best = { eps: pe.eps, urls: pe.urls, site: site.name || site.api, api: site.api, vid: String(v.vod_id || '') };
        }
      }
      if (best) break;
    } catch (e) { /* 该站搜不到就换下一个口径/下一个站 */ }
  }
  return best;
}

async function bestEpsAcrossSites(title, have, timeout, maxSites) {
  let sites = [];
  try {
    const src = loadSources();
    const circuitMod = require('./vod-circuit');
    sites = (src.sites || []).filter(function (s) { return !circuitMod.isOpen(s.name || s.api); });
  } catch (e) { sites = []; }
  if (!sites.length) return null;
  const cap = Math.max(1, Math.min(20, Number(maxSites) || 8));
  /* 分集完整率高的站优先搜（虎牙/好看这类常给全量，百度/大众经常只有几集） */
  try { sites = siteScore.rank(sites); } catch (e) {}
  const pick = sites.slice(0, cap);
  let best = null;
  await mapLimit(pick, 4, async (site) => {
    const r = await searchSiteEps(site, title, timeout || 8000);
    if (r && r.eps.length > Number(have || 1) && (!best || r.eps.length > best.eps.length)) best = r;
  });
  return best;
}

/* 1.7.190d 入库前兜底：列表接口只给 3 集、标称却 ≥10 集的条目（「更新到 20 集、点开只有 3 集」），
   先换站抓一次再落库。补分集是「入库后慢慢补」，这里补的是「一进库就是残缺」的那批。
   每轮最多 15 条，避免把采集轮次拖长。 */
async function swapThinEps(items, limit, timeout) {
  const thin = (items || []).filter(function (c) {
    const have = Array.isArray(c.eps) ? c.eps.length : 1;
    const dec = declaredEps(c);
    return dec >= 10 && have <= 3 && have < dec;
  }).slice(0, Math.max(1, Number(limit) || 15));
  let got = 0;
  await mapLimit(thin, 3, async (c) => {
    try {
      const have = Array.isArray(c.eps) ? c.eps.length : 1;
      const alt = await bestEpsAcrossSites(c.title, have, timeout || 8000, 6);
      if (alt && alt.eps.length > have) {
        c.eps = alt.eps;
        if (alt.urls && alt.urls.length) c.urls = alt.urls.slice(0, 3);
        c.altSrc = alt.site;
        c.note = String(c.note || '') + ' · 分集来自 ' + alt.site;
        got++;
      }
    } catch (e) { /* 换站失败就按原样入库，交给入库后的补分集慢慢补 */ }
  });
  return { checked: thin.length, got: got };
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

/* 1.7.165：采集进度落盘。以前全量采集只在结束时写一次日志，跑到一半既看不到
   跑没跑、也不知道卡在哪一阶段（今天 25 分钟无输出就是这个问题）。
   现在每完成一个站、每探活 200 条、每个阶段结束都追加一行，可直接 tail 看进度。 */
const PROGRESS_FILE = path.join(__dirname, 'data', 'collect-progress.log');

/* 1.7.173 采集体验：任务实时状态 + 可取消 + 错误中文归类。
   以前只有 collect-progress.log 纯文本，后台/客户端看不到进度也停不下来。 */
const LIVE = {
  running: false, startedAt: 0, finishedAt: 0, stage: '', sitesTotal: 0, sitesDone: 0,
  hits: 0, usable: 0, probeTotal: 0, probeDone: 0, alive: 0, added: 0, errors: [], cancelReq: false, last: null, message: ''
};
function zhErr(msg) {
  const s = String(msg || '');
  if (!s) return '';
  if (/超时|timeout|ETIMEDOUT|aborted/i.test(s)) return '请求超时';
  if (/429|503|限流|too many/i.test(s)) return '站点限流，稍后重试';
  if (/403|401|Forbidden|Unauthorized/i.test(s)) return '站点拒绝访问（可能需要换源）';
  if (/5\d\d/.test(s)) return '站点服务异常（HTTP 5xx）';
  if (/4\d\d/.test(s)) return '站点接口异常（HTTP ' + (s.match(/4\d\d/) || ['4xx'])[0] + '）';
  if (/证书|CERT|SSL|TLS/i.test(s)) return '证书校验失败';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|network/i.test(s)) return '网络不可达';
  if (/JSON|结构异常|解析/i.test(s)) return '站点接口结构变化';
  return s.slice(0, 60);
}
function liveSnap() {
  return {
    running: LIVE.running, startedAt: LIVE.startedAt, finishedAt: LIVE.finishedAt, stage: LIVE.stage,
    sitesTotal: LIVE.sitesTotal, sitesDone: LIVE.sitesDone, hits: LIVE.hits, usable: LIVE.usable,
    probeTotal: LIVE.probeTotal, probeDone: LIVE.probeDone, alive: LIVE.alive, added: LIVE.added,
    errors: LIVE.errors.slice(-20), cancelRequested: LIVE.cancelReq, elapsedMs: LIVE.startedAt ? (Date.now() - LIVE.startedAt) : 0,
    last: LIVE.last, message: LIVE.message
  };
}
function progress(msg, patch) {
  const line = new Date().toISOString().slice(11, 19) + ' ' + msg;
  try { fs.appendFileSync(PROGRESS_FILE, line + '\n'); } catch (e) { /* 写在只读盘上也不影响采集 */ }
  try { process.stdout.write(line + '\n'); } catch (e) {}
  if (LIVE.running) {
    LIVE.message = String(msg || '').slice(0, 120);
    if (patch) {
      if (patch.stage) LIVE.stage = patch.stage;
      if (patch.sitesTotal != null) LIVE.sitesTotal = patch.sitesTotal;
      if (patch.sitesDone != null) LIVE.sitesDone = patch.sitesDone;
      if (patch.hits != null) LIVE.hits = patch.hits;
      if (patch.usable != null) LIVE.usable = patch.usable;
      if (patch.probeTotal != null) LIVE.probeTotal = patch.probeTotal;
      if (patch.probeDone != null) LIVE.probeDone = patch.probeDone;
      if (patch.alive != null) LIVE.alive = patch.alive;
      if (patch.added != null) LIVE.added = patch.added;
      if (patch.error) {
        const e = { at: Date.now(), site: patch.site || '', raw: String(patch.error).slice(0, 80), zh: zhErr(patch.error) };
        LIVE.errors.push(e); if (LIVE.errors.length > 50) LIVE.errors.shift();
      }
    }
  }
}
function status() { return liveSnap(); }
function cancel() {
  if (!LIVE.running) return { ok: true, running: false, note: '当前没有采集任务' };
  LIVE.cancelReq = true;
  progress('收到取消请求，当前站点结束后停止…');
  return { ok: true, running: true, cancelRequested: true };
}

async function run(opt) {
  if (LIVE.running) return { ok: false, error: '已有采集任务在运行，请稍后再试', running: true, status: liveSnap() };
  const o = Object.assign({}, DEFAULTS, opt || {});
  Object.assign(LIVE, { running: true, startedAt: Date.now(), finishedAt: 0, stage: '准备', sitesTotal: 0, sitesDone: 0,
    hits: 0, usable: 0, probeTotal: 0, probeDone: 0, alive: 0, added: 0, errors: [], cancelReq: false, message: '准备采集' });
  try {
    return await _runInner(o, LIVE);
  } finally {
    LIVE.running = false; LIVE.finishedAt = Date.now();
    if (LIVE.cancelReq) LIVE.stage = '已取消';
  }
}

/* 1.7.190：指纹去重。只按片名去重会误杀同名不同剧（《三体》动画/剧版、《射雕》各版本），
   按「片名 + 年份 + 首位主演」合成指纹，能区分同名不同作品，又不至于像全字段比对那样漏片。 */
function fpOf(title, subtitle, cast) {
  const t = vod.titleKey(title);
  if (!t) return '';
  const y = (String(subtitle || '').match(/(19|20)\d{2}/) || [''])[0];
  const a = String(cast || '').split(/[\/,，、\s]+/).filter(Boolean)[0] || '';
  return t + '|' + y + '|' + a;
}

async function _runInner(o, live) {
  const src = loadSources(o.sourcesFile);
  if (!src.sites.length) return { ok: false, error: '没有可用的采集站清单', sourcesFile: null, sites: 0, perSite: [], picked: 0 };
  /* 健康度排序 + 下线过滤：连续 3 轮 0 产出的站不再白等超时，好站先跑 */
  const circuitMod = require('./vod-circuit');
  const ranked = siteScore.rank(siteScore.filterActive(src.sites));
  const cf = circuitMod.filterSites(ranked);
  const active = cf.keep;
  const circuitSkipped = cf.skip;
  live.stage = '拉取站点列表'; live.sitesTotal = active.length; progress('开始采集：站点 ' + active.length + ' 个' + (circuitSkipped.length ? ('（熔断跳过 ' + circuitSkipped.length + '）') : ''), { stage: '拉取站点列表', sitesTotal: active.length });
  const skipped = src.sites.filter(function (s) { return ranked.indexOf(s) < 0; }).map(function (s) { return s.name || s.api; }).concat(circuitSkipped);

  const report = { ok: true, at: new Date().toISOString(), sourcesFile: src.file, sites: active.length, listed: src.sites.length,
    offSkipped: skipped, perSite: [], picked: 0, probed: 0, alive: 0, imported: null };
  if (!active.length) {
    report.ok = false;
    report.error = '全部采集站都已下线（连续 ' + siteScore.OFF_STREAK + ' 轮 0 产出）；用 --sites-status 查看，--enable <站名> 恢复，或等 ' + Math.round(siteScore.OFF_COOLDOWN_MS / 60000) + ' 分钟冷却后自动复检';
    return report;
  }
  const siteByApi = new Map(active.map((s) => [s.api, s]));
  const cands = [];
  const seen = new Set();
  const existingTitles = new Set((vod.readAll() || []).map((x) => vod.titleKey(x.title)).filter(Boolean));
  const existingFps = new Set((vod.readAll() || []).map((x) => fpOf(x.title, x.subtitle, x.cast)).filter(Boolean));
  const seenFps = new Set();
  const bucket = {};
  /* 1.7.190i：被分类拦截的条目计数（按分类名聚合，进采集报告） */
  const catBlocked = {}; let catBlockedN = 0;
  /* 1.7.194：按站统计「这轮扫过多少条 / 其中多少条是脏内容」。
     玉兔资源那次是人工发现的，太晚。现在每轮采集顺手统计，命中率超 5%（样本>=20）
     收尾时自动下线该站并写告警 —— 下一个「玉兔」不用人盯。 */
  const dirtyBySite = {};
  /* 1.7.164：一切配额都可以设为 0 = 不设上限。
     总量/每类/每站都不封顶，唯一的边界是「翻页深度」（pages）和「每类深度」（nativePerClass）——
     那两个是时间成本，不是条数上限。片库能长多大，取决于站点真有多少片。 */
  const quota = Number(o.perCategory) > 0 ? Number(o.perCategory) : Infinity;
  const perSourceCap = Number(o.perSource) > 0 ? Number(o.perSource) : Infinity;
  const pickLimit = Number(o.limit) > 0 ? Number(o.limit) : Infinity;
  const pageCap = Number(o.pages) > 0 ? Number(o.pages) : 60;

  /* 1.7.141：入库判据统一走 take()，按品类配额收，而不是「前 N 条收满就停」。
     2026-12-17：默认跳过片库里已有同名剧，把探活名额留给真正的新片（多站同剧不再重复占额度；
     想刷新老片地址时传 refreshExisting:true）。 */
  function take(v, rec, forceCat, noQuota) {
    /* 1.7.190i：成人分类直接丢弃。分类名是站方自己标的，比按片名猜准；
       拦截点放在所有入口（原生分类扫库 / 大类翻页 / 缺口补采）共用的这里，一处挡住全部。 */
    const _cat = String(v.type_name || v.vod_class || v.vod_type_name || '');
    const _name = String(v.vod_name || '').trim();
    /* 1.7.194：按站累计体检样本（每条都算） */
    const _sn = String((rec && rec.name) || '');
    if (_sn) {
      if (!dirtyBySite[_sn]) dirtyBySite[_sn] = { hit: 0, total: 0 };
      dirtyBySite[_sn].total++;
    }
    /* 1.7.194：分类名 + 标题 + 来源站三重判定。
       实测玉兔资源把色情条目标成「电影」返回，分类名不含成人字样，原闸门被绕过。 */
    if (isBlockedCat(_cat) || adult.blockTitle(_name) || adult.blockSite(rec.name)) {
      const k = isBlockedCat(_cat)
        ? (_cat.slice(0, 12) || '(无分类)')
        : (adult.blockSite(rec.name) ? ('站:' + String(rec.name || '').slice(0, 10)) : ('标题:' + _name.slice(0, 10)));
      catBlocked[k] = (catBlocked[k] || 0) + 1; catBlockedN++;
      if (_sn && dirtyBySite[_sn]) dirtyBySite[_sn].hit++;
      return false;
    }
    const pe = parseEpisodes(v);
    const urls = pe.urls;
    if (!urls.length) return false;
    const title = String(v.vod_name || '').trim();
    if (!title || seen.has(title)) return false;
    /* 1.7.165 增量模式：站点给出更新时间就按它筛；没给时间的照常收（不能因为站点缺字段漏片） */
    if (o.since) {
      const raw = String(v.vod_time || v.vod_pubdate || '').trim().replace(' ', 'T');
      const t = Date.parse(raw);
      const floor = Date.parse(o.since);
      if (isFinite(t) && isFinite(floor) && t < floor) return false;
    }
    const tk = vod.titleKey(title);
    if (!o.refreshExisting && tk && existingTitles.has(tk)) return false;
    /* 1.7.190：同名不同剧按指纹放行，同剧不同站按指纹挡掉 */
    if (!o.refreshExisting) {
      const fp = fpOf(title, [v.vod_year, v.vod_area, v.vod_remarks].filter(Boolean).join(' · '), v.vod_actor);
      if (fp) {
        if (existingFps.has(fp) || seenFps.has(fp)) return false;
        seenFps.add(fp);
      }
    }
    const category = forceCat || catOf(v);
    if (!noQuota && (bucket[category] || 0) >= quota) return false;
    seen.add(title);
    if (!noQuota) bucket[category] = (bucket[category] || 0) + 1;
    rec.usable++;
    /* 1.7.164：站点原生二级分类（动作片 / 国产剧 / 日韩动漫 / 港台综艺…）随片落库。
       这是「种类少」的真正来源：站点 20~60 个分类以前被压成 6 个大类。 */
    const nativeName = String(v.type_name || v.vod_class || v.vod_type_name || '').trim().slice(0, 12);
    cands.push({
      title,
      category,
      subtitle: [v.vod_year, v.vod_area, v.vod_remarks].filter(Boolean).join(' · ').slice(0, 40),
      urls,
      /* 1.7.141：封面/评分随片源落库，客户端不用再靠刮削兜底 */
      cover: picOf(v),
      rating: scoreOf(v),
      tags: nativeName ? [nativeName] : undefined,
      cast: String(v.vod_actor || '').trim().slice(0, 60) || undefined,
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
    const rec = { name: site.name || site.api, api: site.api, pages: 0, got: 0, usable: 0, alive: 0, dead: 0, error: '' };
    recOf.set(site.api, rec);
    report.perSite.push(rec);
  }
  const t0 = Date.now();
  /* 1.7.158f：原来「页 → 站」两层全串行，30 页 × 24 站 = 720 次请求排队跑，
     一轮 20 分钟以上，一键扩容卡死在这里。改成站间并发、站内分页串行，
     并且某站取够 perSource 立刻停，不再白跑剩下的页。 */
  await mapLimit(active, Math.max(1, Math.min(16, o.listConcurrency || 8)), async (site) => {
    const rec = recOf.get(site.api);
    for (let p = 1; p <= pageCap; p++) {
      if (live.cancelReq) break;
      if (rec.usable >= perSourceCap) break;
      try {
        const page = await fetchPage(site.api, p, null, site);
        rec.pages++;
        for (const v of page.list) {
          const pe = parseEpisodes(v);
          if (!pe.urls.length) continue;
          if (String(v.vod_name || '').trim()) rec.got++;
          if (rec.usable >= perSourceCap) break;
          take(v, rec);
        }
        if (page.pagecount && p >= page.pagecount) break;
      } catch (e) {
        rec.error = String((e && e.message) || e).slice(0, 60);
        break;
      }
    }
    live.sitesDone++; live.hits += rec.got; live.usable += rec.usable;
    if (rec.error) { live.errors.push({ at: Date.now(), site: rec.name || rec.api, raw: String(rec.error).slice(0, 80), zh: zhErr(rec.error) }); if (live.errors.length > 50) live.errors.shift(); }
    progress('站点完成 ' + (site.name || site.api) + ' 页=' + rec.pages + ' 命中=' + rec.got + ' 可用=' + rec.usable + (rec.error ? (' 错误=' + rec.error) : ''), { stage: '列表采集', sitesDone: live.sitesDone, hits: live.hits, usable: live.usable });
  });
  report.perSite.forEach((rec) => { rec.ms = Date.now() - t0; });

  /* 1.7.141：缺口类别定向补采 —— 站点分类表里按类名回推 type_id，
     直接请求该分类，把短剧/纪录片这类「翻页永远翻不到」的类目补起来 */
  /* 1.7.164：不设上限时每个类都不缺，缺口补采没有意义，跳过省 900 多次请求 */
  if (o.balanced && isFinite(quota)) {
    const gaps = (vod.CATS || ['电影', '动画', '短剧', '剧集', '纪录片', '综艺']).filter((c) => (bucket[c] || 0) < quota);
    report.byCategoryBefore = Object.assign({}, bucket);
    report.fills = [];
    /* 1.7.158f：缺口补采原来是「类 → 站 → 分类id → 页」四层全串行，
       最坏 6 类 × 24 站 × 3 个 id × 2 页 = 864 次请求排队，列表段改并发后
       它成了新的瓶颈（一键扩容还是会卡十几分钟）。这里改成类内站点并发。 */
    for (const cat of gaps) {
      if ((bucket[cat] || 0) >= quota) continue;
      await mapLimit(active, Math.max(1, Math.min(8, o.listConcurrency || 6)), async (site) => {
        if ((bucket[cat] || 0) >= quota) return;
        const ids = await classIds(site.api, cat, site);
        if (!ids.length) return;
        const rec = report.perSite.find((x) => x.api === site.api) || { name: site.name, usable: 0 };
        let added = 0;
        for (const cid of ids.slice(0, 3)) {
          const pure = String(cid.name).trim() === cat;
          for (let p = 1; p <= 2 && (bucket[cat] || 0) < quota; p++) {
            let page;
            try { page = await fetchPage(site.api, p, cid.id, site); } catch (e) { break; }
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
      });
    }
  }
  report.byCategory = Object.assign({}, bucket);

  /* 1.7.164：原生分类扫库。26 个站各自声明 20~60 个二级分类（动作片/伦理片/日韩动漫/港台综艺…），
     只按 6 大类翻页时，长尾分类永远翻不到，这就是用户说的「种类少」。
     这里按站点分类表逐类请求，每类深度 nativePerClass，总量 nativeMax=0 时不封顶；
     take() 用 noQuota 放行，不再被 6 大类配额挡回去。 */
  if (o.nativeCats !== false) {
    const perClass = Number(o.nativePerClass) > 0 ? Number(o.nativePerClass) : Infinity;
    /* 1.7.190b：单轮候选封顶。库本身不设上限，但一轮不能把几万条候选全揽进来——
       候选越多探活越跑不完，一轮永远收不了尾，面板就一直是「每回都失败、入库 0」。
       每轮只搬一批，剩下的靠断点（vod-native-cursor.json）下一轮接着搬。 */
    const nativeMax = Number(o.nativeMax) > 0 ? Number(o.nativeMax)
      : (Number(o.nativeRoundMax) > 0 ? Number(o.nativeRoundMax) : 1500);
    const stat = { sites: 0, classes: 0, added: 0, byClass: {}, truncated: false, continued: 0 };
    /* 断点续采：每个「站点+原生分类」记录下一页页码，每轮最多推进 60 页/1200 条；
       下一轮从上次停下的页继续往后翻，直到该分类 pagecount 翻完。
       这样反复自动采集就能把站点库存全部搬进片库，而不是每轮都从第 1 页重扫。 */
    const CUR_FILE = path.join(__dirname, 'data', 'vod-native-cursor.json');
    let cursor = {};
    try { cursor = JSON.parse(fs.readFileSync(CUR_FILE, 'utf8')) || {}; } catch (e) { cursor = {}; }
    const saveCursor = () => { try { fs.writeFileSync(CUR_FILE, JSON.stringify(cursor)); } catch (e) {} };
    const PAGES_PER_RUN = 60;
    /* 1.7.190：单轮时间预算。原来一轮要跑「站点×分类×最多60页」上万次请求，
       面板一直显示「列表采集」，用户看到的就是「采集卡死/追更不动」。
       这里给本轮一个预算（默认 8 分钟），到点就保存断点退出，下一轮从断点继续。 */
    const budgetMs = Number(o.nativeBudgetMs) > 0 ? Number(o.nativeBudgetMs) : 8 * 60 * 1000;
    const deadline = Date.now() + budgetMs;
    stat.budgetHit = false;
    live.stage = '原生分类扫库';
    progress('原生分类扫库开始：站点 ' + active.length + ' 个，本轮预算 ' + Math.round(budgetMs / 60000) + ' 分钟', { stage: '原生分类扫库' });
    await mapLimit(active, Math.max(1, Math.min(8, o.listConcurrency || 6)), async (site) => {
      if (stat.added >= nativeMax) return;
      const list = await classListOf(site.api, site);
      if (!list.length) return;
      stat.sites++;
      const rec = report.perSite.find((x) => x.api === site.api) || { name: site.name, usable: 0 };
      for (const c of list) {
        /* 1.7.190i：成人分类连请求都不发（省一次翻页，也避免把整类候选搬进内存） */
        if (isBlockedCat(c.name)) continue;
        if (stat.added >= nativeMax) { stat.truncated = true; break; }
        if (LIVE.cancelReq || Date.now() > deadline) { stat.budgetHit = true; break; }
        const ck = site.api + '|' + c.id;
        if (cursor[ck] && cursor[ck].done) continue;
        const classLimit = perClass;
        const startPage = Math.max(1, Number(cursor[ck] && cursor[ck].p) || 1);
        if (startPage > 1) stat.continued++;
        const endPage = startPage + PAGES_PER_RUN - 1;
        let n = 0, nextPage = startPage, finished = false;
        for (let p = startPage; p <= endPage && n < classLimit; p++) {
          if (LIVE.cancelReq || Date.now() > deadline) { stat.budgetHit = true; break; }
          let page;
          try { page = await fetchPage(site.api, p, c.id, site); } catch (e) { nextPage = p; break; }
          for (const v of page.list) {
            if (n >= classLimit || stat.added >= nativeMax) break;
            if (take(v, rec, '', true)) { n++; stat.added++; }
          }
          nextPage = p + 1;
          if (page.pagecount && p >= page.pagecount) { finished = true; break; }
          if (n >= classLimit || stat.added >= nativeMax) break;
        }
        cursor[ck] = finished ? { done: true, p: nextPage, at: Date.now() } : { p: nextPage, at: Date.now() };
        saveCursor();
        if (n) {
          stat.classes++;
          stat.byClass[c.name] = (stat.byClass[c.name] || 0) + n;
          progress('分类入库 ' + (site.name || site.api) + ' · ' + c.name + ' +' + n + '（累计 ' + stat.added + '）', { stage: '原生分类扫库' });
        }
        if (stat.budgetHit) break;
      }
    });
    report.native = stat;
  }

  // 分类配额，避免全是电影（take() 已按 perCategory 收口，这里只做总量截断；不设上限时两处都不截）
  const catCap = isFinite(pickLimit) ? Math.max(quota, Math.round(pickLimit / 2)) : Infinity;
  const catCount = {};
  const pool = [];
  for (const c of cands) {
    catCount[c.category] = catCount[c.category] || 0;
    if (catCount[c.category] >= catCap) continue;
    catCount[c.category]++;
    pool.push(c);
    if (isFinite(pickLimit) && pool.length >= pickLimit * 2) break;
  }

  /* 1.7.190b：探活排队。本轮探不完的候选写进 vod-probe-pending.json，下一轮优先探，
     不丢片、不空转；每轮只探一批，保证这一轮能收尾、能真入库。 */
  const PEND_FILE = path.join(__dirname, 'data', 'vod-probe-pending.json');
  try {
    const pend = JSON.parse(fs.readFileSync(PEND_FILE, 'utf8'));
    if (Array.isArray(pend) && pend.length) {
      const seen = new Set(pool.map((x) => x.id));
      const head = [];
      pend.forEach((c) => { if (c && c.id && !seen.has(c.id)) { seen.add(c.id); head.push(c); } });
      if (head.length) { report.pendingIn = head.length; pool.unshift.apply(pool, head); }
    }
  } catch (e) { /* 队列不存在或损坏都不影响本轮 */ }
  const probeMax = Number(o.probeMax) > 0 ? Number(o.probeMax) : 1500;
  if (pool.length > probeMax) {
    const rest = pool.slice(probeMax);
    report.pendingOut = rest.length;
    pool.length = probeMax;
    try { fs.writeFileSync(PEND_FILE, JSON.stringify(rest)); } catch (e) { report.pendingOut = 0; }
  } else {
    try { fs.unlinkSync(PEND_FILE); } catch (e) {}
  }

  /* 1.7.190c：熔断半开。冷却到点的站不再一次性放全量，只放 HALF_CAP 条试水：
     2 条通过就恢复，3 条失败就翻倍冷却。避免「一次抖动关一小时」和「死站每轮白等」两种极端。 */
  const halfSites = cf.half || [];
  if (halfSites.length && pool.length) {
    const cnt = {};
    let trimmed = 0;
    for (let i = 0; i < pool.length; i++) {
      const nm = String(pool[i].from || '-');
      if (halfSites.indexOf(nm) < 0) continue;
      cnt[nm] = (cnt[nm] || 0) + 1;
      if (cnt[nm] > require('./vod-circuit').HALF_CAP) { pool.splice(i, 1); i--; trimmed++; }
    }
    if (trimmed) { report.halfTrimmed = trimmed; progress('熔断半开：' + halfSites.join('、') + ' 仅试探 ' + require('./vod-circuit').HALF_CAP + ' 条/站（本轮限流 ' + trimmed + ' 条）', { stage: '探活' }); }
  }

  let final = pool;
  live.stage = '探活'; live.probeTotal = pool.length; live.probeDone = 0; live.alive = 0;
  progress('列表阶段结束：候选 ' + pool.length + ' 条，开始探活（并发 ' + o.concurrency + '）', { stage: '探活', probeTotal: pool.length, probeDone: 0, alive: 0 });
  if (o.probe) {
    /* 1.7.190：总量并发之外，再加一层「每站并发上限」。原来 20 路一起打，热门站
       （同一 api 几十条候选）会被瞬间打满，反而整站超时、被误判死链。默认每站 4 路。 */
    const perSite = Math.max(1, Math.min(10, Number(process.env.KH_PROBE_PER_SITE) || Number(o.probePerSite) || 4));
    const gate = new Map();
    function siteSlot(name) {
      const k = String(name || '-');
      let g = gate.get(k);
      if (!g) { g = { n: 0, q: [] }; gate.set(k, g); }
      return g;
    }
    async function withSite(name, fn) {
      const g = siteSlot(name);
      if (g.n >= perSite) await new Promise((res) => g.q.push(res));
      g.n++;
      try { return await fn(); } finally {
        g.n--;
        const next = g.q.shift();
        if (next) next();
      }
    }
    let _pn = 0, _aliveN = 0;
    /* 1.7.190 轮内熔断：同一站连续失败 8 条且 0 通过 → 开闸 60 分钟，剩余候选直接跳过。
       避免「一个站被封，几百条候选一条条撞 6 秒超时」把整轮拖死。 */
    const siteStat = new Map();
    const results = await mapLimit(pool, o.concurrency, async (c) => {
      if (live.cancelReq) return { c, pr: { ok: false, why: '已取消' } };
      const sname = String(c.from || '-');
      if (circuitMod.isOpen(sname)) return { c, pr: { ok: false, why: '站点熔断，本轮跳过' } };
      const r = { c, pr: await withSite(c.from, () => probeItem(c, o.probeTimeout)) };
      if (halfSites.indexOf(sname) >= 0) {
        const h = circuitMod.noteProbe(sname, !!(r.pr && r.pr.ok));
        if (h && h.state === 'closed') { progress('熔断半开恢复：' + sname); report.halfRecovered = (report.halfRecovered || 0) + 1; }
        if (h && h.state === 'open') { progress('熔断半开复检失败：' + sname + ' 冷却翻倍'); report.halfFailed = (report.halfFailed || 0) + 1; }
      }
      const st = siteStat.get(sname) || { alive: 0, dead: 0 };
      if (r.pr.ok) st.alive++; else st.dead++;
      siteStat.set(sname, st);
      if (st.dead >= 8 && st.alive === 0 && !circuitMod.isOpen(sname)) {
        circuitMod.open(sname, '本轮探活连续失败 ' + st.dead + ' 条', st);
        report.circuit = report.circuit || []; report.circuit.push({ site: sname, dead: st.dead });
        progress('站点熔断 ' + sname + '：连续失败 ' + st.dead + ' 条，冷却 ' + Math.round(circuitMod.OPEN_MS / 60000) + ' 分钟');
      }
      _pn++;
      if (r.pr.ok) _aliveN++;
      live.probeDone = _pn; live.alive = _aliveN;
      if (_pn % 100 === 0) progress('探活进度 ' + _pn + '/' + pool.length + ' 通过=' + _aliveN, { stage: '探活', probeDone: _pn, probeTotal: pool.length, alive: _aliveN });
      return r;
    });
    report.probed = results.length;
    report.alive = results.filter((x) => x.pr.ok).length;
    live.alive = report.alive;
    results.forEach((r) => {
      const s = report.perSite.find((x) => x.name === r.c.from);
      if (r.pr.ok) {
        if (s) s.alive = (s.alive || 0) + 1;
        return;
      }
      if (s) s.dead = (s.dead || 0) + 1;
      /* 死因归类：加密 / 时长 / 首分片 / HTTP / 其它 —— 只看「死链 N」分不清该放宽哪一条 */
      const why = String(r.pr.why || '未知');
      const key = /加密/.test(why) ? '加密流' : /时长/.test(why) ? '时长过短'
        : /首分片/.test(why) ? '首分片失败' : /HTTP/.test(why) ? '清单 HTTP 异常'
        : /全部 \d+ 路/.test(why) ? '多路全废' : /m3u8/.test(why) ? '不是合法 m3u8' : '其它';
      report.reasons = report.reasons || {};
      report.reasons[key] = (report.reasons[key] || 0) + 1;
    });
    /* 1.7.158b：把体检结论一起落库 —— 有了 fragMs/heavy，排序与首页推荐才有依据挑源，
       否则库里只有「能进/不能进」两种状态，死源和慢源在列表上看起来一模一样。 */
    final = results.filter((x) => x.pr.ok).map((x) => {
      const c = x.c;
      try {
        if (Number.isFinite(x.pr.fragMs)) c.fragMs = x.pr.fragMs;
        if (x.pr.heavy) c.heavy = true;
        if (x.pr.hostDiff) c.hostDiff = true;
        if (Number.isFinite(x.pr.listKB)) c.listKB = x.pr.listKB;
        if (Number.isFinite(x.pr.segs)) c.segs = x.pr.segs;
        c.probedAt = Date.now();
      } catch (e) { /* 字段回写失败不影响入库 */ }
      return c;
    });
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
  for (let round = 0; picked.length < pickLimit; round++) {
    let added = false;
    for (const cat of Object.keys(byCatFrom)) {
      const groups = byCatFrom[cat];
      for (const g of groups) {
        if (round < g.length && picked.length < pickLimit) { picked.push(g[round]); added = true; }
      }
    }
    if (!added) break;
  }
  report.picked = picked.length;
  /* 1.7.190i：本轮被成人分类拦下的条数（面板可见，便于确认拦截生效） */
  report.catBlocked = { n: catBlockedN, byCat: catBlocked };
  /* 1.7.194：脏站自动下线。某站本轮扫过的条目里脏内容超 5%（样本>=20），
     说明它已经不可信（玉兔资源就是靠这个能提前一天发现），自动停用 + 记报告。 */
  try {
    const st = require('./vod-site-stats');
    const autoOff = [];
    Object.keys(dirtyBySite).forEach(function (n) {
      const d = dirtyBySite[n];
      if (!d || !d.total) return;
      try { st.recordDirty(n, d.hit, d.total); } catch (e0) {}
      const rate = d.hit / d.total;
      if (d.total >= 20 && rate > 0.05) {
        try { siteScore.setStatus(n, 'off'); } catch (e0) {}
        autoOff.push({ site: n, hit: d.hit, total: d.total, rate: Math.round(rate * 1000) / 10 });
        try { require('./vod-journal').record('site-auto-off', { site: n, hit: d.hit, total: d.total, why: '脏内容比例超 5%' }); } catch (e0) {}
        console.warn('[采集] 自动下线站点 ' + n + '：脏内容 ' + d.hit + '/' + d.total);
      }
    });
    report.autoOff = autoOff;
  } catch (e) { /* 台账失败不影响入库 */ }
  report.pickedTitles = picked.map((c) => c.category + '｜' + c.title);

  /* 1.7.133：分集补齐 —— 列表接口只给前几集时，回捞详情把整季分集补齐 */
  if (!o.dry && picked.length && o.epsFill !== false) {
    /* 1.7.194：入库前补分集的上限从 80 提到 200 —— 一轮入库 800+ 条，原来只补 80 条，
       剩下的带「1 集」进库，客户点开就是只有一集，全靠追更每小时补 30 条慢慢追。 */
    try { report.epsFill = await fillEpisodes(picked, o.probeTimeout, 200, siteByApi); }
    catch (e) { report.epsFill = { error: String((e && e.message) || e) }; }
  }

  if (!o.dry && picked.length) {
    /* 1.7.190d：入库前先给「只有 1~3 集却标称十几集」的条目换站补一次分集 */
    if (o.epsSwap !== false) {
      try { report.epsSwap = await swapThinEps(picked, 30, o.probeTimeout); }
      catch (e) { report.epsSwap = { error: String((e && e.message) || e) }; }
      if (report.epsSwap && report.epsSwap.got) progress('入库前换站补分集：' + report.epsSwap.got + '/' + report.epsSwap.checked + ' 条');
    }
    live.stage = '入库'; progress('开始入库 ' + picked.length + ' 条', { stage: '入库' });
    report.imported = vod.addMany(picked);
    const snap = vod.snapshot();
    report.snapshot = { v: snap.v, count: snap.count };
  }
  /* 1.7.176b：usable 明确为「最终实际入库条数」；探活通过数单独放 alive，
     修掉页面把 2934 条候选当作可用/入库数展示的错位。 */
  live.added = report.imported && report.imported.added != null ? Number(report.imported.added) || 0 : picked.length;
  live.usable = live.added;
  /* 本轮结果落健康度记录：连续 3 轮接口异常/0 返回/探活全死 → 自动下线，下一轮不再占用时间。
     - --dry 只验证不写任何状态（避免演练把好站记成失败）；
     - 接口正常但本轮没有「新片」可收（库里已有/配额满）不算失败，只看接口是否返回了数据、探活是否全死。 */
  if (!o.dry) {
    try {
      report.perSite.forEach((rec) => {
        const got = Number(rec.got || 0);
        const dead = Number(rec.dead || 0);
        const alive = Number(rec.alive || 0);
        let healthy = !rec.error && got > 0;
        /* 1.7.158d：判站死刑要有足够样本。原来 dead>0 && alive===0 就判不健康，
           某些好站一轮只冒出 1~2 条新片，那 1 条恰好探活失败（源站反爬/抖动），
           整站就被记成失败轮，连败 3 轮直接 off —— 结果百度、淘片这类分集最全的站
           被踢出采集队列，片库里只剩虎牙/好看那种 80% 无分集的站。 */
        if (healthy && o.probe && dead >= 3 && alive === 0) healthy = false;
        rec.healthy = healthy;
        if (!healthy && !rec.error) {
          rec.error = (got <= 0) ? '本轮站点 0 条返回' : ('本轮探活全部失败（死链 ' + dead + ' 条，已达样本门槛）');
        }
      });
      const d = siteScore.record(report.perSite);
      report.health = {
        recorded: report.perSite.length,
        off: Object.keys(d.sites).filter(function (k) { return d.sites[k].status === 'off'; })
      };
    } catch (e) { report.healthError = String((e && e.message) || e); }
  }

  live.last = { at: report.at, ok: report.ok !== false, cancelled: !!live.cancelReq, sites: report.sites, listed: report.listed, offSkipped: (report.offSkipped || []).length, probed: report.probed || 0, alive: report.alive || 0, picked: report.picked || 0, imported: report.imported || null, errors: live.errors.slice(-10) };
  progress('采集结束：候选 ' + (report.picked || 0) + ' 入库 ' + JSON.stringify(report.imported || null) + (live.cancelReq ? '（已取消）' : ''), { stage: live.cancelReq ? '已取消' : '完成', alive: live.alive, added: live.added, usable: live.usable });
  return report;
}

const REFILL_STATE = path.join(__dirname, 'data', 'vod-refill.json');

function refillRead() {
  try { return JSON.parse(fs.readFileSync(REFILL_STATE, 'utf8')) || {}; } catch (e) { return {}; }
}
function refillWrite(s) {
  try { fs.mkdirSync(path.dirname(REFILL_STATE), { recursive: true }); fs.writeFileSync(REFILL_STATE, JSON.stringify(s, null, 2) + '\n', 'utf8'); } catch (e) {}
}

/* 1.7.198 下架补源（按片名反查 29 个采集站）
   背景：金牌这类站点拿不到直链（播放页纯 SSR），它带来的 1 万多条只能「先登记、标待补源下架」。
   这些片客户搜不到、也播不了，但片名是真有需求的。这里按片名去采集站搜同片，
   搜到真 m3u8 就换源上架。
   轮转：用 id 顺序 + lastId 游标，跑完一轮从头再来；每轮默认 20 条（每条约 6 站搜索，控制压力）。 */
async function refillDisabled(limit) {
  const cap = Math.max(1, Math.min(300, Number(limit) || 20));
  const all = vod.readAll() || [];
  const off = all.filter(function (v) {
    return v && v.enabled === false && v.noSrc === true && !v.webplay;
  });
  if (!off.length) return { ok: true, checked: 0, filled: 0, note: '没有待补源的下架条目' };
  off.sort(function (a, b) { return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0); });
  const st = refillRead();
  const lastId = String(st.lastId || '');
  let start = 0;
  if (lastId) {
    start = off.findIndex(function (v) { return String(v.id) > lastId; });
    if (start < 0) start = 0;    /* 一轮走完，从头再来 */
  }
  const slice = off.slice(start, start + cap);
  const out = { ok: true, total: off.length, checked: 0, filled: 0, failed: 0, lastId: '', ms: 0 };
  const t0 = Date.now();
  const patch = [];
  /* 1.7.199 提速：原来一条一条串着查（每条最多 6 站 × 9s 超时），40 条一轮要几十分钟，
     剩 1 万多条要跑好几天。改成默认 3 路并发、上限提到 300；
     lastId 仍取本轮扫过的最大 id，断点续跑语义与原来完全一致。
     KH_REFILL_CONC=1 可退回串行（采集站压力大时用）。 */
  const CONC = Math.max(1, Math.min(6, Number(process.env.KH_REFILL_CONC) || 3));
  out.conc = CONC;
  const results = new Array(slice.length);
  let cursor = 0;
  async function one(it) {
    const have = Array.isArray(it.eps) ? it.eps.length : 1;
    const alt = await bestEpsAcrossSites(it.title, have, 9000, 6);
    if (!(alt && Array.isArray(alt.urls) && alt.urls.length)) return null;
    const o = Object.assign({}, it, {
      urls: alt.urls.slice(0, 3),
      format: 'm3u8',
      enabled: true,
      note: ('补源自 ' + (alt.site || '采集站')).slice(0, 40)
    });
    if (alt.eps && alt.eps.length > 1) o.eps = alt.eps;
    else delete o.eps;
    /* 有真源了，摘掉「网页入口 / 播放时解析」这层壳，客户端直接播 m3u8 */
    delete o.noSrc;
    delete o.webplay;
    delete o.pageUrl;
    delete o.srcSite;
    return o;
  }
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= slice.length) return;
      try { results[i] = { rec: await one(slice[i]) }; }
      catch (e) { results[i] = { err: String((e && e.message) || e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, slice.length) }, worker));
  for (let i = 0; i < slice.length; i++) {
    const r = results[i] || {};
    out.checked++;
    if (r.rec) { patch.push(r.rec); out.filled++; }
    else if (r.err) out.failed++;
    const id = String(slice[i].id);
    if (id > String(out.lastId)) out.lastId = id;
  }
  if (patch.length) {
    try { await vod.addMany(patch); } catch (e) { out.error = String((e && e.message) || e); }
  }
  st.lastId = out.lastId;
  st.lastAt = new Date().toISOString();
  st.last = { at: st.lastAt, total: out.total, checked: out.checked, filled: out.filled, failed: out.failed, ms: Date.now() - t0 };
  refillWrite(st);
  out.ms = Date.now() - t0;
  console.log('[下架补源] 查 ' + out.checked + ' 条（共 ' + out.total + ' 条待补）· 补到源 ' + out.filled + ' 条 · 失败 ' + out.failed + ' · ' + Math.round(out.ms / 1000) + 's');
  return out;
}

function refillStatus() {
  const st = refillRead();
  let left = 0;
  try { left = (vod.readAll() || []).filter(function (v) { return v && v.enabled === false && v.noSrc === true && !v.webplay; }).length; } catch (e) {}
  return { ok: true, last: st.last || null, lastId: st.lastId || '', remaining: left };
}

module.exports = { run, status, cancel, probeOne, probeItem, loadSources, extractM3u8FromHtml, siteScore, fillEpisodes, fetchDetail, parseEpisodes, declaredEps, declaredInfo, fetchPage, classIds, catOf, picOf, scoreOf, fpOf, searchSiteEps, bestEpsAcrossSites, swapThinEps, refillDisabled, refillStatus };

if (require.main === module) {
  /* 采集站健康度查看 / 恢复：--sites-status 或 --enable <站名> */
  if (argVal('sites-status', false)) {
    const s = siteScore.snapshot();
    console.log('采集站健康度：' + s.total + ' 个记录 · 已下线 ' + s.off + ' 个 · 更新 ' + (s.updatedAt || '-'));
    s.sites.forEach(function (x) {
      console.log('  ' + (x.status === 'off' ? '⛔' : '✅') + ' ' + x.name + ' · 得分 ' + x.score +
        ' · 成功 ' + x.okRuns + '/' + x.runs + ' 轮' + (x.failStreak ? (' · 连续失败 ' + x.failStreak) : '') +
        (x.retryAt ? (' · 冷却到 ' + x.retryAt) : '') +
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
    /* 1.7.164：原生分类扫库（长尾类目）与它的深度 */
    nativeCats: argVal('no-native', false) ? false : true,
    nativePerClass: Number(argVal('native-per-class', DEFAULTS.nativePerClass)) || DEFAULTS.nativePerClass,
    nativeMax: Number(argVal('native-max', DEFAULTS.nativeMax)) || DEFAULTS.nativeMax,
    probe: argVal('no-probe', false) ? false : true,
    dry: !!argVal('dry', false),
    sourcesFile: argVal('sources', '') || '',
    /* 1.7.165：--since=2026-12-01 只收近期更新的片（增量模式） */
    since: argVal('since', '') || '',
    /* 1.7.158f：一键扩容要快，这三个参数必须能从命令行调，不然只能改代码 */
    concurrency: Number(argVal('concurrency', DEFAULTS.concurrency)) || DEFAULTS.concurrency,
    probeTimeout: Number(argVal('probe-timeout', DEFAULTS.probeTimeout)) || DEFAULTS.probeTimeout,
    listConcurrency: Number(argVal('list-concurrency', 8)) || 8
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

