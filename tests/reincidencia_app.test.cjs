// Pruebas del bloque «reincidencia» de site/app.js (ventana del punto, del foco, tarjeta y radio
// en Ajustes), con dobles de prueba en lugar de la página y el mapa: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const R = require('../site/reincidencia.js');

const src = fs.readFileSync(path.join(__dirname, '..', 'site', 'app.js'), 'utf8');
const a = src.indexOf('  // ---------------------------------------------------------- reincidencia');
const b = src.indexOf('  // ------------------------------------------------------------- incendios');
if (a < 0 || b < 0 || b < a) throw new Error('bloque no encontrado');
const block = src.slice(a, b);

const M_PER_DEG = (Math.PI / 180) * 6371008.8;
const LAT = 10.5;
const LON = -85.4;
const north = (m) => LAT + m / M_PER_DEG;

function register(rows, extra) {
  const dias = [...new Set(rows.map((r) => r[2]))].sort();
  return Object.assign({
    version: 1,
    generado: '2026-12-10T18:00Z',
    campos: ['lat', 'lon', 'min', 'dia', 'producto'],
    dias,
    productos: ['VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT', 'MODIS_NRT'],
    inicio: '2026-09-01',
    retencion_dias: 365,
    recortado: false,
    zona_horaria: 'America/Costa_Rica',
    // [lat, lon, día, minuto UTC?, índice de producto?]
    filas: rows.map(([lat, lon, dia, min, pi], i) => [lat, lon, min === undefined ? 29000000 + i : min, dias.indexOf(dia), pi || 0]),
  }, extra || {});
}

// Elemento mínimo del DOM.
function el(props) { return Object.assign({ hidden: false, textContent: '', value: '', listeners: {}, addEventListener(t, f) { this.listeners[t] = f; }, scrollIntoView() {} }, props || {}); }

function make(opts) {
  opts = opts || {};
  const els = {
    '#reinc-radio': el(), '#reinc-info': el(), '#reinc-error': el({ hidden: true }),
    '#reinc-box': el(), '#reinc-reset': el(), '#menu-reinc': el(),
  };
  const log = { fetched: [], fires: 0, closed: 0 };
  const ctx = {
    window: { ForestAlertReincidencia: opts.noModule ? undefined : R },
    document: { activeElement: null },
    prefs: Object.assign({ reincM: 200 }, opts.prefs || {}),
    savePrefs: () => { log.saved = (log.saved || 0) + 1; },
    $: (s) => els[s] || null,
    esc: (s) => String(s),
    cnt: (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`,
    fmtDayY: (d) => (d ? d.split('-').reverse().join('/') : 's/d'),
    fmtWhen: (iso) => String(iso).slice(11, 16), // «HH:MM» UTC en las pruebas
    localDate: (iso) => String(iso).slice(0, 10), // las pruebas usan fechas UTC del mismo día local
    LIVE: opts.live === undefined ? { historial: { registro: { archivo: 'data/historial/registro.json' } } } : opts.live,
    DATA: opts.data || null,
    fetchJson: async (url) => {
      log.fetched.push(url);
      if (opts.fetchError) throw new Error('HTTP 404');
      return opts.reg;
    },
    renderFires: () => { log.fires += 1; },
    map: { closePopup: () => { log.closed += 1; } },
    closeDetail: () => {},
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${block}
this.api = { reincHtml, focoReincHtml, reincCardHtml, loadRegistro, bindReincEvents, reincRadius, renderReincInfo,
  state: () => ({ REG, regState }) };`, ctx);
  return { ctx, els, log, api: ctx.api };
}

const ROWS = [
  [north(120), LON, '2026-10-01'],
  [north(150), LON, '2026-10-01'],
  [north(150), LON, '2026-11-15'],
  [north(260), LON, '2026-11-20'], // fuera de 200 m, dentro de 300 m
  [LAT, LON, '2026-12-10'], // el propio día
];
const P = { lat: LAT, lon: LON, fecha: '2026-12-10T08:00Z', foco: 0 };

test('antes de cargar el registro la ventana dice que está cargando', () => {
  const t = make({ reg: register(ROWS) });
  assert.match(t.api.reincHtml(P), /cargando el registro/);
});

test('ventana del punto: días anteriores distintos, detecciones y último día', async () => {
  const t = make({ reg: register(ROWS), data: { incendios: { puntos: [P] } } });
  await t.api.loadRegistro();
  assert.deepEqual(t.log.fetched, ['data/historial/registro.json']);
  assert.equal(t.log.fires, 1, 'vuelve a dibujar los focos al llegar el registro');
  const html = t.api.reincHtml(P);
  assert.match(html, /≤ 200 m/);
  assert.match(html, /<b>2 días anteriores<\/b> con focos de calor desde el 01\/09\/2026/);
  assert.match(html, /3 detecciones; el último, 15\/11\/2026/);
});

test('sin focos anteriores dice 0, y sin cobertura previa lo explica', async () => {
  const t = make({ reg: register(ROWS, { inicio: '2026-12-10' }) });
  await t.api.loadRegistro();
  assert.match(t.api.reincHtml(P), /el registro empieza el 10\/12\/2026; todavía no hay días anteriores/);
  const t2 = make({ reg: register([[LAT, LON, '2026-12-10']]) });
  await t2.api.loadRegistro();
  assert.match(t2.api.reincHtml(P), /<b>0<\/b>, ningún foco de calor en días anteriores desde el 01\/09\/2026/);
  assert.match(t2.api.reincHtml({ lat: LAT, lon: LON, fecha: null }), /detección sin fecha/);
});

test('sin registro publicado: lo dice en la ventana y en Ajustes', async () => {
  const t = make({ fetchError: true });
  await t.api.loadRegistro();
  assert.equal(t.api.state().regState, 'error');
  assert.match(t.api.reincHtml(P), /sin registro disponible/);
  assert.match(t.els['#reinc-info'].textContent, /aún no está publicado/);
  assert.equal(t.api.reincCardHtml({ id: 0 }), '');
});

test('ruta del registro: solo la de data/historial; otra cosa usa la predeterminada', async () => {
  const t = make({ reg: register(ROWS), live: { historial: { registro: { archivo: 'https://otro.sitio/x.json' } } } });
  await t.api.loadRegistro();
  assert.deepEqual(t.log.fetched, ['data/historial/registro.json']);
  const t2 = make({ reg: register(ROWS), live: null });
  await t2.api.loadRegistro();
  assert.deepEqual(t2.log.fetched, ['data/historial/registro.json']);
});

test('un registro más viejo no reemplaza al cargado', async () => {
  const t = make({ reg: register(ROWS) });
  await t.api.loadRegistro();
  const older = register([[LAT, LON, '2026-12-01']], { generado: '2026-12-09T00:00Z' });
  vm.runInContext('fetchJson = async () => this.__reg;', t.ctx);
  t.ctx.__reg = older;
  await t.api.loadRegistro();
  assert.equal(t.api.state().REG.filas.length, ROWS.length);
});

test('foco: muestra el máximo de sus detecciones y la tarjeta solo si hay reincidencia', async () => {
  const other = { lat: north(5000), lon: LON, fecha: '2026-12-10T09:00Z', foco: 0 }; // lejos de todo
  const t = make({ reg: register(ROWS), data: { incendios: { puntos: [P, other, { lat: LAT, lon: LON, fecha: '2026-12-10T08:00Z', foco: 1 }] } } });
  await t.api.loadRegistro();
  assert.match(t.api.focoReincHtml({ id: 0 }), /hasta <b>2 días anteriores<\/b>.*el último, 15\/11\/2026/);
  assert.match(t.api.reincCardHtml({ id: 0 }), /2 días anteriores con focos a ≤ 200 m/);
  const t2 = make({ reg: register([[LAT, LON, '2026-12-10']]), data: { incendios: { puntos: [P] } } });
  await t2.api.loadRegistro();
  assert.match(t2.api.focoReincHtml({ id: 0 }), /<b>0<\/b> en todas sus detecciones, desde el 01\/09\/2026/);
  assert.equal(t2.api.reincCardHtml({ id: 0 }), '');
});

test('cambiar el radio en Ajustes recalcula al momento y se guarda', async () => {
  const t = make({ reg: register(ROWS), data: { incendios: { puntos: [P] } } });
  t.api.bindReincEvents();
  await t.api.loadRegistro();
  const input = t.els['#reinc-radio'];
  assert.equal(input.value, '200');
  input.value = '300';
  input.listeners.input();
  assert.equal(t.ctx.prefs.reincM, 300);
  assert.ok(t.log.saved >= 1, 'guarda la preferencia');
  assert.ok(t.log.fires >= 2 && t.log.closed >= 1, 'vuelve a dibujar y cierra la ventana abierta');
  assert.match(t.api.reincHtml(P), /≤ 300 m\): <b>3 días anteriores<\/b>.*4 detecciones; el último, 20\/11\/2026/);
  // Volver a 200 m
  t.els['#reinc-reset'].listeners.click();
  assert.equal(t.ctx.prefs.reincM, 200);
  assert.match(t.api.reincHtml(P), /<b>2 días anteriores<\/b>/);
});

test('un radio no válido no se aplica: al terminar avisa y repone el anterior', async () => {
  const t = make({ reg: register(ROWS) });
  t.api.bindReincEvents();
  await t.api.loadRegistro();
  const input = t.els['#reinc-radio'];
  input.value = '3'; // camino de «300»: mientras se escribe no avisa
  input.listeners.input();
  assert.equal(t.ctx.prefs.reincM, 200);
  assert.equal(t.els['#reinc-error'].hidden, true);
  input.listeners.change();
  assert.equal(t.els['#reinc-error'].hidden, false);
  assert.match(t.els['#reinc-error'].textContent, /entre 50 y 5000.*Se sigue usando 200 m/);
  assert.equal(input.value, '200');
  input.value = '450,5';
  input.listeners.change();
  assert.equal(t.ctx.prefs.reincM, 451);
  assert.equal(input.value, '451');
  assert.equal(t.els['#reinc-error'].hidden, true);
});

test('preferencia guardada no válida: se usa 200 m', () => {
  const t = make({ prefs: { reincM: 'x' } });
  assert.equal(t.api.reincRadius(), 200);
  const t2 = make({ prefs: { reincM: 99999 } });
  assert.equal(t2.api.reincRadius(), 200);
});

test('sin el módulo de reincidencia no se muestra nada y se oculta el ajuste', () => {
  const t = make({ noModule: true });
  assert.equal(t.api.reincHtml(P), '');
  assert.equal(t.api.focoReincHtml({ id: 0 }), '');
  t.api.renderReincInfo();
  assert.equal(t.els['#reinc-box'].hidden, true);
  assert.equal(t.els['#menu-reinc'].hidden, true);
});

// ------------------------------------------------------------------ actividad en 24 h
const R_MIN = (iso) => R.isoMinutes(iso);
const Q = { lat: LAT, lon: LON, fecha: '2026-12-10T19:30Z', foco: 0, producto: 'VIIRS_NOAA20_NRT' };
const ACT_ROWS = [
  [LAT, LON, '2026-12-10', R_MIN('2026-12-10T19:30Z'), 0], // la propia
  [north(100), LON, '2026-12-10', R_MIN('2026-12-10T18:40Z'), 1], // NOAA-21, 50 min antes
  [north(100), LON, '2026-12-10', R_MIN('2026-12-10T07:30Z'), 0], // madrugada
  [north(400), LON, '2026-12-10', R_MIN('2026-12-10T12:00Z'), 2], // fuera de 200 m
  [LAT, LON, '2026-12-09', R_MIN('2026-12-09T19:00Z'), 0], // más de 24 h antes
];

test('ventana del punto: pasadas en las 24 h hasta la detección, con primera y última hora', async () => {
  const t = make({ reg: register(ACT_ROWS), data: { incendios: { puntos: [Q] } } });
  await t.api.loadRegistro();
  const html = t.api.reincHtml(Q);
  assert.match(html, /🛰️ <b>Actividad en 24 h<\/b> \(≤ 200 m, hasta esta detección\): <b>3 pasadas<\/b> de satélite con foco de calor \(3 detecciones\), de 07:30 a 19:30/);
  // Con 500 m entra la detección MODIS de las 12:00.
  t.ctx.prefs.reincM = 500;
  assert.match(t.api.reincHtml(Q), /<b>4 pasadas<\/b>.*\(4 detecciones\), de 07:30 a 19:30/);
});

test('una sola pasada lo dice, y sin fecha no hay actividad', async () => {
  const t = make({ reg: register([[LAT, LON, '2026-12-01', R_MIN('2026-12-01T19:30Z')]]) });
  await t.api.loadRegistro();
  assert.match(t.api.reincHtml(Q), /<b>1 pasada<\/b> de satélite con foco de calor \(1 detección, 19:30\); ninguna otra en las 24 h previas/);
  assert.match(t.api.reincHtml({ lat: LAT, lon: LON, fecha: null }), /Actividad en 24 h.*s\/d \(detección sin fecha\)/);
});

test('foco: actividad hasta su última detección; la tarjeta la muestra solo con más de una pasada', async () => {
  const early = { lat: north(100), lon: LON, fecha: '2026-12-10T07:30Z', foco: 0, producto: 'VIIRS_NOAA20_NRT' };
  const t = make({ reg: register(ACT_ROWS), data: { incendios: { puntos: [early, Q] } } });
  await t.api.loadRegistro();
  assert.match(t.api.focoReincHtml({ id: 0 }), /hasta su última detección\): <b>3 pasadas<\/b>.*de 07:30 a 19:30/);
  assert.match(t.api.reincCardHtml({ id: 0 }), /🛰️ 3 pasadas con foco en 24 h, de 07:30 a 19:30/);
  const t2 = make({ reg: register([[LAT, LON, '2026-12-10', R_MIN('2026-12-10T19:30Z')]]), data: { incendios: { puntos: [Q] } } });
  await t2.api.loadRegistro();
  assert.equal(t2.api.reincCardHtml({ id: 0 }), '');
});
