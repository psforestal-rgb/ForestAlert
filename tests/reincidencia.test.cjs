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

// ------------------------------------------------------------------ actividad en 24 h (pasadas)
const PRODS = ['VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT', 'MODIS_NRT'];
const T0 = R.isoMinutes('2026-12-12T19:30Z'); // 13:30 en Costa Rica
// Filas [lat, lon, min, producto] -> filas decodificadas del registro.
function filasAt(rows) {
  return R.decode({
    version: 1,
    campos: ['lat', 'lon', 'min', 'dia', 'producto'],
    dias: ['2026-12-11', '2026-12-12'],
    productos: PRODS,
    filas: rows.map(([lat, lon, min, prod]) => [lat, lon, min, 1, PRODS.indexOf(prod)]),
  }).filas;
}

test('isoMinutes da los minutos UTC como el registro', () => {
  assert.equal(R.isoMinutes('1970-01-01T01:00Z'), 60);
  assert.equal(R.isoMinutes('2026-12-12T19:30:59Z'), T0);
  assert.equal(R.isoMinutes('no es fecha'), null);
  assert.equal(R.isoMinutes(null), null);
});

test('countPasses: mismo producto a <= 20 min es una pasada; otro producto u órbita, otra', () => {
  const d = (min, producto) => ({ min, producto });
  assert.equal(R.countPasses([]), 0);
  assert.equal(R.countPasses([d(0, 'A'), d(1, 'A'), d(20, 'A')]), 1);
  assert.equal(R.countPasses([d(0, 'A'), d(21, 'A')]), 2);
  assert.equal(R.countPasses([d(0, 'A'), d(0, 'B')]), 2);
  assert.equal(R.countPasses([d(0, 'MODIS_NRT'), d(180, 'MODIS_NRT'), d(101, 'A'), d(0, 'A')]), 4);
  assert.equal(R.countPasses([d(50, 'A'), d(0, 'A'), d(30, 'A')]), 2, 'ordena antes de agrupar');
});

test('actividad: pasadas en las 24 h hasta la detección, dentro del radio, sin repetir la propia', () => {
  const [la1, lo1] = north(LAT, LON, 150);
  const [la2, lo2] = north(LAT, LON, 250);
  const filas = filasAt([
    [LAT, LON, T0, 'VIIRS_NOAA20_NRT'], // la propia detección, también en el registro
    [la1, lo1, T0 + 1, 'VIIRS_NOAA20_NRT'], // misma pasada, un minuto después: cuenta
    [la1, lo1, T0 - 50, 'VIIRS_NOAA21_NRT'], // otra pasada (NOAA-21)
    [LAT, LON, T0 - 12 * 60, 'VIIRS_NOAA20_NRT'], // pasada de la madrugada
    [LAT, LON, T0 - 6 * 60, 'MODIS_NRT'], // Terra en la mañana
    [la2, lo2, T0 - 3 * 60, 'MODIS_NRT'], // fuera de 200 m
    [LAT, LON, T0 - 24 * 60, 'VIIRS_NOAA20_NRT'], // justo 24 h antes: fuera
    [LAT, LON, T0 + 60, 'VIIRS_NOAA21_NRT'], // posterior: fuera
    [LAT, LON, T0 + 15, 'MODIS_NRT'], // 15 min después pero de otro satélite: fuera
  ]);
  const q = [{ lat: LAT, lon: LON, min: T0, producto: 'VIIRS_NOAA20_NRT' }];
  const a = R.activity(R.buildIndex(filas, 200), q);
  assert.deepEqual(a, { pasadas: 4, detecciones: 5, primera: T0 - 12 * 60, ultima: T0 + 1, ventanaMin: 1440 });
  const a300 = R.activity(R.buildIndex(filas, 300), q);
  assert.equal(a300.pasadas, 5);
  assert.equal(a300.detecciones, 6);
  const a12 = R.activity(R.buildIndex(filas, 200), q, 12 * 60);
  assert.equal(a12.pasadas, 3, 'ventana de 12 h: la de 12 h antes queda fuera');
});

test('actividad: la detección cuenta aunque el registro no la tenga; sin consulta válida es null', () => {
  const a = R.activity(R.buildIndex([], 200), [{ lat: LAT, lon: LON, min: T0, producto: 'MODIS_NRT' }]);
  assert.deepEqual(a, { pasadas: 1, detecciones: 1, primera: T0, ultima: T0, ventanaMin: 1440 });
  assert.equal(R.activity(null, [{ lat: LAT, lon: LON, min: T0, producto: 'X' }]).pasadas, 1);
  assert.equal(R.activity(R.buildIndex([], 200), []), null);
  assert.equal(R.activity(R.buildIndex([], 200), [{ lat: LAT, lon: LON, min: null }]), null);
  // Filas del registro sin minuto válido no cuentan.
  const filas = R.decode({ version: 1, campos: ['lat', 'lon', 'min', 'dia', 'producto'], dias: ['2026-12-12'],
    productos: PRODS, filas: [[LAT, LON, 'x', 0, 0]] }).filas;
  assert.equal(filas[0].min, null);
  assert.equal(R.activity(R.buildIndex(filas, 200), [{ lat: LAT, lon: LON, min: T0, producto: 'X' }]).detecciones, 1);
});

test('actividad de un foco: une los alrededores de todas sus detecciones y termina en la última', () => {
  const [la1, lo1] = east(LAT, LON, 900); // otra detección del foco, lejos de la primera
  const [la2, lo2] = east(LAT, LON, 1000); // a 100 m de la segunda
  const filas = filasAt([
    [la2, lo2, T0 - 120, 'VIIRS_NOAA21_NRT'],
    [la2, lo2, T0 - 25 * 60, 'VIIRS_NOAA21_NRT'], // más de 24 h antes de la última detección
  ]);
  const q = [
    { lat: LAT, lon: LON, min: T0 - 10 * 60, producto: 'MODIS_NRT' },
    { lat: la1, lon: lo1, min: T0, producto: 'VIIRS_NOAA20_NRT' },
  ];
  assert.deepEqual(R.activity(R.buildIndex(filas, 200), q),
    { pasadas: 3, detecciones: 3, primera: T0 - 10 * 60, ultima: T0, ventanaMin: 1440 });
});

test('actividad coincide con una búsqueda por fuerza bruta en datos al azar', () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const rows = [];
  for (let i = 0; i < 1200; i += 1) {
    rows.push([LAT + (rnd() - 0.5) * 0.02, LON + (rnd() - 0.5) * 0.02, T0 - Math.floor(rnd() * 3 * 1440),
      PRODS[Math.floor(rnd() * PRODS.length)]]);
  }
  const filas = filasAt(rows);
  for (const radius of [100, 300]) {
    const idx = R.buildIndex(filas, radius);
    for (let k = 0; k < 40; k += 1) {
      const q = { lat: LAT + (rnd() - 0.5) * 0.02, lon: LON + (rnd() - 0.5) * 0.02,
        min: T0 - Math.floor(rnd() * 1440), producto: PRODS[Math.floor(rnd() * PRODS.length)] };
      const keyOf = (d) => `${d.producto}|${d.min}|${d.lat.toFixed(4)}|${d.lon.toFixed(4)}`;
      const m = new Map();
      m.set(keyOf(q), q);
      for (const f of filas) {
        const late = f.producto === q.producto && f.min >= q.min && f.min - q.min <= 20;
        if (f.min > q.min - 1440 && (f.min <= q.min || late) && R.haversineM(q.lat, q.lon, f.lat, f.lon) <= radius) m.set(keyOf(f), f);
      }
      const dets = [...m.values()];
      const got = R.activity(idx, [q]);
      assert.equal(got.detecciones, dets.length);
      assert.equal(got.pasadas, R.countPasses(dets));
      assert.equal(got.primera, Math.min(...dets.map((d) => d.min)));
      assert.equal(got.ultima, Math.max(...dets.map((d) => d.min)));
    }
  }
});
