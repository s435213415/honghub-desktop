/**
 * 鸿汇影 · 发版说明起草（#190）
 * --------------------------------------------------------------
 *  - 起点：上一次改 package.json 的提交（版本 bump 的那一刻），到今天的工作区。
 *    这样「本次待发版改了什么」不会被上一个版本的历史淹没。
 *  - 取材：git log（去 merge 提交）+ diff --stat + 未提交改动；只给模型这些事实。
 *  - 产出：Markdown 草稿，落 server/data/release-notes-draft.md 与带时间戳的副本，
 *    **不写** scripts/release-notes.json —— 那份文件由人审后手工合并。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const aiAdvisor = require('./ai-advisor');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(__dirname, 'data');
const LIVE = path.join(DATA, 'release-notes-draft.md');
const HIST = path.join(DATA, 'release-notes-drafts');

/* 本机仓库在 D:\ 下、属主与当前用户可能不一致，git 会以 dubious ownership 拒绝；
   统一带 safe.directory 前缀，避免"取不到提交"这种假空结果。 */
function git(args, maxBuffer) {
  const r = spawnSync('git', ['-c', 'safe.directory=' + ROOT.replace(/\\/g, '/')].concat(args), {
    cwd: ROOT, encoding: 'utf8', timeout: 20000, windowsHide: true,
    maxBuffer: maxBuffer || 20 * 1024 * 1024
  });
  if (r.status !== 0) return '';
  return String(r.stdout || '');
}

function versionMeta() {
  let version = '', versionCode = 0;
  try {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    version = String(p.version || '');
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'manifest.json'), 'utf8'));
    versionCode = Number((((m || {}).release || {}).latest || {}).versionCode) || 0;
  } catch (e) { /* 缺文件时留空 */ }
  return { version, versionCode };
}

/** 上次动过 package.json 的那次提交之前 → 本次范围起点 */
function defaultSince() {
  const arr = git(['log', '-n', '2', '--format=%H', '--', 'package.json']).trim().split(/\s+/).filter(Boolean);
  if (arr.length >= 2) return arr[1];
  if (arr.length === 1) return arr[0] + '^';
  return 'HEAD~20';
}

function styleSample() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'release-notes.json'), 'utf8')) || {};
    const keys = Object.keys(d);
    if (!keys.length) return '';
    const v = keys[0];
    const arr = Array.isArray(d[v]) ? d[v] : [];
    return arr.slice(0, 5).join('\n');
  } catch (e) { return ''; }
}

function collect(since) {
  const base = String(since || '').trim() || defaultSince();
  const commits = git(['log', '--no-merges', '--pretty=format:%h %s', base + '..HEAD'])
    .trim().split('\n').filter(Boolean).slice(0, 200);
  let stat = git(['diff', '--stat', base + '..HEAD']).trim();
  if (stat.length > 5000) stat = stat.slice(0, 2500) + '\n…\n' + stat.slice(-2500);
  const dirtyList = git(['status', '--short']).trim().split('\n')
    .filter((l) => l && !/^ D releases\//.test(l)).slice(0, 120);
  let dirtyStat = git(['diff', '--stat']).trim();
  if (dirtyStat.length > 3000) dirtyStat = dirtyStat.slice(0, 3000);
  return {
    since: base,
    commits,
    stat,
    dirty: { files: dirtyList, stat: dirtyStat },
    counts: { commits: commits.length, dirtyFiles: dirtyList.length }
  };
}

function buildGitText(c) {
  const parts = [];
  parts.push('提交（' + c.commits.length + ' 条）：\n' + (c.commits.join('\n') || '（无）'));
  parts.push('已提交变更统计：\n' + (c.stat || '（无）'));
  if (c.dirty.files.length) {
    parts.push('未提交改动（' + c.dirty.files.length + ' 个文件）：\n' + c.dirty.files.join('\n'));
    if (c.dirty.stat) parts.push('未提交变更统计：\n' + c.dirty.stat);
  }
  return parts.join('\n\n');
}

/* 只留结构行：标题 / 条目 / 一句导语。模型的旁白（"嗯""等等""字数检查"）
   一律丢掉——文风可以商量，交付物不能带思考残渣。 */
function sanitizeNotes(text) {
  const out = [];
  let intro = '';
  String(text || '').split(/\r?\n/).forEach((raw) => {
    const t = raw.trim();
    if (!t) return;
    if (/^#{2,4}\s/.test(t)) { if (out.length && out[out.length - 1] !== '') out.push(''); out.push(t); return; }
    const m = /^([-*]|\d+\.)\s+(.+)$/.exec(t);
    if (m) { out.push('- ' + m[2].replace(/\s+$/, '')); return; }
    if (!intro && !out.length && t.length <= 90 && /[。.!！]$/.test(t)
        && !/(嗯|等等|可以。|字数|条目|检查)/.test(t)) intro = t;
  });
  const body = (intro ? intro + '\n\n' : '') + out.join('\n');
  return body.replace(/\n{3,}/g, '\n\n').trim();
}

async function draft(opts) {
  opts = opts || {};
  const meta = versionMeta();
  const ctx = collect(opts.since);
  const ai = await aiAdvisor.draftReleaseNotes(
    { version: meta.version, versionCode: meta.versionCode, since: ctx.since },
    buildGitText(ctx),
    styleSample()
  );
  if (!ai.ok) return Object.assign({ since: ctx.since, counts: ctx.counts }, ai);
  const clean = sanitizeNotes(ai.reply);
  const text = '### ' + meta.version + '（AI 草稿 · 待人工审核）\n\n' + (clean || String(ai.reply || '').trim()) + '\n';
  let savedTo = '';
  try {
    fs.mkdirSync(HIST, { recursive: true });
    fs.writeFileSync(LIVE, text);
    savedTo = LIVE;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    fs.writeFileSync(path.join(HIST, meta.version + '-' + stamp + '.md'), text);
  } catch (e) { /* 落盘失败不影响返回草稿 */ }
  return { ok: true, configured: ai.configured, version: meta.version, versionCode: meta.versionCode,
    since: ctx.since, counts: ctx.counts, draft: text, savedTo };
}

module.exports = { draft, collect, defaultSince, versionMeta };
