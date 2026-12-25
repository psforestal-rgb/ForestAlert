/* ForestAlert · reglas del dibujo del mapa y de la lista Activas: funciones sin DOM ni Leaflet
 * (se prueban en Node). Se carga antes que app.js como window.ForestAlertMapa.
 *
 * - Tamaño nominal del píxel de cada sensor de incendios (el cuadro punteado alrededor del foco).
 * - Deforestación: un cuadro por zona al alejar y uno por píxel al acercar, y el tamaño del de zona.
 * - Nombre del producto MODIS según la fecha (Terra dejó de dar datos el 1-12-2026).
 * - Orden de la lista Activas y su resumen.
 * - Valores de inicio de las preferencias guardadas en el teléfono.
 * - Recuadro del área prioritaria (vista inicial y botón para volver a ella). */
(function (root) {
  'use strict';

  // Tamaño nominal del píxel en metros, en el nadir (al borde de la pasada es mayor: VIIRS llega a
  // ~0,8 km y MODIS a ~2 × 4,8 km). null si no se conoce el producto: entonces no se dibuja.
  function footprintMeters(prod) {
    if (!prod) return null;
    const p = String(prod);
    if (p.startsWith('VIIRS')) return 375;
    if (p === 'MODIS_NRT') return 1000;
    if (p === 'S3_SLSTR_FRP') return 1000;
    if (p === 'GOES19_FDC') return 2000;
    return null;
  }

  // Zoom desde el que la deforestación se dibuja píxel a píxel; por debajo, un cuadro por zona.
  const DEFO_ZONE_ZOOM = 11;
  function defoModeFor(zoom) {
    return Number.isFinite(zoom) && zoom >= DEFO_ZONE_ZOOM ? 'pixel' : 'zona';
  }
  // Media arista (px) del cuadro de una zona según los píxeles que pasan los filtros:
  // 5 px con 1 píxel, crece con la raíz y se queda en 11 px desde unos 80 píxeles.
  function defoZoneRadius(nPix) {
    const n = Number.isFinite(nPix) && nPix > 0 ? nPix : 1;
    return Math.max(5, Math.min(11, Math.round(4 + Math.sqrt(n) * 0.8)));
  }

  // Terra dejó de dar datos MODIS el 1-12-2026; desde entonces el producto MODIS de FIRMS es solo de
  // Aqua. FIRMS no dice cuál de los dos vio una detección anterior. day: 'AAAA-MM-DD' (hora local)
  // de la detección, o vacío si no se sabe (p. ej. el estado actual de la fuente).
  const TERRA_FIN = '2026-12-01';
  function modisLabel(day) {
    return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && day < TERRA_FIN
      ? 'MODIS (Terra o Aqua)' : 'MODIS (Aqua)';
  }

  // Orden de la lista Activas. Cada elemento: { type: 'fire'|'risk'|'defo', prio: número (menor =
  // más prioritaria), t: milisegundos de la última detección o del día del aviso }.
  // - 'tipo' (por defecto): incendios, luego avisos de riesgo, luego deforestación; dentro de cada
  //   tipo por nivel de prioridad y, a igual nivel, lo más reciente primero (los avisos de riesgo,
  //   del día más próximo al más lejano).
  // - 'nivel': por nivel de prioridad y, a igual nivel, el mismo orden de tipos.
  // - 'reciente': lo más reciente primero.
  const TYPE_ORDER = { fire: 0, risk: 1, defo: 2 };
  const SORTS = ['tipo', 'nivel', 'reciente'];
  function byTime(a, b) {
    return a.type === 'risk' ? (a.t || 0) - (b.t || 0) : (b.t || 0) - (a.t || 0);
  }
  function compareActive(mode) {
    const typeOf = (x) => (TYPE_ORDER[x.type] === undefined ? 9 : TYPE_ORDER[x.type]);
    const prioOf = (x) => (Number.isFinite(x.prio) ? x.prio : 99);
    if (mode === 'reciente') return (a, b) => (b.t || 0) - (a.t || 0);
    if (mode === 'nivel') return (a, b) => prioOf(a) - prioOf(b) || typeOf(a) - typeOf(b) || byTime(a, b);
    return (a, b) => typeOf(a) - typeOf(b) || prioOf(a) - prioOf(b) || byTime(a, b);
  }

  // Valores de inicio para preferencias guardadas antes de estos cambios. stored: lo que había
  // guardado en el equipo (o null); prefs: preferencias ya mezcladas con los valores por defecto
  // (se cambian aquí); phone: si la pantalla es de teléfono; phoneDefoDays: días de deforestación
  // con que arranca el teléfono. Devuelve prefs.
  function applyStartPrefs(prefs, stored, phone, phoneDefoDays) {
    const s = stored || {};
    // La lista Activas ordenaba por nivel y ponía cientos de zonas de deforestación antes que los
    // incendios. Hasta ahora no se guardaba si la persona había elegido el orden: quien tenía el
    // valor por defecto de antes («nivel») pasa una vez al nuevo («tipo»); quien eligió «más
    // recientes» lo mantiene. Desde aquí, actSortElegido recuerda la elección.
    if (!s.actSortElegido && (s.actSort === undefined || s.actSort === 'nivel')) prefs.actSort = 'tipo';
    if (!SORTS.includes(prefs.actSort)) prefs.actSort = 'tipo';
    // En el teléfono, si nunca se eligió el periodo de deforestación, la última semana: todo el
    // periodo (cientos de zonas) cubría el mapa del país y tapaba los focos de calor.
    if (phone && !s.defoPeriodElegido && (s.defoPeriod === undefined || s.defoPeriod === null)) {
      prefs.defoPeriod = phoneDefoDays;
    }
    return prefs;
  }

  // Alertas dentro del área prioritaria (nivel PRIORITARIA): la tarjeta de las listas y la ficha
  // del punto llevan una franja roja con texto, un borde grueso y un fondo tenue. El texto hace que
  // se distingan sin depender del color (al sol, en blanco y negro o sin ver bien los colores).
  const PRIORITY_LEVEL = 'PRIORITARIA';
  const PRIORITY_FLAG = '<div class="prio-flag"><span aria-hidden="true">⚑</span> Dentro del área prioritaria</div>';
  const isPriority = (nivel) => nivel === PRIORITY_LEVEL;
  // Franja para el comienzo de una tarjeta o ficha; vacía fuera del área prioritaria.
  const priorityFlag = (nivel) => (isPriority(nivel) ? PRIORITY_FLAG : '');
  // Clases de una tarjeta de lista: «prio-card» dentro del área prioritaria y «no-notify» si la
  // alerta no envía mensajes según los ajustes (borde discontinuo).
  function cardClass(nivel, noNotify) {
    return 'card' + (isPriority(nivel) ? ' prio-card' : '') + (noNotify ? ' no-notify' : '');
  }

  // Texto visible del nivel de la zona. Los valores internos (PRIORITARIA, INTERMEDIA, BAJA) siguen
  // igual en config.yaml, ajustes y avisos; aquí solo cambia lo que se lee en pantalla. Antes el
  // distintivo decía «BAJA» justo debajo de «Confianza: alta» y se leía como si la confianza del
  // satélite fuera baja: ahora dice «Prioridad baja» y la zona en palabras («fuera de ASP»).
  const LEVEL_LABEL = { PRIORITARIA: 'Prioridad alta', INTERMEDIA: 'Prioridad media', BAJA: 'Prioridad baja' };
  const LEVEL_ZONE = { PRIORITARIA: 'área prioritaria', INTERMEDIA: 'dentro de ASP', BAJA: 'fuera de ASP' };
  // Distintivo corto («Prioridad baja»). Un nivel que no es de los tres conocidos (config.yaml lo
  // permite) se muestra como «Prioridad: <nivel>»; sin nivel, cadena vacía.
  function levelLabel(nivel) {
    if (!nivel) return '';
    return LEVEL_LABEL[nivel] || `Prioridad: ${nivel}`;
  }
  // Zona en palabras para acompañar al distintivo; vacía si el nivel no es de los tres conocidos
  // (entonces se muestra el nombre del área, como antes).
  const levelZone = (nivel) => LEVEL_ZONE[nivel] || '';
  // Texto de una casilla de filtro o de ajustes: «Prioridad baja (fuera de ASP)».
  function levelOption(nivel) {
    const z = levelZone(nivel);
    return z ? `${levelLabel(nivel)} (${z})` : levelLabel(nivel);
  }

  // Estado conjunto de las fuentes para el botón único de la hoja del teléfono. Antes había un
  // botón redondo por fuente; con siete fuentes ocupaban tres filas y la hoja cerrada tapaba un
  // cuarto de la pantalla. fuentes: el objeto DATA.fuentes ({clave: {estado}}); orden: las
  // claves en el orden en que se muestran; nombres: {clave: nombre legible}; estados: {estado:
  // texto}. Devuelve {estado, problemas, activas, total, texto}: «estado» es el peor estado entre
  // las fuentes (error > sin datos recientes > pronóstico anterior > correcto > sin comprobar >
  // desactivada), «problemas» cuántas fuentes tienen error o retraso y «texto» la descripción
  // completa para lectores de pantalla.
  const SOURCE_RANK = { error: 5, atrasado: 4, antiguo: 3, ok: 2, desconocido: 1, desactivada: 0 };
  function sourcesSummary(fuentes, orden, nombres, estados) {
    const f = fuentes || {};
    const keys = (orden || Object.keys(f)).filter((k) => f[k]);
    let worst = null;
    let problemas = 0;
    let activas = 0;
    const partes = [];
    for (const k of keys) {
      const est = f[k].estado in SOURCE_RANK ? f[k].estado : 'desconocido';
      if (worst === null || SOURCE_RANK[est] > SOURCE_RANK[worst]) worst = est;
      if (est === 'error' || est === 'atrasado' || est === 'antiguo') problemas += 1;
      if (est !== 'desactivada') activas += 1;
      const nombre = (nombres && nombres[k]) || k;
      partes.push(`${nombre}: ${(estados && estados[est]) || est}`);
    }
    if (worst === null) {
      return { estado: 'desconocido', problemas: 0, activas: 0, total: 0, texto: 'Estado de las fuentes: sin datos.' };
    }
    const cabeza = problemas
      ? `${problemas} ${problemas === 1 ? 'fuente con problemas' : 'fuentes con problemas'}`
      : (activas ? 'fuentes al día' : 'todas las fuentes desactivadas');
    return {
      estado: worst, problemas, activas, total: keys.length,
      texto: `Estado de las fuentes: ${cabeza}. ${partes.join('; ')}.`,
    };
  }

  // Periodos de deforestación. GFW publica sus alertas con días o semanas de atraso (el 12 de
  // diciembre de 2026 la más reciente era del 3 de diciembre), así que «últimos 7 días» contados
  // desde hoy dejaba el mapa sin un solo cuadro. Los periodos se cuentan desde la alerta más
  // reciente de los datos publicados.
  // latestDay: la fecha 'AAAA-MM-DD' más reciente de una lista de alertas (campo fecha), o null.
  function latestDay(puntos) {
    let best = null;
    for (const p of puntos || []) {
      const f = p && typeof p.fecha === 'string' ? p.fecha.slice(0, 10) : null;
      if (f && /^\d{4}-\d{2}-\d{2}$/.test(f) && (best === null || f > best)) best = f;
    }
    return best;
  }
  // withinDays: si la fecha cae en los «days» días que terminan en ref (ref incluido): con 7 y ref
  // 2026-12-03, del 27 de noviembre al 3 de diciembre. Sin days (todo el periodo), siempre; sin ref,
  // siempre (no hay con qué comparar); una fecha ilegible, nunca.
  function withinDays(fecha, ref, days) {
    if (!days) return true;
    if (!ref) return true;
    const a = Date.parse(String(fecha || '').slice(0, 10) + 'T00:00:00Z');
    const b = Date.parse(String(ref).slice(0, 10) + 'T00:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    return Math.round((b - a) / 86400000) < days;
  }
  // Primer día de un periodo de «days» días que termina en ref, 'AAAA-MM-DD' (o null).
  function periodStart(ref, days) {
    const b = Date.parse(String(ref || '').slice(0, 10) + 'T00:00:00Z');
    if (!days || !Number.isFinite(b)) return null;
    return new Date(b - (days - 1) * 86400000).toISOString().slice(0, 10);
  }

  // Antigüedad de las alertas de deforestación, en meses de calendario contados hacia atrás desde
  // hoy (la fecha de Costa Rica, todayIn). Tramos: 0 = un mes o menos, 1 = de uno a seis meses,
  // 2 = de seis meses a un año, 3 = más de un año. Con hoy 2026-12-25: desde el 2026-11-25 es 0,
  // desde el 2026-06-25 es 1, desde el 2025-12-25 es 2 y antes es 3. Una fecha futura cuenta como
  // 0; una ilegible, null.
  const DEFO_AGE_MONTHS = [1, 6, 12];
  // Fecha 'AAAA-MM-DD' n meses de calendario antes de day; si ese mes es más corto, su último día
  // (2026-03-31 menos un mes: 2026-02-28).
  function monthsBefore(day, n) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''));
    if (!m) return null;
    let y = Number(m[1]);
    let mo = Number(m[2]) - 1 - n;
    y += Math.floor(mo / 12);
    mo = ((mo % 12) + 12) % 12;
    const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    const d = Math.min(Number(m[3]), last);
    return `${String(y).padStart(4, '0')}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  function ageBounds(today) {
    return DEFO_AGE_MONTHS.map((n) => monthsBefore(today, n));
  }
  function ageClass(fecha, today) {
    const f = typeof fecha === 'string' ? fecha.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) return null;
    const b = ageBounds(today);
    if (b.some((x) => !x)) return null;
    for (let i = 0; i < b.length; i += 1) if (f >= b[i]) return i;
    return b.length;
  }
  // Fecha de hoy 'AAAA-MM-DD' en la zona horaria tz (Costa Rica por omisión; sin Intl, UTC-6).
  function todayIn(tz, now) {
    const d = now instanceof Date ? now : new Date();
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Costa_Rica', year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(d);
      const get = (t) => (parts.find((p) => p.type === t) || {}).value;
      if (get('year') && get('month') && get('day')) return `${get('year')}-${get('month')}-${get('day')}`;
    } catch (e) { /* zona desconocida: abajo */ }
    return new Date(d.getTime() - 6 * 3600000).toISOString().slice(0, 10);
  }
  // Día anterior a day ('AAAA-MM-DD'), o null.
  function dayBefore(day) {
    const t = Date.parse(String(day || '').slice(0, 10) + 'T00:00:00Z');
    return Number.isFinite(t) ? new Date(t - 86400000).toISOString().slice(0, 10) : null;
  }
  // Primer día de la ventana de alertas.json: el día (UTC) en que se generó menos «dias». Lo
  // anterior viene del archivo de alertas antiguas (defo_antigua.py).
  function recentWindowStart(generado, dias) {
    const t = Date.parse(String(generado || ''));
    if (!Number.isFinite(t) || !dias) return null;
    const day = new Date(t).toISOString().slice(0, 10);
    return new Date(Date.parse(day + 'T00:00:00Z') - dias * 86400000).toISOString().slice(0, 10);
  }
  // Píxeles del archivo de alertas antiguas que no repiten lo de alertas.json: solo fechas
  // anteriores a start y, de cada píxel (posición y conjunto), solo si alertas.json no lo trae
  // (DIST-ALERT guarda la fecha más reciente de cada píxel: puede haber pasado a la ventana nueva).
  function oldDefoKeep(oldPts, recentPts, start) {
    const key = (p) => `${p.lat}|${p.lon}|${p.fuente || ''}`;
    const seen = new Set((recentPts || []).map(key));
    return (oldPts || []).filter((p) => {
      const f = typeof p.fecha === 'string' ? p.fecha.slice(0, 10) : '';
      if (!f || (start && f >= start)) return false;
      return !seen.has(key(p));
    });
  }
  // Zonas del archivo antiguo con lo que queda de cada una tras oldDefoKeep (n, primera, última);
  // las que se quedan sin píxeles no se devuelven. No cambia las zonas originales.
  function oldDefoZones(zonas, kept) {
    const by = {};
    for (const p of kept || []) {
      const z = by[p.zona] || (by[p.zona] = { n: 0, primera: null, ultima: null });
      z.n += 1;
      const f = p.fecha.slice(0, 10);
      if (!z.primera || f < z.primera) z.primera = f;
      if (!z.ultima || f > z.ultima) z.ultima = f;
    }
    return (zonas || []).filter((z) => by[z.id]).map((z) => Object.assign({}, z, by[z.id]));
  }

  // Recuadro del área prioritaria para la vista inicial del mapa y el botón «Ir al área
  // prioritaria». areas: la lista DATA.areas ({prioridad, bbox: [oeste, sur, este, norte]}). Toma las
  // áreas de mayor prioridad (número más bajo; sin número cuenta como 99) que tengan un recuadro
  // válido y devuelve el recuadro que las cubre a todas, [oeste, sur, este, norte], o null si
  // ninguna lo tiene (entonces la página usa la vista general).
  function validBbox(b) {
    if (!Array.isArray(b) || b.length !== 4) return false;
    const [w, s, e, n] = b;
    return [w, s, e, n].every(Number.isFinite) && w < e && s < n
      && w >= -180 && e <= 180 && s >= -90 && n <= 90;
  }
  function priorityBounds(areas) {
    const prioOf = (a) => (Number.isFinite(a.prioridad) ? a.prioridad : 99);
    const withBox = (areas || []).filter((a) => a && validBbox(a.bbox));
    if (!withBox.length) return null;
    const top = Math.min(...withBox.map(prioOf));
    const sel = withBox.filter((a) => prioOf(a) === top);
    return [
      Math.min(...sel.map((a) => a.bbox[0])), Math.min(...sel.map((a) => a.bbox[1])),
      Math.max(...sel.map((a) => a.bbox[2])), Math.max(...sel.map((a) => a.bbox[3])),
    ];
  }

  const api = {
    footprintMeters, DEFO_ZONE_ZOOM, defoModeFor, defoZoneRadius, TERRA_FIN, modisLabel,
    compareActive, SORTS, applyStartPrefs, sourcesSummary,
    latestDay, withinDays, periodStart, DEFO_AGE_MONTHS, monthsBefore, ageBounds, ageClass, todayIn, dayBefore,
    recentWindowStart, oldDefoKeep, oldDefoZones, isPriority, priorityFlag, cardClass, priorityBounds,
    LEVEL_LABEL, LEVEL_ZONE, levelLabel, levelZone, levelOption,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertMapa = api;
}(typeof self !== 'undefined' ? self : this));
