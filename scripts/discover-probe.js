/**
 * 局域网自动发现 · 探测端（命令行验证 / 排障用）
 * --------------------------------------------------------------
 * 用法：
 *   node scripts/discover-probe.js             # 默认等 2.5 秒，列出发现的全部中枢
 *   node scripts/discover-probe.js --wait 4000
 *
 * 它就是设备端（HAP）那套逻辑的桌面复刻：往 UDP 18787 广播 'HONGHUB?'，
 * 谁答就打印谁。发现不了先看防火墙是不是挡了 UDP 18787 入站。
 */
'use strict';

const dgram = require('dgram');

const PORT = Number(process.env.KH_DISCOVER_PORT || 18787);
const argWait = process.argv.indexOf('--wait');
const WAIT = argWait > 0 ? Number(process.argv[argWait + 1] || 2500) : 2500;

const found = new Map();
const sock = dgram.createSocket('udp4');

sock.on('message', function (msg, rinfo) {
  let d = null;
  try { d = JSON.parse(msg.toString('utf8')); } catch (e) { return; }
  if (!d || d.m !== 'HONGHUB/1') return;
  /* 同一台中枢会在每张网卡上各回一包（有线 / WLAN / Tailscale / 虚拟网卡），
     按「名字 + 中枢端口」去重，只打印一次，否则一台机器会显示成三个。 */
  const key = String(d.name || '?') + '|' + String(d.hubPort || 0);
  if (found.has(key)) return;
  found.set(key, Object.assign({ from: rinfo.address }, d));
  console.log('[发现] ' + (d.name || '?') + '  v' + (d.ver || '?') + '  ' + (d.urls || []).join(' , ') + '  （来自 ' + rinfo.address + '）');
});

sock.on('error', function (e) {
  console.log('[发现] 套接字错误：' + (e && e.message || e));
  try { sock.close(); } catch (e2) {}
  process.exitCode = 1;
});

sock.bind(0, function () {
  try { sock.setBroadcast(true); } catch (e) {}
  const buf = Buffer.from('HONGHUB?', 'utf8');
  const hosts = ['255.255.255.255'];
  try {
    const os = require('os');
    const all = os.networkInterfaces();
    Object.keys(all).forEach(function (n) {
      (all[n] || []).forEach(function (a) {
        if ((a.family === 'IPv4' || a.family === 4) && !a.internal) {
          const m = String(a.netmask || '255.255.255.0').split('.').map(Number);
          const ip = String(a.address).split('.').map(Number);
          const b = ip.map(function (x, i) { return (x & m[i]) | (~m[i] & 255); }).join('.');
          if (hosts.indexOf(b) < 0) hosts.push(b);
        }
      });
    });
  } catch (e) {}
  hosts.forEach(function (h) {
    sock.send(buf, 0, buf.length, PORT, h, function () {});
  });
  console.log('[发现] 已向 ' + hosts.join(' / ') + ' 的 UDP ' + PORT + ' 发探测，等 ' + WAIT + 'ms …');
});

setTimeout(function () {
  console.log(found.size ? ('[发现] 共找到 ' + found.size + ' 个中枢') : '[发现] 没找到任何中枢（检查中枢是否在跑、防火墙 UDP ' + PORT + ' 入站）');
  try { sock.close(); } catch (e) {}
  if (!found.size) process.exitCode = 2;
}, WAIT);