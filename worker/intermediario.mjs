/* ForestAlert · intermediario para guardaparques (Cloudflare Worker).
 *
 * Deja usar la pestaña Verificar y el botón 🔄 del mapa con un CÓDIGO DE ACCESO por persona, sin
 * que nadie tenga un token de GitHub en su teléfono. El token de GitHub vive solo aquí, como
 * secreto del Worker (GH_TOKEN), y el Worker decide qué se puede hacer con él:
 *
 * - Cualquier código válido: ver el listado de verificación (requerimientos.json, rama pública
 *   «requerimientos») y lo registrado (verificaciones.json del repositorio PRIVADO), ver fotos,
 *   AGREGAR verificaciones y fotos nuevas, y pedir una actualización del mapa (como mucho una
 *   cada ACTUALIZAR_MIN_MS, contando las de todos).
 * - Nadie puede, por aquí, cambiar los ajustes, el código, ni borrar o editar lo ya registrado:
 *   las verificaciones solo se agregan (una entrada con el mismo id no se repite ni se pisa) y una
 *   foto que ya existe no se reemplaza.
 * - Cada hora, en el minuto 7 (Cron Trigger, wrangler.toml), pide una ejecución del workflow para
 *   que el mapa se actualice solo (disparoHorario), salvo que ya haya una en curso o reciente.
 * - Código de administrador (secreto ADMIN_CODE, 16 caracteres o más): además, crear y anular
 *   códigos de guardaparques. La lista (accesos.json) se guarda en el repositorio privado, solo
 *   con la huella SHA-256 de cada código: el código se muestra una única vez, al crearlo.
 *
 * Nunca lee ni escribe en el repositorio de verificaciones si GitHub no lo informa como privado.
 * Cada entrada lleva el nombre y el id del código que la guardó («firmado_por», «acceso»): lo pone
 * el Worker, no el teléfono, así que nadie puede firmar por otro.
 *
 * La validación de cada entrada es la misma de la página (site/requerimientos.js).
 * Pruebas: tests/intermediario.test.mjs. Instalación: README, «Intermediario para guardaparques».
 */
import RQ from '../site/requerimientos.js';

export const VERSION = '1';
const GH_API = 'https://api.github.com';
const USER_AGENT = 'ForestAlert-intermediario';
// Sin 0/O, 1/I/L: se dictan y se copian sin confundirse. 31 símbolos x 16 = unos 79 bits.
const ALFABETO = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODIGO_LARGO = 16;
const ADMIN_MIN = 16;
const ACCESOS_FILE = 'accesos.json';
const DOC_FILE = 'verificaciones.json';
const REQ_FILE = 'requerimientos.json';
const ACCESOS_TTL_MS = 30 * 1000; // un código anulado deja de servir en menos de un minuto
const PRIV_TTL_MS = 5 * 60 * 1000;
const PRIV_TTL_FALLO_MS = 30 * 1000;
const ACTUALIZAR_MIN_MS = 10 * 60 * 1000;
const MAX_CUERPO = 3 * 1024 * 1024;
const MAX_FOTO_B64 = 2 * 1024 * 1024; // unos 1,5 MB de JPEG; la página manda 150-300 KB
const MAX_ITEMS = 50;
const MAX_NOMBRE = 80;
const MAX_ACCESOS = 500;
const ROLES = ['guardaparque', 'admin'];
const SAFE_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SAFE_WORKFLOW = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
const SAFE_RAMA = /^[A-Za-z0-9_./-]{1,100}$/;
const SAFE_ACCESO = /^[a-z0-9]{6,40}$/;

// ------------------------------------------------------------------ configuración
export function config(env) {
  env = env || {};
  const repo = String(env.REPO || '').trim();
  const priv = String(env.REPO_PRIVADO || '').trim() || (repo ? `${repo}-verificaciones` : '');
  const out = {
    repo,
    priv,
    ramaReq: String(env.RAMA_REQUERIMIENTOS || 'requerimientos').trim(),
    rama: String(env.RAMA || 'main').trim(),
    workflow: String(env.WORKFLOW || 'forestalert.yml').trim(),
    origenes: String(env.ORIGENES || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
    adminNombre: limpiarNombre(env.ADMIN_NOMBRE) || 'Administrador',
    errores: [],
  };
  if (!SAFE_REPO.test(out.repo)) out.errores.push('REPO no es «dueño/repositorio»');
  if (!SAFE_REPO.test(out.priv)) out.errores.push('REPO_PRIVADO no es «dueño/repositorio»');
  if (out.priv && out.priv === out.repo) out.errores.push('REPO_PRIVADO no puede ser el mismo repositorio público');
  if (!SAFE_RAMA.test(out.ramaReq) || !SAFE_RAMA.test(out.rama)) out.errores.push('nombre de rama no válido');
  if (!SAFE_WORKFLOW.test(out.workflow)) out.errores.push('WORKFLOW no es un archivo .yml');
  if (!env.GH_TOKEN) out.errores.push('falta el secreto GH_TOKEN');
  return out;
}

// Estado que dura mientras viva esta copia del Worker (no se comparte entre ubicaciones).
const cache = { accesos: null, accesosEn: 0, accesosRepo: '', priv: null, privEn: 0, privRepo: '', tokenCaduca: null };
export function _reiniciarCache() {
  cache.accesos = null; cache.accesosEn = 0; cache.accesosRepo = '';
  cache.priv = null; cache.privEn = 0; cache.privRepo = '';
  cache.tokenCaduca = null;
}

// ------------------------------------------------------------------ utilidades
export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

export function limpiarNombre(s) {
  // Sin caracteres de control ni saltos de línea; espacios seguidos se juntan.
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, MAX_NOMBRE);
}

// Mayúsculas y minúsculas, espacios y guiones no cuentan: «abcd-efgh» = «ABCDEFGH».
export function normalizarCodigo(s) {
  return String(s == null ? '' : s).replace(/[\s-]+/g, '').toUpperCase();
}

export function generarCodigo(random) {
  const rnd = random || ((n) => crypto.getRandomValues(new Uint8Array(n)));
  let out = '';
  // Rechazo de los bytes que sesgarían el reparto (256 no es múltiplo de 31).
  const lim = 256 - (256 % ALFABETO.length);
  while (out.length < CODIGO_LARGO) {
    for (const b of rnd(CODIGO_LARGO * 2)) {
      if (b >= lim) continue;
      out += ALFABETO[b % ALFABETO.length];
      if (out.length === CODIGO_LARGO) break;
    }
  }
  return out.match(/.{4}/g).join('-');
}

function nuevoId() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export async function huella(texto) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
  return Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
}

// Comparación en tiempo constante de dos huellas hexadecimales.
export function igualSeguro(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length || !a.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function b64DeTexto(texto) {
  const bytes = new TextEncoder().encode(texto);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function textoDeB64(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

// JPEG = empieza con FF D8 FF.
export function esJpegB64(b64) {
  if (typeof b64 !== 'string' || b64.length < 8 || b64.length > MAX_FOTO_B64) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return false;
  let head;
  try { head = atob(b64.slice(0, 8)); } catch (e) { return false; }
  return head.charCodeAt(0) === 0xff && head.charCodeAt(1) === 0xd8 && head.charCodeAt(2) === 0xff;
}

// Fecha y hora ISO aceptable para «guardado»: ni absurda ni en el futuro (5 min de margen).
export function guardadoValido(s, ahora) {
  if (typeof s !== 'string' || s.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return false;
  const t = Date.parse(s);
  return Number.isFinite(t) && t >= Date.parse('2024-01-01T00:00:00Z') && t <= ahora + 5 * 60 * 1000;
}

// ------------------------------------------------------------------ GitHub
async function github(env, path, opts) {
  opts = opts || {};
  const r = await fetch(GH_API + path, {
    method: opts.method || 'GET',
    body: opts.body,
    headers: Object.assign({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${env.GH_TOKEN}`,
      'User-Agent': USER_AGENT,
    }, opts.body ? { 'Content-Type': 'application/json' } : {}, opts.headers || {}),
  });
  const cad = r.headers.get('github-authentication-token-expiration');
  if (cad) cache.tokenCaduca = cad;
  return r;
}
async function githubJson(env, path, opts) {
  const r = await github(env, path, opts);
  if (r.ok) return r.status === 204 ? null : r.json();
  let detalle = '';
  try { detalle = (await r.json()).message || ''; } catch (e) { /* sin cuerpo */ }
  throw new HttpError(r.status, `GitHub ${r.status}${detalle ? `: ${detalle}` : ''}`);
}

// Archivo JSON por la API de contenidos: {data, sha}, o null si no existe.
async function leerJson(env, repo, path, ref) {
  const url = `/repos/${repo}/contents/${encPath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  let res;
  try {
    res = await githubJson(env, url);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  if (!res || Array.isArray(res) || res.type !== 'file') throw new HttpError(502, `${path} no es un archivo`);
  let texto;
  if (res.encoding === 'base64' && res.content) texto = textoDeB64(res.content);
  else {
    // Más de 1 MB: la API no manda el contenido en la misma respuesta.
    const r = await github(env, url, { headers: { Accept: 'application/vnd.github.raw+json' } });
    if (!r.ok) throw new HttpError(r.status, `GitHub ${r.status}`);
    texto = await r.text();
  }
  let data;
  try { data = JSON.parse(texto); } catch (e) { throw new HttpError(502, `${path} no es JSON válido`); }
  return { data, sha: res.sha };
}
async function escribir(env, repo, path, base64, message, sha) {
  const body = { message, content: base64 };
  if (sha) body.sha = sha;
  return githubJson(env, `/repos/${repo}/contents/${encPath(path)}`, { method: 'PUT', body: JSON.stringify(body) });
}

// 'ok', 'falta' (no existe o el token no lo incluye) o 'publico'.
export async function estadoPrivado(env, c) {
  const ahora = Date.now();
  const ttl = cache.priv === 'ok' ? PRIV_TTL_MS : PRIV_TTL_FALLO_MS;
  if (cache.privRepo === c.priv && cache.priv && ahora - cache.privEn < ttl) return cache.priv;
  let estado;
  try {
    const info = await githubJson(env, `/repos/${c.priv}`);
    estado = info && info.private === true ? 'ok' : 'publico';
  } catch (e) {
    if (e.status !== 404) throw e;
    estado = 'falta';
  }
  Object.assign(cache, { priv: estado, privEn: ahora, privRepo: c.priv });
  return estado;
}
async function exigirPrivado(env, c) {
  const st = await estadoPrivado(env, c);
  if (st === 'ok') return;
  throw new HttpError(409, st === 'publico'
    ? `El repositorio ${c.priv} es público: por seguridad no se lee ni se guarda nada ahí.`
    : `No se encontró el repositorio privado ${c.priv}, o el token del intermediario no lo incluye.`, { privado: st });
}

// ------------------------------------------------------------------ códigos de acceso
export function normalizarAccesos(data) {
  const lista = data && Array.isArray(data.accesos) ? data.accesos : [];
  return {
    version: 1,
    accesos: lista.filter((a) => a && SAFE_ACCESO.test(String(a.id || '')) && /^[0-9a-f]{64}$/.test(String(a.hash || ''))
      && ROLES.includes(a.rol) && limpiarNombre(a.nombre))
      .map((a) => ({
        id: a.id, nombre: limpiarNombre(a.nombre), rol: a.rol, hash: a.hash,
        creado: a.creado || null, creado_por: a.creado_por || null,
        revocado: a.revocado || null, revocado_por: a.revocado_por || null,
      })),
  };
}
async function leerAccesos(env, c, fresco) {
  const ahora = Date.now();
  if (!fresco && cache.accesos && cache.accesosRepo === c.priv && ahora - cache.accesosEn < ACCESOS_TTL_MS) return cache.accesos;
  await exigirPrivado(env, c);
  const res = await leerJson(env, c.priv, ACCESOS_FILE);
  const out = { doc: normalizarAccesos(res && res.data), sha: res ? res.sha : null };
  Object.assign(cache, { accesos: out, accesosEn: ahora, accesosRepo: c.priv });
  return out;
}
// Cambia accesos.json leyendo siempre lo último (si otro guardó a la vez, se vuelve a intentar).
async function cambiarAccesos(env, c, cambio, mensaje) {
  for (let i = 0; i < 4; i += 1) {
    const { doc, sha } = await leerAccesos(env, c, true);
    const nuevo = cambio(normalizarAccesos(doc));
    try {
      await escribir(env, c.priv, ACCESOS_FILE, b64DeTexto(JSON.stringify(nuevo, null, 1) + '\n'), mensaje, sha);
      Object.assign(cache, { accesos: null, accesosEn: 0 });
      return nuevo;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
    }
  }
  throw new HttpError(409, 'Otra persona cambió la lista de códigos a la vez; intente de nuevo.');
}

function codigoDe(request) {
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '');
  if (!m) return '';
  const code = normalizarCodigo(m[1]);
  return code.length >= CODIGO_LARGO && code.length <= 200 ? code : '';
}
// Quién es: {id, nombre, rol} o null.
export async function autenticar(request, env, c) {
  const code = codigoDe(request);
  if (!code) return null;
  const h = await huella(code);
  const admin = normalizarCodigo(env.ADMIN_CODE);
  if (admin.length >= ADMIN_MIN && igualSeguro(h, await huella(admin))) {
    return { id: 'admin', nombre: c.adminNombre, rol: 'admin' };
  }
  let acc;
  try {
    acc = await leerAccesos(env, c, false);
  } catch (e) {
    // Sin repositorio privado no hay lista de códigos: solo entra el administrador.
    if (e.status === 409) return null;
    throw e;
  }
  let quien = null;
  for (const a of acc.doc.accesos) if (!a.revocado && igualSeguro(a.hash, h)) quien = a;
  return quien ? { id: quien.id, nombre: quien.nombre, rol: quien.rol } : null;
}

// ------------------------------------------------------------------ respuestas
function cabecerasCors(request, c) {
  const origen = (request.headers.get('Origin') || '').replace(/\/+$/, '');
  const h = { Vary: 'Origin' };
  if (origen && c.origenes.includes(origen)) {
    Object.assign(h, {
      'Access-Control-Allow-Origin': origen,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
    });
  }
  return h;
}
function json(request, c, status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }, cabecerasCors(request, c)),
  });
}

async function leerCuerpo(request) {
  const largo = Number(request.headers.get('Content-Length') || 0);
  if (largo > MAX_CUERPO) throw new HttpError(413, 'El envío es demasiado grande.');
  const texto = await request.text();
  if (texto.length > MAX_CUERPO) throw new HttpError(413, 'El envío es demasiado grande.');
  try { return JSON.parse(texto || 'null'); } catch (e) { throw new HttpError(400, 'El envío no es JSON válido.'); }
}

// ------------------------------------------------------------------ acciones
async function leerRequerimientos(env, c) {
  const res = await leerJson(env, c.repo, REQ_FILE, c.ramaReq);
  return res ? res.data : null;
}

/* Valida y deja lista cada entrada que llega del teléfono. Devuelve la cola [{req, entrada}] o
 * lanza HttpError 400 con el motivo. La entrada se rehace con RQ.makeEntry (sin campos de más)
 * y la firma la pone el intermediario. */
export function prepararEntradas(items, reqs, quien, ahora) {
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'No llegó ninguna verificación.');
  if (items.length > MAX_ITEMS) throw new HttpError(400, `Como mucho ${MAX_ITEMS} verificaciones por envío.`);
  const lista = RQ.normalizeRequests({ requerimientos: reqs || [] });
  const cola = [];
  for (const it of items) {
    const reqId = it && String(it.req || '');
    const e = it && it.entrada;
    if (!RQ.SAFE_ID.test(reqId) || !e || typeof e !== 'object') throw new HttpError(400, 'Verificación sin alerta o sin datos.');
    const req = lista.find((r) => r.id === reqId);
    if (!req) throw new HttpError(400, `La alerta ${reqId} no está en el listado de verificación.`);
    const id = String(e.id || '');
    if (!RQ.SAFE_ID.test(id)) throw new HttpError(400, 'Identificador de verificación no válido.');
    const foto = e.foto == null ? null : String(e.foto);
    if (foto !== null && foto !== RQ.photoPath(reqId, id)) throw new HttpError(400, 'Ruta de foto no válida.');
    const guardado = guardadoValido(e.guardado, ahora) ? new Date(Date.parse(e.guardado)).toISOString() : new Date(ahora).toISOString();
    const entrada = RQ.makeEntry({
      estado: e.estado, resultado: e.resultado, metodo: Array.isArray(e.metodo) ? e.metodo.map(String) : [],
      no_accesible: e.no_accesible === true, denuncia: e.denuncia === true, duplicado_de: e.duplicado_de == null ? null : String(e.duplicado_de),
      fecha: e.fecha, responsable: e.responsable == null ? '' : String(e.responsable), notas: e.notas == null ? '' : String(e.notas), foto,
    }, { id, guardado, autor: null });
    const errs = RQ.validateEntry(entrada, req, lista);
    if (errs.length) throw new HttpError(400, `${reqId}: ${errs.join(' ')}`);
    entrada.firmado_por = quien.nombre;
    entrada.acceso = quien.id;
    entrada.recibido = new Date(ahora).toISOString();
    cola.push({ req: reqId, entrada });
  }
  return cola;
}

async function guardarVerificaciones(env, c, quien, cuerpo) {
  await exigirPrivado(env, c);
  const reqs = await leerRequerimientos(env, c);
  const items = cuerpo && cuerpo.items;
  const cola = prepararEntradas(items, reqs && reqs.requerimientos, quien, Date.now());
  const nombres = [...new Set(cola.map((x) => x.req))];
  const res = await RQ.saveEntries({
    load: async () => {
      const r = await leerJson(env, c.priv, DOC_FILE);
      return { doc: RQ.normalizeDoc(r && r.data), sha: r ? r.sha : null };
    },
    put: (doc, sha) => escribir(env, c.priv, DOC_FILE, b64DeTexto(JSON.stringify(doc, null, 1) + '\n'),
      `Verificación ${nombres.join(', ')} (${quien.nombre})`, sha),
    wait: (i) => new Promise((ok) => setTimeout(ok, 400 * (i + 1))),
  }, cola);
  return { doc: res.doc, agregadas: res.added, ids: cola.map((x) => x.entrada.id) };
}

async function subirFoto(env, c, quien, ruta, cuerpo) {
  await exigirPrivado(env, c);
  const b64 = cuerpo && cuerpo.contenido;
  if (!esJpegB64(b64)) throw new HttpError(400, 'La foto no es un JPEG válido o pasa de 1,5 MB.');
  try {
    await escribir(env, c.priv, ruta, b64, `Foto de verificación ${ruta.split('/')[1]} (${quien.nombre})`);
    return { nueva: true };
  } catch (e) {
    // Ya existe (la subió un envío anterior que se cortó): no se reemplaza.
    if (e.status === 422) return { nueva: false };
    throw e;
  }
}

async function verFoto(env, c, ruta, request) {
  await exigirPrivado(env, c);
  const r = await github(env, `/repos/${c.priv}/contents/${encPath(ruta)}`, { headers: { Accept: 'application/vnd.github.raw+json' } });
  if (r.status === 404) throw new HttpError(404, 'La foto no existe.');
  if (!r.ok) throw new HttpError(r.status, `GitHub ${r.status}`);
  return new Response(r.body, {
    status: 200,
    headers: Object.assign({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    }, cabecerasCors(request, c)),
  });
}

// Pide una ejecución del workflow, salvo que haya una en curso o una de hace menos de 10 minutos.
async function actualizar(env, c) {
  const runs = await githubJson(env, `/repos/${c.repo}/actions/workflows/${encodeURIComponent(c.workflow)}/runs?per_page=1`);
  const ult = runs && Array.isArray(runs.workflow_runs) ? runs.workflow_runs[0] : null;
  if (ult) {
    const enCurso = ult.status && ult.status !== 'completed';
    const hace = Date.now() - Date.parse(ult.created_at || 0);
    if (enCurso || (Number.isFinite(hace) && hace < ACTUALIZAR_MIN_MS)) {
      return { pedida: false, en_curso: !!enCurso, desde: ult.created_at || null };
    }
  }
  await githubJson(env, `/repos/${c.repo}/actions/workflows/${encodeURIComponent(c.workflow)}/dispatches`, {
    method: 'POST', body: JSON.stringify({ ref: c.rama }),
  });
  return { pedida: true };
}

// Disparo de cada hora (Cron Trigger del Worker, ver wrangler.toml): pide una ejecución del
// workflow con origen=horario (sin las pruebas automáticas), salvo que haya una en curso o una que
// empezó hace menos de HORARIO_MIN_MS (por ejemplo, la de una fusión a main o la del botón 🔄).
// Reemplaza al servicio externo cron-job.org: el horario propio de GitHub retrasa o descarta
// muchas ejecuciones. Si falla, lanza el error para que Cloudflare marque la invocación como
// fallida (se ve en el panel del Worker, «Logs»); respaldo-horario.yml sigue de red de seguridad.
export const HORARIO_MIN_MS = 20 * 60 * 1000;
export async function disparoHorario(env, ahora) {
  const c = config(env);
  if (c.errores.length) throw new Error(`Intermediario mal configurado: ${c.errores.join('; ')}.`);
  const t = Number.isFinite(ahora) ? ahora : Date.now();
  const runs = await githubJson(env, `/repos/${c.repo}/actions/workflows/${encodeURIComponent(c.workflow)}/runs?per_page=1`);
  const ult = runs && Array.isArray(runs.workflow_runs) ? runs.workflow_runs[0] : null;
  if (ult) {
    const enCurso = !!(ult.status && ult.status !== 'completed');
    const hace = t - Date.parse(ult.created_at || 0);
    if (enCurso || (Number.isFinite(hace) && hace >= 0 && hace < HORARIO_MIN_MS)) {
      return { pedida: false, en_curso: enCurso, desde: ult.created_at || null };
    }
  }
  await githubJson(env, `/repos/${c.repo}/actions/workflows/${encodeURIComponent(c.workflow)}/dispatches`, {
    method: 'POST', body: JSON.stringify({ ref: c.rama, inputs: { origen: 'horario' } }),
  });
  return { pedida: true };
}

const sinHuella = (a) => ({
  id: a.id, nombre: a.nombre, rol: a.rol, creado: a.creado, creado_por: a.creado_por,
  revocado: a.revocado, revocado_por: a.revocado_por,
});

async function crearAcceso(env, c, quien, cuerpo) {
  const nombre = limpiarNombre(cuerpo && cuerpo.nombre);
  const rol = (cuerpo && cuerpo.rol) || 'guardaparque';
  if (!nombre) throw new HttpError(400, 'Escriba el nombre de la persona.');
  if (!ROLES.includes(rol)) throw new HttpError(400, 'Rol no válido.');
  const codigo = generarCodigo();
  const h = await huella(normalizarCodigo(codigo));
  const acceso = {
    id: nuevoId(), nombre, rol, hash: h, creado: new Date().toISOString(), creado_por: quien.nombre,
    revocado: null, revocado_por: null,
  };
  await cambiarAccesos(env, c, (doc) => {
    if (doc.accesos.filter((a) => !a.revocado).length >= MAX_ACCESOS) throw new HttpError(400, `Como mucho ${MAX_ACCESOS} códigos activos.`);
    doc.accesos.push(acceso);
    return doc;
  }, `Código de acceso nuevo: ${nombre} (${quien.nombre})`);
  return { acceso: sinHuella(acceso), codigo };
}

async function anularAcceso(env, c, quien, id) {
  let nombre = '';
  await cambiarAccesos(env, c, (doc) => {
    const a = doc.accesos.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'Ese código no existe.');
    nombre = a.nombre;
    if (!a.revocado) {
      a.revocado = new Date().toISOString();
      a.revocado_por = quien.nombre;
    }
    return doc;
  }, `Código de acceso anulado: ${id} (${quien.nombre})`);
  return { id, nombre };
}

// ------------------------------------------------------------------ entrada
const RUTA_FOTO = /^\/api\/fotos\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\.jpg$/;
const RUTA_ACCESO = /^\/api\/accesos\/([a-z0-9]{6,40})$/;

export async function manejar(request, env) {
  const c = config(env);
  const url = new URL(request.url);
  const ruta = url.pathname.replace(/\/+$/, '') || '/';
  const metodo = request.method.toUpperCase();
  try {
    const origen = request.headers.get('Origin');
    if (origen && !c.origenes.includes(origen.replace(/\/+$/, ''))) throw new HttpError(403, 'Origen no permitido.');
    if (metodo === 'OPTIONS') return new Response(null, { status: 204, headers: cabecerasCors(request, c) });
    if (ruta === '/api/salud' && metodo === 'GET') {
      return json(request, c, 200, { ok: c.errores.length === 0, version: VERSION, errores: c.errores });
    }
    if (!ruta.startsWith('/api/')) throw new HttpError(404, 'No existe.');
    if (c.errores.length) throw new HttpError(503, `El intermediario está mal configurado: ${c.errores.join('; ')}.`);

    if (env.LIMITE && typeof env.LIMITE.limit === 'function') {
      const ip = request.headers.get('CF-Connecting-IP') || 'sin-ip';
      const { success } = await env.LIMITE.limit({ key: ip });
      if (!success) throw new HttpError(429, 'Demasiadas solicitudes seguidas; espere un minuto.');
    }

    const quien = await autenticar(request, env, c);
    if (!quien) throw new HttpError(401, 'Código de acceso no válido o anulado.');
    const esAdmin = quien.rol === 'admin';

    if (ruta === '/api/sesion' && metodo === 'GET') {
      const privado = await estadoPrivado(env, c);
      const out = { nombre: quien.nombre, rol: quien.rol, privado, repositorio_privado: c.priv };
      if (esAdmin) out.token_caduca = cache.tokenCaduca;
      return json(request, c, 200, out);
    }
    if (ruta === '/api/requerimientos' && metodo === 'GET') {
      const data = await leerRequerimientos(env, c);
      return json(request, c, 200, { existe: data !== null, datos: data });
    }
    if (ruta === '/api/verificaciones' && metodo === 'GET') {
      await exigirPrivado(env, c);
      const r = await leerJson(env, c.priv, DOC_FILE);
      return json(request, c, 200, { doc: RQ.normalizeDoc(r && r.data) });
    }
    if (ruta === '/api/verificaciones' && metodo === 'POST') {
      return json(request, c, 200, await guardarVerificaciones(env, c, quien, await leerCuerpo(request)));
    }
    const foto = RUTA_FOTO.exec(ruta);
    if (foto) {
      const path = `fotos/${foto[1]}/${foto[2]}.jpg`;
      if (!RQ.SAFE_PHOTO.test(path)) throw new HttpError(400, 'Ruta de foto no válida.');
      if (metodo === 'GET') return await verFoto(env, c, path, request);
      if (metodo === 'PUT') return json(request, c, 200, await subirFoto(env, c, quien, path, await leerCuerpo(request)));
    }
    if (ruta === '/api/actualizar' && metodo === 'POST') {
      return json(request, c, 200, await actualizar(env, c));
    }
    if (ruta === '/api/accesos' || RUTA_ACCESO.test(ruta)) {
      if (!esAdmin) throw new HttpError(403, 'Solo el administrador maneja los códigos de acceso.');
      if (ruta === '/api/accesos' && metodo === 'GET') {
        const { doc } = await leerAccesos(env, c, true);
        return json(request, c, 200, { accesos: doc.accesos.map(sinHuella), token_caduca: cache.tokenCaduca });
      }
      if (ruta === '/api/accesos' && metodo === 'POST') {
        return json(request, c, 200, await crearAcceso(env, c, quien, await leerCuerpo(request)));
      }
      const m = RUTA_ACCESO.exec(ruta);
      if (m && metodo === 'DELETE') return json(request, c, 200, await anularAcceso(env, c, quien, m[1]));
    }
    throw new HttpError(404, 'No existe.');
  } catch (e) {
    // RQ.saveEntries lanza un Error común con .status cuando se agotan los reintentos.
    if (e instanceof HttpError || (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600)) {
      // Un error de GitHub con el token (401/403) no es culpa del código de la persona.
      const status = e.message.startsWith('GitHub 401') || e.message.startsWith('GitHub 403') ? 502 : e.status;
      const msg = e.message.startsWith('GitHub 401')
        ? 'El token de GitHub del intermediario no es válido o caducó; avise al administrador.'
        : e.message.startsWith('GitHub 403')
          ? 'El token de GitHub del intermediario no tiene permiso suficiente; avise al administrador.'
          : e.message;
      return json(request, c, status, Object.assign({ error: msg }, e.extra || {}));
    }
    return json(request, c, 500, { error: 'Error inesperado del intermediario.' });
  }
}

export default {
  fetch: (request, env) => manejar(request, env),
  async scheduled(evento, env) {
    const r = await disparoHorario(env, evento && Number.isFinite(evento.scheduledTime) ? evento.scheduledTime : undefined);
    console.log(`Disparo horario: ${r.pedida ? 'ejecución pedida' : r.en_curso ? 'ya había una en curso' : `ya corrió una desde ${r.desde}`}.`);
    return r;
  },
};
