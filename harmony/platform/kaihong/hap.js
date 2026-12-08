
/* ===================== 深开鸿 KaihongOS / OpenHarmony 端适配 ===================== */
(function () {
  if (!window.KH_HARMONY) return;
  window.__KH_DIAG_ALLOW = __KH_DIAG_ALLOW__;   /* 正式包 false / 调试包（KH_DIAG=1）true */
  var KH_HUB_DEFAULT = '__KH_HUB_DEFAULT__';
  var KH_HUB_CANDIDATES = __KH_HUB_CANDIDATES__;   // 构建时写入的本机所有可达地址
  var KH_HUB = (function () {
    try { return (localStorage.getItem('khHub') || KH_HUB_DEFAULT || '').replace(/\/+$/, ''); }
    catch (e) { return (KH_HUB_DEFAULT || ''); }
  })();
  window.KH_HUB = KH_HUB;   // 暴露当前中枢绝对地址，供 dev 变体拼接 /admin 等面板链接
  // 始终跟随操作系统（桌面中枢）版本：本机版本基线在首次成功同步时锁定为中枢当前版本，
  // 之后只有中枢发布「更高」版本才提示更新；重装后基线随 OS 版本自动对齐。
  var khSynced = false;
  window.KH_APP_CODE = 0;

  function khAccessToken() { try { return localStorage.getItem('khHubToken') || ''; } catch (e) { return ''; } }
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
    var out = [], seen = {};
    function add(u) {
      if (!u) return; u = String(u).replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(u) || seen[u]) return;
      seen[u] = 1; out.push(u);
    }
    try { add(localStorage.getItem('khHub')); } catch (e) {}
    add(KH_HUB_DEFAULT);
    (KH_HUB_CANDIDATES || []).forEach(add);
    try { JSON.parse(localStorage.getItem('khHubKnown') || '[]').forEach(add); } catch (e) {}
    add('http://127.0.0.1:8787');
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
    // 只要连上一次，就缓存中枢当前所有可达地址；日后 IP 变化可据此自动找回
    window.fetch(KH_HUB + '/health', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) { khRememberHubs(d); }).catch(function () {});
    window.fetch(KH_HUB + '/api/manifest', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.sources) window.__khApplySources(JSON.stringify(d.sources));
        if (d && d.release) window.__khSetRelease(JSON.stringify(d.release));
        var lat = d && d.release && d.release.latest;
        if (lat) {
          var hubCode = Number(lat.versionCode);
          // 始终跟随操作系统版本：以最近一次同步到的中枢版本作为本机基线
          var base = 0; try { base = Number(localStorage.getItem('khFollowedCode') || 0); } catch (e) {}
          if (!base) { try { localStorage.setItem('khFollowedCode', String(hubCode)); } catch (e) {} base = hubCode; }
          window.KH_APP_CODE = base;
          khSynced = true;
          if (hubCode > base) khShowHarmonyUpdateBanner(lat);
        }
      }).catch(function () {});
    // 功能随发版同步：一次拿到版本快照 + 完整功能清单，面板显示「功能 vX · N 项」
    window.fetch(KH_HUB + '/api/features/sync', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) { if (d && Array.isArray(d.features)) window.__khLoadFeatures(d.features, d.version); }).catch(function () {});
    // 拉取中枢「自动优化 / 自治」状态，深开鸿端实时呈现
    window.fetch(KH_HUB + '/api/govern', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.lastRun) { khLastGovern = d.lastRun; khRenderHub(); } }).catch(function () {});
    // 接收所有最终成品：拉取中枢治理产出 + 自动反馈通道
    window.fetch(KH_HUB + '/api/feedback', { cache: 'no-store' }).then(function (r) { return r.json(); })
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
      var url = KH_HUB + (lat.hapUrl || '/download/honghub-harmony.hap');
      var shaTip = lat.hapSha256 ? '<div style="color:#9AA6C4;font-size:11px;margin-top:4px">SHA256 ' + esc(String(lat.hapSha256).slice(0, 16)) + '… · 下载后请核对</div>' : '';
      var b = document.createElement('div'); b.id = 'khHarmonyUpdateBanner';
      b.setAttribute('style', 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:9996;background:#1B2233;color:#E7ECF5;border:1px solid #3A4256;border-radius:12px;padding:10px 14px;font:13px/1.4 sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5);max-width:92vw');
      b.innerHTML = '🆕 发现新版本 v' + esc(lat.versionName) + '（#' + esc(lat.versionCode) + '） <button id="khUpdBtn" style="border:0;border-radius:8px;padding:4px 10px;background:#2563EB;color:#fff;cursor:pointer;margin-left:6px">⬇️ 下载更新包</button> <span id="khUpdClose" style="cursor:pointer;margin-left:6px;color:#9AA6C4">✕</span>' + shaTip +
        '<div style="color:#9AA6C4;font-size:11px;margin-top:4px">下载后由系统安装器 / hdc 完成安装（应用内不静默安装）</div>';
      document.body.appendChild(b);
      document.getElementById('khUpdBtn').onclick = function () {
        try {
          if (window.KaihongBridge && typeof window.KaihongBridge.openUpdatePage === 'function') {
            window.KaihongBridge.openUpdatePage(url);
          } else { window.open(url, '_blank'); }
        } catch (e) { window.open(url, '_blank'); }
        khShowToast('📦 更新包开始下载，请核对 SHA256 后在系统安装器中安装');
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
        var v = prompt('填写桌面中枢地址（支持局域网IP / 公网IP / DDNS）：', KH_HUB || 'http://');
        if (v) { try { localStorage.setItem('khHub', v.replace(/\/+$/, '')); } catch (e) {} location.reload(); }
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
        var v = prompt('填写中枢访问口令（中枢未开启口令时留空即可）：', khAccessToken());
        if (v === null) return;
        try { localStorage.setItem('khHubToken', v); } catch (e) {}
        khShowToast(v ? '🔑 口令已保存' : '🔑 已清除口令');
        sync();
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
