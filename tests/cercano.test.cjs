// Pruebas de site/cercano.js (detección activa más cercana a un área): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../site/cercano.js');

const SQUARE = [[-84, 9], [-83, 9], [-83, 10], [-84, 10], [-84, 9]]; // [lon, lat]
const POLY = { type: 'Polygon', coordinates: [SQUARE] };
const MULTI = { type: 'MultiPolygon', coordinates: [[SQUARE]] };
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} no está a ${tol} de ${b}`);
const kmDeg = (dLon, lat) => (dLon * Math.PI / 180) * 6371.0088 * Math.cos(lat * Math.PI / 180);

test('un punto dentro del área está a 0 km', () => {
  const b = C.nearestBoundary(9.5, -83.5, POLY);
  assert.equal(b.km, 0);
  assert.deepEqual([b.lat, b.lon], [9.5, -83.5]);
});

test('al este del límite: distancia en el paralelo y tramo recto más cercano', () => {
  const b = C.nearestBoundary(9.5, -82.9, MULTI); // 0,1° al este del lado -83
  near(b.km, kmDeg(0.1, 9.5), 0.05);
  near(b.lat, 9.5, 1e-6);
  near(b.lon, -83, 1e-6);
});

test('en diagonal al límite el punto más cercano es la esquina', () => {
  const b = C.nearestBoundary(10.1, -82.9, POLY);
  near(b.lat, 10, 1e-6);
  near(b.lon, -83, 1e-6);
  near(b.km, C.haversineKm(10.1, -82.9, 10, -83), 1e-6);
});

test('dentro de un agujero se mide hasta el borde del agujero', () => {
  const HOLE = [[-83.6, 9.4], [-83.4, 9.4], [-83.4, 9.6], [-83.6, 9.6], [-83.6, 9.4]];
  const g = { type: 'Polygon', coordinates: [SQUARE, HOLE] };
  const b = C.nearestBoundary(9.5, -83.5, g);
  assert.ok(b.km > 0, 'el agujero no cuenta como dentro');
  near(b.km, kmDeg(0.1, 9.5), 0.05);
});

test('un polígono de varios trozos usa el más cercano', () => {
  const OTHER = [[-80, 9], [-79, 9], [-79, 10], [-80, 10], [-80, 9]];
  const g = { type: 'MultiPolygon', coordinates: [[SQUARE], [OTHER]] };
  const b = C.nearestBoundary(9.5, -80.2, g);
  near(b.lon, -80, 1e-6);
});

test('sin geometría válida no hay medida', () => {
  assert.equal(C.nearestBoundary(9.5, -83.5, null), null);
  assert.equal(C.nearestBoundary(9.5, -83.5, { type: 'Point', coordinates: [0, 0] }), null);
  assert.equal(C.nearestPoint([{ lat: 9.5, lon: -82.9 }], null), null);
});

test('nearestPoint elige el más cercano y, a igualdad, el más reciente', () => {
  const pts = [
    { lat: 9.5, lon: -82.5, fecha: '2026-12-06T10:00Z' }, // ~55 km
    { lat: 9.5, lon: -82.9, fecha: '2026-12-05T10:00Z' }, // ~11 km
    { lat: 9.5, lon: -82.9, fecha: '2026-12-07T01:00Z' }, // igual y más reciente
  ];
  const r = C.nearestPoint(pts, POLY);
  assert.equal(r.point.fecha, '2026-12-07T01:00Z');
  near(r.km, kmDeg(0.1, 9.5), 0.05);
  near(r.from.lon, -83, 1e-6);
});

test('skip descarta los puntos que no cuentan y sin candidatos devuelve null', () => {
  const pts = [{ lat: 9.5, lon: -83.5, fecha: 'x' }, { lat: 9.5, lon: -82.9, fecha: 'y' }];
  const dentro = (p) => C.insidePolygons(p.lat, p.lon, C.polygonsOf(POLY));
  assert.equal(C.nearestPoint(pts, POLY, dentro).point.fecha, 'y');
  assert.equal(C.nearestPoint([pts[0]], POLY, dentro), null);
  assert.equal(C.nearestPoint([], POLY), null);
  assert.equal(C.nearestPoint([{ lat: 'a', lon: 1 }], POLY), null);
});
