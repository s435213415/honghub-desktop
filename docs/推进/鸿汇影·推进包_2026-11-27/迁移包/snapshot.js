// 鸿汇影 · 开发环境迁移包（方向十）MVP
// snapshot.js —— 把当前开发环境的关键配置打成一份加密快照
// 用法：node snapshot.js --repo <仓库根> --out <文件> --pass <口令> [--extra <路径>,...]
// 原则：只读源文件，输出永远另存；快照里的每个值都是密文，明文只在内存里存在一次。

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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walk(dir, base, list) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, base, list);
    else list.push({ full, rel: path.relative(base, full).split(path.sep).join('/'), size: st.size });
  }
}

function deriveKey(pass, salt) {
  return crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 });
}

const args = parseArgs(process.argv);
if (!args.repo || !args.out || !args.pass) {
  console.error('缺少参数。示例：node snapshot.js --repo "C:\\...\\HongHub-Desktop" --out snapshot.json --pass "口令"');
  process.exit(2);
}
const repo = path.resolve(args.repo);
if (!fs.existsSync(repo)) {
  console.error('仓库不存在：' + repo);
  process.exit(2);
}

// 1) 收集文件：只收「配置与密钥」，不收源码与 node_modules
const targets = [];
const push = (rel, mode) => {
  const full = path.join(repo, rel.split('/').join(path.sep));
  if (fs.existsSync(full) && fs.statSync(full).isFile()) targets.push({ full, rel, mode });
};
push('.env', 'secret');
push('site/remote-manifest.json', 'config');
push('server/public-endpoint.json', 'config');
const keysDir = path.join(repo, 'harmony', 'signing', 'keys-kaihong');
if (fs.existsSync(keysDir)) {
  const list = [];
  walk(keysDir, repo, list);
  for (const f of list) targets.push({ full: f.full, rel: f.rel, mode: 'key' });
}
if (args.extra) {
  for (const p of String(args.extra).split(',').map(s => s.trim()).filter(Boolean)) {
    const abs = path.resolve(p);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      targets.push({ full: abs, rel: 'extra/' + path.basename(abs), mode: 'extra' });
    }
  }
}

if (!targets.length) {
  console.error('没有可打包的文件，检查 --repo 是否正确');
  process.exit(3);
}

// 2) 明文结构（只在内存里）
const payload = {
  repo,
  host: require('os').hostname(),
  platform: process.platform + ' ' + require('os').release(),
  node: process.version,
  created: new Date().toISOString(),
  files: targets.map(t => {
    const buf = fs.readFileSync(t.full);
    return { rel: t.rel, mode: t.mode, sha256: sha256(buf), size: buf.length, content: buf.toString('base64') };
  }),
};

// 3) 加密（AES-256-GCM + scrypt 派生）
const salt = crypto.randomBytes(16);
const iv = crypto.randomBytes(12);
const key = deriveKey(args.pass, salt);
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()]);
const tag = cipher.getAuthTag();

const out = {
  v: 1,
  kind: 'honghub-migration-snapshot',
  created: payload.created,
  host: payload.host,
  kdf: { algo: 'scrypt', N: 16384, r: 8, p: 1, salt: salt.toString('base64') },
  cipher: { algo: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64') },
  manifest: payload.files.map(f => ({ rel: f.rel, mode: f.mode, size: f.size, sha256: f.sha256 })),
  data: body.toString('base64'),
};

const outPath = path.resolve(args.out);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');

console.log('快照已生成：' + outPath);
console.log('文件数：' + out.manifest.length);
for (const m of out.manifest) console.log('  [' + m.mode + '] ' + m.rel + '  ' + m.size + ' B  ' + m.sha256.slice(0, 16));
console.log('快照 sha256：' + sha256(fs.readFileSync(outPath)));
