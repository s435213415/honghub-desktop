/**
 * 鸿汇影 · 云端 CI 失败归因（#189）
 * --------------------------------------------------------------
 *  - 取 GitHub Actions 运行日志 → 裁剪（失败步骤尾部 + 关键错误行）→ 交 ai-advisor 归因。
 *  - 令牌来源，依次：KH_GH_TOKEN / GH_TOKEN / GITHUB_TOKEN → git credential fill → ~/.git-credentials。
 *    令牌只在服务端用，不进日志、不回前端。
 *  - 结果按 runId 缓存 24 小时（server/data/ci-ai-summary.json），同一跑重看不重复烧 Token。
 *  - 只读：不改仓库、不触发重跑、不写日志文件。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const aiAdvisor = require('./ai-advisor');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(__dirname, 'data');
const CACHE = path.join(DATA, 'ci-ai-summary.json');
const CACHE_TTL = 24 * 60 * 60 * 1000;
const UA = 'HongHub-CI-AI/1.0';

/* 仓库坐标：优先读 git remote，读不到用默认值 */
function repoRef() {
  try {
    const r = spawnSync('git', ['-c', 'safe.directory=' + ROOT.replace(/\\/g, '/'), 'config', '--get', 'remote.origin.url'], { cwd: ROOT, encoding: 'utf8', timeout: 5000, windowsHide: true });
    const u = String(r.stdout || '').trim();
    const m = /github\.com[/:]([^/]+)\/([^/\s]+?)(?:\.git)?$/.exec(u);
    if (m) return { owner: m[1], repo: m[2] };
  } catch (e) { /* 继续用默认 */ }
  return { owner: 's435213415', repo: 'honghub-desktop' };
}

function token() {
  const env = process.env.KH_GH_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (env && String(env).trim()) return String(env).trim();
  try {
    const r = spawnSync('git', ['credential', 'fill'], {
      cwd: ROOT, encoding: 'utf8', timeout: 8000, windowsHide: true,
      input: 'protocol=https\nhost=github.com\n\n'
    });
    const m = /^password=(.+)$/m.exec(String(r.stdout || ''));
    if (m && m[1].trim()) return m[1].trim();
  } catch (e) { /* 继续看凭据文件 */ }
  try {
    const p = path.join(os.homedir(), '.git-credentials');
    const m = /https:\/\/[^:]+:([^@]+)@github\.com/.exec(fs.readFileSync(p, 'utf8'));
    if (m && m[1]) return decodeURIComponent(m[1]);
  } catch (e) { /* 无令牌 */ }
  return '';
}

/** GitHub REST GET，自动跟随重定向；返回 { status, headers, body(Buffer) } */
function ghGet(apiPath, opts) {
  opts = opts || {};
  const tk = token();
  if (!tk) return Promise.resolve({ status: 0, reason: 'no-token' });
  let attempts = 0;
  const go = (url, withAuth) => new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { resolve({ status: 0, reason: 'bad url' }); return; }
    const headers = { 'User-Agent': UA, 'Accept': opts.accept || 'application/vnd.github+json' };
    if (withAuth) headers.Authorization = 'Bearer ' + tk;
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers, timeout: opts.timeout || 20000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (++attempts > 5) { resolve({ status: 0, reason: 'too many redirects' }); return; }
        const next = new URL(res.headers.location, url).toString();
        const sameHost = new URL(next).hostname === u.hostname;
        go(next, sameHost).then(resolve);
        return;
      }
      const chunks = [];
      let bytes = 0;
      const cap = opts.maxBytes || 64 * 1024 * 1024;
      res.on('data', (d) => { bytes += d.length; if (bytes <= cap) chunks.push(d); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', () => resolve({ status: 0, reason: 'stream error' }));
    });
    req.on('error', (e) => resolve({ status: 0, reason: String(e && e.message || 'network').slice(0, 120) }));
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve({ status: 0, reason: 'timeout' }); });
    req.end();
  });
  return go('https://api.github.com' + apiPath, true);
}

function jsonOf(r) {
  try { return JSON.parse(r.body.toString('utf8')); } catch (e) { return null; }
}

/* 最小 ZIP 读取：日志接口回的是 zip，包里每个 job/step 一个 .txt。
   只支持 store/deflate（GitHub 就用这两种），带条数与解压体积上限。 */
function unzip(buf) {
  let eo = -1;
  const floor = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eo = i; break; }
  }
  if (eo < 0) throw new Error('not a zip');
  const total = buf.readUInt16LE(eo + 10);
  let p = buf.readUInt32LE(eo + 16);
  const out = [];
  let budget = 120 * 1024 * 1024;
  for (let n = 0; n < Math.min(total, 800); n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    try {
      const lnlen = buf.readUInt16LE(lho + 26);
      const lxlen = buf.readUInt16LE(lho + 28);
      const start = lho + 30 + lnlen + lxlen;
      let data = buf.slice(start, start + csize);
      if (method === 8) data = zlib.inflateRawSync(data);
      else if (method !== 0) data = Buffer.alloc(0);
      budget -= data.length;
      if (budget > 0) out.push({ name, text: data.toString('utf8') });
    } catch (e) { /* 单条坏不影响其它条 */ }
    p += 46 + nlen + xlen + clen;
    if (budget <= 0) break;
  }
  return out;
}

/* 强信号：真正的失败行；弱信号（"failed"这种普通词）容易误命中，不算 */
const STRONG_RE = /(##\[error\]|npm ERR!|(^|\s)(Error|ERROR|Exception|Traceback|EACCES|ENOENT|EPERM|ModuleNotFoundError):|error TS\d|Cannot find module|is not recognized as|Command failed|Process completed with exit code)/;
/* 噪声：上传进度、清理收尾、命令回显——量大且与根因无关，先剔掉再找错误上下文 */
const NOISE_RE = /^(Uploaded bytes \d+|d bytes \d+|Post job cleanup\.|\[command\]|Temporarily overriding HOME=|Adding repository directory|Cleaning up orphan processes|Finishing: |##\[group\]|##\[endgroup\]|Finalizing artifact upload|Artifact .*successfully|Artifact download URL:|Download action repository|git version |Setting up job|Complete job|Evaluate and set environment|with:|env:|shell: |\s{2,}[A-Za-z_][A-Za-z0-9_]*: )/;

function cleanLine(l) {
  return String(l || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '')
    .replace(/\s+$/, '');
}

/* 条目名两种形态：`0_Windows 正式出包.txt` 与 `Windows 正式出包/system.txt`，都归到同一个 job */
function jobOf(name) {
  const n = String(name || '');
  if (n.indexOf('/') >= 0) return n.split('/')[0];
  return n.replace(/^\d+_/, '').replace(/\.txt$/i, '') || 'run';
}

/** 把整包日志裁成「每个 job 的错误行 + 失败尾部」，保留原始顺序，总长受限 */
function trimLogs(entries, maxChars) {
  const groups = new Map();
  entries.forEach((e) => {
    const n = String(e.name || '');
    if (/\/system\.txt$/i.test(n)) return;   /* 这一步只是 job 初始化元数据，没有排障价值 */
    const job = jobOf(n);
    if (!groups.has(job)) groups.set(job, []);
    groups.get(job).push(e.text || '');
  });
  const parts = [];
  groups.forEach((texts, job) => {
    const raw = texts.join('\n').split(/\r?\n/).map(cleanLine).filter((l) => l.trim());
    const lines = raw.filter((l) => !NOISE_RE.test(l));
    const anchors = [];
    lines.forEach((l, i) => { if (STRONG_RE.test(l)) anchors.push(i); });
    const keep = new Set();
    /* 每个错误行前后各留一段上下文：根因通常在 ##[error] 上方几十行 */
    anchors.slice(-4).forEach((i) => {
      for (let k = Math.max(0, i - 30); k <= Math.min(lines.length - 1, i + 2); k++) keep.add(k);
    });
    const tailFrom = Math.max(0, lines.length - 30);
    for (let i = tailFrom; i < lines.length; i++) keep.add(i);
    if (!keep.size) for (let i = Math.max(0, lines.length - 60); i < lines.length; i++) keep.add(i);
    const idx = Array.from(keep).sort((a, b) => a - b);
    let block = idx.map((i) => lines[i]).join('\n');
    if (block.length > 2600) block = '…\n' + block.slice(-2600);
    parts.push('=== [' + job + '] 原始 ' + raw.length + ' 行 / 去噪 ' + lines.length + ' 行 ===\n' + block);
  });
  let out = parts.join('\n\n');
  if (out.length > maxChars) out = out.slice(0, Math.floor(maxChars / 2)) + '\n\n…（中段省略）…\n\n' + out.slice(-Math.floor(maxChars / 2));
  return out;
}

async function recentRuns(limit) {
  const { owner, repo } = repoRef();
  const n = Math.min(20, Math.max(1, Number(limit) || 10));
  const r = await ghGet('/repos/' + owner + '/' + repo + '/actions/runs?per_page=' + n);
  if (r.status !== 200) return { ok: false, reason: r.reason || ('HTTP ' + r.status) };
  const j = jsonOf(r) || {};
  const runs = (j.workflow_runs || []).map((x) => ({
    id: x.id, name: x.name || x.display_title || '', event: x.event,
    branch: x.head_branch, sha: String(x.head_sha || '').slice(0, 8),
    status: x.status, conclusion: x.conclusion, createdAt: x.created_at,
    url: x.html_url
  }));
  return { ok: true, runs };
}

async function runContext(runId) {
  const { owner, repo } = repoRef();
  const base = '/repos/' + owner + '/' + repo + '/actions/runs/' + runId;
  const rr = await ghGet(base);
  if (rr.status !== 200) return { ok: false, reason: rr.reason || ('run HTTP ' + rr.status) };
  const run = jsonOf(rr) || {};
  const jr = await ghGet(base + '/jobs?per_page=50');
  const jobs = [];
  if (jr.status === 200) {
    const jj = jsonOf(jr) || {};
    (jj.jobs || []).forEach((j) => {
      jobs.push({
        name: j.name, conclusion: j.conclusion, startedAt: j.started_at,
        failedSteps: (j.steps || []).filter((s) => s.conclusion === 'failure').map((s) => s.name)
      });
    });
  }
  const lr = await ghGet(base + '/logs', { accept: 'application/vnd.github+json' });
  let logText = '';
  let logNote = '';
  if (lr.status === 200 && lr.body && lr.body.length) {
    try { logText = trimLogs(unzip(lr.body), 12000); }
    catch (e) { logNote = '日志解压失败：' + String(e && e.message || e).slice(0, 80); }
  } else if (lr.status === 410) logNote = '日志已过期（Actions 默认保留 90 天，私有仓库可能更短）';
  else logNote = '取日志失败：' + (lr.reason || ('HTTP ' + lr.status));
  return {
    ok: true,
    run: {
      id: run.id, name: run.name || run.display_title || '', conclusion: run.conclusion,
      status: run.status, branch: run.head_branch, sha: String(run.head_sha || '').slice(0, 8),
      event: run.event, createdAt: run.created_at, url: run.html_url,
      attempts: run.run_attempt
    },
    jobs, logText, logNote
  };
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeCache(obj) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(CACHE, JSON.stringify(obj, null, 2) + '\n'); } catch (e) {}
}

/** 主入口：取一次运行的日志并归因，带 24h 缓存 */
async function summarize(runId, opts) {
  opts = opts || {};
  const cache = readCache();
  const k = String(runId || 'latest');
  if (!opts.refresh && cache[k] && (Date.now() - (cache[k].at || 0) < CACHE_TTL)) {
    return Object.assign({ cached: true }, cache[k].data);
  }
  let ctx;
  if (runId) {
    ctx = await runContext(runId);
  } else {
    const list = await recentRuns(8);
    if (!list.ok) return { ok: false, reason: list.reason };
    const failed = (list.runs || []).find((x) => x.conclusion === 'failure' || x.conclusion === 'timed_out' || x.conclusion === 'cancelled');
    if (!failed) return { ok: false, reason: 'no failed run' };
    ctx = await runContext(failed.id);
  }
  if (!ctx.ok) return { ok: false, reason: ctx.reason };
  const meta = { run: ctx.run, jobs: ctx.jobs, logNote: ctx.logNote };
  const ai = await aiAdvisor.summarizeCi(meta, ctx.logText);
  const out = {
    ok: !!ai.ok, reason: ai.reason, configured: ai.configured,
    run: ctx.run, jobs: ctx.jobs, logNote: ctx.logNote,
    analysis: ai.analysis, reply: ai.reply,
    logChars: ctx.logText.length
  };
  if (out.ok) {
    cache[k] = { at: Date.now(), data: Object.assign({}, out, { ok: true }) };
    writeCache(cache);
  }
  return out;
}

module.exports = { summarize, recentRuns, runContext, repoRef, hasToken: () => !!token() };
