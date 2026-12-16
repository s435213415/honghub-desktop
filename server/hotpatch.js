/* 鸿汇影 · Web 层定向热补丁（1.7.153）
   --------------------------------------------------------------
   解决「改一点界面 / 逻辑就要重新出 100MB 整包」：补丁包由若干 JS/CSS 小文件组成，
   带适用条件（平台 / 架构 / 最低最高版本 / 内存档），设备启动时带自己的设备指纹来查，
   完全匹配才下发并校验 SHA-256 后执行；匹配不上就不下发，绝不跨机型盲推。
   数据：server/data/hotpatch/patches.json + files/<id>/<文件名>
   API：publish() / list() / deactivate() / check(fp) / readFile(id, path)
   注意：原生壳（Electron 主进程 / 开鸿 ArkTS）改不了热补丁，仍走整包。 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, 'data', 'hotpatch');
const FILE = path.join(DIR, 'patches.json');

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (o && Array.isArray(o.patches)) return o;
  } catch (e) { /* 首次运行 */ }
  return { schema: 1, updatedAt: null, patches: [] };
}
function save(o) {
  fs.mkdirSync(DIR, { recursive: true });
  o.updatedAt = new Date().toISOString();
  fs.writeFileSync(FILE, JSON.stringify(o, null, 2) + '\n', 'utf8');
}
function safeId(s) { return String(s || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40); }
function safeFile(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!s || /\.\./.test(s) || !/^[a-zA-Z0-9._/-]+$/.test(s)) return '';
  return s;
}
function verNums(v) {
  const m = String(v || '').match(/\d+/g) || [];
  return m.slice(0, 4).map((x) => Number(x) || 0);
}
function cmpVer(a, b) {
  const x = verNums(a), y = verNums(b);
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function normList(v) {
  if (v == null || v === '') return null;
  const a = Array.isArray(v) ? v : String(v).split(/[,|]/);
  const out = a.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  return out.length ? out : null;
}

/* 发布一个补丁：files=[{path:'fix.js', content:'...' 或 base64:'...'}] */
function publish(body) {
  body = body || {};
  const id = safeId(body.id) || ('p' + Date.now().toString(36));
  const version = String(body.version || id).slice(0, 40);
  const targets = body.targets && typeof body.targets === 'object' ? body.targets : {};
  const filesIn = Array.isArray(body.files) ? body.files : [];
  if (!filesIn.length) return { ok: false, error: '至少要有一个补丁文件（files）' };
  const cleanTargets = {};
  const plats = normList(targets.platform); if (plats && !(plats.length === 1 && plats[0] === 'all')) cleanTargets.platform = plats;
  const archs = normList(targets.arch); if (archs && !(archs.length === 1 && archs[0] === 'all')) cleanTargets.arch = archs;
  const tiers = normList(targets.tier); if (tiers) cleanTargets.tier = tiers;
  if (targets.minVersion) cleanTargets.minVersion = String(targets.minVersion).slice(0, 24);
  if (targets.maxVersion) cleanTargets.maxVersion = String(targets.maxVersion).slice(0, 24);
  if (targets.minAppCode) cleanTargets.minAppCode = Number(targets.minAppCode) || 0;
  if (targets.maxAppCode) cleanTargets.maxAppCode = Number(targets.maxAppCode) || 0;

  const baseDir = path.join(DIR, 'files', id);
  fs.mkdirSync(baseDir, { recursive: true });
  /* 同 id 重发：先清掉旧文件，避免残留旧版本资源 */
  try { for (const f of fs.readdirSync(baseDir)) fs.unlinkSync(path.join(baseDir, f)); } catch (e) {}
  const files = [];
  for (const f of filesIn) {
    const rel = safeFile(f && f.path);
    if (!rel) return { ok: false, error: '非法文件名：' + (f && f.path) };
    let buf;
    if (f.base64) buf = Buffer.from(String(f.base64), 'base64');
    else buf = Buffer.from(String(f.content == null ? '' : f.content), 'utf8');
    if (buf.length > 2 * 1024 * 1024) return { ok: false, error: rel + ' 超过单文件 2MB 上限' };
    const out = path.join(baseDir, path.basename(rel));
    fs.writeFileSync(out, buf);
    files.push({ path: path.basename(rel), sha256: sha256(buf), size: buf.length });
  }
  const o = load();
  const item = {
    id, version, targets: cleanTargets, files,
    note: String(body.note || '').slice(0, 200),
    active: body.active !== false,
    createdAt: new Date().toISOString()
  };
  o.patches = o.patches.filter((p) => p.id !== id);
  o.patches.unshift(item);
  /* 最多留 30 个补丁包 */
  const drop = o.patches.slice(30);
  o.patches = o.patches.slice(0, 30);
  for (const d of drop) { try { fs.rmSync(path.join(DIR, 'files', d.id), { recursive: true, force: true }); } catch (e) {} }
  save(o);
  return { ok: true, patch: item };
}

function list() { return { ok: true, patches: load().patches.map((p) => Object.assign({}, p, { urlBase: '/hotpatch/' + p.id + '/' })) }; }

function deactivate(id) {
  const o = load();
  id = safeId(id);
  let hit = null;
  o.patches.forEach((p) => { if (p.id === id) { p.active = false; p.deactivatedAt = new Date().toISOString(); hit = p; } });
  if (!hit) return { ok: false, error: '没有这个补丁：' + id };
  save(o);
  return { ok: true, patch: hit };
}

function matchTarget(t, fp) {
  if (!t || typeof t !== 'object') return true;
  const plat = String(fp.platform || '').toLowerCase();
  const arch = String(fp.arch || '').toLowerCase();
  const tier = String(fp.tier || '').toLowerCase();
  if (t.platform && t.platform.indexOf(plat) < 0) return false;
  /* 设备没上报架构 / 内存档（纯浏览器预览）时不做该维度限制；上报了就严格匹配 */
  if (t.arch && arch && arch !== 'web' && t.arch.indexOf(arch) < 0) return false;
  if (t.tier && tier && t.tier.indexOf(tier) < 0) return false;
  if (fp.version) {
    if (t.minVersion && cmpVer(fp.version, t.minVersion) < 0) return false;
    if (t.maxVersion && cmpVer(fp.version, t.maxVersion) > 0) return false;
  }
  const code = Number(fp.appCode) || 0;
  if (code) {
    if (t.minAppCode && code < Number(t.minAppCode)) return false;
    if (t.maxAppCode && code > Number(t.maxAppCode)) return false;
  }
  return true;
}

/* 设备带指纹查询：返回最匹配的一个 active 补丁（多匹配取最新发布） */
function check(fp) {
  fp = fp || {};
  const o = load();
  const hit = o.patches.find((p) => p && p.active !== false && matchTarget(p.targets, fp));
  if (!hit) return { ok: true, patch: null };
  return {
    ok: true,
    patch: {
      id: hit.id, version: hit.version, note: hit.note || '', targets: hit.targets || {},
      createdAt: hit.createdAt,
      files: hit.files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, url: '/hotpatch/' + hit.id + '/' + f.path }))
    }
  };
}

/* 取补丁文件内容（只认 patches.json 里登记过的 id + 文件名，防目录穿越） */
function readFile(id, name) {
  id = safeId(id); name = path.basename(String(name || ''));
  if (!id || !name) return null;
  const o = load();
  const p = o.patches.find((x) => x.id === id);
  if (!p || !p.files.some((f) => f.path === name)) return null;
  const full = path.join(DIR, 'files', id, name);
  try { return { buf: fs.readFileSync(full), ext: path.extname(name).toLowerCase() }; } catch (e) { return null; }
}

module.exports = { publish, list, deactivate, check, readFile, matchTarget, cmpVer, DIR, FILE };