// 網頁本身（html、js、css）每次都先攞最新版本，冇網絡先用手機入面嘅版本；
// 車站資料、地圖程式、圖示先用手機入面嘅版本，同時喺背景更新。到站時間永遠直接攞最新。
const C = 'kuai-v13';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'data.json', 'manifest.webmanifest', 'icon-192.png', 'lib/leaflet.js', 'lib/leaflet.css'];
const FRESH = /\/(index\.html|app\.js|style\.css|manifest\.webmanifest)?$|\.(html|js|css)$/;
self.addEventListener('install', (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  const isLib = u.pathname.includes('/lib/');
  if (!isLib && (e.request.mode === 'navigate' || FRESH.test(u.pathname))) {
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => {
      if (r.ok) { const cl = r.clone(); caches.open(C).then((c) => c.put(e.request, cl)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })));
    return;
  }
  e.respondWith(caches.open(C).then(async (c) => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
