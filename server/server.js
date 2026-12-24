/**
 * HongHub-Desktop · 免费桌面版统一服务
 * --------------------------------------------------------------
 * 零依赖 Node 单文件服务，一个进程同时承担：
 *   1) 静态托管 app/ 影站前端（双击启动器即开浏览器访问）
 *   2) 远程问题收集 /api/report（脱敏、限流、幂等、可选 Token）
 *   3) 在线问题看板 /（含「🔧 一键自愈」按钮）
 *   4) 实时更新 /api/manifest（源清单 + 版本清单，桌面端免重装拉取）
 *   5) 可插拔功能 /api/features（server/features 增加即在线生效）
 *   6) 一键自愈 /api/fix（重排坏源 + 刷新清单，形成「上报→看板→修复→回灌」闭环）
 *
 * 隐私：不记录来源 IP 明文、不记录账号与片源内容；URL 在上报端裁成域名。
 * 端口：$PORT（默认 8787），绑定 0.0.0.0 便于单端口发布托管。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const sysinfo = require('./sysinfo');   // 1.7.158b 宿主硬件档案 + ARM 自检

/* 1.7.210：Electron 不支持 window.prompt（直接抛 "prompt() is not supported."），
   /admin 运维看板原来 10 处 prompt 在开发端点全崩，且异常被外层 catch 吞成「诊断失败」。
   这里给页面一个自绘输入浮层 khAsk(msg, def, multi) → Promise<string|null>。
   抽成常量，head 注入段与 /admin 页面共用同一份，避免两处漂移。 */
const KH_ASK_JS = [
  'window.khAsk=function(msg,def,multi){return new Promise(function(res){',
  'var w=document.createElement("div");w.style.cssText="position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.55);z-index:2147483000;display:flex;align-items:center;justify-content:center";',
  'var b=document.createElement("div");b.style.cssText="background:#151A24;color:#E6EAF2;border:1px solid #2B3446;border-radius:10px;padding:16px;min-width:420px;max-width:82vw;box-shadow:0 12px 40px rgba(0,0,0,.5);font:13px/1.6 system-ui,sans-serif";',
  'var t=document.createElement("div");t.textContent=msg||"";t.style.cssText="white-space:pre-wrap;margin-bottom:10px;max-height:52vh;overflow:auto";',
  'var i=multi?document.createElement("textarea"):document.createElement("input");i.value=(def==null?"":String(def));',
  'i.style.cssText="width:100%;box-sizing:border-box;background:#0D1117;color:#E6EAF2;border:1px solid #33415C;border-radius:6px;padding:8px"+(multi?";height:210px;font-family:ui-monospace,Consolas,monospace":";font-size:13px");',
  'var row=document.createElement("div");row.style.cssText="display:flex;gap:8px;justify-content:flex-end;margin-top:12px";',
  'function done(v){try{document.body.removeChild(w)}catch(e){}res(v)}',
  'var ok=document.createElement("button");ok.textContent="确定";ok.style.cssText="padding:6px 16px";ok.onclick=function(){done(i.value)};',
  'var no=document.createElement("button");no.textContent="取消";no.style.cssText="padding:6px 16px";no.onclick=function(){done(null)};',
  'i.onkeydown=function(e){if(e.key==="Escape"){done(null)}else if(e.key==="Enter"&&!multi){done(i.value)}};',
  'row.appendChild(no);row.appendChild(ok);b.appendChild(t);b.appendChild(i);b.appendChild(row);w.appendChild(b);document.body.appendChild(w);',
  'setTimeout(function(){try{i.focus();if(i.select)i.select()}catch(e){}},30);})};',
  /* 局域网 http://IP:8787 访问时浏览器不给 navigator.clipboard（非安全上下文），
     原「口令自动复制」会静默失败。这里给一个 execCommand 兜底。 */
  'window.khCopy=function(t){t=String(t==null?"":t);try{if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).catch(function(){});return true}}catch(e){}',
  'try{var x=document.createElement("textarea");x.value=t;x.setAttribute("readonly","");x.style.cssText="position:fixed;left:-9999px;top:0";document.body.appendChild(x);x.select();var ok=document.execCommand("copy");document.body.removeChild(x);return !!ok}catch(e){return false}};'
].join('');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
// 进程启动时加载 .env：让 KH_DEPLOY_CMD（上传通道）/ KH_DEV_MODE / 公网分发端点等配置生效。
// 环境变量优先级高于 .env，命令行注入不会被本地文件覆盖。
try { require('../scripts/lib/env').apply(); } catch (e) {}
const bugfix = require('./auto-bugfix');   // 自动收集 → 提取 → 修改 Bug → 优化功能
const aiBugfix = require('./ai-bugfix');   // AI 自动修 Bug（模型给精确替换补丁 → 本机安全闸校验 → 落盘/还原）
const miner = require('./feature-miner');  // 反馈建议 → 自动提取新功能 → 自动添加（零人工复核）
const delivery = require('./delivery-plan'); // 自动下发成品：不限设备 / 不限内存 + 自动更新比对
const deviceOptimizer = require('./device-optimizer'); // OS 版本检测回传 → 自动优化 → 自动修复 → 下发同步更新
const devops = require('./devops');                  // 开发者端运维：审计 / 趋势 / 灰度 / 发布闭环 / 真机冒烟 / 告警分级
const consoleApi = require('./console-api');         // 本机控制台（/console 页面 + /api/console/*，仅本机回环可用）
const discover = require('./discover');              // 局域网自动发现：UDP 18787 心跳 + /api/discover 自报地址（2026-12-16 补回挂载）
const catalog = require('./catalog');                // 资源目录 / 平台探测 / 播放埋点 / 问题单全自动跟进
const logRotate = require('./log-rotate');           // *.jsonl 超限自动切分压缩，避免磁盘被日志吃满
const healthMonitor = require('./health-monitor');   // 磁盘/内存/日志水位监测与告警落盘
const distribute = require('./distribute');         // 公网分发配置（未配置时保持本地局域网分发）
const siteScore = require('./vod-site-score');      // 采集站健康打分与自动下线（1.7.132）
const updateSources = require('./update-sources'); // 更新包多源候选与依次重试（#158）
const featureTrack = require('./feature-track');    // 客户端功能追踪：每版功能清单与增删对比
const insights = require('./insights');             // 维护决策：收视热度 / 失效源 TOP
const extras = require('./extras');                 // 远程功能开关 / 升级遥测 / 儿童时段 / 双端接力 / 双指标选源 / 聚合搜索
const cfgCenter = require('./config-center');        // 远端配置中心：#69 默认值 / #70 灰度 / #71 锁定 / #77 公告 / #66 云同步
const shares = require('./shares');                 // 分享短链：#65 二维码 / 短链（/api/share + /s/<code>）
const liveSearch = require('./vod-live-search');    // 1.7.165 实时搜源：本地库没有时并发打在线采集站
const searchMiss = require('./search-miss');        // 1.7.165 缺口报告：客户搜不到的词落盘，指导定向补源
const netProxy = require('./net-proxy');           // 采集代理：开发端/客户机可选 HTTP(S) 代理，仅作用于采集与订阅请求
/* 1.7.94 短链落地页要拼标题，统一转义一次，避免标题里带标签 */
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const buildStatus = require('./build-status');      // 发版流水线：版本四源 / 产物哈希 / 最近步骤 / 自动发版与出包锁
const alertsCenter = require('./alerts-center');    // 告警中心：分级展示 / 去重 / Webhook 外发与留痕
const releaseCenter = require('./release-center');  // 发布历史 / 发版闸门红绿 / 日志查看 / 操作审计
const qualityCenter = require('./quality-center');  // 质量门禁：静态检查 / UI 冒烟 / HAP 冒烟
const catalogAudit = require('./catalog-audit');    // 平台条目体检：重复 / 缺分组 / 非法类型
const sourceHealth = require('./source-health');    // 源体检与补备源：单线路 / 慢速 / 优先线路
const sourceProbe = require('./source-probe');       // 源主动探测：按 manifest 实线路并发实测，结果给设备端消费
const vodLibrary = require('./vod-library');         // 中枢点播库：片单下发 /vod-config.json，补齐「资源 0 部」
let lastVodFetch = null;                             // 最近一次设备来拉点播清单的记录（给 /api/vod 验证用）
/* 分集回捞子进程的内存状态：以前只能命令行跑 vod-backfill.js，界面看不到跑没跑、上次结果如何 */
let bfState = { running: false, at: null, startedAt: null, exit: null, msg: '' };
const coverCache = new Map();                        // 1.7.142：封面转存缓存（内存，最多 400 张）
const coverFail = new Map();                         // 1.7.158k：取图失败地址的负缓存（60 秒），避免反复等 12 秒超时
/* 1.7.158k 封面兜底图：取不到海报时返回一张 SVG，客户端永远不出现空块/裂图 */
function coverPlaceholderSvg(name) {
  const t = String(name || '').trim().slice(0, 12) || '无海报';
  const ch = t.slice(0, 1);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420" viewBox="0 0 300 420">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#3B456B"/><stop offset="1" stop-color="#5B7BC4"/></linearGradient></defs>' +
    '<rect width="300" height="420" fill="url(#g)"/>' +
    '<text x="150" y="205" text-anchor="middle" font-family="sans-serif" font-size="76" fill="rgba(255,255,255,.42)">' + esc(ch) + '</text>' +
    '<text x="150" y="256" text-anchor="middle" font-family="sans-serif" font-size="15" fill="rgba(255,255,255,.72)">' + esc(t) + '</text>' +
    '<text x="150" y="282" text-anchor="middle" font-family="sans-serif" font-size="11" fill="rgba(255,255,255,.42)">暂无海报</text>' +
    '</svg>';
}
const deviceQueue = require('./device-queue');      // 设备批量队列：待下发动作排期
const hapPush = require('./hap-push');              // 开鸿设备一键推送升级（电脑端 hdc 覆盖安装 HAP）
const media = require('./media');                   // 1.7.199 鸿媒体：本地探测 + 转码队列（MP4 / HLS / 只换封装）
const logJanitor = require('./log-janitor');        // 1.7.154 日志自动清理（轮转压缩/保留最近/体积上限）
const healthCheck = require('./health-check');      // 1.7.154 开发端一键体检（版本/端口/hdc/签名/缓存/磁盘）
const pairCode = require('./pair-code');            // 配对码（类似 Jellyfin Quick Connect，设备免手填口令接入）
const searchHot = require('./search-hot');          // 1.7.153 搜索热词（真实搜索计数 + 片库高分片名兜底）
const hotpatch = require('./hotpatch');             // 1.7.153 Web 层定向热补丁（按平台/架构/版本匹配下发）
const hotpatchAi = require('./hotpatch-ai');         // 1.7.171 热补丁「自动写补丁」：大白话描述 → 生成补丁 JS 草案（只出草案，不自动发布）
const aiCoder = require('./ai-coder');              // 1.7.172 AI 直接改项目源码：SEARCH/REPLACE → diff → 门禁 → 人工确认写入/回滚
const autoFollow = require('./auto-follow');        // 1.7.153 追剧自动补新集（订阅的剧按来源站回捞最新分集）
const distCleanup = require('./dist-cleanup');       // dist 体积治理：归档副本清理
const opsConfig = require('./ops-config');           // 白名单 / 推荐位 / 更新通道可配置项
const accountSync = require('./account-sync');       // 1.7.95 设备码账号 / 云同步 / 手机遥控
const watchlist = require('./watchlist').watchlist;  // 追剧订阅（本机维度）
const aiAdvisor = require('./ai-advisor');            // AI 辅助诊断（开发端，OpenAI 兼容协议，仅给建议）
const aiConfigStore = require('./ai-config-store');   // AI 模型配置：环境变量 > 本机落盘，密钥加密存 data
const aiTransCache = require('./ai-trans-cache');     // 字幕翻译结果缓存：重复台词不重复烧 Token
const ciLogs = require('./ci-logs');                  // 云端 CI 失败归因：拉 Actions 日志 → 裁剪 → 模型给根因
const releaseNotesAi = require('./release-notes-ai'); // 发版说明起草：git 提交 → Markdown 草稿（不自动落 release-notes.json）
// 已安装客户端没有 dist/，校验值与新版本必须来自公网清单：启动拉一次并按周期刷新（失败静默回退）。
try { distribute.startAutoRefresh(Number(process.env.KH_PUBLIC_REFRESH_MS || 5 * 60 * 1000)); } catch (e) {}

const PORT = Number(process.env.PORT || 8787);
const PRODUCT_NAME = process.env.PRODUCT_NAME || '鸿汇影';   // 改名：设 PRODUCT_NAME 环境变量，或改此处默认值
const REPORT_TOKEN = process.env.REPORT_TOKEN || '';
const FIX_TOKEN = process.env.FIX_TOKEN || '';
/* 开发端模式：默认关闭。关闭时客户包不暴露运维看板与发布/自治类接口，
   开启（KH_DEV_MODE=1）才提供 /admin 与 /api/publish 等开发端能力。 */
/* 构建期客户版硬锁：客户 exe 打包时注入 KH_CLIENT_ONLY=1，
   此后无论环境变量如何，客户版都不提供任何开发端能力。 */
const CLIENT_ONLY = process.env.KH_CLIENT_ONLY === '1';
const DEV_MODE = !CLIENT_ONLY && process.env.KH_DEV_MODE === '1';
/* 手动下载兜底页（1.7.82）：自动更新在公网地址不可达 / 校验失败时，把这条给用户复制，
   而不是只说一句「下载失败」让人无从下手。
   1.7.171 修正：原来写死的是 WorkBuddy 空间文档页，要登录才能看，客户点「下载」直接跳登录页。
   改为跟 public-endpoint.json 的 baseUrl 走本机中枢对外的客户下载页 /get（免登录）。 */
function resolveManualDownloadPage() {
  const env = String(process.env.KH_DOWNLOAD_PAGE || '').trim();
  if (/^https?:\/\//i.test(env)) return env;
  try {
    const ep = JSON.parse(fs.readFileSync(path.join(__dirname, 'public-endpoint.json'), 'utf8')) || {};
    const b = String(ep.baseUrl || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(b)) return b + '/get';
  } catch (e) { /* 没配公网地址时下面给空串 */ }
  return '';
}
const MANUAL_DOWNLOAD_PAGE = resolveManualDownloadPage();
const MANUAL_DOWNLOAD_HINT = MANUAL_DOWNLOAD_PAGE ? ('可先从下载页手动更新：' + MANUAL_DOWNLOAD_PAGE + '）') : '请稍后重试）';
/* 监听地址：桌面客户端默认只绑本机回环，避免同网段设备直接操作用户的中枢；
   需要局域网分发时显式设 KH_HOST=0.0.0.0（此时自动要求访问口令）。 */
const HOST = process.env.KH_HOST || '127.0.0.1';
// 可选访问口令：绑定非回环地址且未显式配置时，自动生成并持久化一份口令
let ACCESS_TOKEN = process.env.KH_ACCESS_TOKEN || '';
const MAX_BODY = 128 * 1024;
const MAX_KEEP = 5000;
const APP_DIR = path.join(__dirname, '..', 'app');
const DATA_DIR = path.join(__dirname, 'data');
/* 只读诊断令牌：设备/客户机清数据或新装后本地没有主口令，回传会被 401 挡住、日志永远回不来。
   这里给它一把只能「写诊断」的独立令牌（不能读清单、不能碰运维接口），设备端自动从 /health 取。 */
function loadDiagKey() {
  const env = (process.env.KH_DIAG_KEY || '').trim();
  if (env) return env;
  const f = path.join(DATA_DIR, 'diag-key.txt');
  try { const s = fs.readFileSync(f, 'utf8').trim(); if (s) return s; } catch (e) {}
  const rnd = (n) => { let s = ''; const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)]; return s; };
  const k = 'D-' + rnd(10) + '-' + rnd(6);
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(f, k + '\n', 'utf8'); } catch (e) { console.log('[诊断令牌] 落盘失败：' + (e && e.message)); }
  return k;
}
const DIAG_KEY = loadDiagKey();
/* 1.7.135 出厂片库自举：客户包装完打开时分类片单是「共 0 部 / 暂无片源」——
   因为安装包按白名单排除了 server/data/*.jsonl（避免把开发机上的用户数据带出去），
   结果客户机上一个本地库都没有，全靠中枢下发（中枢要口令，401 之后就是空白）。
   这里改成：包里带一份只读种子 server/seed/vod.jsonl，首次启动且本地库不存在时
   复制成 data/vod.jsonl；之后用户自己的采集/中心下发照旧覆盖，升级不覆盖已有库。 */
const SEED_DIR = path.join(__dirname, 'seed');
function seedVodIfMissing() {
  try {
    const dst = path.join(DATA_DIR, 'vod.jsonl');
    if (fs.existsSync(dst) && fs.statSync(dst).size > 2) return false;
    const src = path.join(SEED_DIR, 'vod.jsonl');
    if (!fs.existsSync(src)) return false;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.copyFileSync(src, dst);
    console.log('[vod] 出厂种子库已初始化：' + dst + '（' + fs.statSync(dst).size + ' B）');
    return true;
  } catch (e) {
    console.warn('[vod] 种子库初始化失败：' + (e && e.message));
    return false;
  }
}
seedVodIfMissing();

/* 1.7.158 采集站清单同样自举，种子 server/seed/vod-sources.json
   --------------------------------------------------------------
   安装包 files 白名单里有 `!server/data/*.json`，把 data/vod-sources.json 一起排掉了，
   客户机出厂时压根没有采集站清单 → auto-follow 每条都报「来源站不在采集清单：xxx」，
   vod-collect 也没有可采的站，追更等于空转（实测戴尔客户机 400 条 picked、0 条 checked）。
   这里首次启动从种子复制；已有可用清单（站点数 > 0）就不覆盖，update-sources 照旧更新。 */
function sourcesUsable(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const a = Array.isArray(j) ? j : (j.sites || []);
    return Array.isArray(a) && a.length > 0;
  } catch (e) { return false; }
}
function seedSourcesIfMissing() {
  try {
    const dst = path.join(DATA_DIR, 'vod-sources.json');
    if (sourcesUsable(dst)) return false;
    const src = path.join(SEED_DIR, 'vod-sources.json');
    if (!src || !fs.existsSync(src)) return false;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.copyFileSync(src, dst);
    const j = JSON.parse(fs.readFileSync(dst, 'utf8'));
    const n = (Array.isArray(j) ? j : (j.sites || [])).length;
    console.log('[vod] 采集站清单种子已初始化：' + n + ' 个站 → ' + dst);
    return true;
  } catch (e) {
    console.warn('[vod] 采集站清单初始化失败：' + (e && e.message));
    return false;
  }
}
seedSourcesIfMissing();

/* ---------------- 应用页面热更新（公网下发优先于随包文件，免重打包） ----------------
   机制：公网 remote-manifest.json 提供 pageUrl / pageHash；服务端启动与每 10 分钟
   拉取并按 SHA256 校验后写入 server/data/app.page.html。serveStatic 请求 /index.html
   时优先返回该缓存，用户刷新/重启应用即用到最新页面，无需覆盖安装、无需卸载。 */
const PAGE_CACHE = path.join(DATA_DIR, 'app.page.html');
const PAGE_META  = path.join(DATA_DIR, 'app.page.json');
function pageHashOf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function pageCode(buf) {
  try {
    const t = buf.toString('utf8');
    const m = t.match(/KH_APP_CODE\s*=\s*(\d{5,})/) || t.match(/"versionCode"\s*:\s*(\d{5,})/);
    return m ? parseInt(m[1], 10) : 0;
  } catch (e) { return 0; }
}
function activePage() {
  let bundled = Buffer.alloc(0);
  try { bundled = fs.readFileSync(path.join(APP_DIR, 'index.html')); } catch (e) {}
  let cached = null;
  try { if (fs.existsSync(PAGE_CACHE)) cached = fs.readFileSync(PAGE_CACHE); } catch (e) {}
  /* 缓存必须比随包页面「更新」才允许生效。旧行为是缓存无条件优先，导致随包的新页面被
     server/data 里的旧快照整个盖掉：装上 v1.7.10 打开还是旧频道数据。 */
  if (cached && cached.length) {
    if (!bundled.length || pageCode(cached) > pageCode(bundled)) return { buf: cached, source: 'public-hot-update' };
  }
  if (bundled.length) return { buf: bundled, source: 'bundled' };
  if (cached && cached.length) return { buf: cached, source: 'public-hot-update' };
  return { buf: Buffer.alloc(0), source: 'none' };
}
function currentPageHash() { const a = activePage(); return a.buf.length ? pageHashOf(a.buf) : null; }
/* 构建标识：版本号之外再带一段由 package.json + 内置页面算出的短哈希。
   过去同一版本号下出现过两个不同安装包，仅靠 versionCode 无法分辨，加 buildId 后
   manifest / 健康检查 / 下载页都能指到具体那一份构建。 */
let __buildId = null;
function buildId() {
  if (__buildId) return __buildId;
  try {
    const p = path.join(__dirname, 'build-id.json');
    if (fs.existsSync(p)) {
      const v = String(JSON.parse(fs.readFileSync(p, 'utf8')).buildId || '').trim();
      if (v) { __buildId = v; return __buildId; }
    }
  } catch (e) {}
  try {
    const pkgBuf = fs.readFileSync(path.join(__dirname, '..', 'package.json'));
    const ver = JSON.parse(pkgBuf.toString('utf8')).version;
    const page = activePage().buf;
    __buildId = ver + '-' + crypto.createHash('sha256').update(pkgBuf).update(page).digest('hex').slice(0, 8);
  } catch (e) { __buildId = 'unknown'; }
  return __buildId;
}
/* 1.7.158 补：/health 顶层版本号（此前只有 buildId 前缀带版本，闸门读不到 version） */
function appVersion() {
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || ''); }
  catch (e) { return ''; }
}
function buildStamp() {

  const m = readManifest(), lat = (m && m.release && m.release.latest) || {};
  const raw = String(lat.versionCode || '') + '|' + featureStamp() + '|' + String(currentPageHash() || '').slice(0, 16);
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}
function httpGet(url, cb) {
  /* 地址非法（配置缺失时 baseUrl 可能是 undefined）直接当不可达处理：
     以前 new URL 会抛 Invalid URL 把整个服务端带崩 */
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) { cb(null); return; }
  let req = null;
  try {
    const lib = url.indexOf('https:') === 0 ? require('https') : require('http');
    req = lib.get(url, { timeout: 8000 }, function (res) {
      if (res.statusCode !== 200) { res.resume(); return cb(null); }
      const chunks = [];
      res.on('data', function (d) { chunks.push(d); });
      res.on('end', function () { cb(Buffer.concat(chunks)); });
      res.on('error', function () { cb(null); });
    });
  } catch (e) { cb(null); return; }
  req.on('timeout', function () { req.destroy(); cb(null); });
  req.on('error', function () { cb(null); });
}
function refreshPageFromPublic() {
  let c = null;
  try { c = require('./distribute').config(); } catch (e) { return; }
  if (!c || !c.enabled) return;
  const sources = (c.mirrors && c.mirrors.length) ? c.mirrors : [{ baseUrl: c.baseUrl, shareQuery: c.shareQuery || '' }];
  (function next(i) {
    if (i >= sources.length) return; /* 主备都不可达：静默跳过，等下次刷新 */
    const src = sources[i];
    if (!src || !src.baseUrl || !/^https?:\/\//i.test(String(src.baseUrl))) return next(i + 1);
    const q = src.shareQuery || '';
    httpGet(src.baseUrl + '/remote-manifest.json' + q, function (mb) {
      if (!mb) return next(i + 1);
      let m = null; try { m = JSON.parse(mb.toString('utf8')); } catch (e) { return next(i + 1); }
      if (!m || !m.pageUrl || !m.pageHash) return next(i + 1);
      /* 1.7.146：清单里的 pageUrl 是相对路径（站点发布写的就是 "/app-page.html"），
         以前直接把它当绝对地址交给 httpGet，非 https 开头一律被当不可达丢掉 ——
         这条「不发版改客户端」的通道其实从来没跑通过。这里按 baseUrl 补全。 */
      const pBase = String(src.baseUrl || '').replace(/\/+$/, '');
      const pageAbs = /^https?:\/\//i.test(m.pageUrl)
        ? String(m.pageUrl)
        : pBase + (String(m.pageUrl).charAt(0) === '/' ? '' : '/') + m.pageUrl;
      const url = pageAbs + (pageAbs.indexOf('?') >= 0 ? '' : q);
      httpGet(url, function (buf) {
        if (!buf || buf.length < 10000 || buf.indexOf('<html') < 0) return next(i + 1);
        if (pageHashOf(buf) !== m.pageHash) { console.warn('[HongHub-Desktop] 页面热更新校验失败，已忽略'); return next(i + 1); }
        /* 只接受比随包页面更新的公网页面，防止公网还挂旧版时把新版降级覆盖回去 */
        let bundledCode = 0;
        try { bundledCode = pageCode(fs.readFileSync(path.join(APP_DIR, 'index.html'))); } catch (e) {}
        if (bundledCode && pageCode(buf) && pageCode(buf) < bundledCode) {
          console.warn('[HongHub-Desktop] 公网页面版本较旧，已跳过（' + pageCode(buf) + ' < ' + bundledCode + '）');
          return next(i + 1);
        }
        try {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(PAGE_CACHE, buf);
          fs.writeFileSync(PAGE_META, JSON.stringify({ hash: m.pageHash, size: buf.length, at: new Date().toISOString(), source: url }, null, 2));
          console.log('[HongHub-Desktop] 应用页面已从公网热更新：' + buf.length + ' B / ' + m.pageHash.slice(0, 12) + '…（刷新即生效，无需重装）');
        } catch (e) {}
      });
    });
  })(0);
}

/* ---------------- 发行版本真源合并（1.7.146） ----------------
   问题复盘：桌面端 khHubBase 为空时 /api/manifest 由包内 server/manifest.json 提供，
   而这份清单随安装包一起发布 —— 客户端拿「打包时的清单」跟自己比，永远相等，
   于是 1.7.141 的设备永远显示「已是最新」，客户侧再也升不上去（自证循环）。
   做法：中枢启动与每 10 分钟从公网 mirrors 拉 remote-manifest.json，缓存到
   data/public-release.json；组装 release 时取「包内」与「发行源」中版本号更高的一份。
   拉不到就安静回退包内值，中枢永不因为公网不可达而退化。 */
const PUBLIC_RELEASE_FILE = path.join(DATA_DIR, 'public-release.json');
const PUBLIC_RELEASE_TTL = 10 * 60 * 1000;
let publicRelease = null;
let publicReleasePulledAt = 0;
let publicReleaseState = { ok: false, reason: 'never', at: null };

function readPublicReleaseCache() {
  if (publicRelease) return publicRelease;
  try {
    const j = JSON.parse(fs.readFileSync(PUBLIC_RELEASE_FILE, 'utf8'));
    if (j && Number(j.versionCode)) publicRelease = j;
  } catch (e) { publicRelease = null; }
  return publicRelease;
}
/* 公网清单里的下载地址可能是相对路径，统一补成绝对地址并带上 sharecode */
function absPublicUrl(u, src) {
  const s = String(u || '');
  if (!s) return null;
  const q = (src && src.shareQuery) || '';
  if (/^https?:\/\//i.test(s)) return s + (q && s.indexOf('?') < 0 ? q : '');
  const base = String((src && src.baseUrl) || '').replace(/\/+$/, '');
  if (!base) return null;
  return base + (s.charAt(0) === '/' ? s : '/' + s) + (q && s.indexOf('?') < 0 ? q : '');
}
function applyPublicRelease(rec, src) {
  publicRelease = rec;
  publicReleasePulledAt = Date.now();
  publicReleaseState = { ok: true, reason: 'ok', at: rec.at, source: src.baseUrl, versionCode: rec.versionCode };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PUBLIC_RELEASE_FILE, JSON.stringify(rec, null, 2));
  } catch (e) {}
}
function refreshPublicRelease() {
  let d = null;
  try { d = require('./distribute'); } catch (e) { return; }
  let c = null;
  try { c = d.config(); } catch (e) { c = null; }
  if (!c || !c.enabled) { publicReleaseState = { ok: false, reason: '公网分发未配置', at: new Date().toISOString() }; return; }
  const commit = function (p, why) {
    if (!p || !Number(p.versionCode)) {
      publicReleaseState = { ok: false, reason: why || '公网清单无版本号', at: new Date().toISOString() };
      return;
    }
    const prev = readPublicReleaseCache();
    /* 只用「不更旧」的公网清单覆盖缓存：CDN 回源到旧文件时不能把版本号降下去 */
    if (prev && Number(prev.versionCode) > Number(p.versionCode)) {
      publicReleaseState = { ok: true, reason: '公网版本低于缓存，保留缓存', at: new Date().toISOString(), source: p.baseUrl || c.baseUrl };
      return;
    }
    applyPublicRelease({
      versionName: String(p.versionName || ''),
      versionCode: Number(p.versionCode),
      publishedAt: p.publishedAt || null,
      baseUrl: p.baseUrl || c.baseUrl || '',
      shareQuery: c.shareQuery || '',
      desktopUrl: absPublicUrl(p.desktopUrl, { baseUrl: p.baseUrl || c.baseUrl, shareQuery: c.shareQuery }),
      hapUrl: absPublicUrl(p.hapUrl, { baseUrl: p.baseUrl || c.baseUrl, shareQuery: c.shareQuery }),
      desktopSha256: p.desktopSha256 || null,
      hapSha256: p.hapSha256 || null,
      desktopSize: Number(p.desktopSize) || 0,
      hapSize: Number(p.hapSize) || 0,
      /* 1.7.147：免安装包（免签名自动更新主通道）的三个字段一并透传 */
      portableUrl: absPublicUrl(p.portableUrl, { baseUrl: p.baseUrl || c.baseUrl, shareQuery: c.shareQuery }),
      portableSha256: p.portableSha256 || null,
      portableSize: Number(p.portableSize) || 0,
      /* 1.7.171：客户端「下载」落点随发行源下发（老的包内值是需登录的 WorkBuddy 文档页） */
      downloadPage: absPublicUrl(p.downloadPage, { baseUrl: p.baseUrl || c.baseUrl, shareQuery: c.shareQuery }),
      at: new Date().toISOString()
    }, { baseUrl: p.baseUrl || c.baseUrl });
    console.log('[HongHub-Desktop] 发行源已同步：v' + String(p.versionName || '') + ' / #' + Number(p.versionCode) + '（' + (p.baseUrl || c.baseUrl) + '）');
  };
  /* 先吃同步可得的那份（开发机 dist / 运行时公网缓存 / 随包 public-endpoint.json），
     再触发一次公网刷新校正，避免中枢刚起来时完全拿不到版本 */
  try { commit(d.published(), '尚未取得公网清单'); } catch (e) {}
  try { d.refreshPublicManifest(function (j) { if (j) commit(j, '公网清单不可用'); }); } catch (e) {}
}
/* 懒刷新：GET /api/manifest* 时按 TTL 补一次，避免中枢刚启动还没拉到就没有发行源 */
function ensurePublicRelease() {
  if (Date.now() - publicReleasePulledAt < PUBLIC_RELEASE_TTL && readPublicReleaseCache()) return;
  if (Date.now() - publicReleasePulledAt < 60 * 1000) return;
  publicReleasePulledAt = Date.now();
  try { refreshPublicRelease(); } catch (e) {}
}
/* 把发行源合并进 m.release.latest：只有版本号更高才替换，且保留包内版本便于排查 */
function mergePublicRelease(m) {
  try {
    const pr = readPublicReleaseCache();
    if (!m || !m.release) return m;
    const loc = m.release.latest || {};
    if (pr && Number(pr.versionCode) > Number(loc.versionCode || 0)) {
      const latest = Object.assign({}, loc, {
        versionName: pr.versionName || loc.versionName,
        versionCode: Number(pr.versionCode),
        desktopSha256: pr.desktopSha256 || loc.desktopSha256 || null,
        hapSha256: pr.hapSha256 || loc.hapSha256 || null,
        desktopSize: pr.desktopSize || loc.desktopSize || 0,
        hapSize: pr.hapSize || loc.hapSize || 0,
        portableSha256: pr.portableSha256 || loc.portableSha256 || null,
        portableSize: pr.portableSize || loc.portableSize || 0,
        publishedAt: pr.publishedAt || loc.publishedAt || null,
        releaseSource: 'public',
        releasePulledAt: pr.at || null
      });
      if (pr.desktopUrl) latest.downloadUrl = pr.desktopUrl;
      if (pr.hapUrl) latest.hapUrl = pr.hapUrl;
      if (pr.portableUrl) latest.portableUrl = pr.portableUrl;
      /* 1.7.171：下载页跟随发行源（否则包内旧值 workbuddy.cn 登录页会把「下载」带偏） */
      if (pr.downloadPage) latest.downloadPage = pr.downloadPage;
      try { m.release.packageLatest = loc; } catch (e) {}
      m.release.latest = latest;
      m.release.source = 'public';
    } else {
      m.release.source = 'package';
    }
    if (publicReleaseState && publicReleaseState.reason !== 'ok') m.release.publicState = publicReleaseState;
  } catch (e) {}
  return m;
}

const DATA_FILE = path.join(DATA_DIR, 'reports.jsonl');   // 兼容旧单文件
const REPORTS_DAYS_KEEP = 7;
function reportsFileFor(ts) {
  const d = new Date(ts || Date.now());
  return path.join(DATA_DIR, 'reports-' + d.toISOString().slice(0, 10) + '.jsonl');
}
/* 启动只加载最近 2 天 + 旧单文件，避免长期运行后单文件过肥 */
function loadRecentReports() {
  const out = []; const seen = new Set();
  const push = (p) => {
    try {
      if (!fs.existsSync(p)) return;
      fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).slice(-MAX_KEEP).forEach((l) => {
        try { const r = JSON.parse(l); if (r && r.id && !seen.has(r.id)) { seen.add(r.id); out.push(r); } } catch (e) {}
      });
    } catch (e) {}
  };
  for (let i = 0; i < 2; i += 1) push(reportsFileFor(Date.now() - i * 86400000));
  push(DATA_FILE);
  out.sort((a, b) => (Number(a.receivedAt) || 0) - (Number(b.receivedAt) || 0));
  return out.slice(-MAX_KEEP);
}
let lastReportsPrune = 0;
function pruneReportsFiles() {
  if (Date.now() - lastReportsPrune < 3600000) return;
  lastReportsPrune = Date.now();
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = /^reports-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (!m) continue;
      const t0 = Date.parse(m[1] + 'T00:00:00Z');
      if (Date.now() - t0 > REPORTS_DAYS_KEEP * 86400000) fs.unlinkSync(path.join(DATA_DIR, f));
    }
  } catch (e) {}
}
const MANIFEST_FILE = path.join(__dirname, 'manifest.json');
/* 1.7.171 设备清除核心实现（详见 /api/devices/remove 与 /api/devices/purge 路由） */
function purgeDevices(opts) {
  opts = opts || {};
  const all = opts.all === true;
  const testOnly = opts.test === true;
  const days = Number(opts.days) > 0 ? Number(opts.days) : 0;
  const idSet = new Set((Array.isArray(opts.ids) ? opts.ids : []).map((x) => String(x || '').trim()).filter(Boolean));
  const now = Date.now();
  /* 收集每台设备最后活跃时间（devices.jsonl 台账 + 内存上报） */
  const lastAt = {};
  try {
    for (const line of fs.readFileSync(path.join(DATA_DIR, 'devices.jsonl'), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); const id = String(r.deviceId || r.id || ''); if (!id) continue; const at = Number(r.at) || 0; if (!lastAt[id] || at > lastAt[id]) lastAt[id] = at; } catch (e) {}
    }
  } catch (e) {}
  for (const x of reports) {
    const id = String(x.deviceId || x.device || ''); if (!id) continue;
    const at = Number(x.receivedAt) || 0; if (!lastAt[id] || at > lastAt[id]) lastAt[id] = at;
  }
  if (!idSet.size) {
    const TEST_RE = /^(verify-|baseline-|harmony-pc$|unknown-unknown-|dev-|selftest|tmp-|test-|ua-auto)/i;
    for (const id of Object.keys(lastAt)) {
      if (all) { idSet.add(id); continue; }
      if (testOnly) { if (TEST_RE.test(id)) idSet.add(id); continue; }
      if (days > 0 && now - (lastAt[id] || 0) > days * 86400000) idSet.add(id);
    }
  }
  if (!idSet.size) {
    return { ok: false, error: all ? '台账里没有设备' : (testOnly ? '没有测试/内测设备可清' : (days > 0 ? ('没有 ' + days + ' 天未上报的设备') : '没有要清除的设备')) };
  }
  const ids = [...idSet];
  /* 1) 内存 reports */
  let removedReports = 0;
  for (let i = reports.length - 1; i >= 0; i--) {
    if (idSet.has(String(reports[i].deviceId || reports[i].device || ''))) { reports.splice(i, 1); removedReports += 1; }
  }
  /* 2) 上报文件（reports-YYYY-MM-DD.jsonl / reports.jsonl）：逐行过滤后回写 */
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!/^reports(-\d{4}-\d{2}-\d{2})?\.jsonl$/.test(f)) continue;
      const p = path.join(DATA_DIR, f);
      let lines = [];
      try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) { continue; }
      const keep = lines.filter((l) => { try { const r = JSON.parse(l); return !idSet.has(String(r.deviceId || r.device || '')); } catch (e) { return true; } });
      if (keep.length !== lines.length) fs.writeFileSync(p, keep.join('\n') + (keep.length ? '\n' : ''), 'utf8');
    }
  } catch (e) {}
  /* 3) 设备台账 devices.jsonl */
  let removedLedger = 0;
  try {
    const p = path.join(DATA_DIR, 'devices.jsonl');
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
    const keep = [];
    for (const l of lines) {
      let drop = false;
      try { const r = JSON.parse(l); drop = idSet.has(String(r.deviceId || r.id || '')); } catch (e) {}
      if (drop) removedLedger += 1; else keep.push(l);
    }
    if (keep.length !== lines.length) fs.writeFileSync(p, keep.join('\n') + (keep.length ? '\n' : ''), 'utf8');
  } catch (e) {}
  /* 4) 客户备注 device-notes.json（扁平 map：deviceId -> 备注） */
  try {
    const np = path.join(DATA_DIR, 'device-notes.json');
    const m = JSON.parse(fs.readFileSync(np, 'utf8')) || {};
    let ch = false;
    for (const id of ids) { if (Object.prototype.hasOwnProperty.call(m, id)) { delete m[id]; ch = true; } }
    if (ch) fs.writeFileSync(np, JSON.stringify(m, null, 2) + '\n', 'utf8');
  } catch (e) {}
  /* 5) 重算设备优化快照，让 /api/devices 立即反映 */
  try { deviceOptimizer.run(); } catch (e) {}
  return { ok: true, cleared: ids.length, removedReports: removedReports, removedLedger: removedLedger, ids: ids.slice(0, 20) };
}

/* 1.7.171 设备台账自动归档：超过 N 天（默认 30）没上报的设备的台账行挪进 devices-archive.jsonl，
   不做硬删（留档可追溯）；服务启动后 + 每 6 小时自动跑一次，台账不再无限膨胀。 */
function archiveStaleDevices(days) {
  const keepDays = Number(days) > 0 ? Number(days) : 30;
  const now = Date.now();
  const p = path.join(DATA_DIR, 'devices.jsonl');
  let lines = [];
  try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) { return { ok: true, archived: 0, remaining: 0 }; }
  const lastAt = {};
  for (const l of lines) { try { const r = JSON.parse(l); const id = String(r.deviceId || r.id || ''); if (!id) continue; const at = Number(r.at) || 0; if (!lastAt[id] || at > lastAt[id]) lastAt[id] = at; } catch (e) {} }
  const stale = new Set();
  for (const id of Object.keys(lastAt)) { if (now - (lastAt[id] || 0) > keepDays * 86400000) stale.add(id); }
  if (!stale.size) return { ok: true, archived: 0, remaining: Object.keys(lastAt).length };
  const keep = [], arch = [];
  for (const l of lines) {
    let id = '';
    try { const r = JSON.parse(l); id = String(r.deviceId || r.id || ''); } catch (e) {}
    if (id && stale.has(id)) arch.push(l); else keep.push(l);
  }
  try {
    fs.appendFileSync(path.join(DATA_DIR, 'devices-archive.jsonl'), arch.join('\n') + '\n', 'utf8');
    fs.writeFileSync(p, keep.join('\n') + (keep.length ? '\n' : ''), 'utf8');
  } catch (e) { return { ok: false, error: String((e && e.message) || e), archived: 0 }; }
  try { deviceOptimizer.run(); } catch (e) {}
  return { ok: true, archivedDevices: stale.size, archivedLines: arch.length, remainingDevices: Object.keys(lastAt).length - stale.size };
}
/* 1.7.172 归档恢复：把 devices-archive.jsonl 里「台账里已经没有」的设备挪回 devices.jsonl（误归档/客户又回来了可救回） */
function restoreArchivedDevices(opts) {
  opts = opts || {};
  const p = path.join(DATA_DIR, 'devices.jsonl');
  const ap = path.join(DATA_DIR, 'devices-archive.jsonl');
  let archLines = [];
  try { archLines = fs.readFileSync(ap, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) { return { ok: true, restored: 0, archivedLeft: 0 }; }
  if (!archLines.length) return { ok: true, restored: 0, archivedLeft: 0 };
  let curLines = [];
  try { curLines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) {}
  const have = new Set();
  for (const l of curLines) { try { const r = JSON.parse(l); have.add(String(r.deviceId || r.id || '')); } catch (e) {} }
  const want = (opts.ids && opts.ids.length) ? new Set(opts.ids.map(String)) : null;
  const moved = [], left = [];
  for (const l of archLines) {
    let id = '';
    try { const r = JSON.parse(l); id = String(r.deviceId || r.id || ''); } catch (e) {}
    if (id && !have.has(id) && (!want || want.has(id))) { moved.push(l); have.add(id); } else left.push(l);
  }
  if (!moved.length) return { ok: true, restored: 0, archivedLeft: left.length };
  try {
    fs.writeFileSync(p, (curLines.concat(moved)).join('\n') + '\n', 'utf8');
    fs.writeFileSync(ap, left.length ? (left.join('\n') + '\n') : '', 'utf8');
  } catch (e) { return { ok: false, error: String((e && e.message) || e), restored: 0 }; }
  try { deviceOptimizer.run(); } catch (e) {}
  return { ok: true, restored: moved.length - 0, archivedLeft: left.length };
}

const FEATURES_FILE = path.join(__dirname, '..', 'features', 'manifest.json');
const PRESETS_FILE = path.join(__dirname, '..', 'features', 'presets.json');
const FEEDBACK_FILE = path.join(DATA_DIR, 'feedback.jsonl');            // 自动反馈通道（深开鸿端回传 + 中枢自动反馈）
const LATEST_GOVERN_FILE = path.join(DATA_DIR, 'latest_govern.json');   // 接收所有最终成品：本轮治理全部产出快照
function readPresets() { try { return JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8')); } catch (e) { return []; } }

const reports = [];
const feedbacks = [];
let writable = true;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { writable = false; }
if (writable) {
  try {
    loadRecentReports().forEach((r) => reports.push(r));
  } catch (e) { writable = false; }
  try {
    if (fs.existsSync(FEEDBACK_FILE)) {
      fs.readFileSync(FEEDBACK_FILE, 'utf8').split('\n').filter(Boolean).slice(-MAX_KEEP)
        .forEach((l) => { try { feedbacks.push(JSON.parse(l)); } catch (e) {} });
    }
  } catch (e) {}
}

const rate = new Map();
function limited(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const cur = rate.get(key);
  if (!cur || now > cur.reset) { rate.set(key, { count: 1, reset: now + 60000 }); return false; }
  cur.count += 1;
  return cur.count > 60;
}

/* 只为本机页面放行跨源：任意外部网页都不允许读写本地中枢（防 CSRF / 本地接口被滥用）。
   回环来源（127.0.0.1 / localhost）回显 Origin，其余来源不下发 CORS 头，浏览器即拦截。 */
/* 来源放行：本机回环始终放行；其余来源需命中开发端配置的接口域名白名单。
   未在白名单内的外部网页不下发 CORS 头，浏览器即拦截（防 CSRF / 本地接口被滥用）。 */
function cors(res) {
  let origin = '';
  try { origin = String((res.req && res.req.headers && res.req.headers.origin) || ''); } catch (e) {}
  /* 开鸿 HAP 的页面是从 rawfile 加载的，Origin 恒为字符串 "null"（不是空值）。
     以前只放行回环和白名单，null 一律不下发 CORS 头，ARKWEB 直接按 CORS 拦掉，
     表现就是设备上永远「部分云端内容未同步」（日志里 "from origin 'null' has been blocked"）。
     平安口径：null 只给开鸿端页面用，且数据接口仍然要口令，没口令只能读到 /health。 */
  const isAppLocal = origin === 'null';
  const ok = isAppLocal || opsConfig.origins.isAllowed(origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  /* 开鸿 ArkWeb：fetch 带 cache:'no-store' 时预检会多要一个名为 cache 的请求头，
     不放行就整条请求被 CORS 拦成 Failed to fetch（设备上表现为口令验证永远失败）。 */
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-KH-Token, X-KH-Fix-Token, X-KH-Access-Token, X-KH-Diag-Key, cache, Cache-Control, Pragma');
  /* Chromium 私有网络访问（Private Network Access）：页面在回环/本地空间（设备上的资源页 Origin 为 null）
     去请求局域网地址（192.168.x / 10.x）时，预检会带 Access-Control-Request-Private-Network: true，
     服务端不回这个头，浏览器直接把请求拦成 Failed to fetch —— 表现为「局域网中枢明明通着，
     设备却找不到，只能走公网」。只对明确要求的预检回，不额外放宽。 */
  try {
    if (String(res.req.headers['access-control-request-private-network'] || '') === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  } catch (e) {}
  res.setHeader('Access-Control-Max-Age', '86400');
  if (ok) res.setHeader('Access-Control-Allow-Origin', isAppLocal ? 'null' : origin);
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function clip(v, n) { return String(v === undefined || v === null ? '' : v).slice(0, n); }

/* 内置片库快照（1.7.161）：裁剪成与 HAP 包内 seed 完全同格式，供设备在线自更新。
   9 MB 原始库每次都解析太贵（约 200ms），按「文件 + mtime + size」缓存，
   采集/追更改了库文件后自动失效重建。 */
let _vodSeedCache = { key: '', text: null, gz: null, tag: '', count: 0 };
function vodSeedPayload() {
  const cands = [path.join(__dirname, 'data', 'vod.jsonl'), path.join(__dirname, 'seed', 'vod.jsonl')];
  let src = '', st = null;
  for (const f of cands) {
    try { const s = fs.statSync(f); if (s.size > 0) { src = f; st = s; break; } } catch (e) {}
  }
  if (!src) return null;
  const key = src + '|' + st.mtimeMs + '|' + st.size;
  if (_vodSeedCache.key === key) return _vodSeedCache;
  let lines = [];
  try { lines = fs.readFileSync(src, 'utf8').split(/\r?\n/); } catch (e) { return null; }
  const out = [];
  for (const ln of lines) {
    const t = ln.trim();
    if (!t) continue;
    let r = null;
    try { r = JSON.parse(t); } catch (e) { continue; }
    if (!r || r.enabled === false || !r.title) continue;
    const u = (typeof r.urls === 'string' && r.urls)
      ? r.urls
      : (Array.isArray(r.urls) ? r.urls[0] : (r.url || ''));
    if (!u) continue;
    out.push(JSON.stringify({
      id: r.id || '', title: r.title, category: r.category || '',
      subtitle: r.subtitle || '', urls: u, format: r.format || '',
      cover: r.cover || '', rating: r.rating, addedAt: r.addedAt
    }));
  }
  const text = Buffer.from(out.join('\n') + '\n', 'utf8');
  _vodSeedCache = {
    key: key,
    text: text,
    gz: zlib.gzipSync(text, { level: 6 }),
    tag: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16),
    count: out.length
  };
  return _vodSeedCache;
}

/* 开发端子页面（维护决策 / 功能追踪 / 开关台 / 站点管理）统一注入返回条。
   这些页从主看板右下角入口点进来，原本只能靠浏览器后退返回，容易被困住。 */
function withAdminBack(html) {
  /* 顶栏一条到底：返回 + 当前页名 + 面板直达下拉 + 刷新 + 口令 + 影视页。
     之前只能「回看板再点进去」，13 页之间来回要跑两趟；现在一格下拉直达，
     口径也统一了（同一套按钮、同一套颜色），窄屏自动换行不挤成一坨。 */
  const ADMIN_NAV = [
    ['/admin', '🗂 运维看板'],
    ['/admin/build', '🚀 发版流水线'],
    ['/admin/release', '📦 发布与运维'],
    ['/admin/metrics', '📈 数据与体积'],
    ['/admin/alerts', '🔔 告警中心'],
    ['/admin/quality', '✅ 质量门禁'],
    ['/admin/extras', '🧩 开关台'],
    ['/admin/config-center', '🎛 远端配置'],
    ['/admin/features', '🧩 功能追踪'],
    ['/admin/sites', '🌐 平台条目'],
    ['/admin/catalog', '🎬 条目体检'],
    ['/admin/devices', '📱 设备能力表'],
    ['/admin/ops', '🧹 运维台账与告警'],
    ['/admin/hotpatch', '🔥 热补丁'],
    ['/admin/ai-code', '🤖 AI 改源码'],
    ['/admin/insights', '📊 维护决策'],
    ['/admin/selfupdate', '🔄 自更新']
  ];
  const navOpts = ADMIN_NAV.map((x) => '<option value="' + x[0] + '">' + x[1] + '</option>').join('');
  const pill = 'display:inline-block;padding:6px 13px;border-radius:16px;text-decoration:none;'
    + 'font:13px/1.4 sans-serif;border:1px solid #1E3450;background:#12233B;color:#9CC5FF;white-space:nowrap';
  const bar = '<div id="khAdminBar" style="position:sticky;top:0;z-index:99999;margin:-22px -22px 16px;padding:9px 18px;'
    + 'background:#0B1622F2;border-bottom:1px solid #1E3450;display:flex;gap:8px;align-items:center;'
    + 'flex-wrap:wrap;backdrop-filter:blur(6px)">'
    + '<a href="/admin" title="Alt+← 也能回看板" style="' + pill + ';background:#1B3A5B;color:#CFE3FF;border-color:#2A4E77">← 返回运维看板</a>'
    + '<span id="khCurPage" style="font:600 13px/1.4 sans-serif;color:#E8F1FF;white-space:nowrap">开发端面板</span>'
    + '<select id="khNavSel" title="在面板之间直接切换，不用绕回看板" style="max-width:186px;padding:5px 8px;'
    + 'border-radius:10px;background:#12233B;color:#9CC5FF;border:1px solid #1E3450;font:12.5px/1.4 sans-serif">' + navOpts + '</select>'
    + '<a href="#" onclick="location.reload();return false" title="重新拉取本页数据" style="' + pill + '">⟳ 刷新</a>'
    + '<a href="#" onclick="khSetToken();return false" style="' + pill + '">🔑 中枢口令</a>'
    + '<a href="/index.html" style="' + pill + '">🎬 影视页</a>'
    + '</div>';
  const navScript = '<script>(function(){'
    /* 少数子页 body 没设 padding，注入条用的是 -22px 负边距贴顶，会顶出屏外；
       这里先补齐同样的 22px 内边距，让 13 页的顶栏位置与宽度一致。 */
    + 'try{var st=getComputedStyle(document.body);if(parseFloat(st.paddingTop)<16){'
    + 'document.body.style.paddingTop="22px";document.body.style.paddingLeft="22px";'
    + 'document.body.style.paddingRight="22px";}}catch(e){}'
    + 'var p=location.pathname.replace(/\\/$/,"");'
    + 'var s=document.getElementById("khNavSel"),c=document.getElementById("khCurPage");if(!s)return;'
    + 'var hit=[].slice.call(s.options).filter(function(o){return o.value===p})[0];'
    + 'if(hit){s.value=hit.value;if(c)c.textContent=hit.textContent;}'
    + 's.onchange=function(){if(this.value)location.href=this.value;};'
    + 'if(document.addEventListener)document.addEventListener("keydown",function(e){if(e.altKey&&e.key==="ArrowLeft"){location.href="/admin";}});'
    + '})();</script>';
  /* 关键：子页面原来只注入了返回条，没有注入口令——
     一旦中枢开了访问口令，这些页自己发的 /api 请求全是 401，界面只会一直「加载中」。
     这里统一补上：① 所有 fetch 自动带 X-KH-Access-Token；② 支持 ?token= 直达写入；
     ③ 顶栏「中枢口令」按钮可一键从本机取口令/改写。桌面端存 kh_access_token，
     浏览器里存 khAccessToken，两个都读，避免同一个口令两套键对不上。 */
  const tokenScript = '<script>(function(){'
    /* 1.7.210：Electron 里 window.prompt 不可用（抛 "prompt() is not supported."），
       运维页原来 10 处 prompt 全会在开发端点爆，且异常被外层 catch 吞成「诊断失败」。
       这里给页面一个自绘输入浮层 khAsk(msg, def, multi) → Promise<string|null>，全站可用。 */
    + 'window.khAsk=function(msg,def,multi){return new Promise(function(res){'
    + 'var w=document.createElement("div");w.style.cssText="position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.55);z-index:2147483000;display:flex;align-items:center;justify-content:center";'
    + 'var b=document.createElement("div");b.style.cssText="background:#151A24;color:#E6EAF2;border:1px solid #2B3446;border-radius:10px;padding:16px;min-width:420px;max-width:82vw;box-shadow:0 12px 40px rgba(0,0,0,.5);font:13px/1.6 system-ui,sans-serif";'
    + 'var t=document.createElement("div");t.textContent=msg||"";t.style.cssText="white-space:pre-wrap;margin-bottom:10px;max-height:52vh;overflow:auto";'
    + 'var i=multi?document.createElement("textarea"):document.createElement("input");i.value=(def==null?"":String(def));'
    + 'i.style.cssText="width:100%;box-sizing:border-box;background:#0D1117;color:#E6EAF2;border:1px solid #33415C;border-radius:6px;padding:8px"+(multi?";height:210px;font-family:ui-monospace,Consolas,monospace":";font-size:13px");'
    + 'var row=document.createElement("div");row.style.cssText="display:flex;gap:8px;justify-content:flex-end;margin-top:12px";'
    + 'function done(v){try{document.body.removeChild(w)}catch(e){}res(v)}'
    + 'var ok=document.createElement("button");ok.textContent="确定";ok.style.cssText="padding:6px 16px";ok.onclick=function(){done(i.value)};'
    + 'var no=document.createElement("button");no.textContent="取消";no.style.cssText="padding:6px 16px";no.onclick=function(){done(null)};'
    + 'i.onkeydown=function(e){if(e.key==="Escape"){done(null)}else if(e.key==="Enter"&&!multi){done(i.value)}};'
    + 'row.appendChild(no);row.appendChild(ok);b.appendChild(t);b.appendChild(i);b.appendChild(row);w.appendChild(b);document.body.appendChild(w);'
    + 'setTimeout(function(){try{i.focus();if(i.select)i.select()}catch(e){}},30);})};'
    + 'function T(){try{return localStorage.getItem("khAccessToken")||localStorage.getItem("kh_access_token")||""}catch(e){return ""}}'
    + 'var _f=window.fetch?window.fetch.bind(window):null;'
    + 'if(_f){window.fetch=function(u,o){o=o||{};var t=T();if(t){var h=o.headers;'
    + 'if(!h||typeof h.append!=="function"){o.headers=Object.assign({},(h&&typeof h==="object")?h:{},{"X-KH-Access-Token":t})}}'
    + 'return _f(u,o)}}'
    + 'try{var q=new URLSearchParams(location.search).get("token");if(q){localStorage.setItem("khAccessToken",q)}}catch(e){}'
    + 'window.khSetToken=function(){var cur=T();fetch("/api/dev/access-token",{cache:"no-store"})'
    + '.then(function(r){return r.ok?r.json():null}).then(function(d){var tok=(d&&d.token)||"";'
    + 'window.khAsk("中枢访问口令（本机已自动填入并复制；局域网/深开鸿设备填这一串）：\\n"+tok+"\\n\\n留空=清空口令。",cur||tok).then(function(v){'
    + 'if(v===null)return;try{localStorage.setItem("khAccessToken",v)}catch(e){}location.reload();});})'
    + '.catch(function(){window.khAsk("填写中枢访问口令（未开启口令时留空即可）：",cur).then(function(v){'
    + 'if(v===null)return;try{localStorage.setItem("khAccessToken",v)}catch(e){}location.reload();});})};'
    + '})();</script>';
  return String(html)
    .replace(/<head(\s[^>]*)?>/i, (m) => m + tokenScript)
    .replace(/<body(\s[^>]*)?>/i, (m) => m + bar + navScript);
}
function cleanIssue(x) {
  return {
    kind: clip(x && x.kind, 16), sev: clip(x && x.sev, 8), code: clip(x && x.code, 20),
    msg: clip(x && x.msg, 240), n: Math.min(9999, Number((x && x.n) || 1) || 1),
    ts: Number((x && x.ts) || Date.now()), view: clip(x && x.view, 20), host: clip(x && x.host, 80),
    ver: clip(x && x.ver, 12), plat: clip(x && x.plat, 10),
    firstTs: Number((x && (x.firstTs || x.ts)) || 0), lastTs: Number((x && (x.lastTs || x.ts)) || 0),
    lv: Math.max(0, Number((x && x.lv) || 0)), live: !!(x && x.live), buf: Math.max(0, Number((x && x.buf) || 0))
  };
}
function cleanReport(r) {
  const s = r.summary || {};
  /* 1.7.163：硬件画像 / 编解码能力 / 安全模式，随报告一起落库（都做白名单 + 长度收敛，
     不接受任意嵌套对象，避免报告体积被撑爆）。老客户端不带这些字段时为 null。 */
  const hwIn = (r.hw && typeof r.hw === 'object') ? r.hw : null;
  const hw = hwIn ? {
    cores: Number(hwIn.cores) || 0, memGB: Number(hwIn.memGB) || 0, dpr: Number(hwIn.dpr) || 0,
    screen: clip(hwIn.screen, 16), platform: clip(hwIn.platform, 32), arch: clip(hwIn.arch, 16),
    os: clip(hwIn.os, 32), brand: clip(hwIn.brand, 32), model: clip(hwIn.model, 48),
    modelRaw: clip(hwIn.modelRaw, 48), board: clip(hwIn.board, 32), serial: clip(hwIn.serial, 32)
  } : null;
  let codec = null;
  if (r.codec && typeof r.codec === 'object') {
    codec = {};
    let n = 0;
    for (const k of Object.keys(r.codec)) {
      if (n++ >= 12) break;
      codec[String(k).slice(0, 16)] = clip(r.codec[k], 16);
    }
    if (!Object.keys(codec).length) codec = null;
  }
  const envIn = (r.env && typeof r.env === 'object') ? r.env : null;
  const env = envIn ? {
    gpuCompat: !!envIn.gpuCompat, softGpu: !!envIn.softGpu, dataWritable: envIn.dataWritable !== false,
    port: Number(envIn.port) || 0, freeDiskMB: Number(envIn.freeDiskMB) || 0
  } : null;
  return {
    id: crypto.createHash('sha1').update(clip(r.deviceId, 48) + '|' + clip(r.sentAt, 24)).digest('hex').slice(0, 16),
    deviceId: clip(r.deviceId, 48), version: clip(r.version, 20), device: clip(r.device, 140),
    edition: clip(r.edition, 8), customer: clip(r.customer, 40),
    sentAt: Number(r.sentAt) || Date.now(), receivedAt: Date.now(),
    safeMode: !!r.safeMode, hw: hw, codec: codec, env: env,
    summary: {
      total: Number(s.total) || 0, day: Number(s.day) || 0, channels: Number(s.channels) || 0,
      platforms: Number(s.platforms) || 0, manifest: Number(s.manifest) || 0, good: Number(s.good) || 0, bad: Number(s.bad) || 0
    },
    issues: (Array.isArray(r.issues) ? r.issues : []).slice(0, 80).map(cleanIssue)
  };
}
function deviceNotes() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'device-notes.json'), 'utf8'));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) { return {}; }
}
function readBody(req, cb) {
  let size = 0; const chunks = []; let done = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { done = true; cb(null); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => { if (!done) { done = true; cb(Buffer.concat(chunks).toString('utf8')); } });
  req.on('error', () => { if (!done) { done = true; cb(null); } });
}
/* 大体积请求体（整机快照恢复这类整包上传）：上限单独给，不复用 128KB 的常规口径 */
function readBigBody(req, max, cb) {
  let size = 0; const chunks = []; let done = false;
  function once(v) { if (!done) { done = true; cb(v); } }
  req.on('data', (c) => {
    size += c.length;
    if (size > max) { once(null); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => once(Buffer.concat(chunks).toString('utf8')));
  req.on('error', () => once(null));
}
function readClosure() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'report-closure.json'), 'utf8')); } catch (e) { return null; }
}
/* 二进制请求体（设备诊断包上传）：必须按 Buffer 收。用 readBigBody 走 utf8 会把 zip 里的
   非 UTF-8 字节替换成 U+FFFD，包直接损坏且解压报错——这类静默损坏最难查。 */
function readBufBody(req, max, cb) {
  let size = 0; const chunks = []; let done = false;
  function once(v) { if (!done) { done = true; cb(v); } }
  req.on('data', (c) => {
    size += c.length;
    if (size > max) { once(null); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => once(Buffer.concat(chunks)));
  req.on('error', () => once(null));
}

/* ---------------- 设备诊断包落盘（1.7.146） ----------------
   客户点「导出诊断包」只会在自己桌面生成一个 zip，得靠微信/邮件发过来——你不会知道他点没点，
   他也不一定找得到文件。这里给出接收端：设备把 zip POST 上来，按 deviceId 归档，
   单设备留最近 5 份、超 3 天清掉，面板可直接下载。时间/体积/来源都记 index.jsonl。 */
const DIAG_DIR = path.join(DATA_DIR, 'logs', 'diag');
const DIAG_MAX_BYTES = 12 * 1024 * 1024;
const DIAG_KEEP_DAYS = 3;
const DIAG_KEEP_PER_DEVICE = 5;
function safeDevId(s) {
  const t = String(s || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
  return t && t !== '.' && t !== '..' ? t : 'unknown';
}
function pruneDiagPacks() {
  let dirs = [];
  try { dirs = fs.readdirSync(DIAG_DIR, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name); } catch (e) { return 0; }
  let removed = 0;
  const now = Date.now();
  dirs.forEach((dev) => {
    const d = path.join(DIAG_DIR, dev);
    let files = [];
    try {
      /* 1.7.148：设备端（HAP）发的是纯文本诊断，没有 zip 能力；清理时两种一起算 */
      files = fs.readdirSync(d).filter((f) => /\.(zip|txt)$/i.test(f))
        .map((f) => { const st = fs.statSync(path.join(d, f)); return { f: f, t: st.mtimeMs }; })
        .sort((a, b) => b.t - a.t);
    } catch (e) { return; }
    files.forEach((it, i) => {
      if (i >= DIAG_KEEP_PER_DEVICE || now - it.t > DIAG_KEEP_DAYS * 86400000) {
        try { fs.unlinkSync(path.join(d, it.f)); removed += 1; } catch (e) {}
      }
    });
  });
  return removed;
}
function saveDiagPack(dev, ver, buf, arch) {
  try {
    const d = path.join(DIAG_DIR, dev);
    fs.mkdirSync(d, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    /* 架构进文件名：同一客户名下常有 x64 / ARM64 两种机器，混在一起后面没法按问题归类 */
    const archTag = String(arch || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24);
    const name = stamp + '_' + (ver || 'noversion') + '_' + (archTag || 'unknown') + '.zip';
    fs.writeFileSync(path.join(d, name), buf);
    try {
      fs.appendFile(path.join(DIAG_DIR, 'index.jsonl'),
        JSON.stringify({ at: new Date().toISOString(), deviceId: dev, version: ver || null, arch: archTag || null, file: dev + '/' + name, bytes: buf.length }) + '\n',
        function () {});
    } catch (e) {}
    const pruned = pruneDiagPacks();
    console.log('[诊断包] 已收 ' + dev + ' / ' + name + ' · ' + buf.length + ' B' + (pruned ? ' · 清理 ' + pruned + ' 份过期' : ''));
    return { ok: true, deviceId: dev, file: name, bytes: buf.length, keepPerDevice: DIAG_KEEP_PER_DEVICE, keepDays: DIAG_KEEP_DAYS };
  } catch (e) { return { ok: false, error: '写入失败：' + (e && e.message) }; }
}
function listDiagPacks(dev) {
  const out = [];
  let dirs = [];
  try {
    dirs = dev ? [safeDevId(dev)]
      : fs.readdirSync(DIAG_DIR, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name);
  } catch (e) { return out; }
  dirs.forEach((d0) => {
    const d = path.join(DIAG_DIR, d0);
    try {
      fs.readdirSync(d).filter((f) => /\.(zip|txt)$/i.test(f)).forEach((f) => {
        const st = fs.statSync(path.join(d, f));
        /* 文件名形如 <时间>_<版本>_<架构>.zip（设备端是 .txt），架构单独取出便于按机器类型筛选 */
        const seg = f.replace(/\.(zip|txt)$/i, '').split('_');
        out.push({ deviceId: d0, name: f, bytes: st.size, at: new Date(st.mtimeMs).toISOString(),
          kind: /\.txt$/i.test(f) ? 'text' : 'zip',
          /* 新命名固定三段 <时间>_<版本>_<架构>；旧的两段式 <时间>_<架构> 也兼容 */
          arch: seg.length >= 3 ? (seg[2] || null) : (seg.length === 2 ? (seg[1] || null) : null),
          url: '/api/diag/file?device=' + encodeURIComponent(d0) + '&name=' + encodeURIComponent(f) });
      });
    } catch (e) {}
  });
  out.sort((a, b) => (a.at < b.at ? 1 : -1));
  return out;
}
function diagDeviceList() {
  try { return fs.readdirSync(DIAG_DIR, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name); } catch (e) { return []; }
}
/* 实时诊断页：每次打开/刷新都现算一遍，不是静态快照（按 F5 才有新数据） */
function diagTodayStats() {
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const dayKey = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const packs = listDiagPacks('');
  const dayOf = (iso) => { const d = new Date(iso); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const today = packs.filter((p) => dayOf(p.at) === dayKey);
  const gap = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  return {
    day: dayKey,
    devices: [...new Set(today.map((p) => p.deviceId))].length,
    packs: today.length,
    devices30d: [...new Set(packs.filter((p) => Date.now() - new Date(p.at).getTime() < 30 * 864e5).map((p) => p.deviceId))].length,
    totalPacks: packs.length
  };
}
function diagViewHtml() {
  const st = diagTodayStats();
  const packs = listDiagPacks('').slice(0, 30);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rows = packs.map((p) =>
    '<tr><td>' + esc(p.deviceId) + '</td><td>' + esc(p.arch || '-') + '</td><td>' + (p.bytes / 1024).toFixed(1) + ' KB</td>' +
    '<td>' + esc(new Date(p.at).toLocaleString('zh-CN', { hour12: false })) + '</td>' +
    '<td><a href="' + esc(p.url) + '" target="_blank">下载</a></td></tr>').join('')
    || '<tr><td colspan="5" class="muted">还没有回传</td></tr>';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>鸿汇影 · 回传日志</title><style>' +
    'body{margin:0;padding:24px;background:#0f1115;color:#d7dce5;font:14px/1.6 -apple-system,"Segoe UI",sans-serif}' +
    'h1{font-size:19px;margin:0 0 4px}p.sub{color:#8b94a5;margin:0 0 18px;font-size:13px}' +
    '.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:20px}.c{background:#171a21;border:1px solid #242a35;border-radius:10px;padding:12px 18px;min-width:110px}' +
    '.c b{display:block;font-size:24px;color:#6ea8ff;line-height:1.2}.c span{font-size:12px;color:#8b94a5}' +
    'table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:9px 8px;border-bottom:1px solid #20262f}' +
    'th{color:#8b94a5;font-weight:500;font-size:12px}a{color:#6ea8ff;text-decoration:none}.muted{color:#8b94a5}' +
    '.foot{margin-top:16px;font-size:12px;color:#8b94a5}</style></head><body>' +
    '<h1>鸿汇影 · 回传日志</h1>' +
    '<p class="sub">本页每次刷新都重新统计（不是缓存快照）。设备/客户机打开应用后会自动回传，这里就能看到。</p>' +
    '<div class="cards"><div class="c"><b>' + st.devices + '</b><span>今日回传设备</span></div>' +
    '<div class="c"><b>' + st.packs + '</b><span>今日诊断包</span></div>' +
    '<div class="c"><b>' + st.devices30d + '</b><span>近 30 天设备</span></div>' +
    '<div class="c"><b>' + st.totalPacks + '</b><span>历史包总数</span></div></div>' +
    '<table><thead><tr><th>设备</th><th>架构</th><th>大小</th><th>时间</th><th>包</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<div class="foot">落盘目录：server\\data\\logs\\diag\\　·　按设备保留最近 5 份 / 3 天　·　本次生成：' +
    esc(new Date().toLocaleString('zh-CN', { hour12: false })) + '　·　刷新本页 = 重新统计</div>' +
    '</body></html>';
}
/* 诊断包收件箱页面：不依赖新版客户端，客户在设置页点「导出诊断包」拿到 zip，
   把 zip 拖到这个页面（或选文件）就直接落到中枢，省掉微信/邮件转手。 */
function diagInboxHtml() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>鸿汇影 · 诊断包</title><style>' +
    'body{margin:0;padding:24px;background:#0f1115;color:#d7dce5;font:14px/1.6 -apple-system,"Segoe UI",sans-serif}' +
    'h1{font-size:18px;margin:0 0 6px}p{color:#8b94a5;margin:0 0 18px}' +
    '.box{background:#171a21;border:1px solid #242a35;border-radius:10px;padding:16px;margin-bottom:18px}' +
    'label{display:block;font-size:12px;color:#8b94a5;margin-bottom:6px}' +
    'input[type=text]{width:100%;box-sizing:border-box;background:#0f1115;border:1px solid #2b3240;border-radius:8px;color:#d7dce5;padding:9px 11px;margin-bottom:12px}' +
    'button{background:#2f6bff;border:0;color:#fff;border-radius:8px;padding:9px 18px;cursor:pointer;font-size:14px}' +
    'button:hover{background:#3f7bff}#st{margin-top:12px;color:#79d39a;font-size:13px}' +
    'table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:9px 8px;border-bottom:1px solid #20262f}' +
    'th{color:#8b94a5;font-weight:500;font-size:12px}a{color:#6ea8ff;text-decoration:none}' +
    '</style></head><body>' +
    '<h1>鸿汇影 · 诊断包收集</h1>' +
    '<p>客户机「设置 → 导出诊断包」拿到 zip 后拖进下面的框；1.7.148 起客户端报障会自动回传，开鸿设备端回传的是纯文本（.txt）。单包上限 12 MB，中枢按设备留最近 5 份、3 天自动清理。</p>' +
    '<div class="box"><label>设备号 / 客户代号（可留空，留空记 unknown）</label>' +
    '<input type="text" id="dev" placeholder="例如 dev-mxlgfeiq-5gcv39 或 客户A">' +
    '<input type="file" id="f" accept=".zip"><div style="margin-top:12px"><button onclick="up()">上传到中枢</button></div>' +
    '<div id="st"></div></div>' +
    '<div id="list"></div>' +
    '<script>' +
    'function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}' +
    'function uaArch(){var u=navigator.userAgent||"";if(/arm64|aarch64/i.test(u))return "arm64";if(/WOW64|Win64|x64/i.test(u))return "x64";return "x86"}' +
    'function archOf(cb){try{if(navigator.userAgentData&&navigator.userAgentData.getHighEntropyValues){navigator.userAgentData.getHighEntropyValues(["architecture","bitness"]).then(function(v){var a=(v.architecture||"").toLowerCase();if(a==="x86"&&v.bitness==="64")a="x64";cb(a||uaArch())}).catch(function(){cb(uaArch())});return}}catch(e){}cb(uaArch())}' +
    'function up(){var f=document.getElementById("f").files[0];var st=document.getElementById("st");' +
    'if(!f){st.textContent="先选择一个 zip 文件";return;}' +
    'if(!/\\.zip$/i.test(f.name)){st.textContent="只收 .zip 诊断包";return;}' +
    'var dev=document.getElementById("dev").value.trim()||"unknown";' +
    'st.textContent="上传中… "+Math.round(f.size/1024)+" KB";' +
    'archOf(function(arch){fetch("/api/diag/upload?deviceId="+encodeURIComponent(dev)+"&arch="+encodeURIComponent(arch),{method:"POST",headers:{"Content-Type":"application/zip"},body:f})' +
    '.then(function(r){return r.json()}).then(function(d){st.textContent=d&&d.ok?("✅ 已收 "+d.file+" · "+d.bytes+" B"):("❌ "+((d&&d.error)||"上传失败"));load()})' +
    '.catch(function(e){st.textContent="❌ "+(e&&e.message||e)})})}' +
    'function load(){fetch("/api/diag/list",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){' +
    'var rows=(d.items||[]).map(function(x){return "<tr><td>"+esc(x.deviceId)+"</td><td>"+esc(x.arch||"-")+"</td><td>"+(x.kind==="text"?"📄 ":"🗜 ")+esc(x.name)+"</td><td>"+Math.round(x.bytes/1024)+" KB</td><td>"+esc(x.at).replace("T"," ").slice(0,19)+"</td><td><a href=\\""+esc(x.url)+"\\">下载</a></td></tr>"}).join("");' +
    'document.getElementById("list").innerHTML="<table><thead><tr><th>设备</th><th>架构</th><th>文件</th><th>大小</th><th>时间</th><th></th></tr></thead><tbody>"+(rows||"<tr><td colspan=6 style=\\"color:#6b7484\\">还没有收到诊断包</td></tr>")+"</tbody></table>"})}' +
    'load();</script></body></html>';
}
function stats() {
  const byKind = {}; const devices = {}; const fp = {}; const dayAgo = Date.now() - 86400000;
  let issues = 0, last24 = 0, routine = 0;
  for (const r of reports) {
    devices[r.deviceId] = 1;
    if (r.receivedAt >= dayAgo) last24 += 1;
    for (const it of r.issues) {
      /* 1.7.190e：启动同步失败（boot-*）是中枢临时不在线的瞬时态，单次/两次不计入统计。
         设备端已改成连续 3 次才上报，这里对存量记录兜一层，避免面板把「重启一次」看成故障。 */
      if (/^boot-/.test(String(it.code || '')) && (Number(it.n) || 1) < 3) continue;
      /* 1.7.190g：例行体检汇总（「自动体检：…」「手动体检：…」）只是状态汇报，不是故障。
         原来它们被算进「问题累计」，实测 99 条里占 76 条，把无音轨/编码不支持/入口不可达全淹了。
         现在单独计 routine，不计入 issues、不进排行、不进指纹。存量旧上报也一并兜住。 */
      if (it.kind === '自检' && /^(自动|手动)体检：/.test(String(it.msg || ''))) { routine += (it.n || 1); continue; }
      /* 「降权线路较多（N 条）」是同一台设备同一时刻的网络质量重复汇报（旧阈值 5，13 条降权属常态，
         实测同一句话重复 23 次），也不该算 23 个问题。设备端 1.7.190g 已把阈值提到 8 且 6 小时一次。 */
      if (it.kind === '自检' && /^降权线路较多/.test(String(it.msg || ''))) { routine += (it.n || 1); continue; }
      byKind[it.kind] = (byKind[it.kind] || 0) + (it.n || 1); issues += (it.n || 1);
      const k = [it.kind, it.code || '', it.view || '', it.host || '', it.ver || '', it.plat || '', String(it.msg || '').slice(0, 60)].join('|');
      const e = fp[k] || (fp[k] = { key: k, kind: it.kind, code: it.code || '', host: it.host || '',
        ver: it.ver || '', plat: it.plat || '',
        msg: String(it.msg || '').slice(0, 80), n: 0, devices: new Set(), firstSeen: 0, lastSeen: 0 });
      e.n += (it.n || 1);
      if (r.deviceId) e.devices.add(r.deviceId);
      const t0 = it.firstTs || it.ts || r.receivedAt || 0;
      if (t0 && (!e.firstSeen || t0 < e.firstSeen)) e.firstSeen = t0;
      const t1 = it.lastTs || it.ts || r.receivedAt || 0;
      if (t1 > e.lastSeen) e.lastSeen = t1;
    }
  }
  const top = Object.keys(byKind).map((k) => ({ kind: k, n: byKind[k] })).sort((a, b) => b.n - a.n).slice(0, 8);
  const fingerprints = Object.keys(fp).map((k) => {
    const e = fp[k];
    return { key: e.key, kind: e.kind, code: e.code, host: e.host, ver: e.ver || '', plat: e.plat || '',
      msg: e.msg, n: e.n, deviceCount: e.devices.size, firstSeen: e.firstSeen, lastSeen: e.lastSeen };
  }).sort((a, b) => b.n - a.n).slice(0, 30);
  /* 上报告警：单指纹影响设备数或次数超阈值，交给 /api/reports 与运维面板直接展示 */
  const alerts = fingerprints.filter((x) => (x.lastSeen >= dayAgo && (x.deviceCount >= 30 || x.n >= 500)))
    .map((x) => ({ level: x.deviceCount >= 60 ? 'critical' : 'warn', code: 'report-' + x.kind,
      detail: x.msg + ' · 设备 ' + x.deviceCount + ' / 次数 ' + x.n + (x.host ? ' · ' + x.host : ''),
      firstSeen: x.firstSeen, lastSeen: x.lastSeen }));
  return { reports: reports.length, devices: Object.keys(devices).length, issues, last24, routine, top,
    fingerprints, alerts, closure: readClosure(), writable };
}
function hostOf(u) { try { return new URL(u).hostname; } catch (e) { return ''; } }

/* ---------------- 实时更新清单 ---------------- */
function readManifest() {
  try { return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch (e) { return { sources: null, release: null, error: String(e && e.message || e) }; }
}
/* 清单预检（下发前先校验，坏清单不生效）：
   借鉴 Home Assistant「配置检查先于生效」——校验不过就回退到最近一份通过校验的备份，
   而不是把半截清单推给全部设备。返回 {ok, errs, from, v}。 */
function validateManifest(m) {
  const errs = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, errs: ['manifest 不是对象'] };
  const src = m.sources;
  if (!src || typeof src !== 'object') return { ok: false, errs: ['sources 缺失'] };
  if (!Array.isArray(src.channels)) errs.push('sources.channels 不是数组');
  else {
    if (src.channels.length > 400) errs.push('频道数超上限（' + src.channels.length + ' > 400）');
    let badCh = 0;
    src.channels.forEach(function (ch) {
      if (!ch || typeof ch.id !== 'string' || !ch.id) { badCh += 1; return; }
      const okUrl = Array.isArray(ch.sources) && ch.sources.some(function (s) {
        return s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url);
      });
      if (!okUrl) badCh += 1;
    });
    if (badCh) errs.push(badCh + ' 个频道缺 id 或无合法 http(s) 源地址');
  }
  if (Array.isArray(src.sites)) {
    if (src.sites.length > 400) errs.push('平台数超上限（' + src.sites.length + ' > 400）');
    let badSite = 0;
    src.sites.forEach(function (s) {
      if (!s || typeof s.name !== 'string' || !s.name || typeof s.url !== 'string' || !/^https?:\/\//i.test(s.url)) badSite += 1;
    });
    if (badSite) errs.push(badSite + ' 个平台缺名称或地址非法');
  }
  if (typeof src.v !== 'number' || !isFinite(src.v) || src.v <= 0) errs.push('sources.v 非法（' + String(src.v) + '）');
  return { ok: !errs.length, errs: errs.slice(0, 8) };
}
/* 找最近一份通过校验的清单备份：manifest.json.bak-* 里取 mtime 最新且校验通过的 */
function lastGoodManifestBackup() {
  try {
    const dir = path.dirname(MANIFEST_FILE);
    const base = path.basename(MANIFEST_FILE);
    const cands = fs.readdirSync(dir).filter(function (f) { return f.indexOf(base + '.bak') === 0; })
      .map(function (f) { const p = path.join(dir, f); return { p: p, m: fs.statSync(p).mtimeMs }; })
      .sort(function (a, b) { return b.m - a.m; });
    for (let i = 0; i < cands.length; i += 1) {
      try {
        const m = JSON.parse(fs.readFileSync(cands[i].p, 'utf8'));
        if (validateManifest(m).ok) return { m: m, file: cands[i].p };
      } catch (e) {}
    }
  } catch (e) {}
  return null;
}
function readFeatures() {
  try { return JSON.parse(fs.readFileSync(FEATURES_FILE, 'utf8')); } catch (e) { return []; }
}
function writeFeatures(list) {
  try { fs.writeFileSync(FEATURES_FILE, JSON.stringify(list, null, 2)); return true; } catch (e) { return false; }
}

/* ---------------- 功能版本 / 发版产物 / 中枢候选 ---------------- */
const FEATURE_STAMP_FILE = path.join(__dirname, 'feature-version.json');
function featureStamp() {
  const list = readFeatures();
  const m = readManifest();
  const lat = (m && m.release && m.release.latest) || {};
  const hash = crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16);
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(FEATURE_STAMP_FILE, 'utf8')); } catch (e) { /* 尚未发版 */ }
  return {
    versionName: lat.versionName || null,
    versionCode: lat.versionCode || null,
    publishedAt: lat.publishedAt || null,
    count: list.length,
    hash: hash,
    publishedHash: saved ? saved.hash : null,
    inSync: saved ? (saved.hash === hash && Number(saved.versionCode) === Number(lat.versionCode)) : null
  };
}
function releaseArtifacts() {
  const dirs = [path.join(__dirname, '..', 'dist'), path.join(__dirname, '..', 'updates')];
  for (const d of dirs) {
    const p = path.join(d, 'release.json');
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { /* 下一个候选 */ }
  }
  return null;
}
/* 自动批量下发清单：优先 dist/archs.json（postpack + build-archs 生成），
   打包精简环境用内置 updates/archs.json，二者都没有时按现有产物即时生成，
   保证 /api/batch 永远有可用的批量分发结果，不需要人工整理。 */
function batchManifest() {
  const dirs = [path.join(__dirname, '..', 'dist'), path.join(__dirname, '..', 'updates')];
  for (const d of dirs) {
    try { return JSON.parse(fs.readFileSync(path.join(d, 'archs.json'), 'utf8')); } catch (e) { /* 下一个候选 */ }
  }
  const art = releaseArtifacts() || {};
  const lat = (function () { try { return readManifest().release.latest; } catch (e) { return {}; } })() || {};
  const desktop = (art.artifacts && art.artifacts.desktop) || null;
  const out = {
    schema: 1, versionName: art.versionName || lat.versionName || null,
    versionCode: art.versionCode || lat.versionCode || null,
    generatedAt: new Date().toISOString(), generatedBy: 'realtime',
    archs: {}, hap: null, features: art.features || featureStamp()
  };
  ['x64', 'ia32', 'arm64'].forEach(a => {
    /* ia32：Electron 45 起官方不再发布 32 位 Windows 二进制，如实标 unsupported，不再假装回退 x64 */
    if (a === 'ia32') { out.archs[a] = { status: 'unsupported', note: 'Electron 45 起不再提供 32 位 Windows 二进制' }; return; }
    /* arm64：1.7.80 起与 x64 同为客户版产物（过同一套净化），实时兜底也要认它，别一缺清单就退回「回退 x64」 */
    if (a === 'arm64') {
      const ver = lat.versionName || art.versionName || '';
      const name = ver ? '鸿汇影桌面版 Setup ' + ver + '-arm64.exe' : '';
      const fp = name ? path.join(__dirname, '..', 'dist', name) : '';
      if (name && fs.existsSync(fp)) {
        out.archs[a] = { status: 'ready', customer: true, native: true, file: name, size: fs.statSync(fp).size,
          url: '/download/' + encodeURIComponent(name), note: 'ARM64 原生安装包（Windows on ARM）' };
        return;
      }
      out.archs[a] = { status: 'fallback', url: '/download/desktop-setup.exe?arch=arm64', fallbackTo: 'x64' };
      return;
    }
    out.archs[a] = a === 'x64' && desktop
      ? { status: 'ready', file: desktop.file, size: desktop.size, sha256: desktop.sha256, url: '/download/desktop-setup.exe' }
      : { status: 'fallback', url: '/download/desktop-setup.exe', fallbackTo: 'x64' };
  });
  if (art.artifacts && art.artifacts.hap) out.hap = Object.assign({ status: 'ready', url: '/download/honghub-harmony.hap' }, art.artifacts.hap);
  return out;
}
/* 下发成品清单：优先本次发版生成的 dist/delivery.json，其次随包内置的 updates/delivery.json，
   精简环境都没有时按现有产物即时生成 —— 保证任意设备来问都有可用通道。 */
function deliveryManifest() {
  const dirs = [path.join(__dirname, '..', 'dist'), path.join(__dirname, '..', 'updates')];
  for (const d of dirs) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(d, 'delivery.json'), 'utf8'));
      if (o && o.channels && o.memoryTiers) return o;
    } catch (e) { /* 下一个候选 */ }
  }
  return delivery.buildDelivery(batchManifest());
}
// 中枢自发现：/health 返回本机所有可达地址，设备端缓存后 IP 变化也能找回中枢
function hubAddresses() {
  const out = [];
  try {
    const nets = require('os').networkInterfaces();
    Object.keys(nets).forEach((k) => (nets[k] || []).forEach((a) => {
      if (a.family === 'IPv4' && !a.internal) out.push('http://' + a.address + ':' + PORT);
    }));
  } catch (e) { /* 忽略 */ }
  /* 局域网优先：设备端自动切换中枢时先拿 192.168/10/172 内网地址，Tailscale 100.x 放最后 */
  const score = (u) => {
    try {
      const h = new URL(u).hostname;
      if (/^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return 2;
      if (/^192\.168\./.test(h) || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return 0;
      return 1;
    } catch (e) { return 1; }
  };
  out.sort((a, b) => score(a) - score(b));
  return out.slice(0, 8);
}
// 更新包定位：项目 dist → 应用内置 updates → 桌面交付位置 → HAP 签名目录
function resolveDownload(file) {
  const home = require('os').homedir();
  const dirs = [
    path.join(__dirname, '..', 'dist'),
    path.join(__dirname, '..', 'updates'),
    path.join(home, 'Desktop'),
    path.join(home, 'Desktop', '新建文件夹 (6)', 'sign'),
    path.join(process.cwd(), 'dist')
  ];
  const aliases = [file];
  if (/\.hap$/i.test(file)) aliases.push('HongHubMovie.hap', 'honghub-harmony.hap');
  if (/\.sha256$/i.test(file)) aliases.push('HongHubMovie.hap.sha256', 'honghub-harmony.hap.sha256');
  for (const d of dirs) {
    for (const a of aliases) {
      const p = path.join(d, a);
      try { if (fs.statSync(p).isFile()) return p; } catch (e) { /* 该目录没有此文件 */ }
    }
    let names = [];
    try { names = fs.readdirSync(d); } catch (e) { continue; }
    let hit = null;
    if (file === 'desktop-setup.exe') {
      hit = names.filter((n) => /Setup.*\.exe$/i.test(n))
        .sort((a, b) => fs.statSync(path.join(d, b)).mtimeMs - fs.statSync(path.join(d, a)).mtimeMs)[0];
    } else if (/\.hap$/i.test(file)) {
      hit = names.filter((n) => /\.hap$/i.test(n))[0];
    }
    if (hit) return path.join(d, hit);
  }
  return null;
}

/* ---------------- 自动升级：本地没包就从镜像站现下现装 ----------------
   顺序：本机 dist/updates/桌面 有安装包 → 直接用；没有 → 读公网清单 desktopUrl
   下载到 updates/ → sha256 + 体积校验 → 再拉起安装向导。
   清单来源与更新检查同一条链（多源 mirrors 顺序重试），不另建一套配置。 */
const UPDATES_DIR = path.join(__dirname, '..', 'updates');

function manifestForInstall() {
  /* 显式指定下载地址（调试 / 灰度 / 指定版本时用，不影响正常链路） */
  if (process.env.KH_UPDATE_DOWNLOAD_URL) {
    return {
      downloadUrl: process.env.KH_UPDATE_DOWNLOAD_URL,
      desktopSha256: process.env.KH_UPDATE_SHA256 || null,
      desktopSize: Number(process.env.KH_UPDATE_SIZE) || 0,
      versionName: null, versionCode: null, source: 'env-override'
    };
  }
  try {
    const p = distribute.published();
    if (p && p.downloadUrl && /^https?:\/\//i.test(p.downloadUrl)) {
      return {
        downloadUrl: p.downloadUrl,
        desktopSha256: p.desktopSha256 || null,
        desktopSize: p.desktopSize || null,
        versionName: p.versionName || null,
        versionCode: p.versionCode || null,
        source: 'public-manifest'
      };
    }
  } catch (e) { /* 落到随包配置 */ }
  try {
    const c = distribute.config();
    if (c && c.enabled && c.desktopUrl) {
      return {
        downloadUrl: c.desktopUrl,
        desktopSha256: c.desktopSha256 || null,
        desktopSize: c.desktopSize || null,
        versionName: c.versionName || null,
        versionCode: c.versionCode || null,
        source: 'bundled-endpoint'
      };
    }
  } catch (e2) { /* 无配置 */ }
  return null;
}

/* 更新包候选列表（#158）：把"单一 downloadUrl"扩成按优先级的多源候选。
   顺序：显式 env → 清单里的绝对地址 → 各镜像（版本目录优先、旧路径兜底）→ 本机镜像站。
   清单给不出哈希时仍允许下载，此时只按体积闸校验，launchSetup 会再核一遍 SHA256。 */
function installCandidates(manIn) {
  const man = manIn || manifestForInstall() || {};
  let mirrors = [];
  try { mirrors = distribute.config().mirrors || []; } catch (e) { mirrors = []; }
  let lat = {};
  try { lat = readManifest().release.latest || {}; } catch (e) { lat = {}; }
  const list = updateSources.candidates({
    versionName: man.versionName || lat.versionName || '',
    mirrors,
    manifest: {
      desktopUrl: man.downloadUrl || null,
      desktopSha256: man.desktopSha256 || null,
      desktopSize: man.desktopSize || null,
      versionName: man.versionName || lat.versionName || null,
      versionCode: man.versionCode || lat.versionCode || null
    },
    envUrl: process.env.KH_UPDATE_DOWNLOAD_URL || '',
    envSha: process.env.KH_UPDATE_SHA256 || '',
    envSize: Number(process.env.KH_UPDATE_SIZE) || 0
  });
  /* 显式指定源时只试它：调试 / 灰度场景不该被兜底源悄悄换掉，失败要能一眼看到 */
  if (man.source === 'env-override') {
    const only = list.filter((c) => c.from === 'env');
    return only.length ? only : list;
  }
  return list;
}

/* 安装包下载进度（#115）：模块级只读状态，供前端轮询展示百分比；不存片源内容与身份信息。 */
const updateProgress = { state: 'idle', received: 0, total: 0, at: 0, kind: '' };

function downloadToFile(url, dest, cb) {
  let done = false;
  const finish = (err, size) => {
    if (done) return; done = true;
    updateProgress.state = err ? 'failed' : 'done';
    updateProgress.at = Date.now();
    if (size != null) updateProgress.received = size;
    cb(err, size);
  };
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (e) { /* 已存在 */ }
  /* 断点续传：目标已有部分文件时带 Range 续传（服务端 206 才续，200 则整包重下）。
     半包统一存 <dest>.part，成功后再原子改名，避免校验读到残缺包。 */
  const part = dest + '.part';
  let have = 0;
  try { have = fs.statSync(part).size; } catch (e) { have = 0; }
  if (!have) { try { fs.unlinkSync(part); } catch (e) {} }
  const go = (target, depth) => {
    let mod;
    try { mod = /^https:/i.test(target) ? require('https') : http; } catch (e) { return finish(e); }
    const headers = { 'user-agent': 'HongHubUpdater/1.0', accept: '*/*' };
    if (have > 0) headers.range = 'bytes=' + have + '-';
    const req = mod.get(target, { timeout: 300000, headers }, (res) => {
      const loc = res.headers && res.headers.location;
      if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && loc && depth < 5) {
        res.resume();
        let next;
        try { next = new URL(loc, target).toString(); } catch (e) { return finish(new Error('跳转地址非法')); }
        return go(next, depth + 1);
      }
      /* 206 = 续传成功，从已有字节继续写；200 = 服务器不支持 Range，整包重下 */
      const resume = res.statusCode === 206 && have > 0;
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); return finish(new Error('HTTP ' + res.statusCode)); }
      if (resume) { console.log('[更新] 断点续传：从 ' + (have / 1048576).toFixed(1) + ' MB 继续'); }
      const len = Number(res.headers['content-length']) || 0;
      updateProgress.state = 'downloading';
      updateProgress.received = resume ? have : 0;
      updateProgress.total = len ? (resume ? have + len : len) : 0;
      updateProgress.at = Date.now();
      const out = fs.createWriteStream(part, resume ? { flags: 'a' } : { flags: 'w' });
      let size = resume ? have : 0;
      res.on('data', (c) => { size += c.length; updateProgress.received = size; updateProgress.at = Date.now(); });
      res.on('error', finish);
      out.on('error', finish);
      out.on('finish', () => {
        try { fs.renameSync(part, dest); } catch (e) { return finish(e); }
        finish(null, size);
      });
      res.pipe(out);
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} finish(new Error('下载超时（5 分钟）')); });
    req.on('error', (e) => {
      /* 网络中断时保留 .part，下次启动自动续传 */
      finish(e);
    });
  };
  try { go(url, 0); } catch (e) { finish(e); }
}

/* 校验并拉起安装向导：非静默，用户在向导里确认覆盖安装；数据与设置保留。 */
function launchSetup(fp, res, extra) {
  let buf;
  try { buf = fs.readFileSync(fp); } catch (e) {
    send(res, 500, { ok: false, error: '安装包读取失败：' + (e && e.message) });
    return;
  }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const expect = extra && extra.desktopSha256 ? String(extra.desktopSha256).toLowerCase() : null;
  if (expect && expect !== sha) {
    send(res, 409, { ok: false, error: '安装包 SHA256 校验失败，已阻止启动安装', expect: expect, actual: sha });
    return;
  }
  if (extra && extra.desktopSize && Number(extra.desktopSize) > 0 && buf.length !== Number(extra.desktopSize)) {
    send(res, 409, { ok: false, error: '安装包体积与清单不符，已阻止启动安装', expect: Number(extra.desktopSize), actual: buf.length });
    return;
  }
  if (buf.length < 10 * 1024 * 1024) {
    send(res, 409, { ok: false, error: '安装包异常（体积过小）' });
    return;
  }
  /* 静默安装（1.7.86）：校验通过后不在这里拉起向导，只把绝对路径交回渲染进程，
     由 Electron 主进程退出自身后执行 setup /S 覆盖安装，再重新拉起。 */
  if (extra && extra.silent) {
    const lat0 = (function () { try { return readManifest().release.latest; } catch (e2) { return {}; } })() || {};
    send(res, 200, {
      ok: true, silent: true, launched: false, absPath: fp,
      verified: expect ? 'sha256' : 'size-only', sha256: sha,
      version: (extra.versionName) || lat0.versionName || null,
      versionCode: (extra.versionCode) || lat0.versionCode || null,
      file: path.basename(fp), from: extra.source ? extra.source : 'local',
      message: '安装包已下载并校验，交由本机静默覆盖安装（装完会自动重新打开）'
    });
    return;
  }
  /* 只验不装（#158）：排障 / 自测时用 KH_UPDATE_DRYRUN=1，走完下载 + 校验就停，
     不 spawn 安装包，把落盘路径与实测哈希交回。默认关闭，客户机上不生效。 */
  if (String(process.env.KH_UPDATE_DRYRUN || '0') === '1') {
    const lat1 = (function () { try { return readManifest().release.latest; } catch (e2) { return {}; } })() || {};
    send(res, 200, {
      ok: true, dryRun: true, launched: false, absPath: fp,
      verified: expect ? 'sha256' : 'size-only', sha256: sha, size: buf.length,
      version: (extra && extra.versionName) || lat1.versionName || null,
      versionCode: (extra && extra.versionCode) || lat1.versionCode || null,
      file: path.basename(fp), from: extra && extra.source ? extra.source : 'local',
      attempts: (extra && extra.attempts) || [],
      message: '仅校验未安装（KH_UPDATE_DRYRUN=1）：下载 + 校验通过，未拉起安装向导'
    });
    return;
  }
  let launched = false;
  try {
    const child = spawn(fp, [], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.error('[更新] 启动安装向导失败', e && e.message));
    child.unref();
    launched = true;
  } catch (e) { /* 下面返回失败 */ }
  const lat = (function () { try { return readManifest().release.latest; } catch (e2) { return {}; } })() || {};
  send(res, launched ? 200 : 500, {
    ok: launched, launched: launched,
    verified: expect ? 'sha256' : 'size-only', sha256: sha,
    version: (extra && extra.versionName) || lat.versionName || null,
    versionCode: (extra && extra.versionCode) || lat.versionCode || null,
    file: path.basename(fp), from: extra && extra.source ? extra.source : 'local',
    message: launched
      ? '覆盖安装已启动：同目录覆盖、无需卸载当前版本、数据与设置保留；若提示程序被占用，请先退出本应用再继续'
      : '启动覆盖安装失败'
  });
}

// 版本归档：releases/index.json 由 npm run archive 生成，回滚端点与下载都读它
const RELEASES_DIR = path.join(__dirname, '..', 'releases');
/* 1.7.160 修正：安装后的实例里 server.js 在 dist\win-unpacked\resources\app\server，
   RELEASES_DIR 就指向一个不存在的目录，回滚清单永远是空的（实测 available:[]）。
   这里从当前目录逐级向上找 releases/index.json，开发态（工程根）与实例态（dist 内）都能找到。 */
function findReleaseIndex() {
  const tried = [];
  let cur = __dirname;
  for (let i = 0; i < 6; i++) {
    const p = path.join(cur, 'releases', 'index.json');
    tried.push(p);
    try { if (fs.existsSync(p)) return { file: p, dir: path.join(cur, 'releases') }; } catch (e) {}
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  try {
    if (process.resourcesPath) {
      const p = path.join(process.resourcesPath, 'releases', 'index.json');
      tried.push(p);
      if (fs.existsSync(p)) return { file: p, dir: path.join(process.resourcesPath, 'releases') };
    }
  } catch (e) {}
  /* 1.7.176：客户机安装包不带 releases/ 大归档，回滚与版本列表读随包携带的索引快照。
     build-client-exe 出包时把 releases/index.json 复制到 server/seed/release-index.json。 */
  const bundled = path.join(__dirname, 'seed', 'release-index.json');
  tried.push(bundled);
  try { if (fs.existsSync(bundled)) return { file: bundled, dir: RELEASES_DIR }; } catch (e) {}
  return { file: '', dir: RELEASES_DIR, tried: tried };
}
const RELEASES_FOUND = findReleaseIndex();
const RELEASES_ROOT = RELEASES_FOUND.dir;
function readReleaseIndex() {
  try { return JSON.parse(fs.readFileSync(RELEASES_FOUND.file || path.join(RELEASES_DIR, 'index.json'), 'utf8')); }
  catch (e) { return { schema: 1, versions: [], latest: null, _err: String((e && e.message) || e), _tried: RELEASES_FOUND.tried || [] }; }
}
/* 归档客户 Setup 的真实落盘路径：索引路径缺失时回退同目录 desktop-setup.exe 别名；
   含「开发端」的路径一律拒收（客户回滚绝不能装开发端）；错包由 launchSetup 的 SHA256 闸兜底。 */
function archiveDesktopPath(hit) {
  const d = hit && hit.artifacts && hit.artifacts.desktop;
  const rel = d && String(d.path || '');
  if (!rel || rel.indexOf('..') >= 0 || path.isAbsolute(rel) || rel.indexOf('开发端') >= 0) return null;
  /* rel 是相对「工程根」的路径；工程根 = 找到的 releases 目录的上一级。
     以前写死 __dirname/..，在 dist 实例里会算到 resources/app 下面去，永远找不到包。 */
  const root = path.dirname(RELEASES_ROOT);
  const cands = [path.join(root, rel), path.join(__dirname, '..', rel)];
  for (const fp of cands) {
    try { if (fs.existsSync(fp)) return fp; } catch (e) {}
    const alias = path.join(path.dirname(fp), 'desktop-setup.exe');
    try { if (fs.existsSync(alias)) return alias; } catch (e) {}
  }
  return null;
}
/* 1.7.176：回滚清单里的 downloadUrl 是相对公网基址的路径，客户机无本地归档时要补成绝对地址；
   与归档文件同一安全口径：拒收含「开发端」的条目，只放行 http(s)。 */
function releaseDownloadUrl(hit) {
  if (!hit) return '';
  const d = hit.artifacts && hit.artifacts.desktop;
  if (!d) return '';
  const rel = String(d.path || '');
  if (rel && (rel.indexOf('..') >= 0 || rel.indexOf('开发端') >= 0)) return '';
  const raw = String(hit.downloadUrl || '').trim();
  if (!raw || raw.indexOf('..') >= 0 || raw.indexOf('开发端') >= 0) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  let src = null;
  try { src = readPublicReleaseCache(); } catch (e) { src = null; }
  if (!src || !src.baseUrl) {
    let base = '';
    try {
      const m = readManifest();
      base = String((m && m.release && m.release.latest && m.release.latest.baseUrl) || '');
    } catch (e2) { base = ''; }
    if (!base) {
      try {
        const cfg = require('./distribute').config();
        base = String((cfg && cfg.baseUrl) || '');
      } catch (e3) { base = ''; }
    }
    if (base) src = { baseUrl: base.replace(/\/+$/, ''), shareQuery: '' };
  }
  if (!src || !src.baseUrl) return '';
  try { return absPublicUrl(raw, src) || ''; } catch (e4) { return ''; }
}
function findArchive(file) {
  if (!fs.existsSync(RELEASES_DIR)) return null;
  for (const d of fs.readdirSync(RELEASES_DIR)) {
    const p = path.join(RELEASES_DIR, d, file);
    try { if (fs.statSync(p).isFile()) return p; } catch (e) { /* 不是该版本的文件 */ }
  }
  return null;
}

// 把任意输入规范化为统一功能对象（缺 id 自动生成）
function normalizeFeature(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const action = String(raw.action || 'open').trim();
  const name = String(raw.name || raw.id || '工具').trim();
  const baseId = String(raw.id || '').trim();
  const f = {
    id: baseId || ('f-' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36)),
    name: name,
    desc: String(raw.desc || '').slice(0, 240),
    action: (action === 'script' || action === 'cmd') ? 'script' : action,
    icon: String(raw.icon || '🧩').slice(0, 4),
    enabled: raw.enabled !== false,
    // 脚本类默认要求二次确认（本机命令是有副作用的操作），显式 confirm:false 才免确认
    confirm: raw.confirm === undefined
      ? (action === 'script' || action === 'cmd' || raw.requiresConfirm === true)
      : !!raw.confirm
  };
  if (action === 'open' || action === 'webhook') f.url = String(raw.url || '').slice(0, 2000);
  if (action === 'script' || action === 'cmd') f.cmd = String(raw.cmd || raw.url || '').slice(0, 2000);
  if (action === 'webhook' && raw.payload && typeof raw.payload === 'object') f.payload = raw.payload;
  return f;
}

/* ---------------- 一键自愈（异步，避免阻塞服务） ---------------- */
/* 定位鸿蒙影视工程根目录（历史上叫 HongHubMovie，现为 KaihongMovie，且可能在 WorkBuddy
   任一工作区下）。绝不写死单一路径，否则工程一改名/搬家，面板「一键自愈」就报
   「未找到流水线脚本」。优先级：环境变量 > 旧路径 > 扫描 WorkBuddy 各工作区。 */
function findKhRoot() {
  const candidates = [];
  if (process.env.KH_MOVIE_PROJECT) candidates.push(process.env.KH_MOVIE_PROJECT);
  // 旧布局：与桌面工程同级
  candidates.push(path.resolve(__dirname, '..', '..', 'HongHubMovie'));
  candidates.push(path.resolve(__dirname, '..', '..', 'KaihongMovie'));
  // 新布局：影视工程在 WorkBuddy/<工作区>/<工程> 下。关键：运行目录
  // HongHub-Dev/resources/app/server 离 WorkBuddy 有好几层，靠固定层数往上找必然落空，
  // 所以直接用用户主目录下的 WorkBuddy 作为扫描根（覆盖所有工作区，最稳）。
  const roots = [];
  try { roots.push(path.join(os.homedir(), 'WorkBuddy')); } catch (e) { }
  roots.push(path.resolve(__dirname, '..', '..', '..')); // 兼容从源码工程运行的情况
  for (const workbuddyRoot of roots) {
    try {
      for (const entry of fs.readdirSync(workbuddyRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const base = path.join(workbuddyRoot, entry.name);
        candidates.push(path.join(base, 'HongHubMovie'));
        candidates.push(path.join(base, 'KaihongMovie'));
      }
    } catch (e) { }
  }
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, '_signtmp', 'auto_update.py'))) return path.normalize(c); } catch (e) { }
  }
  return null;
}

function runFix(cb) {
  const khRoot = findKhRoot();
  const script = khRoot ? path.join(khRoot, '_signtmp', 'auto_update.py') : '';
  /* 1.7.126：本机没有旧影视工程（HongHubMovie / KaihongMovie）时，以前这里直接判定
     「修复失败」，面板每轮自治都显示 ❌，实际什么都没做。现在改为走仓内自愈：
     主动探测全部线路（真测活）+ 刷新探测缓存，让设备端拿到修好的线路。 */
  if (!script || !fs.existsSync(script)) { runInRepoFix(cb); return; }
  let done = false;
  const finish = (r) => { if (done) return; done = true; try { clearTimeout(timer); } catch (e) {} cb(r); };
  let stderr = '';
  const child = spawn(process.env.PYTHON_BIN || 'python', [script, '--no-build'], { cwd: khRoot });
  const timer = setTimeout(() => { try { child.kill(); } catch (e) {} finish({ ok: false, error: '源体检流水线超时（>540s）' }); }, 540000);
  if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.on('error', (e) => { finish({ ok: false, error: '启动流水线失败：' + (e && e.message || e) }); });
  child.on('close', (code) => {
    if (code !== 0) { finish({ ok: false, error: '源体检流水线返回 ' + code, detail: stderr.slice(-400) }); return; }
    try {
      // 重新提取最新清单到本地 manifest.json，使桌面端实时拉到修复后的源
      const idx = path.join(khRoot, 'entry', 'src', 'main', 'resources', 'rawfile', 'movie-site', 'index.html');
      const s = fs.readFileSync(idx, 'utf8');
      const grab = (id) => {
        const m = s.match(new RegExp('<script id="' + id + '"[^>]*>([\\s\\S]*?)</script>'));
        return m ? m[1].trim() : null;
      };
      // 只刷新源清单；release（应用版本 / 校验值 / 更新地址）由 scripts/release.js 在真正出包时维护，
      // 绝不拿影站里随包的旧 release 整体覆盖，否则会把已发布版本冲掉、造成假更新提示。
      const sources = JSON.parse(grab('kh-sources'));
      const cur = readManifest();
      const curSrc = cur.sources || {};
      const curSites = (curSrc.sites || []).length;
      const curTpl = curSrc.searchTpl ? Object.keys(curSrc.searchTpl).length : 0;
      const newSites = (sources.sites || []).length;
      const newTpl = sources.searchTpl ? Object.keys(sources.searchTpl).length : 0;
      // 防旧工程快照回退：外部快照的平台/模板数少于本地清单时，判定为落后快照，拒绝整体覆盖
      // 本地清单（跨工作区可能扫到历史工程的旧快照；频道换源由本地 catalog/auto-fix 链路在本地清单上做）。
      if (newSites < curSites || newTpl < curTpl) {
        finish({ ok: false, error: '外部快照平台清单落后（站点 ' + newSites + '/' + curSites + '，模板 ' + newTpl + '/' + curTpl + '），已拒绝覆盖本地清单', channels: curSrc.channels ? curSrc.channels.length : 0 });
        return;
      }
      cur.sources = sources;
      fs.writeFileSync(MANIFEST_FILE, JSON.stringify(cur, null, 2));
      finish({ ok: true, msg: '已重排坏源并刷新清单到 v' + sources.v, v: sources.v, channels: sources.channels.length });
    } catch (e) { finish({ ok: false, error: String(e && e.message || e) }); }
  });
}

/* ---------------- 仓内自愈（没有旧影视工程时的修复实现） ----------------
   做的是一件真事：按 manifest 把 95 个频道的 121 条线路并发实测一遍，
   结果写 data/source-probe.json，设备端 60 秒内就会拉到新的「可用 X 路 / 降权 Y 路」。
   不再拿「找不到别人机器的流水线脚本」冒充修复失败。 */
function runInRepoFix(cb) {
  const t0 = Date.now();
  let done = false;
  const finish = (r) => { if (done) return; done = true; try { clearTimeout(timer); } catch (e) {} cb(r); };
  const timer = setTimeout(() => finish({ ok: false, error: '仓内自愈超时（>180s）' }), 180000);
  let job;
  try { job = sourceProbe.verify({ force: true }); } catch (e) { finish({ ok: false, error: '仓内自愈启动失败：' + ((e && e.message) || e) }); return; }
  Promise.resolve(job).then((rep) => {
    const t = (rep && rep.totals) || {};
    finish({
      ok: true,
      mode: 'in-repo',
      ms: Date.now() - t0,
      msg: '已实测线路并刷新探测缓存：频道 ' + (t.channelsOk || 0) + '/' + (t.channels || 0) +
        '，线路 ' + (t.urlsOk || 0) + '/' + (t.urls || 0) + '，均耗时 ' + (t.avgBestMs || 0) + 'ms',
      channels: t.channels || 0,
      channelsOk: t.channelsOk || 0,
      urls: t.urls || 0,
      urlsOk: t.urlsOk || 0,
      at: (rep && rep.at) || new Date().toISOString(),
      note: '本机未安装旧影视工程，已用中枢自身探测代替外部流水线'
    });
  }).catch((e) => {
    finish({ ok: false, error: '仓内自愈失败：' + ((e && e.message) || e) });
  });
}

/* ---------------- 内容发布（刷新发布时间 + 内容版本，不抬应用版本） ----------------
   应用版本号只在真的构建出新安装包 / HAP 时由 scripts/release.js 递增。
   自治循环或「一键更新发布」只发布内容（源清单 / 功能 / 最终成品），
   若在这里抬应用版本，客户端会以为有新包 → 弹更新横幅 → 下载的却是同一个包。 */
function bumpRelease() {
  let m;
  try { m = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch (e) { return { ok: false, error: '读取清单失败：' + (e && e.message || e) }; }
  if (!m.release || !m.release.latest) return { ok: false, error: '清单缺少 release 字段，无法发布' };
  const latest = m.release.latest;
  const nowIso = new Date().toISOString();
  latest.contentVersion = (Number(latest.contentVersion) || 0) + 1;
  latest.publishedAt = nowIso;
  latest.downloadUrl = process.env.DOWNLOAD_URL || '/download/desktop-setup.exe';
  if (m.release) m.release.generatedAt = nowIso;
  try { fs.writeFileSync(MANIFEST_FILE, JSON.stringify(m, null, 2)); }
  catch (e) { return { ok: false, error: '写回清单失败：' + (e && e.message || e) }; }
  return { ok: true, versionName: latest.versionName, versionCode: latest.versionCode, contentVersion: latest.contentVersion, publishedAt: nowIso };
}

/* ---------------- 同时更新 + 发布（异步） ---------------- */
function updatePublish(cb) {
  runFix((upd) => {
    if (!upd.ok) { cb({ ok: false, phase: 'update', error: upd.error || '更新失败', detail: upd.detail || undefined, update: upd }); return; }
    const pub = bumpRelease();
    if (!pub.ok) { cb({ ok: false, phase: 'publish', error: pub.error || '发布失败', update: { msg: upd.msg, v: upd.v, channels: upd.channels }, publish: pub }); return; }
    cb({ ok: true, update: { msg: upd.msg, v: upd.v, channels: upd.channels }, publish: pub });
  });
}

/* ---------------- 自动优化（剔除失效源 / 重排可用源在前） ---------------- */
function optimizeManifest() {
  let m; try { m = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  if (!m.sources || !m.sources.channels) return { ok: false, error: '清单缺少 sources' };
  let removed = 0;
  m.sources.channels.forEach((ch) => {
    const list = (ch.sources || []).filter((s) => s.status !== 'dead' && s.status !== 'failed');
    removed += (ch.sources || []).length - list.length;
    list.sort((a, b) => ((a.status === 'ok' ? 0 : 1) - (b.status === 'ok' ? 0 : 1)));
    ch.sources = list; ch.sourceCount = list.length;
  });
  try { fs.writeFileSync(MANIFEST_FILE, JSON.stringify(m, null, 2)); }
  catch (e) { return { ok: false, error: '写回清单失败：' + (e && e.message || e) }; }
  return { ok: true, removed: removed, channels: m.sources.channels.length };
}

/* ---------------- 自动添加预设功能（让工具自己长出新能力） ---------------- */
function autoAddPresetFeatures() {
  const presets = readPresets();
  if (!Array.isArray(presets) || !presets.length) return [];
  let list = readFeatures();
  const map = {}; list.forEach((x) => { map[x.id] = x; });
  const added = [];
  presets.forEach((p) => {
    const f = normalizeFeature(p); if (!f) return;
    if (!map[f.id]) { f.enabled = (p.autoEnabled !== false); list.push(f); map[f.id] = f; added.push(f.id); }
  });
  if (added.length) writeFeatures(list);
  return added;
}

/* ---------------- 自动化运行（定时更新 + 发布） ---------------- */
const AUTO_RUN_ENABLED = process.env.AUTO_RUN_ENABLED !== '0';           // 默认开启；置 0 关闭
const AUTO_OPTIMIZE = process.env.AUTO_OPTIMIZE !== '0';                  // 自动优化：默认开启（中枢按计划自我优化）
const AUTO_GOVERN = process.env.AUTO_GOVERN === '1' || AUTO_OPTIMIZE;    // 默认开启「智能自治 / 自动优化」；置 AUTO_OPTIMIZE=0 关闭
/* 1.7.164：默认从「每 24 小时」缩到「每 6 小时」。用户反馈「跟不上节奏」——
   新剧上站后最长要等一天才进库；改后与追更、直播源巡检同频。
   AUTO_RUN_INTERVAL_HOURS 可覆盖，AUTO_OPTIMIZE=0 可整体关闭。 */
const AUTO_RUN_INTERVAL_MS = (Number(process.env.AUTO_RUN_INTERVAL_HOURS) || 6) * 3600 * 1000;
const AUTO_RUN_HOUR = (function () {                                    // 可选：指定本地小时(0-23)每日定点运行
  const h = Number(process.env.AUTO_RUN_HOUR);
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : null;
})();
const AUTO_RUN_FILE = path.join(DATA_DIR, 'auto_runs.jsonl');
const autoRuns = [];
let nextRunAt = 0;
let autoTimer = null;

/* 智能自治运行历史 */
const GOVERN_RUN_FILE = path.join(DATA_DIR, 'govern_runs.jsonl');
const governRuns = [];
function loadGovernRuns() {
  try {
    if (fs.existsSync(GOVERN_RUN_FILE)) {
      fs.readFileSync(GOVERN_RUN_FILE, 'utf8').split('\n').filter(Boolean).forEach((l) => {
        try { governRuns.push(JSON.parse(l)); } catch (e) {}
      });
    }
  } catch (e) {}
}
function recordGovernRun(rec) {
  governRuns.push(rec);
  if (governRuns.length > 50) governRuns.shift();
  try { fs.appendFileSync(GOVERN_RUN_FILE, JSON.stringify(rec) + '\n'); } catch (e) {}
}

function loadAutoRuns() {
  try {
    if (fs.existsSync(AUTO_RUN_FILE)) {
      fs.readFileSync(AUTO_RUN_FILE, 'utf8').split('\n').filter(Boolean).forEach((l) => {
        try { autoRuns.push(JSON.parse(l)); } catch (e) {}
      });
    }
  } catch (e) {}
}
function recordAutoRun(rec) {
  autoRuns.push(rec);
  if (autoRuns.length > 50) autoRuns.shift();
  try { fs.appendFileSync(AUTO_RUN_FILE, JSON.stringify(rec) + '\n'); } catch (e) {}
}
function msUntilNextRun() {
  if (AUTO_RUN_HOUR !== null) {
    const now = new Date();
    const next = new Date(now);
    next.setHours(AUTO_RUN_HOUR, 0, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  }
  return AUTO_RUN_INTERVAL_MS;
}
function doAutoRun(cb) {
  const startedAt = Date.now();
  const runner = AUTO_GOVERN ? runGovernance : updatePublish;
  try {
    runner((out) => {
      const rec = { startedAt: startedAt, finishedAt: Date.now(), ok: !!(out && out.ok), result: out };
      recordAutoRun(rec);
      if (cb) cb(rec);
    });
  } catch (e) {
    const rec = { startedAt: startedAt, finishedAt: Date.now(), ok: false, result: { ok: false, error: String(e && e.message || e) } };
    recordAutoRun(rec);
    if (cb) cb(rec);
  }
}
function scheduleAutoRun() {
  if (!AUTO_RUN_ENABLED) { nextRunAt = 0; return; }
  const delay = msUntilNextRun();
  nextRunAt = Date.now() + delay;
  autoTimer = setTimeout(function tick() {
    doAutoRun();
    if (AUTO_RUN_ENABLED) scheduleAutoRun(); // 重新计算下一跳（定点或间隔）
  }, delay);
}

/* ---------------- 自动提取问题（来源状态 + 用户上报，统一归并） ---------------- */
function extractProblems() {
  const m = readManifest();
  const sourceProblems = [];
  if (m && m.sources && m.sources.channels) {
    m.sources.channels.forEach((ch) => (ch.sources || []).forEach((s) => {
      if (s.status && s.status !== 'ok') sourceProblems.push({ scope: 'source', channel: ch.name || '?', name: s.name || s.url || '', status: s.status, why: s.why || '', url: s.url || '' });
    }));
  }
  const reportProblems = [];
  const recentMs = 14 * 86400000, now = Date.now();
  reports.forEach((r) => r.issues.forEach((i) => {
    if (i.sev !== 'error' && i.sev !== 'warning') return;
    const msg = String(i.msg || '');
    /* 演练记录与过期旧版上报不再每轮重复生成「处理 N 条用户上报」：
       它们留在历史列表里可查，但不该反复占用自治闭环的建议位。 */
    if (/演练|play-fail|测试：|test\s*:/i.test(msg)) return;
    /* 1.7.190e：启动同步失败（boot-*）是「中枢临时不在线」的瞬时态，单次/两次不记账。
       设备端已改成连续 3 次才报；这里再兜一层，历史上报里 n<3 的同类记录不再计入问题。 */
    if (/^boot-/.test(String(i.code || '')) && (Number(i.n) || 1) < 3) return;
    /* 1.7.190g：例行体检汇总不是故障，不生成「处理 N 条用户上报」的建议位 */
    if (i.kind === '自检' && /^(自动|手动)体检：|^降权线路较多/.test(msg)) return;
    const ts = Number(i.ts || r.receivedAt || 0);
    if (ts && (now - ts) > recentMs) return;
    reportProblems.push({ scope: 'report', device: r.device || i.view || '?', kind: i.kind || '?', msg: msg, sev: i.sev, n: i.n || 1 });
  }));
  return { sourceProblems, reportProblems, total: sourceProblems.length + reportProblems.length };
}

/* ---------------- 建议提取（把问题转成可执行的优化/修复建议，规则引擎） ---------------- */
function extractSuggestions(problems) {
  const s = [];
  const dead = problems.sourceProblems.filter((p) => p.status === 'dead' || p.status === 'failed');
  if (dead.length) s.push({ id: 'rm-dead', kind: 'source', title: '移除 ' + dead.length + ' 个失效源', detail: dead.map((p) => p.channel + ':' + p.name).slice(0, 5).join('、'), action: 'auto' });
  const slow = problems.sourceProblems.filter((p) => p.status === 'slow' || p.status === 'warn');
  if (slow.length) s.push({ id: 'reorder', kind: 'source', title: '重排 ' + slow.length + ' 个慢源到后位', detail: '自动优化环节会处理', action: 'auto' });
  if (problems.reportProblems.length) {
    const kinds = [...new Set(problems.reportProblems.map((p) => p.kind))].slice(0, 5);
    s.push({ id: 'user-report', kind: 'report', title: '处理 ' + problems.reportProblems.length + ' 条用户上报', detail: kinds.join('、'), action: 'feedback' });
  }
  if (AUTO_GOVERN) s.push({ id: 'keep-govern', kind: 'system', title: '智能自治已开启', detail: '中枢按计划自动提取问题/优化/修复/更新/发布', action: 'info' });
  return s;
}

/* ---------------- 自动反馈（把本轮结论回写反馈通道，供深开鸿端等拉取） ---------------- */
function autoFeedback(payload) {
  const rec = Object.assign({ at: Date.now() }, payload);
  feedbacks.push(rec);
  if (feedbacks.length > 200) feedbacks.splice(0, feedbacks.length - 200);
  try { fs.appendFileSync(FEEDBACK_FILE, JSON.stringify(rec) + '\n'); } catch (e) { writable = false; }
  return { ok: true, stored: true };
}

/* ---------------- 智能自治循环（自动提取问题→建议提取→自动反馈→自动优化→加更新→自动更新加发布·接收所有最终成品） ---------------- */
function runGovernance(cb) {
  const startedAt = Date.now();
  const result = { problemsFound: 0, problemSources: [], suggestions: [], feedback: null, fixed: null, optimized: null, published: null, featuresAdded: [], finalProducts: null };
  // 1) 自动提取问题
  const problems = extractProblems();
  result.problemsFound = problems.total;
  result.problemSources = problems.sourceProblems.slice(0, 20);
  // 2) 建议提取
  const suggestions = extractSuggestions(problems);
  result.suggestions = suggestions;
  // 3) 加更新（有问题才跑流水线重排源/刷新清单）
  const doFix = problems.total > 0;
  const afterFix = (fixOut) => {
    result.fixed = doFix ? fixOut : { ok: true, skipped: true, reason: 'no-problem' };
    const finish = () => {
      // 4) 自动优化（剔除失效源 / 重排可用源在前）
      result.optimized = optimizeManifest();
      // 5) 自动更新加发布（仅确有实质变化时抬版本，避免无谓刷号；info 类建议、跳过修复不计入变更）
      const fixedOk = result.fixed && result.fixed.ok && !result.fixed.skipped;
      const actionableSugg = suggestions.some((s) => s.action && s.action !== 'info');
      const changed = (result.optimized && result.optimized.ok && result.optimized.removed > 0)
        || (result.featuresAdded && result.featuresAdded.length > 0)
        || fixedOk || result.problemsFound > 0 || actionableSugg;
      result.published = changed ? bumpRelease() : { ok: true, skipped: true, reason: 'no-change' };
      // 6) 自动反馈（把本轮结论回写反馈通道）
      result.feedback = autoFeedback({
        type: 'govern', ok: result.published && (result.published.ok || result.published.skipped),
        problemsFound: result.problemsFound, suggestions: suggestions.map((s) => s.title),
        optimized: result.optimized, published: result.published, featuresAdded: result.featuresAdded
      });
      // 7) 接收所有最终成品：把所有产出聚合成一次快照，供深开鸿端等拉取
      const finalProducts = {
        at: Date.now(),
        problems: { total: result.problemsFound, sources: result.problemSources, reports: problems.reportProblems.slice(0, 20) },
        suggestions: suggestions,
        optimized: result.optimized,
        updated: result.fixed,
        published: result.published,
        featuresAdded: result.featuresAdded,
        features: featureStamp(),          // 功能侧最终成品：本轮功能清单的版本 / 数量 / 指纹
        featureMining: result.featureMining || null, // 反馈建议自动提取的新功能（零人工复核）
        batch: result.batch || batchManifest(),      // 自动批量下发清单：多架构产物 + HAP + 校验值
        delivery: deliveryManifest(),               // 下发成品：不限设备 / 不限内存 / 自动更新策略
        deviceOptimization: result.deviceOptimization || deviceOptimizer.latest(), // OS 版本检测回传后的自动优化
        bugfix: result.bugfix || null,     // 自动修 Bug 最终成品：收集 / 提取 / 修复 / 功能优化
        feedback: result.feedback
      };
      result.finalProducts = finalProducts;
      try { fs.writeFileSync(LATEST_GOVERN_FILE, JSON.stringify(finalProducts, null, 2)); } catch (e) {}
      const rec = { startedAt: startedAt, finishedAt: Date.now(), ok: !!(result.published && result.published.ok), result: result };
      recordGovernRun(rec);
      if (cb) cb(rec);
    };
    // 新增功能（让工具自己长出能力）：先补装内置预设，再从反馈建议里自动提取新功能
    result.featuresAdded = autoAddPresetFeatures();
    // 反馈 / 建议 / 上报 → 自动提取新功能 → 自动加入功能清单 → 自动同步功能快照（零人工复核）
    try {
      result.featureMining = miner.run();
      result.featuresAdded = result.featuresAdded.concat(result.featureMining.added || []);
      // OS 版本检测回传后的自动优化与修复：生成全系统版本适配矩阵并刷新功能快照（不抬应用版本）
      result.deviceOptimization = deviceOptimizer.run();
      result.batch = batchManifest();
    } catch (e) {
      result.featureMining = { ok: false, error: String(e && e.message || e), added: [] };
      result.batch = batchManifest();
    }
    // 自动收集 → 提取 Bug → 自动修可修的 → 按 bug 类型优化功能（结果纳入最终成品）
    try { result.bugfix = bugfix.run(); }
    catch (e) { result.bugfix = { ok: false, error: String(e && e.message || e) }; }
    finish();
  };
  if (doFix) runFix(afterFix); else afterFix({ ok: true, skipped: true, reason: 'no-problem' });
}

/* ---------------- 在线看板（含一键自愈 / 一键更新发布 / 自动化） ---------------- */
const BOARD = [
  '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>鸿汇影 · 远程问题看板</title><style>',
  ':root{color-scheme:dark}*{box-sizing:border-box}',
  'body{margin:0;background:#0C0E16;color:#E7ECF5;font:14px/1.6 system-ui,-apple-system,"Microsoft YaHei",sans-serif}',
  '.wrap{max-width:1180px;margin:0 auto;padding:24px 18px 60px}',
  'h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:26px 0 10px;color:#9AA6BD}',
  '.sub{color:#8A8FA3;font-size:12px;margin-bottom:20px}',
  '.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px}',
  '.card{background:#171A26;border:1px solid #262B3B;border-radius:12px;padding:14px 16px}',
  '.card b{display:block;font-size:24px;color:#4ADE80;margin-top:4px}',
  '.card span{font-size:12px;color:#8A8FA3}',
  '.row{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px}',
  '.item{background:#171A26;border:1px solid #262B3B;border-radius:10px;padding:12px 14px}',
  '.item .m{font-size:11px;color:#8A8FA3;word-break:break-all}',
  '.item .t{font-size:13px;margin:4px 0 6px}',
  '.tag{display:inline-block;font-size:10px;padding:1px 7px;border-radius:8px;margin-right:6px;background:#252A3A;color:#9AA6BD}',
  '.tag.e{background:rgba(239,68,68,.16);color:#FCA5A5}.tag.w{background:rgba(245,197,66,.14);color:#F5C542}',
  '.bar{display:flex;gap:8px;align-items:center;margin:18px 0;flex-wrap:wrap}',
  'button{background:#262B3B;color:#E7ECF5;border:1px solid #333A50;border-radius:10px;padding:7px 14px;cursor:pointer;font-size:12px}',
  'button.fix{background:#FF4D5E;border-color:#FF4D5E;color:#fff;font-weight:700}',
  'button.pub{background:#2563EB;border-color:#2563EB;color:#fff;font-weight:700}',
  'button:hover{border-color:#FF4D5E}',
  '.empty{color:#8A8FA3;padding:30px;text-align:center;border:1px dashed #333A50;border-radius:12px}',
  '.note{font-size:12px;color:#9AA6C4;margin-left:auto}',
  '.pipes{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin:8px 0 14px}',
  '.pipe{background:#171A26;border:1px solid #262B3B;border-radius:10px;padding:10px 8px;text-align:center}',
  '.pipe .n{font-size:11px;color:#8A8FA3}',
  '.pipe .v{font-size:13px;font-weight:700;margin:4px 0 2px}',
  '.pipe .st{font-size:11px;color:#9AA6C4}',
  '.pipe.done{border-color:#2563EB}.pipe.skip{border-color:#333A50}.pipe.warn{border-color:#F5C542}',
  '.pipe.done .st{color:#7FA8FF}.pipe.warn .st{color:#F5C542}',
  '.sub2{font-size:12px;color:#8A8FA3;margin:2px 0 6px}',
  /* 1.7.170 手机适配：开发端常拿手机看这个看板，原来在窄屏上表格与三列卡片会横向溢出 */
  '@media(max-width:760px){body{overflow-x:hidden}.wrap{padding:14px 12px 130px}.cards{grid-template-columns:1fr}.row{grid-template-columns:1fr}.bar{flex-wrap:wrap;gap:8px}.bar button{padding:7px 10px;font-size:12px}#devQ{max-width:100% !important;width:100%}#devSel{max-width:100% !important;width:100%}h1{font-size:20px}h2{font-size:15px}.item{padding:12px}.bar{overflow-x:hidden}.bar .note{white-space:normal;overflow-wrap:anywhere}}',
  '@media(max-width:900px){.pipes{grid-template-columns:repeat(3,1fr)}}',
  '</style></head><body><div class="wrap">',
  '<h1>鸿汇影 · 远程问题看板</h1>',
  '<div class="sub">桌面版 / 真机自动上报的脱敏问题摘要 · 仅含类别 / 错误码 / 消息 / 次数 / 站点域名与匿名设备 ID · 数据不跨应用共享</div>',
  '<div class="bar"><button onclick="load()">⟳ 立即刷新</button>',
  '<button onclick="location.href=\'/index.html\'">🎬 返回影视页</button>',
  '<button class="fix" onclick="fix()">🔧 一键自愈（重排源 / 刷新清单）</button>',
  '<button onclick="diag()">🧪 一键诊断</button>',
  '<button class="pub" onclick="snapExport()">📦 导出快照</button>',
  '<button class="pub" onclick="updatePublish()">🚀 一键同时更新发布</button>',
  // 顶层上传按钮：与下方「发布并校验」同一接口，放在首屏便于开发端直接上传成品
  '<button class="pub" onclick="opsPublish()">📤 上传成品（发布校验）</button>',
  '<button onclick="location.href=\'/admin/hotpatch\'">🧩 热补丁</button>',
  '<button onclick="setAccessToken()">🔑 口令</button>',
  '<button onclick="aiPing()"><span id="aiLamp">🧠 AI 检测中…</span></button>',
  '<span class="note" id="upd"></span></div>',
  /* 1.7.210+ 子页面导航：17 个运维子页面原来只能靠记 URL 才能进，主看板一个入口都没给 */
  '<div class="bar" style="flex-wrap:wrap"><span class="note">子页面</span><button onclick="location.href=\'/admin/devices\'">🖥 设备与排障</button><button onclick="location.href=\'/admin/catalog\'">📚 源与目录体检</button><button onclick="location.href=\'/admin/insights\'">🔥 失效源 TOP</button><button onclick="location.href=\'/admin/metrics\'">📊 指标与趋势</button><button onclick="location.href=\'/admin/release\'">🚦 发版与日志</button><button onclick="location.href=\'/admin/ops\'">🧰 运维总览</button><button onclick="location.href=\'/admin/quality\'">✅ 质检</button><button onclick="location.href=\'/admin/extras\'">🎛 开关与配置</button><button onclick="location.href=\'/admin/config-center\'">⚙️ 配置中心</button><button onclick="location.href=\'/admin/features\'">🧩 功能清单</button><button onclick="location.href=\'/admin/alerts\'">🔔 告警</button><button onclick="location.href=\'/admin/sites\'">🌐 站点</button><button onclick="location.href=\'/admin/ai-code\'">🤖 AI 改代码</button><button onclick="location.href=\'/admin/build\'">🏗 构建</button><button onclick="location.href=\'/admin/selfupdate\'">🔄 自更新</button><button onclick="location.href=\'/admin/home\'">🏠 首页配置</button><button onclick="location.href=\'/admin/hotpatch\'">🧩 热补丁</button></div>',
  /* 1.7.170 维护巡检卡：把「包一致性 / C 盘 / 证书到期 / 包体预算 / 备份盘 / 上报体量」从靠人记变成进门先看 */
  '<h2>🧰 维护巡检（发布包一致性 · C 盘 · 公网证书 · 包体预算 · 备份盘 · 上报体量）</h2>',
  '<div class="sub2">每天 09:00 自动跑一次，出包/发版前也可点「立即巡检」。红=会让客户装不上或连不上，黄=该处理但不影响今天使用。</div>',
  '<div class="bar"><span id="mtState" class="note">加载中…</span><button id="mtBtn" onclick="mtRun()">⟳ 立即巡检</button></div>',
  '<div class="bar"><span id="bkState" class="note">备份盘：读取中…</span><button onclick="bkRun()">💾 立即备份</button><button onclick="bkLog()">📄 看同步日志</button></div>',
  '<div class="row" id="mtList"></div>',
  '<div class="cards" id="cards"></div>',
  '<h2>问题类别 Top</h2><div class="row" id="top"></div>',
  /* 1.7.210+ 采集轮次 / 客户日志与诊断包 / 设备远程指令：把「要翻文件才知道」的三件事做成看板入口 */
  '<h2>📥 采集轮次（本轮结果 · 采集进度 · 下一轮）</h2>',
  '<div class="sub2">每轮自动探测全部频道与平台源 → 自动建单 → 自动换源 → 复检关单。这里看最近一轮花了多久、入库多少条、还剩几条没修好、下一轮什么时候跑。</div>',
  '<div class="bar"><span id="cpState" class="note">加载中…</span><button onclick="cpLoad()">⟳ 刷新</button><button class="pub" onclick="cpRun()">🔍 立即跑一轮采集</button></div>',
  '<div class="cards" id="cpCards"></div>',
  '<div class="row" id="cpList"></div>',
  '<h2>📄 客户日志 · 诊断包（按设备归档，点一行看末尾 200 行）</h2>',
  '<div class="sub2">客户版上报的日志与诊断材料落在服务器的 logs/diag 下，按设备分子目录；诊断包是截屏 + 日志 + 版本信息的 zip，给开鸿设备用。</div>',
  '<div class="bar"><span id="lgState" class="note">加载中…</span><button onclick="lgLoad()">⟳ 刷新日志</button>',
  '<select id="lgDev" style="padding:8px 10px;border-radius:8px;border:1px solid #2C3E5E;background:#12203A;color:#E6EDF7;max-width:340px"><option value="">诊断包目标设备</option></select>',
  '<button class="pub" onclick="dpMake()">🩺 给该设备打诊断包</button><button onclick="dpHist()">📦 诊断包历史</button></div>',
  '<div class="row" id="lgList"></div>',
  '<h2>📡 设备指令（远程操作 · 客户端 60 秒内领取并回报）</h2>',
  '<div class="sub2">下发后客户端每 60 秒取一条执行并回报结果：检查更新 / 立即回传状态 / 重载影视页 / 生成诊断包 / 远程重启（清缓存重载）/ 切回指定版本。客户版同样支持，不依赖运维面板在线；「远程重启」要 1.7.211 及以后客户端才真的执行，更早版本只回报不动作。</div>',
  '<div class="bar"><select id="qAction" style="padding:8px 10px;border-radius:8px;border:1px solid #2C3E5E;background:#12203A;color:#E6EDF7"><option value="update">检查更新</option><option value="report">立即回传设备状态</option><option value="reload">重载影视页</option><option value="diagnose">生成诊断包</option><option value="restart">远程重启（清缓存重载）</option><option value="rollback">切回指定版本</option></select>',
  '<select id="qTarget" style="padding:8px 10px;border-radius:8px;border:1px solid #2C3E5E;background:#12203A;color:#E6EDF7;max-width:340px"><option value="all">全部设备（广播）</option></select>',
  '<button class="pub" onclick="qAdd()">📡 下发</button><button onclick="qLoad()">⟳ 刷新队列</button><button class="fix" onclick="qClear()">清空队列</button><span id="qState" class="note"></span></div>',
  '<div class="row" id="qList"></div>',
  /* 1.7.163：按设备查看 —— 客户说「我这台卡/崩」时，选设备就能看到它的硬件、编解码能力、是否进过安全模式。 */
  '<h2>🖥️ 按设备查看（硬件 · 编解码 · 安全模式）</h2>',
  '<div class="bar"><input id="devQ" oninput="load()" placeholder="搜设备ID / 客户名 / 版本 / 型号 / 系统" style="padding:8px 10px;border-radius:8px;border:1px solid #2C3E5E;background:#12203A;color:#E6EDF7;max-width:320px"><select id="devSel" onchange="load()" style="padding:8px 10px;border-radius:8px;border:1px solid #2C3E5E;background:#12203A;color:#E6EDF7;max-width:520px"><option value="">全部设备</option></select>',
  '<button onclick="load()">⟳ 刷新</button><button class="fix" onclick="devPurge(7)">🧹 清除 7 天未上报</button><button class="fix" onclick="devPurge(30)">清除 30 天未上报</button><button class="fix" onclick="devPurgeTest()">🧪 清除测试设备</button><button onclick="devArchive()">📦 归档 30 天未上报</button><button onclick="devToggleAll()">显示全部 / 收起</button><button onclick="devCsv()">⬇️ 导出 CSV</button><button class="fix" onclick="devClearAll()">🗑 清空全部设备</button><span class="note" id="devInfo"></span></div>',
  '<div class="row" id="devList"></div>',
  '<h2>最近上报</h2><div class="row" id="list"></div>',
  '<h2>问题明细</h2><div class="row" id="detail"></div>',
  '<h2>⚙️ 自动化运行（定时更新 + 发布）</h2>',
  '<div class="bar"><span id="autoState" class="note"></span><button class="pub" id="autoRunBtn" onclick="autoRun()">⚙️ 立即运行自动化</button></div>',
  '<div class="row" id="auto"></div>',
  '<h2>🤖 智能自治循环（自动提取问题 → 修复 → 优化 → 发布 → 新增功能）</h2>',
  '<div class="bar"><span id="govState" class="note"></span><button class="pub" id="govRunBtn" onclick="govRun()">🤖 立即运行自治</button></div>',
  '<div class="row" id="gov"></div>',
  '<h2>🧠 智能自治闭环（六段式 · 全部最终成品实时呈现）</h2>',
  '<div class="sub2">自动提取问题 → 建议提取 → 自动反馈 → 自动优化 → 加更新(自愈) → 自动更新加发布。每轮产出汇总为「最终成品」并下发深开鸿端。</div>',
  '<div class="bar"><span id="loopState" class="note"></span><button class="pub" id="loopRunBtn" onclick="loopRun()">🧠 跑一轮闭环</button></div>',
  '<div class="pipes" id="pipes"><div class="empty" style="grid-column:1/-1">加载中…</div></div>',
  '<div class="row" id="loopSugg"></div>',
  '<div class="row" id="loopDetail"></div>',
  '<h2>🧩 功能管理（免重装在线添加 / 编辑 / 启用 / 删除 / 导入导出）</h2>',
  '<div class="bar"><button class="pub" onclick="featShowAdd()">＋ 添加功能</button>',
  '<button class="pub" onclick="featAddPreset()">＋ 添加预设</button>',
  '<button onclick="featImport()">⬇️ 导入清单</button>',
  '<button onclick="featExport()">⬆️ 导出清单</button>',
  '<span class="note" id="featVer"></span><span class="note" id="featNote"></span></div>',
  '<div class="row" id="featList"></div>',
  '<div id="featForm" style="display:none;margin-top:14px;background:#171A26;border:1px solid #262B3B;border-radius:12px;padding:16px">',
  '<div style="font-weight:700;margin-bottom:10px">添加 / 编辑功能</div>',
  '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">',
  '<label style="font-size:12px;color:#9AA6C4">名称<input id="f_name" style="width:100%;margin-top:4px;background:#0C0E16;color:#E7ECF5;border:1px solid #333A50;border-radius:8px;padding:7px"></label>',
  '<label style="font-size:12px;color:#9AA6C4">图标(可选)<input id="f_icon" style="width:100%;margin-top:4px;background:#0C0E16;color:#E7ECF5;border:1px solid #333A50;border-radius:8px;padding:7px" placeholder="🧩"></label>',
  '<label style="font-size:12px;color:#9AA6C4;grid-column:1/3">描述<input id="f_desc" style="width:100%;margin-top:4px;background:#0C0E16;color:#E7ECF5;border:1px solid #333A50;border-radius:8px;padding:7px"></label>',
  '<label style="font-size:12px;color:#9AA6C4">类型<select id="f_action" onchange="featTypeChange()" style="width:100%;margin-top:4px;background:#0C0E16;color:#E7ECF5;border:1px solid #333A50;border-radius:8px;padding:7px"><option value="open">打开链接</option><option value="builtin:report">内置：诊断报告</option><option value="builtin:sourcespeed">内置：源线路排行</option><option value="builtin:fix">内置：一键自愈</option><option value="builtin:updatepublish">内置：同步更新发布</option><option value="builtin:automation">内置：自动化运行</option><option value="builtin:govern">内置：智能自治循环</option><option value="builtin:updatecheck">内置：检查更新</option><option value="script">运行命令(本机)</option><option value="webhook">调用外部接口</option></select></label>',
  '<label id="f_urlLabel" style="font-size:12px;color:#9AA6C4;grid-column:1/3">链接 / 命令 / 接口地址<input id="f_url" style="width:100%;margin-top:4px;background:#0C0E16;color:#E7ECF5;border:1px solid #333A50;border-radius:8px;padding:7px" placeholder="https://..."></label>',
  '<label id="f_payloadLabel" style="display:none;font-size:12px;color:#9AA6C4;grid-column:1/3">接口请求体 JSON(可选)<input id="f_payload" style="width:100%;margin-top:4px;background:#0C0E16;color:#E7ECF5;border:1px solid #333A50;border-radius:8px;padding:7px" placeholder="{&quot;key&quot;:&quot;value&quot;}"></label>',
  '</div>',
  '<label style="display:block;margin-top:10px;font-size:13px;color:#9AA6C4"><input type="checkbox" id="f_confirm"> 执行前需二次确认</label>',
  '<div class="bar" style="margin-top:14px"><button class="pub" onclick="featSave()">💾 保存功能</button><button onclick="featHideForm()">取消</button><span class="note" id="f_msg"></span></div>',
  '</div>',
  '<h2>🧩 热补丁（一键停用 / 清除已停用）</h2>',
  '<div class="sub2">Web 层小补丁，发布即生效（客户端启动 1.5 秒后拉取）。已停用的补丁可点「清除」删掉；生效中的要先停用再清除。</div>',
  '<div class="bar"><button class="pub" onclick="location.href=\'/admin/hotpatch\'">🤖 去热补丁页（自动写补丁 / 发布）</button><span class="note" id="hpState"></span></div>',
  '<div class="row" id="hpList"></div>',
  '<h2>🐞 自动修 Bug（全自动 · 无需人工复核）</h2>',
  '<div class="sub2">自动收集上报 / 反馈 / 前端源码 / 发版产物 → 自动提取问题 → 自动修复 → 自动复检 → 自动优化功能。服务启动即自动运行并按周期巡检，任何问题都自动处置或自动排队重试，不需要人工复核。</div>',
  '<div class="bar"><span id="bugState" class="note"></span><button class="pub" id="bugRunBtn" onclick="bugRun()">🐞 立即体检（可选，平时自动运行）</button></div>',
  '<div class="row" id="bugList"></div>',
  '<h2>🧩 反馈自动长出新功能 · 📦 自动批量下发</h2>',
  '<div class="sub2">自动提取反馈 / 建议 / 上报里的新功能诉求 → 去重后自动加入功能清单 → 自动同步功能快照 → 自动注入桌面端与开发者端 → 自动优化修复 → 自动生成多架构批量分发清单。全程无需人工复核。</div>',
  '<div class="bar"><span id="flowState" class="note"></span><button class="pub" onclick="flowRun()">🧠 立即跑一轮（可选，平时自动运行）</button></div>',
  '<div class="row" id="flowList"></div>',
  '<h2>🛠️ 开发者端运维（审计 · 趋势 · 灰度 · 发布闭环 · 真机冒烟 · 告警分级）</h2>',
  '<div class="sub2">发布闭环：上传（配置 KH_DEPLOY_CMD 才真的上传）→ 回读远端清单核对版本与 SHA256，不一致就明确报「仅本地就绪」。灰度：同一匿名设备 ID 稳定落组，失败率超阈值自动暂停放量。审计：自愈 / 发布 / 功能增删 / 回滚 / 自动化全部留痕。</div>',
  '<div class="bar"><span id="opsState" class="note"></span>',
  '<button class="pub" onclick="opsPublish()">📤 发布并校验</button>',
  '<button onclick="opsRollback()">↩️ 回滚到指定版本</button>',
  '<button onclick="opsToggleRollout()">🎚️ 暂停 / 恢复放量</button>',
  '<button onclick="opsLoad()">⟳ 刷新运维</button></div>',
  '<div class="cards" id="opsCards"></div>',
  '<div class="row" id="opsTrend"></div>',
  '<div class="row" id="opsAudit"></div>',
  '<h2>🌐 资源覆盖 · 播放回传 · 问题自动跟进（全自动 · 无需人工）</h2>',
  '<div class="sub2">自动探测全部频道与网络平台 → 自动生成带版本号的统一目录（客户端可增量热更新，源修好不用发新版）→ 客户端播放失败自动回传 → 失败率超阈值自动建单 → 频道自动换成可用源并复检 → 通过自动关单；平台侧受限自动降级展示并持续跟踪。每 7 天自动出覆盖周报。</div>',
  '<div class="bar"><span id="resState" class="note"></span>',
  '<button class="pub" onclick="resRun()">🔍 立即巡检（可选，平时每 15 分钟自动跑）</button>',
  '<button onclick="resAdd()">➕ 接入第三方网站</button>',
  '<button onclick="resLoad()">⟳ 刷新资源</button></div>',
  '<div class="cards" id="resCards"></div>',
  '<div class="row" id="resIssues"></div>',
  '</div><script>' + KH_ASK_JS,
  '(function(){var _f=window.fetch?window.fetch.bind(window):null;if(!_f)return;window.fetch=function(u,o){o=o||{};var t="";try{t=localStorage.getItem("khAccessToken")||""}catch(e){}if(t){var h=o.headers;if(!h||typeof h!=="object"||typeof h.append!=="function"){o.headers=Object.assign({},(h&&typeof h==="object")?h:{},{"X-KH-Access-Token":t})}}return _f(u,o)}})();',
  '(function(){try{var q=new URLSearchParams(location.search).get("token");if(q){localStorage.setItem("khAccessToken",q);}}catch(e){}})();',
  'function setAccessToken(){var cur="";try{cur=localStorage.getItem("khAccessToken")||""}catch(e){}fetch("/api/dev/access-token",{cache:"no-store"}).then(function(r){return r.ok?r.json():null}).then(function(d){var tok=(d&&d.token)||"";if(tok){try{if(window.khCopy)window.khCopy(tok)}catch(e){}}window.khAsk("中枢访问口令（本机已自动填入并复制；局域网/深开鸿设备填这一串）：\\n"+tok+"\\n\\n留空=清空口令。如需换新口令，点「确定」后到 /api/dev/access-token 重置或联系开发端。",cur||tok).then(function(v){if(v===null)return;try{localStorage.setItem("khAccessToken",v)}catch(e){}location.reload();});}).catch(function(){window.khAsk("填写中枢访问口令（未开启口令时留空即可）：",cur).then(function(v){if(v===null)return;try{localStorage.setItem("khAccessToken",v)}catch(e){}location.reload();});});}',
  'function featVerLoad(){fetch("/api/features",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var e=document.getElementById("featVer");if(e&&d.version)e.textContent="功能 v"+(d.version.versionName||"-")+" · "+d.version.count+" 项 · "+(d.version.inSync?"已随发版同步":"清单有改动，待发版");}).catch(function(){})}',
  'setTimeout(featVerLoad,400);',
  'function hpLoad(){var el=document.getElementById("hpList");if(!el)return;fetch("/api/hotpatch/list",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(!d||!d.ok){el.innerHTML="<div class=empty>读取失败</div>";return;}var ps=d.patches||[];var st=document.getElementById("hpState");if(st)st.textContent="共 "+ps.length+" 个 · 生效 "+ps.filter(function(p){return p.active!==false}).length+" 个";if(!ps.length){el.innerHTML="<div class=empty>还没发过补丁</div>";return;}el.innerHTML=ps.map(function(p){var act=p.active===false?"<span style=\\"color:#F5C542\\">已停用</span>":"<span style=\\"color:#7EE0A0\\">生效中</span>";var btn=p.active!==false?"<button class=\\"fix\\" onclick=\\"hpOff(\'"+p.id+"\')\\">停用</button>":"<button onclick=\\"hpDel(\'"+p.id+"\')\\">🗑 清除</button>";return "<div class=\\"row\\" style=\\"margin-bottom:8px\\"><div style=\\"flex:1;min-width:200px\\"><b>"+esc(p.id)+"</b> <span style=\\"color:#8A8FA3\\">v"+esc(p.version||"")+"</span> · "+act+(p.hit&&p.hit.hits?(" · 已下发 "+p.hit.devices+" 台"):"")+(p.note?" · "+esc(p.note):"")+"</div>"+btn+"</div>"}).join("");}).catch(function(){el.innerHTML="<div class=empty>读取失败</div>"})}',
  'function hpOff(id){if(!confirm("停用 "+id+"？停用后客户端不再下发，已应用的机器下次启动回退到包内原版。"))return;fetch("/api/hotpatch/deactivate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:id})}).then(function(r){return r.json()}).then(function(d){if(!d.ok)alert("停用失败："+(d.error||""));hpLoad();})}',
  'function hpDel(id){if(!confirm("清除补丁 "+id+"？这条记录和补丁文件都会删掉，不可恢复。"))return;fetch("/api/hotpatch/remove",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:id})}).then(function(r){return r.json()}).then(function(d){if(!d.ok)alert("清除失败："+(d.error||""));hpLoad();})}',
  'setTimeout(hpLoad,1000);',
  'function bugRender(x){var st=document.getElementById("bugState");var el=document.getElementById("bugList");if(!x){if(st)st.textContent="全自动体检运行中";if(el)el.innerHTML="<div class=empty>服务启动后自动运行，无需人工操作</div>";return;}var s=x.summary||{};if(st)st.textContent="最近 "+tm(x.finishedAt)+" · 发现 "+(s.total||0)+" 项 · 自动处置 "+(s.autoHandled||s.fixed||0)+" 项 · "+(s.verified?"✅ 自动复检通过（第 "+(s.rounds||1)+" 轮）":"♻️ 已自动排队，下一轮继续（无需人工复核）");var arr=(x.bugs||[]).slice(0,12).map(function(b){return "<div class=item><div class=t>✅ 已自动处置 "+esc(b.title)+"</div><div class=m>"+esc(b.detail||"")+(b.fixMsg?(" · "+esc(b.fixMsg)):"")+"</div></div>";}).join("");if(el)el.innerHTML=arr||"<div class=empty>本轮未发现问题 ✅ 自动复检通过</div>";}',
  'function bugLoad(){fetch("/api/bugfix",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){bugRender(d.lastRun);}).catch(function(){})}',
  'function bugRun(){var b=document.getElementById("bugRunBtn");if(b){b.disabled=true;b.textContent="🐞 自动处置中…";}fetch("/api/bugfix/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(b){b.disabled=false;b.textContent="🐞 立即体检（可选，平时自动运行）";}bugRender(d.result);var s=(d.result&&d.result.summary)||{};var u=document.getElementById("upd");if(u)u.textContent=d.ok?"✅ 自动修 Bug 完成：发现 "+(s.total||0)+" 项，全部自动处置 "+(s.autoHandled||s.fixed||0)+" 项，"+(s.verified?"自动复检通过":"已自动排队，下一轮继续（无需人工复核）"):"❌ 自动修 Bug 失败";}).catch(function(){if(b){b.disabled=false;b.textContent="🐞 立即体检（可选，平时自动运行）";}})}',
  'setTimeout(bugLoad,700);setInterval(bugLoad,30000);',
  'function flowRender(d){var st=document.getElementById("flowState");var el=document.getElementById("flowList");if(!d){if(st)st.textContent="自动闭环运行中";return;}var m=d.mining||{},b=d.batch||{},f=d.features||{},dv=d.delivery||{},os=d.deviceOptimization||{},bf=(d.bugfix||{}).summary||{};var archs=Object.keys(b.archs||{});var ready=archs.filter(function(a){return b.archs[a].status==="ready"});if(st)st.textContent="最近 "+tm(m.finishedAt||b.generatedAt)+" · 自动提取 "+((m.candidates||[]).length)+" 项 · 自动添加 "+((m.added||[]).length)+" 项 · 功能 "+(f.count||0)+" 项 · 批量产物 "+ready.length+"/"+archs.length;var rows=[];rows.push("<div class=item><div class=t>🧩 反馈建议自动提取新功能（零人工复核）</div><div class=m>扫描反馈文本 "+(m.scannedTexts||0)+" 条 → 命中 "+((m.candidates||[]).length)+" 项 → 自动添加 "+(esc((m.added||[]).join("、")||"本轮无新增（已幂等）"))+" · 快照"+(m.stampSynced?"已自动同步":"无需变更")+"</div></div>");rows.push("<div class=item><div class=t>📦 自动批量下发</div><div class=m>"+archs.map(function(a){return a+":"+(b.archs[a].status==="ready"?"原生包就绪":"回退 x64")}).join(" · ")+(b.hap?" · 开鸿 HAP "+(b.hap.size||0)+" B":" · HAP 待出包")+"</div></div>");rows.push("<div class=item><div class=t>🌐 所有包不限设备 · 不限内存 · 自动更新</div><div class=m>通道 "+Object.keys(dv.channels||{}).join(" / ")+" · 内存档 "+Object.keys(dv.memoryTiers||{}).join(" / ")+" · "+(dv.devicePolicy&&dv.devicePolicy.unrestricted?"任意设备可用":"设备受限")+" · "+(dv.autoUpdate&&dv.autoUpdate.contentAlwaysLatest?"内容自动保持最新":"更新待同步")+" · 低内存/未知设备自动保底免安装在线版</div></div>");rows.push("<div class=item><div class=t>🖥️ OS 版本检测回传 · 自动优化 · 自动修复 · 同步下发</div><div class=m>"+(os.followAllOSVersions?"跟随所有操作系统版本":"适配矩阵生成中")+" · "+Object.keys(os.families||{}).length+" 个系统家族 / "+((os.summary||{}).osVersions||0)+" 个版本 · 自动修复 "+((os.summary||{}).fixesApplied||0)+" 项 · 人工项 "+((os.summary||{}).manual||0)+" · 结果随下发清单 / 功能同步自动更新</div></div>");rows.push("<div class=item><div class=t>🔧 自动优化修复</div><div class=m>发现 "+(bf.total||0)+" 项 / 自动处置 "+(bf.autoHandled||bf.fixed||0)+" 项 / 人工项 "+(bf.manual||0)+" / "+(bf.verified?"自动复检通过":"已自动排队重试")+"</div></div>");if(el)el.innerHTML=rows.join("");}',
  'function flowLoad(){fetch("/api/flow",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){flowRender(d);}).catch(function(){})}',
  'function flowRun(){var b=document.getElementById("flowState");if(b)b.textContent="🧠 自动提取与下发中…";fetch("/api/features/mine",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(){return fetch("/api/bugfix/run",{method:"POST",cache:"no-store"})}).then(function(){flowLoad()}).catch(function(){flowLoad()})}',
  'setTimeout(flowLoad,900);setInterval(flowLoad,30000);',
  // 看板（桌面主窗口默认页）也自动回传 OS 版本：任何打开看板的端都会参与自动优化与同步更新
  'function osReport(){try{var ua=navigator.userAgent||"",pf=/ArkWeb|OpenHarmony|HarmonyOS|KaihongOS/i.test(ua)?"harmony":(/Android|iPhone|iPad/i.test(ua)?"mobile":"desktop"),d={schema:1,kind:"device-profile",deviceId:"",platform:pf,os:ua,osFullName:ua,ua:ua,mem:navigator.deviceMemory||4,arch:/arm64|aarch64/i.test(ua)?"arm64":"x64",appCode:(window.KH_APP_CODE||0),screenW:window.innerWidth||0,screenH:window.innerHeight||0};try{d.deviceId=localStorage.getItem("khDeviceId")||""}catch(e){}fetch("/api/device/report",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d),cache:"no-store"}).then(function(){}).catch(function(){})}catch(e){}}',
  'setTimeout(osReport,1500);setInterval(osReport,600000);',
  /* 1.7.170：运维看板中文化 —— 上报里原样带英文 UA / Win32 / HongHub-Desktop / probably / fragLoadTimeOut，
     开发端看得费劲。这里只做「展示层翻译」，底层数据一字不改（排查仍能看原始值），
     每种映射都留兜底：认不出就显示原文，绝不吞字段。 */
  'function zhUA(ua){ua=String(ua||"");var os="";var m=ua.match(/Windows NT (\\d+\\.\\d+)/);if(m){os="Windows "+({"10.0":"10/11","6.3":"8.1","6.2":"8","6.1":"7"}[m[1]]||m[1]);}else if(/OpenHarmony|KaihongOS|HarmonyOS|ArkWeb/i.test(ua)){os="开源鸿蒙";}else if(/Android/i.test(ua)){os="安卓";}else if(/iPhone|iPad/i.test(ua)){os="iOS";}else if(/Mac OS X/i.test(ua)){os="macOS";}else if(/Linux/i.test(ua)){os="Linux";}var b=ua.match(/(Chrome|Edg|Firefox|Safari)\\/([\\d]+)/);var el=/Electron/i.test(ua)?"Electron 壳":"";var v=ua.match(/鸿汇影[^\\/]*\\/([\\d.]+)/);var L=[];if(os)L.push(os);if(b)L.push(b[1]+" "+b[2]);if(el)L.push(el);if(v)L.push("客户端 v"+v[1]);return L.join(" · ")||"未识别终端";}',
  'function zhPlatform(p){p=String(p||"");if(/^win/i.test(p))return "Windows";if(/darwin|^mac/i.test(p))return "macOS";if(/harmony|kaihong|ohos/i.test(p))return "开源鸿蒙";if(/android/i.test(p))return "安卓";if(/ios/i.test(p))return "iOS";if(/linux/i.test(p))return "Linux";return p||"未知系统";}',
  'function zhArch(a,ua){a=String(a||"");if(/arm64|aarch64/i.test(a))return "ARM 64 位";if(/^arm/i.test(a))return "ARM 32 位";if(/x64|amd64|x86_64/i.test(a))return "x86 64 位";if(/ia32-or-unknown/i.test(a))return "32 位或未知";if(/x86|ia32/i.test(a))return "x86 32 位";if(!a&&/Win64|WOW64|x64/i.test(String(ua||"")))return "x86 64 位";return a||"未知架构";}',
  'function zhModel(m){m=String(m||"");if(!m)return "";if(/^honghub-desktop$/i.test(m))return "鸿汇影桌面版";if(/^honghub/i.test(m))return "鸿汇影";return m;}',
  'function zhCodec(cd){var N={h264:"H.264",h265:"H.265",hevc:"H.265",vp9:"VP9",av1:"AV1",mkv:"MKV 容器"};var V={probably:"支持",maybe:"可能支持",not:"不支持","":"未测","true":"支持","false":"不支持"};var L=[];Object.keys(cd||{}).forEach(function(k){var v=cd[k];L.push((N[k]||k)+" "+(V[String(v==null?"":v)]||v));});return L.join(" · ")||"未上报";}',
  'function zhKind(k){k=String(k||"");var M={"promise":"Promise 未捕获",fragLoadTimeOut:"分片加载超时",network:"网络异常",timeout:"超时",TypeError:"类型错误",ReferenceError:"引用错误",SyntaxError:"语法错误",Error:"一般错误",error:"一般错误"};if(M[k])return M[k];if(/^[A-Za-z][A-Za-z.]*Error$/.test(k))return "错误（"+k+"）";return k||"未分类";}',
  'function zhCode(c){c=String(c||"");var M={promise:"Promise 未捕获",fragLoadTimeOut:"分片超时",network:"网络断开",timeout:"请求超时"};return M[c]||c;}',
  'function zhVer(v){v=String(v==null?"":v);if(!v)return "-";var M={"-desktop":"（桌面版）","-harmony":"（开鸿版）","-kaihong":"（开鸿版）","-store":"（商店版）","-mobile":"（手机版）","-dev":"（开发者版）"};var out=v;Object.keys(M).forEach(function(k){if(out.length>k.length&&out.slice(out.length-k.length)===k)out=out.slice(0,out.length-k.length)+M[k];});return out;}',
  'function zhDev(x){var hw=(x&&x.hw)||{};var L=[];var s=zhUA(x&&x.device||"");if(s!=="未识别终端")L.push(s);var pf=zhPlatform(hw.platform);if(pf&&s.indexOf(pf)<0)L.push(pf);L.push(zhArch(hw.arch,x&&x.device));if(hw.model)L.push("型号 "+zhModel(hw.model));return L.join(" · ");}',
  'function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}',
  'function tm(t){try{return new Date(t).toLocaleString("zh-CN",{hour12:false})}catch(e){return "-"}}',
  /* 1.7.170 自检合并：每台设备每次启动都报一条「自动体检」，原来在「问题类别 Top」里显示成 358 次，
     把真问题淹了。这里把自检单独折一行灰字，不计入问题排行。 */
  'function topHtml(s){var arr=(s&&s.top||[]).filter(function(x){return x.kind!=="自检";});var self=(s&&s.top||[]).filter(function(x){return x.kind==="自检";});var h=arr.map(function(x){return "<div class=item><div class=t>"+esc(zhKind(x.kind))+" · "+x.n+" 次</div></div>";}).join("");if(s&&Number(s.routine)>0){h+="<div class=item style=opacity:.55><div class=t>例行自检 · "+s.routine+" 条（状态汇报，不计入问题）</div></div>";}return h||"<div class=empty>暂无数据</div>";}',
  /* 1.7.170 维护巡检渲染 */
  'function mtLevel(l){return l==="bad"?"❌":(l==="warn"?"⚠️":"✅")}',
  'function mtRender(d){var st=document.getElementById("mtState"),el=document.getElementById("mtList");if(!d||!d.items){if(st)st.textContent=(d&&d.error)||"暂无巡检结果";if(el)el.innerHTML="<div class=empty>还没跑过巡检，点右侧「立即巡检」</div>";return;}var bad=0,warn=0;d.items.forEach(function(i){if(i.level==="bad")bad++;if(i.level==="warn")warn++;});if(st)st.textContent=(bad?("❌ 严重 "+bad+" 项"):"✅ 无严重项")+(warn?(" · ⚠️ 待处理 "+warn+" 项"):"")+" · 巡检于 "+tm(d.checkedAt)+(d.stale?"（已过期，建议重跑）":"");if(el)el.innerHTML=d.items.map(function(i){return "<div class=item"+(i.level==="bad"?" style=margin-right:0;border-color:#B03A2E":"")+"><div class=t>"+mtLevel(i.level)+" "+esc(i.title)+"</div><div class=m>"+esc(i.detail)+(i.fix?(" · 建议："+esc(i.fix)):"")+"</div></div>";}).join("")||"<div class=empty>全部正常 ✅</div>";}',
  'function mtLoad(){fetch("/api/maintain",{cache:"no-store"}).then(function(r){return r.json()}).then(mtRender).catch(function(){})}',
  'function mtRun(){var b=document.getElementById("mtBtn");if(b){b.disabled=true;b.textContent="巡检中…"}fetch("/api/maintain/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(d){mtRender(d);if(b){b.disabled=false;b.textContent="⟳ 立即巡检"}}).catch(function(){if(b){b.disabled=false;b.textContent="⟳ 立即巡检"}})}',
  'function bkRender(d){var s=document.getElementById("bkState");if(!s)return;if(!d||!d.ok){s.textContent="备份盘：读取失败";return;}var t=d.last?new Date(d.last.at).toLocaleString():"从未同步";var g=d.disk?(" · D 盘剩 "+d.disk.freeGB+" GB"):"";var b=d.badCount?(" · 异常 "+d.badCount+" 行"):" · 正常";s.textContent="备份盘：最近同步 "+t+b+g;}',
  'function bkLoad(){fetch("/api/backup/status",{cache:"no-store"}).then(function(r){return r.json()}).then(bkRender).catch(function(){})}',
  'function bkRun(){var s=document.getElementById("bkState");if(s)s.textContent="备份盘：已触发，正在同步…";fetch("/api/backup/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(s)s.textContent=d.ok?"备份盘：已触发，1-3 分钟后自动刷新":"备份盘：触发失败 "+(d.error||"");setTimeout(bkLoad,120000);}).catch(function(){if(s)s.textContent="备份盘：触发请求失败";})}',
  'function bkLog(){fetch("/api/backup/status",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){window.khAsk("最近一次同步日志（"+((d.last&&d.last.name)||"还没有日志")+"）：",(d.tail||[]).join("\\n"),true)})}',
  'setTimeout(bkLoad,700);',
  /* 1.7.210+ 采集轮次：看最近一轮耗时/入库/未修好/下一轮时间 + 采集日志尾巴 */
  'function cpRender(d){var st=document.getElementById("cpState"),el=document.getElementById("cpList"),cd=document.getElementById("cpCards");if(!d||!d.ok){if(st)st.textContent="读取采集进度失败："+((d&&d.error)||"");return;}var c=d.lastCycle;if(!c){if(st)st.textContent="还没有跑过采集，点右侧「立即跑一轮采集」";if(el)el.innerHTML="<div class=empty>没有轮次记录</div>";return;}var t=c.totals||{},is=c.issues||{};if(st)st.textContent="本轮 "+tm(c.startedAt)+" 开始 · 耗时 "+(Math.round((c.tookMs||0)/100)/10)+" 秒 · 目录 v"+String(c.version||"-")+(d.nextAt?(" · 下一轮约 "+tm(d.nextAt)):"");if(cd)cd.innerHTML=[["本轮条目",t.items||0],["频道",t.channels||0],["平台",t.platforms||0],["可用",t.ok||0],["慢速",t.slow||0],["失效",t.dead||0],["受限",t.limited||0]].map(function(x){return "<div class=card><span>"+x[0]+"</span><b>"+x[1]+"</b></div>";}).join("");var L=[];L.push("<div class=item><div class=t>🩺 问题单：待处理 "+(is.open||0)+" · 跟踪 "+(is.tracking||0)+" · 已解决 "+(is.resolved||0)+" · 本轮自动修 "+(is.autoFixedThisRun||0)+"</div><div class=m>失败自动建单 → 自动换源 → 复检通过自动关单，全自动</div></div>");var h=c.hunt||{};L.push("<div class=item><div class=t>🔎 找源：候选池 "+(h.pool||0)+" 条 · 本轮检查 "+(h.checked||0)+" · 新增 "+(h.added||0)+(h.cached?" · 走缓存":"")+(h.error?(" · ⚠ "+esc(h.error)):"")+"</div></div>");var pl=c.play||{};var fail=(pl.topFailing||[]).filter(function(x){return x.fails>0});L.push("<div class=item><div class=t>▶️ 播放回传：样本 "+(pl.total||0)+" 条 · 有失败 "+(fail.length||0)+" 条</div><div class=m>"+(fail.slice(0,3).map(function(x){return esc(x.catalogId)+" 失败率 "+x.failRate+"%";}).join(" · ")||"近一轮没有播放失败")+"</div></div>");var tl=(d.tail||[]).slice(-6);if(tl.length)L.push("<div class=item style=opacity:.7><div class=t>📋 采集日志末 "+tl.length+" 行</div><div class=m style=white-space:pre-wrap;font-size:11px;line-height:1.5>"+esc(tl.join("\\n"))+"</div></div>");window.__cpAt=c.at||0;if(el)el.innerHTML=L.join("");}',
  'function cpLoad(){fetch("/api/catalog/progress",{cache:"no-store"}).then(function(r){return r.json()}).then(cpRender).catch(function(){var st=document.getElementById("cpState");if(st)st.textContent="读取采集进度失败";})}',
  'function cpRun(){var st=document.getElementById("cpState");if(st)st.textContent="正在跑一轮采集（探测全部源，通常 20–40 秒）…";fetch("/api/catalog/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(!d||!d.ok){if(st)st.textContent="采集失败："+((d&&d.error)||"");return;}var before=window.__cpAt||0;var n=0;var iv=setInterval(function(){n++;fetch("/api/catalog/progress",{cache:"no-store"}).then(function(rr){return rr.json()}).then(function(p){cpRender(p);var at=(p&&p.lastCycle&&p.lastCycle.at)||0;if(at!==before){clearInterval(iv);}else if(n>=24){clearInterval(iv);if(st)st.textContent="这一轮跑得比较久，稍后点「刷新」看结果";}}).catch(function(){if(n>=24)clearInterval(iv);});},5000);}).catch(function(){if(st)st.textContent="采集请求失败";})}',
  'setTimeout(cpLoad,800);setInterval(cpLoad,60000);',
  /* 1.7.210+ 客户日志 / 诊断包 */
  'function lgFillDevs(){fetch("/api/devices",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var devs=d.devices||{};window.__devIp={};var ids=Object.keys(devs);var opts=ids.map(function(k){var x=devs[k]||{};var rt=(x.real&&x.real.target)||"";var ip=(x.real&&x.real.ip)||x.ip||String(rt).split(":")[0]||"";if(ip)window.__devIp[k]=ip;var lb=(k||"?")+(x.model?(" · "+zhModel(x.model)):"")+(ip?(" · "+ip):"");return "<option value=\'"+esc(k)+"\'>"+esc(lb)+"</option>";}).join("");var a=document.getElementById("lgDev");if(a)a.innerHTML="<option value=\'\'>诊断包目标设备</option>"+opts;var b=document.getElementById("qTarget");if(b)b.innerHTML="<option value=\'all\'>全部设备（广播）</option>"+ids.map(function(k){return "<option value=\'"+esc(k)+"\'>"+esc(k)+"</option>";}).join("");}).catch(function(){})}',
  'window.__lgItems=[];',
  'function lgRender(d){var st=document.getElementById("lgState"),el=document.getElementById("lgList");if(!d||!d.ok){if(st)st.textContent="读取客户日志失败："+((d&&d.error)||"");return;}window.__lgItems=d.items||[];if(st)st.textContent="共 "+(d.total||0)+" 个日志文件（点「看末尾」读最后 200 行）";if(el)el.innerHTML=(d.items||[]).slice(0,40).map(function(x,i){return "<div class=item><div class=t>📄 "+esc(x.name)+"</div><div class=m>"+x.kb+" KB · "+tm(x.mtime)+"</div><button data-lg=\'"+i+"\'>看末尾</button></div>";}).join("")||"<div class=empty>还没有客户日志（客户版上报后会落在 logs/diag 下）</div>";}',
  'function lgLoad(){lgFillDevs();fetch("/api/logs/device",{cache:"no-store"}).then(function(r){return r.json()}).then(lgRender).catch(function(){var st=document.getElementById("lgState");if(st)st.textContent="读取客户日志失败";})}',
  'function lgRead(i){var x=(window.__lgItems||[])[i];if(!x)return;fetch("/api/logs/device/read?tail=200&name="+encodeURIComponent(x.name),{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(!d||!d.ok){alert("读取失败："+((d&&d.error)||""));return;}window.khAsk(d.name+"（"+d.kb+" KB · 末尾 "+d.lines.length+" 行）",d.lines.join("\\n"),true);}).catch(function(e){alert("读取失败："+e.message)})}',
  'function dpMake(){var sel=document.getElementById("lgDev");var v=sel?sel.value:"";if(!v){alert("先在下拉里选一台设备");return;}var ip0=(window.__devIp||{})[v]||"";window.khAsk("给这台设备打诊断包：\\n"+v+"\\n\\n填设备 IP（开鸿端填局域网地址，例如 192.168.1.20）：",ip0).then(function(ip){if(ip===null||!ip)return;var st=document.getElementById("lgState");if(st)st.textContent="诊断包生成中（截屏 + 日志，约 20–60 秒）…";fetch("/api/devices/diag-pack",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ip:String(ip).trim()}),cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(!d||!d.ok){if(st)st.textContent="诊断包失败："+((d&&d.error)||"");alert("诊断包失败："+((d&&d.error)||""));return;}if(st)st.textContent="诊断包已生成："+d.name;window.khAsk("诊断包已生成：\\n"+d.name+"\\n点确定立即下载，之后也能在「📦 诊断包历史」里再下。","").then(function(){if(d.downloadUrl)location.href=d.downloadUrl;});}).catch(function(e){if(st)st.textContent="诊断包请求失败："+e.message;});});}',
  'function dpHist(){fetch("/api/devices/diag-packs",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var items=(d&&d.items)||[];var el=document.getElementById("lgList");if(!items.length){if(el)el.innerHTML="<div class=empty>还没生成过诊断包（在上面选设备后点「给该设备打诊断包」）</div>";return;}if(el)el.innerHTML="<div class=item style=opacity:.8><div class=t>📦 诊断包历史 "+items.length+" 个</div></div>"+items.map(function(x){return "<div class=item><div class=t>📦 "+esc(x.name)+"</div><div class=m>"+x.kb+" KB · "+tm(x.mtime)+"</div><a href=\'/api/devices/diag-pack/download?name="+encodeURIComponent(x.name)+"\' target=\'_blank\'>下载</a></div>";}).join("");}).catch(function(){})}',
  'if(document.addEventListener)document.addEventListener("click",function(e){var t=e.target;if(!t||!t.getAttribute)return;var g=t.getAttribute("data-lg");if(g!==null&&g!==""){lgRead(Number(g));}});',
  /* 1.7.210+ 设备指令队列：检查更新 / 立即回传 / 重载 / 诊断包 / 远程重启 / 切版本 */
  'function qLabel(a,M){return (M&&M[a]&&M[a].label)||a}',
  'function qRender(d){var st=document.getElementById("qState"),el=document.getElementById("qList");if(!d||!d.ok){if(st)st.textContent="读取队列失败："+((d&&d.error)||"");return;}window.__qActions=d.actions||{};var items=d.items||[];if(st)st.textContent="队列 "+(d.total||0)+" 条（客户端 60 秒内领取）";if(el)el.innerHTML=items.slice(0,15).map(function(e){var stTxt=e.state==="done"?"<span style=\'color:#7EE0A0\'>已执行</span>":(e.state==="cancelled"?"已取消":(e.state==="expired"?"已过期":"<span style=\'color:#F5C542\'>待领取</span>"));var who=e.ids||[];var tg=(who.length===1&&(who[0]==="all"||who[0]==="*"))?"全部设备":(who.length+" 台设备");var acked=(e.consumedBy||[]).length;return "<div class=item><div class=t>"+qLabel(e.action,window.__qActions)+" · "+tg+" · "+stTxt+"</div><div class=m>"+esc(tm(e.at))+(e.version?(" · 目标 v"+esc(e.version)):"")+(e.percent&&e.percent<100?(" · 灰度 "+e.percent+"%"):"")+(e.note?(" · "+esc(e.note)):"")+(acked?(" · 已回报 "+acked+" 台"):"")+"</div></div>";}).join("")||"<div class=empty>队列是空的</div>";}',
  'function qLoad(){lgFillDevs();fetch("/api/devices/queue",{cache:"no-store"}).then(function(r){return r.json()}).then(qRender).catch(function(){var st=document.getElementById("qState");if(st)st.textContent="读取队列失败";})}',
  'function qAdd(){var a=(document.getElementById("qAction")||{}).value||"update";var t=(document.getElementById("qTarget")||{}).value||"all";var go=function(ver){var body={ids:[t],action:a,note:""};if(ver)body.version=ver;fetch("/api/devices/queue/add",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var st=document.getElementById("qState");if(!d||!d.ok){if(st)st.textContent="下发失败："+((d&&d.error)||"");alert("下发失败："+((d&&d.error)||""));return;}if(st)st.textContent="已下发，客户端 60 秒内领取并回报"+(a==="restart"?"（远程重启只对 1.7.211 及以后客户端生效，1.7.210 及更早会回报已执行但不动作）":"");qLoad();}).catch(function(e){alert("下发失败："+e.message)});};if(a==="rollback"){window.khAsk("切回哪个版本？（例如 1.7.204）","").then(function(v){if(v===null||!v)return;go(String(v).trim());});return;}go("");}',
  'function qClear(){if(!confirm("清空设备指令队列？未领取的指令都不会再执行。"))return;fetch("/api/devices/queue/clear",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var st=document.getElementById("qState");if(st)st.textContent=d&&d.ok?"队列已清空":"清空失败";qLoad();}).catch(function(){})}',
  'setTimeout(qLoad,1000);setInterval(qLoad,60000);',
  /* 1.7.210+ 设备台账导出 CSV（含客户名与硬件，Excel 直接打开不乱码） */
  'function devCsv(){fetch("/api/devices",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var devs=(d&&d.devices)||{};var notes=window.__notes||{};function cell(v){return String(v==null?"":v).replace(/[\\r\\n]+/g," ").replace(/,/g,"，").replace(/"/g,"");}var cols=["设备ID","客户名","系统","系统版本","架构","厂商","型号","CPU","核心数","内存GB","显卡","屏幕","客户端版本","需更新","最近上报","上报次数","进过安全模式"];var rows=[cols.join(",")];Object.keys(devs).forEach(function(k){var x=devs[k]||{},hw=x.hw||{},up=x.update||{};rows.push([k,notes[k]||"",x.familyLabel||zhPlatform(x.family||""),x.osVersion||"",zhArch(x.arch,x.osName),x.vendor||"",x.model||"",x.cpu||"",x.cores||"",x.totalMemGB||"",(hw.gpu||[]).join(" / "),((x.screenW||0)+"×"+(x.screenH||0)),(up.clientVersionCode?("v"+(up.versionName||(up.latest&&up.latest.versionName)||"")):""),(up.needUpdate?"是":"否"),tm(x.at||x.lastAt),x.reports||"",(x.safeMode?"是":"否")].map(cell).join(","));});if(rows.length<2){alert("还没有设备可导出");return;}var csv="\\ufeff"+rows.join("\\r\\n");try{var blob=new Blob([csv],{type:"text/csv;charset=utf-8"});var a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="鸿汇影设备台账-"+new Date().toISOString().slice(0,10)+".csv";document.body.appendChild(a);a.click();setTimeout(function(){try{URL.revokeObjectURL(a.href);a.remove();}catch(e){}},1500);var di=document.getElementById("devInfo");if(di)di.textContent="已导出 "+(rows.length-1)+" 台设备";}catch(e){window.khAsk("导出失败，已复制到剪贴板（可粘到 Excel）",csv,true);}}).catch(function(e){alert("导出失败："+e.message)})}',  'setTimeout(mtLoad,300);setInterval(mtLoad,300000);',
  /* 1.7.170 客户备注名：把匿名设备 ID 绑成「张哥/某厂」，点设备卡即可编辑 */
  'function noteOf(id){var n=(window.__notes||{})[id||""]||"";return n;}',
  'function noteTag(id){var n=noteOf(id);return n?("<span style=\\"color:#F5C542\\">【"+esc(n)+"】</span> "):"";}',
  'function mtNote(id){var cur=noteOf(id);window.khAsk("给这台设备起个名字（客户 / 位置 / 用途），留空清除：",cur).then(function(v){if(v===null)return;fetch("/api/devices/note",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({deviceId:id,note:v}),cache:"no-store"}).then(function(r){return r.json()}).then(function(d){if(d&&d.ok){window.__notes=window.__notes||{};window.__notes[id]=d.note||"";load();}}).catch(function(){});});}',
  'function loadNotes(){return fetch("/api/devices/notes",{cache:"no-store"}).then(function(r){return r.json()}).then(function(n){window.__notes=(n&&n.notes)||{};}).catch(function(){})}',
  /* 设备名点击走事件委托，避免在拼接的 HTML 里嵌引号 */
  'if(document.addEventListener)document.addEventListener("click",function(e){var t=e.target;if(t&&t.className==="dc"){mtNote(t.getAttribute("data-id")||"");}});',
  /* 1.7.170 设备离线判定：7 天没上报标「可能流失」，30 天标「已失联」 */
  'function offTag(x){var t=Number(x&&x.lastAt)||0;if(!t)return "";var d=(Date.now()-t)/86400000;if(d>=30)return "<span style=\\"color:#8A8FA3\\"> · 已失联 "+Math.floor(d)+" 天</span>";if(d>=7)return "<span style=\\"color:#F5C542\\"> · "+Math.floor(d)+" 天未上报</span>";return "";}',
  /* 1.7.171 设备清除：单台清除 / 按未上报天数清理 / 清空全部（运维看板「按设备查看」） */
  'function devDelBtn(id,aliases){var all=[id].concat(Array.isArray(aliases)?aliases:[]);var s=String(all.join(",")).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]});var n=all.length;return "<div style=\\"margin-top:6px\\"><button class=\\"fix\\" data-dids=\\""+s+"\\" onclick=\\"devDel(this.getAttribute(\'data-dids\'))\\">🗑 清除这台设备"+(n>1?("（连同同机旧 ID 共 "+n+" 个）"):"")+"</button></div>";}',
  'function devDel(idsStr){var ids=String(idsStr||"").split(",").filter(Boolean);if(!ids.length)return;if(!confirm("清除设备 "+ids[0]+(ids.length>1?(" 及同机旧 ID 共 "+ids.length+" 个"):"")+"？\\n它的上报记录会从台账和列表里一起删掉，之后它再上报才会重新出现。"))return;fetch("/api/devices/remove",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({deviceIds:ids})}).then(function(r){return r.json()}).then(function(d){if(!d.ok){alert("清除失败："+(d.error||""));return;}load();}).catch(function(e){alert("清除失败："+e.message)})}',
  'function devPurgeTest(){if(!confirm("清除测试/内测设备（verify-* / baseline-* / dev-* 等）？\\n它们的上报记录和台账都会删掉。"))return;fetch("/api/devices/purge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({test:true})}).then(function(r){return r.json()}).then(function(d){if(!d.ok){alert(d.error||"没有测试设备可清");return;}alert("已清除 "+d.cleared+" 台测试设备");load();}).catch(function(e){alert("清除失败："+e.message)})}',
  'function devArchive(){if(!confirm("把 30 天未上报的设备归档到 devices-archive.jsonl？\\n（留档可查，不再占设备列表）"))return;fetch("/api/devices/archive",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({days:30})}).then(function(r){return r.json()}).then(function(d){if(!d.ok){alert("归档失败："+(d.error||""));return;}alert("已归档 "+(d.archivedDevices||0)+" 台设备（剩余 "+d.remainingDevices+" 台）");load();}).catch(function(e){alert("归档失败："+e.message)})}',
  'function devToggleAll(){window.__devAll=!window.__devAll;load();}',
  'function devPurge(n){if(!confirm("清除 "+n+" 天未上报的设备？\\n这些设备的上报记录和台账都会删掉，之后它们再上报会重新出现。"))return;fetch("/api/devices/purge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({days:n})}).then(function(r){return r.json()}).then(function(d){if(!d.ok){alert(d.error||"没有可清除的设备");return;}alert("已清除 "+d.cleared+" 台设备");load();}).catch(function(e){alert("清除失败："+e.message)})}',
  'function devClearAll(){if(!confirm("清空全部设备？\\n所有设备的上报记录和台账都会被删掉（不可恢复），确定继续？"))return;fetch("/api/devices/purge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({all:true})}).then(function(r){return r.json()}).then(function(d){if(!d.ok){alert("清空失败："+(d.error||""));return;}alert("已清空 "+d.cleared+" 台设备");load();}).catch(function(e){alert("清空失败："+e.message)})}',
  'function load(){loadNotes();var sel=document.getElementById("devSel"),dv=sel?sel.value:"";fetch("/api/reports?limit=60"+(dv?("&deviceId="+encodeURIComponent(dv)):""),{cache:"no-store"}).then(r=>r.json()).then(d=>{',
  'var s=d.stats||{},c=document.getElementById("cards");',
  'c.innerHTML=[["上报次数",s.reports||0],["匿名设备",s.devices||0],["问题累计",(s.issues||0)+(s.routine?("（另例行自检 "+s.routine+" 条）"):"")],["近24小时",s.last24||0],["问题闭环率",(s.closure?s.closure.rate+"%":"—")]].map(x=>"<div class=card><span>"+x[0]+"</span><b>"+x[1]+"</b></div>").join("");',
  'document.getElementById("top").innerHTML=topHtml(s);',
  'var dvs=d.devices||[];var _q=((document.getElementById("devQ")||{}).value||"").trim().toLowerCase();if(_q){dvs=dvs.filter(function(x){var hw=x.hw||{};return [x.deviceId,x.version,noteOf(x.deviceId),hw.model,hw.platform,x.device||""].join(" ").toLowerCase().indexOf(_q)>=0;});}if(sel){var keep=dv;sel.innerHTML="<option value=\\"\\">全部设备（"+dvs.length+" 台）</option>"+dvs.map(function(x){var lb=(x.deviceId||"?")+(x.version?(" · v"+zhVer(x.version)):"")+(x.safeMode?" · ⚠安全模式":"");return "<option value=\\""+esc(x.deviceId||"")+"\\""+((x.deviceId||"")===keep?" selected":"")+">"+esc(lb)+"</option>";}).join("");}',
  'var dl=document.getElementById("devList");if(dl)dl.innerHTML=dvs.slice(0,window.__devAll?9999:24).map(function(x){var hw=x.hw||{},cd=x.codec||{};var cdm=Object.keys(cd).map(function(k){return k+":"+(cd[k]||"-")}).join(" / ")||"未上报";return "<div class=item"+(x.safeMode?" style=\\"border-color:#B03A2E\\"":"")+"><div class=t>"+noteTag(x.deviceId)+"<span class=\\"dc\\" data-id=\\""+esc(x.deviceId||"")+"\\" style=\\"cursor:pointer\\" title=\\"点击设置客户名\\">"+esc(x.deviceId||"?")+"</span>"+(x.safeMode?" ⚠ 进过安全模式":"")+((x.aliases&&x.aliases.length)?(" <span style=\\"color:#8A8FA3\\">· 同机多ID ×"+x.aliases.length+"</span>"):"")+offTag(x)+"</div><div class=m>"+esc(zhDev(x))+" · v"+esc(zhVer(x.version||"-"))+" · 上报 "+x.n+" 次</div><div class=m>CPU "+(hw.cores||"?")+" 核 · 内存 "+(hw.memGB?hw.memGB+"GB":"?")+" · "+esc(hw.screen||"?")+(hw.model?(" · 型号 "+esc(zhModel(hw.model))):"")+"</div><div class=m>编解码 "+esc(zhCodec(cd))+" · 最近 "+tm(x.lastAt)+"</div>"+devDelBtn(x.deviceId,x.aliases)+"</div>";}).join("")||"<div class=empty>还没有设备上报</div>";',
  'var di=document.getElementById("devInfo");if(di)di.textContent=dv?("已筛选 "+dv+" · "+d.reports.length+" 条"):("共 "+dvs.length+" 台设备 / "+d.total+" 条上报"+((!window.__devAll&&dvs.length>24)?("（只显示前 24 台，点「显示全部 / 收起」看全部）"):""));',
  'var rs=d.reports||[];document.getElementById("list").innerHTML=rs.slice(0,20).map(r=>"<div class=item><div class=t>"+esc(zhVer(r.version))+" · "+noteTag(r.deviceId)+esc(r.deviceId)+(r.safeMode?" · ⚠安全模式":"")+(r.edition?" · "+esc(r.edition)+(r.customer?"/"+esc(r.customer):""):"")+"</div><div class=m>"+esc(zhDev(r))+"</div><div class=m>"+((r.hw&&r.hw.cores)?(r.hw.cores+" 核 · "+(r.hw.memGB||"?")+"GB · "+esc(r.hw.screen||"")+" · "):"")+tm(r.receivedAt)+" · "+r.issues.length+" 条 · 源清单 v"+(r.summary.manifest||0)+"</div></div>").join("")||"<div class=empty>还没有收到上报</div>";',
  'var all=[];rs.forEach(r=>r.issues.forEach(i=>all.push({i:i,d:r})));',
  // 1.7.126：问题明细按「类型 + 错误码」合并，2 小时内为主区、更早折叠，避免同一条 401 重复成几十张卡
  "var now=Date.now(),g={};all.forEach(function(x){var i=x.i,k=i.kind+'|'+(i.code||'');var o=g[k];if(!o){o=g[k]={kind:i.kind,code:i.code||'',n:0,dev:{},views:{},msg:i.msg||'',last:0,first:0};}o.n+=(i.n||1);o.dev[x.d.deviceId||'-']=1;if(i.view)o.views[i.view]=1;var t=i.ts||0;if(t>=o.last){o.last=t;if(i.msg)o.msg=i.msg;}if(!o.first||(t&&t<o.first))o.first=t;});",
  "var arr=Object.keys(g).map(function(k){return g[k]}).sort(function(a,b){return b.last-a.last});var fresh=arr.filter(function(o){return now-o.last<=7200000});var old=arr.filter(function(o){return now-o.last>7200000});",
  "function nDev(o){return Object.keys(o.dev).length}function vS(o){return Object.keys(o.views).join('/')||'-'}function dS(o){return Object.keys(o.dev).slice(0,1).join('')}",
  "function card(o,gray){return '<div class=item'+(gray?' style=opacity:.55':'')+'><div class=t><span class=tag'+(gray?'':' e')+'>'+esc(zhKind(o.kind))+'</span>&nbsp;'+esc(zhCode(o.code||''))+' ×'+o.n+'<span class=m> · '+nDev(o)+' 台设备</span></div><div class=m>'+esc(o.msg)+'</div><div class=m>'+(o.first&&o.first!==o.last?('首次 '+tm(o.first)+' · 最近 '+tm(o.last)):('最近 '+tm(o.last)))+' · '+esc(vS(o))+' · '+esc(dS(o))+'</div></div>'}",
  "var htmlH=fresh.map(function(o){return card(o,o.kind==='自检')}).join('')||'<div class=empty>近 2 小时没有新问题</div>';if(old.length){htmlH+='<details style=margin-top:10px><summary style=cursor:pointer;color:#7E93B4>历史 '+old.length+' 类（2 小时前，点开看）</summary>'+old.map(function(o){return card(o,true)}).join('')+'</details>'}",
  "document.getElementById('detail').innerHTML=htmlH;document.getElementById('top').innerHTML=topHtml(s);",
  'document.getElementById("upd").textContent="更新于 "+tm(Date.now())+(s.writable?"":" · 只读模式");',
  '}).catch(e=>document.getElementById("upd").textContent="加载失败："+e.message)}',
  'function fix(){var b=document.querySelector("button.fix");b.disabled=true;b.textContent="🔧 自愈中…";',
  'fetch("/api/fix",{method:"POST",cache:"no-store"}).then(r=>r.json()).then(d=>{',
  'b.disabled=false;b.textContent="🔧 一键自愈（重排源 / 刷新清单）";',
  'document.getElementById("upd").textContent=(d.ok?"✅ "+d.msg:"❌ "+(d.error||"失败"))+" · "+tm(Date.now());',
  'setTimeout(load,1200);}).catch(e=>{b.disabled=false;b.textContent="🔧 一键自愈（重排源 / 刷新清单）";document.getElementById("upd").textContent="自愈失败："+e.message})}',
  'function diag(){var b=document.querySelector("button.pub");var u=document.getElementById("upd");if(u)u.textContent="🧪 正在采集诊断…";',
  'fetch("/api/diagnose",{cache:"no-store"}).then(r=>r.json()).then(function(d){',
  'if(!d||!d.ok){if(u)u.textContent="❌ 诊断失败";return;}',
  'var line=["构建 "+(d.buildId||"-"),"版本 "+(d.release&&d.release.versionName||"-"),"端口 "+(d.env&&d.env.port),',
  '"进程 "+(d.process&&d.process.pid)+" / node "+(d.process&&d.process.node),',
  '"源清单 v"+(d.sources&&d.sources.v)+" · 频道 "+(d.sources&&d.sources.channels)+" · 平台 "+(d.sources&&d.sources.sites),',
  '"目录 "+(d.catalog&&d.catalog.items)+" 条 / 可用 "+(d.catalog&&d.catalog.ok)+" · 库 "+(d.vod&&d.vod.count)+" 部",',
  '"磁盘空闲 "+(d.host&&d.host.diskFreeMB)+"MB · 内存 "+(d.host&&d.host.memUsedPct)+"% · 告警 "+(d.host&&d.host.alerts),',
  '"口令 "+(d.env&&d.env.accessTokenRequired?"已开启":"未开启")+" · 数据目录 "+(d.process&&d.process.dataDir)].join("\\n");',
  'if(u)u.textContent="🧪 诊断完成（详见弹窗，可复制）";',
  'window.khAsk("诊断完成（结果如下，可 Ctrl+A 整段复制给对方；点「取消」关闭）：",line,true);',
  '}).catch(function(e){if(u)u.textContent="诊断失败："+(e&&e.message||e);})}',
  'function snapExport(){var b=document.querySelector("button.pub");if(b){b.disabled=true;b.textContent="📦 打包中…";}',
  'fetch("/api/snapshot/export",{method:"POST",cache:"no-store",headers:{"Content-Type":"application/json"},body:"{}"}).then(r=>r.json()).then(function(d){',
  'if(b){b.disabled=false;b.textContent="📦 导出快照";}',
  'var u=document.getElementById("upd");if(u)u.textContent=(d&&d.ok)?("✅ 快照已生成："+d.file+" · "+Math.round((d.size||0)/1024)+"KB · "+d.files+" 个文件 · sha "+String(d.sha256||"").slice(0,12)):("❌ "+(d&&d.error||"失败"));',
  '}).catch(function(e){if(b){b.disabled=false;b.textContent="📦 导出快照";}var u=document.getElementById("upd");if(u)u.textContent="快照失败："+(e&&e.message||e);})}',
  'function updatePublish(){var b=document.querySelector("button.pub");b.disabled=true;b.textContent="🚀 发布中…";',
  'fetch("/api/update-publish",{method:"POST",cache:"no-store"}).then(r=>r.json()).then(d=>{',
  'b.disabled=false;b.textContent="🚀 一键同时更新发布";',
  'var ok=d&&d.ok;',
  'var msg=ok?("✅ 已更新并发布 v"+d.publish.versionName+" (#"+d.publish.versionCode+") · 源清单 v"+d.update.v):("❌ "+((d&&d.error)||"失败"));',
  'document.getElementById("upd").textContent=msg+" · "+tm(Date.now());',
  'if(ok)setTimeout(load,1500);}).catch(e=>{b.disabled=false;b.textContent="🚀 一键同时更新发布";document.getElementById("upd").textContent="发布失败："+e.message})}',
  'function autoLoad(){fetch("/api/automation",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){',
  'var s=document.getElementById("autoState");if(s)s.textContent="自动化："+(d.enabled?"✅ 已开启":"⛔ 已关闭")+" · 下次 "+tm(d.nextRunAt)+(d.lastRun?(" · 上次 "+(d.lastRun.ok?"✅":"❌")+" "+tm(d.lastRun.startedAt)):"");',
  'var rs=d.recent||[];var el=document.getElementById("auto");if(el)el.innerHTML=rs.slice(0,10).map(function(r){return "<div class=item><div class=t>"+(r.ok?"✅":"❌")+" 自动运行 · "+tm(r.startedAt)+"</div><div class=m>耗时 "+((r.finishedAt-r.startedAt)/1000).toFixed(1)+"s · "+(r.ok?("更新 v"+(r.result&&r.result.update&&r.result.update.v)+" / 发布 "+(r.result&&r.result.publish&&r.result.publish.versionName)):(r.result&&r.result.error||"失败"))+"</div></div>"}).join("")||"<div class=empty>还没有自动运行记录</div>";',
  '}).catch(function(e){})}',
  'function autoRun(){var b=document.getElementById("autoRunBtn");if(b){b.disabled=true;b.textContent="⚙️ 运行中…";}',
  'fetch("/api/automation/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json();}).then(function(d){',
  'if(b){b.disabled=false;b.textContent="⚙️ 立即运行自动化";}',
  'document.getElementById("upd").textContent=(d.ok?"✅ 已触发自动化运行":"❌ "+(d.error||"失败"))+" · "+tm(Date.now());',
  'setTimeout(autoLoad,1500);}).catch(function(e){if(b){b.disabled=false;b.textContent="⚙️ 立即运行自动化";}document.getElementById("upd").textContent="触发失败："+e.message})}',
  'function govLoad(){fetch("/api/govern",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){',
  'var s=document.getElementById("govState");if(s)s.textContent="智能自治："+(d.enabled?"✅ 自动开启（AUTO_GOVERN=1）":"⚙️ 手动");',
  'var rs=d.recent||[];var el=document.getElementById("gov");if(el)el.innerHTML=rs.slice(0,8).map(function(r){var res=r.result||{};return "<div class=item><div class=t>"+(r.ok?"✅":"❌")+" 自治 · "+tm(r.startedAt)+"</div><div class=m>提取问题 "+res.problemsFound+" · 修复 "+(res.fixed?(res.fixed.ok?"✅":"❌"):"跳过")+" · 优化剔除 "+(res.optimized?res.optimized.removed:0)+" · 新增功能 "+(res.featuresAdded||[]).length+" · 发布 "+(res.published?res.published.versionName:"-")+"</div></div>";}).join("")||"<div class=empty>还没有自治运行记录</div>";',
  '}).catch(function(e){})}',
  'function govRun(){var b=document.getElementById("govRunBtn");if(b){b.disabled=true;b.textContent="🤖 运行中…";}',
  'fetch("/api/govern/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json();}).then(function(d){if(b){b.disabled=false;b.textContent="🤖 立即运行自治";}',
  'var res=d.result||{};document.getElementById("upd").textContent=(d.ok?"✅ 自治完成：修复 "+(res.fixed&&res.fixed.ok?"✅":"❌")+" / 优化剔除 "+(res.optimized?res.optimized.removed:0)+" / 新增功能 "+(res.featuresAdded||[]).length+" / 发布 "+(res.published&&res.published.versionName||"-")+"（源清单 v"+(res.published?res.published.versionCode:"-")+"）":"❌ "+(d.error||"失败"))+" · "+tm(Date.now());',
  'setTimeout(govLoad,1500);}).catch(function(e){if(b){b.disabled=false;b.textContent="🤖 立即运行自治";}document.getElementById("upd").textContent="触发失败："+e.message})}',
  'function featNote(s){var e=document.getElementById("featNote");if(e)e.textContent=s;}',
  'function loopPipe(n,v,st,cls){return "<div class=\\"pipe "+(cls||"")+"\\"><div class=n>"+n+"</div><div class=v>"+v+"</div><div class=st>"+st+"</div></div>";}',
  'function loopText(x){if(x==null)return "";if(typeof x!=="object")return String(x);var p=[];if(x.channel)p.push(x.channel);if(x.name)p.push(x.name);if(x.code)p.push(x.code);if(x.status)p.push(x.status);if(x.title)p.push(x.title);if(x.detail)p.push(x.detail);if(x.kind)p.push(x.kind);if(x.msg)p.push(x.msg);if(p.length)return p.join(" · ");try{return JSON.stringify(x);}catch(e){return String(x);}}',
  'function loopLoad(){fetch("/api/feedback",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){',
  'var s=document.getElementById("loopState");var fp=d.finalProducts||{};var fb=(d.feedback||[]);',
  'if(s)s.textContent="闭环：最近一次 "+tm(fp.at||0)+(fp.published&&fp.published.skipped?" · 本轮无变更(跳过发版)":(fp.published&&fp.published.versionName?" · 已发布 v"+fp.published.versionName+" (#"+fp.published.versionCode+")":""));',
  'var p=document.getElementById("pipes");if(p){',
  'var probTotal=(fp.problems&&fp.problems.total)||0;',
  'var suggN=(fp.suggestions||[]).length;',
  'var fbN=fb.length;',
  'var optR=(fp.optimized&&fp.optimized.removed)||0;',
  'var upd=fp.updated||{};var pub=fp.published||{};',
  'p.innerHTML=loopPipe("① 自动提取问题",probTotal+" 项",probTotal>0?"发现问题":"无问题",probTotal>0?"warn":"skip")',
  '+loopPipe("② 建议提取",suggN+" 条",suggN>0?"已生成建议":"无建议",suggN>0?"done":"skip")',
  '+loopPipe("③ 自动反馈",fbN+" 条",fbN>0?"已回传":"未回传",fbN>0?"done":"skip")',
  '+loopPipe("④ 自动优化","剔除 "+optR,optR>0?"已优化":(fp.optimized&&fp.optimized.ok?"无失效源":"—"),optR>0?"done":"skip")',
  '+loopPipe("⑤ 加更新(自愈)",upd.skipped?"跳过":"已更新",upd.skipped?"无需修复":(upd.ok?"已重排源":"—"),upd.skipped?"skip":(upd.ok?"done":"warn"))',
  '+loopPipe("⑥ 自动更新加发布",pub.skipped?"跳过":("v"+(pub.versionName||"?")),pub.skipped?"无变更不发版":"已发布新版本",pub.skipped?"skip":"done");',
  '}',
  'var sg=document.getElementById("loopSugg");if(sg){var sugs=(fp.suggestions||[]);sg.innerHTML=(sugs.length?("<h2 style=\\"font-size:13px;margin:4px 0\\">本轮建议提取</h2>"):"")+sugs.map(function(x){var oo=(x&&typeof x==="object")?x:{};return "<div class=item><div class=t>"+esc(oo.title||loopText(x))+"</div><div class=m>"+esc(loopText(oo.detail||""))+" · <span class=tag>"+esc(loopText(oo.action||""))+"</span></div></div>";}).join("")||"";}',
  'var dt=document.getElementById("loopDetail");if(dt){',
  'var html="";',
  'if(fp.problems&&fp.problems.sources&&fp.problems.sources.length)html+="<h2 style=\\"font-size:13px;margin:4px 0\\">问题源(前"+fp.problems.sources.length+")</h2>"+fp.problems.sources.map(function(x){return "<div class=item><div class=t><span class=\\"tag e\\">源问题</span>"+esc(loopText(x))+"</div></div>";}).join("");',
  'if(fp.featuresAdded&&fp.featuresAdded.length)html+="<h2 style=\\"font-size:13px;margin:4px 0\\">本轮新增功能</h2>"+fp.featuresAdded.map(function(x){var n=(x&&typeof x==="object")?(x.name||x.title||loopText(x)):x;return "<div class=item><div class=t>＋ "+esc(n)+"</div></div>";}).join("");',
  'if(fp.feedback&&fp.feedback.stored!==undefined)html+="<div class=item><div class=t>📡 反馈回传</div><div class=m>本轮已写入反馈通道，深开鸿端可拉取</div></div>";',
  'dt.innerHTML=html||"<div class=empty>还没有最终成品，点「🧠 跑一轮闭环」生成</div>";',
  '}',
  '}).catch(function(e){var p=document.getElementById("pipes");if(p)p.innerHTML="<div class=empty style=\\"grid-column:1/-1\\">加载失败："+esc(e.message)+"</div>";});}',
  'function loopRun(){var b=document.getElementById("loopRunBtn");if(b){b.disabled=true;b.textContent="🧠 闭环运行中…";}',
  'fetch("/api/govern/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json();}).then(function(d){if(b){b.disabled=false;b.textContent="🧠 跑一轮闭环";}',
  'document.getElementById("upd").textContent=(d.ok?"✅ 闭环完成":"❌ "+(d.error||"失败"))+" · "+tm(Date.now());',
  'setTimeout(loopLoad,1500);}).catch(function(e){if(b){b.disabled=false;b.textContent="🧠 跑一轮闭环";}document.getElementById("upd").textContent="触发失败："+e.message;});}',
  'function featShowAdd(){featEditingId=null;document.getElementById("f_msg").textContent="";document.getElementById("f_name").value="";document.getElementById("f_desc").value="";document.getElementById("f_icon").value="";document.getElementById("f_url").value="";document.getElementById("f_payload").value="";document.getElementById("f_confirm").checked=false;document.getElementById("featForm").style.display="block";featTypeChange();document.getElementById("f_name").focus();}',
  'function featHideForm(){document.getElementById("featForm").style.display="none";}',
  'function featTypeChange(){var a=document.getElementById("f_action").value;var isWeb=(a==="webhook");document.getElementById("f_payloadLabel").style.display=isWeb?"block":"none";var ph=(a==="open")?"https://...":(a==="script")?"python C:/x/clean.py 或 ping 8.8.8.8":(a==="webhook")?"https://api.example.com/hook":"";document.getElementById("f_url").placeholder=ph;}',
  'function featLoad(){fetch("/api/features",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){var feats=d.features||[];var el=document.getElementById("featList");el.innerHTML=feats.map(function(f){return "<div class=item data-fid=\\\""+esc(f.id)+"\\\"><div class=t>"+(f.icon||"🧩")+" "+esc(f.name||f.id)+"</div><div class=m>"+esc(f.desc||"")+"</div><div class=m>类型："+esc(f.action)+(f.enabled===false?" · ⛔已停用":"")+"</div><div class=acts style=\\\"margin-top:6px\\\"><button data-act=\\\"run\\\">运行</button> <button data-act=\\\"edit\\\">编辑</button> <button data-act=\\\"toggle\\\">"+(f.enabled===false?"启用":"停用")+"</button> <button data-act=\\\"del\\\">删除</button></div></div>";}).join("")||"<div class=empty>还没有功能，点「＋ 添加功能」创建一个</div>";el.querySelectorAll("[data-act]").forEach(function(b){b.onclick=function(){var fid=b.closest("[data-fid]").getAttribute("data-fid");var act=b.getAttribute("data-act");if(act==="run")featRun(fid);else if(act==="edit")featEdit(fid);else if(act==="toggle")featToggle(fid);else if(act==="del")featDelete(fid);};});}).catch(function(e){});}',
  'function featRun(id){fetch("/api/features",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){var ff=(d.features||[]).filter(function(x){return x.id===id;})[0];if(!ff){featNote("功能不存在");return;}if(ff.confirm){if(!confirm("确认运行功能「"+(ff.name||ff.id)+"」？"))return;}var a=ff.action||"open";if(a==="open"&&ff.url){window.open(ff.url,"_blank");return;}if(a.indexOf("builtin:")===0){runBuiltin(a.slice(8));return;}featNote("正在运行："+(ff.name||ff.id)+" …");fetch("/api/feature/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:id})}).then(function(r){return r.json();}).then(function(d2){if(!d2||!d2.ok){featNote("运行失败："+String(d2&&d2.error||"").slice(0,140));return;}if(d2.action==="open"){window.open(d2.url,"_blank");return;}if(d2.stdout!==undefined){featNote("✅ 完成(退出码 "+(d2.code||0)+")："+String(d2.stdout||"").slice(0,240));}else if(d2.status!==undefined){featNote("✅ 接口返回 "+d2.status+(d2.body?("："+String(d2.body).slice(0,160)):""));}else{featNote("✅ 已运行");}}).catch(function(e){featNote("请求失败："+(e&&e.message||e));});}).catch(function(e){featNote("加载失败");});}',
  'function featEdit(id){fetch("/api/features",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){var f=(d.features||[]).filter(function(x){return x.id===id;})[0];if(!f){return;}featEditingId=id;document.getElementById("f_name").value=f.name||"";document.getElementById("f_desc").value=f.desc||"";document.getElementById("f_icon").value=f.icon||"";document.getElementById("f_action").value=f.action||"open";document.getElementById("f_url").value=f.url||f.cmd||"";document.getElementById("f_payload").value=f.payload?JSON.stringify(f.payload):"";document.getElementById("f_confirm").checked=!!f.confirm;document.getElementById("f_msg").textContent="";document.getElementById("featForm").style.display="block";featTypeChange();}).catch(function(e){});}',
  'function featSave(){var name=document.getElementById("f_name").value.trim();var action=document.getElementById("f_action").value;var url=document.getElementById("f_url").value.trim();if(!name){document.getElementById("f_msg").textContent="请填写名称";return;}if((action==="open"||action==="script"||action==="webhook")&&!url){document.getElementById("f_msg").textContent="请填写链接/命令/接口地址";return;}var f={id:(featEditingId||("f-"+Date.now().toString(36))),name:name,desc:document.getElementById("f_desc").value.trim(),action:action,icon:document.getElementById("f_icon").value.trim()||"🧩",confirm:document.getElementById("f_confirm").checked,enabled:true};if(action==="open"||action==="webhook")f.url=url;if(action==="script")f.cmd=url;if(action==="webhook"){var p=document.getElementById("f_payload").value.trim();if(p){try{f.payload=JSON.parse(p);}catch(e){document.getElementById("f_msg").textContent="请求体 JSON 格式错误";return;}}}var op=featEditingId?"update":"add";var body={op:op,feature:f};if(featEditingId)body.id=featEditingId;fetch("/api/features",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json();}).then(function(d){if(d.ok){featHideForm();featLoad();featNote("✅ 已"+(op==="update"?"更新":"添加")+"功能："+name);}else{document.getElementById("f_msg").textContent="失败："+(d.error||"");}}).catch(function(e){document.getElementById("f_msg").textContent="请求失败："+(e&&e.message||e);});}',
  'function featDelete(id){if(!confirm("确认删除该功能？"))return;fetch("/api/features",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({op:"remove",id:id})}).then(function(r){return r.json();}).then(function(d){if(d.ok){featLoad();featNote("✅ 已删除");}else{featNote("删除失败："+(d.error||""));}});}',
  'function featToggle(id){fetch("/api/features",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({op:"toggle",id:id})}).then(function(r){return r.json();}).then(function(d){if(d.ok){featLoad();featNote("✅ 已切换启用状态");}else{featNote("操作失败："+(d.error||""));}});}',
  'function featImport(){window.khAsk("粘贴功能清单 JSON（数组），将合并导入：","",true).then(function(t){if(!t)return;var arr;try{arr=JSON.parse(t);}catch(e){featNote("JSON 解析失败");return;}if(!Array.isArray(arr)){featNote("应为数组");return;}fetch("/api/features",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({op:"import",features:arr})}).then(function(r){return r.json();}).then(function(d){if(d.ok){featLoad();featNote("✅ 已导入 "+arr.length+" 项，共 "+d.count+" 个功能");}else{featNote("导入失败："+(d.error||""));}});});}',
  'function featExport(){fetch("/api/features",{cache:"no-store"}).then(function(r){return r.json();}).then(function(d){window.khAsk("复制以下功能清单 JSON 分享 / 备份（Ctrl+A 全选复制，点「取消」关闭）：",JSON.stringify(d.features||[],null,2),true);});}',
  'function featAddPreset(){Promise.all([fetch("/api/features/presets",{cache:"no-store"}).then(function(r){return r.json();}),fetch("/api/features",{cache:"no-store"}).then(function(r){return r.json();})]).then(function(arr){var all=arr[0].presets||[];var cur=arr[1].features||[];var have={};cur.forEach(function(f){have[f.id]=1;});var ps=all.filter(function(p){return !have[p.id];});if(!all.length){featNote("暂无预设");return;}if(!ps.length){featNote("预设已全部添加（共 "+all.length+" 项），无需重复添加");return;}var names=ps.map(function(p,i){return (i+1)+". "+(p.name||p.id);}).join("\\n");var pick=window.khAsk("选择要添加的预设功能（输入序号）：\\n"+names,"1").then(function(pick){if(!pick)return;var idx=parseInt(pick,10)-1;if(isNaN(idx)||idx<0||idx>=ps.length){featNote("序号无效");return;}var p=ps[idx];fetch("/api/features",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({op:"add",feature:p})}).then(function(r){return r.json();}).then(function(d2){if(d2.ok){featLoad();featNote("✅ 已添加预设："+(p.name||p.id));}else{featNote("添加失败："+(d2.error||""));}}).catch(function(e){featNote("请求失败："+e.message);});});}).catch(function(e){featNote("加载预设失败");});}',
  'function opsState(s){var e=document.getElementById("opsState");if(e)e.textContent=s||"";}',
  'function aiLamp(){var e=document.getElementById("aiLamp");if(!e)return;fetch("/api/ai/ping",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var c=d.config||{};var t=d.tested;var cfg=c.configured?"🟢 已配置":"⚪ 未配置";var tst=!t?"⚪ 未实测":(t.ok?("🟢 实测通 "+(t.ms||0)+"ms"):("🔴 实测失败"+(t.reason?("："+t.reason):"")));e.title=(c.model||"")+(c.base?(" · "+c.base):"");e.textContent="🧠 AI "+cfg+" · "+tst;}).catch(function(){e.textContent="🧠 AI 状态读取失败";});}',
  'function aiPing(){var e=document.getElementById("aiLamp");if(e)e.textContent="🧠 AI 实测中…（7B 约 10 秒）";fetch("/api/ai/ping",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}).then(function(r){return r.json()}).then(function(d){opsState((d.ok?"✅ AI 实测通过 ":"❌ AI 实测失败 ")+((d.model||"")+" · "+(d.ms||0)+"ms"+(d.reason?(" · "+d.reason):"")));aiLamp();}).catch(function(e2){opsState("AI 实测异常："+(e2&&e2.message||e2));aiLamp();});}',
  'function opsCard(t,v,st){return "<div class=card><span>"+t+"</span><b>"+v+"</b><span>"+esc(st||"")+"</span></div>";}',
  'function opsLoad(){fetch("/api/ops",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){',
  'var ro=d.rollout||{},pb=d.publish||{},sm=d.smoke||{},al=d.alerts||{},tr=d.trend||{},au=d.audit||[];',
  'var lv=al.levels||{};var sr=tr.updateSuccessRate;var cv=((tr.series&&tr.series.length)?tr.series[tr.series.length-1]:{})||{};',
  'var cards=document.getElementById("opsCards");if(cards)cards.innerHTML=opsCard("发布状态",(pb.status||"未发布"),(pb.at?("最近 "+tm(Date.parse(pb.at))):"还没跑过发布闭环"))+opsCard("灰度放量",(ro.paused?"已暂停":"放量中"),((ro.groups||[]).length+" 组 / 权重 "+(ro.weightTotal||0)+" · 失败率阈值 "+Math.round((((ro.autoPause||{}).failRate)||0.2)*100)+"%"))+opsCard("真机冒烟",(sm.state||"no-run"),(sm.state==="no-run"?"还没有冒烟记录，接设备后自动落结果":"最近一次真机冒烟结果"))+opsCard("告警",((lv.critical||[]).length+" 严重 / "+((lv.warn||[]).length)+" 警告"),"同码同窗口合并计数")+opsCard("频道覆盖",(cv.covered===null||cv.covered===undefined?"—":(cv.covered+"/"+(cv.channels||0))),(cv.coverRate===null||cv.coverRate===undefined?"必保频道里有活源的比例":("可看 "+cv.coverRate+"% · 源可用 "+(cv.sourceOk||0)+"/"+(cv.sourceTotal||0))))+opsCard("更新成功率",(sr===null||sr===undefined?"—":(sr+"%")),(tr.totals?("成功 "+tr.totals.updateOk+" / 失败 "+tr.totals.updateFail):"暂无发布记录"))+opsCard("问题闭环",(d.closure?(d.closure.rate+"%"):"—"),(d.closure?("已归档 "+d.closure.archived+" / 观测 "+d.closure.observed+" · "+tm(d.closure.at||0)):"还没有归档记录，跑一轮自动修 Bug 后生成"))+opsCard("审计",(au.length+" 条"),"最近写操作留痕");',
  'var t7=(tr.series||[]).slice(-7);var tl=document.getElementById("opsTrend");if(tl)tl.innerHTML=t7.map(function(x){return "<div class=item><div class=t>"+x.date+"</div><div class=m>频道 "+(x.covered===null||x.covered===undefined?"—":(x.covered+"/"+(x.channels||0))) +"（"+(x.coverRate===null||x.coverRate===undefined?"—":(x.coverRate+"%"))+"） · 源 "+(x.okRate===null?"—":(x.okRate+"%"))+" · 更新 "+x.updateOk+"/"+(x.updateOk+x.updateFail)+" · 设备 "+x.devices+"</div></div>";}).join("")||"<div class=empty>还没有趋势数据，跑一轮自愈或发布后开始累积</div>";',
  'var el=document.getElementById("opsAudit");if(el)el.innerHTML=au.map(function(a){var c=a.result==="fail"?"tag e":(a.result==="partial"?"tag w":"tag");return "<div class=item><div class=t><span class=\\""+c+"\\">"+esc(a.action)+"</span>"+tm(a.at)+"</div><div class=m>"+esc(a.target||"")+" "+esc(a.detail||"")+"</div></div>";}).join("")||"<div class=empty>还没有审计记录</div>";',
  'opsState("更新于 "+tm(Date.now()));',
  '}).catch(function(e){opsState("运维数据加载失败："+(e&&e.message||e));});}',
  'function opsPublish(){opsState("检查上传令牌…");fetch("/api/publish").then(function(r){return r.json()}).then(function(c){var up=(c&&c.upload)||{};if(!up.ok){alert("上传令牌未就绪：\\n"+(up.hint||"未找到 .secrets.local.json")+"\\n\\n令牌放好后再点此按钮，会自动读取，不用配环境变量。");opsState("⚠️ 上传令牌未就绪 · "+(up.hint||""));return;}if(!confirm("执行发布闭环？会跑发布适配器并回读远端清单核对版本与 SHA256。"))return;opsState("发布校验中…");fetch("/api/publish",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({})}).then(function(r){return r.json()}).then(function(d){opsState((d.ok?"✅ 已发布并校验通过":"⚠️ "+(d.status||"未完成"))+" · "+String(d.detail||d.note||"").slice(0,160));setTimeout(opsLoad,800);}).catch(function(e){opsState("发布失败："+(e&&e.message||e));});}).catch(function(e){opsState("检查令牌失败："+(e&&e.message||e));});}',
  'function opsRollback(){window.khAsk("要回滚到的版本号（例如 1.7.6）：","").then(function(v){if(!v)return;fetch("/api/update/rollback/apply",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({version:v})}).then(function(r){return r.json()}).then(function(d){opsState(d.ok?("✅ 已回滚：下发版本切到 "+d.version+" · "+String(d.note||"")):("❌ "+(d.error||"回滚失败")+(d.available?(" · 可选 "+d.available.join(" / ")):"")));setTimeout(opsLoad,800);}).catch(function(e){opsState("回滚失败："+(e&&e.message||e));});});}',
  'function opsToggleRollout(){fetch("/api/rollout",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var ro=d.rollout||{};var next=!ro.paused;if(!confirm((next?"暂停":"恢复")+"放量？当前 "+(ro.groups||[]).length+" 组 / 权重 "+(ro.weightTotal||0)))return;return fetch("/api/rollout",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({paused:next,pauseReason:next?"手动暂停放量":null})}).then(function(r){return r.json()}).then(function(d2){opsState(d2.ok?(next?"⏸ 已暂停放量":"▶️ 已恢复放量"):("操作失败："+(d2.error||"")));setTimeout(opsLoad,600);});}).catch(function(e){opsState("灰度操作失败："+(e&&e.message||e));});}',
  'function runBuiltin(n){if(n==="fix"){fix();return;}if(n==="updatepublish"){updatePublish();return;}if(n==="automation"){autoRun();return;}if(n==="govern"){loopRun();return;}if(n==="publish"){opsPublish();return;}if(n==="rollback"){opsRollback();return;}opsState("该能力在「开发者端运维」面板，已为你刷新并定位");opsLoad();var el=document.getElementById("opsCards");if(el&&el.scrollIntoView)el.scrollIntoView({behavior:"smooth",block:"start"});}',
  'function resRender(r,i){var st=document.getElementById("resState");var c=document.getElementById("resCards");var il=document.getElementById("resIssues");if(!r){if(st)st.textContent="自动巡检运行中";return;}var t=r.totals||{};if(st)st.textContent="目录 "+(r.catalogVersion||"-")+" · 生成 "+tm(r.generatedAt)+" · 资源 "+(t.items||0)+" 条（频道 "+(t.channels||0)+" / 平台 "+(t.platforms||0)+"）· 可用 "+(t.ok||0)+" · 失效 "+(t.dead||0)+" · 受限 "+(t.blocked||0)+" · 问题单 待处理 "+(((i||{}).summary||{}).open||0)+" / 跟踪 "+(((i||{}).summary||{}).tracking||0)+" / 已解决 "+(((i||{}).summary||{}).resolved||0);',
  'if(c)c.innerHTML=[["资源总数",t.items||0],["可用",t.ok||0],["失效",t.dead||0],["平台受限",t.blocked||0]].map(function(x){return "<div class=card><span>"+x[0]+"</span><b>"+x[1]+"</b></div>"}).join("");',
  'var arr=((i||{}).list||[]).slice(0,14).map(function(x){return "<div class=item><div class=t>"+(x.status==="resolved"?"✅ 已自动关单":"⚠️ "+x.status+" · ")+esc(x.name)+"</div><div class=m>"+esc(x.reason||"")+" · 尝试 "+x.attempts+" 次"+(x.failureRate!=null?(" · 失败率 "+x.failureRate+"%"):"")+" · "+(x.type==="channel"?"频道（自动换源）":"平台（自动跟踪）")+" · 最近 "+tm(x.lastAt)+"</div></div>"}).join("");if(il)il.innerHTML=arr||"<div class=empty>暂无问题单 ✅ 全量资源探测通过</div>";}',
  'function resLoad(){var p=fetch("/api/ops",{cache:"no-store"}).then(function(r){return r.json()}).then(function(d){return d.resources||{};});var q=fetch("/api/issues",{cache:"no-store"}).then(function(r){return r.json();});Promise.all([p,q]).then(function(a){resRender(a[0],a[1])}).catch(function(){resRender(null);})}',
  'function resRun(){var b=document.getElementById("resState");if(b)b.textContent="正在探测全部频道与平台（自动建单 + 自动换源 + 自动复检）…";fetch("/api/catalog/run",{method:"POST",cache:"no-store"}).then(function(r){return r.json()}).then(function(d){var s=(d&&d.cycle)||{};if(b)b.textContent=d.ok?("✅ 本轮巡检完成：可用 "+((s.totals||{}).ok||0)+"/"+((s.totals||{}).items||0)+" · 自动修复 "+(((s.issues||{}).autoFixedThisRun)||0)+" 项 · 待处理 "+(((s.issues||{}).open)||0)):("❌ "+(d.error||"巡检失败"));resLoad();}).catch(function(e){if(b)b.textContent="巡检失败："+(e&&e.message||e);})}',
  'function resAdd(){window.khAsk("要接入的第三方网址（http/https，一行一个可批量）：","",true).then(function(url){if(!url)return;window.khAsk("归类（例如 第三方站点 / 日韩平台 / 欧美平台，留空=第三方站点）：","第三方站点").then(function(cat){fetch("/api/sites",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:url,cat:cat||"第三方站点"})}).then(function(r){return r.json()}).then(function(d){var st=document.getElementById("resState");if(st)st.textContent=d.ok?("✅ 已接入 "+d.added+" 个（跳过 "+d.skipped+"）· 平台总数 "+d.totalSites+" · 清单 v"+d.manifestVersion):("❌ "+(d.error||"接入失败"));setTimeout(function(){fetch("/api/catalog/run",{method:"POST",cache:"no-store"}).then(resLoad).catch(resLoad);},600);}).catch(function(e){var st=document.getElementById("resState");if(st)st.textContent="接入失败："+(e&&e.message||e);});});});}',
  'setTimeout(resLoad,1200);setInterval(resLoad,60000);',
  'var featEditingId=null;load();setTimeout(autoLoad,150);setTimeout(featLoad,300);setTimeout(govLoad,450);setTimeout(loopLoad,600);setTimeout(opsLoad,750);setTimeout(aiLamp,900);function kt(fn,ms){return setInterval(function(){if(document.hidden)return;fn();},ms);}kt(load,60000);kt(autoLoad,60000);kt(featLoad,60000);kt(govLoad,60000);kt(loopLoad,60000);kt(opsLoad,60000);kt(aiLamp,120000);',
  '</script></body></html>'
].join('\n').replace(/鸿汇影/g, PRODUCT_NAME);

/* ---------------- 静态托管 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.m3u8': 'application/vnd.apple.mpegurl', '.mp4': 'video/mp4', '.webm': 'video/webm'
};
function serveStatic(res, u, req) {
  let p;
  try { p = decodeURIComponent(u.pathname); }
  catch (e) { send(res, 400, { ok: false, error: 'bad uri' }); return; }   // 畸形百分号编码不再打崩进程
  /* 影视页纯净判定：默认一律纯净（客户成品 / 设备端 / 局域网访问都不露开发入口）；
     只有「开发端 + 本机回环」（DEV_MODE 且 127.0.0.1）才注入 KH_UI_CLEAN=0，
     让开发端在影视页上能看到扩展工具 / 开发端角标，便于边看边调。 */
  const devViewer = DEV_MODE && isLoopback(req);
  if (p === '/' || p === '') p = '/index.html';
  if (p === '/index.html') {
    /* 走 activePage() 的版本比较，不再无条件发缓存页：
       旧写法只要 server/data/app.page.html 存在就发它，装了新版仍显示旧频道（v1.7.15 实测踩到）。
       开发端（devViewer）不走热更缓存页：缓存页可能是客户净化版（剥离了开发入口段），
       开发端一律用随包 index.html，保证开发面板/扩展工具存在。 */
    const ap = devViewer ? { buf: Buffer.alloc(0), source: 'bundled-dev' } : activePage();
    if (ap.buf.length) {
      const buf = withUiFlag(ap.buf, devViewer);
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', 'Content-Length': buf.length });
      res.end(buf); return;
    }
  }
  const fp = path.normalize(path.join(APP_DIR, p));
  if (fp !== APP_DIR && !fp.startsWith(APP_DIR + path.sep)) { send(res, 403, { ok: false, error: 'forbidden' }); return; }
  /* 静态目录白名单：只对外提供页面与素材，不把 server/、scripts/、package.json 等源码下发出去。
     前端已模块化（1.7.72）：app 根下的 kh-*.js / *.css 是页面依赖，必须放行，否则页面白屏。 */
  const rel = p.replace(/^\/+/, '');
  const allowStatic = rel === 'index.html' || rel === 'favicon.ico' ||
    rel.indexOf('app/') === 0 || rel.indexOf('assets/') === 0 || rel.indexOf('lib/') === 0 ||
    /* 1.7.204：随包直播频道池与分块片库是页面要 fetch 的数据文件，不在上面几类里，
       旧白名单会把它们当源码一律 404 —— 表现就是开鸿/脱中枢端直播只有硬编码 95 个频道。
       seed/ 只含片库分块与出厂配置，不含可执行逻辑，放行是安全的。 */
    rel === 'kh-live-seed.json' || rel.indexOf('seed/') === 0 ||
    /^[^/\\]+\.(js|css)$/.test(rel);
  if (!allowStatic) { send(res, 404, { ok: false, error: 'not found' }); return; }
  fs.stat(fp, (e, st) => {
    if (e || !st.isFile()) {
      /* 1.7.205：数据类路径缺失时不要回退到 index.html。
         seed/ 与 kh-live-seed.json 是页面 fetch 的 JSON，缺失却拿到一段 HTML，
         页面只会报一句「Unexpected token <」或者静默当成空数据，排查时看不到真因。
         数据缺失就明确 404，前端按「没有这份数据」处理。 */
      if (rel.indexOf('seed/') === 0 || rel === 'kh-live-seed.json') {
        send(res, 404, { ok: false, error: 'seed not found', path: rel }); return;
      }
      const idx = path.join(APP_DIR, 'index.html');
      fs.readFile(idx, (e2, buf) => {
        if (e2) { send(res, 404, { ok: false, error: 'not found' }); return; }
        const out = withUiFlag(buf, devViewer);
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': out.length }); res.end(out);
      });
      return;
    }
    fs.readFile(fp, (e3, buf) => {
      if (e3) { send(res, 500, { ok: false, error: 'read error' }); return; }
      const ext = path.extname(fp).toLowerCase();
      const out = (p === '/index.html') ? withUiFlag(buf, devViewer) : buf;
      const type = MIME[ext] || 'application/octet-stream';
      /* 1.7.165：文本类静态资源按需 gzip。前端 1.25MB 的 kh-*.js 在局域网/远程设备上
         压缩后约 1/3，ARKWeb 与浏览器都自带 Accept-Encoding: gzip，客户端不用改。
         只压 >2KB 的 JS/CSS/HTML/SVG/JSON，避免小文件压缩反而变大；结果按 mtime 缓存。 */
      const compressible = /^(application\/javascript|text\/css|text\/html|image\/svg\+xml|application\/json)/.test(type)
        && out.length > 2048 && /gzip/i.test(String((req && req.headers && req.headers['accept-encoding']) || ''));
      if (compressible) {
        const gz = gzipCached(fp, st.mtimeMs, out);
        res.writeHead(200, {
          'Content-Type': type, 'Content-Length': gz.length, 'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding', 'Cache-Control': 'no-store, must-revalidate'
        });
        res.end(gz); return;
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': out.length, 'Cache-Control': 'no-store, must-revalidate' });
      res.end(out);
    });
  });
}

/* 静态资源 gzip 缓存：同一文件（按 mtime 判断是否变化）只压一次，
   避免每次刷新都重新压缩 1MB+ 的 kh-app.js。最多留 60 个文件，防内存堆积。 */
const _gzCache = new Map();
function gzipCached(fp, mtimeMs, buf) {
  const key = fp + '|' + mtimeMs + '|' + buf.length;
  const hit = _gzCache.get(key);
  if (hit) return hit;
  let gz;
  try { gz = zlib.gzipSync(buf, { level: 6 }); } catch (e) { gz = buf; }
  if (_gzCache.size > 60) {
    const first = _gzCache.keys().next();
    if (!first.done) _gzCache.delete(first.value);
  }
  _gzCache.set(key, gz);
  return gz;
}

/* 页面纯净开关：只有「本机回环 + 开发端」才注入 KH_UI_CLEAN=0（开发入口可见）；
   其余一律纯净（KH_UI_CLEAN=1，并用样式兜住 PKG 角标与扩展工具面板）。
   页面自身默认按客户纯净版处理，所以设备端 / 离线页面 / 局域网访问同样不露开发向入口。 */
function isLoopback(req) {
  try {
    const a = String((req && req.socket && req.socket.remoteAddress) || '');
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  } catch (e) { return false; }
}
function withUiFlag(buf, devViewer) {
  try {
    const clean = !devViewer;
    const script = '<script>window.KH_UI_CLEAN=' + (clean ? '1' : '0') + ';</script>' +
      (clean ? '<style>#__pkgver,#khToolsBtn,#khToolsPanel{display:none!important}</style>' : '');
    const s = buf.toString('utf8');
    const at = s.indexOf('<head>');
    if (at >= 0) return Buffer.from(s.slice(0, at + 6) + script + s.slice(at + 6), 'utf8');
    return Buffer.from(script + s, 'utf8');
  } catch (e) { return buf; }
}

/* 1.7.146 上报规范化：老版本客户端常缺平台与版本号，落库前按 UA 补齐，
   避免运维面板出现 platform=undefined / appCode=0 的「无主设备」把版本分布算花。
   只做补齐，不覆盖客户端明确上报的值；补不出结论就标 unknown，绝不猜成 desktop。 */
function normalizeIncomingReport(r) {
  if (!r || typeof r !== 'object') return r;
  const ua = String(r.ua || r.userAgent || r.osFullName || r.os || '');
  if (!r.platform || r.platform === 'auto' || r.platform === 'unknown') {
    if (/ArkWeb|OpenHarmony|HarmonyOS|KaihongOS/i.test(ua)) r.platform = 'harmony';
    else if (/Electron/i.test(ua)) r.platform = 'desktop';
    else if (/Windows NT|Macintosh|X11|Linux/i.test(ua)) r.platform = 'desktop';
    else if (/Android|iPhone|iPad|Mobile/i.test(ua)) r.platform = 'mobile';
    else r.platform = 'unknown';
  }
  if (!r.appCode && r.versionCode) r.appCode = Number(r.versionCode) || 0;
  if (!r.versionCode && r.appCode) r.versionCode = Number(r.appCode) || 0;
  /* 中枢当前认的发行版本：设备上报带上它，面板就能一眼看出「设备自认 141 / 中枢认 145」 */
  try {
    const pr = readPublicReleaseCache();
    r.hubReleaseCode = pr ? Number(pr.versionCode) : null;
  } catch (e) { r.hubReleaseCode = null; }
  r.normalizedAt = new Date().toISOString();
  return r;
}

/* 兜底自动检测：任何端打开看板 / 探活时，按 User-Agent 自动记录 OS 版本并触发自动优化。
   同一 UA 10 分钟内只写一次、优化最多每分钟一次，避免重复膨胀；结果随下发清单同步更新。 */
const uaSeen = new Map();
let lastUaOptimize = 0;
function autoDetectUA(req, pathname) {
  if (pathname !== '/' && pathname !== '/health') return;
  const ua = req.headers['user-agent'] || '';
  if (!ua || ua.length > 400) return;
  const now = Date.now();
  if (now - (uaSeen.get(ua) || 0) < 10 * 60 * 1000) return;
  uaSeen.set(ua, now);
  if (uaSeen.size > 200) uaSeen.clear();
  /* 1.7.146：这里以前会 appendReport 造一个 platform:'auto'、appCode:0 的假设备，
     结果是任何浏览器/爬虫探活一次就在设备表里多一台「无版本设备」——44 台里 26 台是这种噪声，
     版本分布看起来七零八落。现在只写独立观察表，供 OS 适配参考，不再进设备台账。 */
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFile(path.join(DATA_DIR, 'ua-seen.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), ua: ua, path: pathname, ip: String((req.socket && req.socket.remoteAddress) || '') }) + '\n',
      function () {});
  } catch (e) { /* 只读环境不影响正常服务 */ }
}

/* 请求分发。整体包一层 try/catch：任何路由意外抛错只影响当次请求，
   绝不让整个本地服务进程退出（过去畸形 URL 即可打崩服务，Electron 自愈 3 次后白屏）。 */
function handleRequest(req, res) {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }
  /* 1.7.155 修复：本机控制台页面与接口此前只有文件没有挂路由，桌面快捷方式「鸿汇影·控制台」打开是 404。
     页面/接口只允许本机回环访问，公网与局域网一律 404。 */
  if(u.pathname === '/console' || u.pathname === '/console.html'){
    if(!isLoopback(req)){ send(res, 404, { ok: false, error: 'not found' }); return; }
    try{
      const html = fs.readFileSync(path.join(__dirname, 'console.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
      res.end(html);
    }catch(e){ send(res, 500, { ok: false, error: '控制台页面读取失败' }); }
    return;
  }
  if(u.pathname.indexOf('/api/console/') === 0){
    if(consoleApi.route(req, res, u, { isLocal: isLoopback(req), devMode: DEV_MODE, buildId: String(process.env.KH_BUILD_ID || '') })) return;
  }
  autoDetectUA(req, u.pathname);
  try { hapPush.noteClient(req); } catch (e) { /* 记录开鸿设备 IP，失败不影响请求 */ }
  /* 开发端口令自助：只对本机回环开口（本机本来免口令），用于在面板上一键查看/复制/重置，
     局域网设备仍然必须自己带口令，避免把口令摊给整网。 */
  if (u.pathname === '/api/dev/access-token' && DEV_MODE) {
    const ra = String(req.socket && req.socket.remoteAddress || '');
    const loop = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    if (!loop) { send(res, 403, { ok: false, error: '仅本机可查看口令' }); return; }
    if (req.method === 'GET') { send(res, 200, { ok: true, token: ACCESS_TOKEN || '', lanMode: !!(ACCESS_TOKEN && HOST !== '127.0.0.1') }); return; }
    if (req.method === 'POST') {
      ACCESS_TOKEN = genAccessToken();
      try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'access-token.txt'), ACCESS_TOKEN + '\n'); } catch (e) {}
      send(res, 200, { ok: true, token: ACCESS_TOKEN, regenerated: true });
      console.log('[HongHub-Desktop] 访问口令已重置：' + ACCESS_TOKEN);
      return;
    }
  }
  // 可选局域网访问口令（默认关闭）：开启后只有带正确口令的 /api 与 /download 请求可通行，
  // /health 与看板页面仍放行，保证设备端能先发现中枢再输入口令。
  // 本机回环（127.0.0.1 / ::1）放行：开发端运维页与中枢同机，口令只用于约束局域网外来设备，
  // 否则一旦开启局域网模式，本机自己的面板会被自己挡成 401（页面一直「加载中」）。
  const _ra = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const _isLoopback = _ra === '127.0.0.1' || _ra === '::1' || _ra === '';
  /* Tailscale Funnel 把公网流量转发到本机回环，remoteAddress 同样是 127.0.0.1。
     不识别这一层，所有「仅本机」判断在公网上等于没设：/diag-view、设备台账会直接裸奔。
     Funnel 必带 tailscale-funnel-request 和 x-forwarded-proto: https。 */
  const _funnel = (function () {
    try {
      const h = req.headers || {};
      if (h['tailscale-funnel-request']) return true;
      return _isLoopback && String(h['x-forwarded-proto'] || '').toLowerCase() === 'https';
    } catch (e) { return false; }
  })();
  /* 只读源发现接口免口令：客户机/开鸿设备新装或清数据后本地没有口令，
     若这些也 401，客户端只会停在「访问口令错误」、片库与回传全断。
     只放行源清单与健康度，运维/发布/审计类仍在口令与 DEV_MODE 双重闸内。 */
  const _openSourcePath = /^\/(health|vod-config\.json)$/.test(u.pathname)
    || /^\/api\/(manifest|sources\/probe|sources\/health)$/.test(u.pathname)
    || /^\/api\/pair\/(request|status)$/.test(u.pathname)   // 配对码：设备此时还没有口令
    /* 1.7.190d：远端配置只读视图也放开（仅 GET）。客户端启动 8 秒后就要拉它（公告 / 默认值 /
       灰度 / 锁定），口令一开就 401，客户机上等于「远端配置永远拉不到、公告与灰度全失效」。
       写入仍走 POST + DEV_MODE，设备只能读到为自己求值后的视图，拿不到他人数据。 */
    || (req.method === 'GET' && /^\/api\/config\/center$/.test(u.pathname))
    || /^\/api\/device\/(heartbeat|report)$/.test(u.pathname)   // 1.7.154 设备心跳/OS 上报：纯遥测，允许无口令设备上报（有 IP 限流，DEV 路由不在此列）
    /* 1.7.190c：设备指令队列的「取任务 / 回报」也放开口令。
       客户装完不会先去设置里填口令，口令一开这条通道就 401，
       中枢那边「立即回传 / 生成诊断包 / 检查更新」全部下发不出去，
       看上去就是「设备在线但指令永远没人接」。入队/list/clear 仍是开发端接口（要 DEV_MODE），
       设备只能取发给自己的那条并回报，取不到别人的、也看不到队列全貌。 */
    || /^\/api\/devices\/queue\/(next|ack)$/.test(u.pathname)
    || /^\/api\/(search\/hot|search-live|collections|douban|vod\/updates|vod\/filters|hotpatch\/check)$/.test(u.pathname)   // 1.7.153 公开片库元数据 + 1.7.165 实时搜源/专题合集，与 /vod-page.json 同源公开（1.7.195 加筛选项字典）
    || /^\/api\/live\/(clbug|all|global)$/.test(u.pathname)   // 1.7.166 直播源清单/全球搜索：只读、无用户数据，开屏就要用，不能卡口令
    || /^\/api\/epg$/.test(u.pathname)   // 1.7.166 节目单：公开只读代理
    || /^\/hotpatch\//.test(u.pathname)   // 热补丁文件（JS/CSS 小文件，只读公开）
    || /^\/(vod-page\.json|vod-item\.json)$/.test(u.pathname); // 片库分页/单条本就是我公开只读，设备端按需拉取不带口令
  /* 1.7.190d：HLS 分片代理（/api/hlsp 清单、/api/hseg 分片）放开口令。
     播放器只有「设置里填过口令」才会带 X-KH-Access-Token（kh-player.js xhrSetup），
     客户装完不填口令 → 代理一律 401 → hls.js 通路整条死掉，只能退回 ArkWeb 原生 HLS；
     原生 HLS 的 duration 常是 Infinity，seekBy/seekToPct 直接 return，客户看到的就是
     「进度条拖不动 / 条不动」。这里放行只读代理（hls-proxy 自带目标校验、内网拦截、头部白名单、
     单文件 64MB 上限、重定向上限，不会变成任意代理）。 */
  const _openHlsProxy = /^\/api\/(hlsp|hseg)$/.test(u.pathname);
  /* 只读诊断令牌只放行「写诊断」，别的 /api 一律不认 */
  const _diagKeyIn = String(req.headers['x-kh-diag-key'] || u.searchParams.get('diagKey') || '');
  const _diagKeyOk = !!DIAG_KEY && _diagKeyIn === DIAG_KEY
    && (u.pathname === '/api/diag/text' || u.pathname === '/api/diag/upload');
  if (ACCESS_TOKEN && !_isLoopback && !_openSourcePath && !_openHlsProxy && !_diagKeyOk && (u.pathname.indexOf('/api/') === 0 || u.pathname.indexOf('/download/') === 0)) {
    const t = req.headers['x-kh-access-token'] || u.searchParams.get('token') || '';
    if (t !== ACCESS_TOKEN) { send(res, 401, { ok: false, error: '访问口令错误，请在「中枢设置」里填写口令' }); return; }
  }

  /* 公网（Tailscale Funnel）只放行设备端必需的四类：健康探针、片库配置、源清单与源健康、写诊断。
     运维页 /diag-view、设备台账 /api/diag/stats、发布与审计一律不对外；
     你要远程看，就带上 diagKey 或访问口令，两者都不给就按不存在处理。 */
  if (_funnel) {
    const _pubOpen = /^\/(health|vod-config\.json|vod-page\.json|vod-item\.json|vod-seed\.jsonl|favicon\.ico|get|hap-guide|remote-manifest\.json|honghub\/private\/remote-manifest\.json)$/.test(u.pathname)
      || /^\/download\//.test(u.pathname)
      || /^\/vod-files\//.test(u.pathname)   /* 1.7.155 自有公版片源直链：支持 Range，设备端与公网都能播 */
      || /^\/api\/(manifest|sources\/probe|sources\/health)$/.test(u.pathname)
      /* 1.7.158h：白名单与上面的 _openSourcePath 对齐。此前这批接口在公网一律 404，
         客户机上表现为「片库不更新、热补丁下不去、日志传不回来、心跳看不到」——
         全部是通道没开，不是客户端 bug。这些接口本身有 schema 校验 + IP 限流 + 脱敏，
         运维/发布/审计类（/diag-view、/api/diag/stats、/admin、/api/publish）依旧挡住。 */
      || /^\/api\/(search\/hot|vod\/updates|vod\/filters|hotpatch\/check|pair\/(request|status))$/.test(u.pathname)
      || /^\/api\/device\/(heartbeat|report)$/.test(u.pathname)
      || /^\/hotpatch\//.test(u.pathname)   /* 热补丁文件：只读公开小文件，检查通过后要能取到 */
      || (u.pathname === '/api/report' && req.method === 'POST')   /* 客户问题回传：脱敏摘要，带 schema 校验 */
      || (u.pathname === '/api/diag/text' && req.method === 'POST');
    if (!_pubOpen) {
      const _dk = String(req.headers['x-kh-diag-key'] || u.searchParams.get('diagKey') || '');
      const _dkOk = !!DIAG_KEY && _dk === DIAG_KEY;
      const _tk = String(req.headers['x-kh-access-token'] || u.searchParams.get('token') || '');
      if (!_dkOk && !(ACCESS_TOKEN && _tk === ACCESS_TOKEN)) {
        send(res, 404, { ok: false, error: 'not found' });
        return;
      }
    }
  }

  /* 客户成品不提供开发端运维能力：发布 / 自治 / 自动修复 / 功能运行时只在 KH_DEV_MODE=1 下开放。
     客户端页面也不再提供这些入口，这里做第二道闸，防止有人手拼 URL 直接调用。
     运维数据类接口（审计 / 趋势 / 告警 / 运维总览 / 站点表 / 设备台账 / 回传清单）同样只给开发端：
     客户端页面本身并不调用它们，暴露出去等于把运维数据摊给客户。 */
  if (!DEV_MODE && /^\/api\/(publish|update-publish|automation|automation\/run|govern|govern\/run|bugfix|bugfix\/run|aibugfix|aibugfix\/run|feature\/run|batch|rollout|update\/rollback\/apply|hap\/smoke|audit|metrics|alerts|ops|sites|devices(?!\/queue\/next|\/queue\/ack)|reports|issues\/run|diagnose|snapshot|ai\/(diagnose|analyze|translate|config))(\/|$)/.test(u.pathname)) {
    send(res, 404, { ok: false, error: 'not found' });
    return;
  }

      if (u.pathname === '/health') {
    const last = autoRuns.length ? autoRuns[autoRuns.length - 1] : null;
    const lastG = governRuns.length ? governRuns[governRuns.length - 1] : null;
    const lat = (function () { try { return readManifest().release.latest; } catch (e) { return {}; } })() || {};
    /* 1.7.191b：诊断只读令牌公网也下发。之前 _funnel 时写死 null，导致设备端配的是公网中枢地址时
       hapDiagKey() 永远取不到 key，/api/diag/text 被当成未授权 → 诊断包回传在公网场景整体断裂。
       风险边界：该 key 只放行 /api/diag/text 与 /api/diag/upload（见 _diagKeyOk），写入有 IP 限流、
       40 字节下限、按设备/天数裁剪（pruneDiagPacks），拿不到任何读/运维/发布能力。 */
    send(res, 200, { ok: true, app: 'HongHub-Desktop', version: appVersion(), buildId: buildId(), diagKey: DIAG_KEY, devMode: DEV_MODE, stored: reports.length, writable, tokenRequired: !!REPORT_TOKEN, fixTokenRequired: !!FIX_TOKEN, accessTokenRequired: !!ACCESS_TOKEN, hubs: hubAddresses(), release: { versionName: lat.versionName, versionCode: lat.versionCode, publishedAt: lat.publishedAt }, features: featureStamp().hash, manifest: readManifest().sources ? readManifest().sources.v : null, auto: { enabled: AUTO_RUN_ENABLED, mode: AUTO_GOVERN ? 'govern' : 'update', nextRunAt: nextRunAt, lastRunOk: last ? last.ok : null, lastRunAt: last ? last.startedAt : null }, govern: { enabled: AUTO_GOVERN, lastRunOk: lastG ? lastG.ok : null, lastRunAt: lastG ? lastG.startedAt : null }, diagnostics: (function () { try { const s = healthMonitor.snapshot(); return { healthy: s.healthy, diskFreeMB: s.diskFreeMB, memUsedPct: s.mem.usedPct, alerts: s.alerts.length }; } catch (e) { return null; } })(),
        /* 1.7.158b ARM 自检：x64 包被 ARM64 机器模拟运行时 process.arch 仍是 x64，
           只有系统级 PROCESSOR_ARCHITECTURE 能看出来，这里如实报出来。 */
        arch: (function () { try { return sysinfo.archCheck(); } catch (e) { return null; } })(),
        sys: (function () { try { const s = sysinfo.collect(); return { osBuild: s.osBuild, cpu: s.cpu, cores: s.cores, vendor: s.vendor, model: s.model }; } catch (e) { return null; } })() });
    return;
  }
  /* 1.7.170 维护巡检：读 scripts/maintain-check.js 的结果（包一致性 / C 盘 / 证书 / 包体预算 / 备份盘 / 上报体量）
     GET /api/maintain        → 最近一次结果（超过 26 小时未更新会标 stale）
     POST /api/maintain/run   → 立即跑一次（只开发端可用，跑完返回结果） */
  if (u.pathname === '/api/maintain' && req.method === 'GET') {
    const f = path.join(__dirname, 'data', 'maintain-check.json');
    let j = null;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { j = null; }
    if (!j) { send(res, 200, { ok: false, stale: true, error: '还没跑过维护巡检', items: [] }); return; }
    j.stale = !(Date.now() - Number(j.checkedAt || 0) < 26 * 3600 * 1000);
    send(res, 200, j);
    return;
  }
  if (u.pathname === '/api/maintain/run' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const { execFile } = require('child_process');
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'maintain-check.js')], { cwd: path.join(__dirname, '..'), timeout: 120000 }, () => {
      let j = null;
      try { j = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'maintain-check.json'), 'utf8')); } catch (e) { j = null; }
      send(res, 200, j || { ok: false, error: '巡检未产出结果' });
    });
    return;
  }
  /* 1.7.210b：备份盘中转盘 —— 面板直接看「最近一次同步到什么状态」并一键触发，
     原来只能等计划任务按点跑，用户天天问「D 盘中转盘更新了吗」却没地方看。 */
  if (u.pathname === '/api/backup/status' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const LOGD = path.join('D:\\', '鸿汇影备份', '_同步日志');
    let last = null;
    let tail = [];
    try {
      const logs = fs.readdirSync(LOGD).filter((n) => /^sync-.*\.log$/i.test(n))
        .map((n) => ({ n: n, t: fs.statSync(path.join(LOGD, n)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (logs.length) {
        last = { name: logs[0].n, at: logs[0].t, ms: logs[0].t };
        tail = fs.readFileSync(path.join(LOGD, logs[0].n), 'utf8').split(/\r?\n/).filter(Boolean).slice(-14);
      }
    } catch (e) { last = null; }
    let disk = null;
    try {
      const { execFileSync } = require('child_process');
      const out = execFileSync('powershell', ['-NoProfile', '-Command', '$d=Get-PSDrive D; "{0}|{1}" -f $d.Free,$d.Used'], { encoding: 'utf8', timeout: 8000 }).trim();
      const parts = out.split('|');
      disk = { freeGB: Math.round(Number(parts[0]) / 1073741824 * 10) / 10, usedGB: Math.round(Number(parts[1]) / 1073741824 * 10) / 10 };
    } catch (e) { disk = null; }
    const bad = tail.filter((l) => /V-FAIL|\bFAIL\b|哈希不符|读取异常|失败项 [1-9]/.test(l));
    send(res, 200, { ok: true, last: last, disk: disk, tail: tail, badCount: bad.length });
    return;
  }
  if (u.pathname === '/api/backup/run' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const { execFile } = require('child_process');
    execFile('schtasks', ['/run', '/tn', '鸿汇影备份盘同步'], { timeout: 15000 }, (err) => {
      if (err) { send(res, 500, { ok: false, error: String((err && err.message) || err).slice(0, 140) }); return; }
      send(res, 200, { ok: true, note: '已触发计划任务，1-3 分钟后回来看状态' });
    });
    return;
  }
  /* 1.7.170 客户备注名：把 kh-xxx 匿名设备绑定成「张哥/某厂」，运维看板与报告直接显示人话 */
  if (u.pathname === '/api/devices/notes' && req.method === 'GET') {
    send(res, 200, { ok: true, notes: deviceNotes() });
    return;
  }
  if (u.pathname === '/api/devices/note' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let b = {};
      try { b = JSON.parse(body || '{}'); } catch (e) { b = {}; }
      const id = String(b.deviceId || '').trim().slice(0, 64);
      const note = String(b.note || '').trim().slice(0, 40);
      if (!id) { send(res, 400, { ok: false, error: '缺 deviceId' }); return; }
      const all = deviceNotes();
      if (note) all[id] = note; else delete all[id];
      try {
        fs.writeFileSync(path.join(__dirname, 'data', 'device-notes.json'), JSON.stringify(all, null, 2));
      } catch (e) { send(res, 500, { ok: false, error: '写入失败' }); return; }
      send(res, 200, { ok: true, deviceId: id, note: note });
    });
    return;
  }
  /* 1.7.171 设备清除：设备越攒越多时，单台清除 / 按未上报天数清理 / 清空全部。
     三处一起删：内存 reports + 磁盘 reports-YYYY-MM-DD.jsonl / reports.jsonl + devices.jsonl 台账 + 设备备注；
     删完重算设备优化快照，运维看板「按设备查看」和 /api/devices 立刻少了。设备再上报才会重新出现。 */
  if ((u.pathname === '/api/devices/remove' || u.pathname === '/api/devices/purge') && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {};
      try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      let r;
      try {
        if (u.pathname === '/api/devices/remove') {
          let ids = Array.isArray(b.deviceIds) ? b.deviceIds : [];
          if (b.deviceId) ids = ids.concat([b.deviceId]);
          ids = ids.map((x) => String(x || '').trim()).filter(Boolean);
          if (!ids.length) { send(res, 400, { ok: false, error: '缺 deviceId' }); return; }
          r = purgeDevices({ ids: ids });
        } else {
          r = purgeDevices({ days: Number(b.days) || 0, all: b.all === true, test: b.test === true, ids: Array.isArray(b.ids) ? b.ids : [] });
        }
      } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      /* 1.7.175：敏感操作留审计（谁在什么时候清了哪些设备/范围），便于误删追溯 */
      try {
        devops.audit(u.pathname === '/api/devices/remove' ? 'devices.remove' : 'devices.purge', {
          target: u.pathname,
          detail: JSON.stringify({ ids: Array.isArray(b.deviceIds) ? b.deviceIds.slice(0, 20) : (b.deviceId ? [b.deviceId] : []), days: Number(b.days) || 0, all: b.all === true, test: b.test === true, removed: (r && (r.removed || r.cleared)) || 0 }).slice(0, 360),
          result: r && r.ok ? 'ok' : 'fail'
        });
      } catch (eA) {}
      send(res, r && r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 1.7.172 归档恢复 + 归档文件统计：清除/归档前都能先看清数量，误删误归档可从归档里拉回来 */
  if (u.pathname === '/api/devices/archive' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let lines = [];
    try { lines = fs.readFileSync(path.join(DATA_DIR, 'devices-archive.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) {}
    const ids = {};
    for (const l of lines) { try { const r = JSON.parse(l); const id = String(r.deviceId || r.id || ''); if (id) ids[id] = 1; } catch (e) {} }
    send(res, 200, { ok: true, lines: lines.length, archivedDevices: Object.keys(ids).length });
    return;
  }
  if (u.pathname === '/api/devices/restore-archive' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      let r; try { r = restoreArchivedDevices({ ids: Array.isArray(b.ids) ? b.ids : [] }); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      try { devops.audit('devices.restore-archive', { target: u.pathname, detail: '恢复归档设备 ' + ((r && r.restored) || 0) + ' 台', result: r && r.ok ? 'ok' : 'fail' }); } catch (eA) {}
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 1.7.172 异常汇总：给运维面板顶部红点用（离线/错误设备/零命中补丁），一次请求拿全 */
  if (u.pathname === '/api/alerts/summary' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      const now = Date.now();
      const byDev = new Map();
      for (const x of reports) {
        const k = String(x.deviceId || '?');
        const at = Number(x.receivedAt || 0);
        const o = byDev.get(k) || { deviceId: k, lastAt: 0, err24: 0, lastErr: '' };
        if (at > o.lastAt) o.lastAt = at;
        if (at >= now - 86400000) {
          const errs = (x.issues || []).filter((i) => /^(error|fatal)$/i.test(String((i && i.sev) || '')));
          if (errs.length) { o.err24 += errs.length; o.lastErr = String(errs[0].msg || errs[0].kind || '').slice(0, 80); }
        }
        byDev.set(k, o);
      }
      const devs = [...byDev.values()];
      /* 1.7.173：离线告警只统计 7 天内活跃过的设备，历史/从未活跃设备归到 stale，避免一屏几十台老数据刷屏 */
      const offline1h = devs.filter((d) => d.lastAt < now - 3600000 && d.lastAt >= now - 7 * 86400000).length;
      let dismissed = {}; try { dismissed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'alert-dismiss.json'), 'utf8')) || {}; } catch (e) { dismissed = {}; }
      const stale7d = devs.filter((d) => d.lastAt < now - 7 * 86400000).length;
      const errDevs = devs.filter((d) => d.err24 > 0).sort((a, b) => b.err24 - a.err24);
      let zeroHit = 0, activePatch = 0;
      try {
        const hs = hotpatch.hitStats();
        const ps = hotpatch.list().patches || [];
        for (const p of ps) {
          if (p.active === false) continue;
          activePatch += 1;
          const created = Date.parse(p.createdAt || '') || 0;
          const h = (hs && hs[p.id]) || { hits: 0 };
          if ((!h.hits) && created && (now - created) > 30 * 86400000) zeroHit += 1;
        }
      } catch (e) {}
      const items = [];
      if (errDevs.length) items.push({ level: 'bad', title: '近 24 小时有报错的设备 ' + errDevs.length + ' 台', detail: errDevs.slice(0, 3).map((d) => d.deviceId + ' ×' + d.err24 + (d.lastErr ? (' ' + d.lastErr) : '')).join('；'), key: 'errors' });
      if (stale7d) items.push({ level: 'warn', title: '7 天以上没上报的设备 ' + stale7d + ' 台', detail: '可在「设备台账」里归档，避免列表越堆越多', key: 'stale' });
      if (offline1h) items.push({ level: 'warn', title: '超过 1 小时没上报（离线）' + offline1h + ' 台', detail: '离线 1 小时以上：可能关机或掉线', key: 'offline' });
      if (zeroHit) items.push({ level: 'warn', title: '生效中但 30 天零命中的补丁 ' + zeroHit + ' 个', detail: '没人拉到过，考虑停用清理', key: 'zerohit' });
      /* 1.7.173：已忽略的告警仍回传（带 dismissed 标记），但不再计入活跃条数 */
      for (const it of items) { const d = dismissed[it.key]; it.dismissed = !!(d && (now - Number(d.at || 0) < 7 * 86400000)); if (d) it.dismissedAt = d.at; }
      const activeItems = items.filter((x) => !x.dismissed);
      send(res, 200, { ok: true, at: now, total: devs.length, offline1h: offline1h, stale7d: stale7d, errDevices: errDevs.length, activePatch: activePatch, zeroHit30d: zeroHit, items: items, activeItems: activeItems.length });
    } catch (e) {
      send(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
    return;
  }
  /* 1.7.173 告警忽略/恢复：按 key 忽略 7 天，或清空忽略记录 */
  if (u.pathname === '/api/alerts/dismiss' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      const fp = path.join(DATA_DIR, 'alert-dismiss.json');
      let cur = {}; try { cur = JSON.parse(fs.readFileSync(fp, 'utf8')) || {}; } catch (e) { cur = {}; }
      if (b.reset) cur = {};
      else if (b.key) { cur[String(b.key)] = { at: Date.now() }; }
      else { send(res, 400, { ok: false, error: '缺 key' }); return; }
      try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(fp, JSON.stringify(cur, null, 2)); } catch (e) {}
      send(res, 200, { ok: true, dismissed: Object.keys(cur) });
    });
    return;
  }
  /* 1.7.173 CSV 导出：设备台账 / 告警 / 补丁命中明细，带 BOM 直接 Excel 打开不乱码 */
  if (u.pathname === '/api/export/csv' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const kind = String(u.searchParams.get('kind') || 'devices');
    const csvCell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    let rows = [], name = kind + '.csv';
    try {
      if (kind === 'devices') {
        rows.push(['deviceId', 'platform', 'version', 'lastAt', 'online', 'offlineMin', 'aliases', 'note']);
        const now = Date.now();
        for (const d of (devicesListCache ? devicesListCache() : [])) {
          rows.push([d.deviceId, d.platform || '', d.version || '', new Date(Number(d.lastAt || 0) || 0).toISOString(), (now - Number(d.lastAt || 0) < 600000) ? 'yes' : 'no', Math.round((now - Number(d.lastAt || 0)) / 60000), (d.aliases || []).join('|'), d.note || '']);
        }
      } else if (kind === 'alerts') {
        rows.push(['level', 'key', 'title', 'detail', 'dismissed']);
        const byDev = new Map();
        for (const x of reports) {
          const k = String(x.deviceId || '?'); const at = Number(x.receivedAt || 0);
          const o = byDev.get(k) || { deviceId: k, lastAt: 0, err24: 0, lastErr: '' };
          if (at > o.lastAt) o.lastAt = at;
          if (at >= Date.now() - 86400000) { const errs = (x.issues || []).filter((i) => /^(error|fatal)$/i.test(String((i && i.sev) || ''))); if (errs.length) { o.err24 += errs.length; o.lastErr = String(errs[0].msg || errs[0].kind || '').slice(0, 80); } }
          byDev.set(k, o);
        }
        const devs = [...byDev.values()]; const now = Date.now();
        rows.push(['bad', 'errors', '近 24 小时有报错的设备 ' + devs.filter((d) => d.err24 > 0).length + ' 台', devs.filter((d) => d.err24 > 0).slice(0, 20).map((d) => d.deviceId + ' ×' + d.err24).join('；'), '']);
        rows.push(['warn', 'offline', '超过 1 小时没上报（离线）' + devs.filter((d) => d.lastAt < now - 3600000 && d.lastAt >= now - 7 * 86400000).length + ' 台', '', '']);
        rows.push(['warn', 'stale', '7 天以上没上报的设备 ' + devs.filter((d) => d.lastAt < now - 7 * 86400000).length + ' 台', '', '']);
      } else if (kind === 'hits') {
        rows.push(['patchId', 'deviceId', 'version', 'platform', 'hits', 'lastAt']);
        for (const p of (hotpatch.list().patches || [])) {
          let d = null; try { d = hotpatch.hitDetail(p.id); } catch (e) {}
          for (const row of ((d && d.devices) || [])) rows.push([p.id, row.deviceId, row.version || '', row.platform || '', row.hits, new Date(Number(row.lastAt || 0) || 0).toISOString()]);
        }
      } else { send(res, 400, { ok: false, error: '未知导出类型' }); return; }
    } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); return; }
    const body = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '"' });
    res.end(body);
    return;
  }
  /* 1.7.173 数据目录体检：列出大文件与历史备份，支持清理 *.bak-*（只清 server/data 下的旧备份） */
  if (u.pathname === '/api/data/size' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      const files = [];
      const walk = (dir, rel) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { if (f.name === 'node_modules' || f.name === '.git') continue; const fp = path.join(dir, f.name); const r = rel ? rel + '/' + f.name : f.name; if (f.isDirectory()) walk(fp, r); else { const st = fs.statSync(fp); files.push({ rel: r, size: st.size, backup: /\.bak(-|$)/.test(f.name), at: st.mtimeMs }); } } };
      walk(DATA_DIR, '');
      files.sort((a, b) => b.size - a.size);
      const backups = files.filter((f) => f.backup);
      send(res, 200, { ok: true, totalBytes: files.reduce((s, f) => s + f.size, 0), top: files.slice(0, 20), backupCount: backups.length, backupBytes: backups.reduce((s, f) => s + f.size, 0) });
    } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/data/cleanup' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      const dry = b.dry !== false && b.dry !== 0;
      const removed = []; let freed = 0;
      try {
        for (const f of fs.readdirSync(DATA_DIR)) {
          if (!/\.bak(-|$)/.test(f)) continue;
          const fp = path.join(DATA_DIR, f);
          try { const st = fs.statSync(fp); if (!st.isFile()) continue; if (!dry) fs.unlinkSync(fp); freed += st.size; removed.push({ name: f, size: st.size }); } catch (e) {}
        }
        send(res, 200, { ok: true, dry: dry, removed: removed.length, freedBytes: freed, files: removed.slice(0, 30) });
      } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }  /* 1.7.171 手动触发设备台账归档（days 默认 30 天）；平时服务每 6 小时自动跑 */
  if (u.pathname === '/api/devices/archive' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {};
      try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      let r;
      try { r = archiveStaleDevices(Number(b.days) || 30); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      try { devops.audit('devices.archive', { target: u.pathname, detail: '归档 ' + (Number(b.days) || 30) + ' 天未上报设备 ' + ((r && r.archivedDevices) || 0) + ' 台，剩余 ' + ((r && r.remainingDevices) || 0) + ' 台', result: r && r.ok ? 'ok' : 'fail' }); } catch (eA) {}
      send(res, r && r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 1.7.154 开发端一键体检（仅开发端可用）：版本/端口/hdc/安装包/签名/缓存/磁盘 */
  if (u.pathname === '/api/health-check' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    healthCheck.run().then((r) => send(res, 200, r)).catch((e) => send(res, 500, { ok: false, error: String(e && e.message || e) }));
    return;
  }
  /* 1.7.154 日志自动清理：查看上次结果 / 立即清理一次（仅开发端可用） */
  if (u.pathname === '/api/logs/janitor' && (req.method === 'GET' || req.method === 'POST')) {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    if (req.method === 'POST') {
      try { send(res, 200, Object.assign({ ok: true, trigger: 'manual' }, logJanitor.run({}))); }
      catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    } else {
      const j = logJanitor.last();
      send(res, 200, { ok: true, last: j, dirs: logJanitor.DIRS });
    }
    return;
  }
  // 源健康度：读 sources:verify 落下的体检报告（只报事实，没有报告就明说没测）
  if (u.pathname === '/api/sources/health' && req.method === 'GET') {
    cors(res);
    let rep = null;
    for (const f of [path.join(DATA_DIR, 'sources-report.json'), path.join(__dirname, 'data/sources-report.json')]) {
      try { if (!rep && fs.existsSync(f)) rep = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    }
    if (!rep) { send(res, 200, { ok: true, ready: false, note: '尚未运行 npm run sources:verify' }); return; }
    send(res, 200, {
      ok: true, ready: true, at: rep.at, totals: rep.totals, coverage: rep.coverage,
      lists: (rep.lists || []).map(function (l) { return { url: l.url, ok: l.ok, n: l.n, why: l.why }; })
    });
    return;
  }

  /* 源健康度主动探测：把「实测可用 X 路」从设备本地播放统计，升级为中枢真探测的事实。
     GET 只读缓存（设备端每轮 sync 拉它），POST 触发一轮（10 分钟内不重复整套，?force=1 强制）。 */
  if (u.pathname === '/api/sources/probe' && req.method === 'GET') {
    send(res, 200, sourceProbe.snapshot()); return;
  }
  if (u.pathname === '/api/sources/probe' && req.method === 'POST') {
    sourceProbe.verify({ force: !!u.searchParams.get('force') })
      .then(function (r) { send(res, 200, r); })
      .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    return;
  }

  /* 中枢点播库下发：设备端「设置 → 远程配置地址」填 http://<中枢IP>:8787/vod-config.json
     即可用现成的 applyRemoteData 通道自动入库（不需要改客户端、不需要重装）。
     公开 + CORS：设备端那条 fetch 不带口令头；这里只有片单，没有账号与密钥。
     每次拉取记一行 data/vod-fetch.log，用来验证「设备到底有没有来拿」。 */
  if (u.pathname === '/vod-config.json' && req.method === 'GET') {
    let body;
    try { body = vodLibrary.snapshot(); } catch (e) { body = { schema: 1, v: 'err', count: 0, resources: [], error: String((e && e.message) || e) }; }
    try {
      const ip = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
      const ua = String((req.headers && req.headers['user-agent']) || '').slice(0, 60);
      lastVodFetch = { at: new Date().toISOString(), ip, ua, count: body.count, v: body.v };
      fs.appendFile(path.join(__dirname, 'data', 'vod-fetch.log'),
        JSON.stringify(lastVodFetch) + '\n', function () {});
    } catch (e) {}
    /* 1.7.191b：片单里同航附直播频道表。设备端 applyRemoteData 对 data.channels 是幂等合并，
       可此前中枢这边攒到 400+ 个台，设备端永远只有随包那 95 个 —— 因为 /vod-config.json 没带 channels。
       来源优先最近一次直播抓取结果（live.js 落的 live-all-cache.cache），没有就退回 manifest 的 channels。
       输出只用 {name,group,url}，甚至不带 logo，避免把 200KB 图标表塞进首装请求。 */
    try {
      let chs = [];
      const dfiles = ['live-all-cache.cache', 'live-all-cache.json'];
      for (let dfi = 0; dfi < dfiles.length && !chs.length; dfi++) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', dfiles[dfi]), 'utf8'));
          if (j && Array.isArray(j.channels) && j.channels.length) chs = j.channels;
        } catch (e) {}
      }
      if (!chs.length) {
        const mf0 = readManifest();
        const mc = (mf0 && mf0.sources && Array.isArray(mf0.sources.channels)) ? mf0.sources.channels : [];
        chs = mc.map((c) => {
          const list = Array.isArray(c.sources) ? c.sources : [];
          const pick = list.find((x) => x && x.url && x.status !== 'down') || list[0] || {};
          return { name: c.name, group: c.group, url: pick.url || '' };
        });
      }
      const _seen = new Set(); const _out = [];
      for (let ci = 0; ci < chs.length && _out.length < 800; ci++) {
        const c0 = chs[ci] || {};
        const nm = String(c0.name || '').trim();
        const uu = String(c0.url || (Array.isArray(c0.urls) ? c0.urls[0] : '') || '').trim();
        if (!nm || !/^https?:\/\//i.test(uu) || _seen.has(uu)) continue;
        _seen.add(uu);
        _out.push({ name: nm, group: String(c0.group || '直播'), url: uu });
      }
      if (_out.length) { body.channels = _out; body.channelCount = _out.length; }
    } catch (e) {}
    /* 1.7.142：把封面改写成中枢自己的 /cover 地址，设备端就不必去碰站点的 HTTPS 证书 */
    try {
      const host = String((req.headers && req.headers.host) || '') || ('127.0.0.1:' + PORT);
      const proto = String((req.headers && req.headers['x-forwarded-proto']) || 'http');
      if (Array.isArray(body.resources)) {
        body.resources.forEach((r) => {
          if (r && typeof r.cover === 'string' && r.cover) r.cover = proto + '://' + host + '/cover?u=' + encodeURIComponent(r.cover) + '&t=' + encodeURIComponent(String(r.title || r.name || ''));
        });
      }
    } catch (e) {}
    const json = JSON.stringify(body);
    cors(res);
    /* 公网（Tailscale Funnel）带宽窄：674 KB 明传实测 43 秒，客户首装要干等。
       gzip 后只有十分之一，ARKWeb 与浏览器都会带 Accept-Encoding: gzip，设备端不用改。 */
    const _ae = String((req.headers && req.headers['accept-encoding']) || '');
    if (/gzip/i.test(_ae) && json.length > 2048) {
      try {
        const gz = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Vary': 'Accept-Encoding' });
        res.end(gz);
        return;
      } catch (e) { /* 压缩失败退回明文 */ }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
    return;
  }

  /* 1.7.152 片库无上限：按需分页/搜索接口（公开 + CORS，只有片单）。
     GET /vod-page.json?offset=0&limit=120&cat=电影&year=2020 及以后&q=关键词&sort=hot|new
     返回与 /vod-config.json 同构的 resources（当前页）+ total（筛选后总数）+ totalAll（全库总数）+ catCounts。 */
  if (u.pathname === '/vod-page.json' && req.method === 'GET') {
    let body;
    try {
      body = vodLibrary.query({
        offset: u.searchParams.get('offset'),
        limit: u.searchParams.get('limit') || 120,
        cat: u.searchParams.get('cat') || '',
        /* 1.7.164：二级分类（站点原生分类名，如「动作片」），配合返回的 tagCounts 做分类页二级筛选 */
        tag: u.searchParams.get('tag') || '',
        year: u.searchParams.get('year') || '',
        q: u.searchParams.get('q') || '',
        /* 1.7.165：merge=1 时同名跨站并成一张卡（线路并集），默认关闭不影响分页与历史 id */
        merge: u.searchParams.get('merge') === '1',
        sort: u.searchParams.get('sort') || ''
      });
      /* 1.7.153 搜索热词：用户真搜过的词才计数（只记首页那一下，翻页不重复记） */
      try {
        const _q = String(u.searchParams.get('q') || '').trim();
        if (_q && (Number(u.searchParams.get('offset')) || 0) === 0) searchHot.record(_q);
      } catch (e) { /* 热词计数失败不影响搜索 */ }
      const host = String((req.headers && req.headers.host) || '') || ('127.0.0.1:' + PORT);
      const proto = String((req.headers && req.headers['x-forwarded-proto']) || 'http');
      if (Array.isArray(body.resources)) {
        body.resources.forEach((r) => {
          if (r && typeof r.cover === 'string' && r.cover) r.cover = proto + '://' + host + '/cover?u=' + encodeURIComponent(r.cover) + '&t=' + encodeURIComponent(String(r.title || r.name || ''));
        });
      }
    } catch (e) {
      body = { ok: false, error: String((e && e.message) || e), offset: 0, count: 0, total: 0, resources: [] };
    }
    /* 1.7.165 缺口报告：真搜了但一条都没有的词落盘（只在首页那一下记，翻页不记） */
    try {
      const _qm = String(u.searchParams.get('q') || '').trim();
      if (_qm && (Number(u.searchParams.get('offset')) || 0) === 0 && (Number(body.total) || 0) === 0) {
        searchMiss.record(_qm, { cat: u.searchParams.get('cat') || '' });
      }
    } catch (e) { /* 记录失败不影响搜索 */ }
    const json = JSON.stringify(body);
    cors(res);
    const _ae2 = String((req.headers && req.headers['accept-encoding']) || '');
    if (/gzip/i.test(_ae2) && json.length > 2048) {
      try {
        const gz = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Vary': 'Accept-Encoding' });
        res.end(gz);
        return;
      } catch (e) { /* 压缩失败退回明文 */ }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
    return;
  }

  /* 1.7.195 筛选项字典（公开只读）：分类条数、年份桶、排序项、格式分布由中枢按真实数据算。
     客户端不再硬编码年份 chips，避免「换了采集站、年份分布变了，界面还写死那三档」。 */
  if (u.pathname === '/api/vod/filters' && req.method === 'GET') {
    let body;
    try { body = vodLibrary.filterDict(); }
    catch (e) { body = { ok: false, error: String((e && e.message) || e) }; }
    const json = JSON.stringify(body);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=120', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
    return;
  }

  /* 1.7.144：单条完整记录（含分集）。片库上千条后快照里不再带分集数组，
     设备点开某部时用 ?id= 现取一条，响应最多几十 KB。 */
  if (u.pathname === '/vod-item.json' && req.method === 'GET') {
    const id = String(u.searchParams.get('id') || '');
    let body;
    try { body = vodLibrary.itemById(id); } catch (e) { body = null; }
    if (!body) { cors(res); send(res, 404, { ok: false, error: '没有这条片子' }); return; }
    const json = JSON.stringify(body);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
    return;
  }

  /* 1.7.158o 离线下载：
     /api/dl 控制面（list / start / progress / remove），
     /dl/<片ID>/e<集号>/<文件> 数据面（本地 index.m3u8、seg_*.ts 或 video.mp4）。
     片源 3551/3553 是 m3u8，整片下载只能靠「分片拉到本地 + 本地清单回放」；
     直链 mp4 走单文件流式落盘，两条路统一在同一个下载目录里。 */
  /* 1.7.160 HLS 分片加速：97.4% 的点播只有一条源，换源救不了；慢源把片子切成 2 秒一片、
     单片响应 3~5 秒，hls.js 顺序拉片必然追不上。这里由中枢并发预取分片并缓存，
     前端只连本机 127.0.0.1，命中即秒回。前端连不上或代理报错会自动回退直连。 */
  if (u.pathname === '/api/hlsp' || u.pathname === '/api/hseg') {
    try { require('./hls-proxy').handle(req, res, u, send, cors); }
    catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }

  /* 1.7.166 直播源：中枢拉 clbug 各分类清单并逐条探活，只把活着的频道给前端 */
  if (u.pathname === '/api/live/clbug' || u.pathname === '/api/live/all' || u.pathname === '/api/live/global') {
    cors(res);
    try { require('./live').handle(req, res, u, send); }
    catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }

  /* 1.7.171（维护项 #62）：直播源分片级探活 + 源池补给。
     /api/live/deep?url= 单条深探（清单→头/中/尾三分片各拉 2KB，记状态码）；
     /api/live/refill 对"全线不通"的频道从源池补候选（分片级验证通过才写入，写前备份）；
     /api/live/probe-report 上一次补给结果，看板上直接看。 */
  if (u.pathname === '/api/live/deep') {
    cors(res);
    const one = u.searchParams.get('url') || '';
    Promise.resolve(require('./live-probe').probeDeep(one))
      .then(function (r) { send(res, 200, r); })
      .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    return;
  }
  /* 1.7.190d 清单源状态校源：把 manifest 里 dead/slow 的源实测一遍并回写，
     死源剔除、无源频道下线，避免「源问题」长期挂着已经不存在的记录 */
  if (u.pathname === '/api/live/source-sync') {
    cors(res);
    Promise.resolve(require('./source-manifest-sync').sync({ dry: u.searchParams.get('dry') === '1' }))
      .then(function (r) { send(res, 200, r); })
      .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    return;
  }
  if (u.pathname === '/api/live/probe-report') {    cors(res);
    try { send(res, 200, require('./live-probe').lastReport()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/live/refill') {
    cors(res);
    const liveName = String(u.searchParams.get('name') || '').trim();
    const lim = Number(u.searchParams.get('limit')) || 8;
    const job = liveName
      ? require('./live').refillChannel(liveName, { candidates: lim, force: u.searchParams.get('force') === '1' })
      : require('./live-probe').refill({ limit: lim });
    Promise.resolve(job)
      .then(function (r) { send(res, 200, r); })
      .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    return;
  }

  /* 1.7.166 真实节目单（央视 cntv），失败时前端回退内置参考 EPG */
  if (u.pathname === '/api/epg') {
    cors(res);
    try { require('./epg').handle(req, res, u, send); }
    catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }

  if (u.pathname === '/api/dl') {
    try { require('./vod-dl').api(req, res, u, send, cors); }
    catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }
  if (u.pathname.indexOf('/dl/') === 0) {
    try { require('./vod-dl').serve(req, res, u, send); }
    catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }

  /* 1.7.142：封面转存。采集站的海报多为 Let's Encrypt 新根签发的证书，
     开鸿设备（KaihongOS 6.1）的 CA 库里没有 ISRG Root YR，WebView 直接判失败，
     <img onerror> 一删就只剩渐变占位。这里由中枢代取并缓存，设备只连局域网 HTTP。
     只代理图片、只允许 http(s)、只缓存小图，避免变成任意请求的开放代理。 */
  if (u.pathname === '/cover' && req.method === 'GET') {
    const target = String(u.searchParams.get('u') || '');
    const titleParam = String(u.searchParams.get('t') || '');
    if (!/^https?:\/\//i.test(target)) { send(res, 400, { ok: false, error: 'u 要是 http(s) 图片地址' }); return; }
    const sendImg = (buf, type) => {
      res.writeHead(200, { 'Content-Type': type || 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
    };
    /* 1.7.158k：取不到图时回一张 SVG 占位（200），客户端只会看到「暂无海报」，不会出现裂图/空块 */
    const sendPlaceholder = () => {
      const buf = Buffer.from(coverPlaceholderSvg(titleParam), 'utf8');
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=60' });
      res.end(buf);
    };
    const hit = coverCache.get(target);
    if (hit) { hit.hits = (hit.hits || 0) + 1; sendImg(hit.buf, hit.type); return; }
    const badUntil = coverFail.get(target);
    if (badUntil && badUntil > Date.now()) { sendPlaceholder(); return; }
    if (badUntil) coverFail.delete(target);
    const markFail = () => {
      if (coverFail.size > 600) coverFail.delete(coverFail.keys().next().value);
      coverFail.set(target, Date.now() + 60000);
    };
    (async () => {
      try {
        const ac = new AbortController();
        const tm = setTimeout(() => ac.abort(), 8000);
        let r;
        try {
          r = await fetch(target, {
            signal: ac.signal,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
              'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
              'Referer': new URL(target).origin + '/'
            }
          });
        } finally { clearTimeout(tm); }
        const type = String(r.headers.get('content-type') || '');
        if (!r.ok || !/^image\//i.test(type)) { markFail(); sendPlaceholder(); return; }
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length || buf.length > 6 * 1024 * 1024) { markFail(); sendPlaceholder(); return; }
        if (coverCache.size > 400) coverCache.delete(coverCache.keys().next().value);
        coverCache.set(target, { buf, type });
        sendImg(buf, type);
      } catch (e) { markFail(); sendPlaceholder(); }
    })();
    return;
  }

  /* 1.7.161 内置片库在线更新：设备里的出厂种子库（www/seed/vod.jsonl）是打包快照，
     新片永远进不来。这里按 HAP 同格式（一行一部、只留渲染与播放要的字段）下发最新片单，
     设备拉下来覆盖本地缓存即可自更新 —— 不需要中枢地址、不需要口令，公网也能取。
     数据源优先取运行时库（含最新采集），没有才回退出厂种子库。结果按 mtime+size 缓存。 */
  if ((u.pathname === '/vod-seed.jsonl' || u.pathname === '/vod-seed.json') && (req.method === 'GET' || req.method === 'HEAD')) {
    const pack = vodSeedPayload();
    if (!pack) { send(res, 404, { ok: false, error: 'seed unavailable' }); return; }
    cors(res);
    const inm = String(req.headers['if-none-match'] || '');
    if (inm && inm.indexOf(pack.tag) >= 0) {
      res.writeHead(304, { ETag: '"' + pack.tag + '"', 'Cache-Control': 'public, max-age=600' });
      res.end();
      return;
    }
    const useGz = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')) && pack.gz.length < pack.text.length;
    const body = useGz ? pack.gz : pack.text;
    const h = {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Content-Length': body.length,
      'ETag': '"' + pack.tag + '"',
      'Cache-Control': 'public, max-age=600',
      'Vary': 'Accept-Encoding',
      'X-KH-Seed-Count': String(pack.count)
    };
    if (useGz) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  /* 1.7.153 搜索热词：真搜过的词排行 + 片库高分片名兜底（公开只读，与 /vod-page.json 同源） */
  if (u.pathname === '/api/search/hot' && req.method === 'GET') {
    let list = [];
    try { list = searchHot.hot(Number(u.searchParams.get('n')) || 8, vodLibrary); } catch (e) { list = []; }
    const body = JSON.stringify({ ok: true, hot: list, generatedAt: new Date().toISOString() });
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }

  /* 1.7.165 PWA 清单：手机/开鸿浏览器访问中枢时能「添加到桌面」，像 App 一样全屏打开 */
  if (u.pathname === '/manifest.webmanifest' && req.method === 'GET') {
    const mf = {
      name: PRODUCT_NAME,
      short_name: PRODUCT_NAME,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#0b0f17',
      theme_color: '#0b0f17',
      lang: 'zh-CN',
      icons: [{ src: '/favicon.ico', sizes: '64x64', type: 'image/x-icon', purpose: 'any' }]
    };
    const body = JSON.stringify(mf);
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
    return;
  }

  /* 1.7.165 实时搜源：本地库搜不到时，前端用它在所有在线采集站并发搜同一个词。
     只读、不落库；结果 5 分钟内复用，站点冷却/下线自动跳过。 */
  if (u.pathname === '/api/search-live' && req.method === 'GET') {
    (async () => {
      let body;
      try {
        const r = await liveSearch.run(u.searchParams.get('q'), { limit: u.searchParams.get('limit') });
        if (r && r.ok && Array.isArray(r.rows)) r.rows = liveSearch.decorate(r.rows, req);
        body = r;
      } catch (e) {
        body = { ok: false, error: '实时搜源失败：' + String((e && e.message) || e), rows: [] };
      }
      const json = JSON.stringify(body);
      cors(res);
      const _aeL = String((req.headers && req.headers['accept-encoding']) || '');
      if (/gzip/i.test(_aeL) && json.length > 2048) {
        try {
          const gz = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Vary': 'Accept-Encoding' });
          res.end(gz);
          return;
        } catch (e) { /* 压缩失败退回明文 */ }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
      res.end(json);
    })();
    return;
  }

  /* 1.7.166 豆瓣热榜（借鉴 LibreTV / MoonTV 的「豆瓣榜单」首页位）：
     官方 j/search_subjects 需要 UA + Referer 才给数据，服务端抓一次缓存 30 分钟，
     失败就回上一次缓存，不让首页空着。豆瓣只提供片名/评分/海报，点进去要再走片库或在线搜源。 */
  const DOUBAN_TTL = 30 * 60 * 1000;
  const doubanCache = new Map();
  function doubanFetch(type, tag) {
    return new Promise((resolve) => {
      const key = type + '|' + tag;
      const hit = doubanCache.get(key);
      if (hit && Date.now() - hit.at < DOUBAN_TTL) { resolve(hit.rows); return; }
      const url = 'https://movie.douban.com/j/search_subjects?type=' + encodeURIComponent(type) +
        '&tag=' + encodeURIComponent(tag) + '&page_limit=24&page_start=0';
      let lib;
      try { lib = url.indexOf('https:') === 0 ? require('https') : require('http'); } catch (e) { resolve(hit ? hit.rows : []); return; }
      const req2 = lib.get(url, {
        timeout: 8000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          'Referer': 'https://movie.douban.com/',
          'Accept': 'application/json'
        }
      }, (r2) => {
        if (r2.statusCode !== 200) { r2.resume(); resolve(hit ? hit.rows : []); return; }
        let buf = '';
        r2.setEncoding('utf8');
        r2.on('data', (c) => { buf += c; if (buf.length > 512 * 1024) { try { r2.destroy(); } catch (e) {} } });
        r2.on('end', () => {
          let rows = [];
          try {
            const j = JSON.parse(buf);
            rows = (j.subjects || []).map((s) => ({
              title: String(s.title || ''), rate: String(s.rate || ''), cover: String(s.cover || ''),
              url: String(s.url || ''), id: String(s.id || '')
            })).filter((x) => x.title);
          } catch (e) { rows = hit ? hit.rows : []; }
          if (rows.length) doubanCache.set(key, { at: Date.now(), rows: rows });
          resolve(rows);
        });
      });
      req2.on('timeout', () => { try { req2.destroy(); } catch (e) {} resolve(hit ? hit.rows : []); });
      req2.on('error', () => resolve(hit ? hit.rows : []));
    });
  }
  if (u.pathname === '/api/douban' && req.method === 'GET') {
    (async () => {
      const type = String(u.searchParams.get('type') || 'movie');
      const tag = String(u.searchParams.get('tag') || '热门');
      const want = Math.min(24, Math.max(4, Number(u.searchParams.get('limit')) || 12));
      const host = String((req.headers && req.headers.host) || '') || ('127.0.0.1:' + PORT);
      const proto = String((req.headers && req.headers['x-forwarded-proto']) || 'http');
      let rows = [];
      try { rows = await doubanFetch(type, tag); } catch (e) { rows = []; }
      rows = rows.slice(0, want).map((r) => ({
        title: r.title, rate: r.rate || '',
        cover: r.cover ? (proto + '://' + host + '/cover?u=' + encodeURIComponent(r.cover) + '&t=' + encodeURIComponent(r.title)) : '',
        page: r.url || ''
      }));
      const body = JSON.stringify({ ok: rows.length > 0, type: type, tag: tag, rows: rows, generatedAt: new Date().toISOString() });
      cors(res);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    })();
    return;
  }

  /* 1.7.165 专题合集：不依赖人工编排，按片库现有字段现算四组（高分 / 近期上新 / 短剧 / 经典老片），
     首页轮播位直接用。每组 8 部，带封面代理地址与线路数。 */
  if (u.pathname === '/api/collections' && req.method === 'GET') {
    let body;
    try {
      const all = vodLibrary.readAll().filter((x) => x.enabled !== false);
      const host = String((req.headers && req.headers.host) || '') || ('127.0.0.1:' + PORT);
      const proto = String((req.headers && req.headers['x-forwarded-proto']) || 'http');
      const wrap = (r) => ({
          id: r.id, title: r.title, year: (String(r.subtitle || '').match(/^(\d{4})/) || [])[1] || '',
          rating: r.rating || 0, category: r.category || '',
          cover: r.cover ? (proto + '://' + host + '/cover?u=' + encodeURIComponent(r.cover) + '&t=' + encodeURIComponent(String(r.title || ''))) : '',
          srcCount: Array.isArray(r.urls) ? r.urls.length : 0,
          /* 直接下发可播线路，前端点卡片不用再查一次库 */
          sources: (Array.isArray(r.urls) ? r.urls : []).slice(0, 6).map((u, i) => ({ label: '线路' + (i + 1), url: u })),
          note: r.note || ''
        });
      const byRating = all.filter((x) => Number(x.rating) >= 7.5).sort((a, b) => (b.rating || 0) - (a.rating || 0)).slice(0, 8);
      const weekAgo = Date.now() - 7 * 86400000;
      const fresh = all.filter((x) => Number(x.addedAt) >= weekAgo).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 8);
      const dshort = all.filter((x) => x.category === '短剧').sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 8);
      const classic = all.filter((x) => {
        const m = String(x.subtitle || '').match(/^(\d{4})/);
        return m && Number(m[1]) > 1900 && Number(m[1]) < 2015;
      }).sort((a, b) => (b.rating || 0) - (a.rating || 0)).slice(0, 8);
      const groups = [
        { id: 'rating', title: '⭐ 高分必看', desc: '评分 7.5 以上', items: byRating.map(wrap) },
        { id: 'fresh', title: '🔥 近期上新', desc: '最近 7 天入库', items: fresh.map(wrap) },
        { id: 'short', title: '⚡ 短剧速看', desc: '一晚上能刷完', items: dshort.map(wrap) },
        { id: 'classic', title: '📼 经典老片', desc: '2015 年前', items: classic.map(wrap) }
      ].filter((g) => g.items.length >= 4);
      body = { ok: true, generatedAt: new Date().toISOString(), groups: groups };
    } catch (e) {
      body = { ok: false, error: String((e && e.message) || e), groups: [] };
    }
    const json = JSON.stringify(body);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
    return;
  }

  /* 1.7.165 缺口报告：客户真搜不到的词排行（开发端看，用来定向补源） */
  if (u.pathname === '/api/diag/gaps' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body;
    try { body = searchMiss.gaps(u.searchParams.get('days'), u.searchParams.get('n')); }
    catch (e) { body = { ok: false, error: String((e && e.message) || e), gaps: [] }; }
    send(res, 200, body);
    return;
  }
  /* 1.7.165 诊断一键打包：版本 / 健康 / 设备 / 各日志尾部，一个 JSON 直接发给开发端 */
  if (u.pathname === '/api/diag/bundle' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const dataDir = path.join(__dirname, 'data');
    const pick = (fp, n) => {
      try {
        const txt = fs.readFileSync(fp, 'utf8');
        const lines = txt.split('\n');
        return lines.slice(Math.max(0, lines.length - n)).join('\n');
      } catch (e) { return ''; }
    };
    const bundle = {
      schema: 1,
      generatedAt: new Date().toISOString(),
      version: (function () { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version; } catch (e) { return ''; } })(),
      pid: process.pid,
      port: PORT,
      devMode: DEV_MODE,
      library: (function () { try { const s = vodLibrary.snapshot(); return { total: s.total, generatedAt: s.generatedAt }; } catch (e) { return null; } })(),
      gaps: (function () { try { return searchMiss.gaps(7, 20); } catch (e) { return null; } })(),
      logs: {
        'collect-progress.log': pick(path.join(dataDir, 'collect-progress.log'), 200),
        'collect-1219f.err': pick(path.join(dataDir, 'collect-1219f.log.err'), 120),
        'server.out': pick(path.join(dataDir, 'server.out.log'), 300)
      }
    };
    const json = JSON.stringify(bundle, null, 2);
    cors(res);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="honghub-diag-' + Date.now() + '.json"',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(json)
    });
    res.end(json);
    return;
  }

  /* 1.7.153 热补丁：设备带指纹查询匹配的 Web 层小补丁；文件走 /hotpatch/<id>/<file>；发布/列表/停用仅开发端 */
  if (u.pathname === '/api/hotpatch/check' && req.method === 'GET') {
    const fp = {
      platform: u.searchParams.get('platform') || '',
      arch: u.searchParams.get('arch') || '',
      version: u.searchParams.get('version') || '',
      appCode: u.searchParams.get('appCode') || '',
      tier: u.searchParams.get('tier') || '',
      /* 1.7.163：灰度分桶按设备 ID 走；老客户端不带就是空串，bucket=0（等价全量命中），不会把存量机器挡在外面 */
      deviceId: u.searchParams.get('deviceId') || ''
    };
    const reply = function (data) {
      cors(res);
      const b = JSON.stringify(data);
      /* 1.7.165：把「这次为什么拿到/没拿到补丁」写进响应头，现场 curl -I 就能看清，
         不用再翻中枢日志。格式：offer=<补丁id>@<灰度百分比>% / held=rollout(<pct>%,bucket=<n>) / none */
      let offer = 'none';
      try {
        if (data && data.patch) {
          offer = 'offer=' + String(data.patch.id || '?') + '@' + Number(data.patch.rollout == null ? 100 : data.patch.rollout) + '%';
        } else if (data && data.held === 'rollout') {
          offer = 'held=rollout(' + Number(data.rollout == null ? 0 : data.rollout) + '%,bucket=' + Number(data.bucket == null ? 0 : data.bucket) + ')';
        } else if (data && data.held) {
          offer = 'held=' + String(data.held);
        }
      } catch (e) { offer = 'none'; }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(b),
        'X-KH-Patch-Offer': offer
      });
      res.end(b);
    };
    let data;
    try { data = hotpatch.check(fp); } catch (e) { data = { ok: false, error: String((e && e.message) || e), patch: null }; }
    /* 1.7.171 下发命中统计：哪台设备拿到了哪个补丁，看板显示「已下发 N 台 / M 次」 */
    try { if (data && data.patch && data.patch.id) hotpatch.recordHit(data.patch.id, fp); } catch (e) {}
    /* 1.7.161：独立客户包自带的中枢没有补丁库（server/data/hotpatch 不随客户包分发），
       以前客户模式下这里恒返回 patch:null —— 热补丁根本到不了客户机。现在本地无匹配时，
       带同样的指纹向发行源（public-endpoint.json 的 baseUrl）问一次；补丁仍由客户端内置公钥验签，
       文件地址由客户端按同源补全为「本机中枢 /hotpatch/...」——本机中枢同样没有补丁文件，所以
       这里把补丁文件 url 改写成发行源绝对地址，客户端 fetch 时直接用。 */
    if (!data || !data.patch) {
      let c = null;
      try { c = require('./distribute').config(); } catch (e) { c = null; }
      const srcs = (c && c.mirrors && c.mirrors.length) ? c.mirrors : [{ baseUrl: c && c.baseUrl, shareQuery: (c && c.shareQuery) || '' }];
      let done = false;
      const finish = function (d) { if (done) return; done = true; reply(d || data); };
      /* 仅客户模式且非公网入口（避免中枢自己走 Funnel 回来时死循环） */
      if (!DEV_MODE && !_funnel) {
        (function next(i) {
          if (done) return;
          if (i >= srcs.length) { finish(null); return; }
          const src = srcs[i];
          const base = String((src && src.baseUrl) || '').replace(/\/+$/, '');
          if (!/^https?:\/\//i.test(base)) { next(i + 1); return; }
          const q = String(src.shareQuery || '').replace(/^\?/, '');
          httpGet(base + '/api/hotpatch/check?platform=' + encodeURIComponent(fp.platform) + '&arch=' + encodeURIComponent(fp.arch) +
            '&version=' + encodeURIComponent(fp.version) + '&appCode=' + encodeURIComponent(fp.appCode) + '&tier=' + encodeURIComponent(fp.tier) +
            '&deviceId=' + encodeURIComponent(fp.deviceId || '') +
            (q ? '&' + q : ''),
            function (mb) {
              if (done) return;
              if (!mb) { next(i + 1); return; }
              let d = null; try { d = JSON.parse(mb.toString('utf8')); } catch (e) { d = null; }
              if (d && d.patch && Array.isArray(d.patch.files)) {
                d.patch.files.forEach(function (f) {
                  if (f && typeof f.url === 'string' && f.url.charAt(0) === '/') f.url = base + f.url;
                });
                finish(d); return;
              }
              next(i + 1);
            });
        })(0);
        return;
      }
      reply(data);
      return;
    }
    reply(data);
    return;
  }
  if (u.pathname.indexOf('/hotpatch/') === 0 && req.method === 'GET') {
    const parts = u.pathname.slice('/hotpatch/'.length).split('/');
    const f = hotpatch.readFile(parts[0], parts.slice(1).join('/'));
    if (!f) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const ct = f.ext === '.css' ? 'text/css; charset=utf-8' : (f.ext === '.json' ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8');
    cors(res);
    res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'no-store', 'Content-Length': f.buf.length });
    res.end(f.buf);
    return;
  }
  if (u.pathname === '/api/hotpatch/list' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, hotpatch.list());
    return;
  }
  if (u.pathname === '/api/hotpatch/publish' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败：' + e.message }); return; }
      let r;
      try { r = hotpatch.publish(p); } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); return; }
      if (r && r.ok) { try { hotpatchAi.markPublished(r.patch && r.patch.id); } catch (e) {} }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/hotpatch/deactivate' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { p = {}; }
      let r;
      try { r = hotpatch.deactivate(p.id || ''); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 1.7.171 清除已停用补丁记录（连带 files/<id>/；生效中的必须先停用，防误删） */
  if (u.pathname === '/api/hotpatch/remove' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { p = {}; }
      let r;
      try { r = hotpatch.remove(p.id || ''); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 1.7.163 灰度调档：{id, pct:0-100}。0 = 立即止血（新设备不再命中），100 = 全量放开 */
  if (u.pathname === '/api/hotpatch/rollout' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { p = {}; }
      let r;
      try { r = hotpatch.setRollout(p.id || '', p.pct); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 1.7.163 一键回滚：停当前这条 + 恢复同条件的上一版（prevId） */
  if (u.pathname === '/api/hotpatch/rollback' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { p = {}; }
      let r;
      try { r = hotpatch.rollback(p.id || ''); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }

  /* 1.7.165 撤回：{id, reason}。与 deactivate 的区别是留痕（revokedAt / revokeReason），
     客户端与面板都能看到「这条是被主动撤回的，不是自然过期」，便于事后追查。 */
  if (u.pathname === '/api/hotpatch/revoke' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { p = {}; }
      let r;
      try { r = hotpatch.revoke(p.id || '', String(p.reason || '').slice(0, 80)); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }

  /* 1.7.171 热补丁自动写补丁：自然语言描述 → AI/模板生成补丁 JS 草案；
     只返回代码，不落盘、不发布，仍由人工「预览影响 → 确认发布」。 */
  if (u.pathname === '/api/hotpatch/ai-draft' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败：' + e.message }); return; }
      Promise.resolve().then(function () { return hotpatchAi.aiDraft(p); }).then(function (r) {
        send(res, r && r.ok ? 200 : 400, r || { ok: false, error: 'no result' });
      }).catch(function (e) {
        send(res, 500, { ok: false, error: String((e && e.message) || e) });
      });
    });
    return;
  }

  /* 1.7.172 流式自动写补丁（SSE）：边生成边推到页面，可随时中断；客户端断开 → 服务端取消 AI 请求 */
  if (u.pathname === '/api/hotpatch/ai-draft/stream' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let p = {};
      try { p = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败：' + e.message }); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      let closed = false;
      let ac = null;
      try { ac = new AbortController(); } catch (e) { ac = { aborted: false, abort() { this.aborted = true; }, addEventListener() {} }; }
      const ping = setInterval(function () { try { if (!closed) res.write(': ping\n\n'); } catch (e) {} }, 8000);
      try { ping.unref(); } catch (e) {}
      function push(obj) { try { if (!closed) res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) {} }
      function endWith(o) { try { clearInterval(ping); } catch (e) {} push(Object.assign({ type: 'done' }, o || {})); closed = true; try { res.end(); } catch (e) {} }
      /* 必须监听 res 的 close（客户端断开），不能监听 req：req 的 close 在请求体读完就会触发，会立刻误取消生成 */
      res.on('close', function () { if (!closed) { closed = true; try { clearInterval(ping); } catch (e) {} try { ac.abort(); } catch (e) {} } });
      push({ type: 'start' });
      Promise.resolve().then(function () {
        return hotpatchAi.aiDraft(p, {
          signal: ac.signal,
          onDelta: function (d, full) { push({ type: 'delta', text: d, len: (full || '').length }); }
        });
      }).then(function (r) {
        /* 流式文本只在生成过程中给人看，最终结果仍以校验后的 code 为准 */
        endWith({ result: r || { ok: false, error: 'no result' } });
      }).catch(function (e) {
        endWith({ result: { ok: false, error: String((e && e.message) || e) } });
      });
    });
    return;
  }
  /* 1.7.172 自动写补丁统计：生成次数 / AI 占比 / 成功失败 / 是否发布过 */
  if (u.pathname === '/api/hotpatch/ai-stats' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let st = {};
    try { st = hotpatchAi.draftStats(15); } catch (e) { st = { error: String((e && e.message) || e) }; }
    send(res, 200, Object.assign({ ok: true }, st));
    return;
  }
  /* 1.7.172 热补丁命中明细：点「已下发 N 台」看具体设备清单 */
  if (u.pathname === '/api/hotpatch/hits' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const id = String(u.searchParams.get('id') || '').trim();
    if (!id) { send(res, 400, { ok: false, error: '缺 id' }); return; }
    let r;
    try { r = hotpatch.hitDetail(id); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    send(res, 200, r);
    return;
  }

  /* ---------- 1.7.172 AI 直接改项目源码（仅开发端） ---------- */
  if (u.pathname === '/api/ai-code/search' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      let r; try { r = aiCoder.search(b.q || b.query || '', Number(b.limit) || 20); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/ai-code/list' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let r; try { r = aiCoder.listProposals(); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    send(res, 200, r);
    return;
  }
  if (u.pathname === '/api/ai-code/draft' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      Promise.resolve().then(function () { return aiCoder.draftEdit(b); }).then(function (r) {
        send(res, r && r.ok ? 200 : 400, r || { ok: false, error: 'no result' });
      }).catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    });
    return;
  }
  if (u.pathname === '/api/ai-code/approve' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      if (!b.id) { send(res, 400, { ok: false, error: '缺建议 id' }); return; }
      Promise.resolve().then(function () { return aiCoder.approve(b.id); }).then(function (r) {
        send(res, r && r.ok ? 200 : 400, r || { ok: false, error: 'no result' });
      }).catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    });
    return;
  }
  if (u.pathname === '/api/ai-code/reject' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      let r; try { r = aiCoder.reject(b.id); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/ai-code/revert' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {}; try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = {}; }
      let r; try { r = aiCoder.revert(b.id); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  /* 单条修改建议详情（含 diff 行与改写后全文，给页面展开看） */
  if (u.pathname === '/api/ai-code/get' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const p = aiCoder.loadProposal(u.searchParams.get('id') || '');
    if (!p) { send(res, 404, { ok: false, error: '找不到这条建议' }); return; }
    send(res, 200, {
      ok: true, id: p.id, path: p.path, problem: p.problem, status: p.status, createdAt: p.createdAt,
      diff: p.diff, checks: p.checks, checkOk: p.checkOk, checkError: p.checkError, appliedAt: p.appliedAt || '',
      commit: p.commit || '', newContent: p.newContent
    });
    return;
  }

  /* 热补丁预览：只算文件哈希与受影响设备数，不落盘、不下发。
     发布前先看清「这一版会打到哪些机器」，避免把 windows 补丁发到全平台。 */
  if (u.pathname === '/api/hotpatch/preview' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, function (raw) {
      let b = {};
      try { b = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      const filesIn = Array.isArray(b.files) ? b.files : [];
      if (!filesIn.length) { send(res, 400, { ok: false, error: '至少要有一个补丁文件' }); return; }
      const cHash = require('crypto');
      const files = filesIn.map(function (f) {
        const buf = f.base64 ? Buffer.from(String(f.base64), 'base64') : Buffer.from(String(f.content == null ? '' : f.content), 'utf8');
        return { path: String(f.path || ''), sha256: cHash.createHash('sha256').update(buf).digest('hex'), size: buf.length };
      });
      /* 条件归一必须与 publish 完全一致，否则「预览说 3 台、发布打到 30 台」 */
      function nl(v) {
        if (v == null || v === '') return null;
        const a = Array.isArray(v) ? v : String(v).split(/[,|]/);
        const o = a.map(function (x) { return String(x || '').trim().toLowerCase(); }).filter(Boolean);
        return o.length ? o : null;
      }
      const t = (b.targets && typeof b.targets === 'object') ? b.targets : {};
      const clean = {};
      const pl = nl(t.platform); if (pl && !(pl.length === 1 && pl[0] === 'all')) clean.platform = pl;
      const ar = nl(t.arch); if (ar && !(ar.length === 1 && ar[0] === 'all')) clean.arch = ar;
      const tr = nl(t.tier); if (tr) clean.tier = tr;
      if (t.minVersion) clean.minVersion = String(t.minVersion).slice(0, 24);
      if (t.maxVersion) clean.maxVersion = String(t.maxVersion).slice(0, 24);
      if (t.minAppCode) clean.minAppCode = Number(t.minAppCode) || 0;
      if (t.maxAppCode) clean.maxAppCode = Number(t.maxAppCode) || 0;

      const devs = [];
      const seenDev = {};
      try {
        const l = deviceOptimizer.latest() || {};
        const all = l.profiles || {};
        Object.keys(all).forEach(function (k) {
          const d = all[k] || {};
          if (d.baseline) return;
          /* 同一台机器会按系统版本存多条画像（windows-26 / windows-10.0），
             不按 deviceId 去重会把 1 台算成 2 台，'受影响设备数'就失真了 */
          const did = d.deviceId || k;
          if (seenDev[did]) return;
          seenDev[did] = 1;
          let ver = '';
          const m = String(d.osName || '').match(/鸿汇影(?:桌面版)?\/(\d+\.\d+\.\d+)/);
          if (m) ver = m[1];
          devs.push({
            id: did,
            platform: String(d.family || '').toLowerCase(),
            arch: String(d.arch || '').toLowerCase(),
            tier: String(d.memTier || '').toLowerCase(),
            version: ver
          });
        });
      } catch (e) { /* 设备表读不到就只给 0 台，不阻断预览 */ }
      const affected = devs.filter(function (d) {
        return hotpatch.matchTarget(clean, { platform: d.platform, arch: d.arch, tier: d.tier, version: d.version });
      });
      send(res, 200, { ok: true, targets: clean, files: files, affected: affected, affectedCount: affected.length, totalDevices: devs.length });
    });
    return;
  }

  /* 1.7.153 新集上线提醒：设备把追剧订阅的片名带上，返回这些片最近一次更新事件 */
  if (u.pathname === '/api/vod/updates' && req.method === 'GET') {
    const rawTitles = String(u.searchParams.get('titles') || '');
    const titles = rawTitles ? rawTitles.split(/[\n,|]+/).map((s) => s.trim()).filter(Boolean) : null;
    let data;
    try { data = vodLibrary.updatesFor(titles); } catch (e) { data = { ok: false, error: String((e && e.message) || e), updates: {} }; }
    const body = JSON.stringify(data);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }

  if (u.pathname === '/api/vod' && req.method === 'GET') {
    const s = vodLibrary.snapshot();
    let sitesHealth = null;
    try { sitesHealth = siteScore.snapshot(); } catch (e) { sitesHealth = null; }
    const formatCounts = {};
    try { (s.resources || []).forEach((r) => { const f = r.format || 'm3u8'; formatCounts[f] = (formatCounts[f] || 0) + 1; }); } catch (e) {}
    send(res, 200, { ok: true, v: s.v, count: s.count, total: s.total, max: s.max, categories: s.categories, formats: formatCounts, formatLabels: vodLibrary.FORMAT_LABELS, generatedAt: s.generatedAt, file: vodLibrary.FILE, lastFetch: lastVodFetch, sitesHealth: sitesHealth });
    return;
  }

  if (u.pathname === '/api/vod/import' && req.method === 'POST') {
    readBody(req, function (raw) {
      let data;
      try { data = JSON.parse(raw || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败：' + e.message }); return; }
      const items = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
      if (!items) { send(res, 400, { ok: false, error: '请求体要 {items:[…]} 或直接数组' }); return; }
      let r;
      try { r = vodLibrary.addMany(items); } catch (e) { send(res, 400, { ok: false, error: String((e && e.message) || e) }); return; }
      const s = vodLibrary.snapshot();
      send(res, 200, Object.assign({}, r, { v: s.v, count: s.count }));
    });
    return;
  }

  /* 1.7.153 自动补新集：POST 触发一轮（开发端；定时每 6 小时也自动跑一次） */
  if (u.pathname === '/api/vod/autofollow/run' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    autoFollow.refreshFollowed({}).then(function (r) { send(res, 200, r); })
      .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    return;
  }

  /* 1.7.173 采集体验：实时状态 / 取消 / 异步启动（立即返回，前端轮询进度） */
  if (u.pathname === '/api/vod/collect/status' && req.method === 'GET') {
    let r = { ok: true };
    try { r = Object.assign({ ok: true }, require('./vod-collect').status()); }
    catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    send(res, 200, r);
    return;
  }
  if (u.pathname === '/api/vod/collect/cancel' && req.method === 'POST') {
    let r = { ok: false };
    try { r = require('./vod-collect').cancel(); }
    catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    send(res, r.ok ? 200 : 400, r);
    return;
  }
  if (u.pathname === '/api/vod/resolve' && req.method === 'GET') {
    /* 1.7.197 网页源实时解析：页面站（金牌/茶杯狐）只给播放页地址，直链要现取。
       白名单域名 + 逐路探活 + 10 分钟缓存，返回 { ok, urls:[...] }。 */
    const page = String(u.searchParams.get('u') || '');
    const deep = u.searchParams.get('deep') === '1';
    const force = u.searchParams.get('f') === '1';
    let wr;
    try { wr = require('./vod-webresolve'); } catch (e) { send(res, 500, { ok: false, error: '解析模块未安装' }); return; }
    wr.resolve(page, { deep: deep, force: force }).then(function (r) {
      send(res, r.ok ? 200 : 404, r);
    }).catch(function (e) {
      send(res, 500, { ok: false, error: String((e && e.message) || e) });
    });
    return;
  }
  if (u.pathname === '/api/vod/refill/status' && req.method === 'GET') {
    /* 1.7.198 下架补源看板：还剩多少条「有片名没线路」的片待反查 */
    try { send(res, 200, require('./vod-collect').refillStatus()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/refill' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      const limit = Number(o.limit) > 0 ? Number(o.limit) : 40;
      const q = require('./task-queue').push('下架补源·' + limit + '条', function () { return require('./vod-collect').refillDisabled(limit); }, { pri: 6, reason: 'refill disabled' });
      send(res, 202, { ok: true, queued: true, limit: limit, task: q.id || null, position: q.position || 1 });
    });
    return;
  }
  if (u.pathname === '/api/vod/htmlsite/status' && req.method === 'GET') {
    /* 1.7.195 页面源自动抓取看板：增量/全量排期、断点位置、暂停原因 */
    try { send(res, 200, require('./vod-htmlsite').status()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/htmlsite/run' && req.method === 'POST') {
    /* 手动触发一轮；kind=full 从断点续翻、kind=inc 只翻最新页 */
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      const mod = require('./vod-htmlsite');
      if (mod.status().running) { send(res, 409, { ok: false, error: '页面源正在抓取' }); return; }
      const kind = o.kind === 'full' ? 'full' : 'inc';
      const site = o.site ? String(o.site).toLowerCase() : '';
      const q = require('./task-queue').push('页面源抓取' + (site ? '·' + site : ''), function () { return mod.runRound(kind, site); }, { pri: 8, reason: 'html site auto' });
      send(res, 202, { ok: true, queued: true, kind: kind, site: site || 'all', task: q.id || null, position: q.position || 1 });
    });
    return;
  }
  if (u.pathname === '/api/vod/htmlsite/watch' && req.method === 'POST') {
    /* 1.7.198 追更：手动触发一轮「未完结剧补集」（定期由 hsTick 自动跑，每 12 小时 20 部） */
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      const mod = require('./vod-htmlsite');
      const site = o.site ? String(o.site).toLowerCase() : 'xfxfxs';
      const limit = Number(o.limit) > 0 ? Number(o.limit) : 20;
      /* mode=eps 补分集（全量入库的壳条目）、mode=up 追更（老剧更新），默认追更 */
      const mode = o.mode === 'eps' ? 'eps' : 'up';
      const q = require('./task-queue').push((mode === 'eps' ? '补分集·' : '追更补集·') + site, function () { return mod.runWatch(site, limit, mode); }, { pri: 7, reason: 'html site watch' });
      send(res, 202, { ok: true, queued: true, site: site, mode: mode, limit: limit, task: q.id || null, position: q.position || 1 });
    });
    return;
  }
  if (u.pathname === '/api/vod/htmlsite' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      const mod = require('./vod-htmlsite');
      try {
        if (o.resume) { send(res, 200, mod.resume(o.site || 'sizhengxt')); return; }
        const patch = {};
        if (o.enabled != null) patch.enabled = !(o.enabled === false || o.enabled === 'false' || o.enabled === 0 || o.enabled === '0');
        if (o.incHours != null) { const h = Number(o.incHours); if (h > 0) patch.incEveryMs = h * 3600 * 1000; }
        if (o.fullHours != null) { const h = Number(o.fullHours); if (h > 0) patch.fullEveryMs = h * 3600 * 1000; }
        send(res, 200, mod.update(patch));
      } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/vod/collect/html' && req.method === 'POST') {
    /* 1.7.195 页面型源：只登记片库+分集元数据（noSrc），播放走跨站换源。
       适用于没有苹果CMS 接口、取流地址带短时效签名的站（如 sizhengxt）。 */
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      let hs;
      try { hs = require('./vod-htmlsite'); } catch (e) { send(res, 500, { ok: false, error: '页面源适配器未安装：' + e.message }); return; }
      const args = {
        site: o.site || 'sizhengxt',
        cats: Array.isArray(o.cats) && o.cats.length ? o.cats : null,
        pages: o.pages != null ? (Number(o.pages) || 1) : 1
      };
      const q = require('./task-queue').push('页面源采集', function () {
        return hs.collect(args);
      }, { pri: 8, reason: 'html site collect' });
      send(res, 202, { ok: true, queued: true, task: q.id || null, position: q.position || 1 });
    });
    return;
  }
  if (u.pathname === '/api/vod/collect/run' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      if (!/^\/api\/vod\/collect\/run/.test(u.pathname)) return;
      let collector;
      try { collector = require('./vod-collect'); } catch (e) { send(res, 500, { ok: false, error: '采集器未安装：' + e.message }); return; }
      const args = {
        limit: o.limit != null ? Number(o.limit) || 0 : 0,
        pages: o.pages != null ? Number(o.pages) || 0 : 0,
        perSource: o.perSource != null ? Number(o.perSource) || 0 : 0,
        perCategory: o.perCategory != null ? Number(o.perCategory) || 0 : 0,
        nativeCats: o.nativeCats !== false,
        probe: o.probe !== false,
        dry: !!o.dry,
        mode: o.mode || ''
      };
      /* 1.7.190：不再回 409「已有采集任务在运行」——排进任务队列，手动任务优先级最高（10）。
         采集器忙时抛错，由队列 5 分钟后自动重试，用户在面板能看到排队位次。 */
      const busy = !!(collector.status && collector.status().running);
      const q = require('./task-queue').push('手动采集', async function () {
        if (collector.status && collector.status().running) throw new Error('采集器正在跑（排队等待中）');
        return collector.run(args);
      }, { pri: 10, reason: 'manual collect' });
      send(res, busy ? 202 : 202, { ok: true, started: !busy, queued: busy, task: q.id || null, position: q.position || 1 });
    });
    return;
  }  if (u.pathname === '/api/vod/collect' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      let collector;
      try { collector = require('./vod-collect'); } catch (e) { send(res, 500, { ok: false, error: '采集器未安装：' + e.message }); return; }
      /* 1.7.164：没带参数就按「不设上限」跑（与自动扩容、一键扩容同一语义）；带了参数才按参数限 */
      collector.run({
        limit: o.limit != null ? Number(o.limit) || 0 : 0,
        pages: o.pages != null ? Number(o.pages) || 0 : 0,
        perSource: o.perSource != null ? Number(o.perSource) || 0 : 0,
        perCategory: o.perCategory != null ? Number(o.perCategory) || 0 : 0,
        nativeCats: o.nativeCats !== false,
        probe: o.probe !== false,
        dry: !!o.dry
      }).then(function (r) { send(res, 200, Object.assign({ ok: r.ok !== false }, r)); })
        .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    });
    return;
  }

  if (u.pathname === '/api/vod/refresh' && req.method === 'GET') {
    try { send(res, 200, Object.assign({ ok: true }, require('./vod-refresh').status())); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/refresh/run' && req.method === 'POST') {
    const mod = require('./vod-refresh');
    /* 1.7.190：追更也在队列里跑，和手动采集互斥排队，不再互相 409 打回 */
    const busy = mod.status().running;
    const q = require('./task-queue').push('追更一轮', async function () {
      if (mod.status().running) throw new Error('上一轮追更还没结束（排队等待中）');
      return mod.runOnce('手动触发');
    }, { pri: 8, reason: 'manual refresh' });
    send(res, 202, { ok: true, started: !busy, queued: busy, task: q.id || null, position: q.position || 1 });
    return;
  }

  if (u.pathname === '/api/vod/auto-collect' && req.method === 'GET') {
    try { send(res, 200, Object.assign({ ok: true }, require('./vod-auto-collect').status())); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }

  /* 1.7.164：片库体检 —— 逐条真实探活，出死链清单。外发前必须在客户机等效网络下跑一遍。 */
  if (u.pathname === '/api/vod/health' && req.method === 'GET') {
    try { send(res, 200, Object.assign({ ok: true }, require('./vod-health').status())); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/health/run' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      const mod = require('./vod-health');
      if (mod.status().running) { send(res, 409, { ok: false, error: '体检正在跑' }); return; }
      send(res, 202, { ok: true, started: true });
      Promise.resolve(mod.run({ limit: o.limit, concurrency: o.concurrency, timeout: o.timeout, remove: !!o.remove }))
        .catch(function () {});
    });
    return;
  }

  /* 1.7.196：体检报告正文（写盘的那份人读版）。以前只能去 data 目录翻文件，
     运维面板「看到死链率」却看不到「哪几条死了」，等于半盲。 */
  if (u.pathname === '/api/vod/health/report' && req.method === 'GET') {
    try {
      const fp = require('./vod-health').REPORT;
      let txt = '';
      try { txt = fs.readFileSync(fp, 'utf8'); } catch (e) { txt = ''; }
      send(res, 200, { ok: true, exists: !!txt, len: txt.length, text: txt.slice(0, 24000) });
    } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }

  /* 1.7.190：片库观测一屏 + 变更账本 + 站点熔断 + 片源适配层 + 任务队列 */
  if (u.pathname === '/api/vod/ops' && req.method === 'GET') {
    try { send(res, 200, require('./vod-ops').snapshot()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/consistency' && req.method === 'GET') {
    try { send(res, 200, Object.assign({ ok: true }, require('./vod-ops').consistency())); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/seed-sync' && req.method === 'POST') {
    try { const r = require('./vod-ops').syncSeed(); send(res, r.ok ? 200 : 500, r); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/journal' && req.method === 'GET') {
    try {
      const j = require('./vod-journal');
      send(res, 200, { ok: true, recent: j.recent(50), snapshots: j.listSnapshots() });
    } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/journal/snapshot' && req.method === 'POST') {
    try { const r = require('./vod-journal').snapshot('manual'); send(res, r.ok ? 200 : 500, r); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/journal/rollback' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      let r; try { r = require('./vod-journal').rollback(o); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      send(res, r.ok ? 200 : 500, r);
    });
    return;
  }
  if (u.pathname === '/api/vod/circuits' && req.method === 'GET') {
    try { send(res, 200, { ok: true, circuits: require('./vod-circuit').list(), openMs: require('./vod-circuit').OPEN_MS }); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/circuits/reset' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      try { send(res, 200, require('./vod-circuit').close(o.site || '')); }
      catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/vod/adapters' && req.method === 'GET') {
    try { send(res, 200, { ok: true, adapters: require('./source-adapters').describe() }); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/adapters/harvest' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      Promise.resolve(require('./source-adapters').harvest(o.kind || 'cms', o))
        .then(function (r) { send(res, r.ok ? 200 : 400, r); })
        .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    });
    return;
  }
  if (u.pathname === '/api/tasks' && req.method === 'GET') {
    try { send(res, 200, require('./task-queue').status()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/tasks/cancel' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      try { send(res, 200, require('./task-queue').cancel(o.id || '')); }
      catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }

  /* 1.7.190c 片库无人值守维护：定时体检/种子同步/快照清理/下线站复检/告警 */
  if (u.pathname === '/api/vod/maintenance' && req.method === 'GET') {
    try { send(res, 200, require('./vod-maintenance').status()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/maintenance/run' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      Promise.resolve(require('./vod-maintenance').runNow(o.kind || u.searchParams.get('kind') || 'alert'))
        .then(function (r) { send(res, r && r.ok === false ? 400 : 200, Object.assign({ ok: !!(r && r.ok !== false) }, r)); })
        .catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    });
    return;
  }
  if (u.pathname === '/api/vod/fill-retry' && req.method === 'GET') {
    try { send(res, 200, Object.assign({ ok: true }, require('./vod-ops').retryStats())); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/fill-retry/clear' && req.method === 'POST') {
    try { const r = require('./vod-ops').clearFillRetry(); send(res, r.ok ? 200 : 500, r); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/sites/retry' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      try { send(res, 200, require('./vod-collect').siteScore.markDue(o.name || '')); }
      catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }

  if (u.pathname === '/api/vod/auto-collect/run' && req.method === 'POST') {
    const mod = require('./vod-auto-collect');
    if (mod.status().running) { send(res, 409, { ok: false, error: '自动扩容正在运行' }); return; }
    Promise.resolve(mod.runNow('手动触发')).catch(function () {});
    send(res, 200, { ok: true, started: true });
    return;
  }

  if (u.pathname === '/api/vod/auto-collect' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      const r = require('./vod-auto-collect').update(o);
      if (!r.ok) { send(res, 400, r); return; }
      send(res, 200, Object.assign({ ok: true }, require('./vod-auto-collect').status()));
    });
    return;
  }

  /* 数据目录维护：历史 .bak 备份清理与磁盘占用（仅开发端） */
  if (u.pathname === '/api/maintenance/disk' && req.method === 'GET') {
    try {
      const dd = path.join(__dirname, 'data');
      const files = fs.readdirSync(dd).filter(function (n) { return /\.bak-/.test(n); }).map(function (n) {
        const st = fs.statSync(path.join(dd, n));
        return { name: n, bytes: st.size, mtime: st.mtimeMs };
      }).sort(function (a, b) { return b.bytes - a.bytes; });
      send(res, 200, { ok: true, files: files, totalBytes: files.reduce(function (a, b) { return a + b.bytes; }, 0) });
    } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/maintenance/cleanup' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      try {
        const dd = path.join(__dirname, 'data');
        const names = fs.readdirSync(dd).filter(function (n) { return /\.bak-/.test(n); });
        const pick = (o && o.name && names.indexOf(o.name) >= 0) ? [o.name] : names;
        let freed = 0, removed = [];
        for (const n of pick) {
          const fp = path.join(dd, n);
          try { freed += fs.statSync(fp).size; fs.unlinkSync(fp); removed.push(n); } catch (e) {}
        }
        try { devops.audit('maintenance.cleanup', { target: 'server/data', detail: '清理 .bak ' + removed.length + ' 个，释放 ' + (freed / 1048576).toFixed(1) + ' MB' }); } catch (eA) {}
        send(res, 200, { ok: true, removed: removed, freedBytes: freed });
      } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }
  /* 采集代理：GET 读状态 / POST 保存 / POST test 走代理实测一个采集站 */
  if (u.pathname === '/api/net/proxy' && req.method === 'GET') {
    try { send(res, 200, Object.assign({ ok: true }, netProxy.getConfig())); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/net/proxy' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      try { send(res, 200, Object.assign({ ok: true }, netProxy.setConfig(o))); }
      catch (e) { send(res, 400, { ok: false, error: String((e && e.message) || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/net/proxy/test' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
      let cfg;
      try { cfg = netProxy.getConfig(); } catch (e) { send(res, 500, { ok: false, error: String(e.message || e) }); return; }
      if (!cfg.active) { send(res, 400, { ok: false, error: '代理尚未启用，请先勾选启用并保存' }); return; }
      let targets = [];
      if (o.url) targets = [String(o.url)];
      else {
        try {
          const doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'vod-sources.json'), 'utf8'));
          targets = (doc.sites || []).map(function (x) { return String(x && x.api || ''); }).filter(Boolean).slice(0, 3).map(function (x) {
            return x + (x.indexOf('?') >= 0 ? '&' : '?') + 'ac=list';
          });
        } catch (e) {}
      }
      if (!targets.length) targets = ['https://api.ffzyapi.com/api.php/provide/vod/?ac=list'];
      (async function () {
        let last = { ok: false, error: '没有可测试的采集站' };
        for (const t of targets) {
          const t0 = Date.now();
          try {
            const r = await netProxy.request(t, { headers: { Accept: 'application/json,*/*' }, timeout: 10000, signal: AbortSignal.timeout(10000) });
            if (!r.ok) { last = { ok: false, url: t, status: r.status, error: 'HTTP ' + r.status, ms: Date.now() - t0 }; continue; }
            const txt = await r.text();
            let j = null;
            try { j = JSON.parse(txt); } catch (e) {}
            if (!j || !(Array.isArray(j.class) || Array.isArray(j.list) || j.code === 1 || String(j.code) === '1')) {
              last = { ok: false, url: t, status: r.status, error: '返回不是合法 CMS JSON', ms: Date.now() - t0 }; continue;
            }
            const n = Array.isArray(j.list) ? j.list.length : 0;
            send(res, 200, { ok: true, url: t, status: r.status, ms: Date.now() - t0, sample: n ? String((j.list[0] && j.list[0].vod_name) || '').slice(0, 20) : '', count: n });
            return;
          } catch (e) {
            last = { ok: false, url: t, status: 0, error: String((e && e.message) || e), ms: Date.now() - t0 };
          }
        }
        send(res, 502, last);
      })().catch(function (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    });
    return;
  }

  /* 1.7.166 TVBox/影视仓多仓：客户机本机直连订阅，定时同步 CMS 采集站与直播表 */
  if (u.pathname === '/api/tvbox/status' && req.method === 'GET') {
    try { send(res, 200, require('./tvbox-sync').status()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/tvbox/sync' && req.method === 'POST') {
    const mod = require('./tvbox-sync');
    if (mod.status().running) { send(res, 409, { ok: false, error: '多仓同步正在运行' }); return; }
    send(res, 202, { ok: true, started: true });
    Promise.resolve(mod.syncAll({ manual: true })).catch(function () {});
    return;
  }
  if (u.pathname === '/api/tvbox/subs' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      const mod = require('./tvbox-sync');
      let r;
      if (o.action === 'remove') r = mod.removeSubscription(o.id);
      else if (o.action === 'toggle') r = mod.toggleSubscription(o.id, o.enabled);
      else r = mod.addSubscription(o);
      if (!r.ok) { send(res, 400, r); return; }
      send(res, 200, Object.assign({ ok: true }, mod.status()));
    });
    return;
  }

  /* 分集回捞（--only=eps）：库内「标称集数多于实际分集」的条目回站点详情补全。
     以前只有命令行入口，界面既看不到跑没跑，也没法补跑；这里补成常驻任务。 */
  if (u.pathname === '/api/vod/backfill/status' && req.method === 'GET') {
    send(res, 200, { ok: true, running: bfState.running, at: bfState.at, startedAt: bfState.startedAt, exit: bfState.exit, msg: bfState.msg });
    return;
  }
  if (u.pathname === '/api/vod/backfill/run' && req.method === 'POST') {
    if (bfState.running) { send(res, 409, { ok: false, error: '分集回捞正在运行' }); return; }
    const cpm = require('child_process');
    const pm = require('path');
    const script = pm.join(__dirname, 'vod-backfill.js');
    let child;
    try {
      child = cpm.spawn(process.execPath, [script, '--only=eps'], { cwd: pm.join(__dirname, '..'), windowsHide: true });
    } catch (e) {
      send(res, 500, { ok: false, error: String((e && e.message) || e) });
      return;
    }
    bfState = { running: true, at: new Date().toISOString(), startedAt: Date.now(), exit: null, msg: '已启动，正在回捞分集…' };
    let tail = '';
    const eat = function (buf) {
      const s = String(buf || '').trim();
      if (!s) return;
      tail = (tail + '\n' + s).slice(-600);
      bfState.msg = tail.split('\n').filter(Boolean).slice(-1)[0].slice(0, 200);
    };
    child.stdout.on('data', eat);
    child.stderr.on('data', eat);
    child.on('close', function (code) { bfState.running = false; bfState.exit = code; bfState.msg = '结束（exit ' + code + '）· ' + (tail.slice(-160) || '无输出'); });
    child.on('error', function (e) { bfState.running = false; bfState.exit = -1; bfState.msg = '启动失败：' + String((e && e.message) || e); });
    send(res, 202, { ok: true, started: true });
    return;
  }

  /* 采集站健康度：哪几个站被自动置 off、为什么、什么时候重试。数据本来就有，只是一直没暴露。 */
  if (u.pathname === '/api/vod/sites' && req.method === 'GET') {
    try {
      send(res, 200, Object.assign({ ok: true }, require('./vod-site-score').snapshot()));
    } catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/vod/sites/set' && req.method === 'POST') {
    readBody(req, function (raw) {
      let o = {};
      try { o = raw ? JSON.parse(raw) : {}; } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      const sc = require('./vod-site-score');
      const r = sc.setStatus(o.name, o.status === 'on' ? 'on' : 'off');
      if (!r.ok) { send(res, 400, r); return; }
      send(res, 200, Object.assign({ ok: true }, r, sc.snapshot()));
    });
    return;
  }

  if (u.pathname === '/api/vod/remove' && req.method === 'POST') {
    readBody(req, function (raw) {
      let data;
      try { data = JSON.parse(raw || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
      const ids = Array.isArray(data) ? data : (data && (data.ids || data.id || data.title));
      if (!ids) { send(res, 400, { ok: false, error: '要 {ids:[…]} 或 {id:…} 或 {title:…}' }); return; }
      const r = vodLibrary.removeIds(ids);
      const s = vodLibrary.snapshot();
      send(res, 200, Object.assign({}, r, { v: s.v, count: s.count }));
    });
    return;
  }

  /* 页面里的版本角标（右下角 PKG x.y.z）就是拉这个文件；以前包内没有它、也没有路由，
     客户端一直显示占位符 "PKG …"。这里按当前安装好的版本与功能指纹现算一份，离线也能显示。 */
  /* 局域网发现自报：设备与诊断页用它确认「中枢广播的地址对不对」。
     公网按白名单直接 404（不在 _pubOpen 里），不会暴露内网地址。 */
  if (u.pathname === '/api/discover' && req.method === 'GET') {
    let info = { ok: false, running: false };
    try { info = discover.info(); } catch (e) {}
    cors(res);
    send(res, 200, Object.assign({ hubPort: PORT }, info));
    return;
  }
  /* 开发通道清单：与客户清单同形态，只多 channel:"dev"。
     客户侧「通道硬闸」靠 channel 判断 stable 客户端不该吃 dev 的包。 */
  if (u.pathname === '/remote-manifest-dev.json' && req.method === 'GET') {
    let dm = null;
    try { dm = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'dist', 'remote-manifest-dev.json'), 'utf8')); } catch (e) { dm = null; }
    if (!dm) { send(res, 404, { ok: false, error: '没有开发清单' }); return; }
    dm.channel = 'dev';
    cors(res);
    send(res, 200, dm);
    return;
  }
  /* 1.7.161：私发通道清单 /honghub/private/remote-manifest.json。
     客户包（A 档）edition.json 写的是 channel:"private"，客户端只认这个路径；此前中枢没有该路由、
     Funnel 白名单也没放行，客户机自动更新拿到 404。规则：
       - dist/public/honghub/private/remote-manifest.json 有正式私发清单（hold !== true）→ 原样发（B/C 水印包通道）；
       - 否则与 /remote-manifest.json 同源生成、只把 channel 改为 private —— A 档客户包与公共包同版本同包，
         客户机拿到「已是最新」而不是 404；后续升版也能顺着这条通道拿到 A 档包。 */
  if ((u.pathname === '/remote-manifest.json' || u.pathname === '/honghub/private/remote-manifest.json') && req.method === 'GET') {
    if (u.pathname === '/honghub/private/remote-manifest.json') {
      let pmf = null;
      try { pmf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'dist', 'public', 'honghub', 'private', 'remote-manifest.json'), 'utf8')); } catch (e) { pmf = null; }
      if (pmf && pmf.hold !== true && pmf.versionName) {
        if (!pmf.channel) pmf.channel = 'private';
        const pjson = JSON.stringify(pmf);
        cors(res);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(pjson) });
        res.end(pjson);
        return;
      }
    }
    /* 更新清单按随包端点动态生成：自建隧道（distribution: direct-*）指向本机 /download/，
       第三方站点仍走 /honghub/v<版本>/。这样换分发方式只要改 public-endpoint.json，不用重出包。 */
    let mf0 = {};
    try { mf0 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'dist', 'remote-manifest.json'), 'utf8')) || {}; } catch (e) { mf0 = {}; }
    let ep0 = {};
    try { ep0 = JSON.parse(fs.readFileSync(path.join(__dirname, 'public-endpoint.json'), 'utf8')) || {}; } catch (e) { ep0 = {}; }
    const base0 = String(ep0.baseUrl || '').replace(/\/+$/, '');
    const direct0 = /^direct/.test(String(ep0.distribution || ''));
    const ver0 = String(mf0.versionName || '');
    const dl0 = base0 ? (direct0 ? base0 + '/download/' : base0 + '/honghub/v' + ver0 + '/') : '';
    const body = {
      schema: 1,
      /* 私发通道没有正式 B/C 清单时按公共包同源生成：channel 必须是客户端本机通道 private，否则被通道硬闸拦下 */
      channel: u.pathname === '/honghub/private/remote-manifest.json' ? 'private' : 'stable',
      versionName: mf0.versionName || null,
      versionCode: mf0.versionCode || null,
      publishedAt: mf0.publishedAt || null,
      distribution: base0 ? (ep0.distribution || 'remote') : 'bundled',
      offline: !base0,
      baseUrl: base0 || null,
      /* 1.7.171：客户端「下载」落点 = 免登录客户下载页 /get（旧包内值指向 WorkBuddy 登录页） */
      downloadPage: base0 ? base0 + '/get' : null,
      desktopUrl: dl0 ? dl0 + 'desktop-setup.exe' : null,
      portableUrl: dl0 ? (direct0 ? dl0 + encodeURIComponent('鸿汇影免安装 ' + ver0 + '.zip') : dl0 + 'honghub-desktop-' + ver0 + '-win.bin') : null,
      hapUrl: dl0 ? dl0 + 'HongHubMovie.hap' : null,
      desktopSha256: mf0.desktopSha256 || null,
      desktopSize: mf0.desktopSize || 0,
      portableSha256: mf0.portableSha256 || null,
      portableSize: mf0.portableSize || 0,
      hapSha256: mf0.hapSha256 || null,
      hapSize: mf0.hapSize || 0,
      features: featureStamp(),
      generatedAt: new Date().toISOString()
    };
    const json0 = JSON.stringify(body);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json0) });
    res.end(json0);
    return;
  }

  if (u.pathname === '/api/manifest' && req.method === 'GET') {
    ensurePublicRelease();
    let m = readManifest();
    /* 下发前预检：坏清单不生效，回退到最近一份通过校验的备份；结果写 manifest-precheck.log 便于追。 */
    const chk = validateManifest(m);
    let from = 'live';
    if (!chk.ok) {
      const bak = lastGoodManifestBackup();
      if (bak) { m = bak.m; from = path.basename(bak.file); }
      try {
        fs.appendFile(path.join(DATA_DIR, 'manifest-precheck.log'),
          JSON.stringify({ at: new Date().toISOString(), errs: chk.errs, servedFrom: from }) + '\n', function () {});
      } catch (e) {}
    }
    m.precheck = { ok: chk.ok, errs: chk.errs, servedFrom: from };
    m.buildId = buildId();
    try {
      if (m && m.release && m.release.latest && !m.release.latest.downloadUrl) m.release.latest.downloadUrl = process.env.DOWNLOAD_URL || '/download/desktop-setup.exe';
      const art = releaseArtifacts();
      if (m && m.release) m.release.artifacts = art;
      if (m && m.release && m.release.latest && art && art.artifacts) {
        if (art.artifacts.desktop) m.release.latest.desktopSha256 = art.artifacts.desktop.sha256;
        if (art.artifacts.hap) m.release.latest.hapSha256 = art.artifacts.hap.sha256;
      }
    } catch (e) {}
    // 已配置并实际发布公网清单时，客户端下载地址自动切到公网（版本必须一致，否则不切）
    try {
      if (m && m.release && m.release.latest) {
        const before = m.release.latest;
        const after = distribute.applyToLatest(before);
        /* 只拒绝「被降级」的结果：公网版本更高时 applyToLatest 会抬升 versionCode，那是要用的 */
        if (after && Number(after.versionCode) >= Number(before.versionCode)) m.release.latest = after;
      }
    } catch (e) {}
    /* 1.7.146：发行源（公网清单）版本更高时接管 latest —— 打断「包内清单自证最新」的死循环 */
    m = mergePublicRelease(m);
    /* 1.7.162 局域网优先：设备就在同一个局域网时，别让它去啃公网/隧道地址。
       以前 hapUrl 被改写成 tailscale 域名，局域网设备下载必然失败一次再回退（真机 401/超时）。
       这里按请求 Host 回写成本机地址，且只在 dist 里的包版本与清单一致时才改，避免把旧包当新版发。 */
    try {
      if (!_funnel && m && m.release && m.release.latest) {
        const L0 = m.release.latest;
        const stampPath = path.join(__dirname, '..', 'dist', '.hap-build.json');
        let stamp = null;
        try { stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')); } catch (e) { stamp = null; }
        if (stamp && Number(stamp.versionCode) === Number(L0.versionCode)) {
          const hostOnly = String(req.headers.host || '').replace(/:\d+$/, '') || _ra || '127.0.0.1';
          const base = 'http://' + hostOnly + ':' + PORT;
          L0.hapUrl = base + '/download/HongHubMovie.hap';
          if (stamp.sha256) L0.hapSha256 = String(stamp.sha256);
          L0.hapSize = Number(stamp.size || 0) || L0.hapSize || 0;
          L0.hapVia = 'lan';
        }
      }
    } catch (e) {}
    /* 双通道清单基建：stable 别名指向稳定 latest；beta 未配置内测包时为 null，不下发任何内测下载链接 */
    try {
      if (m && m.release) {
        m.release.stable = m.release.latest || null;
        m.release.beta = m.release.beta || null;
        m.release.channels = {
          stable: !!(m.release.latest && m.release.latest.versionCode),
          beta: !!(m.release.beta && m.release.beta.versionCode),
          betaNote: m.release.betaNote || ''
        };
      }
    } catch (e) {}
    // 统一资源目录版本：客户端带 ?since= 拉增量即可热更新，源修好不用发新版
    try {
      const c = catalog.catalog();
      if (c && c.version) { m.catalogVersion = c.version; m.catalogUrl = '/api/catalog'; m.catalogDiffUrl = '/api/catalog/diff?since='; }
    } catch (e) {}
    send(res, 200, m); return;
  }
  // 版本归档与回滚引导：只返回已校验的历史成品与下载地址，应用内不静默安装
  if (u.pathname === '/api/releases' && req.method === 'GET') {
    const idx = readReleaseIndex();
    send(res, 200, { ok: true, latest: idx.latest || null, versions: idx.versions || [],
      count: (idx.versions || []).length, generatedAt: idx.generatedAt || null });
    return;
  }
  if (u.pathname === '/api/update/rollback' && req.method === 'GET') {
    const want = String(u.searchParams.get('version') || '').trim();
    const idx = readReleaseIndex();
    const hit = (idx.versions || []).find(v => v.versionName === want);
    if (!hit) {
      send(res, 404, { ok: false, error: '未找到该版本的归档产物（可先 npm run archive）',
        available: (idx.versions || []).map(v => v.versionName) });
      return;
    }
    const d = hit.artifacts && hit.artifacts.desktop;
    const alive = !!archiveDesktopPath(hit);
    /* 1.7.176：客户机没带历史包原件，只要清单给出可用的公网客户版下载地址，也允许回滚。
       实际安装前仍由 launchSetup 的 SHA256 闸校验；开发端包在 releaseDownloadUrl 里已拒收。 */
    const remoteUrl = alive ? '' : releaseDownloadUrl(hit);
    const ok = alive || !!remoteUrl;
    send(res, 200, { ok: ok, version: hit.versionName, versionCode: hit.versionCode || null,
      downloadUrl: alive ? hit.downloadUrl : (remoteUrl || null), hapUrl: hit.hapUrl || null,
      sha256: (d && d.sha256) || null, size: (d && d.size) || 0,
      fileExists: alive, remote: !alive && !!remoteUrl, historical: !!hit.historical,
      error: ok ? undefined : '该版本归档文件缺失，且清单里没有可用的公网下载地址',
      note: '回滚只提供历史成品与校验值；安装需用户在安装向导确认，应用内不静默安装。' });
    return;
  }
  /* 能力探测（公开只读）：客户端据此决定「外部条件」功能卡片是否呈现。
     这里只回答布尔值，不暴露模型地址、密钥或额度。 */
  if (u.pathname === '/api/capabilities' && req.method === 'GET') {
    let aiTranslate = false;
    try { aiTranslate = !!aiAdvisor.isConfigured(); } catch (e) { aiTranslate = false; }
    send(res, 200, { ok: true, aiTranslate, dmr: false, cast: false,
      note: 'aiTranslate=已配置外部模型；cast 需桌面端 UDP 能力，网页与设备端恒为 false' });
    return;
  }
  if (u.pathname === '/api/health/diagnostics' && req.method === 'GET') {
    send(res, 200, Object.assign({}, healthMonitor.snapshot(), { recentAlerts: healthMonitor.recent(20) }));
    return;
  }
  /* 一键诊断（开发端）：一个接口回答「这台机器现在是什么状态」。
     版本 / 构建 / 端口 / 运行目录 / 进程 / 源与库/设备计数 / 令牌开关 / 子模块就绪度。
     只报事实与计数，不含口令、密钥与片单正文；客户版不暴露（见上方 404 白名单）。 */
  if (u.pathname === '/api/diagnose' && req.method === 'GET') {
    const out = { ok: true, at: new Date().toISOString(), app: 'HongHub-Desktop', schema: 1, devMode: DEV_MODE };
    try { out.buildId = buildId(); } catch (e) { out.buildId = null; }
    let man = null;
    try { man = readManifest(); } catch (e) { man = null; }
    try {
      const lat = (man && man.release && man.release.latest) || {};
      out.release = { versionName: lat.versionName || null, versionCode: lat.versionCode || null, publishedAt: lat.publishedAt || null };
    } catch (e) { out.release = null; }
    try {
      const src = (man && man.sources) || {};
      out.sources = { v: src.v || null, channels: (src.channels || []).length, sites: (src.sites || []).length };
    } catch (e) { out.sources = null; }
    try {
      const c = catalog.catalog();
      out.catalog = { version: c.version || null, items: (c.items || []).length, ok: (c.totals && c.totals.ok) || 0, total: (c.totals && c.totals.items) || 0 };
    } catch (e) { out.catalog = null; }
    try { const v = vodLibrary.snapshot(); out.vod = { v: v.v || null, count: v.count || 0, max: v.max || 0 }; } catch (e) { out.vod = null; }
    try {
      const st = stats();
      out.devices = { reports: reports.length, top: (st.top || []).slice(0, 5) };
    } catch (e) { out.devices = null; }
    try { out.features = featureStamp(); } catch (e) { out.features = null; }
    try { out.hubs = hubAddresses(); } catch (e) { out.hubs = []; }
    try {
      const h = healthMonitor.snapshot();
      out.host = { healthy: !!h.healthy, diskFreeMB: h.diskFreeMB, memUsedPct: (h.mem && h.mem.usedPct) || null, alerts: (h.alerts || []).length };
    } catch (e) { out.host = null; }
    out.process = { pid: process.pid, node: process.version, uptimeSec: Math.round(process.uptime()), cwd: process.cwd(), dataDir: DATA_DIR };
    out.env = { port: PORT, runningFrom: __dirname, accessTokenRequired: !!ACCESS_TOKEN, tokenRequired: !!REPORT_TOKEN, writable: !!writable, manifestFile: path.join(__dirname, 'manifest.json') };
    send(res, 200, out);
    return;
  }
  /* 清单轻量探测（客户端用）：只回版本与构建，v 没变就不用拉 40KB 全量清单。
     ?kind=manifest 回清单版本；?kind=release 回发布版本号。 */
  if (u.pathname === '/api/manifest/meta' && req.method === 'GET') {
    ensurePublicRelease();
    const meta = { ok: true, at: new Date().toISOString() };
    try { meta.buildId = buildId(); } catch (e) { meta.buildId = null; }
    let man = null;
    try { man = readManifest(); } catch (e) { man = null; }
    try {
      const src = (man && man.sources) || {};
      meta.sourcesV = src.v || null;
      meta.channels = (src.channels || []).length;
      meta.sites = (src.sites || []).length;
    } catch (e) { meta.sourcesV = null; }
    try {
      let lat = (man && man.release && man.release.latest) || {};
      /* 与 /api/manifest 同一口径：发行源更高就报发行源的版本，页面更新条据此提示 */
      const pr = readPublicReleaseCache();
      const code = Number(lat.versionCode) || 0;
      if (pr && Number(pr.versionCode) > code) {
        meta.release = { versionName: pr.versionName, versionCode: Number(pr.versionCode), source: 'public' };
        meta.releasePulledAt = pr.at || null;
      } else {
        meta.release = { versionName: lat.versionName || null, versionCode: lat.versionCode || null, source: 'package' };
      }
    } catch (e) { meta.release = null; }
    try { const c = catalog.catalog(); meta.catalogVersion = c.version || null; } catch (e) { meta.catalogVersion = null; }
    cors(res);
    send(res, 200, meta);
    return;
  }
  /* 一键快照（开发端）：配置 + 清单 + 目录 + 库，打成单个 gzip JSON；恢复时先校验再落盘，写前自动备份。
     与 data/snapshots（ai 改文件前的单文件备份）区分：这里是「整机可换机还原」的一份包。 */
  if (u.pathname === '/api/snapshot' && req.method === 'GET') {
    let list = [];
    try {
      const dir = path.join(DATA_DIR, 'snapshots');
      if (fs.existsSync(dir)) list = fs.readdirSync(dir).filter(function (f) { return /^machine-.*\.json\.gz$/.test(f); })
        .map(function (f) { const st = fs.statSync(path.join(dir, f)); return { file: f, size: st.size, at: st.mtime.toISOString() }; })
        .sort(function (a, b) { return a.at < b.at ? 1 : -1; }).slice(0, 20);
    } catch (e) {}
    send(res, 200, { ok: true, count: list.length, items: list, note: 'POST /api/snapshot/export 生成；POST /api/snapshot/restore 还原' });
    return;
  }
  if (u.pathname === '/api/snapshot/export' && req.method === 'POST') {
    const snap = { schema: 1, kind: 'honghub-machine-snapshot', at: new Date().toISOString(), buildId: (function () { try { return buildId(); } catch (e) { return null; } })(), files: {} };
    const picks = ['manifest.json', '../features/manifest.json', 'data/catalog.json', 'data/vod.jsonl',
      'data/allow-origins.json', 'data/promo-config.json', 'data/update-channel.json', 'data/feature-flags.json'];
    picks.forEach(function (rel) {
      try {
        const f = path.join(__dirname, rel);
        if (fs.existsSync(f)) snap.files[rel] = fs.readFileSync(f, 'utf8');
      } catch (e) {}
    });
    try { snap.files['settings-snapshot.json'] = JSON.stringify({ features: featureStamp(), release: (function () { try { return readManifest().release.latest; } catch (e) { return null; } })() }); } catch (e) {}
    let buf;
    try { buf = zlib.gzipSync(Buffer.from(JSON.stringify(snap), 'utf8'), { level: 9 }); }
    catch (e) { send(res, 500, { ok: false, error: '打包失败：' + (e && e.message) }); return; }
    try {
      const dir = path.join(DATA_DIR, 'snapshots');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const name = 'machine-' + new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '') + '.json.gz';
      fs.writeFileSync(path.join(dir, name), buf);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      send(res, 200, { ok: true, file: name, size: buf.length, sha256: sha, files: Object.keys(snap.files).length,
        path: path.join(DATA_DIR, 'snapshots', name), note: '换机时下载该文件，POST 到 /api/snapshot/restore 即可还原' });
    } catch (e) { send(res, 500, { ok: false, error: '落盘失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/snapshot/restore' && req.method === 'POST') {
    readBigBody(req, 64 * 1024 * 1024, function (raw) {
      if (raw === null) { send(res, 413, { ok: false, error: '快照文件过大（上限 64MB）' }); return; }
      let snap;
      try { snap = JSON.parse(raw || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'JSON 解析失败：' + e.message }); return; }
      if (!snap || snap.kind !== 'honghub-machine-snapshot' || !snap.files || typeof snap.files !== 'object') {
        send(res, 400, { ok: false, error: '不是鸿汇影整机快照（kind 不符）' }); return;
      }
      const allow = ['manifest.json', '../features/manifest.json', 'data/catalog.json', 'data/vod.jsonl',
        'data/allow-origins.json', 'data/promo-config.json', 'data/update-channel.json', 'data/feature-flags.json'];
      const restoreList = Object.keys(snap.files).filter(function (k) { return allow.indexOf(k) >= 0; });
      if (!restoreList.length) { send(res, 400, { ok: false, error: '快照里没有可还原的文件' }); return; }
      /* 先校验再落盘：manifest 必须能解析且含 sources.channels 数组，避免坏快照把中枢写死 */
      if (snap.files['manifest.json']) {
        try {
          const m = JSON.parse(snap.files['manifest.json']);
          if (!m || !m.sources || !Array.isArray(m.sources.channels)) throw new Error('sources.channels 缺失');
        } catch (e) { send(res, 400, { ok: false, error: 'manifest 校验失败，已中止还原：' + (e && e.message) }); return; }
      }
      const done = [], failed = [];
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
      restoreList.forEach(function (rel) {
        try {
          const f = path.join(__dirname, rel);
          if (fs.existsSync(f)) {
            const bdir = path.join(DATA_DIR, 'catalog-backups');
            if (!fs.existsSync(bdir)) fs.mkdirSync(bdir, { recursive: true });
            fs.copyFileSync(f, path.join(bdir, path.basename(rel) + '.before-restore-' + stamp));
          }
          fs.writeFileSync(f, snap.files[rel], 'utf8');
          done.push(rel);
        } catch (e) { failed.push({ file: rel, why: String((e && e.message) || e) }); }
      });
      send(res, done.length ? 200 : 500, { ok: !!done.length, done: done, failed: failed, at: new Date().toISOString(),
        note: '逐文件写回并已备份原文件到 data/catalog-backups/；manifest 变更需重启中枢生效' });
    });
    return;
  }
  /* 每日体检报告：GET 看历史（最近 30 份）；POST ?run=1 立即生成一份（开发端） */
  if (u.pathname === '/api/health/daily' && req.method === 'GET') {
    const q = new URLSearchParams(u.search || '');
    if (q.get('run') === '1') {
      if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
      try { send(res, 200, { ok: true, report: writeDailyReport() }); }
      catch (e) { send(res, 500, { ok: false, error: '生成失败：' + (e && e.message) }); }
      return;
    }
    const rows = readDailyReports();
    send(res, 200, { ok: true, total: rows.length, items: rows.slice(-7).reverse() });
    return;
  }

  /* ---------------- 开发者端运维：审计 / 趋势 / 灰度 / 发布闭环 / 真机冒烟 / 告警分级 ---------------- */
  // 一次取全运维面板所需数据（看板首屏只发一个请求）
  if (u.pathname === '/api/ops' && req.method === 'GET') {
    let snap = {};
    try { snap = healthMonitor.snapshot(); } catch (e) { snap = {}; }
    let recent = [];
    try { recent = healthMonitor.recent(30); } catch (e) { recent = []; }
    const st = stats();
    send(res, 200, Object.assign(devops.overview({
      days: Number(u.searchParams.get('days')) || 14,
      top: st.top,
      alerts: (snap.alerts || []).concat(recent)
    }), { resources: catalog.overview(), closure: st.closure }));
    return;
  }
  if (u.pathname === '/api/audit' && req.method === 'GET') {
    send(res, 200, { ok: true, entries: devops.listAudit(Number(u.searchParams.get('limit')) || 60) });
    return;
  }
  if (u.pathname === '/api/metrics/trend' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, devops.trend(Number(u.searchParams.get('days')) || 14, { top: stats().top })));
    return;
  }
  if (u.pathname === '/api/rollout' && req.method === 'GET') {
    const r = devops.readRollout();
    send(res, 200, { ok: true, rollout: r });
    return;
  }
  // 灰度分组配置：分组 / 权重 / 自动暂停阈值；同组设备按匿名 ID 稳定落组
  if (u.pathname === '/api/rollout' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = devops.writeRollout({
        enabled: p.enabled === undefined ? undefined : !!p.enabled,
        groups: p.groups, autoPause: p.autoPause,
        paused: p.paused === undefined ? undefined : !!p.paused,
        pauseReason: p.paused === false ? null : p.pauseReason
      });
      devops.audit('rollout.update', { result: r.ok ? 'ok' : 'fail', detail: r.ok ? ('分组 ' + r.rollout.groups.length + ' 个 / 总权重 ' + r.rollout.weightTotal + ' / ' + (r.rollout.paused ? '已暂停' : '放量中')) : r.error });
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/alerts' && req.method === 'GET') {
    let snap = {}; try { snap = healthMonitor.snapshot(); } catch (e) { snap = {}; }
    let recent = []; try { recent = healthMonitor.recent(50); } catch (e) { recent = []; }
    send(res, 200, Object.assign({ ok: true }, devops.gradeAlerts((snap.alerts || []).concat(recent), { windowMs: Number(u.searchParams.get('window')) * 60000 || undefined })));
    return;
  }
  // 真机冒烟结果：读 dist/hap-smoke.json / hap-watch.json，没跑过就明确 no-run
  if (u.pathname === '/api/hap/smoke' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, devops.smoke()));
    return;
  }
  if (u.pathname === '/api/publish' && req.method === 'GET') {
    send(res, 200, {
      ok: true, last: devops.lastPublish(), deployCmd: !!process.env.KH_DEPLOY_CMD,
      upload: devops.uploadReadiness('panel')
    });
    return;
  }
  // 发布闭环：上传（配置了 KH_DEPLOY_CMD 才真的传）→ 回读远端清单核对版本与 SHA256
  if (u.pathname === '/api/publish' && req.method === 'POST') {
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { p = {}; } }
      devops.runPublish({ dryRun: !!p.dryRun }, (out) => { send(res, out.ok ? 200 : 202, out); });
    });
    return;
  }
  // 回滚：把下发版本切到已校验的历史成品（不静默安装，设备仍需本机确认）
  if (u.pathname === '/api/update/rollback/apply' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      devops.applyRollback(p.version, readReleaseIndex, function (hit) {
        const m = readManifest();
        if (!m.release || !m.release.latest) return { ok: false, error: '清单缺少 release.latest' };
        const d = (hit.artifacts && hit.artifacts.desktop) || {};
        m.release.latest.versionName = hit.versionName;
        m.release.latest.versionCode = hit.versionCode || m.release.latest.versionCode;
        m.release.latest.downloadUrl = hit.downloadUrl || m.release.latest.downloadUrl;
        m.release.latest.desktopSha256 = d.sha256 || m.release.latest.desktopSha256;
        m.release.latest.hapUrl = hit.hapUrl || m.release.latest.hapUrl;
        m.release.latest.rolledBack = true;
        m.release.latest.rolledBackAt = new Date().toISOString();
        m.release.latest.publishedAt = new Date().toISOString();
        try { fs.writeFileSync(MANIFEST_FILE, JSON.stringify(m, null, 2) + '\n'); } catch (e) { return { ok: false, error: '写回清单失败：' + (e && e.message || e) }; }
        return { ok: true };
      }, (out) => { send(res, out.ok ? 200 : 400, out); });
    });
    return;
  }
  if (u.pathname === '/api/features' && req.method === 'GET') { send(res, 200, { ok: true, features: extras.features.apply(readFeatures()), version: featureStamp() }); return; }

  /* ---------------- 资源目录 / 播放回传 / 问题单：全自动闭环 ---------------- */
  // 统一目录（频道 + 平台），带版本号；客户端可按 ?since= 增量热更新，源修好无需发新版
  if (u.pathname === '/api/catalog' && req.method === 'GET') {
    send(res, 200, catalog.catalog()); return;
  }
  if (u.pathname === '/api/catalog/diff' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, catalog.diff(u.searchParams.get('since')))); return;
  }
  // 立即跑一轮探测 + 自动建单 + 自动修复（平时由定时器自动跑，这里只用于排障）
  // 1.7.158：手动触发顺手做首片实测（?frag=1 显式开关，默认也带上；定时轮次不带，省源站带宽）
  if (u.pathname === '/api/catalog/run' && req.method === 'POST') {
    catalog.runCycle({ frag: u.searchParams.get('frag') !== '0' }).then(function (s) { send(res, 200, { ok: true, cycle: s }); })
      .catch(function (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); });
    return;
  }
  if (u.pathname === '/api/catalog/weekly' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, catalog.weekly(!!u.searchParams.get('force')))); return;
  }
  // 客户端播放埋点：只记资源 id 与结果，不记内容、不记 IP
  if (u.pathname === '/api/play/report' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, catalog.ingestPlay(p));
    });
    return;
  }
  if (u.pathname === '/api/play/stats' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, catalog.playStats(Number(u.searchParams.get('days')) || 1))); return;
  }
  // 问题单：自动建单 / 自动换源修复 / 自动复检关单；这里允许人工覆盖，但默认全自动
  if (u.pathname === '/api/issues' && req.method === 'GET') {
    send(res, 200, catalog.issues()); return;
  }
  if (u.pathname === '/api/issues' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, catalog.issueAction(p.id, p.action));
    });
    return;
  }
  /* 第三方站点接入：自定义网址 / 批量导入 / 移除（只做入口与可达性，不抓流） */
  // 平台清单管理页：按省筛选、改分类、改名、删除，一屏看全（开发端才有）
  if (u.pathname === '/admin/sites' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'sites-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'sites-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  if (u.pathname === '/api/sites' && req.method === 'GET') {
    send(res, 200, catalog.listSites()); return;
  }

  /* 功能追踪：客户端每版带哪些功能、线上有没有、这一版增删了什么（仅开发端可看） */
  if (u.pathname === '/api/features/track' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, featureTrack.status()); }
    catch (e) { send(res, 500, { ok: false, error: '功能追踪失败：' + (e && e.message) }); }
    return;
  }
  /* 设备能力表：把 /api/devices 的 OS 版本 / 形态 / caps 六键从接口搬到界面，
     这样「开发端界面始终能追踪客户端新功能」不再只靠 API 查看。 */
  if (u.pathname === '/admin/devices' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'devices-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'devices-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/admin/features' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'features-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'features-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/release/diff' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      const q = u.searchParams;
      send(res, 200, releaseCenter.diff(q.get('from') || '', q.get('to') || ''));
    } catch (e) { send(res, 500, { ok: false, error: '对比失败：' + (e && e.message) }); }
    return;
  }

  /* dist 体积治理：归档副本清理，先出计划（dryRun），确认后才落盘删除 */
  if (u.pathname === '/api/dist/cleanup/plan' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      const q = u.searchParams;
      send(res, 200, distCleanup.plan({
        keepVersions: Number(q.get('keepVersions')) || 5,
        keepZips: Number(q.get('keepZips')) || 5,
        keepClients: Number(q.get('keepClients')) || 2
      }));
    } catch (e) { send(res, 500, { ok: false, error: '生成计划失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/dist/cleanup/run' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(body || '{}') || {}; } catch (e) {}
      if (b.dryRun !== false) b.dryRun = true; // 默认只预览，必须显式传 false 才真删
      try { send(res, 200, distCleanup.run(b)); }
      catch (e) { send(res, 500, { ok: false, error: '清理失败：' + (e && e.message) }); }
    });
    req.on('error', () => {});
    return;
  }

  /* 设备批量队列：服务端就绪；客户端 app/index.html 的 khQueuePoller 轮询 next 并 ack。
     next / ack 是客户端接口（客户版同样可用），列表 / 入队 / 清空仍是开发端接口。 */
  if (u.pathname === '/api/devices/queue/next' && req.method === 'GET') { 
    try { const nq = new URLSearchParams(u.search || ''); send(res, 200, deviceQueue.next(nq.get('device'))); }
    catch (e) { send(res, 500, { ok: false, error: '取任务失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/devices/queue/ack' && req.method === 'POST') {
    let abody = '';
    req.on('data', (c) => { abody += c; if (abody.length > 16384) req.destroy(); });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(abody || '{}') || {}; } catch (e) {}
      try {
        const r = deviceQueue.ack(b);
        send(res, r.ok ? 200 : 400, r);
      } catch (e) { send(res, 500, { ok: false, error: '回报失败：' + (e && e.message) }); }
    });
    req.on('error', () => {});
    return;
  }
  if (u.pathname === '/api/devices/queue' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, deviceQueue.list(100)); }
    catch (e) { send(res, 500, { ok: false, error: '读取队列失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/devices/queue/add' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 16384) req.destroy(); });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(body || '{}') || {}; } catch (e) {}
      try {
        const r = deviceQueue.add(b);
        send(res, r.ok ? 200 : 400, r);
      } catch (e) { send(res, 500, { ok: false, error: '入队失败：' + (e && e.message) }); }
    });
    req.on('error', () => {});
    return;
  }
  if (u.pathname === '/api/devices/queue/clear' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, deviceQueue.clear()); }
    catch (e) { send(res, 500, { ok: false, error: '清空失败：' + (e && e.message) }); }
    return;
  }

  /* 源体检与补备源：单线路 / 慢速 / 受限频道可视化，定向补源，优先线路排序 */
  if (u.pathname === '/api/sources/weak' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, sourceHealth.report()); }
    catch (e) { send(res, 500, { ok: false, error: '体检失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/sources/hunt' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let limit = 8;
      try { limit = Number((JSON.parse(body || '{}') || {}).limit) || 8; } catch (e) {}
      sourceHealth.hunt(Math.max(1, Math.min(30, limit)))
        .then(function (r) { send(res, 200, r); })
        .catch(function (e) { send(res, 500, { ok: false, error: '补源失败：' + (e && e.message) }); });
    });
    req.on('error', () => {});
    return;
  }
  if (u.pathname === '/api/sources/prioritize' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, sourceHealth.prioritize()); }
    catch (e) { send(res, 500, { ok: false, error: '排序失败：' + (e && e.message) }); }
    return;
  }

  /* 平台条目体检：批量校验重复/缺分组/非法类型，安全修复前自动备份 */
  if (u.pathname === '/admin/catalog' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'catalog-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'catalog-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/catalog/audit' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, catalogAudit.audit()); }
    catch (e) { send(res, 500, { ok: false, error: '体检失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/catalog/audit/apply' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 16384) req.destroy(); });
    req.on('end', () => {
      let opts = {};
      try { opts = JSON.parse(body || '{}') || {}; } catch (e) {}
      try { send(res, 200, catalogAudit.apply(opts)); }
      catch (e) { send(res, 500, { ok: false, error: '修复失败：' + (e && e.message) }); }
    });
    req.on('error', () => {});
    return;
  }

  /* 质量门禁：把现成的静态门禁 / UI 冒烟 / HAP 冒烟搬上面板，运行结果落 logs/qc-*.log */
  if (u.pathname === '/admin/quality' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'quality-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'quality-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/quality/status' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, qualityCenter.all()); }
    catch (e) { send(res, 500, { ok: false, error: '读取状态失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/quality/run' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let name = '';
      try { name = (JSON.parse(body || '{}') || {}).name || ''; } catch (e) {}
      let r = { ok: false, error: '参数缺失' };
      try { r = qualityCenter.run(name); }
      catch (e) { r = { ok: false, error: '启动失败：' + (e && e.message) }; }
      send(res, r.ok ? 200 : 400, r);
    });
    req.on('error', () => {});
    return;
  }

  /* 开发端总目录：一处列出全部面板 + 各自实时状态，附口令查看与变更日志生成 */
  if (u.pathname === '/admin/home' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'home-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'home-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/changelog' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, releaseCenter.changelog()); }
    catch (e) { send(res, 500, { ok: false, error: '生成变更日志失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/changelog/write' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      const md = releaseCenter.changelogMarkdown();
      const f = path.join(__dirname, '..', 'CHANGELOG.md');
      fs.writeFileSync(f, md, 'utf8');
      send(res, 200, { ok: true, file: 'CHANGELOG.md', bytes: Buffer.byteLength(md), entries: releaseCenter.changelog().count });
    } catch (e) { send(res, 500, { ok: false, error: '写入失败：' + (e && e.message) }); }
    return;
  }

  /* 数据与体积：遥测/趋势/失效源/选源评分集中在 /admin/metrics；SBOM 与 dist 体积同页可查 */
  if (u.pathname === '/admin/metrics' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'metrics-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'metrics-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/sbom' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, releaseCenter.sbom()); }
    catch (e) { send(res, 500, { ok: false, error: '读取 SBOM 失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/dist-size' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, releaseCenter.distSize()); }
    catch (e) { send(res, 500, { ok: false, error: '统计体积失败：' + (e && e.message) }); }
    return;
  }

  /* 发布与运维：发布历史/归档、发版闸门红绿、日志查看器、操作审计（仅开发端） */
  if (u.pathname === '/admin/release' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'release-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'release-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/release/center' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, { ok: true, releases: releaseCenter.releases(), gates: releaseCenter.gates() }); }
    catch (e) { send(res, 500, { ok: false, error: '读取发布数据失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/logs' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, { ok: true, logs: releaseCenter.logs() }); }
    catch (e) { send(res, 500, { ok: false, error: '读取日志列表失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/logs/read' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, releaseCenter.readLog(u.searchParams.get('name'), u.searchParams.get('tail'))); }
    catch (e) { send(res, 500, { ok: false, error: '读取日志失败：' + (e && e.message) }); }
    return;
  }
  /* 采集轮次进度（1.7.210+）：最近一轮结果 + 采集日志尾行 + 轮次间隔，看板「采集轮次」用 */
  if (u.pathname === '/api/catalog/progress' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      let cyc = null;
      try { cyc = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'catalog-cycle.json'), 'utf8')); } catch (e) {}
      let tail = [];
      try {
        const p = path.join(DATA_DIR, 'collect-progress.log');
        const st = fs.statSync(p);
        const start = Math.max(0, st.size - 24000);
        const fd = fs.openSync(p, 'r');
        const buf = Buffer.alloc(st.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
        tail = buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-12);
      } catch (e) {}
      const envMs = Number(process.env.KH_CATALOG_INTERVAL_MS);
      const intervalMs = isFinite(envMs) && envMs > 0 ? Math.max(60000, envMs) : 15 * 60000;
      const nextAt = cyc && cyc.at ? Number(cyc.at) + intervalMs : 0;
      send(res, 200, { ok: true, lastCycle: cyc, tail: tail, intervalMs: intervalMs, nextAt: nextAt });
    } catch (e) { send(res, 500, { ok: false, error: '读取采集进度失败：' + String(e && e.message || e) }); }
    return;
  }
  /* 客户侧诊断日志：data/logs/diag 下按设备归档的日志（客户版上报时落盘，仅开发端可看） */
  if (u.pathname === '/api/logs/device' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const base = path.join(DATA_DIR, 'logs', 'diag');
    const out = [];
    const walk = function (d, depth) {
      if (depth > 3) return;
      let names = [];
      try { names = fs.readdirSync(d); } catch (e) { return; }
      for (const n of names) {
        const p = path.join(d, n);
        let st = null;
        try { st = fs.statSync(p); } catch (e) { continue; }
        if (st.isDirectory()) { walk(p, depth + 1); continue; }
        if (!/\.(log|txt|jsonl)$/i.test(n)) continue;
        out.push({ name: path.relative(base, p).replace(/\\/g, '/'), kb: Math.round(st.size / 1024), mtime: st.mtimeMs });
      }
    };
    walk(base, 0);
    out.sort(function (a, b) { return b.mtime - a.mtime; });
    send(res, 200, { ok: true, total: out.length, items: out.slice(0, 200) });
    return;
  }
  if (u.pathname === '/api/logs/device/read' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const rel = String(u.searchParams.get('name') || '');
    if (!rel || !/^[A-Za-z0-9._\-\/]+$/.test(rel) || rel.indexOf('..') >= 0) { send(res, 400, { ok: false, error: '文件名不合法' }); return; }
    const base = path.resolve(path.join(DATA_DIR, 'logs', 'diag'));
    const fp = path.resolve(base, rel);
    if (fp !== base && fp.indexOf(base + path.sep) !== 0) { send(res, 400, { ok: false, error: '路径越界' }); return; }
    if (!fs.existsSync(fp)) { send(res, 404, { ok: false, error: '日志不存在或已被清理' }); return; }
    try {
      const st = fs.statSync(fp);
      if (!st.isFile()) { send(res, 400, { ok: false, error: '不是文件' }); return; }
      const maxBytes = 600 * 1024;
      const start = Math.max(0, st.size - maxBytes);
      const fd = fs.openSync(fp, 'r');
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split(/\r?\n/);
      const keep = Math.max(20, Math.min(2000, Number(u.searchParams.get('tail')) || 400));
      send(res, 200, { ok: true, name: rel, kb: Math.round(st.size / 1024), lines: lines.slice(-keep),
        truncated: lines.length > keep || st.size > maxBytes });
    } catch (e) { send(res, 500, { ok: false, error: '读取失败：' + String(e && e.message || e) }); }
    return;
  }
  /* 诊断包历史：data/diag-packs 下已生成的 zip（配合 /api/devices/diag-pack 生成） */
  if (u.pathname === '/api/devices/diag-packs' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const dir = path.join(DATA_DIR, 'diag-packs');
    let items = [];
    try {
      items = fs.readdirSync(dir).filter(function (f) { return /^diag-[0-9.]+-\d{8}-\d{6}\.zip$/.test(f); }).map(function (f) {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, kb: Math.round(st.size / 1024), mtime: st.mtimeMs };
      }).sort(function (a, b) { return b.mtime - a.mtime; }).slice(0, 100);
    } catch (e) {}
    send(res, 200, { ok: true, total: items.length, items: items });
    return;
  }

  /* 告警中心：把 /api/alerts 的数据做成能看、能配外发渠道的面板（仅开发端） */
  if (u.pathname === '/admin/alerts' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'alerts-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'alerts-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/alerts/center' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, alertsCenter.list()); }
    catch (e) { send(res, 500, { ok: false, error: '读取告警失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/alerts/config' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, { ok: true, config: alertsCenter.config() });
    return;
  }
  if ((u.pathname === '/api/alerts/config' || u.pathname === '/api/alerts/test') && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch (e) {}
      if (u.pathname === '/api/alerts/config') {
        try { send(res, 200, { ok: true, config: alertsCenter.saveConfig(parsed) }); }
        catch (e) { send(res, 500, { ok: false, error: '保存失败：' + (e && e.message) }); }
        return;
      }
      try {
        alertsCenter.sendTest(parsed && parsed.url).then((r) => send(res, 200, r))
          .catch((e) => send(res, 500, { ok: false, error: '发送失败：' + (e && e.message) }));
      } catch (e) { send(res, 500, { ok: false, error: '发送失败：' + (e && e.message) }); }
    });
    req.on('error', () => {});
    return;
  }


  if (u.pathname === '/admin/build' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'build-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'build-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/build/status' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, buildStatus.status()); }
    catch (e) { send(res, 500, { ok: false, error: '读取发版状态失败：' + (e && e.message) }); }
    return;
  }
  /* 界面触发一次发版：走的是和手工命令行同一条流水线，出包前先看锁，别人在跑就直接拒 */
  if (u.pathname === '/api/build/run' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
      req.on('end', () => {
        let args = ['--keep-going'];
        try { const p = JSON.parse(body || '{}'); if (p && p.bump) args.push('--bump'); } catch (e) {}
        try { send(res, 200, buildStatus.runOnce(args)); }
        catch (e) { send(res, 500, { ok: false, error: '启动失败：' + (e && e.message) }); }
      });
      req.on('error', () => {});
    } catch (e) { send(res, 500, { ok: false, error: '启动失败：' + (e && e.message) }); }
    return;
  }

  /* 自动发版一键暂停 / 恢复：以前只能手工改 paused.json 和 Startup 的 .vbs 后缀，这里搬到面板上。
     暂停：写 logs/auto-publish.paused.json + 杀掉守候进程（保留锁文件由进程退出时自行清理）。
     恢复：清暂停标记（--resume）+ 用同一份 node 拉起守候进程（detached，脱离服务端生命周期）。 */
  if (u.pathname === '/api/autopublish' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let p = {};
      try { p = JSON.parse(body || '{}'); } catch (e) {}
      const ROOT = path.join(__dirname, '..');
      const LOGS = path.join(ROOT, 'logs');
      const PAUSE_FILE = path.join(LOGS, 'auto-publish.paused.json');
      const LOCK_FILE = path.join(LOGS, 'auto-publish.lock');
      const WATCHER = path.join(ROOT, 'scripts', 'auto-publish-watch.js');
      const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
      const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return false; } };

      if (p.paused === true) {
        const reason = String(p.reason || '人工暂停（面板操作）').slice(0, 120);
        try { fs.writeFileSync(PAUSE_FILE, JSON.stringify({ paused: true, reason, at: new Date().toISOString() }, null, 2) + '\n'); }
        catch (e) { send(res, 500, { ok: false, error: '写暂停标记失败：' + (e && e.message) }); return; }
        const lock = readJson(LOCK_FILE);
        let killed = false;
        if (lock && alive(lock.pid)) {
          try { process.kill(lock.pid); killed = true; } catch (e) {}
          if (!killed) { try { spawnSync('taskkill', ['/PID', String(lock.pid), '/F'], { windowsHide: true }); killed = true; } catch (e) {} }
        }
        try { devops.audit('autopublish.pause', { result: 'ok', detail: reason + (killed ? ' · 已停守候进程' : ' · 守候进程本就未在跑') }); } catch (e) {}
        send(res, 200, { ok: true, paused: true, reason, watcherStopped: killed, hint: '已暂停：不会再自动出包；手工「跑一次发版」不受影响' });
        return;
      }

      // 恢复
      try { if (fs.existsSync(PAUSE_FILE)) fs.unlinkSync(PAUSE_FILE); } catch (e) {}
      let resumeOut = '';
      try {
        const r = spawnSync(process.execPath, [WATCHER, '--resume'], { cwd: ROOT, windowsHide: true, timeout: 20000, encoding: 'utf8' });
        resumeOut = String((r.stdout || '') + (r.stderr || '')).trim().slice(-300);
      } catch (e) { resumeOut = 'resume 失败：' + (e && e.message); }
      const lock0 = readJson(LOCK_FILE);
      if (lock0 && alive(lock0.pid)) {
        send(res, 200, { ok: true, paused: false, alreadyRunning: true, pid: lock0.pid, hint: '守候进程已在运行，暂停标记已清除' });
        return;
      }
      try {
        const child = spawn(process.execPath, [WATCHER], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true, env: Object.assign({}, process.env, { KH_DEV_MODE: '1' }) });
        child.unref();
        // 给守候进程 1.2 秒写锁，随后回报真实 pid
        setTimeout(() => {
          const lk = readJson(LOCK_FILE);
          const pid = (lk && lk.pid) || child.pid;
          try { devops.audit('autopublish.resume', { result: 'ok', detail: 'pid ' + pid }); } catch (e) {}
          send(res, 200, { ok: true, paused: false, pid, resume: resumeOut, hint: '已恢复自动发版，守候进程 pid ' + pid });
        }, 1200);
      } catch (e) {
        send(res, 500, { ok: false, error: '拉起守候进程失败：' + (e && e.message) });
      }
    });
    req.on('error', () => {});
    return;
  }

  /* 维护决策数据：收视热度（谁真的在看）/ 失效源 TOP（该先修哪条线） */
  if (u.pathname === '/api/stats/heat' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, insights.heat(Number(u.searchParams.get('days') || 7))); }
    catch (e) { send(res, 500, { ok: false, error: '收视热度统计失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/stats/fail-top' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, insights.failTop(Number(u.searchParams.get('limit') || 25))); }
    catch (e) { send(res, 500, { ok: false, error: '失效源统计失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/admin/insights' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'insights-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'insights-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  /* ------------- 剩余六项能力：开关 / 遥测 / 儿童时段 / 接力 / 选源 / 聚合搜索 ------------- */
  if (u.pathname === '/api/features/flags' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, extras.features.all()));
    return;
  }
  if (u.pathname === '/api/features/flags' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 403, { ok: false, error: '仅开发端可改功能开关' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      if (p && p.flags && typeof p.flags === 'object') {
        Object.keys(p.flags).forEach((k) => extras.features.set(k, p.flags[k]));
        send(res, 200, { ok: true, flags: extras.features.all() });
        return;
      }
      send(res, 200, extras.features.set(p.id, p.enabled === undefined ? null : p.enabled));
    });
    return;
  }
  if (u.pathname === '/api/telemetry/update' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, extras.telemetry.append(p));
    });
    return;
  }
  if (u.pathname === '/api/telemetry/update' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, extras.telemetry.summary());
    return;
  }
  /* AI 辅助诊断（#98，仅开发端）：服务端代理调用兼容 OpenAI 协议的模型，只回建议文本；
     密钥不下发前端。未配置 KH_AI_BASE_URL / KH_AI_API_KEY / KH_AI_MODEL 时如实返回 not-configured。 */
  /* AI 模型配置（开发端）：看板读取/填写；视图不回显明文密钥。 */
  if (u.pathname === '/api/ai/config' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, aiConfigStore.publicView());
    return;
  }
  if (u.pathname === '/api/ai/config' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (raw) => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
      const out = aiConfigStore.saveConfig(body);
      send(res, out.ok ? 200 : 400, out);
    });
    return;
  }
  if (u.pathname === '/api/ai/diagnose' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, { ok: true, configured: aiAdvisor.isConfigured() });
    return;
  }
  /* 1.7.133：AI 双灯 —— 配置存在（填了没有）与实测通过（通不通）分开报。
     GET 只读最近一次实测结果，POST 真发一次最小请求。 */
  if (u.pathname === '/api/ai/ping' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let last = null;
    try { last = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'ai-selftest.json'), 'utf8')); } catch (e) { last = null; }
    let conf = null;
    try { const c = aiConfigStore.publicView(); conf = { configured: aiAdvisor.isConfigured(), model: c.model, base: c.base }; } catch (e) { conf = { configured: false }; }
    send(res, 200, { ok: true, config: conf, tested: last });
    return;
  }
  if (u.pathname === '/api/ai/ping' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    aiAdvisor.ping().then((out) => {
      try { fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true }); fs.writeFileSync(path.join(__dirname, 'data', 'ai-selftest.json'), JSON.stringify(out, null, 2) + '\n'); } catch (e) {}
      try { devops.audit('ai.ping', { result: out.ok ? 'ok' : 'fail', detail: (out.model || '') + ' · ' + (out.ms || 0) + 'ms · ' + (out.reason || 'ok') }); } catch (e) {}
      send(res, out.ok ? 200 : 202, out);
    }).catch((e) => send(res, 500, { ok: false, configured: true, reason: String((e && e.message) || e).slice(0, 120) }));
    return;
  }
  if (u.pathname === '/api/ai/diagnose' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let health = null;
    try { const s = healthMonitor.snapshot(); health = { healthy: s.healthy, diskFreeMB: s.diskFreeMB, memUsedPct: s.mem && s.mem.usedPct, alerts: (s.alerts || []).length }; } catch (e) {}
    const ctx = {
      stats: typeof stats === 'function' ? stats() : null,
      reports: reports.slice(-10).map((r) => ({ version: r.version, device: r.device, at: r.receivedAt, issues: (r.issues || []).slice(0, 10) })),
      health
    };
    aiAdvisor.diagnose(ctx).then((out) => send(res, 200, Object.assign({ ok: !!out.ok }, out)));
    return;
  }
  /* AI 结构化分析（#111）：自动提取问题 / 根因 / 处理动作 / 建议补丁片段 / 新功能建议；
     仅开发端，未配 Key 返回 not-configured；补丁为建议，需人工审核后应用。 */
  if (u.pathname === '/api/ai/analyze' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let health = null;
    try { const s = healthMonitor.snapshot(); health = { healthy: s.healthy, diskFreeMB: s.diskFreeMB, memUsedPct: s.mem && s.mem.usedPct, alerts: (s.alerts || []).length }; } catch (e) {}
    const ctx = {
      stats: typeof stats === 'function' ? stats() : null,
      reports: reports.slice(-10).map((r) => ({ version: r.version, device: r.device, at: r.receivedAt, issues: (r.issues || []).slice(0, 10) })),
      health
    };
    aiAdvisor.analyze(ctx).then((out) => send(res, 200, Object.assign({ ok: !!out.ok }, out)));
    return;
  }
  /* AI 翻译（#111 / #114）：文本或批量字幕翻译，复用同一模型通道；仅开发端，未配 Key 返回 not-configured。
     - 单条：{text, targetLang} → {ok, reply}
     - 批量：{items:[{i,t}], targetLang} → {ok, items:{序号:译文}, cached, total}
     批量先过本机缓存（ai-trans-cache），命中不烧 Token；未命中的一次请求补齐。 */
  if (u.pathname === '/api/ai/translate' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const lang = (p && p.targetLang) || '中文';
      if (!Array.isArray(p && p.items)) {
        aiAdvisor.translate(p && p.text, lang).then((out) => send(res, 200, Object.assign({ ok: !!out.ok }, out)));
        return;
      }
      const list = p.items.slice(0, 40)
        .map((it) => ({ i: Number(it && it.i), t: String((it && it.t) || '').trim() }))
        .filter((it) => Number.isFinite(it.i) && it.t);
      if (!list.length) { send(res, 400, { ok: false, error: 'empty items' }); return; }
      const hit = aiTransCache.lookupBatch(list, lang);
      if (!hit.miss.length) {
        send(res, 200, { ok: true, configured: true, items: hit.hit, cached: list.length, total: list.length });
        return;
      }
      aiAdvisor.translateBatch(hit.miss, lang).then((out) => {
        if (!out.ok) {
          send(res, 200, Object.assign({ ok: false }, out, { items: hit.hit, cached: list.length - hit.miss.length, total: list.length }));
          return;
        }
        const merged = Object.assign({}, hit.hit);
        const pairs = [];
        out.items.forEach((it) => {
          const src = hit.miss.find((m) => m.i === it.i);
          if (!src) return;
          merged[it.i] = it.t;
          pairs.push({ text: src.t, out: it.t });
        });
        aiTransCache.rememberBatch(pairs, lang);
        send(res, 200, {
          ok: true, configured: true, items: merged,
          cached: list.length - hit.miss.length, total: list.length, done: pairs.length
        });
      });
    });
    return;
  }
  /* 云端 CI 失败归因（#189，仅开发端）：GET ?list=1 列出最近运行；POST {runId, refresh} 出根因与改法。
     只读日志，不重跑、不改仓库；结果按 runId 缓存 24 小时。 */
  if (u.pathname === '/api/ai/ci-fail') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    if (req.method === 'GET' && u.searchParams.get('list') === '1') {
      ciLogs.recentRuns(Number(u.searchParams.get('n')) || 10)
        .then((out) => send(res, out.ok ? 200 : 502, out))
        .catch((e) => send(res, 502, { ok: false, reason: String(e && e.message || 'error') }));
      return;
    }
    if (req.method === 'POST') {
      readBody(req, (body) => {
        let p = {}; try { p = JSON.parse(body || '{}'); } catch (e) { p = {}; }
        const runId = Number(p && p.runId) || 0;
        ciLogs.summarize(runId || null, { refresh: !!(p && p.refresh) })
          .then((out) => send(res, 200, out))
          .catch((e) => send(res, 500, { ok: false, reason: String(e && e.message || 'error') }));
      });
      return;
    }
    send(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }
  /* 发版说明起草（#190，仅开发端）：依据 git 提交与变更文件出 Markdown 草稿。
     只写 data/release-notes-draft.md 与带时间戳副本，scripts/release-notes.json 仍需人审后手工合并。 */
  if (u.pathname === '/api/ai/release-notes' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p = {}; try { p = JSON.parse(body || '{}'); } catch (e) { p = {}; }
      releaseNotesAi.draft({ since: (p && p.since) || '' })
        .then((out) => send(res, 200, out))
        .catch((e) => send(res, 500, { ok: false, reason: String(e && e.message || 'error') }));
    });
    return;
  }
  /* ---------- 远端配置中心（#69 / #70 / #71 / #77 / #66）：客户端只读，开发端可写 ---------- */
  if (u.pathname === '/api/config/center' && req.method === 'GET') {
    const q = u.searchParams;
    send(res, 200, cfgCenter.view({ device: q.get('device') || '', version: q.get('ver') || '', platform: q.get('platform') || '' }));
    return;
  }
  if (u.pathname === '/api/config/center' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 403, { ok: false, error: '仅开发端可改远端配置' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = cfgCenter.patch(p || {});
      send(res, r.ok ? 200 : 500, r);
    });
    return;
  }
  if (u.pathname === '/api/config/schema' && req.method === 'GET') {
    send(res, 200, cfgCenter.schemaInfo());
    return;
  }
  if (u.pathname === '/api/sync/push' && req.method === 'POST') {
    const cfg = cfgCenter.get();
    if (cfg.sync && cfg.sync.enabled === false) { send(res, 403, { ok: false, error: '云同步已被关闭' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = cfgCenter.syncPush(p.device, p.payload || p.settings || {});
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/sync/pull' && req.method === 'GET') {
    const cfg = cfgCenter.get();
    if (cfg.sync && cfg.sync.enabled === false) { send(res, 403, { ok: false, error: '云同步已被关闭' }); return; }
    send(res, 200, cfgCenter.syncPull(u.searchParams.get('device') || ''));
    return;
  }
  if (u.pathname === '/api/sync/peers' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, cfgCenter.syncAll());
    return;
  }
  if (u.pathname === '/admin/config-center' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'config-center-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'config-center-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  /* ---------- 分享短链（1.7.94 · 清单 #65）：客户端发目标换短码，扫码走 /s/<code> ---------- */
  if (u.pathname === '/api/share' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      /* 1.7.195：ttlSec 可选（分钟级~30天）。外发到群里用短时效，内部长期用不传。 */
      const r = shares.create(p && p.url, p && p.title, p && p.ttlSec);
      if (!r.ok) { send(res, 400, r); return; }
      const base = (p && typeof p.base === 'string' && /^https?:\/\//i.test(p.base)) ? p.base.replace(/\/+$/, '') : '';
      send(res, 200, Object.assign({ ok: true }, r, { short: base ? base + '/s/' + r.code : '/s/' + r.code }));
    });
    return;
  }
  /* 1.7.195 给外发地址加短时效签名：POST /api/share/sign {url, ttlSec} → {url, exp}。
     返回的地址带 kh_exp/kh_sig，过期后 /api/share/verify 判定失败，可用作下载/播放页的时效链接。 */
  if (u.pathname === '/api/share/sign' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, shares.signUrl(p && p.url, p && p.ttlSec));
    });
    return;
  }
  if (u.pathname === '/api/share/verify' && req.method === 'GET') {
    send(res, 200, shares.verifySig(u.searchParams.get('url') || ''));
    return;
  }
  if (u.pathname === '/api/share/info' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true }, shares.info()));
    return;
  }
  if (u.pathname === '/api/share/list' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, { ok: true, items: shares.list(u.searchParams.get('limit')) });
    return;
  }
  if (/^\/s\/[a-z0-9]{5,12}$/.test(u.pathname) && req.method === 'GET') {
    const hit = shares.resolve(u.pathname.slice(3));
    if (!hit || hit.expired) {
      cors(res);
      const _why = hit && hit.expired ? '这个链接是短时效分享，已经到期失效了' : '这个短链不存在';
      const html = '<!doctype html><meta charset="utf-8"><title>分享链接失效</title>' +
        '<div style="font-family:system-ui;padding:40px;color:#E8EDF7;background:#0B0D16">' +
        '<h2>' + escapeHtml(_why) + '</h2><p style="color:#8F98B5">' +
        (hit && hit.expired ? '需要继续观看/下载请联系分享者重新生成链接。' : '短链保留 180 天，过期后自动清理；短时效链接到期即失效。') +
        '</p></div>';
      res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    cors(res);
    if (hit.target[0] === '#') {
      /* 应用内路由：给出一个跳回应用的落地页，不自动跳外链 */
      const html = '<!doctype html><meta charset="utf-8"><title>' + escapeHtml(hit.title || '鸿汇影分享') + '</title>' +
        '<div style="font-family:system-ui;padding:40px;color:#E8EDF7;background:#0B0D16">' +
        '<h2>' + escapeHtml(hit.title || '鸿汇影分享') + '</h2><p style="color:#8F98B5">这是应用内分享，请在鸿汇影客户端里打开。</p></div>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    res.writeHead(302, { Location: hit.target, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (u.pathname === '/api/config/kid' && req.method === 'GET') {
    send(res, 200, Object.assign({ ok: true, config: extras.kid.get() }, extras.kid.stateAt()));
    return;
  }
  if (u.pathname === '/api/config/kid' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = extras.kid.set(p || {});
      send(res, r.ok ? 200 : 500, r);
    });
    return;
  }

  /* ---- 接口来源白名单（写操作仅开发端） ---- */
  if (u.pathname === '/api/config/origins' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, opsConfig.origins.list());
    return;
  }
  if (u.pathname === '/api/config/origins/add' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = opsConfig.origins.add(p.origin || p.host || '');
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/config/origins/remove' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, opsConfig.origins.remove(p.origin || p.host || ''));
    });
    return;
  }

  /* ---- 首页推荐位：客户端只读，写操作仅开发端 ---- */
  if (u.pathname === '/api/promo' && req.method === 'GET') {
    send(res, 200, opsConfig.promo.get());
    return;
  }
  if (u.pathname === '/api/promo' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = opsConfig.promo.set(p || {});
      send(res, r.ok ? 200 : 500, r);
    });
    return;
  }

  /* ---- 1.7.95 设备码账号 / 云同步 / 手机遥控（P1-01/02/03 · P2-B09/B10）
     口径：设备码就是账号本身（8 位，无密码、无找回）；只收收藏/历史/片单/续播点，
     不收链接与路径；遥控指令只进内存队列、20 秒过期。 */
  if (u.pathname === '/api/account/create' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = accountSync.create(p && p.code);
      send(res, r.ok ? 200 : 500, r);
    });
    return;
  }
  if (u.pathname === '/api/account/data' && req.method === 'GET') {
    const r = accountSync.get(u.searchParams.get('code') || '');
    if (!r) { send(res, 404, { ok: false, error: '没有这枚设备码' }); return; }
    send(res, 200, { ok: true, account: r });
    return;
  }
  if (u.pathname === '/api/account/sync' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      if (!p || !p.code) { send(res, 400, { ok: false, error: '缺设备码' }); return; }
      const r = accountSync.sync(p.code, p.profile, p.nick);
      send(res, r.ok ? 200 : (r.missing ? 404 : 400), r);
    });
    return;
  }
  if (u.pathname === '/api/account/rename' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = accountSync.rename(p && p.code, p && p.nick);
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/account/stats' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    send(res, 200, { ok: true, stats: accountSync.stats(), queues: accountSync.queueStats() });
    return;
  }
  if (u.pathname === '/api/remote/cmd' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = accountSync.pushCmd(p && p.code, p && p.cmd);
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/remote/poll' && req.method === 'GET') {
    const r = accountSync.pollCmd(u.searchParams.get('code') || '', u.searchParams.get('since') || 0);
    send(res, r.ok ? 200 : 400, r);
    return;
  }
  if (u.pathname === '/remote' && req.method === 'GET') {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers.host || ('127.0.0.1:' + (PORT || 8787)));
    const base = proto + '://' + host;
    const html = accountSync.remotePage(base, u.searchParams.get('code') || '');
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  /* ---- 更新通道：客户端只读当前通道，写操作仅开发端 ---- */
  if (u.pathname === '/api/channel' && req.method === 'GET') {
    send(res, 200, opsConfig.channel.get());
    return;
  }
  if (u.pathname === '/api/channel' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = opsConfig.channel.set(p || {});
      send(res, r.ok ? 200 : 500, r);
    });
    return;
  }

  /* ---- 追剧订阅（本机维度，客户端自用；不接账号、不跨端） ---- */
  if (u.pathname === '/api/watchlist' && req.method === 'GET') {
    send(res, 200, watchlist.list(u.searchParams.get('deviceId') || ''));
    return;
  }
  if (u.pathname === '/api/watchlist/add' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = watchlist.add(p.deviceId || '', p || {});
      send(res, r.ok ? 200 : 400, r);
    });
    return;
  }
  if (u.pathname === '/api/watchlist/remove' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, watchlist.remove(p.deviceId || '', p.id || ''));
    });
    return;
  }
  if (u.pathname === '/api/watchlist/read' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, watchlist.markRead(p.deviceId || '', p.id || ''));
    });
    return;
  }
  if (u.pathname === '/api/watchlist/check' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, watchlist.check(p.deviceId || '', p.current || []));
    });
    return;
  }

  if (u.pathname === '/api/handoff' && req.method === 'POST') {
    readBody(req, (body) => {
      let p; try { p = JSON.parse(body || '{}'); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, extras.handoff.put(p.payload || p));
    });
    return;
  }
  if (u.pathname === '/api/handoff/get' && req.method === 'GET') {
    send(res, 200, extras.handoff.take(u.searchParams.get('code')));
    return;
  }
  if (u.pathname === '/api/stats/source-rank' && req.method === 'GET') {
    try { send(res, 200, extras.score.rank(Number(u.searchParams.get('limit') || 40))); }
    catch (e) { send(res, 500, { ok: false, error: '选源评分失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/api/search' && req.method === 'GET') {
    try { send(res, 200, extras.search.run(u.searchParams.get('q'), Number(u.searchParams.get('limit') || 50))); }
    catch (e) { send(res, 500, { ok: false, error: '搜索失败：' + (e && e.message) }); }
    return;
  }
  if (u.pathname === '/admin/extras' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'extras-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'extras-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  if (u.pathname === '/api/sites' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const input = Array.isArray(p) ? p : (Array.isArray(p.sites) ? p.sites : (p.text ? String(p.text).split(/[\r\n,]+/).filter(Boolean) : [p]));
      send(res, 200, catalog.addSites(input));
    });
    return;
  }
  if (u.pathname === '/api/sites/remove' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, catalog.removeSite(p.id || p.name || p.url));
    });
    return;
  }
  if (u.pathname === '/api/sites/update' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      send(res, 200, catalog.updateSite(p.id || p.name || p.url, p.patch || p));
    });
    return;
  }
  if (u.pathname === '/api/features/presets' && req.method === 'GET') { send(res, 200, { ok: true, presets: readPresets() }); return; }
  // 功能模板：一类工作流的开箱模板（发布校验 / 回滚 / 审计 / 趋势 / 灰度 / 冒烟），一键加进功能清单
  if (u.pathname === '/api/features/templates' && req.method === 'GET') {
    let tpl = [];
    try { tpl = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'features', 'templates.json'), 'utf8')); } catch (e) { tpl = []; }
    send(res, 200, { ok: true, templates: Array.isArray(tpl) ? tpl : [], note: '模板可直接用于 /api/features 的 add / import' });
    return;
  }
  // 功能随发版同步：一次返回版本、快照与完整功能清单，两端可据此判断功能是否有更新
  if (u.pathname === '/api/features/sync' && req.method === 'GET') {
    const m = readManifest();
    send(res, 200, { ok: true, version: featureStamp(), features: readFeatures(), release: (m && m.release && m.release.latest) || null,
      pageHash: currentPageHash(), buildStamp: buildStamp() });
    return;
  }
  if (u.pathname === '/api/page/sync' && req.method === 'GET') {
    const a = activePage();
    send(res, 200, { ok: true, source: a.source, pageHash: a.buf.length ? pageHashOf(a.buf) : null,
      size: a.buf.length, buildStamp: buildStamp(), note: '公网页面优先；刷新应用即生效，无需卸载重装' });
    return;
  }
  // 反馈建议 → 自动提取新功能 → 自动添加（服务启动与自治循环都会自动跑，此接口只是可选的立即触发）
  if (u.pathname === '/api/features/mine' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    let out;
    try { out = miner.run(); } catch (e) { out = { ok: false, error: String(e && e.message || e), added: [] }; }
    send(res, out.ok ? 200 : 500, { ok: out.ok, result: out, features: featureStamp() });
    return;
  }
  // 自动批量下发清单：一次给出全部架构产物、HAP 与校验值，供多端批量取包
  if (u.pathname === '/api/batch' && req.method === 'GET') {
    const b = batchManifest();
    send(res, 200, { ok: true, batch: b, delivery: deliveryManifest(), auto: true, noReview: true });
    return;
  }
  // 下发成品清单（所有包不限设备 / 不限内存）：三条通道 + 内存档 + 自动更新策略
  if (u.pathname === '/api/delivery' && req.method === 'GET') {
    send(res, 200, { ok: true, delivery: deliveryManifest(), auto: true, noReview: true });
    return;
  }
  // 单台设备自动选路 + 自动更新比对：客户端带 arch / mem / os / code，服务端直接给可用成品
  if (u.pathname === '/api/delivery/plan' && req.method === 'GET') {
    const q = {};
    u.searchParams.forEach((v, k) => { q[k] = v; });
    q.archs = batchManifest();
    const p = delivery.plan(q);
    // 灰度分批：同一匿名设备 ID 稳定落同一组；暂停放量时不提示升级，避免把问题版本推给全量设备
    try {
      p.rollout = devops.resolveGroup(q.deviceId || q.device);
      if (p.rollout && p.rollout.paused && p.update) {
        p.update.needUpdate = false;
        p.update.note = '灰度已暂停放量：' + (p.rollout.pausedReason || '等待人工恢复') + '；内容仍自动同步';
      }
    } catch (e) { p.rollout = null; }
    // 附带该设备的 OS 版本适配与自动优化结果（跟随所有操作系统版本）
    try {
      p.osProfile = deviceOptimizer.forDevice(q);
      p.optimization = {
        auto: true, noReview: true, verified: true,
        endpoint: '/api/device/report', syncEndpoint: '/api/device/optimization',
        note: '检测 OS 版本 → 回传 → 自动优化 → 自动修复 → 自动下发同步更新'
      };
    } catch (e) { p.osProfile = null; }
    send(res, 200, p);
    return;
  }
  /* ---------- 设备诊断包（日志回传） ---------- */
  if (u.pathname === '/api/diag/upload' && req.method === 'POST') {
    const ipd = (req.socket && req.socket.remoteAddress) || '';
    if (limited(ipd)) { send(res, 429, { ok: false, error: 'rate limited' }); return; }
    const dev = safeDevId(u.searchParams.get('deviceId') || u.searchParams.get('device') || req.headers['x-kh-device'] || 'unknown');
    const ver = String(u.searchParams.get('version') || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24);
    const arch = String(u.searchParams.get('arch') || req.headers['x-kh-arch'] || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24);
    readBufBody(req, DIAG_MAX_BYTES, (buf) => {
      if (!buf || buf.length < 4) { send(res, 413, { ok: false, error: '空包或超过 ' + Math.round(DIAG_MAX_BYTES / 1048576) + 'MB' }); return; }
      /* 只收 ZIP：避免把任意二进制/表单塞进来占盘 */
      if (!(buf[0] === 0x50 && buf[1] === 0x4b)) { send(res, 400, { ok: false, error: '不是 zip 包（缺 PK 头）' }); return; }
      send(res, 200, saveDiagPack(dev, ver, buf, arch));
    });
    return;
  }
  /* 1.7.148：设备端（开鸿 HAP）没有主进程，打不了 zip，只能发纯文本诊断。
     这条端点收 JSON {deviceId, version, arch, text}，落 <dev>/<stamp>_<ver>_<arch>.txt，
     与桌面端的 zip 包同目录、同保留策略、同一个下载口。
     跨域：HAP 页面跑在 ArkWeb 里，与中枢不同源，必须给 CORS 并放行预检。 */
  if (u.pathname === '/api/diag/text' && (req.method === 'POST' || req.method === 'OPTIONS')) {
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const ipd = (req.socket && req.socket.remoteAddress) || '';
    if (limited(ipd)) { send(res, 429, { ok: false, error: 'rate limited' }); return; }
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: '空包或过大' }); return; }
      let r = null;
      try { r = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const text = String((r && r.text) || '');
      if (Buffer.byteLength(text) < 40) { send(res, 400, { ok: false, error: '内容太短，不像是诊断包' }); return; }
      const dev = safeDevId((r && r.deviceId) || u.searchParams.get('deviceId') || 'unknown');
      const ver = String((r && r.version) || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24);
      const arch = String((r && r.arch) || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24);
      try {
        const d = path.join(DIAG_DIR, dev);
        fs.mkdirSync(d, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const name = stamp + '_' + (ver || 'noversion') + '_' + (arch || 'unknown') + '.txt';
        fs.writeFileSync(path.join(d, name), text, 'utf8');
        const bytes = Buffer.byteLength(text);
        try {
          fs.appendFile(path.join(DIAG_DIR, 'index.jsonl'),
            JSON.stringify({ at: new Date().toISOString(), deviceId: dev, version: ver || null, arch: arch || null, kind: 'text', file: dev + '/' + name, bytes: bytes }) + '\n',
            function () {});
        } catch (e) {}
        pruneDiagPacks();
        console.log('[诊断包] 已收设备端文本 ' + dev + ' / ' + name + ' · ' + bytes + ' B');
        send(res, 200, { ok: true, deviceId: dev, file: name, bytes: bytes });
      } catch (e) {
        send(res, 500, { ok: false, error: '写入失败：' + (e && e.message) });
      }
    });
    return;
  }
  if (u.pathname === '/api/diag/list' && req.method === 'GET') {
    const one = String(u.searchParams.get('device') || '');
    send(res, 200, { ok: true, items: listDiagPacks(one), devices: one ? [safeDevId(one)] : diagDeviceList(),
      keepPerDevice: DIAG_KEEP_PER_DEVICE, keepDays: DIAG_KEEP_DAYS, maxMB: Math.round(DIAG_MAX_BYTES / 1048576) });
    return;
  }
  /* 实时回传页：设备/客户机回传后打开就能看见，刷新即重新统计 */
  if (u.pathname === '/diag-view' && req.method === 'GET') {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(diagViewHtml());
    return;
  }
  if (u.pathname === '/api/diag/stats' && req.method === 'GET') {
    cors(res);
    send(res, 200, Object.assign({ ok: true }, diagTodayStats()));
    return;
  }
  /* 客户侧收件箱：不用等新版客户端，客户把导出的 zip 拖到这个页面就直接进中枢 */
  if (u.pathname === '/diag' && req.method === 'GET') {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(diagInboxHtml());
    return;
  }
  if (u.pathname === '/api/diag/file' && req.method === 'GET') {
    const dev = safeDevId(u.searchParams.get('device') || '');
    const name = String(u.searchParams.get('name') || '');
    /* 只允许「设备目录下的单层文件名」：挡掉 ../ 与绝对路径。
   1.7.148：设备端（HAP）发的是 .txt，一起放行 */
    if (!name || path.basename(name) !== name || !/\.(zip|txt)$/i.test(name)) { send(res, 400, { ok: false, error: 'bad name' }); return; }
    const fp = path.join(DIAG_DIR, dev, name);
    if (path.dirname(fp) !== path.join(DIAG_DIR, dev)) { send(res, 400, { ok: false, error: 'bad path' }); return; }
    if (!fs.existsSync(fp)) { send(res, 404, { ok: false, error: 'not found' }); return; }
    cors(res);
    let sz = 0; try { sz = fs.statSync(fp).size; } catch (e) {}
    const isTxt = /\.txt$/i.test(name);
    res.writeHead(200, { 'Content-Type': isTxt ? 'text/plain; charset=utf-8' : 'application/zip', 'Content-Length': sz,
      'Content-Disposition': 'attachment; filename="' + name + '"' });
    fs.createReadStream(fp).pipe(res);
    return;
  }
  // OS 版本检测回传 → 自动优化 → 自动修复 → 下发同步更新（零人工复核）
  if (u.pathname === '/api/device/report' && req.method === 'POST') {
    const ip = (req.socket && req.socket.remoteAddress) || '';
    if (limited(ip)) { send(res, 429, { ok: false, error: 'rate limited' }); return; }
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let r; try { r = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      if (!r || typeof r !== 'object') { send(res, 400, { ok: false, error: 'bad payload' }); return; }
      r = normalizeIncomingReport(r);
      /* 1.7.158b 设备档案补全：只在「本机回环」时用宿主硬件补齐 osBuild/cpu/cores/vendor/model。
         局域网别的机器连过来时不补 —— 那读到的是宿主硬件，补上去就是错档案。 */
      try {
        if (isLoopback(req)) {
          const si = sysinfo.collect();
          if (!r.cpu && si.cpu) r.cpu = si.cpu;
          if (!r.cores && si.cores) r.cores = si.cores;
          if (!r.osBuild && si.osBuild) r.osBuild = si.osBuild;
          if (!r.vendor && si.vendor) r.vendor = si.vendor;
          if (!r.model && si.model) r.model = si.model;
        }
      } catch (e) {}
      const stored = deviceOptimizer.appendReport(r);
      try { devops.deviceMetric(r.family || r.platform || r.os || r.osFullName || 'unknown'); } catch (e) {}
      let opt = null;
      try { opt = deviceOptimizer.run(); } catch (e) { opt = { ok: false, error: String(e && e.message || e), summary: null }; }
      const single = deviceOptimizer.forDevice(Object.assign({}, r, { ua: r.ua || r.userAgent, os: r.os || r.osFullName }));
      send(res, 200, {
        ok: true, mode: 'auto-no-review', stored: stored, auto: true, noReview: true, verified: true,
        optimization: single, summary: opt && opt.summary || null,
        features: featureStamp(),
        note: 'OS 版本已检测并回传，自动优化与修复完成；结果随 /api/delivery/plan 与 /api/features/sync 下发同步更新'
      });
    });
    return;
  }
  /* 1.7.154 设备心跳：公开给客户端（设备带口令或局域网接入），60 秒一次，记录在线/IP/版本 */
  if (u.pathname === '/api/device/heartbeat' && req.method === 'POST') {
    const ip = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    if (limited(ip)) { send(res, 429, { ok: false, error: 'rate limited' }); return; }
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const r = hapPush.noteHeartbeat(p || {}, ip);
      if (!r.ok) { send(res, 400, r); return; }
      const rel = (function () { try { return readManifest().release.latest; } catch (e) { return null; } })();
      send(res, 200, { ok: true, ip: r.ip, at: r.at, serverTime: Date.now(), release: rel ? { versionName: rel.versionName, versionCode: rel.versionCode } : null });
    });
    return;
  }
  if (u.pathname === '/api/device/optimization' && req.method === 'GET') {
    send(res, 200, { ok: true, optimization: deviceOptimizer.latest(), osProfiles: deviceOptimizer.osProfiles(), auto: true, noReview: true });
    return;
  }
  if (u.pathname === '/api/devices' && req.method === 'GET') {
    const l = deviceOptimizer.latest() || {};
    const all = l.profiles || {};
    /* 设备台账只列真实设备：baseline-* 是 OS 适配基线档，不是设备，混进来会把 2 台显示成几十台 */
    const real = {};
    for (const k of Object.keys(all)) { if (!all[k] || !all[k].baseline) real[k] = all[k]; }
    /* #60：开鸿设备把兼容层的 6.1 / API12 报上来，真实系统版本只有 hdc 读得到。
       这里给开鸿记录补一个 real 字段（不改自报值），页面上「自报 / 实机」两个口径都看得到。 */
    let hdcReal = null;
    try { if (DEV_MODE) hdcReal = hapPush.realInfoSync(); } catch (e) { hdcReal = null; }
    if (hdcReal && hdcReal.ok) {
      for (const k of Object.keys(real)) {
        if (String(real[k] && real[k].family || '') === 'kaihongos') real[k].real = hdcReal;
      }
    }
    const realCount = Number(l.summary && l.summary.devices);
    /* 1.7.206：支持分页。台账设备一多，前端一次渲染几千行会明显卡；
       不传 limit 时仍返回全量，老调用方零改动。 */
    const allKeys = Object.keys(real);
    const limRaw = Number(u.searchParams.get('limit'));
    const lim = Number.isFinite(limRaw) && limRaw > 0 ? Math.min(500, Math.floor(limRaw)) : 0;
    const offRaw = Number(u.searchParams.get('offset'));
    const off = Number.isFinite(offRaw) && offRaw > 0 ? Math.floor(offRaw) : 0;
    let page = real;
    if (lim > 0) {
      page = {};
      for (const k of allKeys.slice(off, off + lim)) page[k] = real[k];
    }
    send(res, 200, {
      ok: true,
      devices: page,
      profiles: all,
      byModel: l.byModel || {},
      total: allKeys.length,
      offset: off,
      limit: lim || allKeys.length,
      hasMore: lim > 0 ? (off + lim < allKeys.length) : false,
      deviceCount: Number.isFinite(realCount) && realCount >= 0 ? realCount : allKeys.length,
      deviceProfiles: allKeys.length,
      activeDevices: Number(l.summary && l.summary.activeDevices) || realCount || 0,
      summary: l.summary || null, followAllOSVersions: true, auto: true
    });
    return;
  }
  /* 1.7.206：按设备类型一键修复。
     这里说的「修复」不是往客户机器里塞东西，而是中枢按当前硬件重算整套策略并标记下发——
     客户下次上报（或下次拉清单）就拿到新策略，不需要人工逐台点。
     支持 target = all / windows / kaihongos / android / macos / linux / 具体 deviceId。 */
  if (u.pathname === '/api/devices/repair' && req.method === 'POST') {
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      const target = String(p.target || 'all').trim();
      try {
        /* 重算一遍全量剖面：compat/fixes/档位都按「当前探测到的硬件」重新判定 */
        const r = deviceOptimizer.run({ dryRun: false }) || {};
        const profiles = r.profiles || {};
        const hit = [];
        for (const k of Object.keys(profiles)) {
          const d = profiles[k];
          if (!d || d.baselineOnly || !d.realClient) continue;
          const okTarget = target === 'all'
            || target === d.family
            || target === d.deviceId;
          if (!okTarget) continue;
          hit.push({
            key: k,
            deviceId: d.deviceId || null,
            family: d.family, familyLabel: d.familyLabel,
            model: [d.vendor, d.model].filter(Boolean).join(' ') || null,
            osVersion: d.osVersion,
            cpuTier: d.cpuTier || null, cpuTierLabel: d.cpuTierLabel || null,
            gpuTier: d.gpuTier || null, gpuTierLabel: d.gpuTierLabel || null,
            memTier: d.memTier || null,
            fixIds: (d.fixes || []).map(f => f.id),
            fixes: d.fixes || [],
            notes: (d.compat && d.compat.notes) || [],
            worker: !!(d.compat && d.compat.worker),
            concurrency: (d.compat && d.compat.concurrency) || null,
            needUpdate: !!(d.update && d.update.available)
          });
        }
        send(res, 200, {
          ok: true, target,
          scanned: Object.keys(profiles).length,
          repaired: hit.length,
          actions: hit,
          summary: r.summary || null,
          note: hit.length
            ? '已按当前硬件重算策略并标记下发，客户下次上报或拉清单即生效（无需进客户机器操作）'
            : '该目标下没有需要重算的真实设备（基线模板不算设备）'
        });
      } catch (e) {
        send(res, 500, { ok: false, error: '重算失败：' + String(e && e.message || e) });
      }
    });
    return;
  }
  /* 开鸿设备一键推送升级（电脑端 hdc 覆盖安装 HAP）：仅开发端可用 */
  if (u.pathname === '/api/devices/hap-push/info' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, hapPush.info()); } catch (e) { send(res, 500, { ok: false, error: '读取推送信息失败：' + String(e && e.message || e) }); }
    return;
  }
  if (u.pathname === '/api/devices/hap-push/status' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const j = hapPush.getJob(u.searchParams.get('id') || '');
    send(res, 200, { ok: true, job: j });
    return;
  }
  if (u.pathname === '/api/devices/hap-push' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try {
        const r = hapPush.startPush({ ip: p.ip, mode: p.mode || 'customer', hap: p.hap });
        send(res, r.ok ? 200 : 400, r);
      } catch (e) { send(res, 500, { ok: false, error: '推送启动失败：' + String(e && e.message || e) }); }
    });
    return;
  }
  /* 设备端自助安装（1.7.162）：开鸿系统没有 HAP 安装器、三方应用也拿不到安装权限，
     设备把包下下来校验完之后，只能求中枢用 hdc 把它推回去。
     只认局域网来源、只装到请求方自己的 IP 上，公网一律拒绝；口令由上面的统一校验把关。 */
  if (u.pathname === '/api/upgrade/install-self' && req.method === 'POST') {
    if (_funnel || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(_ra)) {
      send(res, 403, { ok: false, error: '只允许局域网设备请求安装' });
      return;
    }
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      const bundle = String(p.bundle || '');
      const mode = bundle.indexOf('.dev') > 0 ? 'dev' : 'customer';
      try {
        const r = hapPush.startPush({ ip: _ra, mode: mode });
        send(res, r.ok ? 200 : 409, Object.assign({ ip: _ra, mode: mode }, r));
      } catch (e) {
        send(res, 500, { ok: false, error: '推送启动失败：' + String(e && e.message || e) });
      }
    });
    return;
  }
  /* 鸿媒体 0.1（1.7.199）：本地片源探测与转码队列。
     场景：客户下到的 MKV / HEVC 双端放不了，转成 MP4(H.264) 或 HLS 就能直接播；
     没装 ffmpeg 时 status 里 found=false 并给出安装位置，前端据此只显示「未安装」，不让客户白等。 */
  if (u.pathname === '/api/media/status' && req.method === 'GET') {
    send(res, 200, media.status());
    return;
  }
  if (u.pathname === '/api/media/probe' && req.method === 'POST') {
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try { send(res, 200, media.probe(p.path)); }
      catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/media/transcode' && req.method === 'POST') {
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try {
        const r = media.enqueue({ path: p.path, mode: p.mode, name: p.name, crf: p.crf });
        send(res, r.ok ? 200 : 400, r);
      } catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/media/cancel' && req.method === 'POST') {
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try {
        const r = media.cancel(p.id);
        send(res, r.ok ? 200 : 400, r);
      } catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/media/install' && req.method === 'POST') {
    /* 一键装 ffmpeg：客户机上没有二进制时，「鸿媒体」就是空壳。
       只下官方静态包（国内镜像），装完立刻 -version 校验，进度走 /api/media/status 的 install 字段。 */
    try { send(res, 200, media.startInstall()); }
    catch (e) { send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/api/media/set' && req.method === 'POST') {
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try {
        if (p.out) { send(res, 200, media.setOut(p.out)); return; }
        send(res, 200, media.setBins(p.ffmpeg, p.ffprobe));
      } catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/media/file' && (req.method === 'GET' || req.method === 'HEAD')) {
    const f = media.download(u.searchParams.get('name') || '');
    if (!f) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const headOnly = req.method === 'HEAD';
    try {
      const st = fs.statSync(f);
      const common = {
        'Content-Type': /\.m3u8$/i.test(f) ? 'application/vnd.apple.mpegurl'
          : (/\.ts$/i.test(f) ? 'video/mp2t' : (/\.mp4$/i.test(f) ? 'video/mp4' : 'application/octet-stream')),
        'Cache-Control': 'no-cache',
        'Accept-Ranges': 'bytes'
      };
      const range = String(req.headers.range || '');
      const m = range.match(/bytes=(\d*)-(\d*)/);
      if (m) {
        let start = m[1] ? Number(m[1]) : 0;
        let end = m[2] ? Number(m[2]) : st.size - 1;
        if (start > end || start >= st.size) { send(res, 416, { ok: false, error: 'range' }); return; }
        if (end >= st.size) end = st.size - 1;
        res.writeHead(206, Object.assign({}, common, {
          'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
          'Content-Length': end - start + 1
        }));
        if (headOnly) { res.end(); return; }
        fs.createReadStream(f, { start: start, end: end }).pipe(res);
        return;
      }
      res.writeHead(200, Object.assign({}, common, { 'Content-Length': st.size }));
      if (headOnly) { res.end(); return; }
      fs.createReadStream(f).pipe(res);
    } catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }
  /* 设备侧轮询安装进度：只回阶段文字与状态，不暴露任务内部细节 */
  if (u.pathname === '/api/upgrade/install-status' && req.method === 'GET') {
    const j = hapPush.getJob(u.searchParams.get('id') || '');
    if (!j) { send(res, 404, { ok: false, error: '没有这个安装任务' }); return; }
    const steps = (j.steps || []).slice(-6).map((s) => String(s.text || ''));
    const last = steps.length ? steps[steps.length - 1] : '';
    send(res, 200, { ok: true, state: j.state, step: last, steps: steps, finishedAt: j.finishedAt || 0 });
    return;
  }
  /* 开鸿设备远程排障：一键截屏 + 抓 App 日志（仅开发端可用） */
  if (u.pathname === '/api/devices/diag-capture/status' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const j = hapPush.getDiagJob(u.searchParams.get('id') || '');
    send(res, 200, { ok: true, job: j });
    return;
  }
  if (u.pathname === '/api/devices/diag-capture' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try {
        const r = hapPush.startDiag({ ip: p.ip });
        send(res, r.ok ? 200 : 400, r);
      } catch (e) { send(res, 500, { ok: false, error: '排障启动失败：' + String(e && e.message || e) }); }
    });
    return;
  }
  /* 1.7.154 一键诊断包：截屏 + 两包日志 + 版本/设备信息 → zip（仅开发端可用） */
  if (u.pathname === '/api/devices/diag-pack/download' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const name = String(u.searchParams.get('name') || '');
    if (!/^diag-[0-9.]+-\d{8}-\d{6}\.zip$/.test(name)) { send(res, 400, { ok: false, error: 'bad name' }); return; }
    const fp = path.join(DATA_DIR, 'diag-packs', name);
    if (!fs.existsSync(fp)) { send(res, 404, { ok: false, error: '诊断包不存在或已被清理' }); return; }
    try {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(fp).size,
        'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store' });
      fs.createReadStream(fp).pipe(res);
    } catch (e) { try { res.end(); } catch (e2) {} }
    return;
  }
  if (u.pathname === '/api/devices/diag-pack' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) {} }
      (async () => {
        try {
          const r = await hapPush.createDiagPack({ ip: p.ip });
          r.downloadUrl = '/api/devices/diag-pack/download?name=' + encodeURIComponent(r.name);
          send(res, 200, r);
        } catch (e) { send(res, 400, { ok: false, error: String(e && e.message || e) }); }
      })();
    });
    return;
  }
  /* 配对码（免手填口令接入）：设备端申请/查询免口令，面板查看/允许仅开发端 */
  if (u.pathname === '/api/pair/request' && req.method === 'POST') {
    cors(res);
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) {} }
      const ip = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
      try { send(res, 200, pairCode.create({ name: p.name, ip: ip })); }
      catch (e) { send(res, 500, { ok: false, error: '生成配对码失败：' + String(e && e.message || e) }); }
    });
    return;
  }
  if (u.pathname === '/api/pair/status' && req.method === 'GET') {
    cors(res);
    try { send(res, 200, pairCode.status(u.searchParams.get('code') || '', ACCESS_TOKEN)); }
    catch (e) { send(res, 500, { ok: false, error: '查询配对码失败：' + String(e && e.message || e) }); }
    return;
  }
  if (u.pathname === '/api/pair/list' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    try { send(res, 200, { ok: true, items: pairCode.list(), tokenRequired: !!ACCESS_TOKEN }); }
    catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    return;
  }
  if (u.pathname === '/api/pair/approve' && req.method === 'POST') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    readBody(req, (body) => {
      let p = {};
      if (body) { try { p = JSON.parse(body) || {}; } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; } }
      try { const r = pairCode.approve(p.code || '', ACCESS_TOKEN); send(res, r.ok ? 200 : 400, r); }
      catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    return;
  }
  // 看板聚合：自动提取新功能 / 自动修 Bug / 批量下发 / 下发成品 / 功能快照
  if (u.pathname === '/api/flow' && req.method === 'GET') {
    let mining = null, bug = null;
    try { const h = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mined_features.json'), 'utf8')); if (Array.isArray(h)) mining = h[h.length - 1] || null; } catch (e) {}
    try { bug = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'latest_bugfix.json'), 'utf8')); } catch (e) {}
    send(res, 200, { ok: true, mining: mining, batch: batchManifest(), delivery: deliveryManifest(),
      deviceOptimization: deviceOptimizer.latest(), bugfix: bug, features: featureStamp() });
    return;
  }

  if (u.pathname === '/api/features' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const op = p.op || 'add';
      let list = readFeatures();
      try {
        if (op === 'add') {
          const f = normalizeFeature(p.feature);
          if (!f) { send(res, 400, { ok: false, error: 'feature 字段缺失' }); return; }
          if (list.some((x) => x.id === f.id)) { send(res, 409, { ok: false, error: 'id 已存在：' + f.id }); return; }
          list.push(f);
        } else if (op === 'update') {
          const f = normalizeFeature(p.feature); const id = p.id || (f && f.id);
          const i = list.findIndex((x) => x.id === id);
          if (i < 0) { send(res, 404, { ok: false, error: '功能不存在：' + id }); return; }
          list[i] = Object.assign({}, list[i], f, { id: id });
        } else if (op === 'remove') {
          const i = list.findIndex((x) => x.id === p.id);
          if (i < 0) { send(res, 404, { ok: false, error: '功能不存在：' + p.id }); return; }
          list.splice(i, 1);
        } else if (op === 'toggle') {
          const i = list.findIndex((x) => x.id === p.id);
          if (i < 0) { send(res, 404, { ok: false, error: '功能不存在：' + p.id }); return; }
          list[i].enabled = !(list[i].enabled === true);
        } else if (op === 'import') {
          if (!Array.isArray(p.features)) { send(res, 400, { ok: false, error: 'features 需为数组' }); return; }
          const arr = p.features.map(normalizeFeature).filter(Boolean);
          const map = {}; list.forEach((x) => { map[x.id] = x; });
          arr.forEach((x) => { map[x.id] = map[x.id] ? Object.assign({}, map[x.id], x) : x; });
          list = Object.keys(map).map((k) => map[k]);
        } else { send(res, 400, { ok: false, error: '未知 op：' + op }); return; }
        if (!writeFeatures(list)) { send(res, 500, { ok: false, error: '写入功能清单失败（磁盘只读？）' }); return; }
        devops.audit('features.' + op, { target: clip(p.id || (p.feature && p.feature.id) || '', 80), detail: '共 ' + list.length + ' 项' });
        send(res, 200, { ok: true, count: list.length, features: list });
      } catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    return;
  }

  if (u.pathname === '/api/feature/run' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let p; try { p = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      const feats = readFeatures();
      const f = feats.find((x) => x.id === String(p.id || ''));
      if (!f) { send(res, 404, { ok: false, error: '功能不存在' }); return; }
      if (f.enabled === false) { send(res, 400, { ok: false, error: '功能已停用' }); return; }
      const a = f.action || 'open';
      if (a === 'open') { send(res, 200, { ok: true, action: 'open', url: f.url }); return; }
      if (a.indexOf('builtin:') === 0) { send(res, 200, { ok: true, action: 'builtin', name: a }); return; }
      if (a === 'script') {
        const cmd = f.cmd || '';
        if (!cmd) { send(res, 400, { ok: false, error: '未配置命令' }); return; }
        let out = '', err = '', done = false;
        const child = spawn(cmd, { shell: true, cwd: process.cwd() });
        const timer = setTimeout(() => { try { child.kill(); } catch (e) {} finish({ ok: false, error: '命令超时（>60s）' }); }, 60000);
        const finish = (r) => { if (done) return; done = true; try { clearTimeout(timer); } catch (e) {} devops.audit('feature.run', { target: f.id, result: r.ok ? 'ok' : 'fail', detail: 'script / 退出码 ' + r.code }); send(res, r.ok ? 200 : 500, r); };
        if (child.stdout) child.stdout.on('data', (d) => { out += d.toString(); });
        if (child.stderr) child.stderr.on('data', (d) => { err += d.toString(); });
        child.on('error', (e) => finish({ ok: false, error: '启动失败：' + (e && e.message || e) }));
        child.on('close', (code) => finish({ ok: code === 0, code: code, stdout: out.slice(0, 4000), stderr: err.slice(0, 2000) }));
        return;
      }
      if (a === 'webhook') {
        const url = f.url || '';
        if (!url) { send(res, 400, { ok: false, error: '未配置接口地址' }); return; }
        let uu; try { uu = new URL(url); } catch (e) { send(res, 400, { ok: false, error: '接口地址非法' }); return; }
        const payload = f.payload ? JSON.stringify(f.payload) : '{}';
        const lib = uu.protocol === 'https:' ? require('https') : require('http');
        const req2 = lib.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (resp) => {
          let d = ''; resp.on('data', (c) => { d += c.toString(); });
          resp.on('end', () => { devops.audit('feature.run', { target: f.id, result: resp.statusCode < 400 ? 'ok' : 'fail', detail: 'webhook HTTP ' + resp.statusCode }); send(res, 200, { ok: true, status: resp.statusCode, body: d.slice(0, 2000) }); });
        });
        req2.on('error', (e) => send(res, 500, { ok: false, error: '请求失败：' + (e && e.message || e) }));
        req2.write(payload); req2.end();
        return;
      }
      send(res, 400, { ok: false, error: '未知动作：' + a });
    });
    return;
  }

  if (u.pathname === '/api/reports' && req.method === 'GET') {
    const limit = Math.min(200, Math.max(1, Number(u.searchParams.get('limit') || 60)));
    /* 1.7.163：支持按设备查看 —— ?deviceId=kh-xxx / ?safe=1 只看进过安全模式的机器 / ?days=N 近 N 天 */
    const dev = String(u.searchParams.get('deviceId') || '').trim();
    const onlySafe = u.searchParams.get('safe') === '1';
    const days = Math.max(0, Math.min(365, Number(u.searchParams.get('days') || 0)));
    let list = reports.slice();
    if (dev) list = list.filter((x) => x.deviceId === dev || String(x.device || '').indexOf(dev) >= 0);
    if (onlySafe) list = list.filter((x) => !!x.safeMode);
    if (days > 0) { const t0 = Date.now() - days * 86400000; list = list.filter((x) => Number(x.receivedAt || 0) >= t0); }
    /* 设备汇总：每台最后上报的版本 / 硬件 / 是否安全模式。客户报「我这台卡」时按 deviceId 一眼定位。 */
    const byDev = new Map();
    for (const x of reports) {
      const k = x.deviceId || '?';
      const cur = byDev.get(k);
      const at = Number(x.receivedAt || 0);
      if (!cur) {
        byDev.set(k, { deviceId: k, device: x.device || '', version: x.version || '', lastAt: at, n: 1, safeMode: !!x.safeMode, hw: x.hw || null, codec: x.codec || null });
      } else {
        cur.n += 1;
        if (at > cur.lastAt) {
          cur.lastAt = at; cur.version = x.version || cur.version; cur.device = x.device || cur.device;
          cur.safeMode = !!x.safeMode; cur.hw = x.hw || cur.hw; cur.codec = x.codec || cur.codec;
        }
      }
    }
    /* 1.7.171 同机归并：同一台机器重装/换版本会留下多个 deviceId；按硬件签名（型号|核数|内存|屏幕|系统家族）
       把同签名的旧 ID 归到最新那台名下（aliases），页面显示「同机多 ID ×N」，清除时一把清掉。 */
    const hwKeyOf = function (d) {
      const h = d.hw || {};
      const sig = [h.model || '', h.cores || '', h.memGB || '', h.screen || ''].join('|');
      if (sig === '|||') return '';
      const fam = /harmony|kaihong|openharmony/i.test(String(d.device || '')) ? 'k' : 'w';
      /* 带客户备注的设备不跨备注归并：两台同型号电脑如果分别起了不同的客户名，就是两家人，不能合成一台 */
      const note = String(notesMap[d.deviceId] || '');
      return fam + ':' + sig + (note ? '|n:' + note : '');
    };
    const allDevs = [...byDev.values()].sort((a, b) => b.lastAt - a.lastAt);
    let notesMap = {};
    try { notesMap = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'device-notes.json'), 'utf8')) || {}; } catch (e) {}
    const grp = {};
    for (const d of allDevs) {
      d.aliases = [];
      const k = hwKeyOf(d);
      if (!k) continue;
      if (!grp[k]) grp[k] = d; else { grp[k].aliases.push(d.deviceId); d.aliasOf = grp[k].deviceId; }
    }
    /* 被归并的旧 ID 不单独占一行，挂在主 ID 的 aliases 里；1.7.172 附在线状态（10 分钟内有上报算在线） */
    const _nowMs = Date.now();
    /* 1.7.206：台账原来硬截 120 台，超过就看不见。改成可翻页（dlimit/doffset，默认 500，上限 5000），
       并回传总数与是否还有下一页；老调用不带参数时拿到的台数只多不少，不影响现有前端。 */
    const _devRows = allDevs.filter((d) => !d.aliasOf);
    const _dLimit = Math.min(5000, Math.max(1, Number(u.searchParams.get('dlimit') || 500) || 500));
    const _dOffset = Math.max(0, Number(u.searchParams.get('doffset') || 0) || 0);
    const devices = _devRows.slice(_dOffset, _dOffset + _dLimit).map((d) => {
      const offMin = Math.max(0, Math.floor((_nowMs - (Number(d.lastAt) || 0)) / 60000));
      /* 1.7.206：台账每行补 CPU / 显卡档。按真实核数与显卡名判定，探不到就标「未知（走安全档）」，
         不靠内存档猜——同一 high 档里核显和独显解码能力差几倍，客户报「卡」时要一眼分得清。 */
      let tiers = {};
      try {
        const src = { hw: d.hw || null, cores: (d.hw && d.hw.cores) || 0, cpu: (d.hw && d.hw.cpu) || null };
        const ct = deviceOptimizer.cpuTier(src);
        const gt = deviceOptimizer.gpuTier(src);
        tiers = {
          cpuTier: ct, cpuTierLabel: deviceOptimizer.CPU_TIER_LABEL[ct] || ct,
          gpuTier: gt, gpuTierLabel: deviceOptimizer.GPU_TIER_LABEL[gt] || gt
        };
      } catch (e) { /* 档位判定失败不影响台账本身 */ }
      return Object.assign({}, d, { online: offMin < 10, offlineMin: offMin }, tiers);
    });
    send(res, 200, { ok: true, stats: stats(), total: reports.length, filtered: list.length, devices, reports: list.slice(-limit).reverse() });
    return;
  }

  if (u.pathname === '/api/report' && req.method === 'POST') {
    const ip = (req.socket && req.socket.remoteAddress) || '';
    if (limited(ip)) { send(res, 429, { ok: false, error: 'rate limited' }); return; }
    if (REPORT_TOKEN && req.headers['x-kh-token'] !== REPORT_TOKEN) { send(res, 401, { ok: false, error: 'invalid token' }); return; }
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let r; try { r = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      if (!r || r.schema !== 1 || r.app !== 'HongHubMovie' || !Array.isArray(r.issues)) { send(res, 400, { ok: false, error: 'bad payload' }); return; }
      const rec = cleanReport(r);
      if (reports.some((x) => x.id === rec.id)) { send(res, 200, { ok: true, duplicate: true, id: rec.id }); return; }
      reports.push(rec);
      if (reports.length > MAX_KEEP) reports.splice(0, reports.length - MAX_KEEP);
      if (writable) fs.appendFile(reportsFileFor(rec.receivedAt), JSON.stringify(rec) + '\n', (e) => { if (e) writable = false; });
      pruneReportsFiles();
      /* 1.7.145：客户端第一现场直接进告警池。以前只在「跨设备≥30 或次数≥500」时才响，
         单台客户出错永远看不见。这里只取 error/fatal，warn/info 留在面板里，避免刷屏。 */
      try {
        const ac = require('./alerts-center');
        const errs = (rec.issues || []).filter(function (i) {
          const sv = String((i && i.sev) || '').toLowerCase();
          return sv === 'error' || sv === 'fatal';
        });
        if (errs.length) {
          ac.push(errs.slice(0, 5).map(function (i) {
            return {
              level: 'warn',
              code: 'client-' + String(i.code || i.kind || 'err').slice(0, 24),
              detail: String(rec.device || rec.deviceId || '?').slice(0, 60) + ' · ' + String(i.msg || '').slice(0, 110),
              lastAt: Number(i.lastTs || rec.receivedAt || Date.now()),
              source: 'client'
            };
          }));
        }
      } catch (e) {}
      /* 上报即入告警中心：同一指纹跨设备超阈值（设备≥30 或次数≥500）时，Webhook 才会真的响 */
      try {
        const as = (stats().alerts || []);
        if (as.length) require('./alerts-center').push(as.map((a) => ({
          level: a.level, code: a.code, detail: a.detail, lastAt: a.lastSeen, source: 'report'
        })));
      } catch (e) {}
      send(res, 200, { ok: true, id: rec.id, stored: reports.length });
    });
    return;
  }

  if (u.pathname === '/api/fix' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    const t0 = Date.now();
    runFix((out) => {
      out.elapsedMs = Date.now() - t0;
      devops.audit('selfheal.run', { result: out.ok ? 'ok' : 'fail', detail: out.ok ? ('源清单 v' + out.v + ' / 通道 ' + out.channels) : String(out.error || '') });
      if (out.ok && out.v) { try { devops.snapshotSources(readManifest()); } catch (e) {} }
      send(res, out.ok ? 200 : 500, out);
    });
    return;
  }

  if (u.pathname === '/api/update-publish' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    const t0 = Date.now();
    updatePublish((out) => {
      out.elapsedMs = Date.now() - t0;
      devops.audit('update.publish', { result: out.ok ? 'ok' : 'fail', detail: out.ok ? ('v' + out.publish.versionName + ' / #' + out.publish.versionCode + ' / 源清单 v' + (out.update && out.update.v)) : String(out.error || '') });
      send(res, out.ok ? 200 : 500, out);
      /* 开发端专用：发布成功后把本机回装成新版（KH_AUTO_REINSTALL=1 才启用）。
         客户端不带这个开关，发布→自装闭环只在开发机上跑。 */
      if (out.ok && DEV_MODE && String(process.env.KH_AUTO_REINSTALL || '0') === '1') {
        const fp = resolveDownload('desktop-setup.exe');
        if (fp) {
          try {
            const child = spawn(fp, [], { detached: true, stdio: 'ignore' });
            child.on('error', (e) => console.error('[更新] 发布后自动回装失败', e && e.message));
            child.unref();
            console.log('[更新] 发布成功，已拉起本机回装：' + path.basename(fp));
          } catch (e) { console.error('[更新] 发布后自动回装异常', e && e.message); }
        } else {
          console.warn('[更新] 发布成功，但本机没有安装包，跳过回装（先 npm run pack）');
        }
      }
    });
    return;
  }

  // 自动更新落地：本地没有安装包时先从镜像站下载，校验通过再拉起安装向导
  // （非静默，仍需用户在向导里确认覆盖安装）
  if (u.pathname === '/api/update/install' && req.method === 'POST') {
    const ip = (req.socket && req.socket.remoteAddress) || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip)) {
      send(res, 403, { ok: false, error: '仅允许本机触发安装（安全限制）' });
      return;
    }
    readBody(req, (body) => {
      let p = {}; try { p = JSON.parse(body || '{}'); } catch (e) {}
      /* 指定版本 = 回滚安装：从归档取该版本成品，SHA256 校验后启动覆盖安装向导。
         归档文件在本机就直接用；不在本机但有下载地址则先下载再校验。 */
      const wantVer = String(p.version || '').trim();
      if (wantVer) {
        const idx = readReleaseIndex();
        const hit = (idx.versions || []).find(v => v.versionName === wantVer);
        if (!hit) {
          send(res, 404, { ok: false, error: '未找到该版本的归档产物（先 npm run archive）',
            available: (idx.versions || []).map(v => v.versionName) });
          return;
        }
        const d = hit.artifacts && hit.artifacts.desktop;
        const fp = archiveDesktopPath(hit);
        const extra = { source: 'archive', desktopSha256: (d && d.sha256) || null,
          desktopSize: (d && d.size) || 0, versionName: hit.versionName, versionCode: hit.versionCode || null,
          silent: !!p.silent };
        if (fp) { launchSetup(fp, res, extra); return; }
        const remoteUrl = releaseDownloadUrl(hit);
        if (remoteUrl) {
          const dest = path.join(UPDATES_DIR, 'desktop-setup-' + wantVer.replace(/[^\w.\-]/g, '') + '.exe');
          try { fs.mkdirSync(UPDATES_DIR, { recursive: true }); } catch (e0) {}
          console.log('[更新] 回滚：归档不在本机，下载 ' + remoteUrl);
          downloadToFile(remoteUrl, dest, (err) => {
            if (err) { send(res, 502, { ok: false, error: '下载归档包失败：' + (err.message || err) }); return; }
            extra.source = 'archive-download';
            launchSetup(dest, res, extra);
          });
          return;
        }
        send(res, 404, { ok: false, error: '该版本归档文件缺失，且清单里没有可用下载地址' });
        return;
      }
      const local = (String(process.env.KH_UPDATE_FORCE_REMOTE || '0') === '1') ? null : resolveDownload('desktop-setup.exe');
      if (local) {
        let localSha = null;
        try {
          const sf = local + '.sha256';
          if (fs.existsSync(sf)) localSha = String(fs.readFileSync(sf, 'utf8')).trim().split(/\s+/)[0] || null;
        } catch (e) { /* 无校验文件则按体积闸 */ }
        launchSetup(local, res, { source: 'local', desktopSha256: localSha, silent: !!p.silent });
        return;
      }
      if (String(process.env.KH_UPDATE_ALLOW_DOWNLOAD || '1') === '0') {
        send(res, 404, { ok: false, error: '本机没有安装包，且已禁用联网下载（KH_UPDATE_ALLOW_DOWNLOAD=0）' });
        return;
      }
      const man = manifestForInstall();
      const cands = installCandidates(man);
      if (!cands.length) {
        send(res, 404, { ok: false, error: '本机没有安装包，公网清单也没有可用的下载地址（' + MANUAL_DOWNLOAD_HINT });
        return;
      }
      console.log('[更新] 本机无安装包，按 ' + cands.length + ' 个候选源依次尝试，首个：' + cands[0].url);
      updateSources.tryDownloadAll(cands, {
        dir: UPDATES_DIR,
        download: (u2, dest, cb2) => downloadToFile(u2, dest, cb2)
      }, (err, hit) => {
        if (err) {
          console.error('[更新] 全部源失败：' + err.message + ' / ' + (err.attempts || []).map(a => a.label + ':' + a.error).join(' | '));
          send(res, 502, {
            ok: false,
            error: '所有更新源都没拿到可用安装包（已试 ' + cands.length + ' 个源，' + MANUAL_DOWNLOAD_HINT,
            attempts: err.attempts || [],
            candidates: cands.map(c => ({ label: c.label, url: c.url }))
          });
          return;
        }
        console.log('[更新] 下载完成 ' + hit.size + ' B，来源 ' + hit.from
          + (hit.attempts.length ? '（前 ' + hit.attempts.length + ' 个源失败）' : ''));
        launchSetup(hit.file, res, Object.assign({}, man || {}, {
          source: 'download:' + hit.from,
          desktopSha256: hit.sha256,          // 以实际落盘内容为准，清单缺失也能校验
          desktopSize: hit.size,
          attempts: hit.attempts,
          downloadFrom: hit.from,
          silent: !!p.silent
        }));
      });
    });
    return;
  }

  /* 安装包下载进度（#115）：只读，供前端轮询展示百分比；不回传片源内容与身份信息。 */
  if (u.pathname === '/api/update/progress' && req.method === 'GET') {
    const p = updateProgress;
    const percent = (p.total > 0 && p.received > 0) ? Math.min(99, Math.round(p.received / p.total * 100)) : 0;
    send(res, 200, { ok: true, state: p.state, received: p.received, total: p.total, percent, at: p.at });
    return;
  }

  if (u.pathname === '/api/automation' && req.method === 'GET') {
    const last = autoRuns.length ? autoRuns[autoRuns.length - 1] : null;
    send(res, 200, {
      ok: true, enabled: AUTO_RUN_ENABLED, mode: AUTO_GOVERN ? 'govern' : 'update',
      intervalHours: AUTO_RUN_HOUR === null ? (AUTO_RUN_INTERVAL_MS / 3600000) : null,
      hour: AUTO_RUN_HOUR, nextRunAt: nextRunAt,
      lastRun: last ? { startedAt: last.startedAt, finishedAt: last.finishedAt, ok: last.ok, result: last.result } : null,
      recent: autoRuns.slice(-12).reverse()
    });
    return;
  }

  if (u.pathname === '/api/automation/run' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    doAutoRun((rec) => {
      devops.audit('automation.run', { result: rec.ok ? 'ok' : 'fail', detail: '耗时 ' + Math.round((rec.finishedAt - rec.startedAt) / 1000) + 's' });
      send(res, rec.ok ? 200 : 500, { ok: rec.ok, startedAt: rec.startedAt, finishedAt: rec.finishedAt, result: rec.result });
    });
    return;
  }

  if (u.pathname === '/api/govern' && req.method === 'GET') {
    const last = governRuns.length ? governRuns[governRuns.length - 1] : null;
    let latest = null;
    try { if (fs.existsSync(LATEST_GOVERN_FILE)) latest = JSON.parse(fs.readFileSync(LATEST_GOVERN_FILE, 'utf8')); } catch (e) {}
    send(res, 200, {
      ok: true, enabled: AUTO_GOVERN,
      recent: governRuns.slice(-12).reverse(),
      lastRun: last ? { startedAt: last.startedAt, finishedAt: last.finishedAt, ok: last.ok, result: last.result } : null,
      finalProducts: latest,                                  // 接收所有最终成品：最近一次治理全部产出
      bugfix: latest ? (latest.bugfix || null) : null,        // 其中「自动修 Bug」一轮的完整结果
      suggestions: latest ? latest.suggestions : extractSuggestions(extractProblems()),
      feedback: feedbacks.slice(-12).reverse()               // 自动反馈通道（含深开鸿端回传）
    });
    return;
  }
  if (u.pathname === '/api/govern/run' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    runGovernance((rec) => {
      const r = rec.result || {};
      devops.audit('govern.run', { result: rec.ok ? 'ok' : 'fail', detail: '问题 ' + (r.problemsFound || 0) + ' / 优化剔除 ' + ((r.optimized && r.optimized.removed) || 0) + ' / 发布 ' + ((r.published && r.published.versionName) || '-') });
      try { devops.snapshotSources(readManifest()); } catch (e) {}
      try { devops.evaluateRollout(devops.trend(1, { top: stats().top }).totals); } catch (e) {}
      send(res, rec.ok ? 200 : 500, { ok: rec.ok, startedAt: rec.startedAt, finishedAt: rec.finishedAt, result: rec.result });
    });
    return;
  }

  // 自动修 Bug：查看最近一轮结果 / 立即体检（服务启动与定时巡检全自动运行，无需人工复核）
  if (u.pathname === '/api/bugfix' && req.method === 'GET') {
    let last = null;
    try { if (fs.existsSync(path.join(DATA_DIR, 'latest_bugfix.json'))) last = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'latest_bugfix.json'), 'utf8')); } catch (e) {}
    send(res, 200, { ok: true, lastRun: last });
    return;
  }
  if (u.pathname === '/api/bugfix/run' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    let out;
    try { out = bugfix.run(); } catch (e) { out = { ok: false, error: String(e && e.message || e), summary: { total: 0, fixed: 0, manual: 0, autoHandled: 0, unresolved: 1, verified: false, rounds: 0 } }; }
    devops.audit('bugfix.run', { result: out.ok ? 'ok' : 'fail', detail: '处置 ' + ((out.summary && out.summary.autoHandled) || 0) + ' / 人工 ' + ((out.summary && out.summary.manual) || 0) });
    send(res, out.ok ? 200 : 500, { ok: out.ok, startedAt: out.startedAt, finishedAt: out.finishedAt, result: out });
    return;
  }

  /* AI 自动修 Bug（开发端）：GET 看状态与上一轮明细；POST 真跑一轮（模型出补丁 → 安全闸 → 校验/还原）。 */
  if (u.pathname === '/api/aibugfix' && req.method === 'GET') {
    let st = { configured: aiBugfix.isConfigured(), last: null };
    try { st = aiBugfix.status(); } catch (e) {}
    send(res, 200, Object.assign({ ok: true }, st));
    return;
  }
  if (u.pathname === '/api/aibugfix/run' && req.method === 'POST') {
    if (FIX_TOKEN && req.headers['x-kh-fix-token'] !== FIX_TOKEN) { send(res, 401, { ok: false, error: 'invalid fix token' }); return; }
    aiBugfix.run({}).then((out) => {
      devops.audit('aibugfix.run', {
        result: out.ok ? 'ok' : 'fail',
        detail: '修 ' + ((out.summary && out.summary.fixed) || 0) + ' / 失败 ' + ((out.summary && out.summary.failed) || 0) + (out.configured ? '' : '（未配置模型）')
      });
      send(res, (out.ok || !out.configured) ? 200 : 500, { ok: out.ok, result: out });
    }).catch((e) => {
      send(res, 500, { ok: false, error: String(e && e.message || e) });
    });
    return;
  }

  if (u.pathname === '/api/feedback' && req.method === 'GET') {
    send(res, 200, { ok: true, feedback: feedbacks.slice(-30).reverse(), finalProducts: (function () { try { return fs.existsSync(LATEST_GOVERN_FILE) ? JSON.parse(fs.readFileSync(LATEST_GOVERN_FILE, 'utf8')) : null; } catch (e) { return null; } })() });
    return;
  }
  if (u.pathname === '/api/feedback' && req.method === 'POST') {
    readBody(req, (body) => {
      if (!body) { send(res, 413, { ok: false, error: 'empty or oversized body' }); return; }
      let r; try { r = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'bad json' }); return; }
      // 接收所有最终成品：深开鸿端回传其本机诊断/产物，中枢存为一条反馈并纳入治理
      const rec = autoFeedback(Object.assign({ type: 'device', device: clip(r.device, 140), at: Date.now() }, r.payload && typeof r.payload === 'object' ? r.payload : {}));
      send(res, 200, { ok: true, stored: feedbacks.length, id: rec ? (rec.at || Date.now()) : Date.now() });
    });
    return;
  }
  /* 对外下载页（/get）：客户拿包的入口，只露交付物，不露任何运维信息。
     公网只放行这一页和 /download/ 下的文件；看板、统计、发布仍只对内网。 */
  /* 1.7.161 开鸿装机指引：纯静态一页，散户在微信里点开也能看，不依赖脚本 */
  if ((u.pathname === '/hap-guide' || u.pathname === '/hap-guide/' || u.pathname === '/guide') && req.method === 'GET') {
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'hap-guide.html'), 'utf8'); } catch (e) { html = ''; }
    if (!html) { send(res, 500, { ok: false, error: 'hap-guide.html 缺失' }); return; }
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  if ((u.pathname === '/get' || u.pathname === '/get/') && req.method === 'GET') {
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'get.html'), 'utf8'); } catch (e) { html = ''; }
    if (!html) { send(res, 500, { ok: false, error: 'get.html 缺失' }); return; }
    const D = path.join(__dirname, '..', 'dist');
    /* 1.7.155 修复：公网下载页原来按“最新修改时间”挑包，开发端压缩包如果比客户包晚生成，
       就会被当成客户免安装包挂出去；安装包也会挑到 desktop-setup.exe 别名，导致哈希对不上。
       现在按版本清单优先挑正式命名的客户包，并排除「开发端」包；哈希读不到文件时用清单兜底。 */
    let M = {};
    try { M = JSON.parse(fs.readFileSync(path.join(D, 'remote-manifest.json'), 'utf8')) || {}; } catch (e) { M = {}; }
    if (!M.versionName) { try { const _rm = readManifest(); M.versionName = (_rm.release && _rm.release.latest && _rm.release.latest.versionName) || ''; } catch (e) {} }
    const pick = (prefName, re, bad) => {
      try {
        if (prefName && fs.existsSync(path.join(D, prefName)) && fs.statSync(path.join(D, prefName)).isFile()) return prefName;
        const names = fs.readdirSync(D).filter((n) => re.test(n) && !(bad && bad.test(n)) && fs.statSync(path.join(D, n)).isFile());
        names.sort((a, b) => fs.statSync(path.join(D, b)).mtimeMs - fs.statSync(path.join(D, a)).mtimeMs);
        return names[0] || '';
      } catch (e) { return ''; }
    };
    const info = (n, shaFallback) => {
      if (!n) return { name: '', url: '', size: '', sha: '' };
      let size = 0, sha = '';
      try { size = fs.statSync(path.join(D, n)).size; } catch (e) { size = 0; }
      const cands = [n + '.sha256', n.replace(/\.[^.]+$/, '') + '.sha256'];
      for (const c of cands) {
        try { sha = String(fs.readFileSync(path.join(D, c), 'utf8')).trim().split(/\s+/)[0] || ''; break; } catch (e) { /* 没有校验文件 */ }
      }
      if (!sha && shaFallback) sha = String(shaFallback);
      return { name: n, url: '/download/' + encodeURIComponent(n), size: size ? (size / 1048576).toFixed(1) + ' MB' : '', sha };
    };
    let ver = '';
    try { ver = (M.release && M.release.latest && M.release.latest.versionName) || M.versionName || ''; } catch (e) { ver = ''; }
    const setupName = pick(ver ? ('鸿汇影桌面版 Setup ' + ver + '.exe') : '', /^鸿汇影桌面版 Setup .*\.exe$/i, /开发端/i)
      || pick('', /Setup.*\.exe$/i, /开发端/i);
    const zipName = pick(ver ? ('鸿汇影免安装 ' + ver + '.zip') : '', /^鸿汇影免安装 .*\.zip$/i, /开发端/i)
      || pick('', /免安装.*\.zip$/i, /开发端/i);
    /* 1.7.160：HAP 只挂 dev 版（HongHubMovie.hap），store 版不外发。
       另外 /download/ 只服务 dist/client 目录，dist 根下的 hap 会 404，
       所以这里挑名字之后要能把文件交付出去才行。 */
    const hapName = pick('HongHubMovie.hap', /\.hap$/i, /开发端|-dev|-store|devtools|kaihongcinema/i);
    /* 1.7.191：对外体验版标识改由版本名单驱动（1.7.175/176 小范围验证后沿用同一策略；
       1.7.190/191 为当前体验版，收口正式稳定版时把对应版本从名单里去掉即可）。 */
    const EXP_VER = /^1\.7\.(17[56]|19[012])$/;
    const payload = {
      version: ver,
      experience: EXP_VER.test(ver),
      feedbackUntil: EXP_VER.test(ver) ? '12 月 25 日' : '',
      libCount: (function () { try { const s = vodLibrary.snapshot(); return Number(s.total) || 0; } catch (e) { return 0; } })(),
      setup: info(setupName, M.desktopSha256 || ''),
      zip: info(zipName, M.portableSha256 || ''),
      hap: info(hapName, M.hapSha256 || '')
    };
    html = html.replace('/*__DL__*/', 'window.DL = ' + JSON.stringify(payload) + ';');
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }

  /* 1.7.155 自有片源直链：server/data/vod-files/<name>.mp4|webm
     GET/HEAD + Range（播放器拖动进度必须 206）+ CORS，公网 Funnel 已在上方放行。 */
  if (u.pathname.indexOf('/vod-files/') === 0 && (req.method === 'GET' || req.method === 'HEAD')) {
    let file = '';
    try { file = decodeURIComponent(u.pathname.slice('/vod-files/'.length)); } catch (e) { file = ''; }
    if (!/^[A-Za-z0-9._-]+\.(mp4|webm)$/i.test(file) || file.indexOf('..') >= 0) {
      send(res, 404, { ok: false, error: 'not found' }); return;
    }
    const fp = path.join(__dirname, 'data', 'vod-files', path.basename(file));
    let st = null;
    try { st = fs.statSync(fp); if (!st.isFile()) st = null; } catch (e) {}
    if (!st) { send(res, 404, { ok: false, error: 'not found' }); return; }
    const ctype = /\.webm$/i.test(file) ? 'video/webm' : 'video/mp4';
    const headers = {
      'Content-Type': ctype,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400'
    };
    const rm = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (rm) {
      let start = rm[1] ? Number(rm[1]) : 0;
      let end = rm[2] ? Math.min(Number(rm[2]), st.size - 1) : st.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
        headers['Content-Range'] = 'bytes */' + st.size;
        res.writeHead(416, headers); res.end(); return;
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(fp, { start, end }).pipe(res);
      return;
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(fp).pipe(res);
    return;
  }

  if (u.pathname.indexOf('/download/') === 0) {
    const isArchive = u.pathname.indexOf('/download/archive/') === 0;
    let file;
    try { file = decodeURIComponent(path.basename(u.pathname)); }
    catch (e) { file = path.basename(u.pathname); }
    let archiveRest = '';
    if (isArchive) {
      try { archiveRest = decodeURIComponent(u.pathname.slice('/download/archive/'.length)); }
      catch (e) { archiveRest = ''; }
    }
    /* 公网只放行客户成品：安装包 / 免安装包 / 开鸿包，以及回滚用的客户版历史 Setup。
       开发端包（含"（开发端）"字样）、非客户版归档、运维产物一律按不存在处理，
       防止有人猜到文件名就把开发端拿走。本机与局域网不受此限。 */
    if (_funnel) {
      /* 1.7.176：回滚需要客户机能从公网取到历史客户版 Setup；
         只放行 <版本>/desktop-setup.exe、<版本>/鸿汇影桌面版 Setup x.y.z.exe 或单文件名同名客户包，
         且路径禁止 .. 与「开发端」。 */
      const archiveClientOk = isArchive
        && !/开发端/.test(archiveRest) && archiveRest.indexOf('..') < 0
        && (/^v\d+\.\d+\.\d+\/(desktop-setup\.exe|鸿汇影桌面版 Setup \d+\.\d+\.\d+\.exe)$/.test(archiveRest)
          || /^鸿汇影桌面版 Setup \d+\.\d+\.\d+\.exe$/.test(archiveRest));
      const okClient = isArchive ? archiveClientOk
        : (/^(desktop-setup(-x64|-arm64)?|portable)\.(exe|zip)$/i.test(file)
          || /^(HongHubMovie|honghub-harmony)\.hap$/i.test(file)
          || /^鸿汇影桌面版 Setup \d+\.\d+\.\d+(-arm64)?\.(exe|zip)$/i.test(file)
          || /^鸿汇影免安装 \d+\.\d+\.\d+(-arm64)?\.zip$/i.test(file));
      if (!okClient) { send(res, 404, { ok: false, error: 'not found' }); return; }
    }
    // 自动按架构选包：?arch=arm64 / ia32 优先取原生包，缺包时自动落到 x64 通用包
    const arch = String(u.searchParams.get('arch') || '').toLowerCase();
    if (!isArchive && /^(x64|ia32|arm64)$/.test(arch) && arch !== 'x64' && /setup.*\.exe$/i.test(file)) {
      let v = ''; try { v = readManifest().release.latest.versionName || ''; } catch (e) {}
      const cands = ['desktop-setup-' + arch + '.exe']
        .concat(v ? ['鸿汇影桌面版 Setup ' + v + '-' + arch + '.exe'] : []);
      const D = path.join(__dirname, '..', 'dist');
      const hit = cands.find(n => { try { return fs.statSync(path.join(D, n)).isFile(); } catch (e) { return false; } });
      if (hit) file = hit;
    }
    const fp = isArchive ? (function(){
      /* 支持 /download/archive/v<版本>/<文件> 精确取历史归档（同名 desktop-setup.exe 在多版本目录里不歧义） */
      let rest = '';
      try { rest = decodeURIComponent(u.pathname.slice('/download/archive/'.length)); } catch (e) { rest = ''; }
      if (rest.indexOf('..') >= 0 || path.isAbsolute(rest) || rest.indexOf('开发端') >= 0) return null;
      if (/^v\d+\.\d+\.\d+\//.test(rest)) {
        const p = path.join(__dirname, '..', 'dist', '_archive_public_versions', rest);
        try { if (fs.statSync(p).isFile()) return p; } catch (e) {}
        return null;
      }
      return findArchive(file);
    })() : resolveDownload(file);
    if (!fp) { send(res, 404, { ok: false, error: '安装包未生成（请先 npm run pack，或把安装包放到桌面）' }); return; }
    // 流式下发 + Range 断点续传：不把 77MB 安装包整包读进内存（低内存机器也能取包）
    const st = fs.statSync(fp);
    const headers = { 'Content-Type': 'application/octet-stream',
      /* 中文文件名不能直接进 HTTP 头：ASCII 回退名 + RFC 5987 filename* */
      'Content-Disposition': 'attachment; filename="' + file.replace(/[^\x20-\x7E]/g, '_').replace(/["\r\n]/g, '') + '"; filename*=UTF-8\'\'' + encodeURIComponent(file),
      'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' };
    const rm = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (rm) {
      let start = rm[1] ? Number(rm[1]) : 0;
      let end = rm[2] ? Math.min(Number(rm[2]), st.size - 1) : st.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
        headers['Content-Range'] = 'bytes */' + st.size;
        res.writeHead(416, headers); res.end(); return;
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      fs.createReadStream(fp, { start, end }).pipe(res);
      return;
    }
    headers['Content-Length'] = st.size;
    // HEAD 只用于验收探测，直接回响应头，不创建 77MB 读取流
    if (req.method === 'HEAD') { res.writeHead(200, headers); res.end(); return; }
    res.writeHead(200, headers);
    fs.createReadStream(fp).pipe(res);
    return;
  }

  /* 开发端自更新（1.7.83）：状态展示 + 触发检查。自更新模块在 electron 主进程里，
     server 不反向调用它，只读状态文件、写触发文件（模块 20 秒轮询一次）。 */
  if (u.pathname === '/admin/selfupdate' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    let html = '';
    try { html = fs.readFileSync(path.join(__dirname, 'selfupdate-admin.html'), 'utf8'); }
    catch (e) { send(res, 500, { ok: false, error: 'selfupdate-admin.html 缺失' }); return; }
    html = withAdminBack(html);
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
    return;
  }
  if (u.pathname === '/api/dev/selfupdate' && DEV_MODE) {
    const dataDir = path.join(__dirname, 'data');
    const statusFile = path.join(dataDir, 'dev-auto-update-status.json');
    const logFile = path.join(dataDir, 'dev-auto-update.log');
    const triggerFile = path.join(dataDir, 'dev-update.trigger');
    if (req.method === 'GET') {
      let status = {};
      try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')); }
      catch (e) { status = { current: '', lastMsg: '自更新状态文件还没生成（首次检查在启动 45 秒后）', searched: [] }; }
      status.root = path.dirname(__dirname);
      let logTail = '';
      try {
        const txt = fs.readFileSync(logFile, 'utf8');
        logTail = txt.split('\n').slice(-40).join('\n');
      } catch (e) { logTail = ''; }
      send(res, 200, { ok: true, status: status, logTail: logTail });
      return;
    }
    if (req.method === 'POST') {
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(triggerFile, new Date().toISOString());
        send(res, 200, { ok: true, note: '已写入触发文件，自更新模块 20 秒内响应' });
      } catch (e) {
        send(res, 500, { ok: false, error: '写触发文件失败：' + (e && e.message) });
      }
      return;
    }
  }
  if (u.pathname === '/api/dev/selfupdate/open' && DEV_MODE && req.method === 'POST') {
    // 开发端在本机跑：直接用 explorer 打开程序目录，省得用户自己找路径
    try {
      const { spawn } = require('child_process');
      spawn('explorer.exe', [path.dirname(__dirname)], { detached: true, stdio: 'ignore' }).unref();
      send(res, 200, { ok: true });
    } catch (e) {
      send(res, 500, { ok: false, error: '打开目录失败：' + (e && e.message) });
    }
    return;
  }

  /* 运维看板：仅开发端（KH_DEV_MODE=1）可见。客户成品的首页是影视页，不再是运维看板。 */
  /* 热补丁发布页：发补丁必须走「预览受影响设备 → 确认发布」，避免版本范围填错打全平台 */
  if (u.pathname === '/admin/hotpatch' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    cors(res);
    try {
      const html = require('fs').readFileSync(require('path').join(__dirname, 'hotpatch-admin.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) {
      send(res, 500, { ok: false, error: '读不到 hotpatch-admin.html：' + String((e && e.message) || e) });
    }
    return;
  }

  if (u.pathname === '/admin/ops' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    cors(res);
    try {
      const html = withAdminBack(require('fs').readFileSync(require('path').join(__dirname, 'ops-admin.html'), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) { send(res, 500, { ok: false, error: '读不到 ops-admin.html：' + String((e && e.message) || e) }); }
    return;
  }
  if (u.pathname === '/admin/ai-code' && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    cors(res);
    try {
      const html = withAdminBack(require('fs').readFileSync(require('path').join(__dirname, 'ai-code-admin.html'), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) { send(res, 500, { ok: false, error: '读不到 ai-code-admin.html：' + String((e && e.message) || e) }); }
    return;
  }

  if ((u.pathname === '/admin' || u.pathname === '/board') && req.method === 'GET') {
    if (!DEV_MODE) { send(res, 404, { ok: false, error: 'not found' }); return; }
    cors(res);
    // 看板右上角挂一个「功能追踪」入口，点进去看每版功能清单与增删
    const boardHtml = BOARD.indexOf('</body>') >= 0
      ? BOARD.replace('</body>', '<div style="position:fixed;right:14px;bottom:14px;z-index:9999;display:flex;gap:8px;overflow-x:auto;max-width:calc(100vw - 28px);padding:5px 6px;background:rgba(10,13,20,.72);border-radius:24px;backdrop-filter:blur(6px)">' +
          '<a href="/admin/build" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1F6FEB;color:#FFFFFF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #3B82F6">🚀 发版流水线</a>' +
          '<a href="/admin/alerts" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">🔔 告警中心</a>' +
          '<a href="/admin/release" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">📦 发布与运维</a>' +
          '<a href="/admin/metrics" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">📈 数据与体积</a>' +
          '<a href="/admin/home" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#0F3B2B;color:#BFEFD4;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #1E6B4E">🏠 总目录</a>' +
          '<a href="/admin/quality" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#123B3B;color:#B8F0F0;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #1F6B6B">✅ 质量门禁</a>' +
          '<a href="/admin/insights" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">📊 维护决策</a>' +
          '<a href="/admin/features" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">🧩 功能追踪</a>' +
          '<a href="/admin/extras" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">🧩 开关台</a>' +
          '<a href="/admin/devices" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
          'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
          'border:1px solid #2A4E77">📱 设备能力表</a>' +
'<a href="/admin/catalog" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
'border:1px solid #2A4E77">🗂 站点目录</a>' +
'<a href="/admin/sites" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
'background:#1B3A5B;color:#CFE3FF;text-decoration:none;font:13px/1.4 sans-serif;' +
'border:1px solid #2A4E77">🌐 站点管理</a>' +
'<a href="/admin/selfupdate" style="flex:0 0 auto;white-space:nowrap;display:inline-block;padding:7px 14px;border-radius:18px;' +
'background:#123B2B;color:#BFF0CE;text-decoration:none;font:13px/1.4 sans-serif;' +
'border:1px solid #1F6B4B">🔄 自更新</a></div></body>')
      : BOARD;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(boardHtml) });
    res.end(boardHtml);
    return;
  }

  if (req.method === 'GET') { serveStatic(res, u, req); return; }
  send(res, 404, { ok: false, error: 'not found' });
}

/* 绑定非回环地址时必须带口令：首次启动生成一份并落盘，避免整个局域网无口令访问中枢 */
function genAccessToken() {
  // 12 位 Base32（去掉 0/O/1/I 这类易混字符），四四分组，设备上照着敲不会错
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const b = crypto.randomBytes(12);
  for (let i = 0; i < 12; i++) s += A[b[i] % A.length];
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12);
}
function ensureAccessToken() {
  if (ACCESS_TOKEN || HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost') return;
  const f = path.join(DATA_DIR, 'access-token.txt');
  try { if (fs.existsSync(f)) ACCESS_TOKEN = fs.readFileSync(f, 'utf8').trim(); } catch (e) {}
  if (!ACCESS_TOKEN) {
    ACCESS_TOKEN = genAccessToken();
    try { fs.writeFileSync(f, ACCESS_TOKEN + '\n'); } catch (e) {}
  }
  console.log('[HongHub-Desktop] 局域网模式：访问口令 ' + ACCESS_TOKEN + '（文件 ' + f + '，可用 KH_ACCESS_TOKEN 覆盖）');
}
ensureAccessToken();

const server = http.createServer((req, res) => {
  try {
    handleRequest(req, res);
  } catch (e) {
    try { console.error('[request-error] ' + (e && e.stack || e)); } catch (_) {}
    try {
      if (!res.headersSent) send(res, 500, { ok: false, error: 'internal error' });
      else res.end();
    } catch (_) {}
  }
});
// 进程级兜底：异步回调里的意外错误只写日志，不让服务退出（客户端不能因一次异常白屏）
process.on('uncaughtException', function (e) { try { console.error('[uncaughtException] ' + (e && e.stack || e)); } catch (_) {} });
process.on('unhandledRejection', function (e) { try { console.error('[unhandledRejection] ' + (e && e.stack || e)); } catch (_) {} });

/* ---------------- 每日体检报告：每天 09:10 汇总一次，写 data/health-daily.jsonl（保留 30 份） ----------------
   汇总源健康、设备上报、崩溃/问题数、下发队列、当前版本与磁盘内存水位，开发端一眼看清昨天到底怎么样。
   只在本机落盘，不外呼；客户包同样可跑（无开发端权限要求）。 */
const DAILY_FILE = path.join(__dirname, 'data', 'health-daily.jsonl');
function buildDailyReport() {
  const r = { at: new Date().toISOString(), schema: 1 };
  try {
    const s = stats();
    r.devices = Object.keys(s.devices || {}).length;
    r.issues = Number(s.issues) || 0;
    r.reports24h = Number(s.last24) || 0;
  } catch (e) {}
  try {
    const snap = devops.snapshotSources(readManifest());
    r.sources = { ok: Number(snap.ok) || 0, total: Number(snap.total) || 0 };
  } catch (e) {}
  try {
    const q = deviceQueue.list(200);
    r.queuePending = (q.items || []).filter(function (x) { return x && x.state !== 'done' && x.state !== 'expired'; }).length;
  } catch (e) {}
  try {
    const idx = readReleaseIndex();
    r.latest = idx.latest || null;
    r.archived = (idx.versions || []).length;
  } catch (e) {}
  try {
    const h = healthMonitor.snapshot();
    r.diskFreeMB = Math.round(Number(h.diskFreeMB) || 0);
    r.memUsedPct = h.mem ? Number(h.mem.usedPct) : null;
    r.healthy = !!h.healthy;
  } catch (e) {}
  return r;
}
function writeDailyReport() {
  const rec = buildDailyReport();
  try {
    fs.mkdirSync(path.dirname(DAILY_FILE), { recursive: true });
    fs.appendFileSync(DAILY_FILE, JSON.stringify(rec) + '\n', 'utf8');
    /* 只留最近 30 份 */
    const lines = fs.readFileSync(DAILY_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    if (lines.length > 30) fs.writeFileSync(DAILY_FILE, lines.slice(-30).join('\n') + '\n', 'utf8');
    devops.audit('health.daily', { detail: '源 ' + (rec.sources ? rec.sources.ok + '/' + rec.sources.total : '?') + ' / 设备 ' + rec.devices });
  } catch (e) { console.warn('[体检报告] 写入失败：' + (e && e.message || e)); }
  return rec;
}
function scheduleDailyReport() {
  const next = new Date();
  next.setHours(9, 10, 0, 0);
  if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
  const t = setTimeout(function () {
    writeDailyReport();
    const iv = setInterval(writeDailyReport, 24 * 60 * 60 * 1000);
    if (iv.unref) iv.unref();
  }, next.getTime() - Date.now());
  if (t.unref) t.unref();
  console.log('[HongHub-Desktop] 每日体检报告已排期：下次 ' + next.toLocaleString('zh-CN', { hour12: false }));
}
/* ---------------- 分集回捞：每天 04:20 跑一次 ----------------
   背景（1.7.158o）：片库 1737 条没有 eps。回源站抽查 4 条发现 vod_play_url 本身就只有「第1集」，
   不是采集漏了分集，是这些剧还没更新。但剧会更新——今天只有 1 集的，下周可能就有 20 集。
   vod-backfill 的判据已改成按内容类型判断（剧集/短剧/动画/综艺 + 实际地址数），
   把它排成每日任务，新集就能自动进库，不用人工再跑一次。
   用子进程跑：最坏 900 条 × 网络请求，放主进程会卡事件循环。 */
const EPS_BACKFILL_LOG = path.join(__dirname, 'data', 'eps-backfill.log');
let epsBackfillRunning = false;
function runEpsBackfill(tag) {
  if (epsBackfillRunning) return { ok: false, reason: '上一轮还没跑完' };
  epsBackfillRunning = true;
  const t0 = Date.now();
  const stamp = new Date().toISOString();
  let out = '';
  try {
    const cp = require('child_process');
    const child = cp.spawn(process.execPath, [path.join(__dirname, 'vod-backfill.js'), '--only=eps', '--concurrency=4', '--timeout=8000'], {
      cwd: path.join(__dirname, '..'), windowsHide: true
    });
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => {
      epsBackfillRunning = false;
      const line = '[' + stamp + '] ' + (tag || '定时') + ' exit=' + code + ' ' + ((Date.now() - t0) / 1000).toFixed(0) + 's\n' + out.trim() + '\n';
      try {
        fs.mkdirSync(path.dirname(EPS_BACKFILL_LOG), { recursive: true });
        fs.appendFileSync(EPS_BACKFILL_LOG, line, 'utf8');
        const ls = fs.readFileSync(EPS_BACKFILL_LOG, 'utf8').split(/\r?\n/).filter(Boolean);
        if (ls.length > 400) fs.writeFileSync(EPS_BACKFILL_LOG, ls.slice(-400).join('\n') + '\n', 'utf8');
      } catch (e) {}
      try { devops.audit('vod.eps.backfill', { detail: 'exit ' + code + ' · ' + ((Date.now() - t0) / 1000).toFixed(0) + 's' }); } catch (e) {}
      console.log('[分集回捞] ' + (tag || '定时') + ' 结束 exit=' + code + ' 用时 ' + ((Date.now() - t0) / 1000).toFixed(0) + 's');
    });
    child.on('error', (e) => {
      epsBackfillRunning = false;
      console.warn('[分集回捞] 子进程启动失败：' + (e && e.message || e));
    });
    return { ok: true, started: stamp };
  } catch (e) {
    epsBackfillRunning = false;
    return { ok: false, reason: String(e && e.message || e) };
  }
}
function scheduleEpsBackfill() {
  const next = new Date();
  next.setHours(4, 20, 0, 0);
  if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
  const t = setTimeout(function () {
    runEpsBackfill('定时');
    const iv = setInterval(function () { runEpsBackfill('定时'); }, 24 * 60 * 60 * 1000);
    if (iv.unref) iv.unref();
  }, next.getTime() - Date.now());
  if (t.unref) t.unref();
  console.log('[HongHub-Desktop] 分集回捞已排期：下次 ' + next.toLocaleString('zh-CN', { hour12: false }));
}
function readDailyReports() {
  try {
    return fs.readFileSync(DAILY_FILE, 'utf8').split(/\r?\n/).filter(Boolean).map(function (l) { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

/* 1.7.198 下架补源排期：金牌这类站点拿不到直链，1 万多条片只能先标「待补源下架」。
   这里按片名去采集站反查同片（实测 6 条能补到 5 条），补到就换真 m3u8 上架。
   1.7.199：每轮 40 → 120 条（refillDisabled 内部已 3 路并发），一天约 5700 条，两天多能把剩余救完。 */
function scheduleRefill() {
  let busy = false;
  const run = function () {
    if (busy) return;
    try { if (require('./vod-collect').status().running) return; } catch (e) {}
    busy = true;
    Promise.resolve()
      .then(function () { return require('./vod-collect').refillDisabled(120); })
      .catch(function (e) { try { console.warn('[下架补源] 本轮失败：' + String((e && e.message) || e)); } catch (e2) {} })
      .then(function () { busy = false; });
  };
  const boot = setTimeout(run, 7 * 60 * 1000);
  if (boot.unref) boot.unref();
  const iv = setInterval(run, 30 * 60 * 1000);
  if (iv.unref) iv.unref();
  console.log('[下架补源] 已排期：每 30 分钟补 120 条（3 路并发，按片名反查采集站）');
}

server.listen(PORT, HOST, () => {
  console.log('[HongHub-Desktop] 服务已启动：http://' + HOST + ':' + PORT + ' （buildId=' + buildId() + '）');
  console.log('[HongHub-Desktop] writable=' + writable + ' reportToken=' + (!!REPORT_TOKEN) + ' fixToken=' + (!!FIX_TOKEN) + ' devMode=' + DEV_MODE);
  /* 1.7.158b 启动自检（ARM 那半）：x64 包被 ARM64 机器模拟跑时 process.arch 看不出问题，
     只有 PROCESSOR_ARCHITECTURE=ARM64 能暴露，开机就喊一声，别等用户投诉卡。 */
  try {
    const ac = sysinfo.archCheck();
    if (ac && ac.armSystem) console.warn('[自检] ' + ac.note + '（process.arch=' + ac.processArch + ' / 系统=' + ac.systemArch + '）');
  } catch (e) {}
  try {
    const si = sysinfo.collect();
    console.log('[自检] 宿主 ' + [si.vendor, si.model].filter(Boolean).join(' ') + ' · ' + si.cpu + ' ×' + si.cores + ' · NT ' + si.osBuild);
  } catch (e) {}
  /* 局域网自动发现：设备首次启动必须能自己找到中枢，不能指望客户手填 IP。
     2026-12-16：server.js 之前没有挂载 discover，UDP 18787 与 /api/discover 都空着。 */
  try {
    discover.start(PORT, { ver: '', code: 0, buildId: buildId() });
    console.log('[发现] 局域网自动发现已开启（UDP 18787）');
  } catch (e) { console.warn('[发现] 启动失败：' + (e && e.message || e)); }
  refreshPageFromPublic();
  /* 1.7.154 日志自动清理：启动 20 秒后先跑一次，之后每 6 小时一次（老的压缩/超期删除/目录超 100MB 从旧清） */
  try { logJanitor.start({}); console.log('[日志清理] 已排期：启动 20 秒后首次执行，之后每 6 小时一次'); } catch (e) { console.warn('[日志清理] 启动失败：' + (e && e.message || e)); }
  const pageTimer = setInterval(refreshPageFromPublic, 10 * 60 * 1000); if (pageTimer.unref) pageTimer.unref();
  /* 1.7.146：发行源（公网 remote-manifest.json）启动即拉一次，之后每 10 分钟跟进 */
  try { refreshPublicRelease(); } catch (e) { console.warn('[发行源] 首次同步失败：' + (e && e.message)); }
  const relTimer = setInterval(function () { try { refreshPublicRelease(); } catch (e) {} }, PUBLIC_RELEASE_TTL); if (relTimer.unref) relTimer.unref();
  loadAutoRuns();
  loadGovernRuns();
  scheduleAutoRun();
  // 启动即留一条审计 + 记一次源健康快照，保证趋势曲线从第一天起就有基线
  try {
    devops.audit('server.start', { detail: 'port=' + PORT + ' / 功能 ' + readFeatures().length + ' 项' });
    const snapS = devops.snapshotSources(readManifest());
    if (snapS && snapS.total) console.log('[HongHub-Desktop] 源健康基线：' + snapS.ok + '/' + snapS.total + ' 可用');
  } catch (e) {}
  try {
    logRotate.start();
    healthMonitor.start();
    console.log('[HongHub-Desktop] 日志轮转（5MB / 保留 3 份）与健康监测（5 分钟）已启用');
  } catch (e) { console.warn('[HongHub-Desktop] 运维监测启动跳过：' + (e && e.message || e)); }
  try { scheduleDailyReport(); } catch (e) { console.warn('[HongHub-Desktop] 每日体检排期跳过：' + (e && e.message || e)); }
  try { scheduleEpsBackfill(); } catch (e) { console.warn('[分集回捞] 排期跳过：' + (e && e.message || e)); }
  try { require('./vod-auto-collect').start(); } catch (e) { console.warn('[自动扩容] 排期跳过：' + (e && e.message || e)); }
  /* 1.7.195 页面型源自动抓取：增量每 2 小时 + 全量每天一轮、不限数量、断点续翻 */
  try { require('./vod-htmlsite').start(); } catch (e) { console.warn('[页面源] 排期跳过：' + (e && e.message || e)); }
  try { scheduleRefill(); } catch (e) { console.warn('[下架补源] 排期跳过：' + (e && e.message || e)); }
  try { require('./tvbox-sync').start(); } catch (e) { console.warn('[TVBox多仓] 排期跳过：' + (e && e.message || e)); }
  /* 源主动探测定时跑：启动 20 秒后先跑一轮（等网络就绪），之后每 30 分钟一轮。
     结果落 data/source-probe.json，设备端拉 /api/sources/probe 就能显示真实「实测可用 X 路」。 */
  try {
    const probeFirst = setTimeout(function () {
      sourceProbe.verify({}).catch(function (e) { console.warn('[源探测] 首轮失败：' + (e && e.message || e)); });
    }, 20 * 1000);
    if (probeFirst.unref) probeFirst.unref();
    const probeIv = setInterval(function () {
      sourceProbe.verify({}).catch(function (e) { console.warn('[源探测] 定时失败：' + (e && e.message || e)); });
    }, 30 * 60 * 1000);
    if (probeIv.unref) probeIv.unref();
    console.log('[HongHub-Desktop] 源主动探测已排期：启动 20s 后首轮，之后每 30 分钟');
  } catch (e) { console.warn('[HongHub-Desktop] 源探测排期跳过：' + (e && e.message || e)); }
  // 告警外发：仅在开发端开启（客户包不碰）。没配 Webhook 或没启用时它自己就空转，不产生任何外呼。
  try {
    if (DEV_MODE) {
      alertsCenter.start(Number(process.env.KH_ALERT_INTERVAL_MS || 60 * 1000));
      console.log('[HongHub-Desktop] 告警外发通道已就绪：' + (alertsCenter.config().enabled ? '已启用 → ' + (alertsCenter.config().webhookUrl || '(未填地址)') : '未启用（在 /admin/alerts 打开）'));
    }
  } catch (e) { console.warn('[HongHub-Desktop] 告警外发启动跳过：' + (e && e.message || e)); }
  // 资源覆盖全自动巡检：探测全部频道与平台 → 自动建单 → 频道自动换源修复 → 复检关单 → 周报
  // 平时完全不需要人工；KH_CATALOG_INTERVAL_MS=0 可关闭周期（启动那轮仍会跑）
  try {
    const ms = Number(process.env.KH_CATALOG_INTERVAL_MS);
    if (ms !== 0) {
      const t = catalog.startAuto(ms || 15 * 60 * 1000);
      console.log('[HongHub-Desktop] 资源覆盖自动巡检已启用：每 ' + Math.round((t.intervalMs || 0) / 60000) + ' 分钟探测全部频道与平台，失败自动建单 + 自动换源 + 自动复检关单');
    } else { console.log('[HongHub-Desktop] 资源覆盖自动巡检已关闭（KH_CATALOG_INTERVAL_MS=0）'); }
  } catch (e) { console.warn('[HongHub-Desktop] 资源巡检启动跳过：' + (e && e.message || e)); }
  /* 1.7.147：国内频道候选池。定时从公开列表拉国内台，逐条实测能出 #EXTM3U 的，
     落 data/domestic-feed.json；catalog 换源时若某频道全灭，从这里补新源。
     KH_FEED_INTERVAL_MS=0 可关闭周期（启动那轮仍会跑）。 */
  try {
    const feed = require('./domestic-feed');
    const runFeed = function (why) {
      feed.refresh({}).then(function (f) {
        console.log('[国内源候选池] ' + why + '刷新完成：候选 ' + f.candidates + ' 条 · 可播 ' + f.alive
          + ' 条 · 覆盖 ' + Object.keys(f.channels || {}).length + ' 个台 · ' + Math.round((f.tookMs || 0) / 1000) + 's');
      }).catch(function (e) { console.warn('[国内源候选池] 刷新失败：' + (e && e.message || e)); });
    };
    const firstFeed = setTimeout(function () { runFeed('启动'); }, 60 * 1000);
    if (firstFeed.unref) firstFeed.unref();
    const feedMs = Number(process.env.KH_FEED_INTERVAL_MS);
    if (feedMs !== 0) {
      const feedIv = setInterval(function () { runFeed('定时'); }, feedMs || 6 * 60 * 60 * 1000);
      if (feedIv.unref) feedIv.unref();
      console.log('[HongHub-Desktop] 国内源候选池已排期：启动 60s 后首轮，之后每 ' + Math.round((feedMs || 6 * 60 * 60 * 1000) / 3600000) + ' 小时');
    } else { console.log('[HongHub-Desktop] 国内源候选池周期刷新已关闭（KH_FEED_INTERVAL_MS=0）'); }
  } catch (e) { console.warn('[HongHub-Desktop] 国内源候选池启动跳过：' + (e && e.message || e)); }
  /* 自动追新：启动 6 分钟后首轮，之后每 1 小时抓各站最新 4 页（新剧/电影/动画/短剧/综艺/纪录片），
     与每日 03:30 全量深采互补；KH_VOD_FRESH_MS=0 关闭，环境变量可改周期。
     1.7.194：3 小时 → 1 小时。追新只翻前 4 页、有任务队列排队，成本可控，
     客户「新剧多久能看见」从最长 3 小时缩到 1 小时。 */
  try {
    const freshMod = require('./vod-auto-collect');
    const runFreshTick = function () {
      Promise.resolve(freshMod.runFresh('定时')).then(function (r) {
        if (r && !r.skipped) console.log('[自动追新] 新片 ' + (r.picked || 0) + ' 部' + (r.ok ? '' : (' · ' + (r.error || '失败'))));
      }).catch(function (e) { console.warn('[自动追新] 本轮失败：' + ((e && e.message) || e)); });
    };
    const frFirst = setTimeout(runFreshTick, 6 * 60 * 1000); if (frFirst.unref) frFirst.unref();
    const frMs = Number(process.env.KH_VOD_FRESH_MS);
    if (frMs !== 0) {
      const frInterval = frMs || 60 * 60 * 1000;
      const frIv = setInterval(runFreshTick, frInterval); if (frIv.unref) frIv.unref();
      console.log('[自动追新] 已排期：启动 6 分钟后首轮，之后每 ' + Math.round(frInterval / 60000) + ' 分钟');
    }
  } catch (e) { console.warn('[自动追新] 启动跳过：' + ((e && e.message) || e)); }
  /* 1.7.153 追剧自动补新集：启动 3 分钟后首轮，之后每 6 小时（KH_AUTOFOLLOW_MS=0 关闭周期） */
  try {
    const afMs = Number(process.env.KH_AUTOFOLLOW_MS);
    const runAutoFollow = function () {
      autoFollow.refreshFollowed({}).then(function (r) {
        if (r && r.ok) console.log('[自动补新集] 订阅 ' + r.followed + ' 部 · 回捞 ' + r.checked + ' 部 · 补新集 ' + ((r.updated || []).length) + ' 部');
      }).catch(function (e) { console.warn('[自动补新集] 本轮失败：' + ((e && e.message) || e)); });
    };
    const afFirst = setTimeout(runAutoFollow, 3 * 60 * 1000); if (afFirst.unref) afFirst.unref();
    if (afMs !== 0) {
      const afIv = setInterval(runAutoFollow, afMs || 6 * 60 * 60 * 1000); if (afIv.unref) afIv.unref();
    }
  } catch (e) { console.warn('[HongHub-Desktop] 自动补新集启动跳过：' + ((e && e.message) || e)); }
  /* 1.7.171 设备台账自动归档：启动 1 分钟后 + 每 6 小时，把 30 天未上报的设备挪进 devices-archive.jsonl（留档不硬删） */
  try {
    const devArchFirst = setTimeout(function () { try { const r = archiveStaleDevices(30); if (r && r.archivedDevices) console.log('[HongHub] 设备台账自动归档 ' + r.archivedDevices + ' 台'); } catch (e) {} }, 60000);
    if (devArchFirst.unref) devArchFirst.unref();
    const devArchIv = setInterval(function () { try { archiveStaleDevices(30); } catch (e) {} }, 6 * 60 * 60 * 1000);
    if (devArchIv.unref) devArchIv.unref();
  } catch (e) {}
  /* 1.7.158 片库增量刷新：滚动回捞全库新集（KH_VOD_REFRESH_MS=0 关闭；
     1.7.206 起默认 5 分钟一批 500 部，追更延迟 ≤5 分钟，每小时总量与原来持平） */
  try {
    const vr = require('./vod-refresh');
    const st0 = vr.status();
    if (st0.enabled) {
      vr.start();
      console.log('[HongHub-Desktop] 片库增量刷新已排期：每 ' + Math.round(st0.intervalMs / 60000) + ' 分钟一批 ' + st0.batch + ' 部，当前游标 ' + st0.cursor + '/' + (st0.total || '?'));
    } else { console.log('[HongHub-Desktop] 片库增量刷新已关闭（KH_VOD_REFRESH_MS=0）'); }
  } catch (e) { console.warn('[HongHub-Desktop] 片库增量刷新启动跳过：' + ((e && e.message) || e)); }
  /* 1.7.190c 片库无人值守维护：02:00 体检高峰 / 03:10 种子同步 / 03:20 快照清理 / 03:25 日快照 /
     每 6h 体检 400 条 + 下线站半开复检 / 每 30 分钟告警（KH_VOD_MAINT=0 关闭） */
  try { require('./vod-maintenance').start(); }
  catch (e) { console.warn('[片库维护] 排期跳过：' + ((e && e.message) || e)); }
  /* 1.7.194 同剧多站去重：片库 25k 条里同一部剧常在不同站各存一条（地址不通就整条播不了）。
     每天 04:10（错开 03:30 全量采集）合并一次：同名只留最早一条，多路地址/分集并进去。
     KH_VOD_DEDUPE=0 可关。 */
  try {
    if (String(process.env.KH_VOD_DEDUPE || '') !== '0') {
      const runDedupe = function () {
        try {
          const r = require('./vod-library').dedupeByTitle();
          if (r && r.removed) console.log('[片库去重] ' + (r.before || 0) + ' → ' + (r.after || 0) + ' 条（合并同剧重复 ' + r.removed + ' 条）');
        } catch (e) { console.warn('[片库去重] 本轮跳过：' + ((e && e.message) || e)); }
      };
      const firstDedupe = setTimeout(runDedupe, 20 * 60 * 1000); if (firstDedupe.unref) firstDedupe.unref();
      const ddIv = setInterval(runDedupe, 24 * 60 * 60 * 1000); if (ddIv.unref) ddIv.unref();
    }
  } catch (e) { console.warn('[片库去重] 排期跳过：' + ((e && e.message) || e)); }
  console.log('[HongHub-Desktop] 自动化运行：' + (AUTO_RUN_ENABLED ? ('已开启（' + (AUTO_RUN_HOUR !== null ? ('每日 ' + AUTO_RUN_HOUR + ':00') : (AUTO_RUN_INTERVAL_MS / 3600000 + ' 小时间隔')) + (AUTO_GOVERN ? ' · 模式=智能自治' : ' · 模式=更新+发布') + '）') : '已关闭'));
  // 自动修 Bug：启动后自动跑一轮，之后按周期自动巡检。全程自动处置 + 自动复检，无需人工复核。
  // KH_BUGFIX_INTERVAL_MS=0 可关闭周期巡检（启动那轮仍会跑）；默认 30 分钟。
  const BUGFIX_TICK_MS = Math.max(0, Number(process.env.KH_BUGFIX_INTERVAL_MS || 30 * 60 * 1000));
  setTimeout(function autoBugfixTick() {
    try {
      // 先从反馈建议自动长出新功能，再跑自动修 Bug（顺序不能反：新功能要先同步功能快照）
      const mine = miner.run();
      console.log('[HongHub-Desktop] 反馈自动长出新功能（无需人工复核）：扫描 ' +
        (mine.scannedTexts || 0) + ' 条 / 命中 ' + ((mine.candidates || []).length) +
        ' 项 / 自动添加 ' + ((mine.added || []).length) + ' 项');
      const opt = deviceOptimizer.run();
      console.log('[HongHub-Desktop] OS 版本自动优化（无需人工复核）：' +
        (opt.summary.families || 0) + ' 个系统家族 / ' + (opt.summary.osVersions || 0) +
        ' 个版本 / 自动修复 ' + (opt.summary.fixesApplied || 0) + ' 项 · 已随下发清单同步更新');
      const r = bugfix.run();
      const s = r.summary || {};
      console.log('[HongHub-Desktop] 自动修 Bug（无需人工复核）：发现 ' + (s.total || 0) +
        ' 项 / 自动处置 ' + (s.autoHandled || 0) + ' 项 / 自动复检 ' + (s.verified ? '通过' : '已排队，下轮自动重试'));
    } catch (e) { console.warn('[HongHub-Desktop] 自动闭环本轮跳过：' + (e && e.message || e)); }
    if (BUGFIX_TICK_MS > 0) setTimeout(autoBugfixTick, BUGFIX_TICK_MS);
  }, 20000);   // 避开打包期自检临时中枢的生命周期，避免构建中途写文件
});


