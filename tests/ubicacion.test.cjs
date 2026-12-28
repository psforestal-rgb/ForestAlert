// Pruebas de site/ubicacion.js (modos del botón «Mi ubicación», textos de error y umbrales).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const U = require('../site/ubicacion.js');

const root = path.join(__dirname, '..');

test('modos: tocar enciende o vuelve a centrar, nunca apaga; arrastrar deja de seguir', () => {
  assert.equal(U.nextMode('off', 'tap'), 'follow');
  assert.equal(U.nextMode('follow', 'tap'), 'follow');
  assert.equal(U.nextMode('show', 'tap'), 'follow');
  assert.equal(U.nextMode('follow', 'drag'), 'show');
  assert.equal(U.nextMode('show', 'drag'), 'show');
  assert.equal(U.nextMode('off', 'drag'), 'off');
  for (const m of ['off', 'follow', 'show']) {
    assert.equal(U.nextMode(m, 'denied'), 'off');
    assert.equal(U.nextMode(m, 'stop'), 'off');
    assert.equal(U.nextMode(m, 'otro'), m);
  }
  assert.equal(U.nextMode(undefined, 'tap'), 'follow');
});

test('sin https o sin geolocalización: motivo claro; con ambos, nada', () => {
  assert.match(U.unsupportedText({ secure: false, hasGeo: true }), /https:\/\//);
  assert.match(U.unsupportedText({ secure: true, hasGeo: false }), /no puede dar la ubicación/);
  assert.equal(U.unsupportedText({ secure: true, hasGeo: true }), '');
  // Navegador que no informa isSecureContext: no se bloquea por eso.
  assert.equal(U.unsupportedText({ hasGeo: true }), '');
});

test('errores: solo el permiso denegado apaga; sin GPS y tiempo agotado siguen intentando', () => {
  const d = U.errorInfo(1);
  assert.equal(d.stop, true);
  assert.match(d.texto, /Permiso de ubicación denegado/);
  assert.match(d.texto, /Permisos › Ubicación › Permitir/);
  const u = U.errorInfo(2);
  assert.equal(u.stop, false);
  assert.match(u.texto, /GPS/);
  assert.match(u.texto, /sigue intentando/);
  const t = U.errorInfo(3);
  assert.equal(t.stop, false);
  assert.match(t.texto, /sin señal GPS/);
  assert.equal(U.errorInfo(99).stop, false);
  assert.equal(U.errorInfo(undefined).stop, false);
});

test('precisión: texto y advertencias', () => {
  assert.equal(U.accuracyText(12.4), '±12 m');
  assert.equal(U.accuracyText(999), '±999 m');
  assert.equal(U.accuracyText(1450), '±1,5 km');
  assert.equal(U.accuracyText(null), 'precisión desconocida');
  assert.equal(U.accuracyNote(15), '');
  assert.equal(U.accuracyNote(100), '');
  assert.equal(U.accuracyNote(250), 'precisión moderada');
  assert.match(U.accuracyNote(2500), /por red, no por GPS/);
  assert.equal(U.accuracyNote(undefined), '');
});

test('posición vieja tras 60 s y edad legible', () => {
  const now = 1_000_000;
  assert.equal(U.isStale(now - 59_000, now), false);
  assert.equal(U.isStale(now - 61_000, now), true);
  assert.equal(U.isStale(undefined, now), true);
  assert.equal(U.isStale(now - 5000, now, 3000), true);
  assert.equal(U.ageText(now - 4_000, now), 'hace 4 s');
  assert.equal(U.ageText(now - 180_000, now), 'hace 3 min');
  assert.equal(U.ageText(now - 2 * 3600_000, now), 'hace 2 h');
  assert.equal(U.ageText(now + 5000, now), 'hace 0 s');
});

test('listas: se rehacen con la primera posición, al moverse 100 m o cada 2 min', () => {
  const a = { lat: 9.65, lon: -83.8, t: 0 };
  assert.equal(U.shouldRefreshLists(null, a), true);
  assert.equal(U.shouldRefreshLists(a, null), false);
  // ~55 m al norte, 30 s después: no.
  assert.equal(U.shouldRefreshLists(a, { lat: 9.6505, lon: -83.8, t: 30_000 }), false);
  // ~111 m al norte: sí.
  assert.equal(U.shouldRefreshLists(a, { lat: 9.651, lon: -83.8, t: 30_000 }), true);
  // Quieto pero 2 min después: sí.
  assert.equal(U.shouldRefreshLists(a, { lat: 9.65, lon: -83.8, t: 120_000 }), true);
});

test('seguir: el mapa solo se mueve si el punto se aleja más de 40 px del centro', () => {
  assert.equal(U.shouldPan(20, 30), false);
  assert.equal(U.shouldPan(30, 30), true);
  assert.equal(U.shouldPan(5, 5, 4), true);
});

test('coordenadas con 5 decimales', () => {
  assert.equal(U.latLonText(9.654312, -83.801219), '9.65431, -83.80122');
});

test('la página carga ubicacion.js antes de app.js y el worker lo guarda', () => {
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const iU = html.indexOf('<script src="ubicacion.js"></script>');
  assert.ok(iU > 0);
  assert.ok(iU < html.indexOf('<script src="app.js"></script>'));
  assert.ok(sw.includes("'./ubicacion.js'"));
  // Sigue la posición (no una sola lectura) y apaga el seguimiento al apagar el botón.
  assert.ok(app.includes('navigator.geolocation.watchPosition(locOnFix, locOnError, UB.WATCH_OPTIONS)'));
  assert.ok(app.includes('navigator.geolocation.clearWatch(LOC.watch)'));
});

test('la ubicación se enciende sola al abrir, salvo con el permiso negado, y la navegación no dibuja otro punto', () => {
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  assert.ok(app.includes('    locAutoStart();\n'), 'se llama al iniciar');
  const fn = app.slice(app.indexOf('async function locAutoStart()'), app.indexOf('async function locAutoStart()') + 1400);
  assert.ok(fn.includes("st.state === 'denied'"), 'no insiste con el permiso negado');
  assert.ok(!app.includes('prefs.locOn'), 'ya no depende de haberla dejado encendida');
  assert.ok(!app.includes("toast('Ubicación apagada.')"), 'el botón no la apaga');
  assert.ok(app.includes('const ownDot = !(LOC.watch !== null && LOC.marker && map.hasLayer(LOC.marker));'));
});
