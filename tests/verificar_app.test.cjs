// Pruebas del bloque «verificación de alertas» de site/app.js (lectura del listado y envío a
// GitHub con la cola sin señal), con dobles de prueba en lugar de la página y de GitHub:
// node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const RQ = require('../site/requerimientos.js');
// Los objetos creados dentro de vm tienen otros prototipos: se comparan como JSON.
const deq = (a, b, m) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), m);

const src = fs.readFileSync(path.join(__dirname, '..', 'site', 'app.js'), 'utf8');
const a = src.indexOf('  // ---------------------------------------------- verificación de alertas');
const b = src.indexOf('  // ------------------------------------------------- zoom al área prioritaria');
if (a < 0 || b < 0 || b < a) throw new Error('bloque no encontrado');
const block = src.slice(a, b);

const REPO = 'dueno/ForestAlert';
const PRIV = 'dueno/ForestAlert-verificaciones';
const REQS = {
  version: 1,
  requerimientos: [{
    id: 'F-2026-0001', tipo: 'incendio', area: 'cr-prioritaria', lat: 9.7, lon: -83.78, n: 1,
    primera: '2026-12-12T08:00:00Z', ultima: '2026-12-12T08:00:00Z', puntos: [[9.7, -83.78]],
    actualizado: '2026-12-12T09:00:00Z',
  }],
};

// GitHub de mentira. Repositorio público: requerimientos.json en la rama «requerimientos».
// Repositorio privado: verificaciones.json y fotos/ en su rama principal (sin ref).
function fakeGitHub(opts) {
  opts = opts || {};
  const pub = new Map(); // archivos de la rama requerimientos del repositorio público
  const files = new Map(); // archivos del repositorio privado
  let n = 0;
  if (!opts.noBranch) pub.set('requerimientos.json', { text: JSON.stringify(REQS), sha: 'r0' });
  const log = [];
  const fail = Object.assign({}, opts.fail || {}); // {ruta: [status, ...]} para los PUT
  const err = (status) => { const e = new Error('GitHub ' + status); e.status = status; return e; };
  const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');
  async function gh(p, o) {
    o = o || {};
    if (p === '/user') return { login: 'guardaparques' };
    const method = o.method || 'GET';
    if (p === `/repos/${PRIV}`) {
      log.push(`${method} repo`);
      if (opts.privMissing) throw err(404);
      return { full_name: PRIV, private: !opts.privPublic };
    }
    const m = /^\/repos\/([^/]+\/[^/]+)\/contents\/([^?]+)(?:\?ref=(.*))?$/.exec(p);
    if (!m) throw err(404);
    const file = decodeURIComponent(m[2]);
    if (method === 'GET') assert.equal(o.cache, 'no-store', 'las lecturas no pueden salir de la caché del navegador');
    if (m[1] === REPO) {
      log.push(`${method} pub:${file}`);
      assert.equal(method, 'GET', 'la página nunca escribe en el repositorio público');
      assert.equal(m[3], 'requerimientos');
      if (!pub.has(file)) throw err(404);
      const f = pub.get(file);
      return { sha: f.sha, size: f.text.length, encoding: 'base64', content: b64(f.text) };
    }
    assert.equal(m[1], PRIV);
    assert.equal(m[3], undefined, 'el repositorio privado se usa en su rama principal');
    log.push(`${method} ${file}`);
    if (opts.privMissing) throw err(404);
    if (method === 'GET') {
      if (!files.has(file)) throw err(404);
      const f = files.get(file);
      return { sha: f.sha, size: f.text.length, encoding: 'base64', content: b64(f.text) };
    }
    const body = JSON.parse(o.body);
    assert.equal(body.branch, undefined);
    if (fail[file] && fail[file].length) {
      const st = fail[file].shift();
      if (opts.onFail) opts.onFail(file, files);
      throw err(st);
    }
    const cur = files.get(file);
    if (cur && body.sha !== cur.sha) throw err(cur && !body.sha ? 422 : 409);
    if (!cur && body.sha) throw err(409);
    n += 1;
    files.set(file, { text: Buffer.from(body.content, 'base64').toString('utf8'), sha: 's' + n, message: body.message });
    return { content: { sha: 's' + n } };
  }
  return { gh, files, pub, log };
}

// Intermediario de mentira (worker/intermediario.mjs): mismas rutas y respuestas.
function fakeInter(opts) {
  opts = opts || {};
  const log = [];
  const fotos = new Map();
  let doc = RQ.emptyDoc();
  const err = (status, msg) => { const e = new Error(msg || 'intermediario ' + status); e.status = status; return e; };
  async function inter(p, o) {
    o = o || {};
    const method = o.method || 'GET';
    log.push(`${method} ${p}`);
    if (opts.status) throw err(opts.status, opts.status === 401 ? 'Código de acceso no válido o anulado.' : 'falla');
    if (p === '/api/sesion') return { nombre: 'Ana Mora', rol: opts.rol || 'guardaparque', privado: opts.privado || 'ok' };
    if (p === '/api/requerimientos') return { existe: true, datos: REQS };
    if (p === '/api/verificaciones' && method === 'GET') return { doc };
    if (p === '/api/verificaciones' && method === 'POST') {
      const items = JSON.parse(o.body).items;
      assert.ok(items.length >= 1 && items.length <= 50, 'lotes de 1 a 50');
      const cola = items.map((x) => ({ req: x.req, entrada: Object.assign({}, x.entrada, { autor: null, firmado_por: 'Ana Mora' }) }));
      const r = RQ.applyQueue(doc, cola);
      doc = r.doc;
      return { doc, agregadas: r.added, ids: items.map((x) => x.entrada.id) };
    }
    const f = /^\/api\/(fotos\/[^/]+\/[^/]+\.jpg)$/.exec(p);
    if (f && method === 'PUT') { fotos.set(f[1], JSON.parse(o.body).contenido); return { nueva: true }; }
    if (f && method === 'GET') {
      assert.equal(o.raw, true);
      return { ok: true, status: 200, blob: async () => 'BLOB' };
    }
    throw err(404);
  }
  return { inter, log, fotos, get doc() { return doc; } };
}

function make(opts) {
  opts = opts || {};
  const gh = fakeGitHub(opts.github);
  const it = fakeInter(opts.interOpts);
  const ls = new Map(Object.entries(opts.localStorage || {}));
  const log = { toasts: [], asked: [], fetched: [] };
  const ctx = {
    window: { ForestAlertRequerimientos: RQ, crypto: { getRandomValues: (b) => { for (let i = 0; i < b.length; i += 1) b[i] = i; return b; } } },
    document: { querySelectorAll: () => [], body: { classList: { add() {}, remove() {} } } },
    navigator: { onLine: opts.offline ? false : true },
    localStorage: {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => { if (opts.quota && v.length > opts.quota) { const e = new Error('QuotaExceededError'); throw e; } ls.set(k, String(v)); },
      removeItem: (k) => ls.delete(k),
    },
    fetch: async (url, o) => {
      log.fetched.push({ url, opts: o });
      if (opts.fetch) return opts.fetch(url, o);
      throw new Error('fetch inesperado: ' + url);
    },
    URL: { createObjectURL: () => 'blob:foto' },
    // Las esperas entre reintentos terminan enseguida; el envío diferido (vrFlush programado) no corre.
    setTimeout: (f, ms) => { log.timers = (log.timers || 0) + 1; if (ms !== undefined && ms <= 5000) Promise.resolve().then(f); return 0; },
    prefs: { vrEstado: 'abiertas', vrTipo: 'todos' },
    savePrefs() {},
    $: () => null,
    $$: () => [],
    esc: (s) => String(s),
    cnt: (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`,
    tz: () => 'America/Costa_Rica',
    repo: () => (opts.noRepo ? null : Object.assign({ nombre: REPO, rama: 'main' }, opts.sinCampo ? {} : { verificaciones: PRIV })),
    getToken: () => (opts.token === undefined ? 'tok' : opts.token),
    gh: gh.gh,
    b64encode: (t) => Buffer.from(t, 'utf8').toString('base64'),
    b64decode: (t) => Buffer.from(t, 'base64').toString('utf8'),
    encPath: (p) => p.split('/').map(encodeURIComponent).join('/'),
    toast: (m) => log.toasts.push(m),
    askForToken: (m) => log.asked.push(m),
    askForAccess: (m) => log.asked.push(m),
    interUrl: () => (opts.inter ? 'https://intermediario.example' : ''),
    getCode: () => (opts.inter && opts.code ? opts.code : ''),
    inter: it.inter,
    M: { isPriority: (n) => n === 'PRIORITARIA' },
    levelOf: () => 'PRIORITARIA',
    MAX_CARDS: 150,
    closeDetail: () => { log.closed = (log.closed || 0) + 1; },
    map: { closePopup: () => { log.popupClosed = (log.popupClosed || 0) + 1; } },
    selectTab: (name) => { log.tabs = (log.tabs || []).concat(name); ctx.prefs.tab = name; },
    location: { hash: '' },
    console,
  };
  ctx.storage = {
    get(k) { try { const v = ctx.localStorage.getItem(k); return v === null ? null : JSON.parse(v); } catch (e) { return null; } },
    set(k, v) { try { ctx.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* lleno */ } },
    del(k) { ctx.localStorage.removeItem(k); },
  };
  ctx.accessMode = () => (ctx.getToken() ? 'token' : ctx.getCode() ? 'codigo' : '');
  vm.createContext(ctx);
  vm.runInContext(`${block}\nthis.T = { VR, vrLoad, vrLoadPublic, vrFlush, vrQueue, vrSetQueue, vrDoc, vrSlot, vrFillSlots, vrShow, vrScrollToTarget, parseVerifHash, vrNewId, vrShowPhoto, vrPrivName, VR_QUEUE_KEY };`, ctx);
  return { T: ctx.T, gh, it, log, ls, ctx };
}

const ENTRY = (id, extra) => Object.assign({
  id, guardado: '2026-12-13T09:00:00Z', estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'], no_accesible: false,
  denuncia: false, duplicado_de: null, fecha: '2026-12-13', responsable: 'Pablo', notas: 'nada', foto: null, autor: null,
}, extra || {});

test('con token lee los requerimientos del repositorio público y lo registrado del privado', async () => {
  const t = make();
  await t.T.vrLoad();
  assert.equal(t.T.VR.loaded, true);
  assert.equal(t.T.VR.missing, false);
  assert.equal(t.T.VR.priv, 'ok');
  deq(t.T.VR.reqs.map((r) => r.id), ['F-2026-0001']);
  deq(t.gh.log.slice().sort(), ['GET pub:requerimientos.json', 'GET repo', 'GET verificaciones.json']);
  assert.equal(t.log.fetched.length, 0, 'nada por raw.githubusercontent.com');
});

test('el nombre del repositorio privado sale de alertas.json o, si falta, de «<repo>-verificaciones»', () => {
  assert.equal(make().T.vrPrivName(), PRIV);
  assert.equal(make({ sinCampo: true }).T.vrPrivName(), `${REPO}-verificaciones`);
  assert.equal(make({ noRepo: true }).T.vrPrivName(), '');
});

test('sin token no lee ni muestra nada privado, tampoco la copia guardada en el teléfono', async () => {
  const t1 = make();
  await t1.T.vrLoad();
  const copy = Object.fromEntries(t1.ls);
  const t2 = make({ token: '', localStorage: copy });
  await t2.T.vrLoad();
  assert.equal(t2.T.VR.loaded, false);
  deq(t2.T.VR.reqs, []);
  assert.equal(t2.gh.log.length, 0);
  // Solo la lista pública de códigos, sin token y por raw.githubusercontent.com (aquí falla).
  deq(t2.log.fetched.map((f) => f.url.replace(/\?t=\d+$/, '')), [`https://raw.githubusercontent.com/${REPO}/requerimientos/requerimientos.json`]);
  assert.equal(t2.T.VR.pubLoaded, false);
  assert.equal(t2.T.vrSlot('incendio', { area: 'x', lat: 9.7, lon: -83.78 }).includes('vr-slot'), true);
  // Si el token se borra después de leer, el listado se oculta.
  const t3 = make();
  await t3.T.vrLoad();
  assert.equal(t3.T.VR.reqs.length, 1);
  t3.ctx.getToken = () => '';
  await t3.T.vrLoad();
  assert.equal(t3.T.VR.loaded, false);
  deq(t3.T.VR.reqs, []);
});

test('sin conexión (con token) usa la copia guardada de la última lectura', async () => {
  const t1 = make();
  await t1.T.vrLoad();
  const copy = Object.fromEntries(t1.ls);
  const t2 = make({ offline: true, localStorage: copy });
  await t2.T.vrLoad();
  assert.equal(t2.T.VR.copia, true);
  assert.equal(t2.T.VR.priv, 'ok');
  deq(t2.T.VR.reqs.map((r) => r.id), ['F-2026-0001']);
  assert.equal(t2.gh.log.length, 0);
});

test('envía la cola al repositorio privado: primero la foto, luego la entrada', async () => {
  const t = make();
  await t.T.vrLoad();
  const e = ENTRY('e1', { foto: 'fotos/F-2026-0001/e1.jpg' });
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: e, foto: 'data:image/jpeg;base64,' + Buffer.from('JPEG').toString('base64') }]);
  await t.T.vrFlush(false);
  deq(t.gh.log.filter((x) => x.startsWith('PUT')), ['PUT fotos/F-2026-0001/e1.jpg', 'PUT verificaciones.json']);
  assert.equal(t.gh.files.get('fotos/F-2026-0001/e1.jpg').text, 'JPEG');
  const doc = JSON.parse(t.gh.files.get('verificaciones.json').text);
  assert.equal(doc.registros['F-2026-0001'].entradas[0].id, 'e1');
  assert.match(t.gh.files.get('verificaciones.json').message, /F-2026-0001/);
  deq(t.T.vrQueue(), []);
  assert.match(t.log.toasts.at(-1), /guardada en GitHub/);
  assert.equal(RQ.currentState(t.T.vrDoc(), 'F-2026-0001').estado, 'cerrada');
  // Nada de lo registrado llega al repositorio público.
  deq([...t.gh.pub.keys()], ['requerimientos.json']);
});

test('si otra persona guardó a la vez, vuelve a leer y no pisa lo suyo', async () => {
  const t = make({
    github: {
      fail: { 'verificaciones.json': [409] },
      onFail: (file, files) => {
        const otro = RQ.addEntry(RQ.emptyDoc(), 'F-2026-0001', ENTRY('otro', { estado: 'en_verificacion', guardado: '2026-12-13T08:00:00Z' })).doc;
        files.set('verificaciones.json', { text: JSON.stringify(otro), sha: 'x9' });
      },
    },
  });
  await t.T.vrLoad();
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('mio'), foto: null }]);
  await t.T.vrFlush(false);
  const doc = JSON.parse(t.gh.files.get('verificaciones.json').text);
  deq(doc.registros['F-2026-0001'].entradas.map((e) => e.id), ['otro', 'mio']);
  deq(t.T.vrQueue(), []);
});

test('una foto que ya estaba subida (envío cortado antes) cuenta como subida', async () => {
  const t = make({ github: { fail: { 'fotos/F-2026-0001/e1.jpg': [422] } } });
  await t.T.vrLoad();
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1', { foto: 'fotos/F-2026-0001/e1.jpg' }), foto: 'data:image/jpeg;base64,QQ==' }]);
  await t.T.vrFlush(false);
  deq(t.T.vrQueue(), []);
  assert.ok(t.gh.files.has('verificaciones.json'));
});

test('sin token, sin señal o con error: la verificación queda en el teléfono', async () => {
  const item = { req: 'F-2026-0001', entrada: ENTRY('e1'), foto: null };
  const noTok = make({ token: '' });
  noTok.T.vrSetQueue([item]);
  await noTok.T.vrFlush(true);
  assert.equal(noTok.T.vrQueue().length, 1);
  assert.match(noTok.log.asked[0], /token/);
  await noTok.T.vrFlush(false);
  assert.equal(noTok.log.asked.length, 1, 'sin pulsar «Enviar» no lleva a Ajustes');

  const off = make({ offline: true });
  off.T.vrSetQueue([item]);
  await off.T.vrFlush(true);
  assert.equal(off.T.vrQueue().length, 1);
  assert.match(off.log.toasts[0], /Sin conexión/);

  const denied = make({ github: { fail: { 'verificaciones.json': [403] } } });
  await denied.T.vrLoad();
  denied.T.vrSetQueue([item]);
  await denied.T.vrFlush(false);
  assert.equal(denied.T.vrQueue().length, 1);
  assert.match(denied.log.toasts.at(-1), /No se pudo enviar: el token no tiene permiso de escritura.*Queda guardada en este teléfono/);
  assert.equal(denied.T.VR.busy, false);
});

test('si el repositorio privado no existe o el token no lo incluye, no escribe en ningún lado', async () => {
  const t = make({ github: { privMissing: true } });
  await t.T.vrLoad();
  assert.equal(t.T.VR.priv, 'falta');
  deq(t.T.VR.reqs.map((r) => r.id), ['F-2026-0001'], 'el listado (datos públicos) sí se ve');
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1'), foto: null }]);
  await t.T.vrFlush(true);
  assert.equal(t.T.vrQueue().length, 1);
  assert.equal(t.gh.log.filter((x) => x.startsWith('PUT')).length, 0);
  assert.match(t.log.toasts.at(-1), /No se encontró el repositorio privado dueno\/ForestAlert-verificaciones/);
});

test('si el repositorio de verificaciones es público, no lee ni escribe nada ahí', async () => {
  const t = make({ github: { privPublic: true } });
  await t.T.vrLoad();
  assert.equal(t.T.VR.priv, 'publico');
  assert.equal(t.gh.log.includes('GET verificaciones.json'), false);
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1', { foto: 'fotos/F-2026-0001/e1.jpg' }), foto: 'data:image/jpeg;base64,QQ==' }]);
  await t.T.vrFlush(true);
  assert.equal(t.T.vrQueue().length, 1);
  assert.equal(t.gh.log.filter((x) => x.startsWith('PUT')).length, 0);
  assert.match(t.log.toasts.at(-1), /es público: no se envía nada/);
});

test('las fotos se descargan del repositorio privado con el token; rutas extrañas no', async () => {
  const mkBtn = (path) => {
    const box = { innerHTML: 'x', children: [], appendChild(c) { this.children.push(c); } };
    return { dataset: { vrFoto: path }, parentNode: box, disabled: false, textContent: '' };
  };
  const t = make({ fetch: async () => ({ ok: true, status: 200, blob: async () => 'BLOB' }) });
  t.ctx.document.createElement = (tag) => ({ tag, appendChild(c) { this.child = c; } });
  const ok = mkBtn('fotos/F-2026-0001/e1.jpg');
  await t.T.vrShowPhoto(ok);
  assert.equal(t.log.fetched.length, 1);
  assert.equal(t.log.fetched[0].url, `https://api.github.com/repos/${PRIV}/contents/fotos/F-2026-0001/e1.jpg`);
  assert.equal(t.log.fetched[0].opts.headers.Authorization, 'Bearer tok');
  assert.equal(ok.parentNode.children[0].child.src, 'blob:foto');

  for (const bad of ['../secreto.jpg', 'fotos/F-2026-0001/e1.png', 'https://otro.sitio/x.jpg', 'fotos/a/b/c.jpg']) {
    await t.T.vrShowPhoto(mkBtn(bad));
  }
  assert.equal(t.log.fetched.length, 1);

  const noTok = make({ token: '' });
  await noTok.T.vrShowPhoto(mkBtn('fotos/F-2026-0001/e1.jpg'));
  assert.equal(noTok.log.fetched.length, 0);
  assert.match(noTok.log.asked[0], /token/);
});

test('cola llena: vrSetQueue avisa en vez de perder la verificación en silencio', () => {
  const t = make({ quota: 50 });
  assert.equal(t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1'), foto: 'data:image/jpeg;base64,' + 'A'.repeat(100) }]), false);
  assert.equal(t.T.vrSetQueue([]), true);
});

test('hueco de verificación solo en el área prioritaria; ids seguros', () => {
  const t = make();
  assert.match(t.T.vrSlot('incendio', { area: 'x', lat: 9.7, lon: -83.78, ultima: '2026-12-12T08:00:00Z' }), /class="vr-slot"/);
  const t2 = make();
  t2.ctx.levelOf = () => 'BAJA';
  vm.runInContext('this.slotBaja = vrSlot("incendio", { area: "y", lat: 1, lon: 1 });', t2.ctx);
  assert.equal(t2.ctx.slotBaja, '');
  assert.match(t.T.vrNewId(), RQ.SAFE_ID);
});

// ------------------------------------------------------------ con código (intermediario)
const CODE = { token: '', inter: true, code: 'ABCD-EFGH-JKMN-PQRS' };

test('con código y sin token: lee todo por el intermediario, nada directo a GitHub', async () => {
  const t = make(CODE);
  await t.T.vrLoad();
  assert.equal(t.T.VR.loaded, true);
  assert.equal(t.T.VR.priv, 'ok');
  assert.equal(t.T.VR.login, 'Ana Mora');
  deq(t.T.VR.reqs.map((r) => r.id), ['F-2026-0001']);
  deq(t.it.log.slice().sort(), ['GET /api/requerimientos', 'GET /api/sesion', 'GET /api/verificaciones']);
  assert.equal(t.gh.log.length, 0);
  assert.equal(t.log.fetched.length, 0);
});

test('con token y código a la vez se usa el token', async () => {
  const t = make(Object.assign({}, CODE, { token: 'tok' }));
  await t.T.vrLoad();
  assert.equal(t.it.log.length, 0);
  assert.ok(t.gh.log.length > 0);
});

test('con código envía la foto y luego la entrada al intermediario', async () => {
  const t = make(CODE);
  await t.T.vrLoad();
  const e = ENTRY('e1', { foto: 'fotos/F-2026-0001/e1.jpg' });
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: e, foto: 'data:image/jpeg;base64,/9j/AA==' }]);
  await t.T.vrFlush(false);
  deq(t.it.log.filter((x) => !x.startsWith('GET')), ['PUT /api/fotos/F-2026-0001/e1.jpg', 'POST /api/verificaciones']);
  assert.equal(t.it.fotos.get('fotos/F-2026-0001/e1.jpg'), '/9j/AA==');
  deq(t.T.vrQueue(), []);
  const st = RQ.currentState(t.T.vrDoc(), 'F-2026-0001');
  assert.equal(st.estado, 'cerrada');
  assert.equal(st.historial[0].firmado_por, 'Ana Mora');
  assert.equal(t.gh.log.length, 0);
  assert.match(t.log.toasts.at(-1), /guardada/);
  // La copia guardada en el teléfono queda utilizable sin señal.
  const copy = JSON.parse(t.ls.get('forestalert.verif.copia.v1'));
  assert.equal(copy.repo, PRIV);
  assert.equal(copy.priv, 'ok');
});

test('con código, más de 50 en cola: se envían en lotes', async () => {
  const t = make(CODE);
  await t.T.vrLoad();
  t.T.vrSetQueue(Array.from({ length: 51 }, (_, i) => ({ req: 'F-2026-0001', entrada: ENTRY(`e${i}`), foto: null })));
  await t.T.vrFlush(false);
  assert.equal(t.it.log.filter((x) => x === 'POST /api/verificaciones').length, 2);
  deq(t.T.vrQueue(), []);
  assert.equal(RQ.currentState(t.T.vrDoc(), 'F-2026-0001').entradas, 51);
});

test('código no válido o anulado: no muestra nada, ni la copia guardada', async () => {
  const t1 = make(CODE);
  await t1.T.vrLoad();
  const copy = Object.fromEntries(t1.ls);
  const t2 = make(Object.assign({}, CODE, { localStorage: copy, interOpts: { status: 401 } }));
  await t2.T.vrLoad();
  assert.equal(t2.T.VR.loaded, false);
  deq(t2.T.VR.reqs, []);
  assert.match(t2.T.VR.error, /no válido o anulado/);
  // Con la cola: queda en el teléfono y avisa.
  t2.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1'), foto: null }]);
  t2.T.VR.loaded = true; t2.T.VR.priv = 'ok';
  await t2.T.vrFlush(false);
  assert.equal(t2.T.vrQueue().length, 1);
  assert.match(t2.log.toasts.at(-1), /código de acceso no es válido o fue anulado.*Queda guardada/);
});

test('con código, si el intermediario no tiene el repositorio privado, no envía nada', async () => {
  const t = make(Object.assign({}, CODE, { interOpts: { privado: 'falta' } }));
  await t.T.vrLoad();
  assert.equal(t.T.VR.priv, 'falta');
  assert.equal(t.it.log.includes('GET /api/verificaciones'), false);
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1'), foto: null }]);
  await t.T.vrFlush(true);
  assert.equal(t.T.vrQueue().length, 1);
  assert.equal(t.it.log.filter((x) => !x.startsWith('GET')).length, 0);
  assert.match(t.log.toasts.at(-1), /intermediario no encuentra el repositorio privado.*avise al administrador/);
});

test('con código las fotos se descargan por el intermediario', async () => {
  const t = make(CODE);
  t.ctx.document.createElement = (tag) => ({ tag, appendChild(c) { this.child = c; } });
  const box = { innerHTML: 'x', children: [], appendChild(c) { this.children.push(c); } };
  const btn = { dataset: { vrFoto: 'fotos/F-2026-0001/e1.jpg' }, parentNode: box, disabled: false, textContent: '' };
  await t.T.vrShowPhoto(btn);
  deq(t.it.log, ['GET /api/fotos/F-2026-0001/e1.jpg']);
  assert.equal(t.log.fetched.length, 0);
  assert.equal(box.children[0].child.src, 'blob:foto');
});

test('sin token ni código pero con intermediario: pide el código', async () => {
  const t = make({ token: '', inter: true });
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1'), foto: null }]);
  await t.T.vrFlush(true);
  assert.match(t.log.asked[0], /código de acceso/);
  assert.equal(t.it.log.length, 0);
});

// ------------------------------------------------- código de verificación en las ventanas
// Huecos (.vr-slot) de mentira, como los que dejan las ventanas de focos y deforestación.
function slotRoot(list) {
  const slots = list.map(([tipo, lat, lon, when]) => ({
    dataset: { vrTipo: tipo, vrLat: String(lat), vrLon: String(lon), vrWhen: when || '' }, innerHTML: '',
  }));
  return { slots, root: { querySelectorAll: (sel) => (sel === '.vr-slot' ? slots : []) } };
}
const rawOk = (data) => async (url) => {
  assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/dueno\/ForestAlert\/requerimientos\/requerimientos\.json\?t=\d+$/);
  return { ok: true, status: 200, json: async () => data };
};

test('sin acceso, la ventana muestra el código y el enlace a Verificar, sin estado', async () => {
  const t = make({ token: '', fetch: rawOk(REQS) });
  await t.T.vrLoad();
  assert.equal(t.T.VR.loaded, false, 'el listado privado sigue sin leerse');
  assert.equal(t.T.VR.pubLoaded, true);
  assert.equal(t.gh.log.length, 0, 'nada por la API de GitHub');
  const { slots, root } = slotRoot([['incendio', 9.7001, -83.7801, '2026-12-12T08:00:00Z']]);
  t.T.vrFillSlots(root);
  const html = slots[0].innerHTML;
  assert.match(html, /Código de verificación: <b class="vr-code">F-2026-0001<\/b>/);
  assert.match(html, /href="#verificar=F-2026-0001" data-vr-show="F-2026-0001">Abrir en Verificar/);
  assert.doesNotMatch(html, /data-vr-open/, 'sin acceso no se ofrece registrar');
  assert.doesNotMatch(html, /Pendiente|v-badge/, 'sin acceso no se muestra el estado');
});

test('con acceso, la ventana muestra código, estado, enlace y Registrar', async () => {
  const t = make();
  await t.T.vrLoad();
  const { slots, root } = slotRoot([['incendio', 9.7, -83.78, '2026-12-12T08:00:00Z']]);
  t.T.vrFillSlots(root);
  const html = slots[0].innerHTML;
  assert.match(html, /<b class="vr-code">F-2026-0001<\/b>/);
  assert.match(html, /v-badge/);
  assert.match(html, /data-vr-show="F-2026-0001"/);
  assert.match(html, /data-vr-open="F-2026-0001">Registrar verificación/);
});

test('alerta del área prioritaria que todavía no tiene requerimiento: lo dice, sin código', async () => {
  const t = make({ token: '', fetch: rawOk(REQS) });
  await t.T.vrLoad();
  // Otro tipo y un punto lejano: ninguno tiene requerimiento.
  const { slots, root } = slotRoot([['deforestacion', 9.7, -83.78, '2026-12-12'], ['incendio', 10.5, -84.5, '2026-12-12T08:00:00Z']]);
  t.T.vrFillSlots(root);
  for (const sl of slots) {
    assert.match(sl.innerHTML, /entra al listado en la próxima actualización/);
    assert.doesNotMatch(sl.innerHTML, /data-vr-show/);
  }
});

test('lista pública: sin señal usa la última copia; si no hay copia, deja el hueco vacío', async () => {
  const t1 = make({ token: '', fetch: rawOk(REQS) });
  await t1.T.vrLoad();
  const copy = Object.fromEntries(t1.ls);
  const t2 = make({ token: '', localStorage: copy, fetch: async () => { throw new TypeError('Failed to fetch'); } });
  await t2.T.vrLoadPublic();
  assert.equal(t2.T.VR.pubLoaded, true);
  deq(t2.T.VR.pub.map((r) => r.id), ['F-2026-0001']);
  const t3 = make({ token: '', fetch: async () => { throw new TypeError('Failed to fetch'); } });
  await t3.T.vrLoadPublic();
  const { slots, root } = slotRoot([['incendio', 9.7, -83.78, '2026-12-12T08:00:00Z']]);
  slots[0].innerHTML = 'viejo';
  t3.T.vrFillSlots(root);
  assert.equal(slots[0].innerHTML, '');
  // Rama sin el archivo todavía: lista vacía, la ventana dice que entra en la próxima actualización.
  const t4 = make({ token: '', fetch: async () => ({ ok: false, status: 404 }) });
  await t4.T.vrLoadPublic();
  assert.equal(t4.T.VR.pubLoaded, true);
  t4.T.vrFillSlots(root);
  assert.match(slots[0].innerHTML, /próxima actualización/);
});

test('enlace #verificar=: solo códigos válidos', () => {
  const t = make();
  const at = (h) => { t.ctx.location.hash = h; return t.T.parseVerifHash(); };
  assert.equal(at('#verificar=D-2026-0001'), 'D-2026-0001');
  assert.equal(at('#verificar=I-2026-0123'), 'I-2026-0123');
  assert.equal(at('#verificar=D-2026-0001%3Cscript%3E'), '');
  assert.equal(at('#verificar=../x'), '');
  assert.equal(at('#verificar=%E0%A4%A'), '', 'codificación rota');
  assert.equal(at('#foco=9.7,-83.7'), '');
  assert.equal(at(''), '');
});

test('Abrir en Verificar: cierra la ventana, pasa a la pestaña y muestra la tarjeta aunque el filtro la oculte', async () => {
  const t = make();
  await t.T.vrLoad();
  // La tarjeta de mentira y el resto de la pestaña.
  const card = { classList: { list: new Set(), add(c) { this.list.add(c); }, remove(c) { this.list.delete(c); } }, scrolled: 0, scrollIntoView() { this.scrolled += 1; } };
  const est = { value: 'cerrada' };
  const tipo = { value: 'deforestacion' };
  t.ctx.$ = (sel) => (sel === '#vr-list [data-vr-id="F-2026-0001"]' ? card : sel === '#vr-estado' ? est : sel === '#vr-tipo' ? tipo : null);
  t.ctx.prefs.vrEstado = 'cerrada'; // la alerta está pendiente: con este filtro no se ve
  t.ctx.prefs.tab = 'mapa';
  t.T.vrShow('F-2026-0001');
  deq(t.log.tabs, ['verificar']);
  assert.equal(t.log.closed, 1);
  assert.equal(t.log.popupClosed, 1);
  // selectTab de verdad vuelve a leer y llama a vrRender; aquí se hace a mano.
  t.T.vrScrollToTarget();
  assert.equal(t.ctx.prefs.vrEstado, 'todas');
  assert.equal(t.ctx.prefs.vrTipo, 'todos');
  assert.equal(est.value, 'todas');
  assert.equal(card.scrolled, 1);
  assert.ok(card.classList.list.has('vr-target'));
  assert.equal(t.T.VR.target, '');
  // Un código que no existe: aviso, sin moverse de pestaña más de una vez.
  t.T.vrShow('D-2026-9999');
  t.T.vrScrollToTarget();
  assert.match(t.log.toasts.pop(), /D-2026-9999 no está en el listado/);
  // Algo que no es un código: no hace nada.
  t.T.vrShow('<b>');
  deq(t.log.tabs, ['verificar', 'verificar']);
});

test('Abrir en Verificar sin acceso: la tarjeta queda pendiente hasta que se lea el listado', async () => {
  const t = make({ token: '', fetch: rawOk(REQS) });
  await t.T.vrLoad();
  t.ctx.prefs.tab = 'mapa';
  t.T.vrShow('F-2026-0001');
  t.T.vrScrollToTarget();
  assert.equal(t.T.VR.target, 'F-2026-0001', 'espera a que la persona escriba su código o token');
  assert.equal(t.log.toasts.length, 0);
});
