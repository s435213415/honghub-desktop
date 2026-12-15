/* 国内频道源候选池（domestic-feed）
   背景：catalog 的自动换源只在「频道已有源」之间挑一个可用的排到首位；
   一旦某频道全部源都死（国内 CCTV 长期如此），它就无从下手。
   这里负责从公开列表补充「新鲜的、实测能出 #EXTM3U 的」国内源，
   落成 data/domestic-feed.json，供 catalog 换源时取用。

   调用方：
     · server.js 启动后定时 refresh()（默认 6 小时）
     · catalog.js 频道全部不可达时 pick() 候选，探测通过后写回 manifest
*/
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const DATA_DIR = path.join(__dirname, 'data');
const FEED_FILE = path.join(DATA_DIR, 'domestic-feed.json');
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* 国内可访问的公开列表（IPv4 直链 + 移动 CDN + m3u） */
const LISTS = [
  ['lyyytv', 'http://www.lyyytv.cn/yt/zhibo/1.txt'],
  ['fj-mobile', 'https://gitee.com/longzai2651/china-mobile-my-iptv/raw/master/' + encodeURIComponent('福建PLTV移动CDN版') + '.txt'],
  ['mercury', 'https://cdn.jsdelivr.net/gh/MercuryZz/IPTVN@Files/IPTV.m3u']
];

function isDomestic(n) {
  return /CCTV|央视|卫视|CGTN|中国|北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|广西|海南|四川|贵州|云南|西藏|陕西|甘肃|青海|宁夏|新疆|内蒙|深圳|厦门|青岛|大连|苏州|南京|杭州|广州|成都|武汉|西安|济南|沈阳|哈尔滨|石家庄|太原|合肥|福州|南昌|郑州|长沙|南宁|海口|贵阳|昆明|拉萨|兰州|西宁|银川|乌鲁木齐|呼和浩特|凤凰/i.test(n);
}

/* 频道归一：CCTV-1 综合 / CCTV1 4M1080 → cctv1；湖南卫视 4M1080 → 湖南卫视 */
function keyOf(name) {
  const s = String(name || '').toUpperCase().replace(/\s+/g, '');
  let m = s.match(/CCTV[-_]?(\d+)(\+)?/);
  if (m) return 'cctv' + m[1] + (m[2] ? '+' : '');
  if (/CGTN/.test(s)) return 'cgtn';
  m = s.match(/([\u4e00-\u9fa5]{2,4})卫视/);
  if (m) return m[1] + '卫视';
  return s.replace(/[^\u4e00-\u9fa5A-Z0-9+]/g, '');
}

function fetchText(url, ms) {
  return new Promise(function (resolve) {
    const go = function (u, d) {
      if (d > 3) return resolve({ err: 'redirect' });
      let done = false;
      const fin = function (r) { if (!done) { done = true; resolve(r); } };
      const mod = String(u).indexOf('https:') === 0 ? https : http;
      try {
        const req = mod.get(u, { timeout: ms || 20000, headers: { 'User-Agent': BROWSER } }, function (res) {
          if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location) {
            res.resume(); done = true;
            let abs; try { abs = new URL(res.headers.location, u).toString(); } catch (e) { return resolve({ err: 'bad-loc' }); }
            return go(abs, d + 1);
          }
          if (res.statusCode !== 200) { res.resume(); return fin({ err: 'HTTP ' + res.statusCode }); }
          let b = ''; res.setEncoding('utf8');
          res.on('data', function (c) { b += c; if (b.length > 12 * 1024 * 1024) { try { res.destroy(); } catch (e) { } fin({ text: b }); } });
          res.on('end', function () { fin({ text: b }); });
          res.on('error', function (e) { fin({ err: e.message }); });
        });
        req.on('timeout', function () { try { req.destroy(); } catch (e) { } fin({ err: 'timeout' }); });
        req.on('error', function (e) { fin({ err: e.code || e.message }); });
      } catch (e) { fin({ err: e.message }); }
    };
    go(url, 0);
  });
}

/* 兼容 m3u 与 "#genre#" 文本两种列表 */
function parseList(txt) {
  const out = [];
  const lines = String(txt || '').split(/\r?\n/);
  let name = '';
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i].trim();
    if (!L) continue;
    if (L.indexOf('#EXTINF') === 0) {
      const m = L.match(/,(.*)$/);
      name = m ? m[1].trim() : '';
      continue;
    }
    if (L.charAt(0) === '#') continue;
    const m = L.match(/^([^,]{1,40}?),\s*((?:https?|rtmp|rtsp):\/\/\S+)/);
    if (m) { out.push({ name: m[1].trim(), url: m[2].trim() }); continue; }
    if (/^(https?|rtmp|rtsp):\/\//i.test(L) && name) { out.push({ name: name, url: L }); name = ''; }
  }
  return out;
}

/* 跟随 302 并确认首块是 #EXTM3U——只认「真能出流」的 */
function probePlayable(url, d) {
  d = d || 0;
  return new Promise(function (resolve) {
    if (d > 4) return resolve({ ok: false, err: 'loop' });
    let done = false;
    const fin = function (r) { if (!done) { done = true; resolve(r); } };
    let req;
    try {
      const mod = String(url).indexOf('https:') === 0 ? https : http;
      req = mod.get(url, { timeout: 4500, headers: { 'User-Agent': BROWSER, 'Accept': '*/*' } }, function (res) {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].indexOf(code) >= 0 && res.headers.location) {
          res.resume(); done = true;
          let abs; try { abs = new URL(res.headers.location, url).toString(); } catch (e) { return resolve({ ok: false, err: 'bad-loc' }); }
          return resolve(probePlayable(abs, d + 1));
        }
        let head = '';
        res.setEncoding('latin1');
        res.on('data', function (c) {
          if (head.length < 120) head += c;
          if (head.length >= 90) { try { res.destroy(); } catch (e) { } fin({ ok: code >= 200 && code < 400 && /#EXTM3U/.test(head), code: code }); }
        });
        res.on('end', function () { fin({ ok: code >= 200 && code < 400 && /#EXTM3U/.test(head), code: code }); });
        res.on('error', function () { fin({ ok: code >= 200 && code < 400 && /#EXTM3U/.test(head), code: code }); });
        setTimeout(function () { if (!done) { try { res.destroy(); } catch (e) { } fin({ ok: code >= 200 && code < 400 && /#EXTM3U/.test(head), code: code }); } }, 1800);
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) { } fin({ ok: false, err: 'timeout' }); });
      req.on('error', function (e) { fin({ ok: false, err: e.code || e.message }); });
    } catch (e) { fin({ ok: false, err: e.message }); }
  });
}

function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  return Promise.all(new Array(Math.min(limit, list.length || 1)).fill(0).map(function () {
    return (async function () {
      while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); }
    })();
  })).then(function () { return out; });
}

function readFeed() {
  try { return JSON.parse(fs.readFileSync(FEED_FILE, 'utf8')); } catch (e) { return { at: null, channels: {} }; }
}

/* 拉列表 → 过滤国内台 → 去重 → 实测 → 每台留最多 4 条活的 */
async function refresh(opts) {
  const o = opts || {};
  const conc = Number(o.concurrency) || 16;
  const started = Date.now();
  const gathered = [];
  const srcStat = {};

  for (const item of LISTS) {
    const tag = item[0], url = item[1];
    if (o.only && o.only !== tag) continue;
    const r = await fetchText(url, 25000);
    if (r.err) { srcStat[tag] = { err: r.err }; continue; }
    const items = parseList(r.text).filter(function (x) { return isDomestic(x.name); });
    srcStat[tag] = { n: items.length };
    items.forEach(function (x) { gathered.push({ src: tag, name: x.name, url: x.url }); });
  }

  const seen = new Set();
  const uniq = [];
  for (const it of gathered) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    /* 文本列表里偶尔把两条 URL 用分号拼在一行 */
    const first = String(it.url).split(/[;\s]+/)[0];
    if (/^https?:\/\//i.test(first)) uniq.push({ src: it.src, name: it.name, url: first });
  }

  let n = 0;
  const res = await mapLimit(uniq, conc, async function (it) {
    const r = await probePlayable(it.url);
    n++;
    return r;
  });

  const channels = {};
  let aliveTotal = 0;
  uniq.forEach(function (it, k) {
    if (!res[k].ok) return;
    aliveTotal++;
    const key = keyOf(it.name);
    if (!key) return;
    if (!channels[key]) channels[key] = [];
    const arr = channels[key];
    if (arr.some(function (x) { return x.url === it.url; })) return;
    if (arr.length >= 4) return;
    arr.push({ url: it.url, src: it.src, name: it.name, at: new Date().toISOString() });
  });

  const feed = {
    at: new Date().toISOString(),
    tookMs: Date.now() - started,
    lists: srcStat,
    candidates: uniq.length,
    alive: aliveTotal,
    channels: channels
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FEED_FILE, JSON.stringify(feed, null, 1));
  } catch (e) { /* 只读环境忽略 */ }
  return feed;
}

/* 给某个频道挑候选源（排除已在该频道里的 URL） */
function pick(name, excludeUrls) {
  const key = keyOf(name);
  if (!key) return [];
  const feed = readFeed();
  const arr = (feed.channels && feed.channels[key]) || [];
  const ex = new Set((excludeUrls || []).map(function (u) { return String(u); }));
  return arr.filter(function (x) { return !ex.has(x.url); }).slice(0, 3);
}

module.exports = { keyOf: keyOf, refresh: refresh, pick: pick, readFeed: readFeed, probePlayable: probePlayable, FEED_FILE: FEED_FILE, isDomestic: isDomestic };