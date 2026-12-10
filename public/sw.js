// Shell is cached under '/' (not /index.html: Vercel cleanUrls redirects it, and redirected responses break navigations).
// Offline support: app shell + static assets are cached; /api/ (AI) always goes to the network.
// shortcut: old hashed assets stay in the cache until CACHE is bumped; bump it if storage ever matters.
const CACHE = 'so-tu-vung-v1';
const CORE = ['/', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(CORE);
      // Precache the hashed JS/CSS the current index.html points to, so the first visit already works offline.
      const html = await (await cache.match('/')).text();
      const assets = [...new Set(html.match(/\/assets\/[^"'\s)]+/g) || [])];
      await cache.addAll(assets);
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/__/')) return;

  if (request.mode === 'navigate') {
    // Network-first for pages so new deploys show up; fall back to the cached shell offline.
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // Cache-first for static files (hashed assets, sounds, icons).
  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ||
        fetch(request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(request, copy));
          }
          return res;
        })
    )
  );
});
