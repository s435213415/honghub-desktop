// 给 index.html 的 23 个同步脚本加 defer，并把「非首屏」三个模块改成加载完成后按需注入
// 用法：node scripts/patch-index-defer.js [--revert]
'use strict';
const fs = require('fs');
const path = require('path');

const FILE = path.resolve(__dirname, '..', 'app', 'index.html');
// kh-admin.js 不能延迟：kh-core.js 的卡片渲染要调 movieAllDead()（定义在 kh-admin.js 里），
// 延迟会让首屏渲染抛 ReferenceError。所以只把纯扩展类模块延后。
const LAZY = ['kh-extras.js', 'kh-win-guide.js'];
const revert = process.argv.includes('--revert');

let html = fs.readFileSync(FILE, 'utf8');
const before = html;

if (!revert) {
  // 1) 所有 <script src="x.js"></script> → 加 defer（保留原有顺序）
  html = html.replace(/<script\s+src="(kh-[a-z0-9\-]+\.js)"><\/script>/g, (m, f) => `<script defer src="${f}"></script>`);

  // 2) 非首屏模块抽出，改成 load 之后顺序注入
  for (const f of LAZY) {
    html = html.replace(new RegExp(`\\s*<script defer src="${f.replace('.', '\\.')}"></script>`), '');
  }
  const loader = `
<!-- 1.7.165 首屏优化：非首屏模块（扩展/Windows 指引）在 load 之后按序注入，缩短首屏阻塞 -->
<script>
(function(){
  var q = ${JSON.stringify(LAZY)};
  var i = 0;
  function next(){
    if (i >= q.length) { try{ window.dispatchEvent(new Event('kh:lazy-ready')); }catch(e){} return; }
    var s = document.createElement('script');
    s.src = q[i++];
    s.async = false;
    s.onload = next;
    s.onerror = next;
    document.body.appendChild(s);
  }
  function boot(){
    if ('requestIdleCallback' in window) requestIdleCallback(next, {timeout: 1200});
    else setTimeout(next, 60);
  }
  if (document.readyState === 'complete') boot();
  else window.addEventListener('load', boot, {once:true});
})();
</script>`;
  html = html.replace(/\s*<\/body>/, loader + '\n</body>');
} else {
  html = html.replace(/<script defer src="(kh-[a-z0-9\-]+\.js)"><\/script>/g, '<script src="$1"></script>');
  html = html.replace(/\n<!-- 1\.7\.165 首屏优化[\s\S]*?<\/script>(?=\n<\/body>)/, '');
  for (const f of LAZY) {
    if (!html.includes(`src="${f}"`)) {
      html = html.replace(/<\/body>/, `<script src="${f}"></script>\n</body>`);
    }
  }
}

if (html === before) { console.log('没有变化（可能已打过补丁）'); process.exit(0); }
fs.writeFileSync(FILE, html);
const n = (html.match(/<script defer /g) || []).length;
console.log((revert ? '已回退' : '已打补丁') + `：defer 脚本 ${n} 个，延迟注入 ${revert ? 0 : LAZY.length} 个`);