/* Caché de ForestAlert para usarlo sin red tras una visita.
 *
 * Cascarón y datos (mismo origen): primero la red; si no hay, lo guardado. Los datos (data/ y
 * capas/) no van en la precarga porque pueden no existir todavía: la página los guarda en esta
 * misma caché al leerlos (SHELL_CACHE en app.js) y, si el worker ya controla la página, también
 * se guardan aquí al pedirlos. Lo que se sirve guardado por falta de red lleva la cabecera
 * X-ForestAlert-Sin-Red, para que la página avise de que los datos no son de ahora.
 *
 * Teselas del mapa de fondo: se guardan las que se ven, nunca se descargan por adelantado
 * (las normas de uso de OpenStreetMap lo prohíben). Primero la red; con señal débil, si en
 * TILE_WAIT_MS no llega, se muestra la guardada y la nueva la reemplaza al llegar. Solo se
 * guardan respuestas legibles (CORS): las opacas ocupan varios MB de cuota cada una. Hay un
 * tope de TILE_MAX teselas; se borran primero las guardadas hace más tiempo. */
const CACHE = 'forestalert-shell-v2';
const TILE_CACHE = 'forestalert-teselas-v1';
const KEEP = [CACHE, TILE_CACHE];
const TILE_MAX = 2000;
const TILE_TRIM_EVERY = 40;
const TILE_WAIT_MS = 4000;
const TILE_HOST = /^(tile\.openstreetmap\.org|server\.arcgisonline\.com|[a-c]\.tile\.opentopomap\.org|[a-d]\.basemaps\.cartocdn\.com|gibs\.earthdata\.nasa\.gov)$/;
const OFFLINE_HEADER = 'X-ForestAlert-Sin-Red';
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
    keys.filter((key) => !KEEP.includes(key)).map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    event.respondWith(sameOrigin(req));
  } else if (url.protocol === 'https:' && TILE_HOST.test(url.hostname)) {
    event.respondWith(tile(event));
  }
});

async function sameOrigin(req) {
  const cache = await caches.open(CACHE);
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok && fresh.type === 'basic') cache.put(req, fresh.clone());
    return fresh;
  } catch (err) {
    const cached = await cache.match(req, { ignoreSearch: true })
      || (req.mode === 'navigate' ? await cache.match('./index.html') : null);
    if (!cached) throw err;
    const headers = new Headers(cached.headers);
    headers.set(OFFLINE_HEADER, '1');
    return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
  }
}

// Servidores que no permiten leer sus teselas (sin CORS): no se vuelve a intentar mientras el
// worker siga vivo, para no pedir dos veces cada tesela.
const noCors = new Set();
let puts = 0;

async function fetchTile(req) {
  const host = new URL(req.url).hostname;
  if (!noCors.has(host)) {
    try {
      return await fetch(req.url, { mode: 'cors', credentials: 'omit' });
    } catch (err) {
      if (self.navigator && self.navigator.onLine === false) throw err; // sin red: no es cosa del servidor
      noCors.add(host);
    }
  }
  return fetch(req);
}

async function trimTiles(cache) {
  const keys = await cache.keys(); // en orden de guardado: las primeras son las más antiguas
  const extra = keys.length - TILE_MAX;
  for (let i = 0; i < extra; i += 1) await cache.delete(keys[i]);
}

async function tile(event) {
  const req = event.request;
  const cache = await caches.open(TILE_CACHE);
  const network = fetchTile(req).then(async (res) => {
    if (res && res.ok && res.type === 'cors') {
      try {
        await cache.put(req.url, res.clone());
        puts += 1;
        if (puts % TILE_TRIM_EVERY === 0) await trimTiles(cache);
      } catch (e) { /* cuota llena o caché no disponible: la tesela se muestra igual */ }
    }
    return res;
  });
  const cached = await cache.match(req.url);
  if (!cached) return network;
  // Que la tesela nueva se guarde aunque ya se haya mostrado la vieja.
  try { event.waitUntil(network.catch(() => null)); } catch (e) { /* evento ya cerrado */ }
  const quick = await Promise.race([
    network.catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), TILE_WAIT_MS)),
  ]);
  return quick && quick.ok ? quick : cached;
}
