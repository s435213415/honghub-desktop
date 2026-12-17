'use strict';
/*
 * 交付包敏感信息扫描（发版验收门禁）
 * 检查客户/商店免安装包内是否混入：
 *  - server/data 运行痕迹：日志、诊断包、设备截图、热补丁缓存、备份、非白名单数据文件
 *  - 明文密钥/私钥（sk-/AIza/AKIA/ghp_/PRIVATE KEY 等）
 *  - 旧开发机内网地址 192.168.1.5 / 192.168.1.9、开发者本机路径 C:\Users\admin
 *  - 客户端界面里的 /admin 调试入口
 *  - 证书/密钥/备份类禁止文件
 *
 * 用法：node scripts/check-delivery-secrets.js [zip路径]
 *       不传路径时自动取 dist/client/鸿汇影免安装 <当前版本>.zip
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DATA_KEEP } = require('./lib/client-strip');

const ROOT = path.resolve(__dirname, '..');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const SEVEN = path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
const argZip = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : '';
const zip = argZip || path.join(ROOT, 'dist', 'client', '鸿汇影免安装 ' + VER + '.zip');

if (!fs.existsSync(zip)) {
  console.error('[FAIL] 找不到交付包：' + zip);
  process.exit(1);
}
if (!fs.existsSync(SEVEN)) {
  console.error('[FAIL] 找不到 7za：' + SEVEN);
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-secret-scan-'));
const r = spawnSync(SEVEN, ['x', '-y', '-o' + tmp, zip, '*/resources/app/*', '-r'], { stdio: 'ignore', timeout: 120000 });
if (r.status !== 0) {
  console.error('[FAIL] 解压交付包失败：' + zip);
  process.exit(1);
}

const TEXT_EXT = /^\.(js|mjs|cjs|html|htm|json|json5|yml|yaml|txt|md|ps1|nsh|cmd|bat|sh|xml|ini|conf)$/i;
const FORBIDDEN_EXT = /\.(p12|jks|keystore|pem|key|pfx)$/i;
const TEXT_RULES = [
  { name: '明文私钥', re: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g },
  { name: '疑似 API Key (sk-)', re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}/g },
  { name: '疑似 Google Key', re: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { name: '疑似 AWS Key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: '疑似 GitHub Token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { name: '疑似 Slack Token', re: /\bxox[baprs]-[A-Za-z0-9-]{15,}/g },
  { name: '旧开发机内网地址', re: /192\.168\.1\.(?:5|9)\b/g },
  { name: '开发者本机路径', re: /(?:C:\\Users\\admin|C:\/Users\/admin)/g }
];

const findings = [];
function add(kind, file, detail) {
  findings.push({ kind, file, detail: String(detail).slice(0, 160) });
}
function walk(dir) {
  for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) { walk(p); continue; }
    if (!it.isFile()) continue;
    const rel = path.relative(tmp, p).replace(/\\/g, '/');
    const m = rel.match(/\/resources\/app\/(.*)$/);
    const appRel = m ? m[1] : rel;
    const segs = appRel.split('/');

    // 1) server/data 运行痕迹（只允许 DATA_KEEP 白名单根文件，任何子目录都算泄漏）
    if (appRel.startsWith('server/data/')) {
      const rest = appRel.slice('server/data/'.length);
      if (rest.includes('/')) add('server/data 运行目录', appRel, '不应随客户包发布');
      else if (!DATA_KEEP.has(rest)) add('server/data 非白名单文件', appRel, '不在允许清单');
    }

    // 2) 禁止的证书/密钥/备份文件
    if (FORBIDDEN_EXT.test(it.name) || /^\.env(?:\.|$)/i.test(it.name) || /\.bak(?:[.-]|$)/i.test(it.name)) {
      add('禁止文件', appRel, '证书/密钥/.env/备份文件');
    }
    if (/^(?:access-token|diag-key)\.txt$/i.test(it.name)) add('凭证文件', appRel, '运行凭证');

    // 3) 文本内容规则
    const ext = path.extname(it.name);
    if (TEXT_EXT.test(ext) && fs.statSync(p).size <= 2 * 1024 * 1024) {
      const text = fs.readFileSync(p, 'utf8');
      for (const rule of TEXT_RULES) {
        rule.re.lastIndex = 0;
        let mm;
        while ((mm = rule.re.exec(text))) {
          add(rule.name, appRel, mm[0]);
          if (findings.length > 200) break;
        }
      }
      // 客户端界面里的调试入口
      if (appRel.startsWith('app/') && /(?:^|['"(])\/admin(?:\b|\/)/.test(text)) {
        add('客户端 /admin 调试入口', appRel, '前端脚本不应直连运维入口');
      }
    }
  }
}
walk(tmp);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}

const report = { zip, scannedAt: new Date().toISOString(), ok: findings.length === 0, count: findings.length, findings: findings.slice(0, 80) };
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'dist', 'secrets-scan.json'), JSON.stringify(report, null, 2));

if (!findings.length) {
  console.log('[PASS] 交付包敏感信息扫描通过：' + path.basename(zip));
  process.exit(0);
}
console.error('[FAIL] 交付包敏感信息扫描发现 ' + findings.length + ' 项问题：');
for (const f of findings.slice(0, 30)) console.error('  - [' + f.kind + '] ' + f.file + ' · ' + f.detail);
if (findings.length > 30) console.error('  ...其余 ' + (findings.length - 30) + ' 项见 dist/secrets-scan.json');
process.exit(1);