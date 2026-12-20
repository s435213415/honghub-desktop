/**
 * 鸿汇影 · AI 直接改项目源码（1.7.172）
 * --------------------------------------------------------------
 * 流程：选文件 → 大白话描述要改什么 → AI 输出 SEARCH/REPLACE 补丁块 →
 *       服务端精确套用生成 diff → 门禁（node --check / JSON 解析）→
 *       人工在 /admin/ai-code 看 diff 后点「确认写入」→ 写盘并 git 提交（只提交这一个文件）→
 *       不满意可「回滚」把文件恢复成修改前内容。
 *
 * 只允许开发端（DEV_MODE）调用；只改仓库内的源码文件，拒绝 node_modules/dist/releases/.git/data 等目录。
 * 不自动发布、不自动推送远端：提交只到本地 git，push 仍需人工执行（或面板另开按钮）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');
const hotpatchAi = require('./hotpatch-ai');

const SERVER = __dirname;
const ROOT = path.resolve(SERVER, '..');
const DATA = path.join(SERVER, 'data', 'ai-code');
const PROP = path.join(DATA, 'proposals');
const MAX_FILE = 160 * 1024;

const DENY_DIRS = ['node_modules', 'dist', 'releases', '.git', '.cache', 'vendor'];
const DENY_REL = [/^server\/data(\/|$)/i, /^server\/public(\/|$)/i, /^.*\.(png|jpg|jpeg|gif|ico|zip|exe|hap|db|sqlite|log)$/i];
const ALLOW_EXT = ['.js', '.cjs', '.mjs', '.json', '.html', '.css', '.md', '.txt', '.ts', '.ets', '.ps1', '.cmd', '.vbs', '.yml', '.yaml'];

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function safeRel(p) {
  let s = String(p || '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
  if (!s || s.indexOf('..') >= 0 || s.charAt(0) === '/') return '';
  if (!/^[a-zA-Z0-9._\-\/一-龥]+$/.test(s)) return '';
  for (const d of DENY_DIRS) if (s === d || s.indexOf(d + '/') === 0) return '';
  for (const re of DENY_REL) if (re.test(s)) return '';
  const ext = path.extname(s).toLowerCase();
  if (ALLOW_EXT.indexOf(ext) < 0) return '';
  const full = path.resolve(ROOT, s);
  if (full.indexOf(ROOT + path.sep) !== 0) return '';
  return s;
}

function listCandidateFiles() {
  const out = [];
  function walk(rel, depth) {
    if (depth > 4 || out.length > 4000) return;
    const dir = rel ? path.join(ROOT, rel) : ROOT;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') && e.name !== '.env.example') continue;
      const r = rel ? (rel + '/' + e.name) : e.name;
      if (e.isDirectory()) {
        if (DENY_DIRS.indexOf(e.name) >= 0) continue;
        if (/^server\/data$/i.test(r)) continue;
        walk(r, depth + 1);
      } else if (e.isFile()) {
        if (safeRel(r)) {
          let size = 0; try { size = fs.statSync(path.join(ROOT, r)).size; } catch (e) {}
          out.push({ path: r, size: size });
        }
      }
    }
  }
  walk('', 0);
  return out;
}

/* 按关键词在仓库源码里找文件（返回命中的行号与片段） */
function search(q, limit) {
  q = String(q || '').trim();
  if (!q) return { ok: false, error: '先输入关键词（函数名 / 中文文案 / 路由路径都行）' };
  const res = [];
  const needle = q.toLowerCase();
  const files = listCandidateFiles();
  for (const f of files) {
    if (f.size > 600 * 1024) continue;
    let txt = '';
    try { txt = fs.readFileSync(path.join(ROOT, f.path), 'utf8'); } catch (e) { continue; }
    if (txt.toLowerCase().indexOf(needle) < 0) continue;
    const lines = txt.split(/\r?\n/);
    const hits = [];
    for (let i = 0; i < lines.length && hits.length < 5; i++) {
      if (lines[i].toLowerCase().indexOf(needle) >= 0) hits.push({ line: i + 1, text: lines[i].trim().slice(0, 160) });
    }
    res.push({ path: f.path, size: f.size, count: hits.length, hits: hits });
    if (res.length >= (limit || 20)) break;
  }
  return { ok: true, q: q, total: res.length, files: res };
}

function checkContent(rel, content) {
  const ext = path.extname(rel).toLowerCase();
  const tmp = path.join(os.tmpdir(), 'kh-aicode-' + crypto.randomBytes(4).toString('hex') + ext);
  try {
    if (ext === '.json') {
      try { JSON.parse(content); return { ok: true, checks: ['JSON 解析通过'] }; }
      catch (e) { return { ok: false, error: 'JSON 解析不通过：' + e.message }; }
    }
    if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
      fs.writeFileSync(tmp, content, 'utf8');
      try { execFileSync(process.execPath, ['--check', tmp], { timeout: 15000, stdio: 'pipe' }); return { ok: true, checks: ['node --check 语法通过'] }; }
      catch (e) {
        const msg = String((e && e.stderr) || (e && e.message) || e).split('\n').slice(0, 6).join(' ').slice(0, 400);
        return { ok: false, error: 'node --check 不通过：' + msg };
      }
    }
    return { ok: true, checks: ['该类型无自动语法校验，请人工确认'] };
  } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
}

function systemPrompt() {
  return [
    '你是鸿汇影桌面端/中枢项目（Node.js + Electron + Web 前端）的源码修改助手。',
    '你只能通过 SEARCH/REPLACE 块提出改动，系统会按块在你的原文上做精确字符串替换。',
    '输出格式（可以多个块，不要 markdown 围栏、不要任何解释文字）：',
    '<<<<<<< SEARCH',
    '（从文件原文逐字复制的一段代码，必须与原文完全一致——包括空格和缩进，并带足够上下文保证唯一）',
    '=======',
    '（修改后的代码）',
    '>>>>>>> REPLACE',
    '规则：',
    '1) SEARCH 内容必须逐字逐行匹配给定文件原文，不要省略号、不要改缩进、不要重排代码。',
    '2) 只改和需求相关的行，不动无关代码；注释与文案用中文。',
    '3) 不引入新依赖，不用网络请求，不写危险 eval/new Function。',
    '4) 改完能通过语法检查：括号、引号、花括号、try/catch 成对。',
    '5) 至少输出一个有效的 SEARCH/REPLACE 块；做不到就直接输出一行 NO_CHANGE 并说明原因。'
  ].join('\n');
}

function userPrompt(rel, content, problem, extra) {
  const L = [];
  L.push('文件路径：' + rel);
  L.push('需求：' + String(problem || '').trim());
  if (extra) L.push('补充要求：' + String(extra).trim());
  L.push('');
  L.push('文件原文：');
  L.push('```');
  L.push(content);
  L.push('```');
  L.push('');
  L.push('请只输出 SEARCH/REPLACE 块。');
  return L.join('\n');
}

function parseBlocks(reply) {
  const txt = String(reply || '').replace(/\r\n/g, '\n');
  const out = [];
  const re = /<{5,}\s*SEARCH[ \t]*\n([\s\S]*?)\n={5,}[ \t]*\n([\s\S]*?)\n>{5,}\s*REPLACE/g;
  let m;
  while ((m = re.exec(txt))) out.push({ search: m[1], replace: m[2] });
  return out;
}

function applyBlocks(content, blocks) {
  let cur = content;
  const applied = [];
  const failed = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const s = b.search;
    if (!s) { failed.push({ i: i + 1, why: '搜索块为空' }); continue; }
    const idx = cur.indexOf(s);
    if (idx < 0) { failed.push({ i: i + 1, why: '原文里找不到搜索块内容', head: s.slice(0, 100) }); continue; }
    if (cur.indexOf(s, idx + 1) >= 0) { /* 多处匹配时只替换第一处，仍算成功，但提示 */ }
    cur = cur.slice(0, idx) + b.replace + cur.slice(idx + s.length);
    applied.push(i + 1);
  }
  return { content: cur, applied: applied, failed: failed };
}

function ensureDirs() { try { fs.mkdirSync(PROP, { recursive: true }); } catch (e) {} }

async function draftEdit(body) {
  const b = body && typeof body === 'object' ? body : {};
  const t0 = Date.now();
  const rel = safeRel(b.path);
  if (!rel) return { ok: false, error: '文件路径不合法或不允许修改（只支持仓库内源码文件；node_modules/dist/releases/data 不可改）' };
  const full = path.join(ROOT, rel);
  let baseContent;
  try { baseContent = fs.readFileSync(full, 'utf8'); } catch (e) { return { ok: false, error: '读取文件失败：' + ((e && e.message) || e) }; }
  if (Buffer.byteLength(baseContent, 'utf8') > MAX_FILE) return { ok: false, error: '文件超过 ' + Math.round(MAX_FILE / 1024) + 'KB，AI 一次改不动，请拆小或选更小的文件' };
  const problem = String(b.problem || b.instruction || '').trim();
  if (!problem) return { ok: false, error: '先用大白话写一下要改什么' };
  const extra = String(b.extra || '').trim();

  const msgs = [
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: userPrompt(rel, baseContent, problem, extra) }
  ];
  let r = await hotpatchAi.streamChat(msgs, { maxTokens: 2400, timeoutMs: Number(b.waitMs) || 150000, temperature: 0.1 });
  if (!r || !r.ok) return { ok: false, error: 'AI 生成失败：' + String((r && r.reason) || '未知') };
  const cleanReply = function (x) { return String(x || '').replace(/```[a-zA-Z0-9_-]*\n?/g, '').replace(/```/g, ''); };
  let reply = cleanReply(r.reply);
  let blocks = parseBlocks(r.reply);
  if (!blocks.length) blocks = parseBlocks(reply);
  /* 模型偷懒回 NO_CHANGE / 没按格式输出：明确催一次（小模型常见，催一次通常就会照做） */
  if (!blocks.length) {
    const strong = '这是一个明确可执行的修改需求：' + problem + '。请不要回答 NO_CHANGE 或解释，直接按格式输出至少一个 SEARCH/REPLACE 块，SEARCH 部分逐字复制文件原文中要改的那几行。';
    const r2 = await hotpatchAi.streamChat([
      { role: 'system', content: systemPrompt() },
      { role: 'user', content: userPrompt(rel, baseContent, problem, extra) },
      { role: 'assistant', content: String(r.reply || '').slice(0, 4000) },
      { role: 'user', content: strong }
    ], { maxTokens: 2400, timeoutMs: 150000, temperature: 0.1 });
    if (r2 && r2.ok) { r = r2; reply = cleanReply(r2.reply); blocks = parseBlocks(r2.reply); if (!blocks.length) blocks = parseBlocks(reply); }
  }
  if (!blocks.length) {
    if (/^\s*NO_CHANGE\b/i.test(reply)) return { ok: false, error: '模型认为不需要改：' + reply.slice(0, 160) };
    return { ok: false, error: '模型没有按 SEARCH/REPLACE 格式输出有效改动（可重试，或把需求描述得更具体）' };
  }
  let ap = applyBlocks(baseContent, blocks);
  /* 第一轮有块没套上：带着失败原因让模型重试一次 */
  if (ap.failed.length && !ap.applied.length) {
    const retry = await hotpatchAi.streamChat([
      { role: 'system', content: systemPrompt() },
      { role: 'user', content: userPrompt(rel, baseContent, problem, extra) },
      { role: 'assistant', content: String(r.reply || '').slice(0, 12000) },
      { role: 'user', content: '上面的 SEARCH 块和文件原文对不上（' + ap.failed.map((f) => f.why).join('；') + '）。请逐字复制文件原文的对应片段重新输出 SEARCH/REPLACE 块（不要解释）。' }
    ], { maxTokens: 2400, timeoutMs: 150000, temperature: 0.1 });
    if (retry && retry.ok) {
      const b2 = parseBlocks(retry.reply);
      if (b2.length) { ap = applyBlocks(baseContent, b2); }
    }
  }
  if (!ap.applied.length) {
    return { ok: false, error: 'AI 给的改动没能套到原文上（' + ap.failed.map((f) => f.why).join('；') + '），可重试或把需求写得具体些', failed: ap.failed };
  }
  if (ap.content === baseContent) return { ok: false, error: '模型给出的改动和原文件一模一样，没有实际变化' };

  const chk = checkContent(rel, ap.content);
  const diff = hotpatchAi.diffText(baseContent, ap.content);
  const id = 'src-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  const prop = {
    id: id, path: rel, problem: problem.slice(0, 300), extra: extra.slice(0, 300),
    baseHash: sha256(baseContent), newHash: sha256(ap.content),
    baseContent: baseContent, newContent: ap.content,
    diff: diff, checks: chk.checks || [], checkOk: chk.ok, checkError: chk.error || '',
    applied: ap.applied, failed: ap.failed,
    model: r.model || '', ms: Date.now() - t0,
    createdAt: new Date().toISOString(), status: chk.ok ? 'pending' : 'invalid'
  };
  ensureDirs();
  fs.writeFileSync(path.join(PROP, id + '.json'), JSON.stringify(prop, null, 2), 'utf8');
  return {
    ok: true, id: id, path: rel, diff: diff, checkOk: chk.ok, checkError: chk.error || '',
    checks: prop.checks, applied: prop.applied, failed: prop.failed, model: prop.model, ms: prop.ms,
    status: prop.status, message: chk.ok ? 'AI 已生成修改建议，检查 diff 后点「确认写入项目」' : '生成的门禁校验没通过，不能写入：' + chk.error
  };
}

function listProposals() {
  ensureDirs();
  let files = [];
  try { files = fs.readdirSync(PROP).filter((f) => f.endsWith('.json')); } catch (e) {}
  const out = [];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(PROP, f), 'utf8'));
      out.push({
        id: j.id, path: j.path, problem: j.problem, status: j.status, createdAt: j.createdAt,
        checkOk: j.checkOk, checkError: j.checkError || '', appliedAt: j.appliedAt || '', commit: j.commit || '',
        revertedAt: j.revertedAt || '', rejectAt: j.rejectAt || '', model: j.model || '', ms: j.ms || 0,
        added: j.diff && j.diff.added, removed: j.diff && j.diff.removed
      });
    } catch (e) {}
  }
  out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return { ok: true, proposals: out.slice(0, 60) };
}

function loadProposal(id) {
  id = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) return null;
  try { return JSON.parse(fs.readFileSync(path.join(PROP, id + '.json'), 'utf8')); } catch (e) { return null; }
}
function saveProposal(p) { ensureDirs(); fs.writeFileSync(path.join(PROP, p.id + '.json'), JSON.stringify(p, null, 2), 'utf8'); }

function git(args) {
  try {
    const out = execFileSync('git', args, { cwd: ROOT, timeout: 30000, encoding: 'utf8', env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }) });
    return { ok: true, out: String(out || '').trim() };
  } catch (e) {
    return { ok: false, error: String((e && e.stderr) || (e && e.message) || e).slice(0, 400) };
  }
}

async function approve(id) {
  const p = loadProposal(id);
  if (!p) return { ok: false, error: '找不到这条修改建议：' + id };
  if (p.status !== 'pending') return { ok: false, error: '这条建议当前状态是 ' + p.status + '，不能再写入（可重新生成）' };
  const full = path.join(ROOT, p.path);
  let curBuf;
  try { curBuf = fs.readFileSync(full); } catch (e) { return { ok: false, error: '目标文件读不到：' + ((e && e.message) || e) }; }
  if (sha256(curBuf) !== p.baseHash) return { ok: false, error: '文件在生成建议之后被改过了，为防覆盖别人改动已中止；请重新生成建议' };
  const chk = checkContent(p.path, p.newContent);
  if (!chk.ok) return { ok: false, error: '门禁校验不通过：' + chk.error };
  const tmp = full + '.aicode.tmp';
  try {
    fs.writeFileSync(tmp, p.newContent, 'utf8');
    fs.renameSync(tmp, full);
  } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} return { ok: false, error: '写入失败：' + ((e && e.message) || e) }; }
  p.status = 'applied'; p.appliedAt = new Date().toISOString();
  /* 只提交这一个文件。注意不要影响用户暂存区里别的文件：用 git add -- <file> && git commit -- <file> */
  const g1 = git(['add', '--', p.path]);
  if (g1.ok) {
    const msg = 'AI改码：' + p.path + ' — ' + String(p.problem || '').slice(0, 60);
    const g2 = git(['-c', 'user.name=HongHub-AI', '-c', 'user.email=ai@honghub.local', 'commit', '-m', msg, '--', p.path]);
    if (g2.ok) { p.commit = git(['rev-parse', '--short', 'HEAD']).out || ''; }
    else p.commitNote = '已写盘但 git 提交失败：' + (g2.error || '');
  } else p.commitNote = '已写盘但 git add 失败：' + (g1.error || '');
  saveProposal(p);
  try {
    ensureDirs();
    fs.appendFileSync(path.join(DATA, 'edits.jsonl'), JSON.stringify({ at: Date.now(), id: p.id, path: p.path, action: 'apply', commit: p.commit || '', problem: p.problem }) + '\n', 'utf8');
  } catch (e) {}
  return { ok: true, id: p.id, path: p.path, commit: p.commit || '', commitNote: p.commitNote || '', checks: chk.checks, message: '已写入 ' + p.path + (p.commit ? ('，已提交 git ' + p.commit) : '') + (p.commitNote ? ('（' + p.commitNote + '）') : '') };
}

function reject(id) {
  const p = loadProposal(id);
  if (!p) return { ok: false, error: '找不到这条修改建议：' + id };
  if (p.status !== 'pending' && p.status !== 'invalid') return { ok: false, error: '当前状态 ' + p.status + ' 不能驳回' };
  p.status = 'rejected'; p.rejectAt = new Date().toISOString();
  saveProposal(p);
  return { ok: true, id: p.id, status: p.status };
}

function revert(id) {
  const p = loadProposal(id);
  if (!p) return { ok: false, error: '找不到这条修改建议：' + id };
  if (p.status !== 'applied') return { ok: false, error: '只有已写入的建议才能回滚（当前 ' + p.status + '）' };
  const full = path.join(ROOT, p.path);
  let curBuf;
  try { curBuf = fs.readFileSync(full); } catch (e) { return { ok: false, error: '目标文件读不到：' + ((e && e.message) || e) }; }
  if (sha256(curBuf) !== p.newHash) return { ok: false, error: '文件在 AI 写入之后又改过，直接回滚会覆盖后续改动，已中止；请手动处理' };
  const tmp = full + '.aicode.tmp';
  try { fs.writeFileSync(tmp, p.baseContent, 'utf8'); fs.renameSync(tmp, full); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} return { ok: false, error: '回滚写盘失败：' + ((e && e.message) || e) }; }
  p.status = 'reverted'; p.revertedAt = new Date().toISOString();
  const g1 = git(['add', '--', p.path]);
  if (g1.ok) {
    const g2 = git(['-c', 'user.name=HongHub-AI', '-c', 'user.email=ai@honghub.local', 'commit', '-m', '回滚AI改码：' + p.path, '--', p.path]);
    if (g2.ok) p.revertCommit = git(['rev-parse', '--short', 'HEAD']).out || '';
    else p.commitNote = '已恢复文件但 git 提交失败：' + (g2.error || '');
  }
  saveProposal(p);
  try { ensureDirs(); fs.appendFileSync(path.join(DATA, 'edits.jsonl'), JSON.stringify({ at: Date.now(), id: p.id, path: p.path, action: 'revert' }) + '\n', 'utf8'); } catch (e) {}
  return { ok: true, id: p.id, path: p.path, message: '已把 ' + p.path + ' 恢复成 AI 修改前的内容' + (p.revertCommit ? ('（git ' + p.revertCommit + '）') : '') };
}

module.exports = { search: search, draftEdit: draftEdit, listProposals: listProposals, loadProposal: loadProposal, approve: approve, reject: reject, revert: revert, safeRel: safeRel, checkContent: checkContent, parseBlocks: parseBlocks };