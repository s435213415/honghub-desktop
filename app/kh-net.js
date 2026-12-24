/* 1.7.167 统一取网层（开鸿脱中枢采集的地基）
   开鸿 ArkWeb 里直接 fetch 采集站会被 CORS / Referer 校验挡掉，连响应体都拿不到，
   所以优先走原生 http 桥（KHHap.netGet，结果经 __KH_NET_EVT 异步回推）；
   桌面端 / 浏览器没有这个桥，自动回落到 fetch。
   只做 GET 文本：不缓存、不改写、不落盘，调用方自己决定怎么解析。 */
(function(){
  var pending = {}, seq = 0;

  window.__KH_NET_EVT = function(d){
    if(!d || !d.id) return;
    var p = pending[d.id];
    if(!p) return;
    delete pending[d.id];
    if(p.timer) clearTimeout(p.timer);
    if(d.error || !(Number(d.code) >= 200 && Number(d.code) < 400)){
      p.reject(new Error(String(d.error || ('HTTP ' + d.code))));
      return;
    }
    p.resolve(String(d.body == null ? '' : d.body));
  };

  function hasNative(){
    try{ return !!(window.KHHap && typeof window.KHHap.netGet === 'function'); }catch(e){ return false; }
  }

  function nativeGet(url, opt){
    var b = window.KHHap;
    var id = 'j' + (++seq);
    return new Promise(function(resolve, reject){
      pending[id] = { resolve: resolve, reject: reject, timer: 0 };
      pending[id].timer = setTimeout(function(){
        if(pending[id]){ delete pending[id]; reject(new Error('timeout')); }
      }, (opt.timeout || 12000) + 3000);
      try{
        b.netGet(JSON.stringify({
          url: url, headers: opt.headers || {}, timeout: opt.timeout || 12000, id: id
        }));
      }catch(e){
        if(pending[id]){ clearTimeout(pending[id].timer); delete pending[id]; }
        reject(e);
      }
    });
  }

  function fetchGet(url, opt){
    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var t = setTimeout(function(){ try{ ctl && ctl.abort(); }catch(e){} }, opt.timeout || 12000);
    var init = { headers: opt.headers || {}, redirect: 'follow', cache: 'no-store' };
    if(ctl) init.signal = ctl.signal;
    return fetch(url, init).then(function(r){
      clearTimeout(t);
      if(!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).catch(function(e){ clearTimeout(t); throw e; });
  }

  function once(url, opt){
    return hasNative() ? nativeGet(url, opt) : fetchGet(url, opt);
  }

  /* khNetGet(url, {headers, timeout}) → Promise<string>
     一次重试：采集站偶发 502/限流很常见，客户端不该因此整轮放弃。 */
  window.khNetGet = function(url, opt){
    opt = opt || {};
    return once(url, opt).catch(function(e1){
      /* 超时不重试：死站重试一次要多等一整个超时，采集一轮会被几个死站拖住 */
      if(e1 && /timeout|timed out|abort/i.test(String(e1.message || e1))) throw e1;
      return new Promise(function(r){ setTimeout(r, 700); }).then(function(){
        return once(url, opt).catch(function(e2){ throw (e2 || e1); });
      });
    });
  };
  window.khNetIsNative = hasNative;

  /* ===== 1.7.171（维护项 #66）：二进制取网（直播分片） =====
     原生侧 netGetB64 拉 ARRAY_BUFFER → base64 分块回推，这里拼回 ArrayBuffer。
     只给 hls.js 自定义 loader 用：开鸿端没中枢时代理不通，又不允许直连（CORS），
     这条桥等价于"端内转发"，播放器照常走 hls.js。 */
  var binPending = {}, binSeq = 0;

  function binFail(id, err){
    var p = binPending[id];
    if(!p) return;
    delete binPending[id];
    if(p.timer) clearTimeout(p.timer);
    p.reject(err);
  }

  window.__KH_NET_BIN_EVT = function(d){
    if(!d || !d.id) return;
    var p = binPending[d.id];
    if(!p) return;
    if(d.error || !(Number(d.code) >= 200 && Number(d.code) < 400)){
      binFail(d.id, new Error(String(d.error || ('HTTP ' + d.code))));
      return;
    }
    p.chunks = [];
    p.size = 0;
  };
  window.__KH_NET_BIN_CHUNK = function(id, seg){
    var p = binPending[id];
    if(!p) return;
    if(!p.chunks) p.chunks = [];
    p.chunks.push(String(seg || ''));
    p.size += String(seg || '').length;
    /* 1.7.210：阈值跟原生 maxLimit(16MB) 对齐。base64 是 4/3 膨胀，16MB 原始≈21.3MB 字符。
       原来的 7MB 会把 5MB 以上的分片直接判死——直播码率一高整片就拉不下来，
       而原生那边当时还会静默截断到 4MB，两边一起把问题盖住了。 */
    if(p.size > 22 * 1024 * 1024){ binFail(id, new Error('分片超过 16MB，已放弃')); }
  };
  window.__KH_NET_BIN_END = function(id){
    var p = binPending[id];
    if(!p) return;
    delete binPending[id];
    if(p.timer) clearTimeout(p.timer);
    try{
      var b64 = (p.chunks || []).join('');
      var bin = atob(b64);
      var len = bin.length;
      var u8 = new Uint8Array(len);
      for(var i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
      p.resolve(u8.buffer);
    }catch(e){ p.reject(new Error('解码分片失败：' + (e && e.message || e))); }
  };

  function hasNativeBin(){
    try{ return !!(window.KHHap && typeof window.KHHap.netGetB64 === 'function'); }catch(e){ return false; }
  }

  /* khNetGetBin(url, {headers, timeout, range}) → Promise<ArrayBuffer> */
  window.khNetGetBin = function(url, opt){
    opt = opt || {};
    if(!hasNativeBin()) return Promise.reject(new Error('当前环境没有二进制取网桥'));
    var id = 'B' + (++binSeq);
    return new Promise(function(resolve, reject){
      binPending[id] = { resolve: resolve, reject: reject, chunks: [], size: 0, timer: 0 };
      binPending[id].timer = setTimeout(function(){
        binFail(id, new Error('timeout'));
      }, (opt.timeout || 20000) + 5000);
      try{
        window.KHHap.netGetB64(JSON.stringify({
          url: url, headers: opt.headers || {}, timeout: opt.timeout || 20000,
          range: opt.range || '', id: id
        }));
      }catch(e){
        binFail(id, e);
      }
    });
  };
  window.khNetIsNativeBin = hasNativeBin;
})();