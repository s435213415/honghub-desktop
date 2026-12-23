/* 临时诊断：库里同名多条的真实成因（分类/年份/片名后缀） */
const lib = require('./server/vod-library');
const all = lib.readAll();
const g = new Map();
for (const x of all) {
  const tk = lib.titleKey(x.title, x.category);
  if (!tk) continue;
  if (!g.has(tk)) g.set(tk, []);
  g.get(tk).push(x);
}
const dup = [...g.entries()].filter(([k, v]) => v.length > 1);
console.log('同名组（不分年）=', dup.length, '其中跨年=', dup.filter(([k, v]) => new Set(v.map((x) => x.year)).size > 1).length, '跨分类=', dup.filter(([k, v]) => new Set(v.map((x) => x.category)).size > 1).length);
/* 抽样：跨分类 10 组 */
let shown = 0;
for (const [k, v] of dup) {
  const cats = new Set(v.map((x) => x.category));
  if (cats.size < 2) continue;
  console.log(' -', k, '|', v.map((x) => x.category + '/' + (x.year || '-') + '/ep' + ((x.eps || []).length)).join('  vs  '));
  if (++shown >= 10) break;
}
/* 抽样：同分类同年却仍多条（说明是别的字段导致没合） */
let s2 = 0;
for (const [k, v] of dup) {
  if (new Set(v.map((x) => x.category)).size > 1) continue;
  const ys = new Set(v.map((x) => x.year));
  if (ys.size > 1) continue;
  console.log(' *', k, '|', v.map((x) => x.category + '/' + (x.year || '-') + '/' + String(x.title)).join('  vs  '));
  if (++s2 >= 8) break;
}
