'use strict';
/* 鸿汇影 · 片库体检（1.7.164）
   干一件事：拿库里的真实条目逐条探活，把「死链 / 半死链」找出来。

   为什么需要它：采集入库时探活通过，不代表客户机网络下也能播（运营商、CORS、防盗链、
   播放页二次解析都会变）。外发客户版前必须在这台机器上跑一遍，确认死链率可控。

   用法：
     const h = require('./vod-health');
     await h.run({ limit: 0, concurrency: 20, remove: false })   // limit 0 = 全库
   产物：
     server/data/vod-health.json   { at, total, ok, dead, deadRate, items:{ id:{ok,ms,why,at} } }
   端点（server.js 已挂）：
     GET  /api/vod/health            读最近一次结果
     POST /api/vod/health/run        { limit, concurrency, remove }
*/
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const FILE = path.join(DATA, 'vod-health.json');
const REPORT = path.join(DATA, '片库体检报告.txt');

let running = false;
let last = { at: null, total: 0, ok: 0, dead: 0, deadRate: 0, tookMs: 0, remove: false, error: null };

function read() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function write(o) {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(o) + '\n', 'utf8'); } catch (e) {}
}
function status() {
  const r = read();
  return {
    ok: true, running: running,
    at: r.at || null, total: r.total || 0, alive: r.ok || 0, dead: r.dead || 0,
    deadRate: r.deadRate || 0, tookMs: r.tookMs || 0, remove: !!r.remove,
    last: last
  };
}

async function run(opt) {
  const o = opt || {};
  if (running) return { ok: false, error: '体检正在跑，等这一轮结束' };
  running = true;
  const t0 = Date.now();
  try {
    const lib = require('./vod-library');
    const collector = require('./vod-collect');
    const items = (lib.readAll() || []).filter((x) => x && x.enabled !== false && (x.urls || []).length);
    const limit = Number(o.limit) > 0 ? Math.floor(Number(o.limit)) : items.length;
    const conc = Math.max(1, Math.min(40, Number(o.concurrency) || 20));
    const timeout = Math.max(2000, Math.min(15000, Number(o.timeout) || 6000));
    const sample = items.slice(0, limit);
    const mark = read().items || {};
    const deadList = [];
    let okN = 0, deadN = 0, cursor = 0;

    async function worker() {
      while (cursor < sample.length) {
        const it = sample[cursor++];
        let r;
        const s = Date.now();
        try { r = await collector.probeItem(it, timeout); } catch (e) { r = { ok: false, why: String((e && e.message) || e) }; }
        const ms = Date.now() - s;
        const good = !!(r && r.ok);
        mark[it.id] = { ok: good, ms: ms, why: good ? '' : String((r && r.why) || ''), at: new Date().toISOString() };
        if (good) okN++;
        else {
          deadN++;
          if (deadList.length < 300) deadList.push({ id: it.id, title: it.title, cat: it.category || it.cat, url: (it.urls || [])[0] || '', why: String((r && r.why) || '') });
        }
      }
    }
    const ws = [];
    for (let i = 0; i < Math.min(conc, sample.length); i++) ws.push(worker());
    await Promise.all(ws);

    /* 可选：把确认死链的条目直接从库里摘掉（默认不动，先看报告再决定） */
    let removed = 0;
    if (o.remove && deadList.length) {
      try { removed = lib.removeIds(deadList.map((d) => d.id)) || 0; }
      catch (e) { /* removeIds 不在就跳过，不因清理失败丢报告 */ }
    }

    const tookMs = Date.now() - t0;
    const out = {
      at: new Date().toISOString(), total: sample.length, ok: okN, dead: deadN,
      deadRate: sample.length ? Math.round((deadN / sample.length) * 1000) / 10 : 0,
      tookMs: tookMs, remove: !!o.remove, removed: removed,
      deadList: deadList, items: mark
    };
    write(out);
    try {
      const lines = ['鸿汇影 · 片库体检报告', '时间：' + new Date(out.at).toLocaleString('zh-CN', { hour12: false }),
        '抽检 ' + out.total + ' 部 · 可播 ' + out.ok + ' · 死链 ' + out.dead + ' · 死链率 ' + out.deadRate + '% · 耗时 ' + Math.round(tookMs / 1000) + 's',
        o.remove ? ('已剔除死链条目：' + removed + ' 部') : '（仅体检，未改动片库）', ''];
      deadList.slice(0, 100).forEach((d, i) => lines.push((i + 1) + '. [' + (d.cat || '-') + '] ' + d.title + ' · ' + d.why + ' · ' + d.url));
      fs.writeFileSync(REPORT, lines.join('\n') + '\n', 'utf8');
    } catch (e) { /* 报告写不出不影响返回 */ }

    last = { at: out.at, total: out.total, ok: out.ok, dead: out.dead, deadRate: out.deadRate, tookMs: tookMs, remove: !!o.remove, error: null };
    return { ok: true, total: out.total, alive: okN, dead: deadN, deadRate: out.deadRate, removed: removed, tookMs: tookMs, deadList: deadList.slice(0, 30) };
  } catch (e) {
    last = { at: new Date().toISOString(), total: 0, ok: 0, dead: 0, deadRate: 0, tookMs: Date.now() - t0, remove: false, error: String((e && e.message) || e) };
    return { ok: false, error: last.error };
  } finally {
    running = false;
  }
}

function isBad(id) {
  const m = read().items || {};
  const x = m[id];
  return !!(x && x.ok === false);
}

module.exports = { run, status, read, isBad, FILE, REPORT };