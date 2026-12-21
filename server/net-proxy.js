/* 鸿汇影 · 采集代理（HTTP/HTTPS 代理，可选）
   背景：部分标准 CMS 采集站 / 影视仓订阅地址在开发机或客户机网络上被重置、超时，
   直连拿不到片单；这里给「采集站接口、影视仓订阅、分集回捞、实时搜源」提供统一出口。
   边界：
   - 只代理采集元数据请求，不代理视频 m3u8 / 分片探活与播放，避免把代理带宽拖垮；
   - 配置存 server/data/net-proxy.json（本地运行数据，不进安装包）；
   - 仅依赖 Node 内置 http/https/tls/zlib，不引第三方依赖，保证打包后可用。
   配置示例：{ "enabled": true, "url": "http://127.0.0.1:7890" }
   支持：http://host:port、https://host:port，可带 user:pass@ 认证。 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const { URL } = require('url');

const FILE = path.join(__dirname, 'data', 'net-proxy.json');
const DEFAULT_CFG = { enabled: false, url: '' };
const MAX_BODY = 32 * 1024 * 1024;   /* 单次采集接口响应上限，防异常大包把内存吃满 */
let cache = { key: '', cfg: DEFAULT_CFG };

function normalizeProxyUrl(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  const u = new URL(s);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('只支持 http:// 或 https:// 代理（Clash/v2ray 请填 HTTP 端口，例如 http://127.0.0.1:7890）');
  }
  if (!u.hostname) throw new Error('代理地址缺少主机名');
  if (!u.port) throw new Error('代理地址必须带端口（例如 http://127.0.0.1:7890）');
  const port = Number(u.port);
  if (!(port > 0 && port < 65536)) throw new Error('代理端口不合法');
  return u.toString().replace(/\/$/, '');
}

function parseProxy(raw) {
  const normalized = normalizeProxyUrl(raw);
  if (!normalized) return null;
  const u = new URL(normalized);
  let auth = '';
  if (u.username || u.password) {
    const user = decodeURIComponent(u.username || '');
    const pass = decodeURIComponent(u.password || '');
    auth = 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
  }
  return {
    url: normalized,
    protocol: u.protocol,
    host: u.hostname,
    port: Number(u.port),
    auth
  };
}

function maskProxyUrl(raw) {
  const s = String(raw || '');
  if (!s) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : ('http://' + s));
    if (u.password) u.password = '***';
    return u.toString().replace(/\/$/, '');
  } catch (e) {
    return s.replace(/:\/\/([^:@/]+):[^@/]+@/, '://$1:***@');
  }
}

function readCfg() {
  try {
    const st = fs.statSync(FILE);
    const key = String(st.mtimeMs) + ':' + String(st.size);
    if (cache.key === key) return cache.cfg;
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const cfg = { enabled: !!(o && o.enabled), url: String(o && o.url || '').trim() };
    cache = { key, cfg };
    return cfg;
  } catch (e) {
    return DEFAULT_CFG;
  }
}

function writeCfg(cfg) {
  const doc = { enabled: !!cfg.enabled, url: String(cfg.url || ''), updatedAt: new Date().toISOString() };
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) {}
  const tmp = FILE + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
  try { const st = fs.statSync(FILE); cache = { key: String(st.mtimeMs) + ':' + String(st.size), cfg: doc }; } catch (e) { cache = { key: '', cfg: doc }; }
  return doc;
}

function getConfig() {
  const cfg = readCfg();
  return { enabled: !!cfg.enabled, url: cfg.url || '', active: !!(cfg.enabled && cfg.url), proxy: maskProxyUrl(cfg.url) };
}

function setConfig(o) {
  const cur = readCfg();
  const hasUrl = o && Object.prototype.hasOwnProperty.call(o, 'url');
  let url = hasUrl ? String(o.url == null ? '' : o.url).trim() : cur.url;
  if (url) url = normalizeProxyUrl(url);
  const enabled = (o && o.enabled != null) ? !!o.enabled : cur.enabled;
  if (enabled && !url) throw new Error('启用代理前请先填写代理地址');
  if (url) parseProxy(url);
  writeCfg({ enabled, url });
  return getConfig();
}

function abortErr(signal) {
  const r = signal && signal.reason;
  if (r instanceof Error) return r;
  const e = new Error('请求已取消');
  e.name = 'AbortError';
  return e;
}

/* 把调用方 signal 和最长等待时间合成一个内部 signal，任何一边触发都能中止连接与请求 */
function linkedSignal(signal, timeoutMs) {
  const ac = new AbortController();
  const ms = Math.max(1000, Number(timeoutMs) || 15000);
  const timer = setTimeout(() => {
    const e = new Error('采集代理请求超时');
    e.code = 'ETIMEDOUT';
    ac.abort(e);
  }, ms);
  const onAbort = () => ac.abort(abortErr(signal));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ac.signal,
    dispose() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  };
}

function connectTunnel(u, pcfg, signal) {
  return new Promise((resolve, reject) => {
    const targetHost = u.hostname;
    const targetPort = Number(u.port) || 443;
    const authority = (targetHost.indexOf(':') >= 0 ? '[' + targetHost + ']' : targetHost) + ':' + targetPort;
    const headers = { Host: authority };
    if (pcfg.auth) headers['Proxy-Authorization'] = pcfg.auth;
    const mod = pcfg.protocol === 'https:' ? https : http;
    let done = false;
    let preq = null;
    let sock = null;
    let tlsSock = null;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      if (preq) {
        preq.removeListener('error', onProxyError);
        preq.removeListener('connect', onConnect);
      }
    };
    const finish = (err, s) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) reject(err); else resolve(s);
    };
    const destroyAll = () => {
      try { preq.destroy(); } catch (e) {}
      try { if (sock) sock.destroy(); } catch (e) {}
      try { if (tlsSock) tlsSock.destroy(); } catch (e) {}
    };
    const onAbort = () => {
      const e = abortErr(signal);
      destroyAll();
      finish(e);
    };
    const onProxyError = (e) => finish(e);
    const onConnect = (res, socket, head) => {
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch (e) {}
        finish(new Error('代理 CONNECT 失败：HTTP ' + res.statusCode));
        return;
      }
      sock = socket;
      if (head && head.length) { try { socket.unshift(head); } catch (e) {} }
      let tlsDone = false;
      const onTlsErr = (e) => { if (!tlsDone) { tlsDone = true; finish(e); } };
      const onTlsSecure = () => {
        if (tlsDone) return;
        tlsDone = true;
        tlsSock.removeListener('error', onTlsErr);
        finish(null, tlsSock);
      };
      try {
        tlsSock = tls.connect({ socket, servername: targetHost, host: targetHost, port: targetPort, rejectUnauthorized: true });
        tlsSock.once('error', onTlsErr);
        tlsSock.once('secureConnect', onTlsSecure);
      } catch (e) { finish(e); }
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      preq = mod.request({ host: pcfg.host, port: pcfg.port, method: 'CONNECT', path: authority, headers, agent: false });
    } catch (e) { finish(e); return; }
    preq.on('error', onProxyError);
    preq.on('connect', onConnect);
    preq.end();
  });
}

function collectBody(res) {
  return new Promise((resolve, reject) => {
    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
    let decoder = null;
    if (/\bgzip\b|\bx-gzip\b/.test(enc)) decoder = zlib.createGunzip();
    else if (/\bbr\b/.test(enc)) decoder = zlib.createBrotliDecompress();
    else if (/\bdeflate\b/.test(enc)) decoder = zlib.createInflate();
    const src = decoder ? res.pipe(decoder) : res;
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (e) => {
      if (done) return;
      done = true;
      try { res.destroy(); } catch (e1) {}
      try { if (decoder) decoder.destroy(); } catch (e2) {}
      reject(e);
    };
    res.on('error', fail);
    if (decoder) decoder.on('error', fail);
    src.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY) { fail(new Error('采集站响应过大')); return; }
      chunks.push(c);
    });
    src.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

function sendOnce(mod, reqOpts, signal, finalUrl) {
  return new Promise((resolve, reject) => {
    let done = false;
    const req = mod.request(reqOpts);
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const finish = (err, val) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) reject(err); else resolve(val);
    };
    const onAbort = () => {
      const e = abortErr(signal);
      try { req.destroy(e); } catch (e1) {}
      finish(e);
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => finish(signal.aborted ? abortErr(signal) : e));
    req.on('response', (res) => {
      collectBody(res).then((body) => {
        finish(null, { status: res.statusCode || 0, headers: res.headers || {}, body, url: finalUrl });
      }).catch((e) => finish(e));
    });
    req.end();
  });
}

function targetHeaders(opts, u, forProxy) {
  const src = (opts && opts.headers && typeof opts.headers === 'object') ? opts.headers : {};
  const h = {};
  for (const k of Object.keys(src)) {
    if (src[k] == null) continue;
    h[k] = String(src[k]);
  }
  if (!Object.keys(h).some((k) => k.toLowerCase() === 'host')) h.Host = u.host;
  if (!Object.keys(h).some((k) => k.toLowerCase() === 'user-agent')) h['User-Agent'] = 'Mozilla/5.0 HongHub-Collector/1.0';
  h.Connection = 'close';
  if (forProxy) delete h['Proxy-Authorization'];
  return h;
}

async function requestOnce(urlStr, opts, pcfg) {
  const u = new URL(urlStr);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http/https 请求');
  const method = String((opts && opts.method) || 'GET').toUpperCase();
  const link = linkedSignal(opts && opts.signal, opts && opts.timeout);
  try {
    if (u.protocol === 'http:') {
      /* 明文 HTTP：直接向代理发绝对 URI 请求，兼容所有标准 HTTP 代理 */
      const h = targetHeaders(opts, u, false);
      if (pcfg.auth) h['Proxy-Authorization'] = pcfg.auth;
      const mod = pcfg.protocol === 'https:' ? https : http;
      return await sendOnce(mod, {
        host: pcfg.host, port: pcfg.port, method, path: u.href, headers: h, agent: false
      }, link.signal, urlStr);
    }
    /* HTTPS：先向代理 CONNECT 建立隧道，再在隧道内做 TLS + HTTP/1.1 */
    const sock = await connectTunnel(u, pcfg, link.signal);
    if (link.signal.aborted) { try { sock.destroy(); } catch (e) {} throw abortErr(link.signal); }
    const h = targetHeaders(opts, u, true);
    /* 用一次性 Agent 把已完成 TLS 握手的隧道 socket 交给 HTTP 解析器；
       直接写 agent:false 会被默认 Agent 忽略 createConnection，退化成对 443 明文 HTTP。 */
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => sock;
    return await sendOnce(http, {
      host: u.hostname, port: Number(u.port) || 443, method,
      path: (u.pathname || '/') + (u.search || ''), headers: h,
      agent
    }, link.signal, urlStr);
  } finally {
    link.dispose();
  }
}

function responseOf(raw, finalUrl) {
  const headers = raw.headers || {};
  return {
    ok: raw.status >= 200 && raw.status < 300,
    status: raw.status,
    url: finalUrl,
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        const v = headers[k];
        if (Array.isArray(v)) return v.join(', ');
        return v == null ? null : String(v);
      }
    },
    text() { return Promise.resolve(raw.body.toString('utf8')); },
    json() { return Promise.resolve().then(() => JSON.parse(raw.body.toString('utf8'))); },
    arrayBuffer() {
      const b = raw.body;
      return Promise.resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    },
    buffer: raw.body
  };
}

function directFetch(url, opts) {
  const o = Object.assign({}, opts || {});
  delete o.timeout;
  if (!o.signal && opts && opts.timeout) o.signal = AbortSignal.timeout(opts.timeout);
  if (!o.redirect) o.redirect = 'follow';
  return fetch(url, o);
}

/* 对外统一入口：配置了可用代理就走代理，否则完全退回原生 fetch（行为不变） */
async function request(url, opts) {
  const cfg = readCfg();
  const pcfg = (cfg.enabled && cfg.url) ? parseProxy(cfg.url) : null;
  if (!pcfg) return directFetch(url, opts);
  let cur = String(url);
  let curOpts = opts || {};
  for (let hop = 0; hop < 6; hop++) {
    const raw = await requestOnce(cur, curOpts, pcfg);
    const loc = raw.headers && raw.headers.location;
    if (raw.status >= 300 && raw.status < 400 && loc) {
      cur = new URL(String(loc), cur).toString();
      if (raw.status === 303) curOpts = Object.assign({}, curOpts, { method: 'GET' });
      continue;
    }
    return responseOf(raw, cur);
  }
  throw new Error('重定向次数过多');
}

module.exports = {
  request,
  getConfig,
  setConfig,
  parseProxy,
  normalizeProxyUrl,
  maskProxyUrl
};