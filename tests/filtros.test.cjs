// Pruebas de site/filtros.js (aviso de filtros guardados que ocultan focos): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../site/filtros.js');

const NOW = Date.parse('2026-12-07T13:30:00Z');
// Los 5 focos publicados el 7-12-2026 (confianza nominal): 2 de hoy, 1 de ayer, 2 del día 5.
const PUNTOS = [
  { fecha: '2026-12-07T06:56Z', conf: 'nominal', frp: 0.9, area: 'costa-rica' },
  { fecha: '2026-12-07T06:56Z', conf: 'nominal', frp: 0.82, area: 'costa-rica' },
  { fecha: '2026-12-06T07:13Z', conf: 'nominal', frp: 0.63, area: 'costa-rica' },
  { fecha: '2026-12-05T07:33Z', conf: 'nominal', frp: 0.97, area: 'costa-rica' },
  { fecha: '2026-12-05T06:35Z', conf: 'nominal', frp: 1.29, area: 'cr-intermedia' },
];
const NIVEL = { 'costa-rica': 'BAJA', 'cr-intermedia': 'INTERMEDIA', 'cr-prioritaria': 'PRIORITARIA' };
const OPTS = { minConf: 'nominal', levelOf: (id) => NIVEL[id] || '(sin nivel)', noLevel: '(sin nivel)', now: NOW };
const PREFS = () => ({
  firePeriod: null, fireConf: null, fireFrp: 0,
  levels: { PRIORITARIA: true, INTERMEDIA: true, BAJA: true },
  capas: { incendios: true },
});

test('sin filtros puestos no hay aviso', () => {
  assert.equal(F.explainHiddenFires(PUNTOS, PREFS(), OPTS), null);
});

test('sin detecciones no hay nada que ocultar', () => {
  const p = PREFS();
  p.capas.incendios = false;
  assert.equal(F.explainHiddenFires([], p, OPTS), null);
});

test('un período corto guardado oculta los focos viejos', () => {
  const p = PREFS();
  p.firePeriod = 6; // a las 7:30 de Costa Rica los de hoy tienen 6,6 h
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r.hidden, 5);
  assert.equal(r.total, 5);
  assert.deepEqual(r.reasons, ['período: últimas 6 h']);
  assert.match(r.text, /ocultan 5 de 5 detecciones \(período: últimas 6 h\)/);
});

test('un período de 24 h deja solo los de hoy', () => {
  const p = PREFS();
  p.firePeriod = 24;
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r.hidden, 3);
});

test('un período que cubre todo no oculta nada', () => {
  const p = PREFS();
  p.firePeriod = 72;
  assert.equal(F.explainHiddenFires(PUNTOS, p, OPTS), null);
});

test('períodos de varios días se escriben en días', () => {
  assert.equal(F.periodText(72), 'últimos 3 días');
  assert.equal(F.periodText(48), 'últimos 2 días');
  assert.equal(F.periodText(24), 'últimas 24 h');
  assert.equal(F.periodText(6), 'últimas 6 h');
});

test('confianza mínima más alta que la de los ajustes', () => {
  const p = PREFS();
  p.fireConf = 'high';
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r.hidden, 5);
  assert.deepEqual(r.reasons, ['confianza mínima alta']);
});

test('una confianza más baja que la de los ajustes no es un filtro que oculte', () => {
  const p = PREFS();
  p.fireConf = 'low';
  assert.equal(F.explainHiddenFires(PUNTOS, p, OPTS), null);
});

test('las detecciones por debajo de la confianza de los ajustes no cuentan como ocultas', () => {
  const pts = PUNTOS.concat([{ fecha: '2026-12-07T06:56Z', conf: 'low', frp: 1, area: 'costa-rica' }]);
  assert.equal(F.explainHiddenFires(pts, PREFS(), OPTS), null);
});

test('FRP mínimo guardado', () => {
  const p = PREFS();
  p.fireFrp = 1;
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r.hidden, 4); // solo el de 1,29 MW pasa
  assert.deepEqual(r.reasons, ['FRP mínimo 1 MW']);
});

test('niveles apagados', () => {
  const p = PREFS();
  p.levels.BAJA = false;
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r.hidden, 4); // solo queda el de nivel intermedio
  assert.deepEqual(r.reasons, ['prioridad de zona apagada: baja (fuera de ASP)']);
  p.levels.INTERMEDIA = false;
  const r2 = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r2.hidden, 5);
  assert.deepEqual(r2.reasons, ['prioridades de zona apagadas: media (dentro de ASP), baja (fuera de ASP)']);
});

test('un área sin nivel conocido nunca se oculta por niveles', () => {
  const p = PREFS();
  p.levels = { PRIORITARIA: false, INTERMEDIA: false, BAJA: false };
  const r = F.explainHiddenFires([{ fecha: '2026-12-07T06:56Z', conf: 'nominal', frp: 1, area: 'desconocida' }], p, OPTS);
  assert.equal(r, null);
});

test('capa Incendios apagada en la leyenda', () => {
  const p = PREFS();
  p.capas.incendios = false;
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.equal(r.layerOff, true);
  assert.equal(r.hidden, 0);
  assert.match(r.text, /La capa «Incendios» está apagada/);
});

test('capa apagada y filtro a la vez: un solo aviso con las dos causas', () => {
  const p = PREFS();
  p.capas.incendios = false;
  p.firePeriod = 6;
  const r = F.explainHiddenFires(PUNTOS, p, OPTS);
  assert.match(r.text, /capa «Incendios» está apagada/);
  assert.match(r.text, /ocultan 5 de 5/);
});

test('un solo foco se escribe en singular', () => {
  const p = PREFS();
  p.firePeriod = 6;
  const r = F.explainHiddenFires([PUNTOS[3]], p, OPTS);
  assert.match(r.text, /ocultan 1 de 1 detección \(/);
});

test('la llave cambia cuando cambia lo que se oculta', () => {
  const a = PREFS();
  a.firePeriod = 6;
  const b = PREFS();
  b.firePeriod = 24;
  assert.notEqual(F.explainHiddenFires(PUNTOS, a, OPTS).key, F.explainHiddenFires(PUNTOS, b, OPTS).key);
});

test('datos de preferencias incompletos o raros no lanzan', () => {
  const r = F.explainHiddenFires(PUNTOS, { firePeriod: 'x', fireConf: 'zzz', fireFrp: 'abc' }, OPTS);
  assert.equal(r, null);
  assert.equal(F.explainHiddenFires(null, PREFS(), OPTS), null);
});
