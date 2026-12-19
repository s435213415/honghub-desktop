#!/usr/bin/env node
'use strict';
/* 裸三元门禁（1.7.161）。
   1.7.160 事故：设置页分支写成
     html += '...' + ...（几十行 + 链）
       (function(){...})()
         ? '' : '<button ...>' +     ← 这个 ?: 没有括号
     + 优先级高于 ?:，整条 + 链成了三元的条件，非空字符串恒真，
     V8 直接返回 ''，845 行拼接全部丢失、还不抛错。
   判据（宁可少报不误报）：
     1) 某行以 ? 开头（三元续行）；
     2) 从该行向上扫到最近的 ; 结束，期间以 + 结尾的续行 >= 3；
     3) 且该行上一行括号不平衡（左括号多），说明三元没被括号裹住。
   三条同时成立才报错。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ROOTS = ['app', 'harmony/entry/src/main/resources/rawfile/www', 'server'];

function walk(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const it of ents) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) { if (!/node_modules|\.git|build$/.test(it.name)) walk(p, out); continue; }
    if (/\.js$/i.test(it.name)) out.push(p);
  }
  return out;
}

/* 去掉字符串与注释里的括号干扰，只数代码括号 */
function balance(line) {
  let s = line.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``').replace(/\/\/.*$/, '');
  let d = 0;
  for (const ch of s) { if (ch === '(') d++; else if (ch === ')') d--; }
  return d;
}

const files = ROOTS.reduce((a, r) => walk(path.join(ROOT, r), a), []);
const bad = [];
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    if (!/^\s*\?/.test(lines[i])) continue;
    let plusEnd = 0;
    for (let j = i - 1; j >= 0 && i - j <= 120; j--) {
      const t = lines[j].trim();
      if (/;\s*$/.test(t)) break;
      if (/\+\s*$/.test(t)) plusEnd++;
    }
    if (plusEnd < 3) continue;
    if (balance(lines[i - 1]) > 0) continue;   // 三元已被外层括号包住
    bad.push({ f: path.relative(ROOT, f), line: i + 1, plusEnd, prev: lines[i - 1].trim().slice(-70), cur: lines[i].trim().slice(0, 70) });
  }
}

if (bad.length) {
  console.log('  [失败] 裸三元门禁：' + bad.length + ' 处 ?: 可能吞掉整条 + 链');
  bad.forEach(b => console.log('    ' + b.f + ':' + b.line + '（上方 ' + b.plusEnd + ' 行以 + 结尾）\n      上行尾: ' + b.prev + '\n      本行  : ' + b.cur));
  console.log('  修法：把 (条件 ? a : b) 整体用括号包住，再参与 + 拼接。');
  process.exit(1);
} else {
  console.log('  [通过] 裸三元门禁：未发现会被 + 链吞掉的三元写法');
}