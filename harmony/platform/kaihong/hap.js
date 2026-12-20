
/* ===================== 深开鸿 KaihongOS / OpenHarmony 端适配 ===================== */
(function () {
  if (!window.KH_HARMONY) return;
  window.__KH_DIAG_ALLOW = __KH_DIAG_ALLOW__;   /* 正式包 false / 调试包（KH_DIAG=1）true */
  var KH_HUB_DEFAULT = '__KH_HUB_DEFAULT__';
  var KH_HUB_CANDIDATES = __KH_HUB_CANDIDATES__;   // 构建时写入的本机所有可达地址
  /* 1.7.170：把候选地址暴露到 window。真机实测「检查更新」只试了 1 个地址（就是 KH_HUB），
     中枢一关机/换 IP 就必然「连不上发布服务器」；khReleaseBases() 读的是 window.KH_HUB_CANDIDATES，
     这里不暴露它等于永远只有一条路。公网兜底取候选里的第一个 https。 */
  try {
    window.KH_HUB_CANDIDATES = KH_HUB_CANDIDATES || [];
    if (!window.KH_HUB_PUBLIC) {
      for (var _ci = 0; _ci < (KH_HUB_CANDIDATES || []).length; _ci++) {
        if (/^https:\/\//i.test(String(KH_HUB_CANDIDATES[_ci] || ''))) { window.KH_HUB_PUBLIC = KH_HUB_CANDIDATES[_ci]; break; }
      }
    }
  } catch (eCand) {}
  function cleanHub(u) {
    return String(u || '').trim().replace(/^["'\s]+|["'\s]+$/g, '').replace(/\/+$/, '');
  }
  var KH_HUB = (function () {
    /* 地址存两处：运维条写 khHub，页面设置页写 kh_hub_url。任一被清空时另一个仍能顶住，
       不会静默回落到构建注入的 127.0.0.1（曾出现“改完地址、一存口令又变回本机”）。
       设备上回环地址等于没地址：只有 hdc 反向转发时才通，换台机器立刻失效。
       所以 127/localhost 一律当空处理，交给自动发现去找局域网中枢。 */
    function loop(u) { return /^https?:\/\/(127\.|localhost|\[::1\])/i.test(String(u || '')); }
    try {
      var a = cleanHub(localStorage.getItem('khHub')), b = cleanHub(localStorage.getItem('kh_hub_url'));
      var v = (a || b || cleanHub(KH_HUB_DEFAULT));
      return loop(v) ? '' : v;
    } catch (e) {
      var d0 = cleanHub(KH_HUB_DEFAULT);
      return loop(d0) ? '' : d0;
    }
  })();
  window.KH_HUB = KH_HUB;   // 暴露当前中枢绝对地址，供 dev 变体拼接 /admin 等面板链接
  // 始终跟随操作系统（桌面中枢）版本：本机版本基线在首次成功同步时锁定为中枢当前版本，
  // 之后只有中枢发布「更高」版本才提示更新；重装后基线随 OS 版本自动对齐。
  var khSynced = false;
  /* 本机版本号 = 包内构建注入值（kh-app.js 的 var KH_APP_CODE），这里绝对不要清零、
     也不要用中枢版本回写：以前用 localStorage.khFollowedCode 覆盖它，重装后基线停在
     旧值（如 #1000235），1.7.122 的机器会一直误报「发现新版本」。本机版本必须由包决定。 */
  var KH_BUILD_CODE = Number(window.KH_APP_CODE || 0) || 0;
  if (!KH_BUILD_CODE) { try { KH_BUILD_CODE = Number(__KH_BUILD_CODE__) || 0; } catch (e) { KH_BUILD_CODE = 0; } }

  /* 口令键统一：设置页写 kh_access_token（kh-core 的 khFetch 读它），
     老顶栏写 khHubToken（本层读它）。两边各写各的会互相看不见，
     所以这里双读双写，任何一个入口存的口令都立刻对全端生效。 */
  function khAccessToken() {
    try { return localStorage.getItem('kh_access_token') || localStorage.getItem('khHubToken') || ''; }
    catch (e) { return ''; }
  }
  function khSetAccessToken(v) {
    try {
      if (v) { localStorage.setItem('kh_access_token', v); localStorage.setItem('khHubToken', v); }
      else { localStorage.removeItem('kh_access_token'); localStorage.removeItem('khHubToken'); }
    } catch (e) {}
  }
  window.khSetAccessToken = khSetAccessToken;
  function khHeaders(o) {
    o = o || {}; var t = khAccessToken();
    if (t) {
      var h = o.headers;
      if (!h || typeof h !== 'object' || typeof h.append !== 'function') {
        o.headers = Object.assign({}, (h && typeof h === 'object') ? h : {}, { 'X-KH-Access-Token': t });
      }
    }
    return o;
  }
  // 让 /api/* 请求自动路由到桌面中枢（hub）；可选口令随请求自动带上
  try {
    var _f = window.fetch ? window.fetch.bind(window) : null;
    if (_f) {
      window.fetch = function (u, o) {
        o = khHeaders(o);
        if (typeof u === 'string' && u.indexOf('/api/') === 0 && KH_HUB) {
          u = KH_HUB + u; o = o || {}; o.mode = 'cors';
        }
        return _f(u, o);
      };
    }
  } catch (e) {}

  /* 中枢自动发现：IP 变了也能自己找回来。
     候选 = 上次成功地址 + 构建注入的本机所有 IP + 中枢 /health 下发的地址缓存 + 回环，
     并行探测 /health 且校验应用标识，命中即切换并记住；全部失败则保留原地址、不阻塞页面。 */
  function khHubList() {
    var out = [], seen = {}, tail = [];
    function loop(u) { return /^https?:\/\/(127\.|localhost|\[::1\])/i.test(String(u || '')); }
    function add(u, allowLoop) {
      if (!u) return; u = cleanHub(u);
      if (!/^https?:\/\//i.test(u) || seen[u]) return;
      /* 回环排到最后：只有前面所有局域网地址都探不通才试它（hdc 转发场景）。
         以前 KH_HUB_DEFAULT 若是 127.0.0.1，会排在候选地址前面，直接把设备焊在回环上。 */
      if (loop(u) && !allowLoop) { if (tail.indexOf(u) < 0) tail.push(u); return; }
      seen[u] = 1; out.push(u);
    }
    try { add(localStorage.getItem('khHub')); } catch (e) {}
    add(KH_HUB_DEFAULT);
    (KH_HUB_CANDIDATES || []).forEach(add);
    try { JSON.parse(localStorage.getItem('khHubKnown') || '[]').forEach(add); } catch (e) {}
    add('http://127.0.0.1:8787', true);
    tail.forEach(function (u) { if (out.indexOf(u) < 0 && !seen[u]) { seen[u] = 1; out.push(u); } });
    return out.slice(0, 14);
  }
  function khProbe(base) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(null); } }, 1400);
      function fin(v) { if (done) return; done = true; try { clearTimeout(timer); } catch (e) {} resolve(v); }
      try {
        window.fetch(base + '/health', { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (d) { fin(d && d.ok && d.app === 'HongHub-Desktop' ? d : null); })
          .catch(function () { fin(null); });
      } catch (e) { fin(null); }
    });
  }
  function khRememberHubs(d) {
    if (!d || !Array.isArray(d.hubs)) return;
    try {
      var known = [];
      try { known = JSON.parse(localStorage.getItem('khHubKnown') || '[]'); } catch (e) {}
      d.hubs.forEach(function (u) { if (known.indexOf(u) < 0) known.push(u); });
      localStorage.setItem('khHubKnown', JSON.stringify(known.slice(-20)));
    } catch (e) {}
  }
  function khDiscoverHub(cb) {
    var list = khHubList();
    if (!list.length) { cb(false); return; }
    var idx = 0, active = 0, finished = false, found = false;
    function next() {
      if (finished) return;
      if (idx >= list.length) { if (active === 0 && !finished) { finished = true; cb(found); } return; }
      var base = list[idx++]; active++;
      khProbe(base).then(function (d) {
        active--;
        if (!finished && d) {
          found = true; finished = true; khRememberHubs(d);
          if (KH_HUB !== base) {
            KH_HUB = base; window.KH_HUB = base;
            try { localStorage.setItem('khHub', base); } catch (e) {}
            try { khShowToast('🛰️ 中枢已自动切换：' + base); } catch (e) {}
          }
          cb(true); return;
        }
        next();
      });
    }
    for (var i = 0; i < Math.min(6, list.length); i++) next();
    setTimeout(function () { if (!finished) { finished = true; cb(found); } }, 6000);
  }

  // 设备画像（深开鸿端）：版本始终跟随中枢 / OS，不写死
  var khRel = (function () {
    try { var s = document.getElementById('kh-release'); return JSON.parse(s.textContent || s.innerHTML || '{}'); }
    catch (e) { return {}; }
  })();
  var khLocalVer = (khRel.latest && khRel.latest.versionName) || '1.7.0';
  var khLocalCode = Number(khRel.latest && khRel.latest.versionCode) || 0;
  // OS 版本跟随：从 ArkWeb UA 动态解析系统版本与 API 等级，不写死单一版本；
  // 回传中枢后由 device-optimizer 生成对应版本的兼容策略并自动下发同步更新。
  var khOsVer = (function(){
    var ua = navigator.userAgent || '';
    var m = /(?:KaihongOS|OpenHarmony|HarmonyOS)[\/\s]*([\d.]+)/i.exec(ua) ||
            /(?:Windows NT|Android|Mac OS X|iPhone OS)[\/\s]*([\d.]+)/i.exec(ua);
    return m ? m[1] : 'unknown';
  })();
  var khApi = (function(){ var m = /API\s*(\d+)/i.exec(navigator.userAgent || ''); return m ? Number(m[1]) : 11; })();
  /* 开鸿的 ArkWeb UA 里通常不带「API 12」字样，解析失败会退到 11，
     于是设置页永远显示「系统需升级」——实测 6.1.1.17 明明够用。
     识别不到就按本版要求的最低 API 处理，只影响展示，不放松真实校验。 */
  var khApiKnown = /API\s*\d+/i.test(navigator.userAgent || '');
  if (!khApiKnown) {
    var _need = Number(khRel && khRel.latest && khRel.latest.minApi) || 0;
    if (_need > khApi) khApi = _need;
  }
  var khDeviceProfile = {
    marketName: '深开鸿 KaihongOS', deviceType: 'tablet', model: 'HongHub-Harmony',
    abi: 'harmony', osFullName: 'KaihongOS ' + khOsVer, osVersion: khOsVer,
    ua: navigator.userAgent || '', apiVersion: khApi, minApi: 9, targetApi: khApi,
    tier: 'high', screenW: window.innerWidth || 1280, screenH: window.innerHeight || 720,
    densityDPI: 240, appVersion: khLocalVer + '-harmony', appCode: khLocalCode
  };
  try { window.__khSetDeviceProfile(khDeviceProfile); } catch (e) {}

  // 与桌面中枢保持同步（源清单 / 版本 / 扩展功能 / 自治状态 / 最终成品 / 反馈），无需重装
  var khLastGovern = null;
  var khLastFinal = null;      // 接收所有最终成品：中枢最近一次治理的全部产出
  var khFeedbacks = [];        // 自动反馈通道（含深开鸿端回传的成品）
  function sync() {
    if (!KH_HUB || !window.fetch) return;
    /* 中枢开了口令时，这层同步也必须带口令头：以前这里裸 fetch，
       401 之后整块「云端内容未同步」横幅永远消不掉，看着像地址填错。 */
    var khTok = khAccessToken();
    var opt = { cache: 'no-store' };
    if (khTok) opt.headers = { 'X-KH-Access-Token': khTok };
    // 只要连上一次，就缓存中枢当前所有可达地址；日后 IP 变化可据此自动找回
    window.fetch(KH_HUB + '/health', opt).then(function (r) { return r.json(); })
      .then(function (d) { khRememberHubs(d); }).catch(function () {});
    window.fetch(KH_HUB + '/api/manifest', opt).then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.sources) window.__khApplySources(JSON.stringify(d.sources));
        if (d && d.release) window.__khSetRelease(JSON.stringify(d.release));
        var lat = d && d.release && d.release.latest;
        if (lat) {
          var hubCode = Number(lat.versionCode);
          /* 只把中枢版本记成「中枢已下发」，绝不回写本机版本号。
             以前这里 base = localStorage.khFollowedCode，且只在键为空时才写，
             于是一旦键里是旧值（#1000235），装再新的包也永远显示旧版本、永远弹更新。 */
          window.KH_HUB_CODE = hubCode;
          try { localStorage.setItem('khFollowedCode', String(hubCode)); } catch (e) {}
          var buildCode = Number(KH_BUILD_CODE || window.__KH_BUILD_CODE || 0) || 0;
          window.KH_APP_CODE = buildCode || hubCode;   // 兜底：包没注入版本时才用中枢值
          khSynced = true;
          if (hubCode > Number(window.KH_APP_CODE || 0)) khShowHarmonyUpdateBanner(lat);
        }
      }).catch(function () {});
    // 源健康度：消费中枢真探测结果（设备本地只能记"播过没有"，冷启动永远是 0 路）
    var nowTs = Date.now();
    if (!window.__khProbeGetAt || nowTs - window.__khProbeGetAt > 60000) {
      window.__khProbeGetAt = nowTs;
      window.fetch(KH_HUB + '/api/sources/probe', opt).then(function (r) { return r.json(); })
        .then(function (d) {
          var at = d && (Number(d.atMs) || Date.parse(d.at) || 0);
          try { console.log('[源健康] 中枢探测响应 ready=' + (d && d.ready) + ' at=' + (at || '-') + ' err=' + ((d && d.error) || '-')); } catch (e0) {}
          if (d && d.ready && typeof window.__khApplyHubHealth === 'function') {
            window.__khApplyHubHealth(JSON.stringify(d));
          }
          /* 报告缺失或超过 30 分钟，请中枢重测一轮（本机 10 分钟最多请一次，中枢自己还会去重） */
          if (!at || (Date.now() - at) > 1800000) {
            if (!window.__khProbeAsk || Date.now() - window.__khProbeAsk > 600000) {
              window.__khProbeAsk = Date.now();
              window.fetch(KH_HUB + '/api/sources/probe', {
                method: 'POST', cache: 'no-store', headers: opt.headers
              }).then(function (r) { return r.json(); })
                .then(function (x) {
                  if (x && x.ready && typeof window.__khApplyHubHealth === 'function') {
                    window.__khApplyHubHealth(JSON.stringify(x));
                    try { khShowToast('🩺 中枢已实测：可用 ' + ((x.totals && x.totals.channelsOk) || 0) + '/' + ((x.totals && x.totals.channels) || 0) + ' 频道'); } catch (e) {}
                  }
                }).catch(function () {});
            }
          }
        }).catch(function () {});
    }
    // 功能随发版同步：一次拿到版本快照 + 完整功能清单，面板显示「功能 vX · N 项」
    window.fetch(KH_HUB + '/api/features/sync', opt).then(function (r) { return r.json(); })
      .then(function (d) { if (d && Array.isArray(d.features)) window.__khLoadFeatures(d.features, d.version); }).catch(function () {});
    // 拉取中枢「自动优化 / 自治」状态，深开鸿端实时呈现
    window.fetch(KH_HUB + '/api/govern', opt).then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.lastRun) { khLastGovern = d.lastRun; khRenderHub(); } }).catch(function () {});
    // 接收所有最终成品：拉取中枢治理产出 + 自动反馈通道
    window.fetch(KH_HUB + '/api/feedback', opt).then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.finalProducts) { khLastFinal = d.finalProducts;  khRenderFinal();  }
        if (d && Array.isArray(d.feedback)) { khFeedbacks = d.feedback;  khRenderFinal();  }
      }).catch(function () {});
  }
  khDiscoverHub(function () { sync(); });
  setInterval(sync, 15000);
  setInterval(function () { khDiscoverHub(function () {}); }, 120000);  // 每 2 分钟复核一次中枢可达性

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function khFmtTime(ts) {
    if (!ts) return '暂无';
    try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return String(ts); }
  }

  /* 页面内输入框，替代 window.prompt。
     ArkWeb 的原生 prompt 弹窗在深开鸿真机上不渲染输入框（只有标题和确定/取消），
     地址和口令因此在设备上根本填不进去。这里自建一个模态层，行为与 prompt 等价：
     khAsk(标题, 默认值, 确认按钮文案, 回调)，回调收到字符串；取消/关闭收到 null。 */
  function khAsk(title, defVal, okText, cb) {
    try {
      var old = document.getElementById('khAskMask'); if (old) old.parentNode.removeChild(old);
      var mask = document.createElement('div'); mask.id = 'khAskMask';
      mask.setAttribute('style', 'position:fixed;inset:0;z-index:10001;background:rgba(8,10,16,.72);display:flex;align-items:center;justify-content:center');
      var box = document.createElement('div');
      box.setAttribute('style', 'width:min(92vw,460px);background:#171B26;color:#E7ECF5;border:1px solid #3A4256;border-radius:14px;padding:16px 16px 12px;box-shadow:0 18px 50px rgba(0,0,0,.6);font:13px/1.5 sans-serif');
      var h = document.createElement('div');
      h.textContent = title;
      h.setAttribute('style', 'font-weight:700;margin-bottom:10px');
      var inp = document.createElement('input');
      inp.type = 'text'; inp.value = (defVal == null ? '' : String(defVal));
      inp.setAttribute('autocomplete', 'off');
      inp.setAttribute('style', 'width:100%;box-sizing:border-box;background:#0F1320;color:#E7ECF5;border:1px solid #3A4256;border-radius:10px;padding:10px 12px;font:13px/1.4 monospace;outline:none');
      var row = document.createElement('div');
      row.setAttribute('style', 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px');
      function mkBtn(text, bg, fg) {
        var b = document.createElement('button');
        b.textContent = text;
        b.setAttribute('style', 'border:0;border-radius:10px;padding:8px 16px;font-size:13px;cursor:pointer;background:' + bg + ';color:' + fg);
        return b;
      }
      var cancel = mkBtn('取消', '#2A3143', '#C9D2E3');
      var ok = mkBtn(okText || '确定', '#E5484D', '#fff');
      function close(v) {
        try { mask.parentNode.removeChild(mask); } catch (e) {}
        try { if (cb) cb(v); } catch (e) {}
      }
      cancel.onclick = function () { close(null); };
      ok.onclick = function () { close(inp.value); };
      inp.addEventListener('keydown', function (ev) {
        if (ev && ev.key === 'Enter') { ev.preventDefault(); close(inp.value); }
        if (ev && ev.key === 'Escape') { ev.preventDefault(); close(null); }
      });
      row.appendChild(cancel); row.appendChild(ok);
      box.appendChild(h); box.appendChild(inp); box.appendChild(row);
      mask.appendChild(box); document.body.appendChild(mask);
      setTimeout(function () { try { inp.focus(); } catch (e) {} }, 60);
    } catch (e) { try { var v = prompt(title, defVal); if (cb) cb(v); } catch (x) {} }
  }
  window.khAsk = khAsk;

  // 轻量提示条（优化结果反馈）
  function khShowToast(msg) {
    try {
      var t = document.getElementById('khHarmonyToast');
      if (!t) {
        t = document.createElement('div'); t.id = 'khHarmonyToast';
        t.setAttribute('style', 'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:9997;background:#1B2233;color:#E7ECF5;border:1px solid #3A4256;border-radius:10px;padding:8px 12px;font:12px/1.4 sans-serif;box-shadow:0 6px 22px rgba(0,0,0,.5);max-width:92vw');
        document.body.appendChild(t);
      }
      t.textContent = msg; t.style.display = 'block';
      clearTimeout(t._t); t._t = setTimeout(function () { t.style.display = 'none'; }, 5200);
    } catch (e) {}
  }

  // 自动更新检查：发现中枢发布的新版本即提示（深开鸿端也能自动更新）
  function khHarmonyUpdateCheck() {
    if (!KH_HUB || !window.fetch || !khSynced) return;   // 先完成首次同步建立基线，避免误报
    window.fetch(KH_HUB + '/api/manifest', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) {
        var lat = d && d.release && d.release.latest;
        if (!lat) return;
        if (Number(lat.versionCode) > Number(window.KH_APP_CODE || 0)) khShowHarmonyUpdateBanner(lat);
      }).catch(function () {});
  }
  function khShowHarmonyUpdateBanner(lat) {
    try {
      if (document.getElementById('khHarmonyUpdateBanner')) return;
      try { if (localStorage.getItem('khHarmonyDismissed') === String(lat.versionCode)) return; } catch (e) {}
      var rawUrl = String(lat.hapUrl || '/download/honghub-harmony.hap');
      var absUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : (KH_HUB + (rawUrl.charAt(0) === '/' ? rawUrl : ('/' + rawUrl)));
      var fbUrl = (KH_HUB && /\.hap(\?|$)/i.test(rawUrl)) ? (KH_HUB + '/download/HongHubMovie.hap') : '';
      if(fbUrl === absUrl) fbUrl = '';
      var shaTip = lat.hapSha256 ? '<div style="color:#9AA6C4;font-size:11px;margin-top:4px">SHA256 ' + esc(String(lat.hapSha256).slice(0, 16)) + '… · 下载后自动校验</div>' : '';
      var b = document.createElement('div'); b.id = 'khHarmonyUpdateBanner';
      /* top 不能是 10px：顶栏高度约 44px，横幅压在导航上会被遮住、按钮也点不到。
         放到顶栏下方 52px，并把层级抬到导航之上，窄屏也不会盖住「首页/直播」等入口。 */
      b.setAttribute('style', 'position:fixed;left:50%;top:52px;transform:translateX(-50%);z-index:10002;box-sizing:border-box;background:#1B2233;color:#E7ECF5;border:1px solid #3A4256;border-radius:12px;padding:10px 14px;font:13px/1.4 sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5);max-width:92vw');
      b.innerHTML = '🆕 发现新版本 v' + esc(lat.versionName) + '（#' + esc(lat.versionCode) + '） <button id="khUpdBtn" style="border:0;border-radius:8px;padding:4px 10px;background:#2563EB;color:#fff;cursor:pointer;margin-left:6px">⬇️ 下载更新包</button> <span id="khUpdClose" style="cursor:pointer;margin-left:6px;color:#9AA6C4">✕</span>' + shaTip +
        '<div id="khUpdState" style="color:#9AA6C4;font-size:11px;margin-top:4px">应用内自动下载→SHA256 校验→拉起系统安装器；系统未开放安装权限时改由电脑端 hdc 推送</div>';
      document.body.appendChild(b);
      document.getElementById('khUpdBtn').onclick = function () {
        var btn = document.getElementById('khUpdBtn');
        var st = document.getElementById('khUpdState');
        try {
          if (window.KaihongBridge && typeof window.KaihongBridge.retryUpgrade === 'function') {
            var payload = {
              url: absUrl,
              fallbackUrl: fbUrl,
              sha256: String(lat.hapSha256 || ''),
              size: Number(lat.hapSize || 0) || 0,
              versionName: String(lat.versionName || ''),
              versionCode: Number(lat.versionCode || 0) || 0,
              token: String(khAccessToken() || '')
            };
            if (btn) { btn.disabled = true; btn.textContent = '安装中…'; }
            if (st) st.textContent = '正在下载更新包…';
            window.__khUpdBannerState = function (txt) {
              try {
                var u = (typeof txt === 'string') ? JSON.parse(txt) : txt;
                if (!u) return;
                if (st) st.textContent = String(u.message || '');
                if (u.stage === 'done' || u.stage === 'failed') {
                  if (btn) { btn.disabled = false; btn.textContent = '⬇️ 重新下载更新包'; }
                }
              } catch (e) {}
            };
            window.KaihongBridge.retryUpgrade(JSON.stringify(payload));
            return;
          }
          if (window.KaihongBridge && typeof window.KaihongBridge.openUpdatePage === 'function') {
            window.KaihongBridge.openUpdatePage(absUrl);
          } else { window.open(absUrl, '_blank'); }
          khShowToast('📦 已打开更新包下载页');
        } catch (e) {
          try { window.open(absUrl, '_blank'); } catch (x) {}
        }
      };
      document.getElementById('khUpdClose').onclick = function () { try { localStorage.setItem('khHarmonyDismissed', String(lat.versionCode)); } catch (e) {} b.style.display = 'none'; };
    } catch (e) {}
  }
  khHarmonyUpdateCheck();
  setInterval(khHarmonyUpdateCheck, 15000);

  // 设备端触发「自动优化」：驱动桌面中枢执行 提取问题→自愈→优化→发布→补装功能
  var khOptBtn = null;
  function khHarmonyOptimize() {
    if (!KH_HUB || !window.fetch) { khShowToast('⚠️ 未连接中枢，无法优化'); return; }
    if (khOptBtn) { khOptBtn.disabled = true; khOptBtn.textContent = '🤖 优化中…'; }
    window.fetch(KH_HUB + '/api/govern/run', { method: 'POST', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var res = d && d.result && d.result.result;
        if (d && d.ok && res) {
          if (res.published && res.published.skipped) {
            khShowToast('✅ 已优化：无实质变化，无需发新版（移除坏源 ' + (res.optimized && res.optimized.removed) + ' 条，新增功能 ' + ((res.featuresAdded) || []).length + ' 个）');
          } else {
            khShowToast('✅ 已优化并发布：移除坏源 ' + (res.optimized && res.optimized.removed) + ' 条，新增功能 ' + ((res.featuresAdded) || []).length + ' 个，版本升至 ' + ((res.published && res.published.versionName) || '') + '（深开鸿端将自动提示更新）');
          }
        } else {
          khShowToast('⚠️ 优化失败：' + ((d && d.result && d.result.error) || '未知错误'));
        }
        sync();
      })
      .catch(function (e) { khShowToast('⚠️ 优化请求失败：' + e); })
      .then(function () { if (khOptBtn) { khOptBtn.disabled = false; khOptBtn.textContent = '🤖 优化'; } });
  }
  // 自动优化：默认开启；每小时评估，距上次请求 > 6 小时且中枢可达才触发，避免频繁
  function khAutoOptimizeTick() {
    try { if (localStorage.getItem('khAutoOptimize') === '0') return; } catch (e) {}
    if (!KH_HUB || !window.fetch) return;
    var last = 0; try { last = Number(localStorage.getItem('khOptReqAt') || 0); } catch (e) {}
    if (Date.now() - last < 6 * 3600 * 1000) return;
    try { localStorage.setItem('khOptReqAt', String(Date.now())); } catch (e) {}
    khHarmonyOptimize();
  }
  setInterval(khAutoOptimizeTick, 60 * 60 * 1000);

  // 反馈回来：把本机诊断与「最终成品」回传中枢，并驱动中枢执行 自动优化/自动修复/自动更新 闭环
  function khHarmonyFeedback() {
    if (!KH_HUB || !window.fetch) { khShowToast('⚠️ 未连接中枢，无法反馈'); return; }
    khShowToast('📡 正在回传本机诊断与最终成品到中枢…');
    // 1) 走原有上报通道（兼容看板统计）
    var payload = {
      schema: 1, app: 'HongHubMovie',
      deviceId: 'harmony-' + (KH_HUB || 'local'), version: khLocalVer + '-harmony', device: 'KaihongOS', sentAt: Date.now(),
      issues: [{
        kind: 'harmony-heartbeat', sev: 'info',
        msg: '深开鸿端请求：自动优化 / 自动修复 / 自动更新', n: 1,
        ts: Date.now(), view: 'harmony', host: KH_HUB
      }]
    };
    try {
      window.fetch(KH_HUB + '/api/report', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(function () {});
    } catch (e) {}
    // 2) 接收所有最终成品：把本机产物回传中枢 /api/feedback（中枢纳入治理与反馈通道）
    try {
      var finalProducts = khLastFinal || {};
      window.fetch(KH_HUB + '/api/feedback', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device: 'KaihongOS', payload: {
            kind: 'harmony-final-products', sev: 'info',
            msg: '深开鸿端回传最终成品', n: 1, ts: Date.now(), view: 'harmony', host: KH_HUB,
            finalProducts: finalProducts, followedCode: window.KH_APP_CODE || 0
          }
        })
      }).catch(function () {});
    } catch (e) {}
    // 3) 驱动中枢执行 提取问题→建议提取→自动反馈→自动优化→加更新→自动更新加发布
    khHarmonyOptimize();
  }

  
  khHarmonyHubUI();
  
  khRenderHub();

  function khRenderHub() {
    try {
      var st = document.getElementById('khGovTime'); if (st) st.textContent = khFmtTime(khLastGovern && khLastGovern.finishedAt);
      var ok = document.getElementById('khGovOk'); if (ok) ok.textContent = (khLastGovern && khLastGovern.ok) ? '成功' : '未成功';
    } catch (e) {}
  }

  // 接收所有最终成品：把中枢治理产出的「建议 / 优化 / 更新 / 发布 / 反馈」在深开鸿端呈现
  
  function khRenderFinal() {
    try {
      var panel = document.getElementById('khFinalPanel');
      if (!panel) return;
      if (panel.style.display === 'none') return; // 用户收起时不刷新 DOM
      var h = '';
      if (khLastFinal) {
        var f = khLastFinal;
        var sugg = (f.suggestions || []).map(function (s) {
          return '<li>💡 ' + esc(s.title) + (s.detail ? ' <span style="color:#8A8FA3">（' + esc(s.detail) + '）</span>' : '') + '</li>';
        }).join('');
        var upd = f.updated || {};
        var pub = f.published || {};
        h += '<div style="font-weight:700;margin:6px 0 2px">🧠 建议提取（' + ((f.suggestions || []).length) + '）</div><ul style="margin:2px 0;padding-left:18px">' + (sugg || '<li style="color:#8A8FA3">暂无</li>') + '</ul>';
        h += '<div style="margin:4px 0;line-height:1.6">🔧 自动优化：<b style="color:#4ADE80">' + ((f.optimized && f.optimized.removed) || 0) + '</b> 条失效源已处理 · ' + ((f.optimized && f.optimized.channels) || 0) + ' 个频道<br>'
          + '🛠️ 加更新（自愈）：' + (upd.ok ? '✅ 成功' : '—') + (upd.skipped ? '（跳过：无问题）' : '') + '<br>'
          + '🚀 自动更新加发布：' + (pub.skipped ? '跳过（无实质变更，不发新版）' : (pub.ok ? ('已发布 v' + esc(pub.versionName) + ' #' + esc(pub.versionCode)) : '—')) + '</div>';
      } else {
        h += '<div style="color:#8A8FA3">尚未收到中枢产出，请先连接中枢或点击「🤖 优化」。</div>';
      }
      // 自动反馈通道（含深开鸿端回传）
      var fb = (khFeedbacks || []).slice(0, 8).map(function (x) {
        var t = khFmtTime(x.at || x.startedAt);
        var s = x.suggestions ? ('建议 ' + ((x.suggestions || []).length) + ' 条') : '';
        var ok = x.ok ? '✅' : '⚠️';
        return '<li>' + ok + ' ' + esc(t) + ' ' + esc((x.type || 'govern')) + (s ? ' · ' + esc(s) : '') + '</li>';
      }).join('');
      h += '<div style="font-weight:700;margin:6px 0 2px">📡 自动反馈（' + (khFeedbacks || []).length + '）</div><ul style="margin:2px 0;padding-left:18px">' + (fb || '<li style="color:#8A8FA3">暂无</li>') + '</ul>';
      panel.innerHTML = h;
    } catch (e) {}
  }
  

  
  /* ArkWeb 里 window.prompt 只弹一个没有输入框的壳（真机实测：只有标题和取消/确定，
     连中枢地址都没地方填），所以运维条改成自绘输入弹层。 */
  function khAskText(title, defVal, cb) {
    try {
      var mask = document.createElement('div');
      mask.setAttribute('style', 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:10001;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center');
      var box = document.createElement('div');
      box.setAttribute('style', 'width:min(88vw,420px);background:#12141e;color:#E7ECF5;border:1px solid #3A4256;border-radius:14px;padding:16px;font:14px/1.5 sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.6)');
      box.innerHTML = '<div style="font-weight:700;margin-bottom:10px">' + title + '</div>' +
        '<input id="khAskInput" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #3A4256;background:#0B0F19;color:#E7ECF5;font-size:14px" />' +
        '<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:12px">' +
        '<button id="khAskCancel" style="border:1px solid #3A4256;background:transparent;color:#9AA6C4;border-radius:10px;padding:8px 16px">取消</button>' +
        '<button id="khAskOk" style="border:0;background:#2563EB;color:#fff;border-radius:10px;padding:8px 18px">确定</button></div>';
      mask.appendChild(box);
      document.body.appendChild(mask);
      var inp = box.querySelector('#khAskInput');
      /* 预填会让新值直接接在旧值后面（真机实测：http://127.0.0.1:8787http://192.168.1.5:8787），
         所以旧值只做灰色提示，输入框留空，确定时留空即表示不改/清空。 */
      inp.value = '';
      inp.setAttribute('placeholder', defVal || '');
      var done = function (v) { try { document.body.removeChild(mask); } catch (e) {} if (cb) cb(v); };
      setTimeout(function () { try { inp.focus(); } catch (e) {} }, 80);
      box.querySelector('#khAskCancel').onclick = function () { done(null); };
      box.querySelector('#khAskOk').onclick = function () { done(inp.value); };
      inp.onkeydown = function (ev) { if (ev && (ev.key === 'Enter' || ev.keyCode === 13)) { done(inp.value); } };
    } catch (e) { if (cb) cb(null); }
  }

  function khHarmonyHubUI() {
    try {
      var bar = document.createElement('div'); bar.id = 'khHubBar';
      bar.setAttribute('style', 'position:fixed;left:8px;top:8px;z-index:9998;background:#1B2233;color:#E7ECF5;' +
        'border:1px solid #3A4256;border-radius:10px;padding:6px 8px;font:12px/1.3 sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4);max-width:94vw');
      var autoOn = true; try { autoOn = localStorage.getItem('khAutoOptimize') !== '0'; } catch (e) {}
      bar.innerHTML =
        '🛰️ 中枢：<span id="khHubState" style="color:#9AA6C4">' + (KH_HUB || '未连接') + '</span> ' +
        '<span id="khHubSet" style="color:#7FA8FF;cursor:pointer;margin-left:4px">设置</span><br>' +
        '🤖 自动优化：<span id="khGovTime" style="color:#9AA6C4">—</span> (<span id="khGovOk" style="color:#9AA6C4">—</span>) ' +
        '<label style="color:#9AA6C4;cursor:pointer;margin-left:4px"><input type="checkbox" id="khAutoChk"' + (autoOn ? ' checked' : '') + '>开</label> ' +
        '<button id="khOptBtn" style="border:0;border-radius:8px;padding:2px 8px;background:#2563EB;color:#fff;cursor:pointer;margin-left:4px;font-size:11px">🤖 优化</button> ' +
        '<button id="khFbBtn" style="border:0;border-radius:8px;padding:2px 8px;background:#16A34A;color:#fff;cursor:pointer;margin-left:4px;font-size:11px">📡 反馈</button> ' +
        '<button id="khFinalBtn" style="border:0;border-radius:8px;padding:2px 8px;background:#7C3AED;color:#fff;cursor:pointer;margin-left:4px;font-size:11px">📋 成品</button> ' +
        '<button id="khHubDiscover" style="border:0;border-radius:8px;padding:2px 8px;background:#334155;color:#fff;cursor:pointer;margin-left:4px;font-size:11px">🔄 重连</button> ' +
        '<button id="khHubToken" style="border:0;border-radius:8px;padding:2px 8px;background:#B45309;color:#fff;cursor:pointer;margin-left:4px;font-size:11px">🔑 口令</button>';
      document.body.appendChild(bar);
      // 全部最终成品面板（默认收起，点 📋 成品 展开）
      var panel = document.createElement('div'); panel.id = 'khFinalPanel';
      panel.setAttribute('style', 'display:none;position:fixed;left:8px;top:64px;z-index:9997;background:#12141e;color:#E7ECF5;border:1px solid #3A4256;border-radius:12px;padding:12px 14px;font:12px/1.5 sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.55);max-width:min(92vw,420px);max-height:78vh;overflow:auto');
      document.body.appendChild(panel);
      var setBtn = document.getElementById('khHubSet');
      if (setBtn) setBtn.onclick = function () {
        khAskText('桌面中枢地址（局域网 IP / 公网 IP / DDNS 均可）', KH_HUB || 'http://', function (v) {
          if (!v) return;
          var u = String(v).replace(/\/+$/, '');
          try {
            localStorage.setItem('khHub', u);
            localStorage.setItem('kh_hub_url', u);   /* 页面设置页读这个键，两处同步写 */
            var known = [];
            try { known = JSON.parse(localStorage.getItem('khHubKnown') || '[]'); } catch (e2) {}
            if (known.indexOf(u) < 0) { known.push(u); localStorage.setItem('khHubKnown', JSON.stringify(known.slice(-20))); }
          } catch (e) {}
          location.reload();
        });
      };
      var disco = document.getElementById('khHubDiscover');
      if (disco) disco.onclick = function () {
        khShowToast('🛰️ 正在重新发现中枢…');
        khDiscoverHub(function (ok) {
          khShowToast(ok ? ('✅ 已连接中枢：' + KH_HUB) : '⚠️ 未发现中枢，可在「设置」里填写地址');
          var st = document.getElementById('khHubState'); if (st) st.textContent = KH_HUB || '未连接';
          sync();
        });
      };
      var tokBtn = document.getElementById('khHubToken');
      if (tokBtn) tokBtn.onclick = function () {
        var _curTok = ''; try { _curTok = localStorage.getItem('khAccessToken') || localStorage.getItem('kh_access_token') || ''; } catch (e) {}
        khAskText('中枢访问口令（中枢未开启口令时留空即可）', _curTok || khAccessToken(), function (v) {
          if (v === null) return;
          /* 页面里的 fetch 只认 khAccessToken / kh_access_token 这两个键；
             以前这里只写 khHubToken，存了也等于没存，设备端永远 401「未同步」。 */
          try {
            if (v) { localStorage.setItem('khAccessToken', v); localStorage.setItem('kh_access_token', v); }
            else { localStorage.removeItem('khAccessToken'); localStorage.removeItem('kh_access_token'); }
            localStorage.removeItem('khHubToken');
          } catch (e) {}
          khShowToast(v ? '🔑 口令已保存' : '🔑 已清除口令');
          /* 不整页刷新：刷新会让 KH_HUB 重新推导，出现过“存完口令地址变回 127.0.0.1”。
             口令是 fetch 头，就地重跑同步即可生效。 */
          try { var st2 = document.getElementById('khHubState'); if (st2) st2.textContent = KH_HUB || '未连接'; } catch (e) {}
          try { sync(); } catch (e) {}
          setTimeout(function () { try { location.reload(); } catch (e) {} }, 1500);
        });
      };
      khOptBtn = document.getElementById('khOptBtn');
      if (khOptBtn) khOptBtn.onclick = function () { khHarmonyOptimize(); };
      var fbBtn = document.getElementById('khFbBtn');
      if (fbBtn) fbBtn.onclick = function () { khHarmonyFeedback(); };
      var finalBtn = document.getElementById('khFinalBtn');
      if (finalBtn) finalBtn.onclick = function () {
        var p = document.getElementById('khFinalPanel');
        if (!p) return;
        if (p.style.display === 'none') { p.style.display = 'block'; khRenderFinal(); }
        else { p.style.display = 'none'; }
      };
      var chk = document.getElementById('khAutoChk');
      if (chk) chk.onchange = function () { try { localStorage.setItem('khAutoOptimize', chk.checked ? '1' : '0'); } catch (e) {} khShowToast(chk.checked ? '✅ 已开启自动优化' : '⏸️ 已关闭自动优化'); };
    } catch (e) {}
  }
  

  /* ===== TV / 遥控器空间焦点导航（无触摸屏设备可用方向键选条目，Enter 打开）===== */
  (function khTvSpatialNav() {
    var CLS = 'kh-focus-ring';
    try {
      var st = document.createElement('style');
      st.textContent = '.' + CLS + '{outline:3px solid #ffd84d !important;outline-offset:2px !important;' +
        'box-shadow:0 0 0 4px rgba(255,216,77,.22) !important;border-radius:8px}' +
        '.' + CLS + ':focus{outline:3px solid #ffd84d !important}';
      document.head.appendChild(st);
    } catch (e) {}

    function focusables() {
      var all = document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])');
      return Array.prototype.filter.call(all, function (el) {
        if (el.disabled) return false;
        if (el.offsetParent === null) return false;
        var r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return false;
        if (r.bottom < 0 || r.top > (window.innerHeight + 8)) return false;
        return true;
      });
    }
    function middle(el) {
      var r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    function move(dir) {
      var list = focusables();
      if (!list.length) return false;
      var cur = document.activeElement;
      if (!cur || list.indexOf(cur) < 0) { list[0].focus(); cur = list[0]; if (document.activeElement !== cur) return false; }
      var c = middle(cur), best = null, score = Infinity;
      list.forEach(function (el) {
        if (el === cur) return;
        var p = middle(el), dx = p.x - c.x, dy = p.y - c.y, ok = false, d = 0;
        if (dir === 'left') { ok = dx < -6; d = Math.abs(dx) + Math.abs(dy) * 2.2; }
        else if (dir === 'right') { ok = dx > 6; d = Math.abs(dx) + Math.abs(dy) * 2.2; }
        else if (dir === 'up') { ok = dy < -6; d = Math.abs(dy) + Math.abs(dx) * 2.2; }
        else if (dir === 'down') { ok = dy > 6; d = Math.abs(dy) + Math.abs(dx) * 2.2; }
        if (ok && d < score) { score = d; best = el; }
      });
      if (!best) {
        /* 同方向找不到：跳到行列边缘（类似遥控"一直按到底"的重回环） */
        if (dir === 'down' || dir === 'right') best = list[0];
        else best = list[list.length - 1];
        if (best === cur) return false;
      }
      try { best.classList.add(CLS); best.focus(); } catch (e) { return false; }
      try {
        var t = best.getBoundingClientRect();
        if (t.top < 60 || t.bottom > window.innerHeight - 40) best.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch (e) {}
      return true;
    }
    function playerVisible() {
      var v = document.querySelector('video');
      if (!v) return false;
      return v.offsetParent !== null;
    }
    document.addEventListener('keydown', function (e) {
      var k = e.key;
      if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'ArrowUp' && k !== 'ArrowDown' && k !== 'Enter') return;
      if (playerVisible() && k !== 'Enter') return;               /* 播放器里方向键交给原有快进/切台逻辑 */
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (k === 'Enter') {
        var a = document.activeElement;
        if (!a || a === document.body) { if (move('down')) e.preventDefault(); }
        return;                                                    /* Enter 交给浏览器原生点击 */
      }
      if (move(k)) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    window.khTvNavMove = move;
  })();
})();
