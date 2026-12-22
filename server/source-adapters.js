'use strict';
/* 鸿汇影 · 片源适配层（1.7.190）
   ------------------------------------------------------------
   以前「采集站 / 影视仓订阅 / jar-csp 爬虫源 / 网盘 / 加密订阅」是五套各写一遍的抓取代码，
   每加一类源都要改采集器。这里把它们收成统一接口：
       adapter.id / label / kind / supported / why
       adapter.list(opts) → [{ name, api, ext?, kind }]      // 只负责「产出站点清单」
       adapter.detail(api, ids, opts) → 交给 vod-collect 的 detail 回捞（cms 类共用）
   supported=false 的适配器不是「没做」，而是把边界写清楚：需要 Java 运行时/JVM 沙箱、
   需要网盘开放接口授权，这些不该在中枢里硬塞一条假通路。

   目前真能用：cms（苹果CMS 标准接口）、warehouse（TVBox/影视仓 JSON 订阅，含多仓）。
   jar/csp、网盘、加密订阅：登记能力与缺口，待中枢侧运行时补齐（不伪造可用）。 */
const path = require('path');

function normApi(u) {
  const s = String(u || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

/* 影视仓/多仓订阅：TVBox 的 {urls:[{url,name}]} 或直给的 {sites:[...]} 都吃 */
function pickSites(json) {
  const out = [];
  if (!json || typeof json !== 'object') return out;
  const arr = Array.isArray(json) ? json
    : Array.isArray(json.sites) ? json.sites
      : Array.isArray(json.urls) ? json.urls
        : (json.site && Array.isArray(json.site.sites)) ? json.site.sites : [];
  arr.forEach((x) => {
    if (!x) return;
    const api = normApi(x.api || x.url || x.ext && x.ext.api);
    if (!api) return;
    out.push({ name: String(x.name || x.key || api).slice(0, 24), api: api, kind: 'cms', ext: x.ext || null });
  });
  return out;
}

const ADAPTERS = {
  cms: {
    id: 'cms', label: '苹果CMS 采集站', kind: 'api', supported: true,
    why: '',
    async list(opt) {
      const o = opt || {};
      const col = require('./vod-collect');
      /* 与采集器同一份清单（vod-sources.json + 用户导入配置里的影视仓接口），避免两处口径不一致 */
      const src = col.loadSources(o.sourcesFile || null);
      let sites = (src.sites || []).map((s) => ({ name: s.name || s.api, api: normApi(s.api), kind: 'cms', ext: s.ext || null }));
      /* 顺带把站点原生分类表取出来，供按类定向采集 */
      if (o.withClasses) {
        for (const s of sites.slice(0, 8)) {
          try { s.classes = (await col.classIds(s.api, '', s) || []).length; } catch (e) {}
        }
      }
      return sites;
    }
  },
  warehouse: {
    id: 'warehouse', label: '影视仓 / TVBox 订阅', kind: 'subscription', supported: true,
    why: '',
    async list(opt) {
      const o = opt || {};
      const urls = (Array.isArray(o.urls) ? o.urls : [o.url]).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u));
      if (!urls.length) return [];
      const out = [];
      for (const u of urls.slice(0, 12)) {
        try {
          const r = await fetch(u, { headers: { 'User-Agent': 'okhttp/3.12.0', Accept: 'application/json,*/*' }, signal: AbortSignal.timeout(o.timeout || 12000), redirect: 'follow' });
          if (r.status !== 200) continue;
          const txt = (await r.text()).replace(/^\uFEFF/, '').trim();
          let j; try { j = JSON.parse(txt); } catch (e) { continue; }
          /* 多仓：urls 里是子仓地址，往下再取一层 */
          if (Array.isArray(j.urls) && !Array.isArray(j.sites)) {
            for (const sub of j.urls.slice(0, 20)) {
              if (!sub || !/^https?:\/\//i.test(sub.url || '')) continue;
              try {
                const r2 = await fetch(sub.url, { headers: { 'User-Agent': 'okhttp/3.12.0' }, signal: AbortSignal.timeout(o.timeout || 12000) });
                if (r2.status !== 200) continue;
                pickSites(JSON.parse((await r2.text()).replace(/^\uFEFF/, ''))).forEach((s) => { s.from = sub.name || u; out.push(s); });
              } catch (e2) {}
            }
          } else {
            pickSites(j).forEach((s) => { s.from = u; out.push(s); });
          }
        } catch (e) { /* 单个订阅失败不影响其它 */ }
      }
      return out;
    }
  },
  jar: {
    id: 'jar', label: 'jar / csp 爬虫源', kind: 'spider', supported: false,
    why: '需要 Java 运行时 + TVBox 的 spider 接口（jar 里是字节码，要在 JVM 里按 csp 协议调 init/homeContent/categoryContent）。中枢是 Node 单进程，没有 JVM 沙箱；硬接只能伪造结果，所以先登记为「未接入」。可行路径：单独起一个 Java 边车进程（端口本地回环），中枢通过 HTTP 调它，再把它产出的片单当 cms 站点入库。',
    async list() { return []; }
  },
  netdisk: {
    id: 'netdisk', label: '网盘资源（阿里/夸克/115 分享）', kind: 'pan', supported: false,
    why: '网盘分享链接本身不是可播地址：要先用开放接口换取直链（各家都要授权 + 限速 + 防盗链），而且多数分享会在几天内失效。现在片库对 pan 链接只做「记录 + 跳转」，不做直链解析，避免入库一堆点开就失效的条目。',
    async list() { return []; }
  },
  encsub: {
    id: 'encsub', label: '加密订阅（AES 加壳的 TVBox 配置）', kind: 'subscription', supported: false,
    why: '加密订阅需要知道发布方的解密口令/密钥，且各家加壳方式不同（AES-CBC + 自定义 IV / base64 双层）。没有密钥无法解；有密钥时按 warehouse 同款解析即可。留了 ingest 钩子：把密钥配置到 ops-config 后由 warehouse 适配器解密再解析。',
    async list() { return []; }
  }
};

function describe() {
  return Object.keys(ADAPTERS).map((k) => {
    const a = ADAPTERS[k];
    return { id: a.id, label: a.label, kind: a.kind, supported: !!a.supported, why: a.why || '' };
  });
}

function resolve(kind) { return ADAPTERS[String(kind || 'cms')] || null; }

/* 统一入口：按 kind 产出「可入库站点清单」。supported=false 直接返回原因，不假装成功。 */
async function harvest(kind, opt) {
  const a = resolve(kind);
  if (!a) return { ok: false, error: '未知片源类型：' + kind, supported: false };
  if (!a.supported) return { ok: false, error: a.why, supported: false, adapter: a.id };
  try {
    const sites = await a.list(opt || {});
    return { ok: true, adapter: a.id, sites: sites || [], count: (sites || []).length };
  } catch (e) { return { ok: false, error: String((e && e.message) || e), adapter: a.id }; }
}

module.exports = { ADAPTERS, describe, resolve, harvest, pickSites };
