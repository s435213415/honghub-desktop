/**
 * 鸿汇影 · AI 模型配置存储（开发端）
 * --------------------------------------------------------------
 * 配置读取优先级：进程环境变量 > 本机落盘文件（data/ai-config.json）。
 *  - 环境变量便于临时调试；落盘文件用于看板直接填写，免动系统环境。
 *  - API Key 本地 AES-256-GCM 加密后落盘，密文绑定本机；明文不下发前端、不写成品包。
 *  - 对外客户/私发/商店包不配置此通道；本模块仅被开发端服务端引用。
 *
 * 落盘结构（data/ai-config.json）：
 *  { schema:1, base, model, timeoutMs, updatedAt,
 *    key: { iv, tag, cipher }   // apiKey 加密盒；无 key 时缺省 }
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DATA = path.join(__dirname, 'data');
const FP = path.join(DATA, 'ai-config.json');
const SALT = 'honghub-ai-config-v1';

function env(name) { return String(process.env[name] || ''); }

function deriveKey() {
  const seed = [os.hostname(), os.platform(), os.arch(), SALT].join('|');
  return crypto.scryptSync(seed, SALT, 32);
}

function encSecret(secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(), iv);
  const ct = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    cipher: ct.toString('hex')
  };
}

function decSecret(box) {
  if (!box || typeof box !== 'object') return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(), Buffer.from(box.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(box.tag, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(box.cipher, 'hex')), decipher.final()]).toString('utf8');
  } catch (e) { return ''; }
}

function readFile() {
  try { return JSON.parse(fs.readFileSync(FP, 'utf8')); } catch (e) { return null; }
}

function writeFile(obj) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FP, JSON.stringify(obj, null, 2) + '\n'); return true; }
  catch (e) { return false; }
}

function normBase(s) { return String(s || '').trim().replace(/\/+$/, ''); }
function isValidBase(s) { return /^https?:\/\/.+/i.test(String(s || '')); }

/** 读取当前生效配置（env 优先，文件兜底）。 */
function loadConfig() {
  const f = readFile() || {};
  const envBase = env('KH_AI_BASE_URL');
  const envKey = env('KH_AI_API_KEY');
  const envModel = env('KH_AI_MODEL');
  const base = normBase(envBase || f.base || '');
  const apiKey = envKey || decSecret(f.key);
  const model = String(envModel || f.model || '').trim();
  const envTimeout = Number(env('KH_AI_TIMEOUT_MS'));
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : Math.max(5000, Number(f.timeoutMs || 30000));
  const source = (envBase || envKey || envModel) ? 'env' : (f && (f.base || f.model || f.key) ? 'file' : 'none');
  return { base, apiKey, model, timeoutMs, source };
}

function isConfigured() {
  return loadChannels().length > 0;
}

/* ---------- 多通道：主通道 + 兜底通道 ---------- */

function isCompleteChannel(c) { return !!(c && c.base && c.apiKey && c.model); }

/** 按 base 判定通道性质：本机回环=local，其余=cloud（仅用于日志/展示）。 */
function channelName(base) {
  return /(^|\/\/)(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(String(base || '')) ? 'local' : 'cloud';
}

/* 兜底通道：只读 KH_AI_FALLBACK_* 环境变量，与主通道的 KH_AI_* 各管各的。
   主通道（默认本机 Ollama）不可达——服务没起 / 连接被拒 / 超时 / 报错——时，
   由 ai-advisor 自动回落到这里，保证开发端 AI 辅助不因本地服务未启动而整体不可用。 */
function loadFallbackChannel(defTimeout) {
  const base = normBase(env('KH_AI_FALLBACK_BASE_URL'));
  const apiKey = env('KH_AI_FALLBACK_API_KEY');
  const model = String(env('KH_AI_FALLBACK_MODEL') || '').trim();
  if (!base && !apiKey && !model) return null;
  const t = Number(env('KH_AI_FALLBACK_TIMEOUT_MS'));
  const timeoutMs = Number.isFinite(t) && t > 0 ? t : defTimeout;
  const c = { base, apiKey, model, timeoutMs, source: 'env' };
  return isCompleteChannel(c) ? c : null;
}

/** 返回按优先级排序的可用通道：主通道在前、兜底通道在后（只保留三要素齐全的）。 */
function loadChannels() {
  const out = [];
  const primary = loadConfig();
  if (isCompleteChannel(primary)) {
    out.push(Object.assign({ name: channelName(primary.base), role: 'primary' }, primary));
  }
  const fb = loadFallbackChannel(primary.timeoutMs || 30000);
  if (fb) {
    const dup = out.some((c) => c.base === fb.base && c.model === fb.model);
    if (!dup) out.push(Object.assign({ name: channelName(fb.base), role: 'fallback' }, fb));
  }
  return out;
}

/**
 * 保存看板填写的配置。
 *  body: { base, model, apiKey, timeoutMs, clearKey }
 *  - apiKey 留空且 clearKey 不为真：保留落盘已有 key；
 *  - apiKey 非空：更新加密 key；clearKey 为真：清空 key。
 *  返回不含明文 key 的视图。
 */
function saveConfig(body) {
  body = body || {};
  const f = readFile() || {};
  const base = normBase(body.base !== undefined ? body.base : f.base);
  const model = String(body.model !== undefined ? body.model : f.model || '').trim();
  const timeoutMs = Math.max(5000, Number(body.timeoutMs || f.timeoutMs || 30000));

  if (base && !isValidBase(base)) return { ok: false, error: '接口地址需为 http:// 或 https:// 开头' };

  let keyBox = f.key;
  const clearKey = body.clearKey === true;
  const newKey = String(body.apiKey || '').trim();
  if (clearKey) {
    keyBox = null;
  } else if (newKey) {
    keyBox = encSecret(newKey);
  }

  const out = {
    schema: 1,
    base, model, timeoutMs,
    key: keyBox || undefined,
    updatedAt: new Date().toISOString()
  };
  if (!writeFile(out)) return { ok: false, error: '写入失败' };
  return { ok: true, view: publicView() };
}

/** 对外视图：绝不回显明文密钥。 */
function publicView() {
  const c = loadConfig();
  const chans = loadChannels();
  return {
    ok: true,
    configured: !!(c.base && c.apiKey && c.model) || chans.length > 0,
    keySet: !!c.apiKey,
    base: c.base,
    model: c.model,
    timeoutMs: c.timeoutMs,
    source: c.source,
    channels: chans.map((x) => ({ name: x.name, role: x.role, base: x.base, model: x.model })),
    fallback: chans.some((x) => x.role === 'fallback'),
    updatedAt: (readFile() || {}).updatedAt || null
  };
}

module.exports = { loadConfig, loadChannels, saveConfig, publicView, isConfigured };
