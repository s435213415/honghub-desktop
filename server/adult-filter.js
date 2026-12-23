'use strict';
/* 鸿汇影 · 客户版成人内容硬过滤（1.7.194）
   ------------------------------------------------------------
   背景：1.7.190i 只按「站点自己标的分类名」拦成人内容（伦理/三级/情色…）。
   实测戴尔客户模拟机一轮采集（2026-12-23）：玉兔资源站把色情条目按「电影」
   分类返回，分类名不含任何成人字样，整批 452 条进了客户版片库，并把「最新」
   列表整页占满 —— 分类名闸门被绕过。
   本模块把闸门下沉到「标题 + 来源站」两个维度，并在入库唯一出口
   vod-library.addMany() 处兜底，覆盖采集 / 导入 / 追更 / TVBox / 迁移全部路径。

   放行开关（只给开发端自己用）：
     KH_KEEP_ADULT=1                      显式放行
     非客户版 且 KH_DEV_MODE=1             开发端默认放行（本机可见，不进客户下发）
   客户版（KH_CLIENT_ONLY=1）任何情况下都不过滤不过去。 */
const fs = require('fs');
const path = require('path');

/* 硬词：命中即判定为成人内容，不做二次判断（都是成人标题专用词，正常影视片名不会出现） */
const HARD = new RegExp([
  '援交', '嫩模', '乱伦', '母狗', '强奸', '强暴', '自慰', '性爱', '肉棒', '爆操',
  '鸡巴', '口交', '肛交', '做爱', '约炮', '迷奸', '内射', '口爆', '颜射', '群交',
  '兽交', '卖淫', '嫖娼', '色情', '成人片', '无码', '有码', '里番', 'H漫', '包臀',
  '喷水', '淫乱', '淫荡', '淫娃', '骚货', '骚逼', '贱货', '裸体', '裸聊', '裸照',
  '巨乳', '爆乳', '乳交', '下体', '春药', '猥亵'
].join('|'));

/* 软判定：主体词与行为词同时出现才拦（单独出现多为正常剧名，例如「少妇」「护士」） */
const SOFT_SUBJECT = /人妻|少妇|女友|嫂子|小姨|表妹|母女|姐妹|护士|学生妹|女学生|按摩女|技师/;
const SOFT_ACT = /自拍|偷拍|野战|露出|调教|丝袜|情趣|开房|床上|脱衣|诱惑|勾引|直播秀|丝袜美腿|真空/;

/* 启发式：成人标题普遍是长句描述（> 28 字），正常影视片名极少这么长 */
const LONG_TITLE = 28;

/* 源站黑名单：命中即整站条目不入客户版片库。
   可在 server/data/adult-sites.json 里覆盖：{"sites":["玉兔资源"]} */
const SITES = (function () {
  const fallback = ['玉兔资源'];
  try {
    const f = path.join(__dirname, 'data', 'adult-sites.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const arr = Array.isArray(j) ? j : (j && j.sites) || [];
    const list = arr.map((s) => String(s).trim()).filter(Boolean);
    return new Set(list.length ? list : fallback);
  } catch (e) {
    return new Set(fallback);
  }
})();

/* 放行开关（只给开发端自己用）：
     KH_KEEP_ADULT=1                      显式放行（默认拦，开发端也一样）
   为什么不做「开发端默认放行」：开发机的片库同时是外发源（seed/vod.jsonl 整库拷给客户），
   一放行就等于把污染源搬进客户包。要自留就显式开，并且那段时间别发布。 */
function keepAdult() {
  return process.env.KH_KEEP_ADULT === '1';
}

/* 从「采集：站名（vid）」形态的 note 里取站名 */
function siteOfNote(note) {
  const m = /采集[：:]\s*([^（(]+)/.exec(String(note || ''));
  return m ? m[1].trim() : '';
}

function blockSite(name) {
  if (keepAdult()) return false;
  return SITES.has(String(name || '').trim());
}

function titleHit(title) {
  const t = String(title || '');
  if (!t) return false;
  if (HARD.test(t)) return true;
  if (SOFT_SUBJECT.test(t) && SOFT_ACT.test(t)) return true;
  if (t.length >= LONG_TITLE && SOFT_ACT.test(t)) return true;
  return false;
}

function siteHit(name) {
  return SITES.has(String(name || '').trim());
}

function blockSite(name) {
  if (keepAdult()) return false;
  return siteHit(name);
}

function blockTitle(title) {
  if (keepAdult()) return false;
  return titleHit(title);
}

/* 统一入口：标题 + note（note 里带来源站时同时判站） */
function blocked(title, note) {
  if (keepAdult()) return false;
  return blockedStrict(title, note);
}

/* 强制版：忽略 KH_KEEP_ADULT 开关。
   用于「外发」路径（导出 seed、下发快照）—— 开发端自留的内容也绝不能进客户包。 */
function blockedStrict(title, note) {
  if (note && siteHit(siteOfNote(note))) return true;
  return titleHit(title);
}

module.exports = { blocked, blockedStrict, blockTitle, blockSite, titleHit, siteHit, siteOfNote, keepAdult, sites: SITES, HARD, SOFT_SUBJECT, SOFT_ACT, LONG_TITLE };
