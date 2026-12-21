'use strict';
/* MPEG-TS 时间戳归一（1.7.185）
   背景：采集源的动画/短剧经常把多段不同片源用 #EXT-X-DISCONTINUITY 硬拼在一集里。
   源分片本身音画连续，但拼接点 PTS 跳变，hls.js/MSE 在断点处会丢掉约 1~2 秒音频
   （实测《仙逆》第 2 集 61.68s 断点音频整整静音 2.00 秒）。
   这里在本地 HLS 代理里按播放列表累计 EXTINF 把每个 TS 分片的 PTS/DTS/PCR 平移到
   连续时间轴，并去掉断点标记，让 MSE 看到的是同一条无缝时间线。

   只处理未加密的 TS 点播分片；AES-128 密文/fMP4 无法安全改时间戳，调用方保持原样。 */

const TS_PKT = 188;
const MOD33 = 8589934592;   // 2^33
const VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1B, 0x24, 0x42, 0xD2, 0xEA]);
const AUDIO_TYPES = new Set([0x03, 0x04, 0x0F, 0x11, 0x81]);

function readTs(buf, o) {
  return ((buf[o] >> 1) & 0x07) * 1073741824
    + (buf[o + 1] << 22)
    + (((buf[o + 2] >> 1) & 0x7F) << 15)
    + (buf[o + 3] << 7)
    + ((buf[o + 4] >> 1) & 0x7F);
}

function writeTs(buf, o, v) {
  v = ((v % MOD33) + MOD33) % MOD33;
  buf[o] = (buf[o] & 0xF1) | ((Math.floor(v / 1073741824) & 0x07) << 1);
  buf[o + 1] = Math.floor(v / 4194304) & 0xFF;
  buf[o + 2] = ((Math.floor(v / 32768) & 0x7F) << 1) | 0x01;
  buf[o + 3] = Math.floor(v / 128) & 0xFF;
  buf[o + 4] = ((v & 0x7F) << 1) | 0x01;
}

function payloadOffset(buf, pos) {
  const afc = (buf[pos + 3] >> 4) & 0x03;
  let o = pos + 4;
  if (afc === 1) return o;
  if (afc === 2) return -1;
  if (afc !== 3) return -1;
  const al = buf[o];
  o += 1 + al;
  return o < pos + TS_PKT ? o : -1;
}

function findSyncStart(buf) {
  if (buf.length < TS_PKT) return -1;
  if (buf[0] === 0x47 && (buf.length < TS_PKT * 2 || buf[TS_PKT] === 0x47)) return 0;
  for (let off = 1; off < TS_PKT && off + TS_PKT * 2 <= buf.length; off++) {
    if (buf[off] === 0x47 && buf[off + TS_PKT] === 0x47 && buf[off + TS_PKT * 2] === 0x47) return off;
  }
  return -1;
}

function parsePat(buf, pos, payload, out) {
  const afc = (buf[pos + 3] >> 4) & 0x03;
  const pusi = (buf[pos + 1] & 0x40) !== 0;
  let s = payload + (pusi ? 1 + buf[payload] : 0);
  const end = pos + TS_PKT;
  if (s + 8 > end || buf[s] !== 0x00) return;
  const sectionLen = ((buf[s + 1] & 0x0F) << 8) | buf[s + 2];
  const stop = Math.min(end, s + 3 + sectionLen - 4);
  for (let p = s + 8; p + 4 <= stop; p += 4) {
    const prog = (buf[p] << 8) | buf[p + 1];
    const pid = ((buf[p + 2] & 0x1F) << 8) | buf[p + 3];
    if (prog !== 0 && pid && out.pmtPid < 0) out.pmtPid = pid;
  }
}

function parsePmt(buf, pos, payload, out) {
  const pusi = (buf[pos + 1] & 0x40) !== 0;
  let s = payload + (pusi ? 1 + buf[payload] : 0);
  const end = pos + TS_PKT;
  if (s + 12 > end || buf[s] !== 0x02) return;
  const sectionLen = ((buf[s + 1] & 0x0F) << 8) | buf[s + 2];
  const infoLen = ((buf[s + 10] & 0x0F) << 8) | buf[s + 11];
  const stop = Math.min(end, s + 3 + sectionLen - 4);
  for (let p = s + 12 + infoLen; p + 5 <= stop; p += 5 + (((buf[p + 3] & 0x0F) << 8) | buf[p + 4])) {
    const type = buf[p];
    const pid = ((buf[p + 1] & 0x1F) << 8) | buf[p + 2];
    if (VIDEO_TYPES.has(type)) out.videoPids.add(pid);
    else if (AUDIO_TYPES.has(type)) out.audioPids.add(pid);
  }
}

function scanPids(buf, start) {
  const out = { pmtPid: -1, videoPids: new Set(), audioPids: new Set() };
  const end = buf.length - ((buf.length - start) % TS_PKT);
  /* 先找 PAT，再按 PMT PID 找流类型；PAT 可能不在第一个包，分两遍最稳 */
  for (let pos = start; pos + TS_PKT <= end; pos += TS_PKT) {
    if (buf[pos] !== 0x47) return null;
    const pid = ((buf[pos + 1] & 0x1F) << 8) | buf[pos + 2];
    if (pid !== 0) continue;
    const po = payloadOffset(buf, pos);
    if (po >= 0) parsePat(buf, pos, po, out);
  }
  if (out.pmtPid >= 0) {
    for (let pos = start; pos + TS_PKT <= end; pos += TS_PKT) {
      const pid = ((buf[pos + 1] & 0x1F) << 8) | buf[pos + 2];
      if (pid !== out.pmtPid) continue;
      const po = payloadOffset(buf, pos);
      if (po >= 0) parsePmt(buf, pos, po, out);
    }
  }
  return out;
}

function eachPes(buf, start, fn) {
  const end = buf.length - ((buf.length - start) % TS_PKT);
  for (let pos = start; pos + TS_PKT <= end; pos += TS_PKT) {
    if (buf[pos] !== 0x47) continue;
    if (!(buf[pos + 1] & 0x40)) continue;   // 只看 PES 起始包
    const pid = ((buf[pos + 1] & 0x1F) << 8) | buf[pos + 2];
    const po = payloadOffset(buf, pos);
    if (po < 0 || po + 14 > pos + TS_PKT) continue;
    if (buf[po] !== 0x00 || buf[po + 1] !== 0x00 || buf[po + 2] !== 0x01) continue;
    const sid = buf[po + 3];
    if (sid === 0xBC || sid === 0xBE || sid === 0xBF || sid === 0xF0 || sid === 0xF1 || sid === 0xFF || sid === 0xF2 || sid === 0xF8) continue;
    const flags = (buf[po + 7] >> 6) & 0x03;
    if (flags !== 2 && flags !== 3) continue;
    let pts = readTs(buf, po + 9);
    let dts = pts;
    let dtsPos = -1;
    if (flags === 3 && po + 19 <= pos + TS_PKT) { dts = readTs(buf, po + 14); dtsPos = po + 14; }
    fn(pos, pid, po + 9, pts, dtsPos, dts);
  }
}

/* 把单个 TS 分片平移到 startTicks（90kHz）起始的连续时间轴。
   成功返回新的 Buffer；不是 TS / 解析不到时间戳返回 null，由调用方回退原分片。 */
function rewriteSegment(src, startTicks) {
  if (!Buffer.isBuffer(src) || src.length < TS_PKT) return null;
  const buf = Buffer.from(src);   // 不改入参，方便上层缓存原片
  const start = findSyncStart(buf);
  if (start < 0) return null;
  const pids = scanPids(buf, start);
  if (!pids) return null;
  let anchor = -1;
  eachPes(buf, start, (pos, pid, ptsPos, pts, dtsPos, dts) => {
    const v = dtsPos >= 0 && dts < pts ? dts : pts;
    if (anchor < 0 || v < anchor) anchor = v;
  });
  if (anchor < 0) return null;
  let delta = (startTicks % MOD33) - anchor;
  eachPes(buf, start, (pos, pid, ptsPos, pts, dtsPos, dts) => {
    writeTs(buf, ptsPos, pts + delta);
    if (dtsPos >= 0) writeTs(buf, dtsPos, dts + delta);
  });
  /* PCR 在自适应字段里，与 PTS 同一 90kHz 基准；按同样偏移平移并防止回绕到极大值 */
  const end = buf.length - ((buf.length - start) % TS_PKT);
  for (let pos = start; pos + TS_PKT <= end; pos += TS_PKT) {
    if (buf[pos] !== 0x47) continue;
    const afc = (buf[pos + 3] >> 4) & 0x03;
    if (afc !== 2 && afc !== 3) continue;
    const al = buf[pos + 4];
    if (al < 7 || !(buf[pos + 5] & 0x10)) continue;
    const b0 = buf[pos + 6], b1 = buf[pos + 7], b2 = buf[pos + 8], b3 = buf[pos + 9], b4 = buf[pos + 10], b5 = buf[pos + 11];
    const pcrBase = b0 * 33554432 + b1 * 131072 + b2 * 512 + b3 * 2 + ((b4 >> 7) & 0x01);
    let nb = pcrBase + delta;
    if (nb < 0) nb = 0;
    nb = ((nb % MOD33) + MOD33) % MOD33;
    buf[pos + 6] = Math.floor(nb / 33554432) & 0xFF;
    buf[pos + 7] = Math.floor(nb / 131072) & 0xFF;
    buf[pos + 8] = Math.floor(nb / 512) & 0xFF;
    buf[pos + 9] = Math.floor(nb / 2) & 0xFF;
    buf[pos + 10] = ((nb & 0x01) << 7) | (buf[pos + 10] & 0x7F);
    buf[pos + 11] = b5;
  }
  return buf;
}

function inspect(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < TS_PKT) return null;
  const start = findSyncStart(buf);
  if (start < 0) return null;
  const pids = scanPids(buf, start);
  if (!pids) return null;
  let min = -1, max = -1, firstV = -1, firstA = -1, n = 0;
  eachPes(buf, start, (pos, pid, ptsPos, pts, dtsPos, dts) => {
    n++;
    const a = dtsPos >= 0 ? dts : pts;
    if (min < 0 || a < min) min = a;
    if (pts > max) max = pts;
    if (pids.videoPids.has(pid) && firstV < 0) firstV = pts;
    if (pids.audioPids.has(pid) && firstA < 0) firstA = pts;
  });
  return { n, min, max, firstVideo: firstV, firstAudio: firstA };
}

module.exports = { rewriteSegment, inspect, findSyncStart, readTs, writeTs };