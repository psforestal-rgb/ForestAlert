'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const v = require('../site/verificacion.js');
const root = path.join(__dirname, '..');

test('el identificador sobrevive al refresco: fuente, día y coordenadas redondeadas', () => {
  const id = v.alertId('2026-12-03T13:40:00Z', 9.7, -83.75);
  assert.equal(id, 'firms|2026-12-03|9.7000|-83.7500');
  assert.equal(v.alertId('2026-12-03T23:10:00Z', 9.7, -83.75), id);
  assert.notEqual(v.alertId('2026-12-04T00:10:00Z', 9.7, -83.75), id);
  assert.equal(v.alertId('2026-12-03T08:00:00Z', 9.70001, -83.75004), v.alertId('2026-12-03T18:00:00Z', 9.70004, -83.75001));
  assert.notEqual(v.alertId('2026-12-03T08:00:00Z', 9.70006, -83.75), v.alertId('2026-12-03T08:00:00Z', 9.70004, -83.75));
});

test('sin config no se activa; la vista de prueba no pisa un Supabase real', () => {
  assert.equal(v.isConfigured(undefined), false);
  assert.equal(v.isConfigured({ url: '', anonKey: '' }), false);
  assert.equal(v.isConfigured({ url: 'https://TU-PROYECTO.supabase.co', anonKey: 'TU_CLAVE_ANON_PUBLICA_EJEMPLO' }), false);
  assert.equal(v.isConfigured({ url: 'http://example.com', anonKey: 'a'.repeat(30) }), false);
  assert.equal(v.isConfigured({ url: 'https://abcd.supabase.co', anonKey: 'a'.repeat(30) }), true);
  assert.equal(v.isConfigured({ url: 'http://127.0.0.1:54321', anonKey: 'a'.repeat(30) }), true);
  assert.equal(v.decideMode({ url: '', anonKey: '' }, ''), 'off');
  assert.equal(v.decideMode({ url: '', anonKey: '' }, '?verificacion=demo'), 'demo');
  assert.equal(v.decideMode({ url: 'https://abcd.supabase.co', anonKey: 'a'.repeat(30) }, '?verificacion=demo'), 'supabase');
});

test('el HTML de serie oculta la verificación', () => {
  const html = fs.readFileSync(path.join(root, 'site/index.html'), 'utf8');
  const btn = html.match(/<button id="auth-btn"[^>]*>/);
  assert.ok(btn, 'falta el botón de cuenta');
  assert.match(btn[0], /hidden/);
  const filters = html.match(/<fieldset id="v-filter-[^"]+"[^>]*>/g) || [];
  assert.equal(filters.length, 3);
  for (const tag of filters) assert.match(tag, /hidden/);
  const cfg = fs.readFileSync(path.join(root, 'site/supabase-config.js'), 'utf8');
  assert.match(cfg, /url:\s*""/);
  assert.match(cfg, /anonKey:\s*""/);
  assert.match(cfg, /service_role/);
});

test('capas y filtros: falsa alarma y otro fuego salen de la vista principal', () => {
  assert.equal(v.bucketOf(undefined), 'main');
  assert.equal(v.bucketOf({ estado: 'pendiente' }), 'main');
  assert.equal(v.bucketOf({ estado: 'en_proceso' }), 'main');
  assert.equal(v.bucketOf({ estado: 'verificado', resultado: 'incendio_forestal' }), 'main');
  assert.equal(v.bucketOf({ estado: 'verificado', resultado: 'falsa_alarma' }), 'falsa');
  assert.equal(v.bucketOf({ estado: 'verificado', resultado: 'otro_fuego' }), 'otro');
  assert.equal(v.markerOptionsOf({ estado: 'pendiente' }, 'main'), null);
  assert.equal(v.markerOptionsOf({ estado: 'en_proceso' }, 'main').color, '#1565c0');
  assert.equal(v.markerOptionsOf({ estado: 'verificado', resultado: 'incendio_forestal' }, 'main').color, '#1b6e45');
  assert.equal(v.passesFilterOf(undefined, { pendiente: false, en_proceso: true, verificado: true }), false);
  assert.equal(v.passesFilterOf({ estado: 'en_proceso' }, { pendiente: true, en_proceso: false, verificado: true }), false);
  assert.equal(v.passesFilterOf({ estado: 'verificado', resultado: 'incendio_forestal' }, { verificado: true }), true);
  assert.equal(v.passesFilterOf({ estado: 'verificado', resultado: 'falsa_alarma' }, { verificado: true }), false);
});

function people() {
  return new Map([
    ['ana', { id: 'ana', rol: 'coordinador', nombre: 'Ana' }],
    ['luis', { id: 'luis', rol: 'funcionario', nombre: 'Luis' }],
    ['maria', { id: 'maria', rol: 'funcionario', nombre: 'María' }],
  ]);
}

test('permisos: anónimo, coordinador y funcionario', () => {
  const perfiles = people();
  const ana = perfiles.get('ana');
  const luis = perfiles.get('luis');
  const maria = perfiles.get('maria');
  const asignada = { alert_id: 'a', estado: 'en_proceso', asignado_a: 'luis' };
  assert.throws(() => v.normalizeWrite(null, null, { estado: 'pendiente' }, perfiles), /permiso/);
  assert.throws(() => v.normalizeWrite({ id: 'x', rol: null }, null, { estado: 'pendiente' }, perfiles), /permiso/);
  assert.throws(() => v.normalizeWrite(maria, asignada, { estado: 'verificado', resultado: 'falsa_alarma', asignado_a: 'maria' }, perfiles), /asignadas a usted/);
  assert.throws(() => v.normalizeWrite(luis, asignada, { estado: 'pendiente' }, perfiles), /asignadas a usted/);
  assert.throws(() => v.normalizeWrite(luis, asignada, { estado: 'verificado', resultado: 'falsa_alarma', asignado_a: 'maria' }, perfiles), /asignadas a usted/);
  const ok = v.normalizeWrite(luis, asignada, { estado: 'verificado', resultado: 'otro_fuego', asignado_a: 'luis', nota: '  quema  ' }, perfiles);
  assert.deepEqual(ok, { estado: 'verificado', resultado: 'otro_fuego', asignado_a: 'luis', nota: 'quema' });
  for (const resultado of ['falsa_alarma', 'otro_fuego', 'incendio_forestal']) {
    const row = v.normalizeWrite(luis, asignada, { estado: 'verificado', resultado, asignado_a: 'luis' }, perfiles);
    assert.equal(row.resultado, resultado);
  }
  assert.throws(() => v.normalizeWrite(ana, null, { estado: 'en_proceso', asignado_a: 'ana' }, perfiles), /funcionario/);
  assert.throws(() => v.normalizeWrite(ana, null, { estado: 'en_proceso' }, perfiles), /funcionario asignado/);
  assert.throws(() => v.normalizeWrite(ana, null, { estado: 'verificado', resultado: 'humo' }, perfiles), /Resultado/);
  const nota = 'x'.repeat(501);
  assert.throws(() => v.normalizeWrite(ana, null, { estado: 'pendiente', nota }, perfiles), /500/);
  const directo = v.normalizeWrite(ana, null, { estado: 'verificado', resultado: 'incendio_forestal' }, perfiles);
  assert.equal(directo.asignado_a, null);
  const limpia = v.normalizeWrite(ana, asignada, { estado: 'pendiente', nota: 'vuelve a la cola' }, perfiles);
  assert.equal(limpia.estado, 'pendiente');
  assert.equal(limpia.asignado_a, null);
});

test('el almacén de prueba aplica los mismos papeles y guarda el historial', () => {
  const store = v.createStore(v.demoUsers());
  const luis = store.profileByEmail('luis@forestalert.local');
  const maria = store.profileByEmail('maria@forestalert.local');
  const id = v.alertId('2026-12-03T12:00:00Z', 9.76, -83.78);
  assert.throws(() => store.save({ alert_id: id, estado: 'en_proceso', asignado_a: luis.id }), /permiso/);
  store.signIn('ana@forestalert.local', 'demo');
  store.save({ alert_id: id, estado: 'en_proceso', asignado_a: luis.id, nota: 'Revisar el lindero' });
  assert.throws(() => store.save({ alert_id: id, estado: 'en_proceso', asignado_a: store.current().id }), /funcionario/);
  store.signIn('maria@forestalert.local', 'demo');
  assert.throws(() => store.save({ alert_id: id, estado: 'verificado', resultado: 'falsa_alarma', asignado_a: maria.id }), /asignadas a usted/);
  assert.throws(() => store.signIn('luis@forestalert.local', 'no'), /incorrectos/);
  store.signIn('luis@forestalert.local', 'demo');
  store.save({ alert_id: id, estado: 'verificado', resultado: 'falsa_alarma', asignado_a: luis.id, nota: 'Era un techo' });
  const hist = store.historyFor(id);
  assert.equal(hist.length, 2);
  assert.equal(hist[0].actor_nombre, 'Luis');
  assert.equal(hist[0].resultado, 'falsa_alarma');
  assert.equal(hist[1].actor_rol, 'coordinador');
  assert.equal(hist[1].asignado_nombre, 'Luis');
  assert.equal(v.bucketOf(store.rows()[0]), 'falsa');
  store.signIn('ana@forestalert.local', 'demo');
  assert.throws(() => store.invite('ana@forestalert.local', 'funcionario'), /al menos un coordinador/);
  assert.equal(store.listFuncionarios().length, 2);
  store.signOut();
  assert.equal(store.current(), null);
  assert.equal(store.listFuncionarios().length, 0);
});

// ------------------------------------------------------------ evidencia de campo
test('la foto se reduce sin agrandarse y conserva la proporción', () => {
  assert.deepEqual(v.scaleDims(4000, 3000, 1600), { w: 1600, h: 1200 });
  assert.deepEqual(v.scaleDims(3000, 4000, 1600), { w: 1200, h: 1600 });
  assert.deepEqual(v.scaleDims(800, 600, 1600), { w: 800, h: 600 });
  assert.deepEqual(v.scaleDims(4032, 1, 1600), { w: 1600, h: 1 });
  assert.throws(() => v.scaleDims(0, 100, 1600), /tamaño/);
  assert.throws(() => v.scaleDims(NaN, 100, 1600), /tamaño/);
  assert.ok(v.FOTO.maxBytes < 2097152, 'el límite del teléfono debe caber en el del depósito (2 MiB)');
});

test('identificador UUID v4 y ruta de la foto en la carpeta de su autor', () => {
  const re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const fake = { getRandomValues: (b) => { for (let i = 0; i < b.length; i += 1) b[i] = 255 - i; return b; } };
  assert.match(v.newClienteId(fake), re);
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) seen.add(v.newClienteId());
  assert.equal(seen.size, 200);
  for (const id of seen) assert.match(id, re);
  const uid = '22222222-2222-4222-8222-222222222222';
  const cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  assert.equal(v.fotoPath(uid, cid, 'image/jpeg'), `${uid}/${cid}.jpg`);
  assert.equal(v.fotoPath(uid, cid, 'image/webp'), `${uid}/${cid}.webp`);
  assert.throws(() => v.fotoPath('demo-1', cid), /identificador/);
  assert.throws(() => v.fotoPath(uid, '../x'), /identificador/);
});

test('distancia en línea recta y su texto', () => {
  // 0,001° de latitud ≈ 111,2 m en cualquier lugar.
  assert.ok(Math.abs(v.distanceM(9.6, -83.6, 9.601, -83.6) - 111.2) < 0.5);
  // Un grado de longitud en el ecuador ≈ 111,2 km.
  assert.ok(Math.abs(v.distanceM(0, 0, 0, 1) - 111195) < 10);
  assert.equal(v.distanceM(9.6, -83.6, 9.6, -83.6), 0);
  assert.equal(v.fmtMeters(8.46), '8 m');
  assert.equal(v.fmtMeters(344), '340 m');
  assert.equal(v.fmtMeters(2345), '2,3 km');
  assert.equal(v.fmtMeters(undefined), 's/d');
});

test('la observación cumple las mismas reglas que el servidor', () => {
  const now = Date.parse('2026-12-04T18:00:00Z');
  const base = { cliente_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', observado_en: '2026-12-04T17:00:00Z' };
  const solo = v.normalizeObs(base, now);
  assert.equal(solo.lat, null);
  assert.equal(solo.gps_en, null);
  assert.equal(solo.observado_en, '2026-12-04T17:00:00.000Z');
  const gps = v.normalizeObs(Object.assign({}, base, { lat: 9.601234567, lon: -83.604561234, precision_m: 8.46, gps_en: '2026-12-04T16:59:00Z' }), now);
  assert.equal(gps.lat, 9.6012346);
  assert.equal(gps.lon, -83.6045612);
  assert.equal(gps.precision_m, 8.5);
  assert.throws(() => v.normalizeObs({ observado_en: base.observado_en }, now), /identificador/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { observado_en: '2026-12-05T18:00:00Z' }), now), /hora de la observación/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { observado_en: '2026-10-01T18:00:00Z' }), now), /hora de la observación/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { lat: 9.6, lon: -83.6 }), now), /precisión/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { lat: 9.6, precision_m: 5, gps_en: base.observado_en }), now), /posición GPS/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { lat: 0, lon: 0, precision_m: 5 }), now), /hora de la posición/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { lat: 91, lon: 0, precision_m: 5, gps_en: base.observado_en }), now), /posición GPS/);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { lat: 9, lon: -83, precision_m: 60000, gps_en: base.observado_en }), now), /precisión/);
  // lat 0 / lon 0 son válidos (no se confunden con «sin dato»).
  assert.equal(v.normalizeObs(Object.assign({}, base, { lat: 0, lon: 0, precision_m: 0, gps_en: base.observado_en }), now).lat, 0);
  assert.throws(() => v.normalizeObs(Object.assign({}, base, { foto_path: '../otra/foto.jpg' }), now), /ruta de la foto/);
});

test('errores: sin red se reintenta, sin sesión se espera, el rechazo no se repite solo', () => {
  assert.equal(v.classifyError(new TypeError('Failed to fetch'), true), 'red');
  assert.equal(v.classifyError({ message: 'TypeError: Load failed' }, true), 'red');
  assert.equal(v.classifyError({ message: 'cualquiera' }, false), 'red');
  assert.equal(v.classifyError({ message: 'Bad gateway', status: 502 }, true), 'red');
  assert.equal(v.classifyError({ name: 'StorageUnknownError', message: 'x', originalError: new TypeError('NetworkError when attempting to fetch resource.') }, true), 'red');
  assert.equal(v.classifyError({ message: 'JWT expired', code: 'PGRST301', status: 401 }, true), 'sesion');
  assert.equal(v.classifyError({ message: 'Entre para guardar la verificación', code: 'P0001', status: 400 }, true), 'sesion');
  assert.equal(v.classifyError({ message: 'new row violates row-level security policy', code: '42501', status: 403 }, true), 'rechazo');
  assert.equal(v.classifyError({ message: 'La foto debe estar en la carpeta de quien la sube', code: 'P0001', status: 400 }, true), 'rechazo');
  assert.match(v.humanError({ message: 'Could not find the function public.registrar_verificacion', code: 'PGRST202' }), /20261204150000/);
  assert.match(v.humanError({ message: 'The object exceeded the maximum allowed size' }), /2 MB/);
  assert.match(v.humanError({ message: 'Upload failed: new row violates row-level security policy' }), /No puede modificar/);
  assert.match(v.humanError({ message: 'La foto no está en el almacenamiento: vuelva a enviarla' }), /vuelva a enviarla/);
});

test('lo que está en cola se ve en el mapa de quien lo guardó, no en el de otros', () => {
  const server = new Map([['a', { alert_id: 'a', estado: 'en_proceso', asignado_a: 'luis', asignado_nombre: 'Luis', nota: 'ir' }]]);
  const items = [
    { cliente_id: '1', actor_id: 'luis', actor_nombre: 'Luis', alert_id: 'a', creado: '2026-12-04T10:00:00Z',
      input: { estado: 'verificado', resultado: 'falsa_alarma', asignado_a: 'luis', nota: 'techo' }, estado_envio: 'espera' },
    { cliente_id: '2', actor_id: 'luis', actor_nombre: 'Luis', alert_id: 'a', creado: '2026-12-04T11:00:00Z',
      input: { estado: 'verificado', resultado: 'incendio_forestal', asignado_a: 'luis', nota: 'frente' }, estado_envio: 'espera' },
    { cliente_id: '3', actor_id: 'luis', alert_id: 'b', creado: '2026-12-04T12:00:00Z',
      input: { estado: 'verificado', resultado: 'otro_fuego', asignado_a: 'luis' }, estado_envio: 'rechazado' },
  ];
  const mine = v.overlayStatuses(server, items, 'luis');
  assert.equal(mine.get('a').resultado, 'incendio_forestal', 'gana la más reciente');
  assert.equal(mine.get('a').sin_enviar, true);
  assert.equal(mine.get('a').asignado_nombre, 'Luis');
  assert.equal(mine.has('b'), false, 'una rechazada no cambia el mapa');
  assert.equal(v.bucketOf(mine.get('a')), 'main');
  const ana = v.overlayStatuses(server, items, 'ana');
  assert.equal(ana.get('a').estado, 'en_proceso');
  assert.equal(server.get('a').estado, 'en_proceso', 'no se modifica el mapa del servidor');
  const sum = v.summarizeQueue(items.concat([{ actor_id: 'maria', estado_envio: 'espera' }]), 'luis');
  assert.deepEqual(sum, { total: 4, espera: 2, sesion: 0, rechazadas: 1, otras: 1 });
  assert.equal(v.describeItem({ input: { estado: 'verificado', resultado: 'incendio_forestal' }, foto: {}, obs: { lat: 9, precision_m: 8 } }),
    'Incendio forestal · con foto y con GPS ±8 m');
});

test('la cola en memoria guarda, lista y borra', async () => {
  const q = v.memoryQueue();
  assert.equal(q.persistent, false);
  await q.put({ cliente_id: 'x', n: 1 });
  await q.put({ cliente_id: 'x', n: 2 });
  await q.put({ cliente_id: 'y', n: 3 });
  assert.deepEqual((await q.all()).map((i) => i.n).sort(), [2, 3]);
  await q.remove('x');
  assert.deepEqual((await q.all()).map((i) => i.cliente_id), ['y']);
  const fallback = v.createQueue({});
  assert.equal(fallback.persistent, false, 'sin IndexedDB, la cola avisa que no es persistente');
});

test('la vista de prueba aplica las reglas de la foto y no duplica un reenvío', () => {
  const store = v.createStore(v.demoUsers());
  const luis = store.profileByEmail('luis@forestalert.local');
  const id = v.alertId('2026-12-04T12:00:00Z', 9.6, -83.6);
  store.signIn('ana@forestalert.local', 'demo');
  store.save({ alert_id: id, estado: 'en_proceso', asignado_a: luis.id });
  store.signIn('luis@forestalert.local', 'demo');
  const cid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const path = v.fotoPath(luis.id, cid);
  assert.throws(() => store.putFoto(v.fotoPath('33333333-3333-4333-8333-333333333333', cid), null), /row-level/);
  const input = { alert_id: id, estado: 'verificado', resultado: 'incendio_forestal', asignado_a: luis.id, nota: 'frente' };
  const obs = { cliente_id: cid, observado_en: new Date().toISOString(), foto_path: path };
  assert.throws(() => store.saveField(input, obs), /no está en el almacenamiento/);
  store.putFoto(path, null, 'blob:x');
  store.saveField(input, Object.assign({}, obs, { lat: 9.6001, lon: -83.6002, precision_m: 9, gps_en: new Date().toISOString() }));
  store.saveField(input, Object.assign({}, obs, { lat: 9.6001, lon: -83.6002, precision_m: 9, gps_en: new Date().toISOString() }));
  const list = store.observationsFor(id);
  assert.equal(list.length, 1);
  assert.equal(list[0].foto_url, 'blob:x');
  assert.equal(list[0].resultado, 'incendio_forestal');
  assert.equal(store.dropFoto(path), false, 'no se borra una foto en uso');
  assert.equal(store.historyFor(id).filter((h) => h.estado === 'verificado').length, 1);
  store.signOut();
  assert.equal(store.observationsFor(id).length, 0, 'sin cuenta no se ven las observaciones');
});
