#!/usr/bin/env node
'use strict';
/* CI 种子包装器：统一用 env.findPython() 找解释器，避免 Windows / POSIX 各自猜路径。
   真正的打包/解包/口径检查在 ci-seed.py；本文件不处理任何密钥值，也不回显口令。 */
const path = require('path');
const { spawnSync } = require('child_process');
const env = require('./lib/env');

env.apply();
const args = process.argv.slice(2);
const py = env.findPython();
const script = path.join(__dirname, 'ci-seed.py');

const r = spawnSync(py, [script].concat(args), {
  cwd: env.ROOT,
  stdio: 'inherit',
  env: process.env,
  windowsHide: true
});
if (r.error) {
  console.error('[CI 种子] 无法启动 Python：' + r.error.message);
  console.error('请设置 KH_PYTHON / PYTHON_BIN 指向可用的 python3。');
  process.exit(1);
}
process.exit(r.status === null ? 1 : r.status);
