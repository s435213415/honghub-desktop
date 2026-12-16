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
  const titles = followedTitles();
  const report = { ok: true, at: new Date().toISOString(), followed: titles.length, checked: 0, updated: [], skipped: [], errors: [] };
  if (!titles.length) { report.note = '还没有任何设备的追剧订阅'; return report; }
  let vodLibrary, collector;
  try { vodLibrary = require('./vod-library'); collector = require('./vod-collect'); } catch (e) {
    return { ok: false, error: '模块缺失：' + String((e && e.message) || e) };
  }
  const apis = siteApis();
  const all = vodLibrary.readAll();
  const byTitle = {};
  all.forEach((x) => { if (x && x.enabled !== false && !byTitle[x.title]) byTitle[x.title] = x; });

  for (const title of titles) {
    const item = byTitle[title];
    if (!item) { report.skipped.push({ title, why: '片库里没有这部' }); continue; }
    const src = parseNote(item.note);
    if (!src) { report.skipped.push({ title, why: '没有来源标注（非采集站条目）' }); continue; }
    const api = apis[src.site];
    if (!api) { report.skipped.push({ title, why: '来源站不在采集清单：' + src.site }); continue; }
    report.checked += 1;
    try {
      const d = await collector.fetchDetail(api, src.vid, o.timeout || 12000);
      const eps = (d && Array.isArray(d.eps)) ? d.eps : [];
      const oldN = Array.isArray(item.eps) && item.eps.length > 1 ? item.eps.length : 1;
      if (eps.length <= oldN) { report.skipped.push({ title, why: '分集没变多（现有 ' + oldN + '，详情 ' + eps.length + '）' }); continue; }
      const updated = Object.assign({}, item, {
        urls: eps[0].urls.slice(0, 3),
        eps: eps,
        subtitle: /更新至|全\s*\d+\s*集/.test(String(item.subtitle || ''))
          ? String(item.subtitle).replace(/更新至第?\s*\d+\s*[集期]/, '更新至第' + eps.length + '集')
          : item.subtitle
      });
      if (!updated.eps || updated.eps.length <= 1) delete updated.eps;
      const r = vodLibrary.addMany([updated]);
      report.updated.push({ title, from: oldN, to: eps.length, added: r.added, updated: r.updated });
    } catch (e) {
      report.errors.push({ title, error: String((e && e.message) || e) });
    }
  }
  try { fs.writeFileSync(path.join(__dirname, 'data', 'auto-follow-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8'); } catch (e) {}
  return report;
}

module.exports = { refreshFollowed, followedTitles, parseNote };