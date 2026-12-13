// 鸿工具 · 家庭资料柜（方向八）MVP —— vault.js
// 本地加密归档 + 到期提醒 + SHA256 校验 + 回收站可还原。全程不上云，源文件只读、输出另存。
// 用法（node vault.js <命令> ...）：
//   init    --dir <柜目录> --pass <口令>
//   add     --dir <柜> --pass <口令> --file <文件> [--name 名称] [--tags 保单,车] [--expires 2027-03-31] [--note 备注] [--keep-src]
//   edit    --dir <柜> --id <id> [--name 新名] [--tags a,b] [--expires 2027-12-31] [--note 备注]
//   list    --dir <柜> [--tag 标签]
//   find    --dir <柜> <关键词>
//   get     --dir <柜> --pass <口令> --id <id> --out <输出路径>
//   verify  --dir <柜> --pass <口令>
//   remove  --dir <柜> --id <id>            （进回收站，可还原）
//   trash   --dir <柜>                      （查看回收站条目与 id）
//   restore --dir <柜> --id <id>
//   purge   --dir <柜> --id <id> | --days <N>   （彻底删除并释放磁盘，不可恢复）
//   due     --dir <柜> [--days 30]          （到期提醒）
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--')) { const key = k.slice(2); a[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'; }
    else a._.push(k);
  }
  return a;
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const VERIFIER = Buffer.from('honghub-vault-v1');
const die = (msg, code = 2) => { console.error(msg); process.exit(code); };

function paths(dir) {
  return { root: dir, meta: path.join(dir, 'vault.json'), idx: path.join(dir, 'index.json'), blobs: path.join(dir, 'blobs'), trash: path.join(dir, 'trash') };
}
function deriveKey(pass, salt) { return crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 }); }

function readMeta(dir) {
  const p = paths(dir);
  if (!fs.existsSync(p.meta)) die('不是资料柜（缺 vault.json）：' + dir + '，先 init');
  return JSON.parse(fs.readFileSync(p.meta, 'utf8'));
}
function unlock(dir, pass) {
  const meta = readMeta(dir);
  const key = deriveKey(pass, Buffer.from(meta.kdf.salt, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(meta.verifier.iv, 'base64'));
  d.setAuthTag(Buffer.from(meta.verifier.tag, 'base64'));
  try { d.update(Buffer.from(meta.verifier.data, 'base64')); d.final(); }
  catch (e) { die('口令错误或柜已损坏（校验失败）', 4); }
  return { meta, key, p: paths(dir) };
}
function readIndex(dir) {
  const p = paths(dir);
  if (!fs.existsSync(p.idx)) return { items: [] };
  try { return JSON.parse(fs.readFileSync(p.idx, 'utf8')); } catch (e) { die('index.json 损坏：' + e.message + '\n请从备份恢复，不要继续写入', 5); }
}
function writeIndex(dir, idx) { fs.writeFileSync(paths(dir).idx, JSON.stringify(idx, null, 2), 'utf8'); }

const cmd = parseArgs(process.argv);
const c = cmd._[0];
if (!c) die('缺少命令。见文件头部用法。');
if (c !== 'init' && !cmd.dir) die('缺少 --dir');

if (c === 'init') {
  if (!cmd.dir || !cmd.pass) die('init 需要 --dir 与 --pass');
  if (cmd.pass.length < 6) die('口令至少 6 位');
  if (cmd.pass.length < 8) console.log('[提示] 口令只有 ' + cmd.pass.length + ' 位，建议 8 位以上并混合字母数字。');
  else if (/^\d+$/.test(cmd.pass)) console.log('[提示] 口令是纯数字，建议加入字母或符号。');
  /* 口令一旦忘记无法找回：柜内没有可逆的校验材料，这是设计取舍。 */
  const p = paths(cmd.dir);
  if (fs.existsSync(p.meta)) die('该目录已经是资料柜：' + cmd.dir);
  fs.mkdirSync(p.blobs, { recursive: true }); fs.mkdirSync(p.trash, { recursive: true });
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = deriveKey(cmd.pass, salt);
  const ci = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([ci.update(VERIFIER), ci.final()]);
  const meta = { kind: 'honghub-vault', v: 1, created: new Date().toISOString(), kdf: { algo: 'scrypt', N: 16384, r: 8, p: 1, salt: salt.toString('base64') },
    verifier: { iv: iv.toString('base64'), tag: ci.getAuthTag().toString('base64'), data: data.toString('base64') } };
  fs.writeFileSync(p.meta, JSON.stringify(meta, null, 2));
  writeIndex(cmd.dir, { items: [] });
  console.log('资料柜已建立：' + cmd.dir + '\n  blobs/ 存密文，trash/ 存删除件，index.json 存条目（含文件名，注意本机保管）');
}

else if (c === 'add') {
  if (!cmd.pass || !cmd.file) die('add 需要 --pass 与 --file');
  const src = path.resolve(cmd.file);
  if (!fs.existsSync(src)) die('文件不存在：' + src);
  const { key, p } = unlock(cmd.dir, cmd.pass);
  const buf = fs.readFileSync(src);
  const idx = readIndex(cmd.dir);
  const id = sha256(buf).slice(0, 16);
  const existing = idx.items.find(x => x.id === id && !x.deleted);
  if (existing) die('相同内容已在柜中：' + existing.id + '  ' + existing.name);
  const iv = crypto.randomBytes(12);
  const ci = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([ci.update(buf), ci.final()]);
  const blob = path.join(p.blobs, id + '.bin');
  fs.writeFileSync(blob, JSON.stringify({ iv: iv.toString('base64'), tag: ci.getAuthTag().toString('base64'), data: enc.toString('base64') }));
  const item = { id, name: cmd.name || path.basename(src), tags: String(cmd.tags || '').split(',').map(s => s.trim()).filter(Boolean),
    note: cmd.note || '', size: buf.length, sha256: sha256(buf), added: new Date().toISOString(), expires: cmd.expires || '' };
  /* index.json 是明文，src 会把源文件的完整路径（常含真实姓名/项目名）留在柜里。
     默认不记，确需追溯时加 --keep-src。 */
  if (cmd['keep-src'] === 'true') item.src = src;
  idx.items.push(item); writeIndex(cmd.dir, idx);
  // 落盘校验：解回来必须等于源文件
  const back = crypto.createDecipheriv('aes-256-gcm', key, iv); back.setAuthTag(ci.getAuthTag());
  const plain = Buffer.concat([back.update(enc), back.final()]);
  console.log('已入柜：' + item.name + '  ' + buf.length + ' B  id=' + id + (item.expires ? '  到期 ' + item.expires : '') + '\n  回读校验：' + (sha256(plain) === item.sha256 ? '通过' : '失败'));
}

else if (c === 'edit') {
  /* 入柜后发现名字起错、标签漏了、到期日填错，此前只能删掉重加（还丢历史）。
     这里只改 index 元数据，不动密文，所以不需要 --pass。 */
  if (!cmd.id) die('edit 需要 --id');
  const idx = readIndex(cmd.dir);
  const item = idx.items.find(x => x.id === cmd.id && !x.deleted);
  if (!item) die('没有这个 id（回收站里的先 restore 再改）', 3);
  const changes = [];
  if (cmd.name !== undefined && cmd.name !== 'true') { changes.push('名称：' + item.name + ' → ' + cmd.name); item.name = cmd.name; }
  if (cmd.tags !== undefined) {
    const t = String(cmd.tags === 'true' ? '' : cmd.tags).split(',').map(s => s.trim()).filter(Boolean);
    changes.push('标签：[' + (item.tags || []).join(',') + '] → [' + t.join(',') + ']'); item.tags = t;
  }
  if (cmd.expires !== undefined) {
    const e = cmd.expires === 'true' || cmd.expires === 'none' ? '' : cmd.expires;
    if (e && !/^\d{4}-\d{2}-\d{2}$/.test(e)) die('到期日格式应为 YYYY-MM-DD（清空用 --expires none）');
    changes.push('到期：' + (item.expires || '（无）') + ' → ' + (e || '（无）')); item.expires = e;
  }
  if (cmd.note !== undefined) { const n = cmd.note === 'true' ? '' : cmd.note; changes.push('备注已更新'); item.note = n; }
  if (!changes.length) die('没有要改的字段（--name / --tags / --expires / --note 至少一项）');
  writeIndex(cmd.dir, idx);
  console.log('已更新 ' + item.name + '  id=' + item.id + '\n  ' + changes.join('\n  '));
}

else if (c === 'list') {
  const idx = readIndex(cmd.dir);
  const tag = cmd.tag;
  const rows = idx.items.filter(x => !x.deleted && (!tag || (x.tags || []).includes(tag)));
  if (!rows.length) { console.log('（空）'); process.exit(0); }
  for (const x of rows) console.log(x.id + '  ' + String(x.size).padStart(9) + ' B  ' + x.added.slice(0, 10) + '  ' + x.name + ((x.tags || []).length ? '  [' + x.tags.join(',') + ']' : '') + (x.expires ? '  ⏰' + x.expires : ''));
  console.log('共 ' + rows.length + ' 条');
}

else if (c === 'find') {
  const kw = (cmd._[1] || '').toLowerCase();
  if (!kw) die('find 需要关键词');
  const idx = readIndex(cmd.dir);
  const rows = idx.items.filter(x => !x.deleted && (x.name.toLowerCase().includes(kw) || (x.tags || []).some(t => t.toLowerCase().includes(kw)) || (x.note || '').toLowerCase().includes(kw)));
  for (const x of rows) console.log(x.id + '  ' + x.name + ((x.tags || []).length ? '  [' + x.tags.join(',') + ']' : ''));
  console.log('命中 ' + rows.length + ' 条');
}

else if (c === 'get') {
  if (!cmd.pass || !cmd.id || !cmd.out) die('get 需要 --pass --id --out');
  const { key, p } = unlock(cmd.dir, cmd.pass);
  const idx = readIndex(cmd.dir);
  const item = idx.items.find(x => x.id === cmd.id && !x.deleted);
  if (!item) die('没有这个 id', 3);
  const blobPath = path.join(p.blobs, item.id + '.bin');
  if (!fs.existsSync(blobPath)) die('密文缺失：' + blobPath, 5);
  const blob = JSON.parse(fs.readFileSync(blobPath, 'utf8'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
  d.setAuthTag(Buffer.from(blob.tag, 'base64'));
  let plain;
  try { plain = Buffer.concat([d.update(Buffer.from(blob.data, 'base64')), d.final()]); }
  catch (e) { die('解密失败：密文被改动或口令不对', 4); }
  if (sha256(plain) !== item.sha256) die('取出后哈希与入柜记录不一致，拒绝写出', 5);
  const out = path.resolve(cmd.out);
  if (fs.existsSync(out) && cmd.force !== 'true') die('输出已存在（加 --force 覆盖）：' + out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  /* 覆盖前先留一份，避免把用户改过的手写件直接抹掉。 */
  if (fs.existsSync(out)) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const bak = out + '.bak-' + stamp;
    fs.renameSync(out, bak);
    console.log('已存在同名文件，先备份为：' + bak);
  }
  fs.writeFileSync(out, plain);
  console.log('已取出：' + out + '  ' + plain.length + ' B  sha256 与入柜记录一致');
}

else if (c === 'verify') {
  if (!cmd.pass) die('verify 需要 --pass');
  const { key, p } = unlock(cmd.dir, cmd.pass);
  const idx = readIndex(cmd.dir);
  let ok = 0, bad = 0;
  for (const item of idx.items.filter(x => !x.deleted)) {
    const blobPath = path.join(p.blobs, item.id + '.bin');
    let status = 'OK';
    try {
      const blob = JSON.parse(fs.readFileSync(blobPath, 'utf8'));
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
      d.setAuthTag(Buffer.from(blob.tag, 'base64'));
      const plain = Buffer.concat([d.update(Buffer.from(blob.data, 'base64')), d.final()]);
      if (sha256(plain) !== item.sha256) status = 'BAD-HASH';
    } catch (e) { status = 'BAD: ' + (fs.existsSync(blobPath) ? '解密失败' : '密文缺失'); bad++; console.log('  ' + status + '  ' + item.name); continue; }
    if (status === 'OK') ok++; else { bad++; console.log('  ' + status + '  ' + item.name); }
  }
  console.log('校验结果：OK ' + ok + ' / 失败 ' + bad);
  if (bad) process.exit(5);
}

else if (c === 'remove' || c === 'restore') {
  if (!cmd.id) die('需要 --id');
  const idx = readIndex(cmd.dir);
  const item = idx.items.find(x => x.id === cmd.id);
  if (!item) die('没有这个 id', 3);
  if (c === 'remove') { if (item.deleted) die('已在回收站'); item.deleted = new Date().toISOString(); }
  else { delete item.deleted; }
  writeIndex(cmd.dir, idx);
  console.log((c === 'remove' ? '已移入回收站（trash 查看，restore 还原，purge 彻底删除）：' : '已还原：') + item.name);
}

else if (c === 'trash') {
  /* 1.7.117：remove 之后 list 不再显示条目，用户根本拿不到 id 去 restore。
     补一条查看回收站的命令，让「可还原」这句承诺真的走得通。 */
  const idx = readIndex(cmd.dir);
  const rows = idx.items.filter(x => x.deleted);
  if (!rows.length) { console.log('回收站是空的'); process.exit(0); }
  for (const x of rows) console.log(x.id + '  ' + String(x.size).padStart(9) + ' B  ' + x.name + '  删除于 ' + String(x.deleted).slice(0, 10));
  console.log('共 ' + rows.length + ' 条（restore --id 还原 / purge --id 彻底删除）');
}

else if (c === 'purge') {
  /* 回收站此前只标记不删，blobs 永久占盘。这里按 id 或按天数真正释放，且明确告知不可恢复。 */
  const idx = readIndex(cmd.dir);
  const now = Date.now();
  let targets;
  if (cmd.id) {
    targets = idx.items.filter(x => x.id === cmd.id && x.deleted);
    if (!targets.length) die('回收站里没有这个 id（先用 trash 查看）', 3);
  } else if (cmd.days) {
    const d = Number(cmd.days);
    if (!isFinite(d) || d < 0) die('--days 需要非负数字');
    targets = idx.items.filter(x => x.deleted && (now - new Date(x.deleted).getTime()) / 86400000 >= d);
  } else die('purge 需要 --id <id> 或 --days <N>（彻底删除，不可恢复）');
  if (!targets.length) { console.log('没有符合条件的条目'); process.exit(0); }
  let freed = 0;
  for (const x of targets) {
    const bp = path.join(paths(cmd.dir).blobs, x.id + '.bin');
    try { freed += fs.statSync(bp).size; fs.unlinkSync(bp); } catch (e) { /* 密文已不在，按已释放处理 */ }
  }
  const ids = new Set(targets.map(t => t.id));
  idx.items = idx.items.filter(x => !ids.has(x.id));
  writeIndex(cmd.dir, idx);
  console.log('已彻底删除 ' + targets.length + ' 条，释放密文占用 ' + freed + ' B（不可恢复）');
}

else if (c === 'due') {
  const days = Number(cmd.days) || 30;
  const idx = readIndex(cmd.dir);
  const now = Date.now();
  const rows = idx.items.filter(x => !x.deleted && x.expires).map(x => ({ x, left: Math.ceil((new Date(x.expires).getTime() - now) / 86400000) })).filter(r => r.left <= days).sort((a, b) => a.left - b.left);
  if (!rows.length) { console.log('未来 ' + days + ' 天没有到期项'); process.exit(0); }
  for (const r of rows) console.log((r.left < 0 ? '已过期 ' + (-r.left) + ' 天' : '剩 ' + r.left + ' 天') + '  ' + r.x.expires + '  ' + r.x.name + ((r.x.tags || []).length ? '  [' + r.x.tags.join(',') + ']' : ''));
  console.log('共 ' + rows.length + ' 条到期提醒');
}

else die('未知命令：' + c);
