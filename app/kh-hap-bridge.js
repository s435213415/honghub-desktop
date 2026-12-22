/* 设备端（HAP / ArkWeb）能力桥补齐
   桌面端有 11 类本机能力桥，设备端原先只有方向 / 返回 / 设备信息，
   导致下载队列、系统通知、环境信息在设备上点开只会提示「当前环境不支持」。
   这里用原生代理 KHHap（Index.ets 的 HapBridge）补上能真正落地的这几类，
   并把同步代理结果包装成网页需要的 Promise 契约，业务代码不需要分支。

   仍然接不通、也不假装接通的（受系统权限或没有真机联调）：
     DLNA 组播投屏、开机自启、全局媒体键、本机文件直读、HAP 静默安装
   这几项前端继续走既有「当前环境不支持」的降级文案。
*/
(function () {
  var ua = navigator.userAgent || '';
  var isHap = /ArkWeb|OpenHarmony|Kaihong/i.test(ua);
  if (!isHap) { return; }
  window.KH_HARMONY = true;

  function P(v) { return Promise.resolve(v); }
  function parse(s, d) {
    try { var o = JSON.parse(s); return o === null || o === undefined ? d : o; } catch (e) { return d; }
  }
  function has(name) {
    return !!(window.KHHap && typeof window.KHHap[name] === 'function');
  }

  /* 下载事件：原生下载任务通过 __KH_DL_EVT 推 add / progress / done / failed。
     网页侧除了直接订阅，还会用 khDl.on(cb) 拿整份队列快照（与桌面 same contract），
     这里把高频 progress 合并成 200ms 一次列表刷新，避免每帧读一遍列表。 */
  var dlSubs = [];
  var dlTimer = 0;
  function pushView() {
    dlTimer = 0;
    if (!dlSubs.length || !window.khDl) { return; }
    window.khDl.list().then(function (v) {
      for (var i = 0; i < dlSubs.length; i++) {
        try { dlSubs[i](v); } catch (e) { /* 单个订阅异常不影响其它 */ }
      }
    }).catch(function () {});
  }
  window.__KH_DL_EVT = function (evt) {
    if (dlSubs.length && !dlTimer) { dlTimer = setTimeout(pushView, 200); }
  };

  /* 环境信息：khEnvInfo.get() */
  if (!window.khEnvInfo) {
    window.khEnvInfo = {
      get: function () {
        if (!has('getEnv')) { return P({ platform: 'harmony' }); }
        return P(parse(window.KHHap.getEnv(), { platform: 'harmony' }));
      }
    };
  }

  /* 外部打开：复用 KaihongBridge.openExternal（系统浏览器），失败交回前端回退应用内浏览 */
  if (!window.khExternal) {
    window.khExternal = {
      open: function (url) {
        var ok = false;
        try {
          if (window.KaihongBridge && typeof window.KaihongBridge.openExternal === 'function') {
            ok = !!window.KaihongBridge.openExternal(String(url || ''));
          }
        } catch (e) { ok = false; }
        return P({ ok: ok });
      },
      /* 设备端「用外部播放器打开」：startAbility + video/* 交给系统视频应用（系统自己弹选择器）。
         返回 false 时由前端如实提示，不假装成功。 */
      play: function (url, mime) {
        var ok = false;
        try {
          if (window.KaihongBridge && typeof window.KaihongBridge.openVideo === 'function') {
            ok = !!window.KaihongBridge.openVideo(String(url || ''), String(mime || 'video/*'));
          }
        } catch (e) { ok = false; }
        return P({ ok: ok, via: 'system-player', reason: ok ? '' : '系统里没有能打开该片源的播放器（或未获授权）' });
      }
    };
  }

  /* 系统通知：khNotify.send(title, body) */
  if (!window.khNotify) {
    window.khNotify = {
      send: function (title, body) {
        if (!has('notify')) { return P({ ok: false, reason: '当前设备没有通知桥' }); }
        return P(parse(window.KHHap.notify(String(title || ''), String(body || '')), {}));
      }
    };
  }

  /* 下载队列：与桌面 khDl 同名同形状（list 返回 {items:[...]}） */
  if (!window.khDl && has('dlList')) {
    window.khDl = {
      list: function () { return P(parse(window.KHHap.dlList(), { items: [] })); },
      add: function (arg) {
        return P(parse(window.KHHap.dlAdd(JSON.stringify(arg || {})), { ok: false, reason: '设备端未响应' }));
      },
      remove: function (id) { return P(parse(window.KHHap.dlRemove(String(id)), { ok: false })); },
      clear: function (which) { return P(parse(window.KHHap.dlClear(String(which || 'finished')), { ok: false })); },
      pause: function () { return P({ ok: false, reason: '设备端暂不支持暂停单个任务' }); },
      resume: function () { return P({ ok: false, reason: '设备端暂不支持断点续传' }); },
      opt: function () { return P({ ok: true, conc: 1, limitKB: 0, reason: '设备端串行下载' }); },
      reveal: function () { return P(parse(window.KHHap.dlReveal(), { ok: false })); },
      /* 与桌面 khDl.on 同语义：订阅后先推一次全量队列，之后有进度就推快照 */
      on: function (cb) {
        if (typeof cb !== 'function') { return function () {}; }
        dlSubs.push(cb);
        var self = this;
        setTimeout(function () { self.list().then(function (v) { cb(v); }).catch(function () {}); }, 0);
        return function () {
          var i = dlSubs.indexOf(cb);
          if (i >= 0) { dlSubs.splice(i, 1); }
        };
      }
    };
  }
  /* 文件导出 / 导入：原生 saveText / openText 只同步返回 {ok,id}，结果经 __KH_FILE_EVT
     回推（选文件、写盘、读盘都要等用户操作）。这里包装成 Promise，前端照桌面同一套写法用。
     用户可能在文件管理器里停留很久，所以不做短超时打断，只在 3 分钟无响应时收口。 */
  var fileWait = {};
  window.__KH_FILE_EVT = function (evt) {
    try {
      if (!evt) { return; }
      var cb = fileWait[evt.id];
      if (cb) {
        delete fileWait[evt.id];
        cb(evt);
      }
    } catch (e) { /* 单个回调异常不影响其它 */ }
  };
  function callFile(method, a, b) {
    return new Promise(function (resolve) {
      if (!has(method)) { resolve({ ok: false, reason: '当前设备没有文件桥' }); return; }
      var done = false;
      function finish(v) { if (!done) { done = true; resolve(v); } }
      var id = 0;
      try {
        var r = parse(window.KHHap[method](a, b), null);
        if (!r || !r.ok) { finish({ ok: false, reason: (r && r.reason) || '文件桥调用失败' }); return; }
        id = r.id;
      } catch (e) {
        finish({ ok: false, reason: (e && e.message) || String(e) });
        return;
      }
      fileWait[id] = function (evt) {
        finish({
          ok: !!evt.ok, reason: evt.reason || '', path: evt.path || '',
          text: evt.text || '', name: evt.name || ''
        });
      };
      setTimeout(function () {
        if (fileWait[id]) { delete fileWait[id]; }
        finish({ ok: false, reason: '没有收到系统文件选择结果（可能被系统拦下或已超时）' });
      }, 180000);
    });
  }
  window.khFile = {
    saveText: function (name, text) { return callFile('saveText', String(name || 'honghub.txt'), String(text || '')); },
    openText: function (accept) { return callFile('openText', String(accept || '.json'), ''); }
  };
  /* 本机视频：前端 khOpenLocalVideo / khScanLibrary 依赖 window.khLocalFile.pick / scanDir，
     设备端此前没实现，商店首页两个主按钮只能提示「仅桌面版可用」。
     原生 pickVideo / pickVideos 同步返回 {ok,id}，结果经 __KH_LOCAL_EVT 回推。 */
  var localWait = {};
  window.__KH_LOCAL_EVT = function (evt) {
    try {
      if (!evt) { return; }
      var cb = localWait[evt.id];
      if (cb) { delete localWait[evt.id]; cb(evt); }
    } catch (e) { /* 单个回调异常不影响其它 */ }
  };
  function callLocal(method) {
    return new Promise(function (resolve) {
      if (!has(method)) { resolve({ ok: false, reason: '当前设备没有本机文件桥' }); return; }
      var done = false;
      function finish(v) { if (!done) { done = true; resolve(v); } }
      var id = 0;
      try {
        var r = parse(window.KHHap[method](), null);
        if (!r || !r.ok) { finish({ ok: false, reason: (r && r.reason) || '本机文件桥调用失败' }); return; }
        id = r.id;
      } catch (e) {
        finish({ ok: false, reason: (e && e.message) || String(e) });
        return;
      }
      localWait[id] = function (evt) {
        finish({
          ok: !!evt.ok, canceled: evt.reason === '已取消', reason: evt.reason || '',
          path: evt.path || '', url: evt.url || '', name: evt.name || '',
          items: (evt.items && evt.items.length) ? evt.items : []
        });
      };
      setTimeout(function () {
        if (localWait[id]) { delete localWait[id]; }
        finish({ ok: false, reason: '没有收到系统文件选择结果（可能被系统拦下或已超时）' });
      }, 180000);
    });
  }
  window.khLocalFile = {
    pick: function () { return callLocal('pickVideo'); },
    scanDir: function () { return callLocal('pickVideos'); }
  };

  /* F07 DLNA 投屏：原生侧做 SSDP 发现 + AVTransport 推送，网页侧包成与桌面 khCast 同形的 Promise。
     detect 同步探测；discover / cast 原生异步办事，结果经 __KH_CAST_EVT 按事件类型收口。 */
  var castWait = {};
  window.__KH_CAST_EVT = function (evt) {
    try {
      if (!evt) { return; }
      var cb = castWait[evt.type];
      if (cb) { delete castWait[evt.type]; cb(evt); }
    } catch (e) { /* 单个回调异常不影响其它 */ }
  };
  function callCastWait(type, method, arg, timeout) {
    return new Promise(function (resolve) {
      if (!has(method)) { resolve({ ok: false, reason: '当前设备没有投屏桥' }); return; }
      var done = false;
      function finish(v) { if (!done) { done = true; resolve(v); } }
      var r = null;
      try {
        r = parse(window.KHHap[method](arg), null);
      } catch (e) {
        finish({ ok: false, reason: (e && e.message) || String(e) });
        return;
      }
      if (!r || !r.ok) { finish({ ok: false, reason: (r && r.reason) || '投屏桥调用失败' }); return; }
      castWait[type] = function (evt) {
        finish(evt);
      };
      setTimeout(function () {
        if (castWait[type]) { delete castWait[type]; }
        finish({ ok: false, reason: '投屏响应超时（设备未回包）' });
      }, timeout || 8000);
    });
  }
  window.khCast = {
    detect: function () {
      if (!has('castDetect')) { return P({ supported: false, reason: '当前设备没有投屏桥' }); }
      return P(parse(window.KHHap.castDetect(), { supported: false }));
    },
    discover: function (opt) {
      var t = (opt && opt.timeout) || 3200;
      return callCastWait('discover', 'castDiscover', String(t), Math.max(t + 2000, 6000));
    },
    cast: function (arg) {
      return callCastWait('cast', 'castCast', JSON.stringify(arg || {}), 8000);
    }
  };

  /* 局域网自动发现：原生侧往 UDP 18787 广播 'HONGHUB?'，中枢单播回地址清单，
     结果经 __KH_HUB_EVT 按事件收口。用途：设备端换网 / 首装不用手填 IP。 */
  var hubWait = null;
  window.__KH_HUB_EVT = function (evt) {
    try {
      if (!evt) { return; }
      var cb = hubWait;
      hubWait = null;
      if (cb) { cb(evt); }
    } catch (e) { /* 单个回调异常不影响其它 */ }
  };
  window.khHubScan = {
    supported: has('hubScan'),
    scan: function (timeoutMs) {
      return new Promise(function (resolve) {
        if (!has('hubScan')) { resolve({ ok: false, reason: '当前设备没有发现桥' }); return; }
        var t = Math.max(800, Math.min(5000, Number(timeoutMs) || 2000));
        var r = null;
        try {
          r = parse(window.KHHap.hubScan(String(t)), null);
        } catch (e) {
          resolve({ ok: false, reason: (e && e.message) || String(e) });
          return;
        }
        if (!r || !r.ok) { resolve({ ok: false, reason: (r && r.reason) || '发现桥调用失败' }); return; }
        hubWait = function (evt) { resolve(evt); };
        setTimeout(function () {
          if (hubWait) { hubWait = null; resolve({ ok: false, reason: '发现超时（设备未回包）' }); }
        }, t + 2000);
      });
    }
  };

  /* 中枢广播会带一串地址（局域网 192.168.x、Tailscale 100.x、虚拟网卡 172.x 都在里面），
     以前直接取 urls[0]，设备常常拿到自己根本连不上的 Tailscale 地址→首装报 Failed to fetch。
     现在把候选地址逐个探 /health，谁真通就用谁；同网段的 192.168/10/172.16-31 优先。 */
  function khHubUrlLooksLan(u) {
    try {
      var h = new URL(u).hostname;
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) { return false; }
      var p = h.split('.').map(Number);
      if (p[0] === 192 && p[1] === 168) { return true; }
      if (p[0] === 10) { return true; }
      if (p[0] === 172 && p[1] >= 16 && p[1] <= 31 && !(p[1] === 17 && p[2] === 0)) { return true; }
      return false;
    } catch (e) { return false; }
  }
  window.khPickHubUrl = function (urls, timeoutMs) {
    return new Promise(function (resolve) {
      var list = [];
      (urls || []).forEach(function (u) {
        u = String(u || '').replace(/\/+$/, '');
        if (/^https?:\/\//i.test(u) && list.indexOf(u) < 0) { list.push(u); }
      });
      if (!list.length) { resolve(''); return; }
      var t = Math.max(700, Math.min(4000, Number(timeoutMs) || 1800));
      var done = false, pending = list.length, best = '';
      /* 探测全失败时的兜底：优先同网段地址，其次第一个 */
      function fallback() {
        for (var i = 0; i < list.length; i++) { if (khHubUrlLooksLan(list[i])) { return list[i]; } }
        return list[0];
      }
      function finish(u) { if (done) { return; } done = true; resolve(u || fallback()); }
      list.forEach(function (u) {
        var ctl = null;
        try { ctl = new AbortController(); } catch (e) { ctl = null; }
        var timer = setTimeout(function () { try { if (ctl) { ctl.abort(); } } catch (e) {} }, t);
        var p;
        try {
          p = fetch(u + '/health', { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
        } catch (e) {
          clearTimeout(timer);
          if (--pending <= 0) { finish(best); }
          return;
        }
        p.then(function (r) { return (r && r.ok) ? r.json() : null; }).then(function (d) {
          clearTimeout(timer);
          if (d && d.ok) {
            var lan = khHubUrlLooksLan(u);
            if (!best || (lan && !khHubUrlLooksLan(best))) { best = u; }
            if (lan) { finish(u); return; }
          }
          if (--pending <= 0) { finish(best); }
        }).catch(function () {
          clearTimeout(timer);
          if (--pending <= 0) { finish(best); }
        });
      });
    });
  };
  window._khHubUrlLooksLan = khHubUrlLooksLan;

  /* 首启没人填过地址时自动找一次：找到就写 khHub（设备端读这个键）并重载。
     找不到保持静默——不能因为没开中枢就弹一堆红字。 */
  setTimeout(function () {
    try {
      var known = '';
      try { known = String(window.KH_HUB || localStorage.getItem('khHub') || ''); } catch (e) {}
      if (known || !has('hubScan')) { return; }
      window.khHubScan.scan(2000).then(function (r) {
        if (!r || !r.ok || !r.hubs || !r.hubs.length) { return; }
        var cand = [];
        r.hubs.forEach(function (h) { (h && h.urls || []).forEach(function (x) { cand.push(x); }); });
        return window.khPickHubUrl(cand, 1800).then(function (u) {
          if (!u) { return; }
          try { localStorage.setItem('khHub', u); } catch (e) {}
          try { if (typeof khLog === 'function') { khLog('INFO', 'discover', '自动发现中枢 ' + u); } } catch (e) {}
          try { if (typeof toast === 'function') { toast('已自动找到中枢：' + u); } } catch (e) {}
          setTimeout(function () { try { location.reload(); } catch (e) {} }, 1200);
        });
      }).catch(function () {});
    } catch (e) {}
  }, 3000);

  /* 中枢换 IP 自愈：家里路由器 DHCP 一换地址，客户机就永久「连不上中枢」，
     只能手动重填。这里每 30 秒探一次 /health，连续两次失败就重新扫局域网，
     找到新地址自动切过去并重载页面。带冷却，避免扫描风暴。 */
  (function khHubSelfHeal() {
    var fails = 0, busy = false, lastTry = 0;
    function currentHub() {
      try { return String(window.KH_HUB || localStorage.getItem('khHub') || '').replace(/\/+$/, ''); } catch (e) { return ''; }
    }
    function heal() {
      if (busy) { return; }
      if (Date.now() - lastTry < 60000) { return; }
      if (!has('hubScan')) { return; }
      busy = true; lastTry = Date.now();
      window.khHubScan.scan(2200).then(function (r) {
        if (!r || !r.ok || !r.hubs || !r.hubs.length) { return null; }
        var cand = [];
        r.hubs.forEach(function (h) { (h && h.urls || []).forEach(function (x) { cand.push(x); }); });
        return window.khPickHubUrl(cand, 1800).then(function (u) {
          if (!u || u === currentHub()) { return; }
          try { localStorage.setItem('khHub', u); } catch (e) { }
          try { if (typeof khLog === 'function') { khLog('INFO', 'hub-heal', '中枢地址自动切换到 ' + u); } } catch (e) { }
          try { if (typeof toast === 'function') { toast('中枢地址已变更，正在切换到 ' + u); } } catch (e) { }
          setTimeout(function () { try { location.reload(); } catch (e) { } }, 1200);
        });
      }).catch(function () { }).then(function () { busy = false; });
    }
    setInterval(function () {
      var hub = currentHub();
      if (!hub || !/^https?:\/\//i.test(hub)) { return; }
      var ctl = null;
      try { ctl = new AbortController(); } catch (e) { }
      var timer = setTimeout(function () { try { ctl && ctl.abort(); } catch (e) { } }, 4000);
      fetch(hub + '/health', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
        .then(function (r) { clearTimeout(timer); if (r && r.ok) { fails = 0; } else { fails++; } })
        .catch(function () { clearTimeout(timer); fails++; })
        .then(function () { if (fails >= 2) { fails = 0; heal(); } });
    }, 30000);
  })();

  /* F12 局域网收文件：原生起本机 HTTP 上传页；start 返回访问地址，收到文件经订阅回调推送。 */
  var uploadReady = null;
  var uploadSubs = [];
  window.__KH_UPLOAD_EVT = function (evt) {
    try {
      if (!evt) { return; }
      if (evt.type === 'upload-ready' && uploadReady) {
        var cb = uploadReady; uploadReady = null; cb(evt);
      } else if (evt.type === 'upload-file') {
        for (var i = 0; i < uploadSubs.length; i++) {
          try { uploadSubs[i](evt); } catch (e) { }
        }
      }
    } catch (e) { }
  };
  window.khUpload = {
    start: function () {
      return new Promise(function (resolve) {
        if (!has('uploadStart')) { resolve({ ok: false, reason: '当前设备没有收文件桥' }); return; }
        var r = parse(window.KHHap.uploadStart(), null);
        if (!r || !r.ok) { resolve({ ok: false, reason: (r && r.reason) || '上传服务启动失败' }); return; }
        uploadReady = function (evt) { resolve(evt); };
        setTimeout(function () {
          if (uploadReady) { uploadReady = null; }
          resolve({ ok: false, reason: '上传服务地址获取超时' });
        }, 6000);
      });
    },
    stop: function () {
      if (!has('uploadStop')) { return P({ ok: false }); }
      try { window.KHHap.uploadStop(); } catch (e) { }
      return P({ ok: true });
    },
    onReceive: function (cb) {
      if (typeof cb !== 'function') { return function () { }; }
      uploadSubs.push(cb);
      return function () {
        var i = uploadSubs.indexOf(cb);
        if (i >= 0) { uploadSubs.splice(i, 1); }
      };
    }
  };

  /* ===== 设备端诊断日志（第十二轮）=====
     桌面端 window.khDiag 由主进程提供：日志落 userData、exportPack 直接打包到桌面。
     设备端没有主进程，这里补同形能力，让设置页「📦 导出诊断包」和播放报障在 HAP 上也能用：
       - info()：沙箱日志路径 / 字节数 / 上次是否异常退出
       - append(level, tag, msg)：写原生 app.log（512KB 轮转）
       - exportPack({issues,state})：拼环境 + 版本 + 问题队列 + 日志尾部，
         经系统文件选择器（khFile.saveText）落到用户选的目录，默认就是「下载」。
     不假装上传：只有真的写盘成功（拿到 path）才回 ok:true。 */
  var diagCache = null;
  function diagInfo() {
    if (diagCache) { return diagCache; }
    diagCache = has('diagInfo') ? parse(window.KHHap.diagInfo(), {}) : {};
    /* 页面启动逻辑（kh-app.js）读 window.KH_LAST_CRASH 提示"上次非正常退出"，这里接上原生判定 */
    if (diagCache && diagCache.crashLast) {
      window.KH_LAST_CRASH = { kind: '上次未正常关闭', detail: String(diagCache.crashLast) };
    }
    return diagCache;
  }
  function pad2(n) { return n < 10 ? ('0' + n) : String(n); }
  function diagName() {
    var d = new Date();
    return '鸿汇影诊断_' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' +
      pad2(d.getHours()) + pad2(d.getMinutes()) + '.txt';
  }
  function diagTail(maxChars) {
    if (!has('diagRead')) { return ''; }
    try {
      var r = parse(window.KHHap.diagRead(String(maxChars || 20000)), {});
      return String(r.text || '');
    } catch (e) { return ''; }
  }
  /* 硬解探测结果（同步，带 3 秒内存缓存）：同一次诊断里多次取只问原生一次 */
  var hwCache = null;
  var hwCacheAt = 0;
  function khHwDec(force) {
    var now = Date.now();
    if (!force && hwCache && (now - hwCacheAt) < 3000) { return hwCache; }
    if (!has('hwDec')) { return null; }
    try {
      var r = parse(window.KHHap.hwDec(), null);
      if (r && r.verdict) { hwCache = r; hwCacheAt = now; return r; }
    } catch (e) { }
    return null;
  }

  /* 1.7.148：诊断文本只拼一次，导出到文件（exportPack）与直接回传中枢（report）共用，
     避免两条路径出的内容不一样、排查时对不上。 */
  function buildDiagText(arg) {
    var di = diagInfo();
    var env = {};
    try { env = has('getEnv') ? parse(window.KHHap.getEnv(), {}) : {}; } catch (e) { env = {}; }
    var L = [];
    L.push('鸿汇影 · 设备端诊断包');
    L.push('生成时间：' + new Date().toString());
    L.push('');
    L.push('== 环境 ==');
    L.push('平台：鸿蒙 HAP（ArkWeb）');
    for (var k in env) {
      if (Object.prototype.hasOwnProperty.call(env, k)) { L.push(k + '：' + env[k]); }
    }
    L.push('页面版本：' + (window.KH_PKG_VER || window.KH_APP_VER || '(未上报)'));
    L.push('UA：' + (navigator.userAgent || ''));
    L.push('HREF：' + (location && location.href ? location.href : ''));
    L.push('');
    /* 1.7.149：硬解底座探测。播放失败时最先要回答的问题就是"是源不行还是这台解不了"，
       以前诊断包里只有 UA，看不出来。结论放正文，节点明细跟在后面供深挖。 */
    var hw = khHwDec();
    if (hw) {
      L.push('== 解码能力 ==');
      L.push('结论：' + String(hw.verdict || 'unknown') + ' · ' + String(hw.reason || ''));
      /* 1.7.192：HEVC 单独一行。客户报「这部片黑屏」时先看这行，能分清是编码编不了还是源坏了。 */
      if (hw.hevc) { L.push('HEVC：' + String(hw.hevc) + (hw.hevcNote ? ' · ' + String(hw.hevcNote) : '')); }
      var nd = hw.nodes || {};
      var nk = [];
      for (var n in nd) { if (Object.prototype.hasOwnProperty.call(nd, n)) { nk.push(n + '=' + nd[n]); } }
      if (nk.length) { L.push('节点：' + nk.join(' · ')); }
      L.push('');
    }
    L.push('== 日志落点 ==');
    L.push('沙箱目录：' + (di.dir || '(不可用)'));
    L.push('日志文件：' + (di.logPath || '(不可用)') + '  ·  ' + (di.logSize || 0) + ' B / 上限 ' + (di.maxBytes || 0) + ' B');
    L.push('上次未正常关闭：' + (di.crashLast || '无'));
    L.push('');
    if (arg && arg.state) {
      L.push('== 页面状态 ==');
      for (var s in arg.state) {
        if (Object.prototype.hasOwnProperty.call(arg.state, s)) { L.push(s + '：' + arg.state[s]); }
      }
      L.push('');
    }
    var issues = (arg && arg.issues) || [];
    if (issues.length) {
      /* 问题队列按「码 + 文本」聚合：设备上 boot-* 这类重复条目能攒到几百条，
         原样罗列会把诊断包撑成噪音，聚合后一行一个类别、后面跟次数。
         文本里的数字先归一成 #——"已记录问题 518 次 / 520 次"其实是同一类，
         不归一就会聚成几十条看起来各不相同的行。 */
      var aggMap = {};
      var aggList = [];
      for (var i = 0; i < issues.length; i++) {
        var it = issues[i] || {};
        var title = String(it.title || it.msg || it.text || it.detail || it.reason || it.name || '')
          .replace(/\s+/g, ' ').slice(0, 140);
        var code = String(it.code || '');
        var key = code + '|' + title.replace(/\d+/g, '#');
        if (!aggMap[key]) {
          aggMap[key] = { 'code': code, 'title': title, 'n': 0, 'at': '' };
          aggList.push(aggMap[key]);
        } else if (title) {
          aggMap[key].title = title;
        }
        aggMap[key].n += 1;
        if (it.at) { aggMap[key].at = String(it.at); }
      }
      L.push('== 问题队列（原始 ' + issues.length + ' 条 · 聚合 ' + aggList.length + ' 类）==');
      for (var j = 0; j < aggList.length; j++) {
        var g = aggList[j];
        L.push((j + 1) + '. ' + (g.title || '(无标题)') +
          (g.code ? (' · 码 ' + g.code) : '') +
          ' ×' + g.n + (g.at ? (' · ' + g.at) : ''));
      }
      L.push('');
    }
    L.push('== 运行日志（末尾 24KB）==');
    L.push(diagTail(24 * 1024));
    return L.join('\n');
  }

  /* 设备端回传队列：HAP 没有文件系统兜底，用 localStorage 攒最近 3 条，连上中枢就补传 */
  var HAP_DIAG_QUEUE = 'kh_diag_pending';
  function hapQueueRead() {
    try { var a = JSON.parse(localStorage.getItem(HAP_DIAG_QUEUE) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
  }
  function hapQueueWrite(a) { try { localStorage.setItem(HAP_DIAG_QUEUE, JSON.stringify((a || []).slice(-3))); } catch (e) {} }
  /* 只读诊断令牌：设备清数据/新装后没有主口令，靠它把诊断送出去（中枢只放行「写诊断」） */
  function hapDiagKey(hub, force) {
    var k = '';
    try { k = window.KH_DIAG_KEY || localStorage.getItem('kh_diag_key') || ''; } catch (e) {}
    if (k && !force) { return Promise.resolve(k); }
    return window.fetch(hub + '/health', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) {
        var kk = (d && d.diagKey) || '';
        if (kk) { try { localStorage.setItem('kh_diag_key', kk); } catch (e) {} }
        return kk;
      }).catch(function () { return ''; });
  }
  function hapPostDiag(hub, body) {
    if (!window.fetch) { return Promise.reject(new Error('当前环境没有网络能力')); }
    return hapDiagKey(hub).then(function (key) {
      var h = { 'Content-Type': 'application/json' };
      if (key) { h['x-kh-diag-key'] = key; }
      return window.fetch(hub + '/api/diag/text', { method: 'POST', headers: h, body: JSON.stringify(body) });
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) { return { ok: true, file: j.file, bytes: j.bytes }; }
      if (j && /口令|token|401/i.test(String(j.error || ''))) { try { localStorage.removeItem('kh_diag_key'); } catch (e) {} }
      throw new Error((j && (j.error || j.reason)) || '中枢拒收');
    });
  }
  /* 补传：一条一条来，失败的原样留在队列里，不覆盖丢数据 */
  function hapFlushQueue(hub) {
    var list = hapQueueRead();
    if (!list.length || !hub) { return Promise.resolve({ ok: true, sent: 0 }); }
    var sent = 0;
    var keep = [];
    var chain = Promise.resolve();
    list.forEach(function (body) {
      chain = chain.then(function () {
        return hapPostDiag(hub, body).then(function () { sent += 1; }).catch(function () { keep.push(body); });
      });
    });
    return chain.then(function () { hapQueueWrite(keep); return { ok: true, sent: sent, left: keep.length }; });
  }

  if (!window.khDiag) {
    window.khDiag = {
      info: function () { return P(diagInfo()); },
      append: function (level, tag, msg) {
        if (!has('diagAppend')) { return P({ ok: false, reason: '当前设备没有诊断桥' }); }
        try {
          return P(parse(window.KHHap.diagAppend(String(level || 'INFO'), String(tag || 'web'), String(msg || '')), { ok: false }));
        } catch (e) { return P({ ok: false, reason: (e && e.message) || String(e) }); }
      },
      /* 1.7.148：内容构建统一走 buildDiagText，导文件与直接回传不会分成两套 */
      exportPack: function (arg) {
        var text = buildDiagText(arg);
        var bytes = text.length;
        return window.khFile.saveText(diagName(), text).then(function (r) {
          if (r && r.ok) {
            return { ok: true, file: (r.path || r.name || diagName()), bytes: bytes };
          }
          return { ok: false, error: (r && r.reason) || '未保存（可能已取消）' };
        });
      },
      /* 直接回传中枢：设备端打不了 zip，走 /api/diag/text 发纯文本；
         中枢不在线就先入本地队列，下一次 report/启动补传时自动补上。 */
      report: function (arg) {
        var hub = '';
        try { hub = String(window.KH_HUB || '').replace(/\/+$/, ''); } catch (e) { hub = ''; }
        var text = buildDiagText(arg);
        var env = {};
        try { env = has('getEnv') ? parse(window.KHHap.getEnv(), {}) : {}; } catch (e) { env = {}; }
        var dev = '';
        try {
          dev = (window.KH_DEVICE && window.KH_DEVICE.id) ||
            (window.khDevice && window.khDevice.id) ||
            localStorage.getItem('kh_device_id') || '';
        } catch (e) { dev = ''; }
        if (!dev) {
          /* 设备 id 取不到时用机型 + 序列号拼一个稳定值，至少能按机器归堆 */
          dev = 'hap-' + String(env.serial || env.sn || env.deviceName || env.model || 'device');
        }
        var body = {
          deviceId: dev,
          version: String(window.KH_PKG_VER || window.KH_APP_VER || ''),
          arch: String(env.abi || env.arch || 'harmony'),
          text: text
        };
        if (!hub) {
          hapQueueWrite(hapQueueRead().concat([body]));
          return P({ ok: false, error: '还没有中枢地址（先连接中枢再回传）', queued: true });
        }
        /* 顺手把积压的补传掉，失败也不影响本条 */
        hapFlushQueue(hub);
        return hapPostDiag(hub, body).then(function (r) {
          return { ok: true, file: r.file, bytes: r.bytes };
        }, function (e) {
          hapQueueWrite(hapQueueRead().concat([body]));
          return { ok: false, error: (e && e.message) || '回传失败', queued: true };
        });
      },
      /* 给页面自己看的状态：还剩几条没传出去 */
      queue: function () { return P({ ok: true, pending: hapQueueRead().length }); },
      /* 1.7.149：解码能力一句话结论，页面在设置页/报障页可直接展示 */
      hwdec: function () {
        var r = khHwDec(false);
        return P(r || { verdict: 'unknown', reason: '当前环境没有解码探测桥' });
      }
    };
  }

  /* 页面日志接入原生：错误/警告走 console 与全局异常钩子写入 app.log。
     频繁报错会刷爆设备存储，所以同一句 3 秒内只写一次、每分钟最多 80 行。 */
  var logSeen = {};
  var logWinStart = 0;
  var logWinCount = 0;
  function logToNative(level, tag, msg) {
    try {
      if (!window.khDiag || typeof window.khDiag.append !== 'function') { return; }
      var s = String(msg || '').replace(/\s+/g, ' ').slice(0, 300);
      if (!s) { return; }
      var key = level + '|' + tag + '|' + s;
      var now = Date.now();
      if (logSeen[key] && now - logSeen[key] < 3000) { return; }
      logSeen[key] = now;
      if (now - logWinStart > 60000) { logWinStart = now; logWinCount = 0; }
      if (logWinCount >= 80) { return; }
      logWinCount++;
      window.khDiag.append(level, tag, s);
    } catch (e) { }
  }
  window.__khLogToNative = logToNative;
  try {
    var ce = console.error;
    var cw = console.warn;
    console.error = function () {
      try { logToNative('ERROR', 'console', Array.prototype.join.call(arguments, ' ')); } catch (e) { }
      return ce.apply(console, arguments);
    };
    console.warn = function () {
      try { logToNative('WARN', 'console', Array.prototype.join.call(arguments, ' ')); } catch (e) { }
      return cw.apply(console, arguments);
    };
    window.addEventListener('error', function (ev) {
      var m = (ev && ev.message) ? ev.message : 'script error';
      var where = (ev && ev.filename) ? (ev.filename + ':' + (ev.lineno || 0)) : '';
      logToNative('ERROR', 'js', m + (where ? (' @' + where) : ''));
    });
    if (window.addEventListener) {
      window.addEventListener('unhandledrejection', function (ev) {
        var r = ev && ev.reason;
        var nm = String((r && r.name) || '');
        var msg = String((r && (r.message || r)) || 'unhandled rejection');
        /* 1.7.138：播放器时序噪音按 INFO 记，不按 ERROR 记——AbortError 是
           play() 被 pause()/切源打断的正常时序，记成 ERROR 会让诊断包看起来像播放坏了。 */
        if (nm === 'AbortError' || nm === 'NotAllowedError' ||
            /play\(\) request was interrupted|The play\(\) request/i.test(msg)) {
          logToNative('INFO', 'promise', msg.slice(0, 200));
          return;
        }
        logToNative('ERROR', 'promise', msg);
      });
    }
    /* 启动留一条基线：版本 + 上次是否异常退出，方便对时间线。
     Web 组件在本机会把首页加载两轮（首屏自愈重载），每次都是新的 JS 上下文，
     所以用 sessionStorage 记住"这轮会话已经写过"，避免日志里两条同样的 web ready。 */
    setTimeout(function () {
      try {
        if (window.sessionStorage && sessionStorage.getItem('kh_boot_logged') === '1') { return; }
        if (window.sessionStorage) { sessionStorage.setItem('kh_boot_logged', '1'); }
      } catch (e) { }
      var di = diagInfo();
      logToNative('INFO', 'boot', 'web ready · v' + (window.KH_PKG_VER || '?') +
        ' · 上次未正常关闭：' + (di && di.crashLast ? '是' : '否'));
      /* 1.7.171（#66）诊断：确认原生取网桥是否注入成功，决定 HLS 能否走原生转发 */
      try {
        logToNative('INFO', 'cap', '桥 netGet=' + (window.KHHap ? typeof window.KHHap.netGet : 'noKHHap') +
          ' netGetB64=' + (window.KHHap ? typeof window.KHHap.netGetB64 : '-') +
          ' khNetGet=' + typeof window.khNetGet + ' khNetGetBin=' + typeof window.khNetGetBin);
      } catch (eCap) { }
    }, 1500);
  } catch (e) { }
})();
