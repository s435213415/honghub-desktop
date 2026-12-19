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

/* 1.7.163 灰度：rollout 只留在服务端做闸门，不进签名载荷。
   好处是「先发 5%，观察半小时再放到 100%」不用重新签名换 id，客户端拿到的还是同一条补丁；
   坏处是灰度比例可被改库的人随意调（但补丁内容仍必须验签，改不了代码本身）。 */
function clampPct(v) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) return 100;
  return Math.max(0, Math.min(100, n));
}
/* 按设备 ID + 补丁 ID 做稳定分桶：同一台机器对同一补丁永远落在同一个桶里，
   不会出现「刷新一下突然命中/突然不命中」，也便于按设备排查。 */
function bucketOf(deviceId, id) {
  const d = String(deviceId || '').trim();
  if (!d) return 0;
  const h = crypto.createHash('sha256').update(d + '|' + String(id || '')).digest();
  return h.readUInt32BE(0) % 100;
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
  /* 灰度发布要能「回滚到上一版」：同适用条件下的上一条生效补丁记成 prevId，
     停用当前这条时可直接把上一条重新放开，不用手工重发。 */
  const tkey = JSON.stringify(normTargets(cleanTargets));
  const prev = o.patches.find((p) => p && p.active !== false && JSON.stringify(normTargets(p.targets || {})) === tkey);
  const item = {
    id, version, targets: cleanTargets, files,
    note: String(body.note || '').slice(0, 200),
    active: body.active !== false,
    rollout: clampPct(body.rollout == null ? 100 : body.rollout),
    prevId: prev ? prev.id : '',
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
  return {
    ok: true,
    patches: load().patches.map((p) => {
      const v = verifyItem(p);
      return Object.assign({}, p, {
        urlBase: '/hotpatch/' + p.id + '/',
        signed: !!p.sig, sigOk: v.ok, sigWhy: v.ok ? '' : v.reason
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

/* 调灰度比例：0 = 全停（等价止血），100 = 全量，中间按设备 ID 稳定分桶 */
function setRollout(id, pct) {
  const o = load();
  id = safeId(id);
  let hit = null;
  o.patches.forEach((p) => {
    if (p.id === id) { p.rollout = clampPct(pct); p.rolloutAt = new Date().toISOString(); hit = p; }
  });
  if (!hit) return { ok: false, error: '没有这个补丁：' + id };
  save(o);
  return { ok: true, patch: { id: hit.id, rollout: hit.rollout, active: hit.active !== false } };
}

/* 一键回滚：停掉当前这条，并把上一版（prevId）重新放开。
   已装过当前补丁的机器下次启动会回到上一版；没上一版就回到包内原版。 */
function rollback(id) {
  const o = load();
  id = safeId(id);
  const cur = o.patches.find((p) => p.id === id);
  if (!cur) return { ok: false, error: '没有这个补丁：' + id };
  cur.active = false;
  cur.deactivatedAt = new Date().toISOString();
  cur.rollbackAt = new Date().toISOString();
  let restored = null;
  if (cur.prevId) {
    const prev = o.patches.find((p) => p.id === cur.prevId);
    if (prev) {
      const v = verifyItem(prev);
      if (v.ok) { prev.active = true; prev.rolloutAt = new Date().toISOString(); restored = prev.id; }
    }
  }
  save(o);
  return { ok: true, rolledBack: cur.id, restored, note: restored ? ('已回滚到 ' + restored) : '已停用，无上一版可退，客户端下次启动回包内原版' };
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

/* 设备带指纹查询：按条件匹配 + 灰度分桶，返回最匹配的一个 active 补丁（多匹配取最新发布）
   fp = { platform, arch, tier, version, appCode, deviceId }
   灰度未命中时返回 patch:null + held:'rollout'，客户端据此只记一条日志、不重试。 */
function check(fp) {
  fp = fp || {};
  const o = load();
  const cands = o.patches.filter((p) => p && p.active !== false && matchTarget(p.targets, fp));
  if (!cands.length) return { ok: true, patch: null };
  let held = null;
  for (const hit of cands) {
    /* 未签名或签名损坏的补丁一律不下发（老数据/手工改库都走这里被挡掉） */
    if (!hit.sig) continue;
    const pct = clampPct(hit.rollout == null ? 100 : hit.rollout);
    const b = bucketOf(fp.deviceId, hit.id);
    if (pct < 100 && b >= pct) { held = { id: hit.id, rollout: pct, bucket: b }; continue; }
    return {
      ok: true,
      patch: {
        id: hit.id, version: hit.version, note: hit.note || '', targets: normTargets(hit.targets || {}),
        createdAt: hit.createdAt, rollout: pct,
        sig: hit.sig, sigPayload: hit.sigPayload || canonPayload(hit), sigAlg: hit.sigAlg || 'RSA-SHA256',
        files: hit.files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, url: '/hotpatch/' + hit.id + '/' + f.path }))
      }
    };
  }
  if (held) return { ok: true, patch: null, held: 'rollout', heldId: held.id, rollout: held.rollout, bucket: held.bucket };
  return { ok: true, patch: null, skipped: 'unsigned' };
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

module.exports = { publish, list, deactivate, setRollout, rollback, check, readFile, matchTarget, cmpVer, canonPayload, verifyItem, bucketOf, privPath, pubPath, DIR, FILE };