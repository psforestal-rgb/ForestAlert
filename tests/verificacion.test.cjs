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
