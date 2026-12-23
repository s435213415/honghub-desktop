/**
 * 鸿汇影 · 分享短链（1.7.94 · 清单 #65「二维码/短链分享」）
 * ------------------------------------------------------------------------------------------
 * 客户端把「片名 / 站点 / 分享文本」发到这里换一个短码，短链形如 /s/<code>；
 * 扫码或点开短链由服务端 302 跳到目标地址，客户端只负责画二维码。
 * 只做「公开可分享的目标」：拒绝本机路径、内网地址、凭证类参数，避免变成内网探测工具。
 * 存储：data/shares.json（最多 500 条，超出按时间淘汰最旧）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = process.env.KH_SHARE_DATA || path.join(__dirname, 'data');
const FP = path.join(DATA, 'shares.json');
const CAP = 500;
const CODE_LEN = 7;
const TTL_DAYS = 180;

function readJson(fp, dft) { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return dft; } }
function writeJson(fp, obj) {
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = fp + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, fp);
    return true;
  } catch (e) { return false; }
}
function load() {
  const raw = readJson(FP, null);
  if (!raw || typeof raw !== 'object' || !raw.items || typeof raw.items !== 'object') return { schema: 1, items: {} };
  return { schema: 1, items: raw.items };
}
function save(db) { return writeJson(FP, db); }

/* 目标地址白名单：只允许 http(s) 公网地址，或应用内 hash 路由 /#xxx（不跳外链） */
function safeTarget(s) {
  const v = String(s == null ? '' : s).trim().slice(0, 2000);
  if (!v) return null;
  if (v[0] === '#') return v;                         /* 应用内路由：扫码后仍在本应用内 */
  if (!/^https?:\/\//i.test(v)) return null;
  let u;
  try { u = new URL(v); } catch (e) { return null; }
  const host = u.hostname.toLowerCase();
  if (!host) return null;
  /* 拦内网 / 回环 / 本机盘符伪装，避免短链被用来探测内网 */
  if (/^(localhost|127\.|0\.0\.0\.0|::1|\[::1\])/.test(host)) return null;
  if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return null;
  if (/^file:/i.test(u.protocol)) return null;
  return u.toString().slice(0, 2000);
}
function safeTitle(s) { return String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60); }

function newCode(items) {
  for (let i = 0; i < 12; i++) {
    const c = crypto.randomBytes(6).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, CODE_LEN).toLowerCase();
    if (c.length >= 5 && !items[c]) return c.padEnd(CODE_LEN, '0');
  }
  return 'x' + Date.now().toString(36).slice(-6);
}

/* 建一条短链；同目标已存在则复用（避免刷爆存储）
   1.7.195：支持 ttlSec 短时效。客户把播放页/下载页链接转发到微信群时，
   旧版一律 180 天有效，等于把入口长期撒出去；现在可指定小时级有效期，过期即失效。 */
function create(target, title, ttlSec) {
  const t = safeTarget(target);
  if (!t) return { ok: false, error: '目标地址不合法（只接受 http(s) 公网地址或 # 开头的应用内路由）' };
  const db = load();
  const items = db.items;
  const now = Date.now();
  const ttl = Number(ttlSec) > 0 ? Math.min(Number(ttlSec), TTL_DAYS * 86400) : 0;
  /* 过期与超量清理 */
  const keys = Object.keys(items);
  for (const k of keys) {
    const it = items[k];
    if (!it || !it.at || now - it.at > TTL_DAYS * 86400000) delete items[k];
    else if (it.exp && now > it.exp) delete items[k];
  }
  const sorted = Object.keys(items).sort((a, b) => (items[a].at || 0) - (items[b].at || 0));
  while (sorted.length > CAP) { const k = sorted.shift(); delete items[k]; }
  /* 复用只认「同目标且同有效期口径」，否则一个 2 小时的链接会被 180 天的复用覆盖 */
  const exp = ttl ? now + ttl * 1000 : 0;
  let exist = null;
  for (const k of Object.keys(items)) {
    if (items[k].target !== t) continue;
    if (!!items[k].exp !== !!exp) continue;
    if (exp && items[k].exp && Math.abs(items[k].exp - exp) > 60000) continue;
    exist = k;
    break;
  }
  if (exist) {
    items[exist].hits = (items[exist].hits || 0);
    items[exist].title = safeTitle(title) || items[exist].title || '';
    save(db);
    return { ok: true, code: exist, target: t, reused: true, exp: items[exist].exp || 0, ttlSec: ttl };
  }
  const code = newCode(items);
  items[code] = { target: t, title: safeTitle(title), at: now, hits: 0 };
  if (exp) items[code].exp = exp;
  const ok = save(db);
  if (!ok) return { ok: false, error: '短链写入失败（数据目录不可写）' };
  return { ok: true, code: code, target: t, reused: false, exp: exp, ttlSec: ttl };
}

function resolve(code) {
  const c = String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  if (!c) return null;
  const db = load();
  const it = db.items[c];
  if (!it) return null;
  /* 1.7.195：短时效链接过期就作废，并把记录清掉，别留着占坑 */
  if (it.exp && Date.now() > it.exp) {
    try { delete db.items[c]; save(db); } catch (e) {}
    return { expired: true };
  }
  it.hits = (it.hits || 0) + 1;
  it.last = Date.now();
  save(db);
  return { target: it.target, title: it.title || '', exp: it.exp || 0 };
}

function list(limit) {
  const db = load();
  const arr = Object.keys(db.items).map((k) => Object.assign({ code: k }, db.items[k]))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  return arr.slice(0, Math.min(Number(limit) || 50, 200));
}

function info() {
  const db = load();
  const codes = Object.keys(db.items);
  return { count: codes.length, cap: CAP, ttlDays: TTL_DAYS, data: DATA };
}

/* ---------------- 1.7.195 短时效签名（借鉴金牌影院播放地址的 auth_key 做法） ----------------
   用法：把要外发的地址（播放页 / 下载页 / 片单页）签一次，链接带 kh_exp + kh_sig 两个参数。
   好处：客户转发到群里，过期自动失效，不再是一个固定口令被长期白嫖；主机名/IP 变了也不影响
   （签名面只算 path + query，迁移中枢地址不用重新发链接）。
   secret 落在 data/share-secret.txt，首次自动生成，机器之间不共享（换机后旧链接失效，符合预期）。 */
const SECRET_FP = path.join(DATA, 'share-secret.txt');
let _secret = '';
/* 1.7.196：Windows 上 fs 的 mode 0o600 是不生效的（NTFS 走 ACL），
   签名密钥等于对所有本机账户可读。这里补一刀：去掉继承，只留当前用户完全控制。
   失败不影响功能（只影响本机多账户隔离），所以吞掉异常。 */
function hardenSecret(fp) {
  try {
    if (process.platform !== 'win32') { fs.chmodSync(fp, 0o600); return true; }
    const user = String(process.env.USERNAME || '').trim();
    if (!user) return false;
    const { execFileSync } = require('child_process');
    execFileSync('icacls', [fp, '/inheritance:r', '/grant:r', user + ':F'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    return true;
  } catch (e) { return false; }
}
function secret() {
  if (_secret) return _secret;
  try { _secret = String(fs.readFileSync(SECRET_FP, 'utf8') || '').trim(); } catch (e) { _secret = ''; }
  if (_secret) { hardenSecret(SECRET_FP); return _secret; }
  _secret = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(SECRET_FP, _secret, { mode: 0o600 });
    hardenSecret(SECRET_FP);
  } catch (e) { /* 只读目录就只在内存里生效 */ }
  return _secret;
}
function signOf(surface, exp) {
  return crypto.createHmac('sha1', secret()).update(String(surface) + '|' + String(exp)).digest('base64url').slice(0, 24);
}
function signUrl(rawUrl, ttlSec) {
  const t = safeTarget(rawUrl);
  if (!t || t[0] === '#') return { ok: false, error: '只支持 http(s) 公网地址' };
  let parsed;
  try { parsed = new URL(t); } catch (e) { return { ok: false, error: '地址不合法' }; }
  const sec = Math.max(60, Math.min(Number(ttlSec) || 3600, 30 * 86400));
  const exp = Math.floor(Date.now() + sec * 1000);
  parsed.searchParams.delete('kh_exp');
  parsed.searchParams.delete('kh_sig');
  const surface = parsed.pathname + (parsed.search || '');
  parsed.searchParams.set('kh_exp', String(exp));
  parsed.searchParams.set('kh_sig', signOf(surface, exp));
  return { ok: true, url: parsed.toString(), exp: exp, ttlSec: sec };
}
function verifySig(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl == null ? '' : rawUrl)); } catch (e) { return { ok: false, why: '地址不合法' }; }
  const exp = Number(parsed.searchParams.get('kh_exp') || 0);
  const sig = String(parsed.searchParams.get('kh_sig') || '');
  if (!(exp > 0) || !sig) return { ok: false, why: '缺少签名参数' };
  if (Date.now() > exp) return { ok: false, why: '签名已过期', exp: exp };
  parsed.searchParams.delete('kh_exp');
  parsed.searchParams.delete('kh_sig');
  const surface = parsed.pathname + (parsed.search || '');
  if (sig !== signOf(surface, exp)) return { ok: false, why: '签名不匹配', exp: exp };
  return { ok: true, exp: exp };
}

module.exports = { create, resolve, list, info, signUrl, verifySig, safeTarget, safeTitle, CAP, CODE_LEN };
