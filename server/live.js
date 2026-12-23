/* 1.7.166 直播源接入（多源）
   源站：iptv.clbug.com（社区维护，19 个 IPv4 分类）+ iptv-org 的公开 m3u（cn / hk / tw / zho）。
   问题：clbug 400+ 条里约三成已死；iptv-org 是国外托管，能拉清单但未必能出流。
   做法：中枢统一「拉清单 → 清单探活 → 首分片探活 → 按分片耗时排序」，只下发真能播的；
        结果缓存 30 分钟，冷启 ~30s，之后开面板即出。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const CLBUG_REF = 'https://iptv.clbug.com/';
const CLBUG_BASE = 'https://iptv.clbug.com/';
const IPTVORG = 'https://iptv-org.github.io/iptv/';
const PROBE_CONC = 24;

/* clbug 分类 → 前端直播面板既有分组 */
const CLBUG_CATS = [
  ['央视频道', '央视频道'], ['卫视频道', '卫视频道'], ['地方频道', '网络直播'],
  ['电影频道', '影视剧场'], ['综艺频道', '影视剧场'], ['春晚频道', '影视剧场'],
  ['儿童频道', '少儿动画'], ['纪录频道', '纪录科教'], ['戏曲频道', '影视剧场'],
  ['体育频道', '体育竞技'], ['解说频道', '体育竞技'], ['音乐频道', '音乐娱乐'],
  ['游戏频道', '网络直播'], ['数字频道', '网络直播'], ['直播中国', '网络直播'],
  ['其他频道', '网络直播']
];
/* iptv-org 的 group-title 是英文的，映射到中文分组 */
const EN_GROUP = {
  news: '新闻资讯', movies: '影视剧场', series: '影视剧场', entertainment: '影视剧场',
  kids: '少儿动画', animation: '少儿动画', documentary: '纪录科教', education: '纪录科教',
  science: '纪录科教', culture: '纪录科教', music: '音乐娱乐', sports: '体育竞技',
  business: '财经生活', lifestyle: '财经生活', travel: '财经生活', weather: '财经生活',
  shop: '财经生活', religious: '网络直播', general: '网络直播', family: '网络直播',
  classic: '影视剧场', legislative: '新闻资讯', outdoor: '纪录科教', auto: '网络直播', undefined: '网络直播'
};
/* 1.7.176c：从 tv.cctv.com 直播页实际取到的央视官方 HLS 线路（2026-12-21 实测清单/分片均 200）。
   第三方源池里 CCTV-1/5/8 等长期没有通过吞吐门槛的源，这里直接内置官方源作为保底，
   仍统一走 probe 校验，官方源失效会自动被剔除/回退。 */
/* 1.7.176e：tv.cctv.com 官方 HLS 实测是 H.264 4:2:2（avc1.640228），Chromium/Electron MSE 不支持；
   17 路换成实测 4:2:0、无头 Edge 出 1080p 画面的同源线路；CCTV-16 暂无可用 4:2:0 线路，保留官方源占位。 */
const CCTV_OFFICIAL = [
  ['CCTV-1 综合', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-1-HQ/G_CCTV-1-HQ.m3u8'],
  ['CCTV-2 财经', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-2-HQ/G_CCTV-2-HQ.m3u8'],
  ['CCTV-3 综艺', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-3-HQ/G_CCTV-3-HQ.m3u8'],
  ['CCTV-4 中文国际', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-4-HQ/G_CCTV-4-HQ.m3u8'],
  ['CCTV-5 体育', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-5-HQ/G_CCTV-5-HQ.m3u8'],
  ['CCTV-5+ 体育赛事', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-5PLUS/G_CCTV-5PLUS.m3u8'],
  ['CCTV-6 电影', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-6-HQ/G_CCTV-6-HQ.m3u8'],
  ['CCTV-7 国防军事', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-7-HQ/G_CCTV-7-HQ.m3u8'],
  ['CCTV-8 电视剧', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-8-HQ/G_CCTV-8-HQ.m3u8'],
  ['CCTV-9 纪录', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-9-HQ//G_CCTV-9-HQ.m3u8'],
  ['CCTV-10 科教', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-10-HQ/G_CCTV-10-HQ.m3u8'],
  ['CCTV-11 戏曲', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-11-HQ/G_CCTV-11-HQ.m3u8'],
  ['CCTV-12 社会与法', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-12-HQ/G_CCTV-12-HQ.m3u8'],
  ['CCTV-13 新闻', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-13-HQ/G_CCTV-13-HQ.m3u8'],
  ['CCTV-14 少儿', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-14-HQ/G_CCTV-14-HQ.m3u8'],
  ['CCTV-15 音乐', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-15-HQ/G_CCTV-15-HQ.m3u8'],
  ['CCTV-17 农业农村', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-17-HQ/G_CCTV-17-HQ.m3u8']
];
/* 1.7.199 实测剔除：CCTV-16 奥林匹克只有 DRM 加密线路（hls_cdrm/enc1/av1），
   Chromium/Electron 与开鸿 ArkWeb 都解不开；原来那条「占位」源点开必转圈，
   已从内置表移除，改由运行时 refill 从第三方池自动补位（有可用源才出现）。
   原址留档：https://hlslive1-txy-w4.live.cntv.cn/live/hls_cdrm/enc1/av1/cctv16/main.m3u8?b=200-2100 */
/* 1.7.176c：全网聚合清单（IPTV-source、mytv、Guovin 等）逐条分片吞吐实测后筛出的卫视稳定源。
   只在探活通过时进入频道列表；写进内置表保证每次冷启动都在，不依赖第三方清单当天是否更新。 */
const SATELLITE_OFFICIAL = [
  ['湖南卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HUNAN-HQ/G_HUNAN-HQ.m3u8'],
  ['东方卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_DONGFANG-HQ/G_DONGFANG-HQ.m3u8'],
  ['江西卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_JIANGXI-HQ/G_JIANGXI-HQ.m3u8'],
  ['河北卫视', 'https://event.pull.hebtv.com/live/live101.m3u8'],
  ['广西卫视', 'https://hlscdn.liangtv.cn/live/0c4ef3a44b934cacb8b47121dfada66c/d7e04258157b480dae53883cc6f8123b.m3u8'],
  ['海南卫视', 'https://livelyws1.chinamcache.com/lyws/newlive_zb03.m3u8?auth_key=1767148001-0-0-0650c6542c331540df214a79a09a2356'],
  ['西藏卫视', 'https://live.vtibet.cn/live/ZYWS20261016.stream.m3u8'],
  ['浙江卫视', 'https://ali-m-l.cztv.com/channels/lantian/channel001/1080p.m3u8'],
  ['黑龙江卫视', 'https://idclive.hljtv.com:4430/live/hljws_own.m3u8'],
  ['吉林卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_JILIN-HQ/G_JILIN-HQ.m3u8'],
  ['内蒙古卫视', 'http://play1-qk.nmtv.cn/live/1769652018126032.m3u8'],
  ['甘肃卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_GANSU-HQ/G_GANSU-HQ.m3u8'],
  ['北京卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_BEIJING-HQ/G_BEIJING-HQ.m3u8'],
  ['天津卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_TIANJIN-HQ/G_TIANJIN-HQ.m3u8'],
  ['重庆卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CHONGQING-HQ/G_CHONGQING-HQ.m3u8'],
  ['江苏卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_JIANGSU-HQ/G_JIANGSU-HQ.m3u8'],
  ['安徽卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_ANHUI-HQ/G_ANHUI-HQ.m3u8'],
  ['东南卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_DONGNAN-HQ/G_DONGNAN-HQ.m3u8'],
  ['河南卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HENAN-HQ/G_HENAN-HQ.m3u8'],
  ['湖北卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HUBEI-HQ/G_HUBEI-HQ.m3u8'],
  ['广东卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_GUANGDONG-HQ/G_GUANGDONG-HQ.m3u8'],
  ['深圳卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_SHENZHEN-HQ/G_SHENZHEN-HQ.m3u8'],
  ['四川卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_SICHUAN-HQ/G_SICHUAN-HQ.m3u8'],
  ['云南卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_YUNNAN-HQ/G_YUNNAN-HQ.m3u8'],
  ['贵州卫视', 'https://qnhi-hls.gzstv.com/livegztv-hi/CH01_hd.m3u8'],
  ['辽宁卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_LIAONING-HQ/G_LIAONING-HQ.m3u8'],
  ['陕西卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_SHANXI-HQ/G_SHANXI-HQ.m3u8'],
  /* 1.7.199 实测：山西卫视原 tsfle 源（119.39.9.8:9901）已死，山西官网与常见聚合 13 条候选全不通，
     与陕西共用 G_SHANXI-HQ 又会放错台（抓帧确认该流台标是「陕西卫视」）。
     故从内置表移除，改由运行时 refill 自动补位；补位前该台不出现，不给客户「点了转圈」的假条目。 */
  ['宁夏卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_NINGXIA/G_NINGXIA.m3u8'],
  ['青海卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_QINGHAI/G_QINGHAI.m3u8'],
  ['新疆卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_XINJIANG/G_XINJIANG.m3u8'],
  ['厦门卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_XIAMEN/G_XIAMEN.m3u8'],
  ['兵团卫视', 'http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_BINGTUAN/G_BINGTUAN.m3u8'],
  ['三沙卫视', 'https://livessws.hnntv.cn/live/ssws_260111hnntv.m3u8'],
  ['延边卫视', 'https://stream2.jlntv.cn/jlyb/sd/live.m3u8']
];
/* 1.7.176d：山东广播电视台官方直播（齐鲁网 v.iqilu.com）走的是带时效签名的鉴权地址，
   这里实时换取流地址；缓存里存一份，失效时 /api/live/refill 会按台名重新换取。 */
const IQILU_CHANNELS = [
  ['山东卫视', '24581', '卫视频道'], ['山东齐鲁', '24584', '网络直播'], ['山东新闻', '24602', '新闻资讯'],
  ['山东体育休闲', '24587', '体育竞技'], ['山东生活', '24596', '财经生活'], ['山东综艺', '24593', '影视剧场'],
  ['山东农科', '24599', '纪录科教'], ['山东文旅', '24590', '影视剧场'], ['山东少儿', '24605', '少儿动画']
];
async function resolveIqilu(mark) {
  try {
    const ph = { 'user-agent': UA, origin: 'https://v.iqilu.com', referer: 'https://v.iqilu.com/live/' };
    const pj = await (await fetch('https://feiying.litenews.cn/api/v1/auth/pulse', { headers: ph })).json();
    const aly = pj && pj.data && pj.data.a, mxpx = pj && pj.data && pj.data.b;
    if (!aly || !mxpx) return null;
    const tt = Date.now();
    const sig = crypto.createHash('md5').update(String(mark) + tt + mxpx).digest('hex');
    const iv = Buffer.from('0000000000000000', 'utf8');
    const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(aly, 'utf8'), iv);
    const body = c.update(JSON.stringify({ channelMark: String(mark) }), 'utf8', 'base64') + c.final('base64');
    const r = await fetch('https://feiying.litenews.cn/api/v1/auth/exchange?t=' + tt + '&s=' + sig, {
      method: 'POST', headers: { 'content-type': 'text/plain', ...ph }, body
    });
    if (!r.ok) return null;
    const txt = await r.text();
    const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(aly, 'utf8'), iv);
    const out = d.update(txt, 'base64', 'utf8') + d.final('utf8');
    const j = JSON.parse(out);
    return j && j.code === 1 && /^https?:\/\//.test(j.data || '') ? j.data : null;
  } catch (e) { return null; }
}
const PLAYLISTS = [
  { id: 'iptvorg-cn', url: IPTVORG + 'countries/cn.m3u', group: 'auto', deep: true },
  { id: 'iptvorg-hk', url: IPTVORG + 'countries/hk.m3u', group: '中国港澳台地区', deep: true },
  { id: 'iptvorg-tw', url: IPTVORG + 'countries/tw.m3u', group: '中国港澳台地区', deep: true },
  { id: 'iptvorg-zho', url: IPTVORG + 'languages/zho.m3u', group: 'auto', deep: true },
  /* 分类清单量较大（新闻 1k+、电影 700+），只做清单级探活，不逐分片拉，避免几千次外连 */
  { id: 'iptvorg-movies', url: IPTVORG + 'categories/movies.m3u', group: '影视剧场', deep: false },
  { id: 'iptvorg-news', url: IPTVORG + 'categories/news.m3u', group: '新闻资讯', deep: false },
  { id: 'iptvorg-doc', url: IPTVORG + 'categories/documentary.m3u', group: '纪录科教', deep: false }
];
/* 全球总清单 1.1 万条 / 2.6MB，不适合全量探活和塞进首页；只做内存索引，按搜索词返回 */
const GLOBAL_URL = IPTVORG + 'index.m3u';
const GLOBAL_TTL = 6 * 60 * 60 * 1000;
let globalCache = { at: 0, items: [], building: null };
const DEAD_NAMES = /支持作者|请作者|打赏|广告位|公告|测试频道|加群|^\s*$/i;

const TTL = 30 * 60 * 1000;
/* 1.7.176c：改存 *.cache —— package.json 里 !server/data/*.json 会把 .json 排除出安装包，
   之前白名单写法在 electron-builder 不生效，新机每次都要重探 4 分钟。 */
const CACHE_FILE = path.join(__dirname, 'data', 'live-all-cache.cache');
const CACHE_SEED_JSON = path.join(__dirname, 'data', 'live-all-cache.json');
let CACHE = { at: 0, payload: null, building: null };
/* 中枢重启/升级后先用上次探活结果兜底，后台再刷新：旧逻辑重启后 /api/live/all 要等近 4 分钟，
   客户端这段时间只能拿到旧缓存甚至空白直播页。 */
try {
  const seedFile = fs.existsSync(CACHE_FILE) ? CACHE_FILE : CACHE_SEED_JSON;
  if (fs.existsSync(seedFile)) {
    const saved = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
    if (saved && saved.channels && saved.channels.length) CACHE = { at: Date.parse(saved.generatedAt) || 0, payload: saved, building: null };
  }
} catch (e) {}

function mapGroup(raw) {
  var g = String(raw || '').split(';')[0].trim();
  if (!g) return '网络直播';
  if (EN_GROUP[g.toLowerCase()]) return EN_GROUP[g.toLowerCase()];
  /* 已经是中文分组（clbug / 部分 zho 源）就直接用 */
  if (/[\u4e00-\u9fa5]/.test(g)) return g.slice(0, 10);
  return '网络直播';
}

function cleanLiveUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  /* 兼容 iptv 清单里 "url$LR•IPV4•83『线路41』" 的线路后缀标记，$ 后不是 URL */
  const h = u.indexOf('#http');
  if (h >= 0) u = (h === 0) ? u.slice(1) : (u.slice(0, h).indexOf('.m3u8') >= 0 ? u.slice(0, h) : u.slice(h + 1));
  const dollar = u.indexOf('$');
  if (dollar > 0) u = u.slice(0, dollar);
  if (u.startsWith('//')) u = 'https:' + u;
  if (!/^https?:\/\//i.test(u)) return '';
  try { const x = new URL(u); if (!x.hostname) return ''; } catch (e) { return ''; }
  /* Chromium/MSE 直播只走 HLS；裸 TS/FLV/RTP 地址本机放不了，先不进入清单 */
  return /\.m3u8(\?|$)/i.test(u) || /\.mp4(\?|$)/i.test(u) ? u : '';
}
function badLiveName(name) {
  return !name || name.length > 40 || /Mozilla|AppleWebKit|Gecko|Chrome\/\d|like Gecko/i.test(name);
}
function parseM3U(text, opt) {
  opt = opt || {};
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attr = (k) => { const m = line.match(new RegExp(k + '="([^"]*)"')); return m ? m[1] : ''; };
      let name = (line.split(',').slice(1).join(',') || '').trim();
      name = name.replace(/\s*\((?:[^()]*?(?:p|HD|SD|UHD|4K))\)\s*$/i, '').trim();  /* 去掉结尾的 (1080p) */
      cur = {
        name: name.slice(0, 28),
        logo: attr('tvg-logo'),
        tvg: attr('tvg-id') || attr('tvg-name'),
        group: opt.group && opt.group !== 'auto' ? opt.group : mapGroup(attr('group-title'))
      };
    } else if (line.startsWith('#')) {
      /* #EXTVLCOPT / #KODIPROP 等选项行不能当成新频道，等待后面的 URL */
    } else if (cur) {
      const clean = cleanLiveUrl(line);
      if (clean && !badLiveName(cur.name)) out.push({ ...cur, url: clean });
      cur = null;
    }
  }
  return out;
}

async function fetchText(url, extraHeaders) {
  const headers = Object.assign({ 'user-agent': UA }, extraHeaders || {});
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('http ' + r.status);
  return r.text();
}

async function fetchClbugCat(cat) {
  try {
    const url = CLBUG_BASE + 'download.php?type=ipv4&category=' + encodeURIComponent(cat) + '&format=m3u';
    return parseM3U(await fetchText(url, { referer: CLBUG_REF }));
  } catch (e) { return []; }
}

async function probe(url, deep, tmo) {
  if (deep === undefined) deep = true;
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(tmo || 4500) });
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    /* 直播源不接受整段 mp4 文件（实测有源站在直播分类里塞 67MB 宣传片），只认 HLS */
    if (/video\/mp4/.test(ct)) { try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {} return { ok: false, ms: 9999 }; }
    const ok = r.status >= 200 && r.status < 400 && /mpegurl|m3u8|octet-stream/.test(ct);
    if (!ok) { try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {} return { ok: false, ms: 9999 }; }
    /* 1.7.176b：所有源（含多仓/iptv-org）都做首分片吞吐验证，不再因为是「大清单」就只测清单 200。
       实测「清单 200 + 首片 60KB/s」的源铺满直播页，用户点开任何台都转圈。 */
    if (/mpegurl|m3u8/.test(ct)) {
      let txt = '';
      try { txt = await r.text(); } catch (e) { txt = ''; }
      let baseUrl = url;
      /* 嵌套 master playlist：取第一个子清单再找分片，最多下钻一层 */
      if (/#EXT-X-STREAM-INF/.test(txt)) {
        const child = String(txt).split(/\r?\n/).map((s) => s.trim()).find((s) => s && s.charAt(0) !== '#');
        if (!child) return { ok: false, ms: 9999 };
        baseUrl = new URL(child, url).toString();
        try {
          const rc = await fetch(baseUrl, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(4500) });
          txt = rc.ok ? await rc.text() : '';
        } catch (e) { txt = ''; }
      }
      const segs = String(txt).split(/\r?\n/).map((s) => s.trim())
        .filter((s) => s && s.charAt(0) !== '#' && !/\.m3u8(\?|$)/i.test(s));
      if (segs.length) {
        const seg = new URL(segs[segs.length - 1], baseUrl).toString();
        const t1 = Date.now();
        try {
          const rs = await fetch(seg, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(5000) });
          if (!(rs.status >= 200 && rs.status < 400)) return { ok: false, ms: 9999 };
          try {
            /* 1.7.176b：原来只读第一个 chunk 就判活，实测「清单 200、单片 60KB/s、4.2 秒的片要下 88 秒」的源也会入选，
               结果所有频道点开都转圈。改为在 3.5 秒内至少拿到 500KB，并按达到该字节数的时间排序。 */
            if (rs.body && rs.body.getReader) {
              const rd = rs.body.getReader();
              let got = 0, eof = false;
              const deadline = Date.now() + 3500;
              while (got < 500 * 1024 && Date.now() < deadline) {
                const r1 = await Promise.race([rd.read(), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), Math.max(100, deadline - Date.now())))]);
                if (r1.done) { eof = true; break; }
                got += (r1.value && r1.value.length) || 0;
              }
              try { rd.cancel(); } catch (e) {}
              /* 1.7.176c：480p 官方分片整片只有 300~450KB，3.5 秒内完整下完也算过；
                 原逻辑硬卡 500KB 会把央视 6/8/11/12/13 这类正常源误杀。 */
              if (!(got >= 500 * 1024 || (eof && got >= 64 * 1024))) return { ok: false, ms: 9999 };
              return { ok: true, ms: Date.now() - t1 };
            }
            if (rs.body && rs.body.cancel) rs.body.cancel();
          } catch (e) { return { ok: false, ms: 9999 }; }
          return { ok: true, ms: Date.now() - t1 };
        } catch (e) { return { ok: false, ms: 9999 }; }
      }
      return { ok: false, ms: 9999 };
    } else {
      try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {}
    }
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) { return { ok: false, ms: 9999 }; }
}

async function build() {
  const t0 = Date.now();
  const raw = [];
  for (const [nm, u] of CCTV_OFFICIAL) {
    raw.push({ name: nm, group: '央视频道', logo: '', tvg: nm.split(' ')[0], url: u, src: 'cctv-official', deep: true });
  }
  for (const [nm, u] of SATELLITE_OFFICIAL) {
    raw.push({ name: nm, group: '卫视频道', logo: '', tvg: nm, url: u, src: 'sat-official', deep: true });
  }
  for (const [nm, mark, grp] of IQILU_CHANNELS) {
    const u = await resolveIqilu(mark);
    if (u) raw.push({ name: nm, group: grp, logo: '', tvg: nm, url: u, src: 'iqilu-official', deep: true });
  }

  for (let i = 0; i < CLBUG_CATS.length; i += 5) {
    const chunk = CLBUG_CATS.slice(i, i + 5);
    const rs = await Promise.all(chunk.map((c) => fetchClbugCat(c[0])));
    rs.forEach((list, k) => list.forEach((x) => raw.push({ ...x, group: chunk[k][1], src: 'clbug' })));
  }
  const clbugRaw = raw.length;

  const lists = await Promise.all(PLAYLISTS.map((p) => fetchText(p.url).then((t) => parseM3U(t, p)).catch(() => [])));
  lists.forEach((list, k) => list.forEach((x) => raw.push({ ...x, src: PLAYLISTS[k].id, deep: PLAYLISTS[k].deep })));
  const orgRaw = raw.length - clbugRaw;

  /* TVBox/影视仓多仓同步落盘的直播表（server/tvbox-sync.js）。
     这些源未经分片深度验证，只走清单级探活，避免客户导入大仓后几千次分片请求。 */
  let tvboxRaw = 0;
  /* 1.7.199 多仓订阅的分组名是各家自拟的（cluntop_test / Kimentanm / 卫视频道v4 / 虎牙一起看 …），
     直接透传会让客户在直播面板里看到一串英文和测试名。这里统一归到既有中文分组，不改订阅数据本身。 */
  const TVBOX_GROUP_FIX = {
    cluntop_test: '网络直播', Kimentanm: '网络直播', 卫视频道v4: '卫视频道',
    虎牙一起看: '网络直播', YY轮播: '网络直播', 'BIPTV(IPV6,可回看)': '网络直播'
  };
  try {
    const extraFile = path.join(__dirname, 'data', 'live-extra.json');
    const extra = JSON.parse(fs.readFileSync(extraFile, 'utf8'));
    if (Array.isArray(extra.channels)) {
      for (const c of extra.channels) {
        if (c && c.name && c.url) {
          const g0 = String(c.group || '');
          const g1 = TVBOX_GROUP_FIX[g0] || (/^[\x00-\x7F]+$/.test(g0) ? '网络直播' : (g0 || '多仓直播'));
          raw.push({ name: c.name, group: g1, logo: c.logo || '', tvg: '', url: c.url, src: 'tvbox', deep: false });
          tvboxRaw++;
        }
      }
    }
  } catch (e) {}

  /* 1.7.176d：第三方清单存在把浙江县市台错标成「延边卫视」等串台情况，
     按 URL 特征强制纠正台名，避免「点频道名播的是别的台」。 */
  const URL_NAME_FIX = [
    [/SXxinchang2/i, '新昌休闲影视'], [/SXxinchang1/i, '新昌新闻综合'],
    [/SXyuyao1/i, '余姚新闻综合'], [/SXyuyao3/i, '余姚姚江文化'],
    [/SXshangyu1/i, '上虞新闻综合'], [/SXshangyu2/i, '上虞经济文化'], [/SXshangyu3/i, '上虞新商都'],
    [/SXxiaoshan1/i, '萧山新闻综合'], [/SXxiaoshan2/i, '萧山生活'], [/SXshengzhou1/i, '嵊州综合']
  ];
  for (const c of raw) {
    if (!c.url) continue;
    for (const [re, nm] of URL_NAME_FIX) if (re.test(c.url)) { c.name = nm; break; }
  }

  /* 同 URL 去重（不同清单会重复收录同一路流） */
  const byUrl = new Map();
  for (const c of raw) {
    if (!c.url || !c.name || DEAD_NAMES.test(c.name)) continue;
    if (!byUrl.has(c.url)) byUrl.set(c.url, c);
  }
  const uniq = [...byUrl.values()];

  const verdict = new Map();
  let idx = 0;
  async function worker() {
    while (idx < uniq.length) {
      const c = uniq[idx++];
      verdict.set(c.url, await probe(c.url, c.deep !== false, c.src === 'sat-official' ? 9500 : 4500));
    }
  }
  await Promise.all(Array.from({ length: 64 }, worker));

  const alive = uniq.filter((c) => verdict.get(c.url).ok);
  const fast = alive.filter((c) => verdict.get(c.url).ms < 3500);
  const useList = fast.length >= alive.length * 0.5 ? fast : alive;

  const byName = new Map();
  for (const c of useList) {
    const key = c.name.replace(/\s+/g, '').toLowerCase();
    if (!byName.has(key)) byName.set(key, { name: c.name, group: c.group, logo: c.logo || '', tvg: c.tvg || '', urls: [], ms: [], srcs: [] });
    const t = byName.get(key);
    if (t.urls.length < 3 && t.urls.indexOf(c.url) < 0) { t.urls.push(c.url); t.ms.push(verdict.get(c.url).ms); t.srcs.push(c.src); }
  }
  const channels = [...byName.values()].map((c) => {
    const pairs = c.urls.map((u, i) => ({ u, ms: c.ms[i], src: c.srcs[i] })).sort((a, b) => ((b.src === 'sat-official') - (a.src === 'sat-official')) || (a.ms - b.ms));
    return { name: c.name, group: c.group, logo: c.logo, tvg: c.tvg, urls: pairs.map((p) => p.u), ms: pairs.map((p) => p.ms), srcs: pairs.map((p) => p.src) };
  });

  return {
    ok: true,
    sources: ['iptv.clbug.com', 'iptv-org/cn', 'iptv-org/hk', 'iptv-org/tw', 'iptv-org/zho', 'tvbox-subs'],
    fetched: raw.length,
    clbugRaw, orgRaw, tvboxRaw,
    alive: alive.length,
    total: channels.length,
    elapsedMs: Date.now() - t0,
    generatedAt: new Date().toISOString(),
    channels
  };
}

/* 全球总清单：1.1 万条不探活、不全量下发，只在用户搜索时做内存过滤 */
async function globalIndex() {
  if (globalCache.items.length && Date.now() - globalCache.at < GLOBAL_TTL) return globalCache.items;
  if (!globalCache.building) {
    globalCache.building = fetchText(GLOBAL_URL)
      .then((t) => {
        const items = parseM3U(t, { group: 'auto' });
        globalCache = { at: Date.now(), items, building: null };
        return items;
      })
      .catch((e) => { globalCache.building = null; throw e; });
  }
  return globalCache.building;
}
async function searchGlobal(q, limit) {
  const kw = String(q || '').trim().toLowerCase();
  if (kw.length < 2) return { ok: true, total: 0, rows: [] };
  const items = await globalIndex();
  const tokens = kw.split(/\s+/).filter(Boolean);
  const rows = [];
  for (const c of items) {
    const hay = (c.name + ' ' + c.group + ' ' + (c.tvg || '')).toLowerCase();
    let hit = true;
    for (const tk of tokens) { if (hay.indexOf(tk) < 0) { hit = false; break; } }
    if (!hit) continue;
    rows.push({ name: c.name, group: c.group, logo: c.logo, url: c.url });
    if (rows.length >= limit) break;
  }
  return { ok: true, total: rows.length, indexed: items.length, rows };
}

function normName(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_·:：|/\\（）()【】\[\]，,。.]/g, '');
}
/* CCTV-1 不能因为包含关系命中 CCTV-13 / CCTV-15：数字频道号必须完全相等 */
function sameNameKey(a, b) {
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  if (/^(?:cctv|央视)?\d+$/.test(a) && /^(?:cctv|央视)?\d+$/.test(b)) return false;
  if (/\d/.test(a) !== /\d/.test(b)) return false;
  return a.indexOf(b) >= 0 || b.indexOf(a) >= 0;
}

/* 1.7.176c：客户端整台失效 → 按台名从多仓/源池现找候选，严格走 probe（3.5 秒 500KB 吞吐）
   验证通过的才插到缓存最前面并落盘。只补这一台，不再整表重扫 4 分钟。 */
async function refillChannel(name, opts) {
  const o = opts || {};
  const key = normName(name);
  if (!key) return { ok: false, error: '缺少频道名' };
  /* 1.7.178：客户机首次启动缓存还没建好、或缓存里没收录山东台时，也不能卡死带时效签名的频道；\n     只要能匹配 IQILU_CHANNELS，就直接解析最新地址返回给播放器，不等整表缓存。 */
  const noCache = !CACHE.payload || !Array.isArray(CACHE.payload.channels);
  const ch = noCache ? null : (CACHE.payload.channels.find(function (c) { return normName(c.name) === key; })
    || CACHE.payload.channels.find(function (c) { return sameNameKey(key, normName(c.name)); }));
  if (!ch) {
    const iqOnly = IQILU_CHANNELS.find(function (x) { return sameNameKey(key, normName(x[0])); });
    if (iqOnly) {
      const freshUrl = await resolveIqilu(iqOnly[1]);
      if (freshUrl) return { ok: true, name: name, tried: 1, added: [freshUrl], urls: [freshUrl], degraded: true };
    }
    return { ok: false, error: noCache ? '直播缓存尚未建立' : '缓存里没有这个频道', name: name };
  }
  const have = Array.isArray(ch.urls) ? ch.urls.slice() : [];
  /* 1.7.181：山东台签名地址几分钟就失效，旧 token 再探也只会 403，且会把整次补给拖到超时。
     命中山东台直接用官方换取的新地址替换全部旧 iqilu 链接并立即返回，不再走 probe 队列。 */
  const iqHit = IQILU_CHANNELS.find(function (x) { return sameNameKey(key, normName(x[0])); });
  if (iqHit) {
    const fresh = await resolveIqilu(iqHit[1]);
    if (!fresh) return { ok: false, name: ch.name, tried: 1, added: [], error: '官方直播地址换取失败，请稍后重试' };
    const keep = have.filter(function (u) { return u && u !== fresh && !/streamlive\d*\.iqilu\.com/i.test(u); });
    ch.urls = [fresh].concat(keep).slice(0, 5);
    ch.srcs = ['官方直播'].concat(Array.isArray(ch.srcs) ? ch.srcs.filter(function (x) { return x !== '官方直播'; }) : []).slice(0, 5);
    CACHE.payload.generatedAt = new Date().toISOString();
    CACHE.at = Date.now();
    try { fs.writeFileSync(CACHE_FILE, JSON.stringify(CACHE.payload)); } catch (e) {}
    return { ok: true, name: ch.name, tried: 1, added: [fresh], urls: ch.urls, fresh: true };
  }
  const pool = [];
  SATELLITE_OFFICIAL.concat(CCTV_OFFICIAL).forEach(function (p) { pool.push({ name: p[0], url: p[1] }); });
  try {
    const extra = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'live-extra.json'), 'utf8'));
    (extra.channels || []).forEach(function (c) { if (c && c.url) pool.push({ name: c.name || '', url: c.url }); });
  } catch (e) {}
  try {
    const sp = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'source-pool.json'), 'utf8'));
    (sp.items || []).forEach(function (c) { if (c && c.url) pool.push({ name: c.name || '', url: c.url }); });
  } catch (e) {}
  const seen = {};
  have.forEach(function (u) { seen[u] = 1; });
  const cands = pool.filter(function (p) {
    const k = normName(p.name);
    if (!k || seen[p.url]) return false;
    seen[p.url] = 1;
    return sameNameKey(key, k);
  }).slice(0, Math.max(1, Math.min(12, Number(o.candidates) || 8)));
  const found = [];
  for (const cand of cands) {
    if (found.length >= 2) break;
    const r = await probe(cand.url, true);
    if (r && r.ok) found.push({ url: cand.url, ms: r.ms || 0 });
  }
  if (!found.length) return { ok: false, name: ch.name, tried: cands.length, added: [] };
  found.sort(function (a, b) { return a.ms - b.ms; });
  const add = found.map(function (x) { return x.url; });
  ch.urls = add.concat(have.filter(function (u) { return add.indexOf(u) < 0; })).slice(0, 5);
  ch.ms = found.map(function (x) { return x.ms; }).concat(Array.isArray(ch.ms) ? ch.ms : []).slice(0, 5);
  ch.srcs = add.map(function () { return '实时补给'; }).concat(Array.isArray(ch.srcs) ? ch.srcs : []).slice(0, 5);
  CACHE.payload.generatedAt = new Date().toISOString();
  CACHE.at = Date.now();
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(CACHE.payload)); } catch (e) {}
  return { ok: true, name: ch.name, tried: cands.length, added: add, urls: ch.urls };
}

async function handle(req, res, u, send) {
  if (u.pathname === '/api/live/global' && req.method === 'GET') {
    try {
      const limit = Math.min(60, Math.max(5, Number(u.searchParams.get('limit')) || 40));
      send(res, 200, await searchGlobal(u.searchParams.get('q'), limit));
    } catch (e) {
      send(res, 200, { ok: false, error: String((e && e.message) || e), rows: [] });
    }
    return true;
  }
  /* 老路径 /api/live/clbug 继续保留，内容已升级为多源合并 */
  if (u.pathname !== '/api/live/clbug' && u.pathname !== '/api/live/all') return false;
  const fresh = CACHE.payload && Date.now() - CACHE.at < TTL;
  if (fresh && u.searchParams.get('refresh') !== '1') {
    send(res, 200, CACHE.payload);
    return true;
  }
  const hasStale = !!(CACHE.payload && CACHE.payload.channels && CACHE.payload.channels.length);
  const kick = () => {
    if (!CACHE.building) {
      CACHE.building = build()
        .then((p) => {
          CACHE = { at: Date.now(), payload: p, building: null };
          /* 落盘：下次重启先秒回旧结果，后台再刷新 */
          try { fs.writeFileSync(CACHE_FILE, JSON.stringify(p)); } catch (e) {}
          return p;
        })
        .catch((e) => { CACHE.building = null; throw e; });
    }
    return CACHE.building;
  };
  /* 有旧结果时立即返回并后台刷新：重启后不再让客户端干等 ~4 分钟 */
  if (hasStale && u.searchParams.get('refresh') !== '1') {
    kick().catch(() => {});
    send(res, 200, CACHE.payload);
    return true;
  }
  try {
    send(res, 200, await kick());
  } catch (e) {
    if (CACHE.payload) send(res, 200, CACHE.payload);
    else send(res, 503, { ok: false, error: String((e && e.message) || e) });
  }
  return true;
}

/* 1.7.190d：定时刷新入口。以前全量构建只在客户端来请求时才触发，
   没人开直播页就一直用几天前的缓存（实测出现过 8 小时前的旧表）。
   这里给中枢维护任务一个明确的刷新函数：构建 → 覆盖缓存 → 落盘。 */
async function refresh(opts) {
  const o = opts || {};
  if (CACHE.building) {
    const p = await CACHE.building.catch(function () { return null; });
    if (p) return { ok: true, reused: true, channels: (p.channels || []).length, alive: p.alive, total: p.total, generatedAt: p.generatedAt };
  }
  const t0 = Date.now();
  const p = await build();
  CACHE = { at: Date.now(), payload: p, building: null };
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(p)); } catch (e) {}
  return {
    ok: true, channels: (p.channels || []).length, alive: p.alive, total: p.total,
    fetched: p.fetched, elapsedMs: Date.now() - t0, generatedAt: p.generatedAt, refill: !!o.refill
  };
}

module.exports = { handle, parseM3U, refillChannel, probe, build, refresh, CCTV_OFFICIAL, resolveIqilu, IQILU_CHANNELS };
