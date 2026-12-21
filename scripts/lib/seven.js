'use strict';
/* 7za 定位：兼容旧版 7zip-bin 与 electron-builder 26+ 的缓存目录 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');

function candidates() {
  const list = [
    path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
    path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'ia32', '7za.exe')
  ];
  const cache = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
  try {
    for (const d of fs.readdirSync(cache)) {
      if (!/^7zip/i.test(d)) continue;
      const sub = path.join(cache, d);
      for (const s of fs.readdirSync(sub)) list.push(path.join(sub, s, 'bin', '7za.exe'));
    }
  } catch (e) {}
  return list;
}

function findSeven() {
  const list = candidates();
  return list.find((p) => fs.existsSync(p)) || list[0];
}

module.exports = { findSeven, candidates };