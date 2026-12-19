/* 鸿汇影 · 1.7.160 客户版热补丁 win-160-fix3（Web 层，不改版本号 / 不动原生壳）
   ---------------------------------------------------------------
   修三处客户可感知缺陷：
   1) 问题中心 → 播放诊断：HLS 一条以前用原生 <video src=m3u8> 测，Electron/Chromium 不支持原生 HLS，
      必然「超时 12 秒」误报。改为与播放器同一套 hls.js（KaihongHls.ensure + MSE）按清单解析判成败。
   2) 客户纯净版「远程收集」没预置地址：ISSUE_REMOTE_DEFAULT 是相对路径 /api/report，旧判定只认绝对
      http(s) 地址 → 客户版拿到空地址，「立即上报」提示「请先填写远程收集地址」/ 后台循环 Failed to fetch。
      桌面端按同源补成 location.origin + '/api/report'（本机内嵌中枢，实测可用）。
   3) 环境自检「版本」停在升级前（取自中枢 release 缓存）：改为优先取页面 KH_APP_VERSION；
      已存自检版本与当前不一致时，首启自动重跑一次。
   幂等：重复应用只会覆盖成同一份实现；任何一步异常都不影响页面其它功能（调用处仍有 try/catch）。 */
(function () {
  function _usable(u) { return (typeof u === 'string' && /^https?:\/\//i.test(u)); }

  /* ============ 1) 远程收集默认地址：桌面端同源绝对化 ============ */
  function _defaultIssueUrl() {
    var d = (typeof window.ISSUE_REMOTE_DEFAULT === 'string') ? window.ISSUE_REMOTE_DEFAULT : '/api/report';
    if (/^https?:\/\//i.test(d)) return d;
    if (d.charAt(0) !== '/') return '';
    if (window.KH_DESKTOP) {
      try { if (/^https?:$/i.test(location.protocol)) return String(location.origin).replace(/\/+$/, '') + d; } catch (e) {}
    }
    return window.KH_UI_CLEAN ? '' : d;
  }
  window.issueRemoteCfg = function issueRemoteCfg() {
    var key = window.ISSUE_REMOTE_KEY || 'kh_issue_remote_v1';
    var c = (typeof getStore === 'function') ? getStore(key, null) : null;
    if (!c || typeof c !== 'object') c = {};
    return {
      /* 与源码同口径：默认开启（客户纯净版也是，用户点关闭才 enabled=false）；商店变体默认关 */
      enabled: window.KH_STORE ? (c.enabled === true && !window.KH_LIMITED) : (c.enabled !== false),
      url: _usable(c.url) ? c.url
        : (window.KH_STORE ? ''
          : (typeof window.KH_REPORT_HUB === 'string' && /^https?:\/\//i.test(window.KH_REPORT_HUB)) ? window.KH_REPORT_HUB
            : _defaultIssueUrl()),
      lastAt: c.lastAt || 0, sent: c.sent || 0, fails: c.fails || 0,
      err: typeof c.err === 'string' ? c.err : ''
    };
  };

  /* ============ 2) 环境自检：版本取 KH_APP_VERSION；版本变了自动重跑 ============ */
  function _selfCheck() {
    var svc = window.KH_SERVICE || {};
    var rel = svc.release || {};
    var ver = String(window.KH_APP_VERSION || '') || String(rel.versionName || '');
    var r = { at: Date.now(), ua: (navigator.userAgent || ''), ver: ver, build: (svc.hubBuildId || svc.buildId || ''), desktop: false, env: null, storage: null, hub: null };
    try {
      var k = 'kh_probe_' + Date.now();
      localStorage.setItem(k, '1'); localStorage.removeItem(k);
      r.storage = { ok: true };
    } catch (e) { r.storage = { ok: false, msg: (e && e.message) || 'localStorage 不可用' }; }
    setStore('kh_selfcheck', r); setStore('kh_selfcheck_at', r.at);
    if (window.khEnvInfo && window.khEnvInfo.get) {
      r.desktop = true;
      try {
        window.khEnvInfo.get().then(function (info) {
          r.env = info || {};
          setStore('kh_selfcheck', r);
          if (state.view === 'issues') render();
        }).catch(function (e) {
          r.env = { error: 'env-info 调用失败：' + ((e && e.message) || '未知') };
          setStore('kh_selfcheck', r);
          if (state.view === 'issues') render();
        });
      } catch (e) { r.env = { error: 'env-info 调用异常' }; setStore('kh_selfcheck', r); }
    }
    try { if (typeof window.khHubProbe === 'function') window.khHubProbe(r); } catch (e) {}
    return r;
  }
  window.khSelfCheck = function khSelfCheck() { return _selfCheck(); };
  window.khFirstCheck = function khFirstCheck() {
    if (getStore('kh_selfcheck_at', 0)) {
      try {
        var sc = getStore('kh_selfcheck', null), cur = String(window.KH_APP_VERSION || '');
        if (sc && cur && sc.ver && String(sc.ver) !== cur) _selfCheck();
      } catch (e) {}
      return;
    }
    try { _selfCheck(); } catch (e) {}
  };

  /* ============ 3) 播放诊断：HLS 改走 hls.js（MSE），不再用原生 <video src=m3u8> ============ */
  window.khDiagRun = function khDiagRun() {
    var streams = (typeof DIAG_STREAMS !== 'undefined' && DIAG_STREAMS) ? DIAG_STREAMS : (window.DIAG_STREAMS || []);
    if (!streams.length) { toast('诊断流清单缺失'); return; }
    var out = [], ua = (navigator.userAgent || ''), i = 0;
    toast('开始诊断：逐条试播，最长 12 秒一条');
    function paint() {
      if (state.view === 'issues') render();
      var el = document.getElementById('khDiagOut');
      if (el) el.textContent = '正在诊断 ' + out.length + ' / ' + streams.length + ' …';
    }
    function done() {
      var rec = { at: Date.now(), ua: ua, ver: ((window.KH_SERVICE && window.KH_SERVICE.release && window.KH_SERVICE.release.versionName) || window.KH_APP_VERSION || ''), items: out };
      setStore('kh_diag_last', rec);
      if (state.view === 'issues') render();
      var bad = out.filter(function (x) { return !x.ok; }).length;
      toast('诊断完成：' + (out.length - bad) + ' 条可加载 · ' + bad + ' 条失败，可点「复制诊断结果」带走');
    }
    function step() {
      if (i >= streams.length) { done(); return; }
      var st = streams[i];
      var v = document.createElement('video');
      var rec = { id: st.id, label: st.label, url: st.url, ok: false, code: null, msg: '', rs: null, ns: null, ms: 0 };
      var t0 = Date.now(), finished = false, timer = null, hls = null;
      v.muted = true; v.preload = 'metadata'; v.setAttribute('playsinline', '');
      v.style.position = 'absolute'; v.style.width = '1px'; v.style.height = '1px'; v.style.opacity = '0'; v.style.pointerEvents = 'none';
      try { document.body.appendChild(v); } catch (e) {}
      function fin(ok, msg) {
        if (finished) return;
        finished = true;
        if (timer) { clearTimeout(timer); timer = null; }
        rec.ok = ok; rec.msg = msg || ''; rec.ms = Date.now() - t0;
        try { rec.rs = v.readyState; rec.ns = v.networkState; } catch (e) {}
        try { if (v.error) rec.code = v.error.code; } catch (e) {}
        try { if (hls) { hls.destroy(); hls = null; } } catch (e) {}
        try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
        try { if (v.parentNode) v.parentNode.removeChild(v); } catch (e) {}
        out.push(rec); paint(); i++; setTimeout(step, 250);
      }
      var isHls = st.id === 'hls_h264' || /\.m3u8(\?|#|$)/i.test(String(st.url || ''));
      function runNative() {
        v.addEventListener('loadedmetadata', function () { fin(true, '元数据已加载'); });
        v.addEventListener('canplay', function () { if (!finished) fin(true, '可开始播放'); });
        v.addEventListener('error', function () {
          var c = 0;
          try { c = v.error ? v.error.code : 0; } catch (e) {}
          fin(false, c ? ('媒体错误 code ' + c) : '媒体错误（无 code）');
        });
        try { v.src = st.url; v.load(); } catch (e) { fin(false, '设置 src 失败'); }
      }
      timer = setTimeout(function () { fin(false, '超时 12 秒'); }, 12000);
      if (isHls && window.KaihongHls && typeof window.KaihongHls.ensure === 'function') {
        window.KaihongHls.ensure(function (ready) {
          if (finished) return;
          if (!ready || !window.Hls || !window.Hls.isSupported()) {
            if (v.canPlayType && v.canPlayType('application/vnd.apple.mpegurl')) { runNative(); return; }
            fin(false, 'HLS 组件不可用（hls.js 未加载），无法测分片流');
            return;
          }
          try {
            hls = new window.Hls({ maxBufferLength: 4 });
            hls.on(window.Hls.Events.MANIFEST_PARSED, function () { fin(true, '清单已解析（hls.js · MSE）'); });
            hls.on(window.Hls.Events.ERROR, function (ev, data) {
              if (data && data.fatal) { fin(false, 'HLS 致命错误：' + String((data && (data.details || data.type)) || '未知')); }
            });
            hls.loadSource(st.url);
            hls.attachMedia(v);
          } catch (e) { fin(false, 'hls.js 初始化失败：' + ((e && e.message) || e)); }
        });
        return;
      }
      runNative();
    }
    step();
  };

  /* 应用即生效：页面首启的 khFirstCheck 定时（DOMContentLoaded + 400ms）早于热补丁到位（加载后 1500ms），
     所以补丁落地时立刻按「已存自检版本 vs 当前版本」补跑一次，不等下次启动。 */
  try { window.khFirstCheck(); } catch (e) {}
})();