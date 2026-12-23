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
  /* 1.7.195：与 server/vod-library.js 的 epNoOf 同口径，从分集名取集号 */
  function epNoOf(name){
    var s = String(name == null ? '' : name).trim();
    if(!s) return 0;
    var m = /第\s*(\d{1,4})\s*[集话期回]/.exec(s);
    if(m) return Number(m[1]) || 0;
    m = /(?:S\d{1,2})?E(?:P)?\s*\.?\s*(\d{1,4})/i.exec(s);
    if(m) return Number(m[1]) || 0;
    m = /(\d{1,4})/.exec(s);
    return m ? (Number(m[1]) || 0) : 0;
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
        /* 1.7.195：分集带集号（no），与中枢侧同口径。端上采集离线入库时也按集号对齐，
           某站缺一集不会让后面每集都错位。 */
        var _epN = name.slice(0, 20) || ('第' + (eps.length + 1) + '集');
        var _epNo = epNoOf(_epN) || (eps.length + 1);
        eps.push({ name: _epN, no: _epNo, urls: urls });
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
      /* 同一主机只保留一个入口：同站 /from/xxx、别名线路不再重复采 */
      var host = '';
      try{ host = api.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase(); }catch(e){}
      var k = host || api.replace(/\/+$/, '');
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
  var NATIVE_ST = 'kh_collect_native_v1';
  function fetchPage(site, page, typeId){
    var api = site.api;
    var sep = api.indexOf('?') >= 0 ? '&' : '?';
    var t = (typeId == null || typeId === '') ? '' : ('&t=' + encodeURIComponent(typeId));
    var url = api + sep + 'ac=videolist&pg=' + page + t;
    return getText(url, site, curTmo).then(function(txt){
      var data;
      try{ data = JSON.parse(txt); }catch(e){ throw new Error('不是合法 JSON'); }
      if(!data || typeof data !== 'object') throw new Error('接口返回为空');
      var list = Array.isArray(data.list) ? data.list : (Array.isArray(data.data) ? data.data : null);
      if(!list) throw new Error('结构异常（缺 list/data）');
      return { list: list, pagecount: Number(data.pagecount) || 0, total: Number(data.total) || 0 };
    });
  }
  var CLS_CACHE = {};
  function classListOf(site){
    if(CLS_CACHE[site.api]) return Promise.resolve(CLS_CACHE[site.api]);
    var sep = site.api.indexOf('?') >= 0 ? '&' : '?';
    return getText(site.api + sep + 'ac=list', site, curTmo).then(function(txt){
      var j; try{ j = JSON.parse(txt); }catch(e){ return []; }
      var arr = Array.isArray(j.class) ? j.class : ((j.data && Array.isArray(j.data.class)) ? j.data.class : []);
      var out = [];
      for(var i = 0; i < arr.length; i++){
        var id = arr[i] && arr[i].type_id != null ? String(arr[i].type_id) : '';
        var nm = arr[i] && arr[i].type_name ? String(arr[i].type_name) : '';
        if(id && nm) out.push({ id: id, name: nm });
      }
      CLS_CACHE[site.api] = out;
      return out;
    }).catch(function(){ return []; });
  }
  function readNativeCursor(){ try{ return JSON.parse(localStorage.getItem(NATIVE_ST) || '{}') || {}; }catch(e){ return {}; } }
  function writeNativeCursor(c){ try{ localStorage.setItem(NATIVE_ST, JSON.stringify(c)); }catch(e){} }

  /* 端上真实探活：与服务器 probeOne 同口径，清单必须合法、首分片/首字节必须真能取到。
     开鸿原生 netGetB64 支持 range，不会把整部大片拉下来；无二进制桥时仅探 m3u8 首分片。 */
  function khAbsUrl(u, base){ try{ return new URL(u, base).href; }catch(e){ return u; } }
  function probeOneUrl(u, site, tmo){
    if(/\.m3u8(\?|$)/i.test(u)){
      return getText(u, site, tmo).then(function(txt){
        if(String(txt).indexOf('#EXTM3U') < 0) throw new Error('不是合法 m3u8');
        if(/#EXT-X-STREAM-INF/i.test(txt)){
          var lines = String(txt).split(/\r?\n/), child = '';
          for(var i = 0; i < lines.length; i++){ var ln = lines[i].trim(); if(ln && ln.charAt(0) !== '#' && /\.m3u8(\?|$)/i.test(ln)){ child = ln; break; } }
          if(!child) throw new Error('master 清单没有子清单');
          return probeOneUrl(khAbsUrl(child, u), site, tmo);
        }
        var seg = '', pic = false, arr = String(txt).split(/\r?\n/);
        for(var j = 0; j < arr.length; j++){
          var l2 = arr[j].trim();
          if(!l2 || l2.charAt(0) === '#') continue;
          if(/\.(jpg|jpeg|png|webp|gif|bmp)(\?|$)/i.test(l2)){ pic = true; continue; }
          if(/\.(ts|m4s|aac|mp4)(\?|$)/i.test(l2)){ seg = l2; break; }
        }
        if(!seg){ if(pic) throw new Error('伪 m3u8（分片是图片）'); if(!/#EXTINF/i.test(txt)) throw new Error('空清单（没有分片）'); return true; }
        var su = khAbsUrl(seg, u);
        if(typeof window.khNetGetBin === 'function'){
          return window.khNetGetBin(su, { headers: siteHeaders(site), timeout: tmo, range: 'bytes=0-32767' }).then(function(b){ if(!b || !b.byteLength) throw new Error('首分片为空'); return true; });
        }
        return getText(su, site, tmo).then(function(t){ if(!String(t).length) throw new Error('首分片为空'); return true; });
      });
    }
    if(typeof window.khNetGetBin === 'function'){
      return window.khNetGetBin(u, { headers: siteHeaders(site), timeout: tmo, range: 'bytes=0-2047' }).then(function(b){ if(!b || !b.byteLength) throw new Error('空响应'); return true; });
    }
    return Promise.resolve(true);
  }
  function probeItem(it, site, tmo){
    var srcs = (it && it.sources) || [];
    var i = 0;
    function next(){
      if(i >= srcs.length) return Promise.resolve(false);
      var idx = i++;
      return probeOneUrl(srcs[idx].url, site, tmo).then(function(){
        if(idx > 0){
          var okSrc = srcs[idx];
          it.sources = [okSrc].concat(srcs.slice(0, idx), srcs.slice(idx + 1));
          try{ if(it.eps && it.eps[0] && it.eps[0].urls && it.eps[0].urls.indexOf(okSrc.url) > 0){ var eu = it.eps[0].urls.filter(function(x){ return x !== okSrc.url; }); it.eps[0].urls = [okSrc.url].concat(eu); } }catch(e){}
        }
        return true;
      }).catch(function(){ return next(); });
    }
    return next();
  }
  function probeBatch(items, site, tmo, limit){
    var out = [], idx = 0, active = 0;
    return new Promise(function(resolve){
      function pump(){
        if(idx >= items.length && active === 0){ resolve(out); return; }
        while(active < limit && idx < items.length){
          (function(it){
            active++;
            probeItem(it, site, tmo).then(function(ok){ if(ok) out.push(it); }, function(){}).then(function(){ active--; pump(); });
          })(items[idx++]);
        }
      }
      pump();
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

  /* khCollectRun({maxSites, pages, deep}) → Promise<{added, sites}> */
  window.khCollectRun = function(opt){
    opt = opt || {};
    if(useServerCollector()) return runViaServer(opt);
    /* 快轮/追新：每站最新 4 页，覆盖新剧/电影/动画/短剧/综艺/纪录片；
       深轮：最新 4 页 + 每站全部原生二级分类，每类 60 页/1200 条，按游标断点续采。 */
    var deep = !!opt.deep;
    var maxSites = Number(opt.maxSites) > 0 ? Number(opt.maxSites) : 999;
    var pages = Number(opt.pages) > 0 ? Number(opt.pages) : 4;
    curTmo = Number(opt.timeout) > 0 ? Number(opt.timeout) : (deep ? 15000 : 8000);
    var conc = Number(opt.concurrency) > 0 ? Number(opt.concurrency) : (deep ? 3 : 4);
    var NATIVE_PAGES_PER_RUN = 60, NATIVE_LIMIT_PER_CLASS = 1200;
    var budget = deep ? { left: 2400 } : { left: 0 };
    var nativeCursor = deep ? readNativeCursor() : null;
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
      var candidates = 0, addedSite = 0, err = '', buf = [];
      var flushChain = Promise.resolve(), pTmo = deep ? 7000 : 5000;
      function flushNow(batch){
        if(!batch.length) return Promise.resolve();
        return probeBatch(batch, site, pTmo, deep ? 5 : 6).then(function(good){
          var a = 0;
          try{ a = mergeIntoLib(good) || 0; }catch(e){}
          addedSite += a; addedTotal += a;
        });
      }
      function flush(){
        if(!buf.length) return flushChain;
        var batch = buf; buf = [];
        flushChain = flushChain.then(function(){ return flushNow(batch); }, function(){ return flushNow(batch); });
        return flushChain;
      }
      function takeList(arr){
        if(!arr || !arr.length) return 0;
        var n = 0;
        for(var k = 0; k < arr.length; k++){
          var it = itemOf(arr[k]);
          if(!it) continue;
          candidates++; n++; buf.push(it);
          if(buf.length >= 400) flush();
        }
        return n;
      }
      function takeBudget(){ if(!deep) return true; if(budget.left <= 0) return false; budget.left--; return true; }
      /* 最新列表（追新 / 深轮也先补最新页） */
      function scanMain(){
        var p = 1, limit = pages;
        function step(){
          if(CANCEL || p > limit || !takeBudget()) return Promise.resolve();
          return fetchPage(site, p, null).then(function(res){
            var arr = res.list || [];
            takeList(arr);
            if(!arr.length) return;
            if(res.pagecount && p >= res.pagecount) return;
            p++;
            return step();
          }).catch(function(e){ if(p === 1) err = String((e && e.message) || e); });
        }
        return step();
      }
      /* 深轮：按站点分类表逐类请求，游标记录下一页，直到该分类 pagecount 翻完 */
      function scanNative(){
        if(!deep || CANCEL) return Promise.resolve();
        return classListOf(site).then(function(cls){
          if(!cls.length) return;
          var chain = Promise.resolve();
          for(var ci = 0; ci < cls.length; ci++){
            (function(c){
              chain = chain.then(function(){
                if(CANCEL || budget.left <= 0) return;
                var ck = site.api + '|' + c.id;
                var cur = nativeCursor[ck] || {};
                if(cur.done) return;
                var start = Math.max(1, Number(cur.p) || 1);
                var end = start + NATIVE_PAGES_PER_RUN - 1;
                var p = start, n = 0, nextPage = start, finished = false;
                function stepClass(){
                  if(CANCEL || n >= NATIVE_LIMIT_PER_CLASS || p > end || budget.left <= 0) return Promise.resolve();
                  budget.left--;
                  return fetchPage(site, p, c.id).then(function(res){
                    var arr = res.list || [];
                    if(!arr.length){ finished = true; nextPage = p; return; }
                    n += takeList(arr);
                    nextPage = p + 1;
                    if(res.pagecount && p >= res.pagecount){ finished = true; return; }
                    if(n >= NATIVE_LIMIT_PER_CLASS) return;
                    p++;
                    return stepClass();
                  }).catch(function(){ nextPage = p; });
                }
                return stepClass().then(function(){
                  nativeCursor[ck] = finished ? { done: true, p: nextPage, at: Date.now() } : { p: nextPage, at: Date.now() };
                  writeNativeCursor(nativeCursor);
                });
              });
            })(cls[ci]);
          }
          return chain;
        });
      }
      return scanMain().then(scanNative).then(function(){
        return flush();
      }).then(function(){
        var rec = st.sites[site.api] || {};
        if(candidates){ rec.fail = 0; rec.ok = Date.now(); }
        else { rec.fail = Number(rec.fail || 0) + 1; }
        rec.at = Date.now();
        rec.n = candidates;
        rec.err = err.slice(0, 80);
        st.sites[site.api] = rec;
        results.push({ name: site.name, n: candidates, added: addedSite, err: rec.err });
        return { candidates: candidates, added: addedSite };
      });
    }

    /* 并发受控：客户机性能参差，一次打满容易把弱机拖卡 */
    var queue = picked.slice();
    function worker(){
      if(CANCEL) return Promise.resolve();
      var site = queue.shift();
      if(!site) return Promise.resolve();
      return runOne(site).then(function(r){
        total += r.candidates;
        done++;
        if(!r.candidates) failedSites++;
        report('site', site.name, r.candidates > 0);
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
        if(typeof toast === 'function') toast((CANCEL ? '采集已停止' : (deep ? '深轮采集完成' : '追新完成')) + '：候选 ' + total + ' 条 · 新入库 ' + addedNow + ' 部 · 失败 ' + failedSites + ' 站 · 用时 ' + Math.round(st.ms / 1000) + ' 秒');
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
    var html = '<p>端上自动采集：' + (on ? '已开启（追新 3 小时 / 全量深采 1 天）' : '已关闭') +
      (!on && st.server ? ' · 本机服务仍在自动采集（不受此开关影响）' : '') + ' · 上次：' + _esc(when) +
      ' · 累计 ' + st.runs + ' 轮 · ' + (st.server
        ? ('上轮命中 ' + st.lastTotal + ' 条 · 可用 ' + (st.added || 0) + ' 条')
        : ('上轮候选 ' + st.lastTotal + ' 条 · 新入库 ' + (st.added || 0) + ' 部')) +
      (st.ms ? (' · 用时 ' + Math.round(st.ms / 1000) + ' 秒（' + (st.mode === 'deep' ? '全量深采' : (st.mode === 'server' ? '本机服务' : '追新')) + '）') : '') + '</p>';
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
    /* 追新：启动 12 秒后一次，之后每 3 小时一次（每站最新 4 页，覆盖全部品类新上架片） */
    AUTO_TIMERS.push(setTimeout(function(){
      try{ window.khCollectRun({}); }catch(e){}
    }, 12000));
    AUTO_TIMERS.push(setInterval(function(){
      try{ window.khCollectRun({}); }catch(e){}
    }, 3 * 3600 * 1000));
    /* 全量深采：超过 24 小时没跑过，启动 8 分钟后补一次（全部分类断点续采，每类 60 页/1200 条） */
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