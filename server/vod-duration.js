'use strict';
/* 鸿汇影 · 单条地址时长探测（1.7.194）
   ------------------------------------------------------------------
   解决「客户以为丢集」：很多短剧/漫剧在采集站那边是「标称 120 集、只给一条 m3u8」，
   实际是整部打包成一个点播流，能一集到底播完。界面却只显示「1 集」。
   这里只读 m3u8 文本（不下载分片），累加 #EXTINF 得到总时长，再按「标称集数」反推每集时长：
     - 每集 >= MIN_PER_EP_MS(40 秒)  → 判定为整部打包（packed），界面标「全 N 集 · 一集到底」
     - 否则                          → 只是单集/部分集，照实显示「仅 1 集可播」
   主清单（多码率）会再取第一个子清单算一次。单条 8 秒、400KB 上限，失败就返回 ok:false，不下结论。
*/
const http = require('http');
const https = require('https');
const { URL } = require('url');

const MAX_BYTES = 400 * 1024;
const MIN_PER_EP_MS = 40 * 1000;

function getText(url, timeout) {
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('bad url')); }
    const mod = u.protocol === 'https:' ? https : http;
    let done = false;
    let buf = '';
    /* 1.7.194：只收一次结果。清单超过 400KB 就截断收工 —— 前 400KB 的 #EXTINF 足够算时长，
       以前 res.destroy() 之后既没有 end 也没有 error，promise 永不 settle，补集轮次会静默卡死。 */
    const finish = function (err, txt) {
      if (done) return;
      done = true;
      if (err) reject(err); else resolve(txt || '');
    };
    const req = mod.get(url, {
      timeout: timeout || 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub/1.7', 'Accept': '*/*' }
    }, function (res) {
      if (res.statusCode >= 400) { res.destroy(); return finish(new Error('HTTP ' + res.statusCode)); }
      res.setEncoding('utf8');
      res.on('data', function (d) {
        buf += d;
        if (buf.length >= MAX_BYTES) {
          finish(null, buf);
          try { req.destroy(); } catch (e) { /* 已收工 */ }
        }
      });
      res.on('end', function () { finish(null, buf); });
      res.on('error', function (e) { finish(e); });
      res.on('aborted', function () { finish(null, buf); });
    });
    req.on('timeout', function () { req.destroy(new Error('timeout')); });
    req.on('error', function (e) { finish(e); });
  });
}

function sumExtinf(txt) {
  const lines = String(txt || '').split('\n');
  let ms = 0;
  let segs = 0;
  for (const raw of lines) {
    const s = raw.trim();
    if (s.indexOf('#EXTINF:') === 0) {
      const v = parseFloat(s.slice(8));
      if (isFinite(v) && v > 0) { ms += v * 1000; segs++; }
    }
  }
  return { ms: Math.round(ms), segs: segs };
}

/* 主清单里第一个子清单地址 */
function firstVariant(txt, base) {
  const lines = String(txt || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (s.indexOf('#EXT-X-STREAM-INF') === 0) {
      for (let j = i + 1; j < lines.length; j++) {
        const n = lines[j].trim();
        if (!n || n.charAt(0) === '#') continue;
        try { return new URL(n, base).toString(); } catch (e) { return ''; }
      }
    }
  }
  return '';
}

/* 返回 { ok, ms, segs, variant, err } */
async function probeMs(url, timeout) {
  const out = { ok: false, ms: 0, segs: 0, variant: false, err: null };
  if (!/^https?:\/\//i.test(String(url || ''))) { out.err = 'not http'; return out; }
  try {
    const txt = await getText(url, timeout);
    if (/#EXT-X-STREAM-INF/i.test(txt)) {
      const sub = firstVariant(txt, url);
      if (sub) {
        out.variant = true;
        const txt2 = await getText(sub, timeout);
        const sum = sumExtinf(txt2);
        if (sum.segs) { out.ok = true; out.ms = sum.ms; out.segs = sum.segs; return out; }
        out.err = 'sub no extinf';
        return out;
      }
    }
    const sum2 = sumExtinf(txt);
    if (sum2.segs) { out.ok = true; out.ms = sum2.ms; out.segs = sum2.segs; return out; }
    out.err = 'no extinf';
  } catch (e) {
    out.err = String((e && e.message) || e).slice(0, 40);
  }
  return out;
}

/* 按标称集数判断是不是「整部打包」。
   packed 只是「一条地址在播整部」这个结论；estEps 是按码率/分片时长估出来的实际集数，
   界面显示「约 N 集」而不是直接信站点的标称数字 —— 站点的「更新至 120 集」经常虚高。
   1.7.196：加了自洽性校验。以前只要「每集 ≥40 秒」就判整部，于是
   「标称 100 集、实际只打包了 60 集」和「标称 40 集、其实只有第 1 集（42 分钟）」
   都会被写成「全 100 集」，客户以为丢集。现在按类型算实际容得下的集数，
   与标称差超过 30% 就不判整部，改标 partial（照实写「约 N 集」）。 */
function judge(ms, declared, kind) {
  const dec = Number(declared) || 0;
  if (!ms || ms <= 0) return { packed: false, perEpMs: 0, estEps: 0 };
  const perEpMs = dec > 0 ? Math.round(ms / dec) : 0;
  let packed = dec >= 5 && perEpMs >= MIN_PER_EP_MS;
  /* 单集典型时长：短剧/漫剧 75 秒，剧集 42 分钟；不传 kind 时按 perEpMs 自行推断 */
  let unitMs = 0;
  if (kind === 'short') unitMs = 75 * 1000;
  else if (kind === 'episode') unitMs = 42 * 60 * 1000;
  else if (perEpMs > 0 && perEpMs <= 200 * 1000) unitMs = 75 * 1000;
  else if (perEpMs > 200 * 1000) unitMs = 42 * 60 * 1000;
  if (packed && unitMs > 0) {
    const estReal = Math.round(ms / unitMs);
    const gap = Math.abs(estReal - dec) / dec;
    if (gap > 0.3) {
      /* 标称与总时长对不上：只可能是「部分集」或「其实只有一集」，不冒充全集 */
      return { packed: false, partial: true, perEpMs: perEpMs, estEps: Math.max(1, Math.min(estReal, dec)) };
    }
  }
  /* 判定为整部打包时，标称集数和总时长是自洽的（23 集 × 47 秒 ≈ 18 分钟），
     直接用标称集数当估数；按 75 秒反推会得出「约 14 集」，客户看着更像丢了集。 */
  if (packed) return { packed: true, perEpMs: perEpMs, estEps: dec };
  let estEps = unitMs > 0 ? Math.round(ms / unitMs) : 0;
  if (dec > 0 && estEps > dec) estEps = dec;
  if (estEps < 1) estEps = 1;
  return { packed: packed, perEpMs: perEpMs, estEps: estEps };
}

module.exports = { probeMs, judge, sumExtinf, getText, MIN_PER_EP_MS };
