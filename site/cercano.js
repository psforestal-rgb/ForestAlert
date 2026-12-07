/* ForestAlert · detección activa más cercana a un área (funciones sin DOM, se prueban en Node).
 *
 * El recuadro de la zona prioritaria dice «sin puntos activos» cuando no hay ninguno dentro.
 * Esto calcula cuál es el más cercano de fuera, a cuántos km del límite del área y en qué
 * dirección (desde el límite hacia el punto). Se carga antes que app.js como window.ForestAlertCercano.
 *
 * La geometría es la de la capa GeoJSON de la zona (MultiPolygon o Polygon, [lon, lat]).
 * Para elegir el tramo del límite más cercano se proyecta en un plano local centrado en el punto
 * (error < 0,5 % a menos de 300 km); la distancia que se informa es la de círculo máximo
 * (haversine) hasta el punto del límite elegido. */
(function (root) {
  'use strict';

  const KM_PER_DEG = 111.195; // radio medio 6371,0088 km

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Lista de polígonos [[anillo, agujeros...], ...] desde un Polygon o un MultiPolygon.
  function polygonsOf(geometry) {
    if (!geometry || !geometry.coordinates) return [];
    if (geometry.type === 'Polygon') return [geometry.coordinates];
    if (geometry.type === 'MultiPolygon') return geometry.coordinates;
    return [];
  }

  function inRing(lat, lon, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function insidePolygons(lat, lon, polys) {
    for (const poly of polys) {
      if (!poly.length || !inRing(lat, lon, poly[0])) continue;
      let inHole = false;
      for (let h = 1; h < poly.length; h += 1) if (inRing(lat, lon, poly[h])) { inHole = true; break; }
      if (!inHole) return true;
    }
    return false;
  }

  // Punto del límite más cercano a (lat, lon): { lat, lon, km } o null si no hay geometría.
  // Dentro del área devuelve km = 0 y el propio punto.
  function nearestBoundary(lat, lon, geometry) {
    const polys = polygonsOf(geometry);
    if (!polys.length) return null;
    if (insidePolygons(lat, lon, polys)) return { lat, lon, km: 0 };
    const kx = Math.cos((lat * Math.PI) / 180);
    let best = null;
    let bestD2 = Infinity;
    for (const poly of polys) {
      for (const ring of poly) {
        for (let i = 1; i < ring.length; i += 1) {
          // Segmento a→b en km, con el punto en el origen.
          const ax = (ring[i - 1][0] - lon) * kx * KM_PER_DEG;
          const ay = (ring[i - 1][1] - lat) * KM_PER_DEG;
          const bx = (ring[i][0] - lon) * kx * KM_PER_DEG;
          const by = (ring[i][1] - lat) * KM_PER_DEG;
          const dx = bx - ax;
          const dy = by - ay;
          const len2 = dx * dx + dy * dy;
          let t = len2 === 0 ? 0 : -(ax * dx + ay * dy) / len2;
          t = Math.max(0, Math.min(1, t));
          const px = ax + t * dx;
          const py = ay + t * dy;
          const d2 = px * px + py * py;
          if (d2 < bestD2) {
            bestD2 = d2;
            best = {
              lat: ring[i - 1][1] + t * (ring[i][1] - ring[i - 1][1]),
              lon: ring[i - 1][0] + t * (ring[i][0] - ring[i - 1][0]),
            };
          }
        }
      }
    }
    if (!best) return null;
    best.km = haversineKm(lat, lon, best.lat, best.lon);
    return best;
  }

  // Entre `points` (con lat, lon), el más cercano al área: { point, km, from } con `from` = punto del
  // límite (lat, lon) del que se mide. Devuelve null si no hay puntos o geometría.
  // `skip(p)` descarta los puntos que no cuentan (por ejemplo los que ya están dentro del área).
  function nearestPoint(points, geometry, skip) {
    let out = null;
    for (const p of points || []) {
      if (typeof p.lat !== 'number' || typeof p.lon !== 'number') continue;
      if (skip && skip(p)) continue;
      const b = nearestBoundary(p.lat, p.lon, geometry);
      if (!b) return null; // sin geometría ninguna: no hay nada que medir
      if (!out || b.km < out.km || (b.km === out.km && String(p.fecha) > String(out.point.fecha))) {
        out = { point: p, km: b.km, from: { lat: b.lat, lon: b.lon } };
      }
    }
    return out;
  }

  const api = { haversineKm, polygonsOf, insidePolygons, nearestBoundary, nearestPoint };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertCercano = api;
}(typeof window !== 'undefined' ? window : globalThis));
