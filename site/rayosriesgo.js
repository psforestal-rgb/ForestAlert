/* ForestAlert · aviso de rayos en zonas de riesgo meteorológico alto (funciones sin DOM, se prueban en Node).
 *
 * Un rayo sobre vegetación seca puede encender un fuego que se vea horas o días después. Esto
 * cruza las celdas de rayos de GOES-19 GLM de las últimas horas (DATA.rayos.celdas) con el
 * pronóstico de riesgo (DATA.riesgo.puntos, índice de Fosberg) y devuelve las celdas que cumplen
 * a la vez:
 *   1. están dentro del área prioritaria o a menos de `margenKm` de su límite (la celda GLM mide
 *      unos 5,5 km y el error de ubicación típico del GLM es de 3,7 km, por eso el margen);
 *   2. el punto de la rejilla de riesgo más cercano (a no más de una celda de rejilla) tiene, hoy
 *      (horas que quedan) o mañana, un FFWI máximo igual o mayor que el umbral ALTO de los ajustes.
 *
 * No es una detección de fuego: avisa de dónde conviene mirar con más atención los próximos días.
 * Se carga antes que app.js como window.ForestAlertRayosRiesgo. Usa ForestAlertCercano (cercano.js)
 * para la geometría; en Node se pasa con require. */
(function (root) {
  'use strict';

  const C = (typeof module !== 'undefined' && module.exports)
    ? require('./cercano.js')
    : root.ForestAlertCercano;

  // Punto de la rejilla de riesgo más cercano a (lat, lon), si está a no más de su propia celda
  // (p.km es el lado de la celda: 15 km en el país, 5 km en el área prioritaria). Con dos rejillas
  // superpuestas gana la más fina que alcance, que describe mejor el sitio.
  function nearestRiskPoint(lat, lon, puntos) {
    let best = null;
    for (const p of puntos || []) {
      if (typeof p.lat !== 'number' || typeof p.lon !== 'number') continue;
      const km = C.haversineKm(lat, lon, p.lat, p.lon);
      const reach = (Number(p.km) || 15) * 0.75; // media diagonal de la celda (0,71) con holgura
      if (km > reach) continue;
      const cell = Number(p.km) || 15;
      if (!best || cell < best.cell || (cell === best.cell && km < best.km)) best = { p, km, cell };
    }
    return best ? best.p : null;
  }

  // Máximo FFWI del punto entre los días `dias` (índices de p.d): { ffwi, dia } o null.
  function maxFfwi(p, dias) {
    let out = null;
    for (const i of dias) {
      const v = p.d && p.d[i];
      if (!v || typeof v[0] !== 'number') continue;
      if (!out || v[0] > out.ffwi) out = { ffwi: v[0], dia: i, hora: v[1] };
    }
    return out;
  }

  /* opts:
   *   celdas: [[lat, lon, n, ultimaHoraIso], ...] (DATA.rayos.celdas)
   *   puntos: DATA.riesgo.puntos
   *   geometria: geometría GeoJSON (Polygon o MultiPolygon) del área prioritaria
   *   umbralAlto, umbralMuyAlto: FFWI (ajustes riesgo.umbral_alto y umbral_muy_alto)
   *   margenKm: distancia al límite que aún cuenta (5 por defecto)
   *   dias: índices de días a mirar (por defecto [0, 1]: hoy y mañana)
   * Devuelve [{ lat, lon, n, ultima, km, ffwi, dia, hora, nivel ('MUY ALTO' | 'ALTO'), punto }]
   * ordenado: MUY ALTO primero, luego más rayos, luego el más reciente. */
  function evaluate(opts) {
    const o = opts || {};
    const polys = C.polygonsOf(o.geometria);
    if (!polys.length || !Array.isArray(o.celdas) || !Array.isArray(o.puntos)) return [];
    const alto = Number(o.umbralAlto);
    if (!Number.isFinite(alto)) return [];
    const muyAlto = Number.isFinite(Number(o.umbralMuyAlto)) ? Number(o.umbralMuyAlto) : Infinity;
    const margen = Number.isFinite(Number(o.margenKm)) ? Number(o.margenKm) : 5;
    const dias = Array.isArray(o.dias) && o.dias.length ? o.dias : [0, 1];
    const geom = { type: 'MultiPolygon', coordinates: polys };
    const out = [];
    for (const c of o.celdas) {
      if (!Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'number') continue;
      const [lat, lon, n, ultima] = c;
      if (!(Number(n) > 0)) continue;
      const b = C.nearestBoundary(lat, lon, geom);
      if (!b || b.km > margen) continue;
      const p = nearestRiskPoint(lat, lon, o.puntos);
      if (!p) continue;
      const m = maxFfwi(p, dias);
      if (!m || m.ffwi < alto) continue;
      out.push({
        lat, lon, n: Number(n), ultima: ultima || null, km: b.km,
        ffwi: m.ffwi, dia: m.dia, hora: m.hora || null,
        nivel: m.ffwi >= muyAlto ? 'MUY ALTO' : 'ALTO',
        punto: { lat: p.lat, lon: p.lon, km: p.km },
      });
    }
    const rank = (x) => (x.nivel === 'MUY ALTO' ? 1 : 0);
    out.sort((a, b) => rank(b) - rank(a) || b.n - a.n || String(b.ultima).localeCompare(String(a.ultima)));
    return out;
  }

  // Resumen para la tarjeta y el recuadro: total de rayos, celdas, último y peor nivel.
  function summarize(list) {
    if (!list || !list.length) return null;
    let n = 0;
    let ultima = null;
    let ffwi = -Infinity;
    for (const x of list) {
      n += x.n;
      if (x.ultima && (!ultima || String(x.ultima) > String(ultima))) ultima = x.ultima;
      if (x.ffwi > ffwi) ffwi = x.ffwi;
    }
    return {
      rayos: n, celdas: list.length, ultima, ffwi,
      nivel: list.some((x) => x.nivel === 'MUY ALTO') ? 'MUY ALTO' : 'ALTO',
      principal: list[0],
    };
  }

  const api = { evaluate, summarize, nearestRiskPoint, maxFfwi };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertRayosRiesgo = api;
}(typeof window !== 'undefined' ? window : globalThis));
