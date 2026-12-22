/* 鸿汇影 · 追剧自动补新集（1.7.153 借鉴 #10 自动下载新集）
   --------------------------------------------------------------
   设备订阅（/api/watchlist/add 落 server/data/watchlist.json）里出现过的片名，
   在片库中能对上「采集：源名（vid）」来源标注的，就去原采集站按 vid 回捞最新分集；
   分集比片库现有的多 → 合并回片库（vodLibrary.addMany），导入时会自动记一条
   「更新至第 N 集」事件，设备首页的追剧更新提醒随之出现。
   不编造：回捞失败 / 找不到来源 / 没变多 都原样跳过并在报告里写明原因。 */
'use strict';
const fs = require('fs');
const path = require('path');

const WATCH_FILE = path.join(__dirname, 'data', 'watchlist.json');
const SOURCES_FILE = path.join(__dirname, 'data', 'vod-sources.json');

function followedTitles() {
  try {
    const o = JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8'));
    const out = [];
    (o.items || []).forEach((x) => {
      const t = String((x && x.title) || '').trim();
      if (t && out.indexOf(t) < 0) out.push(t);
    });
    return out;
  } catch (e) { return []; }
}

function siteApis() {
  const map = {};
  try {
    const j = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
    const sites = Array.isArray(j) ? j : (j.sites || []);
    sites.forEach((s) => { if (s && s.name && s.api) map[String(s.name).trim()] = String(s.api).trim(); });
  } catch (e) { /* 无源清单 */ }
  return map;
}

function parseNote(note) {
  const m = /采集[：:]\s*([^（(]+)\s*[（(]\s*(\d+)\s*[)）]/.exec(String(note || ''));
  return m ? { site: m[1].trim(), vid: m[2] } : null;
}

async function refreshFollowed(opt) {
  const o = opt || {};
  /* 1.7.158：除「设备追剧订阅」外，片库增量刷新（vod-refresh.js）也会传一批片名进来，
     按同样的「来源站 + vid 回捞详情」逻辑补新集，这样没订阅的老片也能跟上更新。 */
  const titles = (Array.isArray(o.titles) && o.titles.length)
    ? Array.from(new Set(o.titles.map((t) => String(t || '').trim()).filter(Boolean)))
    : followedTitles();
  const report = { ok: true, at: new Date().toISOString(), followed: titles.length, checked: 0, updated: [], skipped: [], errors: [], capped: [], lineupd: [] };
  if (!titles.length) { report.note = '还没有任何设备的追剧订阅'; return report; }
  let vodLibrary, collector;
  try { vodLibrary = require('./vod-library'); collector = require('./vod-collect'); } catch (e) {
    return { ok: false, error: '模块缺失：' + String((e && e.message) || e) };
  }
  const apis = siteApis();
  const all = vodLibrary.readAll();
  const byTitle = {};
  all.forEach((x) => { if (x && x.enabled !== false && !byTitle[x.title]) byTitle[x.title] = x; });

  /* 1.7.158b：原来是 `for (const title of titles)` 纯串行 + 单条 12s 超时，
     400 条最坏要 80 分钟，比 30 分钟一轮的间隔还长 —— 光把 batch 提到 400 没用，
     追更会一直「还在跑」，下一轮直接被跳过。这里改成受控并发（默认 6 路），
     写片子库的 addMany 仍走串行队列，避免并发写同一个文件。 */
  const CONC = Math.max(1, Math.min(12, Number(o.concurrency) || Number(process.env.KH_VOD_FOLLOW_CONC) || 6));
  let writeChain = Promise.resolve();
  function queueAddMany(list) {
    const p = writeChain.then(() => vodLibrary.addMany(list));
    writeChain = p.catch(() => {});
    return p;
  }

  async function oneTitle(title) {
    const item = byTitle[title];
    if (!item) { report.skipped.push({ title, why: '片库里没有这部' }); return; }
    const src = parseNote(item.note);
    if (!src) { report.skipped.push({ title, why: '没有来源标注（非采集站条目）' }); return; }
    const api = apis[src.site];
    if (!api) { report.skipped.push({ title, why: '来源站不在采集清单：' + src.site }); return; }
    report.checked += 1;
    try {
      const d = await collector.fetchDetail(api, src.vid, o.timeout || 12000);
      const eps = (d && Array.isArray(d.eps)) ? d.eps : [];
      const oldN = Array.isArray(item.eps) && item.eps.length > 1 ? item.eps.length : 1;
      /* 1.7.164：这三种情况以前一律记成「分集没变多」，追更看起来永远是 updated 0：
         ① 站点把 play_url 截在 300 集（金牌调解/Running Man 实测都是 300），再查也不会多；
         ② 集数没变但末集名字变了 —— 站点换了新集/换了线路，客户点了播不了（这才是真更新）；
         ③ 集数变少 —— 站点清了旧集，属于异常，单独计数便于发现。 */
      const STATION_CAP = Number(o.stationCap) || 300;
      if (eps.length >= STATION_CAP && eps.length <= oldN) {
        report.capped.push({ title, n: oldN });
        report.skipped.push({ title, why: '站点已到 ' + STATION_CAP + ' 集上限（现有 ' + oldN + '）' });
        return;
      }
      if (eps.length <= oldN) {
        /* 集数没涨：比对末集标题，变了就是换了新集/换了线路，要刷新地址 */
        const lastOld = (Array.isArray(item.eps) && item.eps.length) ? String(item.eps[item.eps.length - 1].name || '') : '';
        const lastNew = eps.length ? String(eps[eps.length - 1].name || '') : '';
        if (lastOld && lastNew && lastOld !== lastNew) {
          const upd = Object.assign({}, item, { urls: eps[0].urls.slice(0, 3), eps: eps.slice(0), note: item.note });
          if (!upd.eps || upd.eps.length <= 1) delete upd.eps;
          const rr = await queueAddMany([upd]);
          report.lineupd.push({ title, from: lastOld, to: lastNew });
          report.updated.push({ title, from: oldN, to: eps.length, why: '末集变化（' + lastOld + ' → ' + lastNew + '）', added: rr.added, updated: rr.updated });
          return;
        }
        report.skipped.push({ title, why: '分集没变多（现有 ' + oldN + '，详情 ' + eps.length + '）' });
        return;
      }
      const updated = Object.assign({}, item, {
        urls: eps[0].urls.slice(0, 3),
        eps: eps,
        subtitle: /更新至|全\s*\d+\s*集/.test(String(item.subtitle || ''))
          ? String(item.subtitle).replace(/更新至第?\s*\d+\s*[集期]/, '更新至第' + eps.length + '集')
          : item.subtitle
      });
      if (!updated.eps || updated.eps.length <= 1) delete updated.eps;
      const r = await queueAddMany([updated]);
      report.updated.push({ title, from: oldN, to: eps.length, added: r.added, updated: r.updated });
    } catch (e) {
      report.errors.push({ title, error: String((e && e.message) || e) });
    }
  }

  let cursor = 0;
  const workers = [];
  for (let w = 0; w < Math.min(CONC, titles.length); w++) {
    workers.push((async function () {
      while (cursor < titles.length) {
        const t = titles[cursor++];
        await oneTitle(t);
      }
    })());
  }
  await Promise.all(workers);
  try { fs.writeFileSync(path.join(__dirname, 'data', 'auto-follow-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8'); } catch (e) {}
  return report;
}

module.exports = { refreshFollowed, followedTitles, parseNote, siteApis };