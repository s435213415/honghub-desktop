#!/usr/bin/env node
'use strict';
/* 跨平台 Python 启动器：所有 npm scripts 通过这里调用 Python。
   解释器探测统一交给 scripts/lib/env.js，支持 KH_PYTHON / PYTHON_BIN / python3 / python。 */
const env = require('./lib/env');
const { spawnSync } = require('child_process');

const argv = process.argv.slice(2);
if (!argv.length) {
  console.error('用法：node scripts/run-python.js <script.py> [args...]');
  process.exit(2);
}

const py = env.findPython();
const r = spawnSync(py, argv, { cwd: process.cwd(), stdio: 'inherit', env: process.env });
if (r.error) {
  console.error('Python 启动失败：' + r.error.message + '（当前解释器：' + py + '）');
  console.error('请设置 KH_PYTHON 或 PYTHON_BIN 指向可用的 python3。');
  process.exit(1);
}
if (r.signal) {
  console.error('Python 被信号 ' + r.signal + ' 终止');
  process.exit(1);
}
process.exit(typeof r.status === 'number' ? r.status : 1);
