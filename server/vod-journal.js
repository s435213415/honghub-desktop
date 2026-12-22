'use strict';
/* 鸿汇影 · 片库变更账本（1.7.190）
   ------------------------------------------------------------
   目的：片库从「只会往前长」变成「可回退」。所有会动库的操作（体检下架、线路降权、
   分集补全、批量合并、种子同步）都往 vod-journal.jsonl 记一笔，写之前先拍一张快照。
   回退只做一件事：把某张快照里「启用、现在被停用」的条目重新启用，把快照里本来
   就停用的重新停用 —— 不覆盖分集/线路这些会被正常更新覆盖的字段，避免回退把新集带走。

   产物：server/data/vod-journal.jsonl（追加，单行 JSON）
         server/data/vod-snapshots/vod-<stamp>.jsonl（最多留 12 份）
   端点：GET /api/vod/journal、POST /api/vod/journal/snapshot、POST /api/vod/journal/rollback */
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, 'data');
const JOURNAL = path.join(DATA, 'vod-journal.jsonl');
const SNAP_DIR = path.join(DATA, 'vod-snapshots');
const KEEP = 12;

function stamp(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + '-' + p(t.getHours()) + p(t.getMinutes()) + p(t.getSeconds());
}

/* 记一笔。payload 只放能解释「为什么动」的最小上下文，别把整条片子塞进来。 */
function record(op, payload) {
  const row = Object.assign({ at: new Date().toISOString(), op: String(op || 'op') }, payload || {});
  try { fs.mkdirSync(DATA, { recursive: true }); fs.appendFileSync(JOURNAL, JSON.stringify(row) + '\n', 'utf8'); } catch (e) {}
  return row;
}

function recent(n) {
  const lim = Math.max(1, Math.min(500, Number(n) || 50));
  try {
    const lines = fs.readFileSync(JOURNAL, 'utf8').split('\n').filter(Boolean);
    return lines.slice(Math.max(0, lines.length - lim)).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean).reverse();
  } catch (e) { return []; }
}

/* 快照：直接复制 vod.jsonl（含归档合并后的全量），不重写内容，回退时按行读。 */
function snapshot(tag) {
  try {
    fs.mkdirSync(SNAP_DIR, { recursive: true });
    const src = path.join(DATA, 'vod.jsonl');
    const file = path.join(SNAP_DIR, 'vod-' + stamp() + (tag ? '-' + String(tag).replace(/[^\w\-]/g, '') : '') + '.jsonl');
    fs.copyFileSync(src, file);
    const all = fs.readdirSync(SNAP_DIR).filter((f) => /^vod-.*\.jsonl$/.test(f)).sort();
    while (all.length > KEEP) {
      const drop = all.shift();
      try { fs.unlinkSync(path.join(SNAP_DIR, drop)); } catch (e) {}
    }
    record('snapshot', { file: path.basename(file), bytes: fs.statSync(file).size, tag: tag || '' });
    return { ok: true, file: file, name: path.basename(file) };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

function listSnapshots() {
  try {
    return fs.readdirSync(SNAP_DIR).filter((f) => /^vod-.*\.jsonl$/.test(f)).sort().reverse().map((f) => {
      let bytes = 0; let rows = 0;
      try { bytes = fs.statSync(path.join(SNAP_DIR, f)).size; } catch (e) {}
      try { rows = fs.readFileSync(path.join(SNAP_DIR, f), 'utf8').split('\n').filter(Boolean).length; } catch (e) {}
      return { name: f, bytes: bytes, rows: rows };
    });
  } catch (e) { return []; }
}

/* 回退启停状态。name 为空就用最新一张快照。
   dry=true 只算不写，先看会影响多少条。 */
function rollback(opt) {
  const o = opt || {};
  const lib = require('./vod-library');
  let file = o.name ? path.join(SNAP_DIR, path.basename(String(o.name))) : null;
  if (!file) {
    const list = listSnapshots();
    if (!list.length) return { ok: false, error: '还没有快照，先 POST /api/vod/journal/snapshot' };
    file = path.join(SNAP_DIR, list[0].name);
  }
  let snapRows = [];
  try { snapRows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch (e) { return { ok: false, error: '快照读不出：' + String((e && e.message) || e) }; }
  const snapOn = new Map();
  snapRows.forEach((x) => { if (x && x.id) snapOn.set(String(x.id), x.enabled !== false); });
  const cur = lib.readAll() || [];
  const toOn = []; const toOff = [];
  cur.forEach((x) => {
    if (!x || !x.id) return;
    const id = String(x.id);
    if (!snapOn.has(id)) return;                 /* 快照之后新采的片子不动，回退不杀新片 */
    const wasOn = snapOn.get(id);
    const isOn = x.enabled !== false;
    if (wasOn && !isOn) toOn.push(id);
    else if (!wasOn && isOn) toOff.push(id);
  });
  if (o.dry) return { ok: true, dry: true, file: path.basename(file), willEnable: toOn.length, willDisable: toOff.length, sample: toOn.slice(0, 20) };
  let on = 0; let off = 0;
  try { if (toOn.length) on = (lib.setFlags(toOn, { enabled: true, dead: false, deadAt: null, deadWhy: null, restoredAt: new Date().toISOString() }) || {}).changed || 0; } catch (e) {}
  try { if (toOff.length) off = (lib.setFlags(toOff, { enabled: false, disabledWhy: '按快照回退' }) || {}).changed || 0; } catch (e) {}
  const row = record('rollback', { file: path.basename(file), enabled: on, disabled: off });
  return { ok: true, file: path.basename(file), enabled: on, disabled: off, at: row.at };
}

module.exports = { record, recent, snapshot, listSnapshots, rollback, JOURNAL, SNAP_DIR };
