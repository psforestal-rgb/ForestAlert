// Acceso con código (intermediario para guardaparques) en site/app.js: llamadas al
// intermediario y caja «Acceso con código» de Ajustes, con dobles de prueba: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'site', 'app.js'), 'utf8');
const cut = (from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('bloque no encontrado: ' + from);
  return src.slice(a, b);
};
const helpers = cut('  // --- acceso con código (intermediario para guardaparques', '  async function gh(path, opts) {');
const caja = cut('  // ------------------------------------------------ acceso con código (Ajustes)', '  // ---------------------------------------------- verificación de alertas');

// Elementos de la página de mentira: se crean al pedirlos.
function fakeDom() {
  const els = {};
  const el = (id) => {
    if (!els[id]) {
      els[id] = {
        id, value: '', checked: false, hidden: false, disabled: false, textContent: '', className: '', innerHTML: '',
        dataset: {}, children: [], listeners: {},
        appendChild(c) { this.children.push(c); },
        addEventListener(ev, f) { this.listeners[ev] = f; },
      };
    }
    return els[id];
  };
  return { els, $: (sel) => (sel.startsWith('#') ? el(sel.slice(1)) : null) };
}

function make(opts) {
  opts = opts || {};
  const dom = fakeDom();
  const log = { fetch: [], toasts: [], vrLoad: 0 };
  const ls = new Map();
  const ctx = {
    DATA: { repositorio: { nombre: 'dueno/ForestAlert', intermediario: opts.url === undefined ? 'https://inter.example.workers.dev/' : opts.url } },
    $: dom.$,
    esc: (s) => String(s),
    cnt: (n, one, many) => `${n} ${n === 1 ? one : many}`,
    fmtDayY: (d) => d,
    toast: (m) => log.toasts.push(m),
    getToken: () => opts.token || '',
    memoryCode: '',
    ACC_KEY: 'forestalert.acceso.v1',
    storage: { get: (k) => (ls.has(k) ? ls.get(k) : null), set: (k, v) => ls.set(k, v), del: (k) => ls.delete(k) },
    document: { createElement: (tag) => ({ tag, dataset: {}, children: [], appendChild(c) { this.children.push(c); } }) },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Date,
    vrLoad: () => { log.vrLoad += 1; return Promise.resolve(); },
    vrFlush: () => Promise.resolve(),
    fetch: async (url, o) => {
      log.fetch.push({ url, o });
      if (opts.fetch) return opts.fetch(url, o);
      throw new Error('sin respuesta');
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`let memoryCode = ''; const repo = () => (DATA && DATA.repositorio) || null;\n${helpers}\n${caja}\n`
    + 'this.T = { interUrl, getCode, accessMode, inter, ACC, accParseCaduca, accCaducaText, accEnter, accExit, accRevoke, accCreate, accRender, setCode: (c) => { memoryCode = c; } };', ctx);
  return { T: ctx.T, dom, log, ls, ctx };
}
const resp = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

test('dirección del intermediario: solo https', () => {
  assert.equal(make().T.interUrl(), 'https://inter.example.workers.dev');
  for (const bad of ['http://inter.example', 'javascript:alert(1)', 'https://a b', '', null]) {
    assert.equal(make({ url: bad }).T.interUrl(), '', String(bad));
  }
});

test('modo de acceso: el token gana; sin intermediario no hay código', () => {
  const t = make();
  assert.equal(t.T.accessMode(), '');
  t.dom.$('#acc-code').value = ' ABCD ';
  assert.equal(t.T.getCode(), 'ABCD');
  assert.equal(t.T.accessMode(), 'codigo');
  const conToken = make({ token: 'tok' });
  conToken.dom.$('#acc-code').value = 'ABCD';
  assert.equal(conToken.T.accessMode(), 'token');
  const sin = make({ url: '' });
  sin.dom.$('#acc-code').value = 'ABCD';
  assert.equal(sin.T.getCode(), '');
});

test('inter: manda el código, no guarda en caché y explica los errores', async () => {
  const t = make({
    fetch: async (url, o) => {
      if (url.endsWith('/api/sesion')) return resp(200, { nombre: 'Ana' });
      if (url.endsWith('/api/nada')) return resp(409, { error: 'El repositorio es público.', privado: 'publico' });
      if (url.endsWith('/api/raro')) return resp(500, null);
      return resp(401, {});
    },
  });
  await assert.rejects(t.T.inter('/api/sesion'), /código de acceso/);
  assert.equal(t.log.fetch.length, 0, 'sin código no llama');
  t.T.setCode('ABCD-EFGH-JKMN-PQRS');
  const ses = await t.T.inter('/api/sesion');
  assert.equal(ses.nombre, 'Ana');
  const f = t.log.fetch[0];
  assert.equal(f.url, 'https://inter.example.workers.dev/api/sesion');
  assert.equal(f.o.headers.Authorization, 'Bearer ABCD-EFGH-JKMN-PQRS');
  assert.equal(f.o.cache, 'no-store');
  assert.equal(f.o.headers['Content-Type'], undefined);
  await t.T.inter('/api/x', { method: 'POST', body: '{}' }).catch(() => {});
  assert.equal(t.log.fetch[1].o.headers['Content-Type'], 'application/json');
  await assert.rejects(t.T.inter('/api/nada'), (e) => e.status === 409 && e.privado === 'publico' && /público/.test(e.message));
  await assert.rejects(t.T.inter('/api/otro'), (e) => e.status === 401 && /no válido o anulado/.test(e.message));
  await assert.rejects(t.T.inter('/api/raro'), /respondió 500/);
  const caido = make({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  caido.T.setCode('X');
  await assert.rejects(caido.T.inter('/api/sesion'), /no responde/);
});

test('caducidad del token del intermediario', () => {
  const t = make();
  assert.equal(t.T.accParseCaduca('2027-06-01 00:00:00 -0600').toISOString(), '2027-06-01T06:00:00.000Z');
  assert.equal(t.T.accParseCaduca('2027-06-01 00:00:00 UTC').toISOString(), '2027-06-01T00:00:00.000Z');
  assert.equal(t.T.accParseCaduca('mañana'), null);
  const fmt = (d) => d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const lejos = t.T.accCaducaText(fmt(new Date(Date.now() + 200 * 86400000)));
  assert.equal(lejos.aviso, false);
  const cerca = t.T.accCaducaText(fmt(new Date(Date.now() + 10 * 86400000)));
  assert.equal(cerca.aviso, true);
  assert.match(cerca.text, /INTERMEDIARIO_GH_TOKEN/);
  assert.match(t.T.accCaducaText(fmt(new Date(Date.now() - 86400000))).text, /caducó/);
  assert.match(t.T.accCaducaText(null).text, /No se sabe/);
});

test('entrar como administrador: lista de códigos; crear muestra el código una vez; anular pide dos toques', async () => {
  const llamadas = [];
  const t = make({
    fetch: async (url, o) => {
      const p = url.replace('https://inter.example.workers.dev', '');
      llamadas.push(`${(o && o.method) || 'GET'} ${p}`);
      if (p === '/api/sesion') return resp(200, { nombre: 'Pablo', rol: 'admin', privado: 'ok', token_caduca: null });
      if (p === '/api/accesos' && (!o.method || o.method === 'GET')) {
        return resp(200, { accesos: [{ id: 'aaaaaa01', nombre: 'Ana', rol: 'guardaparque', creado: '2026-12-13T10:00:00Z', creado_por: 'Pablo', revocado: null }], token_caduca: null });
      }
      if (p === '/api/accesos' && o.method === 'POST') return resp(200, { codigo: 'K7QM-3XRA-9HPT-2WDN', acceso: { nombre: 'Luis' } });
      if (p === '/api/accesos/aaaaaa01' && o.method === 'DELETE') return resp(200, { id: 'aaaaaa01', nombre: 'Ana' });
      return resp(404, {});
    },
  });
  const $ = t.dom.$;
  $('#acc-code').value = 'abcd-efgh-jkmn-pqrs';
  $('#acc-remember').checked = true;
  await t.T.accEnter(false);
  assert.equal(t.ls.get('forestalert.acceso.v1'), 'abcd-efgh-jkmn-pqrs', 'recordado en el teléfono');
  assert.equal($('#acc-admin').hidden, false);
  assert.match($('#acc-status').textContent, /Pablo \(administrador\)/);
  assert.equal(t.T.ACC.lista.length, 1);
  assert.equal(t.log.vrLoad, 1, 'vuelve a leer el listado de verificación');

  $('#acc-nombre').value = 'Luis';
  $('#acc-rol').value = 'guardaparque';
  await t.T.accCreate();
  assert.equal($('#acc-nuevo-cod').textContent, 'K7QM-3XRA-9HPT-2WDN');
  assert.equal($('#acc-nuevo').hidden, false);
  assert.equal($('#acc-nombre').value, '');

  await t.T.accRevoke('aaaaaa01');
  assert.equal(llamadas.filter((x) => x.startsWith('DELETE')).length, 0, 'el primer toque no anula');
  await t.T.accRevoke('aaaaaa01');
  assert.deepEqual(llamadas.filter((x) => x.startsWith('DELETE')), ['DELETE /api/accesos/aaaaaa01']);
  assert.match($('#acc-admin-msg').textContent, /Ana anulado/);

  t.T.accExit();
  assert.equal(t.ls.has('forestalert.acceso.v1'), false);
  assert.equal($('#acc-code').value, '');
  assert.equal($('#acc-admin').hidden, true);
  assert.equal(t.T.accessMode(), '');
});

test('entrar como guardaparque: sin sección de administración; código anulado: aviso', async () => {
  let rol = 'guardaparque';
  const t = make({ fetch: async () => (rol ? resp(200, { nombre: 'Ana', rol, privado: 'ok' }) : resp(401, { error: 'Código de acceso no válido o anulado.' })) });
  const $ = t.dom.$;
  $('#acc-code').value = 'ZZZZ';
  await t.T.accEnter(false);
  assert.equal($('#acc-admin').hidden, true);
  assert.match($('#acc-status').textContent, /Ana \(guardaparque\)/);
  rol = '';
  await t.T.accEnter(false);
  assert.equal(t.T.ACC.sesion, null);
  assert.match($('#acc-status').textContent, /no válido o anulado/);
  assert.equal($('#acc-status').className, 'msg err');
  // Sin «Recordar», el código no queda en el teléfono.
  const t2 = make({ fetch: async () => resp(200, { nombre: 'Ana', rol: 'guardaparque', privado: 'ok' }) });
  t2.dom.$('#acc-code').value = 'ZZZZ';
  t2.dom.$('#acc-remember').checked = false;
  await t2.T.accEnter(false);
  assert.equal(t2.ls.has('forestalert.acceso.v1'), false);
});

test('sin intermediario en esta publicación la caja no se muestra', () => {
  const t = make({ url: '' });
  t.T.accRender();
  assert.equal(t.dom.$('#acc-box').hidden, true);
});
