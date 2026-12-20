/**
 * 鸿汇影 · 热补丁「自动写补丁」
 * --------------------------------------------------------------
 * 后台「发布新补丁」页面里，开发者不用手写 JS：用大白话描述问题，
 * 本模块产出可执行的 Web 层热补丁代码填进「文件内容」框。
 *
 * 两种来源（都只产出草案，不自动发布；发布仍需人工「预览影响 → 确认发布」）：
 *   1) ai     ：走现有 AI 通道（ai-advisor.postChatWithFallback，配置见 ai-config-store）；
 *   2) recipe ：AI 不可用时，按内置常见问题模板确定性生成（如下载页链接修正）；
 *   3) skeleton：AI 不可用且无匹配模板时，给一份带安全外壳的补丁骨架，人工补 TODO。
 *
 * 安全闸（任何来源都必须过）：
 *   - 代码必须能被 vm.Script 解析（语法错直接拒）；
 *   - 禁止 require/import/process/child_process/eval/document.cookie 等危险符号；
 *   - 大小 ≤ 64KB。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const aiAdvisor = require('./ai-advisor');
const aiStore = require('./ai-config-store');

const SERVER = __dirname;
const ROOT = path.join(SERVER, '..');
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

const RECIPES = [
  {
    id: 'dlpage',
    title: '下载页链接修正（下载跳去需登录的页面 / 下载地址不对）',
    test: /下载页|下载链接|点下载|点「?下载」?|workbuddy|downloadPage|下载跳/i,
    build: recipeDlpage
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
    '8) 输出前逐行自查：每个 try 都有成对的 catch、每个括号/引号/花括号都闭合、整段是合法的浏览器 JS。宁可短，不可残缺。'
  ].join('\n');
}

function userPrompt(b) {
  const prev = String(b.prevCode || '').trim();
  const follow = String(b.followUp || '').trim();
  const lines = [];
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

/**
 * 自动写补丁 / 继续改
 * body: { problem, id?, platform?, arch?, minVersion?, maxVersion?, prevCode?, followUp? }
 *   - prevCode + followUp：在已有补丁代码上按补充要求修改（多轮「继续改」），只走 AI，不回落模板
 */
async function aiDraft(body) {
  const b = body && typeof body === 'object' ? body : {};
  const prevCode = String(b.prevCode || '').trim();
  const followUp = String(b.followUp || '').trim();
  const revise = !!(prevCode && followUp);
  const problem = String(b.problem || '').trim() || (revise ? ('补充修改：' + followUp).slice(0, 200) : '');
  if (!problem) return { ok: false, error: '先用大白话写一下要修什么问题' };
  const suggestId = String(b.id || '').trim() || ('auto-' + nowStamp());
  const warnings = [];

  /* 1) 先试 AI 通道（最多等 30 秒：通道慢/挂了就立刻回落模板，不让后台按钮卡 3 分钟） */
  let aiWhy = '';
  if (aiAdvisor.isConfigured && aiStore.isConfigured()) {
    try {
      /* 7b 代码模型在 4GB 显存的本机约 7~10 token/秒，写一个补丁 40~120 秒；默认等 150 秒，可用 KH_HOTPATCH_AI_WAIT_MS 调 */
      const timeoutMs = Math.max(5000, Math.min(240000, Number(process.env.KH_HOTPATCH_AI_WAIT_MS) || 150000));
      const chatP = aiAdvisor.chat([
        { role: 'system', content: systemPrompt() },
        { role: 'user', content: userPrompt(b) }
      ], { maxTokens: 2400, maxReply: 16000 });
      const r = await (function () {
        let t = null;
        const guard = new Promise(function (resolve) { t = setTimeout(function () { resolve({ ok: false, reason: 'AI 超时（' + Math.round(timeoutMs / 1000) + 's）' }); }, timeoutMs); try { t.unref(); } catch (e) {} });
        return Promise.race([chatP, guard]).then(function (v) { try { clearTimeout(t); } catch (e) {} return v; });
      })();
      if (r && r.ok) {
        let s = sanitize(r.reply);
        /* 模型第一次输出语法不过（小模型常见：try 没配对 catch / 括号截断）→ 带错误原因让它自修一次 */
        if (!s.ok && /语法校验不通过/.test(s.error || '')) {
          try {
            const fixMsgs = [
              { role: 'system', content: systemPrompt() },
              { role: 'user', content: userPrompt(b) },
              { role: 'assistant', content: String(r.reply || '').slice(0, 12000) },
              { role: 'user', content: '上面这段代码没过语法校验：' + s.error + '。请自查括号、引号、try/catch 是否成对，只输出修正后的完整 JS 代码（不要解释）。' }
            ];
            const fixP = aiAdvisor.chat(fixMsgs, { maxTokens: 2400, maxReply: 16000 });
            let t2 = null;
            const r2 = await Promise.race([
              fixP,
              new Promise(function (resolve) { t2 = setTimeout(function () { resolve({ ok: false, reason: 'AI 自修超时' }); }, 30000); try { t2.unref(); } catch (e) {} })
            ]);
            try { clearTimeout(t2); } catch (e) {}
            if (r2 && r2.ok) {
              const s2 = sanitize(r2.reply);
              if (s2.ok) { s = s2; r.reply = r2.reply; r.via = r2.via || r.via; r.model = r2.model || r.model; }
              else s.error = s2.error; /* 记下自修后的失败原因 */
            }
          } catch (e) {}
        }
        if (s.ok) {
          return {
            ok: true, source: 'ai', via: r.via || null, model: r.model || null,
            suggestId: suggestId, code: s.code, note: problem.slice(0, 60),
            warnings: warnings, recipeId: null
          };
        }
        aiWhy = '模型返回没过安全闸：' + s.error;
      } else {
        aiWhy = 'AI 通道不可用（' + String((r && r.reason) || 'unknown') + '）';
      }
    } catch (e) {
      aiWhy = 'AI 调用异常：' + String((e && e.message) || e).slice(0, 120);
    }
  } else {
    aiWhy = 'AI 通道未配置';
  }

  /* 「继续改」模式：只走 AI，失败就如实返回，不回落模板/骨架（原代码保留不动） */
  if (revise) return { ok: false, error: aiWhy + '（「继续改」需要 AI 通道，原代码未改动）' };

  /* 2) 内置模板兜底 */
  for (const rc of RECIPES) {
    if (rc.test.test(problem)) {
      const s = sanitize(rc.build());
      if (s.ok) {
        warnings.push(aiWhy + '，已按内置模板「' + rc.title + '」生成');
        return {
          ok: true, source: 'recipe', via: null, model: null, recipeId: rc.id,
          suggestId: suggestId, code: s.code, note: rc.title.slice(0, 60),
          warnings: warnings
        };
      }
    }
  }

  /* 3) 骨架兜底（可编辑，但必须人工补 TODO） */
  const s = sanitize(skeleton(suggestId, problem));
  if (s.ok) {
    warnings.push(aiWhy + '，且问题不属于内置模板，只给出了补丁骨架');
    return {
      ok: true, source: 'skeleton', via: null, model: null,
      suggestId: suggestId, code: s.code, note: problem.slice(0, 60),
      warnings: warnings
    };
  }
  return { ok: false, error: aiWhy + '；且骨架生成失败：' + s.error };
}

module.exports = { aiDraft: aiDraft, sanitize: sanitize, recipes: RECIPES.map(function (r) { return { id: r.id, title: r.title }; }) };