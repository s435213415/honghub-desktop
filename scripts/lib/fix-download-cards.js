'use strict';
/* 客户下载中心首页：按卡片标题回填「体积 / sha256 / 下载文件名」。
 *
 * 历史坑（1.7.120 暴露）：auto-release 旧写法按出现顺序把 [exe, bin, hap] 三个值
 * 依次填进页面里所有「体积 / sha256」，但页面有 5 张下载卡
 * （安装版 x64、安装版 ARM64、免安装 x64、免安装 ARM64、HAP），
 * 于是从第 2 张卡起整体错位：
 *   - 安装版 ARM64 卡显示 x64 免安装包的体积（146,532,908）与哈希；
 *   - 免安装 x64 卡显示 HAP 的体积（2,409,187）与哈希；
 *   - 免安装 ARM64 卡与 HAP 卡显示「0 B」、哈希为空；
 *   - 免安装 ARM64 的链接还停在上一版文件名，线上直接 404。
 * 这里改为按 <h2> 文案认卡，每类卡片各自取真值，卡片增减、顺序调整都不会再串位。
 */

function nf(n) { return Number(n).toLocaleString('en-US'); }

/* 注意：「免安装版（x64）」里含「安装版（x64）」子串，匹配安装版必须加负向断言，
   否则免安装的两张卡会被写进安装包的体积与哈希（本文件初版就踩了这个坑）。 */
const RULES = [
  { re: /免安装版[（(]x64[）)]/, key: 'binX64' },
  { re: /免安装版[（(]arm64[）)]/i, key: 'binArm' },
  { re: /(?<!免)安装版[（(]x64[）)]/, key: 'setupX64' },
  { re: /(?<!免)安装版[（(]arm64[）)]/i, key: 'setupArm' },
  { re: /HAP|鸿蒙/i, key: 'hap' }
];

/* data: { setupX64:{file,size,sha,label?}, setupArm:{...}, binX64:{...}, binArm:{...}, hap:{...} }
 * 缺项的卡片原样保留（拿不到当次真值就不动，避免写出「0 B」这种假数据）。 */
function fixDownloadCards(html, data) {
  if (typeof html !== 'string' || !data) return { html, changed: 0 };
  const parts = html.split('<div class="card">');
  let changed = 0;
  const out = parts.map((seg) => {
    if (seg.indexOf('<h2>') < 0) return seg;
    const h2 = (seg.match(/<h2>([\s\S]*?)<\/h2>/) || [])[1] || '';
    const rule = RULES.find((r) => r.re.test(h2));
    const d = rule && data[rule.key];
    if (!d || !d.size || !d.file || !d.sha) return seg;
    let s = seg;
    /* 体积：保留「 · 后缀是 .bin，下载后改成 .zip 再解压」这类尾注 */
    s = s.replace(/<p>体积 [\d,]*\s*B/, '<p>体积 ' + nf(d.size) + ' B');
    /* sha256：整段替换，空值也一并补上 */
    s = s.replace(/sha256 [a-f0-9]*/, 'sha256 ' + d.sha);
    /* 下载链接：只换文件名，域名 / sharecode 原样保留 */
    s = s.replace(/(href="[^"]*\/honghub\/v[\d.]+\/)[^"?]+/, '$1' + d.file);
    /* 按钮文案里带文件名的卡（Setup xxx.exe）跟着换；不带的不动 */
    if (d.label) s = s.replace(/(<a class="btn"[^>]*>)[^<]*(<\/a>)/, '$1' + d.label + '$2');
    if (s !== seg) changed++;
    return s;
  });
  return { html: out.join('<div class="card">'), changed };
}

/* 从产物信息直接拼 data：p = {ver, setupX64:{file,size,sha}, ...} 原样传入即可 */
module.exports = { fixDownloadCards, nf };
