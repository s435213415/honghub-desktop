'use strict';
/* 1.7.154 日志自动清理
   扫描中枢产生的日志/排障/诊断文件：
   1) 超过 2 天的 .log 自动压成 .log.gz 并删除原文件（最近 5 分钟正在写的跳过）
   2) 超过 30 天的 .gz / .zip / .jpeg 自动删除
   3) 单个目录总大小超过上限（默认 100MB）时从最旧的文件开始清理
   结果写 server/data/log-janitor.json，中枢启动 20 秒后跑一次，之后每 6 小时跑一次。 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SERVER_DIR = __dirname;
const DATA_DIR = path.join(SERVER_DIR, 'data');
const ROOT = path.join(SERVER_DIR, '..');
const REPORT_FILE = path.join(DATA_DIR, 'log-janitor.json');

const DIRS = [
  path.join(ROOT, 'logs'),
  path.join(DATA_DIR, 'logs'),
  path.join(DATA_DIR, 'device-diag'),
  path.join(DATA_DIR, 'diag-packs')
];
const DAY = 24 * 3600 * 1000;
const LOG_GZIP_AGE = 2 * DAY;
const OLD_DELETE_AGE = 30 * DAY;
const ACTIVE_SKIP = 5 * 60 * 1000;
const MAX_DIR_BYTES = 100 * 1024 * 1024;
const COMPRESS_EXT = /\.log(\.\d+)?$/i;
const OLD_EXT = /\.(gz|zip|jpeg|jpg)$/i;

let running = false;
let lastReport = null;

function walk(dir, out, depth) {
  if (depth > 3) return;
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const d of list) {
    const fp = path.join(dir, d.name);
    if (d.isDirectory()) walk(fp, out, depth + 1);
    else if (d.isFile()) {
      try {
        const st = fs.statSync(fp);
        out.push({ path: fp, name: d.name, dir: dir, size: st.size, mtimeMs: st.mtimeMs });
      } catch (e) {}
    }
  }
}

function unlink(fp) {
  try { fs.unlinkSync(fp); return true; } catch (e) { return false; }
}

function run(opt) {
  opt = opt || {};
  const now = Date.now();
  const gzipAge = opt.gzipAgeMs || LOG_GZIP_AGE;
  const delAge = opt.deleteAgeMs || OLD_DELETE_AGE;
  const maxBytes = opt.maxDirBytes || MAX_DIR_BYTES;
  if (running) return { ok: false, error: '日志清理正在运行' };
  running = true;
  const rep = { ok: true, at: now, scannedDirs: [], files: 0, compressed: 0, deleted: 0, deletedByCap: 0,
    savedBytes: 0, beforeBytes: 0, afterBytes: 0, errors: [] };
  try {
    for (const dir of DIRS) {
      if (!fs.existsSync(dir)) continue;
      rep.scannedDirs.push(dir);
      const files = [];
      walk(dir, files, 0);
      rep.files += files.length;
      let total = files.reduce((n, f) => n + f.size, 0);
      rep.beforeBytes += total;
      /* 第一轮：老的 .log 压缩；超期归档删除 */
      for (const f of files) {
        if (!fs.existsSync(f.path)) continue;
        const age = now - f.mtimeMs;
        if (COMPRESS_EXT.test(f.name) && age > gzipAge && age > ACTIVE_SKIP && !opt.dryRun) {
          const gz = f.path + '.gz';
          try {
            const buf = fs.readFileSync(f.path);
            const z = zlib.gzipSync(buf, { level: 9 });
            if (z.length < buf.length) {
              fs.writeFileSync(gz, z);
              try { fs.utimesSync(gz, new Date(f.mtimeMs), new Date(f.mtimeMs)); } catch (e) {}
              fs.unlinkSync(f.path);
              rep.compressed++;
              rep.savedBytes += (buf.length - z.length);
              total = total - (buf.length - z.length);
            }
          } catch (e) { rep.errors.push(f.name + ': ' + String(e && e.message || e)); }
        } else if (OLD_EXT.test(f.name) && age > delAge && !opt.dryRun) {
          if (unlink(f.path)) { rep.deleted++; total -= f.size; }
        }
      }
      /* 第二轮：目录仍超上限，从最旧文件开始删（保留正在写的最新文件） */
      if (total > maxBytes) {
        const rest = [];
        walk(dir, rest, 0);
        rest.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of rest) {
          if (total <= maxBytes) break;
          if (now - f.mtimeMs < ACTIVE_SKIP) continue;
          if (!opt.dryRun && unlink(f.path)) { rep.deletedByCap++; total -= f.size; }
        }
      }
      rep.afterBytes += Math.max(0, total);
    }
    rep.savedBytes = Math.max(rep.savedBytes, rep.beforeBytes - rep.afterBytes);
  } catch (e) {
    rep.ok = false; rep.errors.push(String(e && e.message || e));
  } finally { running = false; }
  if (!opt.dryRun) {
    lastReport = rep;
    try { fs.writeFileSync(REPORT_FILE, JSON.stringify(rep, null, 2)); } catch (e) {}
  }
  return rep;
}

function last() {
  if (lastReport) return lastReport;
  try { return JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8')); } catch (e) { return null; }
}

function start(opt) {
  opt = opt || {};
  const firstMs = opt.firstDelayMs === undefined ? 20000 : opt.firstDelayMs;
  const everyMs = opt.everyMs === undefined ? 6 * 3600 * 1000 : opt.everyMs;
  const timer1 = setTimeout(() => { try { run({}); } catch (e) {} }, firstMs);
  if (timer1.unref) timer1.unref();
  const timer2 = setInterval(() => { try { run({}); } catch (e) {} }, everyMs);
  if (timer2.unref) timer2.unref();
  return { firstMs: firstMs, everyMs: everyMs };
}

module.exports = { run, last, start, DIRS };