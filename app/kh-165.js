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

  /* ---------------- 4) 首页编辑精选 + 5) 专题合集 ----------------
     首页每次渲染会把 #main 整块重画，所以不能只插一次：把接口结果缓存住，
     一旦发现节点被重画掉就立刻用缓存补回，避免「刷新后消失」。
     卡片里的 id 是中枢片库 id，不在本地 movies 里，点击要按行内 sources 直接起播。 */
  var featBusy = false, featCache = null, featAt = 0;
  var colBusy = false, colCache = null, colAt = 0;
  var rowIndex = {};          /* id -> 片源行，专题/精选共用 */
  function playRow(row) {
    if (!row) return;
    if (!row.sources || !row.sources.length) { try { toast('这条没有可用线路'); } catch (e) {} return; }
    /* 多线路先用并发探测排个先后：谁先响应谁当主源，避免默认第一条卡住再等 2.5 秒换源 */
    rankSources(row.sources.slice(0, 4), function (ranked) {
      var list = ranked && ranked.length ? ranked : row.sources;
      try {
        openPlayer({
          id: row.id, title: row.title, category: row.category || '',
          year: row.year, rating: row.rating, cover: row.cover, note: row.note || '',
          /* 播放内核会读 tags/cast/subtitle/eps，缺字段会在 render 时 join 到 undefined 直接抛错 */
          tags: [], cast: '', subtitle: [row.year, row.category].filter(Boolean).join(' · '), eps: [],
          format: 'm3u8', formatLabel: 'HLS 直链',
          sources: list.map(function (s, i) { return { label: s.label || ('线路' + (i + 1)), url: s.url }; })
        });
      } catch (err) { try { toast('打不开这条线路：' + err.message); } catch (e2) {} }
    });
  }
  /* 并发探测各线路首字节到达时间（no-cors：拿到不透明响应也算通），2 秒封顶 */
  function rankSources(list, cb) {
    var done = false, left = list.length, scored = [];
    function finish() {
      if (done) return;
      done = true;
      scored.sort(function (a, b) { return (a.ok === b.ok) ? a.ms - b.ms : (a.ok ? -1 : 1); });
      cb(scored.map(function (x) { return x.s; }));
    }
    var t0 = Date.now();
    list.forEach(function (s) {
      var ctl = null, to = null;
      var stop = function (ok) {
        if (done) return;
        scored.push({ s: s, ok: ok, ms: Date.now() - t0 });
        if (--left <= 0) finish();
      };
      try { ctl = new AbortController(); to = setTimeout(function () { try { ctl.abort(); } catch (e) {} stop(false); }, 2000); } catch (e) { stop(false); return; }
      fetch(s.url, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }).then(function () {
        clearTimeout(to); stop(true);
      }).catch(function () { clearTimeout(to); stop(false); });
    });
    setTimeout(finish, 2100);
  }
  function bindRowClick() {
    if (bindRowClick._done) return;
    bindRowClick._done = true;
    document.addEventListener('click', function (e) {
      var n = e.target && e.target.closest ? e.target.closest('#khFeatured .card, #khCollections .card') : null;
      if (!n) return;
      var id = n.getAttribute('data-id') || '';
      if (!rowIndex[id]) return;
      e.preventDefault();
      e.stopPropagation();
      playRow(rowIndex[id]);
    }, true);
  }
  function featuredHost() {
    try { if (!state || state.view !== 'home') return null; } catch (e) { return null; }
    var main = null;
    try { main = window.els && els.main; } catch (e) {}
    if (!main) main = $('#view') || document.querySelector('main');
    return main;
  }
  /* 插到「高分榜单」之前；找不到就放到末尾，保证不会把首屏大图挤下去 */
  function insertBlock(host, node, beforeWhat) {
    try {
      var anchor = null;
      var heads = host.querySelectorAll('h1,h2,h3');
      for (var i = 0; i < heads.length; i++) {
        if (String(heads[i].textContent || '').indexOf('高分榜单') >= 0) { anchor = heads[i].closest('section') || heads[i].parentElement; break; }
      }
      if (anchor && anchor !== node) { anchor.parentNode.insertBefore(node, anchor); return true; }
      if (beforeWhat) { beforeWhat.parentNode.insertBefore(node, beforeWhat.nextSibling); return true; }
      host.appendChild(node);
      return true;
    } catch (e) { return false; }
  }
  function featNode(d) {
    var box = el('div', '');
    box.id = 'khFeatured';
    box.style.cssText = 'margin:6px 0 18px';
    var inner = '<div class="section-head"><h2>✨ 编辑精选</h2><span>按评分与上架时间自动挑 6 部</span></div><div class="cards">';
    for (var i = 0; i < d.resources.length; i++) {
      var r = d.resources[i];
      /* /vod-page.json 的行没有 id，用标题哈希兜一个稳定 id，点击靠 rowIndex 反查 */
      if (!r.id) {
        var h = 0, tt = String(r.title || '');
        for (var k = 0; k < tt.length; k++) h = (h * 31 + tt.charCodeAt(k)) % 100000000;
        r.id = 'fx' + h;
      }
      if (!rowIndex[r.id]) {
        rowIndex[r.id] = {
          id: r.id, title: r.title, year: r.year, rating: r.rating, category: r.category,
          cover: r.cover, note: r.note,
          sources: (r.sources || (Array.isArray(r.urls) ? r.urls.map(function (u, k) { return { label: '线路' + (k + 1), url: u }; }) : []))
        };
      }
      inner += '<div class="card" data-act="play" data-id="' + String(r.id).replace(/"/g, '') + '" role="button" tabindex="0">' +
        '<img src="' + String(r.cover || '').replace(/"/g, '&quot;') + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
        '<div class="card-title">' + String(r.title || '').replace(/[<>]/g, '') + '</div>' +
        '<div class="card-sub">' + String(r.year || '') + (r.rating ? ' · ' + r.rating + '分' : '') + '</div></div>';
    }
    box.innerHTML = inner + '</div>';
    return box;
  }
  function ensureFeatured() {
    var host = featuredHost();
    if (!host || featBusy) return;
    if (document.getElementById('khFeatured')) return;
    if (featCache && Date.now() - featAt < 300000) { insertBlock(host, featNode(featCache), document.getElementById('khCollections')); return; }
    featBusy = true;
    getJSON('/vod-page.json?sort=hot&limit=6&offset=0').then(function (d) {
      featBusy = false;
      if (!d || !d.ok || !Array.isArray(d.resources) || !d.resources.length) return;
      featCache = d; featAt = Date.now();
      var host2 = featuredHost();
      if (host2 && !document.getElementById('khFeatured')) insertBlock(host2, featNode(d), document.getElementById('khCollections'));
    }).catch(function () { featBusy = false; });
  }

  function cardHtml(r) {
    if (r && r.id) rowIndex[r.id] = r;
    return '<div class="card" data-act="play" data-id="' + String(r.id || '').replace(/"/g, '') + '" role="button" tabindex="0">' +
      '<img src="' + String(r.cover || '').replace(/"/g, '&quot;') + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
      '<div class="card-title">' + String(r.title || '').replace(/[<>]/g, '') + '</div>' +
      '<div class="card-sub">' + [r.year, (r.rating ? r.rating + '分' : ''), (r.srcCount ? r.srcCount + '线路' : '')].filter(Boolean).join(' · ') + '</div></div>';
  }
  function colNode(d) {
    var box = el('div', '');
    box.id = 'khCollections';
    var inner = '';
    for (var g = 0; g < d.groups.length; g++) {
      var grp = d.groups[g];
      inner += '<div class="section-head" style="margin-top:18px"><h2>' + grp.title + '</h2><span>' + (grp.desc || '') + '</span></div><div class="cards">';
      for (var i = 0; i < grp.items.length; i++) inner += cardHtml(grp.items[i]);
      inner += '</div>';
    }
    box.innerHTML = inner;
    return box;
  }
  function ensureCollections() {
    var host = featuredHost();
    if (!host || colBusy) return;
    if (document.getElementById('khCollections')) return;
    if (colCache && Date.now() - colAt < 300000) { insertBlock(host, colNode(colCache), document.getElementById('khFeatured')); return; }
    colBusy = true;
    getJSON('/api/collections').then(function (d) {
      colBusy = false;
      if (!d || !d.ok || !Array.isArray(d.groups) || !d.groups.length) return;
      colCache = d; colAt = Date.now();
      var host2 = featuredHost();
      if (host2 && !document.getElementById('khCollections')) insertBlock(host2, colNode(d), document.getElementById('khFeatured'));
    }).catch(function () { colBusy = false; });
  }

  /* ---------------- 6) 精选「换一批」 ---------------- */
  function bindSwap() {
    var f = document.getElementById('khFeatured');
    if (!f || f.getAttribute('data-swap') === '1') return;
    f.setAttribute('data-swap', '1');
    var head = f.querySelector('.section-head');
    if (!head) return;
    var btn = el('button', 'chip', '换一批');
    btn.style.marginLeft = '10px';
    btn.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      var off = Math.floor(Math.random() * 120);
      getJSON('/vod-page.json?sort=hot&limit=6&offset=' + off).then(function (d) {
        if (!d || !d.ok || !Array.isArray(d.resources) || !d.resources.length) return;
        var cards = f.querySelector('.cards');
        if (!cards) return;
        cards.innerHTML = d.resources.map(function (r) {
          return '<div class="card" data-act="play" data-id="' + String(r.id).replace(/"/g, '') + '" role="button" tabindex="0">' +
            '<img src="' + String(r.cover || '').replace(/"/g, '&quot;') + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
            '<div class="card-title">' + String(r.title || '').replace(/[<>]/g, '') + '</div>' +
            '<div class="card-sub">' + String(r.year || '') + (r.rating ? ' · ' + r.rating + '分' : '') + '</div></div>';
        }).join('');
      });
    });
    head.appendChild(btn);
  }

  /* ---------------- 6.5) 豆瓣热榜（借用 LibreTV / MoonTV 的榜单位）----------------
     豆瓣只给片名/评分/海报，没有播放地址；点卡片 = 拿片名去「本地库 → 在线搜源」找片直接起播。 */
  var dbBusy = false, dbType = 'movie';
  var DB_TABS = [
    { k: 'movie', label: '电影', tag: '热门' },
    { k: 'tv', label: '剧集', tag: '热门' },
    { k: 'tv', label: '综艺', tag: '综艺' },
    { k: 'movie', label: '动画', tag: '动画' }
  ];
  function dbNode(rows) {
    var box = el('div', '');
    box.id = 'khDouban';
    box.style.cssText = 'margin:6px 0 18px';
    var chips = '';
    for (var t = 0; t < DB_TABS.length; t++) {
      chips += '<button class="chip' + (t === dbTabIndex() ? ' on' : '') + '" data-dbtab="' + t + '">' + DB_TABS[t].label + '</button>';
    }
    var inner = '<div class="section-head"><h2>🍿 豆瓣热榜</h2><span>豆瓣口碑 · 点一下直接找片播</span></div>' +
      '<div class="chips" style="margin:0 0 10px">' + chips + '</div><div class="cards">';
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      inner += '<div class="card" data-dbtitle="' + String(r.title).replace(/"/g, '&quot;') + '" role="button" tabindex="0">' +
        '<img src="' + String(r.cover || '').replace(/"/g, '&quot;') + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
        '<div class="card-title">' + String(r.title).replace(/[<>]/g, '') + '</div>' +
        '<div class="card-sub">' + (r.rate ? r.rate + '分 · ' : '') + '豆瓣' + '</div></div>';
    }
    box.innerHTML = inner + '</div>';
    return box;
  }
  var dbTabIdx = 0;
  function dbTabIndex() { return dbTabIdx; }
  function ensureDouban() {
    var host = featuredHost();
    if (!host || dbBusy) return;
    if (document.getElementById('khDouban')) return;
    dbBusy = true;
    var tab = DB_TABS[dbTabIdx] || DB_TABS[0];
    getJSON('/api/douban?type=' + tab.k + '&tag=' + encodeURIComponent(tab.tag) + '&limit=12').then(function (d) {
      dbBusy = false;
      if (!d || !d.ok || !Array.isArray(d.rows) || !d.rows.length) return;
      var host2 = featuredHost();
      if (!host2 || document.getElementById('khDouban')) return;
      insertBlock(host2, dbNode(d.rows), document.getElementById('khFeatured'));
    }).catch(function () { dbBusy = false; });
  }
  function bindDouban() {
    if (bindDouban._done) return;
    bindDouban._done = true;
    document.addEventListener('click', function (e) {
      var tabBtn = e.target && e.target.closest ? e.target.closest('#khDouban [data-dbtab]') : null;
      if (tabBtn) {
        e.preventDefault(); e.stopPropagation();
        var idx = Number(tabBtn.getAttribute('data-dbtab')) || 0;
        if (idx === dbTabIdx) return;
        dbTabIdx = idx;
        var box = document.getElementById('khDouban');
        if (box && box.parentNode) box.parentNode.removeChild(box);
        ensureDouban();
        return;
      }
      var card = e.target && e.target.closest ? e.target.closest('#khDouban .card') : null;
      if (!card) return;
      var title = card.getAttribute('data-dbtitle') || '';
      if (!title) return;
      e.preventDefault(); e.stopPropagation();
      findAndPlay(title);
    }, true);
  }
  /* 豆瓣点片：本地库搜 → 在线搜源，谁先有就用谁，找到直接起播 */
  function findAndPlay(title) {
    try { toast('正在找《' + title + '》…'); } catch (e) {}
    var mv = null;
    try { mv = (typeof findMovieByTitle === 'function') ? findMovieByTitle(title) : null; } catch (e) {}
    if (mv) { try { openPlayer(mv); return; } catch (e0) {} }
    getJSON('/api/search-live?q=' + encodeURIComponent(title) + '&limit=8').then(function (d) {
      var row = d && d.rows && d.rows[0];
      if (!row) { try { toast('在线源也没找到《' + title + '》，可在搜索框手动试别名'); } catch (e) {} return; }
      playRow(row);
    }).catch(function () { try { toast('搜源失败，请稍后再试'); } catch (e) {} });
  }

  /* ---------------- 7) PWA 离线壳（Service Worker）----------------
     只在 http(s) 下注册；file:// 打开（旧设备端壳）直接跳过，免得注册表里留个废入口。 */
  function registerSW() {
    if (registerSW._done) return;
    registerSW._done = true;
    try {
      if (!('serviceWorker' in navigator)) return;
      var p = location.protocol;
      if (p !== 'http:' && p !== 'https:') return;
      /* 开发机（KE_DEV / 本机中枢）不挂 SW：壳文件被 stale-while-revalidate 缓存住，
         改完 js 要刷两次才生效，自测极容易被误判成「没改上」。客户版照常注册。 */
      var devHost = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
      if (devHost || window.KH_DEV_MODE || window.KH_DEV) {
        if (navigator.serviceWorker.getRegistrations) {
          navigator.serviceWorker.getRegistrations().then(function (rs) {
            rs.forEach(function (r) { try { r.unregister(); } catch (e) {} });
          }).catch(function () {});
        }
        return;
      }
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
    } catch (e) {}
  }

  /* ---------------- 6.8) 猜你喜欢（按最近看过的分类推，排除已看） ---------------- */
  var likeBusy = false;
  function recentProbe() {
    var out = { ids: [], cats: [] };
    var ids = [];
    try {
      /* 历史存的是 id 数组（kh_hist），分类要回查 movie 对象才知道 */
      if (typeof getHistory === 'function') ids = getHistory() || [];
      else ids = JSON.parse(localStorage.getItem('kh_hist') || '[]') || [];
    } catch (e) { ids = []; }
    if (!Array.isArray(ids)) ids = [];
    ids.slice(0, 30).forEach(function (id) {
      if (!id) return;
      out.ids.push(String(id));
      var m = null;
      try { m = (typeof findMovie === 'function') ? findMovie(id) : null; } catch (e0) {}
      var c = m ? String(m.category || '') : '';
      if (c && out.cats.indexOf(c) < 0) out.cats.push(c);
    });
    return out;
  }
  function ensureLikes() {
    var host = featuredHost();
    if (!host || likeBusy) return;
    if (document.getElementById('khLikes')) return;
    var pr = recentProbe();
    if (!pr.ids.length) return;             /* 没历史就不硬推，免得首页全是重复片 */
    if (!pr.cats.length) {
      /* 历史只存 id，本机 movie 缓存里查不到分类时，回中枢查最近一条的类型 */
      likeBusy = true;
      getJSON('/vod-item.json?id=' + encodeURIComponent(pr.ids[0])).then(function (it) {
        likeBusy = false;
        if (it && it.category) { pr.cats = [String(it.category)]; buildLikes(pr); }
      }).catch(function () { likeBusy = false; });
      return;
    }
    buildLikes(pr);
  }
  function buildLikes(pr) {
    var host = featuredHost();
    if (!host || likeBusy) return;
    if (document.getElementById('khLikes')) return;
    var cat = pr.cats[0];
    likeBusy = true;
    getJSON('/vod-page.json?sort=hot&cat=' + encodeURIComponent(cat) + '&limit=18').then(function (d) {
      likeBusy = false;
      if (!d || !d.ok || !Array.isArray(d.resources) || !d.resources.length) return;
      var host2 = featuredHost();
      if (!host2 || document.getElementById('khLikes')) return;
      var rows = d.resources.filter(function (r) { return pr.ids.indexOf(String(r.id || '')) < 0; }).slice(0, 12);
      if (rows.length < 4) rows = d.resources.slice(0, 12);
      var box = el('div', '');
      box.id = 'khLikes';
      box.style.cssText = 'margin:6px 0 18px';
      var inner = '<div class="section-head"><h2>🎯 猜你喜欢</h2><span>按你最近看的「' + cat + '」挑的</span></div><div class="cards">';
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (!r.id) {
          var hh = 0, tt = String(r.title || '');
          for (var k = 0; k < tt.length; k++) hh = (hh * 31 + tt.charCodeAt(k)) % 100000000;
          r.id = 'lk' + hh;
        }
        if (!rowIndex[r.id]) {
          rowIndex[r.id] = {
            id: r.id, title: r.title, year: r.year, rating: r.rating, category: r.category, cover: r.cover, note: r.note,
            sources: (r.sources || (Array.isArray(r.urls) ? r.urls.map(function (u, m) { return { label: '线路' + (m + 1), url: u }; }) : []))
          };
        }
        inner += '<div class="card" data-act="play" data-id="' + String(r.id).replace(/"/g, '') + '" role="button" tabindex="0">' +
          '<img src="' + String(r.cover || '').replace(/"/g, '&quot;') + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
          '<div class="card-title">' + String(r.title || '').replace(/[<>]/g, '') + '</div>' +
          '<div class="card-sub">' + [r.year, (r.rating ? r.rating + '分' : '')].filter(Boolean).join(' · ') + '</div></div>';
      }
      box.innerHTML = inner + '</div>';
      insertBlock(host2, box, document.getElementById('khCollections'));
    }).catch(function () { likeBusy = false; });
  }

  /* ---------------- 6.9) 长按 3 倍速（手机/平板；鼠标不影响） ---------------- */
  function bindLongPress() {
    if (bindLongPress._done) return;
    var v = null;
    try { v = window.els && els.video; } catch (e) {}
    if (!v) return;
    bindLongPress._done = true;
    var holdT = 0, prevRate = 1, on = false;
    function start(ev) {
      if (ev && ev.pointerType && ev.pointerType === 'mouse') return;
      if (v.paused) return;
      prevRate = Number(v.playbackRate) || 1;
      holdT = setTimeout(function () {
        on = true;
        try { v.playbackRate = 3; } catch (e) {}
        try { toast('长按 3 倍速'); } catch (e) {}
      }, 350);
    }
    function end() {
      clearTimeout(holdT);
      if (on) { on = false; try { v.playbackRate = prevRate; } catch (e) {} }
    }
    ['pointerdown'].forEach(function (k) { v.addEventListener(k, start); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (k) { v.addEventListener(k, end); });
  }

  /* ---------------- 观察渲染结果，按视图补挂 ---------------- */
  var timer = 0;
  function tick() {
    clearTimeout(timer);
    timer = setTimeout(function () {
      try { bindPrefetch(); } catch (e) {}
      try { ensureLiveBox(); } catch (e) {}
      try { ensureFeatured(); } catch (e) {}
      try { bindSwap(); } catch (e) {}
      try { bindDouban(); } catch (e) {}
      try { ensureDouban(); } catch (e) {}
      try { ensureCollections(); } catch (e) {}
      try { ensureLikes(); } catch (e) {}
    }, 260);
  }
  function start() {
    try { wrapVodFetch(); } catch (e) {}
    try { bindPrefetch(); } catch (e) {}
    try { bindRowClick(); } catch (e) {}
    try { bindDouban(); } catch (e) {}
    try { registerSW(); } catch (e) {}
    try { bindLongPress(); } catch (e) {}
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
