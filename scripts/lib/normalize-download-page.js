'use strict';
/* 下载页收口：纠正历史残留文案，并把「产物已不存在」的卡片替换成说明卡。
 *
 * 暴露过的问题（公网 1.7.138 实测）：
 *   - 页面按钮文案停在很早的版本：「下载 Setup 1.7.121-arm64.exe」「下载 Setup 1.7.120.exe」，
 *     而 href 已被 auto-release 增量改写成 v1.7.138，于是文案与文件对不上；
 *   - ARM64 安装版 / ARM64 免安装两张卡的产物根本没打（v1.7.138 只出 x64），线上直接 404。
 * 根因是 syncDownloadPage 只增量改写（badge / 版本号 / URL / 体积 / 哈希），
 * 按钮文案和卡片集合仍来自更早的页面文本。
 *
 * 这里按 <h2> 认卡：真有产物就保留并重写文案；没有就把卡删掉，最后补一张 ARM64 说明卡。
 * 幂等：同一份 html 反复跑结果不变。
 */

const R_SETUP_X64 = /(?<!免)安装版[（(]x64[）)]/;
const R_SETUP_ARM = /(?<!免)安装版[（(]arm64[）)]/i;
const R_BIN_X64 = /免安装版[（(]x64[）)]/;
const R_BIN_ARM = /免安装版[（(]arm64[）)]/i;
const R_HAP = /HAP|鸿蒙/i;
const R_NOTE = /ARM64 版本说明/;

function armNote(ver) {
  return '<div class="card" style="background:#141c26;border:1px dashed #2c3a4d"><h2>ARM64 版本说明</h2>' +
    '<p>' + ver + ' 只发 x64 包，暂不提供 ARM64 专用安装包。骁龙 X 等 Windows on ARM 设备可用 x64 包在系统模拟层运行；' +
    '如需原生 ARM64 包，请反馈后单独出。</p></div>';
}

/* opt: { ver:'1.7.138', hasArm:false }
 * 返回 { html, changed } */
function normalizeDownloadPage(html, opt) {
  if (typeof html !== 'string') return { html, changed: 0 };
  const ver = (opt && opt.ver) || '';
  const hasArm = !!(opt && opt.hasArm);
  if (!ver) return { html, changed: 0 };

  const before = html;
  const parts = html.split('<div class="card"');
  const kept = [];

  for (const seg of parts) {
    if (seg.indexOf('<h2>') < 0) { kept.push(seg); continue; }
    const h2 = (seg.match(/<h2>([\s\S]*?)<\/h2>/) || [])[1] || '';
    let s = '<div class="card"' + seg;
    const isArm = R_SETUP_ARM.test(h2) || R_BIN_ARM.test(h2);

    if (isArm && !hasArm) continue;              // 产物没有 → 整卡丢弃（最后补说明卡）
    if (R_NOTE.test(h2)) continue;              // 旧说明卡先丢，统一重排

    const setLabel = (text) => {
      if (/<a class="btn"[^>]*>[\s\S]*?<\/a>/.test(s)) {
        s = s.replace(/(<a class="btn"[^>]*>)[^<]*(<\/a>)/, '$1' + text + '$2');
      }
    };

    if (R_BIN_X64.test(h2)) setLabel('下载免安装包 ' + ver + '（x64）');
    else if (R_BIN_ARM.test(h2)) setLabel('下载免安装包 ' + ver + '（ARM64）');
    else if (R_SETUP_X64.test(h2)) setLabel('下载 Setup ' + ver + '.exe');
    else if (R_SETUP_ARM.test(h2)) setLabel('下载 Setup ' + ver + '-arm64.exe');
    else if (R_HAP.test(h2)) setLabel('下载 HongHubMovie.hap');

    kept.push(s);
  }

  let out = kept.join('');
  if (!hasArm) {
    /* 说明卡插在 HAP 卡之后；找不到 HAP 卡就插在 </div></div> 前，确保客户能看到提示 */
    const hapIdx = out.search(/<div class="card"[^>]*>[\s\S]{0,400}?HAP/);
    if (hapIdx >= 0) {
      const endCard = out.indexOf('</div>', out.indexOf('sha256', hapIdx));
      const insertAt = endCard >= 0 ? out.indexOf('</div>', endCard + 6) + 6 : hapIdx;
      out = out.slice(0, insertAt) + '\n' + armNote(ver) + out.slice(insertAt);
    } else {
      const anchor = out.lastIndexOf('<h3>');
      out = anchor > 0 ? out.slice(0, anchor) + armNote(ver) + '\n' + out.slice(anchor)
                       : out + armNote(ver);
    }
  }

  return { html: out, changed: out === before ? 0 : 1 };
}

module.exports = { normalizeDownloadPage };