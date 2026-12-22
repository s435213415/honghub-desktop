'use strict';
/* 鸿汇影 · 采集任务队列（1.7.190）
   ------------------------------------------------------------
   问题：手动点「立即采集」撞上定时追更/自动扩容，旧逻辑直接回 409「已有采集任务在运行」，
   用户看到的是一次白点、面板上还留着一条“失败”。采集站本来就不能并发打，
   但排队可以 —— 这里把「拒绝」改成「排队」，并给任务一个优先级：
     10 = 用户手动点的（先跑）
      5 = 追更顺带的新剧发现
      1 = 定时巡检/体检
   串行执行，失败按指数退避自动重排（最多 2 次重试），全部落 vod-journal。
   端点：GET /api/tasks、POST /api/tasks/cancel */
const path = require('path');

let seq = 0;
let current = null;
let timer = null;
const Q = [];           /* { id, name, pri, fn, tries, maxRetry, queuedAt, reason } */
const HISTORY = [];     /* 最近 50 条执行记录 */

function log(op, payload) {
  try { require('./vod-journal').record(op, payload); } catch (e) {}
}

function snapshotTask(t) {
  return t ? { id: t.id, name: t.name, pri: t.pri, tries: t.tries, queuedAt: t.queuedAt, reason: t.reason || '' } : null;
}

function push(name, fn, opt) {
  const o = opt || {};
  if (typeof fn !== 'function') return { ok: false, error: '任务函数缺失' };
  const t = {
    id: 't' + (++seq), name: String(name || '任务'), pri: Number(o.pri) || 1, fn: fn,
    tries: 0, maxRetry: Number.isFinite(Number(o.maxRetry)) ? Number(o.maxRetry) : 2,
    queuedAt: Date.now(), reason: o.reason || ''
  };
  Q.push(t);
  Q.sort((a, b) => (b.pri - a.pri) || (a.queuedAt - b.queuedAt));
  log('task-queue', { id: t.id, name: t.name, pri: t.pri, action: 'push', depth: Q.length });
  const pos = Q.findIndex((x) => x.id === t.id) + 1;
  tick();
  return { ok: true, queued: true, id: t.id, position: current ? pos : 1, depth: Q.length };
}

function tick() {
  if (current || !Q.length) return;
  const t = Q.shift();
  current = t;
  t.tries++;
  const t0 = Date.now();
  Promise.resolve()
    .then(() => t.fn())
    .then((r) => {
      const rec = { id: t.id, name: t.name, ok: r ? r.ok !== false : true, tookMs: Date.now() - t0, at: new Date().toISOString(), tries: t.tries, result: summarize(r) };
      HISTORY.unshift(rec); if (HISTORY.length > 50) HISTORY.pop();
      log('task-done', rec);
    })
    .catch((e) => {
      const msg = String((e && e.message) || e);
      const rec = { id: t.id, name: t.name, ok: false, error: msg, tookMs: Date.now() - t0, at: new Date().toISOString(), tries: t.tries };
      HISTORY.unshift(rec); if (HISTORY.length > 50) HISTORY.pop();
      log('task-fail', rec);
      /* 失败退避：5 分钟、20 分钟，最多 2 次；还失败就记失败不再重排（面板可见） */
      if (t.tries <= t.maxRetry) {
        const delay = t.tries === 1 ? 5 * 60 * 1000 : 20 * 60 * 1000;
        const rt = setTimeout(() => { Q.push(t); Q.sort((a, b) => (b.pri - a.pri) || (a.queuedAt - b.queuedAt)); tick(); }, delay);
        if (rt.unref) rt.unref();
        log('task-retry', { id: t.id, name: t.name, afterMs: delay, tries: t.tries });
      }
    })
    .finally(() => {
      current = null;
      if (!timer) { timer = setTimeout(() => { timer = null; tick(); }, 30); if (timer.unref) timer.unref(); }
    });
}

function summarize(r) {
  if (!r || typeof r !== 'object') return null;
  const keep = ['ok', 'detail', 'error', 'added', 'filled', 'updated', 'disabled', 'imported', 'picked', 'alive', 'sites'];
  const out = {};
  keep.forEach((k) => { if (r[k] != null) out[k] = (typeof r[k] === 'object') ? r[k] : r[k]; });
  return out;
}

function status() {
  return {
    ok: true, busy: !!current, current: snapshotTask(current),
    depth: Q.length, queued: Q.map(snapshotTask), history: HISTORY.slice(0, 20)
  };
}

function cancel(id) {
  if (id) {
    const i = Q.findIndex((x) => x.id === String(id));
    if (i >= 0) { const [t] = Q.splice(i, 1); return { ok: true, removed: t.id, depth: Q.length }; }
    return { ok: false, error: '队列里没有这个任务' };
  }
  if (!Q.length) return { ok: true, cleared: 0 };
  const n = Q.length; Q.length = 0;
  return { ok: true, cleared: n };
}

module.exports = { push, status, cancel, tick };
