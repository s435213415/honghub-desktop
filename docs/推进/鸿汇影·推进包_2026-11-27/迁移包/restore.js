// 鸿汇影 · 开发环境迁移包（方向十）MVP
// restore.js —— 从加密快照在新机器/新目录还原出可用环境
// 用法：node restore.js --in snapshot.json --out <目标目录> --pass <口令> [--force]
// 原则：默认不覆盖已有文件；逐个校验 sha256，失败立即报出，绝不「看起来成功」。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseArgs(argv) {
  const a = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) continue;
    const key = k.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    a[key] = v;
  }
  return a;
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

const args = parseArgs(process.argv);
if (!args.in || !args.out || !args.pass) {
  console.error('缺少参数。示例：node restore.js --in snapshot.json --out D:\\新环境 --pass "口令"');
  process.exit(2);
}
const snapPath = path.resolve(args.in);
if (!fs.existsSync(snapPath)) { console.error('快照不存在：' + snapPath); process.exit(2); }

const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
if (snap.kind !== 'honghub-migration-snapshot' || snap.v !== 1) {
  console.error('不是本工具的快照格式（kind/v 不符）');
  process.exit(3);
}

const salt = Buffer.from(snap.kdf.salt, 'base64');
const key = crypto.scryptSync(args.pass, salt, 32, { N: snap.kdf.N, r: snap.kdf.r, p: snap.kdf.p });
const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(snap.cipher.iv, 'base64'));
decipher.setAuthTag(Buffer.from(snap.cipher.tag, 'base64'));

let json;
try {
  const plain = Buffer.concat([decipher.update(Buffer.from(snap.data, 'base64')), decipher.final()]);
  json = JSON.parse(plain.toString('utf8'));
} catch (e) {
  console.error('解密失败：口令错误或快照损坏（' + e.message + '）');
  process.exit(4);
}

const outRoot = path.resolve(args.out);
const force = args.force === 'true';
fs.mkdirSync(outRoot, { recursive: true });

let ok = 0, skipped = 0, bad = 0;
const rows = [];
for (const f of json.files) {
  const dest = path.join(outRoot, f.rel.split('/').join(path.sep));
  const buf = Buffer.from(f.content, 'base64');
  const got = sha256(buf);
  if (got !== f.sha256) { bad++; rows.push(['BAD-HASH', f.rel]); continue; }
  if (fs.existsSync(dest) && !force) { skipped++; rows.push(['SKIP-EXISTS', f.rel]); continue; }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  // 校验落盘结果，不看「写入没报错」就当成功
  const back = fs.readFileSync(dest);
  if (sha256(back) !== f.sha256) { bad++; rows.push(['BAD-WRITE', f.rel]); continue; }
  ok++; rows.push(['OK', f.rel]);
}

console.log('来源快照：' + snapPath + '（生成于 ' + snap.created + '，机器 ' + snap.host + '）');
console.log('目标目录：' + outRoot);
for (const [st, rel] of rows) console.log('  ' + st.padEnd(12) + rel);
console.log('结果：OK ' + ok + ' / 跳过 ' + skipped + ' / 失败 ' + bad);
if (bad) { console.error('存在失败项，本次还原不算通过'); process.exit(5); }
console.log('还原通过。下一步：把 .env 放进目标仓库根，keys-kaihong 放 harmony\\signing\\keys-kaihong，然后跑一次出包验证。');
