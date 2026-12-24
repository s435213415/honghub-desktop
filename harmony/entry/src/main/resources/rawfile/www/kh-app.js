/* HongHub 前端模块：事件委托/手势/启动/桌面适配/字幕/中英/搜索/设置/同步
   由 app/index.html 单文件版拆分（1.7.72 模块化），按 <script> 顺序加载，顶层函数/常量共享全局作用域。 */
/* 客户端错误中文化：把 Failed to fetch / NetworkError / timeout 等转成用户能看懂的话 */
function khErrText(e){
  var raw = String((e && e.message) || e || '');
  if(/HTTP\s*429|Too Many/i.test(raw)) return '操作太频繁，请稍后再试';
  if(/HTTP\s*40[13]|Forbidden/i.test(raw)) return '没有权限或服务器拒绝访问';
  if(/HTTP\s*404/i.test(raw)) return '接口不存在（可能需要更新版本）';
  if(/HTTP\s*5\d\d/i.test(raw)) return '服务器暂时异常';
  if(/ERR_CONNECTION_REFUSED|ECONNREFUSED/i.test(raw)) return '连接被拒绝：服务未启动或端口不对';
  if(/ERR_NAME_NOT_RESOLVED|ENOTFOUND|getaddrinfo/i.test(raw)) return '找不到服务器：请检查网络或地址是否写错';
  if(/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i.test(raw)) return '网络已断开，请检查网络连接';
  if(/ERR_CONNECTION_TIMED_OUT|ETIMEDOUT/i.test(raw)) return '连接超时，请检查网络后重试';
  if(/ERR_FILE_NOT_FOUND|ENOENT/i.test(raw)) return '找不到文件或目录';
  if(/ENOSPC/i.test(raw)) return '磁盘空间不足，请先清理磁盘';
  if(/EACCES|EPERM/i.test(raw)) return '没有权限操作该文件或目录';
  if(/EBUSY/i.test(raw)) return '文件正被占用，请关闭相关程序后重试';
  if(/AbortError|aborted/i.test(raw)) return '操作已取消';
  if(/timeout|timed out|abort/i.test(raw)) return '网络超时，请检查网络后重试';
  if(/Failed to fetch|NetworkError|Load failed|network/i.test(raw)) return '连不上服务器，请检查网络或地址';
  if(/JSON|Unexpected token/i.test(raw)) return '返回数据格式异常';
  return raw || '未知原因';
}
if(typeof window !== 'undefined') window.khErrText = khErrText;
/* ---------------- 事件绑定（统一委托） ---------------- */
/* 仓内站点搜索：直接过滤已渲染的 .siteitem，不重绘、不丢焦点 */
function khWhSiteFilter(q){
  q = String(q || '').trim().toLowerCase();
  var items = document.querySelectorAll('.siteitem[data-name]');
  for(var i = 0; i < items.length; i++){
    var hit = !q || (items[i].getAttribute('data-name') || '').indexOf(q) >= 0;
    items[i].style.display = hit ? '' : 'none';
  }
}
els.main.addEventListener('input', function(e){
  if(e.target && e.target.id === 'liveSearch'){
    state.liveKeyword = e.target.value;
    state.liveSearchFocus = true;
    clearTimeout(state.liveSearchTimer);
    state.liveSearchTimer = setTimeout(function(){ render(); }, 180);
  }
});
/* 电脑端：在卡片行上滚动鼠标滚轮即横向滚动 */
els.main.addEventListener('wheel', function(e){
  var row = e.target && e.target.closest ? e.target.closest('.row') : null;
  if(!row) return;
  if(Math.abs(e.deltaY) > Math.abs(e.deltaX)){
    var max = row.scrollWidth - row.clientWidth;
    if(max > 2){ e.preventDefault(); row.scrollLeft += e.deltaY; }
  }
}, {passive:false});
/* 动作分发（data-act）：抽成具名函数，好让播放层也挂同一套。
   1.7.151 修：#playerLayer 是 #main 的兄弟节点，以前只挂在 #main 上，
   于是播放页右栏「播放工具」（片头片尾 / 缓冲 / 字幕偏移）的按钮点了没反应。 */
function khActClick(e){  var node = e.target.closest('[data-act]');
  if(!node) return;
  var act = node.getAttribute('data-act');
  var idx;
  /* 场次卡一类「div 充当按钮」的控件补键盘可达：Enter / 空格触发同一动作（1.7.80） */
els.main.addEventListener('keydown', function(e){
  if(e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
  var n = e.target.closest('[data-act]');
  if(!n) return;
  var tg = String(n.tagName || '').toUpperCase();
  if(tg === 'BUTTON' || tg === 'A' || tg === 'INPUT' || tg === 'SELECT' || tg === 'TEXTAREA') return;
  e.preventDefault();
  n.click();
});
  if(act === 'boot-retry'){
    toast('正在重新同步云端内容…');
    khBootSync(true);
  } else if(act === 'play'){
    var m = findMovie(node.getAttribute('data-id'));
    if(!m) return;
    if(typeof khLog === 'function') khLog('INFO', 'play', '点开 ' + String(m.title || '') + ' · 集数 ' + String(m.epsN || 1) + ' · 本地分集 ' + ((m.eps && m.eps.length) || 0));
    /* 1.7.90 点击行为（清单 #51）：偏好「先看简介」时第一次点击只展开简介，第二次才播 */
    try{
      var _arm = (window.KHPREF && window.KHPREF.needsArm)
        ? window.KHPREF.needsArm(khPref().openMode, !!node.getAttribute('data-armed'))
        : (khPref().openMode === 'detail' && !node.getAttribute('data-armed'));
      if(_arm && node.classList && node.classList.contains('card')){
        node.setAttribute('data-armed', '1');
        node.classList.add('card-armed');
        toast('已展开简介，再点一次开始播放');
        return;
      }
    }catch(e){}
    if(typeof khLoadItemEps === 'function' && Number(m.epsN) > 1 && !(m.eps && m.eps.length > 1)){
      /* 1.7.144：分集不在本地（快照只带集数），先取这一条的选集再进播放器 */
      toast('正在加载选集…');
      khLoadItemEps(m, function(){ openPlayer(m); });
      return;
    }
    openPlayer(m);
  } else if(act === 'live-go'){
    /* 搜索结果里的直播命中：按频道名回到内置频道表，找不到就提示 */
    var _ln = node.getAttribute('data-name') || '';
    var _lch = (window.LIVE_CHANNELS || []).filter(function(c){ return String(c.name) === _ln; })[0];
    if(_lch && typeof openLiveChannel === 'function') openLiveChannel(_lch, 0);
    else toast('这个频道已不在内置列表里');
  } else if(act === 'epnext-now'){
    var _pe = Number(state.pendingEp) || 0;
    khCancelAutoNext(false);
    if(_pe > 0){ try{ khSelectEp(_pe); }catch(e2){ toast('接下一集失败，请手动点选集'); } }
  } else if(act === 'autonext-now'){
    var _nn = findMovie(state.pendingNext);
    var _fq = !!state.pendingFromQueue;
    if(_fq && state.movie){ var _wl = getWatchLater(); var _wi = _wl.indexOf(state.movie.id); if(_wi >= 0){ _wl.splice(_wi, 1); setStore('kh_watchlater', _wl); } }
    khCancelAutoNext(false);
    if(_nn) openPlayer(_nn);
  } else if(act === 'rec-play'){
    var _rm = findMovie(node.getAttribute('data-id'));
    khCancelAutoNext(true);
    if(_rm) openPlayer(_rm);
  } else if(act === 'autonext-cancel'){
    khCancelAutoNext(true);
    toast('已取消自动播放');
  } else if(act === 'view'){
    khPauseOnLeave();
    state.view = node.getAttribute('data-view'); state.gridShown = 0; render();
  } else if(act === 'cat'){
    state.category = node.getAttribute('data-cat'); state.gridShown = 0; render();
  } else if(act === 'grid-more'){
    /* 1.7.152：中枢分页模式下向中枢要下一页（回来自动重绘）；离线/旧模式仍按本地分批多铺 120 张 */
    if(typeof khLibMore === 'function' && khLibMore()){ toast('正在加载下一页…'); render(); }
    else {
      state.gridShown = (state.gridShown > 0 ? state.gridShown : 120) + 120; render();
    }
    try{ var _gm = document.querySelector('[data-act="grid-more"]'); if(_gm && _gm.scrollIntoView) _gm.scrollIntoView({ block: 'center' }); }catch(e){}
  } else if(act === 'seed-retry'){
    /* 1.7.201：内置片库读取失败后的显式重试。
       旧逻辑一旦首次读失败就把 loaded 钉成 true，整个会话不再重试，客户只能重装。 */
    if(typeof khSeedEnsure === 'function'){
      toast('正在重新读取内置片库…');
      khSeedEnsure(true).then(function(list){
        var n = (list && list.length) || 0;
        toast(n ? ('内置片库已恢复 ' + n + ' 部') : '仍读不到内置片库，请到「诊断」看原因');
        render();
      });
    }
  } else if(act === 'search-more'){
    if(typeof khSearchMore === 'function' && khSearchMore()){ toast('正在加载更多结果…'); render(); }
  } else if(act === 'search-cat'){
    state.searchCat = node.getAttribute('data-cat') || ''; render();
  } else if(act === 'search-allcat'){
    /* 1.7.198：搜索空态的「全库再搜一次」—— 清掉分类限制，关键词不动 */
    state.searchCat = '';
    try{ if(typeof khSearchMore === 'function') khSearchMore(); }catch(e0){}
    render();
  } else if(act === 'search-actor'){
    /* 1.7.196：点主演标签 → 关播放器回到列表，按这位演员搜全库。
       顺手记下刚才在看哪部，搜索页顶部给「回到《xx》」。 */
    var _actor = node.getAttribute('data-name') || '';
    if(!_actor) return;
    try{ if(state.movie && state.movie.id) state.khBack = { id: state.movie.id, title: state.movie.title }; }catch(eA0){}
    try{ closePlayer(); }catch(eA){}
    state.keyword = _actor;
    state.searchCat = '';
    try{ if(els.search) els.search.value = _actor; }catch(eB){}
    state.view = 'search';
    try{ khSearchHistPush(_actor); }catch(eC){}
    render();
    toast('按演员「' + _actor + '」找片');
  } else if(act === 'back-to-movie'){
    /* 1.7.196：从演员搜索回到刚才那部 */
    var _mid = node.getAttribute('data-mid') || '';
    var _mm = _mid ? findMovie(_mid) : null;
    if(_mm){ state.khBack = null; openPlayer(_mm); }
    else { toast('这部片已经不在片库里了'); }
  } else if(act === 'shot-log'){
    khShotLogShow();
  } else if(act === 'site-add'){
    addSite();
  } else if(act === 'site-cancel'){
    state.editIndex = -1; render();
  } else if(act === 'site-edit'){
    startEdit(parseInt(node.getAttribute('data-index'), 10));
  } else if(act === 'site-up'){
    moveUp(parseInt(node.getAttribute('data-index'), 10));
  } else if(act === 'site-open'){
    /* 打开前再校验一次：只放行 http(s)，挡掉被篡改的 data-url（javascript:/data: 等） */
    var ou = node.getAttribute('data-url') || '';
    if(!/^https?:\/\//i.test(ou)){ toast('链接协议不合法，已拦截'); return; }
    /* 1.7.95 平台入口域名守卫（台账 P0-04）：域名不在官方清单时第一次不打开，
       提示真实 host，3 秒内再点同一个链接才放行，并把这个 host 记进本机信任表（上限 30）。 */
    if(window.KHGUARD){
      var gr = window.KHGUARD.check(ou);
      if(gr.bad){ toast(gr.reason || '地址不合法，已拦截'); return; }
      if(gr.ask){
        var pend = state.siteConfirm;
        if(!pend || pend.url !== ou || (Date.now() - (pend.at || 0)) > 3000){
          state.siteConfirm = { url: ou, host: gr.host, at: Date.now() };
          toast('⚠ 域名 ' + gr.host + ' 不在平台官方清单 · 3 秒内再点一次才打开');
          return;
        }
        try { window.KHGUARD.trust(gr.host); } catch(e0){}
        state.siteConfirm = null;
      }
    }
    try { markSiteOpen(ou); } catch(e) {}
    openSite(ou, node.getAttribute('data-mode') || 'pc');
  } else if(act === 'plat-copy'){
    var cu = node.getAttribute('data-url') || '';
    var okCopy = false;
    try{ if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(cu); okCopy = true; } }catch(e){}
    if(!okCopy){
      var cta = document.createElement('textarea');
      cta.value = cu; cta.style.position = 'fixed'; cta.style.opacity = '0';
      document.body.appendChild(cta); cta.select();
      try{ okCopy = document.execCommand('copy'); }catch(e2){}
      document.body.removeChild(cta);
    }
    toast(okCopy ? '链接已复制：' + hostOf(cu) : '复制失败，请长按条目手动复制');
  } else if(act === 'plat-probe'){
    toast('正在巡检 ' + BUILTIN_SITES.length + ' 个平台入口…');
    probePlatforms(true);
  } else if(act === 'plat-sort'){
    state.platSort = node.getAttribute('data-sort') === 'rate' ? 'rate' : 'default';
    toast(state.platSort === 'rate' ? '已按本机 7 天实测可播率排序（无数据的平台不伪造百分比）' : '已恢复默认排序');
    render();
  } else if(act === 'site-batch'){
    batchAddSites();
  } else if(act === 'site-probe'){
    toast('正在探测自建站点…');
    probeCustomSites(true);
  } else if(act === 'live-backup-add'){
    var chEl = document.getElementById('liveBackupCh');
    var uEl2 = document.getElementById('liveBackupUrl');
    var cid = chEl ? chEl.value : '';
    var bu = uEl2 ? normalizeSiteUrl(uEl2.value) : '';
    if(!cid){ toast('请选择频道'); return; }
    if(!bu || !/\.(m3u8|mp4)(\?|$)/i.test(bu)){ toast('请填 m3u8 / mp4 直链'); return; }
    var bkm = getStore('kh_live_backup', {}) || {};
    bkm[cid] = (bkm[cid] || []).concat([bu]).slice(0, 3);
    setStore('kh_live_backup', bkm);
    toast('已给该频道加了一条备用线路');
    render();
  } else if(act === 'cat-year'){
    state.catYear = node.getAttribute('data-y') || '全部';
    render();
  } else if(act === 'cat-tag'){
    state.catTag = node.getAttribute('data-t') || '全部';
    render();
  } else if(act === 'guard-clear'){
    if(window.KHGUARD){
      var _n = window.KHGUARD.trustList().length;
      window.KHGUARD.clearTrust();
      toast('已清空 ' + _n + ' 个已信任域名，下次打开会重新提示');
      render();
    }
  } else if(act === 'watchlater-del'){
    var wid = node.getAttribute('data-id');
    var wlist = getWatchLater().filter(function(x){ return x !== wid; });
    setStore('kh_watchlater', wlist);
    toast('已移除');
    render();
  } else if(act === 'watchsub-del'){
    var sid = node.getAttribute('data-id');
    var sm = watchSubMeta(); delete sm[sid]; setStore('kh_watchlist_meta', sm);
    var slist = getWatchSub().filter(function(x){ return x !== sid; });
    setStore('kh_watchlist', slist);
    var smovie = findMovie(sid);
    if(smovie) syncWatchSub('remove', smovie);
    if(typeof KH_VOD_UPD !== 'undefined') KH_VOD_UPD.items = (KH_VOD_UPD.items || []).filter(function(x){ return x.id !== sid; });
    toast('已取消追剧订阅');
    render();
  } else if(act === 'vodupd-dismiss'){
    khVodUpdatesDismiss(node.getAttribute('data-id'), false);
  } else if(act === 'vodupd-open'){
    khVodUpdatesDismiss(node.getAttribute('data-id'), true);
  } else if(act === 'site-group-filter'){
    state.siteGrp = node.getAttribute('data-g') || '全部';
    render();
  } else if(act === 'font-save'){
    var fEl = document.getElementById('khFontSel');
    var fv = Number(fEl ? fEl.value : 100) || 100;
    setStore('kh_font_scale', fv);
    try{ document.body.style.zoom = fv === 100 ? '' : String(fv / 100); }catch(e){}
    toast(fv === 100 ? '已恢复标准字号' : '界面已放大到 ' + fv + '%');
  } else if(act === 'compat-save'){
    var cpEl = document.getElementById('khCompatSel');
    var cp = Number(cpEl ? cpEl.value : 0) === 1 ? 1 : 0;
    setStore('kh_compat_mode', cp);
    state.compatMode = cp === 1;
    toast(cp ? '兼容模式已开启：对接下来播放的片源生效（低码率起步、关闭解码 Worker）' : '已恢复标准播放');
  } else if(act === 'decode-save'){
    var dcEl = document.getElementById('khDecodeSel');
    var dm = String((dcEl && dcEl.value) || 'auto');
    if(['auto','hard','soft'].indexOf(dm) < 0) dm = 'auto';
    if(!window.khDecode || typeof window.khDecode.set !== 'function'){ toast('当前环境不支持切换视频解码方式'); return; }
    setStore('kh_decode_mode', dm);
    window.khDecode.set(dm).then(function(r){
      if(r && r.ok){
        var di = window.__khDecodeInfo || {};
        di.saved = dm;
        window.__khDecodeInfo = di;
        try{ khUpdateDecodeBtn(); }catch(e0){}
        toast(dm === 'soft' ? '已设为软解优先：重启软件后改用 CPU 解码' : (dm === 'hard' ? '已设为硬解优先：重启软件后优先用显卡解码' : '已设为自动：重启软件后按系统能力选择解码'));
        try{ if(window.khDecode && typeof window.khDecode.get === 'function') window.khDecode.get().then(function(g){ if(g && g.ok){ window.__khDecodeInfo = g; try{ if(state.view === 'settings') render(); }catch(e0){} } }); }catch(e1){}
      } else {
        toast('保存失败：' + ((r && r.reason) || '主进程未接受'));
      }
    }).catch(function(e){ toast('保存失败：' + ((e && e.message) || e)); });
  } else if(act === 'eq-save'){
    var eqEl = document.getElementById('khEqSel');
    var eqOn = Number(eqEl ? eqEl.value : 0) === 1;
    khSetLoudnessEq(eqOn);
  } else if(act === 'cast-probe'){
    if(window.khCast){
      window.khCast.detect().then(function(r){
        toast(r && r.supported
          ? ('本机可做 SSDP 发现' + (r.via === 'ssdp' ? '，点「🔍 发现投屏设备」列设备' : '') + '；片源经本机局域网转发后真实推送')
          : ((r && r.reason) || '当前环境不支持投屏'));
      }).catch(function(){ toast('投屏能力检测失败：当前环境不可用'); });
    }else{
      toast('当前环境（浏览器 / 设备端 WebView）不支持局域网投屏');
    }
  } else if(act === 'cast-discover'){
    khDlnaDiscover();
  } else if(act === 'autoupd-save'){
    var auEl = document.getElementById('khAutoUpd');
    var au = Number(auEl ? auEl.value : 0) === 1 ? 1 : 0;
    setStore('kh_auto_update', au);
    toast(au ? '自动升级已开启：发现新版自动下载+校验+进安装向导（安装仍需你确认，失败不重试）' : '自动升级已关闭（手动点更新横幅）');
  } else if(act === 'silentins-save'){
    var siEl = document.getElementById('khSilentIns');
    var si = Number(siEl ? siEl.value : 0) === 1 ? 1 : 0;
    setStore('kh_silent_install', si);
    toast(si
      ? '已开启自动覆盖安装：新版校验通过后自动退出 → 覆盖 → 自动重开（安装版走 Setup 静默覆盖，免安装版走 zip 自覆盖，起不来会回滚旧版）'
      : '已改回弹向导安装：安装包校验通过后由你点「下一步」');
  } else if(act === 'autostart-save'){
    var asEl = document.getElementById('khAutostartSel');
    var want = Number(asEl ? asEl.value : 0) === 1;
    if(!window.khAutostart){ toast('当前环境不支持开机自启'); return; }
    window.khAutostart.set(want).then(function(r){
      if(r && r.ok){
        setStore('kh_autostart', r.open ? 1 : 0);
        toast(r.open ? '已开启开机自启：下次登录系统后自动启动' : '已关闭开机自启');
      } else {
        toast('开机自启设置失败：' + (r && r.msg || '系统拒绝'));
      }
    }).catch(function(){ toast('开机自启设置失败：当前环境不可用'); });
  } else if(act === 'rollback-go'){
    var rbEl = document.getElementById('khRollbackSel');
    var rv = rbEl ? String(rbEl.value || '') : '';
    if(!rv){ toast('先在列表里选一个归档版本'); return; }
    khDoRollback(rv, function(){});
  } else if(act === 'pin-clear'){
    try{ localStorage.removeItem('kh_pinned_version'); }catch(e){}
    toast('已解除版本固定，恢复跟随最新版');
    render();
  } else if(act === 'display-save'){
    var thEl = document.getElementById('khThemeSel'), lgEl = document.getElementById('khLangSel'), seEl = document.getElementById('khSeniorSel');
    var th = thEl ? String(thEl.value) : 'dark';
    setStore('kh_theme', th);
    setStore('kh_night', th === 'night' ? 1 : 0);   /* 旧开关同步，兼容其它读取点 */
    setStore('kh_lang', lgEl ? String(lgEl.value) : 'zh');
    setStore('kh_senior', Number(seEl ? seEl.value : 0) === 1 ? 1 : 0);
    var szEl = document.getElementById('khSubSizeSel'), poEl = document.getElementById('khSubPosSel');
    var selSize = (szEl && KH_SUB_SIZES[szEl.value]) ? szEl.value : 'm';
    var selPos = Number(poEl ? poEl.value : 8);
    if (KH_SUB_POS.indexOf(selPos) < 0) selPos = 8;
    setStore('kh_sub_style', { size: selSize, pos: selPos });
    if (window.KHP2) { try { khP2CfgSave({ subPos: selPos }); } catch(e0) {} }
    khApplyDisplay();
    khApplyLang();
    khApplySubStyle();
    toast('显示设置已保存并生效');
  } else if(act === 'settings-reset'){
    if(!confirm('恢复默认设置？\n还原：中枢地址、定时关闭、字号、倍速、自动升级、夜间/长辈模式、固定版本。\n不动：收藏、历史、稍后再看、自添加片源与平台、访问口令。')) return;
    try{ khSnapPush('reset'); }catch(e){}
    khResetSettings();
    toast('已恢复默认设置（收藏/历史/片单未动）');
    render();
  } else if(act === 'sleep-save'){
    var sEl = document.getElementById('khSleepSel');
    var sm = Number(sEl ? sEl.value : 0) || 0;
    setStore('kh_sleep_min', sm);
    armSleepTimer();
    toast(sm ? ('已设置：播放 ' + sm + ' 分钟后自动停止') : '已关闭定时停止');
  } else if(act === 'hub-save'){
    var hEl = document.getElementById('hubUrl');
    var hu = hEl ? normalizeSiteUrl(hEl.value) : '';
    /* 1.7.105：桌面端读 kh_hub_url，设备端（HAP 变体）读 khHub —— 以前只写前者，
       在设备上改了地址重启后又被构建时注入的地址盖回去，看起来像「存了没用」。两个键一起写。 */
    if(!hu){ setStore('kh_hub_url', ''); try{ localStorage.removeItem('khHub'); }catch(e){} toast('已清空中枢地址（改回本机模式）'); render(); return; }
    hu = hu.replace(/\/$/, '');
    setStore('kh_hub_url', hu);
    try{ localStorage.setItem('khHub', hu); }catch(e){}
    toast('中枢地址已保存，重启页面后生效');
    render();
  } else if(act === 'hub-test'){
    var hEl2 = document.getElementById('hubUrl');
    var hu2 = hEl2 ? normalizeSiteUrl(hEl2.value) : '';
    if(!hu2){ toast('先填中枢地址，如 http://192.168.1.10:8890'); return; }
    toast('正在测试 ' + hu2 + ' …');
    khFetch(hu2.replace(/\/$/, '') + '/api/manifest', { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){ toast('连上了：版本 ' + ((d && d.release && d.release.latest && d.release.latest.versionName) || '未知')); })
      .catch(function(e){ toast('连不上：' + khErrText(e) + '（检查地址、端口与口令）'); });
  } else if(act === 'hub-scan'){
    /* 局域网自动发现：原生侧 UDP 广播问一句，中枢答自己的地址。
       填进输入框并直接写库，省掉「去哪查 IP」这一步。 */
    if(!window.khHubScan || !window.khHubScan.supported){ toast('这台设备不支持自动发现（只有开鸿设备能扫局域网）'); return; }
    toast('正在局域网里找中枢…');
    window.khHubScan.scan(2200).then(function(r){
      if(!r || !r.ok || !r.hubs || !r.hubs.length){ toast((r && r.reason) || '没找到中枢'); return; }
      var h = r.hubs[0];
      var u = (h.urls && h.urls[0]) || '';
      if(!u){ toast('找到了中枢，但没有可用地址'); return; }
      var el = document.getElementById('hubUrl');
      if(el){ el.value = u; }
      setStore('kh_hub_url', u);
      try{ localStorage.setItem('khHub', u); }catch(e){}
      var more = r.hubs.length > 1 ? ('（另有 ' + (r.hubs.length - 1) + ' 个）') : '';
      toast('找到「' + (h.name || '中枢') + '」v' + (h.ver || '?') + '：' + u + more + '，已填好，重启页面生效');
    }, function(e){ toast('发现失败：' + khErrText(e)); });
  } else if(act === 'queue-retry'){
    var qr = getStore('khQueueLog', []) || [];
    var idx = parseInt(node.getAttribute('data-index'), 10);
    if(isNaN(idx) || !qr[idx]) { toast('记录不存在'); return; }
    toast('已重新请求执行：' + (qr[idx].label || qr[idx].action));
    setTimeout(khQueuePoller, 300);
  } else if(act === 'res-probe'){
    probeMovieSources(true);
  } else if(act === 'kh-upgrade-install'){
    khUpgradeInstall(window.KH_RELEASE && window.KH_RELEASE.latest);
  } else if(act === 'kh-check-update'){
    requestSourceUpdate();
    toast('正在检查云端版本与源清单…');
  } else if(act === 'kh-hap-saved'){
    khHapSavedList();
  } else if(act === 'kh-hap-clear'){
    khHapClear();
  } else if(act === 'kh-hap-reinstall'){
    khHapReinstall(node.getAttribute('data-path') || '');
  } else if(act === 'src-update'){
    requestSourceUpdate();
    toast('正在检查云端源清单…');
  } else if(act === 'ops-refresh'){
    khAdminOpsRefresh();
  } else if(act === 'ops-refill'){
    khAdminOpsRun('refill');
  } else if(act === 'ops-collect'){
    khAdminOpsRun('collect');
  } else if(act === 'ops-backfill'){
    khAdminOpsRun('backfill');
  } else if(act === 'ops-health'){
    /* 1.7.164：片库体检。全库逐条探活，出死链清单；不自动剔除，先看报告再决定。 */
    toast('片库体检开始（全库真实探活，别关窗口）…');
    khFetch('/api/vod/health/run', { method:'POST', cache:'no-store', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ concurrency: 20 }) })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if(!d || !d.ok) toast('没启动：' + ((d && d.error) || '未知原因'));
        else setTimeout(khAdminOpsRefresh, 2000);
      })
      .catch(function(e){ toast('触发失败：' + khErrText(e)); });
  } else if(act === 'ops-proxy-save'){
    khAdminProxySave(false);
  } else if(act === 'ops-proxy-off'){
    khAdminProxySave(true);
  } else if(act === 'ops-sites'){
    khAdminOpsRefresh();
    toast('正在重新读取站点状态…');
  } else if(act === 'ops-site-set'){
    var _sn = node.getAttribute('data-name') || '';
    var _to = node.getAttribute('data-to') === 'on' ? 'on' : 'off';
    khFetch('/api/vod/sites/set', { method:'POST', cache:'no-store', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ name:_sn, status:_to }) })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if(d && d.ok){ toast((_to === 'on' ? '已恢复：' : '已停用：') + _sn); khAdminOpsRefresh(); }
        else toast('没生效：' + ((d && d.error) || '未知原因'));
      })
      .catch(function(e){ toast('操作失败：' + khErrText(e)); });
  } else if(act === 'src-health-reset'){
    setStore(SRC_HEALTH_KEY, {});
    toast('已重置健康记录，下次起播将重新检测线路');
    render();
  } else if(act === 'scene-apply'){
    var _scId = node.getAttribute('data-id');
    if(applyScene(_scId)){ render(); }
  } else if(act === 'scene-reset'){
    var _scCur = getScene();
    if(!_scCur.id){ toast('还没有选择档位，先点上面四个卡片之一'); return; }
    if(applyScene(_scCur.id)){
      var _scObj = sceneById(_scCur.id) || {};
      toast('已重新对齐「' + (_scObj.name || _scCur.id) + '」档');
      render();
    }
  } else if(act === 'wh-add'){
    var _whN = document.getElementById('whName'), _whU = document.getElementById('whUrl');
    var _whName = _whN ? _whN.value.trim() : '';
    var _whAddr = _whU ? _whU.value.trim() : '';
    if(!_whAddr){ toast('请先填写影视仓地址'); return; }
    if(!/^https?:\/\//i.test(_whAddr)){
      _whAddr = 'https://' + _whAddr.replace(/^\/+/, '');
      if(_whU) _whU.value = _whAddr;
    }
    if(whAdd(_whName, _whAddr)){
      if(_whN) _whN.value = '';
      if(_whU) _whU.value = '';
      render();
    }
  } else if(act === 'wh-refresh'){
    var _whId = node.getAttribute('data-id'), _whObj = getWh(_whId);
    if(_whObj) whFetchApply(_whObj, false);
  } else if(act === 'wh-refresh-all'){
    var _whL = getWhList(), _whN2 = 0;
    for(var _whI = 0; _whI < _whL.length; _whI++){
      var _wi2 = _whL[_whI];
      if(!_wi2.enabled || !_wi2.url) continue;
      _whN2++;
      whFetchApply(_wi2, true);
    }
    toast(_whN2 ? '正在刷新 ' + _whN2 + ' 个仓…' : '没有启用中且填了地址的仓');
    if(_whN2) setTimeout(function(){ render(); }, 800);
  } else if(act === 'wh-probe'){
    var _prU = document.getElementById('whUrl');
    var _prV = _prU ? String(_prU.value || '').trim() : '';
    if(!_prV){ toast('先在上面的地址框填一个仓地址再探测'); return; }
    toast('正在探测这个地址…');
    whProbe(_prV, function(r){
      if(!r || !r.ok){ toast('探测失败：' + ((r && r.reason) || '不可达') + '（' + ((r && r.ms) || 0) + 'ms）'); return; }
      var kt = r.kind === 'multi' ? '多仓索引' : r.kind === 'sites' ? '站点仓' : r.kind === 'jar' ? 'jar 爬虫仓（不支持）' : String(r.kind || '未知');
      toast('可达 · ' + kt + ' · ' + r.sites + ' 站点（带接口 ' + r.api + '）' +
        (r.subs ? ' · 子仓 ' + r.subs : '') + (r.lives ? ' · 直播 ' + r.lives : '') +
        (r.parses ? ' · 解析 ' + r.parses : '') + ' · ' + r.ms + 'ms');
    });
  } else if(act === 'wh-show-all'){
    var _whRest = document.querySelectorAll('.siteitem[data-rest="1"]');
    for(var _wr3 = 0; _wr3 < _whRest.length; _wr3++){
      _whRest[_wr3].style.display = '';
      _whRest[_wr3].removeAttribute('data-rest');
    }
    node.style.display = 'none';
    toast('已展开该仓全部站点');
  } else if(act === 'wh-toggle'){
    var _whT = getWh(node.getAttribute('data-id'));
    if(!_whT){ toast('这个仓已经不存在了'); return; }
    var _whAll = getWhList();
    _whT.enabled = !_whT.enabled;
    saveWhList(replaceWhIn(_whAll, _whT));
    toast(_whT.enabled ? '已启用「' + _whT.name + '」' : '已停用「' + _whT.name + '」，它的站点暂不列出');
    render();
  } else if(act === 'wh-del'){
    var _whDId = node.getAttribute('data-id'), _whD = getWh(_whDId);
    if(!_whD){ toast('这个仓已经不存在了'); render(); return; }
    if(window.__whDelConfirm !== _whDId){
      window.__whDelConfirm = _whDId;
      toast('确实要删除「' + _whD.name + '」？再点一次 ✕ 确认（会清掉它导入的 ' + whSiteCount(_whDId) + ' 个站点）');
      return;
    }
    window.__whDelConfirm = '';
    whRemove(_whDId);
    toast('已删除仓「' + _whD.name + '」及其站点');
    render();
  } else if(act === 'wh-pick-file'){
    /* 1.7.85：一键加载本机配置文件，读回后填入文本框并直接导入（合并进选中/新建仓）
       第十一轮：设备端没有 khConfigFile（桌面 preload 专属），但有原生文件选择器 khFile，
       以前设备端点这个按钮只会提示「仅桌面版可用」，现在同一条路径也能读文件。 */
    var _pickCfg = null;
    if(window.khConfigFile && typeof window.khConfigFile.pick === 'function'){
      _pickCfg = window.khConfigFile.pick;
    } else if(window.khFile && typeof window.khFile.openText === 'function'){
      _pickCfg = function(){ return window.khFile.openText('.json,.txt,.conf'); };
    }
    if(!_pickCfg){
      toast('当前环境不支持读取本机文件（仅桌面版可用），请用粘贴方式'); return;
    }
    _pickCfg().then(function(r){
      if(!r || !r.ok){ if(r && r.canceled) return; toast('读取失败：' + ((r && r.reason) || '未知原因')); return; }
      var txt = String(r.text || '').trim();
      if(!txt){ toast('文件是空的'); return; }
      var ta = document.getElementById('whPaste');
      var sel = document.getElementById('whPasteTarget');
      if(ta) ta.value = txt;
      whImportText(sel ? sel.value : '', txt);
      toast('已从「' + (r.name || '文件') + '」导入配置');
      render();
    }).catch(function(e){ toast('读取失败：' + khErrText(e)); });
  } else if(act === 'wh-paste'){
    var _whTa = document.getElementById('whPaste');
    var _whSel = document.getElementById('whPasteTarget');
    var _whTxt = _whTa ? _whTa.value.trim() : '';
    if(!_whTxt){ toast('请先把仓配置内容粘贴到文本框'); return; }
    whImportText(_whSel ? _whSel.value : '', _whTxt);
    if(_whTa) _whTa.value = '';
    render();
  } else if(act === 'wh-src-go'){
    var _kwEl = document.getElementById('whSrcKw');
    var _kwTxt = _kwEl ? _kwEl.value.trim() : '';
    if(!_kwTxt){ toast('请先输入片名'); return; }
    whSrcSearch(_kwTxt);
  } else if(act === 'wh-src-more'){
    whSrcMore();
  } else if(act === 'wh-src-open'){
    whSrcOpen(node);
  } else if(act === 'wh-src-play'){
    var _spU = node.getAttribute('data-url') || '';
    var _spTitle = node.getAttribute('data-title') || '仓内线路';
    var _spHdr = null;
    try{ var _hs = node.getAttribute('data-hdr'); if(_hs) _spHdr = JSON.parse(_hs); }catch(e){ _spHdr = null; }
    if(!_spU){ toast('这条线路没有可用地址'); return; }
    /* 1.7.82：以前点线路直接甩给外部播放器/浏览器，内置播放器根本播不了仓片。
       现在先进内置播放器；只有内置不支持（比如需要专用解码）时再用外部播放器。 */
    khPlayUrlInApp(_spU, _spTitle, _spHdr);
  } else if(act === 'wh-src-ext'){
    var _eu = node.getAttribute('data-url') || '';
    if(!_eu){ toast('这条线路没有可用地址'); return; }
    if(window.khExternal && (typeof window.khExternal.play === 'function' || window.khExternal.open)){
      var _devPlay = (typeof window.khExternal.play === 'function');
      var _fn = _devPlay ? window.khExternal.play(_eu, 'video/*') : window.khExternal.open(_eu);
      _fn.then(function(r){
        toast(r && r.ok ? (_devPlay ? '已交给系统视频应用打开' : '已用外部播放器打开') : '拉起失败：' + ((r && r.reason) || '未找到可用播放器'));
      }).catch(function(){ toast('拉起失败'); });
    } else {
      whSrcCopy(_eu);
      try { window.open(_eu, '_blank'); } catch(e){}
    }
  } else if(act === 'wh-src-copy'){
    whSrcCopy(node.getAttribute('data-url') || '');
  } else if(act === 'open-file'){
    khOpenLocalVideo();
  } else if(act === 'store-privacy'){
    if(typeof khStorePrivacyShow === 'function') khStorePrivacyShow(true);
  } else if(act === 'store-privacy-agree'){
    if(typeof khStoreSetMode === 'function') khStoreSetMode('agree');
  } else if(act === 'store-privacy-local'){
    if(typeof khStoreSetMode === 'function') khStoreSetMode('local');
  } else if(act === 'store-privacy-full'){
    if(typeof khStorePrivacyFullShow === 'function') khStorePrivacyFullShow();
  } else if(act === 'store-feedback'){
    if(typeof khStoreFeedback === 'function') khStoreFeedback();
  } else if(act === 'receive-file'){
    khStartUpload();
  } else if(act === 'scan-library'){
    khScanLibrary();
  } else if(act === 'show-stats'){
    khShowStats();
  } else if(act === 'share-export'){
    khShareExport();
  } else if(act === 'share-import'){
    khShareImport();
  } else if(act === 'skip-intro-set'){
    if(state.movie && els.video){ khSkipSet(state.movie, { intro: els.video.currentTime || 0 }); toast('已记录片头跳过点'); renderPlayerAside(state.movie); }
  } else if(act === 'skip-outro-set'){
    if(state.movie && els.video){ var d = els.video.duration || 0; var left = d - (els.video.currentTime || 0); if(left > 0){ khSkipSet(state.movie, { outro: left }); toast('已记录片尾跳过点（剩 ' + Math.round(left) + 's）'); renderPlayerAside(state.movie); } else { toast('先到片尾附近再记录'); } }
  } else if(act === 'skip-clear'){
    if(state.movie){ khSkipSet(state.movie, { intro: 0, outro: 0 }); toast('已清除跳过点'); renderPlayerAside(state.movie); }
  } else if(act === 'skip-host-set'){
    if(state.movie && els.video){
      var _hh = khSrcHostOf(state.movie);
      if(!_hh){ toast('本机文件/单源片不支持按来源记'); }
      else {
        var _sec = Math.round(els.video.currentTime || 0);
        if(_sec < 3){ toast('先播过广告片头再记（当前才 ' + _sec + 's）'); }
        else { khHostSkipSet(_hh, _sec); toast('该来源全部片将跳过片头 ' + _sec + 's'); renderPlayerAside(state.movie); }
      }
    }
  } else if(act === 'skip-host-clear'){
    if(state.movie){
      var _hh2 = khSrcHostOf(state.movie);
      if(_hh2){ khHostSkipSet(_hh2, 0); toast('已撤掉该来源的批量跳点'); renderPlayerAside(state.movie); }
      else { toast('本机文件/单源片无需撤'); }
    }
  } else if(act === 'sub-offset'){
    var dd = Number(node.getAttribute('data-d')) || 0;
    var nv = (dd === 0) ? 0 : Math.round((khSubOffset() + dd) * 10) / 10;
    setStore('kh_sub_offset', nv); toast('字幕偏移 ' + (nv >= 0 ? '+' : '') + nv.toFixed(1) + 's');
    if(state.movie) renderPlayerAside(state.movie);
  } else if(act === 'buf-sec'){
    var bv = Number(node.getAttribute('data-v')) || 0;
    setStore('kh_buf_sec', bv);
    toast(bv ? ('缓冲调到 ' + bv + 's，重开当前片生效') : '缓冲回到自动（按内存档位）');
    if(state.movie) renderPlayerAside(state.movie);
  } else if(act === 'proxy-save'){
    khSaveProxy();
  } else if(act === 'dl-root-open'){
    var _obase = khDlHubBase();
    if(!_obase){ toast('没有中枢'); return; }
    fetch(_obase + '/api/dl?act=root', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      var dir = String((d && d.root) || '');
      if(!dir){ toast('拿不到保存位置'); return; }
      if(window.khDlRoot && typeof window.khDlRoot.open === 'function'){
        window.khDlRoot.open(dir).then(function(r2){ if(!r2 || !r2.ok) toast('打不开：' + ((r2 && r2.reason) || '未知')); });
      } else {
        try{ navigator.clipboard.writeText(dir); }catch(e){}
        toast('路径已复制：' + dir);
      }
    }).catch(function(){ toast('读取失败'); });
  } else if(act === 'dl-root-change'){
    if(!khDlHubBase()){ toast('没有中枢'); return; }
    if(window.khDlRoot && typeof window.khDlRoot.pick === 'function'){
      window.khDlRoot.pick().then(function(r){
        if(!r || !r.ok || !r.dir){ if(r && r.canceled) return; toast('没选到目录：' + ((r && r.reason) || '')); return; }
        var mv = window.confirm('新位置：' + r.dir + '\n要把已经下载的内容一起搬过去吗？\n\n确定＝搬过去　取消＝只改位置（旧文件留在原处）');
        khDlApplyRoot(r.dir, mv ? 1 : 0);
      }).catch(function(){ toast('选择目录失败'); });
    } else {
      var typed = window.prompt('填入保存下载的绝对路径，例如 D:\\鸿汇影下载', '');
      if(!typed) return;
      var mv2 = window.confirm('要把已经下载的内容一起搬过去吗？\n\n确定＝搬过去　取消＝只改位置');
      khDlApplyRoot(String(typed).trim(), mv2 ? 1 : 0);
    }
  } else if(act === 'dl-local-del'){
    var _did = String(node.getAttribute('data-id') || '');
    var _dep = Number(node.getAttribute('data-ep') || 0) || 0;
    var _db = khDlHubBase();
    if(!_db || !_did){ toast('删不掉：没有中枢'); return; }
    node.disabled = true;
    fetch(_db + '/api/dl?act=remove&id=' + encodeURIComponent(_did) + '&ep=' + _dep, { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        toast(d && d.ok ? '已删除这一集，空间已释放' : ('删除失败：' + ((d && d.reason) || '未知')));
        khDlRefresh().then(function(){ khDlLocalRender(); });
      })
      .catch(function(){ node.disabled = false; toast('删除失败：连不上中枢'); });
  } else if(act === 'dl-add'){
    if(!window.khDl){ toast('当前环境没有下载桥'); return; }
    var _du = document.getElementById('dlUrl'), _dn = document.getElementById('dlName');
    var _ua = _du ? _du.value.trim() : '';
    if(!_ua){ toast('先填下载地址'); return; }
    window.khDl.add({ url: _ua, name: _dn ? _dn.value.trim() : '' }).then(function(r){
      if(r && r.ok){ toast('已加入下载队列'); if(_du) _du.value = ''; if(_dn) _dn.value = ''; khDlRender(); }
      else { toast('加入失败：' + ((r && r.reason) || '未知原因')); }
    }).catch(function(){ toast('加入失败'); });
  } else if(act === 'dl-opt-apply'){
    if(!window.khDl){ toast('当前环境没有下载桥'); return; }
    var _cEl = document.getElementById('dlConc'), _lEl = document.getElementById('dlLimit');
    window.khDl.opt({ conc: _cEl ? Number(_cEl.value) : 2, limitKB: _lEl ? Number(_lEl.value) : 0 }).then(function(r){
      toast(r && r.ok ? '已应用：并发 ' + r.conc + ' 路' + (r.limitKB ? '，限速 ' + r.limitKB + ' KB/s' : '，不限速') : '应用失败');
      khDlRender();
    }).catch(function(){ toast('应用失败'); });
  } else if(act === 'dl-reveal'){
    if(!window.khDl){ toast('当前环境没有下载桥'); return; }
    window.khDl.reveal().then(function(r){ if(!r || !r.ok) toast('打开文件夹失败：' + ((r && r.reason) || '')); });
  } else if(act === 'dl-clear'){
    if(!window.khDl){ toast('当前环境没有下载桥'); return; }
    window.khDl.clear('finished').then(function(){ toast('已清掉已完成 / 失败条目'); khDlRender(); });
  } else if(act === 'dl-pause'){
    window.khDl.pause(Number(node.getAttribute('data-id'))).then(function(r){
      toast(r && r.ok ? ('已暂停' + (r.note ? '，' + r.note : '')) : ('暂停失败：' + ((r && r.reason) || '')));
      khDlRender();
    });
  } else if(act === 'dl-resume'){
    window.khDl.resume(Number(node.getAttribute('data-id'))).then(function(r){
      toast(r && r.ok ? '已重新排队' : ('继续失败：' + ((r && r.reason) || '')));
      khDlRender();
    });
  } else if(act === 'dl-remove'){
    window.khDl.remove(Number(node.getAttribute('data-id'))).then(function(r){
      if(!r || !r.ok) toast('移除失败：' + ((r && r.reason) || ''));
      khDlRender();
    });
  } else if(act === 'remote-sync'){
    syncRemoteNow();
  } else if(act === 'remote-paste'){
    var _ta = document.getElementById('remotePaste');
    var _txt = _ta ? _ta.value.trim() : '';
    if(!_txt){ toast('请先粘贴第三方配置 JSON'); return; }
    var _parsed;
    try { _parsed = JSON.parse(_txt); } catch(_e){ toast('JSON 解析失败：' + (_e && _e.message ? _e.message : '格式错误')); return; }
    var _rc = getRemoteCfg(); _rc.err = ''; applyRemoteData(_parsed, _rc, false);
  } else if(act === 'remote-auto'){
    var rc = getRemoteCfg();
    rc.auto = !rc.auto;
    if(rc.auto && !rc.url){
      var rEl = document.getElementById('remoteUrl');
      if(rEl) rc.url = rEl.value.trim();
    }
    saveRemoteCfg(rc);
    toast(rc.auto ? '已开启自动同步：每 10 分钟拉取一次' : '已关闭自动同步');
    render();
  } else if(act === 'plat-cat'){
    state.platCat = node.getAttribute('data-cat') || '电影';
    state.platShown = 60;   /* 换分类回到首批，避免沿用上一个分类的展开量 */
    render();
  } else if(act === 'plat-filter'){
    state.platFilter = node.getAttribute('data-f') || 'all';
    state.platShown = 60;
    render();
  } else if(act === 'plat-more'){
    /* 1.7.97 分批加载：默认每次 +60，带 data-all 一次全出 */
    state.platShown = node.getAttribute('data-all') ? 9999 : (Number(state.platShown) || 60) + 60;
    render();
  } else if(act === 'issue-toggle'){
    var _cfg = issueCfg(); _cfg.auto = !_cfg.auto; saveIssueCfg(_cfg);
    toast(_cfg.auto ? '已开启自动收集问题' : '已暂停自动收集问题'); render();
  } else if(act === 'issue-remote-toggle'){
    var _r1 = issueRemoteCfg(); _r1.enabled = !_r1.enabled;
    setStore(ISSUE_REMOTE_KEY, _r1);
    toast(_r1.enabled ? '已开启远程收集' : '已暂停远程收集'); render();
  } else if(act === 'issue-remote-save'){
    var _r2 = issueRemoteCfg(), _ri = document.getElementById('issueRemoteUrl');
    var _ru = _ri ? _ri.value.trim() : '';
    if(_ru && !/^https?:\/\//i.test(_ru)){ toast('地址需以 http(s):// 开头'); return; }
    _r2.url = _ru.slice(0, 300); _r2.err = ''; _r2.fails = 0;
    setStore(ISSUE_REMOTE_KEY, _r2);
    toast(_ru ? '地址已保存；如要外发请再点「开启远程收集」' : '已清空远程收集地址'); render();
  } else if(act === 'issue-remote-send'){
    ISSUE_REMOTE_LAST_TRY = 0; issueRemoteSend(true);
  } else if(act === 'issue-remote-open'){
    var _r3 = issueRemoteCfg();
    if(!_r3.url){ toast('请先填写远程收集地址'); return; }
    var _board = _r3.url;
    try{ _board = new URL(_r3.url).origin + '/'; }catch(e){}
    openSite(_board, 'pc');
  } else if(act === 'help-one'){
    /* 1.7.199 一键求助：采集现场 → 压成一段话 → 自动复制，客户贴微信即可 */
    var _hb = '';
    try{ _hb = (typeof khHelpBrief === 'function') ? khHelpBrief() : issueReport(); }catch(e){ _hb = ''; }
    if(!_hb){ toast('现场采集失败，请用下方「复制诊断报告」'); }
    else{
      copyIssueText(_hb, '求助信息');
      state.helpCopied = true;
      toast('已复制，粘贴到微信发给开发者即可');
      render();
    }
  } else if(act === 'help-upload'){
    /* 直接走已有的匿名上报通道，客户不用发微信 */
    try{
      if(typeof issueRemoteSend === 'function'){
        ISSUE_REMOTE_LAST_TRY = 0;
        issueRemoteSend(true);
        toast('已提交上报，几秒后可在下方看到结果');
      } else toast('上报模块未加载，请改用「一键求助」');
    }catch(e){ toast('上报失败：' + ((e && e.message) || e)); }
    render();
  } else if(act === 'issue-check'){
    runIssueSelfCheck(true);
  } else if(act === 'issue-copy'){
    state.issueReportText = issueReport();
    copyIssueText(state.issueReportText, '诊断报告'); render();
  } else if(act === 'issue-export'){
    state.issueReportText = JSON.stringify({device:issueDevice(), report:issueReport(),
      issues:issueList(), crashes:window.KH_CRASH_LOG || []}, null, 2);
    var _okJson = downloadTextFile(issueFileName('json'), state.issueReportText, 'application/json');
    if(!_okJson) copyIssueText(state.issueReportText, '问题 JSON'); else toast('诊断 JSON 已导出');
    render();
  } else if(act === 'lan-toggle'){
    khLanToggle();
  } else if(act === 'update-check'){
    khUpdateCheck();
  } else if(act === 'changelog-show'){
    var old = document.getElementById('khChangelogModal');
    if(old) old.remove();
    var feats = (window.KH_FEATURES || []);
    var ver = (typeof khLocalVer === 'function' ? khLocalVer() : '') || ((window.KH_RELEASE && window.KH_RELEASE.latest && window.KH_RELEASE.latest.versionName) || '-');
    var rows = feats.slice(-12).reverse().map(function(f){
      if(typeof f === 'string') return '<li>' + esc(f) + '</li>';
      return '<li><b>' + esc(f.title || f.name || f.label || '') + '</b>' + (f.desc || f.detail ? ('：' + esc(f.desc || f.detail)) : '') + '</li>';
    }).join('');
    var m = document.createElement('div');
    m.id = 'khChangelogModal';
    m.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px';
    m.innerHTML = '<div style="max-width:480px;width:100%;max-height:70vh;overflow:auto;background:#12151F;color:#E7ECF5;border:1px solid #2A2F40;border-radius:14px;padding:16px;font:13px/1.7 sans-serif">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b>📋 版本 v' + esc(ver) + ' 更新内容</b><button id="khClClose" style="background:#2A3147;color:#fff;border:0;border-radius:8px;padding:4px 10px">关闭</button></div>' +
      '<div style="color:#9AA6BD;font-size:12px;margin-bottom:8px">共 ' + feats.length + ' 项功能，以下显示最近 12 项</div>' +
      (rows ? ('<ul style="margin:0;padding-left:18px">' + rows + '</ul>') : '<p style="color:#9AA6BD">本包未携带功能清单</p>') + '</div>';
    document.body.appendChild(m);
    m.addEventListener('click', function(ev){ if(ev.target === m) m.remove(); });
    var cb = document.getElementById('khClClose'); if(cb) cb.onclick = function(){ m.remove(); };
  } else if(act === 'cache-clear'){
    try{
      var jobs = [];
      if(window.caches && caches.keys) jobs.push(caches.keys().then(function(ks){ return Promise.all(ks.map(function(k){ return caches.delete(k); })); }).catch(function(){}));
      try{ sessionStorage.clear(); }catch(e){}
      Promise.all(jobs).then(function(){ toast('缓存已清理（片库、收藏和设置不受影响）'); render(); });
    }catch(e){ toast('清理失败：' + khErrText(e)); }
  } else if(act === 'collect-now'){
    if(typeof khCollectRun !== 'function'){ toast('采集模块未加载'); return; }
    var bar = document.getElementById('khCollectBar');
    if(!bar){ bar = document.createElement('div'); bar.id='khCollectBar'; bar.style.cssText='position:fixed;left:12px;right:12px;bottom:18px;z-index:9999;background:#1f2937;color:#fff;border-radius:12px;padding:12px 14px;box-shadow:0 6px 24px rgba(0,0,0,.35);font-size:13px;line-height:1.5;'; document.body.appendChild(bar); }
    function paint(p){
      var pct = p.total ? Math.round(p.done * 100 / p.total) : 0;
      var stats = p.server
        ? ('命中 ' + (p.totalItems || 0) + ' 条 · 可用 ' + (p.added || 0) + ' 条')
        : ('候选 ' + (p.totalItems || 0) + ' 条 · 新入库 ' + (p.added || 0) + ' 部');
      bar.innerHTML = '<div style="display:flex;gap:8px;align-items:center;justify-content:space-between"><span>正在采集 ' + (p.done || 0) + '/' + (p.total || 0) + ' 站 · ' + stats + (p.site ? (' · ' + esc(p.site)) : '') + '</span><button type="button" id="khCollectStop" style="background:#b91c1c;color:#fff;border:0;border-radius:8px;padding:6px 10px">停止</button></div><div style="height:6px;background:rgba(255,255,255,.2);border-radius:3px;margin-top:8px;overflow:hidden"><div style="height:6px;width:' + pct + '%;background:#34d399;transition:width .25s"></div></div>';
      var sb = document.getElementById('khCollectStop');
      if(sb) sb.onclick = function(){ try{ if(typeof khCollectCancel === 'function') khCollectCancel(); sb.disabled = true; sb.textContent = '停止中…'; }catch(e){} };
    }
    paint({ done: 0, total: 0, totalItems: 0, added: 0, site: '' });
    try{
      khCollectRun({ onProgress: paint }).then(function(r){
        try{ bar.remove(); }catch(e){}
        var doneTxt = (r && r.cancelled) ? '采集已停止'
          : (r && r.server ? ('本机服务采集完成：命中 ' + (r.total || 0) + ' 条 · 可用 ' + (r.added || 0) + ' 条')
            : ('采集完成：候选 ' + (r && r.total || 0) + ' 条 · 新入库 ' + (r && r.added || 0) + ' 部'));
        toast(doneTxt + (r && r.failedSites ? (' · 失败 ' + r.failedSites + ' 站') : ''));
        render();
      }).catch(function(e){
        try{ bar.remove(); }catch(e2){}
        toast('采集失败：' + ((typeof khCollectErrText === 'function' ? khCollectErrText(e) : (e && e.message)) || '未知错误'));
      });
    }catch(e){ toast('采集启动失败：' + khErrText(e)); }
  } else if(act === 'collect-auto-toggle'){
    if(typeof window.khCollectSetAuto !== 'function'){ toast('采集模块未加载'); return; }
    var nowOn = window.khCollectSetAuto(!window.khCollectAutoOn());
    toast(nowOn ? '端上自动采集已开启：1 秒后先跑一轮，之后快轮 3 小时、深轮每天一次' : '端上自动采集已关闭（本机服务采集不受影响）');
    render();
  } else if(act === 'playlog-copy'){
    khPlayLogCopy();
} else if(act === 'selfcheck-run'){
    khSelfCheck();
    toast('自检已启动，约 3 秒出结果');
    if(state.view === 'issues') render();
  } else if(act === 'diag-run'){
    khDiagRun();
  } else if(act === 'diag-copy'){
    khDiagCopy();
} else if(act === 'issue-export-txt'){
    state.issueReportText = issueReport();
    var _okTxt = downloadTextFile(issueFileName('txt'), state.issueReportText, 'text/plain');
    if(!_okTxt) copyIssueText(state.issueReportText, '诊断报告'); else toast('诊断报告已导出为文本文件');
    render();
  } else if(act === 'issue-clear'){
    state.issueConfirm = true; render();
  } else if(act === 'issue-clear-yes'){
    setStore(ISSUE_KEY, []); state.issueConfirm = false; state.issueReportText = '';
    toast('已清空问题记录'); render();
  } else if(act === 'issue-clear-no'){
    state.issueConfirm = false; render();
  } else if(act === 'sync-go'){
    var st = document.getElementById('syncTitle');
    var stv = st ? st.value.trim().slice(0,40) : '';
    if(!stv){ toast('请先填片名再同步'); return; }
    state.syncTitle = stv;
    toast('已同步生成 ' + BUILTIN_SITES.length + ' 个平台的资源入口');
    render();
  } else if(act === 'site-del'){
    delSite(parseInt(node.getAttribute('data-index'), 10));
  } else if(act === 'site-fill'){
    var n = document.getElementById('siteName'), u = document.getElementById('siteUrl');
    if(n) n.value = '我的影视站';
    if(u) u.value = 'https://你的影视网站/';
    toast('已填入占位示例，替换成你自己的网址即可');
  } else if(act === 'site-export'){
    exportSites();
  } else if(act === 'site-import'){
    importSites();
  } else if(act === 'site-clear'){
    clearSites(false);
  } else if(act === 'site-clear-yes'){
    clearSites(true);
  } else if(act === 'plat-pin'){
    /* 1.7.90 平台入口置顶（清单 #26）：只动本机顺序，不动内置清单 */
    var _pn = String(node.getAttribute('data-name') || '');
    if(_pn){
      var _pp = khPlatPref(), _pi2 = _pp.pin.indexOf(_pn);
      if(_pi2 >= 0) _pp.pin.splice(_pi2, 1); else _pp.pin.unshift(_pn);
      setStore('kh_plat_pref', { hide: _pp.hide, pin: _pp.pin.slice(0, 30) });
      toast(_pi2 >= 0 ? '已取消置顶' : '已置顶「' + _pn + '」');
      render();
    }
  } else if(act === 'plat-hide'){
    var _hn = String(node.getAttribute('data-name') || '');
    if(_hn){
      var _hp = khPlatPref();
      if(_hp.hide.indexOf(_hn) < 0) _hp.hide.push(_hn);
      setStore('kh_plat_pref', { hide: _hp.hide.slice(0, 200), pin: _hp.pin });
      toast('已隐藏「' + _hn + '」，顶部可全部恢复');
      render();
    }
  } else if(act === 'plat-hide-reset'){
    var _rp = khPlatPref();
    setStore('kh_plat_pref', { hide: [], pin: _rp.pin });
    toast('已恢复全部隐藏的平台入口');
    render();
  } else if(act === 'site-clear-no'){
    state.confirmClear = false; render();
  } else if(act === 'wh-site-hide'){
    /* 1.7.90 仓站点单条治理（清单 #57）：隐藏只写本机表，不删仓、不改仓配置 */
    var _hu = String(node.getAttribute('data-url') || '');
    if(_hu){
      var _hm = khWhHide(); _hm[_hu] = 1;
      var _hk = Object.keys(_hm);
      if(_hk.length > 400){ for(var _hi = 0; _hi < _hk.length - 400; _hi++) delete _hm[_hk[_hi]]; }
      setStore('kh_wh_hide', _hm);
      toast('已隐藏这条仓站点（可在列表底部「全部恢复」）');
      render();
    }
  } else if(act === 'wh-site-pin'){
    var _pu = String(node.getAttribute('data-url') || '');
    if(_pu){
      var _pl = khWhPin(), _pi = _pl.indexOf(_pu);
      if(_pi >= 0) _pl.splice(_pi, 1); else _pl.unshift(_pu);
      setStore('kh_wh_pin', _pl.slice(0, 60));
      toast(_pi >= 0 ? '已取消置顶' : '已置顶，排在这个仓最前面');
      render();
    }
  } else if(act === 'wh-hide-reset'){
    setStore('kh_wh_hide', {});
    toast('已恢复全部隐藏的仓站点');
    render();
  } else if(act.indexOf('res-') === 0){
    resAction(act, node);
  } else if(act.indexOf('bak-') === 0){
    /* 备份与恢复（台账 #160）：和资源配置共用一套分发，避免在主链里再堆十几个分支 */
    resAction(act, node);
  } else if(act.indexOf('p2-') === 0){
    /* 性能 / 无障碍 / 安全（台账 #161）：同上，走 resAction 的统一分发 */
    resAction(act, node);
  } else if(act.indexOf('pref-') === 0){
    /* 偏好与行为（台账 #165 · 1.7.90）：同样走 resAction 的统一分发 */
    resAction(act, node);
  } else if(act.indexOf('b8-') === 0){
    /* 高级与本地能力（台账 #167 · 1.7.91）：音轨 / 字幕 / 通知 / 快捷键 / 外部播放器 / 置顶画中画 / 儿童 / 体检 */
    resAction(act, node);
  } else if(act.indexOf('media-') === 0){
    /* 1.7.199 鸿媒体：探测 / 入队 / 取消 / 播放产物 / 目录与二进制设置。
       前缀漏在这里注册时按钮会静默无反应（1.7.199 实测踩过），所以单独列一条并留给下面的兜底告警。 */
    resAction(act, node);
  } else if(act.indexOf('cfg-') === 0 || act.indexOf('theme-') === 0 || act.indexOf('share-') === 0 ||
            act.indexOf('prof-') === 0 || act.indexOf('meta-') === 0 || act.indexOf('ai-') === 0 ||
            act.indexOf('net-') === 0 || act.indexOf('r-') === 0 || act === 'sub-sites-save' ||
            act.indexOf('au-') === 0 || act.indexOf('tv-') === 0 || act.indexOf('acct-') === 0){
    /* 1.7.94 新增九组动作（台账 #58 #59 #60 #63 #65 #66 #37 #78）：配置总览 / 皮肤包 / 二维码分享 /
       家庭多档案 / 元数据与海报来源 / 字幕站与 AI Key / 网络族与 DNS / 远端配置，统一走 resAction 分发 */
    resAction(act, node);
  } else if(act.indexOf('live-') === 0){
    liveAction(act, node);
  } else if(act === 'url-play'){
    var input = document.getElementById('urlInput');
    var url = input ? input.value.trim() : '';
    if(!url){ toast('请先填入视频直链或影视网站网址'); return; }
    if(!/^https?:\/\//i.test(url) && !/^media\//.test(url) && !/^blob:/.test(url)){
      toast('请填入 http(s) 开头的网址'); return;
    }
    openPlayer(customMovie(url));
  } else if(act === 'url-open-site'){
    var sinput = document.getElementById('urlInput');
    var surl = sinput ? sinput.value.trim() : '';
    if(!surl){ toast('请先填入要打开的影视网站网址'); return; }
    if(!/^https?:\/\//i.test(surl)){ toast('请填入 http(s) 开头的网站网址'); return; }
    openSite(surl);
  } else if(act){
    /* 1.7.199 兜底：新加的前缀忘了在分发链里注册时，以前是点了完全没反应（连提示都没有），
       客户只会觉得按钮坏了。现在至少说清「这个按钮当前没接上」，方便回传日志定位。 */
    toast('这个按钮当前没接上（' + act + '），已记录到问题反馈');
    try{ if(typeof resAction === 'function') resAction(act, node); }catch(e0){}
  }
}
/* 1.7.158i 换页面自动暂停：以前只有切后台/最小化（__KH_ON_PAGE_STATE）会暂停，
   应用内从播放页切到首页/分类/设置时，视频还在后台继续出声、继续拉分片。
   这里统一在导航入口暂停：只 pause，不动 src 和进度，回到播放页点播放就能接着看。 */
function khPauseOnLeave(){
  try{
    var v = document.querySelector('video');
    if(v && !v.paused){
      v.pause();
      try{ console.log('[切页] 已自动暂停 · t=' + v.currentTime.toFixed(1)); }catch(e){}
      try{ if(typeof saveProgress === 'function') saveProgress(true); }catch(e){}
    }
  }catch(e){}
}
els.main.addEventListener('click', khActClick);
/* 播放层同样挂一份，播放页右栏的播放工具按钮才点得动 */
try{ if(els.player) els.player.addEventListener('click', khActClick); }catch(e){}
els.nav.addEventListener('click', function(e){
  var b = e.target.closest('button[data-view]');
  if(!b) return;
  khPauseOnLeave();
  state.view = b.getAttribute('data-view');
  state.editIndex = -1;
  state.confirmClear = false;
  state.resEdit = -1;
  state.resConfirmClear = false;
  if(state.view !== 'search'){ state.keyword = ''; state.searchCat = ''; els.search.value = ''; }
  render();
});
/* 搜索防抖：连续输入只在停顿后重绘一次，避免每敲一个字都全量重建 DOM */
els.search.addEventListener('input', function(){
  state.keyword = els.search.value;
  els.searchClear.classList.toggle('show', state.keyword.length > 0);
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(function(){
    state.view = state.keyword.trim() ? 'search' : 'home';
    if(state.keyword.trim().length >= 2) khSearchHistPush(state.keyword.trim());
    render();
  }, 180);
});
els.searchClear.addEventListener('click', function(){
  els.search.value = '';
  state.keyword = '';
  state.searchCat = '';
  state.view = 'home';
  clearTimeout(state.searchTimer);
  render();
  els.search.focus();
});
els.srcBar.addEventListener('click', function(e){
  var b = e.target.closest('[data-act="src"]');
  if(b) loadSource(parseInt(b.getAttribute('data-index'), 10));
});
/* 右栏推荐卡片：点击 / 回车直接换片 */
function asidePlay(node){
  if(!node) return;
  var m = findMovie(node.getAttribute('data-id'));
  if(m) openPlayer(m);
}
els.asideList.addEventListener('click', function(e){
  /* 1.7.126：选集按钮在 .aside-item 里，先拦它，避免被当成「换片到本片」 */
  var epBtn = e.target.closest('[data-act="ep"]');
  if(epBtn){
    e.preventDefault();
    if(e.stopPropagation) e.stopPropagation();
    var ei = parseInt(epBtn.getAttribute('data-i'), 10);
    if(!isNaN(ei)) khSelectEp(ei);
    return;
  }
  asidePlay(e.target.closest('.aside-item'));
});
els.asideList.addEventListener('keydown', function(e){
  if(e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  asidePlay(e.target.closest('.aside-item'));
});
els.toastAction.addEventListener('click', function(){
  els.toast.classList.remove('show');
  if(state.undoCallback){ var f = state.undoCallback; state.undoCallback = null; f(); }
});
document.getElementById('closeBtn').addEventListener('click', closePlayer);
els.tap.addEventListener('click', function(){ playVideo(); });
els.favBtn.addEventListener('click', function(){
  if(!state.movie || state.movie.custom) return;
  var fav = getFav();
  var i = fav.indexOf(state.movie.id);
  if(i >= 0){ fav.splice(i,1); toast('已取消收藏'); } else { fav.unshift(state.movie.id); toast('已加入收藏'); }
  setStore('kh_fav', fav);
  updateFavBtn();
});
/* 控制条 */
/* ---------------- 触屏手势（#122）：左半屏上下滑=亮度，右半屏上下滑=音量，长按 0.6s=2 倍速 ------------- */
(function khTouchGestures(){
  var wrap = els.videoWrap;
  if(!wrap || !('ontouchstart' in window) || !window.matchMedia || !window.matchMedia('(pointer:coarse)').matches) return;
  var hud = document.createElement('div');
  hud.id = 'khGestureHud';
  hud.className = 'kh-gesture-hud';
  document.body.appendChild(hud);
  var hudTimer = 0;
  function hudShow(text){
    hud.textContent = text;
    hud.classList.add('show');
    clearTimeout(hudTimer);
    hudTimer = setTimeout(function(){ hud.classList.remove('show'); }, 900);
  }
  function clampBright(v){ return Math.max(0.2, Math.min(1.5, v)); }
  function curBright(){ return isFinite(state.brightness) ? state.brightness : 1; }
  function applyBrightness(v){
    state.brightness = clampBright(v);
    try{ els.video.style.filter = 'brightness(' + state.brightness.toFixed(2) + ')'; }catch(e){}
    try{ setStore('kh_brightness', state.brightness); }catch(e){}
    hudShow('亮度 ' + Math.round(((state.brightness - 0.2) / 1.3) * 100) + '%');
  }
  var g = { on:false, x0:0, y0:0, base:1, axis:'', boost:false, moved:false, long:null };
  function startBoost(){
    if(!g.on || g.moved) return;
    var v = els.video;
    if(!v || v.paused) return;   // 暂停时不做倍速，避免误解
    try{ v.playbackRate = 2; }catch(e){}
    g.boost = true;
    hudShow('2 倍速播放中');
  }
  function endBoost(){
    if(!g.boost) return;
    try{ els.video.playbackRate = state.rate || 1; }catch(e){}
    g.boost = false;
    hudShow('已恢复 ' + (state.rate || 1) + ' 倍速');
  }
  function finish(kept){
    if(!g.on) return;
    clearTimeout(g.long);
    endBoost();
    if(g.moved) state.khSuppressTap = true;   // 滑动后不再触发单击暂停/双击全屏
    if(kept) state.khSuppressTap = true;
    g.on = false; g.axis = ''; g.moved = false;
  }
  wrap.addEventListener('touchstart', function(e){
    if(!state.movie) return;   // 只有播放器打开时才接管手势
    if(e.touches.length !== 1) return;
    var tg = e.target;
    if(tg && tg.closest && tg.closest('.player-ctrl, [data-ctrl], .kh-ask-mask, .ctx-menu, input, textarea, button')) return;
    var t = e.touches[0];
    g.on = true;
    g.x0 = t.clientX; g.y0 = t.clientY;
    g.base = (t.clientX < window.innerWidth / 2) ? curBright() : (isFinite(state.userVolume) ? state.userVolume : els.video.volume);
    g.axis = ''; g.moved = false;
    clearTimeout(g.long);
    g.long = setTimeout(startBoost, 620);
  }, { passive: true });
  wrap.addEventListener('touchmove', function(e){
    if(!g.on || e.touches.length !== 1) return;
    var t = e.touches[0];
    var dx = t.clientX - g.x0, dy = t.clientY - g.y0;
    if(!g.axis){
      if(Math.abs(dx) < 14 && Math.abs(dy) < 14) return;
      g.axis = Math.abs(dy) >= Math.abs(dx) ? 'v' : 'h';
      g.moved = true;
      clearTimeout(g.long);
      endBoost();
      if(g.axis === 'h') return;   // 横滑不接管，交给系统返回手势
    }
    if(g.axis !== 'v') return;
    if(e.cancelable) e.preventDefault();
    var d = -dy / Math.max(200, window.innerHeight * 0.45);   // 上滑增大
    if(g.x0 < window.innerWidth / 2) applyBrightness(g.base + d * 1.3);
    else applyVolume(g.base + d, true);
  }, { passive: false });
  wrap.addEventListener('touchend', function(){ finish(g.boost); }, { passive: true });
  wrap.addEventListener('touchcancel', function(){ finish(true); }, { passive: true });
  /* 记住上次亮度：只在本会话与下次启动间保持，不写进备份导出 */
  try{
    var sb = Number(getStore('kh_brightness', 1));
    if(isFinite(sb) && sb > 0) state.brightness = clampBright(sb);
    if(state.brightness !== 1) els.video.style.filter = 'brightness(' + state.brightness.toFixed(2) + ')';
  }catch(e){}
})();
els.videoWrap.addEventListener('click', function(e){
  if(state.khSuppressTap){ state.khSuppressTap = false; return; }
  if(e.target === els.video && state.movie) togglePlay();
});
/* 失败提示里的「重试全部线路」按钮（playerMsg 不在 main 委托范围内，单独挂） */
els.msg.addEventListener('click', function(e){
  if(e.target && e.target.closest && e.target.closest('[data-retry]')) retryAllSources();
  var rs = e.target.closest && e.target.closest('[data-resume]');
  if(rs) khResumePlay(rs.getAttribute('data-resume'));
});
els.videoWrap.addEventListener('dblclick', function(e){
  if(state.khSuppressTap){ state.khSuppressTap = false; return; }
  if(e.target === els.video) toggleFullscreen();
});
document.querySelector('.player-ctrl').addEventListener('click', function(e){
  var b = e.target.closest('[data-ctrl]');
  if(!b) return;
  var c = b.getAttribute('data-ctrl');
  if(c === 'play') togglePlay();
  else if(c === 'back10') seekBy(-10);
  else if(c === 'fwd10') seekBy(10);
  else if(c === 'mute') toggleMute();
  else if(c === 'rate') cycleRate();
  else if(c === 'fullscreen') toggleFullscreen();
  else if(c === 'fit') cycleFit();
  else if(c === 'pip') togglePip();
  else if(c === 'quality') cycleQuality();
  else if(c === 'decode') cycleDecode();
  else if(c === 'downgrade') khDowngradeLevel();
  /* 弱网提示条（借鉴 #67）：降档 / 换源 / 关掉 */
  else if(c === 'slow-down'){
    if(b.disabled) return;
    khDowngradeLevel();
    khSlowNetHide();
    toast('已降到更低清晰度，还卡就点「换个源」');
  }
  else if(c === 'slow-switch'){
    if(b.disabled) return;
    khSlowNetHide();
    retryAllSources();
  }
  else if(c === 'slow-close'){ khSlowNetOff(); }
  else if(c === 'subtitle') khSubtitleOn();
  else if(c === 'sub-translate') khSubTransClick();
  else if(c === 'audiotrack') khCycleAudioTrack();
  else if(c === 'shot') khCaptureShot();
  else if(c === 'watchlater') toggleWatchLater();
  else if(c === 'watchsub') toggleWatchSub();
  else if(c === 'external') khOpenExternal();
  else if(c === 'cast') khDlnaDiscover();
  else if(c === 'dl-current') khDownloadCurrent();
  else if(c === 'openfile') khOpenLocalVideo();
  else if(c === 'live-prev') switchLive(-1);
  else if(c === 'live-next') switchLive(1);
  else if(c === 'live-jump') khLiveJumpPanel();   /* 1.7.153 借鉴 #44 快速切台 */
  else if(c === 'live-fav') toggleLiveFav(state.movie && state.movie.live ? state.movie.channel.id : '');
  else if(c === 'live-list') closePlayer();
});
els.seek.addEventListener('input', function(){
  state.seekDragging = true;
  var d = isFinite(els.video.duration) ? els.video.duration : 0;
  els.timeText.textContent = fmtTime(d * parseFloat(els.seek.value) / 100) + ' / ' + fmtTime(d);
});
els.seek.addEventListener('change', function(){
  seekToPct(parseFloat(els.seek.value) / 100);
  state.seekDragging = false;
});
els.vol.addEventListener('input', function(){ applyVolume(parseFloat(els.vol.value), true); });
/* 每次开始播放都重新计时（定时关闭） */
try{ els.video.addEventListener('play', function(){ try{ armSleepTimer(); }catch(e){} }); }catch(e){}
els.toTop.addEventListener('click', function(){ els.main.scrollTop = 0; });
els.main.addEventListener('scroll', function(){
  els.toTop.classList.toggle('show', els.main.scrollTop > 320);
});
/* TV / 遥控方向键网格导航：在卡片、频道卡、推荐项、分组按钮与普通控件间按行列移动焦点。
   播放器、右键菜单、搜索联想下拉打开时不接管（各自已有方向键处理）；输入框内不拦截。
   返回 true 表示方向键已被本函数消费。 */
function khGridNav(e){
  var dir = e.key;
  if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].indexOf(dir) < 0) return false;
  var menu = document.getElementById('khCtxMenu');
  if(menu && menu.classList.contains('show')) return false;
  var sg = document.getElementById('khSuggest');
  if(sg && sg.style.display !== 'none') return false;
  var sel = '.card[data-act="play"],.ch-card[data-act="live-play"],.aside-item,.chip[data-act],[data-act],button,a[href]';
  var items = Array.prototype.slice.call(document.querySelectorAll(sel)).filter(function(el){
    if(el.disabled) return false;
    if(el.closest('#playerLayer,#khCtxMenu,#khSuggest')) return false;
    var r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  });
  if(!items.length) return false;
  function center(el){ var r = el.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; }
  var cur = document.activeElement;
  var curIdx = items.indexOf(cur);
  var target = null;
  if(curIdx < 0){
    target = items[0];
  } else {
    var c = center(items[curIdx]);
    var rest = [];
    for(var i=0;i<items.length;i++){ if(i !== curIdx) rest.push({ el: items[i], c: center(items[i]) }); }
    var pool;
    if(dir === 'ArrowLeft' || dir === 'ArrowRight'){
      var dx = dir === 'ArrowLeft' ? -1 : 1;
      var row = rest.filter(function(o){ return Math.abs(o.c.y - c.y) < 28; });
      pool = row.length ? row : rest;
      pool.sort(function(a,b){ return dx * (a.c.x - b.c.x); });
    } else {
      var dy = dir === 'ArrowUp' ? -1 : 1;
      var col = rest.filter(function(o){ return Math.abs(o.c.x - c.x) < 60; });
      pool = col.length ? col : rest;
      pool.sort(function(a,b){ return dy * (a.c.y - b.c.y); });
    }
    target = pool[0] ? pool[0].el : null;
  }
  if(target){
    target.focus();
    try{ target.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }catch(_){}
    e.preventDefault();
    return true;
  }
  return false;
}
/* 键盘：播放器打开时优先作为播放快捷键；卡片支持 Enter / 空格访问 */
document.addEventListener('keydown', function(e){
  var inPlayer = els.player.classList.contains('show');
  var tag = e.target && e.target.tagName ? e.target.tagName : '';
  var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if(inPlayer){
    if(e.key === 'Escape'){ e.preventDefault(); closePlayer(); return; }
    if(typing) return;
    var k = e.key;
    if(k === ' ' || k === 'k' || k === 'K'){ e.preventDefault(); togglePlay(); }
    else if(k === 'ArrowLeft' || k === 'j' || k === 'J'){ e.preventDefault(); seekBy(-10); }
    else if(k === 'ArrowRight' || k === 'l' || k === 'L'){ e.preventDefault(); seekBy(10); }
    else if(k === 'ArrowUp'){
      e.preventDefault();
      if(state.movie && state.movie.live) switchLive(-1); else applyVolume(state.userVolume + 0.1, true);
    }
    else if(k === 'ArrowDown'){
      e.preventDefault();
      if(state.movie && state.movie.live) switchLive(1); else applyVolume(state.userVolume - 0.1, true);
    }
    else if(k === 'm' || k === 'M'){ e.preventDefault(); toggleMute(); }
    else if(k === 'f' || k === 'F'){ e.preventDefault(); toggleFullscreen(); }
    else if(/^[0-9]$/.test(k)){
      e.preventDefault();
      if(state.movie && state.movie.live) khLiveTuneDigit(k);   /* 直播：按频道号切台 */
      else seekToPct(parseInt(k, 10) / 10);
    }
    else if((k === 'g' || k === 'G') && state.movie && state.movie.live){ e.preventDefault(); khLiveJumpPanel(); }
    return;
  }
  if(!typing && khGridNav(e)) return;
  if(e.key === 'Escape'){ state.confirmClear = false; state.favConfirmClear = false; state.histConfirmClear = false; render(); return; }
  /* 电脑端：按 / 快速聚焦搜索框（播放器外、未在输入时） */
  if(e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey){
    var tg = e.target && e.target.tagName ? e.target.tagName : '';
    if(tg !== 'INPUT' && tg !== 'TEXTAREA' && tg !== 'SELECT'){
      e.preventDefault();
      if(els.search){ els.search.focus(); els.search.select && els.search.select(); }
      return;
    }
  }
  if(e.key === 'Enter' && (e.target.id === 'siteName' || e.target.id === 'siteUrl')){ addSite(); return; }
  if(e.key === 'Enter' && e.target.id === 'remoteUrl'){ syncRemoteNow(); return; }
  if(e.key === 'Enter' && e.target.id === 'syncTitle'){
    var sbtn = document.querySelector('[data-act="sync-go"]');
    if(sbtn) sbtn.click();
    return;
  }
  if(e.key === 'Enter' && (e.target.id === 'liveName' || e.target.id === 'liveUrl' || e.target.id === 'liveGroupInput')){ addLive(); return; }
  if(e.key === 'Enter' && e.target.id === 'urlInput'){
    var btn = document.querySelector('[data-act="url-play"]');
    if(btn) btn.click();
    return;
  }
  var card = e.target.closest ? e.target.closest('.card[data-act="play"]') : null;
  if(card && (e.key === 'Enter' || e.key === ' ')){
    e.preventDefault();
    var m = findMovie(card.getAttribute('data-id'));
    if(m) openPlayer(m);
  }
  // 频道卡等带 data-act 的非原生控件：方向键聚焦后用 Enter / 空格触发点击（点播卡、推荐项已有独立键盘处理，不重复）
  var actEl = document.activeElement;
  if(actEl && actEl.getAttribute && actEl.getAttribute('data-act') &&
     !/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(actEl.tagName) &&
     !actEl.classList.contains('card') && !actEl.classList.contains('aside-item') &&
     (e.key === 'Enter' || e.key === ' ')){
    e.preventDefault();
    actEl.click();
  }
});
/* 视频事件 */
els.video.addEventListener('loadedmetadata', function(){
  if(!state.movie){ return; }
  if(state.playStats && state.playStats.startMs && !state.playStats.firstFrameMs){
    state.playStats.firstFrameMs = Date.now() - state.playStats.startMs;
  }
  setDiag('ready', els.video.readyState);
  setSrcLabel('正在播放 · ' + currentSources(state.movie)[state.srcIndex].label);
  els.video.playbackRate = state.rate;
  applyVolume(state.userVolume, false);
  syncSeek();
  var p = getProgress();
  /* 1.7.158o 多集剧优先读「剧ID#集号」，避免把上一集的时间点套到本集 */
  var saved = 0;
  var _epsR = (typeof khEpList === 'function') ? khEpList(state.movie) : [];
  var _eiR = Number(state.epIndex) || 0;
  if(_epsR.length > 1){
    var _svR = p[state.movie.id + '#' + _eiR];
    saved = (typeof _svR === 'number' && _svR > 0) ? _svR : 0;
  } else {
    saved = p[state.movie.id] || 0;
  }
  state.resumePos = 0;
  /* 1.7.90 续播策略（清单 #28）：先问 / 直接跳 / 一律从头，决策在 KHPREF.resumePlan */
  var _plan = { show: false, seek: false };
  try{
    _plan = (window.KHPREF && window.KHPREF.resumePlan)
      ? window.KHPREF.resumePlan(saved, els.video.duration, khPref().resume)
      : (saved > 0 && isFinite(els.video.duration) && saved < els.video.duration - 3 ? { show: true, seek: false } : { show: false, seek: false });
  }catch(eP){}
  if(_plan.seek){
    try{ els.video.currentTime = saved; toast('已跳到上次看到的位置 ' + fmtTime(saved)); }
    catch(eS){ state.resumePos = saved; showResumePrompt(saved); }
  } else if(_plan.show){
    state.resumePos = saved;
    showResumePrompt(saved);
  }
});
els.video.addEventListener('playing', function(){
  clearWatchdog();
  state.lastPlayingAt = Date.now();
  /* 1.7.130：这台 ArkWeb 在「有声 + 无用户手势」时会把视频秒暂停（hilog 实证：
     paused=true rs=4 ct=18，随后被判 stall 换源，播十几秒就从头，无限循环）。
     一旦触发过这种「策略暂停」，就不再自动解除静音，改静音续播。 */
  if(state.muteAutoPause){
    els.video.muted = true;
  } else if(typeof khApplyAudioVolume === 'function'){ khApplyAudioVolume(); }
  else { els.video.muted = state.userMuted; }
  /* 长播冻结自检随起播挂上（见 kh-player.js 的 khArmFreezeWatch） */
  if(typeof khArmFreezeWatch === 'function'){ khArmFreezeWatch(); }
  state.lastFrameAt = Date.now();
  els.tap.classList.remove('show');
  khHideBuffering();
  /* 真出画了就把之前的失败面板收掉：E1 实测出现过"画面在播、右侧仍挂着
     E-OFFLINE / 片源不可用"的自相矛盾界面，属于误报残留。 */
  /* 真出画了就把之前的失败面板收掉：E1 实测出现过"画面在播、右侧仍挂着
     E-OFFLINE / 片源不可用"的自相矛盾界面，属于误报残留。
     1.7.158g：这里原本无条件清空 els.msg，把同一次起来里 showResumePrompt 刚写进去的
     「上次看到 X · 继续观看 / 从头播放」也一起抹掉了 —— 下面 L1191 那段保护根本来不及跑，
     用户感知就是「明明看到一半，重开却从头播，也不问我」。清空前先看是不是续播提示。 */
  try{
    if(els.msg){
      var keepResume = state.resumePos > 0 && els.msg.querySelector && els.msg.querySelector('[data-resume]');
      if(!keepResume){ els.msg.innerHTML = ''; els.msg.classList.remove('show'); }
    }
  }catch(e){}
  if(state.movie && state.movie.live){
    /* 1.7.170：旧版无论自动换到第几路都写死“直播主源”，换源后顶部标签/右侧状态与实际不符。
       优先按本次播放 URL 反查线路名，查不到再用 srcIndex，最后才回退“直播主源”。 */
    try{
      var _lblSrcs = currentSources(state.movie) || [];
      var _lblName = '';
      for(var _li = 0; _li < _lblSrcs.length; _li++){
        if(state.curUrl && _lblSrcs[_li] && _lblSrcs[_li].url === state.curUrl){
          _lblName = _lblSrcs[_li].label;
          break;
        }
      }
      if(!_lblName && _lblSrcs[state.srcIndex]) _lblName = _lblSrcs[state.srcIndex].label;
      setSrcLabel(_lblName || '直播主源');
    }catch(eLbl){ try{ setSrcLabel('直播主源'); }catch(eLbl2){} }
  }
  setDiag('state','playing');
  /* 1.7.169：真出声了才申请后台音频长时任务（AUDIO_PLAYBACK）。
     只在第一次 playing 时申请一次，之后 play/pause 抖动不重复发 —— 重复申请会报错码。 */
  try{
    if(!state.__bgAudio && window.KHHap && typeof window.KHHap.keepAlive === 'function'){
      state.__bgAudio = 1;
      window.KHHap.keepAlive('1');
    }
  }catch(e){}
  if(state.movie && state.movie.live){
    var _ps = currentSources(state.movie)[state.srcIndex];
    if(_ps && _ps.url) markSrc(_ps.url, true);
    khPlayReport(khVideoCatalogId(state.movie), 'firstFrame', null, Date.now() - (state.playStartAt || Date.now()));
  }
  setDiag('ready', els.video.readyState);
  /* 续播二选一提示（data-resume）必须留到用户点选：首帧 playing 事件不能清空它，
     否则「上次看到 X · 继续观看 / 从头播放」一闪而过，进度记忆形同虚设。 */
  if(!(state.resumePos > 0 && els.msg.querySelector && els.msg.querySelector('[data-resume]'))){
    els.msg.textContent = '';
  }
  syncPlayBtn();
});
els.video.addEventListener('pause', function(){
  /* 切后台才拆自检；播放器自己卡停也会走 pause，这时拆了就再也不会自愈
     （E1 实测：画面停住十几分钟，无提示、无重连）。 */
  if(document.hidden && typeof khClearFreezeWatch === 'function'){ khClearFreezeWatch(); }
  /* 1.7.130：识别「刚起播有声就被系统暂停」（ArkWeb 自动播放策略）。这种暂停不是
     卡死，也不能当停摆去换源，否则播十几秒就从头播一遍（hilog 实证）。 */
  try{
    var _v = els.video;
    if(!document.hidden && !state.userPaused && state.movie && !_v.ended && _v.readyState >= 2 &&
       state.lastPlayingAt && (Date.now() - state.lastPlayingAt) < 4000 && !state.userMuted){
      state.muteAutoPause = (state.muteAutoPause || 0) + 1;
      if(state.muteAutoPause <= 2){
        _v.muted = true;
        try{ toast('本机不支持有声自动播放，已保持静音（点🔊可开声音）'); }catch(e){}
        /* 1.7.191：延时续播前再核一次，用户在这 200ms 内按了暂停就不许顶回去 */
        setTimeout(function(){ try{ if(!state.userPaused) els.video.play(); }catch(e){} }, 200);
      }
    }
  }catch(e){}
  syncPlayBtn();
  /* 1.7.169：前台主动暂停 → 立刻退掉后台音频长时任务（省电，也避免客户以为还在后台放）。
     切后台触发的暂停不在这里退：那条路要的是「继续出声」。 */
  try{
    if(!document.hidden && state.__bgAudio && window.KHHap && typeof window.KHHap.keepAlive === 'function'){
      state.__bgAudio = 0;
      window.KHHap.keepAlive('0');
    }
  }catch(e){}
  /* 1.7.195 暂停即存 + 秒续：用户主动按暂停就立刻落盘进度（以前只在切页/关播放器/每 4 秒
     timeupdate 才存），暂停后直接拔电、杀进程、崩溃都不会丢掉这几分钟。
     只认「用户主动暂停」：切后台/系统自动暂停不走这里，避免把自动暂停误存成观看位置。 */
  try{
    if(state.userPaused && state.movie && !state.movie.live && !state.movie.custom && !document.hidden){
      if(typeof saveProgress === 'function') saveProgress(true);
    }
  }catch(ePS){}
});
els.video.addEventListener('waiting', function(){
  /* 1.7.170：右侧已宣判失败（E-XXX/片源不可用）时，残留 waiting 不应再把中央转圈拉起，
     否则出现“右侧失败面板 + 中间一直转并计时”的矛盾画面；用户点重试会先清空 msg。 */
  try{ if(els.msg && els.msg.classList.contains('show') && /E-[A-Z]+|片源不可用/.test(String(els.msg.textContent || ''))) return; }catch(eFailVis){}
  if(state.playStats) state.playStats.buffering++; khShowBuffering('缓冲中…');
});
els.video.addEventListener('stalled', function(){
  try{ if(els.msg && els.msg.classList.contains('show') && /E-[A-Z]+|片源不可用/.test(String(els.msg.textContent || ''))) return; }catch(eFailVis2){}
  khShowBuffering('缓冲中…');
});
els.video.addEventListener('canplay', function(){ khHideBuffering(); });
els.video.addEventListener('error', function(){
  if(!state.movie) return;
  // 切换片源后，旧地址残留的异步 error 不应把当前播放重置掉
  var srcs = currentSources(state.movie);
  var expect = srcs[state.srcIndex] ? srcs[state.srcIndex].url : '';
  var tail = expect.split('/').pop().split('?')[0];
  var cur = els.video.currentSrc || '';
  if(tail && cur && cur.toLowerCase().indexOf(tail.toLowerCase()) < 0) return;
  state.lastVideoErr = els.video.error ? els.video.error.code : 0;
  if(typeof khMarkFail === 'function') khMarkFail('video-err', 'code=' + state.lastVideoErr);
  /* 1.7.126：code=4（MEDIA_ERR_SRC_NOT_SUPPORTED）几乎都是编码/容器不支持，
     开鸿侧实测常伴 PIPELINE_ERROR_EXTERNAL_RENDERER_FAILED（H.265 硬解起不来）。
     旧逻辑只默默换源，用户看到的就是「卡在缓冲里」；这里说明原因再换路。 */
  if(state.lastVideoErr === 4){
    try{
      if(window.__khIssue) window.__khIssue('播放', '视频元素不支持该源（MEDIA_ERR_SRC_NOT_SUPPORTED）· 多为 H.265 编码',
        {code: 'SRC_NOT_SUPPORTED', url: (els.video.currentSrc || '')});
    }catch(e0){}
    toast('该片编码本机不支持（多为 H.265），已自动换下一路');
  }
  setDiag('state','error');
  nextSource();
});
els.video.addEventListener('timeupdate', function(){
  syncSeek(); saveProgress(false);
  /* 1.7.111-B 跳片头片尾：本机记忆，按当前剧/目录生效 */
  try{
    var m = state.movie; if(!m || m.live) return;
    var sk = khSkipCfg(m); var t = els.video.currentTime || 0; var d = els.video.duration || 0;
    /* 1.7.191：单片没设片头点时，用「该来源批量跳点」兜底 —— 部分采集渠道会在片头插赞助广告卡 */
    var _introUse = sk.intro || khHostSkipOf(m);
    if(_introUse && t < _introUse && t > 0.3){ els.video.currentTime = _introUse; }
    else if(sk.outro && d && (d - t) <= sk.outro && (d - t) > 0.2){ els.video.currentTime = d; }
  }catch(e){}
});
/* 1.7.153 借鉴 #15 看完的人也看：纯本地按观看历史的分类偏好 + 同类/同标签 + 评分挑 4 部，不造假数据 */
function khEndRecommend(cur){
  if(!cur || cur.live || cur.custom) return [];
  /* 候选池 = 本机片单 + 分页/搜索按需登记过的条目（KH_LIB_BYID），库再大也有得推 */
  var pool = allMovies().slice(), seen = {};
  pool.forEach(function(m){ if(m) seen[m.id] = 1; });
  try{
    var byid = window.KH_LIB_BYID || {};
    Object.keys(byid).forEach(function(k){
      var it = byid[k];
      if(it && !seen[it.id] && !it.live && !it.custom){ seen[it.id] = 1; pool.push(it); }
    });
  }catch(e){}
  pool = pool.filter(function(m){ return m && !m.live && !m.custom && m.id !== cur.id; });
  var histAll = getHistory();
  var hist = histAll.slice(0, 30), catScore = {};
  hist.forEach(function(id){ var hm = findMovie(id); if(hm && hm.category) catScore[hm.category] = (catScore[hm.category] || 0) + 1; });
  var curTags = (cur.tags || []).map(function(t){ return String(t).toLowerCase(); });
  var scored = pool.map(function(m){
    var s = 0;
    if(m.category && m.category === cur.category) s += 3;
    if(m.category && catScore[m.category]) s += Math.min(2, catScore[m.category] * 0.5);
    if(curTags.length){
      var mt = (m.tags || []).map(function(t){ return String(t).toLowerCase(); });
      var shared = 0; curTags.forEach(function(t){ if(mt.indexOf(t) >= 0) shared++; });
      s += Math.min(2, shared);
    }
    if(histAll.indexOf(m.id) >= 0) s += 0.5;
    s += (Number(m.rating) || 0) * 0.2;
    return { m: m, s: s };
  }).filter(function(x){ return x.s > 0.5; }).sort(function(a, b){ return b.s - a.s; });
  return scored.slice(0, 4).map(function(x){ return x.m; });
}
function khEndRecHtml(cur){
  var recs = [];
  try{ recs = khEndRecommend(cur); }catch(e){ recs = []; }
  if(!recs.length) return '';
  return '<div style="margin-top:8px;font-size:12px;color:#9AA6C4">看完《' + esc(cur.title) + '》的人也看（按你的观看历史 · 同类优先）：</div>' +
    '<div style="margin-top:4px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">' +
    recs.map(function(r){ return '<button class="cbtn" data-act="rec-play" data-id="' + esc(r.id) + '">▶ ' + esc(r.title) + '</button>'; }).join('') + '</div>';
}
/* 1.7.90 自动下一部（清单 #29）：只在播完时提示，5 秒后自动播；随时可取消
   1.7.153 借鉴 #23 待看队列：当前片在「稍后再看」里时，优先接队列里的下一部，并把它从队列里划掉 */
var khAutoNextTimer = null;
function khCancelAutoNext(clearMsg){
  if(khAutoNextTimer){ clearInterval(khAutoNextTimer); khAutoNextTimer = null; }
  state.pendingNext = ''; state.pendingFromQueue = false;
  state.pendingEp = 0;
  if(clearMsg){ try{ els.msg.textContent = ''; }catch(e){} }
}
function khConsumeQueueCur(){
  var cur = state.movie; if(!cur) return;
  var wl = getWatchLater(); var i = wl.indexOf(cur.id);
  if(i >= 0){ wl.splice(i, 1); setStore('kh_watchlater', wl); }
}
function khAutoNext(cur){
  if(!cur || cur.live) return;
  if(cur.custom && !cur.lib) return;
  var on = 0;
  try{ on = khPref().autoNext; }catch(e){}
  var next = null, fromQueue = false;
  /* 待看队列优先：当前片在队列里 → 接队列里的下一部（不管自动下一部开没开） */
  var wlQ = getWatchLater();
  if(wlQ.length){
    var qi = wlQ.indexOf(cur.id);
    if(qi >= 0){
      for(var q = 1; q < wlQ.length; q++){
        var cid = wlQ[(qi + q) % wlQ.length];
        if(cid === cur.id) continue;
        var cm = findMovie(cid);
        if(cm){ next = cm; fromQueue = true; break; }
      }
    }
  }
  if(!next){
    if(!on) return;
    var pool = allMovies();
    /* 1.7.111-B 媒体库连播：同目录（剧季）内按文件名顺序取下一集 */
    if(cur.lib && cur.group){
      var sib = pool.filter(function(m){ return m.lib && m.group === cur.group; })
        .sort(function(a,b){ return String(a.title).localeCompare(String(b.title), 'zh'); });
      for(var i=0;i<sib.length;i++){ if(sib[i].id === cur.id && sib[i+1]){ next = sib[i+1]; break; } }
    }
    /* 候选挑选在 KHPREF.pickNext：同系列优先，其次同分类；不碰直播与自定义网址 */
    if(!next){ try{
      next = (window.KHPREF && window.KHPREF.pickNext) ? window.KHPREF.pickNext(cur, pool) : null;
    }catch(eN){} }
  }
  if(!next) return;
  state.pendingNext = next.id;
  state.pendingFromQueue = fromQueue;
  var recHtml = (typeof khEndRecHtml === 'function') ? khEndRecHtml(cur) : '';
  var left = 5;
  var paint = function(){
    try{
      els.msg.innerHTML = '播放结束 · ' + (fromQueue ? '待看队列 · ' : '') + (left > 0 ? left + ' 秒后播放「' + esc(next.title) + '」' : '正在接「' + esc(next.title) + '」') +
        ' <button class="cbtn" data-act="autonext-now">▶ 立即播放</button>' +
        ' <button class="cbtn" data-act="autonext-cancel">取消</button>' + recHtml;
    }catch(e){}
  };
  paint();
  khAutoNextTimer = setInterval(function(){
    left--;
    if(left <= 0){
      clearInterval(khAutoNextTimer); khAutoNextTimer = null;
      var nm = findMovie(state.pendingNext);
      if(fromQueue) khConsumeQueueCur();
      state.pendingNext = ''; state.pendingFromQueue = false;
      if(nm) openPlayer(nm);
      return;
    }
    paint();
  }, 1000);
}
els.video.addEventListener('ended', function(){
  try{ console.log('[KH] ended id=' + (state.movie && state.movie.id)); }catch(e){}
  if(!state.movie) return;
  if(state.movie.live){   // 直播流到尾自动从头续播，模拟 24h 轮播
    try{ els.video.currentTime = 0; playVideo(); }catch(e){}
    return;
  }
  var p = getProgress(); delete p[state.movie.id]; delete p[state.movie.id + '#' + (Number(state.epIndex) || 0)]; setStore('kh_prog', p);
  /* 1.7.158o 同剧接下一集：
     原来这里直接走 khAutoNext 去挑「另一部片」，多集剧（比如 75 集的短剧）播完第 1 集，
     屏幕上只显示「播放结束」；如果开了自动下一部，还会跳到一部毫不相关的片子上。
     客户看到的现象就是「这剧只有一集」。现在先接本剧下一集，播到最后一集才走「下一部」。 */
  var _epsL = (typeof khEpList === 'function') ? khEpList(state.movie) : [];
  var _eiNow = Number(state.epIndex) || 0;
  if(_epsL.length > 1 && _eiNow + 1 < _epsL.length){
    var _nxEp = _epsL[_eiNow + 1] || {};
    var _nxName = _nxEp.name || ('第' + (_eiNow + 2) + '集');
    state.pendingEp = _eiNow + 1;
    state.pendingNext = ''; state.pendingFromQueue = false;
    var _leftEp = 5;
    var _paintEp = function(){
      try{
        els.msg.innerHTML = '本集播完 · ' + (_leftEp > 0 ? (_leftEp + ' 秒后播放「' + esc(_nxName) + '」') : '正在接下一集') +
          ' <button class="cbtn" data-act="epnext-now">▶ 立即播放</button>' +
          ' <button class="cbtn" data-act="autonext-cancel">取消</button>';
      }catch(e){}
    };
    _paintEp();
    khAutoNextTimer = setInterval(function(){
      _leftEp--;
      if(_leftEp <= 0){
        clearInterval(khAutoNextTimer); khAutoNextTimer = null;
        var _toEp = Number(state.pendingEp) || 0; state.pendingEp = 0;
        if(_toEp > 0){ try{ khSelectEp(_toEp); }catch(e){ toast('接下一集失败，请手动点选集'); } }
        return;
      }
      _paintEp();
    }, 1000);
    return;
  }
  els.msg.innerHTML = '播放结束' + khEndRecHtml(state.movie);
  syncPlayBtn();
  try{ khAutoNext(state.movie); }catch(e){}
});
window.addEventListener('error', function(ev){
  setDiag('error', String(ev && ev.message ? ev.message : 'unknown').slice(0, 120));
});

/* ---------------- 启动 ---------------- */
/* 内置种子（客户首次打开自动导入网站 + 影视仓接口；幂等、用户删除后不灌回） */
/* 开发端 HAP 自带的运维 HUD（中枢地址 / 自动优化 / 优化·反馈·成品·重连·口令）是壳层叠在
   网页顶部的一条浮层，实测把顶栏搜索框盖住：点搜索框会点到「一键优化」。
   客户版没有这层 HUD，桌面端也没有，所以只在「非客户版 + OpenHarmony 运行」时给正文让出 34px。 */
try{
  var _isHarmony = /OpenHarmony|ArkWeb/i.test(navigator.userAgent || '');
  var _clientOnly = (typeof KH_CLIENT_ONLY !== 'undefined') ? !!KH_CLIENT_ONLY : false;
  if(_isHarmony && !_clientOnly){
    var _hudFix = document.createElement('style');
    _hudFix.id = 'khHudFix';
    _hudFix.textContent = 'body{padding-top:68px}';
    document.head.appendChild(_hudFix);
  }
}catch(e){}
try{ khSeedBuiltin(); }catch(e){}
/* 1.7.167 端上采集：开鸿没有服务端，新片不能只靠开发机中枢推送。
   启动 12 秒后跑一轮、之后每 6 小时一轮（桌面端默认关，本机 server 已在采）。 */
try{ khCollectAuto(); }catch(e){}
applyVolume(1, false);
/* 1.7.90 偏好生效：动效开关挂到 html 上，历史条数写进 data 属性供调试/冒烟读 */
try{ khPrefApply(); }catch(e){}
render();
setDiag('boot', Date.now() - BOOT_AT);
/* 打开即与中枢对齐：源清单 / 平台清单 / 功能清单 / 问题单；之后每 10 分钟再对一次 */
setTimeout(function(){ try{ khBootSync(); }catch(e){} }, 700);
setInterval(function(){ try{ khBootSync(); }catch(e){} }, 10 * 60 * 1000);
if(/[?&]selftest=sites/.test(location.search)){
  state.view = 'sites'; render();
}
/* 1.7.192：直播台数要把「随包 95 个」和「中枢同步来的」合起来数。
   以前只数 LIVE_CHANNELS（随包），中枢送来 468 个台、直播页能看到，首页却永远写 95。 */
els.status.textContent = allMovies().length + ' 影视资源 · ' + (function(){
  try{
    var seen = {}, n = 0;
    for(var i=0;i<LIVE_CHANNELS.length;i++){ var u0 = LIVE_CHANNELS[i] && LIVE_CHANNELS[i].url; if(u0){ seen[u0] = 1; n++; } }
    var mine = (typeof getLive === 'function') ? getLive() : [];
    for(var j=0;j<mine.length;j++){ var u1 = mine[j] && mine[j].url; if(u1 && !seen[u1]){ seen[u1] = 1; n++; } }
    return n || LIVE_CHANNELS.length;
  }catch(e){ return LIVE_CHANNELS.length; }
})() + ' 直播频道';
/* 源清单自动更新：本地覆盖 → 随包基线 → 原生桥云端最新；启动 1.2s 后拉取，之后每 10 分钟静默刷新 */
try{
  var _ov = getStore(SRC_OVERRIDE_KEY, null);
  if(_ov && _ov.channels) applySourceData({v:_ov.v, updatedAt:_ov.updatedAt, channels:_ov.channels}, 'local');
  var _sc = getStore(SITES_CLOUD_KEY, null);
  if(_sc && _sc.sites) applySiteData({v:_sc.v, sites:_sc.sites, searchTpl:_sc.searchTpl, quick:_sc.quick}, 'local');
  readEmbeddedSources();
}catch(e){}
setTimeout(requestSourceUpdate, 1200);
/* 问题中心：消费早期诊断缓存 → 拉取原生网页页错误 → 启动自检 → 每 10 分钟复检 */
(function(){
  var q = window.__KH_EARLY_ISSUES || [];
  for(var i=0;i<q.length && i<40;i++) issuePush(q[i].tag || '脚本', q[i].msg || '', {});
  window.__KH_EARLY_ISSUES = [];
})();
pullNativeIssues();
document.addEventListener('visibilitychange', function(){
  /* 1.7.130：只在「确实可见过之后才隐藏」时暂停。ArkWeb 页面刚创建时
     visibilityState 可能还是 hidden，旧逻辑一进后台就 pause，正好打断刚发起的
     play() —— 红条「play() request was interrupted by a call to pause()」、
     画面永远卡在「缓冲中…00:00」（开发端实测）。 */
  if(document.visibilityState === 'visible'){
    state.wasVisible = 1;
    pullNativeIssues();
    /* 1.7.160：切回来要能接着播。旧逻辑可见分支只记录就 return，被暂停的一律不再起，
       客户实际表现就是「切到别的窗口再回来，画面停住不走了」。 */
    try{
      if(state.pausedByHidden && state.movie && els.video && els.video.paused && !els.video.ended){
        state.pausedByHidden = 0;
        els.video.play().catch(function(){});
      }
    }catch(e){}
    return;
  }
  /* 1.7.160 桌面版：切到别的窗口继续播，不跟着暂停。桌面播放器都这样，客户边看边干别的
     是常态；真要暂停由用户自己按。万一被系统暂停了，记一笔，切回来自动续播。 */
  if(window.KH_DESKTOP){
    try{
      if(state.movie && els.video && !els.video.paused) state.pausedByHidden = 1;
    }catch(e){}
    return;
  }
  if(state.wasVisible && state.movie && els.video && !els.video.paused){
    try{ els.video.pause(); }catch(e){}
  }
});
setTimeout(function(){ runIssueSelfCheck(false); }, 3500);
setInterval(function(){ requestSourceUpdate(); runIssueSelfCheck(false); }, 600000);
els.statusWrap.classList.remove('busy');
setDiag('state','ready');

/* ===================== 窗口管理桥（网页侧，对接原生 KHNative） =====================
   原生 EntryAbility 负责：全屏布局、隐藏系统栏、监听安全区、方向、返回键。
   这里负责：接收安全区写进 CSS 变量、把"还能不能退一层"回报原生、处理原生转来的返回键。 */
(function () {
  if (!window.KH_HARMONY) return;
  var root = document.documentElement;
  function px(v) {
    if (typeof v === 'string') return v;            /* 允许直接传 env(...) 这类 CSS 值 */
    return (Number(v) || 0) + 'px';
  }

  /* 安全区：原生推过来 top/bottom/left/right（vp），写进 CSS 变量，页面按需避让 */
  window.applySafeArea = function (a) {
    try {
      a = a || {};
      root.style.setProperty('--kh-safe-top', px(a.top));
      root.style.setProperty('--kh-safe-bottom', px(a.bottom));
      root.style.setProperty('--kh-safe-left', px(a.left));
      root.style.setProperty('--kh-safe-right', px(a.right));
      root.style.setProperty('--kh-safe-h', px((Number(a.top) || 0) + (Number(a.bottom) || 0)));
      if (window.__KH_OS) { document.body && document.body.classList.add('kh-harmony'); }
      if (typeof applyOsAdapt === 'function') applyOsAdapt();
    } catch (e) {}
  };
  /* 默认值：还没收到原生推送时，先按系统 env() 安全区兜底（旧系统无桥也能避让） */
  window.applySafeArea({
    top: 'env(safe-area-inset-top, 0px)',
    bottom: 'env(safe-area-inset-bottom, 0px)',
    left: 'env(safe-area-inset-left, 0px)',
    right: 'env(safe-area-inset-right, 0px)'
  });

  /* 返回键：网页判断当前是否"还能退一层"（播放器打开 / 有页面历史） */
  function khCanGoBack() {
    try {
      var pl = document.getElementById('playerLayer');
      if (pl && pl.classList && pl.classList.contains('show')) return true;
      if (location.hash && location.hash !== '#' && location.hash !== '') return true;
    } catch (e) {}
    return false;
  }
  window.__KH_BACK = function () {
    try {
      var pl = document.getElementById('playerLayer');
      if (pl && pl.classList && pl.classList.contains('show') && typeof closePlayer === 'function') {
        closePlayer(); return;
      }
      if (location.hash && location.hash !== '#' && location.hash !== '') { history.back(); return; }
    } catch (e) {}
  };
  /* 把可返回状态同步给原生：只有 true 时原生才拦返回键，否则按系统默认退出 */
  var khLastBack = null;
  function khSyncBack() {
    try {
      var can = khCanGoBack();
      if (can === khLastBack) return;
      khLastBack = can;
      if (window.KHNative && typeof KHNative.setBackHandle === 'function') KHNative.setBackHandle(can);
    } catch (e) {}
  }
  setInterval(khSyncBack, 1200);
  try { window.addEventListener('hashchange', khSyncBack); } catch (e) {}
  try { document.addEventListener('click', function () { setTimeout(khSyncBack, 60); }, true); } catch (e) {}

  /* 方向：观影时锁横屏，列表页跟随系统；原生侧据此设置窗口方向 */
  window.khSetOrientation = function (mode) {
    try {
      if (window.KHNative && typeof KHNative.setOrientation === 'function') KHNative.setOrientation(String(mode || 'auto'));
    } catch (e) {}
  };

  /* 能力表：原生探测结果。旧系统缺哪个能力就跳过哪个，不靠版本号硬猜。 */
  window.khApplyCaps = function (caps) {
    try {
      if (caps && typeof caps === 'object') window.__KH_CAPS = caps;
      if (typeof applyOsAdapt === 'function') applyOsAdapt(window.__KH_CAPS || {});
    } catch (e) {}
  };
  function khCaps() {
    return (window.__KH_CAPS && typeof window.__KH_CAPS === 'object') ? window.__KH_CAPS : {};
  }

  /* 设备画像上报：让开发端能看到设备端 OS 版本、能力表、桥接是否生效。
     口径与问题上报一致——只有用户自己填过中枢地址才报，6 小时一次，不带内容数据。 */
  function khReportDevice() {
    try {
      var hub = '';
      try { hub = localStorage.getItem('khHub') || ''; } catch (e) {}
      if (!hub) return;
      var last = 0;
      try { last = Number(localStorage.getItem('khDeviceReportAt') || 0); } catch (e) { last = 0; }
      if (Date.now() - last < 6 * 3600 * 1000) return;
      var os = window.__KH_OS || {};
      var d = {
        schema: 1, app: 'HongHub', kind: 'device-profile', platform: 'kaihongos',
        deviceId: 'harmony-' + (os.deviceType || 'dev'),
        osVersion: os.distributionOSVersion || '',
        osName: os.distributionOSName || os.osFullName || '',
        apiVersion: String(os.sdkApiVersion || ''),
        deviceType: os.deviceType || '',
        caps: window.__KH_CAPS || {},
        version: String(window.__KH_APP_CODE || window.KH_APP_CODE || ''),
        ua: (navigator.userAgent || '').slice(0, 160)
      };
      fetch('/api/device/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(d)
      }).then(function () {
        try { localStorage.setItem('khDeviceReportAt', String(Date.now())); } catch (e) {}
      }).catch(function () {});
    } catch (e) {}
  }
  setTimeout(khReportDevice, 3000);

  

  /* 观影自动横屏：播放器打开锁横屏，关闭回跟随系统；只在原生支持方向设置时才包 */
  (function khWrapPlayerOrientation() {
    function ready() {
      var c = khCaps();
      if (String(c.orientation) !== '1') return;
      try {
        if (typeof window.openPlayer === 'function' && !window.openPlayer.__khWrapped) {
          var o = window.openPlayer;
          window.openPlayer = function () {
            var r = o.apply(this, arguments);
            window.khSetOrientation('landscape');
            return r;
          };
          window.openPlayer.__khWrapped = true;
        }
        if (typeof window.closePlayer === 'function' && !window.closePlayer.__khWrapped) {
          var cl = window.closePlayer;
          window.closePlayer = function () {
            var r = cl.apply(this, arguments);
            window.khSetOrientation('auto');
            return r;
          };
          window.closePlayer.__khWrapped = true;
        }
      } catch (e) {}
    }
    ready();
    setTimeout(ready, 1500);
    setTimeout(ready, 4000);
  })();
})();

window.KH_NO_LANSCAN = true;

/* ===================== 深开鸿 KaihongOS / OpenHarmony 端适配 ===================== */
(function () {
  if (!window.KH_HARMONY) return;
  var KH_HUB_DEFAULT = 'http://127.0.0.1:8787';
  var KH_HUB_CANDIDATES = ["http://192.168.188.152:8787", "http://172.19.112.1:8787", "https://desktop-cc04793.tailfd4f80.ts.net", "http://127.0.0.1:8787", "http://127.0.0.1:8788", "http://127.0.0.1:8890"];   // 构建时写入的本机所有可达地址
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
  /* 1.7.209：档位按真实硬件算，不再写死 high。
     写死 high 的实际后果：8GB 笔记本被当成高配，端上转码上限放到 1500MB，
     而端上转码是整文件读进内存再换封装（峰值≈源文件 2 倍），弱机一转就崩。
     规则与 khPlayerProfile 保持一致：核≤2 或内存≤2GB 或小屏 → low；
     核≤4 或内存≤4GB → mid；其余 high。取不到硬件信息时按 mid 保守处理。 */
  var khTier = (function(){
    try {
      var o = (window.__KH_OS && typeof window.__KH_OS === 'object') ? window.__KH_OS : {};
      var cores = Number(o.cores) || Number(navigator.hardwareConcurrency) || 0;
      var mem = Number(o.memGB) || Number(navigator.deviceMemory) || 0;
      var small = Math.min(window.innerWidth || 1280, window.innerHeight || 720) < 600;
      if (small || (cores && cores <= 2) || (mem && mem <= 2)) return 'low';
      /* 内存探不到时不开高配：开鸿 ArkWeb 多数不实现 navigator.deviceMemory，
         只看核数会把 8GB 机器按 8 核判成 high。未知一律 mid。
         只有「内存明确 >4GB 且核 >4」才算高配。 */
      if (!mem || mem <= 4 || !cores || cores <= 4) return 'mid';
      return 'high';
    } catch (e) { return 'mid'; }
  })();
  var khDeviceProfile = {
    marketName: '深开鸿 KaihongOS', deviceType: 'tablet', model: 'HongHub-Harmony',
    abi: 'harmony', osFullName: 'KaihongOS ' + khOsVer, osVersion: khOsVer,
    ua: navigator.userAgent || '', apiVersion: khApi, minApi: 9, targetApi: khApi,
    tier: khTier, cores: Number((window.__KH_OS && window.__KH_OS.cores) || navigator.hardwareConcurrency) || 0,
    memGB: Number((window.__KH_OS && window.__KH_OS.memGB) || navigator.deviceMemory) || 0,
    screenW: window.innerWidth || 1280, screenH: window.innerHeight || 720,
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
        if (d && d.finalProducts) { khLastFinal = d.finalProducts;    }
        if (d && Array.isArray(d.feedback)) { khFeedbacks = d.feedback;    }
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
      /* 1.7.208：不再算下载地址、不再晒 SHA256。开鸿端装不了应用内下载的包，这些信息只会引导客户去点。 */
      var b = document.createElement('div'); b.id = 'khHarmonyUpdateBanner';
      /* top 不能是 10px：顶栏高度约 44px，横幅压在导航上会被遮住、按钮也点不到。
         放到顶栏下方 52px，并把层级抬到导航之上，窄屏也不会盖住「首页/直播」等入口。 */
      b.setAttribute('style', 'position:fixed;left:50%;top:52px;transform:translateX(-50%);z-index:10002;box-sizing:border-box;background:#1B2233;color:#E7ECF5;border:1px solid #3A4256;border-radius:12px;padding:10px 14px;font:13px/1.4 sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5);max-width:92vw');
      b.innerHTML = '🆕 有新版本 v' + esc(lat.versionName) + '（当前 v' + esc(String(window.KH_APP_VERSION || '')) + '） <span id="khUpdClose" style="cursor:pointer;margin-left:6px;color:#9AA6C4">知道了</span>' +
        '<div style="color:#9AA6C4;font-size:11px;margin-top:4px">开鸿设备不支持应用内自动装：把新的 hap 拷到 U 盘，打开「文件管理 → U 盘」点它安装（不影响现在看片）</div>';
      document.body.appendChild(b);
      /* 1.7.208（戴尔开鸿真机实测）：原来这里点「下载更新包」会走 KaihongBridge.retryUpgrade，
         HAP 沙箱没有写盘权限，系统安装器固定回
         "Failed to write the received data to the disk or application（口令 14 位）"，
         顶部横幅就卡在「下载中/失败」，客户以为包坏了（其实播放完全正常）。
         这段整段移除，只留上面那句安装说明；更新一律由客户在本机用 U 盘 / 文件管理器装。 */
      document.getElementById('khUpdClose').onclick = function () { try { localStorage.setItem('khHarmonyDismissed', String(lat.versionCode)); } catch (e) {} b.style.display = 'none'; };
    } catch (e) {}
  }
  khHarmonyUpdateCheck();
  /* 1.7.208：原来每 15 秒查一次，没见过新版本也一直请求；改成每 6 小时一次 */
  setInterval(khHarmonyUpdateCheck, 6 * 3600 * 1000);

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

  
  
  khRenderHub();

  function khRenderHub() {
    try {
      var st = document.getElementById('khGovTime'); if (st) st.textContent = khFmtTime(khLastGovern && khLastGovern.finishedAt);
      var ok = document.getElementById('khGovOk'); if (ok) ok.textContent = (khLastGovern && khLastGovern.ok) ? '成功' : '未成功';
    } catch (e) {}
  }

  // 接收所有最终成品：把中枢治理产出的「建议 / 优化 / 更新 / 发布 / 反馈」在深开鸿端呈现
  
  

  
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


/* ===================== 桌面版 HongHub-Desktop 适配 ===================== */
/* 说明：window.KH_DESKTOP 已置 true；ISSUE_REMOTE_DEFAULT 已指向 /api/report，
   远程收集默认开启（用户可在「问题」中心暂停）。以下实现：实时拉取清单/功能 + 扩展工具入口。 */

/* 可选访问口令：中枢开启 KH_ACCESS_TOKEN 后，所有 /api 请求自动带上口令 */
(function () {
  try {
    var _f = window.fetch ? window.fetch.bind(window) : null;
    if (!_f) return;
    window.fetch = function (u, o) {
      o = o || {};
      var t = ''; try { t = localStorage.getItem('khAccessToken') || localStorage.getItem('kh_access_token') || ''; } catch (e) {}
      if (t && typeof u === 'string' && u.indexOf('/api/') >= 0) {
        var h = o.headers;
        if (!h || typeof h !== 'object' || typeof h.append !== 'function') {
          o.headers = Object.assign({}, (h && typeof h === 'object') ? h : {}, { 'X-KH-Access-Token': t });
        }
      }
      return _f(u, o);
    };
  } catch (e) {}
})();

var KH_APP_CODE = 1000326;   // 当前客户端版本号（构建/发版时注入），用于自动更新比对
/* 1.7.148 · 版本口径修正：这一行会被公网热更一起换掉，于是「页面已是新版、exe 还是旧版」时
   客户端会误判自己已升级（rel.versionCode > KH_APP_CODE 不再成立），从此既不提示更新也不再自动装。
   真实包号在打包进 asar 的 package.json 里（scripts/version.js 构建时写入 versionCode），
   由 preload 同步放进 window.khBuildInfo；有就覆盖，没有（纯网页 / HAP / 开发直跑）就保持页面值。 */
try {
  var _khRealCode = Number(window.khBuildInfo && window.khBuildInfo.code);
  if (_khRealCode > 0) {
    if (_khRealCode !== KH_APP_CODE) {
      try { console.log('[HongHub] 版本口径：页面写的是 #' + KH_APP_CODE + '，本机 exe 实际是 #' + _khRealCode + '，按 exe 算'); } catch (e) {}
      KH_APP_CODE = _khRealCode;
    }
    window.KH_APP_CODE = KH_APP_CODE;
  }
} catch (e) {}
/* 版本名：优先包内清单（KH_RELEASE.latest.versionName，随发版注入），
   其次运行时注入的 KH_VERSION_NAME，最后才是本文件里的兜底常量（version.js 会随 bump 改写这一行）。
   以前这里写死 1.7.116 且没人覆盖，导致「已是最新」和诊断包里显示旧版本号。 */
window.KH_APP_VERSION = window.KH_APP_VERSION
  || (window.KH_VERSION_NAME || '1.7.210')
  || ((window.KH_RELEASE && window.KH_RELEASE.latest && window.KH_RELEASE.latest.versionName) || '')
  || '1.7.139';
var KH_PRODUCT = '鸿汇影';   // 产品名（单点配置，改名只需改 build_desktop.py 顶部 PRODUCT_NAME）

/* 1.7.145：启动基线写进运行日志。设备端以前只记 lifecycle，客户拉回来的 app.log 里看不出装的哪版、
   跑在什么平台，这一行把版本/包号/平台一次钉住，方便事后对时间线。 */
try{
  if(typeof khLog === 'function') khLog('INFO', 'boot', '启动 v' + String(window.KH_APP_VERSION || '?') +
    ' · 包号 ' + String(KH_APP_CODE) + ' · ' + String(navigator.userAgent || '').slice(0, 80));
}catch(e){}

/* 更新源多路的可读文案（#158）：把服务端返回的 attempts 明说给用户，
   让"为什么没更新成"不再只有一句"失败"，也便于客服按源定位。 */
function khUpdAttemptsText(list) {
  if (!list || !list.length) return '';
  var parts = [];
  for (var i = 0; i < list.length && i < 3; i++) parts.push((list[i].label || ('源' + (i + 1))) + '：' + list[i].error);
  var head = list.length > 3 ? ('共 ' + list.length + ' 个源失败 —— ') : '';
  return head + parts.join('；');
}
function khUpdSourceText(d) {
  var from = d && (d.downloadFrom || d.source);
  if (!from || from === 'local') return '本机已放包';
  var n = (d && d.attempts && d.attempts.length) || 0;
  return '来源 ' + from + (n ? '（自动换源 ' + n + ' 次）' : '');
}

/* 自动更新落地：校验安装包 SHA256 → 拉起安装向导（用户仍需在向导里确认） */
function khInstallUpdate() {
  var latest = window.KH_RELEASE && window.KH_RELEASE.latest;
  var pre;
  try { pre = khUpgradePrecheck(latest, {}); } catch (e) { pre = {ok:true}; }
  if (!pre.ok) { khUpgradeSetStage('failed', pre.reason, {failKind: pre.kind}); toast('⚠️ ' + pre.reason); return; }
  /* 1.7.86：设置里开了「自动装」就走自动通道 —— 服务端下包+校验后把绝对路径交回，主进程退出自身再覆盖。
   1.7.147：安装版走 Setup /S 同目录覆盖；免安装版下载免安装 zip 自己解压覆盖（先备份、启动自检失败回滚），
   所以这里不再写"免安装版会被拒绝"——那是旧行为 */
  var silent = (Number(getStore('kh_silent_install', 1)) === 1) && !!window.khUpdater;
  var msg = silent
    ? '将校验最新安装包后自动覆盖更新：\n· 应用会自动关闭，约 10 秒后重新打开；\n· 安装版同目录 Setup 覆盖；免安装版下载 zip 自覆盖（先备份，起不来自动回滚）；\n· 数据与设置保留，无需先卸载。\n继续吗？'
    : '将校验最新安装包并以「覆盖安装」方式更新：\n· 无需先卸载当前版本，也无需手动删除任何文件；\n· 同目录覆盖安装，你的数据与设置都会保留；\n· 若提示程序被占用，请先退出本应用再继续。\n继续吗？';
  if (!confirm(msg)) { khUpgradeSetStage('failed', '用户在确认框取消安装', {failKind:'cancel'}); return; }
  try { khMarkUpgradeAttempt('install'); } catch (e) {}
  khUpgradeSetStage('verify', '正在校验安装包 SHA256…');
  var fallbackUrl = latest && (latest.downloadPage || latest.downloadUrl || latest.hapUrl);
  khFetch('/api/update/install', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ silent: silent }) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.ok && d.silent && d.absPath && window.khUpdater) {
        khUpgradeSetStage('done', '校验通过（' + (d.verified === 'sha256' ? 'SHA256' : '体积') + '），正在静默安装 v' + (d.version || ''));
        try { toast('✅ 校验通过，正在静默安装，应用会自动重开'); } catch (e0) {}
        window.khUpdater.installSilent({ file: d.absPath }).then(function (r2) {
          if (r2 && r2.ok) { return; }
          setStore('kh_silent_install', 0);
          var why = (r2 && r2.reason) || '静默安装未执行';
          khUpgradeSetStage('failed', why, { failKind: khUpgradeFailKind(why) });
          try { toast('⚠️ ' + why + '；已改回弹向导，请再点一次安装'); } catch (e3) {}
        }).catch(function (e4) {
          setStore('kh_silent_install', 0);
          khUpgradeSetStage('failed', '静默安装调用失败：' + ((e4 && e4.message) || e4), { failKind: 'silent' });
          try { toast('⚠️ 静默安装调用失败；已改回弹向导，请再点一次安装'); } catch (e5) {}
        });
        return;
      }
      if (d && d.ok) {
        var srcTxt = khUpdSourceText(d);
        var okTxt = '安装向导已启动（v' + (d.version || '') + ' · ' + (d.verified === 'sha256' ? 'SHA256 校验通过' : '体积校验通过') + ' · ' + srcTxt + '）';
        khUpgradeSetStage('done', okTxt);
        try { toast('✅ ' + okTxt); } catch (e) {}
      } else {
        var reason = (d && d.error) || '未知错误';
        var att = khUpdAttemptsText(d && d.attempts);
        /* 遥测只带精简后的失败清单（label + 截断错误），不把整串 URL 塞进上报 */
        var attBrief = ((d && d.attempts) || []).map(function (a) {
          return { label: String(a.label || ''), error: String(a.error || '').slice(0, 80) };
        });
        var kind = khUpgradeFailKind(reason);
        khUpgradeSetStage('failed', reason + (att ? '（' + att + '）' : ''), {failKind: kind, attempts: attBrief});
        try { toast('⚠️ 未能启动安装：' + reason + '，已为你打开下载页'); } catch (e) {}
        khOpenUpdate(fallbackUrl);
      }
    })
    .catch(function (e) {
      var reason = e && e.message || String(e);
      var kind = khUpgradeFailKind(reason);
      khUpgradeSetStage('failed', '安装请求失败：' + reason, {failKind: kind});
      try { toast('⚠️ 安装请求失败：' + reason + '，已为你打开下载页'); } catch (e2) {}
      khOpenUpdate(fallbackUrl);
    });
}

function khShowUpdateBanner(lat) {
  try {
    if (window.KH_STORE) return;   /* 商店版更新交给应用市场，不弹私发更新条 */
    /* 1.7.208：开鸿端的更新提示统一由开鸿注入段（khHarmonyUpdateBanner）负责，那条只说明
       「拷到 U 盘，用文件管理装」。这里再弹一条带「下载安装包 / 覆盖安装（免卸载）」的，
       客户一点就撞系统写盘授权（Failed to write … 口令 14 位），所以开鸿端直接退出。 */
    if (window.KH_HARMONY) return;
    /* 1.7.171（维护项 #28）：正在播放时不弹更新条——它固定在顶部中央，会压在画面上，
       既遮挡又容易误触。先记下来，等这段播完/暂停后 1.5 秒再弹。 */
    try {
      var _pv = document.querySelector('video');
      if (_pv && !_pv.paused && !_pv.ended) {
        window.__khUpdPending = lat;
        if (!window.__khUpdPauseBound) {
          window.__khUpdPauseBound = true;
          document.addEventListener('pause', function (ev) {
            var t = ev && ev.target;
            if (!t || t.tagName !== 'VIDEO') return;
            var lat2 = window.__khUpdPending;
            if (!lat2) return;
            window.__khUpdPending = null;
            setTimeout(function () { try { khShowUpdateBanner(lat2); } catch (e) {} }, 1500);
          }, true);
        }
        return;
      }
    } catch (e) {}
    if (document.getElementById('khUpdateBanner')) return;
    try { if (localStorage.getItem('khDismissedVer') === String(lat.versionCode)) return; } catch (e) {}
    var b = document.createElement('div'); b.id = 'khUpdateBanner';
    b.setAttribute('style', 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:9995;background:#1B2233;color:#E7ECF5;border:1px solid #3A4256;border-radius:12px;padding:10px 14px;font:13px/1.4 sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5);max-width:92vw');
    var shaTip = lat.desktopSha256 ? ' <span style="color:#9AA6C4;font-size:11px">SHA256 ' + esc(String(lat.desktopSha256).slice(0, 12)) + '…</span>' : '';
    b.innerHTML = '🆕 发现新版本 v' + esc(lat.versionName) + '（#' + esc(lat.versionCode) + '）' + shaTip +
      ' <span style="color:#9CC5FF;font-size:11px;margin-left:6px">内容已自动更新；本体覆盖安装无需卸载</span>' +
      ' <button id="khUpdBtn" style="border:0;border-radius:8px;padding:4px 10px;background:#2563EB;color:#fff;cursor:pointer;margin-left:6px">⬇️ 下载安装包</button>' +
      ' <button id="khUpdInstall" style="border:0;border-radius:8px;padding:4px 10px;background:#16A34A;color:#fff;cursor:pointer;margin-left:6px">⚡ 覆盖安装（免卸载）</button>' +
      ' <span id="khUpdClose" style="cursor:pointer;margin-left:6px;color:#9AA6C4">✕</span>';
    document.body.appendChild(b);
    document.getElementById('khUpdBtn').onclick = function () {
      var pick = khUpgradePickUrl(lat);
      khUpgradeSetStage('download', pick.kind === 'delta' ? '优先使用增量包下载…' : '正在下载整包安装包…', {channel: pick.kind});
      khOpenUpdate(pick.url || lat.downloadPage || '');
    };
    var ib = document.getElementById('khUpdInstall');
    if (ib) ib.onclick = function () { khInstallUpdate(); };
    document.getElementById('khUpdClose').onclick = function () { try { localStorage.setItem('khDismissedVer', String(lat.versionCode)); } catch (e) {} b.style.display = 'none'; };
  } catch (e) {}
}

/* 功能快照：发版时由 harmony/build_hap.py 注入真实功能清单，
   开发者端 / 深开鸿设备端即使中枢离线也能看到自动添加的新功能；在线清单随后覆盖。 */
var KH_FEATURE_SNAPSHOT = [{"id": "board", "name": "远程问题看板", "desc": "查看所有用户自动上报的脱敏问题摘要与高频类别 Top", "action": "open", "url": "/"}, {"id": "report", "name": "生成诊断报告", "desc": "汇总设备 / 源清单 / 问题明细并复制到剪贴板，便于反馈", "action": "builtin:report"}, {"id": "sourcespeed", "name": "源线路排行", "desc": "按可用线路数对所有直播频道排序，快速定位弱信号频道", "action": "builtin:sourcespeed"}, {"id": "fix", "name": "一键自愈", "desc": "触发源体检重排并刷新线上清单（修复坏源 / 降级失效线路）", "action": "builtin:fix"}, {"id": "updatepublish", "name": "同步更新发布", "desc": "一键同时重排源（更新）+ 升级版本号（发布），所有桌面端实时拉取新版本", "action": "builtin:updatepublish"}, {"id": "automation", "name": "自动化运行", "desc": "查看定时更新+发布状态、运行历史，并立即触发一次自动化（与看板「⚙️ 自动化运行」一致）", "action": "builtin:automation"}, {"id": "updatecheck", "name": "检查新版本", "desc": "立即向服务查询是否有新版本，若有则弹出「下载并安装」横幅（自动更新）", "action": "builtin:updatecheck"}, {"id": "govern", "name": "智能自治", "desc": "一键运行自治循环：提取问题→修复坏源→优化清单→发布新版本→自动补装缺失的预设功能", "action": "builtin:govern"}, {"id": "preset-open-dashboard", "name": "打开在线看板", "desc": "一键打开远程问题看板（收集 / 自愈 / 自动化 / 功能管理），免记地址", "action": "open", "icon": "📊", "enabled": false, "confirm": false, "url": "/"}, {"id": "preset-dingtalk", "name": "钉钉通知", "desc": "向钉钉群机器人推送「自治完成 / 问题告警」消息。点「编辑」把机器人地址里的“在此粘贴”换成你的 Webhook 即可用。", "action": "webhook", "icon": "📨", "enabled": false, "confirm": false, "url": "https://oapi.dingtalk.com/robot/send?access_token=在此粘贴", "payload": {"msgtype": "text", "text": {"content": "HongHub 自治已完成，源清单已刷新"}}}, {"id": "preset-wecom", "name": "企业微信通知", "desc": "向企业微信群机器人推送通知。编辑时把地址里的“在此粘贴”换成你的 key。", "action": "webhook", "icon": "💬", "enabled": false, "confirm": false, "url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=在此粘贴", "payload": {"msgtype": "text", "content": {"content": "HongHub 自治已完成，源清单已刷新"}}}, {"id": "preset-feishu", "name": "飞书通知", "desc": "向飞书群机器人推送通知。编辑时把地址里的“在此粘贴”换成你的 Webhook。", "action": "webhook", "icon": "📲", "enabled": false, "confirm": false, "url": "https://open.feishu.cn/open-apis/bot/v2/hook/在此粘贴", "payload": {"msg_type": "text", "content": {"text": "HongHub 自治已完成，源清单已刷新"}}}, {"id": "preset-backup", "name": "每日自动备份清单", "desc": "运行一条命令把当前 manifest 源清单备份到 server/backup/（建议配合「自动化运行」一起用）。", "action": "script", "icon": "💾", "enabled": false, "confirm": true, "cmd": "node -e \"const fs=require('fs');fs.mkdirSync('server/backup',{recursive:true});fs.copyFileSync('server/manifest.json','server/backup/manifest.'+Date.now()+'.json');console.log('已备份清单到 server/backup')\""}, {"id": "preset-broadcast", "name": "定时播报可看内容", "desc": "运行命令生成本次可播放频道数摘要（可接自动化，或改成推到你自己的通知渠道）。", "action": "script", "icon": "📣", "enabled": false, "confirm": true, "cmd": "node -e \"const m=require('./server/manifest.json');const c=m.sources.channels.length;const s=m.sources.channels.reduce((a,b)=>a+(b.sources?b.sources.length:0),0);console.log('可播放：'+c+' 频道 / '+s+' 条线路')\""}, {"id": "feature-mine", "name": "反馈建议自动提取新功能", "desc": "自动从反馈 / 建议 / 上报里提取新功能诉求，去重后自动加入功能清单并随发版同步", "action": "builtin:mine", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:04:11.574Z"}, {"id": "auto-batch", "name": "自动批量下发", "desc": "自动生成本次发版的批量分发清单（多架构安装包 / 开鸿 HAP / 校验值），两端自动按架构取包", "action": "builtin:batch", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:04:11.576Z"}, {"id": "arch-adaptive", "name": "全架构自适应", "desc": "自动识别 x64 / ia32 / arm64 并选择对应安装包；无原生包时回退通用包，弱机自动降档播放", "action": "builtin:arch", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:04:11.576Z"}, {"id": "play-smooth", "name": "自适应流畅播放", "desc": "按 CPU / 内存 / 架构自动调整缓冲与码率上限，卡顿自动降档与切换备用源", "action": "builtin:playback", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:04:11.576Z"}, {"id": "mem-adaptive", "name": "不限内存大小都能看", "desc": "自动下发按内存档选免安装轻量版或完整安装包；播放缓冲字节数与码率按内存设硬上限，小内存机器也能流畅看", "action": "builtin:memory", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:04:11.576Z"}, {"id": "auto-update", "name": "成品自动更新", "desc": "两端启动自动比对版本，自动拉取最新功能 / 播放档位 / 成品校验值；低内存免安装通道永远最新，不制造假更新", "action": "builtin:update", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:04:11.576Z"}, {"id": "os-follow", "name": "跟随所有操作系统版本", "desc": "自动检测并回传 OS 版本 / API / 架构 / 内存，按系统版本自动优化兼容策略、自动修复漂移后下发同步更新", "action": "builtin:os", "enabled": true, "origin": "feedback-auto", "minedAt": "2026-11-14T12:19:13.749Z"}, {"id": "ops-audit", "name": "开发者端审计日志", "desc": "自愈 / 发布 / 功能增删 / 回滚 / 自动化全部留痕，可按条数与结果查询", "action": "builtin:audit", "enabled": true}, {"id": "ops-trend", "name": "数据趋势报表", "desc": "按天累积源可用率、更新成功率、设备回传与失败 Top，趋势面板直读", "action": "builtin:trend", "enabled": true}, {"id": "ops-rollout", "name": "灰度分批放量", "desc": "按匿名设备 ID 稳定落组（权重切片），失败率超阈值自动暂停，人工确认后恢复", "action": "builtin:rollout", "enabled": true}, {"id": "ops-publish", "name": "发布并校验闭环", "desc": "上传（配置上传命令才真传）→ 回读远端清单核对版本与 SHA256，不一致明确报「仅本地就绪」", "action": "builtin:publish", "enabled": true}, {"id": "ops-smoke", "name": "真机冒烟结果", "desc": "读取真机冒烟与热插拔巡检结果；没跑过就明确报 no-run，绝不假装通过", "action": "builtin:smoke", "enabled": true}, {"id": "ops-alerts", "name": "告警分级", "desc": "critical / warn / info 归并去重，同码同窗口合并计数，不再重复播报", "action": "builtin:alerts", "enabled": true}, {"id": "ops-catalog", "name": "全量资源目录与自动探测", "desc": "频道 + 网络平台统一成带版本号的目录，定时探测可达性；客户端按增量热更新，源修好不用发新版", "action": "builtin:catalog", "enabled": true}, {"id": "ops-play", "name": "播放回传与失败聚合", "desc": "客户端播放失败自动回传（只记资源与结果，不记内容与 IP），按资源聚合失败率与错误码", "action": "builtin:play", "enabled": true}, {"id": "ops-issues", "name": "问题自动建单与自动修复", "desc": "探测失败或失败率超阈值自动建单 → 频道自动换可用源 → 复检通过自动关单，全程无人工", "action": "builtin:issues", "enabled": true}, {"id": "kid-mode", "name": "儿童时段模式", "desc": "按时段屏蔽成人分组，带 4 位解锁码，家长可随时关闭", "action": "builtin:kidmode"}, {"id": "handoff", "name": "双端接力·推送", "desc": "把桌面端收藏打包成 6 位接力码，开鸿设备输码即可取回", "action": "builtin:handoff"}, {"id": "handoff-take", "name": "双端接力·接收", "desc": "输入接力码取回另一台设备推送的收藏，一次性 10 分钟有效", "action": "builtin:handofftake"}, {"id": "search-all", "name": "全网聚合搜索", "desc": "一个框搜遍 300+ 条目与 200+ 平台的远端全目录，可直开线路", "action": "builtin:searchall"}, {"id": "rank-sources", "name": "智能选源", "desc": "按成功率 60% + 时延 40% 给每条线路评分，首选线路自动置顶", "action": "builtin:rank"}, {"id": "upgrade-telemetry", "name": "升级状态上报", "desc": "检查/安装升级的结果自动上报，后台可看谁升成功谁卡住", "action": "builtin:updatecheck"}];
var KH_FEATURE_SNAPSHOT_VERSION = {"versionName": "1.7.210", "versionCode": 1000326, "count": 36, "hash": "78c545d7ffe9ce9c", "inSync": true};

window.__khLoadFeatures = function (list, ver) {
  if (KH_UI_CLEAN) return;   /* 客户纯净版：不建扩展工具入口，功能只随发版静默下发 */
  try {
    /* 1.7.160：清单没变就不重绘。原来每次切窗口回来都重拉一次并 khRenderTools()，
       扩展工具面板开着时客户看到的就是一闪一闪地重新渲染。 */
    var _sig = '';
    try{ _sig = (ver ? String(ver) : '') + '|' + JSON.stringify(list || []); }catch(eS){}
    if(_sig && _sig === window.__khFeatSig) return;
    window.__khFeatSig = _sig;
    window.KH_FEATURES = list || [];
    window.KH_FEATURE_VERSION = ver || null;   // 功能清单随发版同步的版本 / 数量 / 指纹
    var btn = document.getElementById('khToolsBtn');
    if (!btn) {
      btn = document.createElement('button'); btn.id = 'khToolsBtn'; btn.textContent = '🧩 扩展工具';
      btn.setAttribute('style', 'position:fixed;right:14px;bottom:14px;z-index:9990;border:0;border-radius:20px;' +
        'padding:10px 16px;background:#FF4D5E;color:#fff;font:13px/1 sans-serif;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.4)');
      document.body.appendChild(btn);
      btn.onclick = function () {
        var p = document.getElementById('khToolsPanel');
        if (p) { p.style.display = (p.style.display === 'none' ? 'block' : 'none'); return; }
        khRenderTools();
      };
    }
    if (document.getElementById('khToolsPanel')) khRenderTools();
  } catch (e) {}
};



function khRenderTools() {
  if (KH_UI_CLEAN) return;   /* 客户纯净版：不渲染扩展工具面板 */
  /* 1.7.151：播放页右栏有「播放工具」（缓冲 / 字幕偏移 / 片头片尾），
     这个 fixed 浮层正好盖在它上面，按钮点不到。播放期间整体收起，
     退出播放再画回来——这也是为什么检查要放在渲染之前，别被后面的重画顶回来。 */
  try {
    var pl = document.getElementById('playerLayer');
    if (pl && pl.classList.contains('show')) {
      var px = document.getElementById('khToolsPanel');
      if (px) px.style.display = 'none';
      return;
    }
  } catch (e) {}
  try {
    var p = document.getElementById('khToolsPanel');
    if (!p) { p = document.createElement('div'); p.id = 'khToolsPanel'; document.body.appendChild(p); }
    /* 1.7.162 浮层收敛：以前这个面板每次 render 都展开，固定盖住右侧半屏
       （设置页的按钮、播放页右栏都被它压住），窄屏设备上几乎没法操作。
       现在默认只留一个「工具」小胶囊，点开才是完整面板，收起后记住状态。 */
    var open = false;
    try { open = localStorage.getItem('khToolsOpen') === '1'; } catch (e) { }
    if (!open) {
      p.setAttribute('style', 'position:fixed;right:14px;bottom:64px;z-index:9991');
      p.innerHTML = '<button id="khToolsExpand" style="border:1px solid #2A2F40;border-radius:16px;' +
        'padding:7px 14px;background:#12151F;color:#C9D4E8;font:13px/1.2 sans-serif;cursor:pointer;' +
        'box-shadow:0 6px 18px rgba(0,0,0,.45)">🧩 工具</button>';
      var ex = document.getElementById('khToolsExpand');
      if (ex) ex.onclick = function () {
        try { localStorage.setItem('khToolsOpen', '1'); } catch (e) { }
        khRenderTools();
      };
      return;
    }
    p.setAttribute('style', 'position:fixed;right:14px;bottom:64px;z-index:9991;width:330px;max-height:72vh;overflow:auto;' +
      'background:#12151F;color:#E7ECF5;border:1px solid #2A2F40;border-radius:14px;padding:14px;' +
      'font:13px/1.5 sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5)');
    var items = khClientFeatures(window.KH_FEATURES).map(function (f) {
      return '<div style="padding:10px 0;border-bottom:1px solid rgba(255,255,255,.08)">' +
        '<div style="font-weight:700">' + esc(f.name || f.id || '工具') + '</div>' +
        '<div style="color:#9AA6C4;font-size:12px;margin:4px 0 8px">' + esc(f.desc || '') + '</div>' +
        '<button data-fid="' + esc(f.id || '') + '" style="border:0;border-radius:10px;padding:6px 12px;' +
        'background:#262B3B;color:#E7ECF5;cursor:pointer">打开</button></div>';
    }).join('') || '<div style="color:#9AA6C4">暂无扩展功能（在 server/features 增加即可在线生效）</div>';
    var fv = window.KH_FEATURE_VERSION;
    /* 版本号一律跟本机包走；中枢下发的是功能清单版本，可能比包旧，不能拿来当包版本显示 */
    var pkgv = (typeof khLocalVer === 'function' ? khLocalVer() : '') || (fv && fv.versionName) || '';
    var fcount = fv ? fv.count : ((window.KH_FEATURES || []).length);
    var vTip = '<div style="color:#8A8FA3;font-size:11px;margin:-4px 0 8px">包 v' + esc(pkgv || '-') +
      ' · 功能 ' + esc(fcount) + ' 项' + (fv && fv.inSync ? ' · 已随发版同步' : (fv ? ' · 清单有改动，待发版' : '')) + '</div>';
    var dp = window.KH_DELIVERY_PLAN;
    var dTip = dp ? '<div style="color:#7FD1A6;font-size:11px;margin:-2px 0 8px">🌐 所有包不限设备 · ' +
      esc(dp.memoryTier) + ' 内存档 · ' + esc(dp.channel) + ' 通道 · 内容自动最新 v' +
      esc((dp.update && dp.update.latest && dp.update.latest.versionName) || '-') + '</div>'
      : '<div style="color:#7FD1A6;font-size:11px;margin:-2px 0 8px">🌐 免安装在线版：任意设备 / 任意内存即开即看</div>';
    var os = window.KH_OS_OPTIMIZATION || {}, osS = window.KH_OS_SUMMARY || {};
    var osTip = '<div style="color:#9AC1FF;font-size:11px;margin:-2px 0 8px">🖥️ ' +
      esc(os.familyLabel || 'OS 版本检测中') + ' ' + esc(os.osVersion || '') +
      (osS.families ? ' · 跟随 ' + esc(osS.families) + ' 个系统家族 / ' + esc(osS.osVersions) + ' 个版本' : '') +
      ' · 自动优化修复后同步更新</div>';
    var adminRow = '';
    
    var extraRow = '<div style="display:flex;gap:6px;margin:0 0 8px">' +
      '<button data-act="changelog-show" style="flex:1;border:0;border-radius:10px;padding:8px 6px;background:#2A3147;color:#E7ECF5;cursor:pointer">📋 更新日志</button>' +
      '<button data-act="cache-clear" style="flex:1;border:0;border-radius:10px;padding:8px 6px;background:#2A3147;color:#E7ECF5;cursor:pointer">🧽 清空缓存</button>' +
      '<button data-act="issue-export" style="flex:1;border:0;border-radius:10px;padding:8px 6px;background:#2A3147;color:#E7ECF5;cursor:pointer">🩺 导出诊断</button>' +
      '</div>';
    p.innerHTML = '<div style="font-weight:700;margin-bottom:6px">🧩 扩展工具（免重装在线新增）</div>' + vTip + dTip + osTip + adminRow + extraRow + items +
      '<div style="text-align:right;margin-top:6px"><span id="khToolsManage" style="color:#7FA8FF;cursor:pointer;margin-right:10px">功能管理</span><span id="khToolsClose" style="color:#9AA6C4;cursor:pointer">收起</span></div>';
    var mgr = document.getElementById('khToolsManage');
    if (mgr) {
      if (KH_CLIENT_ONLY) mgr.style.display = 'none';   // 客户成品不提供开发端功能管理入口
      
    }
    var ab = document.getElementById('khOpenAdminBtn');
    if (ab && typeof khOpenAdmin === 'function') ab.onclick = function () { khOpenAdmin(); };
    
    var close = document.getElementById('khToolsClose');
    if (close) close.onclick = function () {
      p.style.display = 'none';
      try { localStorage.setItem('khToolsOpen', '0'); } catch (e) { }
      khRenderTools();
    };
    Array.prototype.forEach.call(p.querySelectorAll('button[data-fid]'), function (b) {
      b.onclick = function () {
        var f = (window.KH_FEATURES || []).filter(function (x) { return x.id === b.getAttribute('data-fid'); })[0];
        if (f) khRunFeature(f);
      };
    });
  } catch (e) {}
}

function khRunFeature(f) {
  try {
    if (KH_CLIENT_ONLY && KH_DEV_ACTION.test(String((f && f.action) || ''))) {
      toast('「' + ((f && (f.name || f.id)) || '该功能') + '」仅在开发者端可用');
      return;
    }
    var a = f.action || '';
    if (a === 'open' && f.url) {
      if (f.url.indexOf('http') === 0) window.open(f.url, '_blank'); else location.href = f.url;
      return;
    }
    if (a.indexOf('builtin:') === 0) {
      if (a === 'builtin:report') { copyIssueText(issueReport(), '诊断报告'); return; }
      if (a === 'builtin:sourcespeed') { khFeatureSourceSpeed(); return; }
      if (a === 'builtin:fix') { khFeatureFix(); return; }
      if (a === 'builtin:updatepublish') { khFeatureUpdatePublish(); return; }
      if (a === 'builtin:mine') { khFeatureMine(); return; }
      if (a === 'builtin:batch' || a === 'builtin:arch') { khFeatureBatch(a); return; }
      if (a === 'builtin:playback') { khFeaturePlayback(); return; }
      if (a === 'builtin:memory') { khFeatureMemory(); return; }
      if (a === 'builtin:update') { khFeatureAutoUpdate(); return; }
      if (a === 'builtin:os') { khFeatureOS(); return; }
    if (a === 'builtin:automation') { khFeatureAutomation(); return; }
    if (a === 'builtin:govern') { khFeatureGovern(); return; }
    if (a === 'builtin:updatecheck') { khFeatureUpdateCheck(); return; }
    
    toast('未识别的内置功能：' + a); return;
    }
    if (a === 'script' || a === 'webhook') {
      if (f.confirm) { try { if (!confirm('确认运行功能「' + (f.name || f.id) + '」？')) return; } catch (e) {} }
      toast('正在运行：' + (f.name || f.id) + ' …');
      khFetch('/api/feature/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: f.id }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d || !d.ok) { toast('运行失败：' + String(d && d.error || '').slice(0, 120)); return; }
          if (d.action === 'open') { window.open(d.url, '_blank'); return; }
          if (d.stdout !== undefined) toast('✅ 完成（退出码 ' + (d.code || 0) + '）：\n' + String(d.stdout || '').slice(0, 300));
          else if (d.status !== undefined) toast('✅ 接口返回 ' + d.status + (d.body ? ('：' + String(d.body).slice(0, 200)) : ''));
          else toast('✅ 已运行');
        }).catch(function (e) { toast('请求失败：' + khErrText(e)); });
      return;
    }
    toast('未识别的功能动作：' + a);
  } catch (e) { toast('功能执行失败：' + khErrText(e)); }
}

function khFeatureSourceSpeed() {
  try {
    var chs = window.LIVE_CHANNELS || [], rows = [];
    for (var i = 0; i < chs.length; i++) {
      rows.push({ n: chs[i].name, n_src: (chs[i].sources || []).length, group: chs[i].group || '' });
    }
    rows.sort(function (a, b) { return b.n_src - a.n_src; });
    var txt = '源线路排行（按可用线路数，共 ' + chs.length + ' 频道）：\n' +
      rows.slice(0, 30).map(function (r, i) {
        return (i + 1) + '. [' + r.group + '] ' + r.n + '：' + r.n_src + ' 条线路';
      }).join('\n');
    alert(txt);
  } catch (e) { toast('排行失败：' + khErrText(e)); }
}

function khFeatureFix() {
  toast('正在向收集服务请求一键自愈（重排源 / 刷新清单）…');
  khFetch('/api/fix', { method: 'POST', cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (d) {
      toast(d.ok ? ('自愈完成：' + String(d.msg || '').slice(0, 80)) : ('自愈失败：' + String(d.error || '').slice(0, 80)));
      setTimeout(function () {
        khFetch('/api/manifest', { cache: 'no-store' }).then(function (r) { return r.json(); })
          .then(function (m) { if (m && m.sources) window.__khApplySources(JSON.stringify(m.sources)); });
      }, 1500);
    }).catch(function (e) { toast('自愈请求失败：' + khErrText(e)); });
}

function khFeatureUpdatePublish() {
  try { if (!confirm('确认同时执行「更新（重排源 / 刷新清单）+ 发布（升级版本号）」？\n所有桌面端将实时拉取新版本。')) return; } catch (e) {}
  toast('正在向收集服务请求：更新 + 发布…');
  khFetch('/api/update-publish', { method: 'POST', cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.ok) {
        toast('已更新并发布 v' + d.publish.versionName + ' (#' + d.publish.versionCode + ') · 源清单 v' + d.update.v);
        setTimeout(function () {
          khFetch('/api/manifest', { cache: 'no-store' }).then(function (r) { return r.json(); })
            .then(function (m) {
              if (m && m.sources) window.__khApplySources(JSON.stringify(m.sources));
              if (m && m.release) window.__khSetRelease(JSON.stringify(m.release));
            });
        }, 1500);
      } else {
        toast('更新发布失败：' + String(d && d.error || '').slice(0, 100));
      }
    }).catch(function (e) { toast('请求失败：' + khErrText(e)); });
}

function khFeatureAutomation() {
  khFetch('/api/automation', { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (d) {
      var s = (d.enabled ? '✅ 自动化已开启' : '⛔ 自动化已关闭') + '\n';
      s += '下次运行：' + new Date(d.nextRunAt || 0).toLocaleString('zh-CN', { hour12: false }) + '\n';
      var lr = d.lastRun;
      s += '上次运行：' + (lr ? (new Date(lr.startedAt).toLocaleString('zh-CN', { hour12: false }) + ' ' + (lr.ok ? '成功' : '失败')) : '无') + '\n';
      s += '运行次数：' + (d.recent ? d.recent.length : 0);
      if (!confirm(s + '\n\n是否立即触发一次自动化（更新+发布）？')) return;
      toast('正在触发自动化运行…');
      khFetch('/api/automation/run', { method: 'POST', cache: 'no-store' }).then(function (r) { return r.json(); })
        .then(function (o) { toast(o.ok ? '自动化运行完成（更新 v' + (o.result && o.result.update && o.result.update.v) + ' / 发布 ' + (o.result && o.result.publish && o.result.publish.versionName) + '）' : ('自动化失败：' + String(o.error || '').slice(0, 100))); })
        .catch(function (e) { toast('触发失败：' + khErrText(e)); });
    }).catch(function (e) { toast('读取自动化状态失败：' + khErrText(e)); });
}

function khFeatureGovern() {
  try { if (!confirm('确认运行「智能自治循环」（自动提取问题→修复→优化→发布→新增功能）？')) return; } catch (e) {}
  toast('正在运行智能自治循环…');
  khFetch('/api/govern/run', { method: 'POST', cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (d) {
      var res = d.result || {};
      toast(d.ok ? ('自治完成：修复 ' + (res.fixed && res.fixed.ok ? '✅' : '❌') + ' / 优化剔除 ' + (res.optimized ? res.optimized.removed : 0) + ' / 新增功能 ' + (res.featuresAdded || []).length + ' / 发布 ' + (res.published && res.published.versionName || '-')) : ('自治失败：' + String(d.error || '').slice(0, 100)));
    }).catch(function (e) { toast('请求失败：' + khErrText(e)); });
}

function khFeatureUpdateCheck() {
  khFetch('/api/manifest', { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (d) {
      var rel = (d && d.release) || null;
      var ch = effectiveChannel();
      var tgt = khReleaseTarget(rel, ch);
      var lat = tgt.rel;
      if (!lat) { toast('未获取到版本信息'); return; }
      if (ch.betaFallback || (ch.active === 'beta' && tgt.channel === 'stable')) {
        toast(ch.note || (rel && rel.channels && !rel.channels.beta ? '内测通道尚未配置内测包，本次按稳定清单比对' : '内测版本未配置，本次按稳定清单比对'));
      }
      /* 固定版本（开发端回滚下发）：不再提示升最新，如实说明当前固定目标 */
      var pin = '';
      try { pin = String(localStorage.getItem('kh_pinned_version') || ''); } catch (e) {}
      if (pin && pin !== String(lat.versionName)) {
        toast('已固定目标 v' + pin + '（' + (typeof KH_CLIENT_ONLY !== 'undefined' && KH_CLIENT_ONLY ? '远程固定' : '开发端下发') + '），不提示升级最新 v' + lat.versionName + '；可在设置页「版本与升级」解除');
        return;
      }
      if (pin && pin === String(lat.versionName)) { try { localStorage.removeItem('kh_pinned_version'); } catch (e) {} }
      if (Number(lat.versionCode) > Number(KH_APP_CODE)) {
        khShowUpdateBanner(lat);
        /* 自动升级（设置页开启后）：静默下载 + SHA256 校验 + 启动安装向导；
           同一版本只试一次，失败不重试（kh_update_tried 记录），安装本身仍需在向导里确认 */
        var auto = false, tried = '';
        try { auto = getStore('kh_auto_update', 1) === 1; tried = String(localStorage.getItem('kh_update_tried') || ''); } catch (e) {}
        /* 1.7.208：开鸿端不做自动下载安装。HAP 沙箱没有写盘权限，设备端安装器会回
           "Failed to write the received data to the disk or application（口令 14 位）"，
           每次启动弹一条失败横幅，客户看着像包坏了。开鸿只提示有新版本，
           安装由客户用 U 盘 / 文件管理器完成（落地页与客户说明里都写了路径）。 */
        if (window.KH_HARMONY) auto = false;
        if (auto && tried !== String(lat.versionCode)) {
          try { localStorage.setItem('kh_update_tried', String(lat.versionCode)); } catch (e) {}
          try { khMarkUpgradeAttempt('auto'); } catch (e) {}
          var autoPre;
          try { autoPre = khUpgradePrecheck(lat, {}); } catch (e) { autoPre = {ok:true}; }
          if (!autoPre.ok) {
            khUpgradeSetStage('failed', autoPre.reason, {failKind: autoPre.kind, channel:'auto'});
            toast('⚠️ 自动升级跳过：' + autoPre.reason + '（本版本不再自动重试，可手动点更新横幅）');
          } else {
            toast('自动升级：正在下载 v' + lat.versionName + ' 并校验（失败不重试）…');
            khUpgradeSetStage('verify', '自动升级：正在下载并校验 v' + lat.versionName + '…', {channel:'auto'});
            var autoFallback = lat && (lat.downloadPage || lat.downloadUrl || lat.hapUrl);
            var autoSilent = (Number(getStore('kh_silent_install', 1)) === 1) && !!window.khUpdater;
            khFetch('/api/update/install', {
              method: 'POST', cache: 'no-store',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ silent: autoSilent })
            })
              .then(function (r) { return r.json(); })
              .then(function (x) {
                /* 静默通道：服务端下包 + SHA256 校验 → 主进程退出自身、/S 覆盖、自动重开。
                   免安装目录会被拒绝，此时自动落回安装向导分支。 */
                if (x && x.ok && x.silent && x.absPath && window.khUpdater) {
                  khUpgradeSetStage('done', '自动升级：校验通过，正在静默安装 v' + (x.version || '') + '，应用会自动重开', {channel:'auto'});
                  try { toast('✅ 校验通过，正在静默安装 v' + (x.version || '') + '，应用会自动重开'); } catch (e6) {}
                  window.khUpdater.installSilent({ file: x.absPath }).then(function (r2) {
                    if (r2 && r2.ok) return;
                    setStore('kh_silent_install', 0);
                    var why2 = (r2 && r2.reason) || '静默安装未执行';
                    khUpgradeSetStage('failed', why2, {channel:'auto', failKind:'silent'});
                    try { toast('⚠️ ' + why2 + '，已改回弹向导，请再点一次更新横幅'); } catch (e7) {}
                  }).catch(function (e8) {
                    setStore('kh_silent_install', 0);
                    khUpgradeSetStage('failed', '静默安装调用失败：' + ((e8 && e8.message) || e8), {channel:'auto', failKind:'silent'});
                  });
                  return;
                }
                if (x && x.ok) {
                  khUpgradeSetStage('done', '安装向导已启动（v' + (x.version || '') + ' · ' + (x.verified === 'sha256' ? 'SHA256 校验通过' : '体积校验通过') + '）', {channel:'auto'});
                  toast('✅ 安装向导已启动（v' + (x.version || '') + ' · ' + (x.verified === 'sha256' ? 'SHA256 校验通过' : '体积校验通过') + '），请在向导里确认');
                } else {
                  var areason = (x && x.error) || '未知错误';
                  var akind = khUpgradeFailKind(areason);
                  khUpgradeSetStage('failed', areason, {failKind: akind, channel:'auto'});
                  toast('⚠️ 自动升级未启动：' + areason + '（本版本不再自动重试，可手动点更新横幅）');
                  khOpenUpdate(autoFallback);
                }
              })
              .catch(function (e) {
                var areason = e && e.message || String(e);
                var akind = khUpgradeFailKind(areason);
                khUpgradeSetStage('failed', '自动升级请求失败：' + areason, {failKind: akind, channel:'auto'});
                toast('⚠️ 自动升级请求失败：' + areason + '（本版本不再自动重试）');
                khOpenUpdate(autoFallback);
              });
          }
        } else {
          toast('发现新版本 v' + lat.versionName + '，可点击顶部横幅下载');
        }
      }
      else toast('已是最新 v' + lat.versionName + '（#' + lat.versionCode + '）');
    }).catch(function (e) {
      var reason = e && e.message || String(e);
      khUpgradeSetStage('failed', '检查更新失败：' + reason, {failKind: khUpgradeFailKind(reason), channel:'check'});
      toast('检查失败：' + reason);
    });
}
/* 回滚真执行：查归档 → 覆盖安装（服务端 SHA256 校验）；每一步失败都如实回报 */
function khDoRollback(v, cb){
  cb = cb || function(){};
  if(!v){ toast('未指定回滚版本'); cb(false, '未指定版本'); return; }
  khFetch('/api/update/rollback?version=' + encodeURIComponent(v), { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok){
        var av = (d && d.available && d.available.length) ? '（可用归档：' + d.available.join('、') + '）' : '';
        var rerr = ((d && d.error) || '归档缺失') + av;
        khUpgradeSetStage('failed', '回滚：' + rerr, {failKind:'version', channel:'rollback'});
        toast('回滚失败：' + rerr);
        cb(false, rerr);
        return;
      }
      if(!confirm('将覆盖安装历史版本 v' + v + '：\n· SHA256 校验通过才会启动安装向导；\n· 同目录覆盖，数据与设置保留；\n· 若提示程序被占用，请先退出本应用。\n继续？')){
        khUpgradeSetStage('failed', '用户在回滚确认框取消', {failKind:'cancel', channel:'rollback'});
        cb(false, '用户在确认框取消');
        return;
      }
      try { khMarkUpgradeAttempt('rollback'); } catch (e) {}
      khUpgradeSetStage('verify', '回滚：正在校验 v' + v + ' 归档安装包…', {channel:'rollback'});
      return khFetch('/api/update/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: v }), cache: 'no-store' })
        .then(function(r){ return r.json(); })
        .then(function(x){
          if(x && x.ok){
            khUpgradeSetStage('done', '已启动 v' + v + ' 安装向导（' + (x.verified === 'sha256' ? 'SHA256 校验通过' : '体积校验通过') + '）', {channel:'rollback'});
            toast('✅ 已启动 v' + v + ' 安装向导（' + (x.verified === 'sha256' ? 'SHA256 校验通过' : '体积校验通过') + '）'); cb(true, '安装向导已启动（' + (x.verified || '') + '）');
          }
          else {
            var rerr2 = (x && x.error) || '未知错误';
            khUpgradeSetStage('failed', '回滚安装未启动：' + rerr2, {failKind:khUpgradeFailKind(rerr2), channel:'rollback'});
            toast('⚠️ 回滚安装未启动：' + rerr2); cb(false, rerr2);
          }
        });
    })
    .catch(function(e){
      var rerr3 = e && e.message || String(e);
      khUpgradeSetStage('failed', '回滚请求失败：' + rerr3, {failKind:khUpgradeFailKind(rerr3), channel:'rollback'});
      toast('回滚请求失败：' + rerr3); cb(false, rerr3);
    });
}
/* 显示与辅助：主题（深色 / 浅色 / 夜间暖色遮罩）+ 长辈模式（大字大按钮） */
function khApplyDisplay(){
  try{
    var theme = String(getStore('kh_theme', '') || '');
    if(!theme){ theme = getStore('kh_night', 0) === 1 ? 'night' : 'dark'; }   /* 兼容旧开关 */
    var senior = getStore('kh_senior', 0) === 1;
    var veil = document.getElementById('khNightVeil');
    ['kh-light','kh-ocean','kh-forest','kh-violet','kh-mono','kh-sand','kh-rose','kh-slate'].forEach(function(c){ document.body.classList.remove(c); });
    if(theme === 'light'){ document.body.classList.add('kh-light'); }
    else if(['ocean','forest','violet','mono','sand','rose','slate'].indexOf(theme) >= 0){ document.body.classList.add('kh-' + theme); }
    if(theme === 'night' && !veil){
      veil = document.createElement('div'); veil.id = 'khNightVeil';
      veil.setAttribute('style', 'position:fixed;inset:0;z-index:2147483000;pointer-events:none;background:#FFB870;mix-blend-mode:multiply;opacity:.3;');
      document.body.appendChild(veil);
    } else if(theme !== 'night' && veil){ veil.parentNode.removeChild(veil); }
    document.body.classList.toggle('kh-senior', senior);
    if(senior && (Number(getStore('kh_font_scale', 100)) || 100) < 130){
      setStore('kh_font_scale', 130);
      document.body.style.zoom = '1.3';
    }
  }catch(e){}
}
/* 恢复默认设置：只还原设置项；收藏/历史/稍后再看/自添加片源/口令/自建直播不动
   1.7.83：补上代理（此前「恢复默认」不会清掉手动代理，表现为重置了却还是走代理） */
function khResetSettings(){
  ['kh_hub_url','khHub','kh_sleep_min','kh_font_scale','kh_rate','kh_vol','kh_mute','kh_quality','kh_auto_update','kh_theme','kh_night','kh_senior','kh_update_tried','khDismissedVer','kh_pinned_version','kh_sub_style','kh_upgrade_attempt','kh_channel','kh_channel_pick','kh_promo','kh_autostart','kh_compat_mode','kh_loudness_eq','kh_fit','kh_proxy','kh_buf_sec','kh_sub_offset'].forEach(function(k){
    try{ localStorage.removeItem(k); }catch(e){}
  });
  /* 代理回「跟随系统」：只删偏好不够，主进程里的会话代理还在，必须重新下发 */
  try{ if(window.khProxy) window.khProxy.set({ mode: 'system', server: '' }).catch(function(){}); }catch(e){}
  /* 重置默认关自启：Electron 环境同步写回系统登录项；非 Electron 无此接口，仅清本机偏好 */
  try{ if(window.khAutostart) window.khAutostart.set(false).catch(function(){}); }catch(e){}
  try{ document.body.style.zoom = ''; }catch(e){}
  khApplyDisplay();
  try{ khApplySubStyle(); }catch(e){}
  try{ armSleepTimer(); }catch(e){}
}
/* 升级尝试跟踪：记下发起升级时的版本；下次启动若版本没变（安装没生效/失败），
   如实提示并提供「回滚到上一归档版」——不静默重装，也不假装成功 */
function khMarkUpgradeAttempt(kind){
  try{ setStore('kh_upgrade_attempt', { from: Number(KH_APP_CODE) || 0, at: Date.now(), kind: kind || 'install' }); }catch(e){}
}
function khCheckUpgradePending(){
  try{
    /* 1.7.208：开鸿端本来就不走应用内安装，这条「上次升级未生效」在开鸿上永远成立，
       对客户只是惊吓。清掉旧记录，不再弹。 */
    if(window.KH_HARMONY){ localStorage.removeItem('kh_upgrade_attempt'); return; }
    var a = getStore('kh_upgrade_attempt', null);
    if(!a || !a.at) return;
    if(Date.now() - Number(a.at) > 7 * 24 * 3600 * 1000){ localStorage.removeItem('kh_upgrade_attempt'); return; }
    if(Number(a.from) !== Number(KH_APP_CODE)){ localStorage.removeItem('kh_upgrade_attempt'); return; }  /* 版本变了 = 装成功 */
    if(Date.now() - Number(a.at) < 5 * 60 * 1000) return;   /* 刚发起，向导可能还在跑 */
    if(document.getElementById('khUpdFailBanner')) return;
    /* 启动后判定上次升级未生效：写入状态机供诊断报告读取（不重复推问题队列，横幅本身已是提示） */
    try{ window.KH_UPGRADE = {stage:'failed', message:'上次升级未生效（版本仍是 #' + a.from + '），可能被取消或失败', at:Date.now(), failKind:'unknown', channel:a.kind || 'install'}; khUpgradePaint(); }catch(e){}
    var b = document.createElement('div'); b.id = 'khUpdFailBanner';
    b.setAttribute('style', 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:9996;background:#5B2323;' +
      'border:1px solid #8E3A3A;color:#FFE8E8;padding:10px 14px;border-radius:10px;font-size:13px;display:flex;align-items:center;gap:10px;max-width:88vw');
    b.innerHTML = '<span>⚠ 上次升级未生效（版本仍是 v' + esc(String(a.from)).slice(0, 12) + '），安装可能被取消或失败。</span>' +
      '<button id="khUpdFailRollback" style="border:0;border-radius:8px;padding:5px 10px;background:#C2410C;color:#fff;cursor:pointer">回滚到上一归档版</button>' +
      '<button id="khUpdFailClose" style="border:0;background:transparent;color:#FFB4B4;cursor:pointer">稍后</button>';
    document.body.appendChild(b);
    document.getElementById('khUpdFailClose').onclick = function(){ b.style.display = 'none'; };
    document.getElementById('khUpdFailRollback').onclick = function(){
      b.style.display = 'none';
      khFetch('/api/releases', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
        var vs = (d && d.versions) || [];
        /* 找比当前版本小、且归档可用的最近一版。老归档条目没有 versionCode，
           这里统一按 versionName 解析成可比较的整数组，两种都能排。 */
        function vkey(x){
          var m = /(\d+)\.(\d+)\.(\d+)/.exec(String((x && x.versionName) || ''));
          return m ? (Number(m[1]) * 1000000 + Number(m[2]) * 1000 + Number(m[3])) : 0;
        }
        var curName = String(window.KH_APP_VERSION || '');
        var curKey = vkey({ versionName: curName });
        var cand = null;
        for(var i = 0; i < vs.length; i++){
          var k = vkey(vs[i]);
          if(k && curKey && k < curKey){ cand = vs[i]; break; }
        }
        if(!cand){ toast('归档里没有比当前更早的版本可回滚'); return; }
        khDoRollback(cand.versionName, function(ok2, msg2){
          try{
            var ql = getStore('khQueueLog', []) || [];
            ql.unshift({ ts:new Date().toISOString(), action:'rollback', label:'升级失败后人工回滚 v' + cand.versionName,
              version: cand.versionName, result: ok2 ? 'done' : 'failed', note: String(msg2 || '').slice(0,140) });
            setStore('khQueueLog', ql.slice(0,20));
          }catch(e){}
        });
      }).catch(function(e){ toast('读取归档列表失败：' + khErrText(e)); });
    };
  }catch(e){}
}
function khLoadRollbackOptions(){
  var pinEl = document.getElementById('khPinState');
  var bootEl = document.getElementById('khBootMs');
  if(pinEl){
    var pv = ''; try{ pv = String(localStorage.getItem('kh_pinned_version') || ''); }catch(e){}
    pinEl.textContent = pv ? ('已固定 v' + pv + '（' + (typeof KH_CLIENT_ONLY !== 'undefined' && KH_CLIENT_ONLY ? '远程固定' : '开发端下发') + '）') : '未固定（跟随最新）';
  }
  if(bootEl){
    var bm = Number(getStore('kh_boot_ms', 0)) || 0;
    bootEl.textContent = bm ? (bm + ' ms（脚本就绪到首屏渲染完成）') : '暂无记录';
  }
  var sel = document.getElementById('khRollbackSel');
  if(!sel) return;
  khFetch('/api/releases', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    /* 1.7.176：回滚列表只列比当前版本低、且确带桌面客户产物的历史版本，
       避免把「当前版自己」或没有安装包的条目列进回滚下拉。 */
    var verNum = function(v){
      var a = String(v || '').split('.');
      return (parseInt(a[0], 10) || 0) * 1000000 + (parseInt(a[1], 10) || 0) * 1000 + (parseInt(a[2], 10) || 0);
    };
    var curVer = String(window.KH_APP_VERSION || '');
    var vs = ((d && d.versions) || []).filter(function(v){
      if(!v || !v.versionName || !v.artifacts || !v.artifacts.desktop) return false;
      if(curVer && verNum(v.versionName) >= verNum(curVer)) return false;
      return true;
    });
    if(!vs.length){ sel.innerHTML = '<option value="">暂无可用历史版本</option>'; return; }
    sel.innerHTML = '<option value="">选择历史版本…</option>' + vs.map(function(v){
      return '<option value="' + esc(v.versionName) + '">v' + esc(v.versionName) + '（#' + esc(v.versionCode || '?') + '）</option>';
    }).join('');
  }).catch(function(){ sel.innerHTML = '<option value="">归档列表读取失败（中枢离线？）</option>'; });
}
/* TV / 键盘方向键导航：播放器关闭且不在输入框时，方向键在可聚焦元素间按几何最近移动；
   Enter/空格打开卡片由既有键盘处理负责，这里只管焦点移动 */
function khTvNavInstall(){
  /* 2026-12-02：这个函数 1.7.95 就写好了，但从来没被调用过——真机上方向键不走焦点，
     根源就在这里。现在装上，并加两处约束：
       · 只装一次，避免重复绑定；
       · 桌面形态且当前没有任何焦点元素时，方向键还给浏览器滚动（不然按 ↓ 会跳焦点），
         电视形态（body.kh-tv）或已有焦点时才接管。 */
  if(window.__khTvNavBound) return;
  window.__khTvNavBound = 1;
  document.addEventListener('keydown', function(e){
    try{
      var k = e.key;
      if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].indexOf(k) < 0) return;
      var pl = document.getElementById('playerLayer');
      if(pl && pl.classList.contains('show')) return;               /* 播放器有自己的按键逻辑 */
      var t = e.target, tag = (t && t.tagName || '').toLowerCase();
      if(tag === 'input' || tag === 'textarea' || tag === 'select') return;
      var tv = document.body.classList.contains('kh-tv');
      var ae = document.activeElement;
      if(!tv && (!ae || ae === document.body)) return;              /* 桌面无焦点：保留原生滚动 */
      var main = document.getElementById('main') || document.body;
      var items = [].slice.call(main.querySelectorAll('button, [tabindex="0"], a[href], select')).filter(function(el){
        var r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < (window.innerHeight || 800);
      });
      if(!items.length) return;
      var cur = (items.indexOf(t) >= 0) ? t : null;
      e.preventDefault();
      if(!cur){ items[0].focus(); try{ items[0].scrollIntoView({block:'nearest'}); }catch(e2){} return; }
      var cr = cur.getBoundingClientRect(), cx = cr.left + cr.width/2, cy = cr.top + cr.height/2;
      var best = null, bestScore = Infinity;
      items.forEach(function(el){
        if(el === cur) return;
        var r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2;
        var dx = x - cx, dy = y - cy, ok = false, primary = 0, secondary = 0;
        if(k === 'ArrowRight'){ ok = dx > 8; primary = dx; secondary = Math.abs(dy); }
        else if(k === 'ArrowLeft'){ ok = dx < -8; primary = -dx; secondary = Math.abs(dy); }
        else if(k === 'ArrowDown'){ ok = dy > 8; primary = dy; secondary = Math.abs(dx); }
        else { ok = dy < -8; primary = -dy; secondary = Math.abs(dx); }
        if(!ok) return;
        var score = primary + secondary * 2.2;   /* 优先同排/同列，斜向惩罚 */
        if(score < bestScore){ bestScore = score; best = el; }
      });
      if(best){ best.focus(); try{ best.scrollIntoView({block:'nearest'}); }catch(e3){} }
    }catch(err){}
  });
}
/* ---------------- 字幕：本机解析 srt / vtt / ass 并渲染，不依赖片源 CORS ---------------- */
var KH_SUB = { cues: [], name: '', timer: null, translation: null, translating: false,
  trMap: {}, trMapReady: false, trBusy: false, trAbort: false, trArmed: false, trArmedAt: 0 };
function khParseSub(text){
  var raw = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '\n');
  var cues = [];
  /* ASS / SSA：取 Dialogue 行里的 Start/End/Text，清理 {\...} 样式标签 */
  if(/\[Script Info\]|\[V4\+? Styles\]|^Dialogue:/m.test(raw)){
    raw.split('\n').forEach(function(line){
      var m = /^Dialogue:[^,]*,([\d:.]+),([\d:.]+),(?:[^,]*,){7,}(.*)$/.exec(line);
      if(!m) return;
      var toSec = function(t){
        var p = String(t).split(':').map(Number);
        return (p[0] || 0) * 3600 + (p[1] || 0) * 60 + (p[2] || 0);
      };
      var txt = String(m[3] || '').replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').trim();
      if(txt) cues.push({ s: toSec(m[1]), e: toSec(m[2]), t: txt });
    });
  } else {
    raw.split(/\n{2,}/).forEach(function(block){
      var lines = block.split('\n').filter(function(x){ return x.trim(); });
      var ti = -1;
      for(var i = 0; i < lines.length; i++){ if(lines[i].indexOf('-->') >= 0){ ti = i; break; } }
      if(ti < 0) return;
      var m = lines[ti].match(/(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/);
      if(!m) return;
      var s = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
      var e = (+m[5]) * 3600 + (+m[6]) * 60 + (+m[7]) + (+m[8]) / 1000;
      var txt2 = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '').trim();
      if(txt2) cues.push({ s: s, e: e, t: txt2 });
    });
  }
  cues.sort(function(a, b){ return a.s - b.s; });
  return cues;
}
/* 字幕样式：字号三档 + 上下位置（1.7.93 #32 起扩到 5 档，按画面高度百分比）+ 字体 / 描边由 P2 面板接管。
   位置与字体一样统一存 kh_p2.subPos，kh_sub_style.pos 保留旧值兼容（low/mid/high 自动折算）。 */
var KH_SUB_SIZES = { s: 16, m: 20, l: 26 };
var KH_SUB_POS = [4, 8, 12, 18, 26];
var KH_SUB_POS_OLD = { low: 4, mid: 8, high: 18 };
function khSubStyle(){
  var d = { size: 'm', pos: 8, font: 'system', stroke: 'thin' };
  /* 兜底：极少数运行环境里 KH_SUB_POS 尚未就绪（脚本注入顺序差异），不能让它把整页初始化打断 */
  var KH_POS = (typeof KH_SUB_POS !== 'undefined' && KH_SUB_POS && KH_SUB_POS.length) ? KH_SUB_POS : [4, 8, 12, 18, 26];
  try{
    var v = getStore('kh_sub_style', null);
    if(v && typeof v === 'object'){
      d.size = KH_SUB_SIZES[v.size] ? v.size : 'm';
      var pv = v.pos;
      if (typeof pv === 'number' && KH_POS.indexOf(pv) >= 0) d.pos = pv;
      else if (KH_SUB_POS_OLD[String(pv)]) d.pos = KH_SUB_POS_OLD[String(pv)];
      if (window.KHP2) {
        var ex = KHP2.subExtra({ subFont: v.font, subStroke: v.stroke });
        d.font = ex.font; d.stroke = ex.stroke;
      }
    }
  }catch(e){}
  if (window.KHP2) {
    var c = khP2Cfg();   // 设置页存 kh_p2，位置与字体描边都以这里为准
    if (KH_POS.indexOf(Number(c.subPos)) >= 0) d.pos = Number(c.subPos);
    if (d.font === 'system' && d.stroke === 'thin') {
      d.font = c.subFont; d.stroke = c.subStroke;
    }
  }
  return d;
}
function khApplySubStyle(){
  var s = khSubStyle();
  try{
    document.documentElement.style.setProperty('--sub-fs', KH_SUB_SIZES[s.size] + 'px');
    document.documentElement.style.setProperty('--sub-bottom', window.KHP2 ? KHP2.subPosCss(s.pos) : (s.pos + '%'));
    if (window.KHP2) {
      document.documentElement.style.setProperty('--sub-font', KHP2.subFontCss(s.font));
      document.documentElement.style.setProperty('--sub-shadow', KHP2.subStrokeCss(s.stroke));
    }
  }catch(e){}
  var sz = document.getElementById('khSubSizeSel'); if(sz) sz.value = s.size;
  var po = document.getElementById('khSubPosSel'); if(po) po.value = String(s.pos);
  var pf = document.getElementById('p2SubFont'); if(pf) pf.value = s.font;
  var ps = document.getElementById('p2SubStroke'); if(ps) ps.value = s.stroke;
  var pp = document.getElementById('p2SubPos'); if(pp) pp.value = String(s.pos);
}
function khSetSubStyle(kind, val){
  var s = khSubStyle();
  if(kind === 'size' && KH_SUB_SIZES[val]) s.size = val;
  if(kind === 'pos'){
    var n = Number(val);
    if (KH_SUB_POS.indexOf(n) >= 0) s.pos = n;
  }
  setStore('kh_sub_style', { size: s.size, pos: s.pos });
  if (window.KHP2 && kind === 'font') khP2CfgSave({ subFont: val });
  if (window.KHP2 && kind === 'stroke') khP2CfgSave({ subStroke: val });
  if (window.KHP2 && kind === 'pos') khP2CfgSave({ subPos: s.pos });
  khApplySubStyle();
  toast('字幕样式已保存：' + (s.size === 's' ? '小' : s.size === 'l' ? '大' : '中') + ' · 距底 ' + s.pos + '%');
}

/* P2 生效入口（台账 #161）：把 kh_p2 里的无障碍 / 卡片密度项落成 CSS 变量，
   焦点框给键盘 / 遥控导航用，卡片密度直接换大厅网格的最小列宽。
   notify=true 时额外提示已生效（保存按钮后调用）。 */
function khP2Apply(notify){
  if (!window.KHP2) return;
  var c = khP2Cfg();
  try{
    var fg = KHP2.focus(c.focusRing);
    var root = document.documentElement.style;
    root.setProperty('--focus-ring', fg.color);
    root.setProperty('--focus-w', fg.width + 'px');
    root.setProperty('--focus-off', fg.offset + 'px');
    root.setProperty('--grid-min', KHP2.cardMin(c.cardDensity) + 'px');
    root.setProperty('--live-min', Math.max(120, KHP2.cardMin(c.cardDensity) + 32) + 'px');
  }catch(e){}
  khApplySubStyle();
  if (notify) {
    var nf = document.getElementById('p2Focus'); if(nf) nf.value = c.focusRing;
    var nv = document.getElementById('p2Vol'); if(nv) nv.value = c.volKeys;
    var nc = document.getElementById('p2NetConc'); if(nc) nc.value = String(c.netConc);
  }
}

/* 带策略的 fetch：并发上限 / 超时 / 重试都读 kh_p2（清单 35 / 36）。
   调用点与原 fetch 完全兼容；原始环境没有 KHP2 时退回原生 fetch。 */
function khFetch(url, init){
  init = init || {};
  /* 统一补中枢口令头：以前 KHP2 分支直接返回，绕过了 kh-core 的 khFetchCore 注入，
     导致设备端只要启用了 KHP2 就拉不到 /api/issues、/api/features/sync、/api/manifest/meta（401）。 */
  try{
    var h = {};
    var src = init.headers || {};
    for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) h[k] = src[k];
    var tok = '';
    try { tok = localStorage.getItem('khAccessToken') || localStorage.getItem('kh_access_token') || window.KH_ACCESS_TOKEN || ''; } catch (e) {}
    if (tok) h['X-KH-Access-Token'] = tok;
    init.headers = h;
  }catch(e){}
  try{
    if (window.KHP2 && typeof KHP2.fetch === 'function') {
      return KHP2.fetch(url, { init: init, cfg: khP2Cfg() });
    }
  }catch(e){}
  /* 调 kh-core 的原函数（经 window.khFetchCore 引用）；这里不能写 khFetch，否则自调递归 */
  if (typeof window.khFetchCore === 'function') return window.khFetchCore(url, init);
  return fetch(url, init);
}

function khCurrentCue(){
  if(!KH_SUB.cues.length) return null;
  var t = els.video ? (els.video.currentTime || 0) : 0;
  try{ t += (typeof khSubOffset === 'function' ? khSubOffset() : 0); }catch(e){}
  var lo = 0, hi = KH_SUB.cues.length - 1, at = -1;
  while(lo <= hi){
    var mid = (lo + hi) >> 1;
    if(KH_SUB.cues[mid].s <= t){ at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  for(var i = Math.max(0, at - 2); i <= Math.min(KH_SUB.cues.length - 1, at + 1); i++){
    var c = KH_SUB.cues[i];
    if(t >= c.s && t <= c.e) return c;
  }
  return null;
}
function khSubTick(){
  var layer = document.getElementById('subLayer');
  if(!layer) return;
  if(!KH_SUB.cues.length){ layer.innerHTML = ''; return; }
  var hit = khCurrentCue();
  var html = hit ? '<span>' + esc(hit.t) + '</span>' : '';
  var tr = '';
  if(hit && KH_SUB.translation && KH_SUB.translation.cue === hit) tr = KH_SUB.translation.text || '';
  if(!tr) tr = khSubTrText(hit);          /* 整条翻译的成果按原文命中，回看也还在 */
  if(tr) html += '<span class="kh-sub-tr">' + esc(tr) + '</span>';
  if(layer.innerHTML !== html) layer.innerHTML = html;
}
/* HLS 内嵌字幕轨：hls.subtitleTracks 列出轨道，subtitleTrack=-1 关闭；无轨返回 false 交回本地上传 */
function khCycleHlsSubtitle(){
  var h = state.hls;
  var tracks = (h && h.subtitleTracks) || [];
  if(!tracks.length) return false;
  var cur = (typeof h.subtitleTrack === 'number') ? h.subtitleTrack : -1;
  var next = cur + 1;
  if(next >= tracks.length) next = -1;
  try{ h.subtitleTrack = next; h.subtitleDisplay = next >= 0; }catch(e){}
  var btn = document.getElementById('btnSubtitle');
  if(next < 0){
    if(btn) btn.textContent = '📝 字幕';
    toast('内嵌字幕：关闭');
  }else{
    var t = tracks[next] || {};
    var lbl = t.name || t.lang || ('轨 ' + (next + 1));
    if(btn) btn.textContent = '📝 ' + lbl;
    toast('内嵌字幕：' + lbl);
  }
  return true;
}
function khSubtitleOn(){
  /* 已有本地上传字幕：再点一次关闭本地字幕 */
  if(KH_SUB.cues.length){
    if(KH_SUB.timer){ clearInterval(KH_SUB.timer); KH_SUB.timer = null; }
    KH_SUB.cues = []; KH_SUB.translation = null; KH_SUB.translating = false;
    var lay0 = document.getElementById('subLayer'); if(lay0) lay0.innerHTML = '';
    var btn0 = document.getElementById('btnSubtitle'); if(btn0) btn0.textContent = '📝 字幕';
    toast('字幕已关闭');
    return;
  }
  /* 有 HLS 内嵌字幕轨则循环切换；没有再打开本地上传 */
  if(khCycleHlsSubtitle()) return;
  if(!KH_SUB.cues.length){
    var inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.srt,.vtt,.ass,.ssa,text/plain';
    inp.onchange = function(){
      var f = inp.files && inp.files[0];
      if(!f) return;
      var rd = new FileReader();
      rd.onload = function(){
        try{
          var txt = khDecodeSubText(rd.result);
          var cues = khParseSub(txt);
          if(!cues.length){ toast('字幕解析失败：没识别到时间轴（支持 srt / vtt / ass）'); return; }
          KH_SUB.cues = cues; KH_SUB.name = f.name;
          KH_SUB.translation = null;
          KH_SUB.trArmed = false;
          khSubTrMapLoad();                 /* 上次译过的台词直接复用，不再请求 */
          var b = document.getElementById('btnSubtitle');
          if(b) b.textContent = '📝 ' + cues.length + ' 条';
          if(KH_SUB.timer) clearInterval(KH_SUB.timer);
          KH_SUB.timer = setInterval(khSubTick, 200);
          khSubTick();
          toast('字幕已加载：' + f.name + '（' + cues.length + ' 条，本机渲染）');
        }catch(e){ toast('字幕加载失败：' + khErrText(e)); }
      };
      rd.readAsArrayBuffer(f);
    };
    inp.click();
    return;
  }
}
/* 字幕文本解码（1.7.82）：国内大量 SRT 是 GBK / GB18030，以前一律按 UTF-8 读，
   结果满屏方块。这里先按 UTF-8 严格解，失败再按 GB18030 解，最后退回宽松 UTF-8。 */
function khDecodeSubText(buf){
  try{
    if(!buf) return '';
    var dec = new TextDecoder('utf-8', { fatal: true });
    return dec.decode(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf);
  }catch(e){ /* 不是合法 UTF-8，继续试 GB18030 */ }
  try{ return new TextDecoder('gb18030', { fatal: false }).decode(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf); }catch(e){}
  try{ return new TextDecoder('utf-8').decode(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf); }catch(e){ return ''; }
}
/* 音轨切换：HLS 多音轨用 hls.audioTracks；单音轨/不支持时如实提示 */
/* AI 字幕翻译（#114）：把当前命中的本地字幕条翻译成中文，追加在原文下方；
   走服务端 /api/ai/translate（开发端 DEV 门控，未配 Key 返回 not-configured）。
   单条：点一次翻当前这条。整条：6 秒内再点一次，去重后分批送服务端，重复台词命中本机缓存。 */
var KH_SUB_TR_KEY = 'kh_subtr_v1';
function khSubTrKey(t){
  /* 双哈希（djb2 + sdbm）+ 长度：字幕常见短句多，单哈希 32 位容易撞键 */
  var s = String(t || ''), h1 = 5381, h2 = 0;
  for(var i = 0; i < s.length; i++){
    var c = s.charCodeAt(i);
    h1 = ((h1 << 5) + h1 + c) | 0;
    h2 = (c + (h2 << 6) + (h2 << 16) - h2) | 0;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + '_' + s.length.toString(36);
}
function khSubTrMapLoad(){
  if(KH_SUB.trMapReady) return;
  KH_SUB.trMapReady = true;
  var raw = null;
  try{ raw = localStorage.getItem(KH_SUB_TR_KEY); }catch(e){}
  if(!raw) return;
  try{
    var o = JSON.parse(raw);
    if(o && typeof o === 'object'){
      var ks = Object.keys(o);
      KH_SUB.trMap = ks.length > 20000 ? {} : o;   /* 异常膨胀的数据整体丢弃，不让它拖慢播放页 */
    }
  }catch(e){}
}
function khSubTrSave(){
  /* 软上限：超过 1.5 万条就丢最早的一批，避免 localStorage 被字幕占满 */
  var ks = Object.keys(KH_SUB.trMap);
  if(ks.length > 15000){ for(var i = 0; i < ks.length - 12000; i++) delete KH_SUB.trMap[ks[i]]; }
  try{ localStorage.setItem(KH_SUB_TR_KEY, JSON.stringify(KH_SUB.trMap)); }catch(e){}
}
function khSubTrText(cue){
  if(!cue) return '';
  khSubTrMapLoad();
  return String(KH_SUB.trMap[khSubTrKey(cue.t)] || '');
}
function khTranslateSub(){
  var cue = khCurrentCue();
  if(!cue){ toast('当前没有可翻译的本地字幕（先加载 srt / vtt / ass 字幕）'); return; }
  if(KH_SUB.translating){ toast('翻译中…'); return; }
  var cached = khSubTrText(cue);
  if(cached){ KH_SUB.translation = { cue: cue, text: cached }; khSubTick(); toast('这条译过，已直接显示（本机缓存）'); return; }
  KH_SUB.translating = true;
  khFetch('/api/ai/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: cue.t, targetLang: '中文' }) })
    .then(function(r){ return r.json(); })
    .then(function(d){
      KH_SUB.translating = false;
      if(d && d.ok && d.reply){
        KH_SUB.translation = { cue: cue, text: d.reply };
        khSubTrMapLoad();
        KH_SUB.trMap[khSubTrKey(cue.t)] = d.reply;
        khSubTrSave();
        khSubTick();
        toast('当前字幕已翻译成中文');
      } else {
        var reason = (d && d.reason) || 'unknown';
        toast(reason === 'not-configured' ? '未配置模型：AI 翻译不可用' : '翻译失败：' + reason);
      }
    })
    .catch(function(){ KH_SUB.translating = false; toast('翻译请求失败（当前环境可能不支持 AI）'); });
}
/* 整条翻译：唯一台词去重 → 18 条/批、单批 ≤1200 字符 → 顺序请求。
   翻译中再点按钮即中止；结果逐批落本机缓存，中途停下也不会白翻。 */
function khTranslateSubAll(){
  var cues = KH_SUB.cues || [];
  if(!cues.length){ toast('先加载 srt / vtt / ass 字幕'); return; }
  khSubTrMapLoad();
  var seen = {}, uniq = [], totalUniq = 0;
  cues.forEach(function(c){
    var t = String(c.t || '').trim();
    if(!t || seen[t]) return;          /* 同一句只送一次，重复台词靠回填覆盖整条时间轴 */
    seen[t] = 1; totalUniq++;
    if(!KH_SUB.trMap[khSubTrKey(t)]) uniq.push(t);
  });
  if(!uniq.length){ khSubTick(); toast('整条字幕已全部译完（' + totalUniq + ' 条，本机缓存）'); return; }
  KH_SUB.trBusy = true; KH_SUB.trAbort = false;
  var done = 0, fail = 0, i = 0, btn = document.getElementById('btnSubTrans');
  function paint(){ if(btn) btn.textContent = '⏹ ' + done + '/' + uniq.length; }
  function finish(msg){
    KH_SUB.trBusy = false; KH_SUB.trAbort = false;
    if(btn) btn.textContent = '🌐 译';
    khSubTick();
    toast(msg || ('整条字幕已译：' + done + ' 条' + (fail ? ('，失败 ' + fail + ' 条') : '')));
  }
  function step(){
    if(KH_SUB.trAbort){ finish('已中止：本次译了 ' + done + ' 条，已存本机'); return; }
    if(i >= uniq.length){ finish(''); return; }
    var chunk = [], chars = 0;
    while(i < uniq.length && chunk.length < 18){
      var t = uniq[i];
      if(chunk.length && chars + t.length > 1200) break;
      chunk.push(t); chars += t.length; i++;
    }
    var items = chunk.map(function(t, k){ return { i: k, t: t }; });
    khFetch('/api/ai/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items, targetLang: '中文' }) })
      .then(function(r){
        if(r.status === 404) throw new Error('not-dev');
        return r.json();
      })
      .then(function(d){
        if(!d || !d.ok) throw new Error((d && (d.reason || d.error)) || 'unknown');
        chunk.forEach(function(t, k){
          var out = d.items && d.items[k];
          if(out){ KH_SUB.trMap[khSubTrKey(t)] = out; done++; }
        });
        khSubTrSave(); khSubTick(); paint();
        step();
      })
      .catch(function(err){
        var msg = String((err && err.message) || err);
        if(msg === 'not-dev'){ finish('这个版本没有翻译通道（仅开发端开放）'); return; }
        if(msg === 'not-configured'){ finish('服务端未配置模型 Key，翻译不可用'); return; }
        fail += chunk.length;
        finish('翻译中断：' + msg + '（已译 ' + done + ' 条）');
      });
  }
  paint();
  step();
}
/* 按钮语义：单条 → 6 秒内二击转整条 → 翻译中再点中止 */
function khSubTransClick(){
  if(KH_SUB.trBusy){ KH_SUB.trAbort = true; toast('正在中止，已译部分已存本机…'); return; }
  var now = Date.now();
  var armed = KH_SUB.trArmed && (now - KH_SUB.trArmedAt < 6000);
  KH_SUB.trArmed = false;
  if(armed && KH_SUB.cues.length > 1){ khTranslateSubAll(); return; }
  khTranslateSub();
  if(KH_SUB.cues.length > 1){
    KH_SUB.trArmed = true; KH_SUB.trArmedAt = Date.now();
    toast('已译当前一条；6 秒内再点「🌐 译」翻整条（' + KH_SUB.cues.length + ' 条）');
  }
}
function khCycleAudioTrack(){
  var h = state.hls;
  if(!h){ toast('当前不是 HLS 流，音轨随片源固定（浏览器不支持切换 MP4 内嵌音轨）'); return; }
  var tracks = [];
  try{ tracks = h.audioTracks || []; }catch(e){}
  if(!tracks.length){ toast('该片源只有一条音轨，无需切换'); return; }
  var cur = (typeof h.audioTrack === 'number') ? h.audioTrack : 0;
  var next = (cur + 1) % tracks.length;
  try{
    h.audioTrack = next;
    var nm = (tracks[next] && (tracks[next].name || tracks[next].lang)) || ('音轨 ' + (next + 1));
    var b = document.getElementById('btnAudioTrack');
    if(b) b.textContent = '🎵 ' + String(nm).slice(0, 8);
    toast('已切到音轨：' + nm + '（' + (next + 1) + '/' + tracks.length + '）');
  }catch(e){ toast('音轨切换失败：' + khErrText(e)); }
}
/* 截图：canvas 取当前帧；跨域片源会被画布保护拒绝，如实提示不假装成功 */
/* 截图会话记录（#123）：只在本进程内存里留痕（片名 / 播放点 / 截图时刻），不落盘、不进备份、重启即清空 */
var KH_SHOT_LOG = [];
function khShotLogPush(title, atSec, fileName){
  var d = new Date();
  var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  KH_SHOT_LOG.unshift({
    title: String(title || '未命名'),
    at: fmtTime(isFinite(atSec) ? atSec : 0),
    wall: hh,
    name: String(fileName || '')
  });
  if(KH_SHOT_LOG.length > 20) KH_SHOT_LOG.length = 20;
}
function khShotLogShow(){
  var old = document.getElementById('khShotLog');
  if(old) old.remove();
  var wrap = document.createElement('div');
  wrap.id = 'khShotLog';
  wrap.className = 'kh-ask-mask';
  var rows = KH_SHOT_LOG.map(function(r, i){
    return '<div class="kh-shot-row"><b>' + (i + 1) + '. ' + esc(r.title) + '</b><span>播放点 ' + esc(r.at) + ' · 截于 ' + esc(r.wall) + '</span></div>';
  }).join('');
  wrap.innerHTML = '<div class="kh-ask" role="dialog" aria-modal="true">' +
    '<h3>本次会话截图 · ' + KH_SHOT_LOG.length + ' 张</h3>' +
    '<p class="kh-ask-sub">只记在本机内存里，不写磁盘、不进备份导出；重启应用即清空。图片已按「片名 + 时间」保存到你选的下载目录。</p>' +
    (rows || '<p class="kh-ask-sub">还没有截图。播放时点控制栏「📷 截图」即可。</p>') +
    (KH_SHOT_LOG.length ? '<button class="kh-ask-btn" data-shotclear="1">🗑 清空本次记录</button>' : '') +
    '<button class="kh-ask-btn kh-ask-cancel" data-shotclose="1">关闭</button></div>';
  document.body.appendChild(wrap);
  function close(){ if(wrap.parentNode) wrap.parentNode.removeChild(wrap); document.removeEventListener('keydown', onKey); }
  function onKey(ev){ if(ev.key === 'Escape') close(); }
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('click', function(ev){
    var t = ev.target;
    if(t && t.closest && t.closest('[data-shotclose]')){ close(); return; }
    if(t && t.closest && t.closest('[data-shotclear]')){ KH_SHOT_LOG.length = 0; close(); toast('已清空本次截图记录'); return; }
    if(t === wrap) close();
  });
}
function khCaptureShot(){
  var v = els.video;
  if(!v || !v.videoWidth){ toast('画面还没出图，稍等再截'); return; }
  try{
    var cv = document.createElement('canvas');
    cv.width = v.videoWidth; cv.height = v.videoHeight;
    cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
    cv.toBlob(function(blob){
      if(!blob){ toast('截图失败：画布被片源跨域保护拒绝'); return; }
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      var title = (state.movie && state.movie.title || '截图').replace(/[\\/:*?"<>|]/g, ' ');
      var ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      a.href = url; a.download = title + ' ' + ts + '.png';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function(){ URL.revokeObjectURL(url); }, 3000);
      khShotLogPush(state.movie && state.movie.title, v.currentTime, a.download);
      toast('已截图：' + a.download + '（本次 ' + KH_SHOT_LOG.length + ' 张）', '查看记录', khShotLogShow);
    }, 'image/png');
  }catch(e){
    toast('该片源不允许截图（跨域画布保护），这是浏览器的安全限制，不是应用故障');
  }
}
/* 当前片源的「原始直链」：优先取 sources[] 里的真实 m3u8/mp4 地址，绝不返回 hls.js 的 blob:。
   投屏 / 外播 / 下载都必须用它——video.currentSrc 在 MSE 播放时是 blob:，设备与外部进程无法访问。 */
function khCurrentPlayUrl(){
  try{
    if(state.movie){
      var srcs = currentSources(state.movie);
      var cur = srcs && srcs[state.srcIndex];
      if(cur && cur.url && !/^blob:/i.test(String(cur.url))) return String(cur.url);
    }
  }catch(e){}
  var cs = '';
  try{ cs = (els.video && els.video.currentSrc) || ''; }catch(e){}
  return (cs && !/^blob:/i.test(cs)) ? cs : '';
}
/* 当前片源自带的防盗链头（sources[].headers），投屏代理 / 下载复用，避免 403。 */
function khCurrentPlayHeaders(){
  try{
    if(state.movie){
      var srcs = currentSources(state.movie);
      var cur = srcs && srcs[state.srcIndex];
      if(cur && cur.headers && typeof cur.headers === 'object') return cur.headers;
    }
  }catch(e){}
  return null;
}
/* 下载当前片：加入队列时把站点防盗链头一起交给主进程（kh:dl-add 已支持 arg.headers），
   m3u8 是切片清单不能当文件下，明确提示。 */
/* 1.7.158o 离线下载（多格式）
   原来 m3u8 一律被拒，而片库 3551/3553 是 m3u8，等于下载永远不可用。
   现在交给中枢的 /api/dl：HLS 走「分片拉到本地 + 本地清单」，直链 mp4/mkv 等走单文件流式落盘。
   浏览器能直接播的（本地 HLS / mp4 / webm）下完可以离线看；mkv/avi/flv 下完提示用「外播」。 */
function khDlHubBase(){
  try{ if(typeof khVodHubBase === 'function'){ var b = khVodHubBase(); if(b) return String(b).replace(/\/+$/, ''); } }catch(e){}
  try{ if(/^https?:/.test(location.origin)) return location.origin; }catch(e){}
  return '';
}
function khDlRefresh(){
  var base = khDlHubBase();
  if(!base){ window.__KH_DL = {}; return Promise.resolve({}); }
  return fetch(base + '/api/dl?act=list', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    var map = {};
    (d && d.items || []).forEach(function(x){ if(x && x.ready && x.url) map[x.id + '#' + x.ep] = base + x.url; });
    window.__KH_DL = map;
    return map;
  }).catch(function(){ window.__KH_DL = window.__KH_DL || {}; return window.__KH_DL; });
}
function khDlOf(id, ep){
  try{ return (window.__KH_DL || {})[String(id) + '#' + (Number(ep) || 0)] || ''; }catch(e){ return ''; }
}
/* 启动后拉一次已下载索引：断网时也能凭这份索引直接播本机副本 */
setTimeout(function(){ try{ khDlRefresh(); }catch(e){} }, 2500);
/* 设置页「已下载（离线可看）」列表：显示占用、逐集删除 */
/* 保存位置一行：路径 + 更改 + 打开（客户嫌 C 盘小可就地换盘） */
function khDlRootBar(root){
  return '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 8px;border-bottom:1px solid rgba(255,255,255,.06);margin-bottom:8px">' +
    '<span class="platnote" style="flex:1;min-width:0;word-break:break-all">保存位置：<b>' + esc(String(root || '')) + '</b></span>' +
    '<button class="mini" data-act="dl-root-change" title="换到别的盘或文件夹">更改位置</button>' +
    '<button class="mini" data-act="dl-root-open" title="在资源管理器里打开">打开文件夹</button>' +
    '</div>';
}
function khDlApplyRoot(dir, move){
  var base = khDlHubBase();
  if(!base){ toast('没有中枢，改不了位置'); return; }
  toast(move ? '正在把已下载的搬到新位置…' : '正在切换保存位置…');
  fetch(base + '/api/dl?act=setroot&move=' + (move ? 1 : 0) + '&path=' + encodeURIComponent(dir), { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok){ toast('换不了：' + ((d && d.reason) || '未知原因')); return; }
      var mv = d.moved || {};
      var tail = (mv && (mv.moved || mv.failed)) ? ('（搬了 ' + (mv.moved || 0) + ' 项' + ((mv.failed ? '，失败 ' + mv.failed : '')) + '）') : '';
      toast('保存位置已改为 ' + d.root + tail);
      try{ khDlRefresh(); }catch(e){}
      try{ khDlLocalRender(); }catch(e){}
    })
    .catch(function(){ toast('切换失败：中枢没响应'); });
}
function khDlLocalRender(){
  var box = document.getElementById('khDlLocal');
  if(!box) return;
  var base = khDlHubBase();
  if(!base){ box.innerHTML = '<p class="platnote">当前环境没有中枢，看不到离线片库。</p>'; return; }
  fetch(base + '/api/dl?act=list', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    var items = ((d && d.items) || []).filter(function(x){ return x && x.ready; });
    if(!items.length){
      box.innerHTML = khDlRootBar(d && d.root) + '<p class="platnote">还没有下载过任何一集。在播放页点「下载」即可离线保存。</p>';
      return;
    }
    var total = 0;
    items.forEach(function(x){ total += x.bytes || 0; });
    items.sort(function(a, b){ return (b.at || 0) - (a.at || 0); });
    var h = khDlRootBar(d && d.root) + '<p class="platnote">已存 <b>' + items.length + '</b> 集 · 占用 <b>' + (total / 1048576).toFixed(1) + ' MB</b></p>';
    items.slice(0, 300).forEach(function(x){
      h += '<div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">' +
        '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(x.title || x.id) +
        ' <span class="platnote">第 ' + ((Number(x.ep) || 0) + 1) + ' 集 · ' + ((x.bytes || 0) / 1048576).toFixed(1) + 'MB' +
        (x.inbrowse ? '' : ' · 该格式需外播') + '</span></span>' +
        '<button class="mini" data-act="dl-local-del" data-id="' + esc(x.id) + '" data-ep="' + (Number(x.ep) || 0) + '" title="删除这一集，释放空间">删除</button>' +
        '</div>';
    });
    box.innerHTML = h;
  }).catch(function(){
    box.innerHTML = '<p class="platnote">读取失败（中枢连不上）。</p>';
  });
}
/* 兜底：设置页主体未拼出「已下载」块时，直接往 #main 末尾补一块，保证客户看得见入口 */
function khSettingsDlFallback(){
  var main = document.getElementById('main');
  if(!main) return;
  if(document.getElementById('khDlLocal')){ try{ khDlLocalRender(); }catch(e){} return; }
  main.insertAdjacentHTML('beforeend',
    '<div class="section-head" id="setDl"><h2>设置 · 已下载</h2><span>离线可看 · 占本机空间</span></div>' +
    '<div class="sitebox"><h3>已下载（离线可看）</h3>' +
    '<p class="platnote">播放页点「下载」后，片源会存到本机，断网也能看；不要了在这里删，可释放空间。</p>' +
    '<div id="khDlLocal"><p class="platnote">正在读取…</p></div></div>');
  try{ khDlLocalRender(); }catch(e){}
}
/* 1.7.160 开发端片库维护面板。
   三套采集任务（追更集数 / 新增片库 / 分集回捞）本来只暴露成 HTTP 接口，
   维护和调试只能在命令行 curl：出问题时看不到「上一轮查了多少、更新了几部、
   下次什么时候跑」，也没法在界面上补跑一轮。这里把状态和触发按钮搬到设置页底部。
   客户纯净版（KH_UI_CLEAN）不显示，普通用户看不到这些运维动作。 */
function khAdminOpsPanel(){
  if(window.KH_UI_CLEAN) return;
  var main = document.getElementById('main');
  if(!main || (typeof state !== 'undefined' && state.view !== 'settings')) return;
  if(document.getElementById('khOpsPanel')){ khAdminOpsRefresh(); return; }
  main.insertAdjacentHTML('beforeend',
    '<div class="section-head" id="setOps"><h2>开发端 · 片库维护</h2><span>采集任务、回捞与站点健康</span></div>' +
    '<div class="sitebox" id="khOpsPanel"><h3>自动任务</h3>' +
    '<div id="khOpsBody"><p class="platnote">正在读取任务状态…</p></div>' +
    '<div class="sitetools">' +
      '<button class="qbtn" data-act="ops-refresh">⟳ 刷新状态</button>' +
      '<button class="qbtn" data-act="ops-refill">立即追更</button>' +
      '<button class="qbtn" data-act="ops-collect">立即扩容片库</button>' +
      '<button class="qbtn" data-act="ops-backfill">补全分集</button>' +
      '<button class="qbtn" data-act="ops-health">🩺 片库体检（查死链）</button>' +
    '</div>' +
    '<p class="platnote">追更＝回源站查已有剧的新集（每 15 分钟一批）。扩容＝从采集站拉新片（默认 03:30）。' +
    '补全分集＝只补「标称集数多于实际分集」的条目，不动封面。<br>片库体检＝逐条真实探活、列死链清单，' +
    '<b>外发客户版前必须跑一遍</b>（20 路并发，约 4000 部 3-6 分钟）。<br>三者都在客户端本地跑，不依赖开发端，这里只是把状态和补跑入口暴露出来。</p>' +
    '</div>' +
    '<div class="sitebox"><h3>采集站健康度 <span class="pill" id="khOpsSiteSum">—</span></h3>' +
    '<div id="khOpsSites"><p class="platnote">正在读取站点状态…</p></div>' +
    '<div class="sitetools"><button class="qbtn" data-act="ops-sites">⟳ 重新读取站点</button></div>' +
    '<p class="platnote">连续 3 轮无产出或报错的站会自动置 off、采集时跳过；来源恢复后自动转回 on，也能在这里手动恢复。</p>' +
    '</div>' +
    '<div class="sitebox" id="khProxyBox"><h3>采集代理（可选）</h3>' +
    '<p class="platnote">采集站 / 影视仓订阅在开发机网络上被重置或超时时，可填 HTTP 代理地址（Clash / v2ray 的 HTTP 端口，如 http://127.0.0.1:7890）。只代理采集站接口与订阅拉取，不代理视频播放和探活。</p>' +
    '<div class="sitetools" style="align-items:center">' +
      '<label style="display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap"><input type="checkbox" id="khProxyEnabled"> 启用代理</label>' +
      '<input id="khProxyUrl" class="u" type="text" placeholder="http://127.0.0.1:7890" style="min-width:240px">' +
      '<button class="qbtn" data-act="ops-proxy-save">保存并测试</button>' +
      '<button class="qbtn" data-act="ops-proxy-off">关闭代理</button>' +
    '</div>' +
    '<div id="khProxyMsg" class="platnote">正在读取代理状态…</div>' +
    '</div>');
  khAdminOpsRefresh();
}

function khAdminProxyRefresh(){
  var box = document.getElementById('khProxyMsg');
  if(!box) return;
  khFetch('/api/net/proxy', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    if(!d || !d.ok){ box.textContent = '读取代理状态失败'; return; }
    var chk = document.getElementById('khProxyEnabled'), inp = document.getElementById('khProxyUrl');
    if(chk) chk.checked = !!d.enabled;
    if(inp && document.activeElement !== inp) inp.value = d.url || '';
    box.innerHTML = d.active
      ? ('当前已启用：<b>' + esc(String(d.proxy || d.url || '')) + '</b> · 只代理采集站接口与订阅，不代理视频播放')
      : '当前未启用（采集全部直连） · 只代理采集站接口与订阅，不代理视频播放';
  }).catch(function(){ box.textContent = '读取代理状态失败（中枢连不上）'; });
}

function khAdminProxySave(off){
  var chk = document.getElementById('khProxyEnabled'), inp = document.getElementById('khProxyUrl'), msg = document.getElementById('khProxyMsg');
  var enabled = off ? false : !!(chk && chk.checked);
  var url = inp ? inp.value.trim() : '';
  if(!off && enabled && !url){ if(msg) msg.textContent = '请填写代理地址，例如 http://127.0.0.1:7890'; return; }
  var body = off ? { enabled:false } : { enabled:enabled, url:url };
  if(msg) msg.textContent = off ? '正在关闭采集代理…' : '正在保存代理配置…';
  khFetch('/api/net/proxy', { method:'POST', cache:'no-store', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok){ if(msg) msg.textContent = '保存失败：' + ((d && d.error) || '未知原因'); return; }
      if(chk) chk.checked = !!d.enabled;
      if(inp && d.url) inp.value = d.url;
      if(!d.enabled){ if(msg) msg.textContent = '已关闭采集代理，采集恢复直连'; toast('采集代理已关闭'); return; }
      if(msg) msg.textContent = '代理已保存，正在走代理测试采集接口…';
      return khFetch('/api/net/proxy/test', { method:'POST', cache:'no-store', headers:{'Content-Type':'application/json'}, body:'{}' })
        .then(function(r){ return r.json(); })
        .then(function(t){
          if(t && t.ok){ if(msg) msg.textContent = '✅ 代理可用 · ' + (t.ms || 0) + 'ms · 采集返回 ' + (t.count || 0) + ' 条' + (t.sample ? ('（' + t.sample + '）') : ''); toast('采集代理测试通过'); }
          else if(msg) msg.textContent = '⚠️ 代理已保存，但测试失败：' + ((t && t.error) || '未知原因');
        })
        .catch(function(e){ if(msg) msg.textContent = '代理已保存，测试请求失败：' + khErrText(e); });
    })
    .catch(function(e){ if(msg) msg.textContent = '保存失败：' + khErrText(e); });
}

function khAdminOpsRefresh(){
  var box = document.getElementById('khOpsBody');
  if(!box) return;
  khAdminProxyRefresh();
  var J = function(u){ return khFetch(u, {cache:'no-store'}).then(function(r){ return r.json(); }).catch(function(){ return null; }); };
  Promise.all([J('/api/vod/refresh'), J('/api/vod/auto-collect'), J('/api/vod/backfill/status'), J('/api/vod/health')]).then(function(a){
    var rf = a[0] || {}, ac = a[1] || {}, bf = a[2] || {}, hl = a[3] || {};
    function fmt(ts){ if(!ts) return '—'; try{ return new Date(ts).toLocaleString('zh-CN'); }catch(e){ return String(ts); } }
    function ago(ts){
      if(!ts) return '从未';
      var d = Date.now() - Date.parse(ts);
      if(!isFinite(d)) return '—';
      var m = Math.floor(d / 60000);
      if(m < 1) return '刚刚';
      if(m < 60) return m + ' 分钟前';
      var h = Math.floor(m / 60);
      return h < 24 ? h + ' 小时前' : Math.floor(h / 24) + ' 天前';
    }
    box.innerHTML =
      '<div class="platnote" style="line-height:1.95">' +
        '追更集数：<b>' + (rf.enabled ? '开启' : '关闭') + '</b>' +
          (rf.running ? ' · <b style="color:#7ee0a0">正在跑</b>' : '') +
          ' · 每 ' + Math.round(Number(rf.intervalMs || 900000) / 60000) + ' 分钟一批 ' + (rf.batch || 500) + ' 部' +
          '<br>上次 ' + ago(rf.lastAt) + '：查了 ' + (rf.lastChecked || 0) + ' 部，更新 ' + (rf.lastUpdated || 0) + ' 部' +
          ' · 全库进度 ' + (rf.cursor || 0) + ' / ' + (rf.total || 0) +
          ((rf.capped || rf.lineupd) ? ('（已满上限 ' + (rf.capped || 0) + ' · 末集/线路变化 ' + (rf.lineupd || 0) + '）') : '') + '<br>' +
        '新增片库：<b>' + (ac.enabled ? '开启' : '关闭') + '</b>' +
          ' · 每天 ' + String(ac.hour).padStart(2, '0') + ':' + String(ac.minute).padStart(2, '0') +
          ' · 上次 ' + ago(ac.lastRunAt) + '，入库 ' + (ac.lastPicked || 0) + ' 部' +
          (ac.lastOk === false ? '<br><b style="color:#ff8a8a">上一轮失败：' + esc(String(ac.lastError || '')) + '</b>' : '') +
          '<br>下次定时：' + fmt(ac.nextAt) + '<br>' +
        '补全分集：' + (bf.running ? '<b style="color:#7ee0a0">正在跑</b>' : (bf.exit === 0 ? '上次成功' : (bf.exit === null || bf.exit === undefined ? '未跑过' : '<b style="color:#ff8a8a">上次 exit ' + bf.exit + '</b>'))) +
          (bf.at ? ' · ' + ago(bf.at) : '') +
          (bf.msg ? '<br><span style="opacity:.8">' + esc(String(bf.msg).slice(0, 160)) + '</span>' : '') + '<br>' +
        '片库体检：' + (hl.running ? '<b style="color:#7ee0a0">正在跑</b>' : (hl.at ? ('上次 ' + ago(hl.at)) : '从未跑过')) +
          (hl.at ? (' · 抽检 ' + (hl.total || 0) + ' 部 · 死链 ' + (hl.dead || 0) + ' 部（' + (hl.deadRate || 0) + '%）· 耗时 ' + Math.round((hl.tookMs || 0) / 1000) + 's') : '') +
          (hl.at ? '<br><span style="opacity:.75">死链清单：server/data/片库体检报告.txt</span>' : '') +
      '</div>';
  }).catch(function(){
    box.innerHTML = '<p class="platnote">读取失败（中枢连不上）。</p>';
  });

  // 站点健康度
  var sbox = document.getElementById('khOpsSites');
  if(!sbox) return;
  J('/api/vod/sites').then(function(s){
    if(!s || !s.ok){ sbox.innerHTML = '<p class="platnote">读取失败。</p>'; return; }
    var sum = document.getElementById('khOpsSiteSum');
    if(sum) sum.textContent = '共 ' + (s.total || 0) + ' 站 · ' + (s.off || 0) + ' 个已停';
    if(!(s.sites || []).length){ sbox.innerHTML = '<p class="platnote">还没有站点打分记录（跑过一轮采集后才有）。</p>'; return; }
    sbox.innerHTML = '<div style="max-height:280px;overflow:auto">' + s.sites.map(function(x){
      var off = x.status === 'off';
      var pct = Math.round((Number(x.score) || 0) * 100);
      return '<div style="display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,.06)">' +
        '<span style="width:7px;height:7px;border-radius:50%;background:' + (off ? '#ff6b6b' : '#4ade80') + ';flex:0 0 auto"></span>' +
        '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(String(x.name || '')) + '</span>' +
        '<span style="opacity:.7;font-size:12px;flex:0 0 auto">成功 ' + pct + '% · 连续失败 ' + (x.failStreak || 0) + '</span>' +
        '<button class="mini" data-act="ops-site-set" data-name="' + esc(String(x.name || '')) + '" data-to="' + (off ? 'on' : 'off') + '">' + (off ? '恢复' : '停用') + '</button>' +
        '</div>';
    }).join('') + '</div>';
  }).catch(function(){ sbox.innerHTML = '<p class="platnote">读取失败。</p>'; });
}

function khAdminOpsRun(which){
  if(which === 'backfill'){
    toast('已触发分集补全，正在后台回捞…');
    khFetch('/api/vod/backfill/run', { method:'POST', cache:'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if(d && d.ok) toast('分集补全已开始');
        else toast('没启动：' + ((d && d.error) || '未知原因'));
        setTimeout(khAdminOpsRefresh, 1500);
      })
      .catch(function(e){ toast('触发失败：' + khErrText(e)); });
    return;
  }
  var refill = (which === 'refill');
  toast(refill ? '已触发追更，正在后台回源…' : '已触发扩容，正在后台采集…');
  khFetch(refill ? '/api/vod/refresh/run' : '/api/vod/auto-collect/run', { method:'POST', cache:'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(d && d.ok) toast(refill ? '追更已开始' : '扩容已开始');
      else toast('没启动：' + ((d && d.error) || '未知原因'));
      setTimeout(khAdminOpsRefresh, 1500);
    })
    .catch(function(e){ toast('触发失败：' + khErrText(e)); });
}

function khDownloadCurrent(){
  var url = khCurrentPlayUrl();
  if(!url){ toast('当前片源没有可下载的直链（hls 内存播放）'); return; }
  var m = state.movie || {};
  var id = String(m.id || '');
  var base = khDlHubBase();
  if(!id || !base){
    /* 没有中枢（纯网页/设备端无主进程）时退回老的下载桥 */
    if(window.khDl && window.khDl.add && !/\.m3u8(\?|$)/i.test(url)){
      var t0 = m.title || '鸿汇影下载';
      var ext0 = (url.split('?')[0].match(/\.(mp4|mkv|ts|avi|mov|flv|webm)$/i) || [null, 'mp4'])[1];
      window.khDl.add({ url: url, name: t0 + '.' + ext0, headers: khCurrentPlayHeaders() || undefined }).then(function(r){
        if(r && r.ok){ toast('已加入下载队列'); }
        else { toast('加入失败：' + ((r && r.reason) || '未知原因')); }
      }).catch(function(){ toast('加入下载队列失败'); });
      return;
    }
    toast('当前环境没有中枢，无法下载');
    return;
  }
  var ep = Number(state.epIndex) || 0;
  var q = base + '/api/dl?act=start&id=' + encodeURIComponent(id) + '&ep=' + ep +
    '&title=' + encodeURIComponent(m.title || '') + '&url=' + encodeURIComponent(url);
  try{
    var hs = khCurrentPlayHeaders();
    if(hs && Object.keys(hs).length) q += '&headers=' + encodeURIComponent(JSON.stringify(hs));
  }catch(e){}
  toast('已开始下载' + (m.title ? ('「' + m.title + '」') : '') + '，可以继续看别的');
  fetch(q, { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    if(!d || !d.ok){ toast('下载没起来：' + ((d && d.reason) || '未知')); return; }
    if(d.already){ khDlRefresh(); toast('这一集已经下载过了，离线可看'); return; }
    var tries = 0;
    var iv = setInterval(function(){
      tries++;
      fetch(base + '/api/dl?act=progress&id=' + encodeURIComponent(id) + '&ep=' + ep, { cache: 'no-store' })
        .then(function(r){ return r.json(); }).then(function(p){
          if(!p) return;
          if(p.state === 'done'){
            clearInterval(iv);
            khDlRefresh().then(function(){
              /* 下完的就是正在看的这一集：当场切到本机副本，并让选集出 ✓ */
              var _switched = false;
              try{
                var mm = state.movie;
                if(mm && String(mm.id) === String(id) && Number(state.epIndex) === ep && khDlOf(mm.id, ep)){
                  toast('已存到本机 · 正在切到本机副本，断网也能看');
                  openPlayer(mm);
                  _switched = true;
                }
              }catch(eSW){}
              if(_switched){ try{ if(state.movie) renderPlayerAside(state.movie); }catch(eA){} return; }
              var mb = Math.round((p.bytes || 0) / 1048576);
              if(p.kind === 'hls') toast('下载完成：' + p.total + ' 片 · ' + mb + 'MB，离线可看');
              else toast('下载完成：' + mb + 'MB' + (p.inbrowse === false ? '，该格式内置播放器放不了，请用「外播」' : '，离线可看'));
            });
          } else if(p.state === 'fail'){
            clearInterval(iv);
            toast('下载失败：' + (p.err || '未知'));
          } else if(p.total && tries % 4 === 0){
            toast('下载中 ' + p.done + '/' + p.total + (p.phase ? (' · ' + p.phase) : ''));
          }
          if(tries > 900) clearInterval(iv);
        }).catch(function(){ if(tries > 20) clearInterval(iv); });
    }, 1500);
  }).catch(function(){ toast('连不上中枢，下载没起来'); });
}
/* DLNA 投屏（#125/#131）：桌面主进程做 SSDP 发现 → 列设备 → 选中后经本机局域网代理转发片源，再发 AVTransport 真实推送。
   设备端 HAP / 纯网页没有 khCast，按钮虽在但会如实提示「当前环境不支持」。 */
function khDlnaDiscover(){
  if(!window.khCast || !window.khCast.discover){ toast('当前环境不支持局域网发现：只有桌面版能发 SSDP'); return; }
  toast('正在搜索同网段的投屏设备…');
  window.khCast.discover({ timeout: 3200 }).then(function(r){
    if(!r || r.ok === false){ toast('发现失败：' + ((r && r.reason) || '未知原因')); return; }
    khDlnaShow(r.devices || []);
  }).catch(function(){ toast('发现失败：主进程没有响应'); });
}
function khDlnaShow(list){
  var old = document.getElementById('khDlna');
  if(old) old.remove();
  var wrap = document.createElement('div');
  wrap.id = 'khDlna';
  wrap.className = 'kh-ask-mask';
  if(!list.length){
    wrap.innerHTML = '<div class="kh-ask" role="dialog" aria-modal="true">' +
      '<h3>没有发现投屏设备</h3>' +
      '<p class="kh-ask-sub">确认电视 / 盒子与本机在同一网段并已开启 DLNA（无线投屏）；' +
      'Windows 防火墙需放行 1900/UDP 与「专用网络发现」。有些设备只响应 SSDP 广播，换个网络或在路由器上关掉「AP 隔离」再试。</p>' +
      '<button class="kh-ask-btn kh-ask-cancel" data-dlna-close="1">关闭</button></div>';
  } else {
    wrap.innerHTML = '<div class="kh-ask" role="dialog" aria-modal="true">' +
      '<h3>发现 ' + list.length + ' 台设备</h3>' +
      '<p class="kh-ask-sub">选中后把当前片源经本机局域网转发成设备可直连地址，再发 AVTransport（SetAVTransportURI + Play）真实推送；' +
      '片源需为 http/https 流，设备不支持 AVTransport 时会如实提示原因。</p>' +
      list.map(function(d){
        return '<button type="button" class="kh-ask-btn" data-dlna-cast="' + esc(d.location) + '">' +
          '<b>' + esc(d.name || '未命名设备') + '</b>' +
          '<span>' + esc((d.model ? d.model + ' · ' : '') + (d.location || '')) + '</span></button>';
      }).join('') +
      '<button class="kh-ask-btn kh-ask-cancel" data-dlna-close="1">关闭</button></div>';
  }
  document.body.appendChild(wrap);
  function close(){ if(wrap.parentNode) wrap.parentNode.removeChild(wrap); document.removeEventListener('keydown', onKey); }
  function onKey(ev){ if(ev.key === 'Escape') close(); }
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('click', function(ev){
    var t = ev.target;
    if(t && t.closest && t.closest('[data-dlna-close]')){ close(); return; }
    var castBtn = t && t.closest ? t.closest('[data-dlna-cast]') : null;
    if(castBtn){
      var loc = castBtn.getAttribute('data-dlna-cast');
      close();
      /* 推原始 m3u8/mp4 直链：MSE 播放时 currentSrc 是 blob:，电视访问不到。 */
      var castUrl = khCurrentPlayUrl();
      if(!castUrl){ toast('当前片源没有可投放的直链（hls 内存播放），换一条线路试试'); return; }
      window.khCast.cast({ location: loc, url: castUrl, headers: khCurrentPlayHeaders() || undefined }).then(function(r){
        if(r && r.ok){ toast('已推送：' + ((r && r.device) || '设备')); }
        else { toast((r && r.reason) || '推送未接通'); }
      }).catch(function(){ toast('推送失败：主进程没有响应'); });
      return;
    }
    if(t === wrap) close();
  });
  try{ wrap.querySelector('[data-dlna-cast]').focus(); }catch(e){}
}
/* 系统通知封装（#117 / 1.7.91 #40）：桌面桥存在才推送；先过用户的通知策略，纯网页 / HAP 静默忽略。
   kind：download（下载与更新）| other（其余），策略选「只留下载」时 other 被拦。 */
function khNotifyPush(title, body, kind){
  try{
    if(typeof khNotifyShow === 'function'){ khNotifyShow(title, body, kind || 'other'); return; }
    if(window.khNotify) window.khNotify.send(title, body, kind || 'other');
  }catch(e){}
}
/* 快捷键切片（1.7.91 #52）：按当前片单顺序上一部 / 下一部，儿童模式下只在允许列表内跳 */
function khStepMovie(dir){
  try{
    var all = allMovies();
    if(!all || !all.length || !state.movie) return;
    if(typeof khKidOn === 'function' && khKidOn()){
      all = all.filter(function(m){ return khKidAllows(m); });
    }
    var idx = -1;
    for(var i = 0; i < all.length; i++){
      if(all[i] && state.movie && all[i].id === state.movie.id){ idx = i; break; }
    }
    if(idx < 0) return;
    var t = all[idx + dir];
    if(!t){ toast(dir > 0 ? '已经是最后一部了' : '已经是第一部了'); return; }
    openPlayer(t);
  }catch(e){}
}
/* 置顶开关键（1.7.91 #48）：翻转本机设置并推给主进程 */
function khToggleTop(){
  try{
    var p = khPref();
    var next = p.top ? 0 : 1;
    setStore('kh_top', next);
    khPrefApply();
    if(typeof khB8Sync === 'function') khB8Sync();
    toast(next ? '窗口已置顶（总在最前）' : '已取消置顶');
  }catch(e){ toast('置顶切换失败'); }
}
/* 外部播放器（#109 / 1.7.86）：
   桌面 Electron → VLC / mpv / 系统默认播放器；
   设备端（HAP）→ 原生 openVideo（startAbility + video/*，交给系统视频应用），没有可用应用时如实提示。 */
function khOpenExternal(){
  if(!window.khExternal){ toast('当前环境不支持外部播放器'); return; }
  var url = khCurrentPlayUrl();
  if(!url){ toast('当前没有可打开的片源（hls 内存播放无直链）'); return; }
  var viaDevice = (typeof window.khExternal.play === 'function');
  var fn = viaDevice ? window.khExternal.play(url, 'video/*') : window.khExternal.open(url);
  fn.then(function(r){
    if(r && r.ok){
      toast(viaDevice ? '已交给系统视频应用打开（若没反应请在系统里选一个播放器）' : ('已用外部播放器打开' + (r.via ? '（' + r.via + '）' : '')));
    }
    else { toast('外部播放器拉起失败：' + ((r && r.reason) || '未找到可用播放器')); }
  }).catch(function(){ toast('外部播放器拉起失败'); });
}
/* ---------------- 跨仓搜片（parses 适配层）：搜索 → 线路 → 播放 ---------------- */
var whSrcSeq = 0;
function whSrcEsc(s){
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function whSrcSites(){
  if(typeof KH_SRC === 'undefined' || typeof whAllSites !== 'function') return [];
  var all = whAllSites() || [], out = [];
  for(var i = 0; i < all.length; i++) if(KH_SRC.isApiSite(all[i])) out.push(all[i]);
  return out;
}
function whSrcOutBox(){ return document.getElementById('whSrcOut'); }
function whSrcCopy(u){
  var ok = false;
  try{ if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(u); ok = true; } }catch(e){}
  if(!ok){
    var ta = document.createElement('textarea');
    ta.value = u; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try{ ok = document.execCommand('copy'); }catch(e2){}
    document.body.removeChild(ta);
  }
  toast(ok ? '播放地址已复制' : '复制失败，请手动选择地址');
}
function whSrcErrLine(st){
  if(!st || !st.errors || !st.errors.length) return '';
  var h = '<p class="platnote">失败站点：';
  for(var i = 0; i < st.errors.length && i < 6; i++) h += (i ? '　' : '') + whSrcEsc(st.errors[i].site) + '（' + whSrcEsc(st.errors[i].reason) + '）';
  return h + '</p>';
}
/* 跨仓搜片：按批 24 个站点依次查，可点「继续搜索」把剩下的站点查完 */
var whSrcState = { kw: '', all: [], off: 0, items: [], ok: 0, total: 0, fail: 0, errors: [], running: false };
function whSrcSearch(kw){
  whSrcState = { kw: kw, all: whSrcSites(), off: 0, items: [], ok: 0, total: 0, fail: 0, errors: [], running: false };
  whSrcRun(false);
}
function whSrcMore(){
  if(!whSrcState.kw || whSrcState.running) return;
  whSrcRun(true);
}
function whSrcRun(more){
  var box = whSrcOutBox();
  if(!box) return;
  if(typeof KH_SRC === 'undefined'){ box.innerHTML = '<p class="platnote">解析器脚本没有加载，无法跨仓搜片</p>'; return; }
  var s = whSrcState, all = s.all || [], total = all.length;
  if(!total){ box.innerHTML = '<p class="platnote">当前启用仓里没有带 api 的接口站</p>'; return; }
  if(s.off >= total){ toast('已经搜完全部 ' + total + ' 个接口站'); return; }
  var from = s.off, to = Math.min(total, from + 24), batch = all.slice(from, to);
  var seq = ++whSrcSeq;
  s.running = true;
  if(!more){
    box.innerHTML = '<p class="platnote">正在向第 1–' + to + ' 个（共 ' + total + ' 个）接口站搜索「' + whSrcEsc(s.kw) + '」…</p>';
  } else {
    var tip = document.getElementById('whSrcMoreTip');
    if(tip) tip.textContent = '正在搜第 ' + (from + 1) + '–' + to + ' 个站点…';
  }
  KH_SRC.aggSearch(batch, s.kw, null, { conc: 6 }).then(function(st){
    if(seq !== whSrcSeq) return;
    s.running = false;
    s.off = to;
    s.items = s.items.concat(st.items || []);
    s.ok += st.ok || 0;
    s.total += st.total || 0;
    s.fail += st.fail || 0;
    if(st.errors) s.errors = s.errors.concat(st.errors);
    whSrcPaint();
  }, function(e){
    if(seq !== whSrcSeq) return;
    s.running = false;
    box.innerHTML = '<p class="platnote">搜索出错：' + whSrcEsc(StringkhErrText(e)) + '</p>';
  });
}
function whSrcPaint(){
  var box = whSrcOutBox();
  if(!box) return;
  var s = whSrcState, left = (s.all.length || 0) - s.off;
  if(!s.items.length){
    box.innerHTML = '<div class="empty"><span class="ico">🔍</span>没有搜到「' + whSrcEsc(s.kw) + '」' +
      (s.fail ? '（' + s.fail + ' 个站点请求失败）' : '') +
      (left > 0 ? '，还有 ' + left + ' 个站点没查，可以点下面的按钮继续' : '，换个片名或换个仓试试') +
      '</div>' + whSrcErrLine(s);
  } else {
    var h = '<p class="platnote">共 ' + s.items.length + ' 条，来自 ' + s.ok + ' / ' + s.total + ' 个站点' +
      (s.fail ? '（' + s.fail + ' 个失败）' : '') + (left > 0 ? '；已查 ' + s.off + ' / ' + s.all.length + ' 个接口站' : '') + '</p>';
    var n = Math.min(s.items.length, 60);
    for(var i = 0; i < n; i++){
      var it = s.items[i];
      h += '<div class="whsrc-card" style="display:flex;gap:12px;align-items:center;padding:10px 12px;margin-bottom:8px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)">' +
        '<div style="width:44px;height:62px;border-radius:6px;overflow:hidden;flex:0 0 auto;display:flex;align-items:center;justify-content:center;background:#222a3d;color:#8f9bb3;font-size:16px">' +
        (it.pic ? '<img src="' + whSrcEsc(it.pic) + '" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover" onerror="this.style.display=\'none\'">' : whSrcEsc((it.name || '片').slice(0, 1))) +
        '</div>' +
        '<div style="flex:1 1 auto;min-width:0"><div style="font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + whSrcEsc(it.name) + '</div>' +
        '<div style="font-size:12px;color:#8f9bb3;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + whSrcEsc(it.siteName) +
        (it.remarks ? ' · ' + whSrcEsc(it.remarks) : '') + '</div>' +
        '<div class="whsrc-lines" hidden style="margin-top:8px"></div></div>' +
        '<button class="siteopen" data-act="wh-src-open" data-api="' + whSrcEsc(it.siteApi) + '" data-id="' + whSrcEsc(it.id) + '">线路</button>' +
        '</div>';
    }
    if(s.items.length > n) h += '<p class="platnote">共 ' + s.items.length + ' 条，先列前 ' + n + ' 条</p>';
    box.innerHTML = h + whSrcErrLine(s);
  }
  if(left > 0){
    box.insertAdjacentHTML('beforeend', '<div id="whSrcMoreWrap" style="margin:10px 0"><p id="whSrcMoreTip" class="platnote">还剩 ' + left + ' 个接口站没查</p>' +
      '<button class="mini" data-act="wh-src-more">继续搜索下一批（' + left + ' 个站点）</button></div>');
  }
}
function whSrcOpen(node){
  if(typeof KH_SRC === 'undefined'){ toast('解析器没有加载'); return; }
  var api = node.getAttribute('data-api') || '';
  var vid = node.getAttribute('data-id') || '';
  if(!api || !vid){ toast('这条结果缺少接口信息，无法拉线路'); return; }
  var card = node.closest ? node.closest('.whsrc-card') : node.parentNode;
  var box = card ? card.querySelector('.whsrc-lines') : null;
  if(!box) return;
  if(box.getAttribute('data-loaded') === '1'){ box.hidden = !box.hidden; return; }
  box.hidden = false;
  box.innerHTML = '<p class="platnote">正在拉取线路…</p>';
  /* 1.7.82：线路拉取必须带上该站点自己的 header（以前只传 api/type，
     需要 UA/Referer 的站连详情都拉不回来），并记住站点信息供播放层补头。 */
  var _site = null;
  var _all = whSrcState.all || [];
  for(var _si = 0; _si < _all.length; _si++){
    if(String(_all[_si].api || '') === api){ _site = _all[_si]; break; }
  }
  KH_SRC.detail(_site || { name: '仓站', url: '', api: api, type: 1 }, vid).then(function(r){
    var v = r && r.items && r.items[0];
    if(!v){ box.innerHTML = '<p class="platnote">该站点没有返回这条片的详情</p>'; return; }
    var plays = KH_SRC.parsePlayUrls(v.playUrl, v.playFrom);
    if(!plays.length){ box.innerHTML = '<p class="platnote">该站点详情里没有可直接播放的地址（可能只提供网页播放）</p>'; return; }
    var _hd = (_site && _site.header) ? _site.header : '';
    var _hdObj = null;
    if(_hd){
      try{ _hdObj = (typeof _hd === 'string') ? JSON.parse(_hd) : _hd; }catch(e){ _hdObj = null; }
    }
    var _hdAttr = (_hdObj && Object.keys(_hdObj).length) ? whSrcEsc(JSON.stringify(_hdObj)) : '';
    var h = '<div style="display:flex;flex-wrap:wrap;gap:6px">';
    var n = Math.min(plays.length, 60);
    for(var i = 0; i < n; i++){
      h += '<span style="display:inline-flex;align-items:center;gap:2px">' +
        '<button class="mini" data-act="wh-src-play" data-url="' + whSrcEsc(plays[i].url) +
        '" data-title="' + whSrcEsc(plays[i].title + (plays[i].from ? ' · ' + plays[i].from : '')) +
        '"' + (_hdAttr ? ' data-hdr="' + _hdAttr + '"' : '') + ' title="' +
        whSrcEsc(plays[i].from + ' · ' + plays[i].title + '（用内置播放器打开）') + '">▶ ' + whSrcEsc(plays[i].title) + '</button>' +
        '<button class="mini" data-act="wh-src-ext" data-url="' + whSrcEsc(plays[i].url) + '" title="用外部播放器打开">🖥</button>' +
        '<button class="mini" data-act="wh-src-copy" data-url="' + whSrcEsc(plays[i].url) + '" title="复制播放地址">⧉</button>' +
        '</span>';
    }
    h += '</div>';
    if(plays.length > n) h += '<p class="platnote">共 ' + plays.length + ' 集，先列前 ' + n + ' 集</p>';
    box.innerHTML = h;
    box.setAttribute('data-loaded', '1');
  }, function(e){
    box.innerHTML = '<p class="platnote">线路拉取失败：' + whSrcEsc(StringkhErrText(e)) + '</p>';
  });
}
/* 搜片框回车直接搜 */
document.addEventListener('keydown', function(ev){
  if(!ev || ev.key !== 'Enter') return;
  var t = ev.target;
  if(t && t.id === 'whSrcKw'){
    ev.preventDefault();
    var b = document.querySelector('[data-act="wh-src-go"]');
    if(b) b.click();
  }
});
/* ---------------- 网络代理（1.7.82） ---------------- */
function khProxyShow(){
  var el = document.getElementById('khProxyNow');
  if(!el || !window.khProxy) return;
  window.khProxy.get().then(function(r){
    el.textContent = (r && r.ok && r.proxy) ? r.proxy : '（没读到系统代理设置）';
  }).catch(function(){ el.textContent = '（读取失败）'; });
}
function khSaveProxy(){
  if(!window.khProxy){ toast('当前环境不支持设置代理'); return; }
  var mEl = document.getElementById('khProxyModeSel');
  var sEl = document.getElementById('khProxyServer');
  var mode = mEl ? String(mEl.value || 'system') : 'system';
  var server = sEl ? String(sEl.value || '').trim() : '';
  if(mode === 'manual' && !server){ toast('选「手动代理」时要填地址，例如 127.0.0.1:7890'); try{ sEl && sEl.focus(); }catch(e){} return; }
  window.khProxy.set({ mode: mode, server: server }).then(function(r){
    if(!r || !r.ok){ toast('保存失败：' + ((r && r.reason) || '未知原因')); return; }
    setStore('kh_proxy', { mode: mode, server: server });
    toast(mode === 'manual' ? ('已切到手动代理：' + server) : (mode === 'none' ? '已切到直连（不走系统代理）' : '已跟随系统代理'));
    setTimeout(khProxyShow, 200);
  }).catch(function(e){ toast('保存失败：' + khErrText(e)); });
}

/* 影视仓线路 → 内置播放器（1.7.82 / 1.7.85 强化）。
   1.7.85：过去只把 hdr 塞进 sources[].headers，但原生 <video>/hls 分片不会带这些头，
   导致防盗链站 403。现在把请求头按 host 下发到主进程 webRequest 出口统一注入，
   m3u8 主清单与分片都能带上 Referer/UA。 */
function khApplyPlayHeaders(url, hdr){
  try{
    if(!window.khPlayHdr || typeof window.khPlayHdr.set !== 'function') return; /* 网页/HAP 无此桥 */
    var u = new URL(url);
    var host = u.host.toLowerCase();
    var referer = (u.protocol + '//' + u.host + '/');
    var ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
    var extra = null;
    if(hdr && typeof hdr === 'object'){
      for(var k in hdr){
        if(!Object.prototype.hasOwnProperty.call(hdr, k)) continue;
        var v = String(hdr[k] || '').trim();
        if(!v) continue;
        var lk = k.toLowerCase();
        if(lk === 'referer') referer = v;
        else if(lk === 'user-agent') ua = v;
        else { extra = extra || {}; extra[k] = v.slice(0, 300); }
      }
    }
    window.khPlayHdr.set({ host: host, referer: referer, ua: ua, headers: extra });
  }catch(e){ /* 下发失败不影响播放流程 */ }
}
function khPlayUrlInApp(url, title, hdr){
  try{
    khApplyPlayHeaders(url, hdr);
    var m = {
      id: 'whsrc_' + Date.now(), custom: true,
      title: title || '仓内线路', subtitle: String(url).slice(0, 42),
      year: (new Date()).getFullYear(), rating: 0, category: '仓内', tags: ['影视仓'],
      desc: '正在播放影视仓里的线路；若提示 403 / 无法播放，多为该站要求 Referer 或 UA，播放层已按站点配置自动补。',
      cast: '—', color: '#2A3550', accent: '#5B7BC4',
      sources: [{ label: '仓内线路', url: url, headers: hdr || null }]
    };
    if(typeof openPlayer === 'function') openPlayer(m);
    else whSrcCopy(url);
  }catch(e){ toast('打开失败：' + khErrText(e)); }
}
/* ---------------- 本机视频（1.7.82）：选择文件后直接进内置播放器 ----------------
   以前只能播网络地址，客户最常见的抱怨是「我硬盘里的片子放不进来看」。
   只做选文件 + file:// 地址，不注册系统文件关联（不改用户默认程序）。 */
/* 本机文件目录白名单（台账 #161 / 清单 62）：
   只在授权目录内可播。白名单为空时，用户亲手选中的文件所在目录自动授权并提示，
   之后可在「设置 › 安全与权限」撤销 —— 既不挡住正常使用，也不会让任意路径任意可读。 */
/* 设备端选择器回传的路径常是 "docs/storage/Users/..." 或 "file://docs/..."——
   没有前导斜杠时白名单会判成"不是绝对路径"直接拒绝（真机实测：同目录 bad.mp4 能进、
   test.mp4 被拒）。这里统一归一成绝对路径再进白名单判断。 */
function khLocalPathAbs(p){
  var s = String(p == null ? '' : p).trim();
  s = s.replace(/^file:\/\//i, '').replace(/^docs:\/\//i, '/docs/').replace(/^docs:\//i, '/docs/');
  s = s.replace(/\\/g, '/');
  if(!s) return s;
  if(s.charAt(0) !== '/' && !/^[A-Za-z]:\//.test(s)) s = '/' + s;
  return s;
}
function khEnsureLocalAllowed(p){
  if(!window.KHP2) return { ok: true };
  var abs = khLocalPathAbs(p) || p;
  var c = khP2Cfg();
  /* 旧版本可能已把 "docs/storage/..." 这种非绝对目录存进白名单，一起归一后再比对，
     免得修好路径反而被历史记录挡住。 */
  var knownDirs = (c.localDirs || []).map(function(d){ return khLocalPathAbs(d) || d; });
  var r = KHP2.pathAllowed(abs, knownDirs);
  if(r.ok) return r;
  var dirs = knownDirs.slice();
  if(!dirs.length){
    var np = KHP2.normPath(abs);
    var cut = np.lastIndexOf('/');
    if(cut > 0){
      var dir = KHP2.normPath(np.slice(0, cut));
      dirs.push(dir);
      khP2CfgSave({ localDirs: dirs });
      toast('已自动授权本机目录（设置 › 安全与权限 可撤销）：' + dir);
      return { ok: true, auto: true, dir: dir };
    }
    return { ok: false, reason: '无法确定文件所在目录' };
  }
  return r;
}
function khOpenLocalVideo(){
  if(!window.khLocalFile || typeof window.khLocalFile.pick !== 'function'){
    toast('当前环境不支持打开本机文件（仅桌面 Electron 版可用）');
    return;
  }
  window.khLocalFile.pick().then(function(r){
    if(!r || !r.ok){
      if(r && r.canceled) return;
      toast('打开失败：' + ((r && r.reason) || '未知原因'));
      return;
    }
    var gate = khEnsureLocalAllowed(r.path || r.url || '');
    if(!gate.ok){
      toast('已拒绝播放：' + (gate.reason || '不在已授权目录内') + '。到「设置 › 安全与权限」授权目录后再试');
      return;
    }
    khPlayLocalFile(r);
  }).catch(function(e){ toast('打开失败：' + khErrText(e)); });
}
/* 设备端文件管理器的选择结果给的是 file://docs/storage/Users/... 这种「逻辑地址」，
   它对应真实路径 /storage/media/<uid>/local/files/...。WebView 拿 file://docs/... 去加载
   必然报 MEDIA_ERR_SRC_NOT_SUPPORTED（真机实测 code 4）。这里换成真实 file:// 地址。 */
function khLocalFileUrl(f){
  var rawUrl = String((f && f.url) || '');
  var rawPath = String((f && f.path) || '') || rawUrl;
  if(!/^(file:\/\/docs\/|docs:)/i.test(rawPath) && !/^file:\/\/docs\//i.test(rawUrl)) return rawUrl;
  var abs = khLocalPathAbs(rawPath);
  var real = abs.replace(/^\/docs\/storage\/Users\//i, '/storage/media/100/local/files/');
  if(real === abs) return rawUrl;          /* 没匹配到已知映射就保持原样，不乱改 */
  return 'file://' + real;                  /* abs 以 / 开头，拼出 file:///storage/... */
}
function khPlayLocalFile(f){
  try{
    var playUrl = khLocalFileUrl(f);
    var m = {
      id: 'local_' + String(f.name || Date.now()), custom: true,
      title: f.name || '本机视频', subtitle: '', year: (new Date()).getFullYear(), rating: 0,
      category: '本机', tags: ['本机文件'],
      desc: '正在播放本机文件：' + String(f.path || ''),
      cast: '—', color: '#2A3550', accent: '#5B7BC4',
      sources: [{ label: '本机文件', url: playUrl, local: true }]
    };
    if(typeof openPlayer === 'function') openPlayer(m);
    toast('已打开本机文件：' + (f.name || ''));
  }catch(e){ toast('播放失败：' + khErrText(e)); }
}
/* ---------------- 本地媒体库扫描 + 海报墙（1.7.111-A） ----------------
   选文件夹递归扫视频，按相对目录分组入库（kh_vod_res），封面读本地 poster/folder/同名图。
   入库后首页 / 资源页的海报墙自动呈现；纯本机，不上传。 */
function khScanLibrary(){
  if(!window.khLocalFile || typeof window.khLocalFile.scanDir !== 'function'){
    toast('当前环境不支持扫描媒体库（仅桌面 Electron 版可用）'); return;
  }
  toast('正在选择媒体库文件夹…');
  window.khLocalFile.scanDir().then(function(r){
    if(!r || !r.ok){ if(r && r.canceled) return; toast('扫描失败：' + ((r && r.reason) || '未知原因')); return; }
    var res = getStore('kh_vod_res', []); if(!Array.isArray(res)) res = [];
    var have = {}; for(var i=0;i<res.length;i++){ var s=(res[i].sources||[])[0]; if(s&&s.url) have[s.url]=1; }
    var added = 0;
    for(var j=0;j<r.items.length;j++){
      var it = r.items[j];
      if(have[it.url]) continue;
      var gate = (typeof khEnsureLocalAllowed==='function') ? khEnsureLocalAllowed(it.path) : {ok:true};
      if(!gate.ok) continue;
      res.push({
        id: 'lib_' + it.group.replace(/[^\w\u4e00-\u9fa5]+/g,'_') + '_' + it.name.replace(/[^\w\u4e00-\u9fa5]+/g,'_'),
        title: it.name, subtitle: it.ext.toUpperCase() + ' · ' + khDlFmt(it.size), year: (new Date()).getFullYear(),
        rating: 0, category: '本机', tags: ['媒体库', it.group], group: it.group, cover: it.cover || '',
        desc: '本机媒体库：' + it.path, cast: '—', color: '#2A3550', accent: '#5B7BC4',
        custom: false, own: true, lib: true,
        sources: [{ label: '本机文件', url: it.url, local: true }]
      });
      have[it.url] = 1; added++;
    }
    khSaveResList(res);
    try{ if(typeof posterCache!=='undefined') posterCache = {}; }catch(e){}
    toast('媒体库已入库 ' + added + ' 部（共扫到 ' + r.count + '）· ' + r.dir);
    render();
  }).catch(function(e){ toast('扫描失败：' + khErrText(e)); });
}
/* ---------------- 局域网收文件（1.7.114-F12） ----------------
   设备端起本机 HTTP 上传页；同 Wi-Fi 手机浏览器打开页面直传。
   收到的文件落沙箱 uploads 目录，回推文件名/大小；前端仅提示，入库由「扫描媒体库」统一做。 */
var khUploadStop = null;
var khUploadCount = 0;
function khStartUpload(){
  if(!window.khUpload || typeof window.khUpload.start !== 'function'){
    toast('当前环境不支持局域网收文件（仅设备端可用）'); return;
  }
  toast('正在开启本机收文件服务…');
  window.khUpload.start().then(function(r){
    if(!r || !r.ok){ toast('开启失败：' + ((r && r.reason) || '未知原因')); return; }
    khUploadCount = 0;
    if(khUploadStop){ khUploadStop(); khUploadStop = null; }
    khUploadStop = window.khUpload.onReceive(function(ev){
      khUploadCount++;
      var sz = (ev.size && typeof khDlFmt === 'function') ? ' · ' + khDlFmt(ev.size) : '';
      toast('已收到：' + (ev.name || '文件') + sz + '（本轮 ' + khUploadCount + ' 个）');
    });
    toast('手机浏览器打开：' + (r.url || ('http://' + r.ip + ':' + r.port)));
  }).catch(function(e){ toast('开启失败：' + khErrText(e)); });
}
/* 按文件夹/剧季分组的海报墙（媒体库视图用） */
function khLibraryHtml(){
  var libs = getRes().filter(function(m){ return m.lib; });
  if(!libs.length) return '<div class="empty"><span class="ico">📁</span>还没有扫描媒体库。点上方「扫描媒体库」选一个文件夹。</div>';
  var groups = {}, order = [];
  for(var i=0;i<libs.length;i++){ var g = libs[i].group || '根目录'; if(!groups[g]){ groups[g]=[]; order.push(g); } groups[g].push(libs[i]); }
  var h = '';
  for(var k=0;k<order.length;k++){
    var g = order[k];
    h += '<div class="section-head"><h2>📁 ' + esc(g) + '</h2><span>' + groups[g].length + ' 部</span></div>' + cardsHtml(groups[g], true);
  }
  return h;
}
/* ---------------- 本机观看统计周报（1.7.111-C） ----------------
   纯本机：基于历史时间戳 / 收藏 / 进度 / 播放日志统计，不上传。 */
function khShowStats(){
  var now = Date.now(), DAY = 86400000;
  var at = (typeof khHistAt === 'function') ? khHistAt() : {};
  var days = [0,0,0,0,0,0,0], week = 0, cats = {};
  for(var id in at){
    var dt = now - (at[id] || 0);
    if(dt < 7 * DAY){ week++; var di = Math.floor(dt / DAY); if(di >= 0 && di < 7) days[6 - di]++; }
    var m = (typeof findMovie === 'function') ? findMovie(id) : null;
    if(m && m.category){ cats[m.category] = (cats[m.category] || 0) + 1; }
  }
  var fails = 0;
  try{ var lg = getStore('kh_play_log', []); for(var i=0;i<lg.length;i++){ if(now - (lg[i].at || 0) < 7 * DAY) fails++; } }catch(e){}
  var favN = (typeof getFav === 'function') ? getFav().length : 0;
  var libN = getRes().filter(function(x){ return x.lib; }).length;
  var progN = Object.keys((typeof getProgress === 'function') ? getProgress() : {}).length;
  var max = Math.max.apply(null, days.concat([1]));
  var labels = []; for(var d = 6; d >= 0; d--){ var dd = new Date(now - d * DAY); labels.push((dd.getMonth()+1) + '/' + dd.getDate()); }
  var bars = '';
  for(var b = 0; b < 7; b++){
    var hgt = Math.round(days[b] / max * 60);
    bars += '<div style="flex:1;text-align:center"><div style="height:64px;display:flex;align-items:flex-end;justify-content:center"><div style="width:60%;height:' + Math.max(2,hgt) + 'px;background:#e8542f;border-radius:3px"></div></div><div style="font-size:11px;color:#9aa6bd;margin-top:4px">' + labels[b] + '</div><div style="font-size:11px;color:#cfd6e4">' + days[b] + '</div></div>';
  }
  var catArr = Object.keys(cats).map(function(k){ return [k, cats[k]]; }).sort(function(a,b){ return b[1]-a[1]; }).slice(0,5);
  var catHtml = catArr.length ? catArr.map(function(c){ return esc(c[0]) + ' ' + c[1]; }).join(' · ') : '暂无';
  var ov = document.createElement('div');
  ov.id = '__kh_stats';
  ov.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(6,9,16,.86);display:flex;align-items:center;justify-content:center;padding:20px';
  ov.innerHTML = '<div style="width:min(560px,94vw);background:#141a28;border:1px solid #2a3348;border-radius:14px;padding:22px;color:#cfd6e4">' +
    '<div style="font-size:17px;font-weight:700;color:#fff;margin-bottom:14px">📊 本机观看周报（近 7 天）</div>' +
    '<div style="display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap">' +
      '<div style="flex:1;min-width:90px;background:#1b2233;border-radius:10px;padding:12px;text-align:center"><div style="font-size:22px;font-weight:700;color:#fff">' + week + '</div><div style="font-size:12px;color:#9aa6bd">观看次数</div></div>' +
      '<div style="flex:1;min-width:90px;background:#1b2233;border-radius:10px;padding:12px;text-align:center"><div style="font-size:22px;font-weight:700;color:#fff">' + libN + '</div><div style="font-size:12px;color:#9aa6bd">媒体库</div></div>' +
      '<div style="flex:1;min-width:90px;background:#1b2233;border-radius:10px;padding:12px;text-align:center"><div style="font-size:22px;font-weight:700;color:#fff">' + favN + '</div><div style="font-size:12px;color:#9aa6bd">收藏</div></div>' +
      '<div style="flex:1;min-width:90px;background:#1b2233;border-radius:10px;padding:12px;text-align:center"><div style="font-size:22px;font-weight:700;color:#fff">' + fails + '</div><div style="font-size:12px;color:#9aa6bd">播放失败</div></div>' +
    '</div>' +
    '<div style="display:flex;gap:4px;margin-bottom:14px">' + bars + '</div>' +
    '<div style="font-size:13px;margin-bottom:6px">分类偏好：' + catHtml + '</div>' +
    '<div style="font-size:12px;color:#9aa6bd;margin-bottom:16px">续播进度 ' + progN + ' 条 · 全部数据仅存本机，不上传。</div>' +
    '<div style="text-align:right"><button id="__kh_stats_close" style="padding:9px 22px;border-radius:9px;border:0;background:#e8542f;color:#fff;font-weight:600;cursor:pointer">关闭</button></div>' +
  '</div>';
  document.body.appendChild(ov);
  document.getElementById('__kh_stats_close').onclick = function(){ if(ov.parentNode) ov.parentNode.removeChild(ov); };
}
/* ---------------- 私发订阅源分享（1.7.111-G，仅私发版） ----------------
   导出自建直链 + 影视仓为 JSON 供熟人导入；商店版不出现（保持纯净）。 */
function khShareExport(){
  if(window.KH_STORE){ toast('商店版不提供订阅源分享'); return; }
  var payload = { kind: 'honghub-share', v: 1, at: new Date().toISOString(),
    res: getRes().filter(function(x){ return !x.lib; }), wh: (typeof getWhList === 'function' ? getWhList() : []) };
  var text = JSON.stringify(payload, null, 2);
  if(window.khBackupFile && typeof window.khBackupFile.save === 'function'){
    window.khBackupFile.save({ text: text, name: '鸿汇影订阅源分享.json' }).then(function(r){
      toast(r && r.ok ? '已导出分享文件：' + (r.path || '') : '导出失败');
    }).catch(function(){ toast('导出失败'); });
  } else {
    try{ var blob = new Blob([text], { type: 'application/json' }); var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = '鸿汇影订阅源分享.json'; a.click(); toast('已导出分享文件'); }catch(e){ toast('导出失败'); }
  }
}
function khShareImport(){
  if(window.KH_STORE){ toast('商店版不提供订阅源导入'); return; }
  if(!window.khConfigFile || typeof window.khConfigFile.pick !== 'function'){ toast('当前环境不支持导入'); return; }
  window.khConfigFile.pick().then(function(r){
    if(!r || !r.ok){ if(r && r.canceled) return; toast('导入失败'); return; }
    var data; try{ data = JSON.parse(r.text); }catch(e){ toast('不是有效的分享文件'); return; }
    if(!data || data.kind !== 'honghub-share'){ toast('不是鸿汇影分享文件'); return; }
    var res = getStore('kh_vod_res', []); if(!Array.isArray(res)) res = [];
    var have = {}; for(var i=0;i<res.length;i++){ var s=(res[i].sources||[])[0]; if(s&&s.url) have[s.url]=1; }
    var added = 0; var incoming = data.res || [];
    for(var j=0;j<incoming.length;j++){ var it = incoming[j]; var u=(it.sources||[])[0]; if(!u||!u.url||have[u.url]) continue;
      it.id = it.id || ('sh_' + Date.now() + '_' + j); res.push(it); have[u.url]=1; added++; }
    khSaveResList(res);
    toast('已导入 ' + added + ' 条订阅源'); render();
  }).catch(function(e){ toast('导入失败：' + khErrText(e)); });
}
/* ---------------- 下载队列：设置页列表渲染 + 状态推送 ---------------- */
function khDlFmt(n){
  n = Number(n) || 0;
  if(n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if(n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if(n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function khDlStateText(s){
  var m = { queued: '排队中', downloading: '下载中', paused: '已暂停', done: '已完成', failed: '失败', canceled: '已取消' };
  return m[s] || s;
}
function khDlRender(view){
  var box = document.getElementById('dlList');
  if(!box || !window.khDl) return;
  if(!view){ window.khDl.list().then(function(v){ khDlRender(v); }).catch(function(){}); return; }
  var its = (view && view.items) || [];
  if(!its.length){ box.innerHTML = '<p class="platnote">队列是空的。粘贴直链点「加入队列」即可。</p>'; return; }
  var h = '';
  for(var i = 0; i < its.length; i++){
    var it = its[i];
    var pct = (it.size && it.received) ? Math.min(100, Math.round(it.received * 100 / it.size)) : 0;
    var col = it.state === 'done' ? '#2E9E5B' : it.state === 'failed' ? '#C0392B' : it.state === 'downloading' ? '#FF8A4C' : '#6C7893';
    h += '<div style="padding:10px 12px;margin-bottom:8px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)">' +
      '<div style="display:flex;gap:8px;align-items:center">' +
        '<div style="flex:1 1 auto;min-width:0">' +
          '<div style="font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + whSrcEsc(it.name) + '</div>' +
          '<div style="font-size:12px;color:#8f9bb3;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + khDlStateText(it.state) +
            (it.state === 'downloading' ? ' · ' + khDlFmt(it.speed) + '/s' : '') +
            ' · ' + khDlFmt(it.received) + (it.size ? ' / ' + khDlFmt(it.size) : '') +
            (it.tries ? ' · 已重试 ' + it.tries + ' 次' : '') +
            (it.err ? ' · ' + whSrcEsc(it.err) : '') + '</div>' +
        '</div>' +
        (it.state === 'downloading' || it.state === 'queued'
          ? '<button class="mini" data-act="dl-pause" data-id="' + it.id + '" title="暂停" aria-label="暂停「' + whSrcEsc(it.name) + '」">⏸</button>'
          : ((it.state === 'paused' || it.state === 'failed') ? '<button class="mini" data-act="dl-resume" data-id="' + it.id + '" title="继续 / 重试" aria-label="继续「' + whSrcEsc(it.name) + '」">▶</button>' : '')) +
        '<button class="mini" data-act="dl-remove" data-id="' + it.id + '" title="移除" aria-label="移除「' + whSrcEsc(it.name) + '」">✕</button>' +
      '</div>' +
      '<div style="height:4px;border-radius:2px;background:rgba(255,255,255,.08);margin-top:8px;overflow:hidden">' +
        '<div style="height:100%;width:' + pct + '%;background:' + col + ';transition:width .3s"></div></div>' +
      '</div>';
  }
  box.innerHTML = h + '<p class="platnote">共 ' + its.length + ' 条 · 保存目录：' + whSrcEsc(view.dir || '') +
    (view.limitKB ? ' · 限速 ' + view.limitKB + ' KB/s' : ' · 不限速') + ' · 并发 ' + view.conc + ' 路</p>';
  var cSel = document.getElementById('dlConc'), lSel = document.getElementById('dlLimit');
  if(cSel && view.conc) cSel.value = String(view.conc);
  if(lSel) lSel.value = String(view.limitKB || 0);
}
if(window.khDl && window.khDl.on){
  window.khDl.on(function(v){ try { if(state.view === 'settings') khDlRender(v); } catch(e){} });
}
/* ---------------- 中英切换：覆盖顶栏导航、播放器控制、设置页标题（其余中文兜底） ---------------- */
var KH_L10N = {
  en: {
    nav: { home:'Home', live:'Live', category:'Categories', fav:'Favorites', history:'History', url:'URL', sites:'Sites', resources:'Library', issues:'Diagnose', settings:'Settings', about:'About' },
    ctrl: {
      'live-prev':'Prev', 'live-next':'Next', 'live-fav':'Favorite', 'live-list':'Channels',
      back10:'«10s', fwd10:'10s»', rate:'Speed', fullscreen:'Fullscreen', pip:'PiP',
      quality:'Quality', subtitle:'Subtitles', audiotrack:'Audio', shot:'Snapshot', watchlater:'Watch later',
      'sub-translate':'Translate', downgrade:'Lower', fit:'Fit', watchsub:'Subscribe', external:'External'
    },
    h3: {
      '中枢地址':'Hub address', '定时关闭':'Sleep timer', '字号调节':'Font size',
      '版本与升级':'Version & updates', '显示与辅助':'Display & accessibility',
      '开发端下发记录':'Delivery log', '本机缓存与数据':'Local cache & data',
      '快捷键与操作':'Shortcuts', '恢复默认设置':'Reset settings',
      '这些频道需要可用线路才能恢复':'Channels need working streams',
      '编辑直播源':'Edit live source', '自己添加直播源':'Add live source',
      '点开就能看，官方网页版一键直达':'Open instantly via official web pages',
      '播放任意视频网址 / 打开任意影视网站':'Play any video URL / open any site',
      '按分类同步更新各大网站平台的影视资源':'Platform resources by category',
      '当前设备与开鸿系统兼容性':'Device & KaihongOS compatibility',
      '从一个 JSON 数据源实时同步影视资源':'Sync resources from a JSON source',
      '编辑网站':'Edit site', '添加自己的网站':'Add your own site',
      '编辑影视资源':'Edit resource', '添加影视资源':'Add resource',
      '片名同步检索':'Look up on platforms',
      '版本与服务状态':'Version & service status',
      '局域网访问口令':'LAN access passcode',
      '中枢地址（多机部署）':'Hub address (multi-device)',
      '开机自启':'Start on login',
      '兼容播放模式':'Compatibility mode', '响度均衡':'Loudness leveling', '投屏（DLNA）':'Cast (DLNA)',
      '运行期问题自动汇总':'Runtime issues auto-collected',
      '问题摘要自动上报':'Issue summaries auto-reported',
      '本次会话截图':'Session snapshots'
    },
    h2: {
      '内容直达':'Quick access', '红果短剧 · 打开即看':'Short dramas · open & play',
      '🏆 高分榜单':'Top rated', '分类片单':'By category', '⏰ 稍后再看':'Watch later',
      '⭐ 追剧订阅':'Subscriptions', '我的收藏':'Favorites', '观看历史':'History',
      '网址播放':'URL player', '我的网站':'My sites', '影视资源配置':'Resource settings',
      '内置资源分布':'Built-in resources', '我配置的资源':'My resources',
      '把影视资源同步到各大平台':'Look up title on platforms',
      '设置 · 本机中枢':'Settings · local hub', '关于「影视资源」':'About "Library"',
      '隐私政策 · 用户协议 · 免责声明':'Privacy · Terms · Disclaimer',
      '高频问题':'Top issues', '问题时间线':'Issue timeline',
      '搜索结果':'Search results',
      '诊断报告 / 导出内容（可长按复制）':'Diagnostics / export (long-press to copy)',
      '欢迎使用鸿汇影 · 首次运行声明':'Welcome to HongHub · first-run notice'
    },
    btn: {
      '▶ 立即播放':'▶ Play now', '浏览全部片单':'Browse all',
      '📺 看卫视直播':'📺 Live TV', '➕ 添加网址':'➕ Add URL',
      '🎬 点播片单':'🎬 Movies', '📺 电视直播':'📺 Live TV',
      '🌐 平台入口':'🌐 Platforms', '📦 全部资源':'📦 Library',
      '▶ 今日推荐 · 直接看':'▶ Top pick', '🔥 热播短剧榜':'🔥 Drama chart',
      '🏠 红果首页':'🏠 Home', '🔎 找剧AI · AI 全网搜':'🔎 AI search',
      '📦 添加自己的片源':'📦 Add your source', '▶ 播放视频':'▶ Play',
      '🌐 打开网站':'🌐 Open site', '⟳ 立即同步':'⟳ Sync now',
      '📥 粘贴导入第三方源':'📥 Paste import', '📥 批量导入':'📥 Batch import',
      '⟳ 探测自建站点是否可打开':'⟳ Probe sites', '同步到平台':'Search on platforms',
      '保存口令':'Save passcode', '清除':'Clear', '保存':'Save',
      '测试连接':'Test connection', '↩ 覆盖安装该版本':'↩ Reinstall version',
      '解除固定':'Unpin', '确定清空':'Confirm clear', '再想想':'Cancel',
      '取消':'Cancel', '✓ 保存':'✓ Save', '＋ 添加':'＋ Add', '＋ 加备用':'＋ Add backup',
      '📥 导出备份':'📥 Export backup', '📤 导入备份':'📤 Import backup', '🗑 清空':'🗑 Clear'
    },
    /* 1.7.80：主界面标题 / 按钮 / 空态 / 分类名 / 直播分组 / 面板文案，
       按「整段精确匹配」替换；含片名、计数、错误码的动态文案一律不翻，保持中文兜底。 */
    txt: {
      /* 面板标题 */
      '场景预设 · 一键切换':'Scene presets · one tap', '跨仓搜片':'Cross-warehouse search',
      '添加影视仓':'Add warehouse', '下载队列':'Download queue', '远程通知记录':'Remote notifications',
      '影视仓 · 多仓管理':'Warehouses · multi-source', '影视仓站点':'Warehouse sites',
      '远程配置 · 实时同步':'Remote config · live sync', '第三方平台官网入口':'Platform official sites',
      '问题中心 · 自动收集':'Issues · auto-collected', '云端问题单 · 中枢自动处理':'Cloud tickets · handled by hub',
      '远程收集':'Remote collection', '本机崩溃 / 异常':'Local crashes / errors',
      '平台影视资源 · 分类同步':'Platform resources · by category', '设备适配 · 版本状态':'Device & version status',
      '待补源频道':'Channels awaiting sources', '频道列表':'Channel list', '今日推荐':"Today's picks",
      '开源动画':'Open-source animation', '添加直播频道':'Add live channel',
      '内容直达':'Quick access', '红果短剧 · 打开即看':'Short dramas · open & play',
      '把影视资源同步到各大平台':'Look up titles on platforms', '内置资源分布':'Built-in resources',
      '我配置的资源':'My resources', '我添加的':'My additions', '我的收藏':'Favorites',
      '观看历史':'History', '我的网站':'My sites', '影视资源配置':'Resource settings',
      '网址播放':'URL player', '问题时间线':'Issue timeline', '高频问题':'Top issues',
      '分类片单':'By category', '🏆 高分榜单':'Top rated', '⏰ 稍后再看':'Watch later', '⭐ 追剧订阅':'Subscriptions',
      /* 分类 / 年份 */
      '全部':'All', '全部年份':'All years', '2010 以前':'Before 2010', '2020 及以后':'2020 & later',
      '电影':'Movies', '剧集':'Series', '综艺':'Variety', '动画':'Animation', '纪录片':'Documentaries', '短剧':'Short dramas',
      /* 直播分组 */
      '央视频道':'CCTV', '卫视频道':'Satellite', '影视剧场':'Movie channels', '新闻资讯':'News',
      '体育竞技':'Sports', '少儿动画':'Kids', '音乐娱乐':'Music', '纪录科教':'Docs & science',
      '财经生活':'Business & life', '中国港澳台地区':'HK / Macau / Taiwan', '网络直播':'Web live',
      /* 按钮 */
      '＋ 添加仓':'＋ Add warehouse', '⟳ 刷新全部启用仓':'⟳ Refresh all', '📥 导入到影视仓':'📥 Import to warehouse',
      '📂 选择本机配置文件':'📂 Pick local config file',
      '🔍 跨仓搜片':'🔍 Search all', '↺ 重新应用当前档':'↺ Re-apply preset', '⟳ 立即同步':'⟳ Sync now',
      '⟳ 实时巡检平台入口':'⟳ Probe platforms', '⟳ 巡检片源（本机连通性）':'⟳ Probe sources',
      '⟳ 探测自建站点是否可打开':'⟳ Probe sites', '⟳ 立即检查更新':'⟳ Check for updates',
      '⟳ 立即更新源清单':'⟳ Update source list', '⚡ 立即安装 / 重试':'⚡ Install / retry',
      '↩ 覆盖安装该版本':'↩ Reinstall version', '📋 复制诊断报告':'📋 Copy diagnostics',
      '📄 导出报告 .txt':'📄 Export report .txt', '📥 导出 JSON':'📥 Export JSON', '🗑 清空记录':'🗑 Clear log',
      '◉ 自动收集已开启':'◉ Auto-collect on', '○ 开启自动同步（每 10 分钟）':'○ Auto-sync (every 10 min)',
      '⚠ 需浏览器 / 海外':'⚠ Browser / overseas', '✓ 可直接打开':'✓ Opens directly',
      '📊 按 7 天可播率排序':'📊 Sort by 7-day uptime', '显示全部（含海外 / 只读项目页）':'Show all (overseas / read-only)',
      '重置健康记录':'Reset health log', '填入示例':'Fill example', '清空自建':'Clear custom',
      '恢复默认设置':'Reset settings', '导出备份':'Export backup', '导入备份':'Import backup',
      '导出 M3U':'Export M3U', '导入 M3U':'Import M3U', '测试连接':'Test connection',
      '保存':'Save', '打开':'Open', '浏览全部片单':'Browse all', '＋ 添加':'＋ Add', '＋ 加备用':'＋ Add backup',
      '＋ 加入队列':'＋ Add to queue', '▶ 播放':'▶ Play', '▶ 立即播放':'▶ Play now',
      '🌐 平台入口':'🌐 Platforms', '🎬 点播片单':'🎬 Movies', '📺 电视直播':'📺 Live TV',
      '📦 全部资源':'📦 Library', '🏠 红果首页':'🏠 Home', '🔥 热播短剧榜':'🔥 Drama chart',
      '🔎 找剧AI · AI 全网搜':'🔎 AI search', '📥 批量导入':'📥 Batch import',
      '📥 粘贴导入第三方源':'📥 Paste import', '📥 导出备份':'📥 Export backup', '📤 导入备份':'📤 Import backup',
      '同步到平台':'Look up on platforms', '解除固定':'Unpin',
      /* 空态 / 说明 */
      '队列是空的。粘贴直链点「加入队列」即可。':'The queue is empty. Paste a direct link and hit "Add to queue".',
      '正在读取队列…':'Reading queue…',
      '当前环境没有主进程下载桥，离线下载只在桌面版可用；网页版 / 鸿蒙版不做本地文件落盘。':'No download bridge in this environment; offline downloads exist only in the desktop build.',
      '还没有收到过下发。新版客户端启动 5 秒后开始轮询，之后每 60 秒一次。':'No delivery yet. The client polls 5s after launch, then every 60s.',
      '播放进度、清单缓存只存本机；清理后云端清单会在下次同步时重新拉取。':'Progress and list cache stay local; the cloud list is refetched on the next sync after cleanup.',
      '最近 20 条远程发来的通知与执行结果，只存本机。':'The last 20 remote notifications and results, stored locally only.',
      '整体放大界面文字与控件，适合长辈或远距离观看；保存立即生效并记住。':'Scales UI text and controls for elders or viewing from a distance; saves immediately.',
      '从开始播放起计时，到点自动暂停，适合睡前看直播。':'Counts from playback start and auto-pauses on time — handy for bedtime live TV.',
      '批量导入网址（每行一条，自动用域名当名称；重复或格式不对的会跳过）：':'Batch import URLs (one per line, domain used as name; duplicates or bad formats are skipped):',
      '或粘贴第三方配置 JSON 直接导入（免跨域，立即可用）：':'Or paste a third-party JSON config to import directly (no CORS, ready to use):',
      '给内置频道加一条备用线路（仅本机保存；主源挂了会自动切到它）：':'Add a backup line to a built-in channel (local only; auto-switches when the main source fails):',
      '本应用为本地自签名应用，内容由你自行提供，内置能力如下：':'This app is locally self-signed; you supply the content. Built-in capabilities:',
      '签名类型：本地自签名（release，无设备绑定），仅供学习与个人使用。':'Signing: local self-signed (release, no device binding), for study and personal use only.',
      '应用自带菜单默认隐藏，按 Alt 可唤出；常用操作如下：':'The app menu is hidden by default — press Alt. Common actions:',
      '源修复与问题闭环由中枢自动完成，客户端只读展示结果。':'Source repair and issue closure are handled by the hub; the client only displays results.',
      /* 设置页的下拉选项与状态行（option 文本也走文本节点） */
      '30 分钟后自动停止':'Auto-stop after 30 min', '60 分钟后自动停止':'Auto-stop after 60 min',
      '90 分钟后自动停止':'Auto-stop after 90 min', '120 分钟后自动停止':'Auto-stop after 120 min',
      '标准播放（按设备自动）':'Standard (auto by device)', '响度均衡：关':'Loudness leveling: Off', '响度均衡：开':'Loudness leveling: On',
      '自动升级：关（手动点横幅）':'Auto-update: Off (use the banner)', '自动升级：开（下载+校验+进向导）':'Auto-update: On (download, verify, wizard)',
      '长辈模式（大字大按钮）：关':'Senior mode (big text & buttons): Off', '长辈模式：开':'Senior mode: On',
      '字幕字号：小':'Subtitle size: Small', '字幕字号：中（默认）':'Subtitle size: Medium (default)', '字幕字号：大':'Subtitle size: Large',
      '字幕位置：靠下':'Subtitle position: Low', '字幕位置：居中（默认）':'Subtitle position: Center (default)', '字幕位置：抬高':'Subtitle position: Raised',
      '＋ 新建「粘贴导入」仓':'＋ New "Paste import" warehouse',
      '给内置频道加一条备用线路':'Add a backup line to a built-in channel',
      '（仅本机保存；主源挂了会自动切到它）：':'(saved on this device only; auto-switches when the main source fails):',
      '批量导入网址':'Bulk import URLs',
      '（每行一条，自动用域名当名称；重复或格式不对的会跳过）：':'(one per line, the domain is used as the name; duplicates and malformed lines are skipped):',
      '这些条目由中枢自动建单并自动换源复检；修复结果随清单热更新下发，客户端无需重装即可恢复。':'The hub opens tickets and re-checks swaps automatically; fixes arrive via hot list updates — no reinstall needed.'
    },
    placeholder: 'Search title / cast / tag'
  },
  zh: {
    nav: { home:'首页', live:'直播', category:'分类', fav:'收藏', history:'历史', url:'网址', sites:'网站', resources:'资源', issues:'🩺 诊断', settings:'⚙ 设置', about:'关于' },
    ctrl: {
      'live-prev':'▲ 上一台', 'live-next':'▼ 下一台', 'live-fav':'☆ 收藏', 'live-list':'▦ 频道',
      back10:'«10s', fwd10:'10s»', rate:'倍速', fullscreen:'⛶ 全屏', pip:'🖼 画中画',
      quality:'🎚 自动', subtitle:'📝 字幕', audiotrack:'🎵 音轨', shot:'📷 截图', watchlater:'⏰ 稍后看',
      'sub-translate':'🌐 译', downgrade:'⬇ 降档', fit:'🖍 自适应', watchsub:'⭐ 追剧', external:'🖥 外播'
    },
    h3: {
      '中枢地址':'中枢地址', '定时关闭':'定时关闭', '字号调节':'字号调节',
      '版本与升级':'版本与升级', '显示与辅助':'显示与辅助',
      '开发端下发记录':'开发端下发记录', '本机缓存与数据':'本机缓存与数据',
      '快捷键与操作':'快捷键与操作', '恢复默认设置':'恢复默认设置',
      '这些频道需要可用线路才能恢复':'这些频道需要可用线路才能恢复',
      '编辑直播源':'编辑直播源', '自己添加直播源':'自己添加直播源',
      '点开就能看，官方网页版一键直达':'点开就能看，官方网页版一键直达',
      '播放任意视频网址 / 打开任意影视网站':'播放任意视频网址 / 打开任意影视网站',
      '按分类同步更新各大网站平台的影视资源':'按分类同步更新各大网站平台的影视资源',
      '当前设备与开鸿系统兼容性':'当前设备与开鸿系统兼容性',
      '从一个 JSON 数据源实时同步影视资源':'从一个 JSON 数据源实时同步影视资源',
      '编辑网站':'编辑网站', '添加自己的网站':'添加自己的网站',
      '编辑影视资源':'编辑影视资源', '添加影视资源':'添加影视资源',
      '片名同步检索':'片名同步检索',
      '版本与服务状态':'版本与服务状态',
      '局域网访问口令':'局域网访问口令',
      '中枢地址（多机部署）':'中枢地址（多机部署）',
      '开机自启':'开机自启',
      '兼容播放模式':'兼容播放模式', '响度均衡':'响度均衡', '投屏（DLNA）':'投屏（DLNA）',
      '运行期问题自动汇总':'运行期问题自动汇总',
      '问题摘要自动上报':'问题摘要自动上报',
      '本次会话截图':'本次会话截图'
    },
    h2: {
      '内容直达':'内容直达', '红果短剧 · 打开即看':'红果短剧 · 打开即看',
      '🏆 高分榜单':'🏆 高分榜单', '分类片单':'分类片单', '⏰ 稍后再看':'⏰ 稍后再看',
      '⭐ 追剧订阅':'⭐ 追剧订阅', '我的收藏':'我的收藏', '观看历史':'观看历史',
      '网址播放':'网址播放', '我的网站':'我的网站', '影视资源配置':'影视资源配置',
      '内置资源分布':'内置资源分布', '我配置的资源':'我配置的资源',
      '把影视资源同步到各大平台':'把影视资源同步到各大平台', '搜索结果':'搜索结果',
      '设置 · 本机中枢':'设置 · 本机中枢', '关于「影视资源」':'关于「影视资源」',
      '隐私政策 · 用户协议 · 免责声明':'隐私政策 · 用户协议 · 免责声明',
      '高频问题':'高频问题', '问题时间线':'问题时间线',
      '诊断报告 / 导出内容（可长按复制）':'诊断报告 / 导出内容（可长按复制）',
      '欢迎使用鸿汇影 · 首次运行声明':'欢迎使用鸿汇影 · 首次运行声明'
    },
    btn: {
      '▶ 立即播放':'▶ 立即播放', '浏览全部片单':'浏览全部片单',
      '📺 看卫视直播':'📺 看卫视直播', '➕ 添加网址':'➕ 添加网址',
      '🎬 点播片单':'🎬 点播片单', '📺 电视直播':'📺 电视直播',
      '🌐 平台入口':'🌐 平台入口', '📦 全部资源':'📦 全部资源',
      '▶ 今日推荐 · 直接看':'▶ 今日推荐 · 直接看', '🔥 热播短剧榜':'🔥 热播短剧榜',
      '🏠 红果首页':'🏠 红果首页', '🔎 找剧AI · AI 全网搜':'🔎 找剧AI · AI 全网搜',
      '📦 添加自己的片源':'📦 添加自己的片源', '▶ 播放视频':'▶ 播放视频',
      '🌐 打开网站':'🌐 打开网站', '⟳ 立即同步':'⟳ 立即同步',
      '📥 粘贴导入第三方源':'📥 粘贴导入第三方源', '📥 批量导入':'📥 批量导入',
      '⟳ 探测自建站点是否可打开':'⟳ 探测自建站点是否可打开', '同步到平台':'同步到平台',
      '保存口令':'保存口令', '清除':'清除', '保存':'保存',
      '测试连接':'测试连接', '↩ 覆盖安装该版本':'↩ 覆盖安装该版本',
      '解除固定':'解除固定', '确定清空':'确定清空', '再想想':'再想想',
      '取消':'取消', '✓ 保存':'✓ 保存', '＋ 添加':'＋ 添加', '＋ 加备用':'＋ 加备用',
      '📥 导出备份':'📥 导出备份', '📤 导入备份':'📤 导入备份', '🗑 清空':'🗑 清空'
    },
    /* 中文侧不放原文表：由英文表的译文反推（见 KH_L10N 定义后的反向构建） */
    txt: {},
    placeholder: '搜片名 / 演员 / 标签，输入即搜'
  }
};
/* 反向表：英文译文 → 中文原文。切回中文时把 txt 层换回中文，
   避免维护两份字典（同一译文撞车时取第一条）。 */
(function(){
  var en = KH_L10N.en.txt || {}, zh = KH_L10N.zh.txt || (KH_L10N.zh.txt = {});
  for(var k in en){
    if(!Object.prototype.hasOwnProperty.call(en, k)) continue;
    var v = en[k];
    if(!Object.prototype.hasOwnProperty.call(zh, v)) zh[v] = k;
  }
})();
function khApplyLang(){
  var lg = String(getStore('kh_lang', 'zh') || 'zh');
  var D = KH_L10N[lg] || KH_L10N.zh;
  /* 顶栏导航 */
  try{
    var navs = document.querySelectorAll('#nav button[data-view]');
    for(var i=0;i<navs.length;i++){
      var key = navs[i].getAttribute('data-view');
      if(D.nav[key]) navs[i].textContent = D.nav[key];
      /* 商店变体：隐藏在线内容入口（直播/网站平台），只留本机/资源/收藏/历史/问题/设置/关于 */
      if(window.KH_STORE && (key==='live' || key==='sites' || key==='category')) navs[i].style.display='none';
    }
  }catch(e){}
  /* 播放器控制条（保留原有图标语义） */
  try{
    var ctrls = document.querySelectorAll('.player-ctrl [data-ctrl]');
    for(var j=0;j<ctrls.length;j++){
      var ck = ctrls[j].getAttribute('data-ctrl');
      var cid = ctrls[j].id;
      /* 有运行态文案的按钮（清晰度档数 / 字幕条数 / 音轨名 / 倍速 / 画面比例 / 降档 / 追剧状态）不覆盖，
         避免把状态冲掉；英文模式保持中文兜底，比显示一句错误状态更安全 */
      if(cid === 'btnQuality' || cid === 'btnSubtitle' || cid === 'btnAudioTrack' ||
         cid === 'btnRate' || cid === 'btnFit' || cid === 'btnDown' || cid === 'btnWatchLater' || cid === 'btnWatchSub') {
        if(lg === 'en'){ if(cid === 'btnQuality' && /自动/.test(ctrls[j].textContent)) ctrls[j].textContent = '🎚 Auto'; }
        continue;
      }
      if(D.ctrl[ck]) ctrls[j].textContent = D.ctrl[ck];
    }
  }catch(e){}
  /* 设置页盒子标题（按中文原文映射，未覆盖的保持中文） */
  try{
    var hs = document.querySelectorAll('#main h3');
    for(var k=0;k<hs.length;k++){
      var zh = hs[k].getAttribute('data-zh');
      if(!zh){ zh = hs[k].textContent.trim(); hs[k].setAttribute('data-zh', zh); }
      if(D.h3[zh]) hs[k].textContent = D.h3[zh];
    }
  }catch(e){}
  /* 分区标题（按中文原文映射；含动态计数 / 关键词插值的标题未命中，保持中文兜底） */
  try{
    var h2s = document.querySelectorAll('#main h2');
    for(var q=0;q<h2s.length;q++){
      var zh2 = h2s[q].getAttribute('data-zh');
      if(!zh2){ zh2 = h2s[q].textContent.trim(); h2s[q].setAttribute('data-zh', zh2); }
      if(D.h2 && D.h2[zh2]) h2s[q].textContent = D.h2[zh2];
    }
  }catch(e){}
  /* 固定按钮 / chip / 小工具按钮（精确命中才替换；运行态与含动态内容的按钮保持原样） */
  try{
    var btns = document.querySelectorAll('#main .chip, #main .btn-primary, #main .btn-ghost, #main .qbtn');
    for(var b=0;b<btns.length;b++){
      var zb = btns[b].getAttribute('data-zh');
      if(!zb){ zb = btns[b].textContent.trim(); btns[b].setAttribute('data-zh', zb); }
      if(D.btn && D.btn[zb]) btns[b].textContent = D.btn[zb];
    }
  }catch(e){}
  /* 搜索框占位 */
  try{ if(els.search) els.search.setAttribute('placeholder', D.placeholder); }catch(e){}
  /* 全文案层（1.7.80）：主界面标题 / 按钮 / 空态 / 分类名 / option 选项，
     按整段精确匹配替换。这里走文本节点而不是选择器，所以动态渲染出来的区块
     （影视仓、跨仓搜片、下载队列、场景预设）只要文案在字典里就一并覆盖；
     含片名 / 计数 / 错误码的句子不命中字典，保持中文兜底，不会翻出半截。 */
  try{
    var dic = D.txt || {};
    var skip = /^(SCRIPT|STYLE|INPUT|TEXTAREA)$/;
    var walkTxt = function(node){
      for(var n = 0; n < node.childNodes.length; n++){
        var c = node.childNodes[n];
        if(c.nodeType === 3){
          var raw = c.nodeValue;
          var key = String(raw || '').replace(/\s+/g, ' ').trim();
          if(key && Object.prototype.hasOwnProperty.call(dic, key)) c.nodeValue = raw.replace(key, dic[key]);
        } else if(c.nodeType === 1 && !skip.test(c.tagName)){
          walkTxt(c);
        }
      }
    };
    var mainEl = (typeof els !== 'undefined' && els.main) || document.getElementById('main');
    if(mainEl) walkTxt(mainEl);
  }catch(e){}
}
/* ---------------- 搜索联想 + 搜索历史（本机，最多 8 条） ---------------- */
function khSearchHistGet(){ try{ return strArray('kh_search_hist'); }catch(e){ return []; } }
function khSearchHistPush(kw){
  kw = String(kw || '').trim();
  if(kw.length < 1) return;
  var h = khSearchHistGet().filter(function(x){ return x !== kw; });
  h.unshift(kw);
  setStore('kh_search_hist', h.slice(0, 8));
}
function khSuggestPanel(){
  var box = document.getElementById('khSuggest');
  if(!box){
    box = document.createElement('div'); box.id = 'khSuggest';
    box.setAttribute('style', 'position:fixed;z-index:4000;background:#1E2230;border:1px solid #2E3448;border-radius:10px;' +
      'box-shadow:0 12px 30px rgba(0,0,0,.45);max-height:320px;overflow:auto;display:none;min-width:280px;');
    document.body.appendChild(box);
  }
  return box;
}
/* 1.7.153 借鉴 #16：热词 + 全部片库联想 */
var KH_SG_HOT = { at: 0, list: [] };
var KH_SG_REM = { q: '', items: [], timer: null };
function khSuggestHotLoad(){
  if(Date.now() - KH_SG_HOT.at < 10 * 60 * 1000) return;
  var base = '';
  try{ base = (typeof khVodHubBase === 'function' ? khVodHubBase() : ''); }catch(e){}
  if(!base) return;
  KH_SG_HOT.at = Date.now();
  fetch(base + '/api/search/hot?n=8', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    if(!d || !Array.isArray(d.hot)) return;
    KH_SG_HOT.list = d.hot.map(function(x){ return typeof x === 'string' ? x : x.kw; }).filter(Boolean).slice(0, 8);
    if(els.search && document.activeElement === els.search && !String(els.search.value || '').trim()) khSuggestRender();
  }).catch(function(){ KH_SG_HOT.at = 0; });
}
function khSuggestRemote(q){
  if(typeof khLibAvailable !== 'function' || !khLibAvailable()) return;
  if(q === KH_SG_REM.q) return;
  KH_SG_REM.q = q; KH_SG_REM.items = [];
  KH_SG_REM.timer && clearTimeout(KH_SG_REM.timer);
  KH_SG_REM.timer = setTimeout(function(){
    var base = khVodHubBase();
    khVodPageFetch({ offset: 0, limit: 10, q: q }).then(function(d){
      if(KH_SG_REM.q !== q) return;
      if(String(els.search && els.search.value || '').trim().toLowerCase() !== q) return;
      var arr = Array.isArray(d && d.resources) ? d.resources : [];
      var out = [];
      for(var i=0;i<arr.length;i++){
        var it = khHubResToItem(arr[i], base);
        if(!it) continue;
        KH_LIB_BYID[it.id] = it;
        out.push({ label: it.title, kw: it.title, kind: 'movie', id: it.id,
          meta: ((it.year ? it.year + ' · ' : '') + (it.category || '') + ' · 全库') });
      }
      KH_SG_REM.items = out;
      if(els.search && document.activeElement === els.search) khSuggestRender();
    }).catch(function(){});
  }, 220);
}
function khSuggestRender(){
  var box = khSuggestPanel();
  var raw = String(els.search && els.search.value || '').trim();
  var q = raw.toLowerCase();
  var items = [];
  if(!q){
    /* 1.7.91 #53：儿童模式下不展示任何历史搜索词（家长记录不出现在小孩手里） */
    if(typeof khKidOn === 'function' && khKidOn()){ box.style.display = 'none'; return; }
    var hist = khSearchHistGet();
    items = hist.slice(0, 8).map(function(h){ return { label: h, kw: h, kind: 'hist' }; });
    khSuggestHotLoad();
    var hot = KH_SG_HOT.list || [];
    for(var hi=0; hi<hot.length && items.length<12; hi++){
      if(hist.indexOf(hot[hi]) >= 0) continue;
      items.push({ label: hot[hi], kw: hot[hi], kind: 'hot', meta: '热搜' });
    }
  } else {
    var all = allMovies();
    var cands = [], seen = {};
    for(var i=0;i<all.length && cands.length<6;i++){
      var m = all[i];
      var hay = (m.title + ' ' + (m.subtitle || '') + ' ' + (m.cast || '') + ' ' + (m.director || '') + ' ' + (m.tags || []).join(' ')).toLowerCase();
      if(hay.indexOf(q) >= 0 || (/^[a-z]{1,}$/.test(q) && pyInitials(m.title).indexOf(q) === 0)){
        var k0 = String(m.title || '').toLowerCase();
        if(seen[k0]) continue; seen[k0] = 1;
        cands.push({ label: m.title, kw: m.title, kind: 'movie', id: m.id, meta: m.year + ' · ' + m.category });
      }
    }
    khSuggestRemote(q);
    if(KH_SG_REM.q === q && KH_SG_REM.items && KH_SG_REM.items.length){
      for(var ri=0; ri<KH_SG_REM.items.length && cands.length<10; ri++){
        var rr = KH_SG_REM.items[ri];
        var rk = String(rr.label || '').toLowerCase();
        if(!rk || seen[rk]) continue;
        seen[rk] = 1; cands.push(rr);
      }
    }
    cands.push({ label: '搜索全部片库「' + raw + '」', kw: raw, kind: 'more', meta: (KH_SG_REM.q === q && KH_SG_REM.items && KH_SG_REM.items.length) ? '' : '搜索' });
    items = cands;
  }
  if(!items.length){ state.sgItems = []; box.style.display = 'none'; return; }
  state.sgItems = items;
  if(state.sgIndex < 0 || state.sgIndex >= items.length) state.sgIndex = 0;
  var head = (!q && khSearchHistGet().length) ? '<div class="sg-clear" data-kh-clearhist>🗑 清空搜索历史</div>' : '';
  box.innerHTML = head + items.map(function(it, i){
    var ic = it.kind === 'hist' ? '🕘 ' : (it.kind === 'hot' ? '🔥 ' : (it.kind === 'more' ? '🔎 ' : '🎬 '));
    return '<div class="sg-row' + (i === state.sgIndex ? ' sg-on' : '') + '" data-kh-sg="' + esc(it.kw) + '"' + (it.id ? ' data-kh-id="' + esc(it.id) + '"' : '') + (it.kind === 'more' ? ' data-kh-more="1"' : '') +
      '><span>' + ic + esc(it.label) + '</span>' +
      '<span style="color:var(--muted);font-size:12px;margin-left:8px;white-space:nowrap">' + esc(it.meta || '') + '</span></div>';
  }).join('');
  var r = els.search.getBoundingClientRect();
  box.style.left = Math.round(r.left) + 'px';
  box.style.top = Math.round(r.bottom + 6) + 'px';
  box.style.width = Math.round(r.width) + 'px';
  box.style.display = 'block';
}
/* 选中联想项：与鼠标点选同一套逻辑 */
function khSuggestPick(row){
  var kw = row.getAttribute('data-kh-sg');
  var id = row.getAttribute('data-kh-id');
  var box = khSuggestPanel();
  box.style.display = 'none';
  state.sgIndex = -1; state.sgItems = [];
  if(id){
    var m = findMovie(id);
    khSearchHistPush(kw);
    if(m){ els.search.value = m.title; state.keyword = m.title; openPlayer(m); return; }
  }
  els.search.value = kw;
  state.keyword = kw;
  state.view = 'search';
  khSearchHistPush(kw);
  render();
}
function khSuggestMove(dir){
  var items = state.sgItems || [];
  if(!items.length) return;
  state.sgIndex = (state.sgIndex + dir + items.length) % items.length;
  var box = khSuggestPanel();
  var rows = box.querySelectorAll('[data-kh-sg]');
  rows.forEach(function(r, i){ r.classList.toggle('sg-on', i === state.sgIndex); });
}
function khSuggestBind(){
  var box = khSuggestPanel();
  box.addEventListener('mousedown', function(e){
    var clear = e.target.closest && e.target.closest('[data-kh-clearhist]');
    if(clear){
      e.preventDefault();
      setStore('kh_search_hist', []);
      state.sgIndex = -1; state.sgItems = [];
      khSuggestRender();
      return;
    }
    var row = e.target.closest && e.target.closest('[data-kh-sg]');
    if(!row) return;
    e.preventDefault();
    khSuggestPick(row);
  });
  box.addEventListener('mousemove', function(e){
    var row = e.target.closest && e.target.closest('[data-kh-sg]');
    if(!row) return;
    var rows = box.querySelectorAll('[data-kh-sg]');
    var idx = Array.prototype.indexOf.call(rows, row);
    if(idx >= 0){ state.sgIndex = idx; rows.forEach(function(r, i){ r.classList.toggle('sg-on', i === idx); }); }
  });
  if(els.search){
    els.search.addEventListener('focus', function(){ setTimeout(khSuggestRender, 60); });
    els.search.addEventListener('blur', function(){ setTimeout(function(){ box.style.display = 'none'; }, 180); });
    els.search.addEventListener('input', function(){
      state.sgIndex = -1;
      if(!String(els.search.value || '').trim()){ KH_SG_REM.q = ''; KH_SG_REM.items = []; }
      setTimeout(khSuggestRender, 30);
    });
    els.search.addEventListener('keydown', function(e){
      var visible = box.style.display === 'block' && (state.sgItems || []).length;
      if(e.key === 'ArrowDown' && visible){ e.preventDefault(); khSuggestMove(1); return; }
      if(e.key === 'ArrowUp' && visible){ e.preventDefault(); khSuggestMove(-1); return; }
      if(e.key === 'Escape'){ box.style.display = 'none'; state.sgIndex = -1; return; }
      if(e.key === 'Enter'){
        var row = visible && state.sgIndex >= 0 ? box.querySelectorAll('[data-kh-sg]')[state.sgIndex] : null;
        if(row){ e.preventDefault(); khSuggestPick(row); return; }
        box.style.display = 'none';
        if(state.keyword && state.keyword.trim()) khSearchHistPush(state.keyword.trim());
      }
    });
  }
}

/* 自动提取反馈建议里新功能 → 立即刷新工具面板（平时由服务自动跑，这里只是可选手动触发） */
function khFeatureMine(){
  toast('🧠 正在自动提取反馈建议里的新功能…');
  khFetch('/api/features/mine', { method: 'POST', cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      var r = d.result || {};
      toast('✅ 自动添加 ' + ((r.added || []).length) + ' 项新功能（扫描 ' + (r.scannedTexts || 0) + ' 条反馈，无需人工复核）');
      return khFetch('/api/features', { cache: 'no-store' });
    })
    .then(function(r){ return r.json(); })
    .then(function(d){ if(d && Array.isArray(d.features)) window.__khLoadFeatures(d.features, d.version); })
    .catch(function(e){ toast('自动提取失败：' + khErrText(e)); });
}
function khFeatureBatch(which){
  khFetch('/api/batch', { cache: 'no-store' }).then(function(r){ return r.json(); })
    .then(function(d){
      var b = d.batch || {}, keys = Object.keys(b.archs || {});
      var parts = keys.map(function(a){
        var st = b.archs[a].status;
        return a + ':' + (st === 'ready' ? '原生包就绪' : st === 'unsupported' ? '已停支持' : '回退 x64');
      });
      toast((which === 'builtin:arch' ? '🖥️ 架构自适应：' : '📦 自动批量下发：') + parts.join(' · ') +
        ' · 开鸿 HAP ' + (b.hap ? ((b.hap.size || 0) + ' B') : '待出包') + ' · 功能 ' + ((b.features || {}).count || 0) + ' 项');
    })
    .catch(function(e){ toast('批量清单读取失败：' + khErrText(e)); });
}
function khFeaturePlayback(){
  var p = khPlayerProfile(), c = khHlsConfig(p);
  toast('▶️ 自适应播放：' + p.memTier + ' 内存档 / ' + p.arch + ' / ' + p.cores + ' 核 · 缓冲上限 ' +
    Math.round(c.maxBufferSize/1000000) + 'MB / ' + c.maxBufferLength + 's · 卡顿自动降码率与换源');
}
/* 自动下发 + 自动更新：启动与定时轮询自动比对版本、拉取最新功能 / 源清单 / 播放档位。
   任意设备 / 任意内存都拿到可用成品；低内存或未知设备自动保底免安装在线版。 */
/* ---------------- 设置页交互 ---------------- */
/* 1.7.175 设置页体验增强：搜索过滤（记住上次关键词）+ 本机缓存占用条。
   不改变原有设置项结构，只在渲染后的 DOM 上增量挂载，重绘时可重复调用。 */
function khEnhanceSettingsUi(){
  try{
    var main = (typeof els !== 'undefined' && els && els.main) ? els.main : document.getElementById('main');
    if(!main) return;
    var jump = main.querySelector('.set-jump');
    if(jump && !document.getElementById('khSetFilter')){
      var inp = document.createElement('input');
      inp.id = 'khSetFilter'; inp.type = 'search';
      inp.placeholder = '搜索设置项（如：更新 / 缓存 / 下载 / 口述）';
      inp.setAttribute('aria-label', '搜索设置项');
      inp.style.cssText = 'flex:1;min-width:160px;margin-left:8px;padding:6px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.14);background:#101728;color:#E7ECF5;font-size:13px';
      try{ inp.value = getStore('kh_set_filter', '') || ''; }catch(e0){}
      jump.appendChild(inp);
      var applyFilter = function(){
        var q = String(inp.value || '').trim().toLowerCase();
        try{ setStore('kh_set_filter', q); }catch(e1){}
        /* 1.7.176：改成组内按 .sitebox 逐块过滤。此前整组共享一段拼接文本，
           命中一个设置词就把该组 36 个设置块全露出来，搜索等于没筛。 */
        var groups = [], cur = null, loose = [];
        var kids = Array.prototype.slice.call(main.children || []);
        kids.forEach(function(n){
          if(!n || !n.classList || n === jump) return;
          if(n.classList.contains('section-head')){
            cur = { head:n, headText:(n.textContent || ''), nodes:[] };
            groups.push(cur);
          } else if(cur){
            cur.nodes.push(n);
          } else {
            loose.push(n);
          }
        });
        var matchText = function(t){ return !q || String(t || '').toLowerCase().indexOf(q) >= 0; };
        var setVis = function(el, vis){ if(el && el.style) el.style.display = vis ? '' : 'none'; };
        if(!groups.length){
          var boxes = main.querySelectorAll('.sitebox');
          for(var i = 0; i < boxes.length; i++) setVis(boxes[i], matchText(boxes[i].textContent));
          return;
        }
        groups.forEach(function(g){
          var headHit = matchText(g.headText);
          var anyVisible = false;
          g.nodes.forEach(function(n){
            if(!n || !n.style) return;
            var boxes = [];
            if(n.classList && n.classList.contains('sitebox')) boxes = [n];
            else if(n.querySelectorAll) boxes = Array.prototype.slice.call(n.querySelectorAll('.sitebox'));
            if(boxes.length){
              var boxVisible = false;
              boxes.forEach(function(b){
                var hit = headHit || matchText(b.textContent);
                setVis(b, hit);
                if(hit) boxVisible = true;
              });
              /* 外层容器不整块藏：可能只有部分设置块命中；但 n 本身就是 .sitebox 时不能复位，否则刚隐藏的块又被显出来 */
              if(!(n.classList && n.classList.contains('sitebox'))) setVis(n, true);
              if(boxVisible) anyVisible = true;
            } else {
              var hit2 = headHit || matchText(n.textContent);
              setVis(n, hit2);
              if(hit2) anyVisible = true;
            }
          });
          setVis(g.head, headHit || anyVisible);
        });
        loose.forEach(function(n){ if(n && n.style) n.style.display = matchText(n.textContent) ? '' : 'none'; });
      };
      inp.addEventListener('input', applyFilter);
      if(inp.value) applyFilter();
    }
    var clearBtn = document.getElementById('khSetClearCache');
    if(clearBtn && !document.getElementById('khCacheUsage')){
      var box = clearBtn.closest ? clearBtn.closest('.sitebox') : null;
      if(box){
        var wrapEl = document.createElement('div');
        wrapEl.id = 'khCacheUsage'; wrapEl.style.cssText = 'margin:8px 0 2px';
        wrapEl.innerHTML = '<div class="platnote" style="margin-bottom:4px">本机缓存占用：<span id="khCacheUsageTxt">正在估算…</span></div>' +
          '<div style="height:8px;border-radius:6px;background:rgba(255,255,255,.08);overflow:hidden">' +
          '<div id="khCacheUsageBar" style="height:100%;width:0%;background:linear-gradient(90deg,#4ADE80,#22D3EE);transition:width .3s"></div></div>';
        var tools = box.querySelector('.sitetools');
        if(tools && tools.parentNode === box && tools.nextSibling) box.insertBefore(wrapEl, tools.nextSibling);
        else box.appendChild(wrapEl);
        var paint = function(){
          var txt = document.getElementById('khCacheUsageTxt'), bar = document.getElementById('khCacheUsageBar');
          if(!txt || !bar) return;
          if(navigator.storage && navigator.storage.estimate){
            navigator.storage.estimate().then(function(est){
              var u = Number(est && est.usage) || 0, q = Number(est && est.quota) || 0;
              var mb = function(n){ return n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n / 1048576).toFixed(1) + ' MB'; };
              var pct = q > 0 ? Math.min(100, Math.max(0, u / q * 100)) : 0;
              txt.textContent = mb(u) + (q > 0 ? (' / 可用配额 ' + mb(q) + '（' + pct.toFixed(1) + '%）') : '');
              bar.style.width = (pct > 0 ? Math.max(4, pct) : 0).toFixed(1) + '%';
              bar.style.background = pct > 85 ? '#F87171' : (pct > 60 ? '#FBBF24' : 'linear-gradient(90deg,#4ADE80,#22D3EE)');
            }).catch(function(){ txt.textContent = '当前环境不支持读取缓存占用'; });
          } else { txt.textContent = '当前环境不支持读取缓存占用'; }
        };
        paint();
        try{ window.__khPaintCacheUsage = paint; }catch(e2){}
      }
    }
  }catch(e){}
}
function khBindSettings(){
  try{ khEnhanceSettingsUi(); }catch(eEnh){};
  function byId(id){ return document.getElementById(id); }
  /* 2026-12-02：设置页顶部「跳到」分区导航。设置页在 1366×768 上要滑三四屏，
     用户找不到备份 / 中枢；这里按 data-to 滚到锚点，并留出粘性条的 56px 高度。
     滚动容器可能是窗口也可能是内部 main，先向外找最近的可滚祖先。 */
  (function(){
    function scrollToAnchor(el, pad){
      var p = el.parentNode;
      while(p && p !== document.body && p !== document.documentElement){
        var st = null;
        try{ st = window.getComputedStyle(p); }catch(e){}
        if(st && /(auto|scroll)/.test(st.overflowY) && p.scrollHeight > p.clientHeight + 4) break;
        p = p.parentNode;
      }
      var box = (p && p !== document.body && p !== document.documentElement)
        ? p : (document.scrollingElement || document.documentElement);
      var top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - pad;
      if(top < 0) top = 0;
      try{ box.scrollTo({ top: top, behavior: 'smooth' }); }
      catch(e){ box.scrollTop = top; }
    }
    var js = document.querySelectorAll('[data-act="set-jump"]');
    for(var i = 0; i < js.length; i++){
      js[i].onclick = function(){
        var el = document.getElementById(this.getAttribute('data-to') || '');
        if(el) scrollToAnchor(el, 56);
      };
    }
  })();
  /* 1.7.94 配置总览搜索（清单 #63）：停顿 220ms 再重绘，光标回到输入框末尾，边打字边筛 */
  var cq = byId('cfgQ');
  if(cq){
    cq.oninput = function(){
      state.cfgQ = cq.value;
      clearTimeout(state.cfgPaintTimer);
      state.cfgPaintTimer = setTimeout(function(){
        render();
        var el = document.getElementById('cfgQ');
        if(el){ try{ el.focus(); el.setSelectionRange(el.value.length, el.value.length); }catch(e){} }
      }, 220);
    };
  }
  /* 版本与升级 / 显示与辅助：回填当前值并拉归档列表 */
  var au = byId('khAutoUpd'); if(au) au.value = String(getStore('kh_auto_update', 0));
  var silEl = byId('khSilentIns'); if(silEl) silEl.value = String(getStore('kh_silent_install', 1) === 1 ? 1 : 0);
  var ns = byId('khNightSel'); if(ns) ns.value = String(getStore('kh_night', 0));
  var ss = byId('khSeniorSel'); if(ss) ss.value = String(getStore('kh_senior', 0));
  var asSel = byId('khAutostartSel');
  if(asSel){
    asSel.value = String(getStore('kh_autostart', 0));
    if(window.khAutostart){
      window.khAutostart.get().then(function(on){
        var el = byId('khAutostartSel'); if(el) el.value = on ? '1' : '0';
        setStore('kh_autostart', on ? 1 : 0);
      }).catch(function(){});
    }
  }
  try{ khLoadRollbackOptions(); }catch(e){}
  var rf = byId('khSetRefresh');
  if(rf) rf.onclick = function(){ khBootSync(true); toast('正在刷新中枢状态…'); };
  var ck = byId('khSetCheck');
  if(ck) ck.onclick = function(){
    toast('正在比对云端版本…');
    khFetch('/api/manifest', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(m){
      var tgt = khReleaseTarget((m && m.release) || null, effectiveChannel());
      var rel = tgt.rel;
      var need = !!(rel && Number(rel.versionCode) > Number(KH_APP_CODE));
      if(need && typeof khShowUpdateBanner === 'function') khShowUpdateBanner(rel);
      toast(need ? ('发现新版 v' + rel.versionName + ' (#' + rel.versionCode + ')，已在页面上方提示安装')
                 : '当前已是最新版本');
    }).catch(function(e){ toast('检查更新失败：' + khErrText(e)); });
  };
  /* 1.7.171（维护项 #4）：只复制设备 ID——客户报修发一串 ID 就够，
     不用截图、不用报型号，开发端在看板上搜这串就能定位。 */
  var dv = byId('khSetDevId');
  if(dv) dv.onclick = function(){
    var id = '';
    try{ id = localStorage.getItem('khDeviceId') || ''; }catch(e){}
    if(!id){ toast('本机还没有设备 ID，重启一次后会自动生成'); return; }
    try{ khClipText(id, '设备 ID 已复制：' + id); }catch(e){ toast('复制失败：' + khErrText(e)); }
  };
  /* 1.7.171（维护项 #27）：一键重启并修复——清渲染缓存/GPU 缓存后原地重启，
     白屏、卡住、点了没反应时客户自己就能救，不必等远程。 */
  var rp = byId('khSetRepair');
  if(rp) rp.onclick = function(){
    var api = window.khRepair;
    if(!api || typeof api.restart !== 'function'){
      toast('当前环境不支持一键重启（网页/设备端请关掉重开）');
      return;
    }
    toast('正在清缓存并重启，约 10 秒后自动回来…');
    Promise.resolve(api.restart()).then(function(r){
      if(!r || !r.ok) toast('重启失败：' + ((r && r.error) || '未知原因'));
    }).catch(function(e){ toast('重启失败：' + khErrText(e)); });
  };
  var dg = byId('khSetDiag');
  if(dg) dg.onclick = function(){
    try{ copyIssueText(issueReport(), '诊断报告'); }catch(e){ toast('诊断报告生成失败：' + khErrText(e)); }
  };
  /* 1.7.203：首启不再自动弹中枢引导。下面是两个对应的自助入口：
     「重建片库」清本地在线缓存并强制重读包内 seed；
     「接入中枢（可选）」调起原来的三步引导（window.khOnboardForce 由 kh-onboard.js 暴露）。 */
  var rb = byId('khSetRebuild');
  if(rb) rb.onclick = function(){
    try{ localStorage.removeItem('kh_seed_remote_v1'); }catch(e){}
    toast('正在重建片库…');
    var p = (typeof khSeedEnsure === 'function') ? khSeedEnsure(true) : null;
    if(!p || typeof p.then !== 'function'){ toast('当前环境不支持重建，请关掉应用重开一次'); return; }
    Promise.resolve(p).then(function(items){
      var n = (items && items.length) || 0;
      if(n > 0){
        toast('片库已重建：' + n + ' 部');
        try{ if(typeof render === 'function') render(); }catch(e){}
      }else{
        toast('重建后仍是 0 部，请点「导出诊断包」把日志发给开发者');
      }
    }).catch(function(e){ toast('重建失败：' + khErrText(e)); });
  };
  var ob = byId('khSetOnboard');
  if(ob) ob.onclick = function(){
    if(typeof window.khOnboardForce !== 'function'){ toast('当前版本不支持中枢引导，请先把客户端升级到最新版'); return; }
    try{ window.khOnboardForce(); }catch(e){ toast('打开引导失败：' + khErrText(e)); }
  };
  /* 1.7.133：一键导出诊断包（日志 + 上报 + 系统信息），客户出问题时唯一取证入口。
     桌面端走主进程打包到桌面；HAP / 网页无此桥，提示用「复制诊断报告」。 */
  var pk = byId('khSetPack');
  if(pk) pk.onclick = function(){
    var api = window.khDiag;
    if(!api || typeof api.exportPack !== 'function'){
      toast('当前环境不支持导出诊断包，请点「复制诊断报告」');
      return;
    }
    var issues = null;
    try{ issues = JSON.parse(localStorage.getItem('kh_issues_v1') || '[]'); }catch(e){ issues = null; }
    var st = {
      view: (typeof state !== 'undefined' && state && state.view) ? state.view : '',
      appCode: (typeof KH_APP_CODE !== 'undefined') ? KH_APP_CODE : null,
      pkgVer: (window.KH_PKG_VER || ''),
      ua: navigator.userAgent,
      href: location.href
    };
    toast('正在打包诊断信息…');
    /* 1.7.148：先尝试直接回传中枢——客户点一下就算反馈完了，不用再找桌面上的 zip、更不用在微信里传文件。
       回不去（中枢没起 / 断网 / 旧包没有 report 桥）才回落到导出到桌面，保证任何情况下都能拿到包。 */
    var canReport = (typeof api.report === 'function');
    var done = function(r){
      if(r && r.ok){
        toast('已直接回传（' + Math.round((r.bytes || 0) / 1024) + ' KB），开发者这边能看到日志了');
        return;
      }
      if(r && r.queued){ toast('已排队，等中枢恢复后自动补传；也可以到「问题」页再点一次'); return; }
      if(r && r.skipped){ toast('刚报过（10 分钟内同原因只报一次），需要再传请稍后再点'); return; }
      fallback(r && r.error ? ('回传失败：' + r.error) : '');
    };
    var fallback = function(why){
      toast((why ? why + '，' : '') + '改为导出到桌面…');
      Promise.resolve(api.exportPack({ issues: issues || [], state: st })).then(function(r){
        if(r && r.ok){
          toast('已导出：' + (r.file || '桌面') + '（' + Math.round((r.bytes || 0) / 1024) + ' KB），把它发给开发者即可');
        }else{
          toast('导出失败：' + ((r && r.error) || '未知原因'));
        }
      }).catch(function(e){ toast('导出失败：' + khErrText(e)); });
    };
    if(!canReport) return fallback('');
    Promise.resolve(api.report({ reason: 'feedback', issues: issues || [], state: st }))
      .then(done)
      .catch(function(e){ fallback(e && e.message || ''); });
  };
  /* 1.7.140：复制现场文本——客户在微信里粘贴一段话就能把现场带回来，不用传文件 */
  var cx = byId('khSetCtx');
  if(cx) cx.onclick = function(){
    try{ khCtxCopy({}); }catch(e){ toast('生成现场文本失败：' + khErrText(e)); }
  };
  /* 1.7.141（#64/#65/#68/#78/#56/#79）：本机环境自检块。
     客户问「我这台能用吗 / 为什么一播就报错 / 双击没反应」，这里直接给原因，
     不再靠截图问配置。网页与鸿蒙端没有这个桥，给一句说明即可。 */
  var khBootState = null;
  function khBootRender(){
    var line = byId('khBootLine'), list = byId('khBootList');
    if(!line || !list) return;
    var api = window.khBoot;
    if(!api || typeof api.get !== 'function'){
      /* 设备端（HAP）没有主进程自检，但有原生解码探测 khDiag.hwdec()。
         1.7.149 只把这个能力做出来了、没接到任何页面，客户问「我这台能不能硬解」
         只能靠猜，这里补上结论。 */
      var hd = window.khDiag;
      if(hd && typeof hd.hwdec === 'function'){
        line.textContent = '正在探测解码能力…';
        Promise.resolve(hd.hwdec()).then(function(r){
          r = r || {};
          var v = r.verdict || 'unknown';
          var label = v === 'hardware' ? '硬件解码可用' : (v === 'system' ? '由系统决定，通常走软解' : '未探明');
          line.textContent = '解码：' + label + (r.reason ? '（' + r.reason + '）' : '');
          list.innerHTML = '<div class="platnote">设备端没有本机自检，只给解码结论。画面卡顿时先看这条：走软解会比较吃 CPU。</div>';
        }, function(){
          line.textContent = '当前环境没有本机自检，请在 Windows 桌面版查看。';
        });
        return;
      }
      line.textContent = '当前环境（网页 / 鸿蒙端）没有本机自检，请在 Windows 桌面版查看。';
      list.innerHTML = '';
      return;
    }
    line.textContent = '正在检查本机环境…';
    Promise.resolve(api.get()).then(function(r){
      khBootState = r || null;
      if(!r || !r.ok){ line.textContent = '自检没做完：' + ((r && r.reason) || '未知原因'); return; }
      var v = r.verdict || {}, items = v.items || [], f = r.facts || {};
      var tone = v.verdict === 'block' ? '⛔ ' : (v.verdict === 'warn' ? '⚠️ ' : '✅ ');
      line.textContent = tone + (v.headline || '') + '（' + (f.identityName || '') + ' · v' + (f.version || '?') +
        (f.sys && f.sys.arch ? ' · ' + f.sys.arch : '') + '）';
      var html = '';
      items.forEach(function(it){
        var icon = it.level === 'block' ? '⛔' : (it.level === 'warn' ? '⚠️' : (it.level === 'info' ? 'ℹ️' : '✅'));
        html += '<div style="margin:6px 0"><b>' + icon + ' ' + esc(it.title) + '</b>' +
          '<div class="platnote">' + esc(it.detail || '') +
          (it.fix ? '<br>怎么办：' + esc(it.fix) : '') + '</div></div>';
      });
      list.innerHTML = html;
    }).catch(function(e){
      line.textContent = '自检失败：' + khErrText(e);
    });
  }
  var br = byId('khBootRefresh');
  if(br) br.onclick = khBootRender;
  var bc = byId('khBootCopy');
  if(bc) bc.onclick = function(){
    if(!khBootState || !khBootState.text){ toast('还没有自检结果，先点「重新自检」'); return; }
    try{ copyIssueText(khBootState.text, '自检结果'); }catch(e){ toast('复制失败：' + khErrText(e)); }
  };
  var sg = byId('khSoftGpu');
  if(sg) sg.onclick = function(){
    var api = window.khBoot;
    if(!api || typeof api.setSoftGpu !== 'function'){ toast('当前环境不支持切换软渲染'); return; }
    var f = (khBootState && khBootState.facts) || {};
    var on = !(f.gpu && f.gpu.on);
    Promise.resolve(api.setSoftGpu(on)).then(function(r){
      if(r && r.ok){
        toast(on ? '已打开软渲染兼容模式，重启软件后生效' : '已关闭软渲染兼容模式，重启软件后生效');
        khBootRender();
      }else{
        toast('切换失败：' + ((r && r.reason) || '未知原因'));
      }
    }).catch(function(e){ toast('切换失败：' + khErrText(e)); });
  };
  khBootRender();
  /* 1.7.150：设备端每天自动回传一次启动诊断。
     以前只有客户主动点「导出诊断包」或播放中途报障才会有记录，
     结果 /api/diag/list 一直是空的——客户装了、用了、出了问题，开发者手上什么都没有。
     现在只要配了中枢，装好当天就会自己上来一条，等于自动获知「谁装了、什么系统、能不能硬解」。
     每天最多一条；桌面端有主进程自检（khBoot），不重复上报。 */
  /* 自动回传每一步都写进设备 app.log：以后客户说“没传上来”，看日志就能看到卡在哪一步 */
  function khDiagLog(msg){
    try{
      if(window.khDiag && typeof window.khDiag.append === 'function'){
        window.khDiag.append('INFO', 'autodiag', String(msg || ''));
      }
    }catch(e){}
  }
  function khAutoDiagOnce(tryN){
    try{
      if(window.khBoot) { khDiagLog('桌面端，交给主进程'); return; }
      var api = window.khDiag;
      if(!api || typeof api.report !== 'function') { khDiagLog('没有诊断桥，自动回传跳过'); return; }
      var hub = String(window.KH_HUB || '');
      if(!/^https?:\/\//i.test(hub)){
        /* 冷启动时中枢可能还没探测出来（页面 8 秒就跑了这里），
           以前直接 return，今天这台设备就再也不会上报。改成最多等 30 秒。 */
        tryN = Number(tryN) || 0;
        khDiagLog('还没拿到中枢地址，第 ' + (tryN + 1) + ' 次等待');
        if(tryN < 6) setTimeout(function(){ khAutoDiagOnce(tryN + 1); }, 5000);
        return;
      }
      var d = new Date();
      var key = 'kh_autodiag_' + d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
      if(localStorage.getItem(key)) { khDiagLog('今天已回过，跳过'); return; }
      localStorage.setItem(key, '1');
      khDiagLog('开始自动回传 ' + hub);
      Promise.resolve(api.report({ issues: [], state: { view: 'startup', auto: true, appCode: (typeof KH_APP_CODE !== 'undefined') ? KH_APP_CODE : null } }))
        .then(function(r){
          khDiagLog('自动回传结果 ' + JSON.stringify(r || {}));
          /* 没真送出去（入队/失败）就把当天的标记撤掉，下次启动/联网还能重试 */
          if(!r || !r.ok){ try{ localStorage.removeItem(key); }catch(e){} }
        }, function(e){
          khDiagLog('自动回传被拒 ' + ((e && e.message) || String(e)));
          try{ localStorage.removeItem(key); }catch(e2){}
        });
    }catch(e){ khDiagLog('自动回传异常 ' + ((e && e.message) || String(e))); }
  }
  /* 以前这行藏在 khBindSettings() 里，只有打开过设置页才会排一次，
     所以新装/清数据的设备永远等不到自动回传。改到启动阶段调度。 */
  setTimeout(function(){ khAutoDiagOnce(0); }, 8000);
  setTimeout(khAutoDiagOnce, 8000);
  var sv = byId('khSetTokenSave');
  if(sv) sv.onclick = function(){
    var el = byId('khSetToken'), v = (el && el.value || '').trim();
    try{ if(v) localStorage.setItem('kh_access_token', v); else localStorage.removeItem('kh_access_token'); }catch(e){}
    toast(v ? '口令已保存在本机' : '已清除口令（本机模式）');
    khBootSync(true);
  };
  var sc = byId('khSetTokenClear');
  if(sc) sc.onclick = function(){
    try{ localStorage.removeItem('kh_access_token'); }catch(e){}
    var el = byId('khSetToken'); if(el) el.value = '';
    toast('已清除口令（本机模式）');
  };
  var cp = byId('khSetClearProg');
  if(cp) cp.onclick = function(){
    try{
      var ks = [];
      for(var i = 0; i < localStorage.length; i++){ ks.push(localStorage.key(i)); }
      ks.forEach(function(k){ if(k === 'kh_prog' || k === 'kh_hist' || k === 'kh_fav') localStorage.removeItem(k); });
    }catch(e){}
    toast('已清空本机播放记录 / 收藏 / 历史');
    render();
  };
  var cc = byId('khSetClearCache');
  if(cc) cc.onclick = function(){
    try{ localStorage.removeItem(SITES_CLOUD_KEY); }catch(e){}
    toast('清单缓存已清理，正在重新同步…');
    khBootSync(true);
  };
  var rl = byId('khSetReload');
  if(rl) rl.onclick = function(){ location.reload(); };
}

/* ---------------- 启动即同步：源清单 / 平台清单 / 功能清单 / 问题单 ----------------
   客户装完包后不需要等任何“运维动作”，打开就是云端最新；
   定时再同步一次，源修好后下一次打开即生效。 */
window.KH_SERVICE = window.KH_SERVICE || {};
/* 本机包版本以包内 index.html 内嵌清单（KH_RELEASE）为准，先落到 KH_SERVICE.release；
   后续中枢 /health 的 release 只存 hubRelease，不再覆盖本机版本。 */
/* 本机包版本三源优先级：启动时对包内清单打的快照（KH_PKG_VER，不会被云端下发覆盖）
   → 设备端原生注入的 appVersion → KH_SERVICE.release。
   中枢 /health 与 /api/manifest 的 release 一律只进 hubRelease / KH_CLOUD_RELEASE。 */
window.KH_PKG_VER = (function(){
  try{ return (window.KH_RELEASE && window.KH_RELEASE.latest && window.KH_RELEASE.latest.versionName) || ''; }catch(e){ return ''; }
})();
function khLocalVer(){
  try{ if(window.KH_PKG_VER) return String(window.KH_PKG_VER); }catch(e){}
  try{ var d = window.KH_DEVICE; if(d && d.appVersion) return String(d.appVersion); }catch(e){}
  var s = (window.KH_SERVICE || {}).release;
  return (s && s.versionName) ? String(s.versionName) : '';
}
try{
  if(!window.KH_SERVICE.release && window.KH_RELEASE && window.KH_RELEASE.latest){
    window.KH_SERVICE.release = window.KH_RELEASE.latest;
  }
}catch(e){}
window.KH_ISSUES = window.KH_ISSUES || null;
/* 启动云端拉取失败态（P2-B05）：按来源记录失败，页面顶部给独立失败条 + 重试按钮；
   失败时回退本机/内置基线，不编造假在线数据。成功后对应失败项自动消除。 */
window.KH_BOOT = window.KH_BOOT || { errors: {} };
var BOOT_ERR_LABEL = { sources:'源/平台清单', issues:'问题记录', features:'功能清单', health:'中枢状态' };
/* 1.7.190e 启动同步失败降噪：中枢临时不在线（升级重启、切双系统）不该被记成「网络故障」。
   实测 12-22 早上一轮中枢重启就让同一项连报 15 条，出报时看着像长期故障。
   规则：失败先只在本地提示；同一项连续 3 次仍未成功才上报一次，6 小时内不重复；成功一次立刻清零。 */
function bootFailBook(){
  try{ return JSON.parse(localStorage.getItem('kh_boot_fail_book') || '{}') || {}; }catch(e){ return {}; }
}
function bootFailSave(b){ try{ localStorage.setItem('kh_boot_fail_book', JSON.stringify(b)); }catch(e){} }
function bootErr(key, msg){
  window.KH_BOOT.errors[key] = { msg: String(msg || '').slice(0, 80), at: Date.now() };
  var book = bootFailBook();
  var rec = book[key] || { fails: 0, reportedAt: 0 };
  rec.fails = (rec.fails || 0) + 1;
  rec.lastFailAt = Date.now();
  book[key] = rec;
  bootFailSave(book);
  /* 只有「反复失败且一直没成功过」才值得上报，单次断连只留横幅 */
  if(rec.fails >= 3 && Date.now() - (rec.reportedAt || 0) > 6 * 3600 * 1000){
    rec.reportedAt = Date.now();
    bootFailSave(book);
    try{
      if(typeof issuePush === 'function'){
        issuePush('网络', '云端同步失败（' + (BOOT_ERR_LABEL[key] || key) + '）：连续 ' + rec.fails + ' 次 · ' + String(msg || ''), { code: 'boot-' + key, n: rec.fails });
      }
    }catch(e0){}
  }
  if(state && !state.movie) render();
}
function bootOk(key){
  var book = bootFailBook();
  if(book[key]){ delete book[key]; bootFailSave(book); }
  if(window.KH_BOOT.errors[key]){ delete window.KH_BOOT.errors[key]; if(state && !state.movie) render(); }
}
function bootBannerHtml(){
  var errs = (window.KH_BOOT && window.KH_BOOT.errors) || {};
  var keys = Object.keys(errs);
  if(!keys.length) return '';
  var names = keys.map(function(k){ return BOOT_ERR_LABEL[k] || k; }).join('、');
  return '<div style="margin:0 0 16px;padding:12px 14px;border:1px solid #5A3A3A;border-radius:12px;background:rgba(120,40,40,.18);color:#E7ECF5;font:13px/1.7 sans-serif">' +
    '⚠️ 部分云端内容未能同步（' + esc(names) + '），当前显示本机 / 内置基线；请检查网络后点重试。' +
    ' <button class="qbtn" data-act="boot-retry" style="margin-left:8px">⟳ 重试同步</button></div>';
}
function khBootSync(force){
  if(!window.fetch) return;
  /* 片库同步进行中：分类页据此显示骨架屏，而不是甩一句「暂无片源」。
     6 秒兜底，任何情况下都不会一直卡在骨架态。 */
  try{
    window.KH_BOOT = window.KH_BOOT || { errors: {} };
    window.KH_BOOT.syncing = true;
    window.KH_BOOT.startedAt = Date.now();
    setTimeout(function(){
      try{
        if(!window.KH_BOOT) return;
        window.KH_BOOT.syncing = false;
        if(state && state.view === 'category') render();
      }catch(e){}
    }, 6000);
  }catch(e){}
  try{
    khFetch('/health', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(h){
      if(!h || !h.ok) return;
      window.KH_SERVICE = Object.assign(window.KH_SERVICE || {}, {
        devMode: !!h.devMode, sourcesV: h.manifest,
        hubRelease: h.release || null, hubBuildId: h.buildId || ''
      });
      try{ window.KH_BOOT.syncing = false; }catch(e0){}
      bootOk('health');
      if(state.view === 'settings') render();
    }).catch(function(e){ bootErr('health', e && e.message || e); });
  }catch(e){ bootErr('health', e && e.message || e); }
  /* 源清单同步（1.7.132）：先取 /api/manifest/meta 轻量探测（只回版本与计数），
     版本没变就跳过 40KB 全量清单的下载与解析；变了才走全量。首次启动 sourcesV 为空，必然全量。 */
  function khFullManifest(){
    try{
      khFetch('/api/manifest', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(m){
        if(!m) return;
        window.KH_SERVICE = window.KH_SERVICE || {};
        if(m.buildId) window.KH_SERVICE.hubBuildId = m.buildId;
        if(m.release && typeof window.__khSetRelease === 'function'){ try{ window.__khSetRelease(JSON.stringify(m.release)); }catch(e){} }
        if(m.sources){
          window.__khApplySources(JSON.stringify(m.sources));
          window.KH_SERVICE.sourcesV = m.sources.v;
          window.KH_SERVICE.channels = (m.sources.channels || []).length;
          window.KH_SERVICE.platforms = (m.sources.sites || []).length;
        }
        bootOk('sources');
        if(state.view === 'settings') render();
      }).catch(function(e){ bootErr('sources', e && e.message || e); });
    }catch(e){ bootErr('sources', e && e.message || e); }
  }
  try{
    khFetch('/api/manifest/meta', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(meta){
      var sv = window.KH_SERVICE || {};
      var rel = meta && meta.release;
      var sameSrc = !!(meta && meta.ok) && String(meta.sourcesV || '') === String(sv.sourcesV || '') && sv.sourcesV;
      var newerRel = !!(rel && Number(rel.versionCode || 0) > Number((sv.hubRelease || {}).versionCode || 0));
      if(sameSrc && !newerRel){ bootOk('sources'); return; }   /* v 未变：省掉整包清单 */
      khFullManifest();
    }).catch(function(){ khFullManifest(); });
  }catch(e){ khFullManifest(); }
  try{
    khFetch('/api/issues', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      if(d && d.ok){ window.KH_ISSUES = d; bootOk('issues'); if(state.view === 'issues') render(); }
    }).catch(function(e){ bootErr('issues', e && e.message || e); });
  }catch(e){ bootErr('issues', e && e.message || e); }
  try{
    khFetch('/api/features/sync', { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(f){
      if(f && Array.isArray(f.features)){ window.__khLoadFeatures(f.features, f.version); bootOk('features'); }
    }).catch(function(e){ bootErr('features', e && e.message || e); });
  }catch(e){ bootErr('features', e && e.message || e); }
}
function khApplyDeliveryPlan(){
  if(!window.fetch) return;
  var p = khPlayerProfile();
  var q = '/api/delivery/plan?arch=' + encodeURIComponent(p.arch) +
    '&mem=' + encodeURIComponent(p.mem) + '&os=' + encodeURIComponent(p.os || '') +
    '&code=' + encodeURIComponent(KH_APP_CODE) +
    (window.KH_HARMONY ? '&platform=harmony' : '&platform=desktop');
  khFetch(q, { cache:'no-store' }).then(function(r){ return r.json(); }).then(function(d){
    if(!d || !d.ok) return;
    window.KH_DELIVERY_PLAN = d;
    // 播放档位随下发计划自动更新（下一次起播生效；正在播放的实例立即收紧码率上限）
    if(d.playback && window.KHPlayer && window.KHPlayer.override){
      window.KHPlayer.override(d.playback);
      var h = window.KHPlayer.current();
      if(h){ try{ if(isFinite(d.playback.autoLevelCapping) && d.playback.autoLevelCapping >= 0) h.autoLevelCapping = d.playback.autoLevelCapping; }catch(e){} }
    }
    // 内容永远自动最新：功能清单 / 源清单 / 播放档位，不需要重装
    if(d.update && d.update.autoContentUpdate){
      /* 1.7.160：这段挂在 visibilitychange 上，客户切一次窗口回来就跑一次。原来无条件
         全量重拉 40KB 源清单 + 功能清单，还连带弹「已同步云端清单」，感知就是「老是刷新」。
         改成：先探 /api/manifest/meta 的轻量版本号（几百字节），版本变了才拉全量；
         并且 60 秒内最多探一次，来回切窗口不会引起连续请求。 */
      var _nowC = Date.now();
      if(!khApplyDeliveryPlan._nextCheck || _nowC >= khApplyDeliveryPlan._nextCheck){
        khApplyDeliveryPlan._nextCheck = _nowC + 60000;
        try{
          khFetch('/api/manifest/meta', {cache:'no-store'}).then(function(r){ return r.json(); }).then(function(meta){
            var sv = window.KH_SERVICE || {};
            var sameSrc = !!(meta && meta.ok) && !!sv.sourcesV &&
                          String(meta.sourcesV || '') === String(sv.sourcesV || '');
            if(sameSrc) return;   /* 源清单没变：不下载、不应用、不提示 */
            khFetch('/api/manifest', {cache:'no-store'}).then(function(r){ return r.json(); })
              .then(function(m){ if(m && m.sources) window.__khApplySources(JSON.stringify(m.sources)); }).catch(function(){});
          }).catch(function(){});
        }catch(eC){}
        try{
          khFetch('/api/features/sync', {cache:'no-store'}).then(function(r){ return r.json(); })
            .then(function(f){ if(f && Array.isArray(f.features)) window.__khLoadFeatures(f.features, f.version); }).catch(function(){});
        }catch(eF){}
      }
    }
    // 仅完整包 / HAP 通道提示安装更新（安装仍需用户确认）；免安装通道天然永远最新
    if(d.update && d.update.needUpdate && d.channel !== 'lite' && !window.KH_HARMONY) khShowUpdateBanner(d.update.latest);
    try{ khRenderTools(); }catch(e){}
  }).catch(function(){});
}
function khFeatureMemory(){
  var d = window.KH_DELIVERY_PLAN, p = khPlayerProfile(), c = khHlsConfig(p);
  toast('🧠 不限内存 / 不限设备：' + (d ? d.memoryTier : p.memTier) + ' 档 · 通道 ' +
    (d ? d.channel : 'lite（离线默认）') + ' · 缓冲上限 ' + Math.round(c.maxBufferSize/1000000) + 'MB / ' +
    c.maxBufferLength + 's · 码率上限 ' + (c.autoLevelCapping >= 0 ? ('第 ' + c.autoLevelCapping + ' 档') : '自动') +
    (d && d.device && d.device.unrestricted ? ' · 任意设备可用' : ''));
}
function khFeatureAutoUpdate(){
  var d = window.KH_DELIVERY_PLAN, u = d && d.update;
  if(!u){ khApplyDeliveryPlan(); toast('🔄 正在自动比对版本与下发通道…'); return; }
  toast('🔄 自动更新：v' + (u.latest.versionName || '-') + ' #' + (u.latest.versionCode || '-') +
    ' · ' + (u.needUpdate ? '发现新版，已提示下载（安装需确认）' : '已是最新') +
    ' · 功能 / 源 / 播放档位自动同步 · ' + (d.channel === 'lite' ? '免安装通道永远最新' : 'SHA256 校验值已下发'));
  khApplyDeliveryPlan();
}
/* OS 版本检测回传：把系统版本 / API / 架构 / 内存 / 客户端版本自动回传中枢，
   中枢自动优化兼容策略、自动修复漂移、刷新功能快照，随后随下发清单同步更新。
   两端共用（HAP 端的 fetch 包装会把 /api/ 指向桌面中枢）。 */
function khDevicePayload(){
  var d = window.KH_DEVICE || {}, p = khPlayerProfile();
  var id = 'dev-anon';
  /* 1.7.158（#60）：原生注入的真实 ABI / 完整版本号，优先于 UA 推断 */
  var nativeAbi = '';
  try{ nativeAbi = String((window.__KH_OS && window.__KH_OS.abi) || (window.__KH_CAPS && window.__KH_CAPS.abi) || ''); }catch(e){ nativeAbi = ''; }
  /* 1.7.158（#63）：原生能力表给了真实屏幕/密度/解码档就照它报，
     拿不到才退回 window.innerWidth（那是扣掉标题栏后的窗口，不是屏幕）。 */
  var caps = null;
  try{ caps = window.__KH_CAPS || null; }catch(e){ caps = null; }
  /* 1.7.161 桌面端硬件画像（主进程采集）：CPU/核数/内存总量/物理屏/磁盘/GPU/厂商机型/主板 BIOS 序列号 */
  var hw = null;
  try{ hw = window.__KH_HW || JSON.parse(localStorage.getItem('kh_hw_info') || 'null'); }catch(e){ hw = null; }
  try{
    id = localStorage.getItem('khDeviceId');
    if(!id){ id = 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2,8); localStorage.setItem('khDeviceId', id); }
  }catch(e){}
  return {
    schema: 1, app: 'HongHub', kind: 'device-profile', deviceId: id,
    platform: window.KH_HARMONY ? 'harmony' : 'desktop',
    os: d.osFullName || p.os || '', osFullName: d.osFullName || '',
    osVersion: d.osVersion || ((window.__KH_OS && (window.__KH_OS.displayVersion || window.__KH_OS.distributionOSVersion)) || ''),
    apiVersion: d.apiVersion || ((window.__KH_OS && Number(window.__KH_OS.sdkApiVersion)) || null),
    ua: navigator.userAgent || '', marketName: d.marketName || '', abi: d.abi || nativeAbi || '',
    tier: d.tier || '', arch: p.arch, mem: p.mem, memTier: p.memTier,
    /* 1.7.161：核数进上报。分档只看 mem/memTier 时，同为 4GB 的 2 核与 8 核机型
       会被并成一档，没法解释「同样的档位为什么有的机器解码卡」。 */
    cores: Number(p.cores) || (navigator.hardwareConcurrency || 0),
    apiReal: (window.__KH_OS && Number(window.__KH_OS.sdkApiVersion)) || null,
    osBuild: (window.__KH_OS && (window.__KH_OS.displayVersion || window.__KH_OS.osBuild)) || (hw && hw.osRelease) || '',
    appCode: KH_APP_CODE,
    screenW: (caps && Number(caps.screenW)) || window.innerWidth || 0,
    screenH: (caps && Number(caps.screenH)) || window.innerHeight || 0,
    density: (caps && Number(caps.density)) || 0,
    decode: (caps && caps.decode) || '',
    /* 1.7.161 桌面硬件画像：顶层常用字段便于筛选，hw 保留完整结构；开鸿端沿用原生能力表，无 hw */
    cpu: (hw && hw.cpu) || undefined,
    vendor: (hw && hw.vendor) || undefined,
    model: (hw && hw.model) || undefined,
    totalMemGB: (hw && hw.totalMemGB) || undefined,
    hw: hw || undefined
  };
}
/* 1.7.158（#62）前后台切换：HAP 原生在 onBackground/onForeground 推 __KH_PAGE_STATE。
   切后台立即暂停并停分片加载（以前只记 phase，最小化后仍在拉流耗流量）；
   回前台不自动续播——由用户自己点播放，避免"切回来突然出声"。 */
window.__KH_ON_PAGE_STATE = function(s){
  try{
    if(String(s) !== 'background'){ return; }
    /* 1.7.160 桌面版一律放行：切到别的窗口继续播，不暂停、不停分片加载。
       这段是给开鸿设备端省流量、避免「切回来突然出声」写的，桌面版客户的实际感受
       正好相反 —— 「换个页面回来，画面就不动了」，只能手点播放。
       真被系统暂停的，由 visibilitychange 里的 pausedByHidden 标记兜底续播。 */
    if(window.KH_DESKTOP){ return; }
    /* 同一次最小化会来 2~3 路通知（原生 windowStageEvent + eventHub + visibilitychange 兜底），
       1 秒内重复的直接丢弃，避免重复 stopLoad 和三行一样的日志 */
    var now = Date.now();
    if(window.__KH_BG_AT && now - window.__KH_BG_AT < 1000){ return; }
    window.__KH_BG_AT = now;
    var v = document.querySelector('video');
    var wasPlaying = !!(v && !v.paused);
    if(v && !v.paused){ try{ v.pause(); }catch(e){} }
    try{
      var h = (window.KHPlayer && typeof window.KHPlayer.current === 'function') ? window.KHPlayer.current() : null;
      if(h && typeof h.stopLoad === 'function') h.stopLoad();
    }catch(e){}
    try{ console.log('[前后台] background · 播放中=' + wasPlaying + ' · 已暂停'); }catch(e){}
    try{ if(typeof khDiagLog === 'function'){ khDiagLog('切后台，已暂停播放'); } }catch(e){}
  }catch(e){}
};
/* 兜底：原生窗口事件拿不到时，页面自己也能感知被隐藏（最小化 / 切到别的全屏应用） */
try{
  document.addEventListener('visibilitychange', function(){
    try{ if(document.hidden){ window.__KH_ON_PAGE_STATE('background'); } }catch(e){}
  });
}catch(e){}

/* 1.7.154 设备心跳：每 60 秒自动上报在线/IP/版本/型号，设备面板实时显示在线离线，换 IP 自动更新 */
/* 1.7.162：编解码能力探测。
   客户机架构/显卡千差万别，H.264 能播不代表 HEVC 能播、MKV 更是看系统。
   起播前把这些问一遍 <video>，随心跳上报，中枢就能攒出「这台机器能播什么」的兼容表，
   而不是等客户点了报了错才知道。结果同时给播放器文案用。 */
function khCodecCap(){
  if(window.KH_CODEC_CAP) return window.KH_CODEC_CAP;
  var cap = { h264: '', hevc: '', vp9: '', av1: '', mkv: '' };
  try{
    var v = document.createElement('video');
    var t = function(mime){ try{ return String(v.canPlayType(mime) || ''); }catch(e){ return ''; } };
    cap.h264 = t('video/mp4; codecs="avc1.42E01E"');
    cap.hevc = t('video/mp4; codecs="hvc1.1.6.L93.B0"');
    cap.vp9 = t('video/webm; codecs="vp9"');
    cap.av1 = t('video/mp4; codecs="av01.0.05M.08"');
    cap.mkv = (t('video/x-matroska') || t('video/mkv'));
  }catch(e){}
  window.KH_CODEC_CAP = cap;
  return cap;
}
function khHeartbeat(){
  if(!window.fetch) return;
  try{
    var d = window.KH_DEVICE || {}, id = '';
    try{
      id = localStorage.getItem('khDeviceId') || localStorage.getItem('kh_dev_id') || '';
      if(!id){ id = 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
      localStorage.setItem('khDeviceId', id);
      localStorage.setItem('kh_dev_id', id);
    }catch(e){}
    var ua = navigator.userAgent || '';
    var pf = window.KH_HARMONY ? 'harmony' : (/ArkWeb|OpenHarmony|HarmonyOS|KaihongOS/i.test(ua) ? 'harmony' : 'desktop');
    var payload = {
      schema: 1, deviceId: id,
      name: d.marketName || d.model || (pf === 'harmony' ? '鸿汇影开鸿设备' : '鸿汇影桌面端'),
      model: d.model || d.marketName || '', platform: pf,
      osVersion: d.osVersion || '', appVersion: d.appVersion || (typeof KH_APP_VERSION !== 'undefined' ? KH_APP_VERSION : ''),
      appCode: KH_APP_CODE || 0, ua: ua.slice(0, 160),
      codec: khCodecCap()
    };
    khFetch('/api/device/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), cache: 'no-store' }).catch(function(){});
  }catch(e){}
}
function khReportDevice(){
  if(!window.fetch) return;
  var payload = khDevicePayload();
  khFetch('/api/device/report', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify(payload), cache:'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok) return;
      window.KH_OS_OPTIMIZATION = d.optimization || null;
      window.KH_OS_SUMMARY = d.summary || null;
      // 自动应用优化后的兼容策略（跟随本机 OS 版本，影响下一次起播）
      var o = d.optimization || {}, c = o.compat;
      if(c){
        window.KH_COMPAT = c;
        var ov = { enableWorker: c.worker !== false,
          fragLoadingTimeOut: c.timeoutMs || 20000,
          manifestLoadingTimeOut: Math.max(6000, (c.timeoutMs || 20000) - 2000) };
        if(o.playback && isFinite(o.playback.autoLevelCapping)) ov.autoLevelCapping = o.playback.autoLevelCapping;
        if(window.KHPlayer && window.KHPlayer.override) window.KHPlayer.override(ov);
      }
      // 同步更新：优化后功能快照可能刷新，立即拉一次最新功能清单
      if(d.features){
        khFetch('/api/features/sync', {cache:'no-store'}).then(function(r){ return r.json(); })
          .then(function(f){ if(f && Array.isArray(f.features)) window.__khLoadFeatures(f.features, f.version); }).catch(function(){});
      }
      try{ khRenderTools(); }catch(e){}
    }).catch(function(){});
}
function khFeatureOS(){
  var o = window.KH_OS_OPTIMIZATION || {}, s = window.KH_OS_SUMMARY || {};
  toast('🖥️ OS 版本检测回传：' + (o.familyLabel || '检测中') + ' ' + (o.osVersion || '') +
    ' · ' + (o.memTier || '') + ' 内存档 · 自动修复 ' + ((o.fixes || []).length) + ' 项' +
    ' · 跟随 ' + (s.families || 0) + ' 个系统家族 / ' + (s.osVersions || 0) + ' 个版本 · 已自动下发同步更新');
}
/* 内嵌功能快照先渲染：开发者端 / 深开鸿端离线也能看到自动添加的新功能，在线清单随后覆盖 */
(function(){
  try{
    if(Array.isArray(window.KH_FEATURE_SNAPSHOT) && window.KH_FEATURE_SNAPSHOT.length){
      window.__khLoadFeatures(window.KH_FEATURE_SNAPSHOT, window.KH_FEATURE_SNAPSHOT_VERSION || null);
    }
  }catch(e){}
})();

(function () {
  if (!window.KH_DESKTOP) return;
  /* 1.7.161 硬件画像预热：主进程采集 CPU/内存/GPU/物理屏/磁盘/主板序列号，落本地缓存，设备上报时带上 */
  try {
    if (window.khEnvInfo && window.khEnvInfo.get) {
      window.khEnvInfo.get().then(function (info) {
        if (info && info.hw) {
          window.__KH_HW = info.hw;
          try { localStorage.setItem('kh_hw_info', JSON.stringify(info.hw)); } catch (e) {}
        }
      }).catch(function () {});
    }
  } catch (e) {}
  try {
    /* 1.7.209：桌面端档位同样按真实硬件算（核数/内存），不再写死 high。
       4GB 的老办公机原来被当高配，UI 动效与并发都按高配跑，卡了还查不出原因。 */
    var deskCores = Number(navigator.hardwareConcurrency) || 0;
    var deskMem = Number((window.__KH_HW && window.__KH_HW.totalMemGB) || (window.__KH_OS && window.__KH_OS.memGB) || navigator.deviceMemory) || 0;
    var deskTier = (deskCores && deskCores <= 2) || (deskMem && deskMem <= 2) ? 'low'
      : ((deskCores && deskCores <= 4) || (deskMem && deskMem <= 4)) ? 'mid'
      : (deskCores || deskMem) ? 'high' : 'mid';
    window.__khSetDeviceProfile({
      marketName: '桌面版 Desktop', deviceType: 'desktop', model: 'HongHub-Desktop',
      abi: 'web', osFullName: navigator.userAgent, apiVersion: 26, minApi: 12, targetApi: 26,
      tier: deskTier, cores: deskCores, memGB: deskMem,
      screenW: window.innerWidth || 1280, screenH: window.innerHeight || 720,
      densityDPI: 96, appVersion: '1.7.210-desktop', appCode: 1000326
    });
  } catch (e) {}
  function deskUpdate() {
    khFetch('/api/manifest', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.sources) window.__khApplySources(JSON.stringify(d.sources));
        if (d && d.release) window.__khSetRelease(JSON.stringify(d.release));
      }).catch(function () {});
  }
  deskUpdate();
  setTimeout(deskUpdate, 9000);
  khFetch('/api/features', { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (d) { if (d && Array.isArray(d.features)) window.__khLoadFeatures(d.features, d.version); })
    .catch(function () {});
})();

/* 开发端下发队列消费：开发端设备页勾选设备入队后，客户端每 60 秒取一条执行并回报。
   客户版与开发端共用（只依赖 /api/devices/queue/next|ack，不触碰任何运维面板路由）。 */
function khQueuePoller(){
  if (!window.fetch) return;
  var id = '';
  try { id = localStorage.getItem('khDeviceId') || ''; } catch (e) {}
  if (!id) return;
  khFetch('/api/devices/queue/next?device=' + encodeURIComponent(id), { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.ok || !d.item) return;
      var it = d.item, result = 'done', note = '';
      function ackNow() {
        khFetch('/api/devices/queue/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ at: it.at, deviceId: id, result: result, note: String(note || '').slice(0, 200) }), cache: 'no-store' })
          .catch(function () {});
      }
      try {
        if (it.action === 'update') { khFeatureUpdateCheck(); note = '已拉取更新清单'; }
        else if (it.action === 'report') { khReportDevice(); note = '已回传设备能力与状态'; }
        else if (it.action === 'reload') { note = '1.2 秒后重载页面'; }
        else if (it.action === 'diagnose') {
          var txt = '';
          try { txt = (typeof issueReport === 'function') ? issueReport() : ''; } catch (e) {}
          note = '诊断摘要：' + String(txt || '').replace(/\s+/g, ' ').slice(0, 150);
          try { copyIssueText(txt || '无内容', '诊断报告'); } catch (e) {}
        }
        else if (it.action === 'restart') {
          note = '清缓存并整体重载界面';
          try { sessionStorage.clear(); } catch (e1) {}
          try { if (window.caches && caches.keys) caches.keys().then(function (ks) { ks.forEach(function (k) { try { caches.delete(k); } catch (e2) {} }); }); } catch (e3) {}
        }
        else if (it.action === 'rollback') {
          var v = String(it.version || '');
          try { localStorage.setItem('kh_pinned_version', v); } catch (e) {}
          note = '已固定目标 v' + v + '，正在取归档包并请求覆盖安装（结果追加到下发记录）';
          /* 真执行：归档包 → SHA256 校验 → 覆盖安装向导；结果回写下发记录，不再只记不装 */
          khDoRollback(v, function(ok2, msg2){
            try {
              var ql2 = getStore('khQueueLog', []) || [];
              ql2.unshift({ ts: new Date().toISOString(), at: it.at, action: 'rollback', label: '回滚执行结果 v' + v, version: v, result: ok2 ? 'done' : 'failed', note: String(msg2 || '').slice(0, 140) });
              setStore('khQueueLog', ql2.slice(0, 20));
            } catch (e3) {}
          });
        }
        toast('📡 开发端下发：' + (it.label || it.action) + (it.note ? '｜' + it.note : ''));
      } catch (e) { result = 'failed'; note = '执行出错：' + khErrText(e); }
      try {
        var qlog = getStore('khQueueLog', []) || [];
        qlog.unshift({ ts: new Date().toISOString(), at: it.at, action: it.action, label: it.label || it.action, version: it.version || '', result: result, note: String(note || '').slice(0, 140) });
        setStore('khQueueLog', qlog.slice(0, 20));
      } catch (e2) {}
      ackNow();
      if ((it.action === 'reload' || it.action === 'restart') && result === 'done') setTimeout(function () { location.reload(); }, 1200);
    }).catch(function () {});
}

/* 自动下发 + 自动更新：启动即自动跑一轮，之后每 10 分钟自动比对版本与播放档位。
   桌面端与深开鸿端共用（HAP 端的 fetch 包装会自动把 /api/ 指向桌面中枢），全程无需人工。 */
try {
  setTimeout(khApplyDeliveryPlan, 1500);
  setInterval(khApplyDeliveryPlan, 600000);
  // OS 版本检测回传：启动 3 秒后自动跑一轮，之后每 10 分钟自动回传并同步优化结果
  setTimeout(khReportDevice, 3000);
  setInterval(khReportDevice, 600000);
  // 设备心跳（1.7.154）：启动 2.5 秒先报一次，之后每 60 秒报一次，设备面板实时在线
  setTimeout(khHeartbeat, 2500);
  setInterval(khHeartbeat, 60000);
  // 开发端下发队列：启动 5 秒后先取一次，之后每 60 秒一次
  setTimeout(khQueuePoller, 5000);
  setInterval(khQueuePoller, 60000);
  /* 1.7.176b：不再恢复上次倍速（误点 1.25×/2× 会让声音跑调）；启动固定 1× */
  try {
    state.rate = 1;
    if(els.video){
      els.video.preservesPitch = true;
      if('webkitPreservesPitch' in els.video) els.video.webkitPreservesPitch = true;
      els.video.playbackRate = 1;
      els.video.defaultPlaybackRate = 1;
    }
    if(els.btnRate){ els.btnRate.textContent = '1×'; els.btnRate.classList.remove('on'); }
    setStore('kh_rate', 1);
  } catch(e){}
  // 记住上次音量与静音：启动即恢复（非用户操作，不回写存储）
  try {
    var savedVol = Number(getStore('kh_vol', 1));
    if(isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) state.userVolume = savedVol;
    state.userMuted = Number(getStore('kh_mute', 0)) === 1;
    applyVolume(state.userVolume, false);
  } catch(e){}
  /* 1.7.170：记录「本页是否已经有过真实用户手势」。
     开鸿 ArkWeb 允许静音自动播放、拒绝有声自动播放；冷启动深链进直播时还没有手势，
     旧逻辑直接 play() 被拒，画面永远停在「点击播放」。playVideo 据此决定是否先静音起播。 */
  try{
    state.__userGesture = 0;
    var _markGesture = function(){ state.__userGesture = 1; };
    ['pointerdown','touchstart','keydown','wheel'].forEach(function(_ev){
      try{ document.addEventListener(_ev, _markGesture, { passive: true, once: true }); }catch(e){}
    });
  }catch(e){}
  // 兼容模式 / 响度均衡：恢复本机偏好（音频图在首次播放时再建，避开自动播放限制）
  try {
    state.compatMode = Number(getStore('kh_compat_mode', 0)) === 1;
    state.loudnessEq = Number(getStore('kh_loudness_eq', 0)) === 1;
    var _fit = String(getStore('kh_fit', 'contain'));
    if(KH_FIT_MODES.indexOf(_fit) >= 0) khApplyFit(_fit);
  } catch(e){}
  /* 1.7.122 低配设备自动开兼容模式（E1 实测：2 核 i5-6200U 播 8.88Mbps 源两分钟冻结）。
     只在用户从未设置过 kh_compat_mode 时自动开一次，之后完全由用户决定，不再覆盖。 */
  try{
    var _mem = navigator.deviceMemory || 4, _cores = navigator.hardwareConcurrency || 4;
    var _lowSpec = (_mem <= 2 || _cores <= 2);
    var _rawCompat = null;
    try{ _rawCompat = localStorage.getItem('kh_compat_mode'); }catch(e){}
    if(_lowSpec && (_rawCompat === null || _rawCompat === '')){
      setStore('kh_compat_mode', 1);
      state.compatMode = true;
      setTimeout(function(){ toast('本机为低配（≤2 核或 ≤2GB）：已自动开启「兼容播放模式」，可在设置里关闭'); }, 1600);
    } else if(_lowSpec && !state.compatMode){
      setTimeout(function(){ toast('本机配置偏低：若播放卡顿，可在设置里开启「兼容播放模式」'); }, 1800);
    }
  }catch(e){}
  // 1.7.163 安全模式（看门狗自愈后重启进来的）：关动效 + 明确告知用户在兼容模式，避免被当成卡顿
  try{
    if(window.khSafeMode && window.khSafeMode.on){
      document.documentElement.classList.add('kh-safe-mode');
      window.KH_SAFE_MODE = true;
      setTimeout(function(){ toast('已自动切到兼容模式（软渲染）：画面更稳，动效会关掉'); }, 1500);
    }
  }catch(e){}
  // 桌面环境兜底信息（GPU 兼容模式 / 数据目录可写 / 端口状态）：只读缓存进诊断报告
  try{ if(window.khEnvInfo) window.khEnvInfo.get().then(function(e){ window.KH_ENV_INFO = e; }).catch(function(){}); }catch(e){}
  // 本机崩溃 / 异常日志（#95）：主进程落盘，只读缓存进诊断报告
  try{ if(window.khCrashLog) window.khCrashLog.get().then(function(l){ window.KH_CRASH_LOG = Array.isArray(l) ? l : []; }).catch(function(){}); }catch(e){}
  // 上次非正常退出标记（#96）：读到后提示并引导查看诊断报告
  try{ if(window.khStartupState) window.khStartupState.get().then(function(s){
    var lc = s && s.lastCrash;
    if(lc){ window.KH_LAST_CRASH = lc; setTimeout(function(){ toast('检测到上次非正常退出（' + (lc.kind || '崩溃') + '）：可到「问题」页复制诊断报告反馈'); }, 1200); }
  }).catch(function(){}); }catch(e){}
  // 桌面桥专属按钮：无对应桥（纯网页 / HAP）时隐藏，避免点了只报「不支持」
  try{
    var extBtn = byId('btnExternal');
    if(extBtn && !window.khExternal) extBtn.style.display = 'none';
    var castBtn = byId('btnCast');
    if(castBtn && !(window.khCast && window.khCast.discover)) castBtn.style.display = 'none';
    var dlCurBtn = byId('btnDlCurrent');
    if(dlCurBtn && !window.khDl) dlCurBtn.style.display = 'none';
  }catch(e){}
  try{
    if(window.khDownload) window.khDownload.on(function(st){
      if(!st) return;
      if(st.state === 'done'){
        toast('下载完成：' + (st.filename || ''));
        khNotifyPush('下载完成', st.filename || '文件已下载到本机');
      }
      else if(st.state === 'start'){ toast('开始下载：' + (st.filename || '')); }
    });
  }catch(e){}
  // 全局媒体快捷键（#116 / 1.7.91 #52）：播放暂停、上下部、静音、置顶；无桌面桥时不绑定
  try{
    if(window.khShortcut) window.khShortcut.on(function(action){
      if(action === 'playpause' && typeof togglePlay === 'function'){ togglePlay(); }
      else if(action === 'next'){ khStepMovie(1); }
      else if(action === 'prev'){ khStepMovie(-1); }
      else if(action === 'mute' && typeof toggleMute === 'function'){ toggleMute(); }
      else if(action === 'top'){ khToggleTop(); }
    });
  }catch(e){}
  // 1.7.91 本机能力同步：把快捷键 / 外部播放器 / 通知策略 / 置顶推给主进程（缺桥时自动跳过）
  try{ if(typeof khB8Sync === 'function') khB8Sync(); }catch(e){}
  // 1.7.94 #75：订阅主进程 b8 变更广播，另一处改了（另开窗口 / 托盘）界面立即跟上
  try{ if(typeof khB8Watch === 'function') khB8Watch(); }catch(e){}
  // 1.7.94 #37 网络族：把本机选择的模式/DNS 推给主进程落盘（IPv4-only 下次启动生效）
  try{ if(typeof khNetPush === 'function') khNetPush(); }catch(e){}
  // 1.7.94 远端配置：启动 8 秒后静默拉一次（公告 / 锁定 / 默认值 / 灰度 / 云端偏好），
  // 之后每 6 小时再拉一次；中枢不可达就保持本机缓存，不弹错、不阻塞首屏。
  // 1.7.95 自动升级（P1-07/08）：启动先同步一次主进程状态（面板要显示当前版本与上次结果），
  // 主进程发现新版 / 下载完 / 校验失败时经 kh:auto-update 推事件，这里刷新并 toast 一次。
  try{
    if(window.khAutoUpdate){
      khAuRefresh().then(function(){ try{ if(state.view === 'settings') render(); }catch(e){} });
      window.__khAuOff = window.khAutoUpdate.onEvent(function(ev){
        try{
          var t = (ev && ev.type) || '';
          if(t === 'ready') toast('新版本已下载并通过校验，重启应用后安装');
          else if(t === 'update-available') toast('发现新版本（当前策略只提示，不自动下载）');
          else if(t === 'verify-failed') toast('安装包校验不通过，已删除，不会安装');
          else if(t === 'install-skipped') toast('未执行静默安装：' + ((ev.payload && ev.payload.reason) || ''));
          else if(t === 'download-failed' || t === 'check-failed') toast('升级检查失败：' + ((ev.payload && (ev.payload.reason || ev.payload.attempts)) || ''));
        }catch(e0){}
        khAuRefresh().then(function(){ try{ if(state.view === 'settings') render(); }catch(e1){} });
      });
    }
  }catch(e){}
  // 1.7.180 视频解码方式：启动同步一次保存值与当前进程实际生效值，设置页显示「当前运行」。
  try{
    if(window.khDecode && typeof window.khDecode.get === 'function'){
      window.khDecode.get().then(function(r){
        if(r && r.ok){ window.__khDecodeInfo = r; try{ khUpdateDecodeBtn(); }catch(e0){} try{ if(state.view === 'settings') render(); }catch(e0){} }
      }).catch(function(){});
    }
  }catch(e){}
  // 1.7.95 电视与遥控（P0-03）：先按 kh_tv 判定形态打 body.kh-tv（决定字号与焦点环），
  // 再绑遥控返回 / 菜单键；返回逻辑自下而上：播放器 → 非首页 → 都不吃就派发 Esc 兜底。
  try{
    if(window.KHTV){
      window.KHTV.apply();
      window.KHTV.onBack(function(){
        if(els.player && els.player.classList.contains('show')){ closePlayer(); return true; }
        if(state.view && state.view !== 'home'){ state.view = 'home'; try{ render(); }catch(e){} return true; }
        return false;
      });
      window.KHTV.bind();
      window.addEventListener('resize', function(){ try{ window.KHTV.apply(); }catch(e){} });
    }
    khTvNavInstall();   /* 方向键焦点导航（此前只定义未安装） */
  }catch(e){}
  // 1.7.95 账号与遥控（P1-02/P2-B09）：启动后排空一次云端（默认开，可在设置里关），
  // 再启动遥控轮询——手机发来的指令只走白名单，落到播放器动作上。
  try{
    if(window.KHACCT){
      if(Number(getStore('kh_acct_auto', 1)) === 1){
        setTimeout(function(){
          try{
            window.KHACCT.sync(window.KHACCT.hub()).then(function(){
              try{ if(state.view === 'settings') render(); }catch(e0){}
            }).catch(function(){});
          }catch(e1){}
        }, 20000);
      }
      window.__khAcctStop = window.KHACCT.startRemote(function(cmd){
        var inPlayer = !!(els.player && els.player.classList.contains('show'));
        if(cmd === 'playpause'){ if(inPlayer && typeof togglePlay === 'function') togglePlay(); return; }
        if(cmd === 'seekback'){ if(inPlayer && typeof seekBy === 'function') seekBy(-10); return; }
        if(cmd === 'seekfwd'){ if(inPlayer && typeof seekBy === 'function') seekBy(10); return; }
        if(cmd === 'volup'){ if(typeof applyVolume === 'function') applyVolume(state.userVolume + 0.1, true); return; }
        if(cmd === 'voldown'){ if(typeof applyVolume === 'function') applyVolume(state.userVolume - 0.1, true); return; }
        if(cmd === 'next'){ if(typeof khStepMovie === 'function') khStepMovie(1); return; }
        if(cmd === 'prev'){ if(typeof khStepMovie === 'function') khStepMovie(-1); return; }
        if(cmd === 'back'){
          if(inPlayer && typeof closePlayer === 'function'){ closePlayer(); return; }
          if(state.view && state.view !== 'home'){ state.view = 'home'; try{ render(); }catch(e2){} }
          return;
        }
      }, { period: 2500 });
    }
  }catch(e){}
  try{
    if(typeof khRemoteLoad === 'function'){
      /* 同步任务一定要吃掉 rejection：try/catch 抓不到 Promise，热重装后
         「访问口令错误」会以 Uncaught (in promise) 刷日志。 */
      setTimeout(function(){ try{ var p = khRemoteLoad(); if(p && p.catch) p.catch(function(){}); }catch(e){} }, 8000);
      if(!window.__khRemoteTimer){
        window.__khRemoteTimer = setInterval(function(){
          try{ if(!document.hidden){ var p = khRemoteLoad(); if(p && p.catch) p.catch(function(){}); } }catch(e){}
        }, 6 * 3600 * 1000);
      }
    }
  }catch(e){}
  /* 中枢点播库自动拉取（1.7.126）：设备不再需要手填「远程配置」地址或粘贴 JSON。
     走 /vod-config.json（公开、CORS 对 HAP 的 origin 'null' 放行），结构与 applyRemoteData 同构。
     失败静默：中枢不在线时按本机已入库的片源继续用，不打扰用户。 */
  try{
    if(typeof khVodPull === 'function'){
      setTimeout(function(){
        try{
          var p = khVodPull(true);
          /* 1.7.126：拉取完成后补一次体检，让上报里的资源数用真实条数而不是启动瞬间的 0 */
          if(p && p.then) p.then(function(d){ try{ if(d && typeof runIssueSelfCheck === 'function') runIssueSelfCheck(false); }catch(e){} });
          if(p && p.catch) p.catch(function(){});
        }catch(e){}
      }, 6000);
      if(!window.__khVodTimer){
        window.__khVodTimer = setInterval(function(){
          try{ if(!document.hidden){ var p = khVodPull(true); if(p && p.catch) p.catch(function(){}); } }catch(e){}
        }, 10 * 60 * 1000);
      }
      /* 1.7.190：后台追更/扩容完成后不等 10 分钟定时，也不等重启。
         每分钟轻量看一次追更与采集状态，发现追更轮次结束或采集入库结束就立刻拉新快照。 */
      if(!window.__khVodWatchTimer){
        var _khVodWatchSig = '';
        window.__khVodWatchTimer = setInterval(function(){
          try{
            if(document.hidden) return;
            var _b = (typeof khVodHubBase === 'function') ? khVodHubBase() : '';
            if(!_b) return;
            var _j = function(u){ return khFetch(u, { cache:'no-store' }).then(function(r){ return r && r.ok ? r.json() : null; }).catch(function(){ return null; }); };
            Promise.all([_j(_b + '/api/vod/refresh'), _j(_b + '/api/vod/collect/status')]).then(function(a){
              var rf = a[0] || {}, ac = a[1] || {};
              var sig = [rf.lastAt || '', rf.lastUpdated || 0, ac.finishedAt || 0, ac.added || 0].join('|');
              if(!_khVodWatchSig){ _khVodWatchSig = sig; return; }
              if(sig !== _khVodWatchSig){
                _khVodWatchSig = sig;
                try{ var p2 = khVodPull(true); if(p2 && p2.catch) p2.catch(function(){}); }catch(e2){}
              }
            });
          }catch(e){}
        }, 60 * 1000);
      }
    }
  }catch(e){}
  // 首启声明：未同意过条款则弹层，同意时间存本机
  try { khFirstRunConsent(); } catch(e){}
  // 字号调节：恢复上次设置（zoom 缩放整页，Chromium/ArkWeb 均支持）
  try { applyFontScale(); } catch(e){}
  // 网络代理：按上次保存的模式应用（跟随系统 / 直连 / 手动），失败不影响启动
  try {
    var _px = getStore('kh_proxy', null);
    if(_px && window.khProxy) window.khProxy.set({ mode: _px.mode || 'system', server: _px.server || '' });
  } catch(e){}
  // 仓自带直播源：先用上次解析结果并入直播频道，再后台拉取刷新（不阻塞首屏）
  try { khSyncWhLives(function(n){ if(n) setTimeout(function(){ try { (typeof khSafeRender === 'function' ? khSafeRender : render)(); } catch(e){} }, 80); }); } catch(e){}
  // 1.7.166 社区直播源 clbug：缓存先用、后台刷新，拿回来补进直播面板
  try { khSyncClbug(function(n){ if(n) setTimeout(function(){ try { (typeof khSafeRender === 'function' ? khSafeRender : render)(); } catch(e){} }, 120); }); } catch(e){}
  // 夜间/长辈模式：恢复上次设置
  try { khApplyDisplay(); } catch(e){}
  // 1.7.94 #78 皮肤包：把上次应用的配色包重新注入（无包就跟随内置皮肤）
  try { if(typeof khThemePaint === 'function') khThemePaint(); } catch(e){}
  // 界面语言 + 搜索联想
  try { khApplyLang(); } catch(e){}
  try { khSuggestBind(); } catch(e){}
  // 启动埋点：脚本就绪到首屏渲染完成的耗时，存本机并在设置页「版本与升级」展示，
  // 同时写进诊断报告（不混入问题列表，避免每次启动刷屏）
  try {
    var _bootMs = Math.round(performance.now());
    setStore('kh_boot_ms', _bootMs);
  } catch(e){}
  // TV / 方向键焦点导航
  try { khTvNavInstall(); } catch(e){}
  // 升级失败检测：上次升级版本没变则提示并提供回滚入口
  try { khCheckUpgradePending(); } catch(e){}
  // 字幕字号 / 位置
  try { khApplySubStyle(); } catch(e){}
  // P2：焦点框 / 卡片密度 / 字幕字体描边（台账 #161）
  try { khP2Apply(); } catch(e){}
  // P2：音量键归属（遥控 / 键盘媒体键看是否接管）
  try {
    document.addEventListener('keydown', function(e){
      var k = e && e.key ? String(e.key) : '';
      var typing = e && e.target && e.target.tagName ? ['INPUT','TEXTAREA','SELECT'].indexOf(e.target.tagName) >= 0 : false;
      if(k === 'MediaPlayPause'){
        if(typing) return;
        e.preventDefault();
        if(els.player && els.player.classList.contains('show')) togglePlay();
        return;
      }
      var volUp = (k === 'AudioVolumeUp' || k === 'VolumeUp' || k === 'MediaVolumeUp');
      var volDn = (k === 'AudioVolumeDown' || k === 'VolumeDown' || k === 'MediaVolumeDown');
      var volMu = (k === 'AudioVolumeMute' || k === 'VolumeMute');
      if(!volUp && !volDn && !volMu) return;
      var target = 'app';
      try { target = window.KHP2 ? KHP2.volTarget(khP2Cfg().volKeys) : 'app'; } catch(e2){ target = 'app'; }
      if(target === 'system') return;   // 交给系统：不拦截、不改应用音量
      e.preventDefault();
      if(volMu){ applyVolume(0, true); return; }
      var cur = (isFinite(state.userVolume) ? state.userVolume : 1);
      applyVolume(cur + (volUp ? 0.1 : -0.1), true);
    });
  } catch(e){}
  // 开机静默巡检：启动 20 秒后探测片源与自建站点可达性（复用 10 分钟缓存，不打扰用户；
  // 全部线路失效的片子会带「⚠ 线路不可用」角标，进入对应页面时可见）
  setTimeout(function(){
    try { probeMovieSources(false); } catch(e){}
    try { probeCustomSites(false); } catch(e){}
  }, 20000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { khApplyDeliveryPlan(); khReportDevice(); khHeartbeat(); khQueuePoller(); }
  });
} catch (e) {}


/* 自检入口：便于无头浏览器验证「点击即播」链路。
   ?selftest=1     自动播放第一部（在线主源，验证多源回退）
   ?selftest=local 自动播放第一部的备用线路（验证换源链路）
   ?selftest=sites 落在网站管理视图 */
if(/[?&]selftest=1/.test(location.search)){
  setTimeout(function(){ var a0 = allMovies()[0]; if(a0) openPlayer(a0); }, 60);
}
if(/[?&]selftest=local/.test(location.search)){
  setTimeout(function(){ var a0 = allMovies()[0]; if(a0) openPlayer(a0, 2); }, 60);
}
/* 预览入口：?view=live 只停在直播频道列表，不自动播放 */
if(/[?&]view=live(?:&|$)/.test(location.search)){
  state.view = 'live'; render();
}
/* 启动进上次看的直播（台账 #161 / 清单 34）：开关默认关；开时 900ms 后直接起播上次的台。
   自检入口（?selftest=）与显式 ?view=live 优先，不被自动起播抢走焦点。 */
if(!/[?&](selftest|view)=/.test(location.search)){
  try{
    var _autoLive = !!(khP2Cfg() || {}).liveAutoStart;
    var _lastLive = _autoLive ? String(getStore('kh_last_live', '') || '') : '';
    if(_autoLive && _lastLive){
      var _lch = null, _larr = window.LIVE_CHANNELS || [];
      for(var _li = 0; _li < _larr.length; _li++){
        if(_larr[_li] && String(_larr[_li].id) === _lastLive){ _lch = _larr[_li]; break; }
      }
      if(_lch){
        setTimeout(function(){
          try{
            state.view = 'live'; render();
            if(typeof liveMovieObj === 'function' && typeof openPlayer === 'function'){
              openPlayer(liveMovieObj(_lch), 0);
              toast('按上次记录进入直播：' + (_lch.name || _lch.title || _lastLive));
            }
          }catch(e){}
        }, 900);
      }
    }
  }catch(e){}
}
/* 直播自检：三条独立播放路径，不依赖频道库具体数量。
   live       = 第一个频道，从网络主源起播（验证点开直接播真实直播）
   livehls    = 直接加载网络 HLS 直播流（验证原生 / hls.js 引擎分层）
   liveonline = 带真实网络源的频道，从在线源起播（验证网络直播 + 看门狗） */
var liveSelfTest = /[?&]selftest=(live|livehls|liveonline)(?:&|$)/.exec(location.search);
if(liveSelfTest){
  state.view = 'live'; render();
  var liveMode = liveSelfTest[1];
  setTimeout(function(){
    if(liveMode === 'livehls'){
      var ch = {id:'selftest_hls', no:1, name:'网络 HLS 自检', group:'自检', logo:'H',
                color:'#2E86C1', epg:EPG_NEWS, net:true,
                sources:[{label:'网络 HLS 源', url:'http://124.165.251.82:85/tsfile/live/0001_1.m3u8?key=txiptv&playlive=1&authid=0'}]};
      openPlayer(liveMovieObj(ch), 0);
    } else if(liveMode === 'liveonline'){
      var netCh = LIVE_CHANNELS.filter(function(c){ return c.net; })[0];
      openLiveChannel(netCh, 0);
    } else {
      openLiveChannel(LIVE_CHANNELS[0], 0);
    }
  }, 80);
}
/* 直播页时钟（仅改文本，不触发 render） */
setInterval(function(){
  var hc = document.getElementById('heroClock');
  var lc = document.getElementById('lbClock');
  if(!hc && !lc) return;
  var d = new Date(), p = function(n){ return (n < 10 ? '0' : '') + n; };
  var t = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  if(hc) hc.textContent = t;
  if(lc) lc.textContent = t;
}, 1000);

/* ================= 剩余六项能力（客户端侧） =================
   远程功能开关由服务端 /api/features 过滤后下发；此处实现：
   儿童时段模式 / 双端接力 / 聚合搜索 / 双指标选源 / 升级遥测
   ============================================================ */
(function(){
  var X = window.KH_EXTRAS = window.KH_EXTRAS || {};

  function j(u){
    try{ return khFetch(u,{cache:'no-store'}).then(function(r){ return r.json(); }); }
    catch(e){ return Promise.resolve(null); }
  }
  function jp(u,b){
    try{ return khFetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})}).then(function(r){ return r.json(); }); }
    catch(e){ return Promise.resolve(null); }
  }
  function say(s){ try{ if(typeof toast==='function') toast(s); else alert(s); }catch(e){} }

  /* ---- 1) 儿童时段模式 ---- */
  function kidBanner(d, off){
    var bar = document.getElementById('khKidBar');
    if(!bar && !off){
      bar = document.createElement('div'); bar.id = 'khKidBar';
      bar.setAttribute('style','position:fixed;left:0;right:0;top:0;z-index:9995;background:#7A2E3A;color:#FFE6EA;' +
        'font:13px/1.4 sans-serif;padding:9px 14px;display:flex;justify-content:space-between;align-items:center');
      bar.innerHTML = '<span>🔒 儿童时段（' + (d.window && d.window.start) + '–' + (d.window && d.window.end) +
        '）已屏蔽：' + ((d.blockGroups || []).join('、') || '敏感分组') + '</span>';
      var btn = document.createElement('button');
      btn.textContent = '解锁'; btn.setAttribute('style','border:0;border-radius:12px;padding:5px 12px;background:#FFE6EA;color:#7A2E3A;cursor:pointer');
      btn.onclick = function(){
        var cfg = X.kidCfg || {};
        var pin = cfg.pin || '';
        var input = '';
        try{ input = prompt('输入 4 位解锁码：') || ''; }catch(e){ input = ''; }
        if(pin && input.trim() !== pin){ say('解锁码不对'); return; }
        if(!pin){ say('未设置解锁码，正在关闭儿童时段'); }
        jp('/api/config/kid',{enabled:false}).then(function(r){
          if(r && r.ok){ applyKid({ok:true, inside:false, blockGroups:[], window:{}}); say('已关闭儿童时段'); }
          else say('取消失败');
        });
      };
      bar.appendChild(btn);
      document.body.appendChild(bar);
    }
    if(off && bar && bar.parentNode) bar.parentNode.removeChild(bar);
  }
  function applyKid(d){
    if(!d || !d.ok) return;
    X.kidCfg = d.config || X.kidCfg || {};
    if(!window.__KID_ALL_LIVE) window.__KID_ALL_LIVE = (window.LIVE_CHANNELS || []).slice();
    var block = (d.blockGroups || []).map(function(x){ return String(x).trim().toLowerCase(); }).filter(Boolean);
    if(d.inside && block.length){
      window.LIVE_CHANNELS = window.__KID_ALL_LIVE.filter(function(c){
        return block.indexOf(String((c && c.group) || '').toLowerCase()) < 0;
      });
      kidBanner(d, false);
    } else {
      window.LIVE_CHANNELS = window.__KID_ALL_LIVE;
      kidBanner(d, true);
    }
    try{ if(typeof render === 'function') render(); }catch(e){}
  }
  function loadKid(){
    j('/api/config/kid').then(function(d){
      if(!d || !d.ok) return;
      X.kidCfg = d.config || {};
      if(d.enabled){
        try{ console.log('[儿童时段] 启用 · 窗口 ' + (d.window && d.window.start) + '–' + (d.window && d.window.end) +
          ' · 当前' + (d.inside ? '在时段内' : '不在时段内') + ' · 本机 ' + d.local); }catch(e){}
      }
      applyKid(d);
    });
  }
  X.kidUI = function(){
    var cur = X.kidCfg || {};
    var on = !cur.enabled;
    var start = prompt('时段开始（HH:MM），留空保持 ' + ((cur.window && cur.window.start) || '21:00'), (cur.window && cur.window.start) || '21:00');
    var end = prompt('时段结束（HH:MM），留空保持 ' + ((cur.window && cur.window.end) || '06:00'), (cur.window && cur.window.end) || '06:00');
    var gs = prompt('要屏蔽的分组（逗号分隔），留空保持 ' + ((cur.blockGroups || []).join('、') || '成人,福利,午夜'), (cur.blockGroups || []).join(','));
    jp('/api/config/kid',{
      enabled: on,
      window:{ start:(start || (cur.window && cur.window.start) || '21:00').trim(), end:(end || (cur.window && cur.window.end) || '06:00').trim() },
      blockGroups:(gs || '').split(/[,，]/).map(function(s){ return s.trim(); }).filter(Boolean)
    }).then(function(r){
      if(r && r.ok){ say(on ? '儿童时段已开启' : '儿童时段已关闭'); loadKid(); }
      else say('保存失败：' + ((r && r.error) || ''));
    });
  };

  /* ---- 2) 双端接力 ---- */
  function favList(){
    var out = [];
    try{ out = (typeof getFav === 'function') ? getFav() : JSON.parse(localStorage.getItem('kh_fav') || '[]'); }catch(e){ out = []; }
    return Array.isArray(out) ? out : [];
  }
  X.handoffMake = function(){
    var favs = favList();
    jp('/api/handoff',{ payload:{ kind:'favorites', product:'鸿汇影桌面版', favorites:favs,
      at:new Date().toISOString() } }).then(function(d){
      if(!d || !d.ok){ say('生成失败：' + ((d && d.error) || '')); return; }
      X.handoffCode = d.code;
      try{ localStorage.setItem('kh_handoff_code', d.code); }catch(e){}
      alert('接力码：' + d.code + '\n约 ' + Math.round((d.expiresIn || 600) / 60) + ' 分钟有效，一次性。\n' +
        '在开鸿设备的「双端接力」里输码即可取回 ' + favs.length + ' 个收藏。');
    });
  };
  X.handoffTake = function(){
    var code = '';
    try{ code = prompt('输入桌面端生成的 6 位接力码：') || ''; }catch(e){ code = ''; }
    if(!code.trim()) return;
    j('/api/handoff/get?code=' + encodeURIComponent(code.trim())).then(function(d){
      if(!d || !d.ok){ say('接力失败：' + ((d && d.error) || '')); return; }
      var favs = (d.payload && d.payload.favorites) || [];
      if(!favs.length){ say('接力内容里没有收藏'); return; }
      try{
        if(typeof setStore === 'function') setStore('kh_fav', favs); else localStorage.setItem('kh_fav', JSON.stringify(favs));
      }catch(e){}
      say('已取回 ' + favs.length + ' 个收藏');
      setTimeout(function(){ location.reload(); }, 900);
    });
  };

  /* ---- 3) 聚合搜索（一个框搜遍远端全目录） ---- */
  X.searchAll = function(q){
    var kw = q || '';
    if(!kw){ try{ kw = prompt('关键词（频道 / 平台 / 地区 / 电视台名）：') || ''; }catch(e){ kw = ''; } }
    if(!kw.trim()) return;
    j('/api/search?q=' + encodeURIComponent(kw.trim()) + '&limit=40').then(function(d){
      var p = document.getElementById('khSearchAllPanel');
      if(!p){ p = document.createElement('div'); p.id = 'khSearchAllPanel'; document.body.appendChild(p); }
      p.setAttribute('style','position:fixed;left:50%;top:8%;transform:translateX(-50%);z-index:9996;width:min(680px,92vw);' +
        'max-height:76vh;overflow:auto;background:#12151F;color:#E7ECF5;border:1px solid #2A2F40;border-radius:14px;' +
        'padding:16px;font:13px/1.5 sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.55)');
      if(!d || !d.ok){
        p.innerHTML = '<div style="font-weight:700;margin-bottom:8px">🌐 聚合搜索</div><div style="color:#9AA6C4">' +
          ((d && d.error) || '没有结果') + '</div><div style="text-align:right;margin-top:10px"><span id="khSaClose" style="color:#9AA6C4;cursor:pointer">关闭</span></div>';
      } else {
        var rows = (d.rows || []).map(function(r, i){
          return '<div style="padding:8px 0;border-bottom:1px solid rgba(255,255,255,.08)">' +
            '<div style="font-weight:700">' + (r.name || '') + ' <span style="color:#8A8FA3;font-weight:400">' +
            (r.group ? '· ' + r.group : '') + (r.region ? ' · ' + r.region : '') + '</span></div>' +
            '<div style="color:#9AA6C4;font-size:12px;margin:2px 0 6px">' + r.usable + ' / ' + r.sources + ' 路可用' +
            (r.bestLabel ? ' · 推荐 ' + r.bestLabel : '') + '</div>' +
            (r.bestUrl ? '<button data-url="' + String(r.bestUrl).replace(/"/g, '&quot;') + '" data-name="' +
              String(r.name || '').replace(/"/g, '&quot;') + '" style="border:0;border-radius:9px;' +
              'padding:5px 11px;background:#262B3B;color:#E7ECF5;cursor:pointer;margin-right:6px">站内播放</button>' +
              '<button data-copy="' + i + '" style="border:0;border-radius:9px;padding:5px 11px;background:#262B3B;' +
              'color:#E7ECF5;cursor:pointer">复制链接</button>' : '') + '</div>';
        }).join('');
        p.innerHTML = '<div style="font-weight:700;margin-bottom:6px">🌐 聚合搜索 · 「' + kw.trim() + '」命中 ' +
          d.total + ' 条' + (d.truncated ? '（显示前 40）' : '') + '</div>' + (rows || '<div style="color:#9AA6C4">没有匹配</div>') +
          '<div style="text-align:right;margin-top:10px"><span id="khSaClose" style="color:#9AA6C4;cursor:pointer">关闭</span></div>';
        Array.prototype.forEach.call(p.querySelectorAll('button[data-url]'), function(b){
          b.onclick = function(){
            var name = b.getAttribute('data-name') || '';
            var url = b.getAttribute('data-url') || '';
            var local = (window.LIVE_CHANNELS || []).filter(function(c){ return String(c.name || '') === name; })[0];
            if(local && typeof openLiveChannel === 'function'){
              p.style.display = 'none';
              openLiveChannel(local, 0);
              return;
            }
            /* 本地没有这个条目：走内置播放器直接放，不再跳系统浏览器 */
            if(typeof openPlayer === 'function' && typeof customMovie === 'function'){
              p.style.display = 'none';
              try{
                var mo = customMovie(url);
                if(mo && name) mo.title = name;
                openPlayer(mo);
                return;
              }catch(e){}
            }
            window.open(url, '_blank');
          };
        });
        Array.prototype.forEach.call(p.querySelectorAll('button[data-copy]'), function(b){
          b.onclick = function(){
            var r = d.rows[Number(b.getAttribute('data-copy'))];
            try{ if(typeof copyText === 'function'){ copyText(r.bestUrl, '线路链接'); return; } }catch(e){}
            try{ localStorage.setItem('kh_last_url', r.bestUrl); }catch(e2){}
            alert(r.bestUrl);
          };
        });
      }
      var cl = document.getElementById('khSaClose');
      if(cl) cl.onclick = function(){ p.style.display = 'none'; };
    });
  };

  /* ---- 4) 双指标选源（成功率 60% + 时延 40%） ---- */
  X.rankSources = function(){
    say('正在按「成功率 + 时延」重排线路 …');
    j('/api/stats/source-rank?limit=300').then(function(d){
      if(!d || !d.ok){ say('评分失败：' + ((d && d.error) || '')); return; }
      var byName = {};
      (d.rows || []).forEach(function(r){ byName[String(r.name).trim()] = r; });
      var changed = 0;
      (window.LIVE_CHANNELS || []).forEach(function(c){
        var r = byName[String(c.name || '').trim()];
        if(!r || !r.ranked || !r.ranked.length) return;
        var order = {};
        r.ranked.forEach(function(x, i){ order[x.url] = i; });
        var s = (c.sources || []).slice();
        if(s.length < 2) return;
        s.sort(function(a, b){
          var ia = order[a.url], ib = order[b.url];
          if(ia === undefined && ib === undefined) return 0;
          if(ia === undefined) return 1;
          if(ib === undefined) return -1;
          return ia - ib;
        });
        if(JSON.stringify(s) !== JSON.stringify(c.sources)){ c.sources = s; changed++; }
      });
      X.rankApplied = changed;
      say(changed ? ('已按评分重排 ' + changed + ' 个频道的线路（首选线路置顶）') : '线路顺序已是最优');
    });
  };

  /* ---- 5) 升级遥测 ---- */
  function tel(stage, extra){
    var v = window.KH_FEATURE_VERSION || {};
    var body = {
      stage: stage,
      versionName: v.versionName || '',
      versionCode: v.versionCode || v.count || 0,
      platform: 'windows',
      deviceId: (function(){ try{ return localStorage.getItem('kh_device_id') || ''; }catch(e){ return ''; } })()
    };
    if(extra) Object.keys(extra).forEach(function(k){ body[k] = extra[k]; });
    return jp('/api/telemetry/update', body);
  }
  X.tel = tel;
  function wrapTelemetry(fnName, stage){
    var orig = window[fnName];
    if(typeof orig !== 'function') return;
    window[fnName] = function(){
      try{
        var r = orig.apply(this, arguments);
        tel(stage, {ok:true});
        return r;
      }catch(e){
        tel(stage, {ok:false, error:StringkhErrText(e)});
        throw e;
      }
    };
  }
  wrapTelemetry('khFeatureUpdateCheck', 'check');
  wrapTelemetry('khFeatureAutoUpdate', 'install');
  wrapTelemetry('khFeatureUpdatePublish', 'publish');

  /* ==== 系统版本自动适配：旧系统 / 深开鸿 5.x(API14) / 6.x 共用同一套代码 ==== */
  function osEnv(){
    var info = window.__KH_OS || null;
    var ua = (navigator && navigator.userAgent) || '';
    var m = /OpenHarmony\s*([\d.]+)/i.exec(ua) || /HarmonyOS[-\s]*([\d.]+)/i.exec(ua) || /ArkWeb\/([\d.]+)/i.exec(ua);
    var api = info && Number(info.sdkApiVersion) || 0;
    var ver = (info && (info.osFullName || info.osVersion || info.api)) || (m && m[1]) || '';
    var dev = String((info && info.deviceType) || '').toLowerCase();
    var name = String((info && (info.distributionOSName || info.osFullName)) || '') + ' ' + ua;
    return {
      ver: String(ver || ''),
      api: api,
      device: dev,
      kaihong: /Kaihong|开鸿/i.test(name),
      desktop: dev === '2in1' || dev === 'pc' || dev === 'default',
      harmony: !!(info || /OpenHarmony|HarmonyOS|ArkWeb|Kaihong/i.test(ua))
    };
  }
  function applyOsAdapt(){
    var os = osEnv();
    var de = document.documentElement;
    de.setAttribute('data-os', os.harmony ? 'harmony' : 'desktop');
    de.setAttribute('data-os-ver', os.ver);
    de.setAttribute('data-os-api', String(os.api || 0));
    de.setAttribute('data-os-form', os.desktop ? 'desktop' : (os.device || 'default'));
    if(os.kaihong) de.setAttribute('data-os-brand', 'kaihong');
    /* 新系统判定：深开鸿 5.0.2(API14) 起与 6.x 同等按新版处理（ArkWeb 新内核 + 桌面窗口化） */
    var major = Number((os.ver || '0').split('.')[0]) || 0;
    var newOs = os.harmony && (os.api >= 14 || major >= 6);
    de.setAttribute('data-os-gen', newOs ? 'new' : 'old');
    var st = document.getElementById('kh-os-style');
    if(!st){
      st = document.createElement('style');
      st.id = 'kh-os-style';
      (document.head || de).appendChild(st);
    }
    st.textContent =
      'html,body{min-height:100%;}body{overscroll-behavior:none;' +
      '-webkit-overflow-scrolling:touch;}' +
      'body{padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right);}' +
      (newOs && !os.desktop ? 'body{padding-bottom:env(safe-area-inset-bottom);}' : '') +
      (newOs ? '.kh-player video,.player video{object-fit:contain;}html{-webkit-text-size-adjust:100%;}' : '');
    window.KH_OS = os;
    try{ window.KH_OS_ADAPT = newOs ? 'new' : 'old'; }catch(e){}
  }
  try{ applyOsAdapt(); }catch(e){}
  window.applyOsAdapt = applyOsAdapt;   /* 供 HAP 壳在系统信息就绪后重算 */
  /* 上报一次系统版本，客户端不再靠猜；同一会话只发一次 */
  try{
    if(!sessionStorage.getItem('kh_os_sent')){
      var o = osEnv();
      tel('os', {os: o.ver, api: o.api, harmony: o.harmony ? 1 : 0});
      sessionStorage.setItem('kh_os_sent', '1');
    }
  }catch(e){}

  /* ---- 6) 功能分发：把新动作挂到扩展工具面板 ---- */
  var origRun = window.khRunFeature;
  if(typeof origRun === 'function'){
    window.khRunFeature = function(f){
      var a = (f && f.action) || '';
      if(a === 'builtin:kidmode'){ X.kidUI(); return; }
      if(a === 'builtin:handoff'){ X.handoffMake(); return; }
      if(a === 'builtin:handofftake'){ X.handoffTake(); return; }
      if(a === 'builtin:searchall'){ X.searchAll(); return; }
      if(a === 'builtin:rank'){ X.rankSources(); return; }
      return origRun.apply(this, arguments);
    };
  }

  loadKid();
  /* 自动备份（台账 #160）：等首屏稳定后再跑，到期就静默写一份到备份目录；失败不打断使用 */
  setTimeout(function(){ try{ khBakAutoTick(); }catch(e){} }, 4200);
  /* 启动拉取：云端推荐位 / 更新通道 / 本机追剧订阅；失败静默保留本机缓存 */
  try{ refreshPromo(); refreshChannel(); refreshWatchSubFromServer(); checkWatchSub(); if(typeof khVodUpdatesCheck === 'function') khVodUpdatesCheck(true); }catch(e){}
  /* 每 5 分钟重判一次：进入/离开儿童时段自动生效，不用重启客户端 */
  setInterval(function(){
    j('/api/config/kid').then(function(d){
      if(!d || !d.ok) return;
      var was = !!(X.kid && X.kid.inside);
      X.kid = d;
      if(d.inside !== was || d.enabled !== !!(X.kidCfg && X.kidCfg.enabled)){
        applyKid(d);
      } else if(d.inside){
        kidBanner(d, false);   // 横幅被人关掉也会补回来
      }
    });
  }, 5 * 60 * 1000);
  document.addEventListener('keydown', function(e){
    if(e && e.key === 'Escape'){ var p = document.getElementById('khSearchAllPanel'); if(p) p.style.display = 'none'; }
  });
})();

/* ---------------- 1.7.103 环境自检 ---------------- */
function khSelfCheck(){
  /* 1.7.161：版本号优先取页面自身的 KH_APP_VERSION（与顶栏/诊断包同源）。此前取 KH_SERVICE.release，
     客户机升级后内嵌中枢的 release 还是上一次的缓存（显示 1.7.157），与实际版本对不上。 */
  var _ver = '';
  try{ _ver = String(window.KH_APP_VERSION || '') || ((window.KH_SERVICE && window.KH_SERVICE.release && window.KH_SERVICE.release.versionName) || ''); }
  catch(e){ _ver = ((window.KH_SERVICE && window.KH_SERVICE.release && window.KH_SERVICE.release.versionName) || ''); }
  var r = { at: Date.now(), ua: (navigator.userAgent || ''), ver: _ver, build: ((window.KH_SERVICE && (window.KH_SERVICE.hubBuildId || window.KH_SERVICE.buildId)) || ''), desktop: false, env: null, storage: null, hub: null };
  try{
    var k = 'kh_probe_' + Date.now();
    localStorage.setItem(k, '1'); localStorage.removeItem(k);
    r.storage = { ok: true };
  }catch(e){ r.storage = { ok: false, msg: (e && e.message) || 'localStorage 不可用' }; }
  setStore('kh_selfcheck', r); setStore('kh_selfcheck_at', r.at);
  if(window.khEnvInfo && window.khEnvInfo.get){
    r.desktop = true;
    try{
      window.khEnvInfo.get().then(function(info){
        r.env = info || {};
        try{ if(info && info.hw){ window.__KH_HW = info.hw; localStorage.setItem('kh_hw_info', JSON.stringify(info.hw)); } }catch(e){}
        setStore('kh_selfcheck', r);
        if(state.view === 'issues') render();
      }).catch(function(e){
        r.env = { error: 'env-info 调用失败：' + ((e && e.message) || '未知') };
        setStore('kh_selfcheck', r);
        if(state.view === 'issues') render();
      });
    }catch(e){ r.env = { error: 'env-info 调用异常' }; setStore('kh_selfcheck', r); }
  }
  khHubProbe(r);
  return r;
}
function khHubProbe(r){
  var t0 = Date.now();
  try{
    khFetch('/health', { cache: 'no-store' }).then(function(res){
      r.hub = { ok: !!res.ok, status: res.status, ms: Date.now() - t0 };
      setStore('kh_selfcheck', r);
      if(state.view === 'issues') render();
    }).catch(function(e){
      r.hub = { ok: false, msg: (e && e.message) || '不可达' };
      setStore('kh_selfcheck', r);
      if(state.view === 'issues') render();
    });
  }catch(e){ r.hub = { ok: false, msg: 'fetch 不可用' }; }
}
function khFirstCheck(){
  var _at = getStore('kh_selfcheck_at', 0);
  if(_at){
    /* 1.7.161：升级后旧版自检缓存还挂着（版本号 / 环境项都是上一次的），版本对不上就重跑一次 */
    try{
      var _sc = getStore('kh_selfcheck', null), _cur = String(window.KH_APP_VERSION || '');
      if(_sc && _cur && _sc.ver && String(_sc.ver) !== _cur){ khSelfCheck(); }
    }catch(e){}
    return;
  }
  try{ khSelfCheck(); }catch(e){}
}
/* ---------------- 1.7.103 播放诊断 ---------------- */
function khDiagRun(){
  var streams = (typeof DIAG_STREAMS !== 'undefined' && DIAG_STREAMS) ? DIAG_STREAMS : [];
  if(!streams.length){ toast('诊断流清单缺失'); return; }
  var out = [], ua = (navigator.userAgent || ''), i = 0;
  toast('开始诊断：逐条试播，最长 12 秒一条');
  function paint(){
    if(state.view === 'issues') render();
    var el = document.getElementById('khDiagOut');
    if(el) el.textContent = '正在诊断 ' + out.length + ' / ' + streams.length + ' …';
  }
  function done(){
    var rec = { at: Date.now(), ua: ua, ver: ((window.KH_SERVICE && window.KH_SERVICE.release && window.KH_SERVICE.release.versionName) || ''), items: out };
    setStore('kh_diag_last', rec);
    if(state.view === 'issues') render();
    var bad = out.filter(function(x){ return !x.ok; }).length;
    toast('诊断完成：' + (out.length - bad) + ' 条可加载 · ' + bad + ' 条失败，可点「复制诊断结果」带走');
  }
  function step(){
    if(i >= streams.length){ done(); return; }
    var st = streams[i];
    var v = document.createElement('video');
    var rec = { id: st.id, label: st.label, url: st.url, ok: false, code: null, msg: '', rs: null, ns: null, ms: 0 };
    var t0 = Date.now(), finished = false, timer = null, hls = null;
    v.muted = true; v.preload = 'metadata'; v.setAttribute('playsinline', '');
    v.style.position = 'absolute'; v.style.width = '1px'; v.style.height = '1px'; v.style.opacity = '0'; v.style.pointerEvents = 'none';
    try{ document.body.appendChild(v); }catch(e){}
    function fin(ok, msg){
      if(finished) return;
      finished = true;
      if(timer){ clearTimeout(timer); timer = null; }
      rec.ok = ok; rec.msg = msg || ''; rec.ms = Date.now() - t0;
      try{ rec.rs = v.readyState; rec.ns = v.networkState; }catch(e){}
      try{ if(v.error) rec.code = v.error.code; }catch(e){}
      try{ if(hls){ hls.destroy(); hls = null; } }catch(e){}
      try{ v.pause(); v.removeAttribute('src'); v.load(); }catch(e){}
      try{ if(v.parentNode) v.parentNode.removeChild(v); }catch(e){}
      out.push(rec); paint(); i++; setTimeout(step, 250);
    }
    /* 1.7.161：HLS 分片流不能拿原生 <video src=m3u8> 直接试 —— 桌面端 Electron/Chromium 内核不支持
       原生 HLS，这一条必然「超时 12 秒」，把能正常播的机器误报成 HLS 失败（实际播放走的是 hls.js + MSE，
       经 /api/hlsp 代理）。这里对 m3u8 改走与播放器同一套 KaihongHls.ensure + Hls，按清单解析判成败。 */
    var isHls = st.id === 'hls_h264' || /\.m3u8(\?|#|$)/i.test(String(st.url || ''));
    function runNative(){
      v.addEventListener('loadedmetadata', function(){ fin(true, '元数据已加载'); });
      v.addEventListener('canplay', function(){ if(!finished) fin(true, '可开始播放'); });
      v.addEventListener('error', function(){
        var c = 0;
        try{ c = v.error ? v.error.code : 0; }catch(e){}
        fin(false, c ? ('媒体错误 code ' + c) : '媒体错误（无 code）');
      });
      try{ v.src = st.url; v.load(); }catch(e){ fin(false, '设置 src 失败'); }
    }
    /* 1.7.164：HLS 清单+首个分片要过代理（/api/hlsp）再解析，12 秒对慢源偏紧；
       分片流给 20 秒，直链（mp4/webm）保持 12 秒 —— 直链慢就是真慢，没必要等。 */
    var isHlsStream = st.id === 'hls_h264' || /\.m3u8(\?|#|$)/i.test(String(st.url || ''));
    var limitMs = isHlsStream ? 20000 : 12000;
    timer = setTimeout(function(){ fin(false, '超时 ' + Math.round(limitMs / 1000) + ' 秒'); }, limitMs);
    if(isHls && window.KaihongHls && typeof window.KaihongHls.ensure === 'function'){
      window.KaihongHls.ensure(function(ready){
        if(finished) return;
        if(!ready || !window.Hls || !window.Hls.isSupported()){
          if(v.canPlayType && v.canPlayType('application/vnd.apple.mpegurl')){ runNative(); return; }
          fin(false, 'HLS 组件不可用（hls.js 未加载），无法测分片流');
          return;
        }
        try{
          hls = new window.Hls({ maxBufferLength: 4 });
          hls.on(window.Hls.Events.MANIFEST_PARSED, function(){ fin(true, '清单已解析（hls.js · MSE）'); });
          hls.on(window.Hls.Events.ERROR, function(ev, data){
            if(data && data.fatal){ fin(false, 'HLS 致命错误：' + String((data && (data.details || data.type)) || '未知')); }
          });
          hls.loadSource(st.url);
          hls.attachMedia(v);
        }catch(e){ fin(false, 'hls.js 初始化失败：' + khErrText(e)); }
      });
      return;
    }
    runNative();
  }
  step();
}
function khDiagText(){
  var rec = getStore('kh_diag_last', null);
  if(!rec || !rec.items) return '';
  var t = ['鸿汇影 · 播放诊断结果',
    '时间：' + new Date(rec.at).toLocaleString('zh-CN', { hour12: false }),
    '版本：' + (rec.ver || '未知'),
    'UA：' + (rec.ua || ''), ''];
  rec.items.forEach(function(it){
    t.push((it.ok ? '[可加载] ' : '[失败] ') + it.label);
    t.push('   URL ' + it.url);
    t.push('   error.code ' + (it.code == null ? '无' : it.code) + ' · readyState ' + it.rs + ' · networkState ' + it.ns + ' · ' + it.ms + ' ms' + (it.msg ? ' · ' + it.msg : ''));
  });
  t.push('', '读法：code 2 = 网络 / 3 = 解码 / 4 = 源或格式不支持；VP9 能播而 H.264 不能 = 缺 H.264 解码器。');
  return t.join('\n');
}
function khDiagCopy(){
  var txt = khDiagText();
  if(!txt){ toast('还没有诊断结果，先点「开始诊断」'); return; }
  function fallback(){
    try{
      var ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      toast('诊断结果已复制到剪贴板');
    }catch(e){ toast('复制失败，请到「导出报告 .txt」里带走'); }
  }
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(txt).then(function(){ toast('诊断结果已复制到剪贴板'); }).catch(fallback);
      return;
    }
  }catch(e){}
  fallback();
}
/* 1.7.140：一条能直接粘贴的现场文本。
   以前只有「复制诊断报告」（仅源探测结果）和「导出诊断包」（json 文件，客户在微信里传文件很费劲）。
   客户报问题时真正需要的是：版本 / 系统 / 中枢 / 出错片目与线路 / 最近异常 / 自检结论，一段话讲完。 */
function khClipText(txt, okMsg){
  if(!txt) return false;
  function fb(){
    try{
      var ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta); toast(okMsg || '已复制'); return true;
    }catch(e){ toast('复制失败，请改用「导出诊断包」'); return false; }
  }
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(txt).then(function(){ toast(okMsg || '已复制'); }).catch(fb);
      return true;
    }
  }catch(e){}
  return fb();
}
function khCtxText(extra){
  extra = extra || {};
  var L = [], pad = function(n){ return (n < 10 ? '0' : '') + n; }, d = new Date();
  L.push('【鸿汇影现场】' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()));
  var ver = '', code = '';
  try{ ver = String(window.KH_APP_VERSION || ''); }catch(e){}
  try{ code = String(typeof KH_APP_CODE !== 'undefined' ? KH_APP_CODE : (window.KH_APP_CODE || '')); }catch(e){}
  L.push('版本 v' + (ver || '未知') + ' (#' + (code || '?') + ') · ' + (window.KH_HARMONY ? '开鸿设备' : '桌面版'));
  var dev = window.KH_DEVICE || {};
  var osLine = [dev.osFullName || dev.os || '', dev.osVersion || '', dev.arch || ''].filter(Boolean).join(' ');
  if(!osLine){ try{ osLine = (navigator.userAgent.match(/Windows NT [\d.]+|Mac OS X [\d_.]+/) || [''])[0]; }catch(e){} }
  L.push('系统 ' + (osLine || '未识别') + ' · 内存 ' + ((dev.mem ? (dev.mem + 'GB') : '未知')));
  var hub = '';
  try{ hub = String(window.KH_HUB || getStore('kh_hub_url', '') || localStorage.getItem('khHub') || ''); }catch(e){}
  L.push('中枢 ' + (hub || '未配置（本地模式）'));
  if(extra.title || extra.reason || extra.url){
    L.push('片目 ' + (extra.title || '未选片') +
      (extra.total ? (' · 线路 ' + ((Number(extra.srcIndex) || 0) + 1) + '/' + extra.total) : ''));
    if(extra.reason) L.push('原因 ' + String(extra.reason).replace(/<[^>]*>/g, '').slice(0, 160));
    if(extra.url) L.push('地址 ' + String(extra.url).slice(0, 180));
  }
  try{
    var pl = getStore('kh_play_log', []) || [];
    if(pl.length){
      L.push('最近异常 ' + pl.length + ' 条（新→旧，最多 5 条）：');
      pl.slice(0, 5).forEach(function(x){
        var t = new Date(x.at || 0);
        L.push('  ' + pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds()) + ' ' +
          (x.reason || ('code ' + x.code)) + (x.hls ? (' · hls=' + x.hls) : '') +
          (x.src ? (' · ' + String(x.src).slice(0, 120)) : ''));
      });
    }else{ L.push('最近异常 无记录'); }
  }catch(e){}
  try{
    var dg = getStore('kh_diag_last', null);
    if(dg && dg.items && dg.items.length){
      var bad = dg.items.filter(function(x){ return !x.ok; });
      L.push('播放诊断 ' + dg.items.length + ' 项 · 失败 ' + bad.length +
        (bad.length ? ('（' + bad.slice(0, 2).map(function(x){
          return (x.code == null ? 'code?' : ('code ' + x.code)) + ' ' + String(x.label || '').slice(0, 24);
        }).join(' / ') + '）') : ''));
    }
  }catch(e){}
  try{
    var sc = getStore('kh_selfcheck', null);
    if(sc && sc.at){
      var bits = [(sc.storage && sc.storage.ok) ? '存储可写' : '存储不可写'];
      if(sc.env && sc.env.diskFreeBytes != null) bits.push('磁盘 ' + Math.round(sc.env.diskFreeBytes / 1073741824) + 'GB');
      if(sc.env && sc.env.vcRuntime) bits.push(sc.env.vcRuntime.ok ? 'VC++ 齐全' : 'VC++ 缺');
      bits.push(sc.hub ? (sc.hub.ok ? '中枢可达' : '中枢不可达') : '中枢未测');
      L.push('自检 ' + bits.join(' · '));
    }
  }catch(e){}
  try{ var id = localStorage.getItem('khDeviceId'); if(id) L.push('设备 ' + id); }catch(e){}
  return L.join('\n');
}
function khCtxCopy(extra){
  return khClipText(khCtxText(extra), '现场已复制，粘贴发给开发者即可');
}
function khSelfCheckHtml(){
  var r = getStore('kh_selfcheck', null);
  if(!r || !r.at) return '<p class="platnote">还没跑过自检。点下面「重新自检」，约 3 秒。</p>';
  var rows = [];
  function add(k, v, bad){
    rows.push('<div class="siteitem"><div class="siteico" style="background:' + (bad ? '#8C3A32' : '#2E7D5B') + '">' + (bad ? '✗' : '✓') + '</div>' +
      '<div class="sitemeta"><div class="n">' + esc(k) + '</div><div class="u">' + esc(String(v == null ? '' : v)) + '</div></div></div>');
  }
  function gb(n){
    try{ return (n / 1073741824).toFixed(1) + ' GB'; }catch(e){ return '未知'; }
  }
  add('版本', (r.ver || '未知') + (r.build ? (' · ' + r.build) : ''), false);
  add('运行端', r.desktop ? '桌面端（Electron）' : '设备端 / 浏览器内核', false);
  add('本机存储', (r.storage && r.storage.ok) ? '可写（设置与片源都能存住）' : ('不可写：' + ((r.storage && r.storage.msg) || '未知')), !(r.storage && r.storage.ok));
  add('中枢 /health', r.hub ? (r.hub.ok ? ('可达 · HTTP ' + r.hub.status + ' · ' + r.hub.ms + ' ms') : ('不可达 · ' + (r.hub.msg || ('HTTP ' + r.hub.status)))) : '未检测', !(r.hub && r.hub.ok));
  if(r.env){
    if(r.env.error){ add('桌面环境桥', r.env.error, true); }
    else{
      add('系统', (r.env.platform || 'Windows') + (r.env.sysVersion ? (' · ' + r.env.sysVersion) : ''), !!r.env.oldSystem);
      if(r.env.diskFreeBytes != null) add('磁盘剩余', gb(r.env.diskFreeBytes) + ((r.env.diskOk === false) ? ' · 不足' : ' · 充足'), r.env.diskOk === false);
      add('数据目录可写', (r.env.writeOk === false) ? ('不可写 · ' + (r.env.writeMsg || '')) : (r.env.writeOk ? ('可写 · ' + (r.env.writeDir || '')) : '未测'), r.env.writeOk === false);
      add('端口', r.env.portsExhausted ? '已耗尽（自动顺延失败）' : '正常', !!r.env.portsExhausted);
      /* 1.7.161：VC++ 运行库不是本程序的依赖（纯 JS + Electron，无 .node 原生模块），
         required=false 时只作信息展示，永不标红。 */
      if(r.env.vcRuntime) add('VC++ 运行库', r.env.vcRuntime.required === false
        ? '不需要（本程序纯 JS + Electron，无原生模块）'
        : (r.env.vcRuntime.ok ? '齐全（msvcp140 / vcruntime140 / vcruntime140_1）' : ('缺：' + ((r.env.vcRuntime.missing || []).join(' / ') || '未列出'))),
        r.env.vcRuntime.required === false ? false : !r.env.vcRuntime.ok);
      else add('VC++ 运行库', '未检测（主进程为旧版或无权限）', false);
    }
  } else { add('桌面环境桥', '未接入（设备端没有这项）', false); }
  add('UA', (r.ua || '').replace(/\s+/g, ' ').slice(0, 120), false);
  return '<div class="sitelist" style="margin-top:8px">' + rows.join('') + '</div>' +
    '<p class="platnote">时间 ' + esc(new Date(r.at).toLocaleString('zh-CN', { hour12: false })) + ' · 首次启动会自动跑一次</p>';
}
function khDiagHtml(){
  var rec = getStore('kh_diag_last', null);
  if(!rec || !rec.items || !rec.items.length) return '<p class="platnote" id="khDiagOut">还没跑过。点「开始诊断」，约 30 秒。</p>';
  var lines = rec.items.map(function(it){
    var code = (it.code == null) ? 'code 无' : ('code ' + it.code);
    return '<div class="siteitem"><div class="siteico" style="background:' + (it.ok ? '#2E7D5B' : '#8C3A32') + '">' + (it.ok ? '✓' : '✗') + '</div>' +
      '<div class="sitemeta"><div class="n">' + esc(it.label) + '</div>' +
      '<div class="u">' + (it.ok ? '可加载' : '失败') + ' · ' + code + ' · readyState ' + it.rs + ' · networkState ' + it.ns + ' · ' + it.ms + ' ms' + (it.msg ? (' · ' + esc(it.msg)) : '') + '</div></div></div>';
  }).join('');
  return '<div class="section-head" style="margin-top:10px"><h2>最近一次结果</h2><span>' + esc(new Date(rec.at).toLocaleString('zh-CN', { hour12: false })) + ' · ' + rec.items.length + ' 条</span></div><div class="sitelist">' + lines + '</div>';
}

/* 1.7.103 首启自检：装完第一次打开自动跑一次，结果进「问题中心 · 环境自检」 */
try{
  if(document.readyState === 'complete' || document.readyState === 'interactive'){
    setTimeout(function(){ try{ khFirstCheck(); }catch(e){} }, 400);
  } else {
    document.addEventListener('DOMContentLoaded', function(){ setTimeout(function(){ try{ khFirstCheck(); }catch(e){} }, 400); });
  }
}catch(e){}

/* 1.7.109 商店变体首启隐私同意闸：未同意先弹声明，同意后才放行（仅 KH_STORE） */
try{
  if(document.readyState === 'complete' || document.readyState === 'interactive'){
    setTimeout(function(){ try{ khStorePrivacyGate(); }catch(e){} }, 300);
  } else {
    document.addEventListener('DOMContentLoaded', function(){ setTimeout(function(){ try{ khStorePrivacyGate(); }catch(e){} }, 300); });
  }
}catch(e){}

/* ---------------- 1.7.104 局域网开关 / 更新检查 / 播放事件导出 ---------------- */
function khLanHtml(){
  if(!window.khLanMode) return '<p class="platnote">设备端没有本机中枢，这项只在桌面端出现。</p>';
  var on = !!getStore('kh_lan_on', false);
  return '<p>当前：<b>' + (on ? '局域网可访问（绑定 0.0.0.0，需要访问口令）' : '仅本机可访问（绑定 127.0.0.1）') + '</b></p>' +
    '<p class="platnote">开启后同一局域网的手机 / 电视 / 另一台电脑才能连本机中枢；' +
    '口令在「设置 · 本机中枢」里，或 server/data/access-token.txt。关掉即回到只有本机能用。' +
    '切换会重启内置服务并重载页面，正在播放的内容会中断。</p>';
}
function khLanToggle(){
  if(!window.khLanMode){ toast('这个开关只在桌面端可用'); return; }
  var cur = !!getStore('kh_lan_on', false);
  var want = !cur;
  if(want && !confirm('开启后同一局域网内其他设备可以访问本机中枢（需要口令）。确定开启？')) return;
  toast(want ? '正在开启局域网访问，服务重启中…' : '正在关闭局域网访问，服务重启中…');
  try{
    window.khLanMode.set(want).then(function(r){
      if(r && r.ok){
        setStore('kh_lan_on', !!r.lan);
        toast(r.lan ? '已开启 · 绑定 0.0.0.0（需口令）' : '已关闭 · 绑定 127.0.0.1');
      } else {
        toast('切换失败：' + ((r && r.msg) || '未知原因'));
      }
      render();
    }).catch(function(e){ toast('切换失败：' + khErrText(e)); });
  }catch(e){ toast('切换失败：' + khErrText(e)); }
}
/* 1.7.170：发布清单候选地址。旧实现只查中枢 /health，中枢一关机客户就被告知
   「检查失败：中枢不可达」——而客户真正要的是「我是不是最新版」。这里改成直接拉
   /remote-manifest.json（中枢和公网发布端点都提供同一份），中枢连不上也能查。 */
function khReleaseBases(){
  var out = [], seen = {};
  function add(u){
    u = String(u || '').trim().replace(/^["'\s]+|["'\s]+$/g, '').replace(/\/+$/, '');
    if(!/^https?:\/\//i.test(u) || seen[u]) return;
    if(/trycloudflare\.com/i.test(u)) return;
    seen[u] = 1; out.push(u);
  }
  try{ if(window.KH_HUB) add(window.KH_HUB); }catch(e){}
  try{ add(getStore('kh_hub_url', '') || localStorage.getItem('khHub') || ''); }catch(e){}
  try{ add(window.KH_HUB_PUBLIC); }catch(e){}
  try{ (window.KH_HUB_CANDIDATES || []).forEach(add); }catch(e){}
  try{ if(/^https?:$/i.test(location.protocol)) add(location.origin); }catch(e){}
  return out;
}
function khFetchJsonWithTimeout(url, ms){
  return new Promise(function(resolve){
    var ctl = null, fin = false;
    try{ ctl = new AbortController(); }catch(e){}
    var t = setTimeout(function(){ if(!fin){ fin = true; try{ if(ctl) ctl.abort(); }catch(e){} resolve(null); } }, ms || 6000);
    var opt = { cache: 'no-store' };
    if(ctl) opt.signal = ctl.signal;
    fetch(url, opt).then(function(r){
      if(!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
      return r.json();
    }).then(function(d){
      if(fin) return; fin = true; clearTimeout(t); resolve(d);
    }).catch(function(){
      if(!fin){ fin = true; clearTimeout(t); resolve(null); }
    });
  });
}
function khUpdateCheck(){
  if(window.KH_STORE){ try{ toast('商店版由应用市场统一更新'); }catch(e){} return; }
  var cur = khLocalVer();
  var curCode = 0;
  try{ curCode = Number(khCurCode()) || 0; }catch(e){ curCode = 0; }
  var out = { at: Date.now(), cur: cur, latest: '', state: 'checking', msg: '正在检查…', src: '' };
  setStore('kh_update_check', out);
  if(state.view === 'settings') render();
  toast('正在检查更新…');
  function finish(st, msg, latest, src){
    out.state = st; out.msg = msg; out.latest = latest || ''; out.src = src || '';
    setStore('kh_update_check', out);
    if(state.view === 'settings') render();
    toast(msg);
  }
  var bases = khReleaseBases();
  if(!bases.length){ finish('fail', '没有配置发布地址，无法检查更新', ''); return; }
  var i = 0;
  function nextBase(){
    if(i >= bases.length){
      finish('fail', '连不上发布服务器（已试 ' + bases.length + ' 个地址），可稍后重试或直接用浏览器打开下载页', '');
      return;
    }
    var base = bases[i++];
    /* 1.7.189：本地中枢的 /remote-manifest.json 是随包占位清单（versionName 可能为 null），
       只认它会误报「连不上发布服务器」；占位无效时回退同一地址的 /api/manifest（带 release.latest）。 */
    function acceptManifest(m){
      var latest = m && (m.latest || (m.release && m.release.latest));
      /* 1.7.170：中枢/公网直发的 /remote-manifest.json 是「扁平」清单（顶层 versionName/versionCode），
         原来只认 latest / release.latest，真机点检查更新永远是「连不上发布服务器」。 */
      if(!latest && m && m.versionName) latest = { versionName: m.versionName, versionCode: m.versionCode };
      if(!latest || !latest.versionName) return false;
      var lv = String(latest.versionName);
      var lc = Number(latest.versionCode) || 0;
      /* 优先比 versionCode（能识别 1.7.169 → 1.7.170 这种纯数字递增）；
         code 缺失时退回字符串比较，避免把「同版本」误报成新版。 */
      var newer = curCode > 0 && lc > 0 ? (lc > curCode) : (!!lv && lv !== cur);
      var from = base.indexOf(String(window.KH_HUB || '')) === 0 && window.KH_HUB ? '中枢' : '公网发布';
      finish('ok', newer
        ? ('发现新版：v' + lv + '（本机 v' + (cur || '?') + '）· 来源' + from)
        : ('已是最新：本机 v' + (cur || lv) + ' · 云端 v' + lv + ' · 来源' + from), lv, base);
      return true;
    }
    khFetchJsonWithTimeout(base + '/remote-manifest.json', 6000).then(function(m){
      if(acceptManifest(m)) return;
      return khFetchJsonWithTimeout(base + '/api/manifest', 5000).then(function(m2){
        if(acceptManifest(m2)) return;
        nextBase();
      });
    });
  }
  try{ nextBase(); }catch(e){ finish('fail', '检查失败：' + ((e && e.message) || '异常'), ''); }
}
function khBuildBadge(){
  try{
    var s = String(window.KH_LOCAL_BUILD || '');
    if(!s) return '';
    return '<span style="display:inline-block;margin-left:6px;padding:1px 7px;border-radius:9px;background:#7A2E0E;color:#FFD9BF;font-size:11px">本地自测包 ' + esc(s) + ' · 勿外发</span>';
  }catch(e){ return ''; }
}
function khUpdateHtml(){
  if(window.KH_STORE) return '<p class="platnote">商店版由应用市场统一推送更新，无需在此检查；本应用不连接任何私发更新中枢。</p>';
  var r = getStore('kh_update_check', null);
  var onLan = !!window.khLanMode;
  var tip = onLan
    ? '<p class="platnote">桌面端：发现新版后走「设置 → 更新」的静默升级（下载 → 校验 SHA256 → 安装）。</p>'
    : '<p class="platnote">设备端（HAP）：系统不向三方应用开放静默安装权限。下载校验完（SHA256 一致）后会依次尝试：' +
      '系统自更新接口 → 开发端中枢 hdc 推送 → <b>调起系统安装界面让你点「安装」</b>（客户设备也能自助升级）。' +
      '下载优先走局域网地址；设备本地下过的包可在下方「已下载安装包」里重装或清理。</p>';
  /* 1.7.170：本地自测包醒目标识。以前自测 HAP 与正式包同版本号，肉眼分不出来，容易误发。 */
  try{ tip = khBuildBadge() + tip; }catch(eBadge){}
  if(!r || !r.at) return '<p class="platnote" id="khUpdOut">还没检查过。点「检查更新」对比发布服务器上的最新版本。</p>' + tip;
  /* 缓存里的结论属于「上次检查那一刻的本机版本」：本机装过新版后必须标出来，
     否则会出现「装的是 1.7.133，页面却写已是最新 1.7.126」这种自相矛盾的显示。 */
  var curNow = '';
  try{ curNow = khLocalVer(); }catch(e){}
  var msg = r.msg || '';
  var stale = !!(r.cur && curNow && String(r.cur) !== String(curNow));
  if(stale) msg = '上次检查结论已过期（当时本机 v' + r.cur + '，现为 v' + curNow + '），请重新检查';
  var tone = stale ? '#8A6A1F'
    : ((r.state === 'fail') ? '#8C3A32' : (r.state === 'ok' && r.latest && r.cur && r.latest !== r.cur ? '#8A6A1F' : '#2E7D5B'));
  return '<p class="platnote" id="khUpdOut"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + tone + ';margin-right:6px"></span>' +
    esc(msg) + ' · ' + esc(new Date(r.at).toLocaleString('zh-CN', { hour12: false })) + '</p>' + tip;
}
function khPlayLogList(){
  var arr = getStore('kh_play_log', []);
  return (arr && typeof arr.length === 'number') ? arr : [];
}
function khPlayLogHtml(){
  var arr = khPlayLogList();
  if(!arr.length) return '<p class="platnote">还没有失败记录。播不动时这里会自动出现条目。</p>';
  var rows = arr.slice(0, 20).map(function(it){
    var t = '';
    try{ t = new Date(it.at).toLocaleString('zh-CN', { hour12: false }); }catch(e){}
    var tail = 'code ' + (it.code == null ? '无' : it.code) + (it.hls ? (' · HLS ' + esc(it.hls)) : '') +
      (it.watchdog ? (' · 超时 ×' + it.watchdog) : '') + (it.online === false ? ' · 离线' : '');
    return '<div class="siteitem"><div class="siteico" style="background:#8C3A32">✗</div>' +
      '<div class="sitemeta"><div class="n" style="white-space:normal">' + esc(it.reason || '') + '</div>' +
      '<div class="u" style="white-space:normal;line-height:1.5">' + esc(t) + ' · ' + tail +
      (it.src ? ('<br>' + esc(it.src)) : '') + '</div></div></div>';
  }).join('');
  return '<div class="sitelist" style="margin-top:8px">' + rows + '</div>' +
    '<p class="platnote">共 ' + arr.length + ' 条，显示最近 ' + Math.min(20, arr.length) + ' 条</p>';
}
function khPlayLogText(){
  var arr = khPlayLogList();
  if(!arr.length) return '';
  var head = ['鸿汇影 · 播放事件日志',
    '版本：' + ((window.KH_SERVICE && window.KH_SERVICE.release && window.KH_SERVICE.release.versionName) || '未知'),
    'UA：' + (navigator.userAgent || ''),
    '共 ' + arr.length + ' 条（新→旧）', ''];
  var body = arr.map(function(it){
    var t = '';
    try{ t = new Date(it.at).toLocaleString('zh-CN', { hour12: false }); }catch(e){}
    return [t + '  code=' + (it.code == null ? '无' : it.code) + (it.hls ? ('  hls=' + it.hls) : '') +
      (it.kind ? ('  kind=' + it.kind) : '') + (it.detail ? ('  detail=' + it.detail) : '') +
      (it.watchdog ? ('  timeout=' + it.watchdog) : '') + (it.online === false ? '  offline' : ''),
      '  ' + (it.reason || ''), '  ' + (it.src || '')].join('\n');
  }).join('\n');
  return head.join('\n') + body;
}
function khPlayLogCopy(){
  var txt = khPlayLogText();
  if(!txt){ toast('还没有播放事件，先复现一次失败'); return; }
  function fallback(){
    try{
      var ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
      toast('播放事件已复制');
    }catch(e){ toast('复制失败'); }
  }
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(txt).then(function(){ toast('播放事件已复制'); }).catch(fallback);
      return;
    }
  }catch(e){}
  fallback();
}

/* ===== 冷启动自动回传（1.7.150 修）：不依赖设置页，装好/清数据后自动上报 =====
   以前这段逻辑藏在 khBindSettings() 里，只有用户打开过设置页才会调度，
   新设备因此永远等不到自动回传。这里在最外层重写一份：按天去重，失败可重试。 */
(function(){
  function alog(m){
    try{ if(window.khDiag && typeof window.khDiag.append === 'function'){ window.khDiag.append('INFO', 'autodiag', String(m || '')); } }catch(e){}
  }
  function hubReady(){
    var h = '';
    try{ h = String(window.KH_HUB || ''); }catch(e){ h = ''; }
    return /^https?:\/\//i.test(h) ? h.replace(/\/+$/, '') : '';
  }
  function once(n){
    try{
      if(window.khBoot){ alog('桌面端，交给主进程'); return; }
      var api = window.khDiag;
      if(!api || typeof api.report !== 'function'){ alog('没有诊断桥，跳过'); return; }
      var hub = hubReady();
      var t = Number(n) || 0;
      if(!hub){
        alog('还没拿到中枢地址，第 ' + (t + 1) + ' 次等待');
        if(t < 6){ setTimeout(function(){ once(t + 1); }, 5000); }
        return;
      }
      var d = new Date();
      var key = 'kh_autodiag_' + d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
      if(localStorage.getItem(key)){ alog('今天已回过，跳过'); return; }
      localStorage.setItem(key, '1');
      alog('开始自动回传 ' + hub);
      Promise.resolve(api.report({ issues: [], state: { view: 'startup', auto: true } }))
        .then(function(r){
          alog('自动回传结果 ' + JSON.stringify(r || {}));
          if(!r || !r.ok){ try{ localStorage.removeItem(key); }catch(e){} }
        }, function(e){
          alog('自动回传被拒 ' + ((e && e.message) || String(e)));
          try{ localStorage.removeItem(key); }catch(e2){}
        });
    }catch(e){ alog('自动回传异常 ' + ((e && e.message) || String(e))); }
  }
  setTimeout(function(){ once(0); }, 8000);
  window.addEventListener('load', function(){ setTimeout(function(){ once(0); }, 12000); });
})();

/* 1.7.158 修：顶栏副标题原来在 index.html 里写死「KaihongOS · 点击即播」，
   Windows 客户版也照抄，客户机顶栏出现开鸿品牌。改为按运行平台出文案：
   开鸿/ArkWeb 设备端保留 KaihongOS，桌面端（Windows/macOS）显示「桌面版」。 */
(function(){
  try{
    var ua = navigator.userAgent || '';
    var isHarmony = !!window.KH_HARMONY || /ArkWeb|OpenHarmony|HarmonyOS|KaihongOS/i.test(ua);
    var el = document.querySelector('.brand-sub');
    if(el) el.textContent = isHarmony ? 'KaihongOS · 点击即播' : '桌面版 · 点击即播';
  }catch(e){}
})();

/* ---------------- 1.7.169 深链 honghub:// ----------------
   场景：落地页/微信里发的链接，客户点一下直接进到那一部片或那个台，
   不用再进应用里翻。只认三种，别的一律当无效（不猜测、不乱跳）：
     honghub://play?id=<片库id>     打开点播
     honghub://live?no=12          按频道号切台
     honghub://live?id=<频道id>    按频道 id 切台
   原生侧两条入口都会走到这：冷启动（caps 里带 deepLink / 页面主动 requestDeepLink）
   与应用已在运行时再点链接（onNewWant 直接推 khDeepLink → 注入本函数）。 */
window.__khDeepLink = function(uri){
  try{
    var s = String(uri || '').trim();
    if(!s) return false;
    var m = /^honghub:\/\/([a-zA-Z0-9_-]+)(?:\?(.*))?$/.exec(s);
    if(!m) return false;
    var host = String(m[1] || '').toLowerCase();
    var q = {};
    String(m[2] || '').split('&').forEach(function(kv){
      if(!kv) return;
      var i = kv.indexOf('=');
      if(i < 0){ q[kv] = ''; return; }
      var k = kv.slice(0, i), v = kv.slice(i + 1);
      try{ q[decodeURIComponent(k)] = decodeURIComponent(v); }catch(e){ q[k] = v; }
    });
    if(host === 'play' && q.id){
      var mv = (typeof findMovie === 'function') ? findMovie(q.id) : null;
      if(!mv){ try{ toast('这条链接指向的片子本机没有'); }catch(e){} return false; }
      openPlayer(mv, 0);
      return true;
    }
    if(host === 'live' && (q.no || q.id)){
      var list = (typeof allLiveChannels === 'function') ? allLiveChannels() : [];
      var hit = null;
      for(var i = 0; i < list.length; i++){
        if(q.no && String(list[i].no) === String(q.no)){ hit = list[i]; break; }
        if(q.id && String(list[i].id) === String(q.id)){ hit = list[i]; break; }
      }
      if(!hit){ try{ toast('链接里的频道本机没有'); }catch(e){} return false; }
      openLiveChannel(hit);
      return true;
    }
    return false;
  }catch(e){ return false; }
};
/* 冷启动补取：页面加载晚于 onCreate，这里主动问一次原生有没有待处理的深链。
   延迟 1.2s 是为了等 registerJavaScriptProxy 挂好（onControllerAttached）。 */
setTimeout(function(){
  try{
    if(window.__KH_DEEP_PULLED) return;
    window.__KH_DEEP_PULLED = 1;
    if(window.KHHap && typeof window.KHHap.requestDeepLink === 'function'){
      window.KHHap.requestDeepLink();
    }
  }catch(e){}
}, 1200);