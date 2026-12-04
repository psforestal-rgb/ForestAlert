/* Caché del cascarón de ForestAlert para abrirlo sin red tras una visita.
 * Los datos (data/ y capas/) no van en la precarga: pueden no existir todavía.
 * La página los guarda en esta misma caché al leerlos (SHELL_CACHE en app.js)
 * y, si el worker ya controla la página, también se guardan aquí al pedirlos. */
const CACHE = 'forestalert-shell-v2';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './verificacion.js',
  './supabase-config.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './vendor/leaflet.css',
  './vendor/leaflet.js',
  './vendor/js-yaml.min.js',
  './vendor/images/layers.png',
  './vendor/images/layers-2x.png',
  './vendor/images/marker-icon.png',
  './vendor/images/marker-icon-2x.png',
  './vendor/images/marker-shadow.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok && fresh.type === 'basic') cache.put(req, fresh.clone());
      return fresh;
    } catch (err) {
      const cached = await cache.match(req, { ignoreSearch: true })
        || (req.mode === 'navigate' ? await cache.match('./index.html') : null);
      if (cached) return cached;
      throw err;
    }
  })());
});
