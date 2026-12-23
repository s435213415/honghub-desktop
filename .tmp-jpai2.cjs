/* 临时实测：合并后的条目到底是什么状态 */
const lib = require('./server/vod-library');
const web = require('./server/vod-webresolve');

(async () => {
  const all = lib.readAll();
  const names = ['八尾', '请和这样的我恋爱吧短剧', '十方武圣短剧'];
  for (const n of names) {
    const hit = all.filter((x) => String(x.title).indexOf(n) >= 0).slice(0, 2);
    for (const x of hit) {
      console.log('---', x.title, '|', x.category, '| enabled=' + x.enabled, '| webplay=' + x.webplay, '| noSrc=' + (x.noSrc || false), '| srcSite=' + x.srcSite);
      console.log('    urls[0]=', (x.urls || [])[0], '| eps=' + ((x.eps || []).length), '| note=' + String(x.note || '').slice(0, 70));
      if (x.urls && x.urls[0]) {
        const r = await web.resolve(x.urls[0], {});
        console.log('    解析 =>', r.ok, (r.urls || [])[0] || r.error);
      }
    }
  }
  console.log('总库：', all.length, '上架', all.filter((x) => x.enabled).length);
})();
