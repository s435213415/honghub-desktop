'use strict';
/* 鸿汇影 · 采集站体检台账（1.7.194）
   ------------------------------------------------------------------
   两个用途，都是「让系统自己发现哪个站不靠谱」，不再靠人盯：

   1) eps —— 详情接口到底给不给分集。实测无尽资源 / 巨量资源 / 牛牛资源网这些站，
      列表给 1 集、详情也补不出，8 条试跑只成功 1 条。这类站以后再排到补集，
      先看成功率：低于 15%（样本≥10）就不问它了，直接跨站择优，省下的时间给能补的站。

   2) dirty —— 列表里标题命中成人词的比例。玉兔资源把色情内容标成「电影」绕过站点分类，
      靠人工发现太晚（戴尔机一次采集进了 452 条）。现在每轮采集顺手统计，命中率 >5%
      （样本≥20）自动下线该站并告警，把脏数据堵在入库之前。

   落盘 data/vod-site-stats.json，重启不丢；样本不够一律返回 null，不下结论。
*/
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'vod-site-stats.json');
let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch (e) { cache = {}; }
  if (!cache.sites || typeof cache.sites !== 'object') cache.sites = {};
  return cache;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 1) + '\n', 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) { /* 台账写失败不影响主流程 */ }
}

function slot(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const c = load();
  if (!c.sites[n]) c.sites[n] = { eps: { ok: 0, fail: 0 }, dirty: { hit: 0, total: 0 } };
  const s = c.sites[n];
  if (!s.eps) s.eps = { ok: 0, fail: 0 };
  if (!s.dirty) s.dirty = { hit: 0, total: 0 };
  return s;
}

/* 详情接口给没给出更多分集 */
function recordEps(site, ok) {
  const s = slot(site);
  if (!s) return;
  if (ok) s.eps.ok = (s.eps.ok | 0) + 1; else s.eps.fail = (s.eps.fail | 0) + 1;
  save();
}

/* 列表标题体检：本轮该站扫过 total 条，其中 hit 条命中成人词 */
function recordDirty(site, hit, total) {
  const s = slot(site);
  if (!s || !total) return;
  s.dirty.hit = (s.dirty.hit | 0) + Math.max(0, hit | 0);
  s.dirty.total = (s.dirty.total | 0) + Math.max(0, total | 0);
  save();
}

/* 详情补集成功率；样本 <10 返回 null */
function epsRate(site) {
  const s = load().sites[String(site || '').trim()];
  if (!s) return null;
  const ok = s.eps.ok | 0;
  const fail = s.eps.fail | 0;
  const samples = ok + fail;
  if (samples < 10) return null;
  return { ok: ok, fail: fail, samples: samples, rate: ok / samples };
}

/* 成人命中率；样本 <20 返回 null */
function dirtyRate(site) {
  const s = load().sites[String(site || '').trim()];
  if (!s) return null;
  const hit = s.dirty.hit | 0;
  const total = s.dirty.total | 0;
  if (total < 20) return null;
  return { hit: hit, total: total, rate: hit / total };
}

function all() { return load().sites; }
function reset() { cache = { sites: {} }; save(); }

module.exports = { recordEps, recordDirty, epsRate, dirtyRate, all, reset, FILE };
