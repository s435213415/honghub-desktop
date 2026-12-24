#!/usr/bin/env node
/* 把桌面端合并探活后的直播频道池导出成随包文件，供开鸿端（无中枢）使用。
   数据源：server/data/live-all-cache.json（多源合并 + 探活结果，带 urls/ms/srcs）
           server/data/live-extra.json（扩展池，混着 *_test 分组和播放列表广告行）
   产物：app/kh-live-seed.json —— 结构对齐 khClbugMerge(list) 的入参（{name,group,logo,urls}）
   为什么要做：开鸿端只有硬编码 95 个频道，桌面端能到 400+，差别就在这份池子。

   清洗三类脏数据（1.7.204 实测出来的）：
   1) m3u 注释行被当频道名：公众号【xx】、qq群【xxx】、szyyds.cn、更新于、26年6月26日
   2) User-Agent 串漏进频道名：like Gecko) Chrome/147.0.0.0
   3) 点播回放混进直播：世界杯 … 全场回放（xx解说）、带 02:35 时长的节目名
   另：清洗 (600p) / [Not 24/7] 这类画质与备注后缀，不是丢弃频道。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, 'server', 'data', 'live-all-cache.json');
const EXTRA = path.join(ROOT, 'server', 'data', 'live-extra.json');
const OUT = path.join(ROOT, 'app', 'kh-live-seed.json');

function keyOf(name) {
  return String(name || '').replace(/\s+/g, '').replace(/[·・\-—_]/g, '').toLowerCase();
}
/* 名字清洗：去掉画质后缀与 m3u 备注，这些不是频道名的一部分 */
function cleanName(n) {
  return String(n || '')
    .replace(/\[\s*(Not\s*24\/?7|Geo-?blocked|Multi-?subs?(itles)?|720p|1080p|576p|480p|4K)\s*\]/gi, '')
    .replace(/\((?:480|576|600|720|1080|2160)p\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
/* 播放列表广告行 / UA 串 / 纯网址：这些不是频道 */
const JUNK_RE = /公众号|qq\s*群|QQ\s*群|微信群|加群|交流群|永不失联|更新于|更新时间|请关注|扫码|备用站|Mozilla|Chrome\/|Safari\/|AppleWebKit|like Gecko|Windows NT/;
function isJunk(name) {
  const s = String(name || '').trim();
  if (s.length < 2) return true;
  if (JUNK_RE.test(s)) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/\.(com|cn|net|cc|top|xyz|org|vip|me)\b/i.test(s)) return true;
  if (/^[\d\s\-_.·|,#]+$/.test(s)) return true;
  /* 纯英文名频道：CCTV/CGTN 系列留（央视英文台是有效频道），其余多为与中文名重复的镜像，
     或国外台（阿拉伯语电影台、地方英文台），对中文散户客户没价值，丢掉省体积也省得直播页乱七八糟。 */
  if (!/[\u4e00-\u9fa5]/.test(s) && !/cctv|cgtn/i.test(s)) return true;
  return false;
}
/* 点播回放不是直播频道 */
const REPLAY_RE = /回放|录像|重播|集锦|纯享|花絮|预告|精彩片段|赛事回顾|录播|超清回看|完整版/i;
function isReplay(name) {
  const s = String(name || '').trim();
  if (REPLAY_RE.test(s)) return true;
  if (s.length > 20) return true;          /* 直播频道名一般很短，超长多是节目名 */
  if (/\d{2}:\d{2}/.test(s)) return true;  /* 名字里带时长，基本是回放 */
  return false;
}
function cleanUrls(arr) {
  const out = [];
  for (const u0 of (Array.isArray(arr) ? arr : [])) {
    const u = String(u0 || '').trim();
    if (!/^https?:\/\//i.test(u)) continue;
    if (out.indexOf(u) >= 0) continue;
    out.push(u);
    if (out.length >= 4) break;
  }
  return out;
}
/* 分组白名单：与前端 khClbugMerge 的 groupsOk 对齐 */
const GROUPS_OK = new Set(['央视频道', '卫视频道', '中国港澳台地区', '体育竞技', '新闻资讯', '影视剧场', '少儿动画', '纪录科教', '音乐娱乐', '财经生活', '网络直播', '地方频道', '城市频道']);
function normGroup(g) {
  const s = String(g || '').trim();
  if (GROUPS_OK.has(s)) return s;
  if (/央视|cctv/i.test(s)) return '央视频道';
  if (/卫视/.test(s)) return '卫视频道';
  if (/港澳|台湾|香港|澳门/.test(s)) return '中国港澳台地区';
  if (/体育/.test(s)) return '体育竞技';
  if (/新闻/.test(s)) return '新闻资讯';
  if (/影视|剧场|电影/.test(s)) return '影视剧场';
  if (/少儿|动画|卡通/.test(s)) return '少儿动画';
  if (/纪录|科教|纪实/.test(s)) return '纪录科教';
  if (/音乐|娱乐/.test(s)) return '音乐娱乐';
  if (/财经|生活/.test(s)) return '财经生活';
  if (/test|测试|^\s*$/i.test(s)) return '';
  return '地方频道';
}

const list = [];
const byKey = {};
let fromCache = 0, fromExtra = 0, dropJunk = 0, dropReplay = 0, mergedSrc = 0;

function take(name0, group0, logo0, tvg0, urls0, ms0, srcs0, from) {
  const name = cleanName(name0);
  if (!name) return;
  if (isJunk(name)) { dropJunk++; return; }
  if (isReplay(name)) { dropReplay++; return; }
  const k = keyOf(name);
  if (!k) return;
  const exist = byKey[k];
  if (exist) {
    /* 同名频道要把各数据源的候选源合并，不能按名字直接丢掉后面的：
       中枢 cache 里很多台只有 1 条源（还都来自同一家 CDN），而 live-extra 里常有 10 多条
       移动/联通的源。旧逻辑去重后 CCTV-2 只剩这一条，那条一挂就「点了播不出来」。 */
    let add = 0;
    for (const u of cleanUrls(urls0)) {
      if (exist.urls.indexOf(u) < 0 && exist.urls.length < 4) { exist.urls.push(u); add++; }
    }
    if (!exist.ms.length && Array.isArray(ms0) && ms0.length) exist.ms = ms0.slice(0, 3);
    if (add) mergedSrc++;
    return;
  }
  const urls = cleanUrls(urls0);
  if (!urls.length) return;
  const g = normGroup(group0);
  if (!g) return;
  const item = {
    name: name, group: g, logo: String(logo0 || name.slice(0, 1)), tvg: String(tvg0 || ''),
    urls: urls,
    ms: Array.isArray(ms0) ? ms0.slice(0, 3) : [],
    srcs: Array.isArray(srcs0) ? srcs0.slice(0, 3) : (srcs0 ? [srcs0] : [])
  };
  byKey[k] = item;
  list.push(item);
  if (from === 'cache') fromCache++; else fromExtra++;
}

if (fs.existsSync(CACHE)) {
  const j = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
  for (const c of (Array.isArray(j.channels) ? j.channels : [])) {
    take(c.name, c.group, c.logo, c.tvg, c.urls || (c.url ? [c.url] : []), c.ms, c.srcs, 'cache');
  }
}
if (fs.existsSync(EXTRA)) {
  const j = JSON.parse(fs.readFileSync(EXTRA, 'utf8'));
  for (const c of (Array.isArray(j.channels) ? j.channels : [])) {
    take(c.name, c.group, c.logo, '', c.url ? [c.url] : c.urls, [], ['live-extra'], 'extra');
  }
}

/* 排序：有探活数据（ms）的排前面、中文名优先、多线路优先 —— 客户第一屏先看到能播的 */
const GROUP_ORDER = ['央视频道', '卫视频道', '中国港澳台地区', '新闻资讯', '影视剧场', '体育竞技', '少儿动画', '纪录科教', '音乐娱乐', '财经生活', '网络直播', '地方频道', '城市频道'];
function rank(c) {
  const gi = GROUP_ORDER.indexOf(c.group);
  return [
    (c.ms && c.ms.length) ? 0 : 1,
    /[\u4e00-\u9fa5]/.test(c.name) ? 0 : 1,
    gi < 0 ? 99 : gi,
    -c.urls.length
  ];
}
list.sort(function (a, b) {
  const ra = rank(a), rb = rank(b);
  for (let i = 0; i < ra.length; i++) { if (ra[i] !== rb[i]) return ra[i] - rb[i]; }
  return a.name < b.name ? -1 : 1;
});

const out = {
  generatedAt: new Date().toISOString(),
  count: list.length, fromCache: fromCache, fromExtra: fromExtra, mergedSrc: mergedSrc,
  dropJunk: dropJunk, dropReplay: dropReplay,
  channels: list
};
fs.writeFileSync(OUT, JSON.stringify(out), 'utf8');
const size = fs.statSync(OUT).size;
const byGroup = {};
for (const c of list) byGroup[c.group] = (byGroup[c.group] || 0) + 1;
console.log('[直播随包池] ' + list.length + ' 个频道 → ' + path.relative(ROOT, OUT) + ' · ' + (size / 1024).toFixed(1) + ' KB');
console.log('  保留：探活池 ' + fromCache + ' · 扩展池 ' + fromExtra + ' ｜ 同名合并源 ' + mergedSrc + ' ｜ 丢弃：垃圾 ' + dropJunk + ' · 回放 ' + dropReplay);
console.log('  分组：' + GROUP_ORDER.filter(function (g) { return byGroup[g]; }).map(function (g) { return g + ' ' + byGroup[g]; }).join(' · '));
