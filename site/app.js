/* ForestAlert · página del mapa de alertas.
 * Lee data/alertas.json (generado por `python -m forestalert run --site`), las capas de
 * capas/ y permite editar ajustes.yaml en GitHub con un token del usuario.
 * Sin dependencias externas aparte de Leaflet y js-yaml (incluidos en vendor/; js-yaml se
 * carga solo al abrir los ajustes). La verificación en campo (verificacion.js) solo aparece
 * si hay Supabase configurado.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ utilidades
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const cnt = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);

  const storage = {
    get(key) {
      try { const v = localStorage.getItem(key); return v === null ? null : JSON.parse(v); } catch (e) { return null; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* almacenamiento no disponible */ }
    },
    del(key) {
      try { localStorage.removeItem(key); } catch (e) { /* idem */ }
    },
  };

  const PREFS_KEY = 'forestalert.prefs.v1';
  const TOKEN_KEY = 'forestalert.token.v1';
  const ACC_KEY = 'forestalert.acceso.v1'; // código de acceso al intermediario (si se pide recordarlo)
  const REFRESH_MS = 10 * 60 * 1000;
  // Versión más nueva de data/alertas.json que esta página sabe leer (dashboard.DATA_VERSION).
  const DATA_VERSION_MAX = 2;
  // Mismo nombre que CACHE en sw.js: la página guarda ahí los datos de la primera visita.
  const SHELL_CACHE = 'forestalert-shell-v24'; // igual que CACHE en sw.js
  const PAGE_START = Date.now();
  // Que el mapa abierto se ponga al día solo, en versión y en datos (site/actualizacion.js).
  const UPD = window.ForestAlertActualizacion;
  let shownAt = PAGE_START; // cuándo se abrió la página o volvió a la vista por última vez
  let lastDataLoad = NaN; // última lectura correcta de data/alertas.json (Date.now())
  let lastSwCheck = NaN; // última vez que se preguntó por una versión nueva de la app
  let swReg = null; // registro del service worker (para registration.update())
  let headerStale = null; // si la cabecera ya dice que los datos están atrasados
  // Vista guardada antes de una recarga automática (se repone al abrir; ver appReload).
  const RELOAD_SNAP = (() => {
    try {
      const t = sessionStorage.getItem(UPD.SNAPSHOT_KEY);
      sessionStorage.removeItem(UPD.SNAPSHOT_KEY);
      return UPD.readSnapshot(t, Date.now());
    } catch (e) { return null; }
  })();
  const STALE_HOURS = 3;
  const MAX_CARDS = 150;

  const LEVELS = ['PRIORITARIA', 'INTERMEDIA', 'BAJA'];
  const NO_LEVEL = '(sin nivel)';
  const CONF_RANK = { low: 0, nominal: 1, high: 2 };
  const CONF_ES = { low: 'baja', nominal: 'nominal', high: 'alta', highest: 'máxima' };
  const PRODUCTS = {
    VIIRS_NOAA20_NRT: 'VIIRS NOAA-20',
    VIIRS_NOAA21_NRT: 'VIIRS NOAA-21',
    VIIRS_SNPP_NRT: 'VIIRS Suomi NPP',
    MODIS_NRT: 'MODIS (Aqua)',
    GOES19_FDC: 'GOES-19 ABI (cada 10 min, píxel de 2 km)',
    S3_SLSTR_FRP: 'Sentinel-3 SLSTR (píxel de 1 km)',
  };
  const isGoes = (prod) => prod === 'GOES19_FDC';
  const isS3 = (prod) => prod === 'S3_SLSTR_FRP';
  // Quién publica la detección: NOAA (GOES-19), EUMETSAT (Sentinel-3) o NASA FIRMS (VIIRS, MODIS).
  const fireOrigin = (prod) => (isGoes(prod) ? 'NOAA GOES-19' : isS3(prod) ? 'Copernicus Sentinel-3' : 'NASA FIRMS');
  const STATUS_ES = {
    ok: 'correcto', antiguo: 'pronóstico anterior', error: 'error', desactivada: 'desactivada',
    atrasado: 'sin datos recientes', desconocido: 'sin comprobar',
  };
  const SOURCE_NAMES = {
    firms: 'Incendios (FIRMS)', goes: 'Incendios (GOES-19)', sentinel3: 'Incendios (Sentinel-3)', glm: 'Rayos (GOES-19 GLM)', imerg: 'Lluvia (NASA IMERG)', gfw: 'Deforestación (GFW)',
    riesgo: 'Riesgo (Open-Meteo)',
  };
  const RAYO_COLOR = '#ffd600';
  // Lluvia acumulada (NASA IMERG): clases en mm y sus colores, de menos a más.
  const LLUVIA_CLASES = [[1, '#bbdefb'], [5, '#64b5f6'], [20, '#1e88e5'], [50, '#0d47a1']];

  const BASEMAPS = {
    osm: {
      name: 'Mapa (OpenStreetMap)',
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      opt: { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' },
    },
    sat: {
      name: 'Satélite (Esri)',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      opt: { maxZoom: 19, attribution: 'Imágenes &copy; Esri, Maxar, Earthstar Geographics' },
    },
    satlabels: {
      name: 'Satélite con nombres (Esri)',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      labels: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      opt: { maxZoom: 19, attribution: 'Imágenes y nombres &copy; Esri, Maxar, Earthstar Geographics' },
    },
    topo: {
      name: 'Topográfico (OpenTopoMap)',
      url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
      opt: {
        maxZoom: 17, subdomains: 'abc',
        attribution: '&copy; OpenStreetMap, SRTM · estilo &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
      },
    },
    // Gris claro de Esri (sin clave). Antes era el «Claro» de CARTO, que desde septiembre de 2026
    // pide una clave de API y sin ella devuelve teselas con el aviso «API KEY REQUIRED». Se
    // conserva la clave 'claro' para que las preferencias guardadas sigan valiendo. Esri tiene
    // detalle hasta el zoom 16 en Costa Rica; más cerca se amplía la tesela del 16.
    claro: {
      name: 'Claro (Esri, gris)',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      labels: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
      opt: {
        maxZoom: 19, maxNativeZoom: 16,
        attribution: 'Mapa &copy; Esri, HERE, Garmin, &copy; OpenStreetMap y la comunidad de usuarios de SIG',
      },
    },
    // Imagen del día (NASA GIBS, color verdadero): sirve para ver humo y nubes. El satélite y la
    // fecha se eligen al activarla (chooseGibs): la URL se arma con gibsUrl().
    nasa: {
      name: 'Satélite del día (NASA)',
      daily: true,
      labels: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      opt: { maxZoom: 19, maxNativeZoom: 9 },
    },
    // Imagen de 30 m (NASA HLS: Landsat 8/9 y Sentinel-2) de la pasada más reciente con el área
    // prioritaria despejada (hls.js elige la fecha). Cada pasada cubre una franja: debajo va el
    // satélite de Esri (otra fecha) para que lo que la pasada no cubre no quede vacío.
    hls: {
      name: 'Satélite 30 m (NASA HLS)',
      daily: true,
      hls: true,
      under: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      labels: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      opt: { maxZoom: 19, maxNativeZoom: 12 },
    },
  };

  const FIRE_AGE = [
    { h: 6, color: '#b71c1c', label: 'menos de 6 h' },
    { h: 24, color: '#f4511e', label: '6 a 24 h' },
    { h: 48, color: '#ffa000', label: '24 a 48 h' },
    { h: Infinity, color: '#ffd54f', label: 'más de 48 h' },
  ];
  // Deforestación por antigüedad de la alerta, contada desde hoy (M.ageClass): del más reciente
  // (extremo 1) al más viejo (extremo 2). Un solo tono (magenta) que se aclara con la edad: el orden
  // se lee por la claridad, que también distinguen las personas con daltonismo (simulación de
  // protanopía, deuteranopía y tritanopía: diferencia ΔE2000 de 12 o más entre tramos vecinos), y no
  // se confunde con el rojo y naranja de los focos de calor ni con el azul de «Mi ubicación».
  const DEFO_AGE = [
    { color: '#9a0068', label: 'un mes o menos' },
    { color: '#d93d97', label: 'de uno a seis meses' },
    { color: '#ec9acc', label: 'de seis meses a un año' },
    { color: '#f9e1f0', label: 'más de un año' },
  ];
  const DEFO_COLOR = DEFO_AGE[1].color; // muestra de la capa en la leyenda
  const RISK_LOW = '#66bb6a';
  const RISK_COLORS = ['#fbc02d', '#f57c00', '#c62828']; // del umbral más bajo al más alto (se usan los últimos)
  // Índices de la pestaña Riesgo. Los avisos usan siempre el FFWI; los otros dos son de
  // referencia, con las clases publicadas para ellos (no calibradas para Costa Rica).
  const RISK_INDEX = {
    ffwi: { name: 'FFWI (Fosberg)', short: 'FFWI', note: 'Índice de los avisos: viento, temperatura y humedad.' },
    cbi: { name: 'Chandler (CBI)', short: 'CBI', note: 'Temperatura y humedad. Clases del Servicio Meteorológico de EE. UU.' },
    fwi: { name: 'FWI canadiense', short: 'FWI', note: 'Diario, con la sequedad acumulada del combustible. Clases de EFFIS (Europa).' },
  };
  const CLASS_COLORS = ['#2e7d32', '#9ccc65', '#fdd835', '#fb8c00', '#e53935', '#6a1b9a'];
  const HOUR_LABEL = { max: 'máximo del día', 6: '6:00', 12: '12:00', 18: '18:00' };
  const COMPASS = ['norte', 'noreste', 'este', 'sureste', 'sur', 'suroeste', 'oeste', 'noroeste'];
  const NEAR_OPTIONS = [5, 10, 25, 50, 0]; // km; 0 = sin límite
  const AREA_STYLE = {
    PRIORITARIA: { color: '#c62828', weight: 2.5, fillColor: '#c62828', fillOpacity: 0.05 },
    INTERMEDIA: { color: '#ef6c00', weight: 1.5, fillColor: '#ef6c00', fillOpacity: 0.04 },
    BAJA: { color: '#455a64', weight: 1.5, fill: false },
  };
  const DEFAULT_AREA_STYLE = { color: '#1565c0', weight: 1.5, fill: false };

  // ------------------------------------------------------------------- estado
  let DATA = null;
  let AREAS_GEO = null;
  let ASP_GEO = null;
  let areaById = {};
  let focoById = {};
  let zonaById = {};
  let riskLevels = []; // [[nombre, umbral], ...] de menor a mayor
  let ajLoadedFrom = null;
  let memoryToken = '';
  let memoryCode = '';
  let LIVE = null; // datos en vivo (alertas.json); DATA puede ser un día del historial
  // El último alertas.json llegó de la copia guardada: '1' sin red, 'lento' con señal débil.
  let offlineData = '';
  let newerData = false; // hay datos de una versión que esta página no sabe leer
  let appUpdateReady = false; // el navegador ya instaló una versión nueva de la app (se aplica al recargar)
  let appReloading = false;
  let filterNoteKey = ''; // aviso de filtros guardados que ocultan focos (ver filtros.js)
  let loadSeq = 0; // cada carga de datos lleva un número: se descarta la que llega tarde
  let HIST_INDEX = null; // data/historial/indice.json
  let histDay = null; // 'AAAA-MM-DD' mientras se consulta un día pasado
  let userPos = null; // { lat, lon, acc, t } de «Mi ubicación»
  let nearRing = null;
  let pendingShare = null; // foco compartido por enlace (#foco=lat,lon,fecha)

  const defaultPrefs = {
    tab: 'activas',
    actTypes: { fire: true, defo: true, risk: true },
    actSort: 'tipo', // 'tipo' (incendios primero), 'nivel' o 'reciente'
    actSortElegido: false, // true en cuanto la persona elige el orden
    base: 'osm',
    capas: { incendios: true, deforestacion: true, riesgo: false, alertas_riesgo: true, asp: true, rayos: false, lluvia: false },
    firePeriod: null, // horas; null = todo el periodo del mapa
    fireConf: null, // null = el de los ajustes
    fireFrp: 0,
    defoPeriod: null, // días; null = todo
    // true en cuanto la persona elige un periodo de deforestación. Mientras no lo haga, el teléfono
    // arranca con los últimos PHONE_DEFO_DAYS días (ver abajo).
    defoPeriodElegido: false,
    defoFire: '', // '' todas; 'si' solo con foco de calor previo cerca; 'no' solo sin él
    levels: { PRIORITARIA: true, INTERMEDIA: true, BAJA: true },
    riskDay: 0,
    riskIndex: 'ffwi',
    riskHour: 'max',
    nearKm: 10,
    firesSort: 'reciente',
    defoSort: 'reciente',
    panelHidden: false,
    reincM: 200, // radio de la reincidencia de focos de calor, en metros (Ajustes)
    prioBoxOpen: false, // teléfono: recuadro del área prioritaria desplegado
    vrEstado: 'abiertas', // pestaña Verificar: filtro de estado (ver VR_ESTADO_FILTROS)
    vrTipo: 'todos', // pestaña Verificar: 'todos', 'incendio' o 'deforestacion'
  };
  const M = window.ForestAlertMapa; // site/mapa.js
  const SUP = window.ForestAlertSuperficie; // site/superficie.js
  const storedPrefs = storage.get(PREFS_KEY);
  const prefs = Object.assign({}, defaultPrefs, storedPrefs || {});
  prefs.capas = Object.assign({}, defaultPrefs.capas, prefs.capas || {});
  prefs.levels = Object.assign({}, defaultPrefs.levels, prefs.levels || {});
  prefs.actTypes = Object.assign({}, defaultPrefs.actTypes, prefs.actTypes || {});
  const savePrefs = () => storage.set(PREFS_KEY, prefs);
  const PHONE_QUERY = '(max-width: 860px)';
  const phoneMql = window.matchMedia(PHONE_QUERY);
  const isPhone = () => phoneMql.matches;
  // En el teléfono, con todo el periodo de deforestación (cientos de zonas) el mapa del país queda
  // cubierto de morado y tapa los focos de calor. Si la persona nunca eligió un periodo, se arranca
  // con la última semana; lo puede cambiar en Mapa > Deforestación: periodo, y desde ese momento
  // se respeta su elección (también «todo»). Quien ya usaba la app en el teléfono antes de este
  // cambio ve también la última semana la primera vez, porque no se guardaba si había elegido.
  // El orden de la lista Activas pasa a «incendios primero» de la misma forma (mapa.js).
  const PHONE_DEFO_DAYS = 7;
  M.applyStartPrefs(prefs, storedPrefs, isPhone(), PHONE_DEFO_DAYS);
  let sheetSnap = 'collapsed';
  const HIT_RADIUS = 22;

  // ------------------------------------------------------------------ formato
  const tz = () => (DATA && DATA.zona_horaria) || 'UTC';
  function dtf(opts) {
    try { return new Intl.DateTimeFormat('es-CR', Object.assign({ timeZone: tz() }, opts)); } catch (e) {
      return new Intl.DateTimeFormat('es', Object.assign({ timeZone: 'UTC' }, opts));
    }
  }
  function fmtDateTime(iso) {
    if (!iso) return 's/d';
    return dtf({ day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
      .format(new Date(iso));
  }
  function fmtTime(iso) {
    return iso ? dtf({ hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : 's/d';
  }
  function fmtDay(isoDate, withWeekday) {
    if (!isoDate) return 's/d';
    const d = new Date(isoDate + 'T12:00:00Z');
    const f = new Intl.DateTimeFormat('es', Object.assign({ timeZone: 'UTC', day: '2-digit', month: '2-digit' },
      withWeekday ? { weekday: 'short' } : {}));
    return f.format(d);
  }
  // Día con año (dd/mm/aaaa): la reincidencia mira hasta un año atrás.
  function fmtDayY(isoDate) {
    if (!isoDate) return 's/d';
    return new Intl.DateTimeFormat('es', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' })
      .format(new Date(isoDate + 'T12:00:00Z'));
  }
  function weekdayDay(isoDate) {
    const dt = new Date(isoDate + 'T12:00:00Z');
    const wd = new Intl.DateTimeFormat('es', { timeZone: 'UTC', weekday: 'short' }).format(dt).replace('.', '');
    return `${wd} ${dt.getUTCDate()}`;
  }
  function ago(iso) {
    if (!iso) return '';
    const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (min < 1) return 'hace menos de 1 min';
    if (min < 60) return `hace ${min} min`;
    const h = min / 60;
    if (h < 48) return `hace ${h.toFixed(h < 10 ? 1 : 0).replace('.', ',')} h`;
    return `hace ${Math.round(h / 24)} días`;
  }
  const hoursAgo = (iso) => (iso ? (Date.now() - Date.parse(iso)) / 3600000 : Infinity);
  const num = (v, d) => (v === null || v === undefined ? 's/d' : Number(v).toFixed(d === undefined ? 1 : d).replace('.', ','));
  const crtm = (c) => (c ? `E ${c[0]} · N ${c[1]}` : 's/d');
  const gmaps = (lat, lon) => `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(5)},${lon.toFixed(5)}`;
  const firmsLink = (lat, lon) => `https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@${lon.toFixed(4)},${lat.toFixed(4)},11.0z`;
  const levelOf = (areaId) => (areaById[areaId] && areaById[areaId].nivel) || NO_LEVEL;
  // Distintivo de la prioridad de la zona: «Prioridad baja», no «BAJA», para que no se lea como la
  // confianza del satélite (la clase CSS sigue siendo el nivel interno). Ver mapa.js.
  const badgeFor = (lvl) => `<span class="badge ${esc(lvl)}">${esc(M.levelLabel(lvl))}</span>`;
  const levelBadge = (areaId) => {
    const lvl = levelOf(areaId);
    return lvl === NO_LEVEL ? '' : badgeFor(lvl);
  };
  // Franja «Dentro del área prioritaria» y clase de tarjeta según el nivel del área (ver mapa.js).
  const prioFlag = (areaId) => M.priorityFlag(levelOf(areaId));
  const cardClass = (areaId, noNotify) => M.cardClass(levelOf(areaId), noNotify);
  const areaName = (areaId) => (areaById[areaId] ? areaById[areaId].nombre : areaId || '');
  // Renglón de la ficha: «[Prioridad baja] · fuera de ASP». Para un nivel que no es de los tres
  // conocidos (o sin nivel) queda como antes: distintivo y nombre del área.
  const zoneLine = (areaId) => {
    const zone = M.levelZone(levelOf(areaId));
    return zone ? `${levelBadge(areaId)} · ${esc(zone)}` : `${levelBadge(areaId)} ${esc(areaName(areaId))}`;
  };
  const confList = (cs) => (cs && cs.length ? cs.map((c) => CONF_ES[c] || c).join('/') : 's/d');
  // Terra dejó de dar datos MODIS el 1 de diciembre de 2026 y desde entonces el producto MODIS de
  // FIRMS es solo de Aqua. FIRMS no dice cuál de los dos vio una detección anterior a esa fecha:
  // con la fecha de la detección (texto ISO), antes de ese día se escribe «Terra o Aqua».
  const product = (p, fecha) => {
    if (p === 'MODIS_NRT') return M.modisLabel(typeof fecha === 'string' && fecha ? localDate(fecha) : '');
    return PRODUCTS[p] || p || 's/d';
  };

  // Distancia en línea recta (km) y rumbo (grados) entre dos puntos.
  function distanceKm(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function bearingDeg(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
    const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  const compass = (deg) => COMPASS[Math.round(deg / 45) % 8];
  function fmtKm(km) {
    if (km < 1) return `${Math.round(km * 1000)} m`;
    return `${num(km, km < 10 ? 1 : 0)} km`;
  }
  // «4,2 km al noreste» desde la ubicación del usuario (o '' si no hay ubicación).
  function fromUser(lat, lon) {
    if (!userPos) return '';
    const km = distanceKm(userPos.lat, userPos.lon, lat, lon);
    if (km < 0.05) return 'en su ubicación';
    return `a ${fmtKm(km)} al ${compass(bearingDeg(userPos.lat, userPos.lon, lat, lon))}`;
  }
  const userKm = (lat, lon) => (userPos ? distanceKm(userPos.lat, userPos.lon, lat, lon) : null);

  // -------------------------------------------------------------------- mapa
  // Un solo lienzo para todas las capas vectoriales de datos, también el de las que no lo
  // indican (ubicación, «Cerca de mí», navegación): Leaflet crearía otro lienzo encima que,
  // aunque quede vacío, se queda con los toques y los puntos del mapa dejan de abrirse.
  const renderer = L.canvas({ padding: 0.3, tolerance: 5 });
  // Marcador cuadrado: igual que L.circleMarker (radio en px = media arista), pero dibujado como
  // cuadro. Se usa para la deforestación, para que no se confunda por la forma con los focos de
  // calor (círculos) ni con los avisos de riesgo (rombos con ⚠).
  L.Canvas.include({
    _updateSquare(layer) {
      if (!this._drawing || layer._empty()) return;
      const p = layer._point;
      const r = Math.max(Math.round(layer._radius), 1);
      const ctx = this._ctx;
      ctx.beginPath();
      ctx.rect(p.x - r, p.y - r, r * 2, r * 2);
      this._fillStroke(ctx, layer);
    },
  });
  L.SVG.include({
    _updateSquare(layer) {
      const p = layer._point;
      const r = Math.max(Math.round(layer._radius), 1);
      this._setPath(layer, layer._empty() ? 'M0 0' : `M${p.x - r},${p.y - r}h${2 * r}v${2 * r}h${-2 * r}z`);
    },
  });
  const SquareMarker = L.CircleMarker.extend({
    _updatePath() { this._renderer._updateSquare(this); },
  });
  const map = L.map('map', { preferCanvas: true, renderer, zoomSnap: 0.5, worldCopyJump: true });
  // Nombres del mapa satelital: encima del fondo y debajo de los datos, sin capturar clics.
  // Teléfono: la atribución va sin el prefijo «Leaflet» (cortesía, no lo exige su licencia) para
  // que quepan los créditos que sí exigen los proveedores de mapas (Esri, OpenStreetMap…).
  const LEAFLET_PREFIX = map.attributionControl ? map.attributionControl.options.prefix : false;
  function syncAttribution() {
    if (map.attributionControl) map.attributionControl.setPrefix(isPhone() ? false : LEAFLET_PREFIX);
  }
  syncAttribution();
  map.createPane('labels');
  map.getPane('labels').style.zIndex = 390;
  map.getPane('labels').style.pointerEvents = 'none';
  // Fondo propio (tierra firme de Costa Rica) debajo de las teselas (200): solo se ve donde no
  // hay tesela, p. ej. sin señal en una zona que no se había mirado. Viene de capas/areas.geojson,
  // que se guarda para usar sin red.
  map.createPane('fondo');
  map.getPane('fondo').style.zIndex = 150;
  map.getPane('fondo').style.pointerEvents = 'none';
  const fondoRenderer = L.canvas({ pane: 'fondo', padding: 0.3 });
  const fondoLayer = L.layerGroup().addTo(map);
  let baseLayer = null;
  let labelsLayer = null;
  const groups = {
    asp: L.layerGroup(),
    riesgo: L.layerGroup(),
    deforestacion: L.layerGroup(),
    incendios: L.layerGroup(),
    alertas_riesgo: L.layerGroup(),
    falsas_alarmas: L.layerGroup(),
    otros_fuegos: L.layerGroup(),
    rayos: L.layerGroup(),
    lluvia: L.layerGroup(),
  };
  let areaKeys = []; // capas de áreas propias ('area:<id>')
  // Orden de dibujo (abajo -> arriba). Con un solo lienzo, el orden también decide qué se pulsa.
  const stackOrder = () => ['asp'].concat(areaKeys, ['riesgo', 'lluvia', 'rayos', 'deforestacion', 'incendios', 'falsas_alarmas', 'otros_fuegos', 'alertas_riesgo']);

  function restack() {
    for (const key of stackOrder()) if (groups[key] && map.hasLayer(groups[key])) map.removeLayer(groups[key]);
    for (const key of stackOrder()) if (groups[key] && prefs.capas[key]) groups[key].addTo(map);
    raiseAreaOutlines();
    renderLegend();
  }

  // Contorno de la zona prioritaria: en el lienzo único se pinta en el orden en que se añadió cada
  // trazo, así que todo lo que se redibuja después (incendios, deforestación, riesgo) lo taparía.
  // Cada vez que se añaden capas se vuelve a subir el contorno al final de la cola de dibujo.
  // No es interactivo: los toques siguen llegando a los puntos que quedan debajo.
  let areaOutlines = []; // [{ key, layer }]
  let outlinePending = false;
  function raiseAreaOutlines() {
    for (const o of areaOutlines) {
      if (!groups[o.key] || !map.hasLayer(groups[o.key])) continue;
      try { o.layer.bringToFront(); } catch (err) { /* sin lienzo todavía: se sube en el siguiente dibujo */ }
    }
  }
  function scheduleRaiseOutlines() {
    if (outlinePending || !areaOutlines.length) return;
    outlinePending = true;
    // Un solo aviso por tanda (decenas de miles de puntos añadidos seguidos).
    const run = () => { outlinePending = false; raiseAreaOutlines(); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else setTimeout(run, 0);
  }
  map.on('layeradd', scheduleRaiseOutlines);

  // ----------------------------------------------------- imagen NASA del día
  // GIBS publica cada día por fecha UTC. Su fecha 'default' es el día en curso, que sobre Costa Rica
  // queda en negro hasta que llega el paso de la tarde (comprobado: a las 12:20 de Costa Rica el
  // mosaico de hoy era 100 % negro), y a veces un satélite no tiene datos un día entero. Por eso se
  // mide un mosaico que cubre el país y se usa la primera combinación de fecha y satélite con imagen.
  const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/';
  const GIBS_SOURCES = [
    { layer: 'VIIRS_NOAA20_CorrectedReflectance_TrueColor', name: 'VIIRS NOAA-20' },
    { layer: 'VIIRS_NOAA21_CorrectedReflectance_TrueColor', name: 'VIIRS NOAA-21' },
    { layer: 'MODIS_Aqua_CorrectedReflectance_TrueColor', name: 'MODIS Aqua' },
  ];
  // Mosaico z5 x8 y15 (90° a 78,75° O; 0° a 11,18° N) y ventana de píxeles de Costa Rica dentro de él
  // (86° a 82,5° O; 8° a 11,18° N).
  const GIBS_PROBE = { z: 5, x: 8, y: 15, x0: 91, y0: 0, w: 80, h: 74 };
  const GIBS_LIVE_TTL = 60 * 60 * 1000;
  const GIBS_OK = 0.2;      // hasta 20 % sin datos se da por buena
  const GIBS_USABLE = 0.95; // por encima, no hay imagen útil
  const gibsChoices = {};
  let baseToken = 0;
  const gibsUrl = (layer, date) => `${GIBS}${layer}/default/${date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`;
  function shiftDay(isoDate, k) {
    const d = new Date(isoDate + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + k);
    return d.toISOString().slice(0, 10);
  }
  // Fracción de la ventana de Costa Rica sin datos (negro puro); 1 si el mosaico no carga y
  // null si no se puede medir (el servidor dejó de enviar CORS): entonces se acepta sin medir.
  function probeGibs(layer, date) {
    return new Promise((resolve) => {
      const img = new Image();
      let settled = false;
      const finish = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => finish(1), 10000);
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const g = c.getContext('2d');
          g.drawImage(img, 0, 0);
          const d = g.getImageData(GIBS_PROBE.x0, GIBS_PROBE.y0, GIBS_PROBE.w, GIBS_PROBE.h).data;
          let empty = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] <= 9) empty += 1;
          finish(empty / (GIBS_PROBE.w * GIBS_PROBE.h));
        } catch (e) {
          finish(null);
        }
      };
      img.onerror = () => finish(1);
      img.src = gibsUrl(layer, date).replace('{z}', GIBS_PROBE.z).replace('{y}', GIBS_PROBE.y).replace('{x}', GIBS_PROBE.x);
    });
  }
  // En vivo: del día UTC en curso hacia atrás, cuatro días (el paso de la tarde sobre Costa Rica cae
  // en la misma fecha UTC que la local; entre las 18 y las 24 h locales el día UTC ya es el siguiente
  // y no tiene datos aún, por eso uno más). En el archivo, solo ese día.
  function chooseGibs(day) {
    const key = day || '';
    const cached = gibsChoices[key];
    if (cached && (day || Date.now() - cached.t < GIBS_LIVE_TTL)) return cached.p;
    const p = (async () => {
      const utcToday = new Date().toISOString().slice(0, 10);
      const dates = day ? [day] : [0, -1, -2, -3].map((k) => shiftDay(utcToday, k));
      let best = null;
      for (const date of dates) {
        for (const src of GIBS_SOURCES) {
          const empty = await probeGibs(src.layer, date);
          const cand = Object.assign({ date, empty }, src);
          if (empty === null || empty <= GIBS_OK) return cand;
          if (empty < GIBS_USABLE && (!best || empty < best.empty)) best = cand;
        }
      }
      return best;
    })();
    gibsChoices[key] = { t: Date.now(), p };
    p.then((v) => { if (!v) delete gibsChoices[key]; }); // si no hubo nada, se reintenta la próxima vez
    return p;
  }
  // ------------------------------------------- imagen de 30 m (NASA HLS)
  // La fecha se elige midiendo el área prioritaria en las teselas de HLS (hls.js): la más reciente
  // con al menos el 70 % del área despejada, o la más despejada de los últimos 45 días. Por fecha y
  // satélite se piden 2 teselas del zoom 8 y, si no se descarta ahí, 4 del zoom 10; tres fechas a
  // la vez. El resultado se guarda 6 horas.
  const HLS_LIVE_TTL = 6 * 60 * 60 * 1000;
  const hlsChoices = {};
  let hlsLayer = null;
  let hlsMaskMemo = { geo: null, byZoom: {} };
  // Píxeles del área prioritaria por tesela en el zoom z (8: todos; 10: uno de cada 2 por eje).
  function hlsMask(z) {
    const H = window.ForestAlertHls;
    const C = window.ForestAlertCercano;
    if (!H || !C || !AREAS_GEO) return null;
    const zoom = z || H.PROBE_ZOOM;
    if (hlsMaskMemo.geo !== AREAS_GEO) hlsMaskMemo = { geo: AREAS_GEO, byZoom: {} };
    if (hlsMaskMemo.byZoom[zoom]) return hlsMaskMemo.byZoom[zoom];
    const ids = prioAreaIds();
    const polys = [];
    for (const f of AREAS_GEO.features) if (f.geometry && ids.has(f.properties.id)) polys.push(...C.polygonsOf(f.geometry));
    const step = zoom === H.DETAIL_ZOOM ? H.DETAIL_STEP : 1;
    const mask = H.areaMask(polys, zoom, step).filter((t) => t.puntos.length);
    hlsMaskMemo.byZoom[zoom] = mask;
    return mask;
  }
  // RGBA de una tesela de HLS; null si GIBS no tiene esa fecha (404: se cuenta como sin datos).
  // Lanza error si no se pudo descargar o leer (sin red, o sin permiso para leer los píxeles).
  async function hlsTilePixels(layer, date, z, x, y) {
    const H = window.ForestAlertHls;
    const res = await fetch(H.tileUrl(layer, date, z, x, y), { mode: 'cors', credentials: 'omit' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bmp = await createImageBitmap(await res.blob());
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0, 256, 256);
    if (typeof bmp.close === 'function') bmp.close();
    return g.getImageData(0, 0, 256, 256).data;
  }
  function chooseHls(day) {
    const key = day || '';
    const cached = hlsChoices[key];
    if (cached && (day || Date.now() - cached.t < HLS_LIVE_TTL)) return cached.p;
    const H = window.ForestAlertHls;
    const mask = hlsMask();
    if (!H || !mask || !mask.length) return Promise.resolve({ pick: null, errores: 0, sinArea: true });
    let errores = 0;
    let medidas = 0;
    const measureAt = async (src, date, z) => {
      const m = hlsMask(z);
      if (!m || !m.length) return null;
      try {
        const parts = await Promise.all(m.map(async (t) => H.countTile(await hlsTilePixels(src.layer, date, z, t.x, t.y), t.puntos)));
        medidas += 1;
        return H.addCounts(parts);
      } catch (e) {
        errores += 1;
        return null;
      }
    };
    const measure = H.twoStage(measureAt);
    const from = day || localDate(new Date().toISOString());
    const p = H.choose(measure, from).then((pick) => ({ pick, errores, medidas, sinArea: false }));
    hlsChoices[key] = { t: Date.now(), p };
    p.then((v) => { if (!v.pick) delete hlsChoices[key]; }); // sin imagen: se vuelve a buscar la próxima vez
    return p;
  }
  // Recuadro en el mapa con la fecha y el satélite de la imagen de 30 m (solo con ese fondo).
  const hlsInfo = L.control({ position: 'topright' });
  hlsInfo.onAdd = function () {
    this._div = L.DomUtil.create('div', 'hls-info');
    this._div.hidden = true;
    L.DomEvent.disableClickPropagation(this._div);
    return this._div;
  };
  // Se añade después del recuadro del área prioritaria (más abajo) para quedar debajo de él.
  function showHlsInfo(html) {
    const div = hlsInfo._div;
    if (!div) return;
    div.hidden = !html;
    div.innerHTML = html || '';
  }
  // Una línea con satélite, fecha y cuánto del área prioritaria se ve despejado; al tocarla, las
  // notas (en el teléfono empieza cerrada para no tapar el mapa).
  function hlsInfoHtml(c) {
    const H = window.ForestAlertHls;
    const pct = Math.round(c.despejado * 100);
    const nubes = Math.round(c.nubes * 100);
    const sombras = Math.round((c.sombras || 0) * 100);
    const tapado = [nubes ? `el ${nubes} % es nube` : '', sombras ? `el ${sombras} % sombra muy oscura` : ''].filter(Boolean);
    const notes = [];
    if (c.despejado < H.BUENO) notes.push(`Es la más despejada de los últimos ${H.DIAS} días.`);
    notes.push(`${pct} % del área prioritaria tiene imagen despejada`
      + (tapado.length ? `; en lo que cubre la pasada, ${tapado.join(' y ')}.` : '.'));
    notes.push('Fuera de esta pasada se ve el satélite de Esri, que es de otra fecha.');
    notes.push('Nube y sombra se estiman por el color en cuadros de unos 150 m: las nubes más pequeñas, '
      + 'la bruma y parte de las sombras no se cuentan, así que lo despejado puede ser algo menos.');
    return `<details${isPhone() ? '' : ' open'}><summary><span class="hls-title">Imagen 30 m</span> · `
      + `${esc(c.source.name)} · ${esc(fmtDay(c.date, true))} · ${pct} % despejado</summary>`
      + notes.map((t) => `<div class="hls-muted">${esc(t)}</div>`).join('') + '</details>';
  }
  // Capa de teselas de HLS en lienzo: los píxeles negros sin datos del borde de la pasada quedan
  // transparentes. Si no se pueden leer los píxeles (sin permiso del servidor), se dibuja la tesela tal cual.
  const HlsLayer = L.GridLayer.extend({
    initialize(url, options) {
      this._url = url;
      L.GridLayer.prototype.initialize.call(this, options);
    },
    createTile(coords, done) {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const g = canvas.getContext('2d');
        g.drawImage(img, 0, 0, 256, 256);
        try {
          const data = g.getImageData(0, 0, 256, 256);
          if (window.ForestAlertHls.clearNoData(data.data)) g.putImageData(data, 0, 0);
        } catch (e) { /* lienzo sin permiso de lectura: queda la tesela original */ }
        done(null, canvas);
      };
      // 404 (fecha sin pasada en esta tesela) u otro error: tesela vacía, se ve el satélite de debajo.
      img.onerror = () => done(new Error('tesela HLS'), canvas);
      img.src = L.Util.template(this._url, coords);
      return canvas;
    },
  });
  function setHlsBase(b, token) {
    const day = histDay;
    const under = BASEMAPS.sat;
    // Mientras se busca (o si no hay imagen) se ve el satélite de Esri, para no dejar el fondo vacío.
    baseLayer = L.tileLayer(b.under, Object.assign({}, under.opt, { maxZoom: b.opt.maxZoom })).addTo(map);
    if (!hlsMask()) {
      // Las áreas aún no se cargaron: se vuelve a llamar al tenerlas (init).
      showHlsInfo('<div class="hls-title">Imagen 30 m</div><div>Cargando el área prioritaria…</div>');
      return;
    }
    const cached = hlsChoices[day || ''];
    if (!cached) showHlsInfo('<div class="hls-title">Imagen 30 m</div><div>Buscando la pasada más reciente y despejada sobre el área prioritaria…</div>');
    chooseHls(day).then((res) => {
      if (token !== baseToken) return; // se cambió de fondo o de día mientras tanto
      const H = window.ForestAlertHls;
      const c = res.pick;
      if (!c) {
        showHlsInfo(null);
        const when = day ? `en los ${H.DIAS} días anteriores al ${fmtDay(day, true)}` : `en los últimos ${H.DIAS} días`;
        toast(res.errores && !res.medidas && !res.sinArea
          ? 'No se pudo consultar la imagen de 30 m de NASA (¿sin conexión?): se muestra el satélite de Esri.'
          : `NASA no tiene imagen de 30 m del área prioritaria con al menos ${Math.round(H.MINIMO * 100)} % despejado ${when}: se muestra el satélite de Esri.`);
        return;
      }
      hlsLayer = new HlsLayer(H.url(c.source.layer, c.date), Object.assign({}, b.opt, {
        attribution: `Imagen 30 m &copy; NASA HLS (${esc(c.source.name)}, ${esc(fmtDay(c.date))}) vía GIBS · nombres &copy; Esri`,
      })).addTo(map);
      showHlsInfo(hlsInfoHtml(c));
    });
  }
  // Contorno de las áreas silvestres protegidas: verde oscuro sobre los mapas claros; sobre las
  // imágenes de satélite ese verde casi no se veía sobre el bosque, así que allí va verde claro.
  const SAT_BASES = new Set(['sat', 'satlabels', 'nasa', 'hls']);
  function aspStyle() {
    return SAT_BASES.has(prefs.base)
      ? { color: '#b9f6ca', weight: 1.5, fillColor: '#43a047', fillOpacity: 0.12 }
      : { color: '#2e7d32', weight: 1.5, fillColor: '#43a047', fillOpacity: 0.1 };
  }
  function setBase(key) {
    if (!BASEMAPS[key]) key = 'osm';
    prefs.base = key;
    groups.asp.eachLayer((l) => { if (typeof l.setStyle === 'function') l.setStyle(aspStyle()); });
    restyleDefoEdges();
    const token = ++baseToken;
    if (baseLayer) map.removeLayer(baseLayer);
    if (labelsLayer) map.removeLayer(labelsLayer);
    if (hlsLayer) map.removeLayer(hlsLayer);
    baseLayer = null;
    hlsLayer = null;
    showHlsInfo(null);
    const b = BASEMAPS[key];
    // Los nombres de Esri tienen detalle hasta el zoom 16 (el gris claro) o más: con maxNativeZoom
    // del fondo (si lo tiene y no es la imagen de NASA, que llega solo al 9) no se piden teselas que no existen.
    const labelOpt = { maxZoom: b.opt.maxZoom, pane: 'labels' };
    if (b.opt.maxNativeZoom && !b.daily) labelOpt.maxNativeZoom = b.opt.maxNativeZoom;
    labelsLayer = b.labels ? L.tileLayer(b.labels, labelOpt).addTo(map) : null;
    savePrefs();
    if (!b.daily) {
      baseLayer = L.tileLayer(b.url, b.opt).addTo(map);
      return;
    }
    if (b.hls) { setHlsBase(b, token); return; }
    const day = histDay;
    const fallback = BASEMAPS.osm;
    // Mientras se elige la imagen (o si no la hay) se ve el mapa base, para no dejar el fondo vacío.
    baseLayer = L.tileLayer(fallback.url, fallback.opt).addTo(map);
    chooseGibs(day).then((c) => {
      if (token !== baseToken) return; // se cambió de fondo o de día mientras tanto
      if (!c) {
        toast(`NASA no tiene imagen de Costa Rica ${day ? 'del ' + fmtDay(day, true) : 'de los últimos días'}: se muestra el mapa base.`);
        return;
      }
      map.removeLayer(baseLayer);
      baseLayer = L.tileLayer(gibsUrl(c.layer, c.date), Object.assign({}, b.opt, {
        attribution: `Imagen &copy; NASA EOSDIS GIBS (${esc(c.name)}, ${esc(fmtDay(c.date))}) · nombres &copy; Esri`,
      })).addTo(map);
      const parts = [];
      if (!day && c.date !== localDate(new Date().toISOString())) parts.push(`Imagen del ${fmtDay(c.date, true)}: la de hoy aún no está disponible`);
      if (c.empty !== null && c.empty > GIBS_OK) parts.push(`Hay franjas sin datos (${Math.round(c.empty * 100)} % del país)`);
      if (parts.length) toast(`${parts.join('. ')}. ${c.name}.`);
    });
  }

  // ------------------------------------------------------------------ filtros
  function fireConfMin() {
    return prefs.fireConf || (DATA && DATA.ajustes && DATA.ajustes.incendios.confianza_minima) || 'nominal';
  }
  function levelOn(areaId) {
    const lvl = levelOf(areaId);
    return lvl === NO_LEVEL || prefs.levels[lvl] !== false;
  }
  function firePass(p) {
    if (!levelOn(p.area)) return false;
    if (!histDay && prefs.firePeriod && hoursAgo(p.fecha) > prefs.firePeriod) return false;
    if (p.conf && CONF_RANK[p.conf] !== undefined && CONF_RANK[p.conf] < CONF_RANK[fireConfMin()]) return false;
    const frpMin = Number(prefs.fireFrp) || 0;
    if (frpMin > 0 && (p.frp === null || p.frp === undefined || p.frp < frpMin)) return false;
    return true;
  }
  // Fecha de la alerta de deforestación más reciente de los datos cargados: los periodos («últimos
  // 7 días») y el color de «recientes» se cuentan desde ella, porque GFW publica con atraso y
  // contados desde hoy dejaban el mapa vacío (ver mapa.js). Se recalcula solo si cambian los datos.
  let defoRefCache = { de: undefined, ref: null };
  function defoRef() {
    const de = DATA ? DATA.deforestacion : null;
    if (defoRefCache.de !== de) defoRefCache = { de, ref: de ? M.latestDay(de.puntos) : null };
    return defoRefCache.ref;
  }
  // Hoy en Costa Rica (o en la zona horaria de los datos), para la antigüedad de cada alerta.
  const defoToday = () => M.todayIn((DATA && DATA.zona_horaria) || 'America/Costa_Rica');
  const defoAgeIdx = (day, today) => {
    const i = M.ageClass(day, today || defoToday());
    return i === null ? DEFO_AGE.length - 1 : i;
  };
  const defoAgeColor = (day, today) => DEFO_AGE[defoAgeIdx(day, today)].color;
  // Antigüedad en palabras para las ventanas: «un mes o menos», «más de un año»…
  const defoAgeText = (day) => (day ? DEFO_AGE[defoAgeIdx(day)].label : 's/d');
  // Fecha de una alerta de deforestación: con el año si no es del año en curso (las antiguas
  // llegan a dos años atrás).
  const defoDay = (day) => (day && String(day).slice(0, 4) !== defoToday().slice(0, 4) ? fmtDayY(day) : fmtDay(day));
  function defoPass(p) {
    if (!levelOn(p.area)) return false;
    if (prefs.defoPeriod && !M.withinDays(p.fecha, defoRef(), prefs.defoPeriod)) return false;
    if (prefs.defoFire === 'si' && !hasPriorFire(p)) return false;
    if (prefs.defoFire === 'no' && hasPriorFire(p)) return false;
    return true;
  }
  // Cruce con los focos de calor previos (cruce.py): distancia en m al foco más cercano, o null.
  const hasPriorFire = (p) => p.fuego !== null && p.fuego !== undefined;
  const PRIOR_FIRE_COLOR = '#ff6d00';
  function priorFireText(f, nPixels) {
    if (!f) return '';
    const when = f.primera === f.ultima ? fmtDay(f.primera) : `${fmtDay(f.primera)} a ${fmtDay(f.ultima)}`;
    const some = nPixels !== undefined && f.pixeles < nPixels ? `, junto a ${f.pixeles} de ${nPixels} píxeles` : '';
    return `🔥 Focos de calor previos a ${f.dist_min_m} m: ${cnt(f.detecciones, 'detección', 'detecciones')} ` +
      `${(f.sensores || []).join(', ')} (${when})${some}. Probable perturbación por fuego.`;
  }
  // En un día pasado todas las detecciones son "del día": un solo color.
  const HIST_FIRE_COLOR = '#f4511e';
  const fireColor = (p) => (histDay ? HIST_FIRE_COLOR : FIRE_AGE.find((a) => hoursAgo(p.fecha) < a.h).color);
  const isRecent = (p) => !histDay && hoursAgo(p.fecha) < FIRE_AGE[0].h;

  // Verificación en campo. Si no está configurada, estas funciones no cambian el mapa.
  function verifyApi() {
    try {
      const v = window.ForestAlertVerify;
      return v && v.enabled ? v : null;
    } catch (err) { return null; }
  }
  function fireOnMain(p) {
    const v = verifyApi();
    if (!v) return true;
    try {
      const id = v.alertId(p.fecha, p.lat, p.lon);
      return v.bucket(id) === 'main' && v.passesFilter(id);
    } catch (err) { return true; }
  }
  function verifyPopup(p) {
    const v = verifyApi();
    if (!v) return '';
    try { return v.popupHtml(v.alertId(p.fecha, p.lat, p.lon)); } catch (err) { return ''; }
  }
  function focoVerifyHtml(f, passFn) {
    const v = verifyApi();
    if (!v || !DATA) return '';
    try {
      const ids = [];
      for (const p of DATA.incendios.puntos) {
        if (p.foco !== f.id || !passFn(p)) continue;
        ids.push(v.alertId(p.fecha, p.lat, p.lon));
      }
      return v.summaryHtml(ids);
    } catch (err) { return ''; }
  }
  function bindVerifyButton(li) {
    const vb = li.querySelector('[data-fa-open]');
    if (!vb) return;
    vb.addEventListener('click', () => {
      if (window.ForestAlertVerify) window.ForestAlertVerify.open(vb.getAttribute('data-fa-open'));
    });
  }

  // ---------------------------------------------------------- reincidencia
  // Cuántos días anteriores tuvieron focos de calor a <= prefs.reincM metros de cada detección, y
  // cuántas pasadas de satélite los detectaron en las 24 h hasta la detección (actividad reciente),
  // según el registro data/historial/registro.json (ver site/reincidencia.js y registro.py).
  const RE = window.ForestAlertReincidencia || null;
  let REG = null; // registro decodificado
  let regState = 'pendiente'; // 'pendiente' | 'ok' | 'error'
  let regIdx = null; // rejilla del radio actual
  const reincMemo = new Map(); // `${lat}|${lon}|${día}` -> resultado (se vacía al cambiar radio o registro)
  const REG_DEFAULT = 'data/historial/registro.json';
  const REG_PATH = /^data\/historial\/[A-Za-z0-9_-]+\.json$/;

  function reincRadius() {
    const r = RE ? RE.parseRadius(prefs.reincM) : null;
    return r || (RE ? RE.RADIO_DEF : 200);
  }
  function regIndex() {
    if (!RE || !REG) return null;
    const r = reincRadius();
    if (!regIdx || regIdx.radiusM !== r) {
      regIdx = RE.buildIndex(REG.filas, r);
      reincMemo.clear();
    }
    return regIdx;
  }
  // { dias, detecciones, ultimo, dia } o null si no hay registro o la detección no tiene fecha.
  function reincOf(p) {
    if (!p || !p.fecha) return null;
    const idx = regIndex();
    if (!idx) return null;
    const day = localDate(p.fecha);
    const key = `${p.lat}|${p.lon}|${day}`;
    let v = reincMemo.get(key);
    if (!v) {
      v = Object.assign({ dia: day }, RE.count(idx, p.lat, p.lon, day));
      reincMemo.set(key, v);
    }
    return v;
  }
  // Actividad en 24 h de un grupo de detecciones (una sola, o las de un foco): resultado de
  // RE.activity o null si no hay registro o ninguna tiene fecha.
  function actOf(puntos) {
    const idx = regIndex();
    if (!idx) return null;
    const qs = [];
    for (const p of puntos) {
      const min = p && p.fecha ? RE.isoMinutes(p.fecha) : null;
      if (min !== null) qs.push({ lat: p.lat, lon: p.lon, min, producto: p.producto === undefined ? null : p.producto });
    }
    if (!qs.length) return null;
    const key = `a|${qs.map((q) => `${q.lat}|${q.lon}|${q.min}|${q.producto}`).join(';')}`;
    let v = reincMemo.get(key);
    if (!v) {
      v = RE.activity(idx, qs);
      reincMemo.set(key, v);
    }
    return v;
  }
  const minIso = (m) => new Date(m * 60000).toISOString();
  function actHtml(a, foco) {
    const head = `🛰️ <b>Actividad en 24 h</b> (≤ ${reincRadius()} m, hasta ${foco ? 'su última detección' : 'esta detección'})`;
    if (!a) return `<p>${head}: s/d (detección sin fecha).</p>`;
    if (a.pasadas <= 1) {
      return `<p>${head}: <b>1 pasada</b> de satélite con foco de calor`
        + ` (${cnt(a.detecciones, 'detección', 'detecciones')}, ${esc(fmtWhen(minIso(a.ultima)))}); ninguna otra en las 24 h previas.</p>`;
    }
    return `<p>${head}: <b>${cnt(a.pasadas, 'pasada', 'pasadas')}</b> de satélite con foco de calor`
      + ` (${cnt(a.detecciones, 'detección', 'detecciones')}), de ${esc(fmtWhen(minIso(a.primera)))}`
      + ` a ${esc(fmtWhen(minIso(a.ultima)))}.</p>`;
  }
  // El registro no cubre días anteriores a la detección (empezó ese mismo día o después).
  const reincUncovered = (day) => !!(REG && REG.inicio && day <= REG.inicio);
  function reincHtml(p) {
    if (!RE) return '';
    const head = `🔁 <b>Reincidencia</b> (≤ ${reincRadius()} m)`;
    if (regState === 'pendiente') return `<p>${head}: cargando el registro…</p>`;
    if (!REG) return `<p>${head}: sin registro disponible.</p>`;
    return reincDaysHtml(p, head) + actHtml(actOf([p]), false);
  }
  function reincDaysHtml(p, head) {
    const c = reincOf(p);
    if (!c) return `<p>${head}: s/d (detección sin fecha).</p>`;
    if (reincUncovered(c.dia)) {
      return `<p>${head}: el registro empieza el ${esc(fmtDayY(REG.inicio))}; todavía no hay días anteriores para comparar.</p>`;
    }
    const desde = REG.inicio ? ` desde el ${esc(fmtDayY(REG.inicio))}` : '';
    if (!c.dias) return `<p>${head}: <b>0</b>, ningún foco de calor en días anteriores${desde}.</p>`;
    return `<p>${head}: <b>${cnt(c.dias, 'día anterior', 'días anteriores')}</b> con focos de calor${desde}`
      + ` (${cnt(c.detecciones, 'detección', 'detecciones')}; el último, ${esc(fmtDayY(c.ultimo))}).</p>`;
  }
  // La detección del foco con más días anteriores: { c, p } o null.
  function focoReinc(f) {
    if (!RE || !REG || !DATA) return null;
    let best = null;
    for (const p of DATA.incendios.puntos) {
      if (p.foco !== f.id) continue;
      const c = reincOf(p);
      if (c && (!best || c.dias > best.c.dias || (c.dias === best.c.dias && String(c.ultimo) > String(best.c.ultimo)))) {
        best = { c, p };
      }
    }
    return best;
  }
  const focoPuntos = (f) => (DATA ? DATA.incendios.puntos.filter((p) => p.foco === f.id) : []);
  function focoReincHtml(f) {
    if (!RE) return '';
    const head = `🔁 <b>Reincidencia</b> (≤ ${reincRadius()} m)`;
    if (regState === 'pendiente') return `<p>${head}: cargando el registro…</p>`;
    if (!REG) return `<p>${head}: sin registro disponible.</p>`;
    return focoDaysHtml(f, head) + actHtml(actOf(focoPuntos(f)), true);
  }
  function focoDaysHtml(f, head) {
    const b = focoReinc(f);
    if (!b) return `<p>${head}: s/d.</p>`;
    if (!b.c.dias) {
      if (reincUncovered(b.c.dia)) {
        return `<p>${head}: el registro empieza el ${esc(fmtDayY(REG.inicio))}; todavía no hay días anteriores para comparar.</p>`;
      }
      return `<p>${head}: <b>0</b> en todas sus detecciones${REG.inicio ? `, desde el ${esc(fmtDayY(REG.inicio))}` : ''}.</p>`;
    }
    return `<p>${head}: hasta <b>${cnt(b.c.dias, 'día anterior', 'días anteriores')}</b> con focos de calor`
      + ` (en la detección con más; el último, ${esc(fmtDayY(b.c.ultimo))}). Toque cada punto para ver el suyo.</p>`;
  }
  // En las tarjetas de la lista, solo lo que destaca: reincidencia y más de una pasada en 24 h.
  function reincCardHtml(f) {
    if (!RE || !REG) return '';
    let out = '';
    const b = focoReinc(f);
    if (b && b.c.dias) {
      out += `<p>🔁 Reincidencia: ${cnt(b.c.dias, 'día anterior', 'días anteriores')} con focos a ≤ ${reincRadius()} m</p>`;
    }
    const a = actOf(focoPuntos(f));
    if (a && a.pasadas > 1) {
      out += `<p>🛰️ ${cnt(a.pasadas, 'pasada', 'pasadas')} con foco en 24 h, de ${esc(fmtWhen(minIso(a.primera)))}`
        + ` a ${esc(fmtWhen(minIso(a.ultima)))}</p>`;
    }
    return out;
  }
  async function loadRegistro() {
    if (!RE) return;
    const info = LIVE && LIVE.historial && LIVE.historial.registro;
    const url = info && typeof info.archivo === 'string' && REG_PATH.test(info.archivo) ? info.archivo : REG_DEFAULT;
    try {
      const dec = RE.decode(await fetchJson(url));
      if (!dec) throw new Error('formato no válido');
      if (REG && REG.generado && dec.generado && dec.generado < REG.generado) return; // copia más vieja
      REG = dec;
      regState = 'ok';
    } catch (e) {
      if (!REG) regState = 'error';
    }
    regIdx = null;
    reincMemo.clear();
    renderReincInfo();
    if (DATA) renderFires();
  }
  function renderReincInfo() {
    const input = $('#reinc-radio');
    if (!input) return;
    if (!RE) {
      $('#reinc-box').hidden = true;
      const item = $('#menu-reinc');
      if (item) item.hidden = true;
      return;
    }
    if (document.activeElement !== input) input.value = String(reincRadius());
    const info = $('#reinc-info');
    let reg = 'Cargando el registro de detecciones…';
    if (REG) {
      reg = `Registro: ${cnt(REG.filas.length, 'detección', 'detecciones')} desde el ${fmtDayY(REG.inicio)}`
        + `${REG.retencion ? ` (se guardan hasta ${REG.retencion} días)` : ''}${REG.recortado ? ', recortado por tamaño' : ''}.`;
    } else if (regState === 'error') {
      reg = 'El registro de detecciones aún no está publicado: se crea en la próxima actualización del mapa.';
    }
    info.textContent = 'Cada foco de calor indica en cuántos días anteriores hubo focos de calor a esta distancia o menos '
      + '(el mismo día no cuenta) y cuántas pasadas de satélite los detectaron en las 24 h hasta la detección. '
      + 'VIIRS y MODIS ven Costa Rica pocas veces al día, así que entre pasadas no hay datos, y una pasada sin '
      + 'foco puede deberse a nubes o humo. El radio se guarda en este navegador y se recalcula al momento: no cambia '
      + `ajustes.yaml, los mensajes ni las descargas. ${reg}`;
  }
  let reincTimer = null;
  function applyReincInput(final) {
    const input = $('#reinc-radio');
    const err = $('#reinc-error');
    const r = RE ? RE.parseRadius(input.value) : null;
    if (r === null) {
      // Mientras se escribe (p. ej. «3» camino de «300») no se avisa; al terminar, sí, y se
      // vuelve al radio que sigue en uso.
      if (!final) return;
      err.hidden = false;
      err.textContent = `«${input.value}» no vale: escriba un número de metros entre ${RE ? RE.RADIO_MIN : 50}`
        + ` y ${RE ? RE.RADIO_MAX : 5000}. Se sigue usando ${reincRadius()} m.`;
      input.value = String(reincRadius());
      return;
    }
    err.hidden = true;
    if (final) input.value = String(r);
    if (r === reincRadius()) return;
    prefs.reincM = r;
    savePrefs();
    renderReincInfo();
    renderFires();
    map.closePopup();
    closeDetail();
  }
  function bindReincEvents() {
    const input = $('#reinc-radio');
    if (!input) return;
    input.addEventListener('input', () => {
      clearTimeout(reincTimer);
      reincTimer = setTimeout(() => applyReincInput(false), 400);
    });
    input.addEventListener('change', () => { clearTimeout(reincTimer); applyReincInput(true); });
    $('#reinc-reset').addEventListener('click', () => {
      input.value = String(RE ? RE.RADIO_DEF : 200);
      applyReincInput(true);
    });
    renderReincInfo();
  }

  // ------------------------------------------------------------- incendios
  function firePopup(p) {
    const f = focoById[p.foco];
    const near = fromUser(p.lat, p.lon);
    return `${prioFlag(p.area)}<h4>🔥 Foco de calor (${esc(fireOrigin(p.producto))})</h4>
      <p><b>${esc(fmtDateTime(p.fecha))}</b> · ${esc(ago(p.fecha))}</p>
      ${near ? `<p>📍 ${esc(near)} <span class="hint">(línea recta)</span></p>` : ''}
      <p>${esc(product(p.producto, p.fecha))}${p.dn ? ' · ' + (p.dn === 'D' ? 'día' : 'noche') : ''}</p>
      <p>Confianza: ${esc(CONF_ES[p.conf] || p.conf || 's/d')} · FRP: ${esc(num(p.frp))} MW</p>
      <p>${zoneLine(p.area)}</p>
      <p>CRTM05: ${esc(crtm(p.crtm05))}<br>Lat/Lon: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</p>
      ${f ? `<p>Foco de ${cnt(f.n, 'detección', 'detecciones')}. ${esc(f.asp || '')}</p>` : ''}
      ${vrSlot('incendio', f || { lat: p.lat, lon: p.lon, ultima: p.fecha, area: p.area })}
      ${reincHtml(p)}
      <p class="links"><a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a>
      <a href="${firmsLink(p.lat, p.lon)}" target="_blank" rel="noopener">Mapa FIRMS</a>
      ${shareButtons(p.lat, p.lon, p.fecha)} ${navButtonsFor(firePointDest(p))}</p>
      ${isGoes(p.producto) ? '<p class="hint">GOES-19: barrido de 10 minutos con píxel de unos 2 km; el punto es el centro del píxel y el fuego puede estar a 1 o 2 km. Producto de NOAA en madurez provisional.</p>' : ''}
      ${isS3(p.producto) ? '<p class="hint">Sentinel-3: píxel de 1 km del SLSTR (producto casi en tiempo real de EUMETSAT). De día puede dar falsas alarmas por superficies brillantes o bordes de nube.</p>' : ''}
      <p class="hint">Un foco de calor puede ser una quema agrícola, industria o un falso positivo: verificar.</p>${verifyPopup(p)}`;
  }
  // Destino de navegación de una sola detección (el punto del mapa), no del foco agrupado.
  function firePointDest(p) {
    const f = focoById[p.foco];
    return {
      kind: 'fire', lat: p.lat, lon: p.lon, when: p.fecha, productos: p.producto ? [p.producto] : [],
      titulo: `Foco de calor (${fireOrigin(p.producto)})`,
      lugar: (f && f.asp) || areaName(p.area),
      detalle: `${fmtDateTime(p.fecha)} · ${product(p.producto, p.fecha)} · FRP ${num(p.frp)} MW · conf. ${CONF_ES[p.conf] || p.conf || 's/d'}`,
      crtm: p.crtm05 ? crtm(p.crtm05) : '',
    };
  }
  // Rayos de GOES-19 GLM cerca del foco antes de su primera detección (el mismo texto que el aviso).
  function rayosText(r) {
    const head = r.n
      ? `Rayos (GOES-19 GLM) a ≤ ${num(r.radio_km, 0)} km en las ${num(r.horas, 0)} h previas: ${r.n}`
      : `Sin rayos (GOES-19 GLM) a ≤ ${num(r.radio_km, 0)} km en las ${num(r.horas, 0)} h previas`;
    const cov = Number(r.cobertura) || 0;
    return cov < 0.95 ? `${head} (datos de solo el ${Math.round(cov * 100)} % de ese periodo)` : head;
  }
  function rayoPopup(c, ray) {
    const [lat, lon, n, last] = c;
    const km = Math.round((ray.celda_grados || 0.05) * 111);
    return `<h4>⚡ ${cnt(n, 'rayo', 'rayos')} (GOES-19 GLM)</h4>
      <p>En una celda de unos ${esc(String(km))} km, en las últimas ${esc(num(ray.horas, 0))} h</p>
      <p>El último, en la hora que empieza el ${esc(fmtDateTime(last))}</p>
      <p class="hint">Rayo total: dentro de la nube, entre nubes y nube-tierra, sin distinguirlos. NOAA indica que el GLM
      detecta en promedio un 75 % de los destellos y que su error de ubicación típico es de 3,7 km.</p>
      <p class="links"><a href="${gmaps(lat, lon)}" target="_blank" rel="noopener">Google Maps</a></p>`;
  }
  function renderRayos() {
    groups.rayos.clearLayers();
    const ray = DATA ? DATA.rayos : null;
    if (!ray || !Array.isArray(ray.celdas)) return;
    // Primero las celdas con menos rayos para que las de más queden encima.
    const cells = ray.celdas.slice().sort((a, b) => a[2] - b[2]);
    for (const c of cells) {
      const r = Math.max(4, Math.min(12, 3 + Math.sqrt(c[2]) * 1.5));
      addPointAlert(groups.rayos, [c[0], c[1]], {
        radius: r, color: '#6d5a00', weight: 1, fillColor: RAYO_COLOR, fillOpacity: 0.8,
      }, () => rayoPopup(c, ray));
    }
  }
  // Lluvia estimada por NASA IMERG en la celda del foco antes de su primera detección (el mismo texto que el aviso).
  function lluviaText(r) {
    const mm = Number(r.mm) || 0;
    const head = mm > 0
      ? `Lluvia estimada (NASA IMERG) en la celda del foco en las ${num(r.horas, 0)} h previas: ${mm.toFixed(1)} mm`
      : `Sin lluvia estimada (NASA IMERG) en la celda del foco en las ${num(r.horas, 0)} h previas`;
    const cov = Number(r.cobertura) || 0;
    return cov < 0.95 ? `${head} (datos de solo el ${Math.round(cov * 100)} % de ese periodo)` : head;
  }
  function lluviaColor(mm) {
    let color = LLUVIA_CLASES[0][1];
    for (const [min, c] of LLUVIA_CLASES) if (mm >= min) color = c;
    return color;
  }
  function lluviaPopup(c, rain) {
    const [lat, lon, mm] = c;
    return `<h4>🌧️ ${esc(Number(mm).toFixed(1))} mm (NASA IMERG)</h4>
      <p>Lluvia estimada en esta celda de unos 11 km, en las últimas ${esc(num(rain.horas, 0))} h</p>
      ${rain.ultimo_dato ? `<p>Datos hasta ${esc(fmtDateTime(rain.ultimo_dato))}: IMERG temprano se publica unas 4 h después</p>` : ''}
      <p class="hint">Estimación por satélite (ejecución temprana de IMERG), no medición de pluviómetro: puede no ver
      lluvias pequeñas o cortas y exagerar o quedarse corta en tormentas.</p>
      <p class="links"><a href="${gmaps(lat, lon)}" target="_blank" rel="noopener">Google Maps</a></p>`;
  }
  function renderLluvia() {
    groups.lluvia.clearLayers();
    const rain = DATA ? DATA.lluvia : null;
    if (!rain || !Array.isArray(rain.celdas)) return;
    const half = (rain.celda_grados || 0.1) / 2;
    for (const c of rain.celdas) {
      const cell = L.rectangle([[c[0] - half, c[1] - half], [c[0] + half, c[1] + half]], {
        renderer, stroke: false, fillColor: lluviaColor(c[2]), fillOpacity: 0.55, bubblingMouseEvents: false,
      });
      if (!isPhone()) cell.bindTooltip(`${esc(Number(c[2]).toFixed(1))} mm (IMERG)`, { sticky: true });
      bindAlert(cell, () => lluviaPopup(c, rain));
      cell.addTo(groups.lluvia);
    }
  }
  function focoPopup(f, nShown) {
    const near = fromUser(f.lat, f.lon);
    return `${prioFlag(f.area)}<h4>🔥 Foco: ${nShown !== undefined && nShown !== f.n ? `${nShown} de ` : ''}${cnt(f.n, 'detección', 'detecciones')}</h4>
      <p>${zoneLine(f.area)}</p>
      ${near ? `<p>📍 ${esc(near)} <span class="hint">(línea recta)</span></p>` : ''}
      <p>Última: <b>${esc(fmtDateTime(f.ultima))}</b> (${esc(ago(f.ultima))})</p>
      <p>FRP máx.: ${esc(num(f.frp_max))} MW · conf. ${esc(confList(f.conf))}</p>
      <p>${esc((f.productos || []).map((x) => product(x, f.primera || f.ultima)).join(', '))}</p>
      ${f.rayos ? `<p>⚡ ${esc(rayosText(f.rayos))}</p>` : ''}
      ${f.lluvia ? `<p>🌧️ ${esc(lluviaText(f.lluvia))}</p>` : ''}
      <p>Punto central CRTM05: ${esc(crtm(f.crtm05))}</p>
      ${f.asp ? `<p>${esc(f.asp)}</p>` : ''}
      ${vrSlot('incendio', f)}
      ${focoReincHtml(f)}
      <p class="links"><a href="${gmaps(f.lat, f.lon)}" target="_blank" rel="noopener">Google Maps</a>
      <a href="${firmsLink(f.lat, f.lon)}" target="_blank" rel="noopener">Mapa FIRMS</a>
      ${shareButtons(f.lat, f.lon, f.ultima)} ${navButtons('f:' + f.id)}</p>`;
  }
  // Radio del punto de un foco de calor: crece con la potencia (FRP) y nunca baja de 8 px, para
  // que se vea en el teléfono aunque sea pequeño o de baja potencia.
  const FIRE_MIN_RADIUS = 8;
  const fireRadius = (p) => Math.max(FIRE_MIN_RADIUS, 5 + Math.min(8, Math.sqrt(Math.max(0, p.frp || 0)) / 1.5));
  // Halo blanco alrededor de cada foco: separa el punto del fondo (el amarillo «más de 48 h» casi
  // no contrasta con la tierra del mapa claro, y el rojo con el bosque de la imagen satelital).
  const FIRE_HALO = 3;
  // Tamaño nominal del píxel de cada sensor (en el nadir; al borde de la pasada es mayor). Desde
  // FOOTPRINT_ZOOM se dibuja como un cuadro punteado alrededor del foco: el fuego puede estar en
  // cualquier parte del píxel, no justo en el punto. Sin producto conocido no se dibuja.
  const FOOTPRINT_ZOOM = 11;
  let fireFootprints = [];
  function applyFootprintZoom() {
    const on = map.getZoom() >= FOOTPRINT_ZOOM;
    for (const f of fireFootprints) {
      if ((f.options.opacity > 0) !== on) f.setStyle({ opacity: on ? 0.9 : 0, fillOpacity: on ? 0.1 : 0 });
    }
  }
  map.on('zoomend', applyFootprintZoom);
  function drawFootprint(group, p, opt) {
    const size = M.footprintMeters(p.producto);
    if (!size) return;
    fireFootprints.push(L.rectangle(L.latLng(p.lat, p.lon).toBounds(size), {
      renderer, interactive: false, bubblingMouseEvents: false, color: opt.fillColor, weight: 2,
      dashArray: '4 4', fillColor: opt.fillColor, opacity: 0, fillOpacity: 0,
    }).addTo(group));
  }
  function drawFire(group, p, opt) {
    L.circleMarker([p.lat, p.lon], {
      renderer, interactive: false, bubblingMouseEvents: false, radius: opt.radius + (opt.weight || 1) / 2 + FIRE_HALO,
      stroke: false, fillColor: '#ffffff', fillOpacity: 0.95,
    }).addTo(group);
    addPointAlert(group, [p.lat, p.lon], opt, () => firePopup(p));
  }
  function renderFires() {
    fireFootprints = [];
    groups.incendios.clearLayers();
    groups.falsas_alarmas.clearLayers();
    groups.otros_fuegos.clearLayers();
    const inc = DATA ? DATA.incendios : null;
    const shown = {};
    let n = 0;
    if (inc) {
      // Primero los más antiguos para que los recientes queden encima.
      const pts = inc.puntos.filter(firePass).sort((a, b) => Date.parse(a.fecha) - Date.parse(b.fecha));
      const toDraw = [];
      const v = verifyApi();
      if (v) { try { v.notePoints(pts); } catch (err) { /* el mapa sigue */ } }
      for (const p of pts) {
        let bucket = 'main';
        let id = null;
        if (v) {
          try {
            id = v.alertId(p.fecha, p.lat, p.lon);
            bucket = v.bucket(id);
            if (bucket === 'main' && !v.passesFilter(id)) continue;
          } catch (err) { bucket = 'main'; id = null; }
        }
        if (bucket === 'main') {
          n += 1;
          shown[p.foco] = (shown[p.foco] || 0) + 1;
        }
        const r = fireRadius(p);
        const recent = isRecent(p);
        const opt = {
          radius: r, color: recent ? '#000000' : '#3e1f00', weight: recent ? 3 : 1.5,
          fillColor: fireColor(p), fillOpacity: 0.92,
        };
        if (v && id) {
          try {
            const extra = v.markerOptions(id, bucket);
            if (extra) Object.assign(opt, extra);
          } catch (err) { /* estilo original */ }
        }
        const group = bucket === 'falsa' ? groups.falsas_alarmas
          : bucket === 'otro' ? groups.otros_fuegos : groups.incendios;
        toDraw.push([group, p, opt]);
      }
      // Primero todos los cuadros del píxel y luego los puntos, para que ningún cuadro quede
      // encima del punto de otro foco cercano.
      for (const [group, p, opt] of toDraw) drawFootprint(group, p, opt);
      for (const [group, p, opt] of toDraw) drawFire(group, p, opt);
      applyFootprintZoom();
    }
    $('#n-incendios').textContent = inc ? String(Object.keys(shown).length) : '';
    renderFireList(shown, n);
    if (verifyApi()) { try { renderOverlayControls(); } catch (err) { /* sigue el mapa */ } }
    syncFilterNote();
  }
  function renderFireList(shown, nPoints) {
    const list = $('#fires-list');
    list.innerHTML = '';
    const inc = DATA ? DATA.incendios : null;
    const summary = $('#fires-summary');
    if (!inc) { summary.textContent = 'Sin datos de incendios.'; return; }
    let focos = inc.focos.filter((f) => shown[f.id]);
    const prio = (f) => (areaById[f.area] ? areaById[f.area].prioridad : 99);
    const byDistance = prefs.firesSort === 'distancia' && userPos;
    let outside = 0;
    if (byDistance) {
      const all = focos.length;
      if (prefs.nearKm > 0) focos = focos.filter((f) => userKm(f.lat, f.lon) <= prefs.nearKm);
      outside = all - focos.length;
      focos.sort((a, b) => userKm(a.lat, a.lon) - userKm(b.lat, b.lon));
    } else if (prefs.firesSort === 'nivel') focos.sort((a, b) => prio(a) - prio(b) || Date.parse(b.ultima) - Date.parse(a.ultima));
    else if (prefs.firesSort === 'frp') focos.sort((a, b) => (b.frp_max || 0) - (a.frp_max || 0));
    else focos.sort((a, b) => Date.parse(b.ultima) - Date.parse(a.ultima));
    const period = histDay ? `del ${fmtDay(histDay, true)}` : `en ${cnt(inc.dias, 'día', 'días')}`;
    summary.textContent = `${cnt(focos.length, 'foco', 'focos')}, ${cnt(nPoints, 'detección', 'detecciones')} con los filtros actuales` +
      ` (de ${inc.puntos.length} ${period})${inc.truncado ? ' · lista recortada' : ''}.` +
      (byDistance ? ` Ordenados por distancia en línea recta a su ubicación`
        + `${userPos.acc ? ` (precisión ±${fmtKm(userPos.acc / 1000)})` : ''}`
        + `${prefs.nearKm > 0 ? `, hasta ${prefs.nearKm} km (${outside} más lejos)` : ''}.` : '') +
      (prefs.firesSort === 'distancia' && !userPos ? ' Pulse «Cerca de mí» para ordenar por distancia.' : '');
    renderNearRing();
    if (!focos.length) {
      list.innerHTML = `<li class="empty">${byDistance && prefs.nearKm > 0
        ? `No hay focos a menos de ${prefs.nearKm} km con los filtros actuales.` : 'No hay focos con los filtros actuales.'}</li>`;
      return;
    }
    const more = focos.length > MAX_CARDS;
    focos = focos.slice(0, MAX_CARDS);
    const frag = document.createDocumentFragment();
    for (const f of focos) {
      const li = document.createElement('li');
      li.className = cardClass(f.area);
      const near = fromUser(f.lat, f.lon);
      li.innerHTML = `${prioFlag(f.area)}<h3>${levelBadge(f.area)} ${cnt(shown[f.id], 'detección', 'detecciones')}${shown[f.id] !== f.n ? ` <small class="muted">de ${f.n}</small>` : ''}
          · FRP máx. ${esc(num(f.frp_max))} MW</h3>
        ${near ? `<p class="near">📍 ${esc(near)}</p>` : ''}
        <p>Última: ${esc(fmtDateTime(f.ultima))} (${esc(ago(f.ultima))}) · conf. ${esc(confList(f.conf))}</p>
        ${f.rayos ? `<p class="muted">⚡ ${esc(rayosText(f.rayos))}</p>` : ''}
        ${f.lluvia ? `<p class="muted">🌧️ ${esc(lluviaText(f.lluvia))}</p>` : ''}
        <p>${esc(f.asp || areaName(f.area))}</p>
        ${reincCardHtml(f)}
        <p class="muted">CRTM05 ${esc(crtm(f.crtm05))}</p>
        ${vrSlot('incendio', f)}
        ${focoVerifyHtml(f, (p) => firePass(p) && fireOnMain(p))}
        <div class="actions"><button type="button" data-go="${f.id}">Ver en el mapa</button>
          <a href="${gmaps(f.lat, f.lon)}" target="_blank" rel="noopener">Google Maps</a>
          ${shareButtons(f.lat, f.lon, f.ultima)} ${navButtons('f:' + f.id)}</div>`;
      li.querySelector('[data-go]').addEventListener('click', () => {
        flyTo(f.lat, f.lon, focoPopup(f, shown[f.id]));
      });
      bindVerifyButton(li);
      bindShare(li);
      bindNav(li);
      frag.appendChild(li);
    }
    if (more) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = `Se muestran ${MAX_CARDS} focos; use los filtros para acotar.`;
      frag.appendChild(li);
    }
    list.appendChild(frag);
    vrFillSlots(list);
  }

  // ---------------------------------------------------------- deforestación
  // Superficie aproximada en hectáreas (site/superficie.js) de una lista de píxeles de deforestación.
  const defoPixelM = () => (DATA && DATA.deforestacion && DATA.deforestacion.pixel_m) || null;
  function defoArea(pts) {
    return SUP.superficieDePuntos(pts || [], defoPixelM());
  }
  // Alertas de deforestación antiguas del área prioritaria (data/deforestacion-antigua.json, ver
  // defo_antigua.py): las de antes de la ventana de alertas.json. El archivo solo se descarga
  // cuando el periodo elegido pasa de esa ventana (o es «todo»), y se le quita lo que ya trae
  // alertas.json (M.oldDefoKeep). Sus zonas tienen identificadores «a0», «a1»…
  let OLD_DEFO = null; // { meta, puntos, zonas } tal como se descargó
  let oldDefoState = 'no'; // no | cargando | ok | error
  let oldDefoView = { data: undefined, old: undefined, puntos: [], zonas: [] };
  function oldDefoMeta() {
    return DATA && DATA.deforestacion && !histDay ? DATA.deforestacion.antigua || null : null;
  }
  function oldDefoWanted() {
    const meta = oldDefoMeta();
    if (!meta) return false;
    const recentDays = DATA.deforestacion.dias || 45;
    return !prefs.defoPeriod || prefs.defoPeriod > recentDays;
  }
  // Lo que se muestra del archivo antiguo con los datos actuales (se recalcula si cambian).
  function oldDefo() {
    if (!OLD_DEFO || !oldDefoWanted()) return { puntos: [], zonas: [] };
    if (oldDefoView.data !== DATA || oldDefoView.old !== OLD_DEFO) {
      const de = DATA.deforestacion;
      const start = M.recentWindowStart(DATA.generado, de.dias);
      const puntos = M.oldDefoKeep(OLD_DEFO.puntos, de.puntos, start);
      oldDefoView = { data: DATA, old: OLD_DEFO, puntos, zonas: M.oldDefoZones(OLD_DEFO.zonas, puntos) };
    }
    return oldDefoView;
  }
  function indexOldZones() {
    for (const id of Object.keys(zonaById)) if (zonaById[id] && zonaById[id].antigua) delete zonaById[id];
    for (const z of oldDefo().zonas) zonaById[z.id] = z;
  }
  async function ensureOldDefo() {
    const meta = oldDefoMeta();
    if (!meta || !oldDefoWanted() || oldDefoState === 'ok' || oldDefoState === 'cargando') return;
    oldDefoState = 'cargando';
    renderLegend();
    try {
      const d = await fetchJson(meta.archivo);
      OLD_DEFO = {
        meta: {
          generado: d.generado, desde: d.desde, hasta: d.hasta, estado: d.estado, aviso: d.aviso || null,
          n_errores: d.n_errores || 0, pixel_m: d.pixel_m || null,
        },
        puntos: decodeRows(d.filas),
        zonas: Array.isArray(d.zonas) ? d.zonas : [],
        leido: Date.now(),
      };
      oldDefoState = 'ok';
    } catch (err) {
      oldDefoState = 'error';
    }
    indexOldZones();
    renderDefo();
    renderLegend();
  }
  // Píxeles de la deforestación que se pueden mostrar: los de alertas.json y, si el periodo lo
  // pide, los antiguos del área prioritaria.
  let defoAllCache = { recent: null, old: null, all: [] };
  function defoAllPts() {
    const de = DATA ? DATA.deforestacion : null;
    if (!de) return [];
    const old = oldDefo().puntos;
    if (!old.length) return de.puntos;
    if (defoAllCache.recent !== de.puntos || defoAllCache.old !== old) {
      defoAllCache = { recent: de.puntos, old, all: de.puntos.concat(old) };
    }
    return defoAllCache.all;
  }
  // Píxeles de cada zona (todos, sin filtros), para la superficie de la zona entera.
  let defoByZoneData = null;
  let defoByZone = {};
  function zoneAllPts(zid) {
    const all = defoAllPts();
    if (defoByZoneData !== all) {
      defoByZoneData = all;
      defoByZone = {};
      for (const p of all) (defoByZone[p.zona] || (defoByZone[p.zona] = [])).push(p);
    }
    return defoByZone[zid] || [];
  }
  const haShort = (res) => SUP.corto(res);
  const haSuffix = (res) => { const t = SUP.corto(res); return t ? ` · ${t}` : ''; };
  // area: superficie de los píxeles que se cuentan en nShown (o de toda la zona si no se da).
  function zonaPopup(z, nShown, area) {
    const res = area || defoArea(zoneAllPts(z.id));
    const sup = SUP.texto(res);
    const partial = nShown !== undefined && nShown !== z.n;
    return `${prioFlag(z.area)}<h4>🌳 Zona: ${partial ? `${nShown} de ` : ''}${cnt(z.n, 'píxel', 'píxeles')}</h4>
      ${sup ? `<p>Superficie aproximada${partial ? ' de los mostrados' : ''}: <b>${esc(sup)}</b></p>` : ''}
      <p>${zoneLine(z.area)}</p>
      <p>Detección: ${esc(defoDay(z.primera))}${z.ultima !== z.primera ? ' a ' + esc(defoDay(z.ultima)) : ''} · conf. ${esc(confList(z.conf))}</p>
      <p><span class="swatch sq" style="background:${defoAgeColor(z.ultima)}"></span>Antigüedad de la alerta más reciente: ${esc(defoAgeText(z.ultima))}</p>
      ${z.antigua ? '<p class="hint">Alerta anterior a la ventana de actualización del mapa: solo se muestran las del área prioritaria y no se cruzan con focos de calor.</p>' : ''}
      <p>${esc((z.fuentes || []).join(', '))}</p>
      ${z.fuego ? `<p>${esc(priorFireText(z.fuego, z.n))}</p>` : ''}
      <p>Punto central CRTM05: ${esc(crtm(z.crtm05))}</p>
      ${z.asp ? `<p>${esc(z.asp)}</p>` : ''}
      ${vrSlot('deforestacion', z)}
      <p class="links"><a href="${gmaps(z.lat, z.lon)}" target="_blank" rel="noopener">Google Maps</a>
      <a href="https://www.globalforestwatch.org/map/" target="_blank" rel="noopener">Mapa GFW</a>
      ${navButtons('z:' + z.id)}</p>
      <p class="hint">${sup ? esc(SUP.nota(res)) : 'Cada píxel mide ~10-30 m: el número de píxeles orienta sobre el tamaño, no es una superficie exacta.'}</p>
      ${z.fuego ? '<p class="hint">Un foco de calor cercano no prueba que el fuego causara la alerta (puede ser una quema vecina), y su ausencia no la descarta (nubes, humo o un fuego que el satélite no vio).</p>' : ''}`;
  }
  // Tamaño de los cuadros de cada píxel de deforestación según el zoom (solo se dibujan píxel a
  // píxel desde DEFO_ZONE_ZOOM): el tamaño de siempre desde el zoom 13. El área para tocar
  // (HIT_RADIUS) no cambia, así que cada punto se sigue abriendo igual.
  function defoDotStyle(zoom) {
    const z = Number.isFinite(zoom) ? zoom : 8;
    return { radius: Math.max(2, Math.min(6, Math.round((z - 7) * 2) / 2)), weight: z < 11 ? 0.5 : 1 };
  }
  // Al alejar, cientos de zonas con miles de píxeles tapaban el mapa del país (y los focos de
  // calor). Por debajo de este zoom se dibuja un solo cuadro por zona, en su punto central y con
  // un tamaño según los píxeles que pasan los filtros; al tocarlo se abre la ficha de la zona.
  // Desde este zoom (el mismo al que acerca el mapa al tocar un punto) se ve cada píxel.
  // El zoom (M.DEFO_ZONE_ZOOM) y el tamaño de cada cuadro de zona están en mapa.js.
  const { defoModeFor, defoZoneRadius } = M;
  // Borde de los cuadros de deforestación: naranja si hubo un foco de calor previo cerca; si no,
  // blanco sobre las imágenes satelitales (bosque oscuro) y gris oscuro sobre los mapas claros,
  // donde el tono más claro de la antigüedad (más de un año) se perdería con un borde blanco.
  const DEFO_EDGE_SAT = '#ffffff';
  const DEFO_EDGE_CLARO = '#37474f';
  const defoEdge = () => (SAT_BASES.has(prefs.base) ? DEFO_EDGE_SAT : DEFO_EDGE_CLARO);
  let defoDots = [];
  let defoMode = null;
  let defoShownPts = []; // píxeles que pasan los filtros
  let defoShownZones = {}; // id de zona -> píxeles que pasan los filtros
  let defoShownByZone = {}; // id de zona -> lista de esos píxeles (para su superficie)
  function applyDefoZoom() {
    if (defoModeFor(map.getZoom()) !== defoMode) { drawDefo(); return; }
    if (defoMode !== 'pixel' || !defoDots.length) return;
    const st = defoDotStyle(map.getZoom());
    if (defoDots[0].options.radius === st.radius && defoDots[0].options.weight === st.weight) return;
    for (const d of defoDots) d.setStyle(st);
  }
  map.on('zoomend', applyDefoZoom);
  function renderDefo() {
    if (oldDefoWanted() && oldDefoState === 'no') ensureOldDefo();
    const de = DATA ? DATA.deforestacion : null;
    const shown = {};
    const pts = [];
    const byZone = {};
    if (de) {
      for (const p of defoAllPts()) {
        if (!defoPass(p)) continue;
        pts.push(p);
        shown[p.zona] = (shown[p.zona] || 0) + 1;
        (byZone[p.zona] || (byZone[p.zona] = [])).push(p);
      }
    }
    defoShownPts = pts;
    defoShownZones = shown;
    defoShownByZone = byZone;
    drawDefo();
    $('#n-deforestacion').textContent = de ? String(Object.keys(shown).length) : '';
    renderDefoList(shown, pts.length);
  }
  function drawDefo() {
    groups.deforestacion.clearLayers();
    defoDots = [];
    defoMode = defoModeFor(map.getZoom());
    const today = defoToday();
    const edge = defoEdge();
    if (defoMode === 'zona') {
      // Primero las zonas grandes, para que las pequeñas queden encima y se puedan tocar.
      const zonas = Object.keys(defoShownZones).map((id) => zonaById[id]).filter(Boolean)
        .sort((a, b) => defoShownZones[b.id] - defoShownZones[a.id]);
      for (const z of zonas) {
        const nPix = defoShownZones[z.id];
        // El color de la zona es el de su alerta más reciente entre las que se muestran.
        const newest = M.latestDay(defoShownByZone[z.id]) || z.ultima;
        defoDots.push(addPointAlert(groups.deforestacion, [z.lat, z.lon], {
          radius: defoZoneRadius(nPix), color: z.fuego ? PRIOR_FIRE_COLOR : edge, weight: z.fuego ? 2.5 : 1.5,
          fillColor: defoAgeColor(newest, today), fillOpacity: 0.9,
        }, () => zonaPopup(z, nPix, defoArea(defoShownByZone[z.id])), 'square'));
      }
      // Píxeles sin zona conocida (no debería pasar): se dibujan solos para no perderlos.
      for (const p of defoShownPts) if (!zonaById[p.zona]) defoDots.push(drawDefoPixel(p, defoDotStyle(map.getZoom()), today, edge));
      return;
    }
    const dotStyle = defoDotStyle(map.getZoom());
    // Primero los más viejos, para que los recientes queden encima.
    const order = defoShownPts.slice().sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
    for (const p of order) defoDots.push(drawDefoPixel(p, dotStyle, today, edge));
  }
  // Al cambiar el mapa de fondo cambia el borde de los cuadros (blanco o gris oscuro).
  function restyleDefoEdges() {
    try {
      const edge = defoEdge();
      for (const d of defoDots) if (d.options.color !== PRIOR_FIRE_COLOR) d.setStyle({ color: edge });
    } catch (err) { /* todavía no hay cuadros */ }
  }
  function drawDefoPixel(p, dotStyle, today, edge) {
    return addPointAlert(groups.deforestacion, [p.lat, p.lon], {
      radius: dotStyle.radius, color: hasPriorFire(p) ? PRIOR_FIRE_COLOR : (edge || defoEdge()),
      weight: hasPriorFire(p) ? dotStyle.weight + 1 : dotStyle.weight,
      fillColor: defoAgeColor(p.fecha, today), fillOpacity: 0.9,
    }, () => {
      const z = zonaById[p.zona];
      return `${prioFlag(p.area)}<h4>🌳 Alerta de deforestación</h4>
        <p>Fecha de detección: <b>${esc(defoDay(p.fecha))}</b> · conf. ${esc(CONF_ES[p.conf] || p.conf || 's/d')}</p>
        <p><span class="swatch sq" style="background:${defoAgeColor(p.fecha)}"></span>Antigüedad: ${esc(defoAgeText(p.fecha))}</p>
        <p>${esc(p.fuente)}</p>
        ${SUP.textoPixel(p, defoPixelM()) ? `<p>Superficie del píxel: ${esc(SUP.textoPixel(p, defoPixelM()))}</p>` : ''}
        ${hasPriorFire(p) ? `<p>🔥 Foco de calor previo a ${esc(String(p.fuego))} m de este píxel${z && z.fuego ? ` (${esc(z.fuego.sensores.join(', '))}, ${esc(fmtDay(z.fuego.primera))}${z.fuego.ultima !== z.fuego.primera ? ' a ' + esc(fmtDay(z.fuego.ultima)) : ''} en la zona)` : ''}: probable perturbación por fuego.</p>` : ''}
        <p>${zoneLine(p.area)}</p>
        <p>Lat/Lon: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</p>
        ${z ? `<p>Zona de ${cnt(z.n, 'píxel', 'píxeles')}${esc(haSuffix(defoArea(zoneAllPts(z.id))))}: centro CRTM05 ${esc(crtm(z.crtm05))}. ${esc(z.asp || '')}</p>` : ''}
        ${vrSlot('deforestacion', z || { lat: p.lat, lon: p.lon, ultima: p.fecha, area: p.area })}
        <p class="links"><a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a>
        ${navButtonsFor({
          kind: 'defo', lat: p.lat, lon: p.lon, when: p.fecha, productos: [],
          titulo: 'Alerta de deforestación (píxel)', lugar: (z && z.asp) || areaName(p.area),
          detalle: `Detección: ${fmtDay(p.fecha)} · conf. ${CONF_ES[p.conf] || p.conf || 's/d'}`, crtm: '',
        })}</p>`;
    }, 'square');
  }
  function renderDefoList(shown, nPoints) {
    const list = $('#defo-list');
    list.innerHTML = '';
    const de = DATA ? DATA.deforestacion : null;
    const summary = $('#defo-summary');
    const st = DATA && DATA.fuentes && DATA.fuentes.gfw;
    if (!de || (st && st.estado === 'desactivada')) {
      summary.textContent = st && st.estado === 'desactivada'
        ? `Global Forest Watch desactivado: ${st.detalle}.` : 'Sin datos de deforestación.';
      return;
    }
    let zonas = de.zonas.concat(oldDefo().zonas).filter((z) => shown[z.id]);
    const prio = (z) => (areaById[z.area] ? areaById[z.area].prioridad : 99);
    const last = (z) => Date.parse((z.ultima || '1970-01-01') + 'T00:00:00Z');
    if (prefs.defoSort === 'nivel') zonas.sort((a, b) => prio(a) - prio(b) || last(b) - last(a));
    else if (prefs.defoSort === 'tamano') zonas.sort((a, b) => (shown[b.id] || 0) - (shown[a.id] || 0));
    else zonas.sort((a, b) => last(b) - last(a));
    const cf = de.cruce_fuego;
    const nFire = zonas.filter((z) => z.fuego).length;
    const totalHa = haShort(defoArea(defoShownPts));
    const oldN = oldDefo().puntos.length;
    summary.textContent = `${cnt(zonas.length, 'zona', 'zonas')}, ${cnt(nPoints, 'píxel', 'píxeles')}${totalHa ? ` (${totalHa})` : ''} con los filtros actuales` +
      ` (de ${de.puntos.length} en ${cnt(de.dias, 'día', 'días')}${oldN ? ` y ${oldN} anteriores del área prioritaria` : ''})${de.truncado ? ' · lista recortada' : ''}.` +
      (cf && cf.activo ? ` ${cnt(nFire, 'zona', 'zonas')} con focos de calor previos cerca` +
        (cf.historial_desde ? ` (focos guardados desde el ${fmtDay(cf.historial_desde)})` : '') + '.' : '');
    if (!zonas.length) { list.innerHTML = '<li class="empty">No hay alertas con los filtros actuales.</li>'; return; }
    const more = zonas.length > MAX_CARDS;
    zonas = zonas.slice(0, MAX_CARDS);
    const frag = document.createDocumentFragment();
    for (const z of zonas) {
      const li = document.createElement('li');
      li.className = cardClass(z.area);
      const zArea = defoArea(defoShownByZone[z.id]);
      li.innerHTML = `${prioFlag(z.area)}<h3>${levelBadge(z.area)} ${cnt(shown[z.id], 'píxel', 'píxeles')}${shown[z.id] !== z.n ? ` <small class="muted">de ${z.n}</small>` : ''}${esc(haSuffix(zArea))}</h3>
        <p>Detección: ${esc(defoDay(z.primera))}${z.ultima !== z.primera ? ' a ' + esc(defoDay(z.ultima)) : ''} · conf. ${esc(confList(z.conf))}</p>
        <p><span class="swatch sq" style="background:${defoAgeColor(z.ultima)}"></span>${esc(defoAgeText(z.ultima))}</p>
        <p>${esc(z.asp || areaName(z.area))}</p>
        ${z.fuego ? `<p>${esc(priorFireText(z.fuego, z.n))}</p>` : ''}
        <p class="muted">CRTM05 ${esc(crtm(z.crtm05))} · ${esc((z.fuentes || []).join(', '))}</p>
        ${vrSlot('deforestacion', z)}
        <div class="actions"><button type="button" data-go="1">Ver en el mapa</button>
          <a href="${gmaps(z.lat, z.lon)}" target="_blank" rel="noopener">Google Maps</a>
          ${navButtons('z:' + z.id)}</div>`;
      li.querySelector('[data-go]').addEventListener('click', () => flyTo(z.lat, z.lon, zonaPopup(z, shown[z.id], zArea)));
      bindNav(li);
      frag.appendChild(li);
    }
    if (more) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = `Se muestran ${MAX_CARDS} zonas; use los filtros para acotar.`;
      frag.appendChild(li);
    }
    list.appendChild(frag);    vrFillSlots(list);
  }

  // ------------------------------------------------------------------ riesgo
  function riskClass(v) {
    let idx = -1;
    riskLevels.forEach(([, thr], i) => { if (v >= thr) idx = i; });
    return idx; // -1 = por debajo del umbral más bajo
  }
  function riskColor(idx) {
    if (idx < 0) return RISK_LOW;
    const offset = RISK_COLORS.length - riskLevels.length;
    return RISK_COLORS[Math.max(0, offset + idx)];
  }
  const riskName = (idx) => (idx < 0 ? 'por debajo del umbral' : riskLevels[idx][0]);

  // Índice elegido en la pestaña Riesgo: valor, clase, color y escala.
  const riskInfo = () => (DATA && DATA.riesgo && DATA.riesgo.indices) || {};
  function indexAvailable(key) {
    if (key === 'ffwi') return true;
    if (key === 'cbi') return !!(riskInfo().cbi);
    if (key === 'fwi') return !!(riskInfo().fwi && riskInfo().fwi.activo);
    return false;
  }
  function currentIndex() {
    return indexAvailable(prefs.riskIndex) ? prefs.riskIndex : 'ffwi';
  }
  function hourSlot(hour) {
    const hours = riskInfo().horas || [6, 12, 18];
    return hours.indexOf(Number(hour));
  }
  // v = valores de un punto en un día (ver forestalert/sources/fireweather.py, map_payload)
  function indexValue(v, key, hour) {
    if (!v) return null;
    const h = hour === undefined ? prefs.riskHour : hour;
    if (key === 'fwi') return v[7] ? v[7][5] : null;
    const col = key === 'cbi' ? 1 : 0;
    if (h === 'max' || h === undefined || h === null) {
      const x = key === 'cbi' ? v[5] : v[0];
      return x === undefined ? null : x;
    }
    const slot = hourSlot(h);
    const row = v[6] && slot >= 0 ? v[6][slot] : null;
    return row && row[col] !== undefined ? row[col] : null;
  }
  // Clases del índice: [[nombre, mínimo], ...] de menor a mayor.
  function indexClasses(key) {
    if (key === 'ffwi') return [['por debajo', 0]].concat(riskLevels);
    const info = riskInfo()[key];
    return info && info.clases ? info.clases : [];
  }
  function classIndex(value, classes) {
    if (value === null || value === undefined) return -1;
    let idx = 0;
    classes.forEach(([, lo], i) => { if (value >= lo) idx = i; });
    return idx;
  }
  // Texto negro o blanco, el que más contraste dé sobre ese fondo (WCAG 2.x).
  function textOn(hex) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#fff';
    const n = parseInt(m[1], 16);
    const lin = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    const L = 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
    const DARK_L = 0.0116; // #1d1d1d
    return (L + 0.05) / (DARK_L + 0.05) >= 1.05 / (L + 0.05) ? '#1d1d1d' : '#fff';
  }
  function classColor(key, idx, n) {
    if (idx < 0) return '#b0bec5';
    if (key === 'ffwi') return riskColor(idx - 1);
    const pos = n <= 1 ? 0 : Math.round((idx * (CLASS_COLORS.length - 1)) / (n - 1));
    return CLASS_COLORS[pos];
  }
  function classLabel(key, value) {
    const cls = indexClasses(key);
    const i = classIndex(value, cls);
    return i < 0 ? 'sin dato' : cls[i][0];
  }
  function hoursHtml(v) {
    const hours = riskInfo().horas || [6, 12, 18];
    if (!v || !v[6]) return '';
    const cells = hours.map((h, i) => {
      const row = v[6][i] || [null, null];
      return `<td>${esc(HOUR_LABEL[h] || h + ':00')}</td><td>${esc(num(row[0], 0))}</td><td>${esc(num(row[1], 0))}</td>`;
    });
    return `<table class="table mini"><thead><tr><th>Hora</th><th>FFWI</th><th>CBI</th></tr></thead>
      <tbody>${cells.map((c) => `<tr>${c}</tr>`).join('')}</tbody></table>`;
  }
  function fwiHtml(v) {
    const f = v && v[7];
    const fw = riskInfo().fwi;
    if (!f) {
      return fw && fw.activo ? `<p class="hint">FWI canadiense: sin dato${fw.error ? ' (' + esc(fw.error) + ')' : ''}.</p>` : '';
    }
    return `<p><b>FWI canadiense ${esc(num(f[5]))}</b> (${esc(classLabel('fwi', f[5]))}, clases EFFIS)</p>
      <p class="hint">FFMC ${esc(num(f[0]))} · DMC ${esc(num(f[1]))} · DC ${esc(num(f[2]))} · ISI ${esc(num(f[3]))} · BUI ${esc(num(f[4]))}</p>`;
  }
  // ---- extensión de la categoría de riesgo (riesgozona.js)
  // Al abrir la ficha de una celda de riesgo, de un aviso ⚠ o de un punto de la lista de mayor
  // riesgo, se dibuja con línea discontinua la zona contigua con esa categoría o una más alta
  // (o la misma, si es la más baja). Desaparece al cerrar la ficha o la ventana.
  let extentLayer = null;
  let extentCache = new Map();
  function clearRiskExtent() {
    if (extentLayer) { map.removeLayer(extentLayer); extentLayer = null; }
  }
  // Extensión para el punto `pi` de DATA.riesgo.puntos en el día `day`, con el índice y la hora
  // dados (los de la pestaña Riesgo, o FFWI máximo para los avisos). null si no hay nada que dibujar.
  function riskExtent(pi, day, key, hour) {
    const Z = window.ForestAlertRiesgoZona;
    const r = DATA && DATA.riesgo;
    if (!Z || !r || !r.puntos[pi]) return null;
    const k = `${pi}|${day}|${key}|${hour}`;
    if (extentCache.has(k)) return extentCache.get(k);
    const classes = indexClasses(key);
    let ext = null;
    try {
      ext = Z.extent({
        puntos: r.puntos, origen: pi,
        clase: (p) => {
          const x = indexValue(p.d[day], key, hour);
          return x === null || x === undefined ? null : classIndex(x, classes);
        },
      });
    } catch (e) { ext = null; }
    if (ext) {
      ext.key = key;
      ext.nombre = classes[ext.clase] ? classes[ext.clase][0] : '';
      ext.lados = [...new Set(r.puntos.map((p) => Number(p.km)).filter((x) => x > 0))].sort((a, b) => a - b);
    }
    extentCache.set(k, ext);
    return ext;
  }
  function extentLine(ext) {
    if (!ext) return '';
    const name = ext.key === 'ffwi' && ext.clase === 0 ? 'riesgo por debajo del umbral' : String(ext.nombre || '').toUpperCase();
    const what = ext.modo === 'igual' ? `zona contigua con la misma categoría (${name})` : `zona contigua con ${name} o más`;
    const km2 = ext.km2 >= 100 ? Math.round(ext.km2 / 10) * 10 : Math.round(ext.km2);
    const lados = ext.lados.length ? ext.lados.map((x) => num(x, 0)).join(' y ') + ' km' : '';
    return `<p class="hint">Línea discontinua: ${esc(what)}, unos ${esc(num(km2, 0))} km². Sigue los cuadros del pronóstico`
      + `${lados ? ` (${esc(lados)} de lado)` : ''}: es aproximada, no un límite real del riesgo.</p>`;
  }
  function drawRiskExtent(ext) {
    clearRiskExtent();
    if (!ext || !ext.segmentos.length) return;
    const base = { renderer, interactive: false, bubblingMouseEvents: false, lineCap: 'butt' };
    extentLayer = L.layerGroup([
      L.polyline(ext.segmentos, Object.assign({}, base, { color: '#ffffff', weight: 6, opacity: 0.9 })),
      L.polyline(ext.segmentos, Object.assign({}, base, { color: '#0d47a1', weight: 3, opacity: 1, dashArray: '8 6' })),
    ]).addTo(map);
  }
  // Índice del punto de rejilla en (lat, lon): los avisos traen las coordenadas de su punto (quizá
  // redondeadas), así que se toma el más cercano a menos de 0,01° (~1 km; la rejilla más fina es de 5 km).
  function riskPointIndex(lat, lon) {
    const r = DATA && DATA.riesgo;
    if (!r) return -1;
    let best = -1;
    let bestD = 0.01 * 0.01;
    r.puntos.forEach((p, i) => {
      const d = (p.lat - lat) ** 2 + (p.lon - lon) ** 2;
      if (d <= bestD) { bestD = d; best = i; }
    });
    return best;
  }
  // Extensión del FFWI máximo (el índice de los avisos) para un aviso de riesgo.
  function alertExtent(a) {
    const r = DATA && DATA.riesgo;
    if (!r) return null;
    const pi = riskPointIndex(a.lat, a.lon);
    const day = r.dias.indexOf(a.fecha);
    return pi < 0 || day < 0 ? null : riskExtent(pi, day, 'ffwi', 'max');
  }

  function riskPopup(p, v, day, ext) {
    const idx = riskClass(v[0]);
    const near = fromUser(p.lat, p.lon);
    return `${prioFlag(p.area)}<h4>⚠️ Riesgo ${histDay ? 'del día' : 'pronosticado'} · ${esc(fmtDay(day || DATA.riesgo.dias[prefs.riskDay], true))}</h4>
      <p>FFWI máx.: <b>${esc(num(v[0]))}</b> (${esc(riskName(idx))}) a las ${esc(fmtTime(v[1]))}</p>
      <p>Temp. ${esc(num(v[2]))} °C · Humedad ${esc(num(v[3], 0))} % · Viento ${esc(num(v[4], 0))} km/h</p>
      ${v[5] !== undefined && v[5] !== null ? `<p>Chandler máx.: <b>${esc(num(v[5]))}</b> (${esc(classLabel('cbi', v[5]))})</p>` : ''}
      ${hoursHtml(v)}
      ${fwiHtml(v)}
      <p>${zoneLine(p.area)}</p>
      <p>Punto de pronóstico CRTM05: ${esc(crtm(p.crtm05))} (celda de ${esc(num(p.km, 0))} km)${near ? ' · ' + esc(near) : ''}</p>
      ${extentLine(ext)}
      <p class="links"><a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a></p>
      <p class="hint">Los avisos usan el FFWI (Fosberg). Chandler y FWI son de referencia, con clases no calibradas para Costa Rica. Ninguno indica que haya fuego.</p>`;
  }
  function renderRiskControls() {
    const sel = $('#risk-index');
    const hourSel = $('#risk-hour');
    if (!sel || !hourSel) return;
    sel.innerHTML = Object.entries(RISK_INDEX).filter(([k]) => indexAvailable(k))
      .map(([k, d]) => `<option value="${k}">${esc(d.name)}</option>`).join('');
    sel.value = currentIndex();
    const key = currentIndex();
    const hours = key === 'fwi' ? [] : ['max'].concat(riskInfo().horas || [6, 12, 18]);
    hourSel.innerHTML = key === 'fwi'
      ? '<option value="max">mediodía (diario)</option>'
      : hours.map((h) => `<option value="${h}">${esc(HOUR_LABEL[h] || h + ':00')}</option>`).join('');
    hourSel.disabled = key === 'fwi';
    hourSel.value = key === 'fwi' ? 'max' : String(prefs.riskHour);
    if (hourSel.selectedIndex < 0) { hourSel.value = 'max'; prefs.riskHour = 'max'; }
    const note = $('#risk-index-note');
    if (note) {
      const fw = riskInfo().fwi;
      note.textContent = RISK_INDEX[key].note + (key === 'fwi' && fw && fw.error ? ` Aviso: ${fw.error}.` : '')
        + (key === 'fwi' && fw && fw.nota ? ` (${fw.nota}).` : '');
    }
  }
  function renderRisk() {
    groups.riesgo.clearLayers();
    clearRiskExtent();
    extentCache = new Map();
    const r = DATA && DATA.riesgo;
    const info = $('#risk-info');
    const days = $('#risk-days');
    days.innerHTML = '';
    $('#risk-levels').innerHTML = '';
    $('#risk-list').innerHTML = '';
    if (!r) { info.textContent = 'El pronóstico de riesgo está desactivado en config.yaml.'; return; }
    riskLevels = Object.entries(r.umbrales || {}).sort((a, b) => a[1] - b[1]);
    renderRiskControls();
    if (!r.puntos.length) {
      info.textContent = histDay ? 'No hay valores de riesgo guardados para este día.'
        : `Sin pronóstico disponible${r.error ? ': ' + r.error : ''}.`;
      return;
    }
    if (prefs.riskDay >= r.dias.length) prefs.riskDay = 0;
    const day = prefs.riskDay;
    const key = currentIndex();
    const hour = key === 'fwi' ? 'max' : prefs.riskHour;
    const classes = indexClasses(key);
    const valOf = (p, i) => indexValue(p.d[i], key, hour);
    info.textContent = histDay
      ? `Valores del ${fmtDay(histDay, true)} (registro del día, no un pronóstico). ${r.puntos.length} puntos de rejilla.`
      : `Pronóstico Open-Meteo obtenido ${ago(r.pronostico_utc)} (${fmtDateTime(r.pronostico_utc)}). ` +
        `${r.puntos.length} puntos de rejilla. Se avisan los ${r.dias_alerta} primeros días (marcados), con el FFWI.` +
        (r.error ? ` Aviso: ${r.error}.` : '');

    // Selector de días con el máximo nacional del índice elegido
    const allVals = r.puntos.flatMap((p) => p.d.map((v, i) => valOf(p, i))).filter((x) => x !== null && x !== undefined);
    const top = classes.length ? classes[classes.length - 1][1] * 1.25 : 100;
    const maxScale = Math.max(top || 1, ...allVals);
    r.dias.forEach((d, i) => {
      const vals = r.puntos.map((p) => valOf(p, i)).filter((x) => x !== null && x !== undefined);
      const mx = vals.length ? Math.max(...vals) : null;
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-pressed', String(i === day));
      if (i < r.dias_alerta && !histDay) b.classList.add('watched');
      const cls = mx === null ? 'sin datos' : classLabel(key, mx);
      b.title = mx === null ? 'sin datos' : `${RISK_INDEX[key].short} máx. ${num(mx)} (${cls})`;
      b.setAttribute('aria-label', `${weekdayDay(d)}: ${b.title}`);
      const h = mx === null ? 0 : Math.max(4, Math.round((mx / maxScale) * 100));
      b.innerHTML = `<span>${esc(weekdayDay(d))}</span>
        <span class="bar"><span style="height:${h}%;background:${classColor(key, classIndex(mx, classes), classes.length)}"></span></span>
        <small>${mx === null ? '—' : esc(num(mx, 0))}</small><small class="cls">${esc(mx === null ? '' : cls)}</small>`;
      b.addEventListener('click', () => { prefs.riskDay = i; savePrefs(); renderRisk(); renderLegend(); });
      days.appendChild(b);
    });

    // Celdas del mapa
    r.puntos.forEach((p, pi) => {
      const v = p.d[day];
      if (!v) return;
      const x = valOf(p, day);
      const ci = classIndex(x, classes);
      const dlat = p.km / 111.32 / 2;
      const dlon = p.km / (111.32 * Math.cos((p.lat * Math.PI) / 180)) / 2;
      const low = ci <= 0;
      const cell = L.rectangle([[p.lat - dlat, p.lon - dlon], [p.lat + dlat, p.lon + dlon]], {
        renderer, stroke: false, fillColor: classColor(key, ci, classes.length), fillOpacity: low ? 0.18 : 0.5,
        bubblingMouseEvents: false,
      });
      if (!isPhone()) {
        cell.bindTooltip(`${esc(RISK_INDEX[key].short)} ${esc(num(x))} · ${esc(classLabel(key, x))}`, { sticky: true });
      }
      const ext = () => riskExtent(pi, day, key, hour);
      bindAlert(cell, () => riskPopup(p, v, r.dias[day], ext()), () => drawRiskExtent(ext()));
      cell.addTo(groups.riesgo);
    });

    // Resumen por área: máximo y puntos por clase (de la segunda clase en adelante)
    const shownClasses = classes.slice(1);
    const rows = DATA.areas.map((a) => {
      const vals = r.puntos.filter((p) => p.area === a.id && p.d[day]).map((p) => valOf(p, day))
        .filter((x) => x !== null && x !== undefined);
      const counts = shownClasses.map(([, thr]) => vals.filter((x) => x >= thr).length);
      const mx = vals.length ? Math.max(...vals) : null;
      return `<tr><td>${a.nivel ? badgeFor(a.nivel) : esc(a.id)}</td>
        <td>${mx === null ? '—' : `${esc(num(mx))} <small>${esc(classLabel(key, mx))}</small>`}</td>${counts.map((c) => `<td>${c}</td>`).join('')}<td>${vals.length}</td></tr>`;
    });
    $('#risk-levels').innerHTML = `<caption class="hint">${esc(RISK_INDEX[key].name)} · ${esc(key === 'fwi' ? 'mediodía' : HOUR_LABEL[hour] || hour)}</caption>
      <thead><tr><th>Prioridad</th><th>Máx.</th>${shownClasses
      .map(([name, thr]) => `<th>≥ ${esc(name)} (${esc(num(thr, thr % 1 ? 1 : 0))})</th>`).join('')}<th>Puntos</th></tr></thead>
      <tbody>${rows.join('')}</tbody>`;

    // Puntos con mayor valor del índice elegido
    const ranked = r.puntos.filter((p) => valOf(p, day) !== null && valOf(p, day) !== undefined)
      .sort((a, b) => valOf(b, day) - valOf(a, day)).slice(0, 10);
    const list = $('#risk-list');
    for (const p of ranked) {
      const v = p.d[day];
      const x = valOf(p, day);
      const near = fromUser(p.lat, p.lon);
      const li = document.createElement('li');
      li.className = cardClass(p.area);
      li.innerHTML = `${prioFlag(p.area)}<h3>${levelBadge(p.area)} ${esc(RISK_INDEX[key].short)} ${esc(num(x))}
          ${(() => { const bg = classColor(key, classIndex(x, classes), classes.length); return `<span class="badge cls" style="background:${bg};color:${textOn(bg)}">${esc(classLabel(key, x))}</span>`; })()}</h3>
        <p>FFWI máx. ${esc(num(v[0]))} a las ${esc(fmtTime(v[1]))} · ${esc(num(v[2]))} °C · ${esc(num(v[3], 0))} % · ${esc(num(v[4], 0))} km/h</p>
        <p class="muted">CRTM05 ${esc(crtm(p.crtm05))} · ${esc(areaName(p.area))}${near ? ' · ' + esc(near) : ''}</p>
        <div class="actions"><button type="button" data-go="1">Ver en el mapa</button>
          <a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a></div>`;
      const pi = r.puntos.indexOf(p);
      li.querySelector('[data-go]').addEventListener('click', () => {
        const ext = riskExtent(pi, day, key, hour);
        flyTo(p.lat, p.lon, riskPopup(p, v, r.dias[day], ext), 11, undefined, () => drawRiskExtent(ext));
      });
      list.appendChild(li);
    }
  }

  // ------------------------------------------------------- alertas activas
  // "Activa" = lo que cumple los criterios de aviso de los ajustes, dentro de la
  // ventana publicada: focos de incendio con alguna detección de los últimos
  // dias_mapa días con confianza y FRP mínimos; zonas de deforestación de los
  // últimos dias_revision días (ya filtradas por confianza al generarse); días de
  // riesgo pronosticado que superan el umbral. Respeta el filtro de niveles.
  let activeItems = [];
  const riskBadge = (name) => {
    const idx = riskLevels.findIndex(([n]) => n === name);
    return `<span class="badge ${idx === riskLevels.length - 1 ? 'muy-alto' : 'alto'}">${esc(String(name).toUpperCase())}</span>`;
  };
  // ¿Envía mensajes esta área para esta fuente? (fuente asignada y nivel no silenciado)
  function areaNotifies(areaId, source) {
    const a = areaById[areaId];
    return !!a && a.avisa !== false && (a.fuentes || []).includes(source);
  }
  // Los incendios se avisan por FIRMS, GOES-19 o Sentinel-3 (cualquiera de las fuentes del área).
  function fireNotifies(areaId) {
    return areaNotifies(areaId, 'firms') || areaNotifies(areaId, 'goes') || areaNotifies(areaId, 'sentinel3');
  }
  const NO_MSG = ' · no envía mensajes (ajustes)';
  function alertFirePass(p) {
    const aj = DATA.ajustes.incendios;
    if (!levelOn(p.area)) return false;
    if (p.conf && CONF_RANK[p.conf] !== undefined && CONF_RANK[p.conf] < CONF_RANK[aj.confianza_minima]) return false;
    if (aj.frp_minimo > 0 && (p.frp === null || p.frp === undefined || p.frp < aj.frp_minimo)) return false;
    return true;
  }
  function riskAlertPopup(list) {
    const a0 = list[0];
    return `${prioFlag(a0.area)}<h4>⚠️ Aviso de riesgo de incendio</h4>
      <p>${zoneLine(a0.area)}</p>
      ${list.map((a) => `<p>${riskBadge(a.nivel)} <b>${esc(fmtDay(a.fecha, true))}</b>: FFWI máx. ${esc(num(a.ffwi))}
        a las ${esc(fmtTime(a.hora))} · ${esc(num(a.temp_c))} °C · ${esc(num(a.rh, 0))} % · ${esc(num(a.viento_kmh, 0))} km/h
        · ${a.puntos_riesgo} de ${cnt(a.puntos_total, 'punto', 'puntos')} en riesgo</p>`).join('')}
      <p>Punto con el valor máximo, CRTM05: ${esc(crtm(a0.crtm05))}</p>
      ${a0.asp ? `<p>${esc(a0.asp)}</p>` : ''}
      ${a0.avisa ? '' : '<p class="hint">Este nivel no envía mensajes de riesgo (ajustes).</p>'}
      ${extentLine(alertExtent(a0))}
      <p class="links"><a href="${gmaps(a0.lat, a0.lon)}" target="_blank" rel="noopener">Google Maps</a></p>
      <p class="hint">Índice meteorológico de Fosberg: condiciones favorables a la propagación, no un incendio.</p>`;
  }
  function riskAlerts() {
    const r = DATA && DATA.riesgo;
    return r && r.alertas ? r.alertas.filter((a) => levelOn(a.area)) : [];
  }
  function renderRiskAlerts() {
    groups.alertas_riesgo.clearLayers();
    // Un marcador por punto (varios días del mismo punto van juntos).
    const byPoint = new Map();
    for (const a of riskAlerts()) {
      const k = `${a.area}|${a.lat}|${a.lon}`;
      if (!byPoint.has(k)) byPoint.set(k, []);
      byPoint.get(k).push(a);
    }
    for (const list of byPoint.values()) {
      list.sort((x, y) => x.fecha.localeCompare(y.fecha));
      const worst = Math.max(...list.map((a) => riskClass(a.ffwi)));
      const icon = L.divIcon({
        className: 'risk-pin-wrap', iconSize: [44, 44], iconAnchor: [22, 22],
        // Rombo (no círculo como los focos ni cuadro como la deforestación) con ⚠.
        html: `<div class="risk-pin" style="background:${riskColor(worst)};${list[0].avisa ? '' : 'opacity:.7;'}"><span>⚠</span></div>`,
      });
      const pin = L.marker([list[0].lat, list[0].lon], { icon, keyboard: true, title: 'Aviso de riesgo', zIndexOffset: 500 });
      bindAlert(pin, () => riskAlertPopup(list), () => drawRiskExtent(alertExtent(list[0])));
      pin.addTo(groups.alertas_riesgo);
    }
    renderRayoRisk();
  }
  // ------------------------------------------ rayos en zonas de riesgo alto
  // Celdas de rayos de GOES-19 GLM de las últimas horas dentro del área prioritaria (o a ≤ 5 km de
  // su límite) donde el pronóstico de riesgo (FFWI) llega a ALTO o más hoy o mañana
  // (rayosriesgo.js). Es una advertencia para mirar la zona, no un incendio. Solo con los datos en
  // vivo: el archivo de días pasados no guarda rayos. No envía mensajes: solo se ve en el mapa.
  const RAYO_RISK_MARGIN_KM = 5;
  let rayoRiskMemo = null;
  function prioAreaIds() {
    return new Set((AREAS_GEO ? AREAS_GEO.features : []).filter((f) => f.geometry && f.properties.prioridad === 1)
      .map((f) => f.properties.id));
  }
  function rayoRiskList() {
    const RR = window.ForestAlertRayosRiesgo;
    const C = window.ForestAlertCercano;
    const r = DATA && DATA.riesgo;
    const ray = DATA && DATA.rayos;
    if (!RR || !C || histDay || !r || !ray || !Array.isArray(ray.celdas) || !r.puntos.length || !AREAS_GEO) return [];
    if (rayoRiskMemo && rayoRiskMemo.data === DATA) return rayoRiskMemo.list;
    const ids = prioAreaIds();
    const polys = [];
    for (const f of AREAS_GEO.features) if (f.geometry && ids.has(f.properties.id)) polys.push(...C.polygonsOf(f.geometry));
    const levels = Object.entries(r.umbrales || {}).sort((a, b) => a[1] - b[1]);
    // Hoy y mañana en la zona horaria de los datos (si el pronóstico es de ayer, sus días siguientes).
    const today = localDate(new Date().toISOString());
    const dias = r.dias.map((d, i) => [d, i]).filter(([d]) => d >= today).slice(0, 2).map(([, i]) => i);
    let list = [];
    if (polys.length && levels.length && dias.length) {
      list = RR.evaluate({
        celdas: ray.celdas, puntos: r.puntos, geometria: { type: 'MultiPolygon', coordinates: polys },
        umbralAlto: levels[0][1], umbralMuyAlto: levels.length > 1 ? levels[levels.length - 1][1] : undefined,
        margenKm: RAYO_RISK_MARGIN_KM, dias,
      });
      const alto = levels[0][0];
      const muy = levels[levels.length - 1][0];
      const area = [...ids][0];
      for (const x of list) { x.nivelNombre = x.nivel === 'MUY ALTO' ? muy : alto; x.area = area; }
    }
    rayoRiskMemo = { data: DATA, list };
    return list;
  }
  function rayoRiskPopup(x) {
    const r = DATA.riesgo;
    const ray = DATA.rayos;
    const km = Math.round((ray.celda_grados || 0.05) * 111);
    const day = r.dias[x.dia];
    const dayTxt = day === localDate(new Date().toISOString()) ? 'hoy (horas que quedan)' : fmtDay(day, true);
    return `${prioFlag(x.area)}<h4>⚡ Rayos con riesgo ${riskBadge(x.nivelNombre)}</h4>
      <p><b>${esc(cnt(x.n, 'rayo', 'rayos'))}</b> (GOES-19 GLM) en las últimas ${esc(num(ray.horas, 0))} h en una celda de unos ${esc(String(km))} km,
        ${x.km > 0 ? `a ${esc(fmtKm(x.km))} del área prioritaria` : 'dentro del área prioritaria'}.</p>
      ${x.ultima ? `<p>El último, en la hora que empieza el ${esc(fmtDateTime(x.ultima))}</p>` : ''}
      <p>Riesgo pronosticado ${esc(dayTxt)}: FFWI máx. <b>${esc(num(x.ffwi))}</b>${x.hora ? ` a las ${esc(fmtTime(x.hora))}` : ''},
        en el punto de pronóstico más cercano (celda de ${esc(num(x.punto.km, 0))} km).</p>
      <p class="hint">No es un incendio. Un rayo sobre vegetación seca puede encender un fuego que aparezca horas o días después:
        conviene revisar la zona y los focos de calor de los próximos días. El GLM cuenta todos los rayos (también los de
        dentro de las nubes, sin distinguir los que tocan tierra), detecta en promedio un 75 % y ubica con un error típico de
        3,7 km; el riesgo es un pronóstico, no lo medido. Este aviso solo se ve en el mapa: no envía mensajes.</p>
      <p class="links"><a href="${gmaps(x.lat, x.lon)}" target="_blank" rel="noopener">Google Maps</a></p>`;
  }
  // Marcadores en la capa de avisos de riesgo: rombo con ⚡ del color del nivel de riesgo.
  function renderRayoRisk() {
    const list = rayoRiskList();
    for (const x of list.slice().reverse()) {
      const idx = riskLevels.findIndex(([n]) => n === x.nivelNombre);
      const icon = L.divIcon({
        className: 'risk-pin-wrap', iconSize: [44, 44], iconAnchor: [22, 22],
        html: `<div class="risk-pin rayo" style="background:${riskColor(idx)}"><span>⚡</span></div>`,
      });
      const pin = L.marker([x.lat, x.lon], { icon, keyboard: true, title: 'Rayos con riesgo alto', zIndexOffset: 600 });
      bindAlert(pin, () => rayoRiskPopup(x));
      pin.addTo(groups.alertas_riesgo);
    }
  }

  function renderActive() {
    renderPrioBox();
    activeItems = [];
    const list = $('#act-list');
    list.innerHTML = '';
    if (!DATA) {
      $('#act-summary').textContent = 'Sin datos.';
      return;
    }
    const prio = (areaId) => (areaById[areaId] ? areaById[areaId].prioridad : 99);
    const counts = { fire: 0, defo: 0, risk: 0 };

    const fireShown = {};
    for (const p of DATA.incendios.puntos) {
      if (alertFirePass(p) && fireOnMain(p)) fireShown[p.foco] = (fireShown[p.foco] || 0) + 1;
    }
    for (const f of DATA.incendios.focos) {
      if (!fireShown[f.id]) continue;
      counts.fire += 1;
      activeItems.push({
        type: 'fire', area: f.area, prio: prio(f.area), t: Date.parse(f.ultima), lat: f.lat, lon: f.lon, when: f.ultima, nav: 'f:' + f.id,
        noNotify: !fireNotifies(f.area),
        popup: () => focoPopup(f, fireShown[f.id]),
        html: `${prioFlag(f.area)}<h3><span class="type">🔥</span> ${levelBadge(f.area)} Incendio: ${cnt(fireShown[f.id], 'detección', 'detecciones')}
            · FRP máx. ${esc(num(f.frp_max))} MW</h3>
          ${userPos ? `<p class="near">📍 ${esc(fromUser(f.lat, f.lon))}</p>` : ''}
          <p>Última: ${esc(fmtDateTime(f.ultima))} (${esc(ago(f.ultima))}) · conf. ${esc(confList(f.conf))}</p>
          <p>${esc(f.asp || areaName(f.area))}</p>
          <p class="muted">CRTM05 ${esc(crtm(f.crtm05))}${fireNotifies(f.area) ? '' : NO_MSG}</p>${focoVerifyHtml(f, (p) => alertFirePass(p) && fireOnMain(p))}`,
      });
    }
    const defoShown = {};
    const defoShownPtsByZone = {};
    for (const p of DATA.deforestacion.puntos) {
      if (!levelOn(p.area)) continue;
      defoShown[p.zona] = (defoShown[p.zona] || 0) + 1;
      (defoShownPtsByZone[p.zona] || (defoShownPtsByZone[p.zona] = [])).push(p);
    }
    for (const z of DATA.deforestacion.zonas) {
      if (!defoShown[z.id]) continue;
      const zArea = defoArea(defoShownPtsByZone[z.id]);
      counts.defo += 1;
      activeItems.push({
        type: 'defo', area: z.area, prio: prio(z.area), t: Date.parse((z.ultima || '1970-01-01') + 'T12:00:00Z'), lat: z.lat, lon: z.lon, nav: 'z:' + z.id,
        noNotify: !areaNotifies(z.area, 'gfw'),
        popup: () => zonaPopup(z, defoShown[z.id], zArea),
        html: `${prioFlag(z.area)}<h3><span class="type">🌳</span> ${levelBadge(z.area)} Deforestación: ${cnt(defoShown[z.id], 'píxel', 'píxeles')}${esc(haSuffix(zArea))}</h3>
          <p>Detección: ${esc(fmtDay(z.primera))}${z.ultima !== z.primera ? ' a ' + esc(fmtDay(z.ultima)) : ''} · conf. ${esc(confList(z.conf))}</p>
          <p>${esc(z.asp || areaName(z.area))}</p>
          <p class="muted">CRTM05 ${esc(crtm(z.crtm05))}${areaNotifies(z.area, 'gfw') ? '' : NO_MSG}</p>`,
      });
    }
    for (const a of riskAlerts()) {
      counts.risk += 1;
      activeItems.push({
        type: 'risk', area: a.area, prio: prio(a.area), t: Date.parse(a.hora), lat: a.lat, lon: a.lon, noNotify: !a.avisa,
        popup: () => riskAlertPopup([a]),
        html: `${prioFlag(a.area)}<h3><span class="type">⚠️</span> ${levelBadge(a.area)} Riesgo ${riskBadge(a.nivel)} · ${esc(fmtDay(a.fecha, true))}</h3>
          <p>FFWI máx. ${esc(num(a.ffwi))} a las ${esc(fmtTime(a.hora))} · ${esc(num(a.temp_c))} °C · ${esc(num(a.rh, 0))} % ·
            ${esc(num(a.viento_kmh, 0))} km/h · ${a.puntos_riesgo} de ${cnt(a.puntos_total, 'punto', 'puntos')}</p>
          <p>${esc(a.asp || areaName(a.area))}</p>
          <p class="muted">CRTM05 ${esc(crtm(a.crtm05))}${a.avisa ? '' : NO_MSG}</p>`,
        onShow: () => drawRiskExtent(alertExtent(a)),
      });
    }
    // Rayos en zonas de riesgo alto: una tarjeta para todas las celdas (el área prioritaria es
    // pequeña); «Ver en el mapa» lleva a la celda principal (la de más riesgo y más rayos).
    const rr = window.ForestAlertRayosRiesgo;
    const rayoList = rayoRiskList().filter((x) => levelOn(x.area));
    const rs = rr && rayoList.length ? rr.summarize(rayoList) : null;
    if (rs) {
      const x = rs.principal;
      counts.risk += 1;
      activeItems.push({
        type: 'risk', area: x.area, prio: prio(x.area), t: Date.parse(rs.ultima || DATA.generado), lat: x.lat, lon: x.lon,
        noNotify: true,
        popup: () => rayoRiskPopup(x),
        html: `${prioFlag(x.area)}<h3><span class="type">⚡</span> ${levelBadge(x.area)} Rayos con riesgo ${riskBadge(x.nivelNombre)}</h3>
          <p>${esc(cnt(rs.rayos, 'rayo', 'rayos'))} en ${esc(cnt(rs.celdas, 'celda', 'celdas'))} en las últimas ${esc(num(DATA.rayos.horas, 0))} h
            ${rs.ultima ? `· último ${esc(fmtWhen(rs.ultima))}` : ''} · FFWI máx. ${esc(num(rs.ffwi))} hoy o mañana</p>
          <p>${esc(areaName(x.area))} (o a ≤ ${RAYO_RISK_MARGIN_KM} km)</p>
          <p class="muted">No es un incendio: revisar la zona los próximos días · no envía mensajes</p>`,
      });
    }

    const total = counts.fire + counts.defo + counts.risk;
    $('#n-activas').textContent = histDay ? '' : String(total);
    $('#act-n-fire').textContent = String(counts.fire);
    $('#act-n-defo').textContent = String(counts.defo);
    $('#act-n-risk').textContent = String(counts.risk);
    const gfwOff = DATA.fuentes && DATA.fuentes.gfw && DATA.fuentes.gfw.estado === 'desactivada';
    const riskOff = !DATA.riesgo || !DATA.riesgo.puntos.length;
    $('#act-summary').textContent = histDay
      ? `Día pasado (${fmtDay(histDay, true)}): ${cnt(counts.fire, 'foco', 'focos')} que ${counts.fire === 1 ? 'cumple' : 'cumplen'} los criterios de aviso.`
      : total
        ? `${cnt(counts.fire, 'foco de incendio', 'focos de incendio')}, ${cnt(counts.risk, 'aviso', 'avisos')} de riesgo y ${cnt(counts.defo, 'zona', 'zonas')} de deforestación (${cnt(total, 'alerta activa', 'alertas activas')}).`
        : 'No hay alertas activas.';
    const aj = DATA.ajustes;
    if (histDay) {
      $('#act-criteria').textContent = 'Está consultando el archivo: estos focos no son alertas activas. '
        + 'Vuelva a «Hoy (en vivo)» en el selector de fecha para ver las alertas de ahora.';
    } else $('#act-criteria').textContent =
      `Activas: focos de incendio ${DATA.incendios.dias === 1 ? 'del último día' : `de los últimos ${DATA.incendios.dias} días`} con confianza ≥ ${CONF_ES[aj.incendios.confianza_minima]}` +
      `${aj.incendios.frp_minimo > 0 ? ` y FRP ≥ ${num(aj.incendios.frp_minimo)} MW` : ''}; ` +
      (gfwOff ? 'deforestación no disponible (falta GFW_API_KEY); '
        : `deforestación de los últimos ${DATA.deforestacion.dias} días con confianza ≥ ${CONF_ES[aj.deforestacion.confianza_minima]}; `) +
      (riskOff ? 'riesgo sin pronóstico disponible. '
        : `días de los próximos ${DATA.riesgo.dias_alerta} con riesgo pronosticado ≥ ${riskLevels.length ? riskLevels[0][0] : ''}. `) +
      'Se aplica el filtro de niveles de la pestaña Mapa; los demás filtros del mapa no afectan a esta lista. ' +
      'Borde discontinuo: alerta que se muestra pero no envía mensajes según los ajustes.'
      + (verifyApi()
        ? ' Los focos verificados como falsa alarma u otro fuego no salen en esta lista: están en sus propias capas, apagadas hasta que se enciendan en la Leyenda.'
        : '');

    // Por defecto, los incendios primero (mapa.js: compareActive).
    const shown = activeItems.filter((it) => prefs.actTypes[it.type] !== false);
    shown.sort(M.compareActive(prefs.actSort));
    if (!shown.length) {
      list.innerHTML = `<li class="empty">${total ? 'Ningún tipo seleccionado tiene alertas.' : 'No hay alertas activas con los ajustes actuales.'}</li>`;
      return;
    }
    const frag = document.createDocumentFragment();
    for (const it of shown.slice(0, MAX_CARDS * 2)) {
      const li = document.createElement('li');
      li.className = cardClass(it.area, it.noNotify);
      li.innerHTML = it.html + `<div class="actions"><button type="button" data-go="1">Ver en el mapa</button>
        <a href="${gmaps(it.lat, it.lon)}" target="_blank" rel="noopener">Google Maps</a>
        ${it.type === 'fire' ? shareButtons(it.lat, it.lon, it.when) : ''} ${it.nav ? navButtons(it.nav) : ''}</div>`;
      li.querySelector('[data-go]').addEventListener('click', () => flyTo(it.lat, it.lon, it.popup(), it.type === 'risk' ? 11 : 13, it.type === 'risk' ? 27 : undefined, it.onShow));
      bindVerifyButton(li);
      bindShare(li);
      bindNav(li);
      frag.appendChild(li);
    }
    if (shown.length > MAX_CARDS * 2) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = `Se muestran ${MAX_CARDS * 2} de ${shown.length}; use los filtros de tipo o de nivel.`;
      frag.appendChild(li);
    }
    list.appendChild(frag);
  }
  function fitActive() {
    const pts = activeItems.filter((it) => prefs.actTypes[it.type] !== false).map((it) => [it.lat, it.lon]);
    // Que se vean las capas de las alertas.
    let changed = false;
    for (const [type, key] of [['fire', 'incendios'], ['defo', 'deforestacion'], ['risk', 'alertas_riesgo']]) {
      if (prefs.actTypes[type] !== false && !prefs.capas[key]) { prefs.capas[key] = true; changed = true; }
    }
    if (changed) { savePrefs(); renderOverlayControls(); restack(); }
    map.closePopup();
    closeDetail();
    if (isPhone()) setSheet('collapsed', false);
    if (!pts.length) return;
    const pad = mapFitPadding();
    if (pts.length === 1) {
      map.flyTo(pts[0], 12, { duration: 0.8 });
      if (isPhone()) scheduleNudge(L.latLng(pts[0]));
    } else {
      map.flyToBounds(L.latLngBounds(pts), Object.assign({ maxZoom: 12, duration: 0.8 }, pad));
    }
  }

  // ------------------------------------------------------------- compartir
  // Enlace estable (no depende de la publicación): #foco=lat,lon,fecha
  function shareUrl(lat, lon, when) {
    const base = location.origin + location.pathname;
    return `${base}#foco=${Number(lat).toFixed(5)},${Number(lon).toFixed(5)}${when ? ',' + encodeURIComponent(when) : ''}`;
  }
  function nearestFoco(lat, lon, maxKm) {
    if (!DATA || !DATA.incendios) return null;
    let best = null;
    let bestKm = Infinity;
    for (const f of DATA.incendios.focos) {
      const d = distanceKm(lat, lon, f.lat, f.lon);
      if (d < bestKm) { best = f; bestKm = d; }
    }
    return best && bestKm <= (maxKm || 1) ? best : null;
  }
  function shareText(lat, lon, when) {
    const f = nearestFoco(lat, lon, 0.5);
    const origins = f && f.productos && f.productos.length ? [...new Set(f.productos.map(fireOrigin))] : ['NASA FIRMS'];
    const lines = [`🔥 Foco de calor (${origins.join(' y ')}) · ForestAlert`];
    if (when) lines.push(`Detección: ${fmtDateTime(when)} (hora de ${tz()})`);
    if (f) lines.push(`${cnt(f.n, 'detección', 'detecciones')} · FRP máx. ${num(f.frp_max)} MW · ${f.asp || areaName(f.area)}`);
    if (f && f.crtm05) lines.push(`CRTM05: ${crtm(f.crtm05)}`);
    lines.push(`Lat/Lon: ${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)}`);
    lines.push(`Google Maps: ${gmaps(Number(lat), Number(lon))}`);
    lines.push(`Ver en el mapa: ${shareUrl(lat, lon, when)}`);
    lines.push('Un foco de calor puede ser una quema agrícola, industria o un falso positivo: verificar.');
    return lines.join('\n');
  }
  function shareButtons(lat, lon, when) {
    return `<button type="button" class="share-btn" data-share="${esc(`${Number(lat).toFixed(5)},${Number(lon).toFixed(5)},${when || ''}`)}">Compartir</button>`;
  }
  function bindShare(root) {
    if (!root) return;
    for (const btn of root.querySelectorAll('[data-share]')) {
      if (btn._shareBound) continue;
      btn._shareBound = true;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const [lat, lon, ...rest] = btn.getAttribute('data-share').split(',');
        shareFoco(Number(lat), Number(lon), rest.join(',') || null);
      });
    }
  }
  async function shareFoco(lat, lon, when) {
    const text = shareText(lat, lon, when);
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Foco de calor · ForestAlert', text });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    openShareSheet(text);
  }
  function openShareSheet(text) {
    const modal = $('#share-modal');
    if (!modal) return;
    $('#share-text').value = text;
    $('#share-wa').href = `https://wa.me/?text=${encodeURIComponent(text)}`;
    $('#share-msg').textContent = '';
    modal.hidden = false;
    $('#share-copy').focus();
  }
  function closeShareSheet() {
    const modal = $('#share-modal');
    if (modal) modal.hidden = true;
  }
  function parseShareHash() {
    const m = /^#foco=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(.+))?$/.exec(location.hash || '');
    if (!m) return null;
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null;
    let when = m[3] ? decodeURIComponent(m[3]) : null;
    if (when && Number.isNaN(Date.parse(when))) when = null;
    return { lat, lon, when };
  }
  function localDate(iso) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit' })
        .format(new Date(iso));
    } catch (e) { return String(iso).slice(0, 10); }
  }
  async function handleSharedFoco() {
    if (!pendingShare || !DATA) return;
    const share = pendingShare;
    pendingShare = null;
    if (!prefs.capas.incendios) { prefs.capas.incendios = true; savePrefs(); renderOverlayControls(); restack(); }
    const f = nearestFoco(share.lat, share.lon, 1);
    if (f) {
      flyTo(f.lat, f.lon, focoPopup(f), 13);
      return;
    }
    const day = share.when ? localDate(share.when) : null;
    if (!share.triedHistory && day && day !== histDay && HIST_INDEX && (HIST_INDEX.dias || []).some((d) => d.fecha === day)) {
      await setHistDay(day);
      pendingShare = Object.assign({}, share, { triedHistory: true });
      await handleSharedFoco();
      return;
    }
    const html = `<h4>🔥 Foco compartido</h4><p>${share.when ? esc(fmtDateTime(share.when)) : 'Sin fecha'}</p>
      <p>Ya no está en el periodo del mapa: se muestra su posición.</p>
      <p>Lat/Lon: ${share.lat.toFixed(5)}, ${share.lon.toFixed(5)}</p>
      <p class="links"><a href="${gmaps(share.lat, share.lon)}" target="_blank" rel="noopener">Google Maps</a>
      ${navButtonsFor({
        kind: 'fire', lat: share.lat, lon: share.lon, when: share.when || null, productos: [],
        titulo: 'Foco compartido', lugar: '', detalle: share.when ? fmtDateTime(share.when) : 'Sin fecha', crtm: '',
      })}</p>`;
    L.circleMarker([share.lat, share.lon], { radius: 9, color: '#000', weight: 2, fillColor: HIST_FIRE_COLOR, fillOpacity: 0.9 })
      .addTo(map);
    flyTo(share.lat, share.lon, html, 12);
    toast('El foco compartido ya no está en el periodo del mapa.');
  }

  // -------------------------------------------------- navegación con brújula
  // Pantalla con una flecha hacia el foco o la zona elegida, el azimut (norte geográfico) y la
  // distancia en línea recta, que se actualizan con el GPS y la brújula del teléfono. Los cálculos
  // puros (declinación WMM2025, rumbo desde los eventos de orientación, GPX) están en
  // navegacion.js. Mientras se navega, la pantalla se mantiene encendida si el navegador lo
  // permite: con la pantalla apagada el navegador deja de dar la posición.
  const NAV = {
    dest: null, fix: null, watch: null, timer: null, wake: null, wakeTried: false, evName: null,
    samples: [], heading: null, headingAt: 0, spread: null, accuracy: null, denied: false,
    decl: null, arrived: false, started: 0, layers: null, lastText: '', gpsError: '',
  };
  const navLib = () => window.ForestAlertNav || null;
  function navButtons(key) {
    if (!navLib()) return '';
    return `<button type="button" class="share-btn" data-nav="${esc(key)}">🧭 Navegar</button>`
      + `<button type="button" class="share-btn" data-gpx="${esc(key)}" aria-label="Descargar GPX para Garmin o Avenza">GPX (Garmin)</button>`;
  }
  // Los puntos sueltos no tienen id estable entre actualizaciones: su destino se guarda al
  // abrir la ventana y el botón lo nombra con una llave «s:n».
  const NAV_SNAP = new Map();
  let navSnapSeq = 0;
  function navButtonsFor(dest) {
    if (!navLib() || !dest) return '';
    navSnapSeq += 1;
    const key = 's:' + navSnapSeq;
    NAV_SNAP.set(key, Object.assign({}, dest, { key }));
    while (NAV_SNAP.size > 300) NAV_SNAP.delete(NAV_SNAP.keys().next().value);
    return navButtons(key);
  }
  function navDest(key) {
    if (String(key).startsWith('s:')) return NAV_SNAP.get(String(key)) || null;
    const [t, id] = String(key).split(':');
    if (t === 'f' && focoById[id]) {
      const f = focoById[id];
      return {
        key, kind: 'fire', lat: f.lat, lon: f.lon, when: f.ultima, productos: f.productos || [],
        titulo: `Foco de calor: ${cnt(f.n, 'detección', 'detecciones')}`,
        lugar: f.asp || areaName(f.area),
        detalle: `Última: ${fmtDateTime(f.ultima)} · FRP máx. ${num(f.frp_max)} MW · conf. ${confList(f.conf)}`,
        crtm: f.crtm05 ? crtm(f.crtm05) : '',
      };
    }
    if (t === 'z' && zonaById[id]) {
      const z = zonaById[id];
      return {
        key, kind: 'defo', lat: z.lat, lon: z.lon, when: z.ultima, productos: [],
        titulo: `Deforestación: ${cnt(z.n, 'píxel', 'píxeles')}${haSuffix(defoArea(zoneAllPts(z.id)))}`,
        lugar: z.asp || areaName(z.area),
        detalle: `Detección: ${defoDay(z.primera)}${z.ultima !== z.primera ? ' a ' + defoDay(z.ultima) : ''} · conf. ${confList(z.conf)}`,
        crtm: z.crtm05 ? crtm(z.crtm05) : '',
      };
    }
    return null;
  }
  function bindNav(root) {
    if (!root) return;
    for (const btn of root.querySelectorAll('[data-nav], [data-gpx]')) {
      if (btn._navBound) continue;
      btn._navBound = true;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = btn.getAttribute('data-nav') || btn.getAttribute('data-gpx');
        const dest = navDest(key);
        if (!dest) { toast('Ese punto ya no está en los datos actuales.'); return; }
        if (btn.hasAttribute('data-nav')) startNav(dest);
        else downloadGpx(dest);
      });
    }
  }

  // GPX del destino. Chrome no deja compartir archivos .gpx (solo imágenes, PDF, texto…), así
  // que se descarga; si algún navegador sí lo permite, se ofrece compartir.
  async function downloadGpx(dest) {
    const nav = navLib();
    if (!nav) return;
    const name = nav.waypointName(dest.kind, dest.when);
    const desc = [dest.titulo, dest.lugar, dest.detalle, dest.crtm ? `CRTM05 ${dest.crtm}` : '',
      'ForestAlert: herramienta de apoyo, no oficial. Verificar en campo.'].filter(Boolean).join(' · ');
    const text = nav.gpx([{
      lat: dest.lat, lon: dest.lon, name, desc, cmt: dest.lugar, time: dest.when,
      sym: dest.kind === 'defo' ? 'Flag, Green' : 'Flag, Red',
    }], `ForestAlert · ${dest.titulo}`);
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
    const fname = `forestalert-${dest.kind === 'defo' ? 'deforestacion' : 'foco'}-${stamp}.gpx`;
    const blob = new Blob([text], { type: 'application/gpx+xml' });
    try {
      const file = new File([blob], fname, { type: 'application/gpx+xml' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: `ForestAlert · ${dest.titulo}` });
        return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`GPX descargado (${fname}). Ábralo con Garmin Explore para pasarlo al GPS, o con Avenza.`);
  }

  function screenAngle() {
    try {
      if (screen.orientation && typeof screen.orientation.angle === 'number') return screen.orientation.angle;
    } catch (e) { /* sin API */ }
    return typeof window.orientation === 'number' ? window.orientation : 0;
  }
  function onNavOrientation(e) {
    const nav = navLib();
    if (!NAV.dest || !nav) return;
    const h = nav.headingFromEvent(e, screenAngle());
    if (!h) return;
    const now = performance.now();
    const trueHeading = nav.normDeg(h.heading + (NAV.decl ? NAV.decl.d : 0));
    NAV.samples.push({ t: now, deg: trueHeading });
    while (NAV.samples.length && now - NAV.samples[0].t > 400) NAV.samples.shift();
    // Media de los últimos 0,4 s (suaviza el temblor) y su dispersión: girar el teléfono con
    // normalidad la deja por debajo de ~15°; saltos mayores en tan poco tiempo son interferencia.
    const stats = nav.circularStats(NAV.samples.map((s) => s.deg));
    NAV.heading = stats.mean;
    NAV.spread = NAV.samples.length >= 5 ? stats.spread : null;
    NAV.accuracy = h.accuracy;
    NAV.headingAt = now;
    drawNavArrow();
  }
  function compassActive() {
    return NAV.heading !== null && performance.now() - NAV.headingAt < 3000;
  }
  function navGeometry() {
    if (!NAV.dest || !NAV.fix) return null;
    const nav = navLib();
    const km = distanceKm(NAV.fix.lat, NAV.fix.lon, NAV.dest.lat, NAV.dest.lon);
    const bearing = bearingDeg(NAV.fix.lat, NAV.fix.lon, NAV.dest.lat, NAV.dest.lon);
    const radius = nav.arrivalRadiusM(NAV.dest, NAV.fix.acc);
    return { km, m: km * 1000, bearing, radius };
  }
  function drawNavArrow() {
    const arrow = $('#nav-arrow');
    const g = navGeometry();
    if (!arrow) return;
    if (!g) { arrow.style.opacity = '0.25'; arrow.style.transform = 'rotate(0deg)'; return; }
    // Con brújula: la flecha gira respecto al borde superior del teléfono. Sin brújula: respecto al norte.
    const rot = compassActive() ? navLib().relativeTurn(g.bearing, NAV.heading) : g.bearing;
    arrow.style.opacity = NAV.arrived ? '0.35' : '1';
    arrow.style.transform = `rotate(${rot.toFixed(1)}deg)`;
    arrow.classList.toggle('north-up', !compassActive());
  }
  function setText(sel, text) {
    const el = $(sel);
    if (el && el.textContent !== text) el.textContent = text;
  }
  function renderNav() {
    if (!NAV.dest) return;
    const nav = navLib();
    const g = navGeometry();
    const fix = NAV.fix;
    const ageS = fix ? Math.round((Date.now() - fix.t) / 1000) : null;
    if (g) {
      const inside = g.m <= g.radius;
      if (inside && !NAV.arrived && navigator.vibrate) { try { navigator.vibrate([150, 80, 150]); } catch (e) { /* sin vibración */ } }
      NAV.arrived = inside || (NAV.arrived && g.m <= g.radius * 1.2); // margen para no parpadear en el borde
    }
    const pad3 = (d) => String(Math.round(d) % 360).padStart(3, '0');
    setText('#nav-az', g ? `${pad3(g.bearing)}° (${compass(g.bearing)})` : '—');
    setText('#nav-dist', g ? `${fmtKm(g.km)} en línea recta` : '—');
    let gps;
    if (!fix) gps = NAV.gpsError || 'buscando señal GPS…';
    else gps = `±${Math.round(fix.acc || 0)} m · hace ${ageS} s${ageS > 30 ? ' (sin posición reciente)' : ''}`;
    setText('#nav-gps', gps);
    // Si llegan lecturas, la brújula funciona aunque el navegador haya contestado otra cosa al permiso.
    let comp;
    if (compassActive()) {
      comp = (NAV.accuracy !== null && NAV.accuracy > 25) || (NAV.spread !== null && NAV.spread > 20)
        ? 'inestable: aléjese de metales o vehículos y mueva el teléfono en forma de 8'
        : `activa${NAV.accuracy !== null ? ` (±${Math.round(NAV.accuracy)}°)` : ''}`;
    } else if (NAV.denied) comp = 'sin permiso: use el azimut con una brújula';
    else comp = performance.now() - NAV.started < 3000 ? 'esperando lectura…' : 'no disponible en este teléfono o navegador';
    setText('#nav-compass', comp);
    const decl = NAV.decl;
    setText('#nav-decl', decl ? `Azimut y flecha respecto al norte geográfico; la brújula se corrige con la declinación magnética de ${num(Math.abs(decl.d), 1)}° ${decl.d < 0 ? 'al oeste' : 'al este'} (${decl.model}${decl.valid ? '' : ', fuera de su vigencia'}).` : '');
    let turn;
    if (!g) turn = fix ? '' : 'Esperando la posición…';
    else if (NAV.arrived) {
      turn = NAV.dest.kind === 'fire'
        ? `Está en la zona del foco (unos ${Math.round(g.radius)} m). El fuego puede estar en cualquier punto de ella: busque humo o calor alrededor.`
        : `Está en la zona de deforestación (unos ${Math.round(g.radius)} m).`;
    } else if (compassActive()) turn = nav.turnText(nav.relativeTurn(g.bearing, NAV.heading));
    else turn = 'Sin brújula: la flecha marca el azimut respecto al norte. Oriente el teléfono con una brújula o con el GPS Garmin.';
    setText('#nav-turn', turn);
    const chip = g ? `${fmtKm(g.km)} · ${pad3(g.bearing)}°${NAV.arrived ? ' · en la zona' : ''}` : 'buscando GPS…';
    setText('#nav-chip-text', chip);
    let screenNote = '';
    if (NAV.wake) screenNote = 'La pantalla se mantiene encendida mientras navega.';
    else if (NAV.wakeTried) screenNote = 'No se puede mantener la pantalla encendida: no bloquee el teléfono, porque el navegador deja de dar la posición.';
    setText('#nav-screen', screenNote);
    drawNavArrow();
    drawNavMap(g);
  }
  function drawNavMap(g) {
    if (!NAV.dest) return;
    if (!NAV.layers) {
      NAV.layers = {
        group: L.layerGroup().addTo(map),
        zone: L.circle([NAV.dest.lat, NAV.dest.lon], {
          radius: 190, color: '#c62828', weight: 2, dashArray: '6 6', fillColor: '#c62828', fillOpacity: 0.08, interactive: false,
        }),
        target: L.circleMarker([NAV.dest.lat, NAV.dest.lon], {
          radius: 7, color: '#7f0000', weight: 3, fillColor: '#ff5252', fillOpacity: 1, interactive: false,
        }),
        line: L.polyline([], { color: '#0d47a1', weight: 3, dashArray: '8 6', interactive: false }),
        acc: L.circle([0, 0], { radius: 0, color: '#1565c0', weight: 1, fillColor: '#42a5f5', fillOpacity: 0.15, interactive: false }),
        me: L.circleMarker([0, 0], { radius: 8, color: '#0d47a1', weight: 3, fillColor: '#42a5f5', fillOpacity: 1, interactive: false }),
      };
      NAV.layers.zone.addTo(NAV.layers.group);
      NAV.layers.target.addTo(NAV.layers.group);
    }
    const L_ = NAV.layers;
    if (g) L_.zone.setRadius(g.radius);
    if (NAV.fix) {
      const me = [NAV.fix.lat, NAV.fix.lon];
      L_.line.setLatLngs([me, [NAV.dest.lat, NAV.dest.lon]]);
      L_.acc.setLatLng(me).setRadius(NAV.fix.acc || 0);
      L_.me.setLatLng(me);
      if (!L_.group.hasLayer(L_.line)) L_.line.addTo(L_.group);
      // Con «Mi ubicación» encendida ya hay un punto azul (con su propio GPS, la misma posición):
      // la navegación no dibuja otro encima. Si no, dibuja el suyo.
      const ownDot = !(LOC.watch !== null && LOC.marker && map.hasLayer(LOC.marker));
      for (const l of [L_.acc, L_.me]) {
        if (ownDot && !L_.group.hasLayer(l)) l.addTo(L_.group);
        else if (!ownDot && L_.group.hasLayer(l)) L_.group.removeLayer(l);
      }
    }
  }
  async function keepScreenOn() {
    if (!NAV.dest || NAV.wake || document.visibilityState !== 'visible') return;
    NAV.wakeTried = true;
    try {
      if (!('wakeLock' in navigator)) return;
      NAV.wake = await navigator.wakeLock.request('screen');
      NAV.wake.addEventListener('release', () => { NAV.wake = null; renderNav(); });
    } catch (e) { NAV.wake = null; }
    renderNav();
  }
  function openNavPanel() {
    $('#nav-chip').hidden = true;
    $('#nav-modal').hidden = false;
    document.body.classList.add('v-lock');
    renderNav();
  }
  function minimizeNav() {
    $('#nav-modal').hidden = true;
    document.body.classList.remove('v-lock');
    $('#nav-chip').hidden = false;
    if (NAV.fix) {
      // Margen arriba para el aviso de navegación y la cabecera.
      map.fitBounds(L.latLngBounds([[NAV.fix.lat, NAV.fix.lon], [NAV.dest.lat, NAV.dest.lon]]),
        { maxZoom: 16, paddingTopLeft: [40, 90], paddingBottomRight: [40, 40] });
    } else map.setView([NAV.dest.lat, NAV.dest.lon], Math.max(map.getZoom(), 13));
    if (isPhone()) setSheet('collapsed');
  }
  async function startNav(dest) {
    const nav = navLib();
    if (!nav) return;
    // El permiso de orientación de iPhone hay que pedirlo dentro del toque, antes de esperar nada.
    let permission = null;
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      permission = DeviceOrientationEvent.requestPermission().catch(() => 'denied');
    }
    stopNav(true);
    closeDetail();
    Object.assign(NAV, {
      dest, fix: null, samples: [], heading: null, headingAt: 0, spread: null, accuracy: null, denied: false,
      decl: nav.declination(dest.lat, dest.lon, new Date()), arrived: false, started: performance.now(),
      layers: null, gpsError: '', wakeTried: false,
    });
    setText('#nav-title-dest', dest.titulo);
    setText('#nav-place', [dest.lugar, dest.crtm ? `CRTM05 ${dest.crtm}` : ''].filter(Boolean).join(' · '));
    setText('#nav-detail', dest.detalle);
    openNavPanel();
    // Con «Mi ubicación» encendida y una lectura de hace menos de 10 s, la navegación arranca con
    // ella en vez de esperar la primera lectura de su propio GPS (que puede tardar).
    if (LOC.fix && Date.now() - LOC.fix.t < 10000) NAV.fix = Object.assign({}, LOC.fix);
    if (navigator.geolocation) {
      NAV.watch = navigator.geolocation.watchPosition((pos) => {
        NAV.fix = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy || null, t: Date.now() };
        NAV.gpsError = '';
        userPos = { lat: NAV.fix.lat, lon: NAV.fix.lon, acc: NAV.fix.acc, t: NAV.fix.t };
        renderNav();
      }, (err) => {
        NAV.gpsError = {
          1: 'sin permiso de ubicación: actívelo en los ajustes del navegador',
          2: 'sin señal GPS: busque un lugar más abierto',
          3: 'buscando señal GPS…',
        }[err.code] || 'no se pudo obtener la ubicación';
        renderNav();
      }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
    } else NAV.gpsError = 'este navegador no da la ubicación';
    NAV.evName = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(NAV.evName, onNavOrientation);
    NAV.timer = setInterval(renderNav, 250);
    keepScreenOn();
    if (permission) {
      const r = await permission;
      if (NAV.dest === dest && r !== 'granted') { NAV.denied = true; renderNav(); }
    }
    renderNav();
  }
  function stopNav(silent) {
    if (NAV.watch !== null && navigator.geolocation) navigator.geolocation.clearWatch(NAV.watch);
    if (NAV.evName) window.removeEventListener(NAV.evName, onNavOrientation);
    clearInterval(NAV.timer);
    if (NAV.wake) { try { NAV.wake.release(); } catch (e) { /* ya liberado */ } }
    if (NAV.layers) map.removeLayer(NAV.layers.group);
    Object.assign(NAV, { dest: null, watch: null, timer: null, wake: null, evName: null, layers: null });
    const modal = $('#nav-modal');
    if (modal && !modal.hidden) { modal.hidden = true; document.body.classList.remove('v-lock'); }
    const chip = $('#nav-chip');
    if (chip) chip.hidden = true;
    if (!silent) toast('Navegación detenida.');
  }
  function setupNav() {
    const modal = $('#nav-modal');
    if (!modal) return;
    modal.addEventListener('click', (e) => {
      if (e.target.closest('[data-nav-min]')) minimizeNav();
      else if (e.target.closest('[data-nav-stop]')) stopNav();
      else if (e.target.closest('[data-nav-gpx]') && NAV.dest) downloadGpx(NAV.dest);
    });
    $('#nav-chip').addEventListener('click', (e) => {
      if (e.target.closest('[data-nav-stop]')) stopNav();
      else if (e.target.closest('[data-nav-open]')) openNavPanel();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepScreenOn(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && NAV.dest && !$('#nav-modal').hidden) minimizeNav();
    });
  }

  // ------------------------------------------------------------ cerca de mí
  function renderNearRing() {
    if (nearRing) { map.removeLayer(nearRing); nearRing = null; }
    if (!userPos || prefs.firesSort !== 'distancia' || !(prefs.nearKm > 0)) return;
    nearRing = L.circle([userPos.lat, userPos.lon], {
      radius: prefs.nearKm * 1000, color: '#0d47a1', weight: 2, dashArray: '6 6', fill: false, interactive: false,
    }).addTo(map);
  }
  function showNear(fit) {
    prefs.firesSort = 'distancia';
    savePrefs();
    $('#fires-sort').value = 'distancia';
    selectTab('incendios', { expand: true });
    renderFires();
    if (!fit || !userPos) return;
    if (isPhone() && sheetSnap === 'collapsed') setSheet('half');
    if (nearRing) map.flyToBounds(nearRing.getBounds(), Object.assign({ duration: 0.8 }, mapFitPadding()));
    else map.flyTo([userPos.lat, userPos.lon], 11, { duration: 0.8 });
  }
  function onNearClick(btn) {
    if (userPos && Date.now() - userPos.t < 5 * 60 * 1000) { showNear(true); return; }
    locateUser(btn, () => showNear(true));
  }

  // ------------------------------------------------------------- historial
  let liveRiskDay = 0;
  async function loadHistIndex() {
    try {
      HIST_INDEX = await fetchJson('data/historial/indice.json');
    } catch (e) {
      HIST_INDEX = null;
    }
    renderDayControls();
  }
  function renderDayControls() {
    const today = LIVE ? localDate(LIVE.generado) : null;
    const opts = [['', 'Hoy (en vivo)']];
    for (const d of (HIST_INDEX && HIST_INDEX.dias) || []) {
      if (d.fecha === today) continue;
      const extra = [];
      if (d.focos) extra.push(cnt(d.focos, 'foco', 'focos'));
      // El índice de los avisos (Fosberg); el FWI y el CBI del día se ven al abrirlo.
      if (d.ffwi_max !== null && d.ffwi_max !== undefined) extra.push(`FFWI máx. ${num(d.ffwi_max, 0)}`);
      opts.push([d.fecha, `${fmtDay(d.fecha, true)}${extra.length ? ' · ' + extra.join(' · ') : ''}`]);
    }
    for (const sel of $$('.day-select')) {
      fillSelect(sel, opts, histDay || '');
      if (sel.value !== (histDay || '')) sel.value = '';
      sel.disabled = opts.length <= 1;
      const hint = sel.closest('.day-box') && sel.closest('.day-box').querySelector('.day-hint');
      if (hint) {
        hint.textContent = opts.length <= 1
          ? 'Todavía no hay días guardados: el archivo se llena con cada actualización.'
          : `Se guardan ${HIST_INDEX.retencion_dias || ''} días: focos detectados y riesgo de cada día.`;
      }
    }
  }
  function buildHistData(snap, day) {
    const live = LIVE;
    const inc = snap.incendios || { puntos: [], focos: [] };
    const r = snap.riesgo;
    const focos = (inc.focos || []).map((f, i) => Object.assign({ id: i, productos: [] }, f));
    return Object.assign({}, live, {
      generado: snap.actualizado || live.generado,
      incendios: { dias: 1, focos, puntos: inc.puntos || [], truncado: false },
      deforestacion: { dias: live.deforestacion.dias, zonas: [], puntos: [] },
      riesgo: live.riesgo ? Object.assign({}, live.riesgo, {
        dias: [day],
        dias_alerta: 0,
        error: null,
        alertas: [],
        umbrales: (r && r.umbrales) || live.riesgo.umbrales,
        pronostico_utc: r ? r.pronostico_utc : null,
        puntos: r ? (r.puntos || []).map((x) => ({ lat: x.lat, lon: x.lon, km: x.km, area: x.area, crtm05: x.crtm05, d: [x.v] })) : [],
      }) : null,
    });
  }
  async function setHistDay(day) {
    if (!LIVE) return;
    if (!day) { leaveHist(); return; }
    let snap;
    try {
      snap = await fetchJson(`data/historial/${encodeURIComponent(day)}.json`);
    } catch (e) {
      toast('No se pudo cargar ese día del archivo.');
      renderDayControls();
      return;
    }
    if (!histDay) liveRiskDay = prefs.riskDay;
    histDay = day;
    DATA = buildHistData(snap, day);
    prefs.riskDay = 0;
    map.closePopup();
    closeDetail();
    indexData();
    renderFilterControls();
    renderData();
    renderDayControls();
    if (BASEMAPS[prefs.base] && BASEMAPS[prefs.base].daily) setBase(prefs.base);
  }
  function leaveHist() {
    if (!histDay) return;
    histDay = null;
    DATA = LIVE;
    prefs.riskDay = liveRiskDay || 0;
    savePrefs();
    map.closePopup();
    closeDetail();
    indexData();
    renderFilterControls();
    renderData();
    renderDayControls();
    if (BASEMAPS[prefs.base] && BASEMAPS[prefs.base].daily) setBase(prefs.base);
  }

  // -------------------------------------------------------------- descargas
  function renderDownloads() {
    const live = LIVE || DATA;
    const d = live && live.descargas && live.descargas.archivos;
    for (const box of $$('.downloads')) {
      const parts = [];
      if (d) {
        parts.push(`Focos del mapa (${live.descargas.focos}): <a href="${esc(d.csv)}" download>CSV</a>
          · <a href="${esc(d.geojson)}" download>GeoJSON</a> · <a href="${esc(d.kml)}" download>KML</a>`);
      }
      if (histDay) parts.push(`Día consultado: <a href="data/historial/${esc(histDay)}.json" download>JSON del ${esc(fmtDay(histDay))}</a>`);
      box.innerHTML = parts.join('<br>');
      box.hidden = !parts.length;
    }
  }

  // ---------------------------------------------------------- capas fijas
  function cssVar(name, fallback) {
    try {
      return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
    } catch (e) { return fallback; }
  }
  function drawFondo() {
    fondoLayer.clearLayers();
    if (!AREAS_GEO) return;
    const land = AREAS_GEO.features.filter((f) => f.geometry && f.properties.nivel === 'BAJA' && !f.properties.recuadro);
    if (!land.length) return;
    L.geoJSON({ type: 'FeatureCollection', features: land }, {
      pane: 'fondo',
      renderer: fondoRenderer,
      interactive: false,
      style: {
        stroke: true, color: cssVar('--map-costa', '#9e9e9e'), weight: 1,
        fill: true, fillColor: cssVar('--map-tierra', '#f2efe9'), fillOpacity: 1,
      },
    }).addTo(fondoLayer);
  }
  function buildStaticLayers() {
    drawFondo();
    groups.asp.clearLayers();
    for (const key of areaKeys) { if (map.hasLayer(groups[key])) map.removeLayer(groups[key]); delete groups[key]; }
    areaKeys = [];
    areaOutlines = [];
    if (ASP_GEO) {
      L.geoJSON(ASP_GEO, {
        renderer,
        style: aspStyle,
        onEachFeature: (f, layer) => layer.bindTooltip(esc(f.properties.nombre), { sticky: true }),
      }).addTo(groups.asp);
    }
    if (AREAS_GEO) {
      // De menor a mayor prioridad: la zona prioritaria queda encima.
      const feats = AREAS_GEO.features.filter((f) => f.geometry)
        .sort((a, b) => b.properties.prioridad - a.properties.prioridad);
      for (const f of feats) {
        // La zona de prioridad baja (el resto del país) no lleva contorno ni casilla en la leyenda:
        // interesa la zona prioritaria. Sigue pintando la tierra de fondo (drawFondo) y no cambia
        // la detección, los niveles ni los avisos.
        if (f.properties.nivel === 'BAJA') continue;
        const key = 'area:' + f.properties.id;
        const style = Object.assign({ interactive: false }, AREA_STYLE[f.properties.nivel] || DEFAULT_AREA_STYLE);
        if (f.properties.prioridad === 1) {
          // Relleno abajo (sin borde) y contorno aparte, que se mantiene por encima de los puntos.
          const fillOnly = Object.assign({}, style, { stroke: false });
          const outline = L.geoJSON(f, {
            renderer, interactive: false,
            style: { interactive: false, color: style.color, weight: style.weight, opacity: 1, fill: false },
          });
          groups[key] = L.layerGroup([L.geoJSON(f, { renderer, style: fillOnly, interactive: false }), outline]);
          areaOutlines.push({ key, layer: outline });
        } else {
          groups[key] = L.layerGroup([L.geoJSON(f, { renderer, style, interactive: false })]);
        }
        areaKeys.push(key);
        if (prefs.capas[key] === undefined) prefs.capas[key] = f.properties.prioridad === 1;
      }
    }
  }

  // ------------------------------------------------------------- leyenda y capas
  // Las capas y el mapa de fondo se encienden y apagan en la propia leyenda (antes había que ir a
  // Menú > Mapa o al botón de capas). Cada capa es una casilla con su muestra; si está encendida,
  // debajo va su explicación. Al final, el mapa de fondo.
  function overlayItems() {
    const sameAsAsp = AREAS_GEO ? AREAS_GEO.features.filter((f) => !f.geometry).map((f) => f.properties.nivel || f.properties.id) : [];
    const s3 = DATA && DATA.fuentes && DATA.fuentes.sentinel3 && DATA.fuentes.sentinel3.estado !== 'desactivada';
    const items = [
      ['incendios', `Incendios (FIRMS, GOES-19${s3 ? ', Sentinel-3' : ''})`, `<span class="swatch dot" style="background:${FIRE_AGE[1].color}"></span>`],
      ['deforestacion', 'Deforestación (GFW)', `<span class="swatch sq" style="background:${DEFO_COLOR}"></span>`],
      ['alertas_riesgo', 'Avisos de riesgo (días que superan el umbral)', `<span class="swatch diamond" style="background:${RISK_COLORS[2]}"></span>`],
      ['riesgo', 'Riesgo por punto (índice de la pestaña Riesgo)', `<span class="swatch" style="background:${RISK_COLORS[2]}"></span>`],
    ];
    if (DATA && DATA.rayos) {
      items.push(['rayos', `Rayos últimas ${num(DATA.rayos.horas, 0)} h (GOES-19 GLM)`,
        `<span class="swatch dot" style="background:${RAYO_COLOR}"></span>`]);
    }
    if (DATA && DATA.lluvia) {
      items.push(['lluvia', `Lluvia últimas ${num(DATA.lluvia.horas, 0)} h (NASA IMERG)`,
        `<span class="swatch" style="background:${LLUVIA_CLASES[2][1]}"></span>`]);
    }
    for (const key of areaKeys.slice().reverse()) {
      const f = AREAS_GEO && AREAS_GEO.features.find((x) => 'area:' + x.properties.id === key);
      if (!f) continue;
      const st = AREA_STYLE[f.properties.nivel] || DEFAULT_AREA_STYLE;
      items.push([key, `${f.properties.nivel ? M.levelLabel(f.properties.nivel) : 'Área'}: ${f.properties.nombre}`,
        `<span class="swatch line" style="border-color:${st.color}"></span>`]);
    }
    if (ASP_GEO) {
      items.push(['asp', `Áreas silvestres protegidas${sameAsAsp.length ? ` (= ${sameAsAsp.map((x) => (LEVELS.includes(x) ? M.levelLabel(x) : x).toLowerCase()).join(', ')})` : ''}`,
        `<span class="swatch line" style="border-color:${aspStyle().color};background:rgba(67,160,71,.25)"></span>`]);
    }
    if (verifyApi()) {
      const v = window.ForestAlertVerify;
      items.splice(1, 0,
        ['falsas_alarmas', v.layerName('falsas_alarmas'), '<span class="swatch dot" style="background:#90a4ae"></span>'],
        ['otros_fuegos', v.layerName('otros_fuegos'), '<span class="swatch dot" style="background:#8d6e63"></span>']);
    }
    return items;
  }
  // Explicación de una capa encendida (lo que antes era la leyenda). '' si la casilla basta.
  function legendDetail(key) {
    if (key === 'incendios') {
      const parts = [];
      if (histDay) {
        parts.push(`<b>Detección del ${esc(fmtDay(histDay, true))}</b><div><span class="swatch dot" style="background:${HIST_FIRE_COLOR}"></span>detección del día</div>`);
      } else {
        parts.push('<b>Antigüedad</b>' + FIRE_AGE.map((a, i) =>
          `<div><span class="swatch dot halo${i === 0 ? ' ring' : ''}" style="background:${a.color}"></span>${esc(a.label)}${i === 0 ? ' (borde grueso)' : ''}</div>`).join(''));
      }
      parts.push('<div class="hint">Círculo con borde blanco · tamaño según FRP (potencia)</div>');
      parts.push(`<div><span class="swatch foot" style="border-color:${FIRE_AGE[1].color}"></span>al acercar: píxel del sensor</div>`
        + '<div class="hint">Tamaño nominal: VIIRS 375 m, MODIS y Sentinel-3 1 km, GOES-19 2 km. El fuego puede estar en cualquier parte del cuadro.</div>');
      if (verifyApi()) parts.push(window.ForestAlertVerify.legendHtml());
      return parts.join('');
    }
    if (key === 'deforestacion') {
      const de = DATA && DATA.deforestacion;
      const cruce = de && de.cruce_fuego && de.cruce_fuego.activo;
      const ref = defoRef();
      const periodo = prefs.defoPeriod
        ? `<b>Periodo: ${prefs.defoPeriod} días${ref ? ` (${esc(fmtDay(M.periodStart(ref, prefs.defoPeriod)))} al ${esc(fmtDay(ref))})` : ''}</b>`
        : '';
      // Antigüedad contada desde hoy, con las fechas de corte de cada tramo.
      const today = defoToday();
      const [m1, m6, m12] = M.ageBounds(today);
      const span = [
        `desde el ${fmtDayY(m1)}`,
        `${fmtDayY(m6)} a ${fmtDayY(M.dayBefore(m1))}`,
        `${fmtDayY(m12)} a ${fmtDayY(M.dayBefore(m6))}`,
        `antes del ${fmtDayY(m12)}`,
      ];
      // Nombre y fechas en un solo bloque, para que en el teléfono no se partan en dos columnas.
      const ages = DEFO_AGE.map((a, i) => `<div><span class="swatch sq" style="background:${a.color}"></span><span>${esc(a.label)}<br><small class="muted">${esc(span[i])}</small></span></div>`).join('');
      const meta = oldDefoMeta();
      let oldNote = '';
      if (meta) {
        const recentDays = (de && de.dias) || 45;
        if (!oldDefoWanted()) {
          oldNote = `Para ver alertas de más de ${recentDays} días (área prioritaria), elija un periodo más largo en Menú &gt; Mapa.`;
        } else if (oldDefoState === 'cargando') {
          oldNote = 'Cargando las alertas antiguas del área prioritaria…';
        } else if (oldDefoState === 'error') {
          oldNote = 'No se pudieron cargar las alertas antiguas del área prioritaria: se muestran solo las de los últimos ' + recentDays + ' días.';
        } else if (OLD_DEFO) {
          const om = OLD_DEFO.meta;
          oldNote = `Más de ${recentDays} días: solo el área prioritaria, desde el ${esc(fmtDayY(om.desde))}`
            + (om.generado ? ` (consultadas a GFW el ${esc(fmtDayY(String(om.generado).slice(0, 10)))})` : '') + '.'
            + (om.estado === 'parcial' ? ' Algunos tramos no se pudieron consultar.' : '')
            + (om.estado === 'error' ? ' La consulta a GFW falló.' : '')
            + (om.aviso ? ' La última consulta falló: se muestran las anteriores.' : '');
        }
      }
      return periodo
        + '<div class="hint">Color según la antigüedad de la alerta, contada desde hoy:</div>'
        + ages
        + (cruce ? `<div><span class="swatch sq" style="background:${DEFO_COLOR};border:2px solid ${PRIOR_FIRE_COLOR}"></span>con foco de calor previo cerca</div>` : '')
        + (oldNote ? `<div class="hint">${oldNote}</div>` : '')
        + '<div class="hint">Zona (al alejar): color de su alerta más reciente.</div>'
        + `<div class="hint">Cuadro: al alejar, uno por zona (más grande, más píxeles); desde el zoom ${M.DEFO_ZONE_ZOOM}, uno por píxel. El periodo se cambia en Menú &gt; Mapa.</div>`;
    }
    if (key === 'falsas_alarmas') return '<div class="hint">Verificadas como falsa alarma</div>';
    if (key === 'otros_fuegos') return '<div class="hint">Quemas que no son incendio forestal</div>';
    if (key === 'alertas_riesgo') {
      if (!riskLevels.length) return '';
      return riskLevels.slice().reverse().map(([name], i) =>
        `<div><span class="swatch diamond" style="background:${riskColor(riskLevels.length - 1 - i)}"></span>⚠ ${esc(name)}</div>`).join('')
        + (DATA && DATA.rayos
          ? `<div><span class="swatch diamond" style="background:${riskColor(0)}"></span>⚡ rayos en el área prioritaria con riesgo ${esc(riskLevels[0][0])} o más</div>`
          : '')
        + '<div class="hint">Al tocar un aviso ⚠ o una celda de riesgo, la línea discontinua marca hasta dónde llega esa categoría (aproximada)</div>';
    }
    if (key === 'rayos') {
      const ray = DATA && DATA.rayos;
      return '<div>' + (ray ? `${esc(cnt(ray.total, 'rayo', 'rayos'))} en ${esc(num(ray.horas, 0))} h · tamaño según cantidad</div>`
        + (ray.cobertura < 0.95 ? `<div class="hint">Datos de solo el ${Math.round(ray.cobertura * 100)} % del periodo</div>` : '')
        : `sin datos${histDay ? ' en días pasados' : ''}</div>`);
    }
    if (key === 'lluvia') {
      const rain = DATA && DATA.lluvia;
      if (!rain) return `<div>sin datos${histDay ? ' en días pasados' : ''}</div>`;
      return LLUVIA_CLASES.map(([min, c], i) => {
        const next = LLUVIA_CLASES[i + 1];
        return `<div><span class="swatch" style="background:${c}"></span>${next ? `${min}–${next[0]}` : `≥ ${min}`} mm</div>`;
      }).join('')
        + (rain.cobertura < 0.95 ? `<div class="hint">Datos de solo el ${Math.round(rain.cobertura * 100)} % del periodo (IMERG temprano llega ~4 h tarde)</div>` : '');
    }
    if (key === 'riesgo') {
      if (!DATA || !DATA.riesgo) return '';
      const idx = currentIndex();
      const cls = indexClasses(idx);
      const when = idx === 'fwi' ? 'mediodía' : (HOUR_LABEL[prefs.riskHour] || prefs.riskHour);
      return `<b>${esc(RISK_INDEX[idx].short)} · ${esc(when)}</b>` + cls.slice().reverse().map(([name, lo], j) => {
        const i = cls.length - 1 - j;
        return `<div><span class="swatch" style="background:${classColor(idx, i, cls.length)}"></span>${esc(name)}${i > 0 ? ` (≥ ${esc(num(lo, lo % 1 ? 1 : 0))})` : ''}</div>`;
      }).join('') + (idx === 'ffwi' ? '' : '<div class="hint">Clases de referencia, no calibradas para Costa Rica</div>');
    }
    return '';
  }
  // Se conserva el nombre: muchas funciones lo llaman tras encender una capa por su cuenta.
  function renderOverlayControls() { renderLegend(); }
  function renderLegend() {
    const body = legend._body;
    if (!body) return;
    // Al redibujar se pierde el foco de la casilla que se acaba de tocar: se devuelve después.
    const active = document.activeElement;
    const focusKey = active && body.contains(active)
      ? (active.dataset.capa ? 'capa:' + active.dataset.capa : active.name === 'lg-base' ? 'base:' + active.value : '')
      : '';
    const html = ['<div class="lg-sec">Capas</div>'];
    for (const [key, label, swatch] of overlayItems()) {
      const on = !!prefs.capas[key];
      html.push(`<label class="lg-layer"><input type="checkbox" data-capa="${esc(key)}"${on ? ' checked' : ''}>${swatch}<span>${esc(label)}</span></label>`);
      const detail = on ? legendDetail(key) : '';
      if (detail) html.push(`<div class="lg-detail">${detail}</div>`);
    }
    html.push('<div class="lg-sec">Mapa de fondo</div>');
    for (const [key, b] of Object.entries(BASEMAPS)) {
      html.push(`<label class="lg-layer lg-base"><input type="radio" name="lg-base" value="${esc(key)}"${prefs.base === key ? ' checked' : ''}><span>${esc(b.name)}</span></label>`);
    }
    body.innerHTML = html.join('');
    if (focusKey) {
      const [kind, val] = [focusKey.slice(0, 5), focusKey.slice(5)];
      const sel = kind === 'capa:' ? `input[data-capa="${CSS.escape(val)}"]` : `input[name="lg-base"][value="${CSS.escape(val)}"]`;
      const el = body.querySelector(sel);
      if (el) el.focus({ preventScroll: true });
    }
  }
  function onLegendChange(ev) {
    const input = ev.target;
    if (input.name === 'lg-base') {
      if (input.checked) { setBase(input.value); renderLegend(); }
      return;
    }
    const key = input.dataset.capa;
    if (!key) return;
    prefs.capas[key] = input.checked;
    savePrefs();
    restack(); // vuelve a dibujar la leyenda
    if (key === 'incendios') syncFilterNote();
  }
  // Abre la leyenda (Menú > «Leyenda y capas» y el enlace de la pestaña Mapa). En el teléfono
  // se cierra la hoja para que la leyenda tenga sitio.
  function openLegend() {
    closeMenu();
    const el = legend._div;
    if (!el) return;
    el.open = true;
    if (isPhone() && sheetSnap !== 'collapsed') setSheet('collapsed');
    const sum = el.querySelector('summary');
    if (sum) sum.focus({ preventScroll: true });
  }
  const legend = L.control({ position: 'bottomleft' });
  legend.onAdd = function () {
    // Plegable; en pantallas pequeñas empieza cerrada para no tapar el mapa.
    this._div = L.DomUtil.create('details', 'legend');
    this._div.open = !isPhone();
    L.DomUtil.create('summary', '', this._div).textContent = 'Leyenda';
    this._body = L.DomUtil.create('div', 'lg-body', this._div);
    this._body.addEventListener('change', onLegendChange);
    // En el teléfono, abierta con la hoja a media altura crecía hacia arriba bajo la cabecera:
    // tapaba el zoom y «Mi ubicación», y su título (para cerrarla) quedaba oculto. Se baja la hoja.
    this._div.addEventListener('toggle', () => {
      if (this._div.open && isPhone() && sheetSnap !== 'collapsed') setSheet('collapsed');
    });
    L.DomEvent.disableClickPropagation(this._div);
    L.DomEvent.disableScrollPropagation(this._div);
    return this._div;
  };
  legend.addTo(map);

  // ------------------------------------------------- resumen del área prioritaria
  // Recuadro en el mapa con la última actualización correcta de FIRMS y, para las áreas de
  // mayor prioridad, cuántos puntos de calor activos hay y la hora del más reciente. «Activo»
  // es lo mismo que en la pestaña Activas (confianza y FRP mínimos de los ajustes, dentro del
  // periodo del mapa, sin los descartados al verificar), pero sin el filtro de niveles: el
  // recuadro habla siempre del área prioritaria. Usa los datos en vivo aunque se mire el archivo.
  const prioBox = L.control({ position: 'topright' });
  prioBox.onAdd = function () {
    this._div = L.DomUtil.create('div', 'prio-box');
    this._div.hidden = true;
    this._div.setAttribute('role', 'status');
    L.DomEvent.disableClickPropagation(this._div);
    L.DomEvent.disableScrollPropagation(this._div);
    return this._div;
  };
  prioBox.addTo(map);
  hlsInfo.addTo(map);
  // «hoy 17:07», «ayer 23:40» o «05/12 08:15», en la zona horaria de los datos.
  function fmtWhen(iso) {
    if (!iso) return 's/d';
    const day = localDate(iso);
    const t = fmtTime(iso);
    if (day === localDate(new Date().toISOString())) return `hoy ${t}`;
    if (day === localDate(new Date(Date.now() - 86400000).toISOString())) return `ayer ${t}`;
    return `${dtf({ day: '2-digit', month: '2-digit' }).format(new Date(iso))} ${t}`;
  }
  function fireMeetsCriteria(p, aj) {
    if (p.conf && CONF_RANK[p.conf] !== undefined && aj.confianza_minima && CONF_RANK[aj.confianza_minima] !== undefined
      && CONF_RANK[p.conf] < CONF_RANK[aj.confianza_minima]) return false;
    if (aj.frp_minimo > 0 && (p.frp === null || p.frp === undefined || p.frp < aj.frp_minimo)) return false;
    return true;
  }
  // Sin puntos activos dentro de la zona: el más cercano de fuera (con los mismos criterios que el
  // conteo), su distancia al límite y la dirección desde el límite hacia el punto.
  function nearestOutside(live, ids, aj) {
    const C = window.ForestAlertCercano;
    if (!C || !AREAS_GEO) return null;
    const polys = [];
    for (const f of AREAS_GEO.features) {
      if (f.geometry && ids.has(f.properties.id)) polys.push(...C.polygonsOf(f.geometry));
    }
    if (!polys.length) return null;
    const pts = ((live.incendios && live.incendios.puntos) || []).filter((p) => fireMeetsCriteria(p, aj) && fireOnMain(p));
    const r = C.nearestPoint(pts, { type: 'MultiPolygon', coordinates: polys }, (p) => ids.has(p.area));
    if (!r) return null;
    return { p: r.point, km: r.km, rumbo: compass(bearingDeg(r.from.lat, r.from.lon, r.point.lat, r.point.lon)) };
  }
  function prioSummary(live) {
    const areas = live.areas || [];
    if (!areas.length) return null;
    const top = Math.min(...areas.map((a) => (a.prioridad === undefined || a.prioridad === null ? 99 : a.prioridad)));
    const prio = areas.filter((a) => (a.prioridad === undefined || a.prioridad === null ? 99 : a.prioridad) === top);
    const ids = new Set(prio.map((a) => a.id));
    const aj = (live.ajustes && live.ajustes.incendios) || {};
    let n = 0;
    let last = null;
    const focos = new Set();
    for (const p of (live.incendios && live.incendios.puntos) || []) {
      if (!ids.has(p.area) || !fireMeetsCriteria(p, aj) || !fireOnMain(p)) continue;
      n += 1;
      focos.add(p.foco);
      if (!last || String(p.fecha) > String(last.fecha)) last = p;
    }
    const nivel = String(prio[0].nivel || 'prioritaria').toLowerCase();
    return {
      titulo: prio.length > 1 ? `Áreas ${nivel}s` : `Área ${nivel}`,
      nombres: prio.map((a) => a.nombre).join(' · '),
      n, focos: focos.size, last,
      cercano: n ? null : nearestOutside(live, ids, aj),
      dias: (live.incendios && live.incendios.dias) || (aj.dias_mapa || 0),
    };
  }
  function renderPrioBox() {
    const el = prioBox._div;
    if (!el) return;
    const live = LIVE || DATA;
    if (!live) { el.hidden = true; return; }
    const firms = (live.fuentes && live.fuentes.firms) || {};
    const compact = isPhone(); // en el teléfono, «hace …» solo si los datos están atrasados
    const lines = [];
    let title = '';
    const sum = firms.estado === 'desactivada' ? null : prioSummary(live);
    if (sum) {
      title = sum.nombres;
      lines.push(`<div class="pb-title">${esc(sum.titulo)}</div>`);
      const period = sum.dias === 1 ? 'último día' : (sum.dias ? `últimos ${sum.dias} días` : 'periodo del mapa');
      lines.push(sum.n
        ? `<div>🔥 <b>${esc(cnt(sum.n, 'punto activo', 'puntos activos'))}</b> · ${esc(cnt(sum.focos, 'foco', 'focos'))}</div>`
        : `<div>🔥 Sin puntos activos <span class="pb-muted">(${esc(period)})</span></div>`);
      if (sum.cercano) {
        const c = sum.cercano;
        lines.push(`<div>📍 Más cercano: <b>${esc(fmtKm(c.km))}</b> al ${esc(c.rumbo)}${compact ? '' : ' del límite'}`
          + ` <span class="pb-muted">(${esc(fmtWhen(c.p.fecha))})</span>`
          + `${histDay ? '' : ' <button type="button" class="pb-go" data-pb-near aria-label="Ver el punto activo más cercano">Ver</button>'}</div>`);
      }
      if (sum.last) {
        lines.push(`<div>🕒 Último: <b>${esc(fmtWhen(sum.last.fecha))}</b>`
          + `${compact ? '' : ` <span class="pb-muted">(${esc(ago(sum.last.fecha))})</span>`}`
          + `${histDay ? '' : ' <button type="button" class="pb-go" data-pb-go aria-label="Ver el punto más reciente">Ver</button>'}</div>`);
      }
    }
    // Rayos con riesgo alto en el área prioritaria (solo en vivo).
    const rayoRisk = histDay ? [] : rayoRiskList();
    const rayoSum = rayoRisk.length && window.ForestAlertRayosRiesgo ? window.ForestAlertRayosRiesgo.summarize(rayoRisk) : null;
    if (rayoSum) {
      lines.push(`<div>⚡ <b>Rayos con riesgo ${esc(String(rayoSum.principal.nivelNombre).toLowerCase())}</b>: `
        + `${esc(cnt(rayoSum.rayos, 'rayo', 'rayos'))}${compact ? '' : ` <span class="pb-muted">(${esc(fmtWhen(rayoSum.ultima))})</span>`}`
        + ' <button type="button" class="pb-go" data-pb-rayo aria-label="Ver los rayos en zona de riesgo alto">Ver</button></div>');
    }
    if (firms.estado === 'desactivada') {
      lines.push('<div class="pb-muted">Incendios (FIRMS) desactivado</div>');
    } else {
      // ultimo_ok falta en datos publicados antes de este campo: entonces vale la publicación,
      // salvo que FIRMS haya fallado.
      const okAt = firms.ultimo_ok !== undefined ? firms.ultimo_ok : (firms.estado === 'error' ? null : live.generado);
      const stale = !okAt || hoursAgo(okAt) > STALE_HOURS;
      lines.push(`<div class="${stale ? 'pb-stale' : ''}">🔄 Actualizado: <b>${esc(okAt ? fmtWhen(okAt) : 's/d')}</b>`
        + `${okAt && (stale || !compact) ? ` <span class="${stale ? '' : 'pb-muted'}">(${esc(ago(okAt))})</span>` : ''}</div>`);
      if (firms.estado === 'error') {
        lines.push(`<div class="pb-stale">⚠️ FIRMS falló en la consulta de ${esc(fmtWhen(live.generado))}</div>`);
      }
    }
    if (compact && lines.length) {
      // En el teléfono el recuadro ocupaba un tercio de lo alto del mapa: queda plegado en una
      // línea (área, puntos activos y aviso si los datos están atrasados) y se despliega al tocar.
      const firmsAt = firms.ultimo_ok !== undefined ? firms.ultimo_ok : (firms.estado === 'error' ? null : live.generado);
      const late = firms.estado !== 'desactivada'
        && (firms.estado === 'error' || !firmsAt || hoursAgo(firmsAt) > STALE_HOURS);
      // Sin puntos activos y con datos al día no dice nada nuevo: se oculta y deja el mapa libre
      // (la bandera roja ya lleva al área). Vuelve en cuanto hay un punto activo o un atraso.
      if (!(sum && sum.n) && !late && !rayoSum) {
        el.innerHTML = '';
        el.title = '';
        el.hidden = true;
        return;
      }
      const head = [sum ? esc(sum.titulo) : 'Estado de los datos'];
      if (sum) head.push(`🔥 ${esc(String(sum.n))}`);
      if (rayoSum) head.push(`⚡ ${esc(String(rayoSum.rayos))}`);
      if (late) head.push('<span class="pb-stale">⚠️ atrasado</span>');
      const open = !!prefs.prioBoxOpen;
      // El texto del botón (área, puntos activos, aviso) es su nombre; aria-expanded dice si está abierto.
      el.innerHTML = `<button type="button" class="pb-toggle" aria-expanded="${open}" aria-controls="pb-body">`
        + `<span class="pb-head">${head.join(' · ')}</span><span class="pb-chev" aria-hidden="true">${open ? '▴' : '▾'}</span></button>`
        + `<div id="pb-body" class="pb-body"${open ? '' : ' hidden'}>${lines.join('')}</div>`;
      el.querySelector('.pb-toggle').addEventListener('click', () => {
        prefs.prioBoxOpen = !prefs.prioBoxOpen;
        savePrefs();
        renderPrioBox();
      });
    } else {
      el.innerHTML = lines.join('');
    }
    const days = (sum && sum.dias) || 0;
    el.title = title ? `${title}. Activos: con la confianza y la potencia mínimas de los ajustes, `
      + `${days === 1 ? 'en el último día' : `en los últimos ${days} días`} del mapa.` : '';
    el.hidden = !lines.length;
    const bindGo = (selector, p) => {
      const btn = el.querySelector(selector);
      if (!btn || !p) return;
      btn.addEventListener('click', () => {
        if (!prefs.capas.incendios) { prefs.capas.incendios = true; savePrefs(); renderOverlayControls(); restack(); }
        flyTo(p.lat, p.lon, firePopup(p), 13);
      });
    };
    bindGo('[data-pb-go]', sum && sum.last);
    bindGo('[data-pb-near]', sum && sum.cercano && sum.cercano.p);
    const rayoBtn = el.querySelector('[data-pb-rayo]');
    if (rayoBtn && rayoSum) {
      rayoBtn.addEventListener('click', () => {
        if (!prefs.capas.alertas_riesgo) { prefs.capas.alertas_riesgo = true; savePrefs(); renderOverlayControls(); restack(); }
        const x = rayoSum.principal;
        flyTo(x.lat, x.lon, rayoRiskPopup(x), 11, 27);
      });
    }
  }

  // Anillo del punto elegido: marca en el mapa cuál es el punto cuya ficha está abierta (en el
  // teléfono la ficha tapa media pantalla y hay puntos muy juntos). Blanco ancho debajo y azul
  // oscuro encima, para que se vea sobre el mapa claro y sobre la imagen satelital. No se toca:
  // los toques siguen llegando a los puntos de debajo.
  const SEL_RING_RADIUS = 20; // por fuera del foco más grande (radio 13 + halo)
  let selRing = null;
  function markSelected(ll, radius) {
    clearSelected();
    if (!ll) return;
    const base = { renderer, radius: radius || SEL_RING_RADIUS, fill: false, interactive: false, bubblingMouseEvents: false };
    selRing = L.layerGroup([
      L.circleMarker(ll, Object.assign({}, base, { color: '#ffffff', weight: 7, opacity: 0.95 })),
      L.circleMarker(ll, Object.assign({}, base, { color: '#0d47a1', weight: 3.5, opacity: 1 })),
    ]).addTo(map);
  }
  function clearSelected() {
    if (selRing) { map.removeLayer(selRing); selRing = null; }
  }
  map.on('popupclose', () => { clearSelected(); clearRiskExtent(); });
  // Solo los puntos (focos, deforestación, avisos) llevan anillo; las celdas de lluvia no.
  const layerCenter = (layer) => (typeof layer.getLatLng === 'function' ? layer.getLatLng() : null);
  // El rombo de un aviso de riesgo mide unos 42 px: el anillo va por fuera.
  const ringRadiusOf = (layer) => (layer instanceof L.Marker ? 27 : SEL_RING_RADIUS);
  // onShow (opcional): se llama una vez abierta la ficha o la ventana y marcado el punto (por
  // ejemplo, para dibujar la extensión de una categoría de riesgo).
  function bindAlert(layer, contentFn, onShow) {
    if (isPhone()) {
      layer.on('click', (ev) => {
        // _stopped corta el reparto interno de Leaflet hacia el mapa. stopPropagation
        // del DOM no basta: si no, el clic abre el detalle y el mapa lo cierra al momento.
        if (ev.originalEvent) {
          ev.originalEvent._stopped = true;
          L.DomEvent.stop(ev.originalEvent);
        }
        openDetail(contentFn());
        // El centro del punto (no el sitio exacto del toque, que puede estar a 22 px).
        const center = layerCenter(layer);
        const ll = center || ev.latlng;
        if (!ll) return;
        if (center) markSelected(center, ringRadiusOf(layer));
        if (onShow) onShow();
        if (map.getZoom() < 11) map.flyTo(ll, 11, { duration: 0.6 });
        scheduleNudge(ll);
      });
    } else {
      layer.bindPopup(() => contentFn(), { maxWidth: 320, autoPanPadding: [20, 20] });
      layer.on('popupopen', () => {
        markSelected(layerCenter(layer), ringRadiusOf(layer));
        if (onShow) onShow();
      });
    }
  }
  // shape: 'square' para la deforestación; si no, círculo.
  function addPointAlert(group, latlng, style, contentFn, shape) {
    const Marker = shape === 'square' ? SquareMarker : L.CircleMarker;
    const dot = new Marker(latlng, Object.assign({
      renderer, interactive: false, bubblingMouseEvents: false,
    }, style)).addTo(group);
    const hit = L.circleMarker(latlng, {
      renderer, radius: HIT_RADIUS, stroke: false, color: '#000000', fillColor: '#000000',
      fillOpacity: 0, opacity: 0, interactive: true, bubblingMouseEvents: false,
    });
    bindAlert(hit, contentFn);
    hit.addTo(group);
    return dot;
  }

  function topbarHeight() {
    const el = $('.topbar');
    return el ? el.getBoundingClientRect().height : 0;
  }
  function chromeTop() {
    if (!isPhone()) return 0;
    let extra = 0;
    for (const sel of ['#banner', '#v-banner']) {
      const el = $(sel);
      if (el && !el.hidden) extra += el.getBoundingClientRect().height;
    }
    return topbarHeight() + extra;
  }
  function navHeight() {
    if (!isPhone()) return 0;
    const nav = $('.bottom-nav');
    return nav ? nav.getBoundingClientRect().height : 0;
  }
  function syncChromeVars() {
    const mainBanner = $('#banner');
    const bannerH = mainBanner && !mainBanner.hidden ? mainBanner.getBoundingClientRect().height : 0;
    document.documentElement.style.setProperty('--main-banner-h', bannerH + 'px');
    document.documentElement.style.setProperty('--topbar-h', topbarHeight() + 'px');
    document.documentElement.style.setProperty('--chrome-top', (isPhone() ? chromeTop() : 0) + 'px');
    document.documentElement.style.setProperty('--nav-h', navHeight() + 'px');
  }
  // Alto del asa de la hoja (la franja que se toca o arrastra para cerrarla).
  function grabHeight() {
    const grab = $('#sheet-grab');
    return grab && grab.offsetHeight ? grab.offsetHeight : 32;
  }
  // Teléfono: la hoja cerrada mide 0. Antes dejaba a la vista una fila con el resumen
  // («🔥 3 focos · 🌳 860 zonas») que tapaba mapa y repetía lo que dicen las listas; ahora la
  // hoja se abre con la barra inferior y se cierra con el asa.
  function snapHeight(snap) {
    if (snap === 'collapsed') return 0;
    const nav = navHeight();
    const limit = Math.max(grabHeight() + 96, window.innerHeight - nav - chromeTop() - 48);
    if (snap === 'half') return Math.min(limit, Math.max(grabHeight() + 120, Math.round(window.innerHeight * 0.5)));
    return limit;
  }
  function setSheet(snap, animate) {
    const panel = $('#panel');
    if (!panel) return;
    if (!isPhone()) {
      panel.style.height = '';
      panel.dataset.snap = '';
      panel.inert = false;
      document.body.classList.remove('sheet-collapsed');
      panel.classList.remove('sheet-anim');
      document.documentElement.style.setProperty('--sheet-offset', '0px');
      syncChromeVars();
      return;
    }
    sheetSnap = snap;
    const h = snapHeight(snap);
    panel.dataset.snap = snap;
    panel.classList.toggle('sheet-anim', animate !== false);
    panel.style.height = h + 'px';
    // Cerrada no se ve: sus botones y campos no deben recibir el foco ni el lector de pantalla.
    panel.inert = snap === 'collapsed';
    document.body.classList.toggle('sheet-collapsed', snap === 'collapsed');
    const toggle = $('#sheet-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', String(snap !== 'collapsed'));
    document.documentElement.style.setProperty('--sheet-offset', (h + navHeight()) + 'px');
    syncChromeVars();
    syncMapControls(h);
  }
  // Con la hoja a media altura la franja del mapa es corta: la leyenda (abajo a la
  // izquierda) quedaría encima del zoom y del botón de ubicación. Se oculta solo
  // mientras no quepa; la atribución, solo cuando el mapa no se ve.
  function syncMapControls(sheetH) {
    const body = document.body;
    if (!isPhone()) {
      body.classList.remove('map-strip-small', 'map-strip-tiny');
      return;
    }
    const visible = window.innerHeight - chromeTop() - sheetH - navHeight();
    const top = document.querySelector('.leaflet-top.leaflet-left');
    const bottom = document.querySelector('.leaflet-bottom.leaflet-left');
    // Se mide la leyenda cerrada (botón de 44 px + márgenes); abierta crece, pero eso lo decide quien la abre.
    const need = (top ? top.offsetHeight : 150) + (bottom ? Math.min(bottom.offsetHeight, 70) : 66) + 12;
    body.classList.toggle('map-strip-small', visible < need);
    body.classList.toggle('map-strip-tiny', visible < 48);
  }
  function mapFitPadding() {
    if (!isPhone()) return { paddingTopLeft: [40, 40], paddingBottomRight: [40, 40] };
    return {
      paddingTopLeft: [28, chromeTop() + 28],
      paddingBottomRight: [28, snapHeight(sheetSnap) + navHeight() + 28],
    };
  }
  let nudgeToken = 0;
  function scheduleNudge(latlng) {
    if (!isPhone() || !latlng) return;
    const token = ++nudgeToken;
    let ran = false;
    const run = () => {
      if (ran || token !== nudgeToken) return;
      ran = true;
      const sheetH = $('#panel').getBoundingClientRect().height;
      const top = chromeTop();
      const bottomGap = sheetH + navHeight();
      const size = map.getSize();
      const pt = map.latLngToContainerPoint(latlng);
      const visibleTop = top + 16;
      const visibleBottom = size.y - bottomGap - 16;
      if (visibleBottom - visibleTop < 48) return;
      const dy = pt.y - (visibleTop + visibleBottom) / 2;
      if (Math.abs(dy) > 10) map.panBy([0, dy], { animate: true, duration: 0.35 });
    };
    map.once('moveend', run);
    setTimeout(run, 900);
  }
  // Si la persona mueve o acerca el mapa antes de que corra el ajuste pendiente, se anula:
  // si no, el mapa «saltaría» después de su gesto.
  map.on('dragstart', () => { nudgeToken += 1; });
  for (const evName of ['wheel', 'touchstart']) {
    map.getContainer().addEventListener(evName, () => { nudgeToken += 1; }, { passive: true });
  }
  function closeDetail() {
    const detail = $('#detail');
    if (!detail || detail.hidden) return;
    detail.hidden = true;
    $('#detail-body').innerHTML = '';
    document.body.classList.remove('detail-open');
    clearSelected();
    clearRiskExtent();
  }
  function bindVerifyRoot(root) {
    if (!root) return;
    const buttons = root.querySelectorAll('[data-fa-open]');
    for (const btn of buttons) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (window.ForestAlertVerify) window.ForestAlertVerify.open(btn.getAttribute('data-fa-open'));
      });
    }
  }
  function openDetail(html) {
    if (!isPhone()) return;
    clearRiskExtent(); // la de una ficha anterior; la nueva la dibuja su onShow
    const body = $('#detail-body');
    body.innerHTML = html;
    // Ficha de un punto del área prioritaria: borde y fondo propios (style.css), además de la franja.
    $('#detail').classList.toggle('prio', !!body.querySelector('.prio-flag'));
    bindVerifyRoot(body);
    bindShare(body);
    bindNav(body);
    vrFillSlots(body);
    const detail = $('#detail');
    detail.hidden = false;
    detail.scrollTop = 0;
    // Con la ficha abierta se oculta el recuadro del área prioritaria (style.css), que si no tapa
    // la parte de arriba del mapa justo donde queda el punto elegido.
    document.body.classList.add('detail-open');
    if (sheetSnap !== 'half') setSheet('half');
  }
  function closeMenu() {
    const menu = $('#more-menu');
    if (!menu) return;
    menu.hidden = true;
    const btn = $('#more-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  // Los botones de estado por fuente viven en la cabecera de la computadora. En el teléfono la
  // cabecera muestra un solo botón (#src-btn, 📡) con el estado conjunto: siete botones redondos
  // ocupaban tres filas. Antes ese botón estaba en la fila de resumen de la hoja, que se quitó.
  function placeChips() {
    const chips = $('#chips');
    const anchor = $('#chips-anchor');
    if (chips && anchor && chips.parentElement !== anchor) anchor.appendChild(chips);
  }
  const SOURCE_ORDER = ['firms', 'goes', 'sentinel3', 'glm', 'imerg', 'gfw', 'riesgo'];
  function renderSourceButton() {
    const btn = $('#src-btn');
    const badge = $('#src-badge');
    if (!btn || !badge) return;
    const sum = M.sourcesSummary(DATA && DATA.fuentes, SOURCE_ORDER, SOURCE_NAMES, STATUS_ES);
    btn.className = 'src-btn ' + sum.estado;
    // Un número en el distintivo cuando hay fuentes con problemas: el color solo no basta.
    badge.textContent = sum.problemas ? String(sum.problemas) : '';
    btn.title = sum.texto;
    btn.setAttribute('aria-label', sum.texto + ' Ver el detalle.');
  }
  let toastTimer = 0;
  function toast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.hidden = false;
    el.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 5000);
  }
  function hideToast() {
    clearTimeout(toastTimer);
    const el = $('#toast');
    if (el) el.hidden = true;
  }

  let drag = null;
  let dragMoved = false;
  function setupSheet() {
    const grab = $('#sheet-grab');
    if (!grab) return;
    grab.addEventListener('pointerdown', (e) => {
      if (!isPhone() || e.button > 0) return;
      drag = { id: e.pointerId, y: e.clientY, h: $('#panel').offsetHeight };
      dragMoved = false;
      $('#panel').classList.remove('sheet-anim');
      grab.setPointerCapture(e.pointerId);
    });
    grab.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dy = drag.y - e.clientY;
      if (Math.abs(dy) > 8) dragMoved = true;
      if (!dragMoved) return;
      const h = Math.min(snapHeight('full'), Math.max(snapHeight('collapsed'), drag.h + dy));
      $('#panel').style.height = h + 'px';
      document.documentElement.style.setProperty('--sheet-offset', (h + navHeight()) + 'px');
      syncMapControls(h);
    });
    const endDrag = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      const moved = dragMoved;
      const h = $('#panel').offsetHeight;
      drag = null;
      if (!moved) return;
      let best = 'half';
      let bestD = Infinity;
      for (const snap of ['collapsed', 'half', 'full']) {
        const d = Math.abs(snapHeight(snap) - h);
        if (d < bestD) { bestD = d; best = snap; }
      }
      setSheet(best, true);
      setTimeout(() => { dragMoved = false; }, 350);
    };
    grab.addEventListener('pointerup', endDrag);
    grab.addEventListener('pointercancel', endDrag);
    grab.addEventListener('click', (e) => {
      if (dragMoved) { dragMoved = false; return; }
      if (!isPhone()) return;
      setSheet(sheetSnap === 'collapsed' ? 'half' : 'collapsed');
    });
    const srcBtn = $('#src-btn');
    if (srcBtn) {
      // Lleva al estado detallado de cada fuente (pestaña Mapa), como los botones de la computadora.
      srcBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectTab('mapa', { expand: true });
        const list = $('#status-list');
        if (list) requestAnimationFrame(() => list.scrollIntoView({ behavior: 'smooth', block: 'start' }));
      });
    }
    $('#detail-back').addEventListener('click', closeDetail);
    map.on('click', () => {
      if (isPhone() && !$('#detail').hidden) closeDetail();
    });
  }

  // ringRadius: radio del anillo del punto elegido (más grande para el rombo de un aviso de riesgo).
  // onShow: como en bindAlert, se llama con la ficha o la ventana ya abierta.
  function flyTo(lat, lon, html, zoom, ringRadius, onShow) {
    const ll = L.latLng(lat, lon);
    const z = Math.max(map.getZoom(), zoom || 13);
    if (isPhone()) {
      openDetail(html);
      markSelected(ll, ringRadius);
      if (onShow) onShow();
      map.flyTo(ll, z, { duration: 0.7 });
      scheduleNudge(ll);
      return;
    }
    map.flyTo(ll, z, { duration: 0.8 });
    L.popup({ maxWidth: 320, autoPanPadding: [20, 20] }).setLatLng(ll).setContent(html).openOn(map);
    markSelected(ll, ringRadius);
    if (onShow) onShow();
  }

  // ------------------------------------------------------ instalar la app
  // Chrome, Edge y Samsung Internet avisan con «beforeinstallprompt» cuando la página se puede
  // instalar: se guarda el aviso y se ofrece con un botón en la cabecera y en el menú. Safari
  // (iPhone, iPad) no tiene ese aviso ni deja instalar desde la página: se explica cómo hacerlo.
  // Con la app ya instalada (abierta desde su icono) no se ofrece nada; el navegador tampoco
  // manda el aviso si ya está instalada en el teléfono.
  const INSTALL_KEY = 'forestalert.instalar.oculto';
  const INSTALL_SNOOZE_MS = 14 * 24 * 3600 * 1000; // «✕» lo oculta dos semanas
  const INSTALL = { prompt: null, snoozedNow: false };
  function isInstalled() {
    try {
      if (window.navigator.standalone === true) return true; // Safari, abierta desde el icono
      return ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']
        .some((m) => window.matchMedia(`(display-mode: ${m})`).matches);
    } catch (e) {
      return false;
    }
  }
  function isIos() {
    const ua = navigator.userAgent || '';
    // El iPad con iPadOS se presenta como un Mac: se distingue por la pantalla táctil.
    return /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  // 'prompt': el navegador puede instalarla con un botón; 'ios': solo con el menú Compartir;
  // '': nada que ofrecer (ya instalada, o un navegador que no lo informa).
  function installMode() {
    if (isInstalled()) return '';
    if (INSTALL.prompt) return 'prompt';
    if (isIos()) return 'ios';
    return '';
  }
  function installSnoozed() {
    if (INSTALL.snoozedNow) return true;
    const t = Number(storage.get(INSTALL_KEY)) || 0;
    return t > 0 && Date.now() - t < INSTALL_SNOOZE_MS;
  }
  function snoozeInstall() {
    INSTALL.snoozedNow = true;
    storage.set(INSTALL_KEY, Date.now());
  }
  function unsnoozeInstall() {
    INSTALL.snoozedNow = false;
    storage.del(INSTALL_KEY);
  }
  function installRow(compact) {
    const mode = installMode();
    if (!mode || installSnoozed()) return '';
    const x = '<button type="button" class="banner-x" data-install-x aria-label="No instalar por ahora">✕</button>';
    if (mode === 'ios') {
      return '<span class="banner-text">📲 Para instalar ForestAlert, toque Compartir (el cuadro con una flecha hacia '
        + 'arriba) y elija la opción de agregarla a la pantalla de inicio.</span>' + x;
    }
    const text = compact
      ? '📲 Instale ForestAlert: se abre desde un icono y funciona sin señal.'
      : '📲 Instale ForestAlert en este equipo: se abre desde un icono, como una aplicación, y funciona sin señal.';
    return `<span class="banner-text">${esc(text)}</span>`
      + '<button type="button" class="banner-btn" data-install>Instalar</button>' + x;
  }
  async function runInstall() {
    const ev = INSTALL.prompt;
    if (!ev) {
      if (installMode() === 'ios') {
        unsnoozeInstall(); // el menú vuelve a mostrar las instrucciones en la cabecera
        refreshInstallUi();
      }
      return;
    }
    INSTALL.prompt = null; // el navegador deja usar cada aviso una sola vez
    let accepted = false;
    try {
      await ev.prompt();
      const choice = await ev.userChoice;
      accepted = !!choice && choice.outcome === 'accepted';
    } catch (e) {
      accepted = false;
    }
    if (!accepted) snoozeInstall();
    refreshInstallUi();
  }
  function refreshInstallUi() {
    const item = $('#menu-install');
    if (item) item.hidden = !installMode();
    if (DATA) {
      renderHeader(); // recoloca la hoja y los controles con la nueva altura de la cabecera
      map.invalidateSize();
    }
  }
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault(); // sin la barra propia del navegador: se ofrece en la cabecera
    INSTALL.prompt = ev;
    refreshInstallUi();
  });
  window.addEventListener('appinstalled', () => {
    INSTALL.prompt = null;
    refreshInstallUi();
    toast('ForestAlert quedó instalada: ábrala desde su icono.');
  });

  // ------------------------------------------------------ cabecera y estado
  // Filtros o capa de incendios guardados en este equipo que ocultan detecciones publicadas.
  function fireFilterNote() {
    const lib = window.ForestAlertFiltros;
    if (!DATA || histDay || !lib) return null;
    try {
      return lib.explainHiddenFires(DATA.incendios.puntos, prefs, {
        minConf: DATA.ajustes && DATA.ajustes.incendios ? DATA.ajustes.incendios.confianza_minima : 'nominal',
        levelOf, noLevel: NO_LEVEL, now: Date.now(),
      });
    } catch (e) { return null; }
  }
  // Tras cambiar un filtro o la capa: la cabecera solo se redibuja si el aviso cambió.
  function syncFilterNote() {
    const n = fireFilterNote();
    if ((n ? n.key : '') !== filterNoteKey) renderHeader();
  }
  function resetFireFilters() {
    prefs.firePeriod = null;
    prefs.fireConf = null;
    prefs.fireFrp = 0;
    for (const l of LEVELS) prefs.levels[l] = true;
    prefs.capas.incendios = true;
    savePrefs();
    try { sessionStorage.removeItem('forestalert.filtros.oculto'); } catch (e) { /* privado */ }
    renderFilterControls();
    try { renderOverlayControls(); } catch (err) { /* la leyenda se redibuja al abrirla */ }
    restack();
    renderData();
    toast('Filtros de incendios restablecidos: se muestran todas las detecciones.');
  }
  // Línea de horas de la cabecera: última detección, pronóstico y hora de los datos. Se rehace cada
  // minuto con la página a la vista (tickHeader) para que «hace …» no quede vieja.
  function lastFireOf(live) {
    let lastFire = null;
    for (const p of live.incendios.puntos) if (p.fecha && (!lastFire || p.fecha > lastFire)) lastFire = p.fecha;
    return lastFire;
  }
  function headerTimes(live, lastFire, compact) {
    const times = [];
    const stale = UPD.isStale(hoursAgo(live.generado)) ? ' ⚠️' : '';
    if (histDay && !compact) times.push(`📅 Archivo del ${fmtDay(histDay, true)}`);
    if (compact) {
      times.push(lastFire ? `🔥 ${fmtTime(lastFire)}` : '🔥 sin focos');
      if (live.riesgo && live.riesgo.pronostico_utc) times.push(`⚠️ ${fmtTime(live.riesgo.pronostico_utc)}`);
      // En el teléfono cabe en una línea: la hora si están al día (menos de 2 h), la edad si no.
      // (el atraso lo marca el color de la línea y el aviso de debajo).
      times.push(stale ? `act. ${ago(live.generado)}` : `act. ${fmtTime(live.generado)}`);
    } else {
      times.push(lastFire ? `🔥 última detección ${fmtTime(lastFire)} (${ago(lastFire)})` : '🔥 sin detecciones en el periodo');
      if (live.riesgo && live.riesgo.pronostico_utc) times.push(`⚠️ pronóstico ${fmtTime(live.riesgo.pronostico_utc)}`);
      times.push(`datos publicados ${fmtTime(live.generado)} (${ago(live.generado)})${stale}`);
    }
    return times.join(' · ');
  }
  function tickHeader() {
    if (!DATA || document.visibilityState !== 'visible') return;
    const live = LIVE || DATA;
    const stale = UPD.isStale(hoursAgo(live.generado));
    // Al pasar el límite de atraso cambia también el aviso: se rehace toda la cabecera.
    if (stale !== headerStale) { renderHeader(); return; }
    const up = $('#updated');
    if (up) up.textContent = headerTimes(live, lastFireOf(live), isPhone());
  }
  function renderHeader() {
    renderPrioBox();
    const up = $('#updated');
    const chips = $('#chips');
    chips.innerHTML = '';
    const banner = $('#banner');
    if (!DATA) return;
    const live = LIVE || DATA;
    // Hora de cada dato: última detección de la región, pronóstico y publicación.
    let lastFire = null;
    for (const p of live.incendios.puntos) if (p.fecha && (!lastFire || p.fecha > lastFire)) lastFire = p.fecha;
    const compact = isPhone();
    up.textContent = headerTimes(live, lastFire, compact);
    up.classList.toggle('is-stale', UPD.isStale(hoursAgo(live.generado)));
    const fullTimes = `Última detección: ${lastFire ? fmtDateTime(lastFire) : 'ninguna en el periodo'}. `
      + (live.riesgo && live.riesgo.pronostico_utc ? `Pronóstico de riesgo: ${fmtDateTime(live.riesgo.pronostico_utc)}. ` : '')
      + `Datos publicados: ${fmtDateTime(live.generado)} (${tz()}).`;
    up.title = fullTimes;
    up.setAttribute('aria-label', fullTimes);
    // Avisos: los de frescura se pueden ocultar hasta que cambien; el del archivo, no.
    const notes = [];
    const ageH = hoursAgo(live.generado);
    headerStale = UPD.isStale(ageH);
    if (newerData) {
      notes.push('Hay una versión nueva de ForestAlert: cierre la página y vuelva a abrirla para ver los datos más recientes.');
    }
    if (offlineData === '1' || navigator.onLine === false) {
      notes.push(compact
        ? `📴 Sin conexión: datos guardados de ${fmtDateTime(live.generado)}.`
        : `📴 Sin conexión: se muestran los datos guardados, publicados el ${fmtDateTime(live.generado)}. Se actualizan solos al volver la señal.`);
    } else if (offlineData === 'lento') {
      notes.push(compact
        ? `📶 Señal débil: datos guardados de ${fmtDateTime(live.generado)}; los nuevos se descargan aparte.`
        : `📶 Señal débil: se muestran los datos guardados, publicados el ${fmtDateTime(live.generado)}, mientras se descargan los nuevos.`);
    } else if (UPD.staleNote(ageH, compact)) {
      notes.push(UPD.staleNote(ageH, compact));
    }
    const fresh = (live.fuentes && live.fuentes.firms && live.fuentes.firms.frescura) || {};
    const late = Object.entries(fresh).filter(([, i]) => i && i.estado === 'atrasado');
    if (late.length) {
      const names = late.map(([p]) => product(p)).join(', ');
      notes.push(compact
        ? `${names} sin datos recientes: si no hay focos de ese satélite, no significa que no haya fuego.`
        : `Sin datos recientes de ${names}: que no haya focos de esos satélites no significa que no haya fuego.`);
    }
    const noteKey = notes.join('|');
    let dismissed = '';
    try { dismissed = sessionStorage.getItem('forestalert.aviso.oculto') || ''; } catch (e) { /* privado */ }
    const showNotes = notes.length && dismissed !== noteKey;
    const html = [];
    if (showNotes) {
      html.push(`<span class="banner-text">${notes.map(esc).join('<br>')}</span>`
        + '<button type="button" class="banner-x" data-dismiss aria-label="Ocultar este aviso">✕</button>');
    }
    if (histDay) {
      html.push(`<span class="banner-text">📅 Archivo del ${esc(fmtDay(histDay, true))}</span>`
        + '<button type="button" class="banner-btn" data-live>Volver a hoy</button>');
    }
    if (appUpdateReady) {
      html.push('<span class="banner-text">🔄 Hay una versión nueva de la app.</span>'
        + '<button type="button" class="banner-btn" data-app-reload>Actualizar</button>');
    }
    const ffn = fireFilterNote();
    filterNoteKey = ffn ? ffn.key : '';
    let ffnDismissed = '';
    try { ffnDismissed = sessionStorage.getItem('forestalert.filtros.oculto') || ''; } catch (e) { /* privado */ }
    if (ffn && ffnDismissed !== ffn.key) {
      html.push(`<span class="banner-text">🔎 ${esc(ffn.text)}</span>`
        + '<button type="button" class="banner-btn" data-fire-reset>Mostrar todo</button>'
        + '<button type="button" class="banner-x" data-fire-x aria-label="Ocultar este aviso">✕</button>');
    }
    const install = installRow(compact);
    if (install) html.push(install);
    banner.hidden = !html.length;
    banner.innerHTML = html.map((h) => `<div class="banner-row">${h}</div>`).join('');
    const back = banner.querySelector('[data-live]');
    if (back) back.addEventListener('click', () => leaveHist());
    const x = banner.querySelector('[data-dismiss]');
    if (x) {
      x.addEventListener('click', () => {
        try { sessionStorage.setItem('forestalert.aviso.oculto', noteKey); } catch (e) { /* privado */ }
        renderHeader(); // recoloca la hoja y los controles con la nueva altura de la cabecera
        map.invalidateSize();
      });
    }
    const reload = banner.querySelector('[data-app-reload]');
    if (reload) reload.addEventListener('click', () => appReload());
    const fireReset = banner.querySelector('[data-fire-reset]');
    if (fireReset) fireReset.addEventListener('click', resetFireFilters);
    const fireX = banner.querySelector('[data-fire-x]');
    if (fireX) {
      fireX.addEventListener('click', () => {
        try { sessionStorage.setItem('forestalert.filtros.oculto', filterNoteKey); } catch (e) { /* privado */ }
        renderHeader();
        map.invalidateSize();
      });
    }
    const inst = banner.querySelector('[data-install]');
    if (inst) inst.addEventListener('click', () => runInstall());
    const instX = banner.querySelector('[data-install-x]');
    if (instX) {
      instX.addEventListener('click', () => {
        snoozeInstall();
        refreshInstallUi();
      });
    }
    const st = DATA.fuentes || {};
    const list = $('#status-list');
    list.innerHTML = '';
    renderSourceButton();
    for (const key of SOURCE_ORDER) {
      const s = st[key];
      if (!s) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip ' + s.estado;
      const shortName = key === 'goes' ? 'GOES-19' : key === 'sentinel3' ? 'Sentinel-3' : SOURCE_NAMES[key].split(' ')[0];
      const chipIcon = { firms: '🔥', goes: '🛰️', sentinel3: '🛰️', glm: '⚡', imerg: '🌧️', gfw: '🌳', riesgo: '⚠️' }[key] || '';
      chip.innerHTML = `<span class="chip-ico" aria-hidden="true">${chipIcon}</span><span class="chip-label">${esc(shortName)}</span>`;
      const statusText = `${SOURCE_NAMES[key]}: ${STATUS_ES[s.estado] || s.estado}${s.detalle ? ' · ' + s.detalle : ''}`;
      chip.title = statusText;
      chip.setAttribute('aria-label', statusText);
      chip.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectTab('mapa', { expand: true });
        requestAnimationFrame(() => list.scrollIntoView({ behavior: 'smooth', block: 'start' }));
      });
      chips.appendChild(chip);
      const li = document.createElement('li');
      const per = key === 'firms' && s.frescura ? Object.entries(s.frescura).map(([p, i]) =>
        `<div class="sub ${esc(i.estado || '')}">${esc(product(p))}: ${esc(STATUS_ES[i.estado] || i.estado || 's/d')}`
        + `${i.detalle ? ' · ' + esc(i.detalle) : ''}`
        + `${i.ultima_deteccion_region ? ' · última en la región ' + esc(fmtDateTime(i.ultima_deteccion_region)) : ''}</div>`).join('')
        : key === 'goes' && s.estado !== 'desactivada'
          ? `<div class="sub">${s.ultimo_barrido ? 'Último barrido ' + esc(fmtDateTime(s.ultimo_barrido)) : 'Sin barridos leídos'}`
            + `${s.ultima_deteccion_region ? ' · última detección confirmada en la región ' + esc(fmtDateTime(s.ultima_deteccion_region)) : ''}`
            + `${s.confirmacion ? ' · se confirma con ' + esc(s.confirmacion) : ''}</div>`
          : key === 'sentinel3' && s.estado !== 'desactivada'
            ? `<div class="sub">${s.ultimo_paso ? 'Último paso sobre la región ' + esc(fmtDateTime(s.ultimo_paso)) : 'Sin pasos leídos'}`
              + `${s.ultima_deteccion_region ? ' · última detección en la región ' + esc(fmtDateTime(s.ultima_deteccion_region)) : ''}`
              + ' · unos 4 pasos al día entre Sentinel-3A y 3B</div>'
          : key === 'glm' && s.estado !== 'desactivada'
            ? `<div class="sub">${s.ultimo_archivo ? 'Último archivo ' + esc(fmtDateTime(s.ultimo_archivo)) : 'Sin archivos leídos'}`
              + ` · solo da contexto: cuenta los rayos a ≤ ${esc(num(s.radio_km, 0))} km de cada foco en las`
              + ` ${esc(num(s.horas, 0))} h previas; no envía avisos</div>`
            : key === 'imerg' && s.estado !== 'desactivada'
              ? `<div class="sub">${s.ultimo_archivo ? 'Última media hora publicada: empieza ' + esc(fmtDateTime(s.ultimo_archivo)) : 'Sin archivos leídos'}`
                + ` · solo da contexto: lluvia estimada en la celda de cada foco en las ${esc(num(s.horas, 0))} h previas;`
                + ' no envía avisos</div>'
              : '';
      li.innerHTML = `<b>${esc(SOURCE_NAMES[key])}</b>: ${esc(STATUS_ES[s.estado] || s.estado)}${s.detalle ? ' · ' + esc(s.detalle) : ''}` +
        per + (s.errores && s.errores.length ? `<div class="err">${s.errores.map(esc).join('<br>')}</div>` : '');
      list.appendChild(li);
    }
    syncChromeVars();
    if (isPhone()) setSheet(sheetSnap, false);
  }

  // ----------------------------------------------------------- controles
  function fillSelect(sel, options, value) {
    sel.innerHTML = options.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('');
    sel.value = String(value);
    if (sel.selectedIndex < 0) sel.selectedIndex = sel.options.length - 1;
  }
  function renderFilterControls() {
    const live = LIVE || DATA;
    const fireDays = live ? live.incendios.dias : 7;
    const fireOpts = [[6, 'últimas 6 h'], [12, 'últimas 12 h'], [24, 'últimas 24 h'], [48, 'últimas 48 h'],
      [72, 'últimos 3 días'], [120, 'últimos 5 días'], [168, 'últimos 7 días']]
      .filter(([h]) => h <= fireDays * 24);
    fireOpts.push(['', `todo (${cnt(fireDays, 'día', 'días')})`]);
    fillSelect($('#f-fire-period'), fireOpts, prefs.firePeriod || '');
    prefs.firePeriod = Number($('#f-fire-period').value) || null;
    $('#f-fire-period').disabled = !!histDay; // en un día pasado se ven todas las detecciones del día
    $('#f-fire-conf').value = fireConfMin();
    $('#f-fire-frp').value = prefs.fireFrp || 0;
    const defoDays = live && live.deforestacion.dias ? live.deforestacion.dias : 45;
    const antigua = live && live.deforestacion.antigua;
    const defoOpts = [[7, 'últimos 7 días'], [15, 'últimos 15 días'], [30, 'últimos 30 días'], [45, 'últimos 45 días'],
      [90, 'últimos 90 días']].filter(([d]) => d < defoDays);
    if (antigua && antigua.dias > defoDays) {
      // Más allá de la ventana de alertas.json solo hay alertas del área prioritaria.
      const prioOnly = ' (más de ' + defoDays + ' días: solo área prioritaria)';
      if (!defoOpts.some(([x]) => x === defoDays)) defoOpts.push([defoDays, `últimos ${defoDays} días`]);
      for (const [d, label] of [[90, 'últimos 90 días'], [182, 'últimos 6 meses'], [365, 'último año'], [730, 'últimos 2 años']]) {
        if (d > defoDays && d < antigua.dias && !defoOpts.some(([x]) => x === d)) defoOpts.push([d, label + prioOnly]);
      }
      defoOpts.push(['', `todo (${defoDays} días; ${Math.round(antigua.dias / 365 * 10) / 10} años en el área prioritaria)`.replace('.', ',')]);
    } else {
      defoOpts.push(['', `todo (${defoDays} días)`]);
    }
    fillSelect($('#f-defo-period'), defoOpts, prefs.defoPeriod || '');
    prefs.defoPeriod = Number($('#f-defo-period').value) || null;
    const defoHint = $('#f-defo-hint');
    if (defoHint) {
      const ref = defoRef();
      defoHint.textContent = ref
        ? `Contados hasta la alerta más reciente, del ${fmtDay(ref)}: GFW publica con días o semanas de atraso.`
        : 'Contados hasta la alerta más reciente: GFW publica con días o semanas de atraso.';
    }
    const lv = $('#f-levels');
    lv.innerHTML = '';
    const present = LEVELS.filter((l) => !live || live.areas.some((a) => a.nivel === l));
    for (const l of present) {
      const lab = document.createElement('label');
      lab.className = 'check';
      lab.innerHTML = `<input type="checkbox" ${prefs.levels[l] !== false ? 'checked' : ''}> ${esc(M.levelOption(l))}`;
      lab.querySelector('input').addEventListener('change', (ev) => {
        prefs.levels[l] = ev.target.checked; savePrefs(); renderData();
      });
      lv.appendChild(lab);
    }
    $('#fires-sort').value = prefs.firesSort;
    $('#defo-sort').value = prefs.defoSort;
    $('#f-defo-fire').value = prefs.defoFire || '';
    fillSelect($('#near-km'), NEAR_OPTIONS.map((k) => [k, k ? `hasta ${k} km` : 'sin límite']), prefs.nearKm);
  }
  function bindFilterEvents() {
    $('#f-fire-period').addEventListener('change', (e) => { prefs.firePeriod = Number(e.target.value) || null; savePrefs(); renderFires(); });
    $('#f-fire-conf').addEventListener('change', (e) => { prefs.fireConf = e.target.value; savePrefs(); renderFires(); });
    $('#f-fire-frp').addEventListener('change', (e) => {
      const v = Number(e.target.value);
      prefs.fireFrp = Number.isFinite(v) && v > 0 ? v : 0;
      e.target.value = prefs.fireFrp;
      savePrefs(); renderFires();
    });
    $('#f-defo-period').addEventListener('change', (e) => {
      prefs.defoPeriod = Number(e.target.value) || null;
      prefs.defoPeriodElegido = true;
      savePrefs(); renderDefo(); renderLegend();
    });
    $('#f-defo-fire').addEventListener('change', (e) => { prefs.defoFire = e.target.value; savePrefs(); renderDefo(); });
    $('#fires-sort').addEventListener('change', (e) => { prefs.firesSort = e.target.value; savePrefs(); renderFires(); });
    $('#act-sort').value = prefs.actSort;
    $('#act-sort').addEventListener('change', (e) => {
      prefs.actSort = e.target.value;
      prefs.actSortElegido = true;
      savePrefs(); renderActive();
    });
    for (const box of $$('#act-types input')) {
      box.checked = prefs.actTypes[box.value] !== false;
      box.addEventListener('change', () => { prefs.actTypes[box.value] = box.checked; savePrefs(); renderActive(); });
    }
    $('#act-fit').addEventListener('click', fitActive);
    $('#near-btn').addEventListener('click', (e) => onNearClick(e.currentTarget));
    $('#toast').addEventListener('click', hideToast);
    $('#near-km').addEventListener('change', (e) => {
      prefs.nearKm = Number(e.target.value) || 0;
      savePrefs();
      renderFires();
      if (userPos && prefs.firesSort === 'distancia' && nearRing) {
        map.flyToBounds(nearRing.getBounds(), Object.assign({ duration: 0.6 }, mapFitPadding()));
      }
    });
    $('#risk-index').addEventListener('change', (e) => {
      prefs.riskIndex = e.target.value;
      if (prefs.riskIndex !== 'ffwi' && !prefs.capas.riesgo) { prefs.capas.riesgo = true; renderOverlayControls(); restack(); }
      savePrefs(); renderRisk(); renderLegend();
    });
    $('#risk-hour').addEventListener('change', (e) => {
      prefs.riskHour = e.target.value === 'max' ? 'max' : Number(e.target.value);
      savePrefs(); renderRisk(); renderLegend();
    });
    for (const sel of $$('.day-select')) sel.addEventListener('change', (e) => setHistDay(e.target.value || null));
    $('#share-copy').addEventListener('click', async () => {
      const text = $('#share-text').value;
      try {
        await navigator.clipboard.writeText(text);
        $('#share-msg').textContent = 'Texto copiado.';
      } catch (e) {
        $('#share-text').select();
        $('#share-msg').textContent = 'Seleccione el texto y cópielo.';
      }
    });
    $('#share-modal').addEventListener('click', (e) => { if (e.target.closest('[data-share-close]')) closeShareSheet(); });
    window.addEventListener('hashchange', () => {
      const sh = parseShareHash();
      if (sh) { pendingShare = sh; handleSharedFoco(); }
      const vid = parseVerifHash();
      if (vid) vrShow(vid);
    });
    $('#defo-sort').addEventListener('change', (e) => { prefs.defoSort = e.target.value; savePrefs(); renderDefo(); });
  }
  function selectTab(name, opts) {
    opts = opts || {};
    if (!$(`[data-panel="${name}"]`)) name = 'mapa';
    const changed = prefs.tab !== name;
    prefs.tab = name;
    savePrefs();
    for (const b of $$('.tabs [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const b of $$('.bottom-nav [data-tab]')) {
      if (b.dataset.tab === name) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
    for (const b of $$('#more-menu [data-tab]')) b.classList.toggle('is-current', b.dataset.tab === name);
    for (const p of $$('.tabpanel')) p.hidden = p.dataset.panel !== name;
    if (changed) closeDetail();
    if (name === 'ajustes' && !ajLoadedFrom) loadAjustesFromGitHub(true);
    if (name === 'verificar' && changed) vrLoad().then(() => vrFlush(false));
    closeMenu();
    if (isPhone() && opts.expand && sheetSnap === 'collapsed') setSheet('half');
    if (changed) $('#sheet-scroll').scrollTop = 0;
  }

  // ------------------------------------------------------- botón de actualizar
  // 🔄 en la barra superior. Primero vuelve a leer data/alertas.json (por si GitHub ya publicó
  // algo más nuevo). Si no hay nada nuevo y el navegador tiene guardado el token de GitHub
  // (Ajustes → Guardar en GitHub), pide una ejecución del workflow, igual que «Actualizar
  // ahora», y vuelve a leer los datos cada REFRESH_POLL_MS hasta que llega la publicación
  // nueva o pasan REFRESH_MAX_MS. Sin token lleva a Ajustes para escribirlo: la página es
  // pública y sin token cualquiera podría lanzar ejecuciones.
  const REFRESH_POLL_MS = 30 * 1000;
  const REFRESH_MAX_MS = 15 * 60 * 1000;
  let refreshWatch = null;
  const publishedAt = () => ((LIVE || DATA) && (LIVE || DATA).generado) || '';
  function setRefreshBusy(on) {
    const btn = $('#refresh-btn');
    if (!btn) return;
    btn.disabled = on;
    btn.classList.toggle('is-busy', on);
    btn.setAttribute('aria-busy', String(on));
    const label = on ? 'Actualizando: esperando los datos nuevos de GitHub' : 'Actualizar el mapa';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  function stopRefreshWatch() {
    if (refreshWatch) clearInterval(refreshWatch.timer);
    refreshWatch = null;
    setRefreshBusy(false);
  }
  function watchNewData(before) {
    stopRefreshWatch();
    setRefreshBusy(true);
    const started = Date.now();
    const tick = async () => {
      if (!refreshWatch || refreshWatch.busy) return;
      refreshWatch.busy = true;
      try {
        await loadData(false);
      } finally {
        if (refreshWatch) refreshWatch.busy = false;
      }
      if (!refreshWatch) return;
      const now = publishedAt();
      if (now && now > before) {
        stopRefreshWatch();
        toast(`Mapa actualizado: datos publicados ${fmtDateTime(now)}.`);
      } else if (Date.now() - started > REFRESH_MAX_MS) {
        stopRefreshWatch();
        toast('GitHub no publicó datos nuevos en 15 minutos. Revise la ejecución en GitHub Actions.');
      }
    };
    refreshWatch = { timer: setInterval(tick, REFRESH_POLL_MS), busy: false };
  }
  function askForToken(msg) {
    selectTab('ajustes', { expand: true });
    const box = $('#gh-box');
    if (box && !box.hidden) {
      box.open = true;
      const input = $('#gh-token');
      if (input) input.focus({ preventScroll: false });
    }
    toast(msg);
  }
  // Lleva a Ajustes para escribir el código de acceso (o, si esta publicación no tiene
  // intermediario, el token de GitHub).
  function askForAccess(msg) {
    if (!interUrl()) { askForToken(msg); return; }
    selectTab('ajustes', { expand: true });
    const box = $('#acc-box');
    if (box && !box.hidden) {
      box.open = true;
      const input = $('#acc-code');
      if (input) input.focus({ preventScroll: false });
    }
    toast(msg);
  }
  async function refreshNow() {
    const btn = $('#refresh-btn');
    if (!btn || btn.disabled) return;
    if (navigator.onLine === false) {
      toast('Sin conexión: el mapa se actualizará solo al volver la señal.');
      return;
    }
    const before = publishedAt();
    setRefreshBusy(true);
    try {
      await loadData(false);
    } catch (e) { /* loadData ya muestra sus avisos */ }
    const after = publishedAt();
    if (after && after > before) {
      setRefreshBusy(false);
      toast(`Mapa al día: se cargaron los datos publicados ${fmtDateTime(after)}.`);
      return;
    }
    const rp = repo();
    if (!rp || !rp.rama || !rp.workflow) {
      setRefreshBusy(false);
      toast('Datos recargados. Esta publicación no indica su repositorio de GitHub, así que no se puede pedir una ejecución desde aquí.');
      return;
    }
    if (!getToken() && !getCode()) {
      setRefreshBusy(false);
      if (interUrl()) askForAccess('Para pedir datos nuevos escriba su código de acceso en Ajustes («Acceso con código»).');
      else askForToken('Para pedir datos nuevos a GitHub, escriba su token (Actions: Read and write) en «Guardar en GitHub» y marque «Recordar en este navegador».');
      return;
    }
    if (!getToken()) {
      // Por el intermediario: pide una ejecución salvo que haya una en curso o reciente.
      let res;
      try {
        res = await inter('/api/actualizar', { method: 'POST' });
      } catch (e) {
        setRefreshBusy(false);
        if (e.status === 401) askForAccess(`No se pudo pedir la ejecución: ${e.message}`);
        else toast(`No se pudo pedir la ejecución: ${e.message}.`);
        return;
      }
      toast(res && res.pedida ? 'Ejecución pedida. El mapa se actualizará solo en unos minutos.'
        : res && res.en_curso ? 'Ya hay una actualización en curso: el mapa se actualizará solo en unos minutos.'
          : 'Alguien pidió una actualización hace menos de 10 minutos: el mapa se actualizará solo.');
      watchNewData(before);
      return;
    }
    try {
      await gh(`/repos/${rp.nombre}/actions/workflows/${encodeURIComponent(rp.workflow)}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: rp.rama }),
      });
    } catch (e) {
      setRefreshBusy(false);
      if (/GitHub (401|403|404)/.test(e.message)) askForToken(`No se pudo pedir la ejecución: ${e.message}.`);
      else toast(`No se pudo pedir la ejecución: ${e.message}.`);
      return;
    }
    toast('Ejecución pedida a GitHub. El mapa se actualizará solo en unos minutos.');
    watchNewData(before);
  }

  // ---------------------------------------------------------------- ajustes
  const AJ_DEFAULTS = {
    incendios: { activar: true, confianza_minima: 'nominal', frp_minimo: 0, dias_mapa: 2 },
    deforestacion: { activar: true, confianza_minima: 'high', dias_revision: 45 },
    riesgo: { activar: true, dias_pronostico: 3, umbral_alto: 50, umbral_muy_alto: 75, avisar_en: ['PRIORITARIA', 'INTERMEDIA'] },
    avisar_niveles: { PRIORITARIA: true, INTERMEDIA: true, BAJA: true },
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  // Mismas reglas que forestalert/ajustes.py (validate).
  function validateAjustes(data) {
    if (data === null || data === undefined) data = {};
    if (typeof data !== 'object' || Array.isArray(data)) throw new Error('el archivo debe ser un mapa YAML');
    const unknown = Object.keys(data).filter((k) => !(k in AJ_DEFAULTS));
    if (unknown.length) throw new Error(`secciones desconocidas: ${unknown.join(', ')}`);
    const out = clone(AJ_DEFAULTS);
    for (const [section, values] of Object.entries(data)) {
      if (values === null || values === undefined) continue;
      if (typeof values !== 'object' || Array.isArray(values)) throw new Error(`'${section}' debe ser un mapa`);
      const bad = Object.keys(values).filter((k) => !(k in AJ_DEFAULTS[section]));
      if (bad.length) throw new Error(`opciones desconocidas en '${section}': ${bad.join(', ')}`);
      Object.assign(out[section], values);
    }
    const bool = (v, n) => { if (typeof v !== 'boolean') throw new Error(`${n} debe ser true o false`); return v; };
    const choice = (v, opts, n) => {
      const s = String(v).trim().toLowerCase();
      if (!opts.includes(s)) throw new Error(`${n} debe ser uno de: ${opts.join(', ')}`);
      return s;
    };
    const number = (v, lo, hi, n, integer) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${n} debe ser un número`);
      if (v < lo || v > hi) throw new Error(`${n} debe estar entre ${lo} y ${hi}`);
      if (integer && !Number.isInteger(v)) throw new Error(`${n} debe ser un número entero`);
      return v;
    };
    const i = out.incendios; const d = out.deforestacion; const r = out.riesgo; const n = out.avisar_niveles;
    i.activar = bool(i.activar, 'incendios.activar');
    i.confianza_minima = choice(i.confianza_minima, ['low', 'nominal', 'high'], 'incendios.confianza_minima');
    i.frp_minimo = number(i.frp_minimo, 0, 10000, 'incendios.frp_minimo');
    i.dias_mapa = number(i.dias_mapa, 1, 7, 'incendios.dias_mapa', true);
    d.activar = bool(d.activar, 'deforestacion.activar');
    d.confianza_minima = choice(d.confianza_minima, ['nominal', 'high', 'highest'], 'deforestacion.confianza_minima');
    d.dias_revision = number(d.dias_revision, 7, 180, 'deforestacion.dias_revision', true);
    r.activar = bool(r.activar, 'riesgo.activar');
    r.dias_pronostico = number(r.dias_pronostico, 1, 7, 'riesgo.dias_pronostico', true);
    r.umbral_alto = number(r.umbral_alto, 1, 200, 'riesgo.umbral_alto');
    r.umbral_muy_alto = number(r.umbral_muy_alto, 1, 200, 'riesgo.umbral_muy_alto');
    if (r.umbral_muy_alto <= r.umbral_alto) throw new Error('riesgo.umbral_muy_alto debe ser mayor que riesgo.umbral_alto');
    if (r.avisar_en === null || r.avisar_en === undefined) r.avisar_en = [];
    if (!Array.isArray(r.avisar_en)) throw new Error('riesgo.avisar_en debe ser una lista');
    const lv = r.avisar_en.map((x) => String(x).trim().toUpperCase());
    for (const x of lv) if (!LEVELS.includes(x)) throw new Error(`riesgo.avisar_en admite solo ${LEVELS.join(', ')}`);
    r.avisar_en = LEVELS.filter((x) => lv.includes(x));
    for (const k of LEVELS) n[k] = bool(n[k], `avisar_niveles.${k}`);
    return out;
  }
  // Mismo formato que forestalert/ajustes.py (to_yaml).
  function toYaml(aj) {
    const i = aj.incendios; const d = aj.deforestacion; const r = aj.riesgo; const n = aj.avisar_niveles;
    const b = (v) => (v ? 'true' : 'false');
    const nm = (v) => String(v);
    return '# Ajustes sencillos de ForestAlert. Se pueden editar aquí o desde la página web.\n' +
      '# La configuración técnica (áreas, capas, canales) está en config.yaml.\n' +
      '\n' +
      'incendios:  # NASA FIRMS, NOAA GOES-19 y Sentinel-3 (si está activado)\n' +
      `  activar: ${b(i.activar)}  # false = no avisar incendios (el mapa los sigue mostrando)\n` +
      `  confianza_minima: ${i.confianza_minima}  # low | nominal | high\n` +
      `  frp_minimo: ${nm(i.frp_minimo)}  # potencia radiativa mínima en MW (0 = sin filtro)\n` +
      `  dias_mapa: ${i.dias_mapa}  # días de detecciones en el mapa (1-7)\n` +
      '\n' +
      'deforestacion:  # Global Forest Watch (requiere GFW_API_KEY)\n' +
      `  activar: ${b(d.activar)}\n` +
      `  confianza_minima: ${d.confianza_minima}  # nominal | high | highest\n` +
      `  dias_revision: ${d.dias_revision}  # ventana de búsqueda de alertas (7-180 días)\n` +
      '\n' +
      'riesgo:  # pronóstico meteorológico de riesgo de incendio (índice de Fosberg, Open-Meteo)\n' +
      `  activar: ${b(r.activar)}\n` +
      `  dias_pronostico: ${r.dias_pronostico}  # días hacia adelante que se vigilan (1-7)\n` +
      `  umbral_alto: ${nm(r.umbral_alto)}  # FFWI desde el que el riesgo es ALTO\n` +
      `  umbral_muy_alto: ${nm(r.umbral_muy_alto)}  # FFWI desde el que es MUY ALTO\n` +
      `  avisar_en: [${r.avisar_en.join(', ')}]  # niveles que reciben avisos de riesgo\n` +
      '\n' +
      'avisar_niveles:  # enviar mensajes de cada nivel (el mapa los muestra siempre)\n' +
      `  PRIORITARIA: ${b(n.PRIORITARIA)}\n` +
      `  INTERMEDIA: ${b(n.INTERMEDIA)}\n` +
      `  BAJA: ${b(n.BAJA)}\n`;
  }

  const form = $('#aj-form');
  function fillForm(aj) {
    for (const el of form.elements) {
      if (!el.name || !el.name.includes('.')) continue;
      const [section, key] = el.name.split('.');
      const v = aj[section][key];
      if (el.name === 'riesgo.avisar_en') el.checked = v.includes(el.value);
      else if (el.type === 'checkbox') el.checked = Boolean(v);
      else el.value = String(v);
    }
  }
  function readForm() {
    const out = clone(AJ_DEFAULTS);
    out.riesgo.avisar_en = [];
    for (const el of form.elements) {
      if (!el.name || !el.name.includes('.')) continue;
      const [section, key] = el.name.split('.');
      if (el.name === 'riesgo.avisar_en') { if (el.checked) out.riesgo.avisar_en.push(el.value); continue; }
      if (el.type === 'checkbox') out[section][key] = el.checked;
      else if (el.type === 'number') out[section][key] = el.value.trim() === '' ? NaN : Number(el.value);
      else if (/^\d+$/.test(el.value)) out[section][key] = Number(el.value);
      else out[section][key] = el.value;
    }
    return out;
  }
  function formAjustes() {
    const err = $('#aj-error');
    try {
      const aj = validateAjustes(readForm());
      err.hidden = true;
      return aj;
    } catch (e) {
      err.hidden = false;
      err.textContent = 'Revise los ajustes: ' + e.message;
      return null;
    }
  }
  function ajMsg(text, kind) {
    const m = $('#aj-msg');
    m.className = 'msg' + (kind ? ' ' + kind : '');
    m.innerHTML = text;
  }

  const repo = () => (DATA && DATA.repositorio) || null;
  function getToken() {
    const t = $('#gh-token').value.trim();
    return t || memoryToken || '';
  }
  // --- acceso con código (intermediario para guardaparques, worker/ del repositorio). Sin token
  // de GitHub, la pestaña Verificar, sus fotos y el botón 🔄 van por el intermediario con el
  // código de acceso de cada persona; el token de GitHub queda guardado solo en el intermediario.
  // Si hay token escrito en Ajustes, se usa el token (GitHub directo) y no el código.
  const interUrl = () => {
    const rp = repo();
    const u = rp && typeof rp.intermediario === 'string' ? rp.intermediario.trim().replace(/\/+$/, '') : '';
    return /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~/-]*)?$/.test(u) ? u : '';
  };
  function getCode() {
    if (!interUrl()) return '';
    const el = $('#acc-code');
    const c = el ? el.value.trim() : '';
    return c || memoryCode || '';
  }
  // 'token' (GitHub directo), 'codigo' (intermediario) o '' (ninguno de los dos).
  const accessMode = () => (getToken() ? 'token' : getCode() ? 'codigo' : '');
  // Llama al intermediario. opts.raw: devuelve la respuesta (para las fotos) en vez del JSON.
  async function inter(path, opts) {
    opts = opts || {};
    const base = interUrl();
    const code = getCode();
    if (!base || !code) {
      const e = new Error('Escriba su código de acceso en Ajustes.');
      e.status = 401;
      throw e;
    }
    let r;
    try {
      r = await fetch(base + path, {
        method: opts.method || 'GET',
        body: opts.body,
        cache: 'no-store',
        headers: Object.assign({ Authorization: 'Bearer ' + code }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      });
    } catch (e) {
      throw new Error('el intermediario no responde (sin señal, o todavía no está instalado)');
    }
    if (r.ok && opts.raw) return r;
    let data = null;
    try { data = await r.json(); } catch (e) { /* sin cuerpo JSON */ }
    if (r.ok) return data;
    const err = new Error((data && data.error) || (r.status === 401 ? 'Código de acceso no válido o anulado.' : `el intermediario respondió ${r.status}`));
    err.status = r.status;
    if (data && data.privado) err.privado = data.privado;
    throw err;
  }
  async function gh(path, opts) {
    const token = getToken();
    if (!token) throw new Error('Escriba el token de GitHub.');
    const r = await fetch('https://api.github.com' + path, Object.assign({}, opts, {
      headers: Object.assign({
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: 'Bearer ' + token,
      }, (opts && opts.headers) || {}),
    }));
    if (r.ok) return r.status === 204 ? null : r.json();
    let detail = '';
    try { detail = (await r.json()).message || ''; } catch (e) { /* sin cuerpo */ }
    const why = {
      401: 'token no válido o caducado',
      403: 'el token no tiene permiso suficiente (Contents / Actions: Read and write) o no incluye este repositorio',
      404: 'no encontrado: compruebe que el token incluye este repositorio',
      409: 'conflicto: el archivo cambió mientras se guardaba; recargue e intente de nuevo',
      422: 'GitHub rechazó la petición',
    }[r.status] || 'error';
    const err = new Error(`GitHub ${r.status}: ${why}${detail ? ' (' + detail + ')' : ''}`);
    err.status = r.status;
    throw err;
  }
  function b64encode(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let k = 0; k < bytes.length; k += 1) bin += String.fromCharCode(bytes[k]);
    return btoa(bin);
  }
  function b64decode(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
    return new TextDecoder().decode(bytes);
  }
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

  let yamlPromise = null;
  function ensureYaml() {
    if (window.jsyaml) return Promise.resolve(window.jsyaml);
    if (!yamlPromise) {
      yamlPromise = new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = 'vendor/js-yaml.min.js';
        sc.async = true;
        sc.onload = () => (window.jsyaml ? resolve(window.jsyaml) : reject(new Error('js-yaml no se cargó')));
        sc.onerror = () => { yamlPromise = null; reject(new Error('No se pudo cargar el lector de YAML (sin conexión)')); };
        document.head.appendChild(sc);
      });
    }
    return yamlPromise;
  }

  async function loadAjustesFromGitHub(silent) {
    const rp = repo();
    if (!rp || !rp.rama) {
      if (!silent) ajMsg('No se conoce el repositorio (la página no se generó en GitHub Actions).', 'err');
      return;
    }
    try {
      let text;
      if (getToken()) {
        const res = await gh(`/repos/${rp.nombre}/contents/${encPath(rp.ajustes)}?ref=${encodeURIComponent(rp.rama)}`);
        text = b64decode(res.content);
      } else {
        const url = `https://raw.githubusercontent.com/${rp.nombre}/${encPath(rp.rama)}/${encPath(rp.ajustes)}?t=${Date.now()}`;
        const r = await fetch(url, { cache: 'no-store' });
        if (r.status === 404) {
          ajLoadedFrom = 'github';
          $('#aj-origin').textContent = 'El repositorio aún no tiene ajustes.yaml: al guardar se creará con estos valores.';
          return;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        text = await r.text();
      }
      const yaml = await ensureYaml();
      const aj = validateAjustes(yaml.load(text));
      fillForm(aj);
      ajLoadedFrom = 'github';
      $('#aj-origin').innerHTML = `Valores actuales de <code>${esc(rp.ajustes)}</code> en GitHub (rama ${esc(rp.rama)}).`;
      if (!silent) ajMsg('Ajustes recargados desde GitHub.', 'ok');
    } catch (e) {
      if (!silent) ajMsg('No se pudieron leer los ajustes de GitHub: ' + esc(e.message), 'err');
    }
  }

  async function saveAjustes() {
    const aj = formAjustes();
    if (!aj) return;
    const rp = repo();
    if (!rp || !rp.rama) { ajMsg('No se conoce el repositorio: use «Copiar YAML» y edítelo en GitHub.', 'err'); return; }
    const btn = $('#gh-save');
    btn.disabled = true;
    try {
      rememberToken();
      const text = toYaml(aj);
      const path = `/repos/${rp.nombre}/contents/${encPath(rp.ajustes)}`;
      let sha;
      let current = null;
      try {
        const res = await gh(`${path}?ref=${encodeURIComponent(rp.rama)}`);
        sha = res.sha;
        current = b64decode(res.content);
      } catch (e) {
        if (!/GitHub 404/.test(e.message)) throw e;
      }
      if (current === text) {
        ajMsg('Sin cambios: el archivo de GitHub ya tiene estos ajustes.', 'ok');
      } else {
        await gh(path, {
          method: 'PUT',
          body: JSON.stringify({
            message: 'Ajustes de alertas actualizados desde la página web',
            content: b64encode(text),
            branch: rp.rama,
            ...(sha ? { sha } : {}),
          }),
        });
        ajMsg('Ajustes guardados en GitHub.', 'ok');
      }
      ajLoadedFrom = 'github';
      if ($('#gh-dispatch').checked) await runWorkflow(true);
    } catch (e) {
      ajMsg(esc(e.message), 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function runWorkflow(afterSave) {
    const rp = repo();
    if (!rp || !rp.rama) { ajMsg('No se conoce el repositorio.', 'err'); return; }
    const btn = $('#gh-run');
    btn.disabled = true;
    try {
      rememberToken();
      await gh(`/repos/${rp.nombre}/actions/workflows/${encodeURIComponent(rp.workflow)}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: rp.rama }),
      });
      const link = `https://github.com/${rp.nombre}/actions/workflows/${encodeURIComponent(rp.workflow)}`;
      ajMsg(`${afterSave ? 'Ajustes guardados. ' : ''}Ejecución solicitada: el mapa se actualizará en unos minutos ` +
        `(<a href="${esc(link)}" target="_blank" rel="noopener">ver en GitHub Actions</a>).`, 'ok');
      watchNewData(publishedAt());
    } catch (e) {
      ajMsg(`${afterSave ? 'Ajustes guardados, pero no se pudo lanzar la ejecución: ' : ''}${esc(e.message)}`, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  function rememberToken() {
    const t = $('#gh-token').value.trim();
    if (t) memoryToken = t;
    if ($('#gh-remember').checked && memoryToken) storage.set(TOKEN_KEY, memoryToken);
    else storage.del(TOKEN_KEY);
  }

  function renderAjustes() {
    if (!DATA) return;
    if (!ajLoadedFrom) {
      fillForm(validateAjustes(DATA.ajustes));
      $('#aj-origin').textContent = `Ajustes en vigor en la última ejecución (${fmtDateTime(DATA.generado)}).`;
    }
    const rp = repo();
    const edit = $('#aj-edit');
    if (rp && rp.rama) {
      edit.hidden = false;
      edit.href = `https://github.com/${rp.nombre}/edit/${encPath(rp.rama)}/${encPath(rp.ajustes)}`;
      $('#gh-box').hidden = false;
      $('#aj-reload').hidden = false;
    } else {
      edit.hidden = true;
      $('#gh-box').hidden = true;
      $('#aj-reload').hidden = true;
    }
    const tick = (on) => (on ? '✓' : '—');
    const gfwOff = DATA.fuentes && DATA.fuentes.gfw && DATA.fuentes.gfw.estado === 'desactivada';
    $('#aj-areas').innerHTML = `<thead><tr><th>Área</th><th>Mensajes</th><th>Incendios</th><th>Deforest.</th><th>Riesgo</th></tr></thead>
      <tbody>${DATA.areas.map((a) => `<tr><td>${a.nivel ? `${badgeFor(a.nivel)} ` : ''}${esc(a.nombre)}</td>
        <td>${a.avisa ? 'sí' : 'no'}</td><td>${tick(a.fuentes.includes('firms') || a.fuentes.includes('goes') || a.fuentes.includes('sentinel3'))}</td>
        <td>${gfwOff ? 'sin clave' : tick(a.fuentes.includes('gfw'))}</td><td>${tick(a.fuentes.includes('fire_weather'))}</td></tr>`).join('')}</tbody>`;
  }

  function bindAjustesEvents() {
    const saved = storage.get(TOKEN_KEY);
    if (saved) { memoryToken = saved; $('#gh-token').value = saved; $('#gh-remember').checked = true; }
    form.addEventListener('change', () => formAjustes());
    form.addEventListener('submit', (e) => e.preventDefault());
    $('#gh-save').addEventListener('click', saveAjustes);
    $('#gh-run').addEventListener('click', () => runWorkflow(false));
    $('#gh-remember').addEventListener('change', rememberToken);
    $('#aj-reload').addEventListener('click', () => loadAjustesFromGitHub(false));
    $('#aj-copy').addEventListener('click', async () => {
      const aj = formAjustes();
      if (!aj) return;
      const text = toYaml(aj);
      try {
        await navigator.clipboard.writeText(text);
        ajMsg('YAML copiado. Péguelo en ajustes.yaml en GitHub («Editar en GitHub»).', 'ok');
      } catch (e) {
        ajMsg(`No se pudo copiar automáticamente; copie este texto:<pre>${esc(text)}</pre>`, 'err');
      }
    });
  }

  // ------------------------------------------------------------------- datos
  function indexData() {
    areaById = {};
    focoById = {};
    zonaById = {};
    if (!DATA) return;
    for (const a of DATA.areas) areaById[a.id] = a;
    for (const f of DATA.incendios.focos) focoById[f.id] = f;
    for (const z of DATA.deforestacion.zonas) zonaById[z.id] = z;
    // Datos nuevos: si falló, se vuelve a intentar; si se descargó hace más de 12 h, se renueva
    // (el archivo se rehace cada semana y se junta con la ventana de alertas.json).
    if (oldDefoState === 'error') oldDefoState = 'no';
    if (oldDefoState === 'ok' && OLD_DEFO && Date.now() - OLD_DEFO.leido > 12 * 3600000) oldDefoState = 'no';
    if (OLD_DEFO) indexOldZones();
  }
  function renderData() {
    renderHeader();
    renderFires();
    renderDefo();
    renderRayos();
    renderLluvia();
    // Las casillas «Rayos» y «Lluvia» solo aparecen si los datos traen la capa (fuente activada).
    try { renderOverlayControls(); } catch (err) { /* el mapa sigue */ }
    renderRisk();
    renderRiskAlerts();
    renderActive();
    renderLegend();
    renderDownloads();
  }
  function rememberForOffline(url, response) {
    if (!response || !response.ok) return;
    // En algunos contextos (navegación privada, marcos aislados) acceder a la caché lanza.
    try {
      if (!('caches' in window)) return;
      caches.open(SHELL_CACHE).then((cache) => cache.put(url, response)).catch(() => {});
    } catch (e) { /* sin caché: la página sigue funcionando en línea */ }
  }
  async function fetchJson(url, meta) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const guardado = r.headers.get('X-ForestAlert-Sin-Red') || '';
    if (meta) meta.guardado = guardado;
    if (!guardado) rememberForOffline(url, r.clone());
    return r.json();
  }
  // Las filas compactas de alertas.json (deforestación) vuelven a ser objetos, como antes:
  // { campos: [...], valores: { campo: [lista de valores] }, filas: [[...], ...] }. En los campos
  // con lista de valores la fila guarda el índice; en el resto, el valor.
  function decodeRows(block) {
    if (!block || !Array.isArray(block.campos) || !Array.isArray(block.filas)) return [];
    const vals = block.valores || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(vals, k) && Array.isArray(vals[k]);
    return block.filas.map((row) => {
      const o = {};
      block.campos.forEach((k, i) => {
        const v = row[i];
        o[k] = has(k) && v !== null && v !== undefined ? vals[k][v] : v;
      });
      return o;
    });
  }
  // deforestacion.puntos viene vacío junto a las filas (para páginas con el app.js anterior).
  function expandData(d) {
    const de = d && d.deforestacion;
    if (de && de.filas) {
      de.puntos = decodeRows(de.filas);
      delete de.filas;
    }
    return d;
  }
  // Lo que se perdería al recargar: navegación hacia un punto, una ventana abierta (formulario de
  // verificación, compartir…), algo que se está escribiendo o la espera del botón 🔄.
  function reloadState() {
    const a = document.activeElement;
    const typing = !!a && (a.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !a.readOnly && !a.disabled));
    return {
      navigating: !!NAV.dest,
      modalOpen: !!document.querySelector('.v-modal:not([hidden])'),
      typing,
      refreshing: !!refreshWatch,
    };
  }
  // Recarga para usar la versión nueva, guardando antes la vista del mapa y el modo de la
  // ubicación para reponerlos al abrir.
  function appReload() {
    if (appReloading) return;
    appReloading = true;
    try {
      const c = map.getCenter();
      sessionStorage.setItem(UPD.SNAPSHOT_KEY, UPD.snapshot({ lat: c.lat, lon: c.lng, zoom: map.getZoom() }, LOC.mode, Date.now()));
    } catch (e) { /* sin sessionStorage: abre en el área prioritaria */ }
    location.reload();
  }
  // Pregunta al navegador si hay un sw.js nuevo (como mucho una vez por minuto). Si lo hay, se
  // instala solo y su controllerchange decide si recargar.
  function checkAppUpdate() {
    if (!swReg || appReloading || navigator.onLine === false) return;
    const now = Date.now();
    if (!UPD.shouldCheck(lastSwCheck, now)) return;
    lastSwCheck = now;
    try { swReg.update().catch(() => {}); } catch (e) { /* navegador sin update(): se revisa al abrir */ }
  }
  // La página volvió a la vista (pestaña o app en primer plano, o vuelta atrás desde otra página).
  function onShown() {
    shownAt = Date.now();
    if (appUpdateReady && UPD.canReload(reloadState())) { appReload(); return; }
    checkAppUpdate();
    if (!DATA) return;
    if (UPD.shouldReloadData(lastDataLoad, Date.now()) && navigator.onLine !== false) {
      loadData(false).then(() => vrLoad()).catch(() => {});
    } else {
      tickHeader();
    }
  }
  async function prepareOffline() {
    if (!('serviceWorker' in navigator)) return;
    try {
      // Una versión nueva del worker toma el control en segundos (skipWaiting + claim). Si la
      // página acaba de abrirse o de volver a la vista y no hay nada en curso, se recarga sola para
      // usar el app.js nuevo; si ya se estaba usando, se ofrece un botón para no cortar lo que se
      // esté haciendo, y se recarga sola la próxima vez que vuelva a la vista (onShown).
      // En la primera visita el worker toma el control de la página sin que haya nada que
      // actualizar; los cambios de control siguientes sí son versiones nuevas.
      let hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) { hadController = true; return; }
        if (appReloading) return;
        if (UPD.shouldAutoReload(Object.assign({
          now: Date.now(), shownAt, hidden: document.visibilityState === 'hidden',
        }, reloadState()))) {
          appReload();
          return;
        }
        appUpdateReady = true;
        renderHeader();
      });
      const ready = navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' })
        .then((reg) => { swReg = reg; lastSwCheck = Date.now(); return navigator.serviceWorker.ready; });
      await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 4000))]);
      // Que el navegador no borre la caché (datos y teselas vistas) cuando le falte espacio. Se
      // pregunta antes si ya está concedido: algunos navegadores muestran un permiso cada vez.
      if (navigator.storage && navigator.storage.persisted && navigator.storage.persist) {
        navigator.storage.persisted().then((ok) => (ok ? true : navigator.storage.persist())).catch(() => {});
      }
    } catch (e) { /* la página sigue funcionando en línea */ }
  }
  async function loadData(first) {
    let fresh;
    const meta = {};
    const seq = ++loadSeq;
    try {
      fresh = await fetchJson('data/alertas.json', meta);
      if (!meta.guardado) lastDataLoad = Date.now();
    } catch (e) {
      if (seq !== loadSeq) return; // ya llegó una carga posterior
      if (first) {
        const banner = $('#banner');
        banner.hidden = false;
        banner.textContent = 'Todavía no hay datos publicados. Se generan en cada ejecución del workflow de GitHub Actions.';
        $('#updated').textContent = 'Sin datos';
        syncChromeVars();
      }
      return;
    }
    if (seq !== loadSeq) return; // llegó tarde: ya se mostró una carga posterior
    if (fresh && Number(fresh.version) > DATA_VERSION_MAX) {
      // Datos de una versión que esta página no sabe leer: se queda con los que tiene.
      newerData = true;
      if (DATA) {
        renderHeader();
      } else {
        const banner = $('#banner');
        banner.hidden = false;
        banner.textContent = 'Hay una versión nueva de ForestAlert: cierre la página y vuelva a abrirla.';
        syncChromeVars();
      }
      return;
    }
    newerData = false;
    expandData(fresh);
    offlineData = meta.guardado;
    if (LIVE && fresh.generado <= LIVE.generado) { renderHeader(); return; } // igual o más viejo (copia guardada)
    LIVE = fresh;
    if (!first) loadRegistro(); // el registro se publica junto con cada actualización
    if (histDay && !first) {
      // Se sigue en el día pasado: solo se actualiza la cabecera y el índice del archivo.
      renderHeader();
      renderDownloads();
      loadHistIndex();
      return;
    }
    DATA = fresh;
    indexData();
    if (first) {
      // El mapa abre con zoom al área prioritaria; sin ella en los datos, en la vista general.
      // En el teléfono la hoja inferior arranca plegada (init), así que se descuenta esa altura.
      if (!fitPriority(false, 'collapsed')) {
        const [w, s, e, n] = DATA.vista;
        map.fitBounds([[s, w], [n, e]]);
      }
    }
    renderFilterControls();
    renderData();
    renderAjustes();
    accOnData();
  }
  function rerender() {
    renderFires();
    renderActive();
    renderLegend();
  }

  // ------------------------------------------------------------ mi ubicación
  // El botón «Mi ubicación» sigue la posición del teléfono mientras la página está abierta
  // (watchPosition). Modos y textos en site/ubicacion.js: tocar enciende y centra; si la persona
  // arrastra el mapa, el punto sigue actualizándose pero el mapa ya no se mueve solo; tocar otra
  // vez vuelve a centrar, y tocar estando centrado apaga. Con la pantalla bloqueada o la página en
  // segundo plano el navegador deja de dar posiciones: al volver, el punto gris indica que es vieja.
  const UB = window.ForestAlertUbicacion; // site/ubicacion.js
  const LOC = {
    mode: 'off', watch: null, btn: null, fix: null, listsAt: null, timer: null,
    marker: null, accuracy: null, waiters: [], centerNext: false, errShown: 0, firstFix: true,
  };
  function locSetMode(mode) {
    LOC.mode = mode;
    const btn = LOC.btn;
    if (!btn) return;
    btn.classList.toggle('is-follow', mode === 'follow');
    btn.classList.toggle('is-show', mode === 'show');
    const label = mode === 'off' ? 'Mi ubicación'
      : mode === 'follow' ? 'Mi ubicación (el mapa la sigue): toque para volver a centrar'
        : 'Mi ubicación: toque para centrar el mapa y seguirla';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(mode !== 'off'));
  }
  function locStyle() {
    if (!LOC.marker || !LOC.fix) return;
    const old = UB.isStale(LOC.fix.t, Date.now());
    LOC.marker.setStyle(old
      ? { color: '#455a64', fillColor: '#b0bec5' }
      : { color: '#ffffff', fillColor: '#1a73e8' });
    LOC.accuracy.setStyle(old
      ? { color: '#607d8b', fillColor: '#90a4ae' }
      : { color: '#1a73e8', fillColor: '#4285f4' });
  }
  function locPopupHtml() {
    const f = LOC.fix;
    if (!f) return '';
    const now = Date.now();
    const note = UB.accuracyNote(f.acc);
    const old = UB.isStale(f.t, now);
    return `<h4>📍 Su ubicación</h4>
      <p>Lat/Lon: ${esc(UB.latLonText(f.lat, f.lon))}</p>
      <p>Precisión ${esc(UB.accuracyText(f.acc))}${note ? ` (${esc(note)})` : ''}</p>
      <p>${old ? '<b>Sin posición reciente</b>: ' : 'Leída '}${esc(UB.ageText(f.t, now))}</p>`;
  }
  // Centro de la parte del mapa que se ve (en el teléfono, entre la cabecera y la hoja inferior).
  function visibleMapCenter() {
    const size = map.getSize();
    if (!isPhone()) return L.point(size.x / 2, size.y / 2);
    const panel = $('#panel');
    const sheetH = panel ? panel.getBoundingClientRect().height : 0;
    const top = chromeTop();
    const bottom = Math.max(top + 48, size.y - sheetH - navHeight());
    return L.point(size.x / 2, (top + bottom) / 2);
  }
  function locFollow(ll, zoomIn) {
    if (zoomIn) {
      if (isPhone()) setSheet('collapsed');
      map.flyTo(ll, Math.max(map.getZoom(), 13), { duration: 0.8 });
      if (isPhone()) scheduleNudge(ll);
      return;
    }
    const c = visibleMapCenter();
    const p = map.latLngToContainerPoint(ll);
    if (UB.shouldPan(p.x - c.x, p.y - c.y, 40)) map.panBy([p.x - c.x, p.y - c.y], { animate: true, duration: 0.5 });
  }
  function locOnFix(pos) {
    if (LOC.watch === null) return; // lectura que llegó después de apagar
    const fix = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy || null, t: Date.now() };
    LOC.fix = fix;
    userPos = { lat: fix.lat, lon: fix.lon, acc: fix.acc, t: fix.t };
    if (LOC.btn) { LOC.btn.disabled = false; LOC.btn.classList.remove('is-busy'); }
    const ll = L.latLng(fix.lat, fix.lon);
    if (!LOC.marker) {
      LOC.accuracy = L.circle(ll, {
        radius: fix.acc || 0, weight: 1, fillOpacity: 0.15, interactive: false,
      });
      // Punto azul con borde blanco (se distingue de los focos, naranjas y rojos, y de la
      // deforestación, morada). Al tocarlo muestra coordenadas, precisión y edad de la lectura.
      LOC.marker = L.circleMarker(ll, { radius: 8, weight: 3, fillOpacity: 1 });
      LOC.marker.bindPopup(locPopupHtml, { autoPan: false });
    } else {
      LOC.marker.setLatLng(ll);
      LOC.accuracy.setLatLng(ll).setRadius(fix.acc || 0);
    }
    if (!map.hasLayer(LOC.accuracy)) LOC.accuracy.addTo(map);
    if (!map.hasLayer(LOC.marker)) LOC.marker.addTo(map);
    locStyle();
    // La navegación usa también estas lecturas: las dos vigilan el mismo GPS, y así la flecha y la
    // distancia no esperan a que su propia vigilancia reciba una posición nueva.
    if (NAV.dest && (!NAV.fix || NAV.fix.t < fix.t)) {
      NAV.fix = Object.assign({}, fix);
      NAV.gpsError = '';
    }
    if (LOC.marker.isPopupOpen()) LOC.marker.setPopupContent(locPopupHtml());
    const first = LOC.firstFix;
    LOC.firstFix = false;
    if (UB.shouldRefreshLists(LOC.listsAt, fix)) {
      LOC.listsAt = fix;
      renderFires();
      renderActive();
    }
    const waiters = LOC.waiters.splice(0);
    if (waiters.length) {
      // La precisión va en el resumen de la lista: un aviso flotante taparía el círculo.
      hideToast();
      for (const w of waiters) w();
    } else if (first && LOC.mode === 'follow') {
      const note = UB.accuracyNote(fix.acc);
      toast(`Ubicación en el mapa (${UB.accuracyText(fix.acc)}${note ? ', ' + note : ''}). `
        + 'Se actualiza mientras la página esté abierta.');
    }
    if (LOC.mode === 'follow') {
      locFollow(ll, LOC.centerNext);
      LOC.centerNext = false;
    }
  }
  function locOnError(err) {
    if (LOC.watch === null) return;
    const info = UB.errorInfo(err && err.code);
    if (LOC.btn) { LOC.btn.disabled = false; LOC.btn.classList.remove('is-busy'); }
    if (info.stop) {
      locStop();
      toast(info.texto);
      return;
    }
    // Con 2 (sin posición) y 3 (tiempo agotado) el navegador sigue intentando: se avisa una vez
    // por minuto como mucho, y solo si todavía no hay ninguna posición o la que hay es vieja.
    const now = Date.now();
    if ((!LOC.fix || UB.isStale(LOC.fix.t, now)) && now - LOC.errShown > 60000) {
      LOC.errShown = now;
      toast(info.texto);
    }
  }
  function locStart(mode) {
    const why = UB.unsupportedText({
      secure: typeof window.isSecureContext === 'boolean' ? window.isSecureContext : true,
      hasGeo: !!navigator.geolocation,
    });
    if (why) {
      toast(why);
      LOC.waiters = [];
      return false;
    }
    locSetMode(mode);
    LOC.centerNext = mode === 'follow';
    LOC.firstFix = true;
    LOC.errShown = 0;
    if (LOC.btn) { LOC.btn.disabled = true; LOC.btn.classList.add('is-busy'); }
    // No se deja apagado: si el permiso se pide, la persona puede tardar en contestar.
    setTimeout(() => { if (LOC.btn) { LOC.btn.disabled = false; LOC.btn.classList.remove('is-busy'); } }, 15000);
    if (LOC.watch === null) LOC.watch = navigator.geolocation.watchPosition(locOnFix, locOnError, UB.WATCH_OPTIONS);
    if (!LOC.timer) LOC.timer = setInterval(() => {
      locStyle();
      if (LOC.marker && LOC.marker.isPopupOpen()) LOC.marker.setPopupContent(locPopupHtml());
    }, 10000);
    return true;
  }
  function locStop() {
    if (LOC.watch !== null && navigator.geolocation) navigator.geolocation.clearWatch(LOC.watch);
    LOC.watch = null;
    clearInterval(LOC.timer);
    LOC.timer = null;
    LOC.waiters = [];
    LOC.fix = null;
    LOC.listsAt = null;
    if (LOC.marker) { LOC.marker.closePopup(); map.removeLayer(LOC.marker); }
    if (LOC.accuracy) map.removeLayer(LOC.accuracy);
    locSetMode('off');
    // Sin ubicación activa, las distancias de las listas ya no se pueden poner al día (si se
    // está navegando hacia un punto, la navegación vuelve a darla con su propio GPS).
    if (!NAV.dest) {
      userPos = null;
      renderNearRing();
      renderFires();
      renderActive();
    }
  }
  // El botón solo centra (la ubicación se ve siempre): apagada por un error, vuelve a intentar y
  // centra; encendida, vuelve a seguir el punto y centra el mapa en él, sin cambiar el acercamiento.
  function onLocateTap() {
    if (LOC.mode === 'off') {
      toast('Buscando su ubicación…');
      locStart('follow');
      return;
    }
    locSetMode(UB.nextMode(LOC.mode, 'tap'));
    // Con el mapa lejos (abre en zoom ~9 sobre el área prioritaria) acerca a 13; si ya está cerca,
    // solo lo mueve, sin cambiar el acercamiento elegido.
    if (LOC.fix) locFollow(L.latLng(LOC.fix.lat, LOC.fix.lon), map.getZoom() < 13);
    else LOC.centerNext = true;
  }
  // «Cerca de mí» (y quien necesite la posición una vez): enciende la ubicación sin mover el
  // mapa, si estaba apagada, y llama a done con la primera posición.
  function locateUser(btn, done) {
    if (LOC.fix && !UB.isStale(LOC.fix.t, Date.now())) { if (typeof done === 'function') done(); return; }
    if (typeof done === 'function') LOC.waiters.push(done);
    if (LOC.mode !== 'off') return;
    toast('Buscando su ubicación…');
    locStart('show');
  }
  // La persona arrastró el mapa: deja de centrarlo (el punto sigue actualizándose).
  map.on('dragstart', () => { if (LOC.mode === 'follow') locSetMode(UB.nextMode('follow', 'drag')); });
  // La ubicación se enciende sola cada vez que se abre el mapa, sin moverlo (abre en el área
  // prioritaria): la primera vez el navegador pide el permiso. Si el permiso ya se negó no se
  // intenta (el navegador no volvería a preguntar y solo daría un error al abrir); el botón sí lo
  // intenta y explica cómo activarlo. Sin https o sin GPS tampoco se intenta ni se avisa al abrir.
  async function locAutoStart() {
    if (LOC.mode !== 'off') return;
    const why = UB.unsupportedText({
      secure: typeof window.isSecureContext === 'boolean' ? window.isSecureContext : true,
      hasGeo: !!navigator.geolocation,
    });
    if (why) return;
    if (navigator.permissions && navigator.permissions.query) {
      try {
        const st = await navigator.permissions.query({ name: 'geolocation' });
        if (st.state === 'denied') return;
      } catch (e) { /* navegador sin consulta de permisos: se intenta igual */ }
    }
    if (LOC.mode !== 'off') return;
    // Tras una recarga automática, la ubicación vuelve a seguir el punto si lo seguía (sin volver
    // a acercar: la vista ya se repuso).
    const follow = RELOAD_SNAP && RELOAD_SNAP.loc === 'follow';
    if (locStart(follow ? 'follow' : 'show')) LOC.centerNext = false;
  }
  // ------------------------------------------------ acceso con código (Ajustes)
  // Caja «Acceso con código» de Ajustes: entrar y salir con el código del intermediario y, con un
  // código de administrador, la sección Guardaparques (crear y anular códigos). Los códigos los
  // guarda el intermediario como huellas; aquí se muestran una sola vez, al crearlos.
  const ACC = { sesion: null, lista: [], anular: '', anularTimer: null, nuevo: '', comprobado: '' };
  const ACC_AVISO_DIAS = 30; // aviso al administrador antes de que caduque el token del intermediario
  function accMsg(sel, text, kind) {
    const m = $(sel);
    if (!m) return;
    m.className = 'msg' + (kind ? ' ' + kind : '');
    m.textContent = text;
  }
  function accRememberCode() {
    const el = $('#acc-code');
    const c = el ? el.value.trim() : '';
    memoryCode = c;
    if ($('#acc-remember').checked && c) storage.set(ACC_KEY, c);
    else storage.del(ACC_KEY);
  }
  // GitHub da la caducidad como «2027-06-01 00:00:00 -0600» (o «... UTC»). -> Date o null.
  function accParseCaduca(s) {
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|[+-]\d{2}:?\d{2})?$/.exec(String(s || '').trim());
    if (!m) return null;
    const off = !m[3] || m[3] === 'UTC' ? 'Z' : m[3].replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
    const d = new Date(`${m[1]}T${m[2]}${off}`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  function accCaducaText(s) {
    const d = accParseCaduca(s);
    if (!d) return { text: 'No se sabe cuándo caduca el token de GitHub del intermediario (no tiene fecha o aún no se leyó).', aviso: false };
    const dias = Math.ceil((d.getTime() - Date.now()) / 86400000);
    const fecha = fmtDayY(d.toISOString().slice(0, 10));
    if (dias <= 0) return { text: `⚠️ El token de GitHub del intermediario caducó el ${fecha}: cree otro y actualice el secreto INTERMEDIARIO_GH_TOKEN (README, «Intermediario para guardaparques»).`, aviso: true };
    const aviso = dias <= ACC_AVISO_DIAS;
    return {
      text: `${aviso ? '⚠️ ' : ''}El token de GitHub del intermediario caduca el ${fecha} (${cnt(dias, 'día', 'días')}).`
        + (aviso ? ' Antes de esa fecha cree otro y actualice el secreto INTERMEDIARIO_GH_TOKEN; si no, todos los códigos dejan de funcionar.' : ''),
      aviso,
    };
  }
  function accRender() {
    const box = $('#acc-box');
    if (!box) return;
    box.hidden = !interUrl();
    if (box.hidden) return;
    const ses = ACC.sesion;
    const admin = !!(ses && ses.rol === 'admin');
    $('#acc-exit').hidden = !getCode() && !ses;
    $('#acc-admin').hidden = !admin;
    if (ses) {
      accMsg('#acc-status', `Conectado como ${ses.nombre} (${admin ? 'administrador' : 'guardaparque'}).`
        + (getToken() ? ' Como hay un token de GitHub escrito en «Guardar en GitHub», la página usa el token.' : ''), 'ok');
    }
    if (!admin) return;
    const cad = accCaducaText(ses.token_caduca);
    const pc = $('#acc-caduca');
    pc.textContent = cad.text;
    pc.className = cad.aviso ? 'error' : 'hint';
    $('#acc-nuevo').hidden = !ACC.nuevo;
    accListRender();
  }
  function accListRender() {
    const ul = $('#acc-lista');
    if (!ul) return;
    ul.innerHTML = '';
    if (!ACC.lista.length) {
      ul.innerHTML = '<li class="muted">Todavía no hay códigos creados.</li>';
      return;
    }
    for (const a of ACC.lista) {
      const li = document.createElement('li');
      if (a.revocado) li.className = 'anulado';
      const rol = a.rol === 'admin' ? 'administrador' : 'guardaparque';
      const info = document.createElement('span');
      info.innerHTML = `<b>${esc(a.nombre)}</b> · ${esc(rol)}<br><span class="muted">`
        + `${a.revocado ? `anulado el ${esc(fmtDayY(String(a.revocado).slice(0, 10)))}` : `creado el ${esc(fmtDayY(String(a.creado || '').slice(0, 10)))}`}`
        + `${a.creado_por ? ` por ${esc(a.creado_por)}` : ''}</span>`;
      li.appendChild(info);
      if (!a.revocado) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn ghost';
        b.dataset.accAnular = a.id;
        b.textContent = ACC.anular === a.id ? '¿Anular? Tocar otra vez' : 'Anular';
        li.appendChild(b);
      }
      ul.appendChild(li);
    }
  }
  async function accLoadList() {
    try {
      const res = await inter('/api/accesos');
      ACC.lista = (res && Array.isArray(res.accesos) ? res.accesos : []).slice()
        .sort((x, y) => (!!x.revocado - !!y.revocado) || String(y.creado || '').localeCompare(String(x.creado || '')));
      if (ACC.sesion && res && res.token_caduca) ACC.sesion.token_caduca = res.token_caduca;
      accRender();
    } catch (e) {
      accMsg('#acc-admin-msg', `No se pudo leer la lista de códigos: ${e.message}`, 'err');
    }
  }
  // silent: al abrir la página con un código recordado (sin mensajes ni recarga del listado).
  async function accEnter(silent) {
    accRememberCode();
    const code = getCode();
    ACC.comprobado = code;
    if (!code) {
      ACC.sesion = null;
      accRender();
      if (!silent) accMsg('#acc-status', 'Escriba el código de acceso.', 'err');
      return;
    }
    if (!silent) accMsg('#acc-status', 'Comprobando el código…');
    try {
      ACC.sesion = await inter('/api/sesion');
      accRender();
      if (ACC.sesion && ACC.sesion.rol === 'admin') {
        await accLoadList();
        const cad = accCaducaText(ACC.sesion.token_caduca);
        if (cad.aviso) toast(cad.text);
      }
    } catch (e) {
      ACC.sesion = null;
      accRender();
      accMsg('#acc-status', e.status === 401 ? 'Código de acceso no válido o anulado.' : `No se pudo comprobar el código: ${e.message}.`, 'err');
    }
    if (!silent) vrLoad().then(() => vrFlush(false));
  }
  function accExit() {
    $('#acc-code').value = '';
    memoryCode = '';
    storage.del(ACC_KEY);
    Object.assign(ACC, { sesion: null, lista: [], anular: '', nuevo: '', comprobado: '' });
    $('#acc-nuevo-cod').textContent = '';
    accRender();
    accMsg('#acc-status', 'Salió: el código se borró de este teléfono.', 'ok');
    vrLoad();
  }
  async function accCreate() {
    const nombre = $('#acc-nombre').value.trim();
    if (!nombre) { accMsg('#acc-admin-msg', 'Escriba el nombre de la persona.', 'err'); return; }
    const btn = $('#acc-crear');
    btn.disabled = true;
    accMsg('#acc-admin-msg', 'Creando el código…');
    try {
      const res = await inter('/api/accesos', { method: 'POST', body: JSON.stringify({ nombre, rol: $('#acc-rol').value }) });
      ACC.nuevo = String(res.codigo || '');
      $('#acc-nuevo-cod').textContent = ACC.nuevo;
      $('#acc-nuevo-nombre').textContent = res.acceso ? res.acceso.nombre : nombre;
      $('#acc-nombre').value = '';
      accMsg('#acc-admin-msg', '');
      await accLoadList();
    } catch (e) {
      accMsg('#acc-admin-msg', `No se pudo crear el código: ${e.message}`, 'err');
    } finally {
      btn.disabled = false;
      accRender();
    }
  }
  async function accRevoke(id) {
    if (ACC.anular !== id) {
      // Primer toque: pide confirmar con un segundo toque en los 5 s siguientes.
      ACC.anular = id;
      clearTimeout(ACC.anularTimer);
      ACC.anularTimer = setTimeout(() => { ACC.anular = ''; accListRender(); }, 5000);
      accListRender();
      return;
    }
    ACC.anular = '';
    clearTimeout(ACC.anularTimer);
    try {
      const res = await inter('/api/accesos/' + encodeURIComponent(id), { method: 'DELETE' });
      accMsg('#acc-admin-msg', `Código de ${res && res.nombre ? res.nombre : 'esa persona'} anulado: deja de servir en menos de un minuto.`, 'ok');
    } catch (e) {
      accMsg('#acc-admin-msg', `No se pudo anular: ${e.message}`, 'err');
    }
    await accLoadList();
  }
  function bindAccesoEvents() {
    const saved = storage.get(ACC_KEY);
    if (typeof saved === 'string' && saved) {
      memoryCode = saved;
      $('#acc-code').value = saved;
      $('#acc-remember').checked = true;
    }
    $('#acc-enter').addEventListener('click', () => accEnter(false));
    $('#acc-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); accEnter(false); } });
    $('#acc-remember').addEventListener('change', accRememberCode);
    $('#acc-exit').addEventListener('click', accExit);
    $('#acc-crear').addEventListener('click', accCreate);
    $('#acc-copiar').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(ACC.nuevo);
        toast('Código copiado.');
      } catch (e) {
        toast('No se pudo copiar: mantenga el dedo sobre el código para seleccionarlo.');
      }
    });
    $('#acc-nuevo-ok').addEventListener('click', () => {
      ACC.nuevo = '';
      $('#acc-nuevo-cod').textContent = '';
      accRender();
    });
    $('#acc-lista').addEventListener('click', (e) => {
      const b = e.target.closest('[data-acc-anular]');
      if (b) accRevoke(b.dataset.accAnular);
    });
    accRender();
  }
  // Al llegar los datos (que traen la dirección del intermediario): muestra la caja y comprueba
  // una vez el código recordado.
  function accOnData() {
    accRender();
    if (interUrl() && getCode() && ACC.comprobado !== getCode()) accEnter(true);
  }

  // ---------------------------------------------- verificación de alertas
  // Pestaña Verificar. Cada foco de calor o zona de deforestación del área prioritaria tiene un
  // requerimiento de verificación (lo agrega el workflow en requerimientos.json, rama
  // «requerimientos» de este repositorio, solo con datos de las alertas públicas). Lo que se
  // registra en cada verificación (estado, notas, responsable, foto) va a un repositorio PRIVADO
  // aparte (repo().verificaciones): verificaciones.json y fotos/, con el token de Ajustes o, sin
  // token, por el intermediario con el código de acceso de la persona (accessMode). Sin ninguno de
  // los dos no se lee ni se muestra nada. Sin señal, lo registrado queda en una cola en este
  // teléfono y se envía después. La lógica sin DOM está en requerimientos.js (con pruebas).
  const RQ = window.ForestAlertRequerimientos;
  const VR_REQ_BRANCH = 'requerimientos';
  const VR_REQ_FILE = 'requerimientos.json';
  const VR_DOC_FILE = 'verificaciones.json';
  const VR_QUEUE_KEY = 'forestalert.verif.cola.v1';
  const VR_COPY_KEY = 'forestalert.verif.copia.v1';
  const VR_WHO_KEY = 'forestalert.verif.responsable.v1';
  const VR_FOTO_MAX = 1280; // px del lado mayor: unos 150-300 KB en JPEG
  const VR_FOTO_Q = 0.7;
  const VR_INTER_LOTE = 50; // verificaciones por envío al intermediario (su máximo)
  const VR_ESTADO_FILTROS = [
    ['abiertas', 'Abiertas'], ['pendiente', 'Pendientes'], ['en_verificacion', 'En verificación'],
    ['cerrada', 'Cerradas'], ['espera', 'En espera (no accesible)'], ['historicas', 'Históricas (carga inicial)'],
    ['todas', 'Todas'],
  ];
  // priv: estado del repositorio privado de verificaciones: '' (sin leer), 'ok', 'falta' (no
  // existe o el token no lo incluye) o 'publico' (existe pero es público: no se guarda nada ahí).
  const VR = {
    reqs: [], doc: RQ ? RQ.emptyDoc() : null, loaded: false, missing: false, error: '', leido: null,
    copia: false, busy: false, loading: null, login: null, loginFor: '', form: null, priv: '',
    // pub: copia pública del listado (solo códigos y lugares, sin estado), leída sin token ni
    // código para mostrar el código de verificación en las ventanas del mapa. target: código
    // que se quiere ver en la pestaña Verificar cuando el listado termine de leerse.
    pub: [], pubLoaded: false, pubLoading: null, target: '',
  };
  const vrPrivName = () => {
    const rp = repo();
    if (!rp || !rp.nombre) return '';
    return String(rp.verificaciones || `${rp.nombre}-verificaciones`);
  };
  function vrReset() {
    VR.reqs = [];
    VR.doc = RQ ? RQ.emptyDoc() : null;
    VR.loaded = false;
    VR.missing = false;
    VR.copia = false;
    VR.leido = null;
    VR.priv = '';
    VR.error = '';
  }

  function vrQueue() {
    const q = storage.get(VR_QUEUE_KEY);
    return Array.isArray(q) ? q : [];
  }
  // Devuelve false si el navegador no tiene espacio (las fotos sin enviar ocupan bastante).
  function vrSetQueue(q) {
    try {
      if (q.length) localStorage.setItem(VR_QUEUE_KEY, JSON.stringify(q));
      else localStorage.removeItem(VR_QUEUE_KEY);
      return true;
    } catch (e) {
      return false;
    }
  }
  // Lo leído de GitHub más lo que está en la cola de este teléfono.
  const vrDoc = () => (RQ ? RQ.applyQueue(VR.doc, vrQueue()).doc : null);
  const vrQueuedIds = () => new Set(vrQueue().map((x) => x.entrada && x.entrada.id));
  const vrReq = (id) => VR.reqs.find((r) => r.id === id) || null;
  const vrSleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const vrToday = () => {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz() }).format(new Date()); } catch (e) {
      return new Date().toISOString().slice(0, 10);
    }
  };
  function vrNewId() {
    const b = new Uint8Array(6);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(b);
    else for (let k = 0; k < b.length; k += 1) b[k] = Math.floor(Math.random() * 256);
    return Date.now().toString(36) + '-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  // Lee un archivo por la API de GitHub (siempre con token): {data, sha}, o null si el archivo,
  // la rama o el repositorio no existen (o el token no lo incluye: GitHub responde igual, 404).
  // ref vacío: la rama principal del repositorio.
  async function vrRead(repoName, path, ref) {
    const url = `/repos/${repoName}/contents/${encPath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
    let res;
    try {
      res = await gh(url, { cache: 'no-store' });
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
    // Más de 1 MB: la API no manda el contenido en la misma respuesta.
    const data = res.encoding === 'none' || (res.size && !res.content)
      ? await gh(url, { cache: 'no-store', headers: { Accept: 'application/vnd.github.raw+json' } })
      : JSON.parse(b64decode(res.content || '') || 'null');
    return { data, sha: res.sha };
  }
  // Comprueba el repositorio privado: 'ok', 'falta' o 'publico'.
  async function vrCheckPriv() {
    try {
      const info = await gh(`/repos/${vrPrivName()}`, { cache: 'no-store' });
      return info && info.private === true ? 'ok' : 'publico';
    } catch (e) {
      if (e.status === 404) return 'falta';
      throw e;
    }
  }

  // Lista pública de requerimientos (rama «requerimientos» del repositorio público): no lleva
  // el estado de las verificaciones, que está en el repositorio privado. Sirve para que las
  // ventanas del mapa muestren el código de verificación también sin token ni código de acceso.
  const VR_PUB_KEY = 'forestalert.verif.publico.v1';
  async function vrLoadPublic() {
    if (!RQ || !repo() || !repo().nombre) return null;
    if (VR.pubLoading) return VR.pubLoading;
    VR.pubLoading = (async () => {
      try {
        const url = `https://raw.githubusercontent.com/${repo().nombre}/${encPath(VR_REQ_BRANCH)}/${encPath(VR_REQ_FILE)}?t=${Date.now()}`;
        const r = await fetch(url, { cache: 'no-store' });
        if (r.status === 404) {
          VR.pub = [];
        } else {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          VR.pub = RQ.normalizeRequests(await r.json());
        }
        VR.pubLoaded = true;
        storage.set(VR_PUB_KEY, { repo: repo().nombre, reqs: VR.pub });
      } catch (e) {
        // Sin señal: la última copia leída en este teléfono (también es pública).
        const copy = storage.get(VR_PUB_KEY);
        if (!VR.pubLoaded && copy && copy.repo === repo().nombre && Array.isArray(copy.reqs)) {
          VR.pub = RQ.normalizeRequests({ requerimientos: copy.reqs });
          VR.pubLoaded = true;
        }
      } finally {
        VR.pubLoading = null;
      }
      vrFillSlots(document);
      return VR.pub;
    })();
    return VR.pubLoading;
  }

  async function vrLoad() {
    if (!RQ || !repo() || !repo().nombre) return null;
    if (VR.loading) return VR.loading;
    VR.loading = (async () => {
      try {
        // Sin token ni código no se lee ni se muestra nada (tampoco la copia guardada).
        const mode = accessMode();
        if (!mode) {
          vrReset();
          await vrLoadPublic();
          return VR;
        }
        if (navigator.onLine === false) throw new Error('sin conexión');
        let reqs;
        let priv;
        let doc;
        if (mode === 'token') {
          [reqs, priv] = await Promise.all([vrRead(repo().nombre, VR_REQ_FILE, VR_REQ_BRANCH), vrCheckPriv()]);
          // Solo se lee lo registrado si el repositorio es privado.
          doc = priv === 'ok' ? await vrRead(vrPrivName(), VR_DOC_FILE) : null;
        } else {
          // Por el intermediario (él tampoco lee el repositorio si no es privado).
          const [ses, rq] = await Promise.all([inter('/api/sesion'), inter('/api/requerimientos')]);
          priv = ses && ['ok', 'falta', 'publico'].includes(ses.privado) ? ses.privado : 'falta';
          reqs = rq && rq.existe ? { data: rq.datos } : null;
          doc = priv === 'ok' ? { data: (await inter('/api/verificaciones')).doc } : null;
          VR.login = ses && ses.nombre ? String(ses.nombre) : null;
          VR.loginFor = '';
        }
        VR.missing = reqs === null;
        VR.reqs = RQ.normalizeRequests(reqs && reqs.data);
        VR.doc = RQ.normalizeDoc(doc && doc.data);
        VR.priv = priv;
        VR.loaded = true;
        VR.copia = false;
        VR.error = '';
        VR.leido = new Date().toISOString();
        if (mode === 'token') vrLoadLogin();
        storage.set(VR_COPY_KEY, { reqs: VR.reqs, doc: VR.doc, leido: VR.leido, missing: VR.missing, priv: VR.priv, repo: vrPrivName() });
      } catch (e) {
        // Token o código rechazado (no válido, caducado o anulado): no se muestra nada.
        if (e.status === 401) vrReset();
        VR.error = e.message || String(e);
        const copy = storage.get(VR_COPY_KEY);
        if (e.status !== 401 && !VR.loaded && copy && copy.repo === vrPrivName()) {
          VR.reqs = RQ.normalizeRequests({ requerimientos: copy.reqs });
          VR.doc = RQ.normalizeDoc(copy.doc);
          VR.leido = copy.leido || null;
          VR.missing = !!copy.missing;
          VR.priv = copy.priv || '';
          VR.loaded = true;
          VR.copia = true;
        }
      } finally {
        VR.loading = null;
      }
      vrRender();
      return VR;
    })();
    return VR.loading;
  }

  async function vrLoadLogin() {
    const token = getToken();
    if (!token || VR.loginFor === token) return VR.login;
    VR.loginFor = token;
    try { VR.login = (await gh('/user')).login || null; } catch (e) { VR.login = null; }
    return VR.login;
  }

  // --- envío a GitHub
  // Todo lo que se escribe va al repositorio privado, en su rama principal.
  async function vrLoadDoc() {
    const res = await vrRead(vrPrivName(), VR_DOC_FILE);
    return { doc: RQ.normalizeDoc(res && res.data), sha: res ? res.sha : null };
  }
  async function vrPut(path, base64, message, sha) {
    const body = { message, content: base64 };
    if (sha) body.sha = sha;
    return gh(`/repos/${vrPrivName()}/contents/${encPath(path)}`, { method: 'PUT', body: JSON.stringify(body) });
  }
  async function vrPutPhoto(path, dataUrl) {
    const b64 = String(dataUrl).replace(/^data:[^,]*,/, '');
    try {
      await vrPut(path, b64, `Foto de verificación ${path.split('/')[1]}`);
    } catch (e) {
      // Ya existe: la subió un envío anterior que se cortó antes de guardar la entrada.
      if (e.status !== 422) throw e;
    }
  }
  // La misma foto por el intermediario (solo JPEG; si ya estaba, no se reemplaza).
  async function vrInterPhoto(path, dataUrl) {
    if (!RQ.SAFE_PHOTO.test(path)) throw new Error('ruta de foto no válida');
    await inter('/api/' + encPath(path), {
      method: 'PUT',
      body: JSON.stringify({ contenido: String(dataUrl).replace(/^data:[^,]*,/, '') }),
    });
  }
  // Envía la cola. manual: la persona pulsó «Enviar» (avisa de lo que falta).
  async function vrFlush(manual) {
    if (!RQ || VR.busy) return;
    let q = vrQueue();
    if (!q.length) return;
    if (!repo() || !repo().nombre) return;
    if (!accessMode()) {
      if (manual) askForAccess(interUrl() ? 'Para enviar las verificaciones escriba su código de acceso en Ajustes.'
        : 'Para enviar las verificaciones escriba el token de GitHub (Ajustes → Guardar en GitHub).');
      return;
    }
    if (navigator.onLine === false) {
      if (manual) toast('Sin conexión: las verificaciones se enviarán al volver la señal.');
      return;
    }
    if (!VR.loaded || VR.missing || VR.priv !== 'ok') await vrLoad();
    if (VR.priv !== 'ok') {
      // Nunca se escribe en un repositorio que no sea privado.
      if (manual) toast(VR.priv === 'publico'
        ? `El repositorio ${vrPrivName()} es público: no se envía nada ahí. Cámbielo a privado en GitHub. Las verificaciones quedan en este teléfono.`
        : getToken() ? `No se encontró el repositorio privado ${vrPrivName()} o el token no lo incluye. Las verificaciones quedan en este teléfono.`
          : `El intermediario no encuentra el repositorio privado ${vrPrivName()}: avise al administrador. Las verificaciones quedan en este teléfono.`);
      return;
    }
    const mode = accessMode();
    if (VR.busy) return;
    VR.busy = true;
    vrRender();
    let failed = false;
    const names = q.map((x) => x.req).filter((v, i, a) => a.indexOf(v) === i);
    try {
      if (mode === 'token') vrLoadLogin();
      for (const it of q) {
        if (!it.foto) continue;
        if (mode === 'token') await vrPutPhoto(it.entrada.foto, it.foto);
        else await vrInterPhoto(it.entrada.foto, it.foto);
        // La foto ya está en GitHub: se quita de la cola para liberar espacio.
        q = vrQueue().map((x) => (x.entrada.id === it.entrada.id ? Object.assign({}, x, { foto: null }) : x));
        vrSetQueue(q);
      }
      q = vrQueue();
      if (mode === 'token') {
        const res = await RQ.saveEntries({
          load: vrLoadDoc,
          put: (doc, sha) => vrPut(VR_DOC_FILE, b64encode(JSON.stringify(doc, null, 1) + '\n'),
            `Verificación ${names.join(', ')}`, sha),
          wait: (i) => vrSleep(600 * (i + 1)),
        }, q);
        VR.doc = res.doc;
        vrSetQueue(RQ.queueRemove(vrQueue(), q.map((x) => x.entrada.id)));
      } else {
        // El intermediario recibe hasta VR_INTER_LOTE por envío, las valida y las firma.
        for (let k = 0; k < q.length; k += VR_INTER_LOTE) {
          const lote = q.slice(k, k + VR_INTER_LOTE);
          const res = await inter('/api/verificaciones', {
            method: 'POST',
            body: JSON.stringify({ items: lote.map((x) => ({ req: x.req, entrada: x.entrada })) }),
          });
          VR.doc = RQ.normalizeDoc(res && res.doc);
          vrSetQueue(RQ.queueRemove(vrQueue(), lote.map((x) => x.entrada.id)));
        }
      }
      storage.set(VR_COPY_KEY, { reqs: VR.reqs, doc: VR.doc, leido: new Date().toISOString(), missing: VR.missing, priv: VR.priv, repo: vrPrivName() });
      toast(q.length === 1 ? `Verificación de ${names[0]} guardada en GitHub.` : `${q.length} verificaciones guardadas en GitHub.`);
    } catch (e) {
      const why = mode !== 'token'
        ? (e.status === 401 ? 'su código de acceso no es válido o fue anulado' : String(e.message || e).replace(/\.$/, ''))
        : e.status === 404
          ? `el token no incluye el repositorio privado ${vrPrivName()}`
          : e.status === 403
            ? `el token no tiene permiso de escritura (Contents: Read and write) en ${vrPrivName()}`
            : e.message;
      failed = true;
      toast(`No se pudo enviar: ${why}. Queda guardada en este teléfono.`);
    } finally {
      VR.busy = false;
      vrRender();
      // Lo guardado mientras se enviaba sale en otra vuelta.
      if (!failed && vrQueue().length) setTimeout(() => vrFlush(false), 500);
    }
  }

  // --- foto: se reduce en el teléfono (lado mayor VR_FOTO_MAX, JPEG). Al redibujarla se pierden
  // los datos EXIF, también la posición GPS de la cámara.
  async function vrShrinkPhoto(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('no se pudo leer la imagen'));
        i.src = url;
      });
      const sz = RQ.fitSize(img.naturalWidth, img.naturalHeight, VR_FOTO_MAX);
      if (!sz) throw new Error('imagen vacía');
      const c = document.createElement('canvas');
      c.width = sz.w;
      c.height = sz.h;
      c.getContext('2d').drawImage(img, 0, 0, sz.w, sz.h);
      return c.toDataURL('image/jpeg', VR_FOTO_Q);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const vrDataUrlKb = (d) => Math.round((String(d).length - String(d).indexOf(',') - 1) * 0.75 / 1024);

  // Descarga una foto del repositorio privado (con el token) y la muestra en lugar del botón.
  async function vrShowPhoto(btn) {
    const path = btn.dataset.vrFoto;
    if (!RQ || !path || !RQ.SAFE_PHOTO.test(path)) return;
    const box = btn.parentNode;
    const token = getToken();
    const mode = accessMode();
    if (!mode) {
      askForAccess(interUrl() ? 'Para ver las fotos de las verificaciones escriba su código de acceso en Ajustes.'
        : 'Para ver las fotos de las verificaciones escriba el token de GitHub.');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Descargando la foto…';
    try {
      const r = mode === 'token'
        ? await fetch(`https://api.github.com/repos/${vrPrivName()}/contents/${encPath(path)}`, {
          cache: 'no-store',
          headers: { Accept: 'application/vnd.github.raw', 'X-GitHub-Api-Version': '2022-11-28', Authorization: 'Bearer ' + token },
        })
        : await inter('/api/' + encPath(path), { raw: true });
      if (!r.ok) throw new Error(`GitHub respondió ${r.status}`);
      const url = URL.createObjectURL(await r.blob());
      box.innerHTML = '';
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.className = 'v-obs-foto';
      const img = document.createElement('img');
      img.alt = 'Foto de la verificación';
      img.src = url;
      a.appendChild(img);
      box.appendChild(a);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = `📷 No se pudo descargar (${e.message}). Tocar para reintentar`;
    }
  }

  // --- textos
  const VR_ICON = { incendio: '🔥', deforestacion: '🌳' };
  function vrBadge(st, queued) {
    return `<span class="v-badge ${esc(st.estado)}">${esc(RQ.estadoLabel(st.estado))}</span>`
      + (queued ? ' <span class="v-badge sin-enviar">sin enviar</span>' : '');
  }
  function vrPeriod(r) {
    if (r.tipo === 'deforestacion') {
      const a = String(r.primera || '').slice(0, 10);
      const b = String(r.ultima || '').slice(0, 10);
      return `${fmtDayY(a)}${b && b !== a ? ' a ' + fmtDayY(b) : ''}`;
    }
    return `${fmtDateTime(r.primera)}${r.ultima !== r.primera ? ' a ' + fmtDateTime(r.ultima) : ''} (${ago(r.ultima)})`;
  }
  function vrFlags(r, st, nueva) {
    const out = [];
    if (nueva) out.push('<p class="vr-alert">🔔 Hay detecciones nuevas después del cierre: revise y vuelva a guardar.</p>');
    if (r.historica) {
      out.push(RQ.historicaSinRevisar(r, st)
        ? '<p class="vr-historica">🗂️ Histórica (carga inicial): no cuenta entre las pendientes hasta que registre algo.</p>'
        : '<p class="vr-historica">🗂️ Histórica (carga inicial).</p>');
    }
    if (RQ.onHold(st)) out.push('<p class="vr-hold">⏸️ En espera: no accesible.</p>');
    if (st.denuncia) out.push('<p>⚖️ Remitida a denuncia.</p>');
    if (st.resultado) {
      const dup = st.resultado === 'duplicado' && st.duplicado_de ? ` de ${esc(st.duplicado_de)}` : '';
      out.push(`<p>Resultado: <b>${esc(RQ.resultadoCorto(r.tipo, st.resultado))}</b>${dup}</p>`);
    }
    if (st.metodo.length) out.push(`<p class="muted">Método: ${esc(st.metodo.map(RQ.metodoLabel).join(', '))}</p>`);
    return out.join('');
  }
  function vrHistoryHtml(r, st, queued) {
    if (!st.historial.length) return '';
    const items = st.historial.slice().reverse().map((e) => {
      // La foto está en el repositorio privado: se descarga (con el token o el código) al tocar el botón.
      const foto = e.foto
        ? (queued.has(e.id) ? '<span class="muted">📷 foto sin enviar</span>'
          : `<div class="vr-foto"><button type="button" data-vr-foto="${esc(e.foto)}">📷 Ver foto</button></div>`)
        : '';
      const marks = [e.no_accesible ? 'no accesible' : '', e.denuncia ? 'remitida a denuncia' : ''].filter(Boolean).join(', ');
      return `<li><b>${esc(fmtDayY(e.fecha))}</b> · ${esc(RQ.estadoLabel(e.estado))}${e.resultado ? ' · ' + esc(RQ.resultadoCorto(r.tipo, e.resultado)) : ''}
        ${queued.has(e.id) ? '<span class="v-badge sin-enviar">sin enviar</span>' : ''}<br>
        <span class="muted">${esc(e.responsable || '')}${e.firmado_por ? ` (firmado: ${esc(e.firmado_por)})` : e.autor ? ` (GitHub: ${esc(e.autor)})` : ''}${(e.metodo || []).length ? ' · ' + esc(e.metodo.map(RQ.metodoLabel).join(', ')) : ''}${marks ? ' · ' + esc(marks) : ''}</span>
        ${e.duplicado_de ? `<br><span class="muted">Duplicado de ${esc(e.duplicado_de)}</span>` : ''}
        ${e.notas ? `<p class="vr-notas">${esc(e.notas)}</p>` : ''}${foto}</li>`;
    }).join('');
    return `<details class="vr-hist"><summary>Historial (${st.historial.length})</summary><ul class="v-obs">${items}</ul></details>`;
  }
  // Superficie aproximada de un requerimiento de deforestación (site/superficie.js): « · ≈ 0,22 ha
  // (6 píxeles de 10 m y 2 de 30 m)»; vacío para incendios o sin píxeles con tamaño conocido.
  function vrAreaText(r) {
    const t = SUP.texto(SUP.superficieDeRequerimiento(r));
    return t ? ` · ${t}` : '';
  }
  function vrPopupHtml(r) {
    const st = RQ.currentState(vrDoc(), r.id);
    return `${prioFlag(r.area)}<h4>${VR_ICON[r.tipo] || ''} ${esc(r.id)} ${vrBadge(st, false)}</h4>
      <p>${esc(RQ.TIPOS[r.tipo])}: ${cnt(r.n, r.tipo === 'incendio' ? 'detección' : 'píxel', r.tipo === 'incendio' ? 'detecciones' : 'píxeles')}${esc(vrAreaText(r))}</p>
      <p>${esc(vrPeriod(r))}</p>
      ${r.asp ? `<p>${esc(r.asp)}</p>` : ''}
      <p>Punto central CRTM05: ${esc(crtm(r.crtm05))}</p>
      <p class="links"><button type="button" class="v-touch" data-vr-open="${esc(r.id)}">Registrar verificación</button>
      <a href="${gmaps(r.lat, r.lon)}" target="_blank" rel="noopener">Google Maps</a></p>`;
  }

  // --- línea de verificación en las ventanas y tarjetas de focos y zonas del área prioritaria.
  // Se deja un hueco (.vr-slot) que se llena al abrir la ventana o al leer el listado.
  function vrSlot(tipo, x) {
    if (!RQ || !M.isPriority(levelOf(x.area))) return '';
    return `<div class="vr-slot" data-vr-tipo="${tipo}" data-vr-lat="${x.lat}" data-vr-lon="${x.lon}" data-vr-when="${esc(x.ultima || '')}"></div>`;
  }
  // Enlace a un requerimiento en la pestaña Verificar (#verificar=D-2026-0001): sirve también
  // para copiarlo y compartirlo, y abre la pestaña al cargar la página.
  const VR_ID_RE = /^[A-Z]-\d{4}-\d{1,6}$/;
  const vrLink = (id) => `#verificar=${encodeURIComponent(id)}`;
  function vrFillSlots(root) {
    if (!RQ || !root) return;
    const slots = root.querySelectorAll ? root.querySelectorAll('.vr-slot') : [];
    if (!slots.length) return;
    // Con acceso: el listado completo, con estado. Sin acceso: solo la lista pública de códigos.
    const full = VR.loaded;
    const reqs = full ? VR.reqs : VR.pub;
    const doc = full ? vrDoc() : null;
    const queued = full ? vrQueuedIds() : new Set();
    for (const s of slots) {
      if (!full && !VR.pubLoaded) { s.innerHTML = ''; continue; }
      const r = RQ.matchRequest(reqs, s.dataset.vrTipo, Number(s.dataset.vrLat), Number(s.dataset.vrLon), s.dataset.vrWhen);
      if (!r) {
        s.innerHTML = '<p class="vr-line muted">✅ Verificación: entra al listado en la próxima actualización del mapa.</p>';
        continue;
      }
      let estado = '';
      if (full) {
        const st = RQ.currentState(doc, r.id);
        const q = st.historial.some((e) => queued.has(e.id));
        estado = ` ${vrBadge(st, q)}${st.resultado ? ` · ${esc(RQ.resultadoCorto(r.tipo, st.resultado))}` : ''}`;
      }
      s.innerHTML = `<p class="vr-line">✅ Código de verificación: <b class="vr-code">${esc(r.id)}</b>${estado}</p>
        <p class="vr-line"><a class="v-touch vr-link" href="${vrLink(r.id)}" data-vr-show="${esc(r.id)}">Abrir en Verificar</a>
        ${full ? `<button type="button" class="v-touch" data-vr-open="${esc(r.id)}">Registrar verificación</button>` : ''}</p>`;
    }
  }
  // Abre la pestaña Verificar con la tarjeta del requerimiento a la vista. Sin token ni código la
  // pestaña pide el acceso y la tarjeta se muestra cuando el listado termine de leerse.
  function vrShow(id) {
    if (!VR_ID_RE.test(String(id || ''))) return;
    VR.target = id;
    closeDetail();
    if (map && map.closePopup) map.closePopup();
    const was = prefs.tab;
    selectTab('verificar', { expand: true });
    if (was === 'verificar') {
      if (VR.loaded) vrScrollToTarget();
      else vrLoad();
    }
  }
  function vrScrollToTarget() {
    const id = VR.target;
    if (!id || !VR.loaded || prefs.tab !== 'verificar') return;
    const r = vrReq(id);
    if (!r) {
      VR.target = '';
      toast(`${id} no está en el listado de verificación.`);
      return;
    }
    // Si el filtro la oculta, se pasa a «Todas» para que se vea.
    const visible = RQ.listFor(VR.reqs, vrDoc(), { estado: prefs.vrEstado, tipo: prefs.vrTipo }).some((x) => x.req.id === id);
    if (!visible) {
      prefs.vrEstado = 'todas';
      prefs.vrTipo = 'todos';
      savePrefs();
      const est = $('#vr-estado');
      const tipo = $('#vr-tipo');
      if (est) est.value = 'todas';
      if (tipo) tipo.value = 'todos';
      vrRenderPanel();
    }
    const card = $(`#vr-list [data-vr-id="${id}"]`);
    VR.target = '';
    if (!card) return;
    for (const c of $$('#vr-list .vr-target')) c.classList.remove('vr-target');
    card.classList.add('vr-target');
    if (card.scrollIntoView) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  function parseVerifHash() {
    const m = /^#verificar=([^&]+)$/.exec(location.hash || '');
    if (!m) return '';
    let id = '';
    try { id = decodeURIComponent(m[1]); } catch (e) { return ''; }
    return VR_ID_RE.test(id) ? id : '';
  }

  // --- pestaña Verificar
  function vrRender() {
    vrRenderPanel();
    vrFillSlots(document);
    vrScrollToTarget();
  }
  function vrRenderPanel() {
    const panel = $('[data-panel="verificar"]');
    if (!panel || !RQ) return;
    const summary = $('#vr-summary');
    const list = $('#vr-list');
    const queue = vrQueue();
    const doc = vrDoc();
    const c = RQ.counts(VR.reqs, doc);
    const navCount = $('#nn-verificar');
    const tabCount = $('#n-verificar');
    const open = VR.loaded && c.abiertas ? String(c.abiertas) : '';
    if (tabCount) tabCount.textContent = open;
    if (navCount) navCount.textContent = open;

    const qbox = $('#vr-queue');
    qbox.hidden = !queue.length;
    if (queue.length) {
      $('#vr-queue-text').textContent = `📤 ${cnt(queue.length, 'verificación guardada', 'verificaciones guardadas')} en este teléfono, sin enviar a GitHub${queue.some((x) => x.foto) ? ' (con fotos)' : ''}.`;
      const b = $('#vr-send');
      b.disabled = VR.busy;
      b.textContent = VR.busy ? 'Enviando…' : 'Enviar ahora';
    }
    $('#vr-token-hint').hidden = !!accessMode();
    const privBox = $('#vr-priv');
    privBox.hidden = true;

    if (!repo() || !repo().nombre) {
      summary.textContent = 'Esta publicación no indica su repositorio de GitHub: no se puede leer el listado de verificación.';
      list.innerHTML = '';
      return;
    }
    if (!accessMode()) {
      summary.textContent = interUrl()
        ? 'El listado de verificación es privado: para verlo y registrar verificaciones escriba su código de acceso (o el token de GitHub) en Ajustes.'
        : 'El listado de verificación es privado: para verlo y registrar verificaciones escriba el token de GitHub en Ajustes.';
      list.innerHTML = '';
      return;
    }
    if (!VR.loaded) {
      summary.textContent = VR.error ? `No se pudo leer el listado: ${VR.error}.` : 'Leyendo el listado de verificación…';
      list.innerHTML = '';
      return;
    }
    const when = VR.leido ? ` Leído ${fmtDateTime(VR.leido)}${VR.copia ? ' (copia guardada en este teléfono: sin conexión)' : ''}.` : '';
    if (VR.missing) {
      summary.textContent = 'El listado todavía no existe: se crea en la próxima actualización del mapa, con las alertas del área prioritaria.' + when;
      list.innerHTML = '';
      return;
    }
    if (VR.priv === 'falta' || VR.priv === 'publico') {
      privBox.hidden = false;
      privBox.textContent = VR.priv === 'publico'
        ? `⚠️ El repositorio ${vrPrivName()} es público. Por seguridad no se lee ni se guarda nada ahí: cámbielo a privado en GitHub (Settings → Danger Zone → Change visibility). Lo que registre queda en este teléfono.`
        : getToken()
          ? `⚠️ No se encontró el repositorio privado ${vrPrivName()}, o el token no lo incluye. Créelo como privado en GitHub y, si el token es de acceso por repositorio, agréguele ese repositorio con Contents: Read and write (README, «Verificación de alertas»). Lo que registre queda en este teléfono.`
          : `⚠️ El intermediario no encuentra el repositorio privado ${vrPrivName()}, o su token no lo incluye: avise al administrador. Lo que registre queda en este teléfono.`;
    }
    summary.textContent = `${cnt(c.abiertas, 'abierta', 'abiertas')} de ${c.total}: ${c.pendiente} pendientes, ${c.en_verificacion} en verificación`
      + `${c.espera ? ` (${c.espera} en espera)` : ''}, ${c.cerrada} cerradas${c.nuevas ? `; ${cnt(c.nuevas, 'cerrada con detecciones nuevas', 'cerradas con detecciones nuevas')}` : ''}`
      + `${c.historicas ? `; ${cnt(c.historicas, 'histórica sin revisar', 'históricas sin revisar')} (filtro «Históricas»)` : ''}.${when}`;

    const rows = RQ.listFor(VR.reqs, doc, { estado: prefs.vrEstado, tipo: prefs.vrTipo });
    list.innerHTML = '';
    if (!rows.length) {
      list.innerHTML = `<li class="empty">${VR.reqs.length ? 'No hay alertas con este filtro.' : 'Todavía no hay alertas del área prioritaria en el listado.'}</li>`;
      return;
    }
    const queued = vrQueuedIds();
    const frag = document.createDocumentFragment();
    for (const { req: r, st, nueva } of rows.slice(0, MAX_CARDS)) {
      const li = document.createElement('li');
      li.className = cardClass(r.area) + ' vr-card';
      li.dataset.vrId = r.id;
      const q = st.historial.some((e) => queued.has(e.id));
      const last = st.historial.length ? `<p class="muted">Última verificación: ${esc(fmtDayY(st.fecha))}${st.responsable ? ' · ' + esc(st.responsable) : ''}</p>` : '';
      li.innerHTML = `<h3>${VR_ICON[r.tipo] || ''} ${esc(r.id)} ${vrBadge(st, q)}</h3>
        ${vrFlags(r, st, nueva)}
        <p>${esc(RQ.TIPOS[r.tipo])}: ${cnt(r.n, r.tipo === 'incendio' ? 'detección' : 'píxel', r.tipo === 'incendio' ? 'detecciones' : 'píxeles')}${esc(vrAreaText(r))}${r.tipo === 'incendio' && r.frp_max != null ? ` · FRP máx. ${esc(num(r.frp_max))} MW` : ''}${r.fuego ? ' · con foco de calor previo cerca' : ''}</p>
        <p>${esc(vrPeriod(r))}</p>
        <p class="muted">${esc(r.asp || areaName(r.area))}</p>
        <p class="muted">CRTM05 ${esc(crtm(r.crtm05))}</p>
        ${last}
        ${vrHistoryHtml(r, st, queued)}
        <div class="actions"><button type="button" class="v-touch vr-main" data-vr-open="${esc(r.id)}">Registrar verificación</button>
          <button type="button" data-vr-go="${esc(r.id)}">Ver en el mapa</button>
          <a href="${gmaps(r.lat, r.lon)}" target="_blank" rel="noopener">Google Maps</a></div>`;
      frag.appendChild(li);
    }
    if (rows.length > MAX_CARDS) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = `Se muestran ${MAX_CARDS} de ${rows.length}; use los filtros para acotar.`;
      frag.appendChild(li);
    }
    list.appendChild(frag);
  }

  // --- formulario
  function vrFormHtml(r, st) {
    const tipo = r.tipo;
    const radios = RQ.ESTADOS.map((s) => `<label class="v-choice"><input type="radio" name="vr-estado" value="${s.id}"${st.estado === s.id ? ' checked' : ''}> ${esc(s.label)}</label>`).join('');
    const results = [`<option value="">— todavía sin resultado —</option>`]
      .concat(RQ.RESULTADOS[tipo].map((x) => `<option value="${x.id}"${st.resultado === x.id ? ' selected' : ''}>${esc(x.label)}</option>`)).join('');
    const others = VR.reqs.filter((x) => x.tipo === tipo && x.id !== r.id)
      .sort((a, b) => String(b.ultima).localeCompare(String(a.ultima)) || String(b.id).localeCompare(String(a.id)))
      .map((x) => `<option value="${esc(x.id)}"${st.duplicado_de === x.id ? ' selected' : ''}>${esc(x.id)} · ${esc(vrPeriod(x))}</option>`).join('');
    const metodos = RQ.METODOS.map((m) => `<label class="v-choice"><input type="checkbox" name="vr-metodo" value="${m.id}"${st.metodo.includes(m.id) ? ' checked' : ''}> ${esc(m.label)}</label>`).join('');
    const who = st.responsable || storage.get(VR_WHO_KEY) || VR.login || '';
    return `<p class="muted">${esc(RQ.TIPOS[tipo])}: ${cnt(r.n, tipo === 'incendio' ? 'detección' : 'píxel', tipo === 'incendio' ? 'detecciones' : 'píxeles')}${esc(vrAreaText(r))} · ${esc(vrPeriod(r))}${r.asp ? '<br>' + esc(r.asp) : ''}</p>
      <fieldset class="v-evid"><legend>Estado</legend>${radios}</fieldset>
      <label class="v-field">Resultado<select id="vr-resultado">${results}</select></label>
      <label class="v-field" id="vr-dup-row"${st.resultado === 'duplicado' ? '' : ' hidden'}>Alerta principal (de la que es duplicado)
        <select id="vr-dup"><option value="">— elija —</option>${others}</select></label>
      <fieldset class="v-evid"><legend>Método</legend>${metodos}</fieldset>
      <fieldset class="v-evid"><legend>Marcas</legend>
        <label class="v-choice"><input type="checkbox" id="vr-noacc"${st.no_accesible ? ' checked' : ''}> No accesible (queda en espera)</label>
        <label class="v-choice"><input type="checkbox" id="vr-denuncia"${st.denuncia ? ' checked' : ''}> Remitida a denuncia</label>
      </fieldset>
      <label class="v-field">Fecha de la verificación<input type="date" id="vr-fecha" value="${esc(vrToday())}" max="${esc(vrToday())}"></label>
      <label class="v-field">Responsable<input type="text" id="vr-resp" maxlength="${RQ.MAX_TEXTO}" autocomplete="name" value="${esc(who)}"></label>
      <label class="v-field">Notas<textarea id="vr-notas" maxlength="${RQ.MAX_NOTAS}" rows="4" placeholder="Qué se encontró, acceso, coordenadas tomadas en campo…"></textarea></label>
      <fieldset class="v-evid"><legend>Foto (opcional)</legend>
        <label class="v-btn v-file">📷 Tomar o elegir foto<input type="file" id="vr-foto-in" accept="image/*" class="v-sr"></label>
        <div id="vr-foto-prev" class="v-foto-prev" hidden></div>
        <p class="hint">Se reduce en el teléfono a unos 200 KB y se le quitan los datos de la cámara (también la posición GPS).</p>
      </fieldset>
      <p class="hint">Cada guardado se suma al historial de esta alerta; nada se borra.${accessMode() ? '' : ' Sin token ni código de acceso queda guardado en este teléfono hasta que escriba uno en Ajustes.'}</p>
      <p class="hint vr-private">Se guarda en el repositorio privado ${esc(vrPrivName())}: solo lo ven las cuentas con acceso a él${interUrl() ? ' y las personas con código de acceso' : ''}.</p>
      <div class="v-actions"><button type="button" class="v-btn primary" id="vr-save">Guardar</button></div>
      <p id="vr-msg" class="v-msg" role="status" aria-live="polite"></p>`;
  }
  function vrOpenForm(id) {
    const r = vrReq(id);
    if (!r) { toast('Esa alerta no está en el listado de verificación.'); return; }
    const st = RQ.currentState(vrDoc(), r.id);
    VR.form = { id: r.id, foto: null };
    $('#vr-title').textContent = `Verificar ${r.id}`;
    const body = $('#vr-body');
    body.innerHTML = vrFormHtml(r, st);
    $('#vr-resultado').addEventListener('change', () => {
      $('#vr-dup-row').hidden = $('#vr-resultado').value !== 'duplicado';
    });
    $('#vr-foto-in').addEventListener('change', async (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      const prev = $('#vr-foto-prev');
      prev.hidden = false;
      prev.textContent = 'Preparando la foto…';
      try {
        VR.form.foto = await vrShrinkPhoto(file);
        prev.innerHTML = `<img alt="Foto elegida" src="${VR.form.foto}"><p class="hint">${vrDataUrlKb(VR.form.foto)} KB</p>
          <button type="button" class="v-btn" id="vr-foto-del">Quitar la foto</button>`;
        $('#vr-foto-del').addEventListener('click', () => { VR.form.foto = null; prev.hidden = true; prev.innerHTML = ''; });
      } catch (e) {
        VR.form.foto = null;
        prev.textContent = `No se pudo usar esa foto: ${e.message}.`;
      }
    });
    $('#vr-save').addEventListener('click', vrSubmit);
    $('#vr-modal').hidden = false;
    document.body.classList.add('v-lock');
    const checked = body.querySelector('input[name="vr-estado"]:checked');
    if (checked) checked.focus();
  }
  function vrCloseForm() {
    const modal = $('#vr-modal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('v-lock');
    VR.form = null;
  }
  function vrReadForm() {
    const val = (sel) => { const e = $(sel); return e ? e.value : ''; };
    const est = $('#vr-body input[name="vr-estado"]:checked');
    return {
      estado: est ? est.value : '',
      resultado: val('#vr-resultado'),
      duplicado_de: val('#vr-dup'),
      metodo: $$('#vr-body input[name="vr-metodo"]:checked').map((e) => e.value),
      no_accesible: $('#vr-noacc').checked,
      denuncia: $('#vr-denuncia').checked,
      fecha: val('#vr-fecha'),
      responsable: val('#vr-resp'),
      notas: val('#vr-notas'),
    };
  }
  async function vrSubmit() {
    if (!VR.form) return;
    const r = vrReq(VR.form.id);
    const msg = $('#vr-msg');
    if (!r) { vrCloseForm(); return; }
    const id = vrNewId();
    const form = vrReadForm();
    if (VR.form.foto) form.foto = RQ.photoPath(r.id, id);
    // Por el intermediario la firma la pone él (firmado_por); «autor» es la cuenta de GitHub.
    const entry = RQ.makeEntry(form, { id, guardado: new Date().toISOString(), autor: accessMode() === 'token' ? VR.login : null });
    const errs = RQ.validateEntry(entry, r, VR.reqs);
    if (errs.length) {
      msg.className = 'v-msg err';
      msg.textContent = errs.join(' ');
      return;
    }
    if (!vrSetQueue(RQ.queueAdd(vrQueue(), { req: r.id, entrada: entry, foto: VR.form.foto }))) {
      msg.className = 'v-msg err';
      msg.textContent = VR.form.foto
        ? 'El teléfono no tiene espacio para guardar la foto sin conexión. Quítela o envíe primero lo pendiente.'
        : 'El navegador no deja guardar en este teléfono (almacenamiento lleno o modo privado).';
      return;
    }
    storage.set(VR_WHO_KEY, entry.responsable);
    vrCloseForm();
    vrRender();
    vrFillSlots(document);
    if (accessMode() && navigator.onLine !== false) await vrFlush(false);
    else toast(accessMode() ? 'Guardada en este teléfono: se enviará al volver la señal.'
      : interUrl() ? 'Guardada en este teléfono. Para enviarla escriba su código de acceso en Ajustes.'
        : 'Guardada en este teléfono. Para enviarla a GitHub escriba el token en Ajustes.');
    vrFillSlots(document);
  }

  function vrGo(id) {
    const r = vrReq(id);
    if (!r) return;
    flyTo(r.lat, r.lon, vrPopupHtml(r), r.tipo === 'incendio' ? 14 : 13);
  }

  function bindVerifEvents() {
    if (!RQ) return;
    const est = $('#vr-estado');
    const tipo = $('#vr-tipo');
    est.innerHTML = VR_ESTADO_FILTROS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('');
    if (!VR_ESTADO_FILTROS.some(([v]) => v === prefs.vrEstado)) prefs.vrEstado = 'abiertas';
    if (!['todos', 'incendio', 'deforestacion'].includes(prefs.vrTipo)) prefs.vrTipo = 'todos';
    est.value = prefs.vrEstado;
    tipo.value = prefs.vrTipo;
    est.addEventListener('change', () => { prefs.vrEstado = est.value; savePrefs(); vrRender(); });
    tipo.addEventListener('change', () => { prefs.vrTipo = tipo.value; savePrefs(); vrRender(); });
    $('#vr-send').addEventListener('click', () => vrFlush(true));
    $('#vr-reload').addEventListener('click', async () => { await vrLoad(); await vrFlush(false); });
    $('#vr-token-go').addEventListener('click', () => askForAccess(interUrl() ? 'Escriba su código de acceso para ver y guardar las verificaciones.'
      : 'Escriba el token de GitHub para guardar las verificaciones.'));
    $('#vr-modal').addEventListener('click', (e) => { if (e.target.closest('[data-vr-close]')) vrCloseForm(); });
    // Botones de las tarjetas, las ventanas del mapa y la ficha del teléfono.
    document.addEventListener('click', (e) => {
      const open = e.target.closest('[data-vr-open]');
      if (open) { e.preventDefault(); vrOpenForm(open.dataset.vrOpen); return; }
      const show = e.target.closest('[data-vr-show]');
      if (show) { e.preventDefault(); vrShow(show.dataset.vrShow); return; }
      const go = e.target.closest('[data-vr-go]');
      if (go) { e.preventDefault(); vrGo(go.dataset.vrGo); return; }
      const foto = e.target.closest('[data-vr-foto]');
      if (foto) { e.preventDefault(); vrShowPhoto(foto); }
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') vrCloseForm(); });
    window.addEventListener('online', () => setTimeout(() => vrFlush(false), 2500));
    // Al escribir o borrar el token se vuelve a leer (sin token, el listado se oculta).
    const tok = $('#gh-token');
    if (tok) tok.addEventListener('change', () => { vrLoad().then(() => vrFlush(false)); });
    // El código de acceso se aplica con «Entrar» (accEnter), que también vuelve a leer.
    vrRender();
  }

  // ------------------------------------------------- zoom al área prioritaria
  // Recuadro de las áreas de mayor prioridad: de los datos (DATA.areas, con su bbox) o, si aún no
  // hay datos, de la capa de áreas ya cargada. Devuelve un L.LatLngBounds o null.
  function priorityLatLngBounds() {
    const live = LIVE || DATA;
    const b = live ? M.priorityBounds(live.areas) : null;
    if (b) return L.latLngBounds([[b[1], b[0]], [b[3], b[2]]]);
    if (!AREAS_GEO) return null;
    const feats = AREAS_GEO.features.filter((f) => f.geometry);
    if (!feats.length) return null;
    const prioOf = (f) => (Number.isFinite(f.properties.prioridad) ? f.properties.prioridad : 99);
    const top = Math.min(...feats.map(prioOf));
    const bounds = L.geoJSON({ type: 'FeatureCollection', features: feats.filter((f) => prioOf(f) === top) }).getBounds();
    return bounds.isValid() ? bounds : null;
  }
  // Márgenes del encuadre. En el teléfono el mapa ocupa toda la pantalla y quedan encima la barra
  // superior (con sus avisos) y, abajo, la hoja y la barra de pestañas: el área se encuadra en la
  // franja que queda libre. sheet: posición de la hoja que se descuenta (por defecto, la actual).
  // A la izquierda se deja libre la columna de botones de navegación (zoom, área, ubicación, capas).
  function fitPadding(sheet) {
    if (!isPhone()) return { paddingTopLeft: [52, 24], paddingBottomRight: [24, 24] };
    const top = chromeTop() + 12;
    const bottom = snapHeight(sheet || sheetSnap) + navHeight() + 12;
    return { paddingTopLeft: [52, top], paddingBottomRight: [12, bottom] };
  }
  // Encuadra el área prioritaria. Devuelve false si no se conoce su recuadro.
  function fitPriority(animate, sheet) {
    const bounds = priorityLatLngBounds();
    if (!bounds) return false;
    map.fitBounds(bounds, Object.assign({ animate: !!animate }, fitPadding(sheet)));
    return true;
  }

  function addLocateControl() {
    const ctrl = L.control({ position: 'topleft' });
    ctrl.onAdd = function () {
      const wrap = L.DomUtil.create('div', 'leaflet-bar leaflet-control locate-control');
      // Volver al área prioritaria (la misma vista con que abre el mapa).
      const prioBtn = L.DomUtil.create('button', 'locate-btn prio-zoom-btn', wrap);
      prioBtn.type = 'button';
      prioBtn.title = 'Ir al área prioritaria';
      prioBtn.setAttribute('aria-label', 'Ir al área prioritaria');
      prioBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path d="M6 21V3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M6 4h11.5l-2.6 4 2.6 4H6z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
      L.DomEvent.on(prioBtn, 'click', (ev) => {
        L.DomEvent.stop(ev);
        closeDetail();
        map.closePopup();
        if (!fitPriority(true)) toast('El área prioritaria aún no se ha cargado.');
      });
      const btn = L.DomUtil.create('button', 'locate-btn', wrap);
      btn.type = 'button';
      btn.title = 'Mi ubicación';
      btn.setAttribute('aria-label', 'Mi ubicación');
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><path d="M12 2.5v3.2M12 18.3v3.2M2.5 12h3.2M18.3 12h3.2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
      L.DomEvent.disableClickPropagation(wrap);
      L.DomEvent.disableScrollPropagation(wrap);
      LOC.btn = btn;
      locSetMode(LOC.mode);
      L.DomEvent.on(btn, 'click', (ev) => { L.DomEvent.stop(ev); onLocateTap(); });
      return wrap;
    };
    ctrl.addTo(map);
  }

  async function init() {
    pendingShare = parseShareHash();
    placeChips();
    addLocateControl();
    locAutoStart();
    setupNav();
    setupSheet();
    setBase(prefs.base);
    bindFilterEvents();
    bindAjustesEvents();
    bindAccesoEvents();
    bindReincEvents();
    bindVerifEvents();
    map.on('popupopen', (ev) => {
      bindVerifyRoot(ev.popup.getElement());
      bindShare(ev.popup.getElement());
      bindNav(ev.popup.getElement());
      vrFillSlots(ev.popup.getElement());
    });
    for (const b of $$('.tabs [data-tab]')) b.addEventListener('click', () => selectTab(b.dataset.tab));
    for (const b of $$('.bottom-nav [data-tab]')) {
      b.addEventListener('click', () => {
        if (prefs.tab === b.dataset.tab && $('#detail').hidden) {
          if (sheetSnap === 'collapsed') setSheet('half');
          else if (sheetSnap === 'half') setSheet('full');
          else setSheet('collapsed');
          return;
        }
        closeDetail();
        selectTab(b.dataset.tab, { expand: true });
      });
    }
    for (const b of $$('#more-menu [data-tab]')) {
      b.addEventListener('click', () => selectTab(b.dataset.tab, { expand: true }));
    }
    const menuInstall = $('#menu-install');
    if (menuInstall) {
      menuInstall.hidden = !installMode();
      menuInstall.addEventListener('click', () => {
        closeMenu();
        runInstall();
      });
    }
    $('#menu-reinc').addEventListener('click', () => {
      selectTab('ajustes', { expand: true });
      const box = $('#reinc-box');
      if (box && !box.hidden) box.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    $('#menu-legend').addEventListener('click', openLegend);
    $('#open-legend').addEventListener('click', openLegend);
    $('#refresh-btn').addEventListener('click', refreshNow);
    $('#more-btn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      const menu = $('#more-menu');
      const open = menu.hidden;
      menu.hidden = !open;
      $('#more-btn').setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('#more-menu, #more-btn')) closeMenu();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      closeMenu();
      closeShareSheet();
      if (isPhone() && !$('#detail').hidden) closeDetail();
    });
    const toggle = $('#panel-toggle');
    const applyPanel = () => {
      const hide = !isPhone() && prefs.panelHidden;
      document.body.classList.toggle('panel-hidden', hide);
      toggle.setAttribute('aria-expanded', String(!hide));
      toggle.textContent = hide ? 'Mostrar panel' : 'Ocultar panel';
      if (isPhone()) setSheet(sheetSnap, false);
      else setSheet('collapsed', false);
      map.invalidateSize();
    };
    toggle.addEventListener('click', () => { prefs.panelHidden = !prefs.panelHidden; savePrefs(); applyPanel(); });
    applyPanel();
    phoneMql.addEventListener('change', () => {
      syncAttribution();
      placeChips();
      closeMenu();
      closeDetail();
      map.closePopup();
      applyPanel();
      renderData();
    });
    window.addEventListener('resize', () => {
      if (isPhone()) setSheet(sheetSnap, false);
      syncChromeVars();
      map.invalidateSize();
    });
    map.fitBounds([[8.0, -86.0], [11.25, -82.5]]);
    await prepareOffline();

    const [areas, asp] = await Promise.all([
      fetchJson('capas/areas.geojson').catch(() => null),
      fetchJson('capas/asp.geojson').catch(() => null),
    ]);
    AREAS_GEO = areas;
    ASP_GEO = asp;
    buildStaticLayers();
    // La imagen de 30 m necesita el área prioritaria para elegir la fecha.
    if (BASEMAPS[prefs.base] && BASEMAPS[prefs.base].hls) setBase(prefs.base);
    renderOverlayControls();
    await loadData(true);
    // Tras una recarga automática por versión nueva, se vuelve a la vista que se estaba mirando.
    if (RELOAD_SNAP && RELOAD_SNAP.view) {
      map.setView([RELOAD_SNAP.view.lat, RELOAD_SNAP.view.lon], RELOAD_SNAP.view.zoom, { animate: false });
    }
    restack();
    selectTab(prefs.tab);
    if (isPhone()) setSheet('collapsed', false);
    await loadHistIndex();
    loadRegistro(); // no se espera: los focos se muestran ya y la reincidencia aparece al llegar
    await handleSharedFoco();
    // Enlace a un requerimiento (#verificar=…): abre la pestaña Verificar con esa tarjeta.
    const vid = parseVerifHash();
    if (vid) vrShow(vid);
    // Listado de verificación: no se espera (el mapa ya se ve); al llegar se envía lo pendiente.
    vrLoad().then(() => vrFlush(false));
    setInterval(() => { loadData(false).then(() => vrLoad()); }, REFRESH_MS);
    // Versión nueva de la app y hora de los datos mientras la página está a la vista; al volver a
    // la vista (el navegador congela los relojes en segundo plano), en el acto.
    setInterval(() => { if (document.visibilityState === 'visible') checkAppUpdate(); }, UPD.CHECK_MS);
    setInterval(tickHeader, 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onShown(); });
    window.addEventListener('pageshow', (ev) => { if (ev.persisted) onShown(); });
    // Con señal intermitente llegan varios «online» seguidos: una sola carga tras 2 s.
    let onlineTimer = null;
    window.addEventListener('online', () => {
      clearTimeout(onlineTimer);
      onlineTimer = setTimeout(() => loadData(false), 2000);
    });
    window.addEventListener('offline', () => { if (DATA) renderHeader(); });
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', drawFondo);
    } catch (e) { /* navegador antiguo: el fondo conserva sus colores */ }
  }

  // Para pruebas automáticas (mismo formato y reglas que ajustes.py).
  window.ForestAlert = {
    toYaml, validateAjustes, AJ_DEFAULTS, rerender, map,
    // para pruebas automáticas
    distanceKm, bearingDeg, compass, shareUrl, parseShareHash, indexValue, setHistDay, leaveHist, decodeRows, expandData,
    navDest, startNav, stopNav, downloadGpx, navState: () => NAV,
    verif: () => VR, vrLoad, vrFlush, vrOpenForm,
    state: () => ({ histDay, userPos, riskIndex: currentIndex() }),
  };
  init();
}());
