/* 1.7.158 单测：采集站「分享页组」不能顶掉真 m3u8 组
   非凡2 的详情接口把分享页和真 m3u8 拆成两组（vod_play_from = feifan$$$ffm3u8），
   两组集数一样多。旧逻辑「取集数最多的组」平手时拿第一组，结果整部片进库是
   https://vod.ffzy-bofang.com/share/<hash> —— 播放器 MEDIA_ERR_SRC_NOT_SUPPORTED。
   这里只验解析层：可播组优先、同集内可播地址排前、只有分享页时不丢片。 */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  PASS  ' + label + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

const collector = require(path.join(ROOT, 'server', 'vod-collect.js'));
const parseEpisodes = collector.parseEpisodes;

console.log('\n===== share-group-test.js =====');

/* ① 两组同集数：分享页组在前，仍要选 m3u8 组 */
const twoGroups = {
  vod_play_url: [
    '第01集$https://vod.ffzy-bofang.com/share/aaa111#第02集$https://vod.ffzy-bofang.com/share/bbb222',
    '第01集$https://vod.ffzy-bofang.com/20261112/4762_ea81a3d2/index.m3u8#第02集$https://vod.ffzy-bofang.com/20261112/4762_bbb/index.m3u8'
  ].join('$$$')
};
let r = parseEpisodes(twoGroups);
ok(r.eps.length === 2, '两组同集数时集数保留', 'eps=' + r.eps.length);
ok(/\.m3u8/.test(r.urls[0]), '选中 m3u8 组（不是分享页）', 'urls[0]=' + r.urls[0]);
ok(!/\/share\//.test(r.eps[0].urls.join(' ')), '分集地址里没有 share');

/* ② 同一集既有分享页又有直链 → 直链排前 */
const mixedEp = {
  vod_play_url: '第01集$https://x.com/share/aaa$https://x.com/1/index.m3u8#第02集$https://x.com/share/bbb$https://x.com/2/index.m3u8'
};
r = parseEpisodes(mixedEp);
ok(/\.m3u8/.test(r.eps[0].urls[0]), '同集内可播地址排第一', 'urls[0]=' + r.eps[0].urls[0]);
ok(r.eps[0].urls.length === 2, '分享页仍留作备用（不丢地址）', 'len=' + r.eps[0].urls.length);

/* ③ 只有分享页 → 不丢片，但地址就是分享页（由前端跳过不播） */
const onlyShare = {
  vod_play_url: '第01集$https://x.com/share/aaa#第02集$https://x.com/share/bbb#第03集$https://x.com/share/ccc'
};
r = parseEpisodes(onlyShare);
ok(r.eps.length === 3, '只有分享页时集数不缩水', 'eps=' + r.eps.length);
ok(/\/share\//.test(r.urls[0]), '首源仍是分享页（供上层判定不可播）', 'urls[0]=' + r.urls[0]);

/* ④ 正常单组 m3u8 不受影响 */
const plain = { vod_play_url: '第1集$https://cdn.huyall.com/a/index.m3u8#第2集$https://cdn.huyall.com/b/index.m3u8' };
r = parseEpisodes(plain);
ok(r.eps.length === 2 && /\.m3u8/.test(r.urls[0]), '普通 m3u8 组照旧', 'urls[0]=' + r.urls[0]);

/* ⑤ 分享页组集数多、m3u8 组集数少 → 仍取可播组（少集能播 > 多集不能播） */
const shortM3u8 = {
  vod_play_url: [
    '第01集$https://x.com/share/1#第02集$https://x.com/share/2#第03集$https://x.com/share/3#第04集$https://x.com/share/4',
    '第01集$https://x.com/1/index.m3u8#第02集$https://x.com/2/index.m3u8'
  ].join('$$$')
};
r = parseEpisodes(shortM3u8);
ok(/\.m3u8/.test(r.urls[0]), '分享页组集数更多也选可播组', 'urls[0]=' + r.urls[0]);

console.log('\n结果：' + (fail === 0 ? '全部通过' : (fail + ' 条失败')) + '（' + pass + ' 条）');
process.exit(fail === 0 ? 0 : 1);