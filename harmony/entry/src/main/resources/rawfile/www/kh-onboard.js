/* 首启 3 步向导（借鉴 Jellyfin / Infuse 的「发现 → 配对 → 选源」）
   --------------------------------------------------------------
   以前设备端装机要：进设置页 → 找「中枢地址」→ 手填 192.168.x.x:8787 →
   填访问口令 → 回首页 → 片库还是 0 → 手动点同步。六步，客户基本走不完，
   最后都得远程教一遍。

   这里压成三步，弹一次就过：
     ① 找中枢：能自动发现就自动找（UDP 18787），找不到能手填；
     ② 配对：填访问口令，当场验证通不通（调 /api/manifest 看 200/401）；
     ③ 选源：拉一次 /vod-config.json，把「片源 X 条 · 频道 Y 个」摆出来，
        确认后写库并重载，首页直接有内容。

   触发条件：没走过向导（localStorage kh_onboarded_v1 为空）且同源中枢不通。
   桌面版自带中枢、/health 能通，所以桌面永远不会看到这个弹窗。
   调试：地址后面加 ?onboard=1 强制弹出。 */
(function () {
  var KEY = 'kh_onboarded_v1';
  var force = /[?&]onboard=1\b/.test(String(location.search || ''));

  function done() {
    try { localStorage.setItem(KEY, '1'); } catch (e) {}
  }
  function isDone() {
    try { return localStorage.getItem(KEY) === '1'; } catch (e) { return true; }
  }
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  /* 设置类键必须走中枢自己的 setStore：它会 JSON 序列化并盖「封条」，
     裸 setItem 写进去的值下次启动会被封条校验判成篡改直接抹掉
     （实测 kh_hub_url 存进去 3 秒内就没了）。khHub 是设备端老键，
     读的地方直接拿原文，所以仍写裸字符串。 */
  function store(k, v) {
    try {
      if (typeof window.setStore === 'function') { window.setStore(k, v); return; }
    } catch (e) {}
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  }
  function storeRaw(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }
  function norm(u) {
    var s = String(u || '').trim().replace(/^["'\s]+|["'\s]+$/g, '').replace(/\/+$/, '');
    if (!s) { return ''; }
    if (!/^https?:\/\//i.test(s)) { s = 'http://' + s; }
    return s;
  }

  /* 首运声明（#khConsentOverlay）在前，向导在后：两个弹窗不能叠着抢。
     声明没同意之前先等着，它一消失再弹向导。 */
  function waitConsent(fn) {
    if (!document.getElementById('khConsentOverlay')) { fn(); return; }
    var t = 0;
    var timer = setInterval(function () {
      t += 300;
      if (!document.getElementById('khConsentOverlay')) {
        clearInterval(timer);
        fn();
      } else if (t > 120000) { /* 两分钟还没同意，别无限等 */
        clearInterval(timer);
      }
    }, 300);
  }

  /* 桌面版：自带中枢，同源 /health 通就当已配置，不打扰 */
  function probeThenMaybeShow() {
    var base = '';
    try {
      var o = String(location.origin || '');
      if (/^https?:\/\//i.test(o)) { base = o; }
    } catch (e) {}
    if (!base) { waitConsent(show); return; }
    fetch(base + '/health', { cache: 'no-store' }).then(function (r) {
      if (r && r.ok) { done(); } else { waitConsent(show); }
    }).catch(function () { waitConsent(show); });
  }

  function injectCss() {
    if ($('khOnbCss')) { return; }
    var st = document.createElement('style');
    st.id = 'khOnbCss';
    st.textContent = [
      '#khOnb{position:fixed;inset:0;z-index:99999;background:rgba(16,18,22,.72);display:flex;align-items:center;justify-content:center;padding:16px;}',
      '#khOnb .ob{width:min(520px,96vw);max-height:92vh;overflow:auto;background:#fff;border-radius:14px;box-shadow:0 18px 60px rgba(0,0,0,.35);font:14px/1.7 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;color:#1d2129;}',
      '#khOnb .hd{padding:18px 20px 0;}',
      '#khOnb .hd h2{margin:0 0 4px;font-size:18px;}',
      '#khOnb .hd p{margin:0;color:#86909c;font-size:12.5px;}',
      '#khOnb .bar{display:flex;gap:6px;padding:12px 20px 0;}',
      '#khOnb .bar i{flex:1;height:4px;border-radius:99px;background:#e5e6eb;}',
      '#khOnb .bar i.on{background:#165dff;}',
      '#khOnb .bd{padding:14px 20px 6px;}',
      '#khOnb .bd h3{margin:0 0 6px;font-size:15px;}',
      '#khOnb .bd p{margin:0 0 10px;color:#4e5969;font-size:13px;}',
      '#khOnb input{width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #e5e6eb;border-radius:8px;font-size:14px;margin-bottom:10px;}',
      '#khOnb .row{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;}',
      '#khOnb button{cursor:pointer;border-radius:8px;border:1px solid #e5e6eb;background:#fff;padding:8px 14px;font-size:13px;color:#1d2129;}',
      '#khOnb button.pri{background:#165dff;border-color:#165dff;color:#fff;}',
      '#khOnb button:disabled{opacity:.5;cursor:default;}',
      '#khOnb .msg{font-size:12.5px;color:#4e5969;min-height:18px;word-break:break-all;}',
      '#khOnb .msg.ok{color:#00a854;}',
      '#khOnb .msg.bad{color:#f53f3f;}',
      '#khOnb .ft{padding:6px 20px 18px;display:flex;justify-content:space-between;align-items:center;gap:8px;}',
      '#khOnb .skip{background:none;border:none;color:#86909c;font-size:12.5px;padding:6px 0;}'
    ].join('');
    document.head.appendChild(st);
  }

  function show() {
    if ($('khOnb')) { return; }
    injectCss();
    var hub = '';
    try { hub = norm(localStorage.getItem('khHub') || localStorage.getItem('kh_hub_url') || window.KH_HUB || ''); } catch (e) {}
    var step = 1;
    var canScan = !!(window.khHubScan && window.khHubScan.supported);

    var root = document.createElement('div');
    root.id = 'khOnb';
    root.innerHTML =
      '<div class="ob">' +
        '<div class="hd"><h2>三步把这台设备接上鸿汇影</h2>' +
          '<p>接好之后片库、直播、收藏都会自己同步，以后不用再填。</p></div>' +
        '<div class="bar"><i class="on"></i><i></i><i></i></div>' +
        '<div class="bd">' +
          '<div id="khOnbS1">' +
            '<h3>① 先找到中枢</h3>' +
            '<p>中枢就是跑鸿汇影的那台电脑，两台设备要在同一个 Wi-Fi / 局域网里。</p>' +
            '<input id="khOnbHub" type="text" placeholder="http://192.168.x.x:8787" value="' + esc(hub) + '">' +
            '<div class="row">' +
              (canScan ? '<button class="pri" id="khOnbScan">自动找一下</button>' : '') +
              '<button id="khOnbS1Next">用这个地址</button>' +
            '</div>' +
            '<div class="msg" id="khOnbS1Msg"></div>' +
            /* 1.7.202：把「不配中枢也能用」说清楚。
               以前这里只有一个灰色「跳过」，客户不敢点；而同一台电脑双系统切换时中枢
               物理上不可能在线，自动发现必然失败，客户就卡在这一步认定软件坏了。 */
            '<p style="margin-top:10px;color:#4e5969;font-size:12.5px">' +
              '不想配中枢也能用：点下面的<b>「不连中枢，直接用本机模式」</b>，包内自带的片库、直播频道、搜索都能正常看。' +
              '中枢只是让片库更新更快、多台设备之间同步收藏和进度。' +
            '</p>' +
          '</div>' +
          '<div id="khOnbS2" style="display:none">' +
            '<h3>② 配对设备</h3>' +
            '<p>中枢设过访问口令就填上；没设过直接下一步。也可以不看口令，用 6 位配对码让电脑点一下同意。</p>' +
            '<input id="khOnbToken" type="text" placeholder="留空＝没设口令" autocomplete="off">' +
            '<div class="row"><button class="pri" id="khOnbS2Next">验证并继续</button>' +
              '<button id="khOnbPairBtn">🔢 用配对码接入（电脑上确认）</button></div>' +
            '<div class="msg" id="khOnbS2Msg"></div>' +
            '<div class="msg" id="khOnbPairMsg" style="margin-top:6px"></div>' +
          '</div>' +
          '<div id="khOnbS3" style="display:none">' +
            '<h3>③ 把片库拉过来</h3>' +
            '<p id="khOnbS3Text">正在从中枢取片库…</p>' +
            '<div class="msg" id="khOnbS3Msg"></div>' +
          '</div>' +
        '</div>' +
        '<div class="ft">' +
          '<button class="skip" id="khOnbSkip" style="color:#165dff;font-weight:600">不连中枢，直接用本机模式</button>' +
          '<button class="pri" id="khOnbDone" style="display:none">完成，进入</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(root);

    function bars(n) {
      var is = root.querySelectorAll('.bar i');
      for (var i = 0; i < is.length; i++) { is[i].className = (i < n ? 'on' : ''); }
    }
    function msg(id, text, cls) {
      var el = $(id);
      if (!el) { return; }
      el.textContent = text || '';
      el.className = 'msg' + (cls ? ' ' + cls : '');
    }

    /* ① 自动发现 */
    if (canScan) {
      $('khOnbScan').onclick = function () {
        var btn = this;
        btn.disabled = true;
        msg('khOnbS1Msg', '正在局域网里找…');
        window.khHubScan.scan(2200).then(function (r) {
          if (!r || !r.ok || !r.hubs || !r.hubs.length) {
            btn.disabled = false;
            /* 1.7.202：自动发现失败时给结论 + 出路，不再只丢一句技术原因。
               中枢只在跑着那台电脑上广播；同一台电脑切到开鸿系统时它必然不在，
               这不是客户填错地址，也不是网络坏。 */
            msg('khOnbS1Msg', '没找到中枢。' +
              '如果中枢就是这台电脑（双系统切换过来），那它现在不可能在运行 —— ' +
              '直接点下面的「不连中枢，直接用本机模式」就行。' +
              (r && r.reason ? '（' + r.reason + '）' : ''), 'bad');
            return;
          }
          var h = r.hubs[0];
          var cand = [];
          r.hubs.forEach(function (x) { (x && x.urls || []).forEach(function (q) { cand.push(q); }); });
          var pick = (typeof window.khPickHubUrl === 'function') ? window.khPickHubUrl(cand, 1800) : Promise.resolve((h.urls && h.urls[0]) || '');
          pick.then(function (u) {
            btn.disabled = false;
            if (!u) { msg('khOnbS1Msg', '找到了中枢但没有可用地址', 'bad'); return; }
            $('khOnbHub').value = u;
            msg('khOnbS1Msg', '找到「' + (h.name || '中枢') + '」v' + (h.ver || '?') + '：' + u, 'ok');
          }).catch(function () {
            btn.disabled = false;
            msg('khOnbS1Msg', '找到了中枢但地址都连不上，请手动填地址', 'bad');
          });
        });
      };
    }

    /* ① → ② */
    $('khOnbS1Next').onclick = function () {
      var u = norm($('khOnbHub').value);
      if (!u) { msg('khOnbS1Msg', '先填地址，或点「自动找一下」', 'bad'); return; }
      msg('khOnbS1Msg', '正在连 ' + u + ' …');
      fetch(u + '/health', { cache: 'no-store' }).then(function (r) {
        if (!r || !r.ok) { throw new Error('HTTP ' + (r && r.status)); }
        return r.json();
      }).then(function (d) {
        msg('khOnbS1Msg', '连上了：版本 ' + ((d && d.release && d.release.versionName) || '未知'), 'ok');
        $('khOnbS1').style.display = 'none';
        $('khOnbS2').style.display = '';
        bars(2);
        $('khOnbHub').setAttribute('data-hub', u);
      }).catch(function (e) {
        msg('khOnbS1Msg', '连不上：' + ((e && e.message) || e) + '（检查两台是否同网段、中枢是否在跑、防火墙）', 'bad');
      });
    };

    /* ② 通过（无论口令还是配对码）→ ③ */
    function s2Finish(u, tk) {
      msg('khOnbS2Msg', '验证通过', 'ok');
      store('kh_hub_url', u);
      storeRaw('khHub', u);
      /* 口令必须裸写：store() 会 JSON.stringify，取出来带引号 → 请求头 "Q7YY…" ≠ 中枢口令 → 全站 401。
         这是 2026-12-19 真机更新下载 401 的根因，历史已经写进去的带引号值由 khAccessToken 清洗兜住。 */
      if (tk) { storeRaw('kh_access_token', tk); }
      $('khOnbS2').style.display = 'none';
      $('khOnbS3').style.display = '';
      $('khOnbDone').style.display = '';
      bars(3);
      /* ③ 拉片库：只要条数，不落库（重载后正常流程会落） */
      fetch(u + '/vod-config.json', { cache: 'no-store' }).then(function (r) {
        return r.ok ? r.json() : null;
      }).then(function (v) {
        var n = (v && Array.isArray(v.resources)) ? v.resources.length : 0;
        $('khOnbS3Text').textContent = '中枢上有 ' + n + ' 条片源。点「完成，进入」就开始同步。';
        msg('khOnbS3Msg', n ? '' : '中枢暂时没给出片库（也许还没建库），先进入也能用。', n ? 'ok' : 'bad');
      }).catch(function () {
        $('khOnbS3Text').textContent = '片库暂时没取到，先进入也能用。';
      });
    }

    /* ② 口令 → ③ */
    $('khOnbS2Next').onclick = function () {
      var u = $('khOnbHub').getAttribute('data-hub') || norm($('khOnbHub').value);
      var tk = String($('khOnbToken').value || '').trim();
      msg('khOnbS2Msg', '正在验证…');
      var h = { 'cache': 'no-store' };
      if (tk) { h['X-KH-Access-Token'] = tk; }
      fetch(u + '/api/manifest', { cache: 'no-store', headers: h }).then(function (r) {
        if (r && (r.status === 401 || r.status === 403)) {
          msg('khOnbS2Msg', '口令不对（中枢拒绝了）。要不先留空试试，或回中枢那边确认口令。', 'bad');
          return null;
        }
        return (r && r.ok) ? r.json() : null;
      }).then(function (d) {
        if (d === null) { return; }
        s2Finish(u, tk);
      }).catch(function (e) {
        msg('khOnbS2Msg', '请求失败：' + ((e && e.message) || e), 'bad');
      });
    };

    /* ② 配对码（借鉴 Jellyfin Quick Connect）：设备显示 6 位码 → 电脑设备面板点允许 → 取回口令 */
    var pairTimer = 0;
    function pairMsg(html, cls) {
      var el = $('khOnbPairMsg');
      if (!el) { return; }
      el.innerHTML = html || '';
      el.className = 'msg' + (cls ? ' ' + cls : '');
    }
    $('khOnbPairBtn').onclick = function () {
      var u = $('khOnbHub').getAttribute('data-hub') || norm($('khOnbHub').value);
      if (!u) { msg('khOnbS2Msg', '先回上一步填中枢地址', 'bad'); return; }
      if (pairTimer) { clearInterval(pairTimer); pairTimer = 0; }
      var btn = this;
      btn.disabled = true;
      pairMsg('正在向中枢申请配对码…');
      fetch(u + '/api/pair/request', { method: 'POST', headers: { 'Content-Type': 'application/json', 'cache': 'no-store' }, body: JSON.stringify({ name: '开鸿设备 · 鸿汇影' }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d || !d.ok) { btn.disabled = false; pairMsg('申请失败：' + ((d && d.error) || '中枢没有响应配对码接口（旧版中枢？）'), 'bad'); return; }
          var code = String(d.code || '');
          pairMsg('配对码 <b style="font:700 26px/1.3 ui-monospace,monospace;letter-spacing:4px;color:#165dff">' + esc(code) + '</b><br>' +
            '请打开电脑端鸿汇影的「设备面板」→ 配对码区块 → 点「允许接入」。<br>等待中…（3 分钟内有效）');
          var uu = u;
          var polls = 0;
          pairTimer = setInterval(function () {
            polls++;
            if (polls > 95) { clearInterval(pairTimer); pairTimer = 0; btn.disabled = false; pairMsg('等待超时，配对码已失效，请重新点「用配对码接入」', 'bad'); return; }
            fetch(uu + '/api/pair/status?code=' + encodeURIComponent(code), { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (s) {
              if (!s || !s.ok) { return; }
              if (s.status === 'approved') {
                clearInterval(pairTimer); pairTimer = 0; btn.disabled = false;
                pairMsg('电脑已允许接入 ✓', 'ok');
                s2Finish(uu, s.token || '');
              } else if (s.status === 'expired') {
                clearInterval(pairTimer); pairTimer = 0; btn.disabled = false;
                pairMsg('配对码过期了，请重新点「用配对码接入」生成新的', 'bad');
              }
            }).catch(function () {});
          }, 2000);
        }).catch(function (e) {
          btn.disabled = false;
          pairMsg('申请失败：' + ((e && e.message) || e), 'bad');
        });
    };

    /* 完成 */
    $('khOnbDone').onclick = function () {
      done();
      try { location.reload(); } catch (e) {}
    };

    /* 跳过：当本机模式用，记一笔免得每次弹 */
    $('khOnbSkip').onclick = function () {
      done();
      root.parentNode.removeChild(root);
    };
  }

  /* 启动：走过了就什么都不做；没走过先探同源中枢。
     ?onboard=1 是调试/演示用：跳过同源探测，直接弹（但排在首运声明之后）。 */
  function boot() {
    /* 1.7.203：中枢从「入门前提」降级为「可选增强」。
       以前每次首次启动都先弹一个要填 IP 的框，单机客户直接被挡在门外；
       更糟的是同一台电脑双系统切换过来时中枢物理上不可能在运行，
       自动发现必然超时，客户看到「正在局域网探测」然后什么也没有，会认定软件坏了。
       现在默认什么都不弹：片库、直播、端上采集、网页源解析都不需要中枢。
       真要接中枢的（另有一台常开电脑），走设置页「接入中枢（可选）」，或 ?onboard=1。 */
    if (force) { waitConsent(show); return; }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
  try { window.khOnboardForce = function () { show(); }; } catch (e) {}
})();