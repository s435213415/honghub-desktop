'use strict';
/* 1.7.166 TVBox / 影视仓多仓订阅本机自动同步
 *
 * 客户 Windows 版由 Electron 拉起本机 server.js，因此本模块直接在客户机运行，
 * 不依赖开发者中枢：启动延迟同步 + 每 6 小时刷新 + 手动立即同步。
 *
 * 能稳定归一化的内容：
 *  1. 多仓索引 { urls: [...] }：向下展开一层子仓；
 *  2. 单仓配置 { sites: [...], lives: [...] }：
 *     - type 0/1 的苹果 CMS HTTP 接口 → data/vod-sources.json，供自动采集；
 *     - m3u / txt 直播订阅 → data/live-extra.json，供直播中枢合并；
 *  3. 远程 TXT 直播表（分组,#genre# / 名称,URL）。
 *
 * 不硬吃的内容：type 3 + jar 爬虫、加密仓、需要 TVBox 专属运行时的字段；
 * 只在状态里标 unsupported，避免把无法采集的源写进客户库。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const netProxy = require('./net-proxy');

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);

const DATA = path.join(__dirname, 'data');
const SUBS_FILE = path.join(DATA, 'tvbox-subscriptions.json');
const STATUS_FILE = path.join(DATA, 'tvbox-sync.json');
const VOD_SITES_FILE = path.join(DATA, 'vod-sources.json');
const LIVE_EXTRA_FILE = path.join(DATA, 'live-extra.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const FETCH_TIMEOUT = 15000;
const SITE_TIMEOUT = 6500;
const LIVE_TIMEOUT = 12000;
const MAX_REPOS = 36;
const MAX_LIVE_FILES = 24;
/* 直播清单会进入服务端探活/前端卡片，和点播“不设入库上限”不同，这里必须有渲染与探活保护；
   超大仓只取前 1200 路，后续应改成全球源那样的按需搜索。 */
const MAX_LIVE_CHANNELS = 1200;
const SUBS_VERSION = 3;
const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/* 2026-12-19 本机实测可展开的替代订阅。
   旧的欧歌/七星/摸鱼儿/菜妮丝/GitLab 等在当前网络多为 404、跳转防护、TLS 失败或加密仓，
   不再作为出厂默认；用户仍可手动添加。 */
const DEFAULT_SUBS = [
  { id: 'v2-clun', name: 'Clun 多线', url: 'https://clun.top/box.json' },
  { id: 'v2-liucn', name: 'OK 多线', url: 'https://raw.liucn.cc/box/m.json' },
  { id: 'v2-hezimi-live', name: '盒子迷直播表', url: 'https://盒子迷.top/ZB' },
  { id: 'v2-xiaoma', name: '小马线路', url: 'http://47.96.82.41:5188/svip/svip.json' },
  { id: 'v2-wangxiaoer', name: '王小二线路', url: 'https://jijietvbox.lol/tv/wangxiaoer.json' },
  { id: 'v2-dxawi', name: 'dxawi 线路', url: 'https://dxawi.github.io/0/0.json' },
  /* 2026-12-20 实测可用新增：单仓 24~127 个站点 */
  { id: 'v3-cttv', name: '刺桐线路', url: 'https://www.cttv.vip/ys/json/ctys.json' },
  { id: 'v3-xiaosa', name: '潇洒线路', url: 'https://qist.wyfc.qzz.io/xiaosa/api.json' },
  { id: 'v3-niuer', name: '牛二线路', url: 'https://jijietvbox.lol/tv/niuer.json' },
  { id: 'v3-clun-aa', name: 'Clun 张佬', url: 'https://clun.top/aa.json' },
  { id: 'v3-clun-jsm', name: 'Clun PG', url: 'https://clun.top/jsm.json' },
  { id: 'v3-jundie', name: '俊于线路', url: 'http://home.jundie.top:81/top98.json' }
];

let running = false;
let timer = null;
let bootTimer = null;
let memStatus = null;

function ensureDataDir() {
  try { fs.mkdirSync(DATA, { recursive: true }); } catch (e) {}
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJsonAtomic(file, obj) {
  ensureDataDir();
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function loadSubs() {
  const j = readJson(SUBS_FILE, null);
  if (j && Array.isArray(j.subscriptions)) {
    if (Number(j.version || 1) < SUBS_VERSION) {
      /* 出厂默认源整体换代：删除旧内置项，保留用户手动添加（builtin !== true）。 */
      const custom = j.subscriptions.filter((s) => s && s.builtin !== true && s.url);
      const existing = new Set(custom.map((s) => s.url));
      const next = DEFAULT_SUBS
        .filter((d) => !existing.has(d.url))
        .map((d) => Object.assign({ enabled: true, builtin: true }, d));
      j.version = SUBS_VERSION;
      j.subscriptions = next.concat(custom);
      saveSubs(j);
    }
    return j;
  }
  const seed = {
    version: SUBS_VERSION,
    schema: 1,
    updatedAt: new Date().toISOString(),
    subscriptions: DEFAULT_SUBS.map((x) => Object.assign({ enabled: true, builtin: true }, x))
  };
  writeJsonAtomic(SUBS_FILE, seed);
  return seed;
}

function saveSubs(doc) {
  doc.schema = 1;
  doc.updatedAt = new Date().toISOString();
  writeJsonAtomic(SUBS_FILE, doc);
  return doc;
}

function normalizeUrl(u, base) {
  try {
    if (!u) return '';
    u = String(u).trim();
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return new URL(u).toString();
    if (base) return new URL(u, base).toString();
  } catch (e) {}
  return '';
}

async function fetchText(url, timeoutMs, referer) {
  const ctrl = AbortSignal.timeout(timeoutMs || FETCH_TIMEOUT);
  const headers = {
    'user-agent': UA,
    accept: 'application/json,text/plain,*/*',
    'accept-language': 'zh-CN,zh;q=0.9'
  };
  if (referer) headers.referer = referer;
  const r = await netProxy.request(url, { headers, timeout: timeoutMs || FETCH_TIMEOUT, redirect: 'follow', signal: ctrl });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return await r.text();
}

/* 部分 PHP 入口只返回 <iframe src="...">，跟进一层；再多就是嵌套跳转，不继续猜。 */
function extractIframe(text, baseUrl) {
  const m = String(text || '').match(/<iframe[^>]+src=["']([^"']+)["']/i);
  return m ? normalizeUrl(m[1], baseUrl) : '';
}

function parseJsonLoose(text) {
  let s = String(text || '').replace(/^﻿/, '');
  try { return JSON.parse(s); } catch (e) {}
  /* TVBox 配置常见 // 注释、尾逗号；直接 JSON.parse 会把整个仓判成网页。
     扫描时跳过字符串，避免误删 URL 里的 //。 */
  let out = '';
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true; quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') { while (i < s.length && s[i] !== '\n') i++; out += '\n'; continue; }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  out = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(out);
}

async function decodeMaybe(text) {
  let s = String(text || '').trim().replace(/^﻿/, '');
  if (!s) return { json: null, kind: 'empty' };
  try { return { json: parseJsonLoose(s), kind: 'json' }; } catch (e) {}

  /* 整段十六进制：先尝试 hex→gzip/deflate；解不开就是加密仓，不伪造结果。 */
  if (/^[0-9a-fA-F]{64,}$/.test(s)) {
    try {
      const buf = Buffer.from(s, 'hex');
      let out = null;
      if (buf[0] === 0x1f && buf[1] === 0x8b) out = await gunzip(buf);
      else { try { out = await inflate(buf); } catch (e) { out = null; } }
      if (out) {
        const txt = out.toString('utf8');
        try { return { json: JSON.parse(txt), kind: 'json-packed' }; } catch (e) { s = txt.trim(); }
      }
    } catch (e) {}
    return { json: null, kind: 'encrypted-hex' };
  }

  /* 去掉 JSONP/JS 包裹后再试一次，例如 var config = {...} */
  const m = s.match(/\{[\s\S]*\}/);
  if (m) {
    try { return { json: parseJsonLoose(m[0]), kind: 'json-loose' }; } catch (e) {}
  }
  return { json: null, kind: /#EXTM3U|,#genre#/i.test(s) ? 'live-text' : 'html-or-unknown' };
}

function isCmsApi(api) {
  const s = String(api || '');
  if (!/^https?:\/\//i.test(s)) return false;
  return /provide\/vod|api\.php|\/api\/[^"']*vod|ac=(list|detail|videolist)|cjapi|mc\/vod/i.test(s);
}

function normalizeSite(s, repoName, repoUrl) {
  if (!s || typeof s !== 'object') return null;
  const type = Number(s.type);
  let api = normalizeUrl(s.api || s.url, repoUrl);
  if (!api) return null;
  /* type 3 是 TVBox jar/csp 爬虫，鸿汇影采集器没有对应运行时 */
  if (type === 3 || /^csp_/i.test(String(s.api || ''))) return { unsupported: true, name: s.name || s.key || '未命名', reason: 'jar/csp 爬虫源' };
  if (!(type === 0 || type === 1 || isCmsApi(api))) return { unsupported: true, name: s.name || s.key || api, reason: '非苹果CMS接口(type=' + (s.type == null ? '?' : type) + ')' };
  if (!isCmsApi(api)) return { unsupported: true, name: s.name || s.key || api, reason: 'URL 不像点播采集接口' };
  return {
    name: String(s.name || s.key || api).replace(/\s+/g, ' ').trim().slice(0, 40),
    api,
    searchable: s.searchable !== 0,
    from: repoName || 'TVBox订阅',
    tvbox: true
  };
}

function parseTxtLive(text, groupFallback) {
  const out = [];
  let group = groupFallback || '多仓直播';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const genre = line.match(/^(.+?)\s*,\s*#genre#\s*$/i);
    if (genre) { group = genre[1].trim().slice(0, 16) || group; continue; }
    const comma = line.indexOf(',');
    if (comma < 1) continue;
    const name = line.slice(0, comma).trim().slice(0, 28);
    const urlsPart = line.slice(comma + 1).trim();
    if (!name || !urlsPart) continue;
    /* 部分 TXT 把更新时间/公告写成“名称,URL”，避免进频道列表 */
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(name) || /更新时间|公告|请勿|加群|广告|声明|作者/.test(name)) continue;
    const urls = urlsPart.split('#').map((x) => x.trim()).filter((x) => /^https?:\/\//i.test(x));
    for (const url of urls.slice(0, 3)) out.push({ name, group, url, logo: '' });
  }
  return out;
}

async function parseLiveSource(live, repoName, repoUrl, parseM3U) {
  const channels = [];
  const remoteUrls = [];
  if (!live) return { channels, remoteUrls };

  if (Array.isArray(live.channels)) {
    for (const c of live.channels) {
      if (!c) continue;
      if (Array.isArray(c.urls)) {
        for (const u of c.urls.slice(0, 3)) {
          const url = normalizeUrl(u, repoUrl);
          if (url) channels.push({ name: c.name || '直播频道', group: live.name || c.group || repoName || '多仓直播', url, logo: c.logo || '' });
        }
      } else {
        const url = normalizeUrl(c.url, repoUrl);
        if (url) channels.push({ name: c.name || '直播频道', group: live.name || c.group || repoName || '多仓直播', url, logo: c.logo || '' });
      }
    }
  }
  const directUrl = normalizeUrl(live.url || live.api, repoUrl);
  if (directUrl && /^https?:\/\//i.test(directUrl)) remoteUrls.push({ name: live.name || repoName || '多仓直播', url: directUrl, type: live.type });
  return { channels, remoteUrls };
}

async function probeCmsSite(site) {
  const u = new URL(site.api);
  if (!/[?&]ac=/.test(u.search)) u.searchParams.set('ac', 'list');
  const ctrl = AbortSignal.timeout(SITE_TIMEOUT);
  const r = await netProxy.request(u.toString(), { headers: { 'user-agent': UA, accept: 'application/json,*/*' }, timeout: SITE_TIMEOUT, signal: ctrl, redirect: 'follow' });
  if (!r.ok) return { ok: false, reason: 'HTTP ' + r.status };
  const txt = await r.text();
  let j = null;
  try { j = JSON.parse(txt); } catch (e) { return { ok: false, reason: '非JSON' }; }
  const ok = j && (Array.isArray(j.class) || Array.isArray(j.list) || j.code === 1 || String(j.code) === '1');
  return ok ? { ok: true } : { ok: false, reason: 'JSON无片单字段' };
}

async function mapLimit(items, conc, fn) {
  let i = 0;
  const n = Math.max(1, Math.min(conc, items.length || 1));
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const cur = items[i++];
      try { await fn(cur); } catch (e) {}
    }
  }));
}

/* 展开一个订阅 URL，返回配置集合和远程直播表 */
async function expandSubscription(sub, parseM3U) {
  const result = {
    ok: false, kind: '', repos: 0, sites: [], unsupported: [], liveChannels: [], liveUrls: [],
    error: '', finalUrl: sub.url
  };
  let text = '';
  let finalUrl = sub.url;
  try {
    text = await fetchText(sub.url);
    finalUrl = sub.url;
  } catch (e) {
    result.error = String(e.message || e);
    return result;
  }

  let decoded = await decodeMaybe(text);
  if (decoded.kind === 'html-or-unknown') {
    const iframe = extractIframe(text, finalUrl);
    if (iframe && iframe !== finalUrl) {
      try {
        finalUrl = iframe;
        text = await fetchText(iframe, FETCH_TIMEOUT, new URL(sub.url).origin + '/');
        decoded = await decodeMaybe(text);
      } catch (e) { result.error = 'iframe 跟进失败：' + String(e.message || e); }
    }
  }

  if (decoded.kind === 'encrypted-hex') {
    result.kind = 'encrypted';
    result.error = '加密订阅，未内置解密算法';
    return result;
  }

  const configs = [];
  const seenRepo = new Set([finalUrl]);
  if (decoded.json) {
    const root = decoded.json;
    result.kind = 'json';
    if (Array.isArray(root.urls)) {
      const children = root.urls
        .map((x) => (typeof x === 'string' ? { url: x, name: x } : x))
        .filter((x) => x && x.url)
        .slice(0, MAX_REPOS);
      result.repos = children.length;
      await mapLimit(children, 6, async (child) => {
        const cu = normalizeUrl(child.url, finalUrl);
        if (!cu || seenRepo.has(cu)) return;
        seenRepo.add(cu);
        try {
          const ct = await fetchText(cu, FETCH_TIMEOUT, finalUrl);
          const cd = await decodeMaybe(ct);
          if (cd.json) configs.push({ name: child.name || cu, url: cu, cfg: cd.json });
          else if (cd.kind === 'live-text') result.liveChannels.push(...parseTxtLive(ct, child.name));
        } catch (e) {
          result.unsupported.push({ name: child.name || cu, reason: String(e.message || e).slice(0, 80) });
        }
      });
      /* 个别多仓索引自身也带 sites/lives */
      configs.push({ name: sub.name, url: finalUrl, cfg: root });
    } else {
      configs.push({ name: sub.name, url: finalUrl, cfg: root });
    }
  } else if (decoded.kind === 'live-text' || /#EXTM3U/i.test(text)) {
    result.kind = 'live';
    if (/#EXTM3U/i.test(text)) {
      result.liveChannels.push(...parseM3U(text, { group: sub.name }).map((c) => ({ name: c.name, group: c.group || sub.name, url: c.url, logo: c.logo || '' })));
    } else {
      result.liveChannels.push(...parseTxtLive(text, sub.name));
    }
  } else {
    result.kind = decoded.kind;
    result.error = decoded.kind === 'html-or-unknown' ? '返回网页/跳转防护，不是原始订阅' : '无法识别的订阅格式';
    return result;
  }

  for (const repo of configs) {
    const cfg = repo.cfg || {};
    if (Array.isArray(cfg.sites)) {
      for (const s of cfg.sites) {
        const n = normalizeSite(s, repo.name, repo.url);
        if (!n) continue;
        if (n.unsupported) result.unsupported.push(n);
        else result.sites.push(n);
      }
    }
    if (Array.isArray(cfg.lives)) {
      for (const lv of cfg.lives) {
        const p = await parseLiveSource(lv, repo.name, repo.url, parseM3U);
        result.liveChannels.push(...p.channels);
        result.liveUrls.push(...p.remoteUrls);
      }
    }
  }

  /* 远程直播表（m3u/txt）并发拉取并解析 */
  const remote = result.liveUrls.slice(0, MAX_LIVE_FILES);
  await mapLimit(remote, 6, async (lv) => {
    try {
      const txt = await fetchText(lv.url, LIVE_TIMEOUT);
      if (/#EXTM3U/i.test(txt)) {
        result.liveChannels.push(...parseM3U(txt, { group: lv.name }).map((c) => ({ name: c.name, group: c.group || lv.name, url: c.url, logo: c.logo || '' })));
      } else {
        result.liveChannels.push(...parseTxtLive(txt, lv.name));
      }
    } catch (e) {
      result.unsupported.push({ name: lv.name, reason: '直播表拉取失败：' + String(e.message || e).slice(0, 60) });
    }
  });

  const seenUrl = new Set();
  result.sites = result.sites.filter((s) => {
    const key = s.api.split('#')[0];
    if (!key || seenUrl.has(key)) return false;
    seenUrl.add(key);
    return true;
  });
  const seenCh = new Set();
  result.liveChannels = result.liveChannels.filter((c) => {
    if (!c || !c.name || !/^https?:\/\//i.test(c.url)) return false;
    const key = c.name + '|' + c.url;
    if (seenCh.has(key)) return false;
    seenCh.add(key);
    return true;
  }).slice(0, MAX_LIVE_CHANNELS);

  result.ok = result.sites.length > 0 || result.liveChannels.length > 0;
  return result;
}

function mergeVodSites(discovered) {
  const doc = readJson(VOD_SITES_FILE, { schema: 1, sites: [] });
  if (!Array.isArray(doc.sites)) doc.sites = [];
  /* 同一主机只保留一个采集入口：同站的 /from/xxx、?ac=list、别名线路都会重复返回同一批片单，
     重复导入既浪费采集时间，也会把一次网络抖动放大成多条“连续失败”。 */
  const hostOf = (u) => { try { return new URL(String(u || '').split('#')[0]).hostname.toLowerCase(); } catch (e) { return ''; } };
  const existing = new Set();
  for (const s of doc.sites) { const h = hostOf(s.api); if (h) existing.add('h:' + h); else existing.add('u:' + String(s.api || '').split('#')[0]); }
  const added = [];
  for (const s of discovered) {
    if (!s || !s.api) continue;
    const h = hostOf(s.api);
    const key = h ? ('h:' + h) : ('u:' + String(s.api).split('#')[0]);
    if (existing.has(key)) continue;
    doc.sites.push({
      name: s.name,
      api: s.api,
      tvbox: true,
      from: s.from || 'TVBox多仓',
      searchable: s.searchable !== false,
      importedAt: new Date().toISOString()
    });
    existing.add(key);
    added.push(s);
  }
  if (added.length) {
    doc.schema = doc.schema || 1;
    doc.updatedAt = new Date().toISOString();
    writeJsonAtomic(VOD_SITES_FILE, doc);
  }
  return { added: added.length, total: doc.sites.length };
}

function mergeLiveChannels(channels) {
  if (!channels.length) return { added: 0, total: 0 };
  const prev = readJson(LIVE_EXTRA_FILE, { channels: [] });
  const old = Array.isArray(prev.channels) ? prev.channels : [];
  const byUrl = new Map();
  /* 旧订阅保留，新结果按 URL 覆盖名称/分组，避免源失效后永远残留 */
  for (const c of old) if (c && c.url) byUrl.set(c.url, c);
  for (const c of channels) byUrl.set(c.url, c);
  const all = [...byUrl.values()].slice(-MAX_LIVE_CHANNELS);
  writeJsonAtomic(LIVE_EXTRA_FILE, { updatedAt: new Date().toISOString(), channels: all });
  return { added: channels.length, total: all.length };
}

function loadPersistedStatus() {
  if (memStatus) return memStatus;
  memStatus = readJson(STATUS_FILE, {
    running: false, startedAt: null, finishedAt: null, ok: null,
    summary: null, subs: [], nextAt: null
  });
  memStatus.running = running;
  return memStatus;
}

function persistStatus() {
  if (!memStatus) return;
  memStatus.running = running;
  try { writeJsonAtomic(STATUS_FILE, memStatus); } catch (e) {}
}

async function syncAll(opt) {
  opt = opt || {};
  if (running) return { ok: false, running: true, error: '多仓同步正在运行' };
  running = true;
  const status = loadPersistedStatus();
  status.startedAt = new Date().toISOString();
  status.finishedAt = null;
  status.ok = null;
  status.trigger = opt.manual ? 'manual' : 'auto';
  status.subs = [];
  persistStatus();

  let parseM3U = null;
  try { parseM3U = require('./live').parseM3U; } catch (e) { parseM3U = null; }
  if (typeof parseM3U !== 'function') parseM3U = () => [];

  const subsDoc = loadSubs();
  const subs = (subsDoc.subscriptions || []).filter((s) => s && s.url && s.enabled !== false);
  const allSites = [];
  const allLive = [];
  let repoCount = 0;
  let unsupportedCount = 0;

  await mapLimit(subs, 3, async (sub) => {
    const item = { id: sub.id, name: sub.name, url: sub.url, ok: false, kind: '', sites: 0, live: 0, unsupported: 0, error: '' };
    try {
      const r = await expandSubscription(sub, parseM3U);
      item.kind = r.kind;
      item.error = r.error;
      item.sites = r.sites.length;
      item.live = r.liveChannels.length;
      item.unsupported = r.unsupported.length;
      item.ok = r.ok;
      item.finalUrl = r.finalUrl;
      repoCount += r.repos || 0;
      unsupportedCount += r.unsupported.length;
      allSites.push(...r.sites);
      allLive.push(...r.liveChannels);
      if (r.unsupported.length) item.examples = r.unsupported.slice(0, 5);
    } catch (e) {
      item.error = String(e.message || e).slice(0, 160);
    }
    status.subs.push(item);
    persistStatus();
  });

  /* 点播接口先做轻量探活，只把返回 JSON 片单字段的站写进采集清单；
     探活失败不删除已有站，只影响本次新增。 */
  const validSites = [];
  let checked = 0;
  await mapLimit(allSites, 6, async (s) => {
    let v = { ok: false, reason: '探活异常' };
    try { v = await probeCmsSite(s); } catch (e) { v.reason = String((e && e.message) || e).slice(0, 80); }
    checked++;
    if (v.ok) validSites.push(s);
    else s.probeError = v.reason;
  });

  const siteMerge = mergeVodSites(validSites);
  const liveMerge = mergeLiveChannels(allLive);

  running = false;
  status.finishedAt = new Date().toISOString();
  status.ok = true;
  status.summary = {
    subscriptions: subs.length,
    expandedRepos: repoCount,
    sitesFound: allSites.length,
    sitesChecked: checked,
    sitesValid: validSites.length,
    sitesAdded: siteMerge.added,
    sitesTotal: siteMerge.total,
    liveFound: allLive.length,
    liveTotal: liveMerge.total,
    unsupported: unsupportedCount
  };
  status.nextAt = new Date(Date.now() + SYNC_INTERVAL_MS).toISOString();
  persistStatus();
  return { ok: true, summary: status.summary, subs: status.subs };
}

function addSubscription(input) {
  const doc = loadSubs();
  const name = String((input && input.name) || '').trim().slice(0, 40);
  const url = normalizeUrl((input && input.url) || '');
  if (!url) return { ok: false, error: '需要合法 http(s) 订阅地址' };
  if (doc.subscriptions.some((s) => s.url === url)) return { ok: false, error: '该订阅已存在' };
  const item = { id: 'u' + Date.now().toString(36), name: name || '自定义多仓', url, enabled: true, builtin: false, addedAt: new Date().toISOString() };
  doc.subscriptions.push(item);
  saveSubs(doc);
  return { ok: true, item, subscriptions: doc.subscriptions };
}

function removeSubscription(id) {
  const doc = loadSubs();
  const before = doc.subscriptions.length;
  doc.subscriptions = doc.subscriptions.filter((s) => s.id !== id);
  if (doc.subscriptions.length === before) return { ok: false, error: '未找到订阅' };
  saveSubs(doc);
  return { ok: true, subscriptions: doc.subscriptions };
}

function toggleSubscription(id, enabled) {
  const doc = loadSubs();
  const item = doc.subscriptions.find((s) => s.id === id);
  if (!item) return { ok: false, error: '未找到订阅' };
  item.enabled = enabled !== false && enabled !== 'false' && enabled !== 0 && enabled !== '0';
  saveSubs(doc);
  return { ok: true, item, subscriptions: doc.subscriptions };
}

function status() {
  const doc = loadSubs();
  const st = loadPersistedStatus();
  return {
    ok: true,
    running,
    intervalHours: SYNC_INTERVAL_MS / 3600000,
    subscriptions: doc.subscriptions,
    sync: {
      startedAt: st.startedAt, finishedAt: st.finishedAt, ok: st.ok,
      summary: st.summary, subs: st.subs, nextAt: st.nextAt
    }
  };
}

function start() {
  if (timer || bootTimer) return;
  if (String(process.env.KH_TVBOX_SYNC || '') === '0') {
    console.log('[TVBox多仓] 已通过 KH_TVBOX_SYNC=0 关闭自动同步');
    return;
  }
  /* 客户机开机后先让播放/片库初始化，2 分钟后再拉订阅；之后 6 小时一轮。 */
  bootTimer = setTimeout(() => {
    bootTimer = null;
    const st = loadPersistedStatus();
    const last = st.finishedAt ? Date.parse(st.finishedAt) : 0;
    if (!last || Date.now() - last > SYNC_INTERVAL_MS) {
      syncAll({ manual: false }).catch((e) => console.warn('[TVBox多仓] 自动同步失败：' + (e && e.message || e)));
    }
  }, 120 * 1000);
  if (bootTimer.unref) bootTimer.unref();
  timer = setInterval(() => {
    syncAll({ manual: false }).catch(() => {});
  }, SYNC_INTERVAL_MS);
  if (timer.unref) timer.unref();
  console.log('[TVBox多仓] 本机订阅自动同步已排期：启动 2 分钟后首轮，之后每 6 小时');
}

module.exports = {
  start, status, syncAll, addSubscription, removeSubscription, toggleSubscription,
  parseTxtLive, normalizeSite, expandSubscription
};
