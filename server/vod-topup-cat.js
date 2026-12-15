/* 鸿汇影 · 单品类定向补采（1.7.143）
   为什么单独一个脚本：主采集器抓的是各站「最新更新」前 N 页，纪录片这种更新极慢的类目
   永远挤不进去（1.7.143 扩容那轮六个品类都到了 200 条，纪录片是 0）。
   这里直接按「站点分类表 → type_id」翻该分类的前几页，只补指定品类。

   用法：
     node server/vod-topup-cat.js --cat=纪录片 --pages=4 --per=120 [--dry]
     node server/vod-topup-cat.js --cat=短剧 --pages=3
*/
const fs = require('fs');
const path = require('path');
const collect = require('./vod-collect');
const vod = require('./vod-library');

function arg(name, def) {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--' + name) { const n = argv[i + 1]; return (n && n.charAt(0) !== '-') ? n : true; }
    if (argv[i].startsWith('--' + name + '=')) { const v = argv[i].slice(name.length + 3); return v === '' ? true : v; }
  }
  return def;
}

const CAT = String(arg('cat', '纪录片'));
const PAGES = Math.max(1, Number(arg('pages', 4)) || 4);
const PER = Math.max(1, Number(arg('per', 120)) || 120);
const DRY = !!arg('dry', false);

async function main() {
  const srcFile = path.join(__dirname, 'data', 'vod-sources.json');
  const j = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
  const sites = Array.isArray(j.sites) ? j.sites : [];
  const got = [];
  let probed = 0, dead = 0;

  for (const site of sites) {
    let ids = [];
    try { ids = await collect.classIds(site.api, CAT); } catch (e) { ids = []; }
    if (!ids.length) { console.log('· ' + site.name + '：无「' + CAT + '」分类'); continue; }
    console.log('· ' + site.name + '：分类 ' + ids.map((x) => x.name + '(' + x.id + ')').join('、'));
    for (const cid of ids) {
      const pure = String(cid.name).trim() === CAT;
      for (let p = 1; p <= PAGES; p++) {
        let page;
        try { page = await collect.fetchPage(site.api, p, cid.id); } catch (e) { break; }
        if (!page || !page.list || !page.list.length) break;
        for (const v of page.list) {
          const vc = collect.catOf(v);
          if (!pure && vc !== CAT) continue;               /* 混合分类（如「电影/纪录片」）只收片名对得上的 */
          const pe = collect.parseEpisodes(v);
          if (!pe.urls.length) continue;
          probed++;
          /* 只验第一路：这一步是挑片，不是全量体检，避免补采拖太久 */
          let ok = false;
          try { const pr = await collect.probeOne(pe.urls[0], 8000); ok = !!(pr && pr.ok); } catch (e) { ok = false; }
          if (!ok) { dead++; continue; }
          got.push({
            title: String(v.vod_name || '').trim(),
            category: CAT,
            subtitle: [v.vod_year, v.vod_area, v.vod_remarks].filter(Boolean).join(' · ').slice(0, 40),
            urls: pe.urls.slice(0, 3),
            eps: pe.eps && pe.eps.length > 1 ? pe.eps : undefined,
            cover: collect.picOf(v),
            rating: collect.scoreOf(v),
            note: '采集：' + site.name + '（' + v.vod_id + '）· 定向补采',
            enabled: true
          });
          if (got.length >= PER) break;
        }
        if (got.length >= PER || page.pagecount && p >= page.pagecount) break;
      }
      if (got.length >= PER) break;
    }
    if (got.length >= PER) break;
  }

  const covers = got.filter((x) => x.cover).length;
  console.log('探活：' + probed + ' 条 → 可用 ' + got.length + ' 条（死链 ' + dead + '）· 有封面 ' + covers);
  if (DRY || !got.length) { console.log(DRY ? '（--dry：不写库）' : '没有可入库的条目'); return; }
  const r = vod.addMany(got);
  console.log('入库：新增 ' + r.added + ' / 更新 ' + r.updated + ' / 拒绝 ' + r.rejected + ' → 库内 ' + r.count + ' 条');
}

main().catch((e) => { console.error('失败：' + (e && e.message)); process.exit(1); });