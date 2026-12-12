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
 * Se carga antes que app.js como window.ForestAlertReincidencia. */
(function (root) {
  'use strict';

  const R_EARTH_M = 6371008.8;
  const M_PER_DEG_LAT = (Math.PI / 180) * R_EARTH_M; // ~111 195 m
  const RADIO_DEF = 200;
  const RADIO_MIN = 50;
  const RADIO_MAX = 5000;
  const FIELDS = ['lat', 'lon', 'min', 'dia', 'producto'];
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
      filas.push({ lat, lon, min, dia, producto: prods[pi] === undefined ? null : prods[pi] });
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

  const api = { RADIO_DEF, RADIO_MIN, RADIO_MAX, haversineM, parseRadius, decode, buildIndex, count };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertReincidencia = api;
}(typeof window !== 'undefined' ? window : globalThis));
