// Intermediario para guardaparques (worker/intermediario.mjs), con GitHub simulado en memoria.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  manejar, config, generarCodigo, normalizarCodigo, igualSeguro, esJpegB64, guardadoValido,
  limpiarNombre, prepararEntradas, b64DeTexto, textoDeB64, huella, _reiniciarCache,
  disparoHorario, HORARIO_MIN_MS,
} from '../worker/intermediario.mjs';

const REPO = 'dueno/ForestAlert';
const PRIV = 'dueno/ForestAlert-verificaciones';
const ORIGEN = 'https://dueno.github.io';
const ADMIN = 'ABCD-EFGH-JKMN-PQRS';
const BASE = 'https://intermediario.ejemplo.workers.dev';

const REQS = {
  requerimientos: [
    { id: 'D-2026-0001', tipo: 'deforestacion', lat: 9.7, lon: -83.8 },
    { id: 'D-2026-0002', tipo: 'deforestacion', lat: 9.71, lon: -83.81 },
    { id: 'I-2026-0001', tipo: 'incendio', lat: 9.6, lon: -83.7 },
    { id: 'I-2026-0002', tipo: 'incendio', lat: 9.61, lon: -83.71 },
  ],
};
// JPEG mínimo: FF D8 FF E0 ...
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]).toString('base64');

// ------------------------------------------------------------------ GitHub falso
let gh;
function nuevoGitHub() {
  return {
    archivos: new Map(), // `${repo}:${ref}:${path}` -> {texto|bytes, sha}
    privado: { existe: true, private: true },
    runs: [],
    despachos: [],
    llamadas: [],
    conflictosPendientes: 0, // PUT de verificaciones.json que responden 409 antes de aceptar
    fallaToken: 0, // responde este status a todo (401/403)
    caduca: '2027-06-01 00:00:00 -0600',
    seq: 0,
  };
}
const clave = (repo, ref, path) => `${repo}:${ref || 'main'}:${path}`;
function poner(repo, path, data, ref) {
  gh.seq += 1;
  const texto = typeof data === 'string' ? data : JSON.stringify(data);
  gh.archivos.set(clave(repo, ref, path), { texto, sha: `sha${gh.seq}` });
}
function leer(repo, path, ref) {
  const f = gh.archivos.get(clave(repo, ref, path));
  return f ? JSON.parse(f.texto) : null;
}
function resp(status, body, headers) {
  const h = Object.assign({ 'github-authentication-token-expiration': gh.caduca }, headers || {});
  if (body === undefined || body === null) return new Response(null, { status, headers: h });
  if (typeof body === 'string' || body instanceof Uint8Array) return new Response(body, { status, headers: h });
  return new Response(JSON.stringify(body), { status, headers: Object.assign({ 'Content-Type': 'application/json' }, h) });
}

globalThis.fetch = async (input, init) => {
  init = init || {};
  const url = new URL(typeof input === 'string' ? input : input.url);
  const metodo = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers || {});
  gh.llamadas.push(`${metodo} ${url.pathname}${url.search}`);
  assert.equal(url.origin, 'https://api.github.com', 'solo se llama a la API de GitHub');
  assert.equal(headers.get('Authorization'), 'Bearer token-secreto');
  assert.ok(headers.get('User-Agent'), 'GitHub exige User-Agent');
  if (gh.fallaToken) return resp(gh.fallaToken, { message: 'Bad credentials' });
  const p = decodeURIComponent(url.pathname);

  if (p === `/repos/${PRIV}` && metodo === 'GET') {
    return gh.privado.existe ? resp(200, { full_name: PRIV, private: gh.privado.private }) : resp(404, { message: 'Not Found' });
  }
  let m = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(p);
  if (m) {
    const [, repo, path] = m;
    const ref = url.searchParams.get('ref') || 'main';
    const f = gh.archivos.get(clave(repo, ref, path));
    if (metodo === 'GET') {
      if (!f) return resp(404, { message: 'Not Found' });
      if ((headers.get('Accept') || '').includes('raw')) return resp(200, f.bytes || f.texto);
      if (f.bytes) return resp(200, { type: 'file', encoding: 'base64', content: Buffer.from(f.bytes).toString('base64'), sha: f.sha });
      return resp(200, { type: 'file', encoding: 'base64', content: Buffer.from(f.texto).toString('base64'), sha: f.sha });
    }
    if (metodo === 'PUT') {
      const body = JSON.parse(init.body);
      if (path === 'verificaciones.json' && gh.conflictosPendientes > 0) {
        gh.conflictosPendientes -= 1;
        // Otro guardó a la vez: cambia el archivo y rechaza este envío.
        const doc = leer(repo, path) || { version: 1, registros: {} };
        doc.registros['D-2026-0002'] = { entradas: [{ id: 'otro1', estado: 'pendiente', guardado: '2026-12-10T00:00:00Z' }] };
        poner(repo, path, doc);
        return resp(409, { message: 'sha mismatch' });
      }
      if (f && !body.sha) return resp(422, { message: '"sha" wasn\'t supplied.' });
      if (f && body.sha !== f.sha) return resp(409, { message: 'sha mismatch' });
      if (!f && body.sha) return resp(409, { message: 'sha mismatch' });
      const bytes = Buffer.from(body.content, 'base64');
      gh.seq += 1;
      if (path.endsWith('.jpg')) gh.archivos.set(clave(repo, ref, path), { bytes: new Uint8Array(bytes), sha: `sha${gh.seq}` });
      else gh.archivos.set(clave(repo, ref, path), { texto: bytes.toString('utf8'), sha: `sha${gh.seq}` });
      gh.ultimoMensaje = body.message;
      return resp(f ? 200 : 201, { content: { sha: `sha${gh.seq}` } });
    }
  }
  m = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/(runs|dispatches)$/.exec(p);
  if (m) {
    assert.equal(m[1], REPO, 'las ejecuciones son del repositorio público');
    if (m[3] === 'runs') return resp(200, { total_count: gh.runs.length, workflow_runs: gh.runs.slice(0, 1) });
    if (metodo === 'POST') { gh.despachos.push(JSON.parse(init.body)); return resp(204); }
  }
  return resp(404, { message: 'Not Found' });
};

const ENV = (extra) => Object.assign({
  REPO, REPO_PRIVADO: PRIV, RAMA: 'main', RAMA_REQUERIMIENTOS: 'requerimientos', WORKFLOW: 'forestalert.yml',
  ORIGENES: ORIGEN, ADMIN_NOMBRE: 'Pablo', GH_TOKEN: 'token-secreto', ADMIN_CODE: ADMIN,
}, extra || {});

async function pedir(metodo, ruta, { codigo, body, origen = ORIGEN, env, ip } = {}) {
  const headers = {};
  if (codigo) headers.Authorization = `Bearer ${codigo}`;
  if (origen) headers.Origin = origen;
  if (ip) headers['CF-Connecting-IP'] = ip;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await manejar(new Request(BASE + ruta, { method: metodo, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env || ENV());
  const tipo = r.headers.get('Content-Type') || '';
  const data = tipo.includes('json') ? await r.json() : null;
  return { status: r.status, data, r };
}

function entrada(id, extra) {
  return Object.assign({
    id, guardado: '2026-12-12T15:00:00.000Z', estado: 'cerrada', resultado: 'sin_permiso', metodo: ['campo'],
    no_accesible: false, denuncia: true, duplicado_de: null, fecha: '2026-12-12', responsable: 'Ana', notas: 'Tala reciente', foto: null,
  }, extra || {});
}

async function crearCodigo(nombre, rol) {
  const r = await pedir('POST', '/api/accesos', { codigo: ADMIN, body: { nombre, rol } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

beforeEach(() => {
  gh = nuevoGitHub();
  _reiniciarCache();
  poner(REPO, 'requerimientos.json', REQS, 'requerimientos');
});

// ------------------------------------------------------------------ utilidades
test('códigos: formato, normalización y comparación', async () => {
  const vistos = new Set();
  for (let i = 0; i < 200; i += 1) {
    const c = generarCodigo();
    assert.match(c, /^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/);
    vistos.add(c);
  }
  assert.equal(vistos.size, 200);
  assert.equal(normalizarCodigo(' abcd-efgh jkmn-pqrs '), 'ABCDEFGHJKMNPQRS');
  const h = await huella('X');
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(igualSeguro(h, await huella('X')));
  assert.ok(!igualSeguro(h, await huella('Y')));
  assert.ok(!igualSeguro('', ''));
  // Reparto sin sesgo: bytes >= 248 se descartan.
  let n = 0;
  const c = generarCodigo((k) => { n += 1; return Uint8Array.from({ length: k }, (_, i) => (n === 1 && i < 4 ? 250 : i)); });
  assert.match(c, /^[2-9A-HJKMNP-Z-]{19}$/);
});

test('utilidades: nombres, JPEG, fechas y base64', () => {
  assert.equal(limpiarNombre('  Ana\n  María\u0007 '), 'Ana María');
  assert.equal(limpiarNombre('x'.repeat(200)).length, 80);
  assert.ok(esJpegB64(JPEG_B64));
  assert.ok(!esJpegB64(Buffer.from('<svg></svg>').toString('base64')));
  assert.ok(!esJpegB64('no es base64!'));
  assert.ok(!esJpegB64('A'.repeat(3 * 1024 * 1024)));
  const ahora = Date.parse('2026-12-13T12:00:00Z');
  assert.ok(guardadoValido('2026-12-13T11:00:00.000Z', ahora));
  assert.ok(!guardadoValido('2027-01-01T00:00:00Z', ahora));
  assert.ok(!guardadoValido('ayer', ahora));
  assert.equal(textoDeB64(b64DeTexto('Ñandú ✅')), 'Ñandú ✅');
});

test('config: detecta lo que falta', () => {
  assert.deepEqual(config(ENV()).errores, []);
  const c = config({ REPO: 'x', GH_TOKEN: '' });
  assert.ok(c.errores.some((e) => e.includes('REPO')));
  assert.ok(c.errores.some((e) => e.includes('GH_TOKEN')));
  assert.ok(config(ENV({ REPO_PRIVADO: REPO })).errores.some((e) => e.includes('mismo')));
  assert.equal(config({ REPO }).priv, `${REPO}-verificaciones`);
});

// ------------------------------------------------------------------ entrada y acceso
test('salud sin código; el resto pide código válido', async () => {
  const s = await pedir('GET', '/api/salud');
  assert.equal(s.status, 200);
  assert.equal(s.data.ok, true);
  assert.equal((await pedir('GET', '/api/sesion')).status, 401);
  assert.equal((await pedir('GET', '/api/sesion', { codigo: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' })).status, 401);
  assert.equal((await pedir('GET', '/api/sesion', { codigo: 'corto' })).status, 401);
  const mal = await pedir('GET', '/api/sesion', { codigo: ADMIN, env: ENV({ GH_TOKEN: '' }) });
  assert.equal(mal.status, 503);
  const sm = await pedir('GET', '/api/salud', { env: ENV({ GH_TOKEN: '' }) });
  assert.equal(sm.data.ok, false);
  assert.ok(!JSON.stringify(sm.data).includes('token-secreto'));
});

test('CORS: solo el origen configurado', async () => {
  const otro = await pedir('GET', '/api/sesion', { codigo: ADMIN, origen: 'https://malo.example' });
  assert.equal(otro.status, 403);
  assert.equal(otro.r.headers.get('Access-Control-Allow-Origin'), null);
  const pre = await manejar(new Request(BASE + '/api/verificaciones', { method: 'OPTIONS', headers: { Origin: ORIGEN } }), ENV());
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), ORIGEN);
  assert.match(pre.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  const ok = await pedir('GET', '/api/sesion', { codigo: ADMIN });
  assert.equal(ok.r.headers.get('Access-Control-Allow-Origin'), ORIGEN);
  assert.equal(ok.r.headers.get('Cache-Control'), 'no-store');
});

test('administrador: sesión con caducidad del token; código corto no vale', async () => {
  const s = await pedir('GET', '/api/sesion', { codigo: 'abcd efgh-jkmn-pqrs' });
  assert.equal(s.status, 200);
  assert.deepEqual(
    { nombre: s.data.nombre, rol: s.data.rol, privado: s.data.privado },
    { nombre: 'Pablo', rol: 'admin', privado: 'ok' },
  );
  assert.equal(s.data.token_caduca, gh.caduca);
  _reiniciarCache();
  const corto = await pedir('GET', '/api/sesion', { codigo: 'ABCD-EFGH-JKMN-PQRS', env: ENV({ ADMIN_CODE: 'ABCD-EFGH' }) });
  assert.equal(corto.status, 401);
});

test('crear, usar y anular el código de un guardaparque', async () => {
  const nuevo = await crearCodigo('Ana Mora', 'guardaparque');
  assert.match(nuevo.codigo, /^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){3}$/);
  assert.equal(nuevo.acceso.nombre, 'Ana Mora');
  assert.equal(nuevo.acceso.creado_por, 'Pablo');
  assert.equal(nuevo.acceso.hash, undefined);
  // En el repositorio privado solo queda la huella, nunca el código.
  const guardado = gh.archivos.get(clave(PRIV, 'main', 'accesos.json')).texto;
  assert.ok(!guardado.includes(nuevo.codigo) && !guardado.includes(normalizarCodigo(nuevo.codigo)));
  assert.ok(guardado.includes(await huella(normalizarCodigo(nuevo.codigo))));

  const s = await pedir('GET', '/api/sesion', { codigo: nuevo.codigo.toLowerCase() });
  assert.equal(s.status, 200);
  assert.equal(s.data.rol, 'guardaparque');
  assert.equal(s.data.token_caduca, undefined);
  // Un guardaparque no maneja códigos.
  assert.equal((await pedir('GET', '/api/accesos', { codigo: nuevo.codigo })).status, 403);
  assert.equal((await pedir('POST', '/api/accesos', { codigo: nuevo.codigo, body: { nombre: 'X' } })).status, 403);

  const lista = await pedir('GET', '/api/accesos', { codigo: ADMIN });
  assert.equal(lista.data.accesos.length, 1);
  assert.ok(!JSON.stringify(lista.data).includes('hash'));

  const anul = await pedir('DELETE', `/api/accesos/${nuevo.acceso.id}`, { codigo: ADMIN });
  assert.equal(anul.status, 200);
  assert.equal(anul.data.nombre, 'Ana Mora');
  // Deja de servir enseguida.
  assert.equal((await pedir('GET', '/api/sesion', { codigo: nuevo.codigo })).status, 401);
  assert.ok(leer(PRIV, 'accesos.json').accesos[0].revocado);
  // El administrador inicial no se puede anular por aquí; un id inexistente da 404.
  assert.equal((await pedir('DELETE', '/api/accesos/admin', { codigo: ADMIN })).status, 404);
  assert.equal((await pedir('DELETE', '/api/accesos/abcdef0123', { codigo: ADMIN })).status, 404);
  // Validación del nombre y el rol.
  assert.equal((await pedir('POST', '/api/accesos', { codigo: ADMIN, body: { nombre: '  ' } })).status, 400);
  assert.equal((await pedir('POST', '/api/accesos', { codigo: ADMIN, body: { nombre: 'X', rol: 'dueño' } })).status, 400);
});

test('un segundo administrador creado con código puede manejar códigos', async () => {
  const adm = await crearCodigo('Luis', 'admin');
  const otro = await pedir('POST', '/api/accesos', { codigo: adm.codigo, body: { nombre: 'Eva' } });
  assert.equal(otro.status, 200);
  assert.equal(otro.data.acceso.creado_por, 'Luis');
  assert.equal(otro.data.acceso.rol, 'guardaparque');
});

// ------------------------------------------------------------------ repositorio privado
test('si el repositorio de verificaciones es público, no se lee ni se escribe nada', async () => {
  gh.privado.private = false;
  poner(PRIV, 'verificaciones.json', { version: 1, registros: {} });
  const v = await pedir('GET', '/api/verificaciones', { codigo: ADMIN });
  assert.equal(v.status, 409);
  assert.equal(v.data.privado, 'publico');
  const p = await pedir('POST', '/api/verificaciones', { codigo: ADMIN, body: { items: [{ req: 'D-2026-0001', entrada: entrada('e1') }] } });
  assert.equal(p.status, 409);
  assert.equal((await pedir('POST', '/api/accesos', { codigo: ADMIN, body: { nombre: 'X' } })).status, 409);
  assert.ok(!gh.llamadas.some((l) => l.includes(`/repos/${PRIV}/contents`)), gh.llamadas.join('\n'));
  // Sin repositorio privado tampoco: solo entra el administrador inicial.
  _reiniciarCache();
  gh.privado.existe = false;
  const s = await pedir('GET', '/api/sesion', { codigo: ADMIN });
  assert.equal(s.data.privado, 'falta');
});

// ------------------------------------------------------------------ verificaciones
test('guardar verificaciones: firma del intermediario, solo agregar, sin campos de más', async () => {
  const ana = await crearCodigo('Ana Mora', 'guardaparque');
  const e = entrada('e1', { autor: 'impostor', firmado_por: 'Otro', hackeo: 1, guardado: '2099-01-01T00:00:00Z' });
  const r = await pedir('POST', '/api/verificaciones', { codigo: ana.codigo, body: { items: [{ req: 'D-2026-0001', entrada: e }] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.agregadas, 1);
  const doc = leer(PRIV, 'verificaciones.json');
  const guardada = doc.registros['D-2026-0001'].entradas[0];
  assert.equal(guardada.firmado_por, 'Ana Mora');
  assert.equal(guardada.acceso, ana.acceso.id);
  assert.equal(guardada.autor, null);
  assert.equal(guardada.hackeo, undefined);
  assert.ok(Date.parse(guardada.guardado) < Date.now() + 1000, 'fecha futura reemplazada');
  assert.ok(guardada.recibido);
  assert.match(gh.ultimoMensaje, /D-2026-0001 \(Ana Mora\)/);

  // La misma entrada otra vez no se repite ni se pisa.
  const otra = await pedir('POST', '/api/verificaciones', { codigo: ana.codigo, body: { items: [{ req: 'D-2026-0001', entrada: entrada('e1', { notas: 'cambiada' }) }] } });
  assert.equal(otra.data.agregadas, 0);
  assert.equal(leer(PRIV, 'verificaciones.json').registros['D-2026-0001'].entradas[0].notas, 'Tala reciente');

  const lista = await pedir('GET', '/api/verificaciones', { codigo: ana.codigo });
  assert.equal(lista.data.doc.registros['D-2026-0001'].entradas.length, 1);
});

test('guardar: rechaza alertas desconocidas, entradas no válidas y fotos ajenas', async () => {
  const casos = [
    [{ items: [] }, /ninguna/],
    [{ items: Array.from({ length: 51 }, (_, i) => ({ req: 'D-2026-0001', entrada: entrada(`e${i}`) })) }, /50/],
    [{ items: [{ req: 'D-9999-0001', entrada: entrada('e1') }] }, /no está/],
    [{ items: [{ req: '../x', entrada: entrada('e1') }] }, /sin alerta/],
    [{ items: [{ req: 'D-2026-0001', entrada: entrada('mal id!') }] }, /Identificador/],
    [{ items: [{ req: 'D-2026-0001', entrada: entrada('e1', { resultado: null }) }] }, /resultado/],
    [{ items: [{ req: 'D-2026-0001', entrada: entrada('e1', { resultado: 'incendio_activo' }) }] }, /no corresponde/],
    [{ items: [{ req: 'D-2026-0001', entrada: entrada('e1', { responsable: '' }) }] }, /responsable/],
    [{ items: [{ req: 'D-2026-0001', entrada: entrada('e1', { foto: 'fotos/D-2026-0002/e1.jpg' }) }] }, /foto/],
    [{ items: [{ req: 'D-2026-0001', entrada: entrada('e1', { fecha: '2026-13-40' }) }] }, /fecha/],
  ];
  for (const [body, re] of casos) {
    const r = await pedir('POST', '/api/verificaciones', { codigo: ADMIN, body });
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(r.data.error, re);
  }
  assert.equal(leer(PRIV, 'verificaciones.json'), null, 'no se guardó nada');
  // JSON roto.
  const roto = await manejar(new Request(BASE + '/api/verificaciones', {
    method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, Origin: ORIGEN }, body: '{no',
  }), ENV());
  assert.equal(roto.status, 400);
});

test('guardar: si otro guardó a la vez, vuelve a leer y une sin pisar', async () => {
  gh.conflictosPendientes = 1;
  const r = await pedir('POST', '/api/verificaciones', {
    codigo: ADMIN,
    body: { items: [{ req: 'D-2026-0001', entrada: entrada('e1', { foto: 'fotos/D-2026-0001/e1.jpg' }) }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const doc = leer(PRIV, 'verificaciones.json');
  assert.ok(doc.registros['D-2026-0001']);
  assert.ok(doc.registros['D-2026-0002'], 'se conserva lo que guardó el otro');
  assert.equal(doc.registros['D-2026-0001'].entradas[0].firmado_por, 'Pablo');
  // Si sigue chocando, error claro (no «inesperado»).
  gh.conflictosPendientes = 10;
  const r2 = await pedir('POST', '/api/verificaciones', { codigo: ADMIN, body: { items: [{ req: 'D-2026-0001', entrada: entrada('e2') }] } });
  assert.equal(r2.status, 409);
  assert.match(r2.data.error, /al mismo tiempo/);
});

// ------------------------------------------------------------------ fotos
test('fotos: solo JPEG, sin reemplazar, y se pueden ver', async () => {
  const ruta = '/api/fotos/D-2026-0001/e1.jpg';
  const r = await pedir('PUT', ruta, { codigo: ADMIN, body: { contenido: JPEG_B64 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.nueva, true);
  const otra = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 1, 2, 3, 4]).toString('base64');
  const r2 = await pedir('PUT', ruta, { codigo: ADMIN, body: { contenido: otra } });
  assert.equal(r2.data.nueva, false);
  const ver = await pedir('GET', ruta, { codigo: ADMIN });
  assert.equal(ver.status, 200);
  assert.equal(ver.r.headers.get('Content-Type'), 'image/jpeg');
  const bytes = new Uint8Array(await ver.r.arrayBuffer());
  assert.deepEqual(Buffer.from(bytes).toString('base64'), JPEG_B64, 'la primera no se reemplazó');

  const svg = Buffer.from('<svg onload=alert(1)>').toString('base64');
  assert.equal((await pedir('PUT', '/api/fotos/D-2026-0001/e2.jpg', { codigo: ADMIN, body: { contenido: svg } })).status, 400);
  assert.equal((await pedir('PUT', '/api/fotos/..%2F..%2Fx/e2.jpg', { codigo: ADMIN, body: { contenido: JPEG_B64 } })).status, 404);
  assert.equal((await pedir('PUT', '/api/fotos/D-2026-0001/e2.png', { codigo: ADMIN, body: { contenido: JPEG_B64 } })).status, 404);
  assert.equal((await pedir('GET', '/api/fotos/D-2026-0001/nada.jpg', { codigo: ADMIN })).status, 404);
  assert.equal((await pedir('GET', ruta)).status, 401);
});

// ------------------------------------------------------------------ 🔄
test('actualizar: una ejecución cada 10 minutos para todos', async () => {
  const ahora = Date.now();
  gh.runs = [{ status: 'completed', created_at: new Date(ahora - 3 * 60 * 1000).toISOString() }];
  let r = await pedir('POST', '/api/actualizar', { codigo: ADMIN });
  assert.equal(r.data.pedida, false);
  gh.runs = [{ status: 'in_progress', created_at: new Date(ahora - 30 * 60 * 1000).toISOString() }];
  r = await pedir('POST', '/api/actualizar', { codigo: ADMIN });
  assert.deepEqual([r.data.pedida, r.data.en_curso], [false, true]);
  assert.equal(gh.despachos.length, 0);
  gh.runs = [{ status: 'completed', created_at: new Date(ahora - 30 * 60 * 1000).toISOString() }];
  r = await pedir('POST', '/api/actualizar', { codigo: ADMIN });
  assert.equal(r.data.pedida, true);
  assert.deepEqual(gh.despachos, [{ ref: 'main' }]);
  gh.runs = [];
  r = await pedir('POST', '/api/actualizar', { codigo: ADMIN });
  assert.equal(r.data.pedida, true);
});

test('disparo de cada hora: origen=horario, sin repetir una en curso o reciente', async () => {
  const ahora = Date.parse('2026-12-24T23:07:00Z');
  assert.equal(HORARIO_MIN_MS, 20 * 60 * 1000);
  gh.runs = [{ status: 'in_progress', created_at: '2026-12-24T22:40:00Z' }];
  let r = await disparoHorario(ENV(), ahora);
  assert.deepEqual([r.pedida, r.en_curso], [false, true]);
  gh.runs = [{ status: 'completed', created_at: '2026-12-24T22:50:00Z' }]; // hace 17 min (🔄 o fusión)
  r = await disparoHorario(ENV(), ahora);
  assert.deepEqual([r.pedida, r.en_curso, r.desde], [false, false, '2026-12-24T22:50:00Z']);
  assert.equal(gh.despachos.length, 0);
  gh.runs = [{ status: 'completed', created_at: '2026-12-24T22:07:00Z' }]; // la de la hora anterior
  r = await disparoHorario(ENV(), ahora);
  assert.equal(r.pedida, true);
  assert.deepEqual(gh.despachos, [{ ref: 'main', inputs: { origen: 'horario' } }]);
  gh.runs = [];
  r = await disparoHorario(ENV(), ahora);
  assert.equal(r.pedida, true);
  // Una fecha futura (reloj desfasado) no impide el disparo.
  gh.runs = [{ status: 'completed', created_at: '2026-12-24T23:30:00Z' }];
  r = await disparoHorario(ENV(), ahora);
  assert.equal(r.pedida, true);
  assert.equal(gh.despachos.length, 3);
});

test('disparo de cada hora: el Cron Trigger usa la hora programada y falla a la vista', async () => {
  gh.runs = [{ status: 'completed', created_at: new Date(Date.now() - 5 * 60 * 1000).toISOString() }];
  // Con la hora programada de hace una hora, la ejecución de hace 5 min queda en el futuro: se pide.
  const r = await worker.scheduled({ cron: '7 * * * *', scheduledTime: Date.now() - 60 * 60 * 1000 }, ENV());
  assert.equal(r.pedida, true);
  assert.deepEqual(gh.despachos.at(-1), { ref: 'main', inputs: { origen: 'horario' } });
  // Sin token, o con el token vencido, lanza: Cloudflare marca la invocación como fallida.
  await assert.rejects(worker.scheduled({ scheduledTime: Date.now() }, ENV({ GH_TOKEN: '' })), /GH_TOKEN/);
  gh.runs = [];
  gh.fallaToken = 401;
  await assert.rejects(worker.scheduled({ scheduledTime: Date.now() }, ENV()), /GitHub 401/);
});

// ------------------------------------------------------------------ errores y límites
test('token de GitHub vencido o sin permiso: avisa sin culpar al código', async () => {
  gh.fallaToken = 401;
  let r = await pedir('GET', '/api/requerimientos', { codigo: ADMIN });
  assert.equal(r.status, 502);
  assert.match(r.data.error, /caducó/);
  gh.fallaToken = 403;
  _reiniciarCache();
  r = await pedir('GET', '/api/requerimientos', { codigo: ADMIN });
  assert.equal(r.status, 502);
  assert.match(r.data.error, /permiso/);
});

test('límite por dirección y rutas desconocidas', async () => {
  const visto = [];
  const env = ENV({ LIMITE: { limit: async ({ key }) => { visto.push(key); return { success: false }; } } });
  const r = await pedir('GET', '/api/sesion', { codigo: ADMIN, env, ip: '203.0.113.9' });
  assert.equal(r.status, 429);
  assert.deepEqual(visto, ['203.0.113.9']);
  assert.equal((await pedir('GET', '/api/nada', { codigo: ADMIN })).status, 404);
  assert.equal((await pedir('GET', '/', { codigo: ADMIN })).status, 404);
  assert.equal((await pedir('DELETE', '/api/verificaciones', { codigo: ADMIN })).status, 404);
});

test('requerimientos y entrada por default.fetch', async () => {
  const r = await worker.fetch(new Request(BASE + '/api/requerimientos', {
    headers: { Authorization: `Bearer ${ADMIN}`, Origin: ORIGEN },
  }), ENV());
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.existe, true);
  assert.equal(data.datos.requerimientos.length, 4);
});

test('prepararEntradas: duplicado debe apuntar a una alerta del mismo tipo', () => {
  const quien = { id: 'admin', nombre: 'Pablo', rol: 'admin' };
  const ahora = Date.parse('2026-12-13T00:00:00Z');
  const ok = prepararEntradas([{ req: 'I-2026-0001', entrada: entrada('e1', { resultado: 'duplicado', duplicado_de: 'I-2026-0002' }) }], REQS.requerimientos, quien, ahora);
  assert.equal(ok[0].entrada.duplicado_de, 'I-2026-0002');
  assert.throws(
    () => prepararEntradas([{ req: 'I-2026-0001', entrada: entrada('e1', { resultado: 'duplicado', duplicado_de: 'D-2026-0001' }) }], REQS.requerimientos, quien, ahora),
    /no existe/,
  );
  // Fuera de «duplicado», duplicado_de se descarta.
  const sin = prepararEntradas([{ req: 'I-2026-0001', entrada: entrada('e2', { resultado: 'sin_fuego', duplicado_de: 'I-2026-0002' }) }], REQS.requerimientos, quien, ahora);
  assert.equal(sin[0].entrada.duplicado_de, null);
});
