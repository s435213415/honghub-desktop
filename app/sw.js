/* 鸿汇影 Service Worker（1.7.166）
   目标：装到桌面/主屏后断网也能打开壳；片库、封面、接口一律不走缓存，保证内容新鲜。
   策略：壳文件 stale-while-revalidate，其它 GET 直连网络，失败不做兜底（避免把错误页缓存住）。 */
const VER = 'kh-shell-1.7.166';
const SHELL = [
  './', './index.html',
  './kh-app.js', './kh-core.js', './kh-config.js', './kh-player.js',
  './kh-165.js', './kh-admin.js', './kh-src.js', './kh-onboard.js',
  './kh-extras.js', './kh-theme.js', './kh-pref.js', './kh-qr.js',
  './manifest.webmanifest', './favicon.ico'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VER).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VER).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isShell(url) {
  if (url.origin !== self.location.origin) return false;
  const p = url.pathname;
  if (/^\/(api|vod-page\.json|vod-item\.json|vod-seed\.jsonl|cover|dl|health)/.test(p)) return false;
  if (/^\/sw\.js$/.test(p)) return false;
  return /\.(?:html|js|css|json|webmanifest|ico|png|svg|woff2?)$/i.test(p) || p === '/' ;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!isShell(url)) return;                 /* 交回网络，缓存不参与 */
  e.respondWith(
    caches.open(VER).then((c) =>
      c.match(req, { ignoreSearch: true }).then((hit) => {
        const net = fetch(req).then((res) => {
          if (res && res.ok) c.put(req, res.clone());
          return res;
        }).catch(() => hit);
        return hit || net;
      })
    )
  );
});