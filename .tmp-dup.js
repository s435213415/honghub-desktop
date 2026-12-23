/* dry-run：用新的片名归一化键统计重复（不写库） */
const lib = require('./server/vod-library');
const all = lib.readAll();
/* 复用库里的键逻辑：库没导出 titleKey，这里按同样规则本地算一份做对比 */
const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnToNum(str) {
  const s = String(str || '').replace(/[零〇○]/g, '零').replace(/两/g, '二');
  let total = 0, cur = 0;
  for (const ch of s) {
    if (ch === '百') { total += (cur || 1) * 100; cur = 0; }
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
    else if (ch === '零') { cur = 0; }
    else if (CN[ch] != null) cur = CN[ch];
    else return 0;
  }
  return total + cur;
}
function key(title, category) {
  let s = String(title == null ? '' : title).toLowerCase().replace(/[\s·:：\-—_()（）【】\[\]《》"'’“”]/g, '');
  let season = 0;
  const take = function (re, pick) {
    const m = s.match(re);
    if (!m) return false;
    const n = pick(m);
    if (!(n > 0)) return false;
    season = n; s = s.slice(0, m.index); return true;
  };
  if (!take(/第([0-9一二三四五六七八九十百零两]{1,4})(?:季|部|期)$/, function (m) { return /^[0-9]+$/.test(m[1]) ? Number(m[1]) : cnToNum(m[1]); })) {
    if (!take(/(?:season|the)([0-9]{1,2})$/, function (m) { return Number(m[1]); })) {
      take(/s([0-9]{1,2})$/, function (m) { return Number(m[1]); });
    }
  }
  if (!season && /剧集|动画|短剧/.test(String(category || ''))) {
    const m = s.match(/^(.+?)([0-9]{1,2})$/);
    if (m && m[1]) { season = Number(m[2]); s = m[1]; }
  }
  return season > 0 ? (s + '#' + season) : s;
}
const oldKey = function (t) { return String(t || '').toLowerCase().replace(/[\s·:：\-—_()（）【】\[\]《》]/g, ''); };
const oldG = new Map(); const newG = new Map();
for (const it of all) {
  const y = (String(it.subtitle || '').match(/((?:19|20)\d{2})/) || [])[1] || '';
  const ok = oldKey(it.title) + '|' + y;
  const nk = key(it.title, it.category) + '|' + y;
  oldG.set(ok, (oldG.get(ok) || 0) + 1);
  newG.set(nk, (newG.get(nk) || 0) + 1);
}
const dup = function (g) { let n = 0, rows = 0; for (const v of g.values()) if (v > 1) { n++; rows += v - 1; } return { groups: n, extra: rows }; };
const a = dup(oldG); const b = dup(newG);
console.log('旧键重复组 ' + a.groups + '，多出 ' + a.extra + ' 条');
console.log('新键重复组 ' + b.groups + '，多出 ' + b.extra + ' 条');
console.log('新增可并 ' + (b.extra - a.extra) + ' 条');
let shown = 0;
for (const [k, v] of newG) if (v > 1 && (oldG.get(k) || 0) <= 1 && shown < 8) {
  const names = all.filter(function (it) { return key(it.title, it.category) + '|' + ((String(it.subtitle || '').match(/((?:19|20)\d{2})/) || [])[1] || '') === k; }).map(function (it) { return it.title; });
  console.log('  ' + k + ' ← ' + names.join(' / '));
  shown++;
}
