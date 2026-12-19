#!/usr/bin/env node
/* 鸿汇影 · 热补丁签名密钥生成（1.7.160）
   --------------------------------------------------------------
   热补丁在客户端是「下载 JS 文本 → new Function 执行」，等价于远程代码执行。
   以前只校验 SHA-256（完整性），不校验来源：任何能访问中枢的人都能发一段代码让所有客户机执行。
   这里生成一对 RSA-2048 密钥：
     - 私钥只留在开发机（默认 %USERPROFILE%\.honghub-keys\hotpatch-priv.pem），绝不进安装包；
     - 公钥写进客户端 kh-config.js 常量，客户端用它验签，验不过就整包拒绝。
   用法：
     node scripts/hotpatch-keygen.js              首次生成（已存在则拒绝覆盖）
     node scripts/hotpatch-keygen.js --force      强制重建（旧补丁全部失效，需重发）
     node scripts/hotpatch-keygen.js --show       只打印公钥（用于粘贴进客户端）
   私钥丢了 = 所有已发的补丁客户端都不认，只能整包更新；务必离线备份一份。 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const KEY_DIR = process.env.KH_HOTPATCH_KEYDIR || path.join(os.homedir(), '.honghub-keys');
const PRIV = path.join(KEY_DIR, 'hotpatch-priv.pem');
const PUB = path.join(KEY_DIR, 'hotpatch-pub.pem');

const args = process.argv.slice(2);
const force = args.includes('--force');
const onlyShow = args.includes('--show');

function pubForClient(pem) {
  // 客户端只认 base64 的 SPKI DER，单行便于硬编码
  const b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return b64;
}

if (onlyShow) {
  if (!fs.existsSync(PUB)) { console.error('还没有公钥：' + PUB); process.exit(1); }
  const pem = fs.readFileSync(PUB, 'utf8');
  console.log('公钥文件：' + PUB);
  console.log('客户端常量（粘贴到 kh-config.js 的 KH_HOTPATCH_PUB）：');
  console.log(pubForClient(pem));
  process.exit(0);
}

if (fs.existsSync(PRIV) && !force) {
  console.error('私钥已存在，拒绝覆盖：' + PRIV);
  console.error('要重建请加 --force（会让所有已发补丁失效）。');
  process.exit(1);
}

fs.mkdirSync(KEY_DIR, { recursive: true });
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
fs.writeFileSync(PRIV, privateKey, { encoding: 'utf8', mode: 0o600 });
fs.writeFileSync(PUB, publicKey, 'utf8');

console.log('已生成密钥对：');
console.log('  私钥（只在本机，勿入包/勿入库）：' + PRIV);
console.log('  公钥：' + PUB);
console.log('');
console.log('把下面这行替换进 app/kh-config.js 的 KH_HOTPATCH_PUB：');
console.log(pubForClient(publicKey));
console.log('');
console.log('提醒：私钥丢失后已发补丁全部失效，务必离线备份 ' + PRIV);