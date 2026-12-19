/* 桌面端首启三条提示（1.7.158o）
   ------------------------------------------------------------------
   背景：kh-onboard.js 的中枢三步向导只对设备端生效 —— 桌面版自带中枢，/health 一通
   就直接标记完成，所以 Win 客户第一次打开看到的是「一个已经有片库的首页」，没有任何说明。
   实测客户的三类困惑正好对应三条：不会找片、卡了直接关软件、出问题只会说「打不开」。
   这里只弹一次，正文每条不超过两行，按钮只有一个。
   排期：等首运声明（#khConsentOverlay）消失后再弹，两个浮层不抢。 */
(function () {
  var KEY = 'kh_win_guide_v1';
  var force = location.search.indexOf('winguide=1') >= 0;
  try { if (!force && localStorage.getItem(KEY) === '1') { return; } } catch (e) { return; }
  /* 设备端（HAP）已有三步向导，不重复打扰 */
  try { if (/Kaihong|HonghubApp|OHOS/i.test(navigator.userAgent || '')) { return; } } catch (e) {}

  function ready() { return !!document.querySelector('#nav button[data-view]'); }
  function waitConsent(fn) {
    if (!document.getElementById('khConsentOverlay')) { fn(); return; }
    var t = 0;
    var timer = setInterval(function () {
      t += 300;
      if (!document.getElementById('khConsentOverlay')) { clearInterval(timer); fn(); }
      else if (t > 120000) { clearInterval(timer); }
    }, 300);
  }

  function show() {
    if (document.getElementById('khWinGuide')) { return; }
    var css = ''
      + '#khWinGuide{position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;'
      + 'background:rgba(6,8,14,.72);}'
      + '#khWinGuide .wg{width:min(470px,calc(100vw - 40px));background:#12141F;border:1px solid #262B3D;'
      + 'border-radius:14px;padding:22px 22px 18px;color:#E6E9F2;box-shadow:0 24px 60px rgba(0,0,0,.55);}'
      + '#khWinGuide h3{margin:0 0 4px;font-size:17px;font-weight:600;color:#fff;}'
      + '#khWinGuide .sub{margin:0 0 14px;font-size:12px;color:#8C93A8;}'
      + '#khWinGuide ol{margin:0;padding:0;list-style:none;}'
      + '#khWinGuide li{display:flex;gap:10px;padding:11px 0;border-top:1px solid #1E2233;}'
      + '#khWinGuide li:first-child{border-top:0;padding-top:4px;}'
      + '#khWinGuide .n{flex:0 0 22px;height:22px;border-radius:50%;background:rgba(255,77,94,.16);'
      + 'color:#FF6B7D;font-size:12px;line-height:22px;text-align:center;font-weight:600;}'
      + '#khWinGuide .t{font-size:13px;line-height:1.6;color:#C9CEDC;}'
      + '#khWinGuide .t b{color:#fff;font-weight:600;}'
      + '#khWinGuide .ft{display:flex;justify-content:flex-end;margin-top:14px;}'
      + '#khWinGuide button{background:linear-gradient(135deg,#FF4D5E,#FF7A5C);color:#fff;border:0;'
      + 'border-radius:9px;padding:9px 20px;font-size:13px;cursor:pointer;}'
      + '#khWinGuide button:hover{filter:brightness(1.08);}';
    var st = document.createElement('style');
    st.textContent = css;
    document.head.appendChild(st);

    var box = document.createElement('div');
    box.id = 'khWinGuide';
    box.innerHTML = '<div class="wg">'
      + '<h3>第一次用，先看这三条</h3>'
      + '<p class="sub">只弹这一次。</p>'
      + '<ol>'
      + '<li><span class="n">1</span><span class="t"><b>找片</b>：顶部搜索框直接打片名；或把鼠标放首页往下滚，推荐会继续加载。</span></li>'
      + '<li><span class="n">2</span><span class="t"><b>卡住别关软件</b>：播放页右侧点「换个源」。大多数卡顿是这一路源慢，换一路就好。</span></li>'
      + '<li><span class="n">3</span><span class="t"><b>出问题先说一声</b>：左侧点「🩺 问题」，里面的诊断信息会自动带上，比自己描述快得多。</span></li>'
      + '</ol>'
      + '<div class="ft"><button id="khWinGuideOk">知道了</button></div>'
      + '</div>';
    document.body.appendChild(box);
    document.getElementById('khWinGuideOk').onclick = function () {
      try { localStorage.setItem(KEY, '1'); } catch (e) {}
      box.remove();
    };
  }

  function boot() {
    waitConsent(function () {
      var t = 0;
      var timer = setInterval(function () {
        t += 400;
        if (ready()) { clearInterval(timer); show(); }
        else if (t > 20000) { clearInterval(timer); }
      }, 400);
    });
  }

  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', boot); }
  else { boot(); }
})();