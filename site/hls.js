/* ForestAlert · imagen de 30 m (HLS de NASA) para el área prioritaria (funciones sin DOM, se prueban en Node).
 *
 * HLS (Harmonized Landsat Sentinel-2) combina Landsat 8/9 (capa L30) y Sentinel-2 (capa S30) con
 * píxel de 30 m. NASA GIBS lo publica sin clave como teselas PNG por fecha UTC de la pasada
 * (GoogleMapsCompatible_Level12, hasta el zoom 12). Comprobado el 15-12-2026: una fecha sin pasada
 * sobre la zona devuelve una tesela transparente; una fecha posterior a la última publicada
 * responde 404; dentro de una pasada, lo que no tiene datos sale negro.
 *
 * Cada pasada cubre solo una franja y muchas llegan con nubes, así que la fecha no puede ser
 * «hoy»: se miden las teselas del zoom 8 que cubren el área prioritaria, solo en los píxeles que
 * caen dentro de ella, y se cuenta cuántos tienen imagen despejada. Se elige la fecha más reciente
 * con bastante imagen despejada; si ninguna llega, la que más tenga.
 *
 * La nube se reconoce por el color (blanco: claro y casi sin tinte). Es una aproximación: la
 * bruma, las sombras de nubes y los bordes finos de nube pasan como despejados, y un suelo
 * desnudo muy claro puede contar como nube.
 *
 * Se carga antes que app.js como window.ForestAlertHls. Usa ForestAlertCercano (cercano.js) para
 * saber qué píxeles caen dentro del área; en Node se pasa con require. */
(function (root) {
  'use strict';

  const C = (typeof module !== 'undefined' && module.exports)
    ? require('./cercano.js')
    : root.ForestAlertCercano;

  const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/';
  const SOURCES = [
    { layer: 'HLS_S30_Nadir_BRDF_Adjusted_Reflectance', name: 'Sentinel-2', short: 'S30' },
    { layer: 'HLS_L30_Nadir_BRDF_Adjusted_Reflectance', name: 'Landsat 8/9', short: 'L30' },
  ];
  const TILE = 256;
  const PROBE_ZOOM = 8;     // píxel de unos 600 m: basta para contar nubes y son 1 o 2 teselas
  const MAX_ZOOM = 12;      // último nivel que publica GIBS para HLS
  const DIAS = 45;          // días hacia atrás que se miran
  const BUENO = 0.7;        // con 70 % del área despejada se da por buena y se deja de buscar
  const MINIMO = 0.25;      // por debajo de 25 % despejado no se muestra

  const url = (layer, date) => `${GIBS}${layer}/default/${date}/GoogleMapsCompatible_Level12/{z}/{y}/{x}.png`;
  const tileUrl = (layer, date, z, x, y) => url(layer, date).replace('{z}', z).replace('{y}', y).replace('{x}', x);

  // Coordenadas de píxel global (Web Mercator) de (lat, lon) en el zoom z.
  function pixelOf(lat, lon, z) {
    const n = TILE * Math.pow(2, z);
    const s = Math.max(-0.9999, Math.min(0.9999, Math.sin((lat * Math.PI) / 180)));
    return {
      x: ((lon + 180) / 360) * n,
      y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n,
    };
  }
  // Inversa de pixelOf: { lat, lon } del píxel global (x, y).
  function lonLatOf(x, y, z) {
    const n = TILE * Math.pow(2, z);
    const lon = (x / n) * 360 - 180;
    const t = Math.PI * (1 - (2 * y) / n);
    return { lat: (Math.atan(Math.sinh(t)) * 180) / Math.PI, lon };
  }

  function bboxOf(polys) {
    let w = Infinity; let s = Infinity; let e = -Infinity; let nn = -Infinity;
    for (const poly of polys) {
      for (const [lon, lat] of poly[0] || []) {
        if (lon < w) w = lon; if (lon > e) e = lon;
        if (lat < s) s = lat; if (lat > nn) nn = lat;
      }
    }
    return w <= e && s <= nn ? { w, s, e, n: nn } : null;
  }

  // Píxeles (centro) dentro de las áreas, agrupados por tesela del zoom z, tomando uno de cada
  // `step` en cada eje. Devuelve [{ x, y, puntos: [índice del píxel en la tesela] }].
  function areaMask(polys, z, step) {
    const bb = bboxOf(polys);
    if (!bb) return [];
    const st = Math.max(1, Math.floor(step || 1));
    const a = pixelOf(bb.n, bb.w, z);
    const b = pixelOf(bb.s, bb.e, z);
    const byTile = new Map();
    for (let py = Math.floor(a.y); py <= Math.floor(b.y); py += st) {
      for (let px = Math.floor(a.x); px <= Math.floor(b.x); px += st) {
        const ll = lonLatOf(px + 0.5, py + 0.5, z);
        if (!C.insidePolygons(ll.lat, ll.lon, polys)) continue;
        const tx = Math.floor(px / TILE);
        const ty = Math.floor(py / TILE);
        const key = `${tx}/${ty}`;
        if (!byTile.has(key)) byTile.set(key, { x: tx, y: ty, puntos: [] });
        byTile.get(key).puntos.push((py - ty * TILE) * TILE + (px - tx * TILE));
      }
    }
    return [...byTile.values()].sort((p, q) => p.y - q.y || p.x - q.x);
  }

  // Un píxel: 'sin' (sin datos: transparente o negro), 'nube' (blanco) o 'ok'.
  function classify(r, g, b, a) {
    if (a < 128 || r + g + b <= 6) return 'sin'; // PNG sin pérdida: el negro de «sin datos» es 0,0,0
    const hi = Math.max(r, g, b);
    const lo = Math.min(r, g, b);
    if (lo >= 165 && hi - lo <= 45) return 'nube';
    return 'ok';
  }

  // Cuenta los píxeles de `puntos` en los datos RGBA de una tesela (null si la tesela no existe:
  // todos sin datos). Devuelve { total, sin, nube, ok }.
  function countTile(rgba, puntos) {
    const out = { total: 0, sin: 0, nube: 0, ok: 0 };
    for (const i of puntos) {
      out.total += 1;
      if (!rgba) { out.sin += 1; continue; }
      const k = i * 4;
      out[classify(rgba[k], rgba[k + 1], rgba[k + 2], rgba[k + 3])] += 1;
    }
    return out;
  }
  function addCounts(list) {
    const out = { total: 0, sin: 0, nube: 0, ok: 0 };
    for (const c of list) for (const k of Object.keys(out)) out[k] += c[k] || 0;
    return out;
  }
  // Fracciones sobre el total de píxeles del área: cobertura (con imagen), nubes (de lo cubierto)
  // y despejado (con imagen y sin nube).
  function score(c) {
    if (!c || !c.total) return { cobertura: 0, nubes: 0, despejado: 0 };
    const cubierto = c.ok + c.nube;
    return {
      cobertura: cubierto / c.total,
      nubes: cubierto ? c.nube / cubierto : 0,
      despejado: c.ok / c.total,
    };
  }

  function shiftDay(isoDate, k) {
    const d = new Date(isoDate + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + k);
    return d.toISOString().slice(0, 10);
  }
  // Fechas a mirar, de la más reciente a la más antigua.
  function candidateDates(fromIso, dias) {
    const out = [];
    for (let k = 0; k < (dias || DIAS); k += 1) out.push(shiftDay(fromIso, -k));
    return out;
  }

  // Elección entre resultados ya medidos { date, source, despejado, ... } ordenados de más reciente a
  // más antiguo: la primera con despejado >= bueno; si no hay, la de más despejado (a igualdad, la
  // más reciente) si llega al mínimo; si no, null.
  function pick(results, opts) {
    const bueno = opts && opts.bueno !== undefined ? opts.bueno : BUENO;
    const minimo = opts && opts.minimo !== undefined ? opts.minimo : MINIMO;
    let best = null;
    for (const r of results) {
      if (!r || !(r.despejado >= minimo)) continue;
      if (r.despejado >= bueno) return r;
      if (!best || r.despejado > best.despejado) best = r;
    }
    return best;
  }

  // Busca la fecha: `measure(source, date)` devuelve una promesa con las cuentas (addCounts) o null
  // si no se pudo medir. Mira `lote` fechas a la vez y se detiene en la primera buena.
  async function choose(measure, fromIso, opts) {
    const o = opts || {};
    const dates = candidateDates(fromIso, o.dias || DIAS);
    const lote = Math.max(1, o.lote || 3);
    const done = [];
    for (let i = 0; i < dates.length; i += lote) {
      const chunk = dates.slice(i, i + lote);
      const rows = await Promise.all(chunk.map((date) => Promise.all(SOURCES.map(async (src) => {
        const counts = await measure(src, date);
        if (!counts) return null;
        return Object.assign({ date, source: src, counts }, score(counts));
      }))));
      for (const row of rows) {
        // Mismo día con las dos fuentes: primero la más despejada.
        done.push(...row.filter(Boolean).sort((p, q) => q.despejado - p.despejado));
      }
      const firstGood = pick(done, Object.assign({}, o, { minimo: o.bueno !== undefined ? o.bueno : BUENO }));
      if (firstGood) return firstGood;
    }
    return pick(done, o);
  }

  // En el borde de cada pasada GIBS entrega píxeles negros (sin datos). En el mapa se vuelven
  // transparentes para que se vea el satélite de debajo; devuelve cuántos se aclararon.
  function clearNoData(rgba) {
    let n = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] && rgba[i] + rgba[i + 1] + rgba[i + 2] <= 6) {
        rgba[i + 3] = 0;
        n += 1;
      }
    }
    return n;
  }

  const api = {
    SOURCES, PROBE_ZOOM, MAX_ZOOM, DIAS, BUENO, MINIMO,
    url, tileUrl, pixelOf, lonLatOf, bboxOf, areaMask, classify, countTile, addCounts, score, clearNoData,
    candidateDates, pick, choose,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertHls = api;
}(typeof window !== 'undefined' ? window : globalThis));
