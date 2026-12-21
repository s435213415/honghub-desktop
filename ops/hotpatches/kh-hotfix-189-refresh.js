/* 鸿汇影 · 1.7.189 热补丁 win-189-refresh（Web 层，不改版本号 / 不重装 / 不动原生壳）
   ---------------------------------------------------------------
   修两处客户可感知的「追更慢 / 资源没更新」：
   1) 追更完成或自动采集完成后，前端 60 秒内感知并立刻拉新片库快照（原版只在启动/每 10 分钟拉）。
   2) 1.7.189 服务端追更每轮只刷 500 部热剧（热集合 1266 部，最坏 45 分钟才轮到一次）。
      本补丁在不改服务端文件的前提下，在客户端启动后按热集合规模连续补跑 2~4 轮
      （每轮 500 部，约 100 秒），约 5 分钟把全部热剧刷完一轮；随后恢复正常 15 分钟节奏。
      同一台设备 2 小时内最多补跑一次，避免反复启动重复占资源。
   幂等：脚本可重复执行；所有请求异常都静默吞掉，不影响页面其它功能。 */
(function () {
  var W = window;
  var BASE = '';
  try { BASE = (typeof khVodHubBase === 'function') ? khVodHubBase() : ''; } catch (e) { BASE = ''; }
  if (!BASE) { try { BASE = String(location.origin || '').replace(/\/+$/, ''); } catch (e2) { BASE = ''; } }
  if (!BASE) return;

  W.__KH_HOTFIX_189_REFRESH = { at: Date.now(), rounds: 0, lastPullAt: 0 };

  function jget(path) {
    return fetch(BASE + path, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function pullNow() {
    try {
      if (typeof khVodPull === 'function') {
        W.__KH_HOTFIX_189_REFRESH.lastPullAt = Date.now();
        var p = khVodPull(true);
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }
  function log(msg) {
    try { if (typeof khLog === 'function') khLog('INFO', 'hotfix-189', msg); } catch (e) {}
  }

  /* ============ 1) 60 秒感知追更 / 采集完成，立即刷新片库 ============ */
  try {
    if (W.__khVodWatchTimer) clearInterval(W.__khVodWatchTimer);
  } catch (e) {}
  var sig = '';
  function pollOnce() {
    Promise.all([
      jget('/api/vod/refresh').catch(function () { return null; }),
      jget('/api/vod/collect/status').catch(function () { return null; })
    ]).then(function (list) {
      var a = list[0] || {}, b = list[1] || {};
      var cur = [a.lastAt || '', a.lastUpdated || '', a.running ? 1 : 0,
        b.finishedAt || b.lastAt || '', b.added || 0, b.running ? 1 : 0].join('|');
      if (sig && cur !== sig) {
        log('检测到片库变化，立即刷新快照');
        pullNow();
      }
      sig = cur;
    }).catch(function () {});
  }
  W.__khVodWatchTimer = setInterval(pollOnce, 60000);
  setTimeout(pollOnce, 8000);

  /* ============ 2) 追更热集合加速补跑（兼容 1.7.189 服务端每轮 500 部） ============ */
  var CATCH_KEY = 'kh_hotfix_189_catchup_at_v1';
  var CATCH_TTL = 2 * 3600 * 1000;
  var MAX_ROUNDS = 3;
  function catchup() {
    var last = 0;
    try { last = Number(localStorage.getItem(CATCH_KEY) || 0); } catch (e) {}
    if (last && (Date.now() - last < CATCH_TTL)) return;
    try { localStorage.setItem(CATCH_KEY, String(Date.now())); } catch (e2) {}

    jget('/api/vod/refresh').then(function (st) {
      var hotTotal = Number((st && st.hotTotal) || 0);
      var rounds = hotTotal > 0 ? Math.ceil(hotTotal / 500) : 3;
      MAX_ROUNDS = Math.max(2, Math.min(4, rounds));
      log('开始加速补跑追更，计划 ' + MAX_ROUNDS + ' 轮（热集合 ' + hotTotal + ' 部）');
      var done = 0;
      function oneRound() {
        if (done >= MAX_ROUNDS) {
          log('加速补跑完成 ' + done + ' 轮');
          pullNow();
          return;
        }
        jget('/api/vod/refresh').then(function (s) {
          if (s && s.running) { setTimeout(oneRound, 5000); return; }
          done++;
          W.__KH_HOTFIX_189_REFRESH.rounds = done;
          fetch(BASE + '/api/vod/refresh/run', { method: 'POST' }).then(function () {
            var t0 = Date.now();
            function waitDone() {
              setTimeout(function () {
                jget('/api/vod/refresh').then(function (s2) {
                  var running = !!(s2 && s2.running);
                  if (running && Date.now() - t0 < 8 * 60 * 1000) { waitDone(); return; }
                  pullNow();
                  if (Date.now() - t0 < 8 * 60 * 1000) setTimeout(oneRound, 1500);
                }).catch(function () { setTimeout(waitDone, 3000); });
              }, 3000);
            }
            waitDone();
          }).catch(function () { setTimeout(oneRound, 3000); });
        }).catch(function () { setTimeout(oneRound, 5000); });
      }
      setTimeout(oneRound, 2500);
    }).catch(function () {});
  }
  setTimeout(catchup, 10000);
})();