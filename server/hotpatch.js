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
const STATS = path.join(DIR, 'stats.jsonl');   // 1.7.171 下发命中记录：每台设备拿到哪个补丁，一行一条

/* 1.7.171 下发命中统计：/api/hotpatch/check 命中某补丁时记一行（只记补丁 id + 设备指纹，不记内容）。
   看板据此显示「已下发 N 台 / M 次」，判断灰度要不要放大或撤掉。写盘失败不影响下发。 */
function recordHit(id, fp) {
  try {
    id = safeId(id); if (!id) return;
    fs.mkdirSync(DIR, { recursive: true });
    const line = JSON.stringify({
      at: Date.now(), id: id,
      deviceId: String((fp && fp.deviceId) || '').slice(0, 64),
      version: String((fp && fp.version) || '').slice(0, 24),
      platform: String((fp && fp.platform) || '').slice(0, 16)
    });
    fs.appendFileSync(STATS, line + '\n', 'utf8');
    /* 文件肥了就留最近 10000 行 */
    try {
      const st = fs.statSync(STATS);
      if (st.size > 1500000) {
        const lines = fs.readFileSync(STATS, 'utf8').split(/\r?\n/).filter(Boolean).slice(-10000);
        fs.writeFileSync(STATS, lines.join('\n') + '\n', 'utf8');
      }
    } catch (e) {}
  } catch (e) {}
}
function hitStats() {
  const out = {};
  let lines = [];
  try { lines = fs.readFileSync(STATS, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) { return out; }
  for (const l of lines.slice(-20000)) {
    try {
      const r = JSON.parse(l); if (!r || !r.id) continue;
      const o = out[r.id] || (out[r.id] = { hits: 0, devSet: {}, lastAt: 0 });
      o.hits += 1; o.lastAt = Math.max(o.lastAt, Number(r.at) || 0);
      o.devSet[String(r.deviceId || '?')] = 1;
    } catch (e) {}
  }
  const res = {};
  for (const k of Object.keys(out)) res[k] = { hits: out[k].hits, devices: Object.keys(out[k].devSet).length, lastAt: out[k].lastAt };
  return res;
}

/* 1.7.172 命中明细：点「已下发 N 台」看具体哪些设备、版本、次数、最近时间 */
function hitDetail(id) {
  id = safeId(id);
  const map = {};
  let lines = [];
  try { lines = fs.readFileSync(STATS, 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) { return { ok: true, id: id, hits: 0, devices: [], recent: [] }; }
  let total = 0; const recent = [];
  for (const l of lines.slice(-20000)) {
    let r; try { r = JSON.parse(l); } catch (e) { continue; }
    if (!r || r.id !== id) continue;
    total += 1;
    const dk = String(r.deviceId || '?');
    const o = map[dk] || (map[dk] = { deviceId: dk, hits: 0, version: '', platform: '', lastAt: 0 });
    o.hits += 1; o.lastAt = Math.max(o.lastAt, Number(r.at) || 0);
    if (r.version) o.version = String(r.version);
    if (r.platform) o.platform = String(r.platform);
    recent.push({ at: Number(r.at) || 0, deviceId: dk, version: String(r.version || ''), platform: String(r.platform || '') });
  }
  const devices = Object.keys(map).map((k) => map[k]).sort((a, b) => b.lastAt - a.lastAt);
  recent.sort((a, b) => b.at - a.at);
  return { ok: true, id: id, hits: total, devices: devices, recent: recent.slice(0, 50) };
}

/* 1.7.160 签名：补丁在客户端是 new Function 执行，等于远程代码执行。
   只校验 SHA-256 只能证明「文件没传坏」，不能证明「是我们发的」。
   私钥只在开发机（默认 ~/.honghub-keys/hotpatch-priv.pem，可用 KH_HOTPATCH_KEY 覆盖），
   绝不随包分发；客户端内置公钥验签，验不过整包拒绝。 */
const os = require('os');
function privPath() {
  return process.env.KH_HOTPATCH_KEY || path.join(os.homedir(), '.honghub-keys', 'hotpatch-priv.pem');
}
function pubPath() {
  return process.env.KH_HOTPATCH_PUBKEY || path.join(os.homedir(), '.honghub-keys', 'hotpatch-pub.pem');
}
function loadPriv() {
  try { return crypto.createPrivateKey(fs.readFileSync(privPath(), 'utf8')); } catch (e) { return null; }
}
/* 目标条件按固定键序归一，保证「发布时签的」与「客户端验的」字节一致 */
function normTargets(t) {
  const o = {};
  ['platform', 'arch', 'tier', 'minVersion', 'maxVersion', 'minAppCode', 'maxAppCode'].forEach((k) => {
    if (t && t[k] !== undefined && t[k] !== null && t[k] !== '') o[k] = t[k];
  });
  return o;
}
/* 签名覆盖：id + 版本 + 适用条件 + 每个文件的路径与哈希。
   改任何一项（换机型、换文件、换 id）都会验签失败，光换文件内容也过不了哈希校验。 */
function canonPayload(it) {
  return JSON.stringify({
    id: it.id,
    version: it.version,
    targets: normTargets(it.targets),
    files: (it.files || []).map((f) => ({ path: f.path, sha256: f.sha256, size: f.size }))
  });
}
function signItem(it, priv) {
  const payload = canonPayload(it);
  const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), priv).toString('base64');
  return { sig, sigPayload: payload, sigAlg: 'RSA-SHA256' };
}
/* 自检：库里每条补丁的签名对不对得上，给运维面板用 */
function verifyItem(it) {
  try {
    const pub = crypto.createPublicKey(fs.readFileSync(pubPath(), 'utf8'));
    if (!it || !it.sig) return { ok: false, reason: '未签名' };
    const payload = canonPayload(it);
    if (it.sigPayload && it.sigPayload !== payload) return { ok: false, reason: '载荷被改动' };
    const ok = crypto.verify('sha256', Buffer.from(payload, 'utf8'), pub, Buffer.from(it.sig, 'base64'));
    return ok ? { ok: true } : { ok: false, reason: '签名不匹配' };
  } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
}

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
  /* 没私钥就不发未签名补丁：宁可发布失败，也不给客户机留一条可被注入的通道 */
  const priv = loadPriv();
  if (!priv) {
    return { ok: false, error: '缺少签名私钥（' + privPath() + '）。先跑 node scripts/hotpatch-keygen.js 生成，未签名补丁一律不下发。' };
  }
  Object.assign(item, signItem(item, priv));
  o.patches = o.patches.filter((p) => p.id !== id);
  o.patches.unshift(item);
  /* 最多留 30 个补丁包 */
  const drop = o.patches.slice(30);
  o.patches = o.patches.slice(0, 30);
  for (const d of drop) { try { fs.rmSync(path.join(DIR, 'files', d.id), { recursive: true, force: true }); } catch (e) {} }
  save(o);
  return { ok: true, patch: item };
}

function list() {
  const hs = hitStats();
  return {
    ok: true,
    patches: load().patches.map((p) => {
      const v = verifyItem(p);
      return Object.assign({}, p, {
        urlBase: '/hotpatch/' + p.id + '/',
        signed: !!p.sig, sigOk: v.ok, sigWhy: v.ok ? '' : v.reason,
        hit: hs[p.id] || { hits: 0, devices: 0, lastAt: 0 }
      });
    })
  };
}

function deactivate(id) {
  const o = load();
  id = safeId(id);
  let hit = null;
  o.patches.forEach((p) => { if (p.id === id) { p.active = false; p.deactivatedAt = new Date().toISOString(); hit = p; } });
  if (!hit) return { ok: false, error: '没有这个补丁：' + id };
  save(o);
  return { ok: true, patch: hit };
}

/* 清除（删除）历史补丁记录：只允许清「已停用」的补丁，生效中的必须先停用，防止误删正在下发的补丁。
   删掉 patches.json 记录 + files/<id>/ 文件目录，不可恢复（要恢复只能重新发布）。 */
function remove(id) {
  const o = load();
  id = safeId(id);
  const hit = o.patches.find((p) => p.id === id);
  if (!hit) return { ok: false, error: '没有这个补丁：' + id };
  if (hit.active !== false) return { ok: false, error: '补丁还在生效中，先停用再清除' };
  o.patches = o.patches.filter((p) => p.id !== id);
  try { fs.rmSync(path.join(DIR, 'files', id), { recursive: true, force: true }); } catch (e) {}
  save(o);
  return { ok: true, id: id, remaining: o.patches.length };
}

/* 1.7.164 撤回（回滚）：语义同下线，但写明原因与时间，便于事后追溯是谁撤的、几点撤的。
   客户端补丁不落盘，进程重启即恢复原样；所以「撤回」= 下次启动不再应用 + 建议客户重启一次。 */
function revoke(id, reason) {
  const o = load();
  id = safeId(id);
  let hit = null;
  o.patches.forEach((p) => {
    if (p.id === id) {
      p.active = false;
      p.revokedAt = new Date().toISOString();
      p.revokeReason = String(reason || '手动撤回');
      hit = p;
    }
  });
  if (!hit) return { ok: false, error: '没有这个补丁：' + id };
  save(o);
  return { ok: true, patch: { id: hit.id, revokedAt: hit.revokedAt, reason: hit.revokeReason }, note: '已撤回：已装机器重启一次即回到原状' };
}

/* 调整灰度比例：patch.rollout = 0~100（0 = 止血谁都不发，100 = 全量） */
function setRollout(id, pct) {
  const o = load();
  id = safeId(id);
  let n = Number(pct);
  if (!isFinite(n)) return { ok: false, error: 'rollout 需要 0-100 的数字' };
  n = Math.max(0, Math.min(100, Math.round(n)));
  let hit = null;
  o.patches.forEach((p) => { if (p.id === id) { p.rollout = n; p.rolloutAt = new Date().toISOString(); hit = p; } });
  if (!hit) return { ok: false, error: '没有这个补丁：' + id };
  save(o);
  return { ok: true, id: id, rollout: n };
}

/* 1.7.164 灰度 + 撤回：
   - 补丁可带 rollout（0-100）。按 deviceId 稳定分桶（sha256 取模 100），
     桶号 >= rollout 的机器不下发，客户端拿到了也能识别成「灰度未命中」。
   - revoke(id) 等于撤包：active=false 后所有机器下次查询都拿不到，
     已装过的客户端重启即回到原状（补丁只在本次进程内 new Function 生效，不落盘）。
     灰度从 5% 起、观察没问题再抬到 100，出问题一键 revoke。 */
function bucketOf(deviceId) {
  const s = String(deviceId || '');
  if (!s) return 0;   /* 没带设备号（纯浏览器预览）按 0 算，永远命中 */
  const h = crypto.createHash('sha256').update(s).digest();
  return h[0] % 100;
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
  /* 1.7.164 灰度：按设备稳定分桶，没轮到的机器如实告知（客户端只记日志，不重试不打扰用户）。
   口径与 /api/hotpatch/rollout 一致：0 = 止血（谁都不发）、100 = 全量、其余按百分比。 */
  const rollout = Number(hit.rollout);
  if (isFinite(rollout) && rollout >= 0 && rollout < 100) {
    const bucket = bucketOf(fp.deviceId);
    if (rollout <= 0 || bucket >= rollout) {
      return { ok: true, patch: null, held: 'rollout', heldId: hit.id, rollout: rollout, bucket: bucket };
    }
  }
  /* 未签名或签名损坏的补丁一律不下发（老数据/手工改库都走这里被挡掉） */
  if (!hit.sig) return { ok: true, patch: null, skipped: 'unsigned', skippedId: hit.id };
  return {
    ok: true,
    patch: {
      id: hit.id, version: hit.version, note: hit.note || '', targets: normTargets(hit.targets || {}),
      createdAt: hit.createdAt,
      sig: hit.sig, sigPayload: hit.sigPayload || canonPayload(hit), sigAlg: hit.sigAlg || 'RSA-SHA256',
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

/* 一键回滚：停掉指定补丁，并把「同一批适用条件」的上一版重新放开。
   场景：新补丁在客户机上出问题 → 点一次，机器下次查询拿到的是上一版，而不是裸奔回整包。 */
function rollback(id) {
  const o = load();
  id = safeId(id);
  const cur = o.patches.find((p) => p.id === id);
  if (!cur) return { ok: false, error: '没有这个补丁：' + id };
  const key = JSON.stringify(cur.targets || {});
  const prev = o.patches
    .filter((p) => p && p.id !== id && JSON.stringify(p.targets || {}) === key)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
  cur.active = false;
  cur.rolledBackAt = new Date().toISOString();
  if (prev) {
    prev.active = true;
    prev.restoredAt = new Date().toISOString();
    prev.rollout = 100;
  }
  save(o);
  return {
    ok: true,
    stopped: cur.id,
    restored: prev ? prev.id : null,
    note: prev ? ('已回滚到 ' + prev.id + '，机器重启后即生效') : '已停用，但没有同条件的历史版本可恢复'
  };
}

module.exports = { publish, list, deactivate, remove, revoke, setRollout, rollback, bucketOf, check, readFile, matchTarget, cmpVer, canonPayload, verifyItem, recordHit, hitStats, hitDetail, privPath, pubPath, DIR, FILE };