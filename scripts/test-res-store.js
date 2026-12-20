/* 片库原生分片存储单测（不依赖 electron / 设备）：
   用 Node 的 fs 造一个假桥（接口与 KHHap.r`es*` / khResBridge 一致），
   在 vm 里跑 app/kh-resstore.js，验证：
     1) 大 JSON 切片往返完全一致（含中文、emoji 代理对、跨片边界）
     2) 片数变少时旧尾巴被删掉（不会读回上一次的残余）
     3) meta 缺失/半截损坏时 boot() 返回 null（回退 localStorage，不拿半截库）
   跑法：node scripts/test-res-store.js */
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khres-'));
const dir = path.join(root, 'reslib');
fs.mkdirSync(dir, { recursive: true });
const p = (n) => path.join(dir, n);

const bridge = {
  resSaveChunk(i, text) { fs.writeFileSync(p('s' + i + '.json'), String(text), 'utf8'); return 'ok'; },
  resCommit(metaJson) {
    const meta = JSON.parse(metaJson);
    fs.writeFileSync(p('meta.json'), metaJson, 'utf8');
    for (let k = meta.n; k < meta.n + 32; k++) {
      if (!fs.existsSync(p('s' + k + '.json'))) break;
      fs.unlinkSync(p('s' + k + '.json'));
    }
    return 'ok';
  },
  resMeta() { return fs.existsSync(p('meta.json')) ? fs.readFileSync(p('meta.json'), 'utf8') : ''; },
  resChunk(i) { return fs.existsSync(p('s' + i + '.json')) ? fs.readFileSync(p('s' + i + '.json'), 'utf8') : ''; },
  resClear() { return 'ok'; }
};

const sandbox = { window: { khResBridge: bridge }, khLog: () => {}, JSON, Date, Number, Array, String };
sandbox.window.window = sandbox.window;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'kh-resstore.js'), 'utf8'), sandbox);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? (' — ' + extra) : '')); }
}

/* 1) 造一份足够大的列表：20000 条，标题带中文与 emoji（验证代理对不被劈开） */
const list = [];
for (let i = 0; i < 20000; i++) {
  list.push({ id: 'x' + i, name: '第' + i + '部影片🎬《测试》', cat: '电影', url: 'http://e.com/' + i + '.m3u8' });
}
const raw = JSON.stringify(list);
console.log('样本：' + list.length + ' 条 · ' + (raw.length / 1048576).toFixed(2) + ' MB');

const na = sandbox.window.khResNative;
ok('桥可用性探测', na.available() === true);
ok('保存返回已接管', na.save(raw, list) === true);

const files = fs.readdirSync(dir).filter((n) => /^s\d+\.json$/.test(n));
ok('确实分片落盘（>1 片）', files.length > 1, '片数 ' + files.length);
const meta = JSON.parse(fs.readFileSync(p('meta.json'), 'utf8'));
ok('meta 记录条数与片数', meta.count === list.length && meta.n === files.length, JSON.stringify(meta).slice(0, 120));

/* 2) 新进程视角：重建 sandbox 再 boot，检查内容完全一致 */
const sandbox2 = { window: { khResBridge: bridge }, khLog: () => {}, JSON, Date, Number, Array, String };
sandbox2.window.window = sandbox2.window;
sandbox2.globalThis = sandbox2;
vm.createContext(sandbox2);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'kh-resstore.js'), 'utf8'), sandbox2);
const back = sandbox2.window.khResNative.boot();
ok('重启后读回同一份数据', Array.isArray(back) && back.length === list.length, '读回 ' + (back ? back.length : 'null'));
ok('中文与 emoji 完整无截断', back && back[12345] && back[12345].name === list[12345].name,
  back && back[12345] ? back[12345].name : '无');
ok('首尾条目一致', back && back[0].id === 'x0' && back[back.length - 1].id === 'x19999');

/* 3) 片数变少：写到只剩 3 片，旧尾巴必须删掉 */
const small = list.slice(0, 2600);
na.save(JSON.stringify(small), small);
const files2 = fs.readdirSync(dir).filter((n) => /^s\d+\.json$/.test(n)).length;
ok('旧分片被清理（不会读回残余）', files2 === Math.ceil(JSON.stringify(small).length / (900 * 1024)), '实际 ' + files2 + ' 片');
const sandbox3 = { window: { khResBridge: bridge }, khLog: () => {}, JSON, Date, Number, Array, String };
sandbox3.window.window = sandbox3.window; sandbox3.globalThis = sandbox3;
vm.createContext(sandbox3);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'kh-resstore.js'), 'utf8'), sandbox3);
const back3 = sandbox3.window.khResNative.boot();
ok('缩量后读回条数正确', back3 && back3.length === 2600, '读回 ' + (back3 ? back3.length : 'null'));

/* 4) 损坏：删掉中间一片，boot 必须返回 null（回退 localStorage，而不是半截库） */
/* 缩量后只剩 1 片，删掉 s0 模拟「半截库」 */
fs.unlinkSync(p('s0.json'));
const sandbox4 = { window: { khResBridge: bridge }, khLog: () => {}, JSON, Date, Number, Array, String };
sandbox4.window.window = sandbox4.window; sandbox4.globalThis = sandbox4;
vm.createContext(sandbox4);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'kh-resstore.js'), 'utf8'), sandbox4);
ok('缺片判定为损坏 → 返回 null', sandbox4.window.khResNative.boot() === null);

/* 5) 无桥环境（纯网页）：available=false，不误判 */
const sandbox5 = { window: {}, khLog: () => {}, JSON, Date, Number, Array, String };
sandbox5.window.window = sandbox5.window; sandbox5.globalThis = sandbox5;
vm.createContext(sandbox5);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'kh-resstore.js'), 'utf8'), sandbox5);
ok('无桥环境不启用原生', sandbox5.window.khResNative.available() === false && sandbox5.window.khResNative.save('[]', []) === false);

console.log('\n结果：' + pass + ' 过 / ' + fail + ' 败');
try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) {}
process.exit(fail ? 1 : 0);