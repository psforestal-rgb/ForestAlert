/* ForestAlert · navegación con brújula: funciones sin DOM (se prueban en Node).
 *
 * - Declinación magnética con el Modelo Magnético Mundial WMM2025 (NOAA NCEI y BGS), válido de
 *   2025.0 a 2030.0. Los coeficientes son los del archivo oficial WMM.COF; el cálculo sigue el
 *   informe técnico del modelo y reproduce sus valores de prueba (tests/navegacion.test.cjs).
 * - Rumbo del teléfono a partir de los eventos de orientación: en Android, deviceorientationabsolute
 *   (alpha respecto al norte magnético); en iPhone, webkitCompassHeading. Se corrige al norte
 *   geográfico sumando la declinación (positiva al este).
 * - Giro relativo, radio de llegada según el tamaño del píxel del satélite, y archivo GPX para
 *   cargar el destino en un GPS Garmin o en Avenza.
 * Se carga antes que app.js como window.ForestAlertNav. */
(function (root) {
  'use strict';

  // n, m, g, h (nT), ġ, ḣ (nT/año) para la época 2025.0.
  const WMM = {
    model: 'WMM-2025',
    epoch: 2025.0,
    validTo: 2030.0,
    coef: [
    [1,0,-29351.8,0.0,12.0,0.0],[1,1,-1410.8,4545.4,9.7,-21.5],[2,0,-2556.6,0.0,-11.6,0.0],
    [2,1,2951.1,-3133.6,-5.2,-27.7],[2,2,1649.3,-815.1,-8.0,-12.1],[3,0,1361.0,0.0,-1.3,0.0],
    [3,1,-2404.1,-56.6,-4.2,4.0],[3,2,1243.8,237.5,0.4,-0.3],[3,3,453.6,-549.5,-15.6,-4.1],
    [4,0,895.0,0.0,-1.6,0.0],[4,1,799.5,278.6,-2.4,-1.1],[4,2,55.7,-133.9,-6.0,4.1],
    [4,3,-281.1,212.0,5.6,1.6],[4,4,12.1,-375.6,-7.0,-4.4],[5,0,-233.2,0.0,0.6,0.0],
    [5,1,368.9,45.4,1.4,-0.5],[5,2,187.2,220.2,0.0,2.2],[5,3,-138.7,-122.9,0.6,0.4],
    [5,4,-142.0,43.0,2.2,1.7],[5,5,20.9,106.1,0.9,1.9],[6,0,64.4,0.0,-0.2,0.0],[6,1,63.8,-18.4,-0.4,0.3],
    [6,2,76.9,16.8,0.9,-1.6],[6,3,-115.7,48.8,1.2,-0.4],[6,4,-40.9,-59.8,-0.9,0.9],
    [6,5,14.9,10.9,0.3,0.7],[6,6,-60.7,72.7,0.9,0.9],[7,0,79.5,0.0,-0.0,0.0],[7,1,-77.0,-48.9,-0.1,0.6],
    [7,2,-8.8,-14.4,-0.1,0.5],[7,3,59.3,-1.0,0.5,-0.8],[7,4,15.8,23.4,-0.1,0.0],[7,5,2.5,-7.4,-0.8,-1.0],
    [7,6,-11.1,-25.1,-0.8,0.6],[7,7,14.2,-2.3,0.8,-0.2],[8,0,23.2,0.0,-0.1,0.0],[8,1,10.8,7.1,0.2,-0.2],
    [8,2,-17.5,-12.6,0.0,0.5],[8,3,2.0,11.4,0.5,-0.4],[8,4,-21.7,-9.7,-0.1,0.4],[8,5,16.9,12.7,0.3,-0.5],
    [8,6,15.0,0.7,0.2,-0.6],[8,7,-16.8,-5.2,-0.0,0.3],[8,8,0.9,3.9,0.2,0.2],[9,0,4.6,0.0,-0.0,0.0],
    [9,1,7.8,-24.8,-0.1,-0.3],[9,2,3.0,12.2,0.1,0.3],[9,3,-0.2,8.3,0.3,-0.3],[9,4,-2.5,-3.3,-0.3,0.3],
    [9,5,-13.1,-5.2,0.0,0.2],[9,6,2.4,7.2,0.3,-0.1],[9,7,8.6,-0.6,-0.1,-0.2],[9,8,-8.7,0.8,0.1,0.4],
    [9,9,-12.9,10.0,-0.1,0.1],[10,0,-1.3,0.0,0.1,0.0],[10,1,-6.4,3.3,0.0,0.0],[10,2,0.2,0.0,0.1,-0.0],
    [10,3,2.0,2.4,0.1,-0.2],[10,4,-1.0,5.3,-0.0,0.1],[10,5,-0.6,-9.1,-0.3,-0.1],[10,6,-0.9,0.4,0.0,0.1],
    [10,7,1.5,-4.2,-0.1,0.0],[10,8,0.9,-3.8,-0.1,-0.1],[10,9,-2.7,0.9,-0.0,0.2],
    [10,10,-3.9,-9.1,-0.0,-0.0],[11,0,2.9,0.0,0.0,0.0],[11,1,-1.5,0.0,-0.0,-0.0],[11,2,-2.5,2.9,0.0,0.1],
    [11,3,2.4,-0.6,0.0,-0.0],[11,4,-0.6,0.2,0.0,0.1],[11,5,-0.1,0.5,-0.1,-0.0],[11,6,-0.6,-0.3,0.0,-0.0],
    [11,7,-0.1,-1.2,-0.0,0.1],[11,8,1.1,-1.7,-0.1,-0.0],[11,9,-1.0,-2.9,-0.1,0.0],
    [11,10,-0.2,-1.8,-0.1,0.0],[11,11,2.6,-2.3,-0.1,0.0],[12,0,-2.0,0.0,0.0,0.0],
    [12,1,-0.2,-1.3,0.0,-0.0],[12,2,0.3,0.7,-0.0,0.0],[12,3,1.2,1.0,-0.0,-0.1],[12,4,-1.3,-1.4,-0.0,0.1],
    [12,5,0.6,-0.0,-0.0,-0.0],[12,6,0.6,0.6,0.1,-0.0],[12,7,0.5,-0.1,-0.0,-0.0],[12,8,-0.1,0.8,0.0,0.0],
    [12,9,-0.4,0.1,0.0,-0.0],[12,10,-0.2,-1.0,-0.1,-0.0],[12,11,-1.3,0.1,-0.0,0.0],
    [12,12,-0.7,0.2,-0.1,-0.1]
    ],
  };
  const DEG = Math.PI / 180;
  const NMAX = 12;

  // Factores de Schmidt (semi-normalización) S[n][m].
  const SCHMIDT = (() => {
    const fact = [1];
    for (let i = 1; i <= 2 * NMAX; i += 1) fact[i] = fact[i - 1] * i;
    const s = [];
    for (let n = 0; n <= NMAX; n += 1) {
      s[n] = [];
      for (let m = 0; m <= n; m += 1) s[n][m] = m === 0 ? 1 : Math.sqrt((2 * fact[n - m]) / fact[n + m]);
    }
    return s;
  })();

  // Año decimal de una fecha (2026-07-02 ≈ 2026.5).
  function decimalYear(date) {
    const d = date instanceof Date ? date : new Date(date);
    const y = d.getUTCFullYear();
    const start = Date.UTC(y, 0, 1);
    const end = Date.UTC(y + 1, 0, 1);
    return y + (d.getTime() - start) / (end - start);
  }

  // Campo magnético (nT) en el punto (latitud y longitud geodésicas, altura sobre el elipsoide en
  // km) y su declinación D e inclinación I (grados).
  function wmm(lat, lon, altKm, year) {
    const a = 6378.137;
    const f = 1 / 298.257223563;
    const e2 = f * (2 - f);
    const re = 6371.2;
    const phi = lat * DEG;
    const lam = lon * DEG;
    const sinPhi = Math.sin(phi);
    const N = a / Math.sqrt(1 - e2 * sinPhi * sinPhi);
    const p = (N + altKm) * Math.cos(phi);
    const zc = (N * (1 - e2) + altKm) * sinPhi;
    const r = Math.hypot(p, zc);
    const phiC = Math.asin(zc / r); // latitud geocéntrica
    const mu = Math.sin(phiC);
    const cosC = Math.cos(phiC);
    const dt = year - WMM.epoch;

    // Funciones asociadas de Legendre (sin fase de Condon-Shortley) y su derivada respecto a phiC.
    const P = [];
    const dP = [];
    for (let n = 0; n <= NMAX; n += 1) { P[n] = new Array(NMAX + 1).fill(0); dP[n] = new Array(NMAX + 1).fill(0); }
    P[0][0] = 1;
    for (let m = 0; m <= NMAX; m += 1) {
      if (m > 0) P[m][m] = P[m - 1][m - 1] * (2 * m - 1) * cosC;
      if (m + 1 <= NMAX) P[m + 1][m] = (2 * m + 1) * mu * P[m][m];
      for (let n = m + 2; n <= NMAX; n += 1) {
        P[n][m] = ((2 * n - 1) * mu * P[n - 1][m] - (n + m - 1) * P[n - 2][m]) / (n - m);
      }
    }
    for (let n = 1; n <= NMAX; n += 1) {
      for (let m = 0; m <= n; m += 1) {
        const prev = n - 1 >= m ? P[n - 1][m] : 0;
        dP[n][m] = ((n + m) * prev - n * mu * P[n][m]) / cosC;
      }
    }

    let xs = 0;
    let ys = 0;
    let zs = 0;
    for (const [n, m, g0, h0, gd, hd] of WMM.coef) {
      const g = g0 + dt * gd;
      const h = h0 + dt * hd;
      const ar = (re / r) ** (n + 2);
      const cm = Math.cos(m * lam);
      const sm = Math.sin(m * lam);
      const pn = SCHMIDT[n][m] * P[n][m];
      const dpn = SCHMIDT[n][m] * dP[n][m];
      xs -= ar * (g * cm + h * sm) * dpn;
      ys += (ar * m * (g * sm - h * cm) * pn) / cosC;
      zs -= (n + 1) * ar * (g * cm + h * sm) * pn;
    }
    const psi = phiC - phi;
    const x = xs * Math.cos(psi) - zs * Math.sin(psi);
    const z = xs * Math.sin(psi) + zs * Math.cos(psi);
    const y = ys;
    const h = Math.hypot(x, y);
    return { x, y, z, h, f: Math.hypot(h, z), d: Math.atan2(y, x) / DEG, i: Math.atan2(z, h) / DEG };
  }

  // Declinación (grados, positiva al este) en el punto y la fecha; fuera de 2025-2030 se avisa.
  function declination(lat, lon, date) {
    const year = decimalYear(date || new Date());
    return { d: wmm(lat, lon, 0, year).d, year, valid: year >= WMM.epoch && year < WMM.validTo, model: WMM.model };
  }

  const normDeg = (a) => ((a % 360) + 360) % 360;

  // Giro desde el rumbo del teléfono hasta el azimut del destino, de -180 a 180 (positivo: derecha).
  function relativeTurn(bearing, heading) {
    let d = normDeg(bearing - heading);
    if (d > 180) d -= 360;
    return d;
  }
  function turnText(rel, tolerance) {
    const tol = tolerance === undefined ? 10 : tolerance;
    const abs = Math.round(Math.abs(rel));
    if (abs <= tol) return 'De frente';
    if (abs >= 170) return 'Dé media vuelta';
    return `Gire ${abs}° a la ${rel > 0 ? 'derecha' : 'izquierda'}`;
  }

  // Rumbo magnético del borde superior de la pantalla, o null si el evento no trae norte.
  // screenAngle = screen.orientation.angle (0, 90, 180, 270).
  function headingFromEvent(e, screenAngle) {
    const angle = Number(screenAngle) || 0;
    if (e && typeof e.webkitCompassHeading === 'number' && !Number.isNaN(e.webkitCompassHeading)) {
      const acc = typeof e.webkitCompassAccuracy === 'number' && e.webkitCompassAccuracy >= 0 ? e.webkitCompassAccuracy : null;
      return { heading: normDeg(e.webkitCompassHeading + angle), accuracy: acc, source: 'webkit' };
    }
    if (e && (e.absolute === true || e.type === 'deviceorientationabsolute') && typeof e.alpha === 'number'
        && !Number.isNaN(e.alpha)) {
      return { heading: normDeg(360 - e.alpha + angle), accuracy: null, source: 'absolute' };
    }
    return null;
  }

  // Media y dispersión circular (grados) de una serie de rumbos.
  function circularStats(degs) {
    if (!degs.length) return { mean: null, spread: null };
    let s = 0;
    let c = 0;
    for (const d of degs) { s += Math.sin(d * DEG); c += Math.cos(d * DEG); }
    s /= degs.length;
    c /= degs.length;
    const R = Math.min(1, Math.hypot(s, c));
    return { mean: normDeg(Math.atan2(s, c) / DEG), spread: R > 0 ? Math.sqrt(-2 * Math.log(R)) / DEG : 180 };
  }

  // Radio (m) en el que se da por alcanzada la zona del destino: la mitad del píxel del satélite
  // (VIIRS 375 m, MODIS 1 km; deforestación 10-30 m, pero el destino es el centro de una zona)
  // más la precisión del GPS, con un mínimo y un tope para lecturas absurdas.
  function arrivalRadiusM(dest, accuracyM) {
    let base = 30;
    if (dest && dest.kind === 'fire') {
      const prods = (dest.productos || []).join(' ');
      base = /VIIRS/.test(prods) || !prods ? 190 : 500;
    } else if (dest && dest.kind === 'defo') {
      base = 150;
    }
    const acc = Math.min(Math.max(Number(accuracyM) || 0, 5), 200);
    return base + acc;
  }

  const xmlEsc = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // Archivo GPX 1.1 con uno o más puntos: {lat, lon, name, desc, cmt, time, sym}.
  function gpx(points, title) {
    const wpts = points.map((p) => {
      const lat = Number(p.lat).toFixed(6);
      const lon = Number(p.lon).toFixed(6);
      const time = p.time && !Number.isNaN(Date.parse(p.time)) ? `\n    <time>${new Date(p.time).toISOString()}</time>` : '';
      return `  <wpt lat="${lat}" lon="${lon}">${time}
    <name>${xmlEsc(p.name)}</name>${p.cmt ? `\n    <cmt>${xmlEsc(p.cmt)}</cmt>` : ''}${p.desc ? `\n    <desc>${xmlEsc(p.desc)}</desc>` : ''}
    <sym>${xmlEsc(p.sym || 'Flag, Red')}</sym>
  </wpt>`;
    }).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ForestAlert" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${xmlEsc(title || 'ForestAlert')}</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
${wpts}
</gpx>
`;
  }

  // Nombre corto para la pantalla de un GPS: solo letras, números y espacios (los Garmin cortan
  // los nombres largos y algunos no admiten «/» ni «:»). Hora local del teléfono.
  const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  function waypointName(kind, when) {
    const t = when && !Number.isNaN(Date.parse(when)) ? new Date(when) : null;
    const pad = (n) => String(n).padStart(2, '0');
    let stamp = '';
    if (t) {
      stamp = ` ${pad(t.getDate())}${MESES[t.getMonth()]}`;
      if (kind !== 'defo') stamp += ` ${pad(t.getHours())}h${pad(t.getMinutes())}`;
    }
    return (kind === 'defo' ? 'FA deforest' : 'FA foco') + stamp;
  }

  const api = {
    WMM, wmm, decimalYear, declination, normDeg, relativeTurn, turnText, headingFromEvent,
    circularStats, arrivalRadiusM, gpx, waypointName,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertNav = api;
}(typeof self !== 'undefined' ? self : this));
