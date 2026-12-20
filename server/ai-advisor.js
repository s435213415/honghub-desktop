/**
 * 鸿汇影 · AI 辅助诊断（开发端，#98）
 * --------------------------------------------------------------
 *  - 仅开发端调用：把本机诊断摘要（上报问题 / 健康快照 / 源健康）发给兼容
 *    OpenAI Chat Completions 协议的模型，返回排查建议文本。
 *  - 密钥只在服务端读取环境变量，不下发前端、不写进成品包；不上传片源直链与账号。
 *  - AI 只给建议，不自动改码、不自动发布；未配置密钥 / 端点时如实返回 not-configured。
 *  - 配置项（环境变量，可写入本机 .env，不进仓库）：
 *      KH_AI_BASE_URL  兼容接口 base，如 https://api.deepseek.com/v1
 *      KH_AI_API_KEY   模型密钥
 *      KH_AI_MODEL     模型名（按供应商要求填写）
 *      KH_AI_TIMEOUT_MS 超时毫秒，默认 20000
 *
 * 预留外部数据源配置位（#111，当前未接通，不做实拉取，待合规与凭证齐备后再实现）：
 *      KH_SUBTITLE_API   在线字幕库接口 base（需逐条核验授权与合规）
 *      KH_METADATA_API   元数据补全接口 base（如 TMDB 兼容协议），配套 KH_METADATA_KEY
 * 这些项未在代码里发起请求；仅在此登记配置位，避免在客户端内置未授权的第三方聚合。
 */
'use strict';
const https = require('https');
const http = require('http');
const { URL } = require('url');
const aiStore = require('./ai-config-store');

/* 配置读取：环境变量 > 本机落盘（见 ai-config-store）；env 优先，文件兜底。 */
function config() { return aiStore.loadConfig(); }
function isConfigured() { return aiStore.isConfigured(); }

/* 哪些失败值得换通道重试：连接类失败（本地服务没起 / 端口拒连 / 超时 / DNS）才回落；
   模型已应答但内容不合规（HTTP 4xx 参数错、返回体解析失败）不重试，避免浪费与重复计费。 */
function isRetryable(reason) {
  const s = String(reason || '').toLowerCase();
  return /econnrefused|econnreset|etimedout|enotfound|ehostunreach|socket hang up|timeout|network|fetch failed|connect/.test(s);
}

/* 按优先级依次尝试通道：主通道失败且是可重试的连接类错误时，自动落到兜底通道。
   返回结构在原有字段基础上补 via / tried，便于看板显示实际命中的是哪条通道。 */
async function postChatWithFallback(messages, opts) {
  const channels = aiStore.loadChannels();
  if (!channels.length) return { ok: false, configured: false, reason: 'not-configured' };
  const tried = [];
  let last = { ok: false, reason: 'no-channel' };
  for (let i = 0; i < channels.length; i++) {
    const c = channels[i];
    const r = await postChat(messages, c, opts);
    tried.push({ name: c.name, model: c.model, ok: !!r.ok, reason: r.reason || null });
    if (r.ok) return Object.assign({}, r, { via: c.name, model: c.model, tried });
    last = r;
    const hasNext = i < channels.length - 1;
    if (!hasNext || !isRetryable(r.reason)) break;
  }
  return Object.assign({}, last, { via: null, tried });
}

/* 1.7.133：AI 双灯的「实测通过」—— 配置存在只说明填了，能不能通要真发一次最小请求。
   与 diagnose 分开：这里只求「通/不通 + 耗时 + 实际命中的通道」，不产生诊断内容。 */
async function ping() {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  const t0 = Date.now();
  const r = await postChatWithFallback([{ role: 'user', content: '只回复两个字母：OK' }], { maxTokens: 12, maxReply: 40 });
  const c = config();
  return {
    ok: !!r.ok,
    configured: true,
    model: r.model || c.model,
    base: c.base,
    via: r.via || null,
    ms: Date.now() - t0,
    reply: r.reply ? String(r.reply).replace(/\s+/g, ' ').slice(0, 40) : '',
    reason: r.ok ? '' : String(r.reason || 'unknown'),
    tried: r.tried || null,
    at: new Date().toISOString()
  };
}

function postChat(messages, c, opts) {
  opts = opts || {};
  const maxTokens = opts.maxTokens || 1600;
  /* 回复截断上限：单条文案 2000 够用，批量翻译/发版说明需要更长，由调用方给 maxReply */
  const maxReply = Number(opts.maxReply) > 0 ? Number(opts.maxReply) : 2000;
  return new Promise((resolve) => {
    let u;
    try { u = new URL(c.base + '/chat/completions'); } catch (e) { resolve({ ok: false, reason: 'bad endpoint' }); return; }
    const body = JSON.stringify({ model: c.model, messages, temperature: 0.2, max_tokens: maxTokens });
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + c.apiKey,
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: c.timeoutMs
    }, (res) => {
      let chunks = '';
      res.on('data', (d) => { chunks += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) { resolve({ ok: false, reason: 'HTTP ' + res.statusCode }); return; }
        try {
          const j = JSON.parse(chunks);
          const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
          let reply = String(msg.content || '').trim();
          if (!reply && msg.reasoning_content) {
            /* 推理模型思考占满正文额度时，兜底取思考片段末尾，避免界面空回复 */
            reply = String(msg.reasoning_content || '').trim().slice(-800);
          }
          resolve(reply ? { ok: true, reply: String(reply).slice(0, maxReply) } : { ok: false, reason: 'empty reply' });
        } catch (e) { resolve({ ok: false, reason: 'bad model response' }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, reason: String(e && e.message || 'network error').slice(0, 120) }));
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve({ ok: false, reason: 'timeout' }); });
    req.write(body);
    req.end();
  });
}

function buildMessages(ctx) {
  const system = '你是鸿汇影影视聚合客户端的运维辅助。根据下方本机诊断摘要，给出简短、可执行的排查建议：先判断最可能的原因，再列 2-4 条处理动作。不要编造片源、版本或设备信息；不要执行修改或发布，只给建议。不输出密钥与完整直链。';
  const summary = JSON.stringify(ctx || {}, null, 2).slice(0, 6000);
  return [
    { role: 'system', content: system },
    { role: 'user', content: '本机诊断摘要：\n' + summary + '\n\n请给出排查建议。' }
  ];
}

async function diagnose(ctx) {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  try {
    const r = await postChatWithFallback(buildMessages(ctx));
    return Object.assign({ configured: true }, r);
  } catch (e) {
    return { ok: false, configured: true, reason: String(e && e.message || 'error').slice(0, 120) };
  }
}

/* 剥离模型回复里可能包裹的 ```json 围栏，便于 JSON.parse */
function stripFence(s) {
  return String(s || '').replace(/^```(json|JSON)?\s*/i, '').replace(/```\s*$/, '').trim();
}

/* 模型偶尔会在 JSON 前后夹旁白；取第一个 { 或 [ 到最后一个 } 或 ] 再解析 */
function pickJson(text, kind) {
  const s = stripFence(text);
  try { return JSON.parse(s); } catch (e) { /* 继续截取 */ }
  const open = kind === 'array' ? '[' : '{';
  const close = kind === 'array' ? ']' : '}';
  const a = s.indexOf(open), b = s.lastIndexOf(close);
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { /* 放弃 */ }
  }
  return null;
}

/* 结构化分析（#111）：从诊断摘要里自动提取问题、给根因、列处理动作与建议补丁片段，
   并提炼可落地的新功能/改进建议。安全口径不变——patch 只是「建议代码片段」，
   需开发端人工审核后应用；服务端不自动写码、不自动发布。JSON 解析失败时回退纯文本。 */
async function analyze(ctx) {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  const system = '你是鸿汇影影视聚合客户端的开发辅助。基于本机诊断摘要，只输出严格 JSON，不要加多余说明或解释：\n'
    + '{\n'
    + '  "issues": [{"title":"问题标题","cause":"最可能原因","actions":["处理动作1","处理动作2"],"patch":"建议修改的代码片段或 diff，无则留空字符串"}],\n'
    + '  "suggestions": [{"title":"新功能或改进建议","why":"依据摘要中的哪一点提出"}]\n'
    + '}\n'
    + '规则：不编造片源、版本或设备信息；patch 仅为建议片段，不得输出可直接执行的写文件、发布、删除命令；不输出密钥与完整直链；issues 最多 4 条，suggestions 最多 3 条。';
  const summary = JSON.stringify(ctx || {}, null, 2).slice(0, 6000);
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: '本机诊断摘要：\n' + summary }
  ];
  try {
    const r = await postChatWithFallback(messages, { maxTokens: 2400 });
    if (!r.ok) return Object.assign({ configured: true }, r);
    let parsed = null;
    try { parsed = JSON.parse(stripFence(r.reply)); } catch (e) { parsed = null; }
    if (parsed && typeof parsed === 'object') return { ok: true, configured: true, analysis: parsed };
    return { ok: true, configured: true, reply: r.reply };
  } catch (e) {
    return { ok: false, configured: true, reason: String(e && e.message || 'error').slice(0, 120) };
  }
}

/* 文本 / 字幕翻译（#111）：复用同一模型通道，只返回译文；目标语言默认中文。 */
async function translate(text, targetLang) {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  const lang = String(targetLang || '中文').trim() || '中文';
  const messages = [
    { role: 'system', content: '你是影视字幕翻译。只输出译文本身，不要解释、不要保留原文、不要加引号或编号。' },
    { role: 'user', content: '把下面内容翻译成' + lang + '：\n' + String(text || '').slice(0, 2000) }
  ];
  try {
    const r = await postChatWithFallback(messages, { maxTokens: 800 });
    return Object.assign({ configured: true }, r);
  } catch (e) {
    return { ok: false, configured: true, reason: String(e && e.message || 'error').slice(0, 120) };
  }
}

/* 批量字幕翻译（#114 扩展）：一次发多条目，按序号回填；只输出 JSON 数组。
   失败（模型没按格式回、或条数对不上）如实返回，不猜、不静默丢条。 */
async function translateBatch(items, targetLang) {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  const list = (Array.isArray(items) ? items : []).slice(0, 40)
    .map((it) => ({ i: Number(it && it.i), t: String((it && it.t) || '').slice(0, 400) }))
    .filter((it) => Number.isFinite(it.i) && it.t);
  if (!list.length) return { ok: false, configured: true, reason: 'empty input' };
  const lang = String(targetLang || '中文').trim() || '中文';
  const messages = [
    { role: 'system', content: '你是影视字幕翻译。输入是一个 JSON 数组，每项 {"i":序号,"t":"原文"}。'
      + '把每项 t 翻译成' + lang + '，只输出严格 JSON 数组，元素为 {"i":原序号,"t":"译文"}，'
      + '数量与输入完全一致，序号原样回填，顺序不变。不要输出解释、markdown 围栏或多余字段。'
      + '不要写思考过程、自我检查或"等等/嗯"这类旁白，只给最终 JSON 数组。'
      + '译文要口语、贴合字幕长度，不合并、不拆分、不省略任何一条；原文是纯符号或人名时按通用译法处理。' },
    { role: 'user', content: JSON.stringify(list) }
  ];
  try {
    const r = await postChatWithFallback(messages, { maxTokens: Math.min(4000, 300 + list.length * 70), maxReply: 12000 });
    if (!r.ok) return Object.assign({ configured: true }, r);
    const arr = pickJson(r.reply, 'array');
    if (!Array.isArray(arr)) return { ok: false, configured: true, reason: 'bad batch response' };
    const want = new Set(list.map((x) => x.i));
    const out = [];
    arr.forEach((it) => {
      const i = Number(it && it.i);
      const t = String((it && it.t) || '').trim();
      if (want.has(i) && t) out.push({ i, t });
    });
    if (!out.length) return { ok: false, configured: true, reason: 'empty batch reply' };
    return { ok: true, configured: true, items: out };
  } catch (e) {
    return { ok: false, configured: true, reason: String(e && e.message || 'error').slice(0, 120) };
  }
}

/* CI 失败归因（#189）：只读日志，产出根因 / 证据行 / 改法 / 是否值得重跑。
   硬约束：证据必须来自日志原文；日志里没有的不要编；不改码、不触发重跑。 */
async function summarizeCi(meta, logText) {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  const system = '你是鸿汇影项目的 CI 排障助手。给你一次 GitHub Actions 运行的元数据与日志（已裁剪：失败步骤尾部 + 关键错误行）。'
    + '只输出严格 JSON，不要 markdown 围栏、不要多余说明：\n'
    + '{"cause":"一句话根因","evidence":["日志原文片段1","日志原文片段2"],'
    + '"fixes":["具体改哪个文件/哪一行、改成什么"],"rerun":"建议重跑 | 先修再跑 | 无需重跑",'
    + '"confidence":"high|medium|low","note":"补充说明或不确定之处"}\n'
    + '规则：evidence 必须逐字来自日志；找不到就留空数组并把 confidence 置 low；'
    + 'fixes 最多 3 条，写清文件与做法，不输出完整补丁、不输出命令；不编造步骤名、版本号、密钥；'
    + 'Windows Runner 的编码/路径、缺依赖、超时、签名缺失是最常见四类，先考虑它们再看具体报错。'
    + '不要输出思考过程或任何 JSON 之外的文字。';
  const metaStr = JSON.stringify(meta || {}, null, 2).slice(0, 2500);
  const logStr = String(logText || '').slice(0, 14000);
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: '运行信息：\n' + metaStr + '\n\n日志摘录：\n' + logStr }
  ];
  try {
    const r = await postChatWithFallback(messages, { maxTokens: 1800, maxReply: 4000 });
    if (!r.ok) return Object.assign({ configured: true }, r);
    const parsed = pickJson(r.reply, 'object');
    if (parsed && typeof parsed === 'object') return { ok: true, configured: true, analysis: parsed };
    return { ok: true, configured: true, reply: r.reply };
  } catch (e) {
    return { ok: false, configured: true, reason: String(e && e.message || 'error').slice(0, 120) };
  }
}

/* 发版说明起草（#190）：按 git 提交与变更文件写 Markdown 草稿。
   只出草稿，不写 release-notes.json；口径要求：说人话、不吹、不编造未发生的改动。 */
async function draftReleaseNotes(meta, gitText, styleSample) {
  if (!isConfigured()) return { ok: false, configured: false, reason: 'not-configured' };
  const system = '你是鸿汇影项目的发版说明编辑。给你版本号、提交列表、变更文件统计与既有文风样例。'
    + '输出一份中文 Markdown 发版说明草稿：开头一句总体说明，然后按「新增 / 修复 / 变更 / 其他」分组，'
    + '每组用「- 」列条目，每条不超过 32 字，动词开头，面向使用者说清"改了什么、有什么影响"。\n'
    + '规则：只写提交与变更文件能支撑的内容；推测的地方标注「（待确认）」；'
    + '不写版本号口号、不写"重大突破"这类空话、不列密钥/内网地址；没有内容的组直接省略；'
    + '不输出代码块围栏，不输出与本版本无关的历史条目。'
    + '严禁输出思考过程、自我检查、字数统计、"等等/嗯/可以"这类旁白；只给最终 Markdown 正文。';
  const metaStr = JSON.stringify(meta || {}, null, 2).slice(0, 1200);
  const gitStr = String(gitText || '').slice(0, 9000);
  const sample = String(styleSample || '').slice(0, 1500);
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: '版本信息：\n' + metaStr + '\n\n提交与变更：\n' + gitStr
      + (sample ? '\n\n既有文风样例（只学语气与粒度，不要照抄内容）：\n' + sample : '') }
  ];
  try {
    const r = await postChatWithFallback(messages, { maxTokens: 1800, maxReply: 5000 });
    return Object.assign({ configured: true }, r);
  } catch (e) {
    return { ok: false, configured: true, reason: String(e && e.message || 'error').slice(0, 120) };
  }
}

module.exports = { diagnose, analyze, translate, translateBatch, summarizeCi, draftReleaseNotes, isConfigured, config, ping, chat: postChatWithFallback };
