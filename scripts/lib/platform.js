'use strict';
/* 平台能力门禁：Windows-only 步骤在非 Windows 上明确 SKIP，不假装成功也不崩溃。 */
function isWindows() { return process.platform === 'win32'; }

function skipWindowsOnly(label) {
  if (isWindows()) return false;
  console.log('[SKIP] ' + label + ' — 仅 Windows 可用；请在 windows-latest CI 执行');
  process.exit(0);
  return true;
}

/* PRD 统一命名为 skipOnNonWindows；skipWindowsOnly 保留兼容既有 6 个脚本，二者等价。 */
const skipOnNonWindows = skipWindowsOnly;

module.exports = { isWindows, skipWindowsOnly, skipOnNonWindows };
