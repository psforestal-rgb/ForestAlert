// Pruebas de site/riesgozona.js (extensión de una categoría de riesgo): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const Z = require('../site/riesgozona.js');

const KM_LAT = 111.32;
// Rejilla regular de 15 km: filas de clases (de norte a sur), como se verían en el mapa.
function grid(rows, km = 15, lat0 = 10, lon0 = -84) {
  const pts = [];
  const dlat = km / KM_LAT;
  rows.forEach((row, r) => {
    const lat = lat0 - r * dlat;
    const dlon = km / (KM_LAT * Math.cos((lat0 * Math.PI) / 180));
    [...row].forEach((ch, c) => pts.push({ lat, lon: lon0 + c * dlon, km, cls: ch === '.' ? null : Number(ch) }));
  });
  return pts;
}
const clase = (p) => p.cls;
const idx = (pts, r, c, w) => r * w + c;

test('zona contigua de la misma categoría o más, sin saltar huecos', () => {
  const rows = [
    '0110',
    '0120',
    '0000',
    '0011',
  ];
  const pts = grid(rows);
  const out = Z.extent({ puntos: pts, clase, origen: idx(pts, 0, 1, 4) });
  assert.equal(out.modo, 'o_mas');
  assert.equal(out.clase, 1);
  assert.equal(out.celdas, 4); // los dos 1 de arriba, el 1 y el 2 de debajo; no los 1 de abajo a la derecha
  assert.ok(Math.abs(out.km2 - 4 * 225) < 30, String(out.km2));
  // Contorno de un cuadrado de 2×2 celdas: 4 tramos rectos (largo total ≈ 8 lados de celda).
  assert.equal(out.segmentos.length, 4);
});

test('tocar la categoría más alta solo marca esa', () => {
  const pts = grid(['0110', '0120', '0000']);
  const out = Z.extent({ puntos: pts, clase, origen: idx(pts, 1, 2, 4) });
  assert.equal(out.celdas, 1);
  assert.equal(out.segmentos.length, 4);
});

test('la categoría más baja marca solo esa categoría', () => {
  const pts = grid(['0011', '0011']); // la clase 0 es la más baja de la escala
  const out = Z.extent({ puntos: pts, clase, origen: 0 });
  assert.equal(out.modo, 'igual');
  assert.equal(out.celdas, 4);
});

test('celdas sin dato cortan la zona', () => {
  const pts = grid(['11.11']);
  const out = Z.extent({ puntos: pts, clase, origen: 0 });
  assert.equal(out.celdas, 2);
});

test('una celda fina dentro de una gruesa', () => {
  // Celda de 15 km con riesgo 1 y, en su centro, una de 5 km con riesgo 2.
  const big = { lat: 10, lon: -84, km: 15, cls: 1 };
  const small = { lat: 10, lon: -84, km: 5, cls: 2 };
  const fromSmall = Z.extent({ puntos: [big, small], clase, origen: 1 });
  assert.equal(fromSmall.celdas, 1);
  assert.ok(Math.abs(fromSmall.km2 - 25) < 3, String(fromSmall.km2));
  const fromBig = Z.extent({ puntos: [big, small], clase, origen: 0 });
  assert.equal(fromBig.celdas, 2); // la gruesa (alrededor) y la fina (2 ≥ 1)
  assert.ok(Math.abs(fromBig.km2 - 225) < 15, String(fromBig.km2));
});

test('punto sin clase: nada que dibujar', () => {
  const pts = grid(['.1']);
  assert.equal(Z.extent({ puntos: pts, clase, origen: 0 }), null);
  assert.equal(Z.extent({ puntos: pts, clase, origen: 9 }), null);
  assert.equal(Z.extent({ puntos: [], clase, origen: 0 }), null);
});

test('límites del contorno', () => {
  const pts = grid(['1']);
  const out = Z.extent({ puntos: pts, clase, origen: 0 });
  const [[s, w], [n, e]] = out.limites;
  assert.ok(Math.abs((n - s) * KM_LAT - 15) < 0.5);
  assert.ok(s < 10 && n > 10 && w < -84 && e > -84);
});
