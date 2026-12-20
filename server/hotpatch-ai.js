/**
 * 鸿汇影 · 热补丁「自动写补丁」
 * --------------------------------------------------------------
 * 后台「发布新补丁」页面里，开发者不用手写 JS：用大白话描述问题，
 * 本模块产出可执行的 Web 层热补丁代码填进「文件内容」框。
 *
 * 两种来源（都只产出草案，不自动发布；发布仍需人工「预览影响 → 确认发布」）：
 *   1) ai     ：走现有 AI 通道（本机 Ollama / OpenAI 兼容接口，见 ai-config-store），支持流式输出与取消；
 *   2) recipe ：AI 不可用时，按内置常见问题模板确定性生成（下载页修正 / 公网地址修正 / 文案替换）；
 *   3) skeleton：AI 不可用且无匹配模板时，给一份带安全外壳的补丁骨架，人工补 TODO。
 *
 * 安全闸（任何来源都必须过）：
 *   - 代码必须能被 vm.Script 解析（语法错直接拒，AI 可自修一次）；
 *   - 禁止 require/import/process/child_process/eval/document.cookie 等危险符号；
 *   - 大小 ≤ 64KB；
 *   - 1.7.172 沙箱模拟试跑：用假 window/document/KH_RELEASE 实际跑一遍，抛异常的 AI 代码会带着报错再修一次。
 *
 * 1.7.172 新增：
 *   - 流式生成（SSE 增量回调）、可取消（AbortSignal）
 *   - 项目上下文 few-shot（参考历史补丁 + 当前版本号）
 *   - 沙箱模拟试跑 sandboxCheck()
 *   - 修改前后逐行 diff（diffText）
 *   - 生成记录与成功率（ai-drafts.jsonl → draftStats()）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const https = require('https');
const aiAdvisor = require('./ai-advisor');
const aiStore = require('./ai-config-store');

const SERVER = __dirname;
const ROOT = path.join(SERVER, '..');
const DATA_DIR = path.join(SERVER, 'data');
const HP_DIR = path.join(DATA_DIR, 'hotpatch');
const DRAFT_LOG = path.join(HP_DIR, 'ai-drafts.jsonl');
const MAX_CODE = 64 * 1024;

/* 安全闸：热补丁在客户机浏览器上下文里 new Function 执行，不能碰本机/Node 级能力 */
const FORBIDDEN = [
  { re: /\brequire\s*\(/, why: 'require(' },
  { re: /\bimport\s*\(/, why: 'import(' },
  { re: /\bimport\s+[\w{*]/, why: 'import 语句' },
  { re: /\bprocess\s*\./, why: 'process.' },
  { re: /\bchild_process\b/, why: 'child_process' },
  { re: /\beval\s*\(/, why: 'eval(' },
  { re: /\bnew\s+Function\s*\(/, why: 'new Function(' },
  { re: /\bXMLHttpRequest\b/, why: 'XMLHttpRequest' },
  { re: /document\s*\.\s*cookie/, why: 'document.cookie' },
  { re: /localStorage\s*\.\s*(clear|removeItem)\s*\(/, why: 'localStorage.clear/removeItem' },
  { re: /\bwebContents\b|\bipcRenderer\b|\belectron\b/, why: 'Electron 原生对象' }
];

function publicBase() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SERVER, 'public-endpoint.json'), 'utf8'));
    const u = String(j && j.baseUrl || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(u)) return u;
  } catch (e) {}
  return 'https://desktop-cc04793.tailfd4f80.ts.net';
}

function appVersion() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return String(j.version || '').slice(0, 24);
  } catch (e) { return ''; }
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

/* 校验 + 规范化（去 markdown 围栏、裁剪） */
function sanitize(raw) {
  let code = String(raw == null ? '' : raw).replace(/\r\n/g, '\n').trim();
  /* 模型有时仍会套 ```js ... ``` 围栏 */
  const fence = code.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```\s*$/);
  if (fence) code = fence[1].trim();
  if (!code) return { ok: false, error: '生成的补丁是空的' };
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE) return { ok: false, error: '生成代码超过 64KB，热补丁不适合放这么大，请拆小或改整包' };
  for (const f of FORBIDDEN) {
    if (f.re.test(code)) return { ok: false, error: '安全闸拦截：生成代码里出现了不允许的符号 ' + f.why };
  }
  try { new vm.Script(code, { filename: 'hotpatch-draft.js' }); }
  catch (e) { return { ok: false, error: '语法校验不通过：' + String((e && e.message) || e) }; }
  return { ok: true, code: code };
}

/* ---------- 1.7.172 沙箱模拟试跑 ----------
   语法过了不代表逻辑能跑。这里造一份最小浏览器环境（window / document / KH_RELEASE / localStorage / 定时器），
   把补丁真的跑一遍：抛异常就判失败（AI 可带报错自修）；运行前后对比 KH_RELEASE 与 localStorage，报告改了哪些字段。 */
function sandboxCheck(code) {
  const errors = [];
  const store = {};
  function mkEl() {
    const el = {
      style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      setAttribute() {}, getAttribute() { return ''; }, removeAttribute() {}, addEventListener() {}, removeEventListener() {},
      appendChild() {}, remove() {}, click() {}, focus() {}, blur() {}, contains() { return false; },
      textContent: '', innerHTML: '', innerText: '', value: '', href: '', src: '', disabled: false, title: ''
    };
    return el;
  }
  const doc = {
    querySelector() { return mkEl(); }, querySelectorAll() { return []; }, getElementById() { return mkEl(); },
    getElementsByClassName() { return []; }, getElementsByTagName() { return []; },
    addEventListener() {}, removeEventListener() {}, createElement() { return mkEl(); }, createTextNode() { return mkEl(); },
    body: mkEl(), documentElement: mkEl(), head: mkEl(), readyState: 'complete', title: '', cookie: '', visibilityState: 'visible'
  };
  const win = {
    KH_RELEASE: { latest: { downloadPage: 'https://example.invalid/old', versionName: '', updateBase: '' } },
    location: { href: 'http://localhost/', assign() {}, replace() {}, reload() {} },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' },
    console: { log() {}, warn() {}, error() {}, info() {} },
    document: doc,
    localStorage: { getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; }, setItem(k, v) { store[k] = String(v); }, removeItem(k) { delete store[k]; } },
    setInterval() { return 1; }, clearInterval() {}, setTimeout() { return 1; }, clearTimeout() {},
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {},
    addEventListener() {}, removeEventListener() {},
    MutationObserver: function () { this.observe = function () {}; this.disconnect = function () {}; this.takeRecords = function () { return []; }; },
    fetch() { return { then() { return { catch() { return {}; }, then() { return {}; } }; }, catch() { return {}; } }; }
  };
  win.window = win; win.self = win; win.globalThis = win; win.top = win; win.parent = win;
  const beforeRel = JSON.stringify(win.KH_RELEASE || {});
  const beforeLS = JSON.stringify(store);
  try {
    const ctx = vm.createContext(win);
    new vm.Script(String(code), { filename: 'hotpatch-sandbox.js' }).runInContext(ctx, { timeout: 800 });
  } catch (e) {
    errors.push(String((e && e.message) || e).slice(0, 200));
  }
  const changed = [];
  try {
    const afterRel = JSON.stringify(win.KH_RELEASE || {});
    if (afterRel !== beforeRel) {
      const a = JSON.parse(beforeRel || '{}'), b = JSON.parse(afterRel || '{}');
      const walk = function (x, y, p) {
        if (x && typeof x === 'object' && y && typeof y === 'object') {
          const ks = {};
          Object.keys(x).forEach((k) => { ks[k] = 1; }); Object.keys(y).forEach((k) => { ks[k] = 1; });
          Object.keys(ks).forEach((k) => walk(x[k], y[k], p ? (p + '.' + k) : k));
          return;
        }
        if (JSON.stringify(x) !== JSON.stringify(y)) changed.push((p || 'KH_RELEASE') + ': ' + JSON.stringify(x) + ' → ' + JSON.stringify(y));
      };
      walk(a, b, '');
    }
    if (JSON.stringify(store) !== beforeLS) {
      Object.keys(store).forEach((k) => {
        let oldV = null;
        try { oldV = JSON.parse(beforeLS || '{}')[k]; } catch (e) {}
        if (oldV !== store[k]) changed.push('localStorage.' + k + ': ' + JSON.stringify(oldV) + ' → ' + JSON.stringify(String(store[k]).slice(0, 80)));
      });
    }
  } catch (e) {}
  return { ok: errors.length === 0, errors: errors, changed: changed.slice(0, 12) };
}

/* ---------- 1.7.172 逐行 diff（LCS），给「继续改」展示改前改后 ---------- */
function diffText(a, b) {
  const A = String(a == null ? '' : a).replace(/\r\n/g, '\n').split('\n');
  const B = String(b == null ? '' : b).replace(/\r\n/g, '\n').split('\n');
  const n = A.length, m = B.length;
  if (n > 600 || m > 600) {
    /* 太大不做 LCS，给个简单摘要 */
    return { added: m - n, removed: 0, lines: ['(代码超过 600 行，省略逐行 diff，仅展示长度变化：' + n + ' → ' + m + ' 行)'] };
  }
  const dp = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = []; let added = 0, removed = 0, i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push(' ' + A[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push('-' + A[i]); removed++; i++; }
    else { out.push('+' + B[j]); added++; j++; }
  }
  while (i < n) { out.push('-' + A[i]); removed++; i++; }
  while (j < m) { out.push('+' + B[j]); added++; j++; }
  return { added: added, removed: removed, lines: out.slice(0, 800) };
}

/* ---------- 内置模板（确定性，不依赖模型） ---------- */
function recipeDlpage() {
  const page = publicBase() + '/get';
  return [
    '/* 热补丁：修正「点下载跳到 workbuddy 登录页」的问题，统一切到公网免登录下载页 */',
    '(function () {',
    '  var PAGE = ' + JSON.stringify(page) + ';',
    '  var BAD = /workbuddy\\.cn/i;',
    '  function fix() {',
    '    try {',
    '      if (window.KH_RELEASE && KH_RELEASE.latest) {',
    '        var d = String(KH_RELEASE.latest.downloadPage || "");',
    '        if (!d || BAD.test(d)) KH_RELEASE.latest.downloadPage = PAGE;',
    '      }',
    '    } catch (e) {}',
    '    try {',
    '      var as = document.querySelectorAll("a[href]");',
    '      for (var i = 0; i < as.length; i++) {',
    '        var h = String(as[i].getAttribute("href") || "");',
    '        if (BAD.test(h)) as[i].setAttribute("href", PAGE);',
    '      }',
    '    } catch (e) {}',
    '  }',
    '  fix();',
    '  try { if (!window.__khDlFixTimer) window.__khDlFixTimer = setInterval(fix, 1500); } catch (e) {}',
    '})();'
  ].join('\n');
}

function recipePubaddr() {
  const base = publicBase();
  return [
    '/* 热补丁：把发布信息里不是公网地址的下载 / 更新地址统一改到公网入口 */',
    '(function () {',
    '  var BASE = ' + JSON.stringify(base) + ';',
    '  var HOST = BASE.replace(/^https?:\\/\\//i, "");',
    '  function fixUrl(u) {',
    '    u = String(u || "");',
    '    if (!/^https?:\\/\\//i.test(u)) return u;',
    '    if (u.indexOf(HOST) >= 0) return u;',
    '    return BASE + (u.charAt(u.length - 1) === "/" ? "/get" : "/get");',
    '  }',
    '  function fix() {',
    '    try {',
    '      if (!window.KH_RELEASE || !KH_RELEASE.latest) return;',
    '      var L = KH_RELEASE.latest;',
    '      ["downloadPage", "updateBase", "updateUrl", "publicBase", "homeUrl"].forEach(function (k) {',
    '        if (typeof L[k] === "string" && L[k]) L[k] = fixUrl(L[k]);',
    '      });',
    '    } catch (e) {}',
    '  }',
    '  fix();',
    '  try { if (!window.__khPubAddrTimer) window.__khPubAddrTimer = setInterval(fix, 1500); } catch (e) {}',
    '})();'
  ].join('\n');
}

function recipeTextFix(problem) {
  const m = String(problem || '').match(/把?[「"“']?([^」"”'，,。\n]{1,30})[」"”']?改[成为]+[「"“']?([^」"”'，,。\n]{1,30})/);
  if (!m) return null;
  const from = m[1].trim(), to = m[2].trim();
  if (!from || !to) return null;
  return [
    '/* 热补丁：页面文案替换为正确内容 */',
    '(function () {',
    '  var FROM = ' + JSON.stringify(from) + ';',
    '  var TO = ' + JSON.stringify(to) + ';',
    '  function walk(node) {',
    '    try {',
    '      if (!node) return;',
    '      if (node.nodeType === 3) {',
    '        var v = String(node.nodeValue || "");',
    '        if (v.indexOf(FROM) >= 0) node.nodeValue = v.split(FROM).join(TO);',
    '        return;',
    '      }',
    '      var ch = node.childNodes || [];',
    '      for (var i = 0; i < ch.length; i++) walk(ch[i]);',
    '      if (node.attributes) {',
    '        for (var a = 0; a < node.attributes.length; a++) {',
    '          var at = node.attributes[a];',
    '          if (at && typeof at.value === "string" && at.value.indexOf(FROM) >= 0) at.value = at.value.split(FROM).join(TO);',
    '        }',
    '      }',
    '    } catch (e) {}',
    '  }',
    '  function fix() { walk(document.body); }',
    '  fix();',
    '  try { if (!window.__khTextFixObs && window.MutationObserver) { window.__khTextFixObs = new MutationObserver(fix); window.__khTextFixObs.observe(document.body, { childList: true, subtree: true, characterData: true }); } } catch (e) {}',
    '})();'
  ].join('\n');
}

const RECIPES = [
  {
    id: 'dlpage',
    title: '下载页链接修正（下载跳去需登录的页面 / 下载地址不对）',
    test: /下载页|下载链接|点下载|点「?下载」?|workbuddy|downloadPage|下载跳/i,
    build: recipeDlpage
  },
  {
    id: 'pubaddr',
    title: '公网地址修正（更新地址 / 下载地址不是公网入口）',
    test: /更新地址|更新源|公网地址|publicBase|updateBase|updateUrl|地址不对|打不开更新/i,
    build: recipePubaddr
  },
  {
    id: 'textfix',
    title: '页面文案替换（把「旧文案」改成「新文案」）',
    test: /改成|改为/,
    build: recipeTextFix
  }
];

function skeleton(id, problem) {
  const safe = String(problem || '').replace(/\*\//g, '* /').slice(0, 200);
  return [
    '/* 热补丁骨架（AI 通道不可用，请把 TODO 换成具体修复逻辑）',
    '   问题：' + safe,
    '   约束：只能改 Web 层（DOM / window.KH_* / localStorage / 同源 fetch），不能 require/process/eval。 */',
    '(function () {',
    '  var FIX_ID = ' + JSON.stringify(id) + ';',
    '  if (window.__khFixDone && window.__khFixDone[FIX_ID]) return;',
    '  try {',
    '    window.__khFixDone = window.__khFixDone || {};',
    '    window.__khFixDone[FIX_ID] = true;',
    '    /* TODO: 写修复逻辑，例如：',
    '       if (window.KH_RELEASE && KH_RELEASE.latest) KH_RELEASE.latest.downloadPage = "https://.../get"; */',
    '  } catch (e) { try { console.warn("[hotpatch] " + FIX_ID, e && e.message); } catch (e2) {} }',
    '})();'
  ].join('\n');
}

function systemPrompt() {
  return [
    '你是鸿汇影影视客户端（Windows Electron 壳 + 开鸿 ArkUI 壳，页面为 Web 层）的热补丁编写助手。',
    '客户机会把你的输出放进 new Function(code) 直接执行。必须遵守：',
    '1) 只输出 JavaScript 代码本身：不要 markdown 围栏、不要解释文字、不要前后缀。',
    '2) 整体包在 (function(){ ... })(); 里，至少一层 try/catch；出错只 console.warn，不抛异常、不阻塞页面。',
    '3) 只能改 Web 层：DOM 元素、window.KH_* 全局对象、localStorage、同源 fetch。',
    '4) 禁止出现：require、import、process、child_process、eval、new Function、XMLHttpRequest、document.cookie、localStorage.clear/removeItem、electron/ipcRenderer。',
    '5) 必须幂等：用 window.__khFixDone 或定时器判重，可重复执行；匹配不到目标时静默返回。',
    '6) 只修描述里的问题，不做无关改动；总长度控制在 8000 字符以内。',
    '7) 客户端页面里的常见全局：KH_RELEASE（发布信息，含 latest.downloadPage 等）、khOpenUpdate()（打开更新/下载）、__khSetRelease()（写入发布信息）。不确定的全局不要臆造，用 typeof 判断存在再用。',
    '8) 输出前逐行自查：每个 try 都有成对的 catch、每个括号/引号/花括号都闭合、整段是合法的浏览器 JS。宁可短，不可残缺。',
    '9) 拿不到元素时不要直接调用 .addEventListener：先判断元素存在（if (el) ...），否则会抛 TypeError。'
  ].join('\n');
}

/* 1.7.172 few-shot 上下文：把一条历史成功补丁 + 当前版本/公网地址喂给模型，减少臆造字段 */
function fewShotBlock() {
  const lines = [];
  try {
    const ver = appVersion();
    if (ver) lines.push('当前客户端版本：' + ver);
    lines.push('公网入口：' + publicBase() + '（下载页为 /get）');
    lines.push('');
    lines.push('【参考样例：之前上过线的下载页修正补丁（风格参考，不要照抄问题，按当前描述来写）】');
    lines.push(recipeDlpage().slice(0, 2600));
    lines.push('【样例结束】');
    lines.push('');
  } catch (e) {}
  return lines.join('\n');
}

function userPrompt(b) {
  const prev = String(b.prevCode || '').trim();
  const follow = String(b.followUp || '').trim();
  const lines = [];
  lines.push(fewShotBlock());
  if (prev && follow) {
    lines.push('已有热补丁代码（在它基础上按补充要求修改，不要推倒重来）：');
    lines.push(prev.slice(0, 12000));
    lines.push('');
    lines.push('补充要求：' + follow);
    if (String(b.problem || '').trim()) lines.push('（原问题描述：' + String(b.problem).trim() + '）');
  } else {
    lines.push('问题描述：' + String(b.problem || '').trim());
  }
  if (b.platform) lines.push('目标平台：' + String(b.platform).trim());
  if (b.arch) lines.push('目标架构：' + String(b.arch).trim());
  if (b.minVersion || b.maxVersion) lines.push('目标版本范围：' + (b.minVersion || '不限') + ' ~ ' + (b.maxVersion || '不限'));
  lines.push('');
  lines.push(prev && follow ? '请直接输出修改后的完整热补丁 JS 代码。' : '请直接输出这段热补丁 JS 代码。');
  return lines.join('\n');
}

/* ---------- 1.7.172 流式对话（OpenAI 兼容 /chat/completions SSE） ---------- */
function streamChat(messages, opts, onDelta) {
  return new Promise(function (resolve) {
    let cfg;
    try { cfg = aiStore.loadConfig(); } catch (e) { cfg = null; }
    if (!cfg || !cfg.base || !cfg.model) { resolve({ ok: false, reason: 'AI 通道未配置' }); return; }
    const base = String(cfg.base).replace(/\/+$/, '');
    let u;
    try { u = new URL(base + '/chat/completions'); } catch (e) { resolve({ ok: false, reason: 'AI 地址无效' }); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify({
      model: cfg.model, messages: messages,
      max_tokens: (opts && opts.maxTokens) || 2400,
      temperature: (opts && opts.temperature != null) ? opts.temperature : 0.2,
      stream: true
    });
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Accept': 'text/event-stream' };
    if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
    let done = false;
    function finish(v) { if (done) return; done = true; resolve(v); }
    let req;
    try {
      req = lib.request(u, { method: 'POST', headers: headers }, function (res) {
        if (res.statusCode !== 200) {
          let b = ''; res.on('data', (c) => { if (b.length < 2000) b += c; });
          res.on('end', () => finish({ ok: false, reason: 'HTTP ' + res.statusCode + ' ' + b.slice(0, 120) }));
          return;
        }
        let buf = '', text = '';
        res.on('data', function (chunk) {
          buf += chunk.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
            if (!line) continue;
            if (line.indexOf('data:') !== 0) continue;
            const d = line.slice(5).trim();
            if (!d || d === '[DONE]') continue;
            try {
              const j = JSON.parse(d);
              const delta = (((j.choices || [])[0] || {}).delta || {}).content || '';
              if (delta) {
                text += delta;
                if (opts && typeof opts.onDelta === 'function') { try { opts.onDelta(delta, text); } catch (e) {} }
              }
            } catch (e) {}
          }
        });
        res.on('end', () => finish({ ok: true, reply: text, via: 'local', model: cfg.model }));
        res.on('error', (e) => finish({ ok: false, reason: '响应中断 ' + String((e && e.message) || e) }));
      });
    } catch (e) { finish({ ok: false, reason: '请求失败 ' + String((e && e.message) || e) }); return; }
    req.on('error', (e) => finish({ ok: false, reason: '网络错误 ' + String((e && e.message) || e) }));
    const timeoutMs = Math.max(5000, Math.min(240000, Number((opts && opts.timeoutMs) || cfg.timeoutMs) || 180000));
    req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('timeout')); } catch (e) {} finish({ ok: false, reason: 'AI 超时（' + Math.round(timeoutMs / 1000) + 's）' }); });
    if (opts && opts.signal) {
      if (opts.signal.aborted) { try { req.destroy(); } catch (e) {} finish({ ok: false, reason: '已取消' }); return; }
      try { opts.signal.addEventListener('abort', () => { try { req.destroy(new Error('aborted')); } catch (e) {} finish({ ok: false, reason: '已取消' }); }); } catch (e) {}
    }
    try { req.write(payload); req.end(); } catch (e) { finish({ ok: false, reason: '发送失败 ' + String((e && e.message) || e) }); }
  });
}

/* ---------- 1.7.172 生成记录与成功率 ---------- */
function recordDraft(rec) {
  try {
    fs.mkdirSync(HP_DIR, { recursive: true });
    fs.appendFileSync(DRAFT_LOG, JSON.stringify(rec) + '\n', 'utf8');
    try {
      const st = fs.statSync(DRAFT_LOG);
      if (st.size > 2000000) {
        const lines = fs.readFileSync(DRAFT_LOG, 'utf8').split(/\r?\n/).filter(Boolean).slice(-3000);
        fs.writeFileSync(DRAFT_LOG, lines.join('\n') + '\n', 'utf8');
      }
    } catch (e) {}
  } catch (e) {}
}
function markPublished(id) {
  recordDraft({ at: Date.now(), kind: 'published', ok: true, id: String(id || '').slice(0, 40) });
}
function draftStats(recentN) {
  let lines = [];
  try { lines = fs.readFileSync(DRAFT_LOG, 'utf8').split(/\r?\n/).filter(Boolean).slice(-5000); } catch (e) { lines = []; }
  const st = { total: 0, ok: 0, fail: 0, ai: 0, recipe: 0, skeleton: 0, revise: 0, published: 0, msSum: 0, msN: 0, sandboxFail: 0, recent: [] };
  const recent = [];
  for (const l of lines) {
    let r; try { r = JSON.parse(l); } catch (e) { continue; }
    if (!r) continue;
    if (r.kind === 'published') { st.published += 1; continue; }
    st.total += 1;
    if (r.ok) st.ok += 1; else st.fail += 1;
    if (r.recipeId === 'revise' || r.revise) st.revise += 1; else if (r.source === 'ai') st.ai += 1;
    else if (r.source === 'recipe') st.recipe += 1;
    else if (r.source === 'skeleton') st.skeleton += 1;
    if (r.sandbox === false) st.sandboxFail += 1;
    if (Number(r.ms) > 0) { st.msSum += Number(r.ms); st.msN += 1; }
    recent.push({ at: r.at || 0, ok: !!r.ok, source: r.source || '', revise: !!r.revise, recipeId: r.recipeId || '', model: r.model || '', ms: Number(r.ms) || 0, problem: String(r.problem || '').slice(0, 60), error: String(r.error || '').slice(0, 120), suggestedId: r.suggestedId || '' });
  }
  st.avgMs = st.msN ? Math.round(st.msSum / st.msN) : 0;
  st.aiRate = st.ai > 0 ? Math.round((st.ai / st.ai) * 100) : 0;
  st.firstTryRate = st.total ? Math.round((st.ai / st.total) * 100) : 0;
  st.recent = recent.slice(-(recentN || 15)).reverse();
  delete st.msSum; delete st.msN;
  return st;
}

/**
 * 自动写补丁 / 继续改
 * body: { problem, id?, platform?, arch?, minVersion?, maxVersion?, prevCode?, followUp? }
 * hooks: { onDelta(delta, fullText), signal(AbortSignal) }
 *   - prevCode + followUp：在已有补丁代码上按补充要求修改（多轮「继续改」），只走 AI，不回落模板
 */
async function aiDraft(body, hooks) {
  hooks = hooks || {};
  const t0 = Date.now();
  const b = body && typeof body === 'object' ? body : {};
  const prevCode = String(b.prevCode || '').trim();
  const followUp = String(b.followUp || '').trim();
  const revise = !!(prevCode && followUp);
  const problem = String(b.problem || '').trim() || (revise ? ('补充修改：' + followUp).slice(0, 200) : '');
  if (!problem && !revise) return { ok: false, error: '先用大白话写一下要修什么问题' };
  const suggestId = String(b.id || '').trim() || ('auto-' + nowStamp());
  const warnings = [];
  const emit = function (delta, full) { if (typeof hooks.onDelta === 'function') { try { hooks.onDelta(delta, full); } catch (e) {} } };
  const aborted = function () { return !!(hooks.signal && hooks.signal.aborted); };

  let aiWhy = '';
  if (aborted()) return { ok: false, error: '已取消生成' };

  if (aiStore.isConfigured && aiStore.isConfigured()) {
    try {
      const waitRaw = Number(process.env.KH_HOTPATCH_AI_WAIT_MS) || 150000;
      const timeoutMs = Math.max(5000, Math.min(240000, waitRaw));
      emit('', '');
      const r = await streamChat([
        { role: 'system', content: systemPrompt() },
        { role: 'user', content: userPrompt(b) }
      ], { maxTokens: 2400, timeoutMs: timeoutMs, signal: hooks.signal, onDelta: hooks.onDelta ? function (d, full) { emit(d, full); } : null });
      if (aborted()) return { ok: false, error: '已取消生成' };
      let totalMs = Date.now() - t0;
      let sandbox = null;
      if (r && r.ok) {
        let s = sanitize(r.reply);
        let reply = r.reply;
        sandbox = s.ok ? sandboxCheck(s.code) : null;
        /* 自修：语法不过 或 沙箱试跑抛异常 → 把原因带回去让模型再修一次 */
        const needFix = s.ok ? (sandbox && !sandbox.ok) : /语法校验不通过/.test(s.error || '');
        if (needFix && !aborted()) {
          try {
            const why = s.ok
              ? ('沙箱试跑抛了异常：' + sandbox.errors.join('；') + '。请检查是否访问了不存在的元素/对象，加 typeof 或存在性判断。')
              : (s.error + '。请自查括号、引号、try/catch 是否成对。');
            const fixMsgs = [
              { role: 'system', content: systemPrompt() },
              { role: 'user', content: userPrompt(b) },
              { role: 'assistant', content: String(reply || '').slice(0, 12000) },
              { role: 'user', content: '上面这段代码没过校验：' + why + ' 只输出修正后的完整 JS 代码（不要解释）。' }
            ];
            emit('\n/* 正在按校验反馈自动修正… */\n', '');
            const r2 = await streamChat(fixMsgs, { maxTokens: 2400, timeoutMs: 150000, signal: hooks.signal, onDelta: hooks.onDelta ? function (d, full) { emit(d, full); } : null });
            if (r2 && r2.ok) {
              const s2 = sanitize(r2.reply);
              if (s2.ok) {
                const sb2 = sandboxCheck(s2.code);
                if (sb2.ok || !sandbox || sandbox.ok) { s = s2; sandbox = sb2; reply = r2.reply; }
              } else s = s2;
            }
          } catch (e) {}
        }
        if (aborted()) return { ok: false, error: '已取消生成' };
        if (s.ok) {
          const out = {
            ok: true, source: 'ai', via: r.via || null, model: r.model || null,
            suggestId: suggestId, code: s.code, note: problem.slice(0, 60),
            warnings: warnings, recipeId: null,
            sandbox: { ok: sandbox.ok, errors: sandbox.errors, changed: sandbox.changed },
            ms: Date.now() - t0
          };
          if (revise) { out.revise = true; out.diff = diffText(prevCode, s.code); }
          recordDraft({ at: Date.now(), kind: 'patch', ok: true, source: 'ai', revise: revise, model: out.model, ms: out.ms, problem: problem.slice(0, 120), suggestedId: suggestId, sandbox: sandbox.ok });
          return out;
        }
        aiWhy = '模型返回没过安全闸：' + s.error + (sandbox && !sandbox.ok ? ('；沙箱试跑：' + sandbox.errors.join('；')) : '');
      } else {
        aiWhy = 'AI 通道不可用（' + String((r && r.reason) || 'unknown') + '）';
      }
    } catch (e) {
      aiWhy = 'AI 调用异常：' + String((e && e.message) || e).slice(0, 120);
    }
  } else {
    aiWhy = 'AI 通道未配置';
  }

  if (aborted()) return { ok: false, error: '已取消生成' };

  /* 「继续改」模式：只走 AI，失败就如实返回，不回落模板/骨架（原代码保留不动） */
  if (revise) {
    recordDraft({ at: Date.now(), kind: 'patch', ok: false, source: 'ai', revise: true, ms: Date.now() - t0, problem: problem.slice(0, 120), suggestedId: suggestId, error: aiWhy });
    return { ok: false, error: aiWhy + '（「继续改」需要 AI 通道，原代码未改动）' };
  }

  /* 2) 内置模板兜底 */
  for (const rc of RECIPES) {
    if (rc.test.test(problem)) {
      const built = rc.build(problem);
      if (!built) continue;
      const s = sanitize(built);
      if (s.ok) {
        warnings.push(aiWhy + '，已按内置模板「' + rc.title + '」生成');
        const sb = sandboxCheck(s.code);
        recordDraft({ at: Date.now(), kind: 'patch', ok: true, source: 'recipe', recipeId: rc.id, revise: false, ms: Date.now() - t0, problem: problem.slice(0, 120), suggestedId: suggestId, sandbox: sb.ok });
        return {
          ok: true, source: 'recipe', via: null, model: null, recipeId: rc.id,
          suggestId: suggestId, code: s.code, note: rc.title.slice(0, 60),
          warnings: warnings, sandbox: { ok: sb.ok, errors: sb.errors, changed: sb.changed }, ms: Date.now() - t0
        };
      }
    }
  }

  /* 3) 骨架兜底（可编辑，但必须人工补 TODO） */
  const s = sanitize(skeleton(suggestId, problem));
  if (s.ok) {
    warnings.push(aiWhy + '，且问题不属于内置模板，只给出了补丁骨架');
    const sb = sandboxCheck(s.code);
    recordDraft({ at: Date.now(), kind: 'patch', ok: true, source: 'skeleton', revise: false, ms: Date.now() - t0, problem: problem.slice(0, 120), suggestedId: suggestId, sandbox: sb.ok });
    return {
      ok: true, source: 'skeleton', via: null, model: null,
      suggestId: suggestId, code: s.code, note: problem.slice(0, 60),
      warnings: warnings, sandbox: { ok: sb.ok, errors: sb.errors, changed: sb.changed }, ms: Date.now() - t0
    };
  }
  recordDraft({ at: Date.now(), kind: 'patch', ok: false, source: '', revise: false, ms: Date.now() - t0, problem: problem.slice(0, 120), suggestedId: suggestId, error: s.error });
  return { ok: false, error: aiWhy + '；且骨架生成失败：' + s.error };
}

module.exports = {
  aiDraft: aiDraft, sanitize: sanitize, sandboxCheck: sandboxCheck, diffText: diffText,
  streamChat: streamChat, draftStats: draftStats, recordDraft: recordDraft, markPublished: markPublished,
  recipes: RECIPES.map(function (r) { return { id: r.id, title: r.title }; })
};