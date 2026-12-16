/**
 * HongHub · 局域网自动发现（借鉴 Home Assistant / Syncthing 的「零输入找到服务」）
 * --------------------------------------------------------------
 * 解决的问题：设备端（开鸿 HAP）和换过网络的桌面机，以前必须手填中枢地址
 * 192.168.x.x:8787，IP 一变就全废，客户也不会改。
 *
 * 做法（不引第三方库、不依赖 mDNS，UDP 广播即可）：
 *   1) 中枢每 3 秒往 255.255.255.255 和各网段的广播地址发一包 JSON 心跳；
 *   2) 客户端（HAP / 桌面）往同一端口打一包文本 'HONGHUB?'，
 *      中枢收到立刻单播回自己的地址清单 —— 所以开机即发现，不用等心跳周期；
 *   3) 端口固定 18787（避开 DLNA 的 1900 和中枢自己的 8787）。
 *
 * 只广播「我是谁、我在哪个 IP 哪个端口」，不含口令、不含密钥、不含片源。
 * 关掉的方式：KH_DISCOVER=0。
 */
'use strict';

const dgram = require('dgram');
const os = require('os');

const MAGIC = 'HONGHUB/1';
const PROBE = 'HONGHUB?';
const PORT = Number(process.env.KH_DISCOVER_PORT || 18787);
const BEAT_MS = Number(process.env.KH_DISCOVER_BEAT_MS || 3000);

let sock = null;
let timer = null;
let hubPort = 8787;
let meta = { ver: '', code: 0, buildId: '' };
let lastErr = '';
let running = false;

/* 本机所有非回环 IPv4；带掩码是为了算出网段广播地址，
   255.255.255.255 在部分路由器/虚拟网卡上会被丢掉。 */
function ifaces() {
  const out = [];
  const all = os.networkInterfaces();
  Object.keys(all).forEach(function (name) {
    (all[name] || []).forEach(function (a) {
      const fam = a.family;
      const v4 = fam === 'IPv4' || fam === 4;
      if (v4 && !a.internal) out.push({ name: name, address: a.address, netmask: a.netmask });
    });
  });
  return out;
}

function broadcastOf(ip, mask) {
  try {
    const toInt = function (s) { return s.split('.').reduce(function (n, x) { return (n << 8 >>> 0) + Number(x); }, 0) >>> 0; };
    const b = (toInt(ip) | (~toInt(mask) >>> 0)) >>> 0;
    return [(b >>> 24) & 255, (b >>> 16) & 255, (b >>> 8) & 255, b & 255].join('.');
  } catch (e) { return null; }
}

function addrRank(address) {
  const s = String(address || '');
  if (/^(192\.168\.|10\.)/.test(s) || /^172\.16\./.test(s)) { return 0; }        // 真局域网
  if (/^172\.(1[7-9]|2\d|3[01])\./.test(s)) { return 2; }                        // docker / WSL / Hyper-V 虚拟网卡
  return 1;                                                                      // Tailscale 等
}
function urls() {
  /* 局域网地址排最前：设备端旧版只取 urls[0]，以前 Tailscale 100.x 排在前面，
     设备拿到连不上的地址就报 Failed to fetch。虚拟网卡往后放，链路本地 169.254 不要。 */
  const list = ifaces().filter(function (x) { return !/^169\.254\./.test(x.address); }).map(function (x) {
    return { name: x.name, address: x.address, rank: addrRank(x.address) };
  });
  list.sort(function (a, b) { return a.rank - b.rank; });
  return list.map(function (x) { return 'http://' + x.address + ':' + hubPort; });
}

function payload() {
  return JSON.stringify({
    m: MAGIC,
    name: os.hostname(),
    hubPort: hubPort,
    urls: urls(),
    ver: String(meta.ver || ''),
    code: Number(meta.code || 0),
    buildId: String(meta.buildId || ''),
    udpPort: PORT,
    ts: Date.now()
  });
}

function targets() {
  const list = ['255.255.255.255'];
  ifaces().forEach(function (x) {
    const b = broadcastOf(x.address, x.netmask);
    if (b && list.indexOf(b) < 0) list.push(b);
  });
  return list;
}

function beat() {
  if (!sock) return;
  const buf = Buffer.from(payload(), 'utf8');
  targets().forEach(function (host) {
    try {
      sock.send(buf, 0, buf.length, PORT, host, function () { /* 发不出去就算了，下一轮再发 */ });
    } catch (e) { /* 单个网段异常不影响其它网段 */ }
  });
}

/**
 * @param {number} port  中枢 HTTP 端口（8787/8788…）
 * @param {{ver?:string, code?:number, buildId?:string}} info 版本信息，仅用于客户端展示
 */
function start(port, info) {
  if (String(process.env.KH_DISCOVER || '') === '0') {
    console.log('[发现] KH_DISCOVER=0，局域网自动发现已关闭');
    return;
  }
  if (running) return;
  hubPort = Number(port) || hubPort;
  meta = Object.assign({}, meta, info || {});
  running = true;

  try {
    sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  } catch (e) {
    running = false;
    lastErr = (e && e.message) || String(e);
    console.warn('[发现] UDP 套接字创建失败：' + lastErr);
    return;
  }

  sock.on('error', function (e) {
    lastErr = (e && e.message) || String(e);
    console.warn('[发现] UDP 异常：' + lastErr + '（自动发现暂停，不影响中枢本身）');
    try { sock.close(); } catch (e2) {}
    sock = null;
    running = false;
    if (timer) { clearInterval(timer); timer = null; }
  });

  /* 客户端探测：收到 'HONGHUB?' 立刻单播回复，不必等下一个心跳 */
  sock.on('message', function (msg, rinfo) {
    let text = '';
    try { text = msg.toString('utf8').trim(); } catch (e) { return; }
    if (text !== PROBE) return;
    const buf = Buffer.from(payload(), 'utf8');
    try {
      sock.send(buf, 0, buf.length, rinfo.port, rinfo.address, function () {});
    } catch (e) { /* 回包失败静默 */ }
  });

  sock.on('listening', function () {
    try { sock.setBroadcast(true); } catch (e) {}
    console.log('[发现] 局域网广播已开启：UDP ' + PORT + ' → ' + urls().join(' , '));
    beat();
    timer = setInterval(beat, BEAT_MS);
    if (timer.unref) timer.unref();
  });

  try {
    sock.bind(PORT, '0.0.0.0');
  } catch (e) {
    lastErr = (e && e.message) || String(e);
    console.warn('[发现] 绑定 UDP ' + PORT + ' 失败：' + lastErr);
    running = false;
    try { sock.close(); } catch (e2) {}
    sock = null;
  }
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  if (sock) { try { sock.close(); } catch (e) {} sock = null; }
  running = false;
}

/** /api/discover 用：给局域网里的客户端或诊断页看「中枢自己怎么报地址」 */
function info() {
  return {
    ok: true,
    enabled: String(process.env.KH_DISCOVER || '') !== '0',
    running: running,
    name: os.hostname(),
    hubPort: hubPort,
    udpPort: PORT,
    urls: urls(),
    ver: String(meta.ver || ''),
    code: Number(meta.code || 0),
    buildId: String(meta.buildId || ''),
    lastErr: lastErr
  };
}

module.exports = { start: start, stop: stop, info: info, PROBE: PROBE, PORT: PORT };