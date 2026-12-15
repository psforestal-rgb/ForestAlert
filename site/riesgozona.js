/* ForestAlert · extensión de una categoría de riesgo alrededor de un punto (funciones sin DOM, se prueban en Node).
 *
 * Al tocar una celda de riesgo (o «Ver en el mapa» en la lista de puntos con mayor riesgo) se
 * dibuja por un momento el contorno de la zona contigua que tiene esa misma categoría o una más
 * alta. Si la categoría es la más baja de la escala (clase 0), la zona es la de esa misma
 * categoría (la de «o más» sería todo el país).
 *
 * El pronóstico es una rejilla de puntos (15 km en el país y 5 km en el área prioritaria): cada
 * punto vale para un cuadro de p.km de lado centrado en él, el mismo cuadro que pinta el mapa.
 * Para unir cuadros de dos tamaños se pasan a una trama fina (la mitad del cuadro más pequeño):
 * cada píxel toma el valor del cuadro más fino que lo cubre; desde los píxeles del cuadro tocado
 * se recorren los vecinos (arriba, abajo, izquierda, derecha) que cumplen; el contorno son los
 * bordes entre un píxel dentro y uno fuera. La forma sigue los cuadros de la rejilla: es
 * aproximada, no un límite real del riesgo.
 *
 * Se carga antes que app.js como window.ForestAlertRiesgoZona. */
(function (root) {
  'use strict';

  const KM_LAT = 111.32;

  /* opts:
   *   puntos: [{ lat, lon, km }, ...]
   *   clase: función (punto) -> índice de clase (entero desde 0, la más baja; -1 o null = sin dato)
   *   origen: índice del punto tocado en `puntos`
   * Devuelve null si el punto no tiene clase; si no:
   *   { clase, modo ('igual' | 'o_mas'), segmentos: [[[lat, lon], [lat, lon]], ...], km2, celdas,
   *     limites: [[sur, oeste], [norte, este]] } */
  function extent(opts) {
    const o = opts || {};
    const pts = Array.isArray(o.puntos) ? o.puntos : [];
    const p0 = pts[o.origen];
    if (!p0 || typeof o.clase !== 'function') return null;
    const target = o.clase(p0);
    if (target === null || target === undefined || target < 0) return null;
    // Clase 0 (la más baja de la escala): la zona es la de esa misma clase; si no, «o más».
    const cls = pts.map((p) => {
      const c = o.clase(p);
      const ok = c !== null && c !== undefined && c >= 0 && typeof p.lat === 'number' && typeof p.lon === 'number';
      return ok ? c : null;
    });
    const mode = target === 0 ? 'igual' : 'o_mas';
    const pass = (c) => c !== null && (mode === 'igual' ? c === target : c >= target);

    // Trama: paso = la mitad del cuadro más pequeño.
    let minKm = Infinity;
    let s = Infinity; let n = -Infinity; let w = Infinity; let e = -Infinity;
    const boxes = [];
    pts.forEach((p, i) => {
      if (cls[i] === null) return;
      const km = Number(p.km) || 15;
      const dlat = km / KM_LAT / 2;
      const dlon = km / (KM_LAT * Math.cos((p.lat * Math.PI) / 180)) / 2;
      const b = { s: p.lat - dlat, n: p.lat + dlat, w: p.lon - dlon, e: p.lon + dlon, km, c: cls[i], i };
      boxes.push(b);
      if (km < minKm) minKm = km;
      s = Math.min(s, b.s); n = Math.max(n, b.n); w = Math.min(w, b.w); e = Math.max(e, b.e);
    });
    if (!boxes.length) return null;
    const midLat = (s + n) / 2;
    const stepLat = minKm / 2 / KM_LAT;
    const stepLon = minKm / 2 / (KM_LAT * Math.cos((midLat * Math.PI) / 180));
    const nx = Math.max(1, Math.ceil((e - w) / stepLon));
    const ny = Math.max(1, Math.ceil((n - s) / stepLat));
    if (nx * ny > 4e6) return null; // rejilla absurda: no se dibuja
    const val = new Int16Array(nx * ny).fill(-1);
    const size = new Float32Array(nx * ny).fill(Infinity);
    const owner = new Int32Array(nx * ny).fill(-1);
    // Píxel (ix, iy) con centro dentro del cuadro. iy = 0 es el sur.
    const span = (lo, hi, origin, step, count) => {
      const a = Math.max(0, Math.ceil((lo - origin) / step - 0.5));
      const b = Math.min(count - 1, Math.floor((hi - origin) / step - 0.5));
      return [a, b];
    };
    for (const b of boxes) {
      const [x0, x1] = span(b.w, b.e, w, stepLon, nx);
      const [y0, y1] = span(b.s, b.n, s, stepLat, ny);
      for (let iy = y0; iy <= y1; iy += 1) {
        for (let ix = x0; ix <= x1; ix += 1) {
          const k = iy * nx + ix;
          // Gana el cuadro más fino; entre iguales, la clase más alta.
          if (b.km < size[k] || (b.km === size[k] && b.c > val[k])) {
            size[k] = b.km; val[k] = b.c; owner[k] = b.i;
          }
        }
      }
    }
    // Semillas: píxeles del cuadro tocado que cumplen (si un cuadro más fino lo tapa con otra clase,
    // puede no quedar ninguno: entonces se usa el cuadro tocado tal cual).
    const b0 = boxes.find((b) => b.i === o.origen);
    const inside = new Uint8Array(nx * ny);
    const stack = [];
    {
      const [x0, x1] = span(b0.w, b0.e, w, stepLon, nx);
      const [y0, y1] = span(b0.s, b0.n, s, stepLat, ny);
      for (let iy = y0; iy <= y1; iy += 1) {
        for (let ix = x0; ix <= x1; ix += 1) {
          const k = iy * nx + ix;
          if (pass(val[k] < 0 ? null : val[k])) { inside[k] = 1; stack.push(k); }
        }
      }
      if (!stack.length) {
        for (let iy = y0; iy <= y1; iy += 1) for (let ix = x0; ix <= x1; ix += 1) inside[iy * nx + ix] = 1;
      }
    }
    while (stack.length) {
      const k = stack.pop();
      const ix = k % nx;
      const iy = (k - ix) / nx;
      const nb = [];
      if (ix > 0) nb.push(k - 1);
      if (ix < nx - 1) nb.push(k + 1);
      if (iy > 0) nb.push(k - nx);
      if (iy < ny - 1) nb.push(k + nx);
      for (const q of nb) {
        if (inside[q] || val[q] < 0 || !pass(val[q])) continue;
        inside[q] = 1;
        stack.push(q);
      }
    }
    // Contorno: bordes horizontales (entre filas) y verticales (entre columnas), unidos en tramos.
    const at = (ix, iy) => (ix >= 0 && iy >= 0 && ix < nx && iy < ny ? inside[iy * nx + ix] : 0);
    const lonOf = (x) => w + x * stepLon;
    const latOf = (y) => s + y * stepLat;
    const segs = [];
    for (let y = 0; y <= ny; y += 1) { // borde horizontal en latitud latOf(y), entre filas y-1 e y
      let start = -1;
      for (let x = 0; x <= nx; x += 1) {
        const edge = x < nx && at(x, y - 1) !== at(x, y);
        if (edge && start < 0) start = x;
        if (!edge && start >= 0) { segs.push([[latOf(y), lonOf(start)], [latOf(y), lonOf(x)]]); start = -1; }
      }
    }
    for (let x = 0; x <= nx; x += 1) { // borde vertical en longitud lonOf(x), entre columnas x-1 y x
      let start = -1;
      for (let y = 0; y <= ny; y += 1) {
        const edge = y < ny && at(x - 1, y) !== at(x, y);
        if (edge && start < 0) start = y;
        if (!edge && start >= 0) { segs.push([[latOf(start), lonOf(x)], [latOf(y), lonOf(x)]]); start = -1; }
      }
    }
    let count = 0;
    let bs = Infinity; let bn = -Infinity; let bw = Infinity; let be = -Infinity;
    const owners = new Set();
    for (let iy = 0; iy < ny; iy += 1) {
      for (let ix = 0; ix < nx; ix += 1) {
        const k = iy * nx + ix;
        if (!inside[k]) continue;
        count += 1;
        if (owner[k] >= 0) owners.add(owner[k]);
        bs = Math.min(bs, latOf(iy)); bn = Math.max(bn, latOf(iy + 1));
        bw = Math.min(bw, lonOf(ix)); be = Math.max(be, lonOf(ix + 1));
      }
    }
    const pxKm2 = (stepLat * KM_LAT) * (stepLon * KM_LAT * Math.cos((midLat * Math.PI) / 180));
    return {
      clase: target, modo: mode, segmentos: segs, km2: count * pxKm2, celdas: owners.size,
      limites: [[bs, bw], [bn, be]],
    };
  }

  const api = { extent };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertRiesgoZona = api;
}(typeof window !== 'undefined' ? window : globalThis));
