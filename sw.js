// 離線殼：網頁同車站資料先用手機入面嘅版本，同時喺背景更新；到站時間永遠直接攞最新
const C = 'kuai-v8';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'data.json', 'manifest.webmanifest', 'icon-192.png', 'lib/leaflet.js', 'lib/leaflet.css'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  e.respondWith(caches.open(C).then(async (c) => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
