/* ForestAlert · listado de verificación de alertas del área prioritaria (funciones sin DOM, se
 * prueban en Node: tests/requerimientos.test.cjs).
 *
 * Datos (ver README, «Verificación de alertas»):
 * - requerimientos.json, en la rama «requerimientos» de este repositorio (público): lo escribe el
 *   workflow (forestalert/requerimientos.py), solo con datos de las alertas públicas. Un requerimiento
 *   por grupo de detecciones del área prioritaria: {id, tipo: incendio|deforestacion, lat, lon,
 *   primera, ultima, n, fuentes, conf, puntos, asp, crtm05, creado, actualizado, ...}; los de
 *   deforestación además pixeles, area_ha y area_minima (superficie aproximada, ver superficie.js).
 *   historica: true = abierto por la carga histórica (forestalert/historico.py): mientras nadie
 *   registre nada en él no cuenta entre las Pendientes ni las Abiertas (filtro «Históricas»).
 * En el repositorio PRIVADO de verificaciones (repositorio.verificaciones de alertas.json):
 * - verificaciones.json: lo escribe la página. {version: 1, registros: {<id>: {entradas: [...]}}}.
 *   Cada guardado del formulario AÑADE una entrada completa (estado, resultado, método, marcas,
 *   fecha, responsable, notas, foto); el estado actual es la última. Añadir en vez de reescribir
 *   permite unir sin perder nada lo que guardan dos personas a la vez o un teléfono sin señal.
 * - fotos/<id>/<entrada>.jpg: la foto de una entrada, reducida en el teléfono.
 */
(function (root) {
  'use strict';

  const VERSION = 1;
  const ESTADOS = [
    { id: 'pendiente', label: 'Pendiente' },
    { id: 'en_verificacion', label: 'En verificación' },
    { id: 'cerrada', label: 'Cerrada' },
  ];
  const RESULTADOS = {
    incendio: [
      { id: 'incendio_activo', label: 'Incendio forestal activo' },
      { id: 'incendio_no_activo', label: 'Incendio forestal no activo (extinguido o huella reciente)' },
      { id: 'fuego_no_forestal', label: 'Fuego no forestal (quema agrícola, pastos o basura)' },
      { id: 'sin_fuego', label: 'Sin fuego (falso positivo)' },
      { id: 'duplicado', label: 'Duplicado (otra pasada del mismo evento)' },
    ],
    deforestacion: [
      { id: 'sin_permiso', label: 'Pérdida de cobertura sin permiso' },
      { id: 'con_permiso', label: 'Pérdida con permiso o autorizada' },
      { id: 'causa_natural', label: 'Causa natural (derrumbe, vendaval, caída de árboles)' },
      { id: 'sin_cambio', label: 'Sin cambio real (nubes, sombra, cosecha)' },
    ],
  };
  const METODOS = [
    { id: 'sig', label: 'SIG o imágenes' },
    { id: 'campo', label: 'Visita de campo' },
    { id: 'dron', label: 'Dron' },
    { id: 'terceros', label: 'Reporte de terceros (bomberos, vecinos, SATIF)' },
  ];
  const TIPOS = { incendio: 'Foco de calor', deforestacion: 'Deforestación' };
  // Agrupación (igual que forestalert/requerimientos.py): para relacionar un foco o una zona del
  // mapa con su requerimiento.
  const RADIO_KM = 2.0;
  const VENTANA_MS = { incendio: 48 * 3600 * 1000, deforestacion: 30 * 86400 * 1000 };
  const MAX_NOTAS = 2000;
  const MAX_TEXTO = 80;
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  // Ruta de una foto tal como la escribe photoPath (lo único que la página descarga).
  const SAFE_PHOTO = /^fotos\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.jpg$/;

  const labelOf = (list, id) => { const x = list.find((e) => e.id === id); return x ? x.label : ''; };
  const estadoLabel = (id) => labelOf(ESTADOS, id);
  const resultadoLabel = (tipo, id) => labelOf(RESULTADOS[tipo] || [], id) || labelOf([...RESULTADOS.incendio, ...RESULTADOS.deforestacion], id);
  const metodoLabel = (id) => labelOf(METODOS, id);
  const resultadoCorto = (tipo, id) => resultadoLabel(tipo, id).replace(/\s*\(.*\)$/, '');

  function emptyDoc() { return { version: VERSION, registros: {} }; }

  // Cualquier cosa leída -> documento válido (descarta lo que no tiene forma de entrada).
  function normalizeDoc(doc) {
    const out = emptyDoc();
    const regs = doc && typeof doc === 'object' && doc.registros && typeof doc.registros === 'object' ? doc.registros : {};
    for (const [id, reg] of Object.entries(regs)) {
      if (!SAFE_ID.test(id)) continue;
      const entradas = (reg && Array.isArray(reg.entradas) ? reg.entradas : [])
        .filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && ESTADOS.some((s) => s.id === e.estado));
      if (entradas.length) out.registros[id] = { entradas: sortEntries(entradas) };
    }
    return out;
  }
  function sortEntries(list) {
    return list.slice().sort((a, b) => String(a.guardado || '').localeCompare(String(b.guardado || '')) || String(a.id).localeCompare(String(b.id)));
  }

  const DEFAULT_STATE = Object.freeze({
    estado: 'pendiente', resultado: null, metodo: [], no_accesible: false, denuncia: false,
    duplicado_de: null, fecha: null, responsable: '', notas: '', foto: null, guardado: null, autor: null,
  });

  // Estado actual de un requerimiento: su última entrada (o Pendiente sin ninguna).
  function currentState(doc, reqId) {
    const reg = doc && doc.registros ? doc.registros[reqId] : null;
    const list = reg && Array.isArray(reg.entradas) ? sortEntries(reg.entradas) : [];
    const last = list[list.length - 1];
    return Object.assign({}, DEFAULT_STATE, last || {}, {
      metodo: last && Array.isArray(last.metodo) ? last.metodo.slice() : [],
      entradas: list.length,
      historial: list,
      // Último guardado con la verificación cerrada: volver a guardar (aunque siga cerrada)
      // da por revisadas las detecciones nuevas que llegaron antes.
      cerrada_en: last && last.estado === 'cerrada' ? last.guardado || null : null,
    });
  }

  // El workflow sumó detecciones nuevas DESPUÉS de cerrarse la verificación.
  function newAfterClose(req, st) {
    if (!req || !st || st.estado !== 'cerrada' || !st.cerrada_en || !req.actualizado) return false;
    return Date.parse(req.actualizado) > Date.parse(st.cerrada_en);
  }
  // Requerimiento de la carga histórica en el que todavía nadie registró nada: no llena las
  // Pendientes ni las Abiertas; se revisa desde el filtro «Históricas». Al guardar la primera
  // entrada (o si una ejecución normal le suma detecciones y le quita la marca) pasa a contar.
  const historicaSinRevisar = (req, st) => !!(req && req.historica) && !(st && st.entradas);
  const isOpen = (req, st) => (st.estado !== 'cerrada' && !historicaSinRevisar(req, st)) || newAfterClose(req, st);
  const onHold = (st) => !!st.no_accesible && st.estado !== 'cerrada';

  function validDate(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }

  // Errores (texto para la persona) de una entrada del formulario; [] si se puede guardar.
  function validateEntry(e, req, reqs) {
    const errs = [];
    const tipo = req && req.tipo;
    if (!ESTADOS.some((s) => s.id === e.estado)) errs.push('Elija el estado.');
    const okRes = (RESULTADOS[tipo] || []).some((r) => r.id === e.resultado);
    if (e.resultado && !okRes) errs.push('Ese resultado no corresponde a este tipo de alerta.');
    if (e.estado === 'cerrada' && !e.resultado) errs.push('Para cerrar, elija el resultado.');
    if (e.estado === 'cerrada' && !(e.metodo || []).length) errs.push('Para cerrar, marque cómo se verificó (método).');
    for (const m of e.metodo || []) if (!METODOS.some((x) => x.id === m)) errs.push('Método desconocido.');
    if (e.resultado === 'duplicado') {
      if (!e.duplicado_de) errs.push('Indique de qué alerta es duplicado.');
      else if (req && e.duplicado_de === req.id) errs.push('Una alerta no puede ser duplicado de sí misma.');
      else if (Array.isArray(reqs) && !reqs.some((r) => r.id === e.duplicado_de && r.tipo === tipo)) errs.push('La alerta principal elegida no existe en el listado.');
    }
    if (!validDate(e.fecha)) errs.push('La fecha de la verificación no es válida.');
    if (!String(e.responsable || '').trim()) errs.push('Escriba quién es el responsable.');
    if (String(e.responsable || '').length > MAX_TEXTO) errs.push(`El responsable admite hasta ${MAX_TEXTO} caracteres.`);
    if (String(e.notas || '').length > MAX_NOTAS) errs.push(`Las notas admiten hasta ${MAX_NOTAS} caracteres.`);
    return errs;
  }

  // Formulario -> entrada lista para guardar (sin campos de más ni valores sueltos).
  function makeEntry(form, meta) {
    meta = meta || {};
    const metodo = [...new Set((form.metodo || []).filter((m) => METODOS.some((x) => x.id === m)))];
    return {
      id: meta.id,
      guardado: meta.guardado,
      estado: form.estado,
      resultado: form.resultado || null,
      metodo,
      no_accesible: !!form.no_accesible,
      denuncia: !!form.denuncia,
      duplicado_de: form.resultado === 'duplicado' ? (form.duplicado_de || null) : null,
      fecha: form.fecha,
      responsable: String(form.responsable || '').trim().slice(0, MAX_TEXTO),
      notas: String(form.notas || '').trim().slice(0, MAX_NOTAS),
      foto: form.foto || null,
      autor: meta.autor || null,
    };
  }

  // Añade una entrada (no la repite si ya está, por su id). Devuelve un documento nuevo.
  function addEntry(doc, reqId, entry) {
    const out = normalizeDoc(doc);
    if (!SAFE_ID.test(reqId) || !entry || !entry.id) return { doc: out, added: false };
    const reg = out.registros[reqId] || { entradas: [] };
    if (reg.entradas.some((e) => e.id === entry.id)) return { doc: out, added: false };
    reg.entradas = sortEntries([...reg.entradas, entry]);
    out.registros[reqId] = reg;
    return { doc: out, added: true };
  }
  // Une al documento leído las entradas de la cola ([{req, entrada}]).
  function applyQueue(doc, queue) {
    let out = normalizeDoc(doc);
    let added = 0;
    for (const item of queue || []) {
      if (!item || !item.entrada) continue;
      const r = addEntry(out, item.req, item.entrada);
      out = r.doc;
      if (r.added) added += 1;
    }
    return { doc: out, added };
  }

  // Cola de lo guardado sin señal o sin token: [{req, entrada, foto (dataURL o null)}].
  function queueAdd(queue, item) {
    const q = Array.isArray(queue) ? queue.filter((x) => x && x.entrada && x.entrada.id !== item.entrada.id) : [];
    q.push(item);
    return q;
  }
  function queueRemove(queue, entryIds) {
    const ids = new Set(entryIds);
    return (Array.isArray(queue) ? queue : []).filter((x) => x && x.entrada && !ids.has(x.entrada.id));
  }

  // 409 (sha viejo) y 422 (el archivo ya existe y no se mandó sha) = otro guardó antes.
  const isConflict = (status) => status === 409 || status === 422;

  /* Guarda las entradas en verificaciones.json sin pisar lo que otro guardó a la vez.
   * io.load() -> {doc, sha} (sha null si el archivo aún no existe); io.put(doc, sha) guarda o
   * lanza un Error con .status. Ante un conflicto vuelve a leer, une y reintenta. */
  async function saveEntries(io, queue, opts) {
    const tries = (opts && opts.tries) || 4;
    let lastErr = null;
    for (let i = 0; i < tries; i += 1) {
      const { doc, sha } = await io.load();
      const merged = applyQueue(doc, queue);
      if (!merged.added) return { doc: merged.doc, added: 0, intentos: i + 1 };
      try {
        await io.put(merged.doc, sha || null);
        return { doc: merged.doc, added: merged.added, intentos: i + 1 };
      } catch (e) {
        if (!isConflict(e && e.status)) throw e;
        lastErr = e;
        if (io.wait) await io.wait(i);
      }
    }
    const err = new Error('Otra persona guardó al mismo tiempo varias veces seguidas; intente de nuevo.');
    err.status = lastErr ? lastErr.status : 409;
    throw err;
  }

  function photoPath(reqId, entryId) {
    if (!SAFE_ID.test(reqId) || !SAFE_ID.test(entryId)) return null;
    return `fotos/${reqId}/${entryId}.jpg`;
  }
  // Tamaño de la foto reducida: el lado mayor a lo sumo max px, sin agrandar.
  function fitSize(w, h, max) {
    w = Number(w); h = Number(h);
    if (!(w > 0 && h > 0)) return null;
    const k = Math.min(1, max / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r = 6371.0088;
    const t = Math.PI / 180;
    const dp = (lat2 - lat1) * t;
    const dl = (lon2 - lon1) * t;
    const h = Math.sin(dp / 2) ** 2 + Math.cos(lat1 * t) * Math.cos(lat2 * t) * Math.sin(dl / 2) ** 2;
    return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  // Requerimiento de un foco o una zona del mapa: mismo tipo, a <= RADIO_KM de alguno de sus
  // puntos y con la fecha dentro de su ventana. Si hay varios, el más cercano.
  function matchRequest(reqs, tipo, lat, lon, when) {
    const t = Date.parse(when);
    let best = null;
    let bestKm = Infinity;
    for (const r of reqs || []) {
      if (!r || r.tipo !== tipo) continue;
      const win = VENTANA_MS[tipo] || 0;
      const a = Date.parse(r.primera);
      const b = Date.parse(r.ultima);
      if (!Number.isNaN(t) && !Number.isNaN(a) && !Number.isNaN(b) && (t < a - win || t > b + win)) continue;
      const pts = Array.isArray(r.puntos) && r.puntos.length ? r.puntos : [[r.lat, r.lon]];
      let km = Infinity;
      for (const p of pts) km = Math.min(km, haversineKm(lat, lon, p[0], p[1]));
      km = Math.min(km, haversineKm(lat, lon, r.lat, r.lon));
      if (km <= RADIO_KM && km < bestKm) { best = r; bestKm = km; }
    }
    return best;
  }

  const ORDEN = { pendiente: 0, en_verificacion: 1, cerrada: 2 };
  /* Lista para mostrar. filtro.estado: 'abiertas' (sin cerrar o con detecciones nuevas tras el
   * cierre), 'pendiente', 'en_verificacion', 'cerrada', 'espera' (no accesible), 'historicas'
   * (todas las de la carga histórica) o 'todas'. Las históricas sin revisar no entran en
   * 'abiertas' ni en 'pendiente';
   * filtro.tipo: 'todos', 'incendio' o 'deforestacion'. Primero lo que tiene detecciones nuevas
   * tras el cierre, luego Pendiente, En verificación y Cerrada; en cada grupo, lo más reciente. */
  function listFor(reqs, doc, filtro) {
    filtro = filtro || {};
    const est = filtro.estado || 'abiertas';
    const tipo = filtro.tipo || 'todos';
    const out = [];
    for (const r of reqs || []) {
      if (!r || !r.id) continue;
      if (tipo !== 'todos' && r.tipo !== tipo) continue;
      const st = currentState(doc, r.id);
      const nueva = newAfterClose(r, st);
      const ok = est === 'todas' || (est === 'abiertas' ? isOpen(r, st)
        : est === 'espera' ? onHold(st)
          : est === 'historicas' ? !!r.historica
            : est === 'pendiente' ? st.estado === 'pendiente' && !historicaSinRevisar(r, st)
              : st.estado === est);
      if (ok) out.push({ req: r, st, nueva, historica: historicaSinRevisar(r, st) });
    }
    out.sort((x, y) => (y.nueva - x.nueva)
      || (x.historica - y.historica)
      || (onHold(x.st) - onHold(y.st))
      || (ORDEN[x.st.estado] - ORDEN[y.st.estado])
      || String(y.req.ultima || '').localeCompare(String(x.req.ultima || ''))
      || String(y.req.id).localeCompare(String(x.req.id)));
    return out;
  }
  function counts(reqs, doc) {
    // pendiente no incluye las históricas sin revisar (van aparte, en historicas).
    const c = { total: 0, pendiente: 0, en_verificacion: 0, cerrada: 0, abiertas: 0, nuevas: 0, espera: 0, historicas: 0 };
    for (const r of reqs || []) {
      if (!r || !r.id) continue;
      const st = currentState(doc, r.id);
      c.total += 1;
      if (historicaSinRevisar(r, st)) c.historicas += 1;
      else c[st.estado] += 1;
      if (isOpen(r, st)) c.abiertas += 1;
      if (newAfterClose(r, st)) c.nuevas += 1;
      if (onHold(st)) c.espera += 1;
    }
    return c;
  }

  // Lee requerimientos.json (lo que escribe el workflow) sin fallar con datos raros.
  function normalizeRequests(data) {
    const list = data && Array.isArray(data.requerimientos) ? data.requerimientos : [];
    return list.filter((r) => r && typeof r === 'object' && SAFE_ID.test(String(r.id || ''))
      && (r.tipo === 'incendio' || r.tipo === 'deforestacion')
      && Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lon)));
  }

  const api = {
    VERSION, ESTADOS, RESULTADOS, METODOS, TIPOS, RADIO_KM, VENTANA_MS, MAX_NOTAS, MAX_TEXTO, SAFE_ID, SAFE_PHOTO,
    estadoLabel, resultadoLabel, resultadoCorto, metodoLabel, emptyDoc, normalizeDoc, currentState,
    newAfterClose, isOpen, onHold, historicaSinRevisar, validDate, validateEntry, makeEntry, addEntry, applyQueue, queueAdd,
    queueRemove, isConflict, saveEntries, photoPath, fitSize, haversineKm, matchRequest, listFor, counts,
    normalizeRequests,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertRequerimientos = api;
}(typeof window !== 'undefined' ? window : globalThis));
