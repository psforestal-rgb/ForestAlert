/* ForestAlert · superficie aproximada (hectáreas) de las alertas de deforestación de GFW: funciones
 * sin DOM (se prueban en Node). Se carga antes que app.js como window.ForestAlertSuperficie.
 * Es la misma lógica que forestalert/superficie.py (allí está la explicación completa).
 *
 * - GFW da cada alerta como el centro de un píxel de una cuadrícula geográfica: 0,0001° («10 m»)
 *   en las alertas integradas (GLAD-L + GLAD-S2 + RADD; GLAD-L remuestreado de 30 a 10 m) y
 *   0,00025° («30 m») en DIST-ALERT, según los recursos de la Data API de GFW.
 * - La superficie de un píxel en grados depende de la latitud (WGS84): a 9,7° N ~121 m² y ~760 m².
 * - Donde las dos fuentes marcan el mismo terreno se cuenta una sola vez: cada píxel se reparte en
 *   subceldas de 0,00005° (borde común de las dos cuadrículas) y se cuentan subceldas distintas.
 * - Es una superficie aproximada (suma de píxeles alertados), no el borde real del claro. */
(function (root) {
  'use strict';

  const GRADOS = { 10: 0.0001, 30: 0.00025 };
  const SUBCELDA = 0.00005;
  const FACTOR = { 10: 2, 30: 5 };
  const DATASET_METROS = { gfw_integrated_alerts: 10, umd_glad_dist_alerts: 30 };
  const TOL = 0.1; // fracción de píxel: coordenadas redondeadas a 5 decimales

  function metrosPorGrado(lat) {
    const p = lat * Math.PI / 180;
    const mLat = 111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p) - 0.0023 * Math.cos(6 * p);
    const mLon = 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p);
    return [mLat, mLon];
  }
  function areaCeldaM2(latCentro, grados) {
    const [mLat, mLon] = metrosPorGrado(latCentro);
    return (grados * mLat) * (grados * mLon);
  }
  function esCentro(v, g) {
    const x = v / g;
    return Math.abs(x - Math.floor(x) - 0.5) <= TOL;
  }
  // Cuadrícula por la forma de la coordenada: primero 10 m (un centro de 30 m nunca es centro de
  // 10 m; algunos de 10 m sí parecen de 30 m). null si no es centro de ninguna.
  function inferirMetros(lat, lon) {
    for (const m of [10, 30]) if (esCentro(lat, GRADOS[m]) && esCentro(lon, GRADOS[m])) return m;
    return null;
  }
  function metrosDeFuente(fuente, pixelM) {
    if (fuente === null || fuente === undefined) return null;
    const s = String(fuente);
    if (pixelM && Object.prototype.hasOwnProperty.call(pixelM, s)) {
      const m = Number(pixelM[s]);
      if (GRADOS[m]) return m;
    }
    if (Object.prototype.hasOwnProperty.call(DATASET_METROS, s)) return DATASET_METROS[s];
    const low = s.toLowerCase();
    if (low.includes('dist-alert') || low.includes('umd_glad_dist')) return 30;
    if (low.includes('integrad') || low.includes('gfw_integrated')) return 10;
    return null;
  }
  // Por la fuente si la coordenada lo confirma; si no, por la coordenada.
  function metrosDelPunto(lat, lon, fuente, pixelM) {
    const m = metrosDeFuente(fuente, pixelM);
    if (m !== null && esCentro(lat, GRADOS[m]) && esCentro(lon, GRADOS[m])) return m;
    return inferirMetros(lat, lon);
  }
  function pixel(lat, lon, m) {
    const g = GRADOS[m];
    return [Math.floor(lat / g), Math.floor(lon / g)];
  }

  // pixeles: [[metros, fila, columna], ...] -> { ha, suma_ha, solape_ha, n: { 10, 30 } }.
  function superficie(pixeles) {
    const unicos = new Map();
    for (const p of pixeles || []) {
      const m = Number(p[0]);
      if (!GRADOS[m]) continue;
      unicos.set(`${m}|${p[1]}|${p[2]}`, [m, Number(p[1]), Number(p[2])]);
    }
    const n = { 10: 0, 30: 0 };
    let suma = 0;
    for (const [m, i] of unicos.values()) {
      n[m] += 1;
      suma += areaCeldaM2((i + 0.5) * GRADOS[m], GRADOS[m]);
    }
    let union = suma;
    if (n[10] && n[30]) {
      // Subceldas distintas por fila (la superficie de una subcelda solo depende de su fila).
      const filas = new Map();
      for (const [m, i, j] of unicos.values()) {
        const f = FACTOR[m];
        for (let a = 0; a < f; a++) {
          const fila = i * f + a;
          let cols = filas.get(fila);
          if (!cols) { cols = new Set(); filas.set(fila, cols); }
          for (let b = 0; b < f; b++) cols.add(j * f + b);
        }
      }
      union = 0;
      for (const [fila, cols] of filas) union += areaCeldaM2((fila + 0.5) * SUBCELDA, SUBCELDA) * cols.size;
    }
    return {
      ha: union / 10000,
      suma_ha: suma / 10000,
      solape_ha: suma - union > 1e-6 ? (suma - union) / 10000 : 0,
      n,
    };
  }

  // Puntos del mapa ({ lat, lon, fuente }) -> lo de superficie() más sin_tamano (puntos sin
  // cuadrícula reconocible, que no suman).
  function superficieDePuntos(puntos, pixelM) {
    const pix = [];
    let sin = 0;
    for (const p of puntos || []) {
      const lat = Number(p && p.lat);
      const lon = Number(p && p.lon);
      const m = Number.isFinite(lat) && Number.isFinite(lon) ? metrosDelPunto(lat, lon, p.fuente, pixelM) : null;
      if (m === null) { sin += 1; continue; }
      const [i, j] = pixel(lat, lon, m);
      pix.push([m, i, j]);
    }
    const out = superficie(pix);
    out.sin_tamano = sin;
    return out;
  }

  // Requerimiento de verificación de deforestación: sus píxeles (rama requerimientos) o, si es de
  // antes del cálculo, sus puntos guardados. minima: la superficie real es al menos esa.
  function superficieDeRequerimiento(r) {
    if (!r || r.tipo !== 'deforestacion') return null;
    let out;
    if (r.pixeles && typeof r.pixeles === 'object') {
      const pix = [];
      for (const k of Object.keys(r.pixeles)) {
        for (const ij of r.pixeles[k] || []) if (Array.isArray(ij) && ij.length >= 2) pix.push([Number(k), ij[0], ij[1]]);
      }
      out = superficie(pix);
      out.sin_tamano = 0;
      out.minima = !!r.area_minima;
    } else {
      const pts = (r.puntos || []).filter((q) => Array.isArray(q) && q.length >= 2).map((q) => ({ lat: q[0], lon: q[1] }));
      out = superficieDePuntos(pts);
      out.minima = !!r.area_minima || out.sin_tamano > 0 || Number(r.n || 0) > pts.length;
    }
    return out;
  }

  // Hectáreas con coma decimal: 3 decimales por debajo de 0,1 ha, 2 hasta 10, 1 hasta 100.
  function fmtHa(ha) {
    const v = Number(ha);
    if (!Number.isFinite(v)) return 's/d';
    const d = v < 0.1 ? 3 : v < 10 ? 2 : v < 100 ? 1 : 0;
    return v.toFixed(d).replace('.', ',');
  }
  const pix = (k) => (k === 1 ? 'píxel' : 'píxeles');
  // «≈ 0,36 ha (4 píxeles de 30 m)», «≈ 0,52 ha (30 píxeles de 10 m y 2 de 30 m)»; con
  // minima, «≥ …». null si no hay ningún píxel con tamaño conocido.
  function texto(res, opts) {
    if (!res || !(res.n[10] + res.n[30])) return null;
    const partes = [];
    if (res.n[10]) partes.push(`${res.n[10]} ${pix(res.n[10])} de 10 m`);
    if (res.n[30]) partes.push(partes.length ? `${res.n[30]} de 30 m` : `${res.n[30]} ${pix(res.n[30])} de 30 m`);
    const signo = (opts && opts.minima) || res.minima ? '≥' : '≈';
    return `${signo} ${fmtHa(res.ha)} ha (${partes.join(' y ')})`;
  }
  // Solo la cifra: «≈ 0,22 ha» (o «≥ …»). null si no hay píxeles con tamaño conocido.
  function corto(res) {
    if (!res || !(res.n[10] + res.n[30])) return null;
    return `${res.minima ? '≥' : '≈'} ${fmtHa(res.ha)} ha`;
  }
  // Ficha de un píxel: «≈ 0,012 ha (≈ 121 m², píxel de 10 m)». null si no se reconoce la cuadrícula.
  function textoPixel(p, pixelM) {
    if (!p) return null;
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const m = metrosDelPunto(lat, lon, p.fuente, pixelM);
    if (m === null) return null;
    const [i] = pixel(lat, lon, m);
    const m2 = areaCeldaM2((i + 0.5) * GRADOS[m], GRADOS[m]);
    return `≈ ${fmtHa(m2 / 10000)} ha (≈ ${Math.round(m2)} m², píxel de ${m} m)`;
  }
  // Nota corta sobre en qué se basa la cifra (para el pie de la ficha de una zona).
  function nota(res) {
    let s = 'Superficie aproximada: suma de los píxeles de GFW (10 m en las alertas integradas, 30 m en DIST-ALERT, ' +
      'según la latitud), no el borde medido del claro.';
    if (res && res.solape_ha > 0) s += ` Donde las dos fuentes marcan el mismo terreno se cuenta una vez (${fmtHa(res.solape_ha)} ha).`;
    if (res && res.sin_tamano) s += ` ${res.sin_tamano} ${pix(res.sin_tamano)} sin tamaño conocido no se suman.`;
    return s;
  }

  const api = {
    GRADOS, SUBCELDA, DATASET_METROS,
    metrosPorGrado, areaCeldaM2, inferirMetros, metrosDeFuente, metrosDelPunto, pixel,
    superficie, superficieDePuntos, superficieDeRequerimiento, fmtHa, texto, corto, textoPixel, nota,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertSuperficie = api;
}(typeof self !== 'undefined' ? self : this));
