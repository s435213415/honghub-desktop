/* HongHub 1.7.165 借鉴项落地（Web 层，可热补丁）
   1) 实时搜源兜底：本地库搜不到时，一键并发搜所有在线采集站（/api/search-live）
   2) 片尾预取下一集：距结束 60 秒内预热下一集首地址，切集不再等
   3) 自然语言找剧：把「2020年后 成龙 动作」这类说法解析成关键词+年份筛选
   4) 首页编辑精选：按评分+更新时间取 6 部，插在首页最上方
   本文件不改动原有模块，全部通过包裹/观察/注入实现，出问题可单独摘掉。 */
(function () {
  'use strict';
  if (window.__kh165) return;
  window.__kh165 = true;

  function $(s, r) { try { return (r || document).querySelector(s); } catch (e) { return null; } }
  function el(tag, cls, html) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (html != null) d.innerHTML = html;
    return d;
  }
  function base() {
    try { if (window.khHubBase) return String(window.khHubBase).replace(/\/+$/, ''); } catch (e) {}
    return '';
  }
  function getJSON(u) {
    var url = base() + u;
    try {
      if (typeof khFetch === 'function') return khFetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); });
    } catch (e) {}
    return fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); });
  }

  /* ---------------- 1) 实时搜源兜底 ---------------- */
  var liveRows = [];
  var liveBusy = false;

  function emptyStateOf() {
    var nodes = document.querySelectorAll('.empty');
    for (var i = 0; i < nodes.length; i++) {
      var t = nodes[i].textContent || '';
      if (t.indexOf('没有找到') >= 0) return nodes[i];
    }
    return null;
  }

  function ensureLiveBox() {
    var emp = emptyStateOf();
    if (!emp) return;
    var host = emp.parentNode;
    if (!host) return;
    var exist = document.getElementById('khLiveBox');
    var kw0 = '';
    try { kw0 = String((window.state && state.keyword) || '').trim(); } catch (e) {}
    /* 已挂过同一个词的盒子就不再重建：重建会丢掉按钮监听，点了没反应 */
    if (exist && exist.getAttribute('data-kw') === kw0) return;
    if (exist) exist.parentNode.removeChild(exist);
    var kw = kw0;
    if (!kw) return;
    var box = el('div', 'sitebox');
    box.id = 'khLiveBox';
    box.setAttribute('data-kw', kw);
    box.style.marginTop = '14px';
    box.innerHTML = '<h3>在线源再搜一次「' + kw.replace(/[<>&"]/g, '') + '」</h3>' +
      '<p class="platnote">本地片库没有，不代表真没有：并发去 ' + '全部在线采集站搜同一部片，约 5–8 秒。</p>' +
      '<div id="khLiveRes" class="sitelist"></div>' +
      '<div style="margin-top:10px"><button class="siteopen" id="khLiveGo">⚡ 在线搜源</button></div>';
    host.insertBefore(box, emp.nextSibling);
    var btn = document.getElementById('khLiveGo');
    if (btn) btn.addEventListener('click', function () { runLiveSearch(kw, btn); });
  }

  function runLiveSearch(kw, btn) {
    if (liveBusy) return;
    liveBusy = true;
    var res = document.getElementById('khLiveRes');
    var t0 = Date.now();
    btn.disabled = true;
    btn.textContent = '正在搜 0s…';
    var tick = setInterval(function () {
      btn.textContent = '正在并发搜源 ' + Math.round((Date.now() - t0) / 1000) + 's…';
    }, 500);
    if (res) res.innerHTML = '<p class="platnote">已发出请求，各站陆续返回…</p>';
    getJSON('/api/search-live?q=' + encodeURIComponent(kw) + '&limit=40').then(function (d) {
      clearInterval(tick);
      liveBusy = false;
      btn.disabled = false;
      var n = (d && d.rows) ? d.rows.length : 0;
      btn.textContent = n ? ('✓ 在线源找到 ' + n + ' 部（' + Math.round((d.elapsedMs || (Date.now() - t0)) / 1000) + 's）') : '↻ 再搜一次';
      if (!res) return;
      if (!d || !d.ok) { res.innerHTML = '<p class="platnote">搜源失败：' + ((d && d.error) || '未知错误') + '</p>'; return; }
      if (!n) {
        res.innerHTML = '<p class="platnote">' + (d.sites && d.sites.ok || 0) + ' 个站都没这部片（共问 ' + ((d.sites && d.sites.total) || 0) + ' 个，失败 ' + ((d.sites && d.sites.failed) || 0) + '）。换个片名或别名再试。</p>';
        return;
      }
      liveRows = d.rows;
      var html = '';
      for (var i = 0; i < d.rows.length; i++) {
        var r = d.rows[i];
        var sub = [r.year, r.area, (r.srcCount || 0) + ' 条线路'].filter(Boolean).join(' · ');
        html += '<div class="siteitem">' +
          (r.cover ? '<img src="' + r.cover.replace(/"/g, '&quot;') + '" alt="" style="width:38px;height:52px;object-fit:cover;border-radius:6px" loading="lazy" onerror="this.style.display=\'none\'">' : '<div class="siteico">🎬</div>') +
          '<div class="sitemeta"><div class="n">' + String(r.title).replace(/[<>]/g, '') + '</div><div class="u">' + sub + '</div></div>' +
          '<button class="siteopen" data-khlv="' + i + '">▶ 播放</button></div>';
      }
      res.innerHTML = html;
      res.onclick = function (e) {
        var b = e.target && e.target.closest ? e.target.closest('[data-khlv]') : null;
        if (!b) return;
        var row = liveRows[Number(b.getAttribute('data-khlv'))];
        if (!row) return;
        try {
          openPlayer({
            id: row.id, title: row.title, category: '在线搜源',
            year: row.year, area: row.area, rating: row.rating,
            cover: row.cover, note: row.remarks,
            sources: (row.sources || []).map(function (s) { return { label: s.label || '线路', url: s.url }; })
          });
        } catch (err) { try { toast('打不开这条线路：' + err.message); } catch (e2) {} }
      };
    }).catch(function () {
      clearInterval(tick);
      liveBusy = false;
      btn.disabled = false;
      btn.textContent = '↻ 再搜一次';
      if (res) res.innerHTML = '<p class="platnote">网络不通或中枢没响应。</p>';
    });
  }

  /* ---------------- 2) 片尾预取下一集 ---------------- */
  var pfDone = {};
  var pfBound = false;
  function bindPrefetch() {
    if (pfBound) return;
    var v = null;
    try { v = window.els && els.video; } catch (e) {}
    if (!v) return;
    pfBound = true;
    v.addEventListener('timeupdate', function () {
      try {
        var m = state.movie;
        if (!m || m.live || !Array.isArray(m.eps) || m.eps.length < 2) return;
        var d = v.duration;
        if (!isFinite(d) || d <= 0) return;
        var left = d - v.currentTime;
        if (left > 60 || left < 3) return;
        var i = Number(state.epIndex) || 0;
        var nx = m.eps[i + 1];
        if (!nx || !nx.urls || !nx.urls.length) return;
        var key = m.id + '#' + (i + 1);
        if (pfDone[key]) return;
        pfDone[key] = 1;
        var u = nx.urls[0];
        if (!/^https?:/i.test(u)) return;
        /* 只预热：拉首包建立 DNS/TCP/TLS 与源站缓存，不解析内容、不计入播放 */
        try {
          fetch(u, { mode: 'no-cors', cache: 'force-cache', signal: AbortSignal.timeout(6000) }).catch(function () {});
        } catch (e) {}
      } catch (e) {}
    }, { passive: true });
  }

  /* ---------------- 3) 自然语言找剧 ---------------- */
  var YEAR_RE = /((?:19|20)\d{2})\s*年?\s*(?:以后|之后|后|起|及以后|以上)/;
  var FILLER = /^(找|想看|有没有|来个|来部|推荐|一部|片子|电影|电视剧|看看|搜)\s*/g;
  var GENRE_RE = /(动作片?|喜剧片?|爱情片?|科幻片?|恐怖片?|悬疑片?|犯罪片?|战争片?|剧情片?|纪录片?|动画片?|动漫|电视剧|电影|综艺)/g;
  /* 片库大类和口语说法不是一套词：库里是「剧集/动画/短剧」，客户嘴上说「电视剧/动漫」 */
  var CAT_MAP = { '电影': '电影', '电视剧': '剧集', '剧集': '剧集', '短剧': '短剧', '动漫': '动画', '动画片': '动画', '动画': '动画', '纪录片': '纪录片', '综艺': '综艺' };
  function parseQuery(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    var year = '';
    var m = YEAR_RE.exec(s);
    if (m) { year = m[1] + ' 及以后'; s = s.replace(m[0], ' '); }
    var cat = '';
    var cm = s.match(/(纪录片|动画片|电视剧|电影|动漫|综艺)/);
    if (cm) cat = CAT_MAP[cm[1]] || '';
    s = s.replace(FILLER, ' ').replace(GENRE_RE, ' ').replace(/\s+/g, ' ').trim();
    return { q: s, year: year, cat: cat };
  }
  function wrapVodFetch() {
    if (typeof window.khVodPageFetch !== 'function' || window.khVodPageFetch.__kh165) return;
    var orig = window.khVodPageFetch;
    var wrapped = function (opt) {
      var variants = [];
      try {
        if (opt && opt.q && !opt.year && !opt.cat) {
          var p = parseQuery(opt.q);
          if (p) {
            if (p.q) variants.push(Object.assign({}, opt, { q: p.q, year: p.year || opt.year }));
            if (p.cat) variants.push(Object.assign({}, opt, { q: p.q || '', cat: p.cat, year: p.year || opt.year }));
          }
        }
      } catch (e) {}
      if (!variants.length) return orig(opt);
      var i = 0, last = null;
      function step() {
        var o = variants[i++];
        return orig(o).then(function (d) {
          last = d;
          if (d && d.ok && (Number(d.total) || 0) > 0) return d;
          if (i < variants.length) return step();
          return last;
        });
      }
      return step();
    };
    wrapped.__kh165 = true;
    window.khVodPageFetch = wrapped;
  }

  /* ---------------- 4) 首页编辑精选 ---------------- */
  var featBusy = false, featStamp = '';
  function featuredHost() {
    try { if (!state || state.view !== 'home') return null; } catch (e) { return null; }
    var main = null;
    try { main = window.els && els.main; } catch (e) {}
    if (!main) main = $('#view') || document.querySelector('main');
    return main;
  }
  function ensureFeatured() {
    var host = featuredHost();
    if (!host || featBusy) return;
    var exist = document.getElementById('khFeatured');
    if (exist) return;
    featBusy = true;
    getJSON('/vod-page.json?sort=hot&limit=6&offset=0').then(function (d) {
      featBusy = false;
      if (!d || !d.ok || !Array.isArray(d.resources) || !d.resources.length) return;
      if (document.getElementById('khFeatured')) return;
      var stamp = String(d.generatedAt || d.v || '') + '|' + d.resources.map(function (r) { return r.id; }).join(',');
      if (stamp === featStamp) return;
      var host2 = featuredHost();
      if (!host2) return;
      featStamp = stamp;
      var box = el('div', '');
      box.id = 'khFeatured';
      box.style.cssText = 'margin:6px 0 18px';
      var inner = '<div class="section-head"><h2>✨ 编辑精选</h2><span>按评分与上架时间自动挑 6 部</span></div><div class="cards">';
      for (var i = 0; i < d.resources.length; i++) {
        var r = d.resources[i];
        inner += '<div class="card" data-act="play" data-id="' + String(r.id).replace(/"/g, '') + '" role="button" tabindex="0">' +
          '<img src="' + String(r.cover || '').replace(/"/g, '&quot;') + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
          '<div class="card-title">' + String(r.title || '').replace(/[<>]/g, '') + '</div>' +
          '<div class="card-sub">' + String(r.year || '') + (r.rating ? ' · ' + r.rating + '分' : '') + '</div></div>';
      }
      box.innerHTML = inner + '</div>';
      try { host2.insertBefore(box, host2.firstChild); } catch (e) {}
    }).catch(function () { featBusy = false; });
  }

  /* ---------------- 观察渲染结果，按视图补挂 ---------------- */
  var timer = 0;
  function tick() {
    clearTimeout(timer);
    timer = setTimeout(function () {
      try { bindPrefetch(); } catch (e) {}
      try { ensureLiveBox(); } catch (e) {}
      try { ensureFeatured(); } catch (e) {}
    }, 260);
  }
  function start() {
    try { wrapVodFetch(); } catch (e) {}
    try { bindPrefetch(); } catch (e) {}
    var root = null;
    try { root = window.els && els.main; } catch (e) {}
    if (!root) root = document.body;
    try {
      new MutationObserver(tick).observe(root, { childList: true, subtree: true });
    } catch (e) {}
    tick();
    /* 首启后再补一次（有些视图是定时渲染的） */
    setTimeout(tick, 1500);
    setTimeout(tick, 4000);
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') setTimeout(start, 0);
  else document.addEventListener('DOMContentLoaded', start);
})();