/* ForestAlert · reincidencia de focos de calor (funciones sin DOM, se prueban en Node).
 *
 * Para una detección (lat, lon, día local) cuenta en cuántos días ANTERIORES hubo focos de calor
 * a una distancia menor o igual que el radio (en metros), según el registro que publica
 * forestalert/registro.py en data/historial/registro.json. El día de la propia detección no
 * cuenta (las otras pasadas de satélite de ese día son el mismo episodio), ni los días
 * posteriores (al consultar un día pasado del archivo, la reincidencia es la de ese momento).
 *
 * Distancia: de círculo máximo (haversine, radio medio 6 371 008,8 m) entre los centros de los
 * píxeles. Para no medir contra todo el registro se usa una rejilla de celdas de al menos el
 * radio de lado: basta con mirar la celda del punto y sus 8 vecinas.
 *
 * Actividad reciente: además, cuenta las PASADAS de satélite que detectaron focos de calor en el
 * sitio (a <= radio) en las 24 h que terminan en la detección consultada (la más reciente, en un
 * foco), incluida esa misma pasada. Una pasada es un producto de FIRMS (VIIRS NOAA-20, VIIRS
 * NOAA-21, MODIS) en un momento: las detecciones del mismo producto separadas por 20 min o menos
 * son la misma pasada (sobre Costa Rica una pasada dura pocos minutos y dos órbitas seguidas del
 * mismo satélite van ~100 min aparte; Terra y Aqua, que comparten el producto MODIS, pasan con horas
 * de diferencia). No se cuentan las pasadas sin detección: el registro no las conoce, y un hueco
 * puede ser nubes o humo, no que el fuego se apagó.
 * Se carga antes que app.js como window.ForestAlertReincidencia. */
(function (root) {
  'use strict';

  const R_EARTH_M = 6371008.8;
  const M_PER_DEG_LAT = (Math.PI / 180) * R_EARTH_M; // ~111 195 m
  const RADIO_DEF = 200;
  const RADIO_MIN = 50;
  const RADIO_MAX = 5000;
  const FIELDS = ['lat', 'lon', 'min', 'dia', 'producto'];
  const VENTANA_MIN = 24 * 60; // actividad reciente: 24 h hasta la detección
  const PASADA_GAP_MIN = 20; // mismo producto con <= 20 min de diferencia = misma pasada
  const DAY = /^\d{4}-\d{2}-\d{2}$/;

  function haversineM(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Radio escrito por la persona -> metros enteros entre RADIO_MIN y RADIO_MAX, o null si no vale.
  function parseRadius(value) {
    if (value === null || value === undefined) return null;
    const s = String(value).trim().replace(',', '.');
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n < RADIO_MIN || n > RADIO_MAX) return null;
    return Math.round(n);
  }

  // Bloque publicado -> { filas: [{lat, lon, min, dia, producto}], inicio, retencion, zona, recortado }
  // o null si el archivo no es un registro válido. Las filas mal formadas se descartan.
  function decode(data) {
    if (!data || data.version !== 1 || !Array.isArray(data.campos) || data.campos.join() !== FIELDS.join()) return null;
    const dias = Array.isArray(data.dias) ? data.dias : [];
    const prods = Array.isArray(data.productos) ? data.productos : [];
    const filas = [];
    for (const row of Array.isArray(data.filas) ? data.filas : []) {
      if (!Array.isArray(row) || row.length !== 5) continue;
      const [lat, lon, min, di, pi] = row;
      const dia = dias[di];
      if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (typeof dia !== 'string' || !DAY.test(dia)) continue;
      filas.push({ lat, lon, min: Number.isFinite(min) ? min : null, dia, producto: prods[pi] === undefined ? null : prods[pi] });
    }
    return {
      filas,
      inicio: typeof data.inicio === 'string' && DAY.test(data.inicio) ? data.inicio : null,
      retencion: Number(data.retencion_dias) || null,
      zona: data.zona_horaria || null,
      recortado: !!data.recortado,
      generado: data.generado || null,
    };
  }

  // Rejilla para buscar vecinos a `radiusM` o menos. Las celdas miden al menos el radio en ambos
  // sentidos en la latitud más alejada del ecuador del registro (allí un grado de longitud es
  // más corto), así que los vecinos de un punto están siempre en su celda o en las 8 contiguas.
  function buildIndex(filas, radiusM) {
    const r = Number(radiusM);
    if (!(r > 0)) throw new Error('radio no válido');
    let maxAbsLat = 0;
    for (const f of filas) maxAbsLat = Math.max(maxAbsLat, Math.abs(f.lat));
    const cosMin = Math.max(0.01, Math.cos((Math.min(89, maxAbsLat + 1) * Math.PI) / 180));
    const dLat = r / M_PER_DEG_LAT;
    const dLon = r / (M_PER_DEG_LAT * cosMin);
    const cells = new Map();
    for (const f of filas) {
      const key = `${Math.floor(f.lat / dLat)}|${Math.floor(f.lon / dLon)}`;
      let list = cells.get(key);
      if (!list) { list = []; cells.set(key, list); }
      list.push(f);
    }
    return { radiusM: r, dLat, dLon, cells };
  }

  // Reincidencia de una detección en (lat, lon) del día local `day` (AAAA-MM-DD):
  // { dias: días anteriores distintos con focos a <= radio, detecciones: cuántas hubo esos días,
  //   ultimo: el más reciente de esos días (o null) }.
  function count(index, lat, lon, day) {
    const out = { dias: 0, detecciones: 0, ultimo: null };
    if (!index || typeof lat !== 'number' || typeof lon !== 'number' || typeof day !== 'string') return out;
    const ci = Math.floor(lat / index.dLat);
    const cj = Math.floor(lon / index.dLon);
    const days = new Set();
    const tol = index.radiusM + 1e-6; // que el borde exacto cuente
    for (let i = ci - 1; i <= ci + 1; i += 1) {
      for (let j = cj - 1; j <= cj + 1; j += 1) {
        const list = index.cells.get(`${i}|${j}`);
        if (!list) continue;
        for (const f of list) {
          if (!(f.dia < day)) continue; // solo días anteriores
          if (haversineM(lat, lon, f.lat, f.lon) > tol) continue;
          out.detecciones += 1;
          days.add(f.dia);
          if (out.ultimo === null || f.dia > out.ultimo) out.ultimo = f.dia;
        }
      }
    }
    out.dias = days.size;
    return out;
  }

  // Minutos desde 1970 (UTC) de una fecha ISO, como `min` del registro; null si no es fecha.
  function isoMinutes(iso) {
    const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? Math.floor(t / 60000) : null;
  }

  // Agrupa detecciones [{min, producto}] en pasadas: por producto, en orden de hora, una pasada nueva
  // cuando la diferencia con la detección anterior del mismo producto supera PASADA_GAP_MIN.
  function countPasses(dets) {
    const byProd = new Map();
    for (const d of dets) {
      const k = d.producto === null || d.producto === undefined ? '' : String(d.producto);
      let list = byProd.get(k);
      if (!list) { list = []; byProd.set(k, list); }
      list.push(d.min);
    }
    let n = 0;
    for (const list of byProd.values()) {
      list.sort((a, b) => a - b);
      for (let i = 0; i < list.length; i += 1) {
        if (i === 0 || list[i] - list[i - 1] > PASADA_GAP_MIN) n += 1;
      }
    }
    return n;
  }

  // Actividad reciente del sitio de una o varias detecciones (las de un foco):
  // consultas = [{lat, lon, min, producto}] (min en minutos UTC). La ventana son las 24 h que
  // terminan en la consulta más reciente (fin incluido, inicio excluido), más el resto de la pasada
  // de cada consulta (mismo producto, hasta 20 min después: una pasada no se parte). Cuenta las detecciones del
  // registro a <= radio de alguna consulta dentro de la ventana, más las propias consultas que caen
  // en ella (por si el registro aún no las tiene), sin repetir ninguna (producto, minuto y posición
  // a 4 decimales). Devuelve { pasadas, detecciones, primera, ultima, ventanaMin } con primera y
  // ultima en minutos UTC, o null si ninguna consulta tiene posición y hora.
  function activity(index, consultas, ventanaMin) {
    const win = Number(ventanaMin) > 0 ? Number(ventanaMin) : VENTANA_MIN;
    const qs = (Array.isArray(consultas) ? consultas : []).filter((q) => q && typeof q.lat === 'number'
      && typeof q.lon === 'number' && Number.isFinite(q.lat) && Number.isFinite(q.lon) && Number.isFinite(q.min));
    if (!qs.length) return null;
    let end = -Infinity;
    for (const q of qs) end = Math.max(end, q.min);
    const start = end - win;
    const seen = new Map();
    const add = (d) => {
      const key = `${d.producto === null || d.producto === undefined ? '' : d.producto}|${d.min}|${d.lat.toFixed(4)}|${d.lon.toFixed(4)}`;
      if (!seen.has(key)) seen.set(key, { min: d.min, producto: d.producto });
    };
    // Detecciones posteriores al fin que son de la misma pasada que alguna consulta.
    const samePass = (f) => qs.some((q) => (q.producto === f.producto || (q.producto == null && f.producto == null))
      && f.min >= q.min && f.min - q.min <= PASADA_GAP_MIN);
    const inWindow = (f) => f.min > start && (f.min <= end || samePass(f));
    for (const q of qs) if (q.min > start && q.min <= end) add(q);
    if (index) {
      const tol = index.radiusM + 1e-6;
      for (const q of qs) {
        const ci = Math.floor(q.lat / index.dLat);
        const cj = Math.floor(q.lon / index.dLon);
        for (let i = ci - 1; i <= ci + 1; i += 1) {
          for (let j = cj - 1; j <= cj + 1; j += 1) {
            const list = index.cells.get(`${i}|${j}`);
            if (!list) continue;
            for (const f of list) {
              if (!Number.isFinite(f.min) || !inWindow(f)) continue;
              if (haversineM(q.lat, q.lon, f.lat, f.lon) > tol) continue;
              add(f);
            }
          }
        }
      }
    }
    const dets = [...seen.values()];
    let primera = Infinity;
    let ultima = -Infinity;
    for (const d of dets) { primera = Math.min(primera, d.min); ultima = Math.max(ultima, d.min); }
    return { pasadas: countPasses(dets), detecciones: dets.length, primera, ultima, ventanaMin: win };
  }

  const api = { RADIO_DEF, RADIO_MIN, RADIO_MAX, VENTANA_MIN, PASADA_GAP_MIN, haversineM, parseRadius, decode,
    buildIndex, count, isoMinutes, countPasses, activity };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertReincidencia = api;
}(typeof window !== 'undefined' ? window : globalThis));
