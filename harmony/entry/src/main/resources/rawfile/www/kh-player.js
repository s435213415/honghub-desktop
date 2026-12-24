/* HongHub 前端模块：播放器/自适应/看门狗/右键菜单/追剧/更新通道
   由 app/index.html 单文件版拆分（1.7.72 模块化），按 <script> 顺序加载，顶层函数/常量共享全局作用域。 */
/* ---------------- 播放器：点击即播 + 多源自动回退 ---------------- */
function currentSources(m){
  // 片源全部来自网络：直播频道 3 路、点播影片 3 路、自定义网址 1 路；多源自动回退逻辑保持不变
  if(m && m.live){
    var larr = m.sources.slice();
    var bkm = getStore('kh_live_backup', {}) || {};
    var extra = (m.id && bkm[m.id]) ? bkm[m.id] : [];
    for(var bi=0;bi<extra.length;bi++) larr.push({label:'我的备用线路' + (extra.length > 1 ? ' ' + (bi+1) : ''), url:extra[bi]});
    return khRankSources(larr);
  }
  var arr = [];
  var srcs = m && m.sources ? m.sources : [];
  for(var i=0;i<srcs.length;i++) arr.push(srcs[i]);
  return khRankSources(arr);
}
/* ---------------- 1.7.122：低配设备的线路排序 ----------------
   E1 实测：CCTV-1 单条 8.88 Mbps 高清源，在 2 核 i5-6200U 上播两分钟即冻结。
   ① 兼容模式（低配）下按估算码率升序，让低码率线路先上；
   ② 本机实测反复冻结过的线路记入 kh_badsrc，排到最后，不再首选；
   ③ 全部线路都被标记时仍会照常尝试，不阻断播放。 */
function khEstBitrate(s){
  if(!s) return 0;
  var br = Number(s.br || s.bitrate || 0);
  if(br > 0) return br;                       // 单位 kbps，清单显式给出时以它为准
  var t = String((s.label || '') + ' ' + (s.url || '')).toLowerCase();
  if(/标清|流畅|480|超清低|low|sd\b/.test(t)) return 800;
  if(/720/.test(t)) return 3000;
  if(/高清|1080|超清|hd\b|high/.test(t)) return 8000;
  return 0;                                   // 无线索：视为未知，保持原有顺序
}
function khBadSrcList(){
  try{ var a = getStore('kh_badsrc', []); return Array.isArray(a) ? a : []; }catch(e){ return []; }
}
function khIsBadSrc(url){ return !!url && khBadSrcList().indexOf(url) >= 0; }
function khMarkBadSrc(url){
  if(!url) return;
  try{
    var a = khBadSrcList().filter(function(x){ return x !== url; });
    a.push(url);
    if(a.length > 20) a = a.slice(a.length - 20);
    setStore('kh_badsrc', a);
  }catch(e){}
}
function khRankSources(list){
  if(!list || list.length < 2) return list;
  var low = !!state.compatMode;
  var wrap = list.map(function(s, i){ return { s:s, i:i, br:khEstBitrate(s), bad:khIsBadSrc(s && s.url) ? 1 : 0, sp:khSpeedGet(s && s.url) }; });
  function spRank(v){ return v === null ? 2 : (!isFinite(v) ? 3 : 1); }   // 1=实测可用 2=没测过 3=超时判死
  wrap.sort(function(a, b){
    if(a.bad !== b.bad) return a.bad - b.bad;                       // 本机拉黑的排最后
    if(low && a.br !== b.br){                                       // 低配：低码率优先，未知排后
      if(!a.br) return 1;
      if(!b.br) return -1;
      return a.br - b.br;
    }
    /* 1.7.165 换源测速（借鉴 LibreTV）：有实测结果的排前，超时的沉底；
       两个都有实测时按响应时间升序，没有实测的保持清单原序。 */
    var ra = spRank(a.sp), rb = spRank(b.sp);
    if(ra !== rb) return ra - rb;
    if(ra === 1 && Math.abs(a.sp - b.sp) > 60) return a.sp - b.sp;
    return a.i - b.i;                                              // 其余保持清单原序
  });
  return wrap.map(function(x){ return x.s; });
}
/* ---------------- 1.7.165：片源测速缓存 ----------------
   换源一直只按清单顺序走，经常「连换三路全是死的」。这里用 no-cors 取首包时间
   （跨域量不到 body，但够排序），2.5 秒没回应就判死，结果缓存 30 分钟。
   只在打开影片时后台跑，不拖慢首播；下一轮换源/下次打开就按实测速度排。 */
var KH_SPEED_KEY = 'kh_srcspeed';
function khSpeedMap(){
  try{ var o = getStore(KH_SPEED_KEY, {}); return (o && typeof o === 'object') ? o : {}; }catch(e){ return {}; }
}
function khSpeedGet(url){
  if(!url) return null;
  var r = khSpeedMap()[url];
  if(!r || !isFinite(r.t) || (Date.now() - r.at) > 30 * 60 * 1000) return null;
  return r.t;
}
function khSpeedSet(url, t){
  try{
    var m = khSpeedMap();
    m[url] = { t: Math.round(t), at: Date.now() };
    var keys = Object.keys(m);
    if(keys.length > 200){
      keys.sort(function(a, b){ return (m[a].at || 0) - (m[b].at || 0); });
      for(var i = 0; i < keys.length - 200; i++) delete m[keys[i]];
    }
    setStore(KH_SPEED_KEY, m);
  }catch(e){}
}
/* 1.7.165：片头标记（只存本机，不上传）。散客每集都要手动拖过 30~90 秒片头，
   右键设一次，之后同一条片每次起播自动跳过。 */
function khIntroMap(){
  try{ var o = getStore('kh_intro', {}); return (o && typeof o === 'object') ? o : {}; }catch(e){ return {}; }
}
function khIntroGet(id){
  if(!id) return 0;
  var v = khIntroMap()[id];
  return isFinite(v) ? Number(v) : 0;
}
function khIntroSet(id, sec){
  if(!id) return;
  try{
    var m = khIntroMap();
    if(sec > 0) m[id] = Math.round(sec); else delete m[id];
    setStore('kh_intro', m);
  }catch(e){}
}
function khProbeOne(url){
  return new Promise(function(resolve){
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var ctl = null, timer = null;
    function finish(ms){ try{ clearTimeout(timer); }catch(e){} khSpeedSet(url, ms); resolve({ url:url, ms:ms }); }
    try{ ctl = new AbortController(); }catch(e){ ctl = null; }
    timer = setTimeout(function(){ try{ ctl && ctl.abort(); }catch(e){} finish(Infinity); }, 2500);
    try{
      fetch(url, { method:'GET', mode:'no-cors', cache:'no-store', signal: ctl ? ctl.signal : undefined })
        .then(function(){ finish(((window.performance && performance.now) ? performance.now() : Date.now()) - t0); })
        .catch(function(){ finish(Infinity); });
    }catch(e){ finish(Infinity); }
  });
}
function khProbeSources(list, done){
  var urls = (list || []).map(function(s){ return s && s.url; }).filter(function(u){ return u && khSpeedGet(u) === null; });
  if(!urls.length){ if(done) done([]); return; }
  var i = 0, out = [];
  (function step(){
    if(i >= urls.length){ if(done) done(out); return; }
    var batch = urls.slice(i, i + 3); i += 3;
    Promise.all(batch.map(khProbeOne)).then(function(rs){ out = out.concat(rs); step(); });
  })();
}
function customMovie(url){
  return {
    id:'custom_' + hashId(url), custom:true,
    title:'自定义视频网址', subtitle:esc(url.slice(0, 42)),
    year:new Date().getFullYear(), rating:0, category:'网址', tags:['自定义'],
    desc:'正在播放你填入的视频直链。若地址不可达，会提示检查网络或换一个直链。',
    cast:'—', color:'#2A3550', accent:'#5B7BC4',
    sources:[{label:'自定义网址', url:url}]
  };
}
/* 1.7.155 入口型资源（网页/网盘/网页嵌/磁力）：不走进播放器，直接打开入口或复制链接 */
function khHandleEntryResource(m){
  if(!m) return false;
  var f = String(m.format || '').toLowerCase();
  if(f !== 'web' && f !== 'pan' && f !== 'embed' && f !== 'magnet') return false;
  var u = '';
  try{ u = String((m.sources && m.sources[0] && m.sources[0].url) || ''); }catch(e){}
  if(!u){ toast('这个资源没有入口地址'); return true; }
  if(f === 'magnet'){
    var copy = function(txt){
      try{
        if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(txt); return true; }
      }catch(e){}
      try{
        var ta = document.createElement('textarea'); ta.value = txt; ta.style.position='fixed'; ta.style.left='-9999px';
        document.body.appendChild(ta); ta.select(); var ok = document.execCommand('copy'); ta.remove(); return ok;
      }catch(e2){ return false; }
    };
    var ok = copy(u);
    toast(ok ? '磁力链接已复制，到下载工具里粘贴打开' : ('磁力链接：' + u.slice(0, 60) + '…'));
    if(typeof khLog === 'function'){ try{ khLog('INFO', 'magnet', '复制磁力入口 ' + String(m.title || '')); }catch(e){} }
    return true;
  }
  var label = m.formatLabel || (f === 'pan' ? '网盘' : f === 'embed' ? '网页嵌' : '网页入口');
  try{
    if((f === 'web' || f === 'pan') && window.KaihongBridge && typeof window.KaihongBridge.openExternal === 'function'){
      var opened = window.KaihongBridge.openExternal(u);
      if(opened){ toast('已打开' + label); return true; }
    }
    if(typeof openSite === 'function'){ openSite(u, f === 'embed' ? 'pc' : 'wap'); toast('已打开' + label); return true; }
    if(window.KaihongBridge && typeof window.KaihongBridge.openSiteMode === 'function'){
      window.KaihongBridge.openSiteMode(u, f === 'embed' ? 'pc' : 'wap'); toast('已打开' + label); return true;
    }
    var w = null; try{ w = window.open(u, '_blank'); }catch(e2){}
    if(w) toast('已打开' + label); else toast('弹窗被拦截，请复制网址到浏览器打开');
  }catch(e){ toast('打不开入口：' + (typeof khErrText === 'function' ? khErrText(e) : '操作失败').slice(0, 30)); }
  return true;
}
function openPlayer(m, startIndex){
  if(khHandleEntryResource(m)) return;
  clearWatchdog();
  try{ if(typeof khCancelAutoNext === 'function') khCancelAutoNext(false); }catch(e0){}
  state.movie = m;
  state.srcIndex = 0;
  try{ khUpdateDecodeBtn(); }catch(eD){}   /* 1.7.182 播放器解码按钮初始化为已保存档位 */
  /* 1.7.176b：新开片/换集一律回到 1×，不让上次残留的 1.25×/2× 把声音放得跑调 */
  state.rate = 1;
  try{
    if(els.video){
      els.video.defaultPlaybackRate = 1;
      els.video.playbackRate = 1;
      els.video.preservesPitch = true;
      if('webkitPreservesPitch' in els.video) els.video.webkitPreservesPitch = true;
    }
    if(els.btnRate){ els.btnRate.textContent = '1×'; els.btnRate.classList.remove('on'); }
  }catch(eRate){}
  /* 1.7.126 分集：进播放页先按首集地址反查当前集号，换片/换集都从这里对齐 */
  state.epIndex = 0;
  if(m && Array.isArray(m.eps) && m.eps.length > 1){
    /* 1.7.158o 记住上次看到第几集：以前每次重开都从第 1 集开始，
       75 集的剧退出去再点进来又回到开头，客户只能自己翻选集找位置。 */
    var _wantEp = -1;
    if(startIndex != null) _wantEp = Number(startIndex);
    else { try{ var _emR = plainObject('kh_ep'); _wantEp = Number(_emR[m.id]); }catch(eEM){ _wantEp = -1; } }
    if(!(_wantEp >= 0 && _wantEp < m.eps.length)) _wantEp = -1;
    if(_wantEp < 0 && m.sources && m.sources[0]){
      var _u0 = String(m.sources[0].url || '');
      for(var _ei=0; _ei<m.eps.length; _ei++){
        if(m.eps[_ei] && m.eps[_ei].urls && m.eps[_ei].urls.indexOf(_u0) >= 0){ _wantEp = _ei; break; }
      }
    }
    if(_wantEp >= 0 && m.eps[_wantEp] && m.eps[_wantEp].urls && m.eps[_wantEp].urls.length){
      var _epSel = m.eps[_wantEp];
      var _lblEp = ['在线主源','在线备源','备用线路'];
      var _srcsEp = [];
      for(var _sk=0; _sk<_epSel.urls.length; _sk++) _srcsEp.push({ label: _lblEp[_sk] || ('备用线路 ' + (_sk+1)), url: _epSel.urls[_sk] });
      if(_srcsEp.length) m.sources = _srcsEp;
      state.epIndex = _wantEp;
    }
  }
  /* 1.7.158o 本集已下载就优先用本机副本：断网、片源失效也照常播 */
  try{
    var _dlLocal = (typeof khDlOf === 'function') ? khDlOf(m.id, state.epIndex) : '';
    if(_dlLocal){
      m.sources = [{ label: '本机已下载', url: _dlLocal }].concat((m.sources || []).filter(function(s){ return s && s.label !== '本机已下载'; }));
      state.srcIndex = 0;
    }
  }catch(eDL){}
  state.lastSave = 0;
  state.failKey = '';
  state.failedSrc = {};
  /* 新开片才清这些自愈计数（原在 loadSource 里清，导致换源/重开死循环） */
  state.freezeFired = 0;
  state.freezeByUrl = {};
  state.fireTimes = [];
  state.freezeTotal = 0;
  state.rsLowAt = 0;
  state.slowSwitchTried = 0;
  state.slowTries = 0;
  state.totalSwitch = 0;
  state.retryPos = 0; state.retryPosId = 0;
  /* 1.7.160：新开片清掉「用户主动暂停」标记，否则上一部按过暂停的会让这一部不自愈 */
  state.userPaused = 0;
  state.lastHlsErr = '';
  state.lastVideoErr = 0;
  state.lastFailKind = '';
  state.lastFailDetail = '';
  state.playStats = { startMs: Date.now(), firstFrameMs: 0, buffering: 0, downgrades: 0, sourceSwitches: 0 };
  /* 1.7.158b：补正向回传。原来只有 fail 一条上报，中枢收不到「这部其实播出来了」，
     问题单开了永远关不掉、成功率也没样本。首帧（currentTime 过 0.2s 且 readyState>=2）
     回传一次 firstFrame，每部每会话一次（kh-core 的 _khPlaySent 去重）。
     1.7.158c：标记原来挂在 state 上（会话级），播放页 DOM 一旦重绘重建 video，
     监听器就跟着元素一起没了，之后再也不会报 —— 实测客户机起播正常但 play.jsonl 里
     一条 firstFrame 都没有。改挂在 video 元素自身，元素换了会重新绑，元素没换只绑一次。 */
  try{
    var _ffv = els.video;
    if(_ffv && !_ffv._khFfBound){
      _ffv._khFfBound = 1;
      _ffv.addEventListener('timeupdate', function(){
        try{
          var v = els.video, ps = state.playStats;
          if(!ps || ps.firstFrameMs) return;
          if(v.currentTime > 0.2 && v.readyState >= 2){
            ps.firstFrameMs = Math.max(1, Date.now() - ps.startMs);
            khPlayReport(khVideoCatalogId(state.movie), 'firstFrame', '', ps.firstFrameMs);
          }
        }catch(e){}
      });
    }
  }catch(e){}
  state.seekDragging = false;
  /* 换片/换集：弱网提示条与全屏控制条状态都归零，避免上一部的「已关掉」带到这一部 */
  try{ khSlowNetReset(); }catch(e){}
  try{ if(typeof khCtrlIdleReset === 'function') khCtrlIdleReset(); }catch(e){}
  var isLive = !!m.live;
  /* 记住最后看的直播频道（台账 #161 / 清单 34）：供「启动进上次看的直播」使用；
     只存频道 id，不存地址，换源后仍能命中同一个台。 */
  if(isLive){ try{ if(m.id) setStore('kh_last_live', String(m.id)); }catch(e){} }
  els.player.classList.add('show');
  els.player.classList.toggle('live-mode', isLive);
  /* 1.7.151：右下角「扩展工具」浮层是 fixed 的，会盖住播放页右栏的播放工具
     （缓冲 / 字幕偏移 / 片头片尾按钮点不到，实测被它挡住）。播放时先收起，
     退出播放再放出来。 */
  try{
    var tp = document.getElementById('khToolsPanel');
    if(tp) tp.style.display = 'none';
  }catch(e){}
  /* 播放器面板强调色跟随影片封面主色（仅本容器局部变量，不改全局主题；非法色值回退默认） */
  try{
    if(m.color && /^#[0-9a-fA-F]{6}$/.test(m.color)){
      els.player.style.setProperty('--brand', m.color);
      els.player.style.setProperty('--brand2', (m.accent && /^#[0-9a-fA-F]{6}$/.test(m.accent)) ? m.accent : m.color);
    }
  }catch(e){}
  els.liveBar.classList.toggle('show', isLive);
  els.title.textContent = isLive
    ? ('● LIVE　CH ' + String(m.channel.no).padStart(2,'0') + '　·　' + m.title + '　｜　' + m.channel.group)
    : (m.title + khEpSuffix(m) + '　·　' + m.year + (m.rating > 0 ? '　★ ' + m.rating.toFixed(1) : ''));
  /* 1.7.195：主演改成可点标签 —— 点一下按这位演员找片（借鉴找剧AI 的「按演员继续发现」）。
     导演维度暂不做：库里还没有 director 字段，等采集侧补上再开。 */
  if(isLive){
    els.info.textContent = m.desc + '　｜　直播不记录观看进度';
  } else {
    /* 1.7.196：cast 里常见「张三 饰 某某」「李四(配音)」「王五/饰」这类写法，
       直接整串当关键词搜不到东西，先截断再当标签。 */
    var _castNames = String(m.cast || '').split(/[,，\/、|；;]/).map(function(s){
      return String(s)
        .replace(/^主演[:：]\s*/, '')
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/\s*(饰|饰演|演|配音|导演|编剧)\s*[:：]?.*$/, '')
        .trim();
    }).filter(function(s){
      return s && s.length <= 20 && !/^(等|主演|演员|未知|暂无|导演|编剧)$/.test(s);
    }).slice(0, 6);
    var _castHtml = _castNames.length
      ? _castNames.map(function(nm){
          return '<button class="cast-chip" data-act="search-actor" data-name="' + esc(nm) + '" title="按演员「' + esc(nm) + '」找片">' + esc(nm) + '</button>';
        }).join('')
      : '';
    var _dirName = String(m.director || '').split(/[,，\/、|]/).map(function(s){ return s.trim(); }).filter(Boolean)[0] || '';
    els.info.innerHTML = esc(m.desc)
      + (m.cast ? '　｜　主演：' + (_castHtml || esc(m.cast)) : '')
      + (_dirName ? '　｜　导演：<button class="cast-chip" data-act="search-actor" data-name="' + esc(_dirName.slice(0, 20)) + '" title="按导演「' + esc(_dirName.slice(0, 20)) + '」找片">' + esc(_dirName.slice(0, 20)) + '</button>' : '')
      + '　｜　' + (m.tags || []).map(function(t){ return esc(t); }).join(' / ');
  }
  els.favBtn.style.display = (m.custom || isLive) ? 'none' : '';
  try{
    var bwl = document.getElementById('btnWatchLater');
    if(bwl){
      bwl.style.display = isLive ? 'none' : '';
      bwl.textContent = getWatchLater().indexOf(m.id) >= 0 ? '⏰ 已加入' : '⏰ 稍后看';
    }
    var bws = document.getElementById('btnWatchSub');
    if(bws){
      bws.style.display = isLive ? 'none' : '';
      bws.textContent = isSubbed(m.id) ? '⭐ 已订阅' : '⭐ 追剧';
    }
    var bq0 = document.getElementById('btnQuality');
    if(bq0) bq0.textContent = '🎚 自动';
  }catch(e){}
  if(isLive) updateLiveBar(m.channel);
  updateFavBtn();
  renderSrcBar();
  renderPlayerAside(m);
  /* 1.7.197：进播放页就先预热当前集（若还没缓存），起播那一刻少等一截；
     同时把后面两集排进预热队列，连续追剧不用每集都等。 */
  if(!isLive){
    try{
      var _curSrc = (state.movie && state.movie.sources && state.movie.sources[0]) ? state.movie.sources[0].url : '';
      if(khIsWebPageSrc(_curSrc)) khWebResWarmPush(_curSrc);
      khWebResWarmAround(state.movie, Number(state.epIndex) || 0);
    }catch(eWarm){}
  }
  // 允许指定起始片源：备用线路自检直接指定源序号，不产生换源竞态
  loadSource(startIndex === undefined ? 0 : startIndex);
  /* 1.7.158o：起播后比对音频解码字节，主动抓「画面在动、没声音」的源。
     直播另有自愈链路，这里不插手。 */
  if(!isLive){ try{ khArmAudioProbe(); }catch(eap){} }
  /* 1.7.91 #31：切片先清上一条本地字幕，再按片名自动挂（直播不挂） */
  state.subToken = (state.subToken || 0) + 1;
  try{ khClearSub(); }catch(e1){}
  if(!isLive){
    var _st = state.subToken;
    setTimeout(function(){ if(state.subToken === _st){ try{ khAutoSubtitle(m); }catch(e2){} } }, 120);
  }
  // 自定义网址与直播频道都不写入影片历史，避免污染「观看历史」与进度存储
  if(!m.custom && !m.live){
    var hist = getHistory().filter(function(id){
      if(id === m.id) return false; // 同一条目去重
      var om = findMovie(id);
      if(om && om.title && om.title === m.title) return false; // 同片名聚合：跨 id 的重复条目只留最新
      return true;
    });
    hist.unshift(m.id);
    /* 1.7.90：历史保留条数/天数可配（清单 #43），写入时顺手打时间戳 */
    try{ if(typeof khHistTouch === 'function') khHistTouch(m.id); }catch(e0){}
    if(typeof khTrimHist === 'function') hist = khTrimHist(hist);
    var _cap = (typeof khPref === 'function') ? khPref().histCap : KH_HIST_CAP;
    setStore('kh_hist', hist.slice(0, _cap));
  }
  /* 1.7.91 #48：儿童模式时长用完的会话里，换片也只放行起画面再暂停，避免换片绕过上限 */
  if(state.kidLocked && typeof khKidOn === 'function' && khKidOn()){
    setTimeout(function(){ try{ els.video.pause(); }catch(e){} toast('儿童模式时长已用完，家长可在设置里关闭儿童模式后继续观看'); }, 400);
  }
}
/* ---------------- 1.7.126 分集 / 选集 ----------------
   中枢下发的片源带 eps:[{name,urls}] 时，播放页右栏出「选集」网格；
   选集只换当前片的 sources，不换片、不动历史，进度按集分开记（kh_prog 的键带 #集号）。 */
function khEpList(m){ return (m && Array.isArray(m.eps) && m.eps.length > 1) ? m.eps : []; }
function khEpSuffix(m){
  var eps = khEpList(m);
  if(!eps.length) return '';
  var i = Number(state.epIndex) || 0;
  var e = eps[i] || eps[0];
  return '　·　' + (e.name || ('第' + (i + 1) + '集')) + '（共 ' + eps.length + ' 集）';
}
/* 1.7.194：从 subtitle/remark 读站点标称集数（「更新至 120 集」），用来跟片库实际分集对齐 */
function khEpsDeclare(m){
  var s = '';
  try{ s = String((m && m.subtitle) || '') + ' ' + String((m && m.remark) || ''); }catch(e){}
  var mm = /(\d{1,4})\s*(?:集|话)/.exec(s);
  return mm ? Math.min(3000, parseInt(mm[1],10)||0) : 0;
}
function khEpsBlockHtml(m){
  var eps = khEpList(m);
  var _dec = khEpsDeclare(m);
  var _have = eps.length;
  /* 1.7.195 页面型源：只登记片库、不给直连片源（取流要动态签名，地址还会小时级过期）。
     这类条目点播放只会打开原站网页，客户容易以为「坏了」，所以先把话说清楚。
     注意它可能同时带着 packed 标记，这里要排在 packed 前面。 */
  if(m && m.noSrc === true){
    /* 1.7.197：金牌/茶杯狐已支持「播放时现取直链」，这两站不要再吓客户说没有播放地址 */
    var _webOk = (m.srcSite === 'xfxfxs' || m.srcSite === 'sizhengxt');
    if(_webOk){
      return '<div class="aside-item" style="cursor:default;display:block;padding:10px;grid-column:1/-1">' +
        '<div style="font-weight:700;margin-bottom:4px">🔗 播放时自动解析线路</div>' +
        '<div style="opacity:.8;font-size:12px;line-height:1.6">' +
        (_dec > 0 ? ('站点标称 ' + _dec + ' 集。') : '') +
        '这个站点没有开放采集接口，片源地址要现取：点播放后先解析 1–3 秒再起播，之后会记住这条线路。<br>' +
        '解析不出来就点「换源」，会自动换别的站。</div></div>';
    }
    return '<div class="aside-item" style="cursor:default;display:block;padding:10px;grid-column:1/-1">' +
      '<div style="font-weight:700;margin-bottom:4px">🔁 本条目只登记片库</div>' +
      '<div style="opacity:.8;font-size:12px;line-height:1.6">' +
      (_dec > 0 ? ('站点标称 ' + _dec + ' 集。') : '') +
      '这个源没有可直连的播放地址（取流要动态签名，地址小时级过期），所以只登记了剧目信息。<br>' +
      '点「换源」从别的站取可播线路，一般几秒就能找到；也可以直接播放，会打开原站网页。</div></div>';
  }
  /* 1.7.194 合集识别：站点把整部短剧/漫剧打包成一条流时，界面原来什么选集块都不出，
     客户只看到「1 集」，以为丢集。这里明确写出来「整部打包 · 全 N 集 · 一集到底」。 */
  if(m && m.packed === true && eps.length <= 1){
    var _pn = Number(m.packedEps) || 0;
    var _mins = Math.round((Number(m.durMs) || 0) / 60000);
    return '<div class="aside-item" style="cursor:default;display:block;padding:10px;grid-column:1/-1">' +
      '<div style="font-weight:700;margin-bottom:4px">📦 整部打包（一集到底）</div>' +
      '<div style="opacity:.8;font-size:12px;line-height:1.6">' +
      (_pn > 0 ? ('全 ' + _pn + ' 集') : '全集') +
      (_mins > 0 ? ('　·　总时长 ' + _mins + ' 分钟') : '') +
      '<br>本站点把整部放在一条播放地址里，播放会一路接下去，不需要选集。</div></div>';
  }
  if(!eps.length){
    /* 1.7.194：站点标称多集、片库只有一条地址时，把真相写出来，别让客户以为断更或丢集 */
    if(_dec >= 2){
      return '<div class="aside-item" style="cursor:default;display:block;padding:10px;grid-column:1/-1">' +
        '<div style="font-weight:700;margin-bottom:4px">⚠️ 本站只给到 1 集</div>' +
        '<div style="opacity:.8;font-size:12px;line-height:1.6">站点标称 ' + _dec + ' 集，分集还没取到完整。<br>' +
        '后台正在补，补到会自动出现在选集里；也可以点「换源」找别的站。</div></div>';
    }
    return '';
  }
  var cur = Number(state.epIndex) || 0;
  /* 1.7.152：选集不再塞进 132px 的小滚动框（旧版只露得出约 12 集，用户以为「集数不全」）。
     直接把全部集数铺开，由右栏整体滚动查看。 */
  var html = '<div class="aside-item" style="cursor:default;display:block;padding:10px;grid-column:1/-1">' +
    '<div style="font-weight:700;margin-bottom:6px">📺 选集（共 ' + eps.length + ' 集' + (eps.length > 24 ? ' · 往下滑看全部' : '') +
    (_dec > 0 ? (' · 站点标称 ' + _dec + ' 集') : '') + '）</div>' +
    (_dec > eps.length ? ('<div style="opacity:.75;font-size:12px;margin-bottom:6px">还差第 ' + (eps.length + 1) + '–' + _dec +
      ' 集，后台按小时在补；急看可点「换源」换别的站。</div>') : '') +
    '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(68px,1fr));gap:6px">';
  for(var i=0;i<eps.length;i++){
    var _dlHas = '';
    try{ if(typeof khDlOf === 'function' && khDlOf(m.id, i)) _dlHas = ' ✓'; }catch(eDL2){}
    html += '<button class="cbtn' + (i===cur ? ' on' : '') + '" data-act="ep" data-i="' + i + '"' +
      (i===cur ? ' style="outline:1px solid #ff6b81"' : '') + '>' + esc(eps[i].name || ('第' + (i+1) + '集')) + _dlHas + '</button>';
  }
  return html + '</div></div>';
}
function khSelectEp(i){
  var m = state.movie;
  var eps = khEpList(m);
  if(!eps.length || !eps[i]) return;
  var ep = eps[i];
  var labels = ['在线主源','在线备源','备用线路'];
  var srcs = [];
  for(var k=0;k<ep.urls.length;k++) srcs.push({ label: labels[k] || ('备用线路 ' + (k+1)), url: ep.urls[k] });
  /* 1.7.158o 本集已下载就把本机副本放第一顺位：断网、源站挂了也照样能看（手动选集时同样生效） */
  try{
    var _luEp = (typeof khDlOf === 'function') ? khDlOf(m.id, i) : '';
    if(_luEp) srcs = [{ label: '本机已下载', url: _luEp }].concat(srcs);
  }catch(eDL3){}
  if(!srcs.length) return;
  m.sources = srcs;
  state.epIndex = i;
  state.srcIndex = 0;
  state.failedSrc = {};
  state.lastHlsErr = '';
  state.lastVideoErr = 0;
  state.lastFailKind = '';
  state.lastFailDetail = '';
  try{ els.video.pause(); }catch(e){}
  /* 换集后从头播：只清本集的旧进度，其它集保留（1.7.158o 起进度按集分开记） */
  try{
    var p = getProgress();
    delete p[m.id + '#' + i];
    delete p[m.id];
    setStore('kh_prog', p);
    var _emS = plainObject('kh_ep'); _emS[m.id] = i; setStore('kh_ep', _emS);
  }catch(e2){}
  try{ els.title.textContent = m.title + khEpSuffix(m) + '　·　' + m.year; }catch(e1){}
  renderSrcBar();
  renderPlayerAside(m);
  /* 1.7.197：选集时顺手预热后面几集，连续追剧不用每集都等解析 */
  khWebResWarmAround(m, i);
  loadSource(0);
  toast('已切到 ' + (ep.name || ('第' + (i+1) + '集')));
}
function updateFavBtn(){
  if(!state.movie) return;
  var fav = getFav().indexOf(state.movie.id) >= 0;
  els.favBtn.textContent = fav ? '★ 已收藏' : '☆ 收藏';
}
/* 播放页右栏「相关推荐」：同分类优先，点卡片直接换片（直播与自定义网址不展示）。 */
/* 1.7.111 播放工具：跳片头片尾（B）/ 字幕偏移（D）/ 媒体信息（F）。全部本机存储。 */
function khSkipKey(m){ return (m && m.lib && m.group) ? ('g:' + m.group) : ('id:' + (m && m.id)); }
function khSkipCfg(m){ try{ var all = getStore('kh_skip', {}); return all[khSkipKey(m)] || {}; }catch(e){ return {}; } }
function khSkipSet(m, patch){ try{ var all = getStore('kh_skip', {}); var k = khSkipKey(m); all[k] = Object.assign(all[k] || {}, patch); setStore('kh_skip', all); }catch(e){} }
/* 1.7.191 按来源批量跳片头：部分采集渠道会在片头插「赞助发布 / 棋牌 体育 电子 捕鱼」这类广告卡，
   逐部设跳点太费事。这里按「片源主机」记一次，该渠道所有片默认跳过同样的秒数；
   单部片自己的 kh_skip 记录优先级更高，清除按钮也能单独撤掉。 */
function khSrcHostOf(m, idx){
  try{
    var srcs = (typeof currentSources === 'function') ? currentSources(m) : (m && m.sources) || [];
    var s = srcs[(idx == null) ? (state.srcIndex || 0) : idx];
    if(!s || !s.url || /^(file|blob|data|resource):/i.test(s.url)) return '';
    return new URL(s.url, location.href).host;
  }catch(e){ return ''; }
}
function khHostSkipMap(){ try{ var v = getStore('kh_skip_host', {}); return (v && typeof v === 'object') ? v : {}; }catch(e){ return {}; } }
function khHostSkipSet(host, sec){
  try{ if(!host) return; var all = khHostSkipMap(); all[host] = Number(sec) || 0; setStore('kh_skip_host', all); }catch(e){}
}
function khHostSkipOf(m){
  try{ var h = khSrcHostOf(m); if(!h) return 0; var all = khHostSkipMap(); return Number(all[h]) || 0; }catch(e){ return 0; }
}
function khSubOffset(){ try{ return Number(getStore('kh_sub_offset', 0)) || 0; }catch(e){ return 0; } }
/* 缓冲秒数（借鉴 mpv cache-secs / Kodi 的缓冲设置）：0 = 跟内存档位自动。
   用户手动设了就压过自动档位，作用于 hls.js 的 maxBufferLength 一整套参数——
   「声音一顿一顿」多数是缓冲太薄，一次调度抖动就断，调厚就顺。 */
function khBufSec(){ try{ var n = Number(getStore('kh_buf_sec', 0)); return (isFinite(n) && n > 0) ? Math.min(60, Math.max(2, n)) : 0; }catch(e){ return 0; } }
function khPlayerToolsHtml(m){
  var sk = khSkipCfg(m);
  var intro = sk.intro ? (Math.round(sk.intro) + 's') : '未设';
  var outro = sk.outro ? (Math.round(sk.outro) + 's') : '未设';
  /* 1.7.191：来源级批量跳点状态（按片源主机记，用于整批跳过采集渠道的赞助广告卡） */
  var _hsHost = ''; try{ _hsHost = khSrcHostOf(m); }catch(eH){}
  var _hsSec = 0; try{ _hsSec = khHostSkipOf(m); }catch(eH2){}
  var _hsText = _hsHost ? (_hsHost + ' · ' + (_hsSec ? (Math.round(_hsSec) + 's') : '未设')) : '单片/本机文件';
  var off = khSubOffset();
  var buf = khBufSec();
  var info = (m.subtitle || '') + (m.ext ? ' · ' + String(m.ext).toUpperCase() : '');
  var bufBtns = '';
  [0, 4, 8, 12, 20].forEach(function(v){
    bufBtns += '<button class="cbtn' + ((buf === v) ? ' on' : '') + '" data-act="buf-sec" data-v="' + v + '">' + (v ? v + 's' : '自动') + '</button>';
  });
  return '<div class="aside-item" style="cursor:default;display:block;padding:10px;grid-column:1/-1">' +
    '<div style="font-weight:700;margin-bottom:6px">🛠 播放工具</div>' +
    '<div style="font-size:12px;color:#9aa6bd;margin-bottom:6px">片头 ' + intro + ' · 片尾 ' + outro + '（按当前进度记录）</div>' +
    '<div style="font-size:12px;color:#9aa6bd;margin-bottom:6px">本来源 ' + _hsText + '</div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' +
      '<button class="cbtn" data-act="skip-intro-set">设片头跳过点</button>' +
      '<button class="cbtn" data-act="skip-outro-set">设片尾跳过点</button>' +
      '<button class="cbtn" data-act="skip-clear">清除</button>' +
      '<button class="cbtn" data-act="skip-host-set" title="把当前进度记成该片源渠道所有片的片头跳过点">本来源全部跳</button>' +
      '<button class="cbtn" data-act="skip-host-clear" title="撤掉该片源渠道的批量跳点">撤来源跳点</button>' +
    '</div>' +
    '<div style="font-size:12px;color:#9aa6bd;margin-bottom:6px">缓冲 ' + (buf ? buf + 's（手动）' : '自动（按内存档位）') + ' · 卡顿/声音断续就调厚</div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' + bufBtns + '</div>' +
    '<div style="font-size:12px;color:#9aa6bd;margin-bottom:6px">字幕偏移 ' + (off >= 0 ? '+' : '') + off.toFixed(1) + 's</div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' +
      '<button class="cbtn" data-act="sub-offset" data-d="-0.5">−0.5s</button>' +
      '<button class="cbtn" data-act="sub-offset" data-d="0.5">+0.5s</button>' +
      '<button class="cbtn" data-act="sub-offset" data-d="0">复位</button>' +
    '</div>' +
    '<div style="font-size:12px;color:#9aa6bd;margin-bottom:6px">音画偏移：本播放器音画同一条流解码，无法单独平移音轨；声音对不上画面时用上面「字幕偏移」对齐台词。</div>' +
    (info ? '<div style="font-size:12px;color:#9aa6bd">ℹ ' + esc(info) + '</div>' : '') +
  '</div>';
}
function renderPlayerAside(m){
  if(!els.asideWrap) return;
  if(!m || m.live || m.custom){
    els.asideWrap.style.display = 'none';
    return;
  }
  var pool = allMovies().filter(function(x){ return x.id !== m.id && !x.live; });
  var same = pool.filter(function(x){ return x.category === m.category; });
  var rest = pool.filter(function(x){ return x.category !== m.category; });
  var list = same.concat(rest).slice(0, 8);
  /* 有分集时右栏先出「选集」，即使没有推荐卡片也要显示 */
  var epsBlock = khEpsBlockHtml(m);
  if(!list.length && !epsBlock){
    els.asideWrap.style.display = 'none';
    return;
  }
  els.asideWrap.style.display = '';
  var html = epsBlock + khPlayerToolsHtml(m);
  for(var i=0;i<list.length;i++){
    var x = list[i];
    var xc1 = (x.color && /^#[0-9a-fA-F]{6}$/.test(x.color)) ? x.color : '#3B456B';
    var xc2 = (x.accent && /^#[0-9a-fA-F]{6}$/.test(x.accent)) ? x.accent : '#5B7BC4';
    var bg = 'linear-gradient(155deg,' + xc1 + ' 0%,' + xc2 + ' 130%)';
    html += '<div class="aside-item" data-id="' + esc(x.id) + '" role="button" tabindex="0" aria-label="播放 ' + esc(x.title) + '">' +
      '<div class="aside-poster" style="background:' + bg + '">' + esc(x.title) + '</div>' +
      '<div class="aside-meta">' + x.year + ' · ' + esc(x.category) + '</div></div>';
  }
  els.asideList.innerHTML = html;
}
function renderSrcBar(){
  if(!state.movie) return;
  var srcs = currentSources(state.movie);
  var html = '<span class="src-label" id="srcLabel">片源加载中…</span>';
  for(var i=0;i<srcs.length;i++){
    var _sp = khSpeedGet(srcs[i] && srcs[i].url);
    var _spTxt = (_sp === null) ? '' : (!isFinite(_sp) ? ' · 超时' : ' · ' + Math.round(_sp) + 'ms');
    html += '<button class="src-btn ' + (i===state.srcIndex?'on':'') + (state.failedSrc[i]?' failed':'') +
            '" data-act="src" data-index="' + i + '"' + (_spTxt ? ' title="实测首包 ' + esc(String(Math.round(_sp))) + 'ms"' : '') + '>' + esc(srcs[i].label) +
            (srcs[i].local ? ' · 备用' : '') + _spTxt + '</button>';
  }
  els.srcBar.innerHTML = html;
  /* 1.7.165：打开影片时后台给每路测速（不阻塞首播）；测完只在「还没真正播起来」时重排，
     避免播放中改顺序导致高亮与实际线路错位。 */
  if(state._probeFor !== state.movie.id && state.movie && !state.movie.live){
    state._probeFor = state.movie.id;
    var _mid = state.movie.id;
    khProbeSources(srcs, function(){
      if(!state.movie || state.movie.id !== _mid) return;
      var playing = els.video && (els.video.currentTime > 1.5);
      if(playing) return;
      renderSrcBar();
    });
  }
}
function loadSource(index, keepPos){
  if(!state.movie) return;
  try{ console.log('[KH] loadSource i=' + index + ' keep=' + (keepPos ? 1 : 0) + ' ct=' + Math.round((els.video && els.video.currentTime) || 0) + ' stack=' + String((new Error()).stack || '').replace(/\s+/g, ' ').slice(0, 320)); }catch(e){}
  var srcs = currentSources(state.movie);
  try{ state.srcCount = srcs.length; }catch(eSrcCount){}
  if(index < 0 || index >= srcs.length){
    showAllFailed();
    return;
  }
  /* 1.7.130：断点续播。冻结/停摆自救会重开这一路，若不带位置就会从头播，
     E1 实测表现为「画面反复回到同一段、计时永远 00:01」。位置只消费一次。 */
  var _keepPos = 0;
  if(keepPos && state.retryPos > 0 && state.retryPosId === (state.movie && state.movie.id)) _keepPos = state.retryPos;
  state.retryPos = 0; state.retryPosId = 0;
  state.srcIndex = index;
  /* 1.7.130：这里不能清 failKey / freezeFired。旧版每次 loadSource 都清零，
     结果是「换一路失败 → 又换回来 → 又失败」和「冻结计数永远回到 1」，
     在只有一两路源的片子上表现为无限从头重开的死循环（E1 实测「一直重复」）。
     清零只在新开片时做（openPlayer）。 */
  var s = srcs[index];
  /* 1.7.134：采集站入库的多是「播放页」地址（/play/xxx），把它直接塞进 <video>
     必然 MEDIA_ERR_SRC_NOT_SUPPORTED(code=4)，随后被自动换线反复重开 —— 这就是
     桌面端/开发端/设备端「同一个片子反复几秒不前进」的根因。这里统一规范化成
     真实 HLS 清单地址再进播放分支。 */
  if(s && s.url){ var _nu = khNormalizeSrcUrl(s.url); if(_nu && _nu !== s.url) s.url = _nu; }
  /* 1.7.170：固化本次实际播放地址。旧版只读 state.curUrl 上报/反查标签，却从未赋值，
     导致慢源告警 URL 为空、playing 后只能写死“直播主源”。 */
  try{ state.curUrl = s ? s.url : ''; }catch(eCur){}
  renderSrcBar();
  setSrcLabel('正在加载 · ' + s.label);
  /* 1.7.197 网页源：条目只有播放页地址，先让中枢现取直链再进正常播放分支。
     解析出来的第一路写回本条，其余追加成备路（换源时不用再解析一次）。 */
  if(s && s.url && !s.__webResolved && khIsWebPageSrc(s.url)){
    destroyHls();
    state.hlsToken = (state.hlsToken || 0) + 1;
    try{ els.video.removeAttribute('src'); els.video.load(); }catch(eWV){}
    setDiag('state', 'loading');
    setSrcLabel('正在解析线路 · ' + s.label);
    khShowBuffering('正在解析线路 · ' + s.label);
    khResolveWebSrc(s.url, function(ok, urls, err){
      try{
        if(!state.movie || state.srcIndex !== index) return;   /* 已经切走，别抢回来 */
        /* 第一次失败先强刷重试一次（服务端有 60 秒失败缓存，瞬时抖动不该直接判死） */
        if(!ok && !s.__webRetried){
          s.__webRetried = 1;
          khResolveWebSrc(s.url, function(ok2, urls2, err2){
            applyWebResolve(s, index, keepPos, ok2, urls2, err2);
          }, true);
          return;
        }
        applyWebResolve(s, index, keepPos, ok, urls, err);
      }catch(e2){}
    });
    return;
  }
  /* 解析结果落地：成功就写回本条 + 追加备路再起播；失败就换下一路（并记一次解析失败） */
  function applyWebResolve(s2, index2, keepPos2, ok, urls, err){
    try{
      if(!state.movie) return;
      if(!ok || !urls || !urls.length){
        try{ if(window.__khIssue) window.__khIssue('播放', '页面源解析失败：' + err, { code:'WEB-RESOLVE', url: s2.url }); }catch(eI){}
        try{
          var wf = plainObject('kh_webfail');
          wf[s2.url] = (Number(wf[s2.url]) || 0) + 1;
          setStore('kh_webfail', wf);
        }catch(eWF){}
        toast('这条线路没取到直链：' + (err || '未知原因') + '，换下一路');
        nextSource();
        return;
      }
      s2.__webResolved = 1;
      s2.url = urls[0];
      var ms = (state.movie && state.movie.sources) || [];
      for(var ui = 1; ui < urls.length; ui++){
        ms.push({ label: (s2.label || '在线') + ' 解析备 ' + ui, url: urls[ui], __webResolved: 1 });
      }
      khWebResWarmAround(state.movie, Number(state.epIndex) || 0);
      loadSource(index2, keepPos2);
    }catch(e3){}
  }
  /* 1.7.158b：每换到一路新片源，允许看门狗「证据充分时」自动换一次。
     之前只提示不换源，是为了避免慢源被误杀反复重开；但遇上分片站整段淘汰
     （清单 200、分片域 https 15 秒零字节）时，只提示等于让用户一直盯着转圈。 */
  state.autoQuickSwitch = false;
  els.msg.textContent = '';
  setDiag('source', s.url);
  setDiag('state','loading');
  /* 1.7.170：换路后“已等待 N 秒”按当前这一路重新计时；缓冲遮罩换源时常驻，
     khShowBuffering 不会自动重置起始时间，需在这里显式清零，避免“第 2/3 路·已等待 40 秒”
     （40 秒其实是跨路累计）的误导。 */
  try{ _bufStartAt = Date.now(); }catch(eBufStart){}
  khShowBuffering('正在加载 · ' + s.label);
  destroyHls();
  state.hlsToken = (state.hlsToken || 0) + 1;   // 切台/换源后作废上一个 HLS 加载回调
  var v = els.video;
  v.removeAttribute('src');
  v.load();
  // 静音起播绕过浏览器自动播放限制；进入 playing 后按用户意图恢复音量
  v.muted = true;
  els.tap.classList.remove('show');
  els.seek.value = '0';
  els.timeText.textContent = '00:00 / 00:00';
  /* 1.7.82：把当前片源的请求头按 host 下发给主进程，播放时统一补 Referer / UA。
     影视仓的防盗链站「接口通、播放 403」就是缺这一步；HAP / 网页环境没有该桥，忽略即可。 */
  khApplySrcHeaders(s);
  armWatchdog(s);
  if(/\.m3u8(\?|$)/i.test(s.url)){
    setupHls(s.url, _keepPos);
    /* 1.7.158m：断点续播兜底。清单可 seek 区间不足时，hls.js 会把 startPosition 夹到
       能播的位置（长跑实测 100.9s 的断点被带回 14s）。12 秒后再校验一次，
       真掉回更早的位置就补一次 seek，避免客户看到「看着看着突然倒回前面」。 */
    if(_keepPos > 0){
      (function(){
        var _tok = state.hlsToken, _pos = _keepPos;
        setTimeout(function(){
          try{
            if(state.hlsToken !== _tok) return;
            var vv = els.video;
            if(!vv || vv.seeking || vv.ended) return;
            if(vv.readyState >= 2 && vv.currentTime < _pos - 15){
              var _dd = (vv.duration && isFinite(vv.duration)) ? vv.duration : 0;
              var _tgt = (_dd > 0 && _pos > _dd - 5) ? Math.max(0, _dd - 5) : _pos;
              vv.currentTime = _tgt;
              toast('已回到上次位置 · ' + fmtTime(_tgt));
            }
          }catch(e){}
        }, 12000);
      })();
    }
  } else {
    v.src = s.url;
    v.load();
    playVideo();
  }
  /* 1.7.160：换源 / 冻结自救重载之后要能自己接上。旧版重载只在 MANIFEST_PARSED 里调一次
     playVideo，那一刻缓冲还是空的，play() 被拒后就再没人管 —— 现场表现就是「卡一下就
     停住不动」，客户只能手动点播放（老客户说的「换页面不播放了」也是这一路）。
     这里挂一次性就绪监听补播，并尊重用户主动暂停。 */
  try{
    if(!state.reviveBound){
      state.reviveBound = 1;
      var _revive = function(){
        try{
          if(!state.movie || state.userPaused) return;
          var vv = els.video;
          if(vv && vv.paused && !vv.ended && vv.readyState >= 2) playVideo();
        }catch(e){}
      };
      els.video.addEventListener('canplay', _revive);
      els.video.addEventListener('loadeddata', _revive);
    }
  }catch(e){}
}
/* 1.7.134 片源地址规范化：把「站点播放页」还原成「可直连的媒体地址」。
   规则保守，只处理已验证的形态，无法判断的原样返回（交给失败兜底提示）。
     https://play.hhuus.com/play/bkRwL15a        → …/play/bkRwL15a/index.m3u8
     https://play.hhuus.com/play/bkRwL15a/       → 同上
   已带媒体扩展名（.m3u8/.mp4/.ts/.flv…）的一律不动。 */
function khNormalizeSrcUrl(u){
  if(!u || typeof u !== 'string') return u;
  var t = u.trim();
  var hd = t.indexOf('#http');
  if(hd >= 0) t = (hd === 0) ? t.slice(1) : (t.slice(0, hd).indexOf('.m3u8') >= 0 ? t.slice(0, hd) : t.slice(hd + 1));
  var dl = t.indexOf('$');
  if(dl > 0) t = t.slice(0, dl);
  if(t.indexOf('//') === 0) t = 'https:' + t;
  if(!/^https?:\/\//i.test(t)) return t;
  if(/\.(m3u8|mp4|m4v|webm|ts|flv|mkv|mov)(\?|#|$)/i.test(t)) return t;
  var m = t.match(/^(https?:\/\/[^\/?#]+\/play\/[A-Za-z0-9_\-]+)\/?(?:\?[^#]*)?$/i);
  if(m) return m[1] + '/index.m3u8';
  return t;
}
function setSrcLabel(t){
  var el = document.getElementById('srcLabel');
  if(el) el.textContent = t;
}
/* ---------------- 1.7.197 网页源实时解析 ----------------
   金牌影院 / 茶杯狐这类页面站没有采集接口，播放页里才给真 m3u8，而且直链会轮换域名。
   片库里只存「播放页 URL」，播放前问中枢现取直链：服务端抓页 + 逐路探活 + 10 分钟缓存，
   一次 1–3 秒。客户端不直连原站（跨域 + 防盗链都过不去）。 */
function khIsWebPageSrc(u){
  if(!u || typeof u !== 'string') return false;
  if(!/^https?:\/\//i.test(u)) return false;
  return !/\.(m3u8|mp4|m4v|webm|ts|flv|mkv|mov|mp3|m4a)(\?|#|$)/i.test(u);
}
/* 1.7.197 解析结果本地缓存：同一集重看/冷启动不用再吃一遍 1–3 秒解析。
   服务端也有 10 分钟缓存，但客户端存 1 小时能覆盖「关掉再开继续看」的常见场景。 */
function khWebResKey(u){
  var h = 5381;
  for(var i = 0; i < u.length; i++) h = ((h * 33) ^ u.charCodeAt(i)) >>> 0;
  return 'kh_webres_' + h.toString(36) + '_' + u.length;
}
function khWebResGet(u){
  try{
    var raw = localStorage.getItem(khWebResKey(u));
    if(!raw) return null;
    var o = JSON.parse(raw);
    if(!o || !o.urls || !o.urls.length) return null;
    if(Date.now() - (Number(o.at) || 0) > 3600 * 1000){ localStorage.removeItem(khWebResKey(u)); return null; }
    return o.urls;
  }catch(e){ return null; }
}
function khWebResPut(u, urls){
  try{
    if(!urls || !urls.length) return;
    localStorage.setItem(khWebResKey(u), JSON.stringify({ at: Date.now(), urls: urls.slice(0, 4) }));
    /* 顺手清掉超过 1 小时的旧键，避免长期累积把 localStorage 塞满 */
    var kill = [];
    for(var i = 0; i < localStorage.length; i++){
      var k = localStorage.key(i);
      if(!k || k.indexOf('kh_webres_') !== 0) continue;
      try{ var o2 = JSON.parse(localStorage.getItem(k)); if(Date.now() - (Number(o2 && o2.at) || 0) > 3600 * 1000) kill.push(k); }catch(e){ kill.push(k); }
    }
    kill.forEach(function(k){ localStorage.removeItem(k); });
  }catch(e){}
}
function khResolveWebSrc(u, cb, force){
  if(!force){
    var hit = khWebResGet(u);
    if(hit){ try{ cb(true, hit, ''); }catch(e){} return; }
  }
  var done = 0;
  var fin = function(ok, urls, err){ if(done) return; done = 1; if(ok) khWebResPut(u, urls); try{ cb(ok, urls || [], err || ''); }catch(e){} };
  /* 1.7.202：先让端上自己解析（开鸿原生桥 / Electron 主进程代发），中枢只做兜底。
     这样中枢没跑时这三类页面站（jpai2 / 茶杯狐 / 金牌主站）仍然能起播，
     而不是统一报「没解析出可播线路」。 */
  var timer = setTimeout(function(){ fin(false, [], '解析超时'); }, 34000);
  var viaHub = function(localErr){
    var t2 = setTimeout(function(){ fin(false, [], localErr || '解析超时'); }, 9000);
    try{
      khFetch('/api/vod/resolve?u=' + encodeURIComponent(u) + (force ? '&f=1' : ''), { cache:'no-store' })
        .then(function(r){ return r.json(); })
        .then(function(d){
          clearTimeout(t2);
          if(d && d.ok && d.urls && d.urls.length) fin(true, d.urls, '');
          else fin(false, [], (d && d.error) || localErr || '没解析出可播线路');
        })
        .catch(function(e){
          clearTimeout(t2);
          var hubErr = String((e && e.message) || e);
          /* 两端都失败时，优先把端上那句更具体的原因给客户看 */
          fin(false, [], localErr || hubErr);
        });
    }catch(e){
      clearTimeout(t2);
      fin(false, [], localErr || String((e && e.message) || e));
    }
  };
  if(typeof window.khWebResolveLocal === 'function'){
    try{
      window.khWebResolveLocal(u, function(ok, urls, lerr){
        clearTimeout(timer);
        if(ok && urls && urls.length) fin(true, urls, '');
        else viaHub(lerr || '');
      });
      return;
    }catch(e){ /* 端上解析异常就当没有，继续走中枢 */ }
  }
  viaHub('');
}
/* 预热：后台把后面几集的直链先解析好（进本地缓存），客户点下一集/选集时秒开。
   串行 + 只处理播放页，最多 3 集，避免把中枢和原站同时打爆。 */
var khWebResWarmQ = [];
var khWebResWarming = false;
function khWebResWarmPush(url){
  if(!url || !khIsWebPageSrc(url)) return;
  if(khWebResGet(url)) return;
  if(khWebResWarmQ.indexOf(url) >= 0) return;
  if(khWebResWarmQ.length >= 6) return;
  khWebResWarmQ.push(url);
  khWebResWarmRun();
}
function khWebResWarmRun(){
  if(khWebResWarming || !khWebResWarmQ.length) return;
  khWebResWarming = true;
  var u = khWebResWarmQ.shift();
  khResolveWebSrc(u, function(){
    khWebResWarming = false;
    setTimeout(khWebResWarmRun, 600);
  });
}
function khWebResWarmAround(m, idx){
  try{
    var eps = (m && Array.isArray(m.eps)) ? m.eps : [];
    if(!eps.length) return;
    for(var k = 1; k <= 3; k++){
      var e = eps[idx + k];
      if(!e || !e.urls || !e.urls[0]) break;
      khWebResWarmPush(e.urls[0]);
    }
  }catch(e){}
}
/* 1.7.82 播放层请求头：按片源 URL 的 host 记录 Referer / UA / 其他头。
   默认取同源 Referer（绝大多数防盗链站只要求「来源像是自己站里点的」）。
   片源对象显式带 headers / referer 时以显式为准。 */
function khApplySrcHeaders(s){
  try{
    if(!window.khPlayHdr || !s || !s.url) return;
    if(/^(file|blob|resource|data):/i.test(s.url)) return;
    var u;
    try{ u = new URL(s.url, location.href); }catch(e){ return; }
    var host = u.host;
    if(!host) return;
    var hd = (s.headers && typeof s.headers === 'object') ? s.headers : {};
    var referer = s.referer || hd.Referer || hd.referer || (u.origin + '/');
    var ua = hd['User-Agent'] || hd['user-agent'] || '';
    var rest = {};
    for(var k in hd){
      if(!Object.prototype.hasOwnProperty.call(hd, k)) continue;
      if(/^referer$/i.test(k) || /^user-agent$/i.test(k)) continue;
      rest[k] = hd[k];
    }
    window.khPlayHdr.set({ host: host, referer: referer, ua: ua, headers: Object.keys(rest).length ? rest : null });
  }catch(e){}
}
function playVideo(){
  try{
    if(state.loudnessEq && !state.audioGraph){
      var g0 = khEnsureAudioGraph();
      if(g0 && g0.ctx && g0.ctx.state === 'suspended') g0.ctx.resume();
    } else if(state.audioGraph && state.audioGraph.ctx.state === 'suspended'){
      state.audioGraph.ctx.resume();
    }
  }catch(e){}
  els.tap.classList.remove('show');
  /* 1.7.170：开鸿 ArkWeb 允许「静音 + 无手势」自动播放，但对有声源会直接拒绝 play()。
     冷启动深链进直播/点播时还没有用户手势，旧逻辑一拒就停在「点击播放」——
     真机实测好源（浙江卫视官方 CDN）已解码出画面却要手点。这里在「无手势 + 非用户静音」时
     先静音起播，playing 事件里原有的音量恢复逻辑会尝试开声音；若被策略秒暂停，
     pause 处理器里的 muteAutoPause 会静音续播，不会陷入换源循环。 */
  try{
    if(window.KH_HARMONY && !state.__userGesture && !state.userMuted && !state.muteAutoPause){
      els.video.muted = true;
      state.__autoMuted = 1;
    }
  }catch(eAuto){}
  var p = els.video.play();
  if(p && p.catch) p.catch(function(){
    /* 1.7.130：play() 常被同一时刻的 pause() 打断（ArkWeb 起播/切前后台时序），
       直接亮「点击播放」会把画面永远挡住。这里先静默重试一次，仍失败才提示。 */
    setTimeout(function(){
      try{
        var vv = els.video;
        /* 1.7.138：被 pause 打断后若视频源已被卸掉（duration 变 0/NaN），
           光重试 play() 永远回不来，页面停在 00:00/00:00「缓冲中」（设备实测）。
           这里按当前线路原地重建一次，同一片同一路只救一次，避免反复从头播。 */
        var dead = !vv || ((!isFinite(vv.duration) || vv.duration <= 0) && !vv.readyState);
        var key = state.movie ? (String(state.movie.id) + '|' + state.srcIndex) : '';
        if(dead && state.movie && key && state.playRecovered !== key){
          state.playRecovered = key;
          loadSource(state.srcIndex, true);
          return;
        }
        var p2 = vv.play();
        if(p2 && p2.catch) p2.catch(function(){
          /* 1.7.170：切源/重建后再次被拒时，第一路的静音标记可能已被清掉。
             开鸿无手势再静音试一次，仍失败才亮「点击播放」。 */
          if(window.KH_HARMONY && !state.__userGesture && vv && !vv.muted){
            try{ vv.muted = true; state.__autoMuted = 1; }catch(eM){}
            var p3 = vv.play();
            if(p3 && p3.catch) p3.catch(function(){ els.tap.classList.add('show'); els.msg.textContent = '点一下画面中的播放按钮即可开始'; });
            return;
          }
          els.tap.classList.add('show');
          els.msg.textContent = '点一下画面中的播放按钮即可开始';
        });
      }catch(e){
        els.tap.classList.add('show');
        els.msg.textContent = '点一下画面中的播放按钮即可开始';
      }
    }, 350);
  });
  syncPlayBtn();
}
function togglePlay(){
  var v = els.video;
  /* 1.7.160：用户主动暂停要能被记住，否则自愈补播会把人家按的暂停顶回去 */
  if(v.paused){
    /* 1.7.191：恢复播放在这里一次性清干净拦截态。1.7.190 实测「暂停后第一下点播放没反应」，
       原因是 userPaused 与冻结看护残留互相打架；这里先清态、起播后再复检一次。 */
    state.userPaused = 0;
    state.pausedAt = 0;
    state.pauseRevive = 0;
    try{ if(state.freezeTimer){ clearInterval(state.freezeTimer); state.freezeTimer = null; } }catch(eF){}
    playVideo();
    setTimeout(function(){
      try{
        var vv = els.video;
        if(vv && vv.paused && !state.userPaused && state.movie && !vv.ended) playVideo();
      }catch(eR){}
    }, 420);
  } else {
    /* 1.7.191：暂停时同步停掉冻结看护与复活计数，避免 2.5 秒后被当成停摆静音续播 */
    state.userPaused = 1;
    state.pausedAt = 0;
    state.pauseRevive = 9;
    try{ if(state.freezeTimer){ clearInterval(state.freezeTimer); state.freezeTimer = null; } }catch(eP){}
    try{ v.pause(); }catch(eV){}
  }
  syncPlayBtn();
}
function syncPlayBtn(){
  var paused = els.video.paused;
  els.btnPlay.textContent = paused ? '▶' : '❚❚';
  els.btnPlay.classList.toggle('on', !paused);
}
/* 1.7.191 暂停保持（内联 fix7，替换热补丁 pause-hold）：
   用户按下暂停后，任何自动续播路径都拦回去。会顶回暂停的路有三条 ——
   ① 冻结看护判停摆后静音续播（已在 khArmFreezeWatch 里让路）；
   ② kh-app.js 的 pause 监听「起播 4 秒内被系统暂停」200ms 后 play()（已加守卫）；
   ③ 换源/重建管线里的自动 play（hls.js 换码率、loadSource 重载）。
   ①② 从源头让路，③ 用这里封 play + 300ms 心跳兜住，重启后依然有效（不依赖热补丁）。 */
function khArmPauseHold(){
  try{
    var v = els && els.video;
    if(!v || !state) return;
    if(!v.__khPlayGuard){
      v.__khPlayGuard = 1;
      var rawPlay = v.play;
      v.play = function(){
        try{
          if(state.userPaused){
            try{ console.log('[暂停保持] 用户暂停中，已拦下一次自动播放'); }catch(e0){}
            return Promise.resolve();
          }
        }catch(e1){}
        return rawPlay.apply(v, arguments);
      };
    }
    if(!window.__khPauseHoldTick){
      window.__khPauseHoldTick = 1;
      setInterval(function(){
        try{
          if(!state.userPaused) return;
          var vv = els.video;
          if(vv && !vv.paused){ state.pausedAt = 0; state.pauseRevive = 9; vv.pause(); }
        }catch(e2){}
      }, 300);
    }
    if(!v.__khPauseHoldEvt){
      v.__khPauseHoldEvt = 1;
      v.addEventListener('pause', function(){
        try{ if(state.userPaused){ state.pausedAt = 0; state.pauseRevive = 9; } }catch(e3){}
      });
      v.addEventListener('play', function(){
        try{
          if(state.userPaused){
            state.pausedAt = 0;
            state.pauseRevive = 9;
            if(!els.video.paused) els.video.pause();
          }
        }catch(e4){}
      });
    }
  }catch(e){}
}
try{ setTimeout(khArmPauseHold, 600); }catch(eArm){}
function destroyHls(){
  if(state.hlsStallHandler){ try{ els.video.removeEventListener('waiting',state.hlsStallHandler); els.video.removeEventListener('stalled',state.hlsStallHandler); }catch(e){} state.hlsStallHandler=null; }
  if(state.hls){ try{ state.hls.destroy(); }catch(e){} state.hls = null; }
  if(window.__khGuardTimer){ try{ clearInterval(window.__khGuardTimer); }catch(e){} window.__khGuardTimer = 0; }
}
/* HLS 播放器组件加载器：本地 lib/hls.min.js 优先（不依赖外网 CDN），CDN 兜底；这是播放器组件，不是影视资源。
   抽成独立函数便于自检直接调用，也保证「原生不支持 HLS」的设备上组件一定可用。 */
/* 1.7.158b：原第二兜底写的是 jsdelivr，本机实测 8 秒只下 82KB/415KB（同源 6ms 完整），
   等于没有兜底。改为国内镜像优先：npmmirror 实测 0.87s / 415,253 B 完整；unpkg 4.3s 排最后。 */
/* 1.7.185：hls.js 升级到 1.7.5（原 1.5.20）。本地 lib/hls.min.js 优先（不依赖外网 CDN），CDN 兜底。 */
var HLS_LIB_URLS = [
  'lib/hls.min.js',
  'https://registry.npmmirror.com/hls.js/1.7.5/files/dist/hls.min.js',
  'https://unpkg.com/hls.js@1.7.5/dist/hls.min.js'
];
var hlsLibLoading = false;
var hlsLibWaiters = [];
function ensureHlsLib(cb){
  if(window.Hls && window.Hls.isSupported()){ cb(true, 'cached'); return; }
  hlsLibWaiters.push(cb);
  if(hlsLibLoading) return;
  hlsLibLoading = true;
  var li = 0;
  var finish = function(ok, from){
    hlsLibLoading = false;
    var ws = hlsLibWaiters; hlsLibWaiters = [];
    for(var i=0;i<ws.length;i++){ try{ ws[i](ok, from); }catch(e){} }
  };
  var tryNext = function(){
    if(window.Hls && window.Hls.isSupported()){ finish(true, 'cached'); return; }
    if(li >= HLS_LIB_URLS.length){ finish(false, 'unavailable'); return; }
    var src = HLS_LIB_URLS[li++];
    var sc = document.createElement('script');
    sc.src = src;
    sc.onload = function(){
      if(window.Hls && window.Hls.isSupported()){
        setDiag('hls', src.indexOf('lib/') === 0 ? 'hlsjs-local' : 'hlsjs-cdn');
        finish(true, src.indexOf('lib/') === 0 ? 'local' : 'cdn');
      } else { tryNext(); }
    };
    sc.onerror = function(){ tryNext(); };
    document.head.appendChild(sc);
  };
  tryNext();
}
/* 供自检验证随包组件可用（不依赖当前播放路径） */
window.KaihongHls = {
  ensure: ensureHlsLib,
  supported: function(){ return !!(window.Hls && window.Hls.isSupported()); }
};
/* ---- 1.7.91 音轨与字幕（台账 #167 · 清单 #30 #31）----
   音轨：hls.js 的多音轨里按 kh_audio_lang 选一条，只有单轨时不动；
   字幕：桌面端有 khB8 才生效，读 kh_sub_dir 里与片名同名的字幕，SRT 现场转 VTT 挂成 TextTrack。 */
function khPickAudio(hls){
  try{
    var p = (typeof khPref === 'function') ? khPref() : { audioLang: 'auto' };
    var tracks = (hls && hls.audioTracks) || [];
    if(!tracks.length) return;
    var idx = window.KHPREF ? window.KHPREF.pickAudioTrack(tracks, p.audioLang) : -1;
    if(idx >= 0 && idx < tracks.length && hls.audioTrack !== idx){
      hls.audioTrack = idx;
      try{ var t = tracks[idx]; setDiag('audio', String((t && (t.lang || t.name)) || idx)); }catch(e){}
    }
  }catch(e){}
}
function khAttachSub(vtt, label){
  try{
    var v = els.video;
    if(!v || typeof v.appendChild !== 'function') return;
    var old = v.querySelector('track[data-kh-auto]');
    if(old){ try{ var ou = old.getAttribute('src'); if(ou && ou.indexOf('blob:') === 0) URL.revokeObjectURL(ou); }catch(e0){} old.remove(); }
    var blob = new Blob([String(vtt)], { type: 'text/vtt' });
    var url = URL.createObjectURL(blob);
    var tr = document.createElement('track');
    tr.kind = 'subtitles';
    tr.label = label || '本地字幕';
    tr.srclang = 'zh';
    tr.src = url;
    tr.setAttribute('data-kh-auto', '1');
    tr.setAttribute('default', '');
    v.appendChild(tr);
    try{
      var tt = v.textTracks && v.textTracks[v.textTracks.length - 1];
      if(tt) tt.mode = 'showing';
    }catch(e1){}
    try{ setDiag('sub', String(label || 'auto')); }catch(e2){}
  }catch(e){}
}
function khClearSub(){
  try{
    var v = els.video;
    var old = v && v.querySelector('track[data-kh-auto]');
    if(old){ try{ var ou = old.getAttribute('src'); if(ou && ou.indexOf('blob:') === 0) URL.revokeObjectURL(ou); }catch(e0){} old.remove(); }
  }catch(e){}
}
function khAutoSubtitle(m){
  try{
    if(!window.khB8 || typeof window.khB8.subs !== 'function') return;
    var p = (typeof khPref === 'function') ? khPref() : { subAuto: 1, subDir: '' };
    if(!p.subAuto) return;
    var title = String((m && m.title) || '').trim();
    if(!title) return;
    var token = state.subToken;
    window.khB8.subs(String(p.subDir || '')).then(function(r){
      if(token !== state.subToken) return;
      if(!r || !r.ok || !r.files || !r.files.length) return;
      var hit = window.KHPREF ? window.KHPREF.pickSubtitle(r.files, title) : '';
      if(!hit) return;
      var file = null;
      for(var i = 0; i < r.files.length; i++){ if(r.files[i] && r.files[i].name === hit){ file = r.files[i]; break; } }
      if(!file) return;
      if(/\.(ass|ssa)$/i.test(file.name)){ toast('找到字幕 ' + file.name + '；ASS 暂不自动挂载，请用 SRT / VTT'); return; }
      return window.khB8.subRead(file.path).then(function(c){
        if(token !== state.subToken || !c || !c.ok || typeof c.text !== 'string') return;
        var body = /\.vtt$/i.test(file.name) ? c.text : (window.KHPREF ? window.KHPREF.srtToVtt(c.text) : c.text);
        khAttachSub(body, file.name);
      });
    }).catch(function(){});
  }catch(e){}
}

function setupHls(url, startPos){
  var v = els.video;
  var token = ++state.hlsToken;
  var alive = function(){ return !!state.movie && token === state.hlsToken; };
  var useHlsJs = function(){
    if(!alive()) return;
    ensureHlsLib(function(ok){
      if(!alive()) return;
      if(ok && window.Hls && window.Hls.isSupported()) startHls(url, startPos);
      else { khMarkFail('hls-lib', 'hls.js 不可用'); els.msg.textContent = 'HLS 组件不可用，已切换其他片源'; nextSource(); }
    });
  };
  /* 本机记忆：原生 HLS 通道实测解不了 / 计时停摆过，后续直接走随包 hls.js，
     不再每片先折腾一遍（E1 ArkWeb 原生报 EXTERNAL_RENDERER_FAILED + 卡 00:01）。 */
  if(Number(getStore('kh_native_hls_bad', 0)) > 0){ setDiag('hls','hlsjs-preferred'); useHlsJs(); return; }
  /* 1.7.171（#66）：设备端有原生取网桥、又没有中枢可代理时，直接走 hls.js + 原生转发，
     不再先拿原生 <video src> 试 2.6 秒（原生通道不受 CORS 限制，但这类明文 http 源实测
     大量拿不到分片，白等一轮才回落）。 */
  try{
    if(khHapLoaderUsable()){
      var _rc = khHubReachCached(60000);
      if(_rc === null) khHubProbeReach();
      /* 中枢没确认在线（关机/换 IP/首启未探测）时，别先拿原生 <video src> 赌 2.6 秒，
         直接 hls.js + 原生转发，端内拉流不吃 CORS。 */
      if(_rc !== true){
        setDiag('hls','hlsjs-native-bridge');
        try{ if(typeof khLog === 'function') khLog('INFO','player','无中枢→HLS 原生转发 · ' + String(url).slice(0,90)); }catch(eL){}
        useHlsJs();
        return;
      }
    }
  }catch(eB){}
  // 三层策略：1) 原生 HLS（对 resource://rawfile 本地分片最稳）
  //          2) 原生超时未起播 → 随包 hls.js（MSE，覆盖宣称支持但播不了的设备）
  //          3) hls.js 也不可用 → nextSource 回退到下一片源（最终落到本地 MP4）
  /* 2026-12-16：Chromium 系（Chrome / Edge / QQ浏览器 / Electron 桌面端）对
     application/vnd.apple.mpegurl 一律回 "maybe"，但真放就 MEDIA_ERR_SRC_NOT_SUPPORTED。
     旧版信了这个 maybe，每次都先拿 <video src=m3u8> 试一遍 → 报 code=4、弹「编码本机不支持
     （多为 H.265）」的假警报、白烧一次换源机会。原生通道只留给真支持它的内核：
     开鸿 ArkWeb 与 Safari。 */
  var _uaS = (navigator.userAgent || '');
  var _nativeHlsOk = /ArkWeb|OpenHarmony|HarmonyOS/i.test(_uaS) ||
    (/AppleWebKit/i.test(_uaS) && /Safari/i.test(_uaS) && !/Chrome|Chromium|Edg|QQBrowser|OPR/i.test(_uaS));
  if(_nativeHlsOk && v.canPlayType('application/vnd.apple.mpegurl')){
    setDiag('hls', 'native');
    /* 原生 HLS 不支持 startPosition，只能在元数据到手后手动 seek 到断点 */
    if(startPos > 0){
      var _seekOnce = function(){
        try{ v.removeEventListener('loadedmetadata', _seekOnce); }catch(e){}
        try{ if(Math.abs((v.currentTime || 0) - startPos) > 1) v.currentTime = startPos; }catch(e){}
      };
      try{ v.addEventListener('loadedmetadata', _seekOnce); }catch(e){}
      try{ v.addEventListener('canplay', _seekOnce, { once: true }); }catch(e){}
    }
    v.src = url; v.load(); playVideo();
    setTimeout(function(){
      if(!alive()) return;
      if(els.video.readyState < 2 || els.video.error){   // 原生宣称支持却没出画面
        try{ setStore('kh_native_hls_bad', 1); }catch(e){}
        destroyHls();
        v.removeAttribute('src'); v.load();
        useHlsJs();
      }
    }, 2600);
    /* 1.7.130：原生通道「画面在动、currentTime 不推进」实测复现（E1《机神战队》卡 00:01
       而画面持续渲染）。起播 8 秒仍推进不到 1.5 秒，就判原生计时不可用，
       切随包 hls.js（它的 position / duration 是准的，进度条与追剧记录才能对）。 */
    setTimeout(function(){
      if(!alive()) return;
      var vv = els.video;
      if(!vv || vv.paused || vv.readyState < 2) return;
      var ct = vv.currentTime || 0;
      if(ct < 1.5){
        try{ setStore('kh_native_hls_bad', 1); }catch(e){}
        try{ if(window.__khIssue) window.__khIssue('计时', '原生HLS currentTime 停摆，已切 hls.js', {currentTime: ct, readyState: vv.readyState}); }catch(e){}
        toast('原生播放计时异常，已切兼容播放器');
        destroyHls();
        vv.removeAttribute('src'); vv.load();
        useHlsJs();
      }
    }, 8000);
    return;
  }
  useHlsJs();
}
/* ---- 自适应流畅播放（适配所有架构电脑 / 开发板）----
   按 CPU 核数、内存、是否 ARM、屏幕尺寸自动分档：弱机用短缓冲、低起始码率、禁止后台 Worker；
   强机用长缓冲与高码率。卡顿时自动降一级码率，连续卡顿自动切备用源。
   hls.js 不认识的配置项会被忽略，因此同一份配置可兼容不同版本组件。 */
var KH_PLAYER_OVERRIDE = null;   // 由 /api/delivery/plan 自动下发并随发版更新
/* 兼容播放模式（#64）：弱机 / 老显卡 / 集显出现花屏、卡顿、解码崩溃时开启。
   说明：纯网页 / WebView 无法强制切换系统的硬解 / 软解后端，本开关能做的是——
   关闭 hls.js 解码 Worker、从最低码率起步、收紧缓冲并优先走 MSE 播放路径，
   以降低高码率硬解压力；若仍崩溃，属于系统解码后端问题，需在桌面端用 soft-gpu 退路。 */
function khCompatMode(){
  try{ return Number(getStore('kh_compat_mode', 0)) === 1; }catch(e){ return false; }
}
var KH_MEM_TIERS = {
  tiny:   { maxBufferLength:4,  maxMaxBufferLength:8,  maxBufferSize:6*1000*1000,  backBufferLength:5,  startLevel:0,  enableWorker:false, capLevel:0,  estimate:300000,  guardMs:30000 },
  /* 1.7.176b：实测 4 核老机（i5-6200U 软渲染）12 秒直播缓冲仍会出现声音一顿一顿；
     把中/低档缓冲加厚，并在起播时并行预取首个分片，减少网络抖动导致的音频断流。 */
  low:    { maxBufferLength:10, maxMaxBufferLength:20, maxBufferSize:16*1000*1000, backBufferLength:10, startLevel:0,  enableWorker:false, capLevel:1,  estimate:450000,  guardMs:25000 },
  medium: { maxBufferLength:20, maxMaxBufferLength:40, maxBufferSize:32*1000*1000, backBufferLength:20, startLevel:0,  enableWorker:true,  capLevel:-1, estimate:800000,  guardMs:20000 },
  high:   { maxBufferLength:30, maxMaxBufferLength:60, maxBufferSize:60*1000*1000, backBufferLength:30, startLevel:-1, enableWorker:true,  capLevel:-1, estimate:1200000, guardMs:20000 }
};
/* 内存来源优先级：下发链接 ?mem= > 本地档位覆盖 > 浏览器 deviceMemory。
   拿不到 deviceMemory 的设备按 4GB 常规档处理，绝不因探测失败就按高内存放开缓冲。 */
function khMemGB(){
  try{
    var q = /(?:^|[?&])mem=([^&]+)/.exec(location.search || '');
    if(q){
      var v = decodeURIComponent(q[1]);
      if(KH_MEM_TIERS[v]) return v === 'tiny' ? 0.5 : (v === 'low' ? 1.5 : (v === 'medium' ? 3 : 8));
      var n = parseFloat(v);
      if(isFinite(n)) return (/mb/i.test(v) || n > 32) ? n/1024 : n;
    }
    var s = localStorage.getItem('khMemTier');
    if(s && KH_MEM_TIERS[s]) return s === 'tiny' ? 0.5 : (s === 'low' ? 1.5 : (s === 'medium' ? 3 : 8));
  }catch(e){}
  try{ return navigator.deviceMemory || 4; }catch(e2){ return 4; }
}
function khPlayerProfile(){
  try{
    var cores = navigator.hardwareConcurrency || 4;
    var mem = khMemGB();
    var ua = navigator.userAgent || '';
    var arm = /arm64|aarch64|ARM64|Windows ARM/i.test(ua);
    var small = Math.min(window.innerWidth || 1280, window.innerHeight || 720) < 600;
    var memTier = mem <= 1 ? 'tiny' : (mem <= 2 ? 'low' : (mem <= 4 ? 'medium' : 'high'));
    var tier = (cores <= 2 || mem <= 1 || small) ? 'low' : ((cores <= 4 || mem <= 4 || arm) ? 'medium' : 'high');
    var isWin = /Windows NT/i.test(ua);
    /* 1.7.158（#60）：架构优先取原生注入的真值（HAP 侧 deviceInfo.abi → __KH_OS / __KH_CAPS），
       ArkWeb 的 UA 里没有位数，只靠 UA 会把 x86_64 的开鸿 PC 记成 unknown。
       UA 只作为桌面端 / 浏览器预览的兜底。 */
    var nativeAbi = '';
    try{
      nativeAbi = String((window.__KH_OS && window.__KH_OS.abi) || (window.__KH_CAPS && window.__KH_CAPS.abi) ||
        (window.KH_DEVICE && window.KH_DEVICE.abi) || '');
    }catch(e){ nativeAbi = ''; }
    var arch;
    var abiFirst = String(nativeAbi || '').split(/[,\s]+/)[0];
    if(/^arm/i.test(abiFirst)) arch = 'arm64';
    else if(/x86_64|x64/i.test(abiFirst)) arch = 'x64';
    else if(/x86|ia32/i.test(abiFirst)) arch = 'ia32';
    else if(arm) arch = 'arm64';
    else if(/\bWin64|x64|x86_64|WOW64/i.test(ua)) arch = 'x64';
    else arch = isWin ? 'ia32' : 'unknown';
    return { arch: arch,
      cores: cores, mem: mem, memTier: memTier, tier: tier, weak: memTier !== 'high', os: ua };
  }catch(e){ return { arch:'unknown', cores:4, mem:4, memTier:'medium', tier:'medium', weak:true, os:'' }; }
}
function khHlsConfig(p){
  var t = KH_MEM_TIERS[(p && p.memTier) || 'medium'] || KH_MEM_TIERS.medium;
  var c = {
    enableWorker: t.enableWorker, lowLatencyMode: false,
    startFragPrefetch: true,
    backBufferLength: t.backBufferLength,
    maxBufferLength: t.maxBufferLength,
    maxMaxBufferLength: t.maxMaxBufferLength,
    maxBufferSize: t.maxBufferSize,
    capLevelToPlayerSize: true,
    startLevel: t.startLevel,
    autoLevelCapping: t.capLevel,
    abrEwmaDefaultEstimate: t.estimate,
    abrBandWidthFactor: t.capLevel === 0 ? 0.7 : 0.95,
    abrBandWidthUpFactor: t.capLevel === 0 ? 0.5 : 0.7,
    maxLoadingDelay: t.maxBufferLength / 2,
    fragLoadingMaxRetry: 3, manifestLoadingMaxRetry: 2, levelLoadingMaxRetry: 3,
    /* 1.7.185：超时与 hls-proxy.js 对齐（代理 11s/12s 先回明确错误，播放器 12s/14s 再判超时），
       避免代理还在拉分片、客户端已报 NETWORK_ERROR 触发误回退。 */
    fragLoadingTimeOut: 14000, manifestLoadingTimeOut: 12000, levelLoadingTimeOut: 12000
  };
  /* 兼容模式（E1 实测修订）：早先这里是「关 Worker + 收紧缓冲到 6 秒」，
     结果在 2 核 i5-6200U 上表现为声音一顿一顿——主线程既管界面又要解析分片，
     缓冲又薄，一次调度抖动就断一下。改为：保留 Worker 把解析挪出主线程，
     缓冲放宽到 12 秒，宁可多几百毫秒延迟也要连贯。 */
  if(khCompatMode()){
    c.enableWorker = true;
    c.startLevel = 0;
    c.autoLevelCapping = 0;
    c.maxBufferLength = Math.max(c.maxBufferLength, 20);
    c.maxMaxBufferLength = Math.max(c.maxMaxBufferLength, 40);
    c.maxBufferSize = Math.max(c.maxBufferSize, 32 * 1000 * 1000);
    c.backBufferLength = Math.max(c.backBufferLength || 0, 10);
    c.maxLoadingDelay = 8;
  }
  if(KH_PLAYER_OVERRIDE){
    for(var k in KH_PLAYER_OVERRIDE) if(Object.prototype.hasOwnProperty.call(KH_PLAYER_OVERRIDE,k) && KH_PLAYER_OVERRIDE[k] !== null) c[k] = KH_PLAYER_OVERRIDE[k];
  }
  /* 播放工具里的「缓冲秒数」优先级最高（用户手调 > 下发改写 > 内存档位）：
     调厚缓冲是「声音一顿一顿」的根治手段，不能被自动档位或远端覆盖盖掉。 */
  try{
    var bs = khBufSec();
    if(bs){
      c.maxBufferLength = bs;
      c.maxMaxBufferLength = bs * 2;
      c.maxBufferSize = Math.max(8, bs * 2) * 1000 * 1000;
      c.backBufferLength = Math.min(bs, 30);
      c.maxLoadingDelay = Math.max(2, Math.round(bs / 2));
    }
  }catch(e){}
  /* 直播默认清晰度（台账 #161 / 清单 34）：只对直播生效，点播仍按内存档位自动；
     「优先高清」放开档位上限，「优先流畅」从最低档起步并收紧升档，省流量也稳。 */
  try{
    var liveNow = !!(state && state.movie && state.movie.live);
    var lq = 'auto';
    if (liveNow && window.KHP2 && typeof khP2Cfg === 'function') lq = window.KHP2.liveQuality(khP2Cfg().liveQuality);
    if (liveNow && lq === 'hd') { c.startLevel = -1; c.autoLevelCapping = -1; }
    else if (liveNow && lq === 'sd') {
      c.startLevel = 0; c.autoLevelCapping = 0;
      c.abrBandWidthFactor = 0.7; c.abrBandWidthUpFactor = 0.5;
    }
  }catch(e){}
  /* 1.7.185：无论内存档位/远端下发怎么覆盖，超时下限必须晚于代理（11s/12s）先返回明确错误；
     同时禁止低延迟模式与失控的大缓冲（曾实测落回 hls.js 默认 600 秒）。 */
  if(!(Number(c.fragLoadingTimeOut) >= 14000)) c.fragLoadingTimeOut = 14000;
  if(!(Number(c.manifestLoadingTimeOut) >= 12000)) c.manifestLoadingTimeOut = 12000;
  if(!(Number(c.levelLoadingTimeOut) >= 12000)) c.levelLoadingTimeOut = 12000;
  c.lowLatencyMode = false;
  if(!(Number(c.maxMaxBufferLength) > 0) || Number(c.maxMaxBufferLength) > 180) c.maxMaxBufferLength = Math.max(Number(c.maxBufferLength) || 12, 12) * 2;
  return c;
}
window.KHPlayer = {
  profile: khPlayerProfile,
  config: function(){ return khHlsConfig(khPlayerProfile()); },
  current: function(){ return state.hls || null; },
  override: function(o){ KH_PLAYER_OVERRIDE = o || null; return khHlsConfig(khPlayerProfile()); }
};
/* 1.7.185：记录自动降档前的原档位，内存/网络恢复后逐步升回，避免一次抖动永久锁最低清晰度 */
function khRememberAutoCap(hls){
  if(!hls) return;
  if(typeof hls.__khAutoCap !== 'number'){
    hls.__khAutoCap = (typeof hls.autoLevelCapping === 'number' && hls.autoLevelCapping >= 0) ? hls.autoLevelCapping : -1;
  }
}
function khAutoDownStep(hls){
  try{
    var lv = (hls && hls.levels) || [];
    if(lv.length <= 1) return false;
    khRememberAutoCap(hls);
    var cap = (typeof hls.autoLevelCapping === 'number' && hls.autoLevelCapping >= 0) ? hls.autoLevelCapping : lv.length - 1;
    if(cap <= 0) return false;
    hls.autoLevelCapping = Math.max(0, cap - 1);
    hls.__khAutoDown = true;
    return true;
  }catch(e){ return false; }
}
function khMaybeRestoreAutoCap(hls){
  try{
    if(!hls || !hls.__khAutoDown || hls.__khMemCapped) return;
    var vv = els.video;
    if(!vv || vv.paused || vv.readyState < 3) return;
    var now = Date.now();
    if(now - (state.autoDownAt || 0) < 30000) return;
    var ahead = 0;
    try{ if(vv.buffered && vv.buffered.length) ahead = vv.buffered.end(vv.buffered.length - 1) - vv.currentTime; }catch(e){}
    if(ahead < 6) return;
    var lv = hls.levels || [];
    var orig = (typeof hls.__khAutoCap === 'number') ? hls.__khAutoCap : -1;
    var cur = (typeof hls.autoLevelCapping === 'number' && hls.autoLevelCapping >= 0) ? hls.autoLevelCapping : (lv.length - 1);
    if(orig < 0){
      if(cur < lv.length - 1) hls.autoLevelCapping = cur + 1;
      else { hls.autoLevelCapping = -1; hls.__khAutoDown = false; }
    }else if(cur < orig){
      hls.autoLevelCapping = cur + 1;
    }else{
      hls.__khAutoDown = false;
    }
    state.autoDownAt = now;
  }catch(e){}
}
/* 内存看门狗：堆吃紧或页面进后台时立刻降到最低码率、收紧缓冲上限，必要时暂停分片加载。
   小内存设备因此不会因无限缓冲而卡死；恢复后自动重新加载。 */
function khMemoryGuard(hls, p){
  var cfg = khHlsConfig(p);
  var t = KH_MEM_TIERS[(p && p.memTier) || 'medium'] || KH_MEM_TIERS.medium;
  if(window.__khGuardTimer){ try{ clearInterval(window.__khGuardTimer); }catch(e){} }
  window.__khGuardTimer = setInterval(function(){
    if(state.hls !== hls){ try{ clearInterval(window.__khGuardTimer); }catch(e){} window.__khGuardTimer = 0; return; }
    var press = 0, hidden = false;
    try{ var pm = performance.memory; if(pm && pm.jsHeapSizeLimit) press = pm.usedJSHeapSize / pm.jsHeapSizeLimit; }catch(e){}
    try{ hidden = document.hidden; }catch(e){}
    window.KH_MEM_PRESSURE = press;
    /* 1.7.160：桌面版切后台不停加载——否则切走再回来要先重新缓冲，画面卡一下。
       移动端/设备端维持原样（省电、省内存是硬需求）。 */
    var _desk = !!window.KH_DESKTOP;
    if(press > 0.78 || (hidden && !_desk)){
      try{
        if(hls.levels && hls.levels.length){
          khRememberAutoCap(hls);
          if(hls.autoLevelCapping !== 0){ hls.autoLevelCapping = 0; hls.__khMemCapped = true; }
        }
        if(hls.config) hls.config.maxBufferSize = Math.min(hls.config.maxBufferSize || Infinity, cfg.maxBufferSize);
        if(press > 0.9) hls.stopLoad();
      }catch(e){}
    }else if(press < 0.62){
      try{
        if(hls.__khMemCapped){
          hls.__khMemCapped = false;
          hls.autoLevelCapping = (typeof hls.__khAutoCap === 'number') ? hls.__khAutoCap : -1;
          hls.__khAutoDown = false;
        }
        khMaybeRestoreAutoCap(hls);
        hls.startLoad();
      }catch(e){}
    }
  }, t.guardMs);
  window.KH_MEMORY_GUARD = { running:true, tier:(p && p.memTier) || 'medium', intervalMs:t.guardMs, maxBufferSize:cfg.maxBufferSize };
}
/* 1.7.160 慢源加速：把 m3u8 交给中枢并发预取，播放器只请求本机 127.0.0.1。
   实测同一源直连 3.3~5.5 秒/片，经中枢代理 0.49 秒/片 —— 2 秒片长的源从「必然卡在 1~2 秒」
   变成「4 倍余量跟得上」。片库 97.4% 的点播只有一条源，换源救不了，只能靠这个。
   拿不到中枢（纯网页 / 设备端）或用户关掉设置时原样返回，行为与旧版完全一致。 */
/* 1.7.171（#66b）：中枢可达性短缓存。开发机/中枢关机后，旧逻辑仍把清单拼成
   http://中枢/api/hlsp?... 去请求 → 三路源全部停在「正在加载」（客户现场实测）。
   这里 60 秒缓存一次 /health 结论：不可达就不再拼代理地址，直接走端内原生转发。 */
var _khHubReach = { ok: null, at: 0, busy: false };
function khHubReachCached(maxAgeMs){
  try{
    var age = Date.now() - (_khHubReach.at || 0);
    if(_khHubReach.at && age < (maxAgeMs || 60000)) return _khHubReach.ok;
  }catch(e){}
  return null;
}
function khHubMarkDown(reason){
  _khHubReach = { ok: false, at: Date.now(), busy: false };
  try{ if(typeof khLog === 'function') khLog('INFO','hub','中枢判不可达 · ' + String(reason || '')); }catch(e){}
}
function khHubProbeReach(){
  try{
    if(_khHubReach.busy) return;
    var b = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
    if(!b){ khHubMarkDown('无中枢基址'); return; }
    _khHubReach.busy = true;
    var ctl = null;
    try{ if(window.AbortController) ctl = new AbortController(); }catch(eC){}
    var to = setTimeout(function(){ try{ if(ctl) ctl.abort(); }catch(eA){} }, 2500);
    fetch(b + '/health', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function(r){ return r.ok ? r.text() : ''; })
      .then(function(t){
        clearTimeout(to);
        var ok = !!t && /ok|version/i.test(t);
        _khHubReach = { ok: ok, at: Date.now(), busy: false };
        try{ if(typeof khLog === 'function') khLog('INFO','hub','可达性探测 · ' + (ok ? '在线' : '不可达')); }catch(e){}
      })
      .catch(function(eX){
        clearTimeout(to);
        khHubMarkDown('探测失败');
      });
  }catch(e){ _khHubReach.busy = false; }
}
function khHlsProxyUrl(url){
  try{
    if(typeof url !== 'string' || !/^https?:\/\//i.test(url)) return '';
    if(!/\.m3u8(\?|#|$)/i.test(url)) return '';
    if(url.indexOf('/api/hlsp?') >= 0) return '';
    if(state.proxyOff) return '';
    /* 中枢已判定不可达（关机/换 IP）就直接给空串，交给原生转发或直连，不再原地等死 */
    if(khHubReachCached(60000) === false) return '';
    try{ if(Number(getStore('kh_hls_proxy', 1)) === 0) return ''; }catch(e){}
    if(typeof khDlHubBase !== 'function') return '';
    var b = khDlHubBase();
    if(!b) return '';
    var hdr = {};
    try{ if(typeof khCurrentPlayHeaders === 'function') hdr = khCurrentPlayHeaders() || {}; }catch(e){}
    var enc = function(s){
      return btoa(unescape(encodeURIComponent(s))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    };
    /* 1.7.185：口令不再拼进 URL（会进日志/历史/Referer），改由 hls.js 的 xhrSetup 统一带
       X-KH-Access-Token 请求头；见 startHls() 里对 cfg.xhrSetup 的注入。 */
    return b + '/api/hlsp?u=' + enc(url) + '&h=' + enc(JSON.stringify(hdr));
  }catch(e){ return ''; }
}
/* 1.7.185：HLS 代理请求口令（请求头方式）。桌面 localStorage 用 khAccessToken/kh_access_token。 */
function khHlsAuthToken(){
  try{ if(typeof khAccessToken === 'function'){ var t = khAccessToken(); if(t) return String(t); } }catch(e){}
  try{ return String(localStorage.getItem('khAccessToken') || localStorage.getItem('kh_access_token') || localStorage.getItem('khHubToken') || ''); }catch(e){}
  return '';
}
/* 区分「代理通道本身不可达」和「源站分片失败」：旧版任何 NETWORK_ERROR 都把代理判死，
   一个慢源超时就让整场会话退回直连。这里只认 status=0 / 无法连接为通道故障。 */
function khProxyErrKind(data){
  try{
    if(!data) return '';
    var nd = data.networkDetails;
    if(!nd) return '';
    var txt = '';
    try{ txt = String(nd.responseText || ''); }catch(e){}
    if(!txt){ try{ if(nd.response && typeof nd.response === 'string') txt = nd.response; }catch(e){} }
    if(txt.indexOf('清单上下文已失效') >= 0) return 'ctx';
    var st = Number(nd.status || 0);
    if(st === 0) return 'transport';
    if(st === 502 || /"ok"\s*:\s*false/.test(txt)){
      if(/分片 HTTP|分片为空|分片字节范围|源返回 HTTP|不是 m3u8|超时|单文件过大|地址不合法|只支持 http|域名解析失败|禁止访问本机/.test(txt)) return 'source';
      if(/清单上下文已失效/.test(txt)) return 'ctx';
    }
    return '';
  }catch(e){ return ''; }
}
/* 1.7.171（维护项 #66）：开鸿端「自定义 loader」——清单与分片都走原生 http 桥（KHHap.netGet / netGetB64），
   彻底绕开 ArkWeb 的 CORS。只在"没有中枢可代理 + 设备端具备二进制取网桥"时启用，
   桌面端与网页没有任何变化。 */
function khHapLoaderUsable(){
  try{
    return !!(window.KHHap && typeof window.KHHap.netGetB64 === 'function'
      && typeof window.khNetGetBin === 'function' && typeof window.khNetGet === 'function');
  }catch(e){ return false; }
}
var _khHapLoaderCls = null;
function khHapLoader(){
  if(_khHapLoaderCls) return _khHapLoaderCls;
  var Hls = window.Hls || {};
  var Base = (Hls.DefaultConfig && Hls.DefaultConfig.loader) || null;
  function khLoader(cfg){
    if(Base && typeof Base === 'function'){ try{ Base.call(this, cfg); }catch(e){} }
    this.context = null;
    this.aborted = false;
    this.stats = {
      aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
      loading: { start: 0, first: 0, end: 0 },
      parsing: { start: 0, end: 0 },
      buffering: { start: 0, first: 0, end: 0 }
    };
  }
  if(Base && Base.prototype) khLoader.prototype = Object.create(Base.prototype);
  khLoader.prototype.load = function(context, config, callbacks){
    var self = this;
    this.context = context;
    var url = String((context && context.url) || '');
    /* 清单是文本，分片是二进制；有的源不给 Content-Type，只能按后缀判 */
    var isText = (context && context.responseType === 'text') || (context && context.type === 'manifest')
      || /\.m3u8(\?|#|$)/i.test(url);
    var st = this.stats;
    st.loading.start = (window.performance && performance.now) ? performance.now() : Date.now();
    var done = function(ok, data, err){
      st.loading.end = (window.performance && performance.now) ? performance.now() : Date.now();
      if(self.aborted){ if(callbacks.onAbort) callbacks.onAbort(st, context, ''); return; }
      if(ok){ callbacks.onSuccess({ url: url, data: data }, st, context, null); }
      else if(callbacks.onError){ callbacks.onError({ code: 0, text: String(err || '原生转发失败') }, context, null); }
    };
    if(isText){
      /* 清单体积小，20 秒足够慢源出结果；分片走下面二进制通道，给 30 秒。
         （1.7.210 更正：这里原来注释写「给到 30 秒」但实参是 12 秒，注释与代码对不上。） */
      window.khNetGet(url, { headers: (context && context.headers) || {}, timeout: 20000 })
        .then(function(txt){ st.loaded = String(txt).length; st.total = st.loaded; done(true, String(txt)); })
        .catch(function(e){
          try{ if(typeof khLog === 'function') khLog('WARN', 'player', '原生转发·清单失败 ' + String(e && e.message) + ' · ' + url.slice(0, 80)); }catch(x){}
          done(false, null, e && e.message);
        });
    }else{
      window.khNetGetBin(url, { headers: (context && context.headers) || {}, timeout: 30000 })
        .then(function(buf){ st.loaded = buf.byteLength; st.total = buf.byteLength; done(true, buf); })
        .catch(function(e){
          try{ if(typeof khLog === 'function') khLog('WARN', 'player', '原生转发·分片失败 ' + String(e && e.message) + ' · ' + url.slice(0, 80)); }catch(x){}
          done(false, null, e && e.message);
        });
    }
  };
  khLoader.prototype.abort = function(){ this.aborted = true; this.stats.aborted = true; };
  khLoader.prototype.destroy = function(){ this.abort(); this.context = null; };
  _khHapLoaderCls = khLoader;
  return khLoader;
}

function startHls(url, startPos){
  var p = khPlayerProfile();
  var cfg = khHlsConfig(p);
  /* 1.7.171（#66）：开鸿端没中枢可代理时，改走原生转发 loader（端内拉流，不再吃 CORS） */
  var _bridgeOn = false;
  try{
    if(khHapLoaderUsable()){
      var _reach = khHubReachCached(60000);
      if(_reach === null) khHubProbeReach();
      if(_reach !== true){
        cfg.loader = khHapLoader();
        _bridgeOn = true;
        setDiag('hls', 'hap-bridge-loader');
        try{ if(typeof khLog === 'function') khLog('INFO', 'player', 'HLS 走原生转发（中枢未确认在线）· ' + String(url).slice(0, 90)); }catch(e){}
      }
    }
  }catch(e){}
  if(startPos > 0) cfg.startPosition = startPos;
  /* 1.7.185：代理请求头带口令（不再把 token 拼在 URL）；只给本站代理接口加，不发给源站 */
  try{
    var _hlsTok = khHlsAuthToken();
    if(_hlsTok){
      cfg.xhrSetup = function(xhr, reqUrl){
        try{
          var s = String(reqUrl || '');
          if(s.indexOf('/api/hlsp') >= 0 || s.indexOf('/api/hseg') >= 0) xhr.setRequestHeader('X-KH-Access-Token', _hlsTok);
        }catch(eX){}
      };
    }
  }catch(eTok){}
  /* 1.7.130：采集站的 m3u8 多数是缺 ENDLIST 的「伪直播」清单，hls.js 按直播处理，
     延迟超限就周期性把播放位置拉回 live edge —— E1 实测「画面反复回到同一段、
     计时来回跳」（00:13 → 00:07、00:01 卡死）。点播片一律禁止回拉，让 position 单调推进。 */
  if(!(state.movie && state.movie.live)){
    cfg.liveMaxLatencyDuration = 1e9;
    cfg.liveMaxLatencyDurationCount = 1000;
  }
  var hls;
  try { hls = new window.Hls(cfg); } catch(e){ try{ console.warn('[KH] Hls(cfg) 初始化失败，改走安全配置: ' + (e && e.message)); }catch(x){}; try{ hls = new window.Hls({ lowLatencyMode: false, enableWorker: !!cfg.enableWorker, xhrSetup: cfg.xhrSetup }); }catch(e2){ hls = new window.Hls(); } }
  /* 1.7.185：兜底校正运行时配置。此前实测出现过 state.hls.config 落回 hls.js 默认值
     （lowLatencyMode=true、maxMaxBufferLength=600）的情况，这里强制回到档位上限。 */
  try{
    if(hls && hls.config){
      hls.config.lowLatencyMode = false;
      var _mm = Math.max(Number(cfg.maxMaxBufferLength) || 0, (Number(cfg.maxBufferLength) || 12) * 2, 8);
      if(!(hls.config.maxMaxBufferLength > 0) || hls.config.maxMaxBufferLength > 180) hls.config.maxMaxBufferLength = _mm;
      if(!(hls.config.maxBufferSize > 0) || hls.config.maxBufferSize > 120 * 1000 * 1000) hls.config.maxBufferSize = Number(cfg.maxBufferSize) || (24 * 1000 * 1000);
      if(hls.config.enableWorker === undefined) hls.config.enableWorker = !!cfg.enableWorker;
    }
  }catch(eCfgN){}
  state.hls = hls;
  state.proxyCtxReloads = 0;
  state.stalls = 0;
  state.qIdx = -1;
  setDiag('hls', 'hlsjs-active');
  var _px = _bridgeOn ? '' : khHlsProxyUrl(url);
  state.hlsOrigUrl = url;
  state.hlsProxy = _px ? 1 : 0;
  if(_px) url = _px;
  hls.loadSource(url);
  hls.attachMedia(els.video);
  hls.on(window.Hls.Events.MANIFEST_PARSED, function(){
    /* 喂给看门狗状态机：清单解析成功 = 网络层活着，接下来该等分片 */
    try{ if(state.wd){ state.wd.phase = 'manifest'; state.wd.manifestAt = Date.now(); state.wd.lastProgressAt = Date.now(); } }catch(e){}
    /* 1.7.126 编码前置判定：清单里就写着 H.265 的话，不用等它卡到报错——
       开鸿 ArkWeb 软解不支持 HEVC、硬解看厂商，真机表现就是「起播 2 秒停 / 有声无画」。 */
    try{
      var lv0 = (hls.levels && hls.levels[0]) || {};
      var vc = String(lv0.videoCodec || (lv0.attrs && lv0.attrs.CODECS) || '');
      state.vcodec = vc;
      if(vc && /hvc1|hev1|hvc/i.test(vc)){
        try{
          if(window.__khIssue) window.__khIssue('播放', 'H.265 编码，本机解码不支持 · ' + vc,
            {code: 'HEVC', url: (typeof url === 'string' ? url : '')});
        }catch(e0){}
        toast('该片是 H.265 编码，本机解码不支持，已自动换下一路');
        khMarkFail('hevc', vc);
        destroyHls(); nextSource(); return;
      }
    }catch(e1){}
    /* 1.7.176e：清单里若显式写了 MSE 不支持的视频编码（如 4:2:2 的 avc1.640228），直接在播前判失败换源，省掉十几秒等待 */
    try{
      var _vc2 = String(state.vcodec || '');
      if(_vc2 && window.MediaSource && typeof window.MediaSource.isTypeSupported === 'function'){
        var _bad = _vc2.split(',').map(function(x){return x.trim();}).filter(function(x){ return /^(avc1|hvc1|hev1|av01|vp0?9)/i.test(x); }).filter(function(x){ return !window.MediaSource.isTypeSupported('video/mp4;codecs="' + x + '"'); })[0];
        if(_bad){
          toast('该线路编码本机不支持（' + _bad + '），已自动换下一路');
          khMarkFail('codec-unsupported', _bad);
          destroyHls(); nextSource(); return;
        }
      }
    }catch(e2){}
    try { if(isFinite(cfg.autoLevelCapping) && cfg.autoLevelCapping >= 0) hls.autoLevelCapping = cfg.autoLevelCapping; } catch(e){}
    try { khRestoreQuality(hls); } catch(e){}
    try { khPickAudio(hls); } catch(e){}          /* 1.7.91 #30：多音轨按首选语言挑一条 */
    playVideo();
    /* 兜底：个别 ArkWeb 版本不吃 cfg.startPosition，起播后再校正一次 */
    if(startPos > 0){
      var _sp = startPos;
      try{ setTimeout(function(){ try{ if(Math.abs((els.video.currentTime || 0) - _sp) > 1) els.video.currentTime = _sp; }catch(e){} }, 600); }catch(e){}
    }
  });
  hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, function(){
    if(state.hls !== hls) return;
    try { khPickAudio(hls); } catch(e){}
  });
  /* 有分片真正下到手，就等于"网是通的"，给离线判定留个反证；
     同时喂给看门狗状态机：能拉到分片说明网络层是活的（不再按时间瞎判死）。 */
  hls.on(window.Hls.Events.FRAG_LOADED, function(){
    state.lastNetOkAt = Date.now();
    state.proxyCtxReloads = 0;
    try{ if(state.wd){ state.wd.phase = 'frag'; state.wd.fragAt = Date.now(); state.wd.lastProgressAt = Date.now(); } }catch(e){}
  });
  hls.on(window.Hls.Events.ERROR, function(_, data){
    if(state.hls !== hls) return;
    if(!data || !data.fatal) return;
    try{ console.log('[KH] hlsFatal type=' + data.type + ' details=' + data.details + ' srcIdx=' + state.srcIndex); }catch(e){}
    /* 加密片源（AES-128 / DRM）在本机一律播不出来：hls.js 报 keyLoadError / fragmentParsingError。
       旧逻辑把它当"卡顿"降档重试，最后甩一句「解码吃力」，把人误判成设备性能不足。
       这里直接按加密处理并换下一路，措辞也不再提"本机解码"。 */
    var _detStr = String(data.details || '');
    var _errMsg = String((data.error && data.error.message) || data.reason || '');
    /* 1.7.176e：4:2:2 等 MSE 不支持的编码，hls.js 建 SourceBuffer 就会报 bufferAddCodecError；不要降档重试，直接换下一路 */
    if(/bufferAddCodecError|bufferIncompatibleCodecsError/i.test(_detStr) || (/unsupported|not supported/i.test(_errMsg) && /codec|sourcebuffer|addSourceBuffer/i.test(_errMsg))){
      try{ if(window.__khIssue) window.__khIssue('播放', '编码格式本机不支持 · ' + _detStr, {code:_detStr, url:(typeof url === 'string' ? url : '')}); }catch(eC){}
      toast('该线路是 4:2:2/不兼容编码，本机无法解码，已自动换下一路');
      khMarkFail('codec-unsupported', _detStr);
      destroyHls(); nextSource(); return;
    }
    /* 真正不支持的是 DRM（keySystem）和密钥解不开（decrypt）；普通 HLS AES-128 的 keyLoadError
       多半是 key 地址瞬时超时/403，属于网络问题，旧版把它一刀切当「加密不支持」直接换路，
       单源片源就会秒失败（2026-12-16 开发端 res_fei0na 的 E-UNKNOWN 现场）。 */
    if(/keySystem|decrypt/i.test(_detStr)){
      try{
        if(window.__khIssue) window.__khIssue('播放', '加密片源不可播 · ' + _detStr,
          {code: _detStr, url: (typeof url === 'string' ? url : '')});
      }catch(e){}
      toast('该片源是加密视频（DRM / 密钥不兼容），本机不支持解密，已自动换下一路');
      khMarkFail('encrypted', _detStr);
      destroyHls(); nextSource(); return;
    }
    var _isKeyLoad = /keyLoad/i.test(_detStr);
    if(/fragmentParsing/i.test(_detStr) && !_isKeyLoad){
      khMarkFail('hls-parse', _detStr);
      toast('片源分片解析失败，已自动换下一路');
      destroyHls(); nextSource(); return;
    }
    try{ state.lastHlsErr = String(data.type || ''); }catch(e){}
    khMarkFail(_isKeyLoad ? 'keyLoad' : String(data.type || 'otherError'), String(data.details || data.type || ''));
    /* 上报告警上下文：错误类型 / 详情 / 码率档位 / 缓冲余量，排障比单条文案有用得多 */
    try{
      if(window.__khIssue){
        var _lv = 0; try{ _lv = (hls.levels || []).length; }catch(e){}
        var _buf = 0; try{ var _b = els.video.buffered; if(_b && _b.length) _buf = Math.max(0, _b.end(_b.length - 1) - els.video.currentTime); }catch(e){}
        window.__khIssue('播放', 'HLS ' + String(data.type || '') + ' · ' + String(data.details || ''),
          {code: String(data.details || data.type || ''), url: (typeof url === 'string' ? url : ''), lv: _lv, buf: _buf});
      }
    }catch(e){}
    /* 1.7.185：加速通道只有在「代理本身连不上」时才回退直连；源站 404/超时/缓存上下文失效
       不再把代理整场会话判死。缓存上下文失效时原地重载同一路（最多 2 次，分片成功即清零）。 */
    var _pkind = state.hlsProxy ? khProxyErrKind(data) : '';
    if(state.hlsProxy && data.type === window.Hls.ErrorTypes.NETWORK_ERROR && _pkind === 'ctx'){
      if((state.proxyCtxReloads || 0) < 2){
        state.proxyCtxReloads = (state.proxyCtxReloads || 0) + 1;
        try{ toast('加速缓存已刷新，正在续播…'); }catch(eToast){}
        destroyHls();
        loadSource(state.srcIndex, true);
        return;
      }
    }
    if(state.hlsProxy && data.type === window.Hls.ErrorTypes.NETWORK_ERROR && (_pkind === 'transport' || _pkind === '')){
      /* 有明确 502/source 证据时 _pkind==='source'，不会走到这里；空值只给旧 loader/无法读取响应的情况做保守回退 */
      var _nd = data && data.networkDetails;
      if(_pkind === 'transport' || !_nd || Number(_nd.status || 0) === 0){
        try{
          state.hlsProxy = 0;
          state.proxyOff = 1;
          khHubMarkDown('代理通道不可达');
          toast('本机加速通道不可用，已切回直连');
          destroyHls();
          loadSource(state.srcIndex, true);
          return;
        }catch(e0){}
      }
    }
    // 网络 / 解码错误先自动降档恢复，不立刻换台；连续失败才切备用源
    if(state.stalls < 2 && (_isKeyLoad || data.type === window.Hls.ErrorTypes.NETWORK_ERROR || data.type === window.Hls.ErrorTypes.MEDIA_ERROR)){
      state.stalls++;
      try {
        if(data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError(); else hls.startLoad();
        if(khAutoDownStep(hls)){
          if(state.playStats) state.playStats.downgrades++;
          khNotifyAutoDown();
        }
        return;
      }catch(e){}
    }
    destroyHls(); nextSource();
  });
  /* 卡顿自适应：降一级码率；累计 N 次「真卡」才切下一路片源。
     2026-12-16 修复（双端「缓存播放失败」根因）：旧版每收到一次 waiting/stalled 就
     算一次卡顿，起播阶段源站首个分片常要 6–10s、缓冲一段一段地长，短时间内凑满 3 次
     就把唯一一路片源判死 → 直接跳「全部线路失败 E-UNKNOWN」，而此时画面其实正在播。
     新版只在「缓冲末尾与 currentTime 连续 4 秒都不前进」时记一次卡顿，
     起播阶段（尚未出第一帧）一律不计。 */
  var _stBuf = -1, _stCt = 0, _stProgAt = Date.now();
  var onStall = function(){
    if(state.hls !== hls) return;
    var vv = els.video;
    khShowBuffering('缓冲中…');
    if(!vv) return;
    var bufEnd = 0;
    try{ if(vv.buffered && vv.buffered.length) bufEnd = vv.buffered.end(vv.buffered.length - 1); }catch(e){}
    var ct = vv.currentTime || 0;
    /* 缓冲或进度还在动 = 没卡死，只是慢，重置计时 */
    if(bufEnd > _stBuf + 0.05 || ct > _stCt + 0.2){ _stBuf = bufEnd; _stCt = ct; _stProgAt = Date.now(); return; }
    var started = (vv.readyState >= 3) || ct > 0.5 || vv.videoWidth > 0;
    if(!started) return;
    if(Date.now() - _stProgAt < 4000) return;
    _stProgAt = Date.now();
    state.stalls++;
    try {
      if(lv.length > 1 && khAutoDownStep(hls)){
        if(state.playStats) state.playStats.downgrades++;
        khNotifyAutoDown();
      }
    }catch(e){}
    if(state.stalls >= khLiveStallLimit()){ khMarkFail('slow', 'stall'); destroyHls(); nextSource(true); }
  };
  state.hlsStallHandler = onStall;
  try {
    els.video.addEventListener('waiting', onStall);
    els.video.addEventListener('stalled', onStall);
    /* 1.7.129：进度条与时间以前只在拖动时刷（syncSeek 只被 seekBy 调用），正常播放时永远停在 00:00——
       设备端实测「画面一直在动、时间卡住不走」就是这个。补 timeupdate / durationchange，
       再加 1s 兜底定时器（部分 ArkWeb 场景不抛 timeupdate）。 */
    els.video.addEventListener('timeupdate', syncSeek);
    els.video.addEventListener('durationchange', syncSeek);
    els.video.addEventListener('loadedmetadata', syncSeek);
    els.video.addEventListener('seeked', syncSeek);
    /* 1.7.165：片头自动跳过。用户右键「把当前位置设为片头」后，同一条片每次起播
       只要还停在片头区间内就自动跳到标记位置；每路片源只跳一次，避免和拖动打架。 */
    els.video.addEventListener('timeupdate', function(){
      try{
        if(!state.movie || state.movie.live) return;
        var intro = khIntroGet(state.movie.id);
        if(!(intro > 3)) return;
        var ct = els.video.currentTime || 0;
        var key = String(state.srcIndex) + '@' + String(state.movie.id);
        if(ct > 0.2 && ct < intro - 1.5 && state._introApplied !== key){
          state._introApplied = key;
          els.video.currentTime = intro;
          try{ toast('已跳过片头 ' + Math.round(intro) + ' 秒'); }catch(e){}
        }
      }catch(e){}
    });
    els.video.addEventListener('contextmenu', function(e){
      try{
        if(!state.movie) return;
        e.preventDefault();
        var cur = Math.round((els.video && els.video.currentTime) || 0);
        var has = khIntroGet(state.movie.id) > 0;
        khCtxData = [
          { icon:'⏱', label:'把当前位置设为片头（' + cur + ' 秒）', act:'intro-set', __sec:cur },
          { icon:'↺', label: has ? ('清除片头标记（现 ' + Math.round(khIntroGet(state.movie.id)) + ' 秒）') : '清除片头标记', act:'intro-clear', disabled: !has },
          { sep:true },
          { icon:'⧉', label:'复制本片链接', act:'copy', __m: state.movie }
        ];
        khOpenCtxMenu(e.clientX, e.clientY, khCtxData);
      }catch(err){}
    });
    if (!window.__khTimeTick) {
      window.__khTimeTick = setInterval(function () { try { syncSeek(); } catch (e) {} }, 1000);
    }
  } catch (e) {}
  khMemoryGuard(hls, p);
}
/* ---- 片源卡住看门狗 ----
   在线源「连得上但既不报错也不出画面」时，原生 HLS 超时分支与 hls.js 的 fatal ERROR
   都可能不触发，播放器会永久转圈（这正是「点开看不了」的根因）。
   给每次 loadSource 挂一个带 token 的超时器：在线源 6.5s / 本地备用源 4s 内
   若 readyState<2 或 videoWidth=0，就强制 nextSource 切下一路直播源。
   起播(playing)、切台(openPlayer)、关播放器(closePlayer)都会作废计时器，避免误切。 */
function clearWatchdog(){
  if(state.watchdogTimer){
    try{ clearTimeout(state.watchdogTimer); }catch(e){}
    try{ clearInterval(state.watchdogTimer); }catch(e){}
    state.watchdogTimer = 0;
  }
  state.wd = null;
  state.watchdogToken++;
}
function khClearAudioProbe(){
  if(state.audioProbeTimer){ try{ clearInterval(state.audioProbeTimer); }catch(e){} state.audioProbeTimer = 0; }
  state.audioProbe = null;
}
/* 1.7.185：从「只看一次 20 秒」改为持续监测。判据是解码字节（不是内容电平），
   画面在走、缓冲领先 ≥3s 时音频解码字节 8 秒不增长 = 音频链路中断，先报诊断，
   有音频轨的片源自动原地续播一次（最多 2 次），不再干等用户发现「中间没声」。 */
function khArmAudioProbe(){
  khClearAudioProbe();
  var v = els.video;
  if(!v || !('webkitAudioDecodedByteCount' in v)) return;
  var st = { last: -1, lastAt: Date.now(), ever: 0, heals: 0, reportAt: 0 };
  state.audioProbe = st;
  state.audioProbeTimer = setInterval(function(){
    var vv = els.video;
    if(!state.movie || state.audioProbe !== st){ khClearAudioProbe(); return; }
    if(!vv || vv.paused || vv.seeking || vv.ended){ st.last = -1; st.lastAt = Date.now(); return; }
    var ct = vv.currentTime || 0;
    if((vv.readyState || 0) < 2 || ct < 1){ st.last = -1; st.lastAt = Date.now(); return; }
    var bytes = Number(vv.webkitAudioDecodedByteCount) || 0;
    if(bytes > 0) st.ever = 1;
    if(st.last < 0 || bytes > st.last + 64){
      st.last = bytes; st.lastAt = Date.now(); return;
    }
    var ahead = 0;
    try{ if(vv.buffered && vv.buffered.length) ahead = vv.buffered.end(vv.buffered.length - 1) - ct; }catch(e){}
    if(ahead < 3){ st.lastAt = Date.now(); return; }
    if(Date.now() - st.lastAt < 8000) return;
    st.lastAt = Date.now();
    var now = Date.now();
    try{
      if(window.__khIssue && now - st.reportAt > 60000){
        st.reportAt = now;
        window.__khIssue('播放', '音频解码停滞 · ' + (st.ever ? '画面在走但 8 秒无新音频帧' : '8 秒无音频帧（可能无音轨）'),
          { code: st.ever ? 'AUDIO-STALL' : 'NO-AUDIO', url: String(state.curUrl || '') });
      }
    }catch(eI){}
    if(!st.ever || st.heals >= 2 || (state.movie && state.movie.live)) return;
    st.heals++;
    state.audioHealCount = (state.audioHealCount || 0) + 1;
    try{ toast('检测到声音中断，正在自动重连恢复…'); }catch(eT){}
    try{
      var _ctKeep = vv.currentTime || 0;
      if(_ctKeep > 3){ state.retryPos = _ctKeep; state.retryPosId = state.movie && state.movie.id; }
      destroyHls();
      loadSource(state.srcIndex, true);
    }catch(eR){}
  }, 2000);
}
/* 直播切源阈值（1.7.90 / 清单 #33）：卡顿几次切下一路、起播多久算超时，都允许本机调；
   不填就走设备档位（khTune），保持旧行为 */
function khLiveStallLimit(){
  var v = Number(getStore('kh_stall_limit', 3));
  return (v >= 1 && v <= 10) ? Math.round(v) : 3;
}
function khLiveWatchMs(){
  var v = Number(getStore('kh_watchdog_ms', 0));
  if(v >= 3000 && v <= 30000) return Math.round(v);
  try{ if(typeof khTune === 'function') return khTune().watchdogMs; }catch(e){}
  /* 1.7.129：默认 6.5s 对高延迟源过紧。开鸿设备实测起播拉 sd8.taopianplay1.com:43333（RTT 245–350ms），
     首个 TS 分片 893KB 要下 4–8s，6.5s 没出画就被判冻结→自动重连→永远 00:00（「画面已冻结，自动重连」循环）。
     提不到 3s 阈值内就别再判死，给足 11s；本机仍可用 kh_watchdog_ms 覆盖（3–30s）。 */
  return 11000;
}
/* 1.7.122：长播冻结自检。
   E1 实测：CCTV-1 播约两分钟后画面冻结，<video> 仍处 playing、无缓冲提示、源站可达；
   原看门狗（armWatchdog）在第一帧出来后就 return，等于出过画面即永久失守，无法自愈。
   判据：解码帧回调（rVFC）或 currentTime 是否推进；连续 6 秒无进展即判冻结并换源重连。 */
/* 已解出的帧数：真冻结时它不再增长，而 currentTime 照样在走。
   E1 实测（12:12–12:16）：画面 12:13:5x 就定住，时钟一路走到 12:16:01，
   所以旧版拿 currentTime 判冻结永远判不出来，白白放过一次卡死。 */
function khFrameCount(v){
  try{
    if(v && v.getVideoPlaybackQuality){
      var q = v.getVideoPlaybackQuality();
      if(q && typeof q.totalVideoFrames === 'number') return q.totalVideoFrames;
    }
  }catch(e){}
  try{ if(v && typeof v.webkitDecodedFrameCount === 'number') return v.webkitDecodedFrameCount; }catch(e){}
  return -1;
}
function khArmFreezeWatch(){
  khClearFreezeWatch();
  if(!els || !els.video) return;
  var v = els.video;
  state.freezeLastAt = Date.now();
  state.freezeBaseCt = v.currentTime || 0;
  state.freezeFrames = khFrameCount(v);
  state.freezeUseRVFC = ('requestVideoFrameCallback' in HTMLVideoElement.prototype);
  if(state.freezeUseRVFC){
    var tick = function(){
      state.freezeLastAt = Date.now();
      try{ state.freezeRVFC = v.requestVideoFrameCallback(tick); }catch(e){ state.freezeUseRVFC = false; }
    };
    try{ state.freezeRVFC = v.requestVideoFrameCallback(tick); }
    catch(e){ state.freezeUseRVFC = false; }
  }
  state.freezeTimer = setInterval(function(){
    if(!state.movie){ khClearFreezeWatch(); return; }
    var vv = els.video;
    if(!vv || vv.seeking){ state.freezeLastAt = Date.now(); return; }
    /* 「暂停」也要算进卡死。播放器自己因为解码中断 / 拉不到分片而停下时，
       同样会走 pause 事件；旧版在这里把计时一路往后推，于是画面停十几分钟
       也不自愈，连声音也跟着停（E1 实测 pcm 从 RUNNING 变 SETUP）。 */
    if(vv.paused){
      /* 1.7.191：用户主动暂停不是停摆。旧版不看 userPaused，暂停满 2.5 秒就走「静音续播」，
         现场表现就是「按下暂停，停一下就又自己播起来」（开鸿真机 1.7.190 实测复现）。
         这里直接让路，连 pauseRevive 计数都不动。 */
      if(state.userPaused){ state.pausedAt = 0; state.freezeLastAt = Date.now(); state.lastFrameAt = state.freezeLastAt; return; }
      /* 1.7.130：播完（ended）不是卡死。旧版把「暂停」一律当停摆，短片播完停 10 秒
         就被判 stall 重开 → 从头再播一遍，表现为「时长短就从头反复」（E1 实测）。 */
      if(vv.ended){ state.pausedAt = 0; state.freezeLastAt = Date.now(); state.lastFrameAt = state.freezeLastAt; return; }
      if(!state.pausedAt) state.pausedAt = Date.now();
      var _pausedMs = Date.now() - state.pausedAt;
      /* 1.7.130：暂停先原地恢复（最多 2 次）再考虑换源。ArkWeb 会因自动播放策略把
         「有声无手势」的视频暂停，当停摆换源就成了「播十几秒→从头」的死循环（hilog 实证）。 */
      if(_pausedMs > 2500 && (state.pauseRevive || 0) < 2){
        state.pauseRevive = (state.pauseRevive || 0) + 1;
        state.pausedAt = Date.now();
        try{ vv.muted = true; var _pr = vv.play(); if(_pr && _pr.catch) _pr.catch(function(){}); }catch(e){}
        return;
      }
      if(_pausedMs > 6000){
        /* 1.7.130：系统把播放停住（自动播放策略 / 解码中断）时，只提示用户点一下继续，
           绝不自动换源 —— 换源一定从头播，这就是「老是同一个、几秒重复」的来源
           （hilog 实证：freezeFire stall → nextSource → loadSource，18 秒一轮）。 */
        try{
          if(els.tap) els.tap.classList.add('show');
          if(els.msg) els.msg.textContent = '播放已暂停，点一下画面继续';
        }catch(e){}
        state.pausedAt = Date.now();
      }
      return;
    }
    state.pauseRevive = 0;
    state.pausedAt = 0;
    state.pausedAt = 0;
    /* 1.7.158m：缓冲耗尽兜底。旧版 readyState<2 时直接把计时往后推，
       于是一旦卡在「无缓冲可拉」的状态（20 分钟长跑实测 t=100.9 冻住 90 秒不恢复、
       随后被别的重载带回 14 秒），冻结判据永远触发不了。这里单独计「缓冲耗尽」时长，
       超过 10 秒走一次 stall 自救（内部仍有 3 分钟最多 2 次的闸门，不会连环重开）。 */
    if(vv.readyState < 2){
      var _ahead0 = 0;
      try{ if(vv.buffered && vv.buffered.length) _ahead0 = vv.buffered.end(vv.buffered.length - 1) - vv.currentTime; }catch(e){}
      /* 只在「已经播起来过」之后才判（currentTime > 3）。起播阶段 readyState<2 是正常的，
         在这里判死会变成「边加载边重开」的死循环（实测 60 秒起不来）。 */
      if(vv.currentTime > 3 && _ahead0 < 0.6){
        if(!state.rsLowAt) state.rsLowAt = Date.now();
        else if(Date.now() - state.rsLowAt > 10000){ state.rsLowAt = 0; khFreezeFire('stall'); }
      } else { state.rsLowAt = 0; }
      state.freezeLastAt = Date.now();
      return;
    }
    state.rsLowAt = 0;
    state.freezeNoSignal = false;
    /* 1.7.130：既拿不到解码帧数、也没有 rVFC 时，这台机器的「进展信号」只剩 currentTime，
       而 ArkWeb 实测 currentTime 会失真（停摆 / 回退 00:13→00:07）。拿它判死就会出现
       「十几秒重开一次 → 从头播 → 几秒反复」的死循环（E1 实测）。这种机器一律不自动判死，
       只用缓冲增长兜底，真卡住由用户点「重试 / 换一路」。 */
    var fc = khFrameCount(vv);
    if(fc >= 0){
      if(state.freezeFrames < 0 || fc > state.freezeFrames){ state.freezeFrames = fc; state.freezeLastAt = Date.now(); state.lastFrameAt = state.freezeLastAt; }
    }else if(!state.freezeUseRVFC){
      state.freezeNoSignal = true;
    }
    /* 1.7.130：分片还在往下拉（buffered 尾巴在涨）也算活着，避免慢源被误杀 */
    try{
      if(vv.buffered && vv.buffered.length){
        var _be = vv.buffered.end(vv.buffered.length - 1);
        if(state.freezeBufEnd === undefined || _be > state.freezeBufEnd){ state.freezeBufEnd = _be; state.freezeLastAt = Date.now(); }
      }
    }catch(e){}
    if(!state.freezeNoSignal && Date.now() - state.freezeLastAt > 12000){ khFreezeFire('freeze'); }
  }, 2000);
}
/* 冻结/停摆后的自救：第一次先开兼容模式原地重播，第二次换源，第三次拉黑并停手。 */
function khFreezeFire(kind){
  if(!state.movie) return;
  try{ console.log('[KH] freezeFire kind=' + kind + ' ct=' + Math.round((els.video && els.video.currentTime) || 0) + ' ended=' + !!(els.video && els.video.ended) + ' paused=' + !!(els.video && els.video.paused) + ' rs=' + (els.video && els.video.readyState)); }catch(e){}
  /* 播完不是故障：宁可停在结束态/等下一集，也不能重开再播一遍 */
  try{ if(els && els.video && els.video.ended) return; }catch(e){}
  /* 暂停也不是故障：暂停态下换源自愈 = 从头播，直接制造「一直重复」 */
  try{ if(els && els.video && els.video.paused) return; }catch(e){}
  state.freezeFired = (state.freezeFired || 0) + 1;
  state.freezeTotal = (state.freezeTotal || 0) + 1;
  setDiag('freeze', state.freezeFired);
  /* 1.7.130：loadSource 每次重载都会把 freezeFired 清零，只靠计数会无限「重开→从头播」。
     这里再加一层墙钟闸：3 分钟内最多自动重开 2 次。
     1.7.158m：旧版闸门一到就 khClearFreezeWatch() 彻底停手，长跑实测画面就永久冻结在
     t=5.5s 再也没恢复（客户理解成「软件死了」）。改成退避而不是放弃：
     闸门满后 60 秒内静默等待，过了再给一次机会；总次数超过 6 次才真正停手。 */
  if(state.freezeTotal > 6){
    toast('这条线路多次卡死，已停止自动重连；请点「重试全部线路」或换一路');
    khClearFreezeWatch();
    return;
  }
  var _nowFire = Date.now();
  state.fireTimes = (state.fireTimes || []).filter(function(t){ return _nowFire - t < 180000; });
  if(state.fireTimes.length >= 2){
    var _lastFire = state.fireTimes[state.fireTimes.length - 1] || 0;
    if(_nowFire - _lastFire < 60000) return;   // 退避期：保持监视，不再打扰
    state.fireTimes = [_nowFire];
    toast('线路反复卡顿，再做一次重连；仍不行请点「重试全部线路」');
  }
  state.fireTimes.push(_nowFire);
  state.freezeLastAt = Date.now();
  /* 1.7.130：重连前先记下当前位置，交给 loadSource 续播；不带位置就会反复从头播，
     表现为「画面总回到同一段、计时永远 00:01」（E1 实测）。 */
  try{
    var _ct0 = (els.video && els.video.currentTime) || 0;
    var _dur0 = (els.video && isFinite(els.video.duration)) ? els.video.duration : 0;
    if(_ct0 > 3 && (!_dur0 || _ct0 < _dur0 - 3)){ state.retryPos = _ct0; state.retryPosId = state.movie && state.movie.id; }
  }catch(e){}
  /* 同一线路在本机冻结两次即拉黑：这台机器解不动的码率，换多少次源都没用，
     记下来让 khRankSources 以后不再首选它（E1 实测 8.88Mbps 高清源即属此类）。 */
  var _curSrc = null;
  try{ _curSrc = currentSources(state.movie)[state.srcIndex]; }catch(e){}
  var _curUrl = _curSrc && _curSrc.url;
  if(_curUrl){
    state.freezeByUrl = state.freezeByUrl || {};
    state.freezeByUrl[_curUrl] = (state.freezeByUrl[_curUrl] || 0) + 1;
    if(state.freezeByUrl[_curUrl] >= 2){ khMarkBadSrc(_curUrl); }
  }
  if(state.freezeFired >= 3){
    toast('该片源反复卡死，已标记为本机不适用；建议换台或降低清晰度');
    khClearFreezeWatch();
    return;
  }
  /* 第一次卡住且还没开兼容模式：先自动开兼容、用同一条线路重播一次再判。
     判据来自实测（卡住就是证据），比按核数猜配置靠谱。 */
  if(state.freezeFired === 1 && !khCompatMode()){
    try{ setStore('kh_compat_mode', 1); state.compatMode = true; }catch(e){}
    toast('画面卡住，已开启「兼容播放模式」重试（若仍黑屏，多为片源加密或线路失效）');
    loadSource(state.srcIndex, true);
    return;
  }
  toast((kind === 'stall' ? '播放意外中断' : '画面已冻结') + '，自动重连（第 ' + state.freezeFired + ' 次）');
  /* 单源频道（CCTV-1 只有一路）没有"下一路"可换：nextSource 会直接判全灭，
     画面就永远停在那儿。这里改成原地重开这一路，解码器重建后多数能接着播。 */
  var _srcs = [];
  try{ _srcs = currentSources(state.movie) || []; }catch(e){}
  if(state.srcIndex + 1 >= _srcs.length){ loadSource(state.srcIndex, true); return; }
  khMarkFail('freeze', kind);
  nextSource(true);
}
function khClearFreezeWatch(){
  if(state.freezeTimer){ clearInterval(state.freezeTimer); state.freezeTimer = null; }
  try{
    if(state.freezeRVFC != null && els && els.video && els.video.cancelVideoFrameCallback){
      els.video.cancelVideoFrameCallback(state.freezeRVFC);
    }
  }catch(e){}
  state.freezeRVFC = null;
}
function armWatchdog(s){
  clearWatchdog();
  var token = ++state.watchdogToken;
  var v0 = els.video;
  if(!v0) return;
  /* 1.7.129：看门狗判据从「定时」换成「事件状态机」。
     时间长短不可靠（设备实测 sd8.taopianplay1.com:43333 RTT 245–350ms、首片 893KB，6.5s 拉不完就误杀），
     改成看真实进展：清单解析(manifest) → 分片到手(frag) → readyState/缓冲/解码帧/currentTime 任一前进即算活。
     全部零进展才提示，而且只提示、不换源——换不换由用户点「重试 / 换一路」。 */
  var w = {
    phase: 'start',
    startedAt: Date.now(),
    lastProgressAt: Date.now(),
    slowSince: Date.now(),
    manifestAt: 0,
    fragAt: 0,
    baseReady: v0.readyState || 0,
    baseBuf: 0,
    baseFrames: khFrameCount(v0),
    baseCt: v0.currentTime || 0,
    fired: 0,
    cueAt: 0
  };
  try{ if(v0.buffered && v0.buffered.length) w.baseBuf = v0.buffered.end(v0.buffered.length - 1); }catch(e){}
  state.wd = w;

  var fire = function(why, silenceMs){
    w.fired++;
    if(typeof silenceMs !== 'number') silenceMs = Date.now() - w.lastProgressAt;
    state.watchdogFired++;
    setDiag('watchdog', state.watchdogFired);
    /* 1.7.158b：分片从来没到手过（lastNetOkAt 全程空 / 是 20 秒前的旧值），说明不是「慢」，
       是这条源根本给不出数据（典型：清单在 A 域正常、分片在 B 域 https 已废弃）。
       这种情况自动换下一路，别让用户对着「正在加载」干等。 */
    var noFrag = !state.lastNetOkAt || (Date.now() - state.lastNetOkAt > 20000);
    /* 1.7.158c：清单解析成功 = 源站活着，只是分片下得慢（实测国内市场源首片 3.5~28 秒）。
       这种「慢」不能按「死」处理：换下一路大概率还是慢，用户看到的就是一路一路跳、
       每路都提示「源站连不上」。清单在手就只提示、不自动切，把选择权留给用户。 */
    var manifestOk = !!(w.manifestAt && (Date.now() - w.manifestAt < 25000));
    if(noFrag && !manifestOk && state.autoQuickSwitch !== true){
      var _srcs = [];
      try{ _srcs = currentSources(state.movie) || []; }catch(e){ _srcs = []; }
      if(_srcs.length > 1){
        state.autoQuickSwitch = true;
        try{ khMarkFail('nostream', why); }catch(e){}
        try{
          if(window.__khIssue) window.__khIssue('播放', '源站无数据，自动换源 · ' + why,
            {code: 'NO-STREAM', url: String((state.movie && state.movie.sources && state.movie.sources[state.srcIndex] && state.movie.sources[state.srcIndex].url) || '')});
        }catch(e){}
        khShowBuffering('这个源站没有数据，正在自动换一路…');
        toast('这个源站连不上（' + why + '），已自动换下一路');
        destroyHls();
        nextSource();
        return;
      }
    }
    /* 1.7.158c：清单已通但分片慢，和「这条源没数据」是两回事，提示要给出不同动作 */
    if(manifestOk){
      /* 1.7.158o：清单通、分片慢，1.7.158c 的策略是只提示不自动切。但抽测 5 部里有 4 部
         在起播阶段撞上这条，客户看到的就是「一直转圈 + 一句小字」。这里放一次自动机会：
         慢过 30 秒且还有别的源，就自动试一路；再慢就停住并明确告知。 */
      var _slowSrcs = [];
      try{ _slowSrcs = currentSources(state.movie) || []; }catch(e){ _slowSrcs = []; }
      /* 1.7.167 修复：这里原来用 silenceMs 判 30 秒，但本段末尾会把 lastProgressAt
         重置成当前时间（为了控制每 8 秒提示一次），导致 silenceMs 永远到不了 30 秒，
         自动换源等于死代码——客户看到的就是「一直转圈 + 一句小字让你自己点」。
         改成独立计时 slowSince（= 最后一次有真实进展的时刻），不再被提示节流污染。 */
      var _slowLimit = (state.movie && state.movie.live) ? 15000 : 30000;  /* 直播等不起 30 秒 */
      var _slowMs = Date.now() - (w.slowSince || w.startedAt);
      if(_slowSrcs.length > 1 && (state.slowTries || 0) < 2 && _slowMs > _slowLimit){
        state.slowTries = (state.slowTries || 0) + 1;
        state.slowSwitchTried = true;
        try{ khMarkFail('slow', '清单通但分片 30 秒零进展'); }catch(e){}
        try{
          if(window.__khIssue) window.__khIssue('播放', '源站太慢，自动换一路 · ' + why,
            {code: 'SLOW-SOURCE', url: String(state.curUrl || '')});
        }catch(e){}
        khShowBuffering('这路源太慢，正在自动换一路…');
        toast('这路源太慢，已自动换下一路；还慢就点右侧「换个源」');
        destroyHls();
        nextSource();
        return;
      }
      khShowBuffering('这路源下载很慢 · ' + why + ' · 可点右侧「换个源」');
      toast('这路源很慢（清单已通、分片慢），还在缓冲；建议点右侧换一路');
    } else {
      khShowBuffering('还没加载出来 · ' + why + ' · 点「重试」或右侧换一路');
      toast('片源还没加载出来（' + why + '），未自动切源；可点重试或换一路');
    }
    w.lastProgressAt = Date.now();
  };

  /* 1.7.170：直播起播绝对截止。不能放在 moved“有字节进展就 return”之后，
     否则 buffered 微动/单个分片到达会不断跳过判定（CH01 实测 20s 预算被拖到 29s 以后）。
     只看从本次加载起的绝对时间与清单/分片是否响应；真正 playing 会 clearWatchdog，
     因此本函数只在“始终没起播”时仍被调用。每路最多触发一次，单源不做无意义跳转。 */
  var startHardFire = function(){
    if(!(state.movie && state.movie.live && !w.startHardFired)) return false;
    var hs = [];
    try{ hs = currentSources(state.movie) || []; }catch(eHS){ hs = []; }
    if(hs.length <= 1) return false;
    var hl = (w.manifestAt || w.fragAt) ? 20000 : 12000;
    if(Date.now() - w.startedAt <= hl) return false;
    w.startHardFired = true;
    state.slowTries = (state.slowTries || 0) + 1;
    try{ khMarkFail('start-timeout', '直播起播超过 ' + Math.round(hl / 1000) + 's 未出画'); }catch(eM){}
    try{
      if(window.__khIssue) window.__khIssue('播放', '直播起播超时，自动换一路',
        { code: 'START-TIMEOUT', url: String(state.curUrl || '') });
    }catch(eI){}
    try{ khShowBuffering('这路源 ' + Math.round(hl / 1000) + ' 秒内没能起播，正在切换线路…'); }catch(eB){}
    try{ toast('这路源迟迟不出画，已自动换下一路'); }catch(eT){}
    try{ destroyHls(); }catch(eD){}
    nextSource();
    return true;
  };

  state.watchdogTimer = setInterval(function(){
    if(!state.movie || token !== state.watchdogToken) return;
    var vv = els.video;
    if(!vv) return;
    var now = Date.now();
    var ready = vv.readyState || 0;
    var buf = 0;
    try{ if(vv.buffered && vv.buffered.length) buf = vv.buffered.end(vv.buffered.length - 1); }catch(e){}
    var frames = khFrameCount(vv);
    var ct = vv.currentTime || 0;
    var moved = (ready > w.baseReady) || (buf > w.baseBuf) ||
                (frames >= 0 && w.baseFrames >= 0 && frames > w.baseFrames) ||
                (ct > w.baseCt + 0.2) || (w.fragAt > w.lastProgressAt);
    if(moved){
      w.lastProgressAt = now;
      w.slowSince = now;
      w.baseReady = ready; w.baseBuf = buf; w.baseFrames = frames; w.baseCt = ct;
      /* 微量字节/缓冲进展也不能无限续命：绝对截止到点照样换源（内部自带闸门）。 */
      if(startHardFire()) return;
      return;
    }
    /* 已经出画：起播看门狗退场，交给帧不涨的冻结自检 */
    if(ready >= 2 && vv.videoWidth > 0){ clearWatchdog(); state.slowTries = 0; state.slowSwitchTried = false; return; }
    var silence = now - w.lastProgressAt;
    var hit = '';
    /* ① 解码层：分片已到手、readyState 也够，但解码帧一直不涨 */
    if(w.phase === 'frag' && silence > 3000 && ready >= 2 && frames >= 0 && frames === w.baseFrames){
      hit = '分片已到但画面不出帧（解码层）';
    } else {
      /* ② 网络层：清单/分片阶段长时间零进展 */
      /* 1.7.158c：清单已解析（manifestAt 有值）说明网络层是通的，只是分片还没下完，
         给足 22 秒；真拉不到清单的仍按 12 秒判，快速跳到下一路。 */
      var limit = (w.phase === 'frag') ? 15000 : 12000;
      if(w.manifestAt) limit = 22000;
      if(s && s.local) limit = 6000;
      if(silence > limit) hit = (w.phase === 'frag') ? '已拉到分片但未能起播'
        : (w.manifestAt ? '清单已拉到，分片下载很慢' : '网络层未拉到清单/分片');
    }
    /* 1.7.167 直播短路：直播等不起网络层那条 22 秒阈值。
       15 秒还没出画、且这路频道还有别的源，就直接换一路，不等「每 8 秒提示一次」的节流。
       点播仍走下面原有节奏（22/30 秒），避免正片刚起播就被误判抢切。 */
    if(!hit && state.movie && state.movie.live && (state.slowTries || 0) < 2 && ready < 2){
      var _liveSrcs = [];
      try{ _liveSrcs = currentSources(state.movie) || []; }catch(e){ _liveSrcs = []; }
      if(_liveSrcs.length > 1 && (now - (w.slowSince || w.startedAt)) > 15000){
        state.slowTries = (state.slowTries || 0) + 1;
        state.slowSwitchTried = true;
        try{ khMarkFail('slow', '直播 15 秒零进展，自动换一路'); }catch(e){}
        try{
          if(window.__khIssue) window.__khIssue('播放', '直播源站太慢，自动换一路',
            { code: 'SLOW-LIVE', url: String(state.curUrl || '') });
        }catch(e){}
        khShowBuffering('这路直播太慢，正在自动换一路…');
        toast('这路直播 15 秒没出画，已自动换下一路');
        destroyHls();
        nextSource();
        return;
      }
    }
    /* 1.7.170：绝对截止同样覆盖“无 moved”路径（函数内自带每路一次与单源闸门）。 */
    if(startHardFire()) return;
    if(hit && now - w.cueAt > 8000){ w.cueAt = now; fire(hit, silence); }
  }, 1000);
}
/* 失败原因分级：把「全部片源暂不可用」拆成可行动的错误码提示。
   依据：MediaError.code / navigator.onLine / 看门狗超时次数 / 最近一次 HLS fatal 类型 */
/* 失败类别跨换源保留：旧版 HEVC/加密/HLS 组件不可用/冻结这几条主动 nextSource 的路径
   不写任何错误码，最后一路跳完就落到 code=0 的 E-UNKNOWN，现场信息全丢。
   每路失败前先记下「为什么判死」，最终面板和播放事件日志直接给出可行动原因。 */
function khMarkFail(kind, detail){
  try{
    state.lastFailKind = String(kind || '');
    state.lastFailDetail = String(detail || '').slice(0, 160);
    if(kind === 'networkError' || kind === 'mediaError' || kind === 'otherError') state.lastHlsErr = kind;
  }catch(e){}
}
function failReasonText(){
  var v = els.video;
  var code = state.lastVideoErr || (v && v.error ? v.error.code : 0);
  var src = '';
  try{ src = String((v && (v.currentSrc || v.src)) || state.curUrl || ''); }catch(e){}
  var isLocalSrc = /^(file|docs):/i.test(src);
  /* navigator.onLine 在 KaihongOS 的 ArkWeb 上常态报 false：E1 实测画面在播、
     时间码在走，界面却挂「E-OFFLINE 本机已断网」。只有当它说离线、并且最近
     30 秒内确实一次分片都没拉成功，才算真离线。 */
  var offline = (typeof navigator !== 'undefined' && navigator.onLine === false) &&
                !isLocalSrc && /^file/i.test(src) === false && /^https?:/i.test(src) === false &&
                !(state.lastNetOkAt && (Date.now() - state.lastNetOkAt < 30000)) &&
                !(state.lastFrameAt && (Date.now() - state.lastFrameAt < 30000));
  var r = '';
  var fk = String(state.lastFailKind || '');
  var fd = String(state.lastFailDetail || '');
  /* 2026-12-02：以前 offline 排最前，设备端没连外网时任何失败都写成 E-OFFLINE，
     连本机坏文件（code 4 MEDIA_ERR_SRC_NOT_SUPPORTED）也被标成「离线」，误导排查。
     改为先按错误码判，只有网络类失败（code 0/2）或无其它线索时才落到 E-OFFLINE；
     本机 file:/docs: 源一律不算断网。 */
  if(code === 1) r = 'E-ABORT · 播放被中断（页面切换或线路中止）：点重试继续播放';
  else if(code === 4) r = (function(){
    /* 1.7.162：code=4 有两类完全不同的原因，文案必须分开 ——
       ①源失效（404/HTML）②本机根本不吃这个容器/编码（MKV、H.265）。
       旧版一律说「线路失效」，客户据此换了十次源也播不了。 */
    var cap = null;
    try{ cap = (typeof khCodecCap === 'function') ? khCodecCap() : null; }catch(e){ cap = null; }
    var isMkv = /\.mkv(\?|$)/i.test(src);
    var noHevc = cap && !cap.hevc;
    var noMkv = cap && isMkv && !cap.mkv;
    if(noMkv || (noHevc && fk === 'hevc')){
      return 'E-CODEC · 这台设备播不了这个格式' + (isMkv ? '（MKV 封装）' : '（H.265 / HEVC 编码）') +
        '：本机解码能力不支持，换个 H.264 的线路就能看，不是片子坏了';
    }
    return 'E-SRC · 片源无效或格式不支持（404 / 非视频内容）：这条线路大概率已失效，建议换一条线路，中枢会在源体检时把它降权';
  })();
  else if(code === 3) r = 'E-DECODE · 解码失败（本机不支持该编码）：点重试会自动尝试其他线路；低配设备建议看标清源';
  else if(code === 2) r = offline ? 'E-OFFLINE · 本机已断网：先恢复网络连接，再点重试' : 'E-NET · 网络错误（线路连不上或被中断）：点重试，或换一条线路 / 换个频道';
  else if(fk === 'codec-unsupported') r = 'E-CODEC · 该线路编码格式本机不支持（4:2:2/HEVC 等）：已自动换下一路，仍全部失败请换台或等待补源' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'hevc') r = 'E-HEVC · 片源是 H.265 编码，本机硬件解码不支持：已试过其他线路仍失败，请换台或换低清线路' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'keyLoad') r = 'E-KEY · 片源密钥拉取失败（key 地址超时 / 被源站拒绝）：点重试，通常能恢复' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'hls-parse') r = 'E-HLS-PARSE · 片源分片解析失败（清单或分片异常）：已自动换源仍失败，请换台' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'encrypted') r = 'E-ENCRYPT · 片源是 DRM / 密钥不兼容的加密视频，本机不支持解密：请换台或等中枢换源' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'hls-lib') r = 'E-HLS-LIB · HLS 播放组件加载失败：多为基础资源损坏或被拦截，重开客户端或重试';
  else if(fk === 'freeze') r = 'E-FREEZE · 线路卡死（画面长时间无进展）：已自动换源仍失败，点重试或换台';
  else if(fk === 'slow') r = 'E-SLOW · 片源太慢（缓冲一直供不上）：点重试，通常能接着播；反复这样的话就换台';
  /* 1.7.204：以下三种 kind 早就有人在写，但文案表里一直没有分支 →
     全部落进兜底的 E-UNKNOWN，客户看到的就是「未知错误」。补齐。 */
  else if(fk === 'nostream') r = 'E-NOSTREAM · 这个源能取到清单但没有可播的分片（源站已停更或该时段无信号）：已自动换下一路，全部不行就换台' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'start-timeout') r = 'E-START-SLOW · 起播超时（源站出片慢，央视这类源常见）：再等一会儿或点重试，通常 30 秒内能出画' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'video-err') r = 'E-PLAYER · 播放器报错但没给出具体原因：点重试；反复出现请在设置里导出诊断，把这段带回' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'networkError' || state.lastHlsErr === 'networkError') r = 'E-HLS-NET · 直播分片拉取失败：源站不稳定，点重试或换台' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'mediaError' || state.lastHlsErr === 'mediaError') r = 'E-HLS-MEDIA · 分片解码异常：点重试自动降档恢复' + (fd ? '（' + fd + '）' : '');
  else if(fk === 'otherError' || state.lastHlsErr === 'otherError') r = 'E-HLS-OTHER · 播放器内部异常：点重试或换台' + (fd ? '（' + fd + '）' : '');
  else if(state.watchdogFired > 0) r = 'E-TIMEOUT · 全部线路加载超时：网络慢或源站限速，点重试，或稍后再看';
  /* 2026-12-16：明确「慢」而不是「坏」——这类源点重试往往就能播，别再让人以为片子废了 */
  else if(state.stalls > 0) r = 'E-SLOW · 片源太慢（缓冲一直供不上）：点重试，通常能接着播；反复这样的话就换台';
  else if(offline && !isLocalSrc) r = 'E-OFFLINE · 本机已断网：先恢复网络连接，再点重试';
  /* 1.7.158b：原句「中枢会自动换源」对点播是虚的 —— 点播没有自动换源动作，
     真实闭环是：上报 → 同一部连败 3 次中枢建单 → 源体检按失败给这条线路降权。
     文案按真实行为写，不再承诺做不到的事。
     1.7.204：开鸿客户版是脱中枢的，"已上报中枢自动登记"在那边根本不成立。
     改成双端都成立的事实——现场确实写进了本机 kh_play_log，客户可自己导出，
     并带上换源次数/当前第几路/源站主机，客户截个图就能定位，不用猜。 */
  else {
    var _fp = [];
    try{
      if(state.totalSwitch) _fp.push('已换 ' + state.totalSwitch + ' 路');
      if(typeof state.srcIndex === 'number' && state.srcIndex >= 0) _fp.push('当前第 ' + (state.srcIndex + 1) + ' 路');
      var _host = '';
      try{ _host = String(new URL(src).host || ''); }catch(eH){ _host = ''; }
      if(_host) _fp.push(_host);
    }catch(eFP){}
    r = 'E-UNKNOWN · 全部线路失败：点重试；反复失败请换台。' +
      (_fp.length ? '（' + _fp.join(' · ') + '）' : '') +
      '现场已记在本机，可在设置 → 导出诊断里带回';
  }
  try{ khPlayLog(code, r, v); }catch(e){}
  return r;
}
/* 1.7.104：播放失败事件环形日志（近 60 条，存 kh_play_log）
   设备端没有 hdc 抓日志，这份记录是唯一能带回来的现场：错误码 + 当前地址 + 编码判定。
   同一原因 5 秒内只记一条，避免重试风暴把缓冲冲光。 */
function khPlayLog(code, reason, v){
  try{
    var arr = getStore('kh_play_log', []);
    if(!arr || typeof arr.length !== 'number') arr = [];
    var now = Date.now();
    var src = '';
    try{ src = (v && (v.currentSrc || v.src)) || ''; }catch(e){}
    if(arr.length && (now - (arr[0].at || 0) < 5000) && arr[0].reason === reason) return;
    arr.unshift({
      at: now, code: (code || 0), reason: reason,
      kind: state.lastFailKind || '',
      detail: state.lastFailDetail || '',
      src: String(src).slice(0, 240),
      hls: state.lastHlsErr || '',
      watchdog: state.watchdogFired || 0,
      online: (typeof navigator !== 'undefined' ? navigator.onLine : null)
    });
    if(arr.length > 60) arr = arr.slice(0, 60);
    setStore('kh_play_log', arr);
  }catch(e){}
}
/* 续播二选一：有历史进度时先问继续还是从头，不直接跳进度 */
function showResumePrompt(saved){
  if(!els.msg) return;
  els.msg.innerHTML = '上次看到 ' + fmtTime(saved) +
    ' <button class="cbtn" data-resume="continue" style="margin-left:8px">▶ 继续观看</button>' +
    ' <button class="cbtn" data-resume="restart">⏮ 从头播放</button>';
  els.msg.classList.add('show');
}
function khResumePlay(choice){
  if(els.msg){ els.msg.classList.remove('show'); els.msg.innerHTML = ''; }
  if(choice === 'continue' && state.resumePos > 0){
    try{ els.video.currentTime = state.resumePos; }catch(e){}
    toast('已从 ' + fmtTime(state.resumePos) + ' 继续');
  }else{
    try{ els.video.currentTime = 0; }catch(e){}
  }
  state.resumePos = 0;
}
function showAllFailed(){
  /* 只要最近 3 秒还解出新帧，就说明画面在动，这时的"失败"多半是后台某条线路
     报错、或看门狗误判；此时宣判"片源不可用"会出现"画面在播、右侧挂红"的
     自相矛盾界面（E1 实测命中）。 */
  var _vv = els && els.video;
  if(_vv && !_vv.paused && _vv.readyState >= 2 && state.lastFrameAt && (Date.now() - state.lastFrameAt < 3000)){
    toast('这条线路刚才报了个错，但画面还在动，先不切');
    return;
  }
  /* 1.7.170：宣判失败即收起中央缓冲遮罩与等待计时，避免“右侧失败面板 + 中间一直转”并存；
     残留 waiting 事件由 kh-app.js 在失败面板可见时不再重新拉起遮罩。 */
  try{ khHideBuffering(); }catch(eHideBuf){}
  /* 1.7.148：整台看不了时自动回传一次现场（30 分钟一节流）——
     客户不会主动点「报障」，可"全部线路失败"恰恰是最需要日志的时刻。 */
  try{
    var _nowPA = Date.now();
    var _lastPA = 0;
    try{ _lastPA = parseInt(localStorage.getItem('kh_autodiag_playfail') || '0', 10) || 0; }catch(e){}
    if((_nowPA - _lastPA) > 30 * 60 * 1000 && window.khDiag && typeof window.khDiag.report === 'function'){
      try{ localStorage.setItem('kh_autodiag_playfail', String(_nowPA)); }catch(e){}
      try{
        window.khDiag.report({ issues: [], state: {
          view: 'player-auto', reason: 'all-sources-failed',
          movie: { id: (state.movie && state.movie.id) || '', title: (state.movie && state.movie.title) || '',
            srcIndex: state.srcIndex, totalSwitch: state.totalSwitch || 0 },
          url: state.curUrl || ''
        } }).catch(function(){});
      }catch(e){}
    }
  }catch(e){}
  /* 1.7.176c：直播整台失效 → 自动按台名向中枢要一次源池补给（10 分钟一次）。
     补到的线路写进本机备用并前置到当前频道，用户点「重试全部线路」即可直接用。 */
  try{
    if(state.movie && state.movie.live && state.movie.title){
      var _lrId = state.movie.id || state.movie.title;
      var _lrKey = 'kh_live_refill_' + _lrId;
      var _lrLast = 0;
      try{ _lrLast = parseInt(localStorage.getItem(_lrKey) || '0', 10) || 0; }catch(eLR){}
      if((Date.now() - _lrLast) > 10 * 60 * 1000 && typeof khFetch === 'function'){
        try{ localStorage.setItem(_lrKey, String(Date.now())); }catch(eLR2){}
        var _lrMovie = state.movie;
        khFetch('/api/live/refill?name=' + encodeURIComponent(_lrMovie.title) + '&limit=8', { cache: 'no-store' })
          .then(function(r){ return r.json(); })
          .then(function(d){
            if(!d || !d.ok || !Array.isArray(d.added) || !d.added.length) return;
            var bkm = getStore('kh_live_backup', {}) || {};
            var ex = (bkm[_lrId] || []).slice();
            d.added.forEach(function(u){ if(u && ex.indexOf(u) < 0) ex.unshift(u); });
            bkm[_lrId] = ex.slice(0, 5);
            setStore('kh_live_backup', bkm);
            var old = (_lrMovie.sources || []).slice();
            var fresh = d.added.filter(function(u){ return old.every(function(s){ return s && s.url !== u; }); })
              .map(function(u, i){ return { label: '自动补给 ' + (i + 1), url: u }; });
            _lrMovie.sources = fresh.concat(old);
            state.failedSrc = {}; state.failKey = ''; state.totalSwitch = 0;
            if(state.movie === _lrMovie) toast('已自动补入 ' + fresh.length + ' 条新线路，点「重试全部线路」即可');
          }).catch(function(){});
      }
    }
  }catch(eLR3){}
  els.msg.innerHTML = esc(failReasonText()) +
    ' <button class="cbtn" id="khFbSwitch" style="margin-left:8px">🔁 换源</button>' +
    ' <button class="cbtn" data-retry="1" id="khFbRetry" style="margin-left:8px">↻ 重试全部线路</button>' +
    ' <button class="cbtn" id="khFbBack">← 返回片单</button>' +
    ' <button class="cbtn" id="khFbReport">⚠ 报障</button>';
  try{
    var _b0 = document.getElementById('khFbSwitch');
    if(_b0) _b0.onclick = function(ev){ try{ ev.stopPropagation(); }catch(e){} khSwitchAltSource(); };
    var _b1 = document.getElementById('khFbRetry');
    if(_b1) _b1.onclick = function(ev){ try{ ev.stopPropagation(); }catch(e){} retryAllSources(); };
    var _b2 = document.getElementById('khFbBack');
    if(_b2) _b2.onclick = function(ev){ try{ ev.stopPropagation(); }catch(e){} closePlayer(); };
    var _b3 = document.getElementById('khFbReport');
    if(_b3) _b3.onclick = function(ev){ try{ ev.stopPropagation(); }catch(e){} khFailReport(); };
  }catch(e){}
  setDiag('state','error');
  setSrcLabel('片源不可用');
  khHideBuffering();
}
/* 1.7.133：全线路失败后的终极出口——报障。
   记一条问题（带片名/线路/错误码），桌面端顺带导出一份诊断包，不用再教用户找日志。 */
function khFailReport(){
  var m = (state && state.movie) || {};
  var reason = '';
  try{ reason = String(failReasonText() || '').replace(/<[^>]*>/g, '').slice(0, 120); }catch(e){}
  try{
    if(window.__khIssue){
      window.__khIssue('报障', '用户报障：' + (m.title || '未知片目') + ' · ' + reason,
        { code: 'user-report', url: state.curUrl || '' });
    }
  }catch(e){}
  var st = {
    view: 'player', movie: { id: m.id || '', title: m.title || '', srcIndex: state.srcIndex, totalSwitch: state.totalSwitch || 0 },
    url: state.curUrl || '', reason: reason
  };
  /* 1.7.140：报障时先把现场复制进剪贴板——客户在微信里直接粘贴，不必再找文件。
     诊断包仍照旧导出，给需要深挖时用。 */
  try{
    if(typeof khCtxCopy === 'function'){
      khCtxCopy({ title: m.title || '', url: state.curUrl || '', reason: reason,
        srcIndex: state.srcIndex, total: (currentSources(m) || []).length });
    }
  }catch(e){}
  /* 1.7.148：报障优先自动回传中枢（桌面走主进程、HAP 走 /api/diag/text），
       回传不成才退回导出本地文件——客户不用再找人递包。 */
  try{
    if(window.khDiag && typeof window.khDiag.report === 'function'){
      toast('正在回传诊断包…');
      window.khDiag.report({ issues: [], state: st }).then(function(r){
        if(r && r.ok){ toast('报障已记录 · 诊断已自动回传'); return; }
        if(window.khDiag && typeof window.khDiag.exportPack === 'function'){
          window.khDiag.exportPack({ issues: [], state: st }).then(function(r2){
            toast(r2 && r2.ok ? ('报障已记录 · 诊断包：' + r2.file) : '报障已记录（诊断包导出失败）');
          }).catch(function(){ toast('报障已记录'); });
          return;
        }
        toast('报障已记录（已排队，联上中枢后自动补传）');
      }).catch(function(){
        if(window.khDiag && typeof window.khDiag.exportPack === 'function'){
          window.khDiag.exportPack({ issues: [], state: st }).then(function(r2){
            toast(r2 && r2.ok ? ('报障已记录 · 诊断包：' + r2.file) : '报障已记录（诊断包导出失败）');
          }).catch(function(){ toast('报障已记录'); });
          return;
        }
        toast('报障已记录');
      });
      return;
    }
  }catch(e){}
  try{
    if(window.khDiag && typeof window.khDiag.exportPack === 'function'){
      toast('正在生成诊断包…');
      window.khDiag.exportPack({ issues: [], state: st }).then(function(r){
        toast(r && r.ok ? ('报障已记录 · 诊断包：' + r.file) : '报障已记录（诊断包导出失败）');
      }).catch(function(){ toast('报障已记录'); });
      return;
    }
  }catch(e){}
  toast('报障已记录，可在设置页导出诊断包发给开发者');
}
/* 借鉴 Plezy 的失败弹窗三按钮：换一个源（手动跳到另一条线路，重置失败计数后重试） */
function khSwitchAltSource(){
  if(!state.movie) return;
  var srcs = currentSources(state.movie);
  if(!srcs || srcs.length < 2){ toast('这部片只有一个源，没法换源；可点「重试全部线路」或返回换台'); return; }
  var next = (state.srcIndex + 1) % srcs.length;
  state.failedSrc[next] = false;
  state.failKey = '';
  state.totalSwitch = 0;
  state.stalls = 0;
  state.lastHlsErr = '';
  state.lastVideoErr = 0;
  state.lastFailKind = '';
  state.lastFailDetail = '';
  state.watchdogFired = 0;
  toast('切换到另一个源：' + srcs[next].label);
  loadSource(next);
}
function retryAllSources(){
  if(!state.movie) return;
  state.failedSrc = {};
  state.failKey = '';
  state.totalSwitch = 0;
  state.stalls = 0;
  state.lastHlsErr = '';
  state.lastVideoErr = 0;
  state.lastFailKind = '';
  state.lastFailDetail = '';
  state.watchdogFired = 0;
  toast('重新尝试全部线路…');
  loadSource(0);
}
function nextSource(keepPos){
  if(!state.movie) return;
  try{ console.log('[KH] nextSource from=' + state.srcIndex + ' keep=' + (keepPos ? 1 : 0) + ' failKey=' + state.failKey + ' stack=' + String((new Error()).stack || '').replace(/\s+/g, ' ').slice(0, 240)); }catch(e){}
  // 每个片源只允许触发一次回退，避免 video error 与 HLS fatal 双重触发跳级
  var key = state.movie.id + '|' + state.srcIndex;
  if(state.failKey === key) return;
  state.failKey = key;
  /* 1.7.130：整片换线次数上限。每路都卡 → 无限换路 → 用户永远停在片头，
     就是「一直重复」的观感；超过 6 次就停手，交给用户手动重试。 */
  state.totalSwitch = (state.totalSwitch || 0) + 1;
  if(state.totalSwitch > 6){
    showAllFailed();
    toast('片源整体不稳定，已停止自动换线；可点「重试全部线路」');
    return;
  }
  state.failedSrc[state.srcIndex] = true;
  var srcs = currentSources(state.movie);
  if(state.movie.live && srcs[state.srcIndex] && srcs[state.srcIndex].url) markSrc(srcs[state.srcIndex].url, false);
  if(state.srcIndex + 1 < srcs.length){
    if(state.playStats) state.playStats.sourceSwitches++;
    khShowBuffering('正在切换线路 ' + (state.srcIndex + 2) + '/' + srcs.length + '…');
    toast('片源不稳定，切换 ' + srcs[state.srcIndex+1].label);
    loadSource(state.srcIndex + 1, keepPos);
  } else {
    showAllFailed();
    khPlayReport(khVideoCatalogId(state.movie), 'fail', 'all-sources-failed');   // 回传中枢自动建单换源
  }
}
function closePlayer(){
  clearWatchdog();
  khClearAudioProbe();
  /* 关闭播放器时卸掉字幕：清定时器、清层、复位按钮，避免字幕串到下一部片 */
  try{
    if(KH_SUB.timer){ clearInterval(KH_SUB.timer); KH_SUB.timer = null; }
    KH_SUB.cues = [];
    var _sl = document.getElementById('subLayer'); if(_sl) _sl.innerHTML = '';
    var _sb = document.getElementById('btnSubtitle'); if(_sb) _sb.textContent = '📝 字幕';
  }catch(e){}
  saveProgress(true);
  destroyHls();
  els.video.pause();
  els.video.removeAttribute('src');
  els.video.load();
  els.player.classList.remove('show');
  els.player.classList.remove('live-mode');
  try{ els.player.style.setProperty('--brand', ''); els.player.style.setProperty('--brand2', ''); }catch(e){}
  els.liveBar.classList.remove('show');
  els.tap.classList.remove('show');
  /* 退出播放把「扩展工具」浮层放回去（进播放时收起的） */
  try{ if(typeof khRenderTools === 'function') khRenderTools(); }catch(e){}
  khHideBuffering();
  try{ if(document.fullscreenElement) document.exitFullscreen(); }catch(e){}
  state.movie = null;
  render();
}
function saveProgress(force){
  if(!state.movie || state.movie.custom || state.movie.live) return;
  var t = els.video.currentTime;
  if(!isFinite(t) || t <= 0) return;
  var now = Date.now();
  if(!force && now - state.lastSave < 4000) return;
  state.lastSave = now;
  var p = getProgress();
  p[state.movie.id] = Math.floor(t);
  /* 1.7.158o 进度按集分开：以前多集剧所有集共用一个键，第 1 集看到 10 分钟、切第 2 集看到 5 分钟，
     再点回第 1 集会从 5 分钟接着播（串集）。现在额外记一份「剧ID#集号」，续播时优先读它。 */
  try{
    var _epsW = (typeof khEpList === 'function') ? khEpList(state.movie) : [];
    if(_epsW.length > 1){
      var _eiW = Number(state.epIndex) || 0;
      p[state.movie.id + '#' + _eiW] = Math.floor(t);
      var _emW = plainObject('kh_ep'); _emW[state.movie.id] = _eiW; setStore('kh_ep', _emW);
    }
  }catch(eEW){}
  khTrimProgress(p, KH_PROG_CAP);
  setStore('kh_prog', p);
}
function seekBy(delta){
  var v = els.video;
  if(!isFinite(v.duration) || v.duration <= 0) return;
  v.currentTime = Math.max(0, Math.min(v.duration - 0.2, v.currentTime + delta));
  syncSeek();
}
function seekToPct(pct){
  var v = els.video;
  if(!isFinite(v.duration) || v.duration <= 0) return;
  v.currentTime = Math.max(0, Math.min(v.duration - 0.2, v.duration * pct));
  syncSeek();
}
/* 儿童模式时长上限（1.7.91 #48）：按真实播放秒数累计，到点暂停并提示。
   kh_kid_min 为 0 表示不限；只在儿童模式开启时生效，切换影片不清零（一次会话内累计）。 */
function khKidWatch(v){
  try{
    if(typeof khKidOn !== 'function' || !khKidOn()) return;
    var min = Number((typeof khPref === 'function' ? khPref().kidMin : 0) || 0);
    if(!(min > 0)) return;
    state.kidSec = (state.kidSec || 0) + 1;
    if(state.kidSec >= min * 60 && !state.kidLocked){
      state.kidLocked = true;
      try{ v.pause(); }catch(e){}
      toast('儿童模式已到时长上限（' + min + ' 分钟），已暂停；家长可在设置里调整或关闭儿童模式');
      try{ if(typeof khNotifyPush === 'function') khNotifyPush('儿童模式到时', '已暂停播放，本次观看达 ' + min + ' 分钟', 'other'); }catch(e2){}
    }
  }catch(e){}
}
function syncSeek(){
  var v = els.video;
  var d = isFinite(v.duration) ? v.duration : 0;
  if(!state.seekDragging){
    els.seek.value = String(d > 0 ? (v.currentTime / d) * 100 : 0);
  }
  els.timeText.textContent = fmtTime(v.currentTime) + ' / ' + fmtTime(d);
  /* 儿童模式按「秒」计数，而 syncSeek 现在被 timeupdate + 1s 定时器高频调用，这里做 1 秒节流，避免时长翻倍 */
  var _now = Date.now();
  if (!state.kidLastAt || _now - state.kidLastAt >= 1000) { state.kidLastAt = _now; khKidWatch(v); }
  if(d > 0 && isFinite(d) && v.buffered && v.buffered.length){
    var bufEnd = v.buffered.end(v.buffered.length - 1);
    var bufPct = Math.min(100, Math.round(bufEnd / d * 100));
    els.timeText.textContent += ' · 缓冲 ' + bufPct + '%';
  }
}
/* 缓冲遮罩：统一文案与显隐；text 为空时保留现有文案
   1.7.158j：卡住时每秒刷新「已缓存 X 秒」，让客户看见它确实在动 —— 以前只有一行静态小字，
   黑屏时根本分不清是在缓冲还是已经死了。转圈动画在 index.html 的 .buffering::before 里。 */
var _bufTick = 0, _bufBase = '', _bufStartAt = 0;
function khShowBuffering(text){
  if(!els.buffering) return;
  if(text){ els.buffering.textContent = text; _bufBase = text; }
  if(!els.buffering.classList.contains('show')) _bufStartAt = Date.now();
  els.buffering.classList.add('show');
  khSlowNetArm();
  if(!_bufTick){
    _bufTick = setInterval(function(){
      try{
        if(!els.buffering || !els.buffering.classList.contains('show')){ clearInterval(_bufTick); _bufTick = 0; return; }
        var v = els.video;
        var tip = _bufBase || '缓冲中…';
        /* 1.7.170：直播多线路时把“第几路/共几路”作为稳定后缀每秒重绘。
           旧版只在 loadSource 时拼一次，随后 waiting 事件用“缓冲中…”覆盖，客户看不到在试第几路。
           总数用 loadSource 时固化的 srcCount，避免 currentSources 每秒重排导致数字跳动。 */
        var _pos = '';
        try{
          if(state.movie && state.movie.live && (state.srcCount || 0) > 1 && state.srcIndex >= 0){
            _pos = '（第 ' + (state.srcIndex + 1) + '/' + state.srcCount + ' 路）';
          }
        }catch(ePos){}
        /* 1.7.158o：一个分片都没到手时 buffered.length 为 0，旧版直接 return，
           遮罩只剩一行静态「缓冲中…」，十几秒不动，客户以为进程已经卡死。
           这里改成显示「已等待 N 秒」，让人看到它确实还在等。 */
        if(!v || !v.buffered || !v.buffered.length){
          var waited = _bufStartAt ? Math.round((Date.now() - _bufStartAt) / 1000) : 0;
          if(waited >= 3) els.buffering.textContent = tip + _pos + ' · 已等待 ' + waited + ' 秒';
          return;
        }
        var end = v.buffered.end(v.buffered.length - 1);
        var ahead = end - (v.currentTime || 0);
        if(isFinite(ahead) && ahead >= 0){
          els.buffering.textContent = tip + _pos + ' · 已缓存 ' + Math.round(ahead) + ' 秒';
        }
      }catch(e){}
    }, 1000);
  }
}
function khHideBuffering(){
  if(els.buffering){ els.buffering.classList.remove('show'); els.buffering.textContent = '正在缓冲…'; }
  if(_bufTick){ clearInterval(_bufTick); _bufTick = 0; }
  khSlowNetDisarm();
  khSlowNetHide();
}
/* ---- 弱网提示条（借鉴 #67）----
   只在国内片源常见的那种「能连上、但一直转圈」场景出现：
   缓冲 4.5 秒还没出画面就弹（1.7.162 从 6 秒下调：采集源普遍偏慢，
   等到 6 秒客户已经在骂了），给「一键降档 / 换个源」两个动作，
   关掉后本次播放不再打扰（换个片或重新加载会重置）。 */
function khSlowNetArm(){
  if(!els.slowNet) return;
  if(state.slowNetOff === true) return;
  if(state.slowNetTimer) return;
  state.slowNetTimer = setTimeout(function(){
    state.slowNetTimer = 0;
    if(!els.buffering || !els.buffering.classList.contains('show')) return;
    if(!state.movie) return;
    khSlowNetShow();
  }, 4500);
}
function khSlowNetDisarm(){
  if(state.slowNetTimer){ try{ clearTimeout(state.slowNetTimer); }catch(e){} state.slowNetTimer = 0; }
}
function khSlowNetShow(){
  if(!els.slowNet) return;
  if(state.slowNetOff === true) return;
  /* 已经在报错页（E-XXX 已盖在画面上）时不再叠一条提示：那时候用户要的是重试按钮 */
  try{ if(els.msg && /E-[A-Z]+/.test(String(els.msg.textContent || ''))) return; }catch(e){}
  var h = state.hls;
  var multi = !!(h && h.levels && h.levels.length > 1);
  var nsrc = 0;
  try{
    var m = state.movie;
    nsrc = (m && (m.sources || []).length) || 0;
  }catch(e){}
  if(els.slowNetTxt){
    els.slowNetTxt.textContent = multi
      ? '网络有点慢，已经卡了一会儿。建议先降一档清晰度。'
      : (nsrc > 1 ? '这个源站响应很慢或已失效。可以换一路片源试试。' : '这个源站响应很慢或已失效，稍等或返回换片。');
  }
  els.slowNet.classList.add('show');
  /* 单档/单源时把用不上的按钮变灰，避免点了没反应 */
  var bd = els.slowNet.querySelector('[data-ctrl="slow-down"]');
  var bs = els.slowNet.querySelector('[data-ctrl="slow-switch"]');
  if(bd){ bd.disabled = !multi; bd.style.opacity = multi ? '1' : '.45'; bd.style.cursor = multi ? 'pointer' : 'default'; }
  if(bs){ bs.disabled = nsrc <= 1; bs.style.opacity = nsrc > 1 ? '1' : '.45'; bs.style.cursor = nsrc > 1 ? 'pointer' : 'default'; }
  try{ if(state.playStats) state.playStats.slowNet = (state.playStats.slowNet || 0) + 1; }catch(e){}
  try{ setDiag('slownet', state.playStats ? state.playStats.slowNet : 1); }catch(e){}
}
function khSlowNetHide(){
  if(!els.slowNet) return;
  els.slowNet.classList.remove('show');
}
function khSlowNetOff(){
  state.slowNetOff = true;
  khSlowNetDisarm();
  khSlowNetHide();
}
/* 本次播放重置：openPlayer / 换片时调用 */
function khSlowNetReset(){
  state.slowNetOff = false;
  khSlowNetDisarm();
  khSlowNetHide();
}
/* 响度均衡（#65）：WebAudio 压缩器把不同片源的高峰压下来、低响度抬上去，拉平音量差距。
   风险：跨源且无 CORS 的片源接入 MediaElementSource 后会被浏览器静音——
   因此建图失败或运行期探测到静音时，自动断开回退到 video.volume 直挂，绝不强行静音。 */
function khLoudnessEq(){
  try{ return Number(getStore('kh_loudness_eq', 0)) === 1; }catch(e){ return false; }
}
function khAudioCtx(){ var AC = window.AudioContext || window.webkitAudioContext; return AC || null; }
function khEnsureAudioGraph(){
  if(state.audioGraph) return state.audioGraph;
  var AC = khAudioCtx();
  if(!AC || !els.video) return null;
  try{
    var ctx = new AC();
    var source = ctx.createMediaElementSource(els.video);
    var gain = ctx.createGain();
    var comp = ctx.createDynamicsCompressor();
    var limiter = ctx.createDynamicsCompressor();
    var analyser = ctx.createAnalyser();
    /* 响度均衡参数调温和一些，避免对动画对白产生抽吸/发闷 */
    comp.threshold.value = -14; comp.knee.value = 20; comp.ratio.value = 2.5;
    comp.attack.value = 0.01; comp.release.value = 0.25;
    /* 末级峰值限幅：压住 AAC 解码过冲（实测短剧峰值 1.467），避免硬削波破音 */
    limiter.threshold.value = -1.5; limiter.knee.value = 0; limiter.ratio.value = 20;
    limiter.attack.value = 0.002; limiter.release.value = 0.08;
    source.connect(gain); gain.connect(comp); comp.connect(limiter); limiter.connect(analyser); analyser.connect(ctx.destination);
    state.audioGraph = { ctx: ctx, source: source, gain: gain, comp: comp, limiter: limiter, analyser: analyser, degraded:false, silentN:0 };
    khApplyAudioVolume();
    khScheduleSilenceProbe();
    return state.audioGraph;
  }catch(e){
    state.audioGraph = null;
    return null;
  }
}
/* 静音探测（1.7.185）：从「建图后只查一次、慢起播或暂停就永久放弃」改为持续监测。
   连续 3 秒接近零输出才判定跨源被静音并回退，避免片头真静音误杀；起播慢/暂停只重置计数。 */
function khScheduleSilenceProbe(){
  var g = state.audioGraph; if(!g) return;
  if(g.silenceTimer){ try{ clearInterval(g.silenceTimer); }catch(e){} }
  g.silentN = 0;
  g.silenceTimer = setInterval(function(){
    try{
      if(state.audioGraph !== g){ clearInterval(g.silenceTimer); return; }
      var vv = els.video;
      if(!vv || vv.paused || vv.readyState < 2 || vv.seeking){ g.silentN = 0; return; }
      var buf = new Uint8Array(g.analyser.fftSize);
      g.analyser.getByteTimeDomainData(buf);
      var sum = 0;
      for(var i=0;i<buf.length;i++){ var v=(buf[i]-128)/128; sum += v*v; }
      var rms = Math.sqrt(sum/buf.length);
      if(rms < 0.0015) g.silentN = (g.silentN || 0) + 1; else g.silentN = 0;
      if(g.silentN >= 3 && !vv.muted && state.userVolume > 0){
        g.silentN = 0;
        clearInterval(g.silenceTimer);
        khSetLoudnessEq(false, true);
        toast('当前片源跨源受限，已自动回退为原音量');
      }
    }catch(e){ try{ clearInterval(g.silenceTimer); }catch(e2){} }
  }, 1000);
}
/* 1.7.185 防破音余量：0.60 太保守（所有片源统一降 4.4dB，用户被迫拉高系统音量），
   实测最高解码峰值 1.467，0.68 可覆盖（1.467×0.68≈0.998）；开启响度均衡走 WebAudio 图时
   末级还有限幅器，可用 0.85 增益保留正常片源响度。无 WebAudio 时回退 0.68。 */
var KH_AUDIO_HEADROOM = 0.68;
var KH_AUDIO_GRAPH_GAIN = 0.85;
function khApplyAudioVolume(){
  var g = state.audioGraph;
  var vol = state.userVolume * (g ? KH_AUDIO_GRAPH_GAIN : KH_AUDIO_HEADROOM);
  if(g){
    var eff = state.userMuted ? 0 : vol;
    try{ g.gain.gain.setTargetAtTime(eff, g.ctx.currentTime, 0.02); }catch(e){ g.gain.gain.value = eff; }
    // MediaElementSource 接管后由 gain 决定输出，video.volume 置 1 避免双重衰减
    els.video.volume = 1; els.video.muted = false;
  }else{
    els.video.volume = Math.max(0, Math.min(1, vol));
    els.video.muted = state.userMuted;
  }
}
function khSetLoudnessEq(on, silent){
  state.loudnessEq = on;
  if(on){
    var g = khEnsureAudioGraph();
    if(!g){
      state.loudnessEq = false;
      try{ setStore('kh_loudness_eq', 0); }catch(e){}
      toast('当前环境不支持响度均衡，已保持原音量');
      return;
    }
    try{ setStore('kh_loudness_eq', 1); }catch(e){}
    if(!silent) toast('已开启响度均衡：自动拉平不同片源音量');
  }else{
    try{
      var ag = state.audioGraph;
      if(ag){
        if(ag.silenceTimer){ try{ clearInterval(ag.silenceTimer); }catch(eS){} ag.silenceTimer = 0; }
        ag.source.disconnect(); ag.gain.disconnect();
        ag.comp.disconnect(); if(ag.limiter) ag.limiter.disconnect(); ag.analyser.disconnect();
      }
    }catch(e){}
    try{ if(state.audioGraph && state.audioGraph.ctx && state.audioGraph.ctx.state === 'running') state.audioGraph.ctx.suspend(); }catch(e){}
    state.audioGraph = null;
    try{ setStore('kh_loudness_eq', 0); }catch(e){}
    if(!silent) toast('已关闭响度均衡');
  }
  khApplyAudioVolume();
}
function applyVolume(val, fromUser){
  val = Math.max(0, Math.min(1, val));
  if(fromUser){
    state.userVolume = val;
    if(val > 0){ state.userMuted = false; }
    try{ setStore('kh_vol', val); if(val > 0) setStore('kh_mute', 0); }catch(e){}
  }
  khApplyAudioVolume();
  els.vol.value = String(val);
  els.btnMute.textContent = state.userMuted || val === 0 ? '🔇' : '🔊';
  els.btnMute.classList.toggle('on', state.userMuted);
  setDiag('volume', val.toFixed(2));
  setDiag('muted', state.userMuted ? 1 : 0);
}
function toggleMute(){
  state.userMuted = !state.userMuted;
  try{ setStore('kh_mute', state.userMuted ? 1 : 0); }catch(e){}
  applyVolume(state.userVolume, false);
  toast(state.userMuted ? '已静音' : '已恢复声音');
}
function cycleRate(){
  var i = RATES.indexOf(state.rate);
  state.rate = RATES[(i + 1) % RATES.length];
  try{
    els.video.preservesPitch = true;
    if('webkitPreservesPitch' in els.video) els.video.webkitPreservesPitch = true;
  }catch(e){}
  els.video.playbackRate = state.rate;
  els.btnRate.textContent = state.rate.toFixed(2).replace(/0$/, '') + '×';
  els.btnRate.classList.toggle('on', state.rate !== 1);
  setDiag('rate', state.rate);
  /* 不再把倍速写进 kh_rate 全局记忆：以前一次误点 1.25×/2× 会跨影片、跨重启残留，声音像跑调 */
  try{ setStore('kh_rate', 1); }catch(e){}
  if(state.rate !== 1) toast('倍速 ' + state.rate + '×（换片自动恢复 1×）');
  else toast('已恢复 1× 原速');
}
/* 稍后再看：本地片单（kh_watchlater，最多 50 部），收藏页顶部展示，不依赖账号 */
function getWatchLater(){ return strArray('kh_watchlater'); }
function toggleWatchLater(){
  if(!state.movie || state.movie.live){ toast('直播频道不支持稍后再看'); return; }
  var id = state.movie.id;
  var list = getWatchLater();
  var i = list.indexOf(id);
  if(i >= 0){ list.splice(i, 1); toast('已从稍后再看移除'); }
  else { list.unshift(id); list = list.slice(0, 50); toast('已加入稍后再看（收藏页可见）'); }
  setStore('kh_watchlater', list);
  var b = document.getElementById('btnWatchLater');
  if(b) b.textContent = (list.indexOf(id) >= 0 ? '⏰ 已加入' : '⏰ 稍后看');
}

/* ---- 卡片 / 频道级通用操作（右键菜单与快捷入口共用，按 id 不依赖当前播放项） ---- */
function khMovieFirstUrl(m){
  if(!m) return '';
  if(m.sources && m.sources[0]) return m.sources[0].url || '';
  return m.url || '';
}
function khLiveById(id){
  var all = allLiveChannels();
  for(var i=0;i<all.length;i++){ if(all[i].id === id) return all[i]; }
  return null;
}
function khToggleFavId(id){
  var m = findMovie(id); if(!m) return;
  var fav = getFav(), i = fav.indexOf(id);
  if(i >= 0){ fav.splice(i,1); toast('已取消收藏'); } else { fav.unshift(id); fav = fav.slice(0, KH_FAV_CAP); toast('已加入收藏'); }
  setStore('kh_fav', fav);
  posterCache = {}; render();
}
function khToggleWatchLaterId(id){
  var m = findMovie(id); if(!m) return;
  if(m.live){ toast('直播频道不支持稍后再看'); return; }
  var list = getWatchLater(), i = list.indexOf(id);
  if(i >= 0){ list.splice(i,1); toast('已从稍后再看移除'); } else { list.unshift(id); list = list.slice(0, KH_WL_CAP); toast('已加入稍后再看（收藏页可见）'); }
  setStore('kh_watchlater', list);
  posterCache = {}; render();
}
function khCopyText(text, label){
  var ok = false;
  try{ if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(text).catch(function(){}); ok = true; } }catch(e){}
  toast(ok ? '已复制' + (label || '链接') : '复制失败，请长按条目手动复制');
}
/* ---- 右键上下文菜单 ---- */
var khCtxData = null, khCtxIdx = -1;
function khCloseCtxMenu(){
  var box = document.getElementById('khCtxMenu');
  if(box) box.classList.remove('show');
  khCtxData = null; khCtxIdx = -1;
}
function khCtxEnabledIdxes(){
  var out = [];
  (khCtxData || []).forEach(function(it, i){ if(it && !it.sep && !it.disabled) out.push(i); });
  return out;
}
function khCtxRun(it){
  if(!it || it.disabled) return;
  if(it.act === 'open'){ if(it.__m) openPlayer(it.__m); else if(it.__lv) openLiveChannel(it.__lv); }
  else if(it.act === 'fav'){ if(it.__m) khToggleFavId(it.__m.id); else if(it.__lv) toggleLiveFav(it.__lv.id); }
  else if(it.act === 'watchlater'){ if(it.__m) khToggleWatchLaterId(it.__m.id); }
  else if(it.act === 'copy'){ khCopyText(it.__m ? khMovieFirstUrl(it.__m) : ((it.__lv && it.__lv.sources && it.__lv.sources[0]) ? it.__lv.sources[0].url : ''), '链接'); }
  else if(it.act === 'intro-set'){
    var _m2 = state.movie;
    if(!_m2 || !(it.__sec > 3)){ toast('先播到片头结束处再设（要大于 3 秒）'); return; }
    khIntroSet(_m2.id, it.__sec);
    toast('已记住片头 ' + it.__sec + ' 秒，下次起播自动跳过');
  }
  else if(it.act === 'intro-clear'){
    if(state.movie) khIntroSet(state.movie.id, 0);
    toast('已清除片头标记');
  }
}
function khCtxHighlight(idx){
  khCtxIdx = idx;
  var box = document.getElementById('khCtxMenu');
  if(!box) return;
  box.querySelectorAll('[data-cm]').forEach(function(r){ r.classList.toggle('cm-on', parseInt(r.getAttribute('data-cm'), 10) === idx); });
}
function khOpenCtxMenu(x, y, items){
  var box = document.getElementById('khCtxMenu');
  if(!box) return;
  khCtxData = items;
  var en = khCtxEnabledIdxes();
  khCtxIdx = en.length ? en[0] : -1;
  box.innerHTML = items.map(function(it, idx){
    if(it.sep) return '<div class="cm-sep"></div>';
    var dis = it.disabled ? ' cm-off' : '';
    var on = idx === khCtxIdx ? ' cm-on' : '';
    return '<div class="cm-item' + dis + on + '" data-cm="' + idx + '">' + it.icon + ' ' + esc(it.label) + '</div>';
  }).join('');
  box.classList.add('show');
  var w = box.offsetWidth, h = box.offsetHeight;
  var left = Math.min(x, window.innerWidth - w - 8);
  var top = Math.min(y, window.innerHeight - h - 8);
  box.style.left = Math.max(8, left) + 'px';
  box.style.top = Math.max(8, top) + 'px';
}
document.addEventListener('contextmenu', function(e){
  var card = e.target.closest && e.target.closest('.card[data-id]');
  var ch = e.target.closest && e.target.closest('.ch-card[data-id]');
  if(card){
    var m = findMovie(card.getAttribute('data-id'));
    if(!m){ khCloseCtxMenu(); return; }
    e.preventDefault();
    var fav = getFav().indexOf(m.id) >= 0;
    var wl = getWatchLater().indexOf(m.id) >= 0;
    var url = khMovieFirstUrl(m);
    khCtxData = [{icon:'▶', label:'打开播放', act:'open', __m:m},
      {sep:true},
      {icon: fav ? '★' : '☆', label: fav ? '取消收藏' : '收藏', act:'fav', __m:m},
      {icon:'⏰', label: wl ? '从稍后看移除' : '加入稍后看', act:'watchlater', __m:m},
      {sep:true},
      {icon:'⧉', label:'复制链接', act:'copy', disabled: !url, __m:m}];
    khOpenCtxMenu(e.clientX, e.clientY, khCtxData);
  } else if(ch){
    var lv = khLiveById(ch.getAttribute('data-id'));
    if(!lv){ khCloseCtxMenu(); return; }
    e.preventDefault();
    var lf = getLiveFav().indexOf(lv.id) >= 0;
    var lur = (lv.sources && lv.sources[0]) ? lv.sources[0].url : '';
    khCtxData = [{icon:'▶', label:'打开频道', act:'open', __lv:lv},
      {sep:true},
      {icon: lf ? '★' : '☆', label: lf ? '取消收藏频道' : '收藏频道', act:'fav', __lv:lv},
      {sep:true},
      {icon:'⧉', label:'复制频道链接', act:'copy', disabled: !lur, __lv:lv}];
    khOpenCtxMenu(e.clientX, e.clientY, khCtxData);
  } else {
    khCloseCtxMenu();
  }
});
document.addEventListener('click', function(e){
  var box = document.getElementById('khCtxMenu');
  if(!box || !box.classList.contains('show')) return;
  var row = e.target.closest && e.target.closest('[data-cm]');
  if(row){
    e.stopPropagation();
    var it = khCtxData ? khCtxData[parseInt(row.getAttribute('data-cm'), 10)] : null;
    if(!it || it.disabled){ khCloseCtxMenu(); return; }
    khCtxRun(it);
    khCloseCtxMenu();
    return;
  }
  khCloseCtxMenu();
});
document.addEventListener('keydown', function(e){
  var box = document.getElementById('khCtxMenu');
  if(!box || !box.classList.contains('show')) return;
  if(e.key === 'Escape'){ khCloseCtxMenu(); return; }
  var en = khCtxEnabledIdxes();
  if(!en.length) return;
  var pos = en.indexOf(khCtxIdx);
  if(e.key === 'ArrowDown'){ e.preventDefault(); khCtxHighlight(en[(pos + 1) % en.length]); }
  else if(e.key === 'ArrowUp'){ e.preventDefault(); khCtxHighlight(en[(pos - 1 + en.length) % en.length]); }
  else if(e.key === 'Enter'){ e.preventDefault(); khCtxRun(khCtxData[khCtxIdx]); khCloseCtxMenu(); }
});
window.addEventListener('scroll', function(){ khCloseCtxMenu(); }, true);

/* ---------------- 追剧订阅（本机维度；不接账号、不跨端续播） ---------------- */
/* 本机缓存 id 列表 + 服务端本机记录；片单快照变化时标「有更新」，不代表官方新集上线。 */
function getWatchSub(){ return strArray('kh_watchlist'); }
function isSubbed(id){ return getWatchSub().indexOf(id) >= 0; }
function watchSubMeta(){ return plainObject('kh_watchlist_meta'); }
function subSnapshot(m){
  return { id: m.id, title: m.title, category: m.category || '',
    episodes: String(m.year || ''), status: m.rating ? String(m.rating) : '' };
}
function syncWatchSub(action, m){
  var dev = issueDeviceId();
  var body = action === 'add' ? Object.assign({ deviceId: dev }, subSnapshot(m)) : { deviceId: dev, id: m.id };
  khFetch('/api/watchlist/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), cache: 'no-store' }).catch(function(){});
}
function toggleWatchSub(){
  if(!state.movie || state.movie.live){ toast('直播频道不支持追剧订阅'); return; }
  var m = state.movie, id = m.id;
  var list = getWatchSub(), i = list.indexOf(id);
  if(i >= 0){
    list.splice(i, 1); setStore('kh_watchlist', list); syncWatchSub('remove', m);
    var meta = watchSubMeta(); delete meta[id]; setStore('kh_watchlist_meta', meta);
    toast('已取消追剧订阅');
  } else {
    list.unshift(id); list = list.slice(0, 200); setStore('kh_watchlist', list); syncWatchSub('add', m);
    var meta2 = watchSubMeta(); meta2[id] = { updated: false, title: m.title, at: Date.now() }; setStore('kh_watchlist_meta', meta2);
    toast('已加入追剧订阅（片库有新集会在首页提醒）');
    try{ if(typeof khVodUpdatesCheck === 'function') khVodUpdatesCheck(true); }catch(e){}
  }
  var b = document.getElementById('btnWatchSub');
  if(b) b.textContent = (list.indexOf(id) >= 0 ? '⭐ 已订阅' : '⭐ 追剧');
}
/* 从服务端拉回本机订阅记录（合并本机缓存；读取失败保留本机缓存） */
function refreshWatchSubFromServer(){
  khFetch('/api/watchlist?deviceId=' + encodeURIComponent(issueDeviceId()), { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !Array.isArray(d.items)) return;
      var local = getWatchSub(), meta = watchSubMeta();
      d.items.forEach(function(x){
        if(!x || !x.id) return;
        if(local.indexOf(x.id) < 0) local.push(x.id);
        meta[x.id] = { updated: !!x.updated, title: x.title || (meta[x.id] && meta[x.id].title) || '' };
      });
      setStore('kh_watchlist', local); setStore('kh_watchlist_meta', meta);
    }).catch(function(){});
}
/* 进入收藏页 / 定时比对：把当前片单快照上报服务端，由其标记快照变化 */
function checkWatchSub(){
  var cur = allMovies().map(function(m){ return { id: m.id, episodes: String(m.year || ''), status: m.rating ? String(m.rating) : '' }; });
  khFetch('/api/watchlist/check', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: issueDeviceId(), current: cur }), cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !Array.isArray(d.items)) return;
      var meta = watchSubMeta();
      d.items.forEach(function(x){ if(x && x.id) meta[x.id] = { updated: !!x.updated, title: x.title || '' }; });
      setStore('kh_watchlist_meta', meta);
    }).catch(function(){});
}

/* ---------------- 1.7.153 借鉴 #18 新集上线提醒 ----------------
   中枢片库每次采集/导入到已订阅的剧（集数变多或「更新至」标记变化）会记一条更新事件；
   这里按订阅标题向中枢查最近更新，比订阅时间新且没点过「知道了」的，在首页弹出提醒。
   口径：来自中枢片库条目变化，不是官方公告；订阅时间之前的旧更新不提醒。 */
var KH_VOD_UPD = { lastAt: 0, busy: false, items: [] };
function khVodUpdatesCheck(force){
  if(KH_VOD_UPD.busy) return;
  if(!force && Date.now() - KH_VOD_UPD.lastAt < 60000) return;
  var ids = getWatchSub();
  if(!ids.length){ KH_VOD_UPD.items = []; return; }
  var meta0 = watchSubMeta();
  var titles = [];
  ids.forEach(function(id){
    var t = (meta0[id] && meta0[id].title) || '';
    if(!t){ var mm = findMovie(id); if(mm) t = mm.title; }
    if(t && titles.indexOf(t) < 0) titles.push(t);
  });
  if(!titles.length) return;
  var base = '';
  try{ base = (typeof khVodHubBase === 'function' ? khVodHubBase() : ''); }catch(e){}
  if(!base) return;
  KH_VOD_UPD.busy = true;
  KH_VOD_UPD.lastAt = Date.now();
  fetch(base + '/api/vod/updates?titles=' + encodeURIComponent(titles.join('\n')), { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      KH_VOD_UPD.busy = false;
      var ups = (d && d.updates) || {};
      var out = [], meta = watchSubMeta(), changed = false;
      ids.forEach(function(id){
        var mm = meta[id];
        if(!mm) return;
        var t = mm.title || '';
        if(!t){ var fm = findMovie(id); if(fm) t = fm.title; }
        var u = ups[t];
        /* 老订阅没有 at（升级前加的）：用 30 天内为界，避免把很久以前的旧更新一次性弹出来 */
        var sinceAt = Number(mm.at) || (Date.now() - 30 * 24 * 3600 * 1000);
        if(u && Number(u.at) > sinceAt && Number(u.at) > Number(mm.seenAt || 0)){
          out.push({ id: id, title: t, label: u.label || '有新集', at: Number(u.at) || 0 });
          if(mm.updLabel !== (u.label || '有新集')){ mm.updLabel = u.label || '有新集'; changed = true; }
        } else if(mm.updLabel){
          delete mm.updLabel; changed = true;
        }
      });
      if(changed) setStore('kh_watchlist_meta', meta);
      var sig = JSON.stringify(out);
      if(sig !== JSON.stringify(KH_VOD_UPD.items) || changed){
        KH_VOD_UPD.items = out;
        try{ if(typeof render === 'function') render(); }catch(e){}
      }
    }).catch(function(){ KH_VOD_UPD.busy = false; });
}
function khVodUpdatesDismiss(id, open){
  var meta = watchSubMeta();
  var title = (meta[id] && meta[id].title) || '';
  if(meta[id]){ meta[id].seenAt = Date.now(); delete meta[id].updLabel; setStore('kh_watchlist_meta', meta); }
  KH_VOD_UPD.items = (KH_VOD_UPD.items || []).filter(function(x){ return x.id !== id; });
  if(open && title){
    if(els.search) els.search.value = title;
    state.keyword = title; state.view = 'search';
    render();
  } else {
    render();
  }
}

/* ---------------- 更新通道（稳定 / 内测；内测未配版本时如实回退稳定） ---------------- */
function getChannelCfg(){ return plainObject('kh_channel'); }
function refreshChannel(){
  khFetch('/api/channel', { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok) return;
      var cur = getChannelCfg();
      cur.active = d.active || 'stable'; cur.betaVersion = d.betaVersion || null;
      cur.note = d.note || ''; cur.channels = d.channels || null;
      setStore('kh_channel', cur);
    }).catch(function(){});
}
/* 本机所选通道优先；未选则用服务端下发默认。beta 无内测版本时按稳定清单比对。 */
function effectiveChannel(){
  var cur = getChannelCfg();
  var local = ''; try { local = String(localStorage.getItem('kh_channel_pick') || ''); } catch(e) {}
  var active = local || cur.active || 'stable';
  if(active === 'beta' && !cur.betaVersion) return { active: 'stable', betaFallback: true, note: cur.note || '内测版本未配置，当前回退稳定通道' };
  return { active: active, betaFallback: false, note: cur.note || '' };
}

/* 按有效通道选取版本清单：内测通道且存在真实 beta 清单才用 beta，否则回退稳定 latest。
   beta 未配置时不编造内测包，比对目标仍为稳定清单。 */
function khReleaseTarget(release, ch){
  release = release || {};
  if(ch && ch.active === 'beta' && release.beta && Number(release.beta.versionCode)){
    return { rel: release.beta, channel: 'beta' };
  }
  return { rel: release.latest || release.stable || null, channel: 'stable' };
}

/* ---------------- 云端推荐位拉取（未配置则客户端回退内置片单） ---------------- */
function refreshPromo(){
  khFetch('/api/promo', { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok || !d.enabled || !Array.isArray(d.items) || !d.items.length){ setStore('kh_promo', null); return; }
      setStore('kh_promo', { enabled: true, title: d.title, subtitle: d.subtitle, items: d.items });
    }).catch(function(){ setStore('kh_promo', null); });
}
/* HLS 清晰度：手动切换档位（-1 = 自动）；单码率或原生 HLS 时如实提示；选择持久化到本机 */
function cycleQuality(){
  var h = state.hls;
  if(!h || !h.levels || h.levels.length <= 1){ toast('当前片源只有一档清晰度（或非 HLS），无法切换'); return; }
  var n = h.levels.length;
  state.qIdx = (state.qIdx + 2) % (n + 1) - 1;   // -1(自动) → 0 → 1 → … → n-1 → -1
  try{ h.currentLevel = state.qIdx; }catch(e){}
  var label = state.qIdx < 0 ? '自动' : ((h.levels[state.qIdx].height || (state.qIdx + 1)) + (h.levels[state.qIdx].height ? 'p' : ' 档') + khLevelBitrate(h.levels[state.qIdx]));
  if(els.btnQuality) els.btnQuality.textContent = '🎚 ' + label;
  try{ setStore('kh_quality', state.qIdx); }catch(e){}   // 记住上次清晰度档位（-1 = 自动）
  toast('清晰度：' + label + '（共 ' + n + ' 档）');
}
/* 档位码率文案：Mbps / kbps */
function khLevelBitrate(lv){
  if(!lv || !lv.bitrate) return '';
  var mb = lv.bitrate / 1000000;
  return ' · ' + (mb >= 1 ? mb.toFixed(1) + 'Mbps' : Math.round(lv.bitrate / 1000) + 'kbps');
}
/* 手动降一档：弱网/卡顿时主动往低码率切；自动档时从当前播放档起步 */
function khDowngradeLevel(){
  var h = state.hls;
  if(!h || !h.levels || h.levels.length <= 1){ toast('当前只有一档清晰度（或非 HLS），无法降档'); return; }
  var n = h.levels.length;
  var cur = (typeof h.currentLevel === 'number' && h.currentLevel >= 0) ? h.currentLevel : state.qIdx;
  if(cur < 0) cur = 0;
  var next = Math.min(cur + 1, n - 1);
  state.qIdx = next;
  try{ h.currentLevel = next; }catch(e){}
  if(state.playStats) state.playStats.downgrades++;
  var lv = h.levels[next] || {};
  var label = (lv.height || (next + 1)) + (lv.height ? 'p' : ' 档') + khLevelBitrate(lv);
  if(els.btnQuality) els.btnQuality.textContent = '🎚 ' + label;
  try{ setStore('kh_quality', next); }catch(e){}
  toast('已降到 ' + label + '（' + (next + 1) + '/' + n + '）');
}
/* 自动降档可见提示：3 秒内不重复刷屏 */
function khNotifyAutoDown(){
  var now = Date.now();
  if(state.autoDownAt && now - state.autoDownAt < 3000) return;
  state.autoDownAt = now;
  toast('网络波动，已自动降低一档清晰度');
}
/* 清晰度档位恢复：按本机保存的档位落到当前 manifest 上；越界或无多档则回自动 */
function khRestoreQuality(hls){
  var n = (hls && hls.levels || []).length;
  var q = Number(getStore('kh_quality', -1));
  if(!isFinite(q)) q = -1;
  if(q >= n) q = -1;
  state.qIdx = q;
  try{ hls.currentLevel = q; }catch(e){}
  try{ hls.__khAutoDown = false; hls.__khAutoCap = undefined; hls.__khMemCapped = false; }catch(eReset){}
  var bq = els.btnQuality || document.getElementById('btnQuality');
  if(bq){
    var label = q < 0 ? '自动' : ((hls.levels[q].height || (q + 1)) + (hls.levels[q].height ? 'p' : ' 档'));
    bq.textContent = '🎚 ' + label + (n > 1 ? '（' + n + ' 档）' : '');
  }
}
function toggleFullscreen(){
  var wrap = els.videoWrap;
  try{
    if(document.fullscreenElement){ document.exitFullscreen(); }
    else if(wrap.requestFullscreen){ wrap.requestFullscreen(); }
    else if(els.video.webkitEnterFullscreen){ els.video.webkitEnterFullscreen(); }
    else toast('当前环境不支持全屏');
  }catch(e){ toast('全屏不可用'); }
}
/* 画中画：桌面 Electron 的 Chromium 原生支持；开鸿 ArkWeb 若不支持则如实提示 */
function togglePip(){
  var v = els.video;
  try{
    if(document.pictureInPictureElement){ document.exitPictureInPicture(); return; }
    if(v && typeof v.requestPictureInPicture === 'function'){
      v.requestPictureInPicture().then(function(){ toast('已切到画中画'); })
        .catch(function(err){ toast('画中画不可用：' + (typeof khErrText === 'function' ? khErrText(err) : '当前环境不支持')); });
    } else {
      toast('当前环境不支持画中画');
    }
  }catch(e){ toast('画中画不可用：' + (typeof khErrText === 'function' ? khErrText(e) : '操作失败')); }
}

/* 画面比例：contain 自适应留边 / cover 铺满裁剪 / fill 拉伸铺满；记住上次选择 */
var KH_FIT_MODES = ['contain', 'cover', 'fill'];
var KH_FIT_LABEL = { contain: '自适应', cover: '铺满', fill: '拉伸' };
function khApplyFit(mode){
  if(KH_FIT_MODES.indexOf(mode) < 0) mode = 'contain';
  state.fit = mode;
  try{ els.video.style.objectFit = mode; }catch(e){}
  var b = els.btnFit || document.getElementById('btnFit');
  if(b) b.textContent = '🖍 ' + KH_FIT_LABEL[mode];
}
function cycleFit(){
  var i = KH_FIT_MODES.indexOf(state.fit);
  var next = KH_FIT_MODES[(i + 1 + KH_FIT_MODES.length) % KH_FIT_MODES.length];
  khApplyFit(next);
  try{ setStore('kh_fit', next); }catch(e){}
  toast('画面比例：' + KH_FIT_LABEL[next]);
}

/* 1.7.182 播放器快捷解码开关：自动 → 硬解优先 → 软解优先 循环，写 decode-mode.json，重启后生效 */
var KH_DECODE_MODES = ['auto', 'hard', 'soft'];
var KH_DECODE_LABEL = { auto: '自动', hard: '硬解', soft: '软解' };
function khDecodeSaved(){
  try{ var v = getStore('kh_decode_mode', null); if(KH_DECODE_MODES.indexOf(v) >= 0) return v; }catch(e){}
  var di = window.__khDecodeInfo || {};
  return KH_DECODE_MODES.indexOf(di.saved) >= 0 ? di.saved : 'auto';
}
function khUpdateDecodeBtn(){
  var b = document.getElementById('btnDecode');
  if(b) b.textContent = '🧩 解码：' + KH_DECODE_LABEL[khDecodeSaved()];
}
function cycleDecode(){
  if(!window.khDecode || typeof window.khDecode.set !== 'function'){ toast('当前环境不支持切换视频解码方式（仅桌面版可切）'); return; }
  var cur = khDecodeSaved();
  var next = KH_DECODE_MODES[(KH_DECODE_MODES.indexOf(cur) + 1) % KH_DECODE_MODES.length];
  try{ setStore('kh_decode_mode', next); }catch(e){}
  window.khDecode.set(next).then(function(r){
    if(!r || !r.ok){ toast('保存失败：' + ((r && r.reason) || '主进程未接受')); return; }
    var di = window.__khDecodeInfo || {};
    di.saved = next;
    window.__khDecodeInfo = di;
    khUpdateDecodeBtn();
    toast(next === 'soft' ? '已设为软解优先：重启软件后改用 CPU 解码' : (next === 'hard' ? '已设为硬解优先：重启软件后优先用显卡解码' : '已设为自动：重启软件后按系统能力选择解码'));
    try{ if(state.view === 'settings') render(); }catch(e0){}
  }).catch(function(e){ toast('切换失败：' + ((e && e.message) || e)); });
}
