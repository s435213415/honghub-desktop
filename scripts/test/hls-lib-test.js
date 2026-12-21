/* hls.js 随包组件回归（1.7.185）：版本、关键配置键、双端副本一致性 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const appLib = path.join(ROOT, 'app', 'lib', 'hls.min.js');
const hapLib = path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'www', 'lib', 'hls.min.js');

const Hls = require(appLib);
assert(Hls && typeof Hls.version === 'string', '应能加载 hls.js 并读到版本号');
assert(/^1\.7\./.test(Hls.version), 'hls.js 应已升到 1.7.x，当前 ' + Hls.version);
['manifestLoadingTimeOut', 'fragLoadingTimeOut', 'levelLoadingTimeOut', 'lowLatencyMode', 'maxMaxBufferLength', 'maxBufferSize', 'enableWorker', 'xhrSetup']
  .forEach((k) => assert(k in Hls.DefaultConfig, 'hls.js 默认配置缺少 ' + k));

const h1 = crypto.createHash('sha256').update(fs.readFileSync(appLib)).digest('hex');
const h2 = crypto.createHash('sha256').update(fs.readFileSync(hapLib)).digest('hex');
assert.strictEqual(h1, h2, '桌面端与开鸿 rawfile 的 hls.min.js 必须一致');
console.log('PASS hls.js ' + Hls.version + ' 配置键齐全，双端副本一致');