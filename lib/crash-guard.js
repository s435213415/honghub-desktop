/* lib/crash-guard.js —— 崩溃看门狗（1.7.163）
 *
 * 目的：客户机渲染进程连崩时，不要停在「请关闭重开」的提示页等人来问，
 * 而是自动以「安全模式」（关闭硬件加速 / 软渲染）重启自己再试一次。
 *
 * 规则：
 *  · 10 分钟窗口内连崩 2 次 → 置 safeMode=true，由主进程 relaunch 进安全模式；
 *  · 安全模式下再连崩 3 次 → 放弃自动恢复（避免无限重启把客户机拖死）；
 *  · 启动后稳定运行 90 秒 → healthy() 清计数、退出安全模式。
 *
 * 这里只放纯判定 + 落盘，不依赖 electron，方便单测（scripts/verify-crash-guard.js）。
 */
const fs = require('fs');
const path = require('path');

const WINDOW_MS = 10 * 60 * 1000;      // 连崩判定窗口
const SAFE_GIVEUP = 3;                 // 安全模式下再崩几次就放弃
const HEALTHY_MS = 90 * 1000;          // 稳定多久算「好了」

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { return {}; }
}

function write(file, o) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(o, null, 2));
    return true;
  } catch (e) { return false; }
}

/* 记一次崩溃（返回新状态，不负责落盘）。now 用毫秒时间戳。 */
function bump(state, now, kind, reason) {
  const s = Object.assign({}, state || {});
  const t = Number(now) || Date.now();
  let count = Number(s.count || 0);
  if (!s.firstAt || t - Number(s.firstAt) > WINDOW_MS) { s.firstAt = t; count = 0; }
  count += 1;
  s.count = count;
  s.lastAt = t;
  s.lastKind = String(kind || '').slice(0, 40);
  s.lastReason = String(reason || '').slice(0, 80);
  if (count >= 2 && !s.safeMode) { s.safeMode = true; s.safeAt = t; }
  return s;
}

/* 是否该放弃自动恢复：安全模式 + 已连崩到上限 */
function shouldGiveUp(state) {
  const s = state || {};
  return !!s.safeMode && Number(s.count || 0) >= SAFE_GIVEUP;
}

/* 稳定运行后的干净状态 */
function healthy(now) {
  return { count: 0, firstAt: 0, lastAt: 0, safeMode: false, safeClearedAt: Number(now) || Date.now() };
}

module.exports = { WINDOW_MS, SAFE_GIVEUP, HEALTHY_MS, read, write, bump, shouldGiveUp, healthy };