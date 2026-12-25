// Pruebas de site/superficie.js (superficie aproximada en hectáreas de la deforestación de GFW):
// node --test tests/   (la comparación con forestalert/superficie.py está en test_superficie.py)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../site/superficie.js');

const root = path.join(__dirname, '..');
const INTEG = 'Alertas integradas GFW (GLAD-L + GLAD-S2 + RADD)';
const DIST = 'DIST-ALERT (UMD, perturbación de vegetación)';
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} ≉ ${b}`);
const center = (k, g) => Math.round((k + 0.5) * g * 1e5) / 1e5;

test('superficie de un píxel según la latitud (WGS84)', () => {
  near(S.areaCeldaM2(9.7, 0.0001), 121.377, 0.01);
  near(S.areaCeldaM2(9.7, 0.00025), 758.606, 0.01);
  near(S.areaCeldaM2(0, 0.0001), 123.091, 0.01);
  assert.ok(S.areaCeldaM2(45, 0.0001) < S.areaCeldaM2(9.7, 0.0001), 'más al norte, menos m² por píxel');
});

test('cuadrícula por la coordenada y por la fuente', () => {
  assert.equal(S.inferirMetros(9.62325, -83.87445), 10);
  assert.equal(S.inferirMetros(9.62213, -83.88587), 30);
  assert.equal(S.inferirMetros(9.6232, -83.8744), null);
  for (let k = -500; k < 500; k++) {
    assert.equal(S.inferirMetros(center(k, 0.00025), center(k, 0.00025)), 30);
    assert.equal(S.inferirMetros(center(k, 0.0001), center(k, 0.0001)), 10);
  }
  assert.equal(S.metrosDeFuente(INTEG), 10);
  assert.equal(S.metrosDeFuente(DIST), 30);
  assert.equal(S.metrosDeFuente('otra', { otra: 30 }), 30);
  assert.equal(S.metrosDeFuente(null), null);
  assert.equal(S.metrosDelPunto(9.62213, -83.88587, INTEG), 30, 'manda la coordenada');
});

test('el solape entre fuentes se cuenta una vez', () => {
  const i30 = 38488; const j30 = -335544;
  const i10 = Math.round(i30 * 0.00025 / 0.0001); const j10 = Math.round(j30 * 0.00025 / 0.0001);
  const big = { lat: center(i30, 0.00025), lon: center(j30, 0.00025), fuente: DIST };
  const small = [];
  for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) small.push({ lat: center(i10 + a, 0.0001), lon: center(j10 + b, 0.0001), fuente: INTEG });
  const r = S.superficieDePuntos([big].concat(small));
  const a30 = S.areaCeldaM2((i30 + 0.5) * 0.00025, 0.00025) / 1e4;
  near(r.ha, a30, 1e-9);
  assert.deepEqual(r.n, { 10: 4, 30: 1 });
  assert.ok(r.solape_ha > 0);
  // Mismo píxel repetido: una vez.
  near(S.superficieDePuntos(small.concat(small)).ha, S.superficieDePuntos(small).ha, 1e-12);
});

test('textos con coma decimal', () => {
  assert.equal(S.fmtHa(0.0121377), '0,012');
  assert.equal(S.fmtHa(0.3634), '0,36');
  assert.equal(S.fmtHa(12.345), '12,3');
  assert.equal(S.fmtHa(150.4), '150');
  assert.equal(S.fmtHa(NaN), 's/d');
  const four30 = S.superficie([[30, 38488, -335544], [30, 38489, -335544], [30, 38488, -335545], [30, 38489, -335545]]);
  assert.equal(S.texto(four30), '≈ 0,30 ha (4 píxeles de 30 m)');
  assert.equal(S.corto(four30), '≈ 0,30 ha');
  const mixed = S.superficieDePuntos([{ lat: 9.62325, lon: -83.87445 }, { lat: 9.62335, lon: -83.87445 }, { lat: 9.62213, lon: -83.88587 }]);
  assert.equal(S.texto(mixed), '≈ 0,10 ha (2 píxeles de 10 m y 1 de 30 m)');
  const one = S.superficieDePuntos([{ lat: 9.62325, lon: -83.87445 }]);
  assert.equal(S.texto(one), '≈ 0,012 ha (1 píxel de 10 m)');
  assert.equal(S.texto(S.superficie([])), null);
  assert.equal(S.corto(null), null);
  assert.equal(S.textoPixel({ lat: 9.62325, lon: -83.87445, fuente: INTEG }), '≈ 0,012 ha (≈ 121 m², píxel de 10 m)');
  assert.equal(S.textoPixel({ lat: 9.62213, lon: -83.88587, fuente: DIST }), '≈ 0,076 ha (≈ 759 m², píxel de 30 m)');
  assert.equal(S.textoPixel({ lat: 9.6232, lon: -83.8744 }), null);
  assert.match(S.nota(mixed), /10 m en las alertas integradas, 30 m en DIST-ALERT/);
  const ov = S.superficieDePuntos(JSON.parse(fs.readFileSync(path.join(root, 'tests', 'datos', 'req_D-2026-0004.json'), 'utf8')).puntos.map(([lat, lon]) => ({ lat, lon })));
  assert.match(S.nota(ov), /se cuenta una vez \(0,33 ha\)/);
});

test('requerimientos: píxeles guardados o, si faltan, sus puntos', () => {
  assert.equal(S.superficieDeRequerimiento({ tipo: 'incendio', n: 3 }), null);
  const conPix = { tipo: 'deforestacion', n: 3, pixeles: { 10: [[96232, -838745], [96233, -838745]], 30: [[38488, -335544]] } };
  const r1 = S.superficieDeRequerimiento(conPix);
  assert.deepEqual(r1.n, { 10: 2, 30: 1 });
  assert.equal(r1.minima, false);
  assert.match(S.texto(r1), /^≈ 0,10 ha \(2 píxeles de 10 m y 1 de 30 m\)$/);
  assert.match(S.texto(S.superficieDeRequerimiento(Object.assign({}, conPix, { area_minima: true }))), /^≥ /);
  const viejo = { tipo: 'deforestacion', n: 2, puntos: [[9.62325, -83.87445], [9.62213, -83.88587]] };
  const r2 = S.superficieDeRequerimiento(viejo);
  assert.equal(r2.minima, false);
  assert.deepEqual(r2.n, { 10: 1, 30: 1 });
  const recortado = Object.assign({}, viejo, { n: 250 });
  assert.equal(S.superficieDeRequerimiento(recortado).minima, true, 'más detecciones que puntos guardados');
});

test('la página carga superficie.js antes que app.js y el trabajador lo guarda', () => {
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const a = html.indexOf('<script src="superficie.js"></script>');
  const b = html.indexOf('<script src="app.js"></script>');
  assert.ok(a > 0 && b > a);
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  assert.ok(sw.includes("'./superficie.js',"));
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  assert.ok(app.includes('const SUP = window.ForestAlertSuperficie;'));
});

// Ficha de la zona en site/app.js (bloque de zonaPopup) con dobles de prueba en lugar de la página.
test('ficha de una zona: superficie de los píxeles mostrados y nota', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const a = src.indexOf('  // Superficie aproximada en hectáreas (site/superficie.js)');
  const b = src.indexOf('  // Tamaño de los cuadros de cada píxel de deforestación');
  assert.ok(a > 0 && b > a, 'bloque no encontrado');
  const pts = [
    { lat: 9.62325, lon: -83.87445, fuente: INTEG, zona: 0 },
    { lat: 9.62335, lon: -83.87445, fuente: INTEG, zona: 0 },
    { lat: 9.62213, lon: -83.88587, fuente: DIST, zona: 0 },
  ];
  const ctx = {
    SUP: S,
    DATA: { deforestacion: { pixel_m: { [INTEG]: 10, [DIST]: 30 }, puntos: pts, zonas: [] } },
    esc: (s) => String(s === null || s === undefined ? '' : s),
    cnt: (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`,
    prioFlag: () => '', levelBadge: () => '', areaName: () => 'Área', zoneLine: () => 'Área', fmtDay: (d) => d, confList: () => 'alta',
    priorFireText: () => '', crtm: () => 'E 1 · N 2', gmaps: () => '#', vrSlot: () => '', navButtons: () => '',
    defoDay: (d) => d, defoAgeColor: () => '#9a0068', defoAgeText: () => 'un mes o menos',
  };
  vm.createContext(ctx);
  vm.runInContext(src.slice(a, b) + '\nthis.zonaPopup = zonaPopup; this.defoArea = defoArea; this.haSuffix = haSuffix;', ctx);
  const z = { id: 0, n: 3, area: 'x', primera: '2026-11-08', ultima: '2026-11-17', conf: ['high'], fuentes: [INTEG, DIST], lat: 9.6, lon: -83.9 };
  const all = ctx.zonaPopup(z);
  assert.match(all, /Superficie aproximada: <b>≈ 0,10 ha \(2 píxeles de 10 m y 1 de 30 m\)<\/b>/);
  assert.match(all, /suma de los píxeles de GFW/);
  const part = ctx.zonaPopup(z, 1, ctx.defoArea(pts.slice(2)));
  assert.match(part, /Zona: 1 de 3 píxeles/);
  assert.match(part, /Superficie aproximada de los mostrados: <b>≈ 0,076 ha \(1 píxel de 30 m\)<\/b>/);
  assert.equal(ctx.haSuffix(ctx.defoArea([])), '');
  // Sin cuadrícula reconocible: el texto de antes (número de píxeles orientativo).
  const odd = ctx.zonaPopup(z, 1, ctx.defoArea([{ lat: 9.6232, lon: -83.8744 }]));
  assert.ok(!odd.includes('Superficie aproximada'));
  assert.match(odd, /Cada píxel mide ~10-30 m/);
});
