// Pruebas de site/mapa.js (dibujo del mapa y orden de la lista Activas) y de los colores de texto
// de style.css que tocó la revisión para el teléfono: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const M = require('../site/mapa.js');

const root = path.join(__dirname, '..');

test('tamaño nominal del píxel por sensor', () => {
  assert.equal(M.footprintMeters('VIIRS_NOAA20_NRT'), 375);
  assert.equal(M.footprintMeters('VIIRS_NOAA21_NRT'), 375);
  assert.equal(M.footprintMeters('VIIRS_SNPP_NRT'), 375);
  assert.equal(M.footprintMeters('MODIS_NRT'), 1000);
  assert.equal(M.footprintMeters('S3_SLSTR_FRP'), 1000);
  assert.equal(M.footprintMeters('GOES19_FDC'), 2000);
  assert.equal(M.footprintMeters(null), null);
  assert.equal(M.footprintMeters(undefined), null);
  assert.equal(M.footprintMeters('OTRO'), null);
});

test('deforestación: un cuadro por zona al alejar y uno por píxel desde el zoom 11', () => {
  assert.equal(M.DEFO_ZONE_ZOOM, 11);
  assert.equal(M.defoModeFor(8), 'zona');
  assert.equal(M.defoModeFor(10.5), 'zona');
  assert.equal(M.defoModeFor(11), 'pixel');
  assert.equal(M.defoModeFor(16), 'pixel');
  assert.equal(M.defoModeFor(undefined), 'zona', 'sin vista todavía: por zona');
  assert.equal(M.defoModeFor(NaN), 'zona');
});

test('tamaño del cuadro de zona: crece con los píxeles y tiene tope', () => {
  assert.equal(M.defoZoneRadius(1), 5);
  assert.equal(M.defoZoneRadius(0), 5, 'sin píxeles cuenta como uno');
  assert.equal(M.defoZoneRadius(undefined), 5);
  assert.ok(M.defoZoneRadius(25) > M.defoZoneRadius(4));
  assert.equal(M.defoZoneRadius(80), 11);
  assert.equal(M.defoZoneRadius(5000), 11);
  let prev = 0;
  for (let n = 1; n <= 200; n += 1) {
    const r = M.defoZoneRadius(n);
    assert.ok(r >= prev, `no decrece (n=${n})`);
    prev = r;
  }
});

test('MODIS: Terra o Aqua antes del 1-12-2026, solo Aqua desde ese día', () => {
  assert.equal(M.TERRA_FIN, '2026-12-01');
  assert.equal(M.modisLabel('2026-11-30'), 'MODIS (Terra o Aqua)');
  assert.equal(M.modisLabel('2026-12-01'), 'MODIS (Aqua)');
  assert.equal(M.modisLabel('2026-12-12'), 'MODIS (Aqua)');
  assert.equal(M.modisLabel(''), 'MODIS (Aqua)', 'sin fecha: el estado actual');
  assert.equal(M.modisLabel(undefined), 'MODIS (Aqua)');
  assert.equal(M.modisLabel(3), 'MODIS (Aqua)', 'un índice de map() no es una fecha');
  assert.equal(M.modisLabel('basura'), 'MODIS (Aqua)');
});

const T = (iso) => Date.parse(iso);
const ITEMS = [
  { id: 'defo-prio-nueva', type: 'defo', prio: 1, t: T('2026-12-11T00:00Z') },
  { id: 'defo-prio-vieja', type: 'defo', prio: 1, t: T('2026-11-20T00:00Z') },
  { id: 'fuego-baja', type: 'fire', prio: 3, t: T('2026-12-12T07:00Z') },
  { id: 'fuego-prio', type: 'fire', prio: 1, t: T('2026-12-10T07:00Z') },
  { id: 'riesgo-pasado', type: 'risk', prio: 1, t: T('2026-12-14T00:00Z') },
  { id: 'riesgo-manana', type: 'risk', prio: 1, t: T('2026-12-13T00:00Z') },
];
const order = (mode) => ITEMS.slice().sort(M.compareActive(mode)).map((x) => x.id);

test('Activas «incendios primero»: tipo, luego nivel, luego lo más reciente', () => {
  assert.deepEqual(order('tipo'), [
    'fuego-prio', 'fuego-baja', 'riesgo-manana', 'riesgo-pasado', 'defo-prio-nueva', 'defo-prio-vieja',
  ]);
  assert.deepEqual(order(undefined), order('tipo'), 'un valor desconocido usa el orden por defecto');
});

test('Activas por nivel: como antes (nivel, luego tipo)', () => {
  assert.deepEqual(order('nivel'), [
    'fuego-prio', 'riesgo-manana', 'riesgo-pasado', 'defo-prio-nueva', 'defo-prio-vieja', 'fuego-baja',
  ]);
});

test('Activas más recientes primero', () => {
  assert.deepEqual(order('reciente'), [
    'riesgo-pasado', 'riesgo-manana', 'fuego-baja', 'defo-prio-nueva', 'fuego-prio', 'defo-prio-vieja',
  ]);
});

test('resumen de la hoja: incendios primero y sin los tipos en cero', () => {
  assert.equal(M.sheetSummary({ fire: 3, defo: 865, risk: 0 }), '🔥 3 focos · 🌳 865 zonas');
  assert.equal(M.sheetSummary({ fire: 1, defo: 1, risk: 1 }), '🔥 1 foco · ⚠️ 1 aviso · 🌳 1 zona');
  assert.equal(M.sheetSummary({ fire: 0, defo: 12, risk: 2 }), '⚠️ 2 avisos · 🌳 12 zonas');
  assert.equal(M.sheetSummary({ fire: 0, defo: 0, risk: 0 }), 'Sin alertas');
  assert.equal(M.sheetSummary(null), 'Sin datos');
});

const DEFAULTS = () => ({ actSort: 'tipo', actSortElegido: false, defoPeriod: null, defoPeriodElegido: false });
const start = (stored, phone) => M.applyStartPrefs(Object.assign(DEFAULTS(), stored || {}), stored, phone, 7);

test('primer uso: en el teléfono, deforestación de la última semana; en el computador, todo', () => {
  assert.equal(start(null, true).defoPeriod, 7);
  assert.equal(start(null, false).defoPeriod, null);
  assert.equal(start(null, true).actSort, 'tipo');
});

test('preferencias guardadas antes del cambio', () => {
  // Valor por defecto anterior («nivel», sin marca de elección): pasa a incendios primero.
  assert.equal(start({ actSort: 'nivel', defoPeriod: null }, true).actSort, 'tipo');
  // «Más recientes» sí fue una elección: se mantiene.
  assert.equal(start({ actSort: 'reciente' }, true).actSort, 'reciente');
  // Teléfono con «todo» guardado sin marca: arranca con la última semana.
  assert.equal(start({ defoPeriod: null }, true).defoPeriod, 7);
  // Un periodo elegido se mantiene.
  assert.equal(start({ defoPeriod: 30 }, true).defoPeriod, 30);
});

test('lo que la persona elige después se respeta', () => {
  assert.equal(start({ actSort: 'nivel', actSortElegido: true }, true).actSort, 'nivel');
  assert.equal(start({ defoPeriod: null, defoPeriodElegido: true }, true).defoPeriod, null, '«todo» elegido');
  assert.equal(start({ defoPeriod: 7, defoPeriodElegido: false }, true).defoPeriod, 7);
  assert.equal(start({ actSort: 'inventado', actSortElegido: true }, true).actSort, 'tipo', 'valor no válido');
});

// --- contraste de los colores de texto (WCAG 2.1 AA: 4,5:1 para texto normal)
function lum(hex) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
function cssVars(block) {
  const out = {};
  for (const m of block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)) out[m[1]] = m[2];
  return out;
}

test('texto de aviso (--chip-warn) y secundario legibles en tema claro y oscuro', () => {
  const css = fs.readFileSync(path.join(root, 'site/style.css'), 'utf8');
  const light = cssVars(css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {'))));
  const darkStart = css.indexOf(':root:not([data-theme="light"])');
  const dark = Object.assign({}, light, cssVars(css.slice(darkStart, css.indexOf('}', darkStart))));
  for (const [name, theme] of [['claro', light], ['oscuro', dark]]) {
    for (const v of ['chip-warn', 'muted', 'text', 'accent']) {
      for (const bg of ['panel', 'bg']) {
        const r = ratio(theme[v], theme[bg]);
        assert.ok(r >= 4.5, `tema ${name}: --${v} sobre --${bg} = ${r.toFixed(2)}:1`);
      }
    }
  }
});
