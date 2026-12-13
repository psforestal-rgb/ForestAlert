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
const REQS = {
  version: 1,
  requerimientos: [{
    id: 'F-2026-0001', tipo: 'incendio', area: 'cr-prioritaria', lat: 9.7, lon: -83.78, n: 1,
    primera: '2026-12-12T08:00:00Z', ultima: '2026-12-12T08:00:00Z', puntos: [[9.7, -83.78]],
    actualizado: '2026-12-12T09:00:00Z',
  }],
};

// GitHub de mentira: archivos de la rama «verificaciones» con su sha.
function fakeGitHub(opts) {
  opts = opts || {};
  const files = new Map();
  let n = 0;
  if (!opts.noBranch) files.set('requerimientos.json', { text: JSON.stringify(REQS), sha: 'r0' });
  const log = [];
  const fail = Object.assign({}, opts.fail || {}); // {ruta: [status, ...]} para los PUT
  const err = (status) => { const e = new Error('GitHub ' + status); e.status = status; return e; };
  async function gh(p, o) {
    o = o || {};
    const m = /^\/repos\/([^/]+\/[^/]+)\/contents\/([^?]+)(?:\?ref=(.*))?$/.exec(p);
    if (p === '/user') return { login: 'guardaparques' };
    if (!m || m[1] !== REPO) throw err(404);
    const file = decodeURIComponent(m[2]);
    const method = o.method || 'GET';
    log.push(`${method} ${file}`);
    if (method === 'GET') {
      assert.equal(o.cache, 'no-store', 'las lecturas no pueden salir de la caché del navegador');
      assert.equal(m[3], 'verificaciones');
      if (opts.noBranch || !files.has(file)) throw err(404);
      const f = files.get(file);
      return { sha: f.sha, size: f.text.length, encoding: 'base64', content: Buffer.from(f.text, 'utf8').toString('base64') };
    }
    const body = JSON.parse(o.body);
    assert.equal(body.branch, 'verificaciones');
    if (opts.noBranch) throw err(404);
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
  return { gh, files, log };
}

function make(opts) {
  opts = opts || {};
  const gh = fakeGitHub(opts.github);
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
    fetch: async (url) => {
      log.fetched.push(url);
      const m = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/verificaciones\/([^?]+)\?t=\d+$/.exec(url);
      assert.ok(m, url);
      const f = gh.files.get(decodeURIComponent(m[2]));
      if (!f || opts.github && opts.github.noBranch) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => JSON.parse(f.text) };
    },
    // Las esperas entre reintentos terminan enseguida; el envío diferido (vrFlush programado) no corre.
    setTimeout: (f, ms) => { log.timers = (log.timers || 0) + 1; if (ms !== undefined && ms <= 5000) Promise.resolve().then(f); return 0; },
    prefs: { vrEstado: 'abiertas', vrTipo: 'todos' },
    savePrefs() {},
    $: () => null,
    $$: () => [],
    esc: (s) => String(s),
    cnt: (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`,
    tz: () => 'America/Costa_Rica',
    repo: () => (opts.noRepo ? null : { nombre: REPO, rama: 'main' }),
    getToken: () => (opts.token === undefined ? 'tok' : opts.token),
    gh: gh.gh,
    b64encode: (t) => Buffer.from(t, 'utf8').toString('base64'),
    b64decode: (t) => Buffer.from(t, 'base64').toString('utf8'),
    encPath: (p) => p.split('/').map(encodeURIComponent).join('/'),
    toast: (m) => log.toasts.push(m),
    askForToken: (m) => log.asked.push(m),
    M: { isPriority: (n) => n === 'PRIORITARIA' },
    levelOf: () => 'PRIORITARIA',
    MAX_CARDS: 150,
    console,
  };
  ctx.storage = {
    get(k) { try { const v = ctx.localStorage.getItem(k); return v === null ? null : JSON.parse(v); } catch (e) { return null; } },
    set(k, v) { try { ctx.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* lleno */ } },
    del(k) { ctx.localStorage.removeItem(k); },
  };
  vm.createContext(ctx);
  vm.runInContext(`${block}\nthis.T = { VR, vrLoad, vrFlush, vrQueue, vrSetQueue, vrDoc, vrSlot, vrNewId, VR_QUEUE_KEY };`, ctx);
  return { T: ctx.T, gh, log, ls, ctx };
}

const ENTRY = (id, extra) => Object.assign({
  id, guardado: '2026-12-13T09:00:00Z', estado: 'cerrada', resultado: 'sin_fuego', metodo: ['sig'], no_accesible: false,
  denuncia: false, duplicado_de: null, fecha: '2026-12-13', responsable: 'Pablo', notas: 'nada', foto: null, autor: null,
}, extra || {});

test('lee el listado con token (API) y sin token (raw); sin rama queda «sin crear»', async () => {
  const t1 = make();
  await t1.T.vrLoad();
  assert.equal(t1.T.VR.loaded, true);
  assert.equal(t1.T.VR.missing, false);
  deq(t1.T.VR.reqs.map((r) => r.id), ['F-2026-0001']);
  deq(t1.gh.log, ['GET requerimientos.json', 'GET verificaciones.json']);
  assert.equal(t1.log.fetched.length, 0);

  const t2 = make({ token: '' });
  await t2.T.vrLoad();
  assert.equal(t2.T.VR.reqs.length, 1);
  assert.equal(t2.log.fetched.length, 2);
  assert.equal(t2.gh.log.length, 0, 'sin token no usa la API');

  const t3 = make({ github: { noBranch: true } });
  await t3.T.vrLoad();
  assert.equal(t3.T.VR.loaded, true);
  assert.equal(t3.T.VR.missing, true);
  deq(t3.T.VR.reqs, []);
});

test('sin conexión usa la copia guardada de la última lectura', async () => {
  const t1 = make();
  await t1.T.vrLoad();
  const copy = Object.fromEntries(t1.ls);
  const t2 = make({ offline: true, localStorage: copy });
  await t2.T.vrLoad();
  assert.equal(t2.T.VR.copia, true);
  deq(t2.T.VR.reqs.map((r) => r.id), ['F-2026-0001']);
  assert.equal(t2.gh.log.length, 0);
});

test('envía la cola: primero la foto, luego la entrada; la cola queda vacía', async () => {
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
  assert.match(denied.log.toasts.at(-1), /No se pudo enviar: GitHub 403.*Queda guardada en este teléfono/);
  assert.equal(denied.T.VR.busy, false);
});

test('si la rama aún no existe no intenta escribir', async () => {
  const t = make({ github: { noBranch: true } });
  t.T.vrSetQueue([{ req: 'F-2026-0001', entrada: ENTRY('e1'), foto: null }]);
  await t.T.vrFlush(true);
  assert.equal(t.T.vrQueue().length, 1);
  assert.equal(t.gh.log.filter((x) => x.startsWith('PUT')).length, 0);
  assert.match(t.log.toasts.at(-1), /todavía no existe/);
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
