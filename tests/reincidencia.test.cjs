// Pruebas de site/reincidencia.js (reincidencia de focos de calor): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../site/reincidencia.js');

const M_PER_DEG = (Math.PI / 180) * 6371008.8;
// Punto a `m` metros al norte (dLat) o al este (dLon) de (lat, lon).
const north = (lat, lon, m) => [lat + m / M_PER_DEG, lon];
const east = (lat, lon, m) => [lat, lon + m / (M_PER_DEG * Math.cos((lat * Math.PI) / 180))];

function register(rows) {
  const dias = [...new Set(rows.map((r) => r[2]))].sort();
  return {
    version: 1,
    campos: ['lat', 'lon', 'min', 'dia', 'producto'],
    dias,
    productos: ['VIIRS_NOAA20_NRT'],
    inicio: '2026-09-01',
    retencion_dias: 365,
    zona_horaria: 'America/Costa_Rica',
    filas: rows.map(([lat, lon, dia], i) => [lat, lon, 29000000 + i, dias.indexOf(dia), 0]),
  };
}

const LAT = 10.5;
const LON = -85.4;

test('parseRadius acepta enteros y decimales dentro del rango y rechaza lo demás', () => {
  assert.equal(R.parseRadius('200'), 200);
  assert.equal(R.parseRadius(' 375,4 '), 375);
  assert.equal(R.parseRadius(50), 50);
  assert.equal(R.parseRadius(5000), 5000);
  for (const bad of ['', 'abc', '-200', '49', '5001', '1e3', null, undefined, NaN]) {
    assert.equal(R.parseRadius(bad), null, String(bad));
  }
});

test('decode valida el formato y descarta filas mal formadas', () => {
  const reg = register([[LAT, LON, '2026-10-01']]);
  reg.filas.push([LAT, 'x', 1, 0, 0], [LAT, LON, 1, 9, 0], [LAT, LON]);
  const d = R.decode(reg);
  assert.equal(d.filas.length, 1);
  assert.deepEqual(d.filas[0], { lat: LAT, lon: LON, min: 29000000, dia: '2026-10-01', producto: 'VIIRS_NOAA20_NRT' });
  assert.equal(d.inicio, '2026-09-01');
  assert.equal(R.decode(null), null);
  assert.equal(R.decode({ version: 2, campos: reg.campos }), null);
  assert.equal(R.decode({ version: 1, campos: ['lat', 'lon'] }), null);
});

test('cuenta días anteriores distintos dentro del radio, sin el día propio ni los posteriores', () => {
  const [a1, b1] = north(LAT, LON, 150); // dentro de 200 m
  const [a2, b2] = east(LAT, LON, 199); // dentro
  const [a3, b3] = north(LAT, LON, 260); // fuera
  const reg = register([
    [a1, b1, '2026-10-01'],
    [a2, b2, '2026-10-01'], // mismo día: un solo día, dos detecciones
    [a2, b2, '2026-11-15'],
    [a3, b3, '2026-11-20'], // fuera del radio
    [LAT, LON, '2026-12-10'], // el propio día: no cuenta
    [a1, b1, '2026-12-11'], // posterior: no cuenta
  ]);
  const idx = R.buildIndex(R.decode(reg).filas, 200);
  assert.deepEqual(R.count(idx, LAT, LON, '2026-12-10'), { dias: 2, detecciones: 3, ultimo: '2026-11-15' });
  // Con 300 m entra el punto a 260 m.
  const idx300 = R.buildIndex(R.decode(reg).filas, 300);
  assert.deepEqual(R.count(idx300, LAT, LON, '2026-12-10'), { dias: 3, detecciones: 4, ultimo: '2026-11-20' });
  // Al consultar un día pasado solo cuenta lo anterior a ese día.
  assert.deepEqual(R.count(idx, LAT, LON, '2026-11-15'), { dias: 1, detecciones: 2, ultimo: '2026-10-01' });
});

test('sitio sin focos anteriores: cero', () => {
  const reg = register([[LAT, LON, '2026-12-10']]);
  const idx = R.buildIndex(R.decode(reg).filas, 200);
  assert.deepEqual(R.count(idx, LAT, LON, '2026-12-10'), { dias: 0, detecciones: 0, ultimo: null });
  assert.deepEqual(R.count(null, LAT, LON, '2026-12-10'), { dias: 0, detecciones: 0, ultimo: null });
});

test('el borde del radio cuenta y la rejilla no pierde vecinos entre celdas', () => {
  // Puntos alrededor del centro, a 1 m dentro y 1 m fuera del radio, en 16 direcciones y
  // con el centro desplazado para que caigan en celdas distintas.
  for (const radius of [50, 200, 375, 1000, 5000]) {
    for (const shift of [0, 0.3, 0.77]) {
      const lat0 = LAT + (shift * radius) / M_PER_DEG;
      const lon0 = LON + (shift * radius) / M_PER_DEG;
      const rows = [];
      for (let k = 0; k < 16; k += 1) {
        const ang = (k * Math.PI) / 8;
        for (const [m, day] of [[radius - 1, '2026-10-01'], [radius + 1, '2026-10-02']]) {
          const dLat = (m * Math.cos(ang)) / M_PER_DEG;
          const dLon = (m * Math.sin(ang)) / (M_PER_DEG * Math.cos((lat0 * Math.PI) / 180));
          rows.push([lat0 + dLat, lon0 + dLon, day]);
        }
      }
      const filas = R.decode(register(rows)).filas;
      for (const f of filas) {
        const d = R.haversineM(lat0, lon0, f.lat, f.lon);
        assert.ok(f.dia === '2026-10-01' ? d <= radius : d > radius, `distancia de prueba ${d} para ${radius}`);
      }
      const c = R.count(R.buildIndex(filas, radius), lat0, lon0, '2026-12-01');
      assert.equal(c.detecciones, 16, `radio ${radius}, desplazamiento ${shift}`);
      assert.equal(c.dias, 1);
    }
  }
});

test('coincide con una búsqueda por fuerza bruta en datos al azar', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const days = ['2026-09-10', '2026-10-05', '2026-11-01', '2026-11-30', '2026-12-08'];
  const rows = [];
  for (let i = 0; i < 1500; i += 1) {
    rows.push([LAT + (rnd() - 0.5) * 0.03, LON + (rnd() - 0.5) * 0.03, days[Math.floor(rnd() * days.length)]]);
  }
  const filas = R.decode(register(rows)).filas;
  for (const radius of [100, 200, 500]) {
    const idx = R.buildIndex(filas, radius);
    for (let q = 0; q < 60; q += 1) {
      const lat = LAT + (rnd() - 0.5) * 0.03;
      const lon = LON + (rnd() - 0.5) * 0.03;
      const day = days[Math.floor(rnd() * days.length)];
      const hits = filas.filter((f) => f.dia < day && R.haversineM(lat, lon, f.lat, f.lon) <= radius);
      const uniq = [...new Set(hits.map((f) => f.dia))].sort();
      assert.deepEqual(R.count(idx, lat, lon, day), {
        dias: uniq.length, detecciones: hits.length, ultimo: uniq.length ? uniq[uniq.length - 1] : null,
      });
    }
  }
});

test('buildIndex rechaza un radio no válido', () => {
  assert.throws(() => R.buildIndex([], 0));
  assert.throws(() => R.buildIndex([], 'x'));
});
