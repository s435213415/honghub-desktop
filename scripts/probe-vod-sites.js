/* 采集站可用性探测：只做「能不能返回片单」这件事，不抓取、不落库、不改变白名单。
   用法：node scripts/probe-vod-sites.js
   输出：可用站（返回 JSON 且 list 非空）→ 供人工决定是否写进 server/data/vod-sources.json */
const fs = require('fs');
const path = require('path');

const CANDIDATES = [
  // 2026-12-16 扩容候选（来自公开资源站目录，逐一实测后才进 vod-sources.json）
  ['新浪', 'https://api.xinlangapi.com/xinlangapi.php/provide/vod/'],
  ['豆瓣5', 'https://caiji.dbzy5.com/api.php/provide/vod'],
  ['天涯', 'https://tyyszy.com/api.php/provide/vod'],
  ['量子', 'https://cj.lziapi.com/api.php/provide/vod'],
  ['索尼', 'https://suoniapi.com/api.php/provide/vod'],
  ['暴风', 'https://bfzyapi.com/api.php/provide/vod'],
  ['闪电', 'https://sdzyapi.com/api.php/provide/vod'],
  ['奶香香', 'https://naixxzy.com/api.php/provide/vod/'],
  ['奥斯卡', 'https://aosikazy.com/api.php/provide/vod/'],
  ['玉兔', 'https://apiyutu.com/api.php/provide/vod/'],
  ['西瓜', 'https://caiji.xgzyapi.com/api.php/provide/vod'],
  ['黑木耳', 'https://json.heimuer.xyz/api.php/provide/vod/'],
  ['360', 'https://360zy.com/api.php/provide/vod/'],
  ['红牛', 'https://www.hongniuzy2.com/api.php/provide/vod/'],
  ['MD', 'https://91md.me/api.php/provide/vod/'],
  ['海外看', 'https://haiwaikan.com/api.php/provide/vod/'],
  ['快云', 'https://kuaiyun-api.com/api.php/provide/vod'],
  ['飞速', 'https://www.feisuzy.com/api.php/provide/vod'],
  ['1080库', 'https://api.1080zyku.com/inc/api_mac10_all.php'],
  ['卧龙', 'https://collect.wolongzyw.com/api.php/provide/vod/'],
  ['快看', 'https://kkzy.me/api.php/provide/vod/'],
  ['天空', 'https://api.tiankongapi.com/api.php/provide/vod/'],
  ['最大', 'https://api.zuidapi.com/api.php/provide/vod/'],
  ['极速', 'https://jszyapi.com/api.php/provide/vod/'],
  ['魔都', 'https://www.mdzyapi.com/api.php/provide/vod/'],
  ['樱花', 'https://api.yhzyapi.com/api.php/provide/vod/'],
  ['乐播', 'https://api.lebodz.com/api.php/provide/vod/'],
  ['好快', 'https://haokuaiapi.com/api.php/provide/vod/'],
  // 旧候选保留
  ['wwzy', 'https://api.wwzy.tv/api.php/provide/vod/'],
  ['19tv', 'https://cj.19tv.cc/api.php/provide/vod/'],
  ['豆逼', 'https://api.douubi.com/api.php/provide/vod/'],
  ['maotai', 'https://api.maotaizy.cc/api.php/provide/vod/'],
  ['28zy', 'https://api.28zy.com/api.php/provide/vod/'],
  ['hmzy', 'https://api.hmzyapi.com/api.php/provide/vod/'],
  ['dytt', 'https://api.dyttzy.com/api.php/provide/vod/'],
  ['bfzy', 'https://api.bfzy.tv/api.php/provide/vod/'],
  ['88zy', 'https://api.88zy.tv/api.php/provide/vod/'],
  ['zzzy', 'https://api.zzzy.tv/api.php/provide/vod/'],
  ['188zy', 'https://cj.188zy.com/api.php/provide/vod/'],
  ['yszy', 'https://api.yszy.tv/api.php/provide/vod/'],
  ['kbzy', 'https://api.kbzy.tv/api.php/provide/vod/'],
  ['1080zy', 'https://api.1080zy.tv/api.php/provide/vod/'],
  ['luotuo', 'https://api.luotuozy.com/api.php/provide/vod/'],
  ['红牛3', 'https://api.hongniuzy3.com/api.php/provide/vod/'],
  ['heihei', 'https://api.heiheiw.com/api.php/provide/vod/'],
  ['小华', 'https://api.xiaohuavod.com/api.php/provide/vod/'],
  ['kankan', 'https://api.kankanys.com/api.php/provide/vod/'],
  ['jisu', 'https://api.jisuzy.com/api.php/provide/vod/'],
  ['leiting', 'https://api.leitingzy.com/api.php/provide/vod/'],
  ['jingpin', 'https://api.jingpinzy.com/api.php/provide/vod/'],
  ['tvyb', 'https://api.tvyb.tv/api.php/provide/vod/'],
  ['cms1', 'https://cms.52api.net/api.php/provide/vod/'],
  ['cms2', 'https://api.9zy.tv/api.php/provide/vod/'],
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HongHub-Collector/1.0';

async function probe(name, api) {
  const sep = api.indexOf('?') >= 0 ? '&' : '?';
  const url = api + sep + 'ac=detail&pg=1&pagesize=5';
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json,*/*' }, signal: AbortSignal.timeout(9000), redirect: 'follow' });
    if (!res.ok) return { name, api, ok: false, why: 'HTTP ' + res.status, ms: Date.now() - t0 };
    const j = await res.json();
    const list = Array.isArray(j.list) ? j.list : Array.isArray(j.data) ? j.data : [];
    if (!list.length) return { name, api, ok: false, why: '片单为空', ms: Date.now() - t0 };
    const withUrl = list.filter((v) => v && v.vod_play_url).length;
    return { name, api, ok: true, why: '片单 ' + list.length + ' 条（含播放地址 ' + withUrl + '）', ms: Date.now() - t0, sample: String(list[0].vod_name || '').slice(0, 16) };
  } catch (e) {
    return { name, api, ok: false, why: String((e && e.message) || e).slice(0, 40), ms: Date.now() - t0 };
  }
}

(async () => {
  const out = [];
  const n = 6;
  let i = 0;
  await Promise.all(new Array(n).fill(0).map(async () => {
    while (i < CANDIDATES.length) {
      const [name, api] = CANDIDATES[i++];
      out.push(await probe(name, api));
    }
  }));
  const ok = out.filter((x) => x.ok);
  console.log('探测 ' + out.length + ' 个站点 → 可用 ' + ok.length + ' 个\n');
  ok.forEach((x) => console.log('  ✅ ' + x.name.padEnd(6, ' ') + ' ' + x.why + ' · ' + x.ms + 'ms · 例：' + x.sample + '\n     ' + x.api));
  console.log('\n不可用：');
  out.filter((x) => !x.ok).forEach((x) => console.log('  ❌ ' + x.name.padEnd(6, ' ') + ' ' + x.why));
  const file = path.join(__dirname, '..', 'server', 'data', 'vod-sites-probe.json');
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), total: out.length, ok: ok.length, sites: ok.map((x) => ({ name: x.name, api: x.api })), all: out }, null, 2));
  console.log('\n已写 ' + file);
})();
