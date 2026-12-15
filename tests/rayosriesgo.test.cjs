// Pruebas de site/rayosriesgo.js (rayos en zonas de riesgo alto): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../site/rayosriesgo.js');

// Área prioritaria de prueba: 0,2° de lado alrededor de (9,7; -83,8).
const AREA = { type: 'Polygon', coordinates: [[[-83.9, 9.6], [-83.7, 9.6], [-83.7, 9.8], [-83.9, 9.8], [-83.9, 9.6]]] };
const day = (ffwi) => (ffwi === null ? null : [ffwi, '2026-12-15T19:00Z', 28, 40, 20, 50, [], null]);
const punto = (lat, lon, km, hoy, manana) => ({ lat, lon, km, area: 'x', d: [day(hoy), day(manana), day(10)] });
const base = (celdas, puntos) => ({ celdas, puntos, geometria: AREA, umbralAlto: 50, umbralMuyAlto: 75 });

test('rayo dentro del área con riesgo alto hoy: aviso ALTO', () => {
  const out = R.evaluate(base([[9.7, -83.8, 4, '2026-12-15T18:00:00Z']], [punto(9.71, -83.81, 5, 55, 20)]));
  assert.equal(out.length, 1);
  assert.equal(out[0].nivel, 'ALTO');
  assert.equal(out[0].ffwi, 55);
  assert.equal(out[0].dia, 0);
  assert.equal(out[0].km, 0);
  assert.equal(out[0].n, 4);
});

test('riesgo de mañana también cuenta, y MUY ALTO desde su umbral', () => {
  const out = R.evaluate(base([[9.7, -83.8, 1, 'h']], [punto(9.7, -83.8, 5, 30, 80)]));
  assert.equal(out[0].nivel, 'MUY ALTO');
  assert.equal(out[0].dia, 1);
});

test('pasado mañana no cuenta', () => {
  const p = punto(9.7, -83.8, 5, 10, 10);
  p.d[2] = day(90);
  assert.deepEqual(R.evaluate(base([[9.7, -83.8, 3, 'h']], [p])), []);
});

test('riesgo bajo el umbral: sin aviso', () => {
  assert.deepEqual(R.evaluate(base([[9.7, -83.8, 9, 'h']], [punto(9.7, -83.8, 5, 49.9, 49)])), []);
});

test('a 3 km del límite cuenta; a 10 km no', () => {
  // 0,027° al este del lado -83,7 son unos 3 km; 0,09° son unos 10 km.
  const pts = [punto(9.7, -83.67, 15, 60, 60), punto(9.7, -83.61, 15, 60, 60)];
  const near = R.evaluate(base([[9.7, -83.673, 2, 'h']], pts));
  assert.equal(near.length, 1);
  assert.ok(near[0].km > 2.5 && near[0].km < 3.5, String(near[0].km));
  assert.deepEqual(R.evaluate(base([[9.7, -83.61, 2, 'h']], pts)), []);
});

test('sin punto de riesgo a menos de su celda: sin aviso', () => {
  // El punto más cercano está a ~11 km y su celda es de 5 km.
  assert.deepEqual(R.evaluate(base([[9.7, -83.8, 2, 'h']], [punto(9.8, -83.8, 5, 90, 90)])), []);
});

test('con dos rejillas gana la más fina que alcance', () => {
  const fino = punto(9.705, -83.8, 5, 20, 20);
  const grueso = punto(9.7, -83.8, 15, 90, 90);
  assert.deepEqual(R.evaluate(base([[9.7, -83.8, 2, 'h']], [grueso, fino])), []);
});

test('orden: MUY ALTO primero, luego más rayos', () => {
  const pts = [punto(9.65, -83.85, 5, 60, 60), punto(9.75, -83.75, 5, 80, 20)];
  const out = R.evaluate(base([[9.65, -83.85, 20, 'h'], [9.75, -83.75, 1, 'h'], [9.651, -83.851, 5, 'h']], pts));
  assert.deepEqual(out.map((x) => [x.nivel, x.n]), [['MUY ALTO', 1], ['ALTO', 20], ['ALTO', 5]]);
  const s = R.summarize(out);
  assert.equal(s.rayos, 26);
  assert.equal(s.celdas, 3);
  assert.equal(s.nivel, 'MUY ALTO');
  assert.equal(s.ffwi, 80);
});

test('sin geometría, sin umbral o sin datos: lista vacía', () => {
  const pts = [punto(9.7, -83.8, 5, 90, 90)];
  assert.deepEqual(R.evaluate(Object.assign(base([[9.7, -83.8, 1, 'h']], pts), { geometria: null })), []);
  assert.deepEqual(R.evaluate(Object.assign(base([[9.7, -83.8, 1, 'h']], pts), { umbralAlto: undefined })), []);
  assert.deepEqual(R.evaluate(base(null, pts)), []);
  assert.deepEqual(R.evaluate(base([[9.7, -83.8, 0, 'h']], pts)), []);
  assert.equal(R.summarize([]), null);
});

test('días sin pronóstico (null) se saltan', () => {
  const out = R.evaluate(base([[9.7, -83.8, 1, 'h']], [punto(9.7, -83.8, 5, null, 66)]));
  assert.equal(out[0].dia, 1);
});
