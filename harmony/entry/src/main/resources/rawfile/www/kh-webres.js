/* 1.7.202 端上网页源解析（双端，不依赖中枢）
   背景：金牌镜像 jpai2.cc / 茶杯狐 xfxfxs.com 这类页面站没有 JSON 采集接口，
         片库里只存「播放页 URL」，真 m3u8 在播放页 HTML 里。
         1.7.197 起这件事由中枢 /api/vod/resolve 代做，中枢没跑就等于这条片看不了。
   这里把同一套规则搬到客户端：
     · 开鸿 HAP：走 khNetGet 原生 http 桥，本来就不受 CORS 限制；
     · Windows 桌面端：走 preload 暴露的 khHttp.get（主进程代发，绕开跨域）；
     · 纯网页 / 两种桥都没有：退化为直接 fetch（可能被 CORS 拦，只作兜底）。
   解析规则与服务端 server/vod-webresolve.js 保持同源（player_aaaa 优先、全页扫 m3u8 兜底、
   探活必须真是 #EXTM3U），不再有第二套口径。
   约束：只解析白名单内的站；不破解、不绕付费墙；一次解析总预算 22 秒，超时即放弃。 */
(function () {
  'use strict';

  var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  /* 端上解析白名单：只放这几家，避免被当成通用抓取器去拉任意页面。
     sizhengxt 也在名单里，但它要 mw-movie 签名接口，端上取不到直链会快速失败并说清原因。 */
  var HOSTS = {
    'xfxfxs.com': 'xfxfxs', 'www.xfxfxs.com': 'xfxfxs',
    'jpai2.cc': 'jpai', 'www.jpai2.cc': 'jpai',
    'sizhengxt.com': 'sizhengxt', 'www.sizhengxt.com': 'sizhengxt'
  };
  var FAIL_TTL = 60 * 1000;     /* 失败结果 1 分钟内不再重试，避免连点把页面卡住 */
  var PAGE_TIMEOUT = 12000;
  var PROBE_TIMEOUT = 8000;
  var TOTAL_BUDGET = 22000;
  var FAILS = {};               /* pageUrl -> { err, at } */

  function hostOf(u) {
    try {
      return String(u).replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
    } catch (e) { return ''; }
  }
  function siteOf(u) { return HOSTS[hostOf(u)] || ''; }
  function allowed(u) { return !!siteOf(u); }

  /* 错误中文化：老版本会把 HTTP 403 / abort 原样弹给客户，客户看不懂也帮不上忙 */
  function friendly(e) {
    var m = String((e && e.message) || e || '');
    if (/HTTP\s*40[13]|Forbidden/i.test(m)) return '站点拒绝了本次请求（可能要签名或防盗链）';
    if (/HTTP\s*404/.test(m)) return '播放页地址失效（404）';
    if (/HTTP\s*429/.test(m)) return '站点限流，稍后再试';
    if (/HTTP\s*5\d\d/.test(m)) return '站点服务异常';
    if (/timeout|timed out|abort/i.test(m)) return '解析超时';
    if (/Failed to fetch|NetworkError|network/i.test(m)) return '网络不可达';
    return m.slice(0, 80) || '解析失败';
  }

  /* ---------- 取网：三档，按环境能力择优 ---------- */
  function fetchText(url, referer, timeout) {
    var headers = { 'User-Agent': UA, 'Accept': '*/*' };
    if (referer) headers.Referer = referer;

    /* 1) 开鸿原生桥 */
    if (typeof window.khNetIsNative === 'function' && window.khNetIsNative() &&
        typeof window.khNetGet === 'function') {
      return window.khNetGet(url, { headers: headers, timeout: timeout });
    }
    /* 2) Electron 主进程（preload 暴露的 khHttp） */
    if (window.khHttp && typeof window.khHttp.get === 'function') {
      return window.khHttp.get({ url: url, timeout: timeout, headers: headers }).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.reason) || ('HTTP ' + (r && r.status)));
        return String(r.text || '');
      });
    }
    /* 3) 退化直连 */
    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var t = setTimeout(function () { try { ctl && ctl.abort(); } catch (e) { } }, timeout);
    var init = { headers: headers, redirect: 'follow', cache: 'no-store' };
    if (ctl) init.signal = ctl.signal;
    return fetch(url, init).then(function (r) {
      clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).catch(function (e) { clearTimeout(t); throw e; });
  }

  /* ---------- 解析规则（与服务端同源） ---------- */
  /* player_aaaa 优先：jpai2 这类站的同一段还带 url_next（下一集），
     全页扫 m3u8 会把下一集也当候选，起播可能串集。 */
  function pickPlayer(html) {
    var h = String(html || '').replace(/\\\//g, '/');
    var m = h.match(/player_aaaa\s*=\s*(\{[\s\S]{0,4000}?\})\s*<\/script>/);
    if (!m) return null;
    try {
      var o = JSON.parse(m[1]);
      if (o && typeof o.url === 'string' && /\.m3u8(\?|$)/.test(o.url)) return o;
    } catch (e) { }
    return null;
  }
  function pickM3u8(html) {
    var h = String(html || '').replace(/\\\//g, '/');
    var out = [], seen = {};
    var re = /https?:\/\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/g;
    var m;
    while ((m = re.exec(h))) {
      var u = m[0].replace(/[),.;]+$/, '');
      if (seen[u]) continue;
      seen[u] = 1;
      out.push(u);
      if (out.length >= 8) break;
    }
    return out;
  }
  /* 探活：必须真是 #EXTM3U，避免把 404 页 / 防盗链提示页当成能播 */
  function probeOne(u, referer, timeout) {
    return fetchText(u, referer, timeout).then(function (txt) {
      if (!/^#EXTM3U/.test(String(txt).trim())) return { ok: false, why: '不是 m3u8 清单' };
      return { ok: true };
    }).catch(function (e) {
      return { ok: false, why: String((e && e.message) || e).slice(0, 40) };
    });
  }
  /* 并行探活，谁先通过用谁；全失败把原因合并成一句人话 */
  function probeFirst(list, referer) {
    return new Promise(function (resolve) {
      var left = list.length, settled = false, whys = [];
      if (!left) { resolve({ ok: false, who: '', why: '没有候选线路' }); return; }
      list.forEach(function (x) {
        probeOne(x, referer, PROBE_TIMEOUT).then(function (r) {
          if (settled) return;
          left--;
          if (r.ok) { settled = true; resolve({ ok: true, url: x }); return; }
          whys.push(r.why);
          if (left === 0) {
            settled = true;
            resolve({ ok: false, who: '', why: '线路都不可播（' + whys.join(' / ').slice(0, 60) + '）' });
          }
        });
      });
    });
  }

  /* ---------- 主入口：播放页 → 可播直链 ----------
     cb(ok, urls, err)：urls[0] 是探活通过的那条，其余保留作换源备选。 */
  window.khWebResolveLocal = function (pageUrl, cb) {
    var done = false;
    function fin(ok, urls, err) {
      if (done) return;
      done = true;
      try { cb(ok, urls || [], err || ''); } catch (e) { }
    }
    var u = String(pageUrl || '').trim();
    if (!/^https?:\/\//i.test(u)) { fin(false, [], '不是网页地址'); return; }
    if (!allowed(u)) { fin(false, [], '该站不在端上解析名单'); return; }

    var f = FAILS[u];
    if (f && Date.now() - f.at < FAIL_TTL) { fin(false, [], f.err); return; }

    var site = siteOf(u);
    var referer = 'https://' + hostOf(u) + '/';
    var timer = setTimeout(function () {
      FAILS[u] = { err: '解析超时', at: Date.now() };
      fin(false, [], '解析超时');
    }, TOTAL_BUDGET);

    fetchText(u, referer, PAGE_TIMEOUT).then(function (html) {
      var pj = pickPlayer(html);
      var list = [], i;
      if (pj && pj.url) list.push(pj.url);
      var all = pickM3u8(html);
      for (i = 0; i < all.length && list.length < 4; i++) {
        if (list.indexOf(all[i]) < 0) list.push(all[i]);
      }
      if (!list.length) {
        if (site === 'sizhengxt') throw new Error('金牌主站要签名接口，端上取不到直链，需中枢在线');
        throw new Error('播放页里没有 m3u8');
      }
      return probeFirst(list, referer).then(function (pr) {
        if (!pr.ok) throw new Error(pr.why);
        /* 通过的排第一，其余仍作备选（换源时有用） */
        var out = [pr.url];
        for (var k = 0; k < list.length; k++) {
          if (list[k] !== pr.url) out.push(list[k]);
        }
        return out;
      });
    }).then(function (urls) {
      clearTimeout(timer);
      delete FAILS[u];
      fin(true, urls, '');
    }).catch(function (e) {
      clearTimeout(timer);
      var msg = String((e && e.message) || e || '解析失败').slice(0, 80);
      FAILS[u] = { err: msg, at: Date.now() };
      fin(false, [], msg);
    });
  };

  /* 供诊断页/自检读取：当前这个页面会不会走端上解析、用的是哪一档取网 */
  window.khWebResInfo = function () {
    var via = 'fetch(可能被CORS拦)';
    if (typeof window.khNetIsNative === 'function' && window.khNetIsNative()) via = '开鸿原生http桥';
    else if (window.khHttp && typeof window.khHttp.get === 'function') via = '主进程代发';
    return { via: via, hosts: Object.keys(HOSTS) };
  };
})();
