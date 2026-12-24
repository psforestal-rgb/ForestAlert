// Pruebas de site/actualizacion.js (que el mapa abierto se ponga al día solo): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const U = require('../site/actualizacion.js');

const root = path.join(__dirname, '..');
const leer = (f) => fs.readFileSync(path.join(root, 'site', f), 'utf8');

test('recargar solo si no se corta nada', () => {
  assert.equal(U.canReload({}), true);
  assert.equal(U.canReload(undefined), true);
  for (const k of ['navigating', 'modalOpen', 'typing', 'refreshing']) {
    assert.equal(U.canReload({ [k]: true }), false, k);
  }
});

test('versión nueva: sola al abrir o al volver a la vista; con la página en uso, no', () => {
  const now = 1_000_000;
  assert.equal(U.shouldAutoReload({ now, shownAt: now - 5000 }), true);
  assert.equal(U.shouldAutoReload({ now, shownAt: now - U.RECENT_SHOWN_MS + 1 }), true);
  assert.equal(U.shouldAutoReload({ now, shownAt: now - U.RECENT_SHOWN_MS }), false);
  assert.equal(U.shouldAutoReload({ now, shownAt: now - 10 * 60 * 1000 }), false, 'en uso: botón Actualizar');
  assert.equal(U.shouldAutoReload({ now, shownAt: now - 10 * 60 * 1000, hidden: true }), true, 'en segundo plano');
  assert.equal(U.shouldAutoReload({ now, shownAt: now - 1000, navigating: true }), false);
  assert.equal(U.shouldAutoReload({ now, shownAt: now - 1000, modalOpen: true }), false);
  assert.equal(U.shouldAutoReload({ now, shownAt: now - 1000, hidden: true, typing: true }), false);
  assert.equal(U.shouldAutoReload({ now, shownAt: now + 5000 }), false, 'reloj hacia atrás');
  assert.equal(U.shouldAutoReload(null), false);
});

test('cuándo preguntar por versión nueva y cuándo releer los datos', () => {
  const now = 5_000_000;
  assert.equal(U.shouldCheck(NaN, now), true);
  assert.equal(U.shouldCheck(now - 30 * 1000, now), false);
  assert.equal(U.shouldCheck(now - U.CHECK_MIN_MS, now), true);
  assert.equal(U.shouldCheck(now + 1000, now), true, 'reloj cambiado');
  assert.equal(U.shouldReloadData(NaN, now), true);
  assert.equal(U.shouldReloadData(now - 20 * 1000, now), false);
  assert.equal(U.shouldReloadData(now - U.RESUME_DATA_MS, now), true);
  assert.ok(U.CHECK_MS >= U.CHECK_MIN_MS);
});

test('aviso de datos atrasados: más de 2 h (se generan cada hora)', () => {
  assert.equal(U.STALE_HOURS, 2);
  assert.equal(U.staleNote(1.2, true), null);
  assert.equal(U.staleNote(2, true), null);
  assert.equal(U.staleNote(NaN, true), null);
  assert.equal(U.staleNote(Infinity, true), null);
  assert.match(U.staleNote(3.4, true), /^Datos de hace 3 h: la actualización de cada hora se atrasó\. Toque 🔄/);
  assert.match(U.staleNote(7.6, false), /^Los datos tienen 8 h: no llegó la actualización de cada hora\./);
  assert.match(U.staleNote(60, true), /hace 3 días/);
  assert.equal(U.isStale(2.1), true);
  assert.equal(U.isStale(1.9), false);
});

test('vista guardada antes de recargar: se repone solo en el minuto siguiente', () => {
  const now = 2_000_000;
  const t = U.snapshot({ lat: 9.6, lon: -83.8, zoom: 12 }, 'follow', now);
  assert.deepEqual(U.readSnapshot(t, now + 3000), { view: { lat: 9.6, lon: -83.8, zoom: 12 }, loc: 'follow' });
  assert.equal(U.readSnapshot(t, now + U.SNAPSHOT_MS + 1), null, 'vieja');
  assert.equal(U.readSnapshot(t, now - 1), null);
  assert.deepEqual(U.readSnapshot(U.snapshot(null, 'off', now), now), {});
  assert.deepEqual(U.readSnapshot(U.snapshot({ lat: NaN, lon: 1, zoom: 3 }, 'show', now), now), { loc: 'show' });
  assert.deepEqual(U.readSnapshot(JSON.stringify({ t: now, lat: 200, lon: 0, zoom: 5 }), now), {});
  assert.equal(U.readSnapshot('{no es json', now), null);
  assert.equal(U.readSnapshot('', now), null);
  assert.equal(U.readSnapshot(null, now), null);
});

test('la página carga actualizacion.js antes de app.js y el worker lo guarda', () => {
  const html = leer('index.html');
  const sw = leer('sw.js');
  const app = leer('app.js');
  assert.ok(html.indexOf('src="actualizacion.js"') > 0);
  assert.ok(html.indexOf('src="actualizacion.js"') < html.indexOf('src="app.js"'));
  assert.ok(sw.includes("'./actualizacion.js'"));
  // Todo script local de index.html está en la precarga del worker (sin red, la página funciona).
  for (const m of html.matchAll(/<script src="([^"]+)"/g)) {
    assert.ok(sw.includes(`'./${m[1]}'`), `${m[1]} en SHELL de sw.js`);
  }
  // La precarga baja del servidor, no la copia HTTP, y el worker nuevo toma el control en el acto.
  assert.match(sw, /cache: 'reload'/);
  assert.match(sw, /skipWaiting\(\)/);
  assert.match(sw, /clients\.claim\(\)/);
  // La página pregunta por versión nueva al volver a la vista y vuelve a leer los datos.
  assert.match(app, /addEventListener\('visibilitychange'[^\n]*onShown\(\)/);
  assert.match(app, /swReg\.update\(\)/);
  assert.match(app, /updateViaCache: 'none'/);
});
