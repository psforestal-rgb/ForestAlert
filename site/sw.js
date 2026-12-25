/* Caché de ForestAlert para usarlo sin red tras una visita.
 *
 * Versión nueva: al cambiar CACHE (y SHELL_CACHE en app.js) el navegador instala este worker,
 * que toma el control en el acto (skipWaiting + clients.claim). La página pregunta por él al
 * volver a la vista y cada 30 minutos, y se recarga sola cuando no corta nada (actualizacion.js).
 *
 * Cascarón y datos (mismo origen): primero la red, revalidando la copia HTTP (cache: no-cache)
 * para que tras una publicación no se mezcle un app.js viejo con datos nuevos; si no hay red, lo
 * guardado; con señal débil, si la red tarda más de SAME_WAIT_MS y hay copia guardada, la copia,
 * y la descarga sigue para dejar guardada la nueva. Los datos (data/ y capas/) no van en la
 * precarga porque pueden no existir todavía: la página los guarda en esta misma caché al leerlos
 * (SHELL_CACHE en app.js) y, si el worker ya controla la página, también se guardan aquí al
 * pedirlos. Lo servido guardado lleva la cabecera X-ForestAlert-Sin-Red ('1' sin red, 'lento'
 * con señal débil), para que la página avise de que los datos no son de ahora.
 *
 * Teselas del mapa de fondo: se guardan las que se ven, nunca se descargan por adelantado
 * (las normas de uso de OpenStreetMap lo prohíben). Primero la red; con señal débil, si en
 * TILE_WAIT_MS no llega, se muestra la guardada y la nueva la reemplaza al llegar. Solo se
 * guardan respuestas legibles (CORS): las opacas ocupan varios MB de cuota cada una. Hay un
 * tope de TILE_MAX teselas; se borran primero las guardadas hace más tiempo (se recorta en la
 * primera tesela que guarda el worker y luego cada TILE_TRIM_EVERY). */
const CACHE = 'forestalert-shell-v23';
const TILE_CACHE = 'forestalert-teselas-v1';
const KEEP = [CACHE, TILE_CACHE];
const TILE_MAX = 2000;
const TILE_TRIM_EVERY = 40;
const TILE_WAIT_MS = 4000;
const SAME_WAIT_MS = 8000;
// Un servidor de teselas se da por «sin CORS» cuando NO_CORS_AFTER veces seguidas falla la
// petición CORS y en cambio la normal funciona (un corte de señal hace fallar las dos).
const NO_CORS_AFTER = 2;
const TILE_HOST = /^(tile\.openstreetmap\.org|server\.arcgisonline\.com|[a-c]\.tile\.opentopomap\.org|gibs\.earthdata\.nasa\.gov)$/;
const OFFLINE_HEADER = 'X-ForestAlert-Sin-Red';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './verificacion.js',
  './navegacion.js',
  './filtros.js',
  './mapa.js',
  './superficie.js',
  './cercano.js',
  './ubicacion.js',
  './actualizacion.js',
  './rayosriesgo.js',
  './riesgozona.js',
  './hls.js',
  './reincidencia.js',
  './requerimientos.js',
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
  // cache: 'reload': la precarga baja cada archivo del servidor, no la copia HTTP del navegador
  // (GitHub Pages la deja vigente 10 minutos), para no guardar un archivo de la versión anterior.
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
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
    event.respondWith(sameOrigin(event));
  } else if (url.protocol === 'https:' && TILE_HOST.test(url.hostname)) {
    event.respondWith(tile(event));
  }
});

function marked(cached, why) {
  const headers = new Headers(cached.headers);
  headers.set(OFFLINE_HEADER, why);
  return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
}

async function sameOrigin(event) {
  const req = event.request;
  const cache = await caches.open(CACHE);
  // Una navegación no admite opciones nuevas; el resto revalida su copia HTTP.
  const network = (req.mode === 'navigate' ? fetch(req) : fetch(req, { cache: 'no-cache' })).then((fresh) => {
    if (fresh && fresh.ok && fresh.type === 'basic') {
      return cache.put(req, fresh.clone()).catch(() => {}).then(() => fresh);
    }
    return fresh;
  });
  const cachedP = cache.match(req, { ignoreSearch: true })
    .then((c) => c || (req.mode === 'navigate' ? cache.match('./index.html') : null));
  const slow = new Promise((resolve) => setTimeout(() => resolve('lento'), SAME_WAIT_MS));
  const first = await Promise.race([network.then((r) => ({ r }), (e) => ({ e })), slow]);
  if (first !== 'lento') {
    if (first.r) return first.r;
    const cached = await cachedP;
    if (!cached) throw first.e;
    return marked(cached, '1');
  }
  const cached = await cachedP;
  if (!cached) return network; // nada guardado: se espera a la red
  try { event.waitUntil(network.catch(() => null)); } catch (e) { /* evento ya cerrado */ }
  return marked(cached, 'lento');
}

// Servidores que no permiten leer sus teselas (sin CORS): mientras el worker siga vivo se piden
// directamente sin CORS, para no pedir dos veces cada tesela. Solo se marca un servidor cuando,
// varias veces seguidas, falla la petición CORS y funciona la normal: un corte de señal hace
// fallar las dos y no lo marca.
const noCors = new Set();
const corsMisses = new Map();
let puts = 0;

async function fetchTile(req) {
  const host = new URL(req.url).hostname;
  if (noCors.has(host)) return fetch(req);
  try {
    const res = await fetch(req.url, { mode: 'cors', credentials: 'omit' });
    corsMisses.delete(host);
    return res;
  } catch (corsErr) {
    const res = await fetch(req); // si también falla, es la red: se propaga el error
    const misses = (corsMisses.get(host) || 0) + 1;
    corsMisses.set(host, misses);
    if (misses >= NO_CORS_AFTER) noCors.add(host);
    return res;
  }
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
        if (puts === 1 || puts % TILE_TRIM_EVERY === 0) await trimTiles(cache);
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
  // Una respuesta opaca (servidor sin CORS) no deja ver su estado: se da por buena.
  return quick && (quick.ok || quick.type === 'opaque') ? quick : cached;
}
