// Pruebas de site/navegacion.js (navegación con brújula): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const N = require('../site/navegacion.js');

// Valores de prueba oficiales del WMM2025 (NOAA NCEI, WMM2025testvalues.pdf):
// año, altura sobre el elipsoide (km), latitud, longitud, X, Y, Z (nT), D (°).
const WMM_TEST = [
  [2025.0, 0, 80, 0, 6521.6, 145.9, 54791.5, 1.28],
  [2025.0, 0, 0, 120, 39677.8, -109.6, -10580.2, -0.16],
  [2025.0, 0, -80, 240, 6117.5, 15751.9, -52022.5, 68.78],
  [2025.0, 100, 80, 0, 6216.0, 92.4, 52598.8, 0.85],
  [2025.0, 100, 0, 120, 37688.6, -96.2, -10152.1, -0.15],
  [2025.0, 100, -80, 240, 5907.6, 14780.3, -49540.7, 68.21],
  [2027.5, 0, 80, 0, 6500.8, 294.5, 54869.4, 2.59],
  [2027.5, 0, 0, 120, 39701.6, -167.4, -10381.8, -0.24],
  [2027.5, 0, -80, 240, 6200.7, 15730.3, -51783.7, 68.49],
  [2027.5, 100, 80, 0, 6196.7, 233.8, 52670.5, 2.16],
  [2027.5, 100, 0, 120, 37711.5, -148.7, -9969.8, -0.23],
];

test('WMM2025 reproduce los valores de prueba oficiales', () => {
  for (const [year, h, lat, lon, X, Y, Z, D] of WMM_TEST) {
    const r = N.wmm(lat, lon, h, year);
    const where = `${year} h=${h} ${lat},${lon}`;
    assert.ok(Math.abs(r.x - X) < 0.15, `${where}: X ${r.x}`);
    assert.ok(Math.abs(r.y - Y) < 0.15, `${where}: Y ${r.y}`);
    assert.ok(Math.abs(r.z - Z) < 0.15, `${where}: Z ${r.z}`);
    assert.ok(Math.abs(r.d - D) < 0.006, `${where}: D ${r.d}`);
  }
});

test('declinación en Costa Rica: pocos grados al oeste, vigencia del modelo', () => {
  const d = N.declination(9.56, -83.79, new Date('2026-12-07T00:00:00Z')); // PN Los Quetzales
  assert.ok(d.valid && d.model === 'WMM-2025');
  assert.ok(d.d < -2 && d.d > -4.5, `declinación ${d.d}`);
  assert.equal(N.declination(9.56, -83.79, new Date('2031-01-01T00:00:00Z')).valid, false);
  assert.ok(Math.abs(N.decimalYear(new Date('2026-07-02T12:00:00Z')) - 2026.5) < 0.002);
});

test('giro relativo y texto', () => {
  assert.equal(N.relativeTurn(10, 350), 20);
  assert.equal(N.relativeTurn(350, 10), -20);
  assert.equal(N.relativeTurn(90, 90), 0);
  assert.equal(N.relativeTurn(180, 0), 180);
  assert.equal(N.turnText(4), 'De frente');
  assert.equal(N.turnText(-10), 'De frente');
  assert.equal(N.turnText(23.4), 'Gire 23° a la derecha');
  assert.equal(N.turnText(-47), 'Gire 47° a la izquierda');
  assert.equal(N.turnText(175), 'Dé media vuelta');
});

test('rumbo desde los eventos de orientación', () => {
  // Android: alpha absoluto crece en sentido antihorario; el rumbo es 360 - alpha.
  assert.equal(N.headingFromEvent({ type: 'deviceorientationabsolute', alpha: 90, absolute: true }, 0).heading, 270);
  assert.equal(N.headingFromEvent({ type: 'deviceorientation', alpha: 0, absolute: true }, 0).heading, 0);
  // Pantalla girada 90°: el borde superior de la pantalla es otro lado del teléfono.
  assert.equal(N.headingFromEvent({ type: 'deviceorientationabsolute', alpha: 90, absolute: true }, 90).heading, 0);
  // iPhone: rumbo magnético directo, con su precisión.
  const ios = N.headingFromEvent({ type: 'deviceorientation', webkitCompassHeading: 45, webkitCompassAccuracy: 12 }, 0);
  assert.deepEqual([ios.heading, ios.accuracy, ios.source], [45, 12, 'webkit']);
  // Orientación relativa (sin norte) o sin datos: no sirve.
  assert.equal(N.headingFromEvent({ type: 'deviceorientation', alpha: 30, absolute: false }, 0), null);
  assert.equal(N.headingFromEvent({ type: 'deviceorientationabsolute', alpha: null }, 0), null);
  assert.equal(N.headingFromEvent({ type: 'deviceorientation', webkitCompassHeading: NaN }, 0), null);
});

test('media y dispersión circulares', () => {
  const a = N.circularStats([350, 10]);
  assert.ok(a.mean < 0.001 || a.mean > 359.999, `media ${a.mean}`);
  assert.ok(a.spread > 9 && a.spread < 11, `dispersión ${a.spread}`);
  assert.ok(N.circularStats([0, 180]).spread > 100);
  assert.deepEqual(N.circularStats([]), { mean: null, spread: null });
});

test('radio de llegada según el satélite y la precisión del GPS', () => {
  assert.equal(N.arrivalRadiusM({ kind: 'fire', productos: ['VIIRS_NOAA20_NRT'] }, 10), 200);
  assert.equal(N.arrivalRadiusM({ kind: 'fire', productos: ['MODIS_NRT'] }, 300), 700); // precisión con tope de 200 m
  assert.equal(N.arrivalRadiusM({ kind: 'fire', productos: ['MODIS_NRT', 'VIIRS_SNPP_NRT'] }, 0), 195);
  assert.equal(N.arrivalRadiusM({ kind: 'defo' }, null), 155);
  assert.equal(N.arrivalRadiusM({}, 20), 50);
});

test('GPX válido para Garmin y Avenza', () => {
  const xml = N.gpx([{
    lat: 9.123456789, lon: -83.1, name: 'FA foco 06/12 14:30', desc: 'Parque <Nacional> & "Los Quetzales"',
    cmt: 'PN Los Quetzales', time: '2026-12-06T20:30:00Z', sym: 'Flag, Red',
  }, { lat: 10, lon: -84, name: 'sin hora', time: 'no es fecha' }], 'ForestAlert · prueba');
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<gpx version="1.1" creator="ForestAlert" xmlns="http:\/\/www.topografix.com\/GPX\/1\/1">/);
  assert.match(xml, /<wpt lat="9.123457" lon="-83.100000">/);
  assert.match(xml, /<time>2026-12-06T20:30:00.000Z<\/time>/);
  assert.match(xml, /<desc>Parque &lt;Nacional&gt; &amp; &quot;Los Quetzales&quot;<\/desc>/);
  assert.match(xml, /<sym>Flag, Red<\/sym>/);
  assert.equal((xml.match(/<wpt /g) || []).length, 2);
  const second = xml.slice(xml.lastIndexOf('<wpt '));
  assert.doesNotMatch(second, /<time>/, 'una fecha inválida no se escribe');
  assert.match(second, /<sym>Flag, Red<\/sym>/, 'símbolo por defecto');
  assert.ok(xml.trim().endsWith('</gpx>'));
});

test('nombre corto del punto para la pantalla del GPS', () => {
  const name = N.waypointName('fire', '2026-12-06T20:30:00Z');
  assert.match(name, /^FA foco \d\d[a-z]{3} \d\dh\d\d$/);
  assert.match(name, /^[A-Za-z0-9 ]+$/, 'solo letras, números y espacios');
  assert.ok(name.length <= 20);
  assert.match(N.waypointName('defo', '2026-11-30'), /^FA deforest \d\d(nov|dic)$/);
  assert.equal(N.waypointName('defo', null), 'FA deforest');
});
