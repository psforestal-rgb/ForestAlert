// Pruebas de site/hls.js (fecha de la imagen de 30 m de NASA HLS): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('../site/hls.js');
const C = require('../site/cercano.js');

const SQUARE = [[[[-83.9, 9.6], [-83.7, 9.6], [-83.7, 9.8], [-83.9, 9.8], [-83.9, 9.6]]]];

test('url de GIBS: capa, fecha y nivel 12 en PNG', () => {
  assert.equal(H.tileUrl(H.SOURCES[0].layer, '2026-12-10', 9, 136, 242),
    'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/HLS_S30_Nadir_BRDF_Adjusted_Reflectance/default/2026-12-10/GoogleMapsCompatible_Level12/9/242/136.png');
  assert.deepEqual(H.SOURCES.map((s) => s.short), ['S30', 'L30']);
  assert.equal(H.MAX_ZOOM, 12);
});

test('pixelOf y lonLatOf son inversas y dan la tesela conocida de Dota', () => {
  const p = H.pixelOf(9.7, -83.8, 9);
  assert.equal(Math.floor(p.x / 256), 136);
  assert.equal(Math.floor(p.y / 256), 242);
  const back = H.lonLatOf(p.x, p.y, 9);
  assert.ok(Math.abs(back.lat - 9.7) < 1e-9 && Math.abs(back.lon + 83.8) < 1e-9);
});

test('areaMask: solo píxeles dentro del área, agrupados por tesela', () => {
  const m = H.areaMask(SQUARE, 8, 1);
  assert.ok(m.length >= 1);
  let n = 0;
  for (const t of m) {
    for (const i of t.puntos) {
      const px = t.x * 256 + (i % 256) + 0.5;
      const py = t.y * 256 + Math.floor(i / 256) + 0.5;
      const ll = H.lonLatOf(px, py, 8);
      assert.ok(C.insidePolygons(ll.lat, ll.lon, SQUARE));
      n += 1;
    }
  }
  // 0,2° × 0,2° a 9,7° N en el zoom 8 (unos 610 m por píxel): unos 36 × 36 píxeles.
  assert.ok(n > 1100 && n < 1500, `píxeles: ${n}`);
  assert.deepEqual(H.areaMask([], 8, 1), []);
});

test('el área prioritaria real cabe en dos teselas del zoom 8', () => {
  const g = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'areas', 'cr-prioritaria-buffer-2km.geojson'), 'utf8'));
  const polys = [];
  for (const f of g.features) polys.push(...C.polygonsOf(f.geometry));
  const m = H.areaMask(polys, H.PROBE_ZOOM, 1);
  assert.deepEqual(m.map((t) => [t.x, t.y]), [[68, 120], [68, 121]]);
});

test('classify: sin datos, sombra casi negra, nube clara sin tinte y el resto imagen', () => {
  assert.equal(H.classify(0, 0, 0, 0), 'sin');
  assert.equal(H.classify(200, 200, 200, 0), 'sin');
  assert.equal(H.classify(0, 0, 0, 255), 'sin');
  assert.equal(H.classify(1, 1, 0, 255), 'sin');        // suma 2: aún sin datos
  assert.equal(H.classify(1, 1, 1, 255), 'sombra');     // suma 3: el bosque más oscuro de las teselas reales
  assert.equal(H.classify(2, 2, 2, 255), 'sombra');     // suma 6: sombra de nube o quebrada profunda
  assert.equal(H.classify(3, 2, 2, 255), 'ok');         // suma 7: imagen
  assert.equal(H.classify(5, 3, 2, 255), 'ok');         // sombra oscura pero con detalle
  assert.equal(H.classify(240, 242, 245, 255), 'nube');
  assert.equal(H.classify(180, 185, 200, 255), 'nube');
  assert.equal(H.classify(125, 140, 170, 255), 'nube'); // borde de nube o nube fina (antes no contaba)
  assert.equal(H.classify(119, 130, 140, 255), 'ok');   // bajo el umbral de nube
  assert.equal(H.classify(130, 150, 191, 255), 'ok');   // demasiado tinte (61)
  assert.equal(H.classify(22, 40, 0, 255), 'ok');       // bosque oscuro
  assert.equal(H.classify(210, 170, 120, 255), 'ok');   // suelo claro con tinte
  assert.equal(H.classify(150, 120, 90, 255), 'ok');    // páramo pardo: no es nube
});

test('countTile, addCounts y score', () => {
  const rgba = new Uint8ClampedArray(256 * 256 * 4);
  const set = (i, r, g, b, a) => { rgba.set([r, g, b, a], i * 4); };
  set(0, 20, 60, 10, 255);
  set(1, 250, 250, 250, 255);
  set(2, 0, 0, 0, 0);
  set(3, 30, 70, 20, 255);
  set(4, 1, 2, 1, 255);
  const c = H.countTile(rgba, [0, 1, 2, 3, 4]);
  assert.deepEqual(c, { total: 5, sin: 1, sombra: 1, nube: 1, ok: 2 });
  assert.deepEqual(H.countTile(null, [0, 1]), { total: 2, sin: 2, sombra: 0, nube: 0, ok: 0 });
  const all = H.addCounts([c, H.countTile(null, [0, 1]), { total: 1, sin: 0, nube: 0, ok: 1, zoom: 10 }]);
  assert.deepEqual(all, { total: 8, sin: 3, sombra: 1, nube: 1, ok: 3 });
  const s = H.score(all);
  assert.equal(s.despejado, 3 / 8);
  assert.equal(s.cobertura, 5 / 8);
  assert.equal(s.nubes, 1 / 5);
  assert.equal(s.sombras, 1 / 5);
  // Cuentas antiguas sin «sombra» siguen valiendo.
  assert.equal(H.score({ total: 4, sin: 0, nube: 1, ok: 3 }).sombras, 0);
  assert.deepEqual(H.score({ total: 0, sin: 0, sombra: 0, nube: 0, ok: 0 }), { cobertura: 0, nubes: 0, sombras: 0, despejado: 0 });
});

test('candidateDates: de la más reciente hacia atrás', () => {
  assert.deepEqual(H.candidateDates('2026-03-02', 4), ['2026-03-02', '2026-03-01', '2026-02-28', '2026-02-27']);
  assert.equal(H.candidateDates('2026-12-15').length, H.DIAS);
});

test('pick: la primera buena; si no, la más despejada; bajo el mínimo, ninguna', () => {
  const r = (date, d) => ({ date, despejado: d });
  assert.equal(H.pick([r('a', 0.5), r('b', 0.8), r('c', 0.9)]).date, 'b');
  assert.equal(H.pick([r('a', 0.3), r('b', 0.6), r('c', 0.6)]).date, 'b');
  assert.equal(H.pick([r('a', 0.1), r('b', 0.2)]), null);
  assert.equal(H.pick([null, r('a', 0.4)]).date, 'a');
});

function fakeMeasure(table) {
  const calls = [];
  const fn = async (src, date) => {
    calls.push(`${date}/${src.short}`);
    const v = table[`${date}/${src.short}`];
    if (v === 'error') return null;
    const ok = v || 0;
    return { total: 100, sin: 100 - ok, nube: 0, ok };
  };
  return { fn, calls };
}

test('choose: la fecha más reciente con el área despejada, y deja de buscar', async () => {
  const m = fakeMeasure({ '2026-12-14/S30': 10, '2026-12-12/L30': 75, '2026-12-11/S30': 95, '2026-12-05/S30': 99 });
  const c = await H.choose(m.fn, '2026-12-15', { lote: 2 });
  assert.equal(c.date, '2026-12-12');
  assert.equal(c.source.short, 'L30');
  assert.equal(c.despejado, 0.75);
  // Lotes de 2 fechas: 15-14, 13-12; no sigue al tercero.
  assert.equal(m.calls.length, 8);
});

test('choose: el mismo día gana el satélite más despejado', async () => {
  const m = fakeMeasure({ '2026-12-15/S30': 72, '2026-12-15/L30': 90 });
  const c = await H.choose(m.fn, '2026-12-15', { lote: 1 });
  assert.equal(c.source.short, 'L30');
});

test('choose: sin fecha buena, la más despejada sobre el mínimo; si no hay, null', async () => {
  const m = fakeMeasure({ '2026-12-14/S30': 30, '2026-12-03/L30': 55, '2026-12-01/S30': 'error' });
  const c = await H.choose(m.fn, '2026-12-15', { dias: 20, lote: 5 });
  assert.equal(c.date, '2026-12-03');
  const none = await H.choose(fakeMeasure({ '2026-12-14/S30': 20 }).fn, '2026-12-15', { dias: 5 });
  assert.equal(none, null);
});

test('clearNoData: solo el negro casi puro queda transparente; la sombra oscura se ve', () => {
  const px = new Uint8ClampedArray([0, 0, 0, 255, 22, 40, 0, 255, 1, 1, 0, 255, 1, 1, 1, 255, 0, 0, 0, 0, 250, 250, 250, 255]);
  assert.equal(H.clearNoData(px), 2);
  assert.deepEqual(Array.from(px), [0, 0, 0, 0, 22, 40, 0, 255, 1, 1, 0, 0, 1, 1, 1, 255, 0, 0, 0, 0, 250, 250, 250, 255]);
});

test('el área prioritaria real en el zoom 10 (uno de cada 2 píxeles) cabe en 4 teselas', () => {
  const g = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'areas', 'cr-prioritaria-buffer-2km.geojson'), 'utf8'));
  const polys = [];
  for (const f of g.features) polys.push(...C.polygonsOf(f.geometry));
  const m = H.areaMask(polys, H.DETAIL_ZOOM, H.DETAIL_STEP);
  assert.equal(H.DETAIL_ZOOM, 10);
  assert.deepEqual(m.map((t) => [t.x, t.y]), [[273, 483], [274, 483], [273, 484], [274, 484]]);
  const n = m.reduce((a, t) => a + t.puntos.length, 0);
  assert.ok(n > 12000 && n < 15500, `píxeles: ${n}`); // una cuarta parte de los ~55 000
});

function zoomMeasure(table) {
  const calls = [];
  const fn = async (src, date, z) => {
    calls.push(`${date}/${src.short}/${z}`);
    const v = table[`${date}/${src.short}/${z}`];
    if (v === undefined || v === 'error') return null;
    return { total: 100, sin: 0, sombra: 0, nube: 100 - v, ok: v };
  };
  return { fn, calls };
}

test('twoStage: descarta en el zoom 8 y solo mide el 10 cuando vale la pena', async () => {
  const src = H.SOURCES[0];
  const m = zoomMeasure({ 'a/S30/8': 20, 'b/S30/8': 96, 'b/S30/10': 88, 'c/S30/8': 60, 'c/S30/10': 'error', 'd/S30/8': 'error' });
  const f = H.twoStage(m.fn);
  const a = await f(src, 'a');
  assert.equal(a.zoom, 8);
  assert.equal(a.ok, 20);
  const b = await f(src, 'b');
  assert.equal(b.zoom, 10);
  assert.equal(H.score(b).despejado, 0.88);
  assert.equal(await f(src, 'c'), null);
  assert.equal(await f(src, 'd'), null);
  assert.deepEqual(m.calls, ['a/S30/8', 'b/S30/8', 'b/S30/10', 'c/S30/8', 'c/S30/10', 'd/S30/8']);
});

test('choose con twoStage: elige por la medida del zoom 10', async () => {
  // El 14 parece bueno en el zoom 8 (80 %) pero en el 10 baja a 65 %; el 12 se mantiene sobre 70 %.
  const m = zoomMeasure({ '2026-12-14/S30/8': 80, '2026-12-14/S30/10': 65, '2026-12-12/L30/8': 85, '2026-12-12/L30/10': 78 });
  const c = await H.choose(H.twoStage(m.fn), '2026-12-15', { lote: 2 });
  assert.equal(c.date, '2026-12-12');
  assert.equal(c.counts.zoom, 10);
  assert.equal(c.despejado, 0.78);
});
