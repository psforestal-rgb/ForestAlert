// Pruebas de site/requerimientos.js (listado de verificación): node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('../site/requerimientos.js');

const root = path.join(__dirname, '..');

const reqF = (extra) => Object.assign({
  id: 'F-2026-0001', tipo: 'incendio', area: 'cr-prioritaria', lat: 9.7, lon: -83.78, n: 2,
  primera: '2026-12-12T08:00:00Z', ultima: '2026-12-12T20:00:00Z', puntos: [[9.7, -83.78], [9.705, -83.78]],
  creado: '2026-12-12T09:00:00Z', actualizado: '2026-12-12T21:00:00Z',
}, extra || {});
const reqD = (extra) => Object.assign({
  id: 'D-2026-0001', tipo: 'deforestacion', area: 'cr-prioritaria', lat: 9.75, lon: -83.8, n: 5,
  primera: '2026-11-20T00:00:00Z', ultima: '2026-12-01T00:00:00Z', puntos: [[9.75, -83.8]],
  creado: '2026-12-02T09:00:00Z', actualizado: '2026-12-02T09:00:00Z',
}, extra || {});
const entry = (id, guardado, extra) => Object.assign({
  id, guardado, estado: 'pendiente', resultado: null, metodo: [], no_accesible: false, denuncia: false,
  duplicado_de: null, fecha: '2026-12-13', responsable: 'Pablo', notas: '', foto: null, autor: null,
}, extra || {});

test('categorías del esquema acordado', () => {
  assert.deepEqual(R.ESTADOS.map((e) => e.id), ['pendiente', 'en_verificacion', 'cerrada']);
  assert.deepEqual(R.RESULTADOS.incendio.map((e) => e.id),
    ['incendio_activo', 'incendio_no_activo', 'fuego_no_forestal', 'sin_fuego', 'duplicado']);
  assert.deepEqual(R.RESULTADOS.deforestacion.map((e) => e.id), ['sin_permiso', 'con_permiso', 'causa_natural', 'sin_cambio']);
  assert.deepEqual(R.METODOS.map((e) => e.id), ['sig', 'campo', 'dron', 'terceros']);
  assert.equal(R.estadoLabel('en_verificacion'), 'En verificación');
  assert.equal(R.resultadoLabel('incendio', 'sin_fuego'), 'Sin fuego (falso positivo)');
  assert.equal(R.resultadoCorto('deforestacion', 'causa_natural'), 'Causa natural');
  assert.equal(R.metodoLabel('dron'), 'Dron');
});

test('sin entradas el estado es Pendiente; con entradas, la última por hora de guardado', () => {
  const doc = R.emptyDoc();
  const st0 = R.currentState(doc, 'F-2026-0001');
  assert.equal(st0.estado, 'pendiente');
  assert.equal(st0.entradas, 0);
  assert.deepEqual(st0.metodo, []);
  let d = R.addEntry(doc, 'F-2026-0001', entry('b', '2026-12-13T10:00:00Z', { estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'] })).doc;
  d = R.addEntry(d, 'F-2026-0001', entry('a', '2026-12-13T09:00:00Z', { estado: 'en_verificacion' })).doc;
  const st = R.currentState(d, 'F-2026-0001');
  assert.equal(st.estado, 'cerrada');
  assert.equal(st.resultado, 'sin_fuego');
  assert.equal(st.entradas, 2);
  assert.deepEqual(st.historial.map((e) => e.id), ['a', 'b']);
  assert.equal(st.cerrada_en, '2026-12-13T10:00:00Z');
});

test('añadir es idempotente y no toca el documento original', () => {
  const doc = R.emptyDoc();
  const e = entry('x1', '2026-12-13T10:00:00Z');
  const r1 = R.addEntry(doc, 'F-2026-0001', e);
  assert.equal(r1.added, true);
  assert.deepEqual(doc.registros, {});
  const r2 = R.addEntry(r1.doc, 'F-2026-0001', e);
  assert.equal(r2.added, false);
  assert.equal(r2.doc.registros['F-2026-0001'].entradas.length, 1);
  assert.equal(R.addEntry(doc, '../malo', e).added, false, 'id de requerimiento con caracteres raros');
});

test('unir la cola con lo que otro guardó: no se pierde nada', () => {
  // Otra persona guardó «otro» mientras este teléfono estaba sin señal.
  let remoto = R.addEntry(R.emptyDoc(), 'F-2026-0001', entry('otro', '2026-12-13T08:00:00Z', { estado: 'en_verificacion' })).doc;
  remoto = R.addEntry(remoto, 'D-2026-0001', entry('d1', '2026-12-13T08:30:00Z')).doc;
  const cola = [
    { req: 'F-2026-0001', entrada: entry('mio', '2026-12-13T09:00:00Z', { estado: 'cerrada', resultado: 'incendio_activo', metodo: ['campo'] }) },
    { req: 'F-2026-0001', entrada: entry('mio', '2026-12-13T09:00:00Z') }, // repetida
    null,
  ];
  const { doc, added } = R.applyQueue(remoto, cola);
  assert.equal(added, 1);
  assert.deepEqual(doc.registros['F-2026-0001'].entradas.map((e) => e.id), ['otro', 'mio']);
  assert.equal(doc.registros['D-2026-0001'].entradas.length, 1);
  assert.equal(R.currentState(doc, 'F-2026-0001').resultado, 'incendio_activo');
});

test('normalizar descarta registros y entradas sin forma', () => {
  const d = R.normalizeDoc({ registros: {
    'F-2026-0001': { entradas: [entry('a', '2026-12-13T09:00:00Z'), { id: 'b', estado: 'otro' }, 'x'] },
    'mal id': { entradas: [entry('c', '2026-12-13T09:00:00Z')] },
    'D-2026-0002': { entradas: [] },
  } });
  assert.deepEqual(Object.keys(d.registros), ['F-2026-0001']);
  assert.equal(d.registros['F-2026-0001'].entradas.length, 1);
  assert.deepEqual(R.normalizeDoc(null), R.emptyDoc());
  assert.deepEqual(R.normalizeDoc('basura'), R.emptyDoc());
});

test('validación del formulario', () => {
  const r = reqF();
  const reqs = [r, reqF({ id: 'F-2026-0002' }), reqD()];
  const ok = R.makeEntry({ estado: 'pendiente', fecha: '2026-12-13', responsable: 'Pablo' }, { id: 'e1', guardado: 'x' });
  assert.deepEqual(R.validateEntry(ok, r, reqs), []);
  const errs = (form) => R.validateEntry(R.makeEntry(form, { id: 'e' }), r, reqs);
  assert.match(errs({ estado: 'cerrada', fecha: '2026-12-13', responsable: 'P' }).join(' '), /elija el resultado/);
  assert.match(errs({ estado: 'cerrada', resultado: 'sin_fuego', fecha: '2026-12-13', responsable: 'P' }).join(' '), /método/);
  assert.deepEqual(errs({ estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'], fecha: '2026-12-13', responsable: 'P' }), []);
  assert.match(errs({ estado: 'pendiente', resultado: 'sin_permiso', fecha: '2026-12-13', responsable: 'P' }).join(' '), /no corresponde/);
  assert.match(errs({ estado: '', fecha: '2026-12-13', responsable: 'P' }).join(' '), /estado/);
  assert.match(errs({ estado: 'pendiente', fecha: '2026-02-30', responsable: 'P' }).join(' '), /fecha/);
  assert.match(errs({ estado: 'pendiente', fecha: '2026-12-13', responsable: '   ' }).join(' '), /responsable/);
  // Duplicado: pide la alerta principal, del mismo tipo y que no sea la misma.
  const dup = (de) => errs({ estado: 'cerrada', resultado: 'duplicado', duplicado_de: de, metodo: ['sig'], fecha: '2026-12-13', responsable: 'P' });
  assert.match(dup('').join(' '), /de qué alerta/);
  assert.match(dup('F-2026-0001').join(' '), /sí misma/);
  assert.match(dup('D-2026-0001').join(' '), /no existe/);
  assert.deepEqual(dup('F-2026-0002'), []);
  // En deforestación no hay «duplicado».
  assert.match(R.validateEntry(R.makeEntry({ estado: 'cerrada', resultado: 'duplicado', duplicado_de: 'D-2026-0009', metodo: ['sig'], fecha: '2026-12-13', responsable: 'P' }, { id: 'e' }), reqD(), reqs).join(' '), /no corresponde/);
});

test('la entrada guarda solo lo que corresponde', () => {
  const e = R.makeEntry({
    estado: 'en_verificacion', resultado: 'sin_fuego', duplicado_de: 'F-2026-0002', metodo: ['sig', 'sig', 'inventado'],
    no_accesible: 1, denuncia: '', fecha: '2026-12-13', responsable: '  Ana  ', notas: ' x '.repeat(1500), extra: 'no',
  }, { id: 'e1', guardado: '2026-12-13T10:00:00Z', autor: 'psforestal-rgb' });
  assert.deepEqual(e.metodo, ['sig']);
  assert.equal(e.duplicado_de, null, 'solo con resultado «duplicado»');
  assert.equal(e.no_accesible, true);
  assert.equal(e.denuncia, false);
  assert.equal(e.responsable, 'Ana');
  assert.equal(e.notas.length, R.MAX_NOTAS);
  assert.equal(e.extra, undefined);
  assert.equal(e.autor, 'psforestal-rgb');
  assert.deepEqual(Object.keys(e).sort(), ['autor', 'denuncia', 'duplicado_de', 'estado', 'fecha', 'foto', 'guardado', 'id',
    'metodo', 'no_accesible', 'notas', 'responsable', 'resultado']);
});

test('detecciones nuevas después del cierre reabren la alerta en «Abiertas»', () => {
  const r = reqF({ actualizado: '2026-12-13T15:00:00Z' });
  let doc = R.addEntry(R.emptyDoc(), r.id, entry('c', '2026-12-13T10:00:00Z', { estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'] })).doc;
  const st = R.currentState(doc, r.id);
  assert.equal(R.newAfterClose(r, st), true);
  assert.equal(R.isOpen(r, st), true);
  assert.equal(R.newAfterClose(reqF({ actualizado: '2026-12-13T09:00:00Z' }), st), false);
  // Volver a guardar (aunque siga cerrada) las da por revisadas.
  doc = R.addEntry(doc, r.id, entry('c2', '2026-12-13T16:00:00Z', { estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'] })).doc;
  assert.equal(R.newAfterClose(r, R.currentState(doc, r.id)), false);
});

test('lista: filtros, orden y conteos', () => {
  const reqs = [
    reqF({ id: 'F-2026-0001', ultima: '2026-12-10T08:00:00Z' }),
    reqF({ id: 'F-2026-0002', ultima: '2026-12-12T08:00:00Z' }),
    reqF({ id: 'F-2026-0003', ultima: '2026-12-11T08:00:00Z', actualizado: '2026-12-13T15:00:00Z' }),
    reqD({ id: 'D-2026-0001', ultima: '2026-12-01T00:00:00Z' }),
    reqF({ id: 'F-2026-0004', ultima: '2026-12-13T08:00:00Z' }),
  ];
  let doc = R.emptyDoc();
  doc = R.addEntry(doc, 'F-2026-0001', entry('1', '2026-12-13T01:00:00Z', { estado: 'en_verificacion' })).doc;
  doc = R.addEntry(doc, 'F-2026-0003', entry('3', '2026-12-13T01:00:00Z', { estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'] })).doc;
  doc = R.addEntry(doc, 'D-2026-0001', entry('4', '2026-12-13T01:00:00Z', { estado: 'cerrada', resultado: 'causa_natural', metodo: ['campo'] })).doc;
  doc = R.addEntry(doc, 'F-2026-0004', entry('5', '2026-12-13T01:00:00Z', { estado: 'pendiente', no_accesible: true })).doc;
  const ids = (f) => R.listFor(reqs, doc, f).map((x) => x.req.id);
  // Abiertas: primero la cerrada con detecciones nuevas, las en espera al final del grupo.
  assert.deepEqual(ids({}), ['F-2026-0003', 'F-2026-0002', 'F-2026-0001', 'F-2026-0004']);
  assert.deepEqual(ids({ estado: 'cerrada' }), ['F-2026-0003', 'D-2026-0001']);
  assert.deepEqual(ids({ estado: 'pendiente' }), ['F-2026-0002', 'F-2026-0004']);
  assert.deepEqual(ids({ estado: 'espera' }), ['F-2026-0004']);
  assert.deepEqual(ids({ estado: 'todas', tipo: 'deforestacion' }), ['D-2026-0001']);
  assert.equal(ids({ estado: 'todas' }).length, 5);
  assert.deepEqual(R.counts(reqs, doc), { total: 5, pendiente: 2, en_verificacion: 1, cerrada: 2, abiertas: 4, nuevas: 1, espera: 1, historicas: 0 });
  assert.equal(R.listFor(reqs, doc, {})[0].nueva, true);
});

test('históricas (carga inicial): fuera de Abiertas y Pendientes hasta que alguien las revise', () => {
  const reqs = [
    reqD({ id: 'D-2026-0001', ultima: '2026-11-20T00:00:00Z' }),
    reqD({ id: 'D-2026-0002', ultima: '2026-06-03T00:00:00Z', historica: true }),
    reqD({ id: 'D-2026-0003', ultima: '2026-09-10T00:00:00Z', historica: true }),
  ];
  let doc = R.emptyDoc();
  const ids = (f) => R.listFor(reqs, doc, f).map((x) => x.req.id);
  assert.equal(R.historicaSinRevisar(reqs[1], R.currentState(doc, 'D-2026-0002')), true);
  assert.equal(R.isOpen(reqs[1], R.currentState(doc, 'D-2026-0002')), false);
  assert.deepEqual(ids({}), ['D-2026-0001']);
  assert.deepEqual(ids({ estado: 'pendiente' }), ['D-2026-0001']);
  assert.deepEqual(ids({ estado: 'historicas' }), ['D-2026-0003', 'D-2026-0002']);
  // En «Todas» las históricas sin revisar van al final.
  assert.deepEqual(ids({ estado: 'todas' }), ['D-2026-0001', 'D-2026-0003', 'D-2026-0002']);
  assert.equal(R.listFor(reqs, doc, { estado: 'historicas' })[0].historica, true);
  assert.deepEqual(R.counts(reqs, doc), { total: 3, pendiente: 1, en_verificacion: 0, cerrada: 0, abiertas: 1, nuevas: 0, espera: 0, historicas: 2 });
  // Con una entrada guardada (aunque sea Pendiente) entra en el listado normal; sigue en «Históricas».
  doc = R.addEntry(doc, 'D-2026-0002', entry('h', '2026-12-16T10:00:00Z', { estado: 'en_verificacion' })).doc;
  assert.deepEqual(ids({}), ['D-2026-0001', 'D-2026-0002']);
  assert.deepEqual(ids({ estado: 'en_verificacion' }), ['D-2026-0002']);
  // En «Históricas», las ya revisadas primero; las sin revisar después, la más reciente arriba.
  assert.deepEqual(ids({ estado: 'historicas' }), ['D-2026-0002', 'D-2026-0003']);
  assert.equal(R.counts(reqs, doc).historicas, 1);
  assert.equal(R.historicaSinRevisar(reqs[1], R.currentState(doc, 'D-2026-0002')), false);
});

test('la pestaña Verificar ofrece el filtro de históricas y las señala', () => {
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  assert.match(app, /\['historicas', 'Históricas \(carga inicial\)'\]/);
  assert.match(app, /class="vr-historica"/);
  assert.match(fs.readFileSync(path.join(root, 'site', 'style.css'), 'utf8'), /\.vr-historica \{/);
});

test('relacionar un foco o zona del mapa con su requerimiento', () => {
  const reqs = [reqF(), reqF({ id: 'F-2026-0002', primera: '2026-12-01T08:00:00Z', ultima: '2026-12-01T09:00:00Z' }), reqD()];
  // A 1 km del segundo punto y el mismo día.
  assert.equal(R.matchRequest(reqs, 'incendio', 9.714, -83.78, '2026-12-12T22:00:00Z').id, 'F-2026-0001');
  // Mismo sitio pero fuera de la ventana de 48 h de los dos.
  assert.equal(R.matchRequest(reqs, 'incendio', 9.7, -83.78, '2026-12-08T00:00:00Z'), null);
  // Mismo sitio, días antes: el requerimiento viejo.
  assert.equal(R.matchRequest(reqs, 'incendio', 9.7, -83.78, '2026-12-02T00:00:00Z').id, 'F-2026-0002');
  // Lejos.
  assert.equal(R.matchRequest(reqs, 'incendio', 9.9, -83.78, '2026-12-12T22:00:00Z'), null);
  // Zona de deforestación (fecha sin hora) y tipos separados.
  assert.equal(R.matchRequest(reqs, 'deforestacion', 9.751, -83.8, '2026-12-01').id, 'D-2026-0001');
  assert.equal(R.matchRequest(reqs, 'deforestacion', 9.7, -83.78, '2026-12-12'), null);
  // Sin fecha conocida: solo la distancia.
  assert.equal(R.matchRequest(reqs, 'incendio', 9.7, -83.78, '').id, 'F-2026-0001');
});

test('cola sin señal', () => {
  const a = { req: 'F-2026-0001', entrada: { id: 'a' }, foto: 'data:image/jpeg;base64,AAA' };
  const b = { req: 'F-2026-0001', entrada: { id: 'b' }, foto: null };
  let q = R.queueAdd(null, a);
  q = R.queueAdd(q, b);
  q = R.queueAdd(q, Object.assign({}, a, { foto: null })); // la misma entrada otra vez: se reemplaza
  assert.deepEqual(q.map((x) => [x.entrada.id, x.foto]), [['b', null], ['a', null]]);
  assert.deepEqual(R.queueRemove(q, ['a']).map((x) => x.entrada.id), ['b']);
  assert.deepEqual(R.queueRemove('x', ['a']), []);
});

test('guardar en GitHub: reintenta ante un conflicto y une lo del otro', async () => {
  // «Servidor» con sha: rechaza el PUT con sha viejo (409) como la API de contenidos.
  const server = { doc: R.emptyDoc(), sha: null, puts: 0 };
  const io = {
    async load() { return { doc: JSON.parse(JSON.stringify(server.doc)), sha: server.sha }; },
    async put(doc, sha) {
      server.puts += 1;
      if (server.puts === 1) {
        // Otra persona guarda justo antes.
        server.doc = R.addEntry(server.doc, 'F-2026-0001', entry('otro', '2026-12-13T08:00:00Z')).doc;
        server.sha = 's1';
      }
      if ((sha || null) !== server.sha) { const e = new Error('conflict'); e.status = server.sha && !sha ? 422 : 409; throw e; }
      server.doc = doc;
      server.sha = 's' + (server.puts + 1);
    },
    waits: 0,
    async wait() { this.waits += 1; },
  };
  const cola = [{ req: 'F-2026-0001', entrada: entry('mio', '2026-12-13T09:00:00Z') }];
  const res = await R.saveEntries(io, cola);
  assert.equal(res.added, 1);
  assert.equal(res.intentos, 2);
  assert.equal(io.waits, 1);
  assert.deepEqual(server.doc.registros['F-2026-0001'].entradas.map((e) => e.id), ['otro', 'mio']);
  // Volver a enviar lo mismo (p. ej. tras cortarse la conexión después de guardar) no escribe.
  const puts = server.puts;
  const again = await R.saveEntries(io, cola);
  assert.equal(again.added, 0);
  assert.equal(server.puts, puts);
});

test('guardar en GitHub: otros errores no se reintentan; conflictos sin fin terminan', async () => {
  const forbidden = { load: async () => ({ doc: R.emptyDoc(), sha: 'a' }), put: async () => { const e = new Error('403'); e.status = 403; throw e; } };
  await assert.rejects(R.saveEntries(forbidden, [{ req: 'F-2026-0001', entrada: entry('x', 'y') }]), /403/);
  let n = 0;
  const busy = { load: async () => ({ doc: R.emptyDoc(), sha: 'a' }), put: async () => { n += 1; const e = new Error('c'); e.status = 409; throw e; } };
  await assert.rejects(R.saveEntries(busy, [{ req: 'F-2026-0001', entrada: entry('x', 'y') }], { tries: 3 }), (e) => e.status === 409 && /mismo tiempo/.test(e.message));
  assert.equal(n, 3);
});

test('foto: ruta segura y tamaño reducido sin agrandar', () => {
  assert.equal(R.photoPath('F-2026-0001', 'mabc-01ff'), 'fotos/F-2026-0001/mabc-01ff.jpg');
  assert.equal(R.photoPath('../x', 'a'), null);
  assert.equal(R.photoPath('F-1', 'a/b'), null);
  assert.deepEqual(R.fitSize(4000, 3000, 1280), { w: 1280, h: 960 });
  assert.deepEqual(R.fitSize(3000, 4000, 1280), { w: 960, h: 1280 });
  assert.deepEqual(R.fitSize(800, 600, 1280), { w: 800, h: 600 });
  assert.equal(R.fitSize(0, 600, 1280), null);
});

test('requerimientos leídos: descarta los que no tienen forma', () => {
  const list = R.normalizeRequests({ requerimientos: [reqF(), reqD(), { id: 'x' }, { id: 'F/1', tipo: 'incendio', lat: 1, lon: 1 },
    { id: 'F-1', tipo: 'otro', lat: 1, lon: 1 }, { id: 'F-2', tipo: 'incendio', lat: 'a', lon: 1 }, null] });
  assert.deepEqual(list.map((r) => r.id), ['F-2026-0001', 'D-2026-0001']);
  assert.deepEqual(R.normalizeRequests(null), []);
});

test('la página carga el módulo, lo precarga sin conexión y tiene la pestaña Verificar', () => {
  const html = fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'site', 'sw.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'site', 'app.js'), 'utf8');
  assert.ok(html.indexOf('src="requerimientos.js"') > 0 && html.indexOf('src="requerimientos.js"') < html.indexOf('src="app.js"'));
  assert.match(sw, /'\.\/requerimientos\.js'/);
  const cache = /const CACHE = '([^']+)'/.exec(sw)[1];
  assert.match(app, new RegExp(`SHELL_CACHE = '${cache}'`));
  assert.match(html, /<section class="tabpanel" data-panel="verificar"/);
  assert.match(html, /class="bottom-nav"[\s\S]*data-tab="verificar"/);
  assert.match(html, /data-tab="verificar" type="button">Verificar/);
  assert.match(html, /id="vr-modal"/);
  // Con cinco botones en la barra, «Deforestación» puede partirse en dos líneas en vez de cortarse.
  assert.match(html, /Defores&shy;tación/);
});

test('SAFE_PHOTO acepta solo las rutas que escribe photoPath', () => {
  assert.ok(R.SAFE_PHOTO.test(R.photoPath('F-2026-0001', 'abc-123')));
  for (const bad of ['../x.jpg', 'fotos/F/../x.jpg', 'fotos/F/x.png', 'fotos/F/x.jpg?a', '/fotos/F/x.jpg', 'fotos/F/G/x.jpg', '']) {
    assert.equal(R.SAFE_PHOTO.test(bad), false, bad);
  }
});

test('la página no guarda nada en el repositorio público; por raw.githubusercontent.com solo lee la lista pública', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'site', 'app.js'), 'utf8');
  const a = src.indexOf('// ---------------------------------------------- verificación de alertas');
  const b = src.indexOf('// ------------------------------------------------- zoom al área prioritaria');
  const block = src.slice(a, b);
  assert.ok(a > 0 && b > a);
  // Un solo uso: vrLoadPublic lee requerimientos.json (público, sin estado) para mostrar el código
  // de verificación en las ventanas sin token ni código. Lo registrado nunca sale por ahí.
  assert.equal(block.split('raw.githubusercontent.com').length - 1, 1);
  const pub = block.slice(block.indexOf('async function vrLoadPublic'), block.indexOf('async function vrLoad()'));
  assert.match(pub, /raw\.githubusercontent\.com\/\$\{repo\(\)\.nombre\}\/\$\{encPath\(VR_REQ_BRANCH\)\}\/\$\{encPath\(VR_REQ_FILE\)\}/);
  assert.equal(/Authorization|getToken|getCode|VR_DOC_FILE|method:/.test(pub), false, 'sin credenciales y solo lectura');
  assert.equal(/branch:/.test(block), false, 'escribe en la rama principal del repositorio privado');
  assert.match(block, /\/repos\/\$\{vrPrivName\(\)\}\/contents\//);
  const html = fs.readFileSync(path.join(__dirname, '..', 'site', 'index.html'), 'utf8');
  assert.match(html, /id="vr-priv"/);
  assert.equal(/Puede ver el listado sin token/.test(html), false);
});
