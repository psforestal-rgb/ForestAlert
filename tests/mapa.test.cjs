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

test('estado conjunto de las fuentes: el peor estado y cuántas tienen problemas', () => {
  const nombres = { firms: 'Incendios (FIRMS)', goes: 'Incendios (GOES-19)', imerg: 'Lluvia (NASA IMERG)', riesgo: 'Riesgo' };
  const estados = { ok: 'correcto', atrasado: 'sin datos recientes', error: 'error', desactivada: 'desactivada', antiguo: 'pronóstico anterior', desconocido: 'sin comprobar' };
  const orden = ['firms', 'goes', 'sentinel3', 'imerg', 'riesgo'];
  // Todo bien, con fuentes desactivadas: verde, sin número.
  let s = M.sourcesSummary({ firms: { estado: 'ok' }, goes: { estado: 'ok' }, imerg: { estado: 'desactivada' } }, orden, nombres, estados);
  assert.strictEqual(s.estado, 'ok');
  assert.strictEqual(s.problemas, 0);
  assert.strictEqual(s.activas, 2);
  assert.strictEqual(s.total, 2 + 1);
  assert.match(s.texto, /^Estado de las fuentes: fuentes al día\. Incendios \(FIRMS\): correcto; Incendios \(GOES-19\): correcto; Lluvia \(NASA IMERG\): desactivada\.$/);
  // Un retraso y un error: manda el error y cuenta los dos.
  s = M.sourcesSummary({ firms: { estado: 'atrasado' }, goes: { estado: 'ok' }, riesgo: { estado: 'error' } }, orden, nombres, estados);
  assert.strictEqual(s.estado, 'error');
  assert.strictEqual(s.problemas, 2);
  assert.match(s.texto, /2 fuentes con problemas/);
  // Solo un retraso: ámbar.
  s = M.sourcesSummary({ firms: { estado: 'ok' }, riesgo: { estado: 'antiguo' } }, orden, nombres, estados);
  assert.strictEqual(s.estado, 'antiguo');
  assert.match(s.texto, /1 fuente con problemas/);
  // Un estado desconocido no gana a uno correcto; uno no previsto cuenta como sin comprobar.
  s = M.sourcesSummary({ firms: { estado: 'ok' }, goes: { estado: 'raro' } }, orden, nombres, estados);
  assert.strictEqual(s.estado, 'ok');
  assert.match(s.texto, /Incendios \(GOES-19\): sin comprobar/);
  // Todas desactivadas, y sin datos.
  s = M.sourcesSummary({ imerg: { estado: 'desactivada' } }, orden, nombres, estados);
  assert.strictEqual(s.estado, 'desactivada');
  assert.match(s.texto, /todas las fuentes desactivadas/);
  s = M.sourcesSummary(null, orden, nombres, estados);
  assert.strictEqual(s.estado, 'desconocido');
  assert.strictEqual(s.total, 0);
  // Sin orden, se usan las claves del objeto.
  assert.strictEqual(M.sourcesSummary({ gfw: { estado: 'ok' } }).total, 1);
});

test('periodos de deforestación contados desde la alerta más reciente', () => {
  // GFW publica con atraso: el 12-12-2026 la más reciente era del 03-12.
  const pts = [{ fecha: '2026-11-18' }, { fecha: '2026-12-03' }, { fecha: '2026-11-27' }, { fecha: '2026-11-26' }, {}, { fecha: 'x' }];
  const ref = M.latestDay(pts);
  assert.equal(ref, '2026-12-03');
  assert.equal(M.latestDay([]), null);
  assert.equal(M.latestDay(null), null);
  assert.equal(M.latestDay([{ fecha: '2026-12-01T10:00Z' }]), '2026-12-01');
  // 7 días: del 27-11 al 03-12, ambos incluidos.
  const keep = pts.filter((p) => M.withinDays(p.fecha, ref, 7)).map((p) => p.fecha);
  assert.deepEqual(keep, ['2026-12-03', '2026-11-27']);
  assert.equal(M.periodStart(ref, 7), '2026-11-27');
  assert.equal(M.periodStart(ref, 1), '2026-12-03');
  assert.equal(M.periodStart(null, 7), null);
  // Con la semana más reciente siempre hay al menos una alerta si hay datos.
  assert.ok(pts.some((p) => M.withinDays(p.fecha, ref, 7)));
  // Sin periodo (todo) o sin referencia: no se filtra; fecha ilegible con periodo: fuera.
  assert.equal(M.withinDays('2020-01-01', ref, null), true);
  assert.equal(M.withinDays('2020-01-01', null, 7), true);
  assert.equal(M.withinDays(undefined, ref, 7), false);
  // Cruce de mes y de año.
  assert.equal(M.withinDays('2026-12-26', '2027-01-01', 7), true);
  assert.equal(M.withinDays('2026-12-25', '2027-01-01', 7), false);
});

test('alertas dentro del área prioritaria destacadas con texto, no solo color', () => {
  assert.equal(M.isPriority('PRIORITARIA'), true);
  for (const n of ['INTERMEDIA', 'BAJA', undefined, null, '', 'prioritaria']) assert.equal(M.isPriority(n), false);
  const flag = M.priorityFlag('PRIORITARIA');
  assert.match(flag, /class="prio-flag"/);
  assert.match(flag, /Dentro del área prioritaria/);
  // El símbolo es decorativo: el lector de pantalla lee solo el texto.
  assert.match(flag, /<span aria-hidden="true">⚑<\/span>/);
  assert.equal(M.priorityFlag('INTERMEDIA'), '');
  assert.equal(M.priorityFlag('BAJA'), '');
  assert.equal(M.priorityFlag(undefined), '');
  // Clases de la tarjeta, con y sin la marca de «no avisa».
  assert.equal(M.cardClass('PRIORITARIA'), 'card prio-card');
  assert.equal(M.cardClass('PRIORITARIA', true), 'card prio-card no-notify');
  assert.equal(M.cardClass('INTERMEDIA'), 'card');
  assert.equal(M.cardClass('BAJA', true), 'card no-notify');
  assert.equal(M.cardClass(undefined, false), 'card');
});

test('recuadro del área prioritaria: las áreas de mayor prioridad con recuadro válido', () => {
  const prio = { id: 'cr-prioritaria', prioridad: 1, bbox: [-83.962349, 9.512686, -83.409431, 9.816619] };
  const inter = { id: 'cr-intermedia', prioridad: 2, bbox: [-87.1, 5.5, -82.5, 11.2] };
  const baja = { id: 'costa-rica', prioridad: 3, bbox: [-87.1, 5.4, -82.5, 11.3] };
  assert.deepEqual(M.priorityBounds([baja, inter, prio]), prio.bbox, 'el orden de la lista no importa');
  // Dos áreas con la misma prioridad: el recuadro que cubre ambas.
  const otra = { id: 'otra', prioridad: 1, bbox: [-84.2, 9.4, -83.9, 9.6] };
  assert.deepEqual(M.priorityBounds([prio, otra, inter]), [-84.2, 9.4, -83.409431, 9.816619]);
  // Sin recuadro válido, la siguiente prioridad.
  const rota = { id: 'rota', prioridad: 1, bbox: [-83, 10, -84, 9] }; // oeste > este
  assert.deepEqual(M.priorityBounds([rota, inter]), inter.bbox);
  assert.deepEqual(M.priorityBounds([{ prioridad: 1 }, { prioridad: 1, bbox: [1, 2, 3] }, inter]), inter.bbox);
  assert.deepEqual(M.priorityBounds([{ prioridad: 1, bbox: [NaN, 0, 1, 1] }, inter]), inter.bbox);
  // Sin prioridad cuenta como 99.
  assert.deepEqual(M.priorityBounds([{ bbox: [0, 0, 1, 1] }, inter]), inter.bbox);
  assert.deepEqual(M.priorityBounds([{ bbox: [0, 0, 1, 1] }]), [0, 0, 1, 1]);
  assert.equal(M.priorityBounds([]), null);
  assert.equal(M.priorityBounds(undefined), null);
  assert.equal(M.priorityBounds([null, { prioridad: 1 }]), null);
});

test('botones de navegación del mapa: 36 px en el teléfono, sobre el mínimo de 24 px', () => {
  const css = fs.readFileSync(path.join(root, 'site', 'style.css'), 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 860px)'));
  const m = phone.match(/\.locate-btn \{\s*width: (\d+)px !important; height: (\d+)px !important;/);
  assert.ok(m, 'regla de tamaño de los botones del mapa en el teléfono');
  assert.equal(Number(m[1]), 36);
  assert.equal(Number(m[2]), 36);
  assert.ok(Number(m[1]) >= 24 && Number(m[1]) < 44);
});

test('la caché del sitio cambia con los archivos: app.js y sw.js usan la misma versión', () => {
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const v = sw.match(/const CACHE = '(forestalert-shell-v\d+)'/)[1];
  assert.ok(app.includes(`const SHELL_CACHE = '${v}'`));
});

test('teléfono simplificado: sin fila de resumen, 📡 en la cabecera y capas en la leyenda', () => {
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'site', 'style.css'), 'utf8');
  // La fila «🔥 3 focos · 🌳 860 zonas» ya no existe.
  assert.ok(!html.includes('id="sheet-summary"'));
  assert.ok(!app.includes('setSheetSummary'));
  // El botón 📡 vive en la cabecera, antes del menú.
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.ok(header.includes('id="src-btn"'), '📡 en la cabecera');
  assert.ok(header.indexOf('id="src-btn"') < header.indexOf('id="more-btn"'));
  assert.equal((html.match(/id="src-btn"/g) || []).length, 1);
  // La hoja cerrada mide 0 y el asa sigue siendo un botón para cerrarla.
  assert.match(app, /if \(snap === 'collapsed'\) return 0;/);
  assert.match(html, /<button[^>]*id="sheet-toggle"[^>]*aria-controls="sheet-scroll"/);
  const phone = css.slice(css.indexOf('@media (max-width: 860px)'));
  assert.match(phone, /\.panel \{[^}]*height: 0;/);
  // Capas y fondo: en la leyenda (casillas y radios), sin el botón de capas ni las listas de Mapa.
  assert.ok(!app.includes('layers-btn'));
  assert.ok(!html.includes('id="overlays"') && !html.includes('id="basemaps"'));
  assert.ok(app.includes('data-capa=') && app.includes('name="lg-base"'));
  assert.ok(html.includes('id="open-legend"'));
});

test('teléfono: sin + y −, ☰ como menú, créditos de mapas en dos líneas y recuadro prioritario solo si hace falta', () => {
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'site', 'style.css'), 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 860px)'));
  assert.match(phone, /\.leaflet-control-zoom \{ display: none !important; \}/);
  const more = html.match(/<button id="more-btn"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(more && /aria-label="Menú"/.test(more[0]) && more[1].includes('<svg'), 'menú ☰ con nombre accesible');
  const attr = phone.slice(phone.indexOf('.leaflet-control-attribution {'));
  assert.match(attr.slice(0, attr.indexOf('}')), /white-space: normal;[\s\S]*line-clamp: 2/);
  assert.match(app, /setPrefix\(isPhone\(\) \? false : LEAFLET_PREFIX\)/);
  // Oculto sin puntos activos, sin atraso y sin rayos en zona de riesgo alto.
  assert.match(app, /if \(!\(sum && sum\.n\) && !late && !rayoSum\) \{/);
});

test('mapa base claro sin clave (CARTO la pide desde sep-2026) y sin contorno de la zona baja', () => {
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  assert.ok(!app.includes('basemaps.cartocdn.com'), 'el mapa claro ya no usa CARTO');
  assert.ok(!sw.includes('cartocdn'), 'el worker ya no guarda teselas de CARTO');
  assert.match(app, /claro: \{[\s\S]*?Canvas\/World_Light_Gray_Base[\s\S]*?maxNativeZoom: 16/);
  assert.match(app, /if \(f\.properties\.nivel === 'BAJA'\) continue;/);
  // La tierra de fondo sigue usando la geometría de la zona baja.
  assert.match(app, /f\.properties\.nivel === 'BAJA' && !f\.properties\.recuadro/);
});

test('módulos nuevos (rayos con riesgo, extensión del riesgo) cargan antes que app.js y van en la precarga', () => {
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  for (const f of ['rayosriesgo.js', 'riesgozona.js', 'hls.js']) {
    assert.ok(html.indexOf(`src="${f}"`) > html.indexOf('src="cercano.js"'), f);
    assert.ok(html.indexOf(`src="${f}"`) < html.indexOf('src="app.js"'), f);
    assert.ok(sw.includes(`'./${f}'`), f);
  }
});

test('prioridad de la zona en palabras: no se confunde con la confianza del satélite', () => {
  assert.equal(M.levelLabel('PRIORITARIA'), 'Prioridad alta');
  assert.equal(M.levelLabel('INTERMEDIA'), 'Prioridad media');
  assert.equal(M.levelLabel('BAJA'), 'Prioridad baja');
  assert.equal(M.levelZone('PRIORITARIA'), 'área prioritaria');
  assert.equal(M.levelZone('INTERMEDIA'), 'dentro de ASP');
  assert.equal(M.levelZone('BAJA'), 'fuera de ASP');
  assert.equal(M.levelOption('BAJA'), 'Prioridad baja (fuera de ASP)');
  assert.equal(M.levelOption('PRIORITARIA'), 'Prioridad alta (área prioritaria)');
  // Ningún texto visible es el nivel interno solo («BAJA» se leía como confianza baja).
  for (const l of ['PRIORITARIA', 'INTERMEDIA', 'BAJA']) {
    assert.match(M.levelLabel(l), /^Prioridad /);
    assert.notEqual(M.levelLabel(l), l);
  }
  // Un nivel que no es de los tres conocidos se nombra tal cual, sin zona; sin nivel, nada.
  assert.equal(M.levelLabel('OTRO'), 'Prioridad: OTRO');
  assert.equal(M.levelZone('OTRO'), '');
  assert.equal(M.levelOption('OTRO'), 'Prioridad: OTRO');
  for (const n of [undefined, null, '']) { assert.equal(M.levelLabel(n), ''); assert.equal(M.levelZone(n), ''); }
  // La franja del área prioritaria dice lo mismo que la zona del distintivo.
  assert.match(M.priorityFlag('PRIORITARIA'), new RegExp(M.levelZone('PRIORITARIA')));
});

test('la ficha de cada alerta usa el renglón de zona, no el nivel interno', () => {
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  // Las seis fichas (detección, foco, zona y píxel de deforestación, riesgo y aviso de riesgo).
  assert.equal((app.match(/<p>\$\{zoneLine\(\w+\.area\)\}<\/p>/g) || []).length, 6);
  assert.doesNotMatch(app, /\$\{levelBadge\(\w+\.area\)\} \$\{esc\(areaName\(/);
  // El distintivo muestra el texto de mapa.js y conserva el nivel interno solo como clase CSS.
  assert.match(app, /<span class="badge \$\{esc\(lvl\)\}">\$\{esc\(M\.levelLabel\(lvl\)\)\}<\/span>/);
  assert.doesNotMatch(app, /<span class="badge \$\{esc\(a\.nivel\)\}">\$\{esc\(a\.nivel\)\}<\/span>/);
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  for (const l of ['PRIORITARIA', 'INTERMEDIA', 'BAJA']) {
    assert.doesNotMatch(html, new RegExp(`value="${l}"> ${l}</label>`));
    assert.doesNotMatch(html, new RegExp(`name="avisar_niveles\\.${l}"> ${l}</label>`));
  }
});

test('imagen de 30 m (NASA HLS): fondo opcional con fecha y satélite a la vista', () => {
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  assert.match(app, /hls: \{\s*name: [^\n]*\n\s*daily: true,\n\s*hls: true,/);
  assert.match(app, /const SAT_BASES = new Set\(\[[^\]]*'hls'/);
  // Usa la elección automática de fecha y la muestra (satélite y fecha) en el mapa y en los créditos.
  assert.match(app, /H\.choose\(measure, from\)/);
  // Los píxeles negros sin datos del borde de la pasada quedan transparentes.
  assert.match(app, /clearNoData\(data\.data\)/);
  assert.match(app, /Imagen 30 m &copy; NASA HLS \(\$\{/);
  assert.match(app, /showHlsInfo\(hlsInfoHtml\(/);
  // Medida en dos pasos (zoom 8 y luego 10) con su propia máscara por zoom.
  assert.match(app, /H\.twoStage\(measureAt\)/);
  assert.match(app, /hlsTilePixels\(src\.layer, date, z, t\.x, t\.y\)/);
  assert.match(app, /H\.areaMask\(polys, zoom, step\)/);
  // Al cambiar de fondo se quita la capa y el recuadro.
  assert.match(app, /showHlsInfo\(null\)/);
  // GIBS ya está entre los servidores de teselas que guarda el worker.
  assert.ok(sw.includes('gibs\\.earthdata\\.nasa\\.gov'));
});

// Antigüedad de la deforestación: meses de calendario contados desde hoy.
test('monthsBefore: meses de calendario, con el último día si el mes es más corto', () => {
  assert.strictEqual(M.monthsBefore('2026-12-25', 1), '2026-11-25');
  assert.strictEqual(M.monthsBefore('2026-12-25', 12), '2025-12-25');
  assert.strictEqual(M.monthsBefore('2026-03-31', 1), '2026-02-28');
  assert.strictEqual(M.monthsBefore('2024-03-31', 1), '2024-02-29');
  assert.strictEqual(M.monthsBefore('2026-01-15', 6), '2025-07-15');
  assert.strictEqual(M.monthsBefore('x', 1), null);
});

test('ageClass: un mes o menos, uno a seis meses, seis meses a un año, más de un año', () => {
  const t = '2026-12-25';
  assert.strictEqual(M.ageClass('2026-12-31', t), 0); // fecha futura
  assert.strictEqual(M.ageClass('2026-11-25', t), 0);
  assert.strictEqual(M.ageClass('2026-11-24', t), 1);
  assert.strictEqual(M.ageClass('2026-06-25', t), 1);
  assert.strictEqual(M.ageClass('2026-06-24', t), 2);
  assert.strictEqual(M.ageClass('2025-12-25', t), 2);
  assert.strictEqual(M.ageClass('2025-12-24', t), 3);
  assert.strictEqual(M.ageClass('2024-01-01T00:00:00Z', t), 3);
  assert.strictEqual(M.ageClass(null, t), null);
  assert.deepStrictEqual(M.ageBounds(t), ['2026-11-25', '2026-06-25', '2025-12-25']);
});

test('todayIn: fecha de Costa Rica (UTC-6)', () => {
  assert.strictEqual(M.todayIn('America/Costa_Rica', new Date('2026-12-26T05:59:00Z')), '2026-12-25');
  assert.strictEqual(M.todayIn('America/Costa_Rica', new Date('2026-12-26T06:00:00Z')), '2026-12-26');
  assert.strictEqual(M.dayBefore('2026-03-01'), '2026-02-28');
});

test('alertas antiguas: sin repetir la ventana de alertas.json ni sus píxeles', () => {
  assert.strictEqual(M.recentWindowStart('2026-12-25T12:08:00Z', 45), '2026-11-10');
  assert.strictEqual(M.recentWindowStart(null, 45), null);
  const recent = [{ lat: 9.7, lon: -83.8, fuente: 'DIST', fecha: '2026-12-01' }];
  const old = [
    { lat: 9.7, lon: -83.8, fuente: 'DIST', fecha: '2026-03-01', zona: 'a0' }, // mismo píxel: fuera
    { lat: 9.7, lon: -83.8, fuente: 'INT', fecha: '2026-03-01', zona: 'a0' }, // otro conjunto: queda
    { lat: 9.71, lon: -83.8, fuente: 'INT', fecha: '2026-11-12', zona: 'a1' }, // en la ventana: fuera
    { lat: 9.72, lon: -83.8, fuente: 'INT', fecha: '2025-05-02', zona: 'a0' },
  ];
  const kept = M.oldDefoKeep(old, recent, '2026-11-10');
  assert.deepStrictEqual(kept.map((p) => p.fecha), ['2026-03-01', '2025-05-02']);
  const zonas = M.oldDefoZones([{ id: 'a0', n: 9, antigua: true }, { id: 'a1', n: 1 }], kept);
  assert.deepStrictEqual(zonas, [{ id: 'a0', n: 2, antigua: true, primera: '2025-05-02', ultima: '2026-03-01' }]);
});
