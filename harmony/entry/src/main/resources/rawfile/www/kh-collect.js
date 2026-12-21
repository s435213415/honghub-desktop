/* 1.7.167 端上采集器（开鸿脱中枢采集）
   背景：开鸿 HAP 里没有服务端，以前新片只能靠开发机中枢推送——开发机关机，客户就停在旧库。
   这里把采集下沉到客户端：直接吐苹果CMS v10 的 JSON 接口（ac=list / ac=videolist），
   解析成片库条目入库，跟 Windows 客户机上的 server/vod-collect.js 做的是同一件事。
   网络走 kh-net.js（开鸿走原生 http 桥，桌面走 fetch），所以不受 CORS 限制。
   约束：只采公开的 JSON 接口；不破解、不绕过任何付费墙；失败站点自动降权，不重试到底。 */
(function(){
  var ST = 'kh_collect_v1';
  var CANCEL = false;
  /* 采集错误中文化：老版本把 HTTP 403 / timeout 原样弹给客户 */
  function errText(e){
    var raw = String((e && e.message) || e || '');
    if(/HTTP\s*429|Too Many/i.test(raw)) return '站点限流，稍后再试';
    if(/HTTP\s*40[13]|Forbidden/i.test(raw)) return '站点拒绝访问';
    if(/HTTP\s*404/i.test(raw)) return '接口地址失效';
    if(/HTTP\s*5\d\d/i.test(raw)) return '站点服务异常';
    if(/timeout|timed out|abort/i.test(raw)) return '网络超时';
    if(/Failed to fetch|NetworkError|network/i.test(raw)) return '网络不可达';
    if(/JSON|Unexpected token/i.test(raw)) return '接口返回格式变化';
    return raw ? raw.slice(0, 60) : '未知错误';
  }
  var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  var CAT_MAP = [
    [/纪录/, '纪录片'],
    [/短剧|微短剧/, '短剧'],
    [/动漫|动画|少儿|番剧/, '动画'],
    [/综艺|真人秀|脱口秀/, '综艺'],
    [/剧集|电视剧|连续剧|国产剧|港剧|韩剧|美剧|日剧|欧美剧|台湾剧/, '剧集'],
    [/电影|片/, '电影']
  ];

  function catOf(v){
    var t = String(v.type_name || v.vod_class || v.vod_type_name || '');
    for(var i = 0; i < CAT_MAP.length; i++) if(CAT_MAP[i][0].test(t)) return CAT_MAP[i][1];
    return '电影';
  }
  /* 与 server/vod-collect.js 同名函数保持同一份规则：把「站点播放页」还原成可直连的清单 */
  function normU(u){
    if(!u || typeof u !== 'string') return '';
    var t = u.trim();
    if(!/^https?:\/\//i.test(t)) return '';
    if(/\.(m3u8|mp4|m4v|webm|ts|flv|mkv|mov)(\?|#|$)/i.test(t)) return t;
    var m = t.match(/^(https?:\/\/[^\/?#]+\/play\/[A-Za-z0-9_\-]+)\/?(?:\?[^#]*)?$/i);
    return m ? m[1] + '/index.m3u8' : t;
  }
  function playability(eps){
    var sc = 0;
    for(var i = 0; i < eps.length; i++){
      var us = eps[i].urls || [];
      for(var j = 0; j < us.length; j++){
        if(/\/share\//i.test(us[j])) sc -= 10;
        else if(/\.m3u8(\?|$)/i.test(us[j])) sc += 3;
        else sc += 1;
      }
    }
    return sc;
  }
  /* 多组 $$$ / 组内 # / 集名$地址 —— 与 server 侧同一套解析，避免两端入库结果不一样 */
  function parseEpisodes(v){
    var raw = String(v.vod_play_url || '');
    var best = null;
    var groups = raw.split('$$$');
    for(var g = 0; g < groups.length; g++){
      var eps = [];
      var segs = String(groups[g] || '').split('#');
      for(var s = 0; s < segs.length; s++){
        var seg = segs[s].trim();
        if(!seg) continue;
        var idx = seg.indexOf('$');
        var name = (idx >= 0 ? seg.slice(0, idx) : '').trim();
        var tail = idx >= 0 ? seg.slice(idx + 1) : seg;
        var urls = [];
        var parts = tail.split('$');
        for(var p = 0; p < parts.length && urls.length < 3; p++){
          var x = parts[p].trim();
          if(!/^https?:\/\//i.test(x)) continue;
          if(/\.(jpg|jpeg|png|gif|webp|html?|css|js|json|xml|txt)(\?|$)/i.test(x)) continue;
          var nu = normU(x);
          if(nu && urls.indexOf(nu) < 0) urls.push(nu);
        }
        if(!urls.length) continue;
        if(urls.length > 1){
          var playable = [], share = [];
          for(var q = 0; q < urls.length; q++){ (/\/share\//i.test(urls[q]) ? share : playable).push(urls[q]); }
          urls = playable.concat(share);
        }
        eps.push({ name: name.slice(0, 20) || ('第' + (eps.length + 1) + '集'), urls: urls });
        /* 1.7.170：300 → 2000，长综艺/长篇剧的分集不再被砍掉 */
        if(eps.length >= 2000) break;
      }
      if(eps.length){
        var sc = playability(eps);
        if(!best || sc > best.score || (sc === best.score && eps.length > best.eps.length)) best = { eps: eps, score: sc };
      }
    }
    if(!best) return { eps: [], urls: [] };
    return { eps: best.eps, urls: best.eps[0].urls.slice(0, 3) };
  }

  function hashId(s){
    var h = 5381;
    for(var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) & 0x7fffffff;
    return h.toString(36);
  }

  function itemOf(v){
    if(!v || typeof v !== 'object') return null;
    var title = String(v.vod_name || '').trim();
    if(!title) return null;
    var pe = parseEpisodes(v);
    if(!pe.eps.length) return null;
    var urls = pe.urls.slice(0, 3);
    if(!urls.length) return null;
    var labels = ['在线主源', '在线备源', '备用线路'];
    var srcs = [];
    for(var i = 0; i < urls.length; i++) srcs.push({ label: labels[i] || ('备用线路 ' + (i + 1)), url: urls[i] });
    var cat = catOf(v);
    var rawCat = String(v.type_name || '').slice(0, 24);
    var year = Number(String(v.vod_year || '').replace(/[^\d]/g, '')) || 0;
    var score = Number(v.vod_score) || 0;
    var out = {
      id: 'col_' + hashId(title + '|' + cat),
      title: title.slice(0, 24),
      subtitle: String(v.type_name || '端上采集').slice(0, 40),
      year: year || new Date().getFullYear(),
      rating: score > 0 ? Math.min(10, Math.round(score * 10) / 10) : 0,
      category: cat,
      /* 原生分类原样保留：站上有多少种就存多少种，不再压成 6 大类（种类不设上限） */
      catRaw: rawCat,
      tags: rawCat ? [rawCat] : [],
      desc: '端上自动采集入库，' + (pe.eps.length > 1 ? ('共 ' + pe.eps.length + ' 集') : (urls.length + ' 路')),
      cast: String(v.vod_actor || '').slice(0, 60),
      color: '#2A3550', accent: '#5B7BC4', own: false, origin: 'local-collect',
      sources: srcs
    };
    if(pe.eps.length > 1){ out.eps = pe.eps.slice(0, 2000); out.epsN = pe.eps.length; }
    var pic = String(v.vod_pic || v.vod_pic_thumb || '').trim();
    if(/^https?:\/\//i.test(pic)) out.cover = pic.slice(0, 400);
    return out;
  }

  /* ---------------- 站点清单：种子仓 + 用户自建仓 + 内置兜底 ---------------- */
  function apis(){
    var out = [], seen = {};
    function push(name, api){
      api = String(api || '').trim();
      if(!/^https?:\/\//i.test(api)) return;
      var k = api.replace(/\/+$/, '');
      if(seen[k]) return;
      seen[k] = 1;
      out.push({ name: String(name || '采集站').slice(0, 20), api: api });
    }
    try{
      if(window.SEED_WH_APIS && window.SEED_WH_APIS.length){
        for(var i = 0; i < window.SEED_WH_APIS.length; i++) push(window.SEED_WH_APIS[i][0], window.SEED_WH_APIS[i][1]);
      }
    }catch(e){}
    try{
      if(typeof whSitesMap === 'function'){
        var map = whSitesMap() || {};
        var ks = Object.keys(map);
        for(var m = 0; m < ks.length; m++){
          var rows = map[ks[m]] || [];
          for(var n = 0; n < rows.length; n++) push(rows[n].name, rows[n].api);
        }
      }
    }catch(e){}
    try{
      if(window.KH_COLLECT_APIS && window.KH_COLLECT_APIS.length){
        for(var z = 0; z < window.KH_COLLECT_APIS.length; z++){
          var a = window.KH_COLLECT_APIS[z];
          if(typeof a === 'string') push('自定义', a);
          else if(a) push(a.name, a.api);
        }
      }
    }catch(e){}
    return out;
  }

  function siteHeaders(site){
    var h = { 'User-Agent': UA, 'Accept': '*/*' };
    if(site && site.referer) h.Referer = String(site.referer);
    return h;
  }

  function getText(url, site, timeout){
    var f = (typeof window.khNetGet === 'function') ? window.khNetGet : null;
    if(!f) return Promise.reject(new Error('没有取网层'));
    return f(url, { headers: siteHeaders(site), timeout: timeout || 12000 });
  }

  var curTmo = 8000;
  function fetchPage(site, page){
    var api = site.api;
    var sep = api.indexOf('?') >= 0 ? '&' : '?';
    var url = api + sep + 'ac=videolist&pg=' + page;
    return getText(url, site, curTmo).then(function(txt){
      var data;
      try{ data = JSON.parse(txt); }catch(e){ throw new Error('不是合法 JSON'); }
      if(!data || typeof data !== 'object') throw new Error('接口返回为空');
      var list = Array.isArray(data.list) ? data.list : (Array.isArray(data.data) ? data.data : null);
      if(!list) throw new Error('结构异常（缺 list/data）');
      return list;
    });
  }

  function readStatus(){
    try{ return JSON.parse(localStorage.getItem(ST) || '{}') || {}; }catch(e){ return {}; }
  }
  function writeStatus(o){
    try{ localStorage.setItem(ST, JSON.stringify(o)); }catch(e){}
  }

  function mergeIntoLib(items){
    var cur = [];
    try{ cur = (typeof getRes === 'function') ? getRes() : []; }catch(e){ cur = []; }
    var have = {};
    for(var i = 0; i < cur.length; i++) have[String(cur[i].title) + '|' + String(cur[i].category)] = 1;
    var added = 0;
    for(var j = 0; j < items.length; j++){
      var it = items[j];
      var k = it.title + '|' + it.category;
      if(have[k]) continue;
      have[k] = 1;
      cur.push(it);
      try{ window.KH_LIB_BYID && (window.KH_LIB_BYID[it.id] = it); }catch(e){}
      added++;
    }
    if(!added) return 0;
    /* 采集条数不设上限：不再裁剪到 1200，写不下由 khSaveResList 按配额处理（只丢最旧的采集项，用户自建不动） */
    try{ khSaveResList(cur); }catch(e){ try{ setStore('kh_vod_res', cur); }catch(e2){} }
    return added;
  }

  /* 1.7.176：桌面端 / 局域网网页走本机服务采集。
     渲染进程直接 fetch 跨域采集站会被 CORS 挡掉，表现为「taopian 有 30 条、其它全是 Failed to fetch」；
     本机服务用 Node fetch 没有跨域限制，且与后台定时采集、后中枢脱机采集复用同一套采集器。 */
  function useServerCollector(){
    try{
      if(window.KHHap && typeof window.KHHap.netGet === 'function') return false;  /* 开鸿走原生 http 桥 */
      if(typeof window.khFetch !== 'function') return false;
      return /^https?:$/.test(String(location.protocol || ''));
    }catch(e){ return false; }
  }
  function runViaServer(opt){
    var cb = (typeof opt.onProgress === 'function') ? opt.onProgress : null;
    var t0 = Date.now();
    var body = {};
    if(opt.deep) body.pages = 0;
    else if(Number(opt.pages) > 0) body.pages = Number(opt.pages);
    /* 1.7.176b：立即采集（非深轮）不再顺带扫全部原生二级分类，否则每站几十个分类把候选灌到几千条，
       探活要十几分钟；需要补全长尾分类时走深轮（deep=true）。 */
    if(!opt.deep) body.nativeCats = false;
    function readSrv(){
      return window.khFetch('/api/vod/collect/status', { cache: 'no-store' }).then(function(r){ return r.json(); });
    }
    function paint(st){
      st = st || {};
      if(!cb) return;
      try{
        var probing = st.stage === '探活' && Number(st.probeTotal) > 0;
        cb({ phase: 'site', done: probing ? (st.probeDone || 0) : (st.sitesDone || 0), total: probing ? st.probeTotal : (st.sitesTotal || 0), totalItems: st.hits || 0,
          added: st.usable || 0, site: st.message || st.stage || '', ok: true,
          failed: (st.errors || []).length, elapsedMs: st.elapsedMs || 0, server: true });
      }catch(e){}
    }
    var start = window.khFetch('/api/vod/collect/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store'
    }).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(d){ return { status: r.status, data: d || {} }; });
    }).then(function(res){
      /* 409 = 已有任务在运行：不报错，直接接管进度条看它跑完 */
      if(res.status === 409 || (res.data && res.data.running)) return readSrv();
      if(!res.data || !res.data.ok) throw new Error((res.data && res.data.error) || '启动采集失败');
      return readSrv();
    });
    return start.then(function(first){
      first = first || {};
      paint(first);
      return new Promise(function(resolve){
        var last = first, timer = null, stopped = false, fails = 0;
        function finish(st){
          if(stopped) return;
          stopped = true;
          if(timer) clearTimeout(timer);
          st = st || last || {};
          var now = Date.now();
          var rec = readStatus() || {};
          /* 用服务端结果覆盖旧的跨域失败缓存，避免设置页继续挂一片 Failed to fetch 红字 */
          rec.at = st.finishedAt || now;
          rec.added = st.usable || 0;
          rec.lastTotal = st.hits || 0;
          rec.lastSites = st.sitesDone || 0;
          rec.ms = st.elapsedMs || (now - t0);
          rec.mode = 'server';
          rec.failedSites = (st.errors || []).length;
          rec.runs = Number(rec.runs || 0) + 1;
          rec.sites = {};
          rec.server = true;
          var errs = st.errors || [];
          for(var i = Math.max(0, errs.length - 6); i < errs.length; i++){
            var e = errs[i] || {};
            var key = e.site ? ('站点 ' + e.site) : '采集站';
            rec.sites[key] = { n: 0, fail: 1, err: e.zh || e.raw || '' };
          }
          writeStatus(rec);
          try{ if(typeof render === 'function') render(); }catch(e2){}
          resolve({ ok: true, cancelled: st.stage === '已取消', total: st.hits || 0, added: st.usable || 0,
            failedSites: rec.failedSites, sites: errs.map(function(x){ return { name: (x && x.site) || '', n: 0, err: (x && (x.zh || x.raw)) || '' }; }),
            ms: rec.ms, server: true });
        }
        function tick(){
          if(stopped) return;
          readSrv().then(function(st){
            last = st || last;
            paint(last);
            if(!last.running){ finish(last); return; }
            fails = 0;
            timer = setTimeout(tick, 1500);
          }).catch(function(){
            fails++;
            if(fails >= 20){ finish(last); return; }
            timer = setTimeout(tick, 2000);
          });
        }
        if(first.running === false){ finish(first); return; }
        timer = setTimeout(tick, 1200);
      });
    });
  }

  /* khCollectRun({maxSites, pages}) → Promise<{added, sites}> */
  window.khCollectRun = function(opt){
    opt = opt || {};
    if(useServerCollector()) return runViaServer(opt);
    /* 站点不设上限：默认把清单里的站全采一遍。
       快轮（默认）：每站只取第 1 页最新 20 条、8 秒超时、并发 6 —— 目标是几十秒补完新片；
       深轮（deep）：翻到底 + 15 秒超时 + 并发 4，慢但把老片库补全，每天跑一次。 */
    var deep = !!opt.deep;
    var maxSites = Number(opt.maxSites) > 0 ? Number(opt.maxSites) : 999;
    var pages = Number(opt.pages) > 0 ? Number(opt.pages) : (deep ? 0 : 1);
    curTmo = Number(opt.timeout) > 0 ? Number(opt.timeout) : (deep ? 15000 : 8000);
    var conc = Number(opt.concurrency) > 0 ? Number(opt.concurrency) : (deep ? 4 : 6);
    var t0 = Date.now();
    var list = apis();
    var st = readStatus();
    st.sites = st.sites || {};
    /* 失败过的站点往后排，连续失败的站这次直接跳过，省流量也省时间 */
    list.sort(function(a, b){
      var sa = st.sites[a.api] || {}, sb = st.sites[b.api] || {};
      return (Number(sb.fail || 0) - Number(sa.fail || 0));
    });
    var picked = [];
    for(var i = 0; i < list.length && picked.length < maxSites; i++){
      var rec = st.sites[list[i].api] || {};
      if(Number(rec.fail || 0) >= 3 && Date.now() - Number(rec.at || 0) < 12 * 3600 * 1000) continue;
      picked.push(list[i]);
    }
    var total = 0, done = 0, addedTotal = 0, failedSites = 0;
    CANCEL = false;
    var cb = (typeof opt.onProgress === 'function') ? opt.onProgress : null;
    function report(phase, site, ok){
      try{ if(cb) cb({ phase: phase, done: done, total: picked.length, added: addedTotal, totalItems: total, site: site || '', ok: !!ok, failed: failedSites, elapsedMs: Date.now() - t0, cancelled: CANCEL }); }catch(e){}
    }
    report('start', '', true);
    var results = [];

    function runOne(site){
      var got = [], err = '';
      var hardStop = 800;   /* 仅防死站无限翻页；正常站翻到空页就自然停 */
      function step(pg){
        if(CANCEL) return Promise.resolve();
        return fetchPage(site, pg).then(function(arr){
          var n = 0;
          for(var k = 0; k < arr.length; k++){
            var it = itemOf(arr[k]);
            if(it){ got.push(it); n++; }
          }
          var want = pages > 0 ? pages : hardStop;
          if(pg >= want) return;
          if(!arr.length) return;    /* 空页：到底 */
          if(!n) return;             /* 整页无可播条目：别继续翻 */
          return step(pg + 1);
        }).catch(function(e){ if(pg === 1) err = String(e && e.message || e); });
      }
      return step(1).then(function(){
        var rec = st.sites[site.api] || {};
        if(got.length){ rec.fail = 0; rec.ok = Date.now(); }
        else { rec.fail = Number(rec.fail || 0) + 1; }
        rec.at = Date.now();
        rec.n = got.length;
        rec.err = err.slice(0, 80);
        st.sites[site.api] = rec;
        results.push({ name: site.name, n: got.length, err: rec.err });
        return got;
      });
    }

    /* 并发 2：客户机性能参差，一次打满 4 个站容易把弱机拖卡 */
    var queue = picked.slice();
    function worker(){
      if(CANCEL) return Promise.resolve();
      var site = queue.shift();
      if(!site) return Promise.resolve();
      return runOne(site).then(function(got){
        total += got.length;
        done++;
        if(got.length){ var _ad = mergeIntoLib(got) || 0; addedTotal += _ad; } else failedSites++;
        report('site', site.name, got.length > 0);
        return worker();
      });
    }
    var workers = [];
    for(var w = 0; w < conc; w++) workers.push(worker());

    return Promise.all(workers).then(function(){
      var addedNow = addedTotal;
      st.added = addedNow;
      st.at = Date.now();
      st.ms = Date.now() - t0;
      st.mode = deep ? 'deep' : 'fast';
      st.cancelled = CANCEL;
      st.failedSites = failedSites;
      st.lastAdded = addedNow;
      if(deep) st.lastDeep = Date.now();
      st.runs = Number(st.runs || 0) + 1;
      st.lastTotal = total;
      st.lastSites = done;
      writeStatus(st);
      try{
        if(typeof toast === 'function') toast((CANCEL ? '采集已停止' : (deep ? '深轮采集完成' : '本机采集完成')) + '：候选 ' + total + ' 条 · 新入库 ' + addedNow + ' 部 · 失败 ' + failedSites + ' 站 · 用时 ' + Math.round(st.ms / 1000) + ' 秒');
        if(typeof render === 'function') render();
      }catch(e){}
      report(CANCEL ? 'cancelled' : 'done', '', true);
      return { ok: true, cancelled: CANCEL, total: total, sites: results, added: addedNow, failedSites: failedSites, ms: st.ms };
    });
  };

  window.khCollectCancel = function(){
    CANCEL = true;
    if(useServerCollector()){
      try{ window.khFetch('/api/vod/collect/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' }).catch(function(){}); }catch(e){}
    }
    return { ok: true };
  };
  window.khCollectErrText = errText;
  window.khCollectStatus = function(){
    var st = readStatus() || {};
    var out = { at: st.at || 0, runs: st.runs || 0, lastTotal: st.lastTotal || 0, added: st.added || 0, ms: st.ms || 0, mode: st.mode || '', server: !!st.server, sites: [] };
    var sites = st.sites || {};
    var ks = Object.keys(sites);
    for(var i = 0; i < ks.length; i++){
      out.sites.push({ api: ks[i], n: sites[ks[i]].n || 0, fail: sites[ks[i]].fail || 0, err: sites[ks[i]].err || '' });
    }
    return out;
  };

  /* 设置页展示：上次跑的时间 / 轮次 / 上轮候选数 / 各站点成败 */
  window.khCollectHtml = function(){
    var st = window.khCollectStatus ? window.khCollectStatus() : null;
    if(!st) return '<p class="platnote">采集模块未加载</p>';
    var on = autoOn();
    var when = '尚未跑过';
    if(st.at){
      try{
        var d = new Date(st.at), pad = function(n){ return n < 10 ? '0' + n : '' + n; };
        when = (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      }catch(e){ when = '未知'; }
    }
    var _esc = function(x){ try{ return (typeof esc === 'function') ? esc(x) : String(x); }catch(e){ return String(x); } };
    var html = '<p>端上自动采集：' + (on ? '已开启（快轮 3 小时 / 深轮 1 天）' : '已关闭') +
      (!on && st.server ? ' · 本机服务仍在自动采集（不受此开关影响）' : '') + ' · 上次：' + _esc(when) +
      ' · 累计 ' + st.runs + ' 轮 · ' + (st.server
        ? ('上轮命中 ' + st.lastTotal + ' 条 · 可用 ' + (st.added || 0) + ' 条')
        : ('上轮候选 ' + st.lastTotal + ' 条 · 新入库 ' + (st.added || 0) + ' 部')) +
      (st.ms ? (' · 用时 ' + Math.round(st.ms / 1000) + ' 秒（' + (st.mode === 'deep' ? '深轮' : (st.mode === 'server' ? '本机服务' : '快轮')) + '）') : '') + '</p>';
    if(st.sites.length){
      var rows = [];
      for(var i = 0; i < st.sites.length && i < 6; i++){
        var s = st.sites[i], host = '';
        try{ host = String(s.api || '').replace(/^https?:\/\//, '').split('/')[0]; }catch(e){ host = String(s.api || ''); }
        var isSrv = /^站点 /.test(String(s.api || ''));
        rows.push('<div class="platnote">· ' + _esc(isSrv ? s.api : host) + (isSrv ? '' : ('：' + s.n + ' 条')) +
          (s.fail ? (' · 连续失败 ' + s.fail + (s.err ? '（' + _esc(String(s.err).slice(0, 40)) + '）' : '')) : '') + '</div>');
      }
      html += rows.join('');
    }
    html += '<div style="margin:6px 0 2px"><button class="qbtn" data-act="collect-auto-toggle">' + (on ? '⏸ 关闭端上自动采集' : '▶ 开启端上自动采集') + '</button></div>';
    return html;
  };

  /* 自动跑：启动后 12 秒（避开首屏渲染高峰）跑一次，之后每 6 小时一次。
     桌面端默认不自动跑（本机 server 已经在采集，重复采只会浪费带宽），
     要看手动点设置页的「立即采集」或设置窗口开关 kh_collect_auto=1。 */
  function autoOn(){
    try{
      var v = getStore('kh_collect_auto', null);
      if(v === 0 || v === '0') return false;
      if(v === 1 || v === '1') return true;
    }catch(e){}
    return !!window.KH_HARMONY;
  }
  var AUTO_TIMERS = [];
  function clearAutoTimers(){
    for(var i = 0; i < AUTO_TIMERS.length; i++){
      try{ clearInterval(AUTO_TIMERS[i]); }catch(e){}
      try{ clearTimeout(AUTO_TIMERS[i]); }catch(e2){}
    }
    AUTO_TIMERS = [];
  }
  window.khCollectAutoOn = function(){ return autoOn(); };
  window.khCollectAuto = function(){
    if(!autoOn()) return false;
    if(AUTO_TIMERS.length) return true;   /* 已排过定时，避免重复定时 */
    /* 快轮：启动 12 秒后一次，之后每 3 小时一次（每站第 1 页，几十秒补完新片） */
    AUTO_TIMERS.push(setTimeout(function(){
      try{ window.khCollectRun({}); }catch(e){}
    }, 12000));
    AUTO_TIMERS.push(setInterval(function(){
      try{ window.khCollectRun({}); }catch(e){}
    }, 3 * 3600 * 1000));
    /* 深轮：超过 24 小时没跑过，启动 8 分钟后补一次（翻到底，把老片库补全） */
    try{
      var st = readStatus() || {};
      if(Date.now() - Number(st.lastDeep || 0) > 24 * 3600 * 1000){
        AUTO_TIMERS.push(setTimeout(function(){ try{ window.khCollectRun({ deep: true }); }catch(e){} }, 8 * 60 * 1000));
      }
    }catch(e){}
    AUTO_TIMERS.push(setInterval(function(){
      try{ window.khCollectRun({ deep: true }); }catch(e){}
    }, 24 * 3600 * 1000));
    return true;
  };
  /* 设置页开关：开=写入 kh_collect_auto=1 并立刻排定时 + 1.2 秒后跑一轮快轮；关=清掉所有定时 */
  window.khCollectSetAuto = function(on){
    on = !!on;
    try{ setStore('kh_collect_auto', on ? 1 : 0); }catch(e){}
    clearAutoTimers();
    if(on){
      window.khCollectAuto();
      AUTO_TIMERS.push(setTimeout(function(){ try{ window.khCollectRun({}); }catch(e){} }, 1200));
      return true;
    }
    return false;
  };
})();