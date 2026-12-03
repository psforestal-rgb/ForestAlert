/* ForestAlert · página del mapa de alertas.
 * Lee data/alertas.json (generado por `python -m forestalert run --site`), las capas de
 * capas/ y permite editar ajustes.yaml en GitHub con un token del usuario.
 * Sin dependencias externas aparte de Leaflet y js-yaml (incluidos en vendor/).
 * La verificación en campo (verificacion.js) solo aparece si hay Supabase configurado.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ utilidades
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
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
  const REFRESH_MS = 10 * 60 * 1000;
  // Mismo nombre que CACHE en sw.js: la página guarda ahí los datos de la primera visita.
  const SHELL_CACHE = 'forestalert-shell-v1';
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
    MODIS_NRT: 'MODIS (Terra/Aqua)',
  };
  const STATUS_ES = { ok: 'correcto', antiguo: 'pronóstico anterior', error: 'error', desactivada: 'desactivada' };
  const SOURCE_NAMES = { firms: 'Incendios (FIRMS)', gfw: 'Deforestación (GFW)', riesgo: 'Riesgo (Open-Meteo)' };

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
    claro: {
      name: 'Claro (CARTO)',
      url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
      opt: { maxZoom: 20, subdomains: 'abcd', attribution: '&copy; OpenStreetMap &copy; <a href="https://carto.com/attributions">CARTO</a>' },
    },
  };

  const FIRE_AGE = [
    { h: 6, color: '#b71c1c', label: 'menos de 6 h' },
    { h: 24, color: '#f4511e', label: '6 a 24 h' },
    { h: 48, color: '#ffa000', label: '24 a 48 h' },
    { h: Infinity, color: '#ffd54f', label: 'más de 48 h' },
  ];
  const DEFO_COLOR = '#8e24aa';
  const DEFO_RECENT_COLOR = '#4a148c';
  const RISK_LOW = '#66bb6a';
  const RISK_COLORS = ['#fbc02d', '#f57c00', '#c62828']; // del umbral más bajo al más alto (se usan los últimos)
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

  const defaultPrefs = {
    tab: 'activas',
    actTypes: { fire: true, defo: true, risk: true },
    actSort: 'nivel',
    base: 'osm',
    capas: { incendios: true, deforestacion: true, riesgo: false, alertas_riesgo: true, asp: true },
    firePeriod: null, // horas; null = todo el periodo del mapa
    fireConf: null, // null = el de los ajustes
    fireFrp: 0,
    defoPeriod: null, // días; null = todo
    levels: { PRIORITARIA: true, INTERMEDIA: true, BAJA: true },
    riskDay: 0,
    firesSort: 'reciente',
    defoSort: 'reciente',
    panelHidden: false,
  };
  const prefs = Object.assign({}, defaultPrefs, storage.get(PREFS_KEY) || {});
  prefs.capas = Object.assign({}, defaultPrefs.capas, prefs.capas || {});
  prefs.levels = Object.assign({}, defaultPrefs.levels, prefs.levels || {});
  prefs.actTypes = Object.assign({}, defaultPrefs.actTypes, prefs.actTypes || {});
  const savePrefs = () => storage.set(PREFS_KEY, prefs);
  const PHONE_QUERY = '(max-width: 860px)';
  const phoneMql = window.matchMedia(PHONE_QUERY);
  const isPhone = () => phoneMql.matches;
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
  const daysAgo = (isoDate) => (isoDate ? (Date.now() - Date.parse(isoDate + 'T00:00:00Z')) / 86400000 : Infinity);
  const num = (v, d) => (v === null || v === undefined ? 's/d' : Number(v).toFixed(d === undefined ? 1 : d).replace('.', ','));
  const crtm = (c) => (c ? `E ${c[0]} · N ${c[1]}` : 's/d');
  const gmaps = (lat, lon) => `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(5)},${lon.toFixed(5)}`;
  const firmsLink = (lat, lon) => `https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@${lon.toFixed(4)},${lat.toFixed(4)},11.0z`;
  const levelOf = (areaId) => (areaById[areaId] && areaById[areaId].nivel) || NO_LEVEL;
  const levelBadge = (areaId) => {
    const lvl = levelOf(areaId);
    return lvl === NO_LEVEL ? '' : `<span class="badge ${esc(lvl)}">${esc(lvl)}</span>`;
  };
  const areaName = (areaId) => (areaById[areaId] ? areaById[areaId].nombre : areaId || '');
  const confList = (cs) => (cs && cs.length ? cs.map((c) => CONF_ES[c] || c).join('/') : 's/d');
  const product = (p) => PRODUCTS[p] || p || 's/d';

  // -------------------------------------------------------------------- mapa
  const map = L.map('map', { preferCanvas: true, zoomSnap: 0.5, worldCopyJump: true });
  const renderer = L.canvas({ padding: 0.3, tolerance: 5 });
  // Nombres del mapa satelital: encima del fondo y debajo de los datos, sin capturar clics.
  map.createPane('labels');
  map.getPane('labels').style.zIndex = 390;
  map.getPane('labels').style.pointerEvents = 'none';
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
  };
  let areaKeys = []; // capas de áreas propias ('area:<id>')
  // Orden de dibujo (abajo -> arriba). Con un solo lienzo, el orden también decide qué se pulsa.
  const stackOrder = () => ['asp'].concat(areaKeys, ['riesgo', 'deforestacion', 'incendios', 'falsas_alarmas', 'otros_fuegos', 'alertas_riesgo']);

  function restack() {
    for (const key of stackOrder()) if (groups[key] && map.hasLayer(groups[key])) map.removeLayer(groups[key]);
    for (const key of stackOrder()) if (groups[key] && prefs.capas[key]) groups[key].addTo(map);
    renderLegend();
  }

  function setBase(key) {
    if (!BASEMAPS[key]) key = 'osm';
    prefs.base = key;
    if (baseLayer) map.removeLayer(baseLayer);
    if (labelsLayer) map.removeLayer(labelsLayer);
    const b = BASEMAPS[key];
    baseLayer = L.tileLayer(b.url, b.opt).addTo(map);
    labelsLayer = b.labels ? L.tileLayer(b.labels, { maxZoom: b.opt.maxZoom, pane: 'labels' }).addTo(map) : null;
    savePrefs();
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
    if (prefs.firePeriod && hoursAgo(p.fecha) > prefs.firePeriod) return false;
    if (p.conf && CONF_RANK[p.conf] !== undefined && CONF_RANK[p.conf] < CONF_RANK[fireConfMin()]) return false;
    const frpMin = Number(prefs.fireFrp) || 0;
    if (frpMin > 0 && (p.frp === null || p.frp === undefined || p.frp < frpMin)) return false;
    return true;
  }
  function defoPass(p) {
    if (!levelOn(p.area)) return false;
    if (prefs.defoPeriod && daysAgo(p.fecha) > prefs.defoPeriod) return false;
    return true;
  }
  const fireColor = (p) => FIRE_AGE.find((a) => hoursAgo(p.fecha) < a.h).color;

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

  // ------------------------------------------------------------- incendios
  function firePopup(p) {
    const f = focoById[p.foco];
    return `<h4>🔥 Foco de calor (NASA FIRMS)</h4>
      <p><b>${esc(fmtDateTime(p.fecha))}</b> · ${esc(ago(p.fecha))}</p>
      <p>${esc(product(p.producto))}${p.dn ? ' · ' + (p.dn === 'D' ? 'día' : 'noche') : ''}</p>
      <p>Confianza: ${esc(CONF_ES[p.conf] || p.conf || 's/d')} · FRP: ${esc(num(p.frp))} MW</p>
      <p>${levelBadge(p.area)} ${esc(areaName(p.area))}</p>
      <p>CRTM05: ${esc(crtm(p.crtm05))}<br>Lat/Lon: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</p>
      ${f ? `<p>Foco de ${f.n} detección(es). ${esc(f.asp || '')}</p>` : ''}
      <p class="links"><a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a>
      <a href="${firmsLink(p.lat, p.lon)}" target="_blank" rel="noopener">Mapa FIRMS</a></p>
      <p class="hint">Un foco de calor puede ser una quema agrícola, industria o un falso positivo: verificar.</p>${verifyPopup(p)}`;
  }
  function focoPopup(f, nShown) {
    return `<h4>🔥 Foco: ${nShown !== undefined && nShown !== f.n ? `${nShown} de ` : ''}${f.n} detección(es)</h4>
      <p>${levelBadge(f.area)} ${esc(areaName(f.area))}</p>
      <p>Última: <b>${esc(fmtDateTime(f.ultima))}</b> (${esc(ago(f.ultima))})</p>
      <p>FRP máx.: ${esc(num(f.frp_max))} MW · conf. ${esc(confList(f.conf))}</p>
      <p>${esc((f.productos || []).map(product).join(', '))}</p>
      <p>Punto central CRTM05: ${esc(crtm(f.crtm05))}</p>
      ${f.asp ? `<p>${esc(f.asp)}</p>` : ''}
      <p class="links"><a href="${gmaps(f.lat, f.lon)}" target="_blank" rel="noopener">Google Maps</a>
      <a href="${firmsLink(f.lat, f.lon)}" target="_blank" rel="noopener">Mapa FIRMS</a></p>`;
  }
  function renderFires() {
    groups.incendios.clearLayers();
    groups.falsas_alarmas.clearLayers();
    groups.otros_fuegos.clearLayers();
    const inc = DATA ? DATA.incendios : null;
    const shown = {};
    let n = 0;
    if (inc) {
      // Primero los más antiguos para que los recientes queden encima.
      const pts = inc.puntos.filter(firePass).sort((a, b) => Date.parse(a.fecha) - Date.parse(b.fecha));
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
        const r = Math.max(6, 4 + Math.min(8, Math.sqrt(Math.max(0, p.frp || 0)) / 1.5));
        const opt = {
          radius: r, color: '#3e1f00', weight: 1, fillColor: fireColor(p), fillOpacity: 0.92,
        };
        if (v && id) {
          try {
            const extra = v.markerOptions(id, bucket);
            if (extra) Object.assign(opt, extra);
          } catch (err) { /* estilo original */ }
        }
        const group = bucket === 'falsa' ? groups.falsas_alarmas
          : bucket === 'otro' ? groups.otros_fuegos : groups.incendios;
        addPointAlert(group, [p.lat, p.lon], opt, () => firePopup(p));
      }
    }
    $('#n-incendios').textContent = inc ? String(Object.keys(shown).length) : '';
    renderFireList(shown, n);
    if (verifyApi()) { try { renderOverlayControls(); } catch (err) { /* sigue el mapa */ } }
  }
  function renderFireList(shown, nPoints) {
    const list = $('#fires-list');
    list.innerHTML = '';
    const inc = DATA ? DATA.incendios : null;
    const summary = $('#fires-summary');
    if (!inc) { summary.textContent = 'Sin datos de incendios.'; return; }
    let focos = inc.focos.filter((f) => shown[f.id]);
    const prio = (f) => (areaById[f.area] ? areaById[f.area].prioridad : 99);
    if (prefs.firesSort === 'nivel') focos.sort((a, b) => prio(a) - prio(b) || Date.parse(b.ultima) - Date.parse(a.ultima));
    else if (prefs.firesSort === 'frp') focos.sort((a, b) => (b.frp_max || 0) - (a.frp_max || 0));
    else focos.sort((a, b) => Date.parse(b.ultima) - Date.parse(a.ultima));
    summary.textContent = `${focos.length} foco(s), ${nPoints} detección(es) con los filtros actuales` +
      ` (de ${inc.puntos.length} en ${inc.dias} día(s))${inc.truncado ? ' · lista recortada' : ''}.`;
    if (!focos.length) { list.innerHTML = '<li class="empty">No hay focos con los filtros actuales.</li>'; return; }
    const more = focos.length > MAX_CARDS;
    focos = focos.slice(0, MAX_CARDS);
    const frag = document.createDocumentFragment();
    for (const f of focos) {
      const li = document.createElement('li');
      li.className = 'card';
      li.innerHTML = `<h3>${levelBadge(f.area)} ${shown[f.id]} detección(es)${shown[f.id] !== f.n ? ` <small class="muted">de ${f.n}</small>` : ''}
          · FRP máx. ${esc(num(f.frp_max))} MW</h3>
        <p>Última: ${esc(fmtDateTime(f.ultima))} (${esc(ago(f.ultima))}) · conf. ${esc(confList(f.conf))}</p>
        <p>${esc(f.asp || areaName(f.area))}</p>
        <p class="muted">CRTM05 ${esc(crtm(f.crtm05))}</p>
        ${focoVerifyHtml(f, (p) => firePass(p) && fireOnMain(p))}
        <div class="actions"><button type="button" data-go="${f.id}">Ver en el mapa</button>
          <a href="${gmaps(f.lat, f.lon)}" target="_blank" rel="noopener">Google Maps</a></div>`;
      li.querySelector('[data-go]').addEventListener('click', () => {
        flyTo(f.lat, f.lon, focoPopup(f, shown[f.id]));
      });
      bindVerifyButton(li);
      frag.appendChild(li);
    }
    if (more) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = `Se muestran ${MAX_CARDS} focos; use los filtros para acotar.`;
      frag.appendChild(li);
    }
    list.appendChild(frag);
  }

  // ---------------------------------------------------------- deforestación
  function zonaPopup(z, nShown) {
    return `<h4>🌳 Zona: ${nShown !== undefined && nShown !== z.n ? `${nShown} de ` : ''}${z.n} píxel(es)</h4>
      <p>${levelBadge(z.area)} ${esc(areaName(z.area))}</p>
      <p>Detección: ${esc(fmtDay(z.primera))}${z.ultima !== z.primera ? ' a ' + esc(fmtDay(z.ultima)) : ''} · conf. ${esc(confList(z.conf))}</p>
      <p>${esc((z.fuentes || []).join(', '))}</p>
      <p>Punto central CRTM05: ${esc(crtm(z.crtm05))}</p>
      ${z.asp ? `<p>${esc(z.asp)}</p>` : ''}
      <p class="links"><a href="${gmaps(z.lat, z.lon)}" target="_blank" rel="noopener">Google Maps</a>
      <a href="https://www.globalforestwatch.org/map/" target="_blank" rel="noopener">Mapa GFW</a></p>
      <p class="hint">Cada píxel mide ~10-30 m: el número de píxeles orienta sobre el tamaño, no es una superficie exacta.</p>`;
  }
  function renderDefo() {
    groups.deforestacion.clearLayers();
    const de = DATA ? DATA.deforestacion : null;
    const shown = {};
    let n = 0;
    if (de) {
      for (const p of de.puntos) {
        if (!defoPass(p)) continue;
        n += 1;
        shown[p.zona] = (shown[p.zona] || 0) + 1;
        const recent = daysAgo(p.fecha) <= 7;
        addPointAlert(groups.deforestacion, [p.lat, p.lon], {
          radius: 6, color: '#2a0636', weight: 1,
          fillColor: recent ? DEFO_RECENT_COLOR : DEFO_COLOR, fillOpacity: 0.9,
        }, () => {
          const z = zonaById[p.zona];
          return `<h4>🌳 Alerta de deforestación</h4>
            <p>Fecha de detección: <b>${esc(fmtDay(p.fecha))}</b> · conf. ${esc(CONF_ES[p.conf] || p.conf || 's/d')}</p>
            <p>${esc(p.fuente)}</p>
            <p>${levelBadge(p.area)} ${esc(areaName(p.area))}</p>
            <p>Lat/Lon: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</p>
            ${z ? `<p>Zona de ${z.n} píxel(es): centro CRTM05 ${esc(crtm(z.crtm05))}. ${esc(z.asp || '')}</p>` : ''}
            <p class="links"><a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a></p>`;
        });
      }
    }
    $('#n-deforestacion').textContent = de ? String(Object.keys(shown).length) : '';
    renderDefoList(shown, n);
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
    let zonas = de.zonas.filter((z) => shown[z.id]);
    const prio = (z) => (areaById[z.area] ? areaById[z.area].prioridad : 99);
    const last = (z) => Date.parse((z.ultima || '1970-01-01') + 'T00:00:00Z');
    if (prefs.defoSort === 'nivel') zonas.sort((a, b) => prio(a) - prio(b) || last(b) - last(a));
    else if (prefs.defoSort === 'tamano') zonas.sort((a, b) => (shown[b.id] || 0) - (shown[a.id] || 0));
    else zonas.sort((a, b) => last(b) - last(a));
    summary.textContent = `${zonas.length} zona(s), ${nPoints} píxel(es) con los filtros actuales` +
      ` (de ${de.puntos.length} en ${de.dias} día(s))${de.truncado ? ' · lista recortada' : ''}.`;
    if (!zonas.length) { list.innerHTML = '<li class="empty">No hay alertas con los filtros actuales.</li>'; return; }
    const more = zonas.length > MAX_CARDS;
    zonas = zonas.slice(0, MAX_CARDS);
    const frag = document.createDocumentFragment();
    for (const z of zonas) {
      const li = document.createElement('li');
      li.className = 'card';
      li.innerHTML = `<h3>${levelBadge(z.area)} ${shown[z.id]} píxel(es)${shown[z.id] !== z.n ? ` <small class="muted">de ${z.n}</small>` : ''}</h3>
        <p>Detección: ${esc(fmtDay(z.primera))}${z.ultima !== z.primera ? ' a ' + esc(fmtDay(z.ultima)) : ''} · conf. ${esc(confList(z.conf))}</p>
        <p>${esc(z.asp || areaName(z.area))}</p>
        <p class="muted">CRTM05 ${esc(crtm(z.crtm05))} · ${esc((z.fuentes || []).join(', '))}</p>
        <div class="actions"><button type="button" data-go="1">Ver en el mapa</button>
          <a href="${gmaps(z.lat, z.lon)}" target="_blank" rel="noopener">Google Maps</a></div>`;
      li.querySelector('[data-go]').addEventListener('click', () => flyTo(z.lat, z.lon, zonaPopup(z, shown[z.id])));
      frag.appendChild(li);
    }
    if (more) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = `Se muestran ${MAX_CARDS} zonas; use los filtros para acotar.`;
      frag.appendChild(li);
    }
    list.appendChild(frag);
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
  function riskPopup(p, v) {
    const idx = riskClass(v[0]);
    return `<h4>⚠️ Riesgo pronosticado · ${esc(fmtDay(DATA.riesgo.dias[prefs.riskDay], true))}</h4>
      <p>FFWI máx.: <b>${esc(num(v[0]))}</b> (${esc(riskName(idx))}) a las ${esc(fmtTime(v[1]))}</p>
      <p>Temp. ${esc(num(v[2]))} °C · Humedad ${esc(num(v[3], 0))} % · Viento ${esc(num(v[4], 0))} km/h</p>
      <p>${levelBadge(p.area)} ${esc(areaName(p.area))}</p>
      <p>Punto de pronóstico CRTM05: ${esc(crtm(p.crtm05))} (celda de ${esc(num(p.km, 0))} km)</p>
      <p class="links"><a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a></p>
      <p class="hint">Índice meteorológico de Fosberg: condiciones favorables a la propagación, no un incendio.</p>`;
  }
  function renderRisk() {
    groups.riesgo.clearLayers();
    const r = DATA && DATA.riesgo;
    const info = $('#risk-info');
    const days = $('#risk-days');
    days.innerHTML = '';
    $('#risk-levels').innerHTML = '';
    $('#risk-list').innerHTML = '';
    if (!r) { info.textContent = 'El pronóstico de riesgo está desactivado en config.yaml.'; return; }
    riskLevels = Object.entries(r.umbrales).sort((a, b) => a[1] - b[1]);
    if (!r.puntos.length) {
      info.textContent = `Sin pronóstico disponible${r.error ? ': ' + r.error : ''}.`;
      return;
    }
    if (prefs.riskDay >= r.dias.length) prefs.riskDay = 0;
    const day = prefs.riskDay;
    info.textContent = `Pronóstico Open-Meteo obtenido ${ago(r.pronostico_utc)} (${fmtDateTime(r.pronostico_utc)}). ` +
      `${r.puntos.length} puntos de rejilla. Se avisan los ${r.dias_alerta} primeros días (marcados).` +
      (r.error ? ` Aviso: ${r.error}.` : '');

    // Selector de días con el máximo nacional
    const maxScale = Math.max(riskLevels.length ? riskLevels[riskLevels.length - 1][1] * 1.25 : 100,
      ...r.puntos.flatMap((p) => p.d.map((v) => (v ? v[0] : 0))));
    r.dias.forEach((d, i) => {
      const vals = r.puntos.map((p) => p.d[i]).filter(Boolean).map((v) => v[0]);
      const mx = vals.length ? Math.max(...vals) : null;
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-pressed', String(i === day));
      if (i < r.dias_alerta) b.classList.add('watched');
      b.title = mx === null ? 'sin datos' : `FFWI máx. ${num(mx)}`;
      const h = mx === null ? 0 : Math.max(4, Math.round((mx / maxScale) * 100));
      b.innerHTML = `<span>${esc(weekdayDay(d))}</span>
        <span class="bar"><span style="height:${h}%;background:${riskColor(mx === null ? -1 : riskClass(mx))}"></span></span>
        <small>${mx === null ? '—' : esc(num(mx, 0))}</small>`;
      b.addEventListener('click', () => { prefs.riskDay = i; savePrefs(); renderRisk(); });
      days.appendChild(b);
    });

    // Celdas del mapa
    for (const p of r.puntos) {
      const v = p.d[day];
      if (!v) continue;
      const idx = riskClass(v[0]);
      const dlat = p.km / 111.32 / 2;
      const dlon = p.km / (111.32 * Math.cos((p.lat * Math.PI) / 180)) / 2;
      const cell = L.rectangle([[p.lat - dlat, p.lon - dlon], [p.lat + dlat, p.lon + dlon]], {
        renderer, stroke: false, fillColor: riskColor(idx), fillOpacity: idx < 0 ? 0.18 : 0.5,
        bubblingMouseEvents: false,
      });
      if (!isPhone()) cell.bindTooltip(`FFWI ${esc(num(v[0]))} · ${esc(riskName(idx))}`, { sticky: true });
      bindAlert(cell, () => riskPopup(p, v));
      cell.addTo(groups.riesgo);
    }

    // Resumen por área
    const rows = DATA.areas.map((a) => {
      const vals = r.puntos.filter((p) => p.area === a.id && p.d[day]).map((p) => p.d[day][0]);
      const counts = riskLevels.map(([, thr]) => vals.filter((v) => v >= thr).length);
      const mx = vals.length ? Math.max(...vals) : null;
      return `<tr><td>${a.nivel ? `<span class="badge ${esc(a.nivel)}">${esc(a.nivel)}</span>` : esc(a.id)}</td>
        <td>${mx === null ? '—' : esc(num(mx))}</td>${counts.map((c) => `<td>${c}</td>`).join('')}<td>${vals.length}</td></tr>`;
    });
    $('#risk-levels').innerHTML = `<thead><tr><th>Nivel</th><th>FFWI máx.</th>${riskLevels
      .map(([name, thr]) => `<th>≥ ${esc(name)} (${esc(num(thr, 0))})</th>`).join('')}<th>Puntos</th></tr></thead>
      <tbody>${rows.join('')}</tbody>`;

    // Puntos con mayor riesgo
    const top = r.puntos.filter((p) => p.d[day]).sort((a, b) => b.d[day][0] - a.d[day][0]).slice(0, 10);
    const list = $('#risk-list');
    for (const p of top) {
      const v = p.d[day];
      const idx = riskClass(v[0]);
      const li = document.createElement('li');
      li.className = 'card';
      li.innerHTML = `<h3>${levelBadge(p.area)} FFWI ${esc(num(v[0]))}
          ${idx >= 0 ? `<span class="badge ${idx === riskLevels.length - 1 ? 'muy-alto' : 'alto'}">${esc(riskLevels[idx][0])}</span>` : ''}</h3>
        <p>Máximo a las ${esc(fmtTime(v[1]))} · ${esc(num(v[2]))} °C · ${esc(num(v[3], 0))} % · ${esc(num(v[4], 0))} km/h</p>
        <p class="muted">CRTM05 ${esc(crtm(p.crtm05))} · ${esc(areaName(p.area))}</p>
        <div class="actions"><button type="button" data-go="1">Ver en el mapa</button>
          <a href="${gmaps(p.lat, p.lon)}" target="_blank" rel="noopener">Google Maps</a></div>`;
      li.querySelector('[data-go]').addEventListener('click', () => flyTo(p.lat, p.lon, riskPopup(p, v), 11));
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
    return `<h4>⚠️ Aviso de riesgo de incendio</h4>
      <p>${levelBadge(a0.area)} ${esc(areaName(a0.area))}</p>
      ${list.map((a) => `<p>${riskBadge(a.nivel)} <b>${esc(fmtDay(a.fecha, true))}</b>: FFWI máx. ${esc(num(a.ffwi))}
        a las ${esc(fmtTime(a.hora))} · ${esc(num(a.temp_c))} °C · ${esc(num(a.rh, 0))} % · ${esc(num(a.viento_kmh, 0))} km/h
        · ${a.puntos_riesgo} de ${a.puntos_total} punto(s) en riesgo</p>`).join('')}
      <p>Punto con el valor máximo, CRTM05: ${esc(crtm(a0.crtm05))}</p>
      ${a0.asp ? `<p>${esc(a0.asp)}</p>` : ''}
      ${a0.avisa ? '' : '<p class="hint">Este nivel no envía mensajes de riesgo (ajustes).</p>'}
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
        html: `<div class="risk-pin" style="width:44px;height:44px;background:${riskColor(worst)};${list[0].avisa ? '' : 'opacity:.7;'}">⚠</div>`,
      });
      const pin = L.marker([list[0].lat, list[0].lon], { icon, keyboard: true, title: 'Aviso de riesgo', zIndexOffset: 500 });
      bindAlert(pin, () => riskAlertPopup(list));
      pin.addTo(groups.alertas_riesgo);
    }
  }
  function renderActive() {
    activeItems = [];
    const list = $('#act-list');
    list.innerHTML = '';
    if (!DATA) {
      $('#act-summary').textContent = 'Sin datos.';
      setSheetSummary(null);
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
        type: 'fire', prio: prio(f.area), t: Date.parse(f.ultima), lat: f.lat, lon: f.lon, noNotify: !areaNotifies(f.area, 'firms'),
        popup: () => focoPopup(f, fireShown[f.id]),
        html: `<h3><span class="type">🔥</span> ${levelBadge(f.area)} Incendio: ${fireShown[f.id]} detección(es)
            · FRP máx. ${esc(num(f.frp_max))} MW</h3>
          <p>Última: ${esc(fmtDateTime(f.ultima))} (${esc(ago(f.ultima))}) · conf. ${esc(confList(f.conf))}</p>
          <p>${esc(f.asp || areaName(f.area))}</p>
          <p class="muted">CRTM05 ${esc(crtm(f.crtm05))}${areaNotifies(f.area, 'firms') ? '' : NO_MSG}</p>${focoVerifyHtml(f, (p) => alertFirePass(p) && fireOnMain(p))}`,
      });
    }
    const defoShown = {};
    for (const p of DATA.deforestacion.puntos) if (levelOn(p.area)) defoShown[p.zona] = (defoShown[p.zona] || 0) + 1;
    for (const z of DATA.deforestacion.zonas) {
      if (!defoShown[z.id]) continue;
      counts.defo += 1;
      activeItems.push({
        type: 'defo', prio: prio(z.area), t: Date.parse((z.ultima || '1970-01-01') + 'T12:00:00Z'), lat: z.lat, lon: z.lon,
        noNotify: !areaNotifies(z.area, 'gfw'),
        popup: () => zonaPopup(z, defoShown[z.id]),
        html: `<h3><span class="type">🌳</span> ${levelBadge(z.area)} Deforestación: ${defoShown[z.id]} píxel(es)</h3>
          <p>Detección: ${esc(fmtDay(z.primera))}${z.ultima !== z.primera ? ' a ' + esc(fmtDay(z.ultima)) : ''} · conf. ${esc(confList(z.conf))}</p>
          <p>${esc(z.asp || areaName(z.area))}</p>
          <p class="muted">CRTM05 ${esc(crtm(z.crtm05))}${areaNotifies(z.area, 'gfw') ? '' : NO_MSG}</p>`,
      });
    }
    for (const a of riskAlerts()) {
      counts.risk += 1;
      activeItems.push({
        type: 'risk', prio: prio(a.area), t: Date.parse(a.hora), lat: a.lat, lon: a.lon, noNotify: !a.avisa,
        popup: () => riskAlertPopup([a]),
        html: `<h3><span class="type">⚠️</span> ${levelBadge(a.area)} Riesgo ${riskBadge(a.nivel)} · ${esc(fmtDay(a.fecha, true))}</h3>
          <p>FFWI máx. ${esc(num(a.ffwi))} a las ${esc(fmtTime(a.hora))} · ${esc(num(a.temp_c))} °C · ${esc(num(a.rh, 0))} % ·
            ${esc(num(a.viento_kmh, 0))} km/h · ${a.puntos_riesgo} de ${a.puntos_total} punto(s)</p>
          <p>${esc(a.asp || areaName(a.area))}</p>
          <p class="muted">CRTM05 ${esc(crtm(a.crtm05))}${a.avisa ? '' : NO_MSG}</p>`,
      });
    }

    const total = counts.fire + counts.defo + counts.risk;
    $('#n-activas').textContent = String(total);
    setSheetSummary(total, counts);
    $('#act-n-fire').textContent = String(counts.fire);
    $('#act-n-defo').textContent = String(counts.defo);
    $('#act-n-risk').textContent = String(counts.risk);
    const gfwOff = DATA.fuentes && DATA.fuentes.gfw && DATA.fuentes.gfw.estado === 'desactivada';
    const riskOff = !DATA.riesgo || !DATA.riesgo.puntos.length;
    $('#act-summary').textContent = total
      ? `${total} alerta(s) activa(s): ${counts.fire} incendio(s), ${counts.defo} zona(s) de deforestación, ${counts.risk} aviso(s) de riesgo.`
      : 'No hay alertas activas.';
    const aj = DATA.ajustes;
    $('#act-criteria').textContent =
      `Activas: focos de incendio de los últimos ${DATA.incendios.dias} día(s) con confianza ≥ ${CONF_ES[aj.incendios.confianza_minima]}` +
      `${aj.incendios.frp_minimo > 0 ? ` y FRP ≥ ${num(aj.incendios.frp_minimo)} MW` : ''}; ` +
      (gfwOff ? 'deforestación no disponible (falta GFW_API_KEY); '
        : `deforestación de los últimos ${DATA.deforestacion.dias} días con confianza ≥ ${CONF_ES[aj.deforestacion.confianza_minima]}; `) +
      (riskOff ? 'riesgo sin pronóstico disponible. '
        : `días de los próximos ${DATA.riesgo.dias_alerta} con riesgo pronosticado ≥ ${riskLevels.length ? riskLevels[0][0] : ''}. `) +
      'Se aplica el filtro de niveles de la pestaña Mapa; los demás filtros del mapa no afectan a esta lista. ' +
      'Borde discontinuo: alerta que se muestra pero no envía mensajes según los ajustes.'
      + (verifyApi()
        ? ' Los focos verificados como falsa alarma u otro fuego no salen en esta lista: están en sus propias capas, apagadas hasta que se enciendan en Mapa.'
        : '');

    const typeOrder = { fire: 0, risk: 1, defo: 2 };
    const shown = activeItems.filter((it) => prefs.actTypes[it.type] !== false);
    if (prefs.actSort === 'reciente') shown.sort((a, b) => (b.t || 0) - (a.t || 0));
    else {
      // Por nivel y tipo; los avisos de riesgo, del día más próximo al más lejano.
      shown.sort((a, b) => a.prio - b.prio || typeOrder[a.type] - typeOrder[b.type] ||
        (a.type === 'risk' ? (a.t || 0) - (b.t || 0) : (b.t || 0) - (a.t || 0)));
    }
    if (!shown.length) {
      list.innerHTML = `<li class="empty">${total ? 'Ningún tipo seleccionado tiene alertas.' : 'No hay alertas activas con los ajustes actuales.'}</li>`;
      return;
    }
    const frag = document.createDocumentFragment();
    for (const it of shown.slice(0, MAX_CARDS * 2)) {
      const li = document.createElement('li');
      li.className = 'card' + (it.noNotify ? ' no-notify' : '');
      li.innerHTML = it.html + `<div class="actions"><button type="button" data-go="1">Ver en el mapa</button>
        <a href="${gmaps(it.lat, it.lon)}" target="_blank" rel="noopener">Google Maps</a></div>`;
      li.querySelector('[data-go]').addEventListener('click', () => flyTo(it.lat, it.lon, it.popup(), it.type === 'risk' ? 11 : 13));
      bindVerifyButton(li);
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

  // ---------------------------------------------------------- capas fijas
  function buildStaticLayers() {
    groups.asp.clearLayers();
    for (const key of areaKeys) { if (map.hasLayer(groups[key])) map.removeLayer(groups[key]); delete groups[key]; }
    areaKeys = [];
    if (ASP_GEO) {
      L.geoJSON(ASP_GEO, {
        renderer,
        style: { color: '#2e7d32', weight: 1, fillColor: '#43a047', fillOpacity: 0.1 },
        onEachFeature: (f, layer) => layer.bindTooltip(esc(f.properties.nombre), { sticky: true }),
      }).addTo(groups.asp);
    }
    if (AREAS_GEO) {
      // De menor a mayor prioridad: la zona prioritaria queda encima.
      const feats = AREAS_GEO.features.filter((f) => f.geometry)
        .sort((a, b) => b.properties.prioridad - a.properties.prioridad);
      for (const f of feats) {
        const key = 'area:' + f.properties.id;
        const style = Object.assign({ interactive: false }, AREA_STYLE[f.properties.nivel] || DEFAULT_AREA_STYLE);
        groups[key] = L.layerGroup([L.geoJSON(f, { renderer, style, interactive: false })]);
        areaKeys.push(key);
        if (prefs.capas[key] === undefined) prefs.capas[key] = f.properties.prioridad === 1 || f.properties.nivel === 'BAJA';
      }
    }
  }

  function renderOverlayControls() {
    const box = $('#overlays');
    box.innerHTML = '';
    const sameAsAsp = AREAS_GEO ? AREAS_GEO.features.filter((f) => !f.geometry).map((f) => f.properties.nivel || f.properties.id) : [];
    const items = [
      ['incendios', 'Incendios (FIRMS)', `<span class="swatch dot" style="background:${FIRE_AGE[1].color}"></span>`],
      ['deforestacion', 'Deforestación (GFW)', `<span class="swatch dot" style="background:${DEFO_COLOR}"></span>`],
      ['alertas_riesgo', 'Avisos de riesgo (días que superan el umbral)', '<span class="swatch dot" style="background:#c62828"></span>'],
      ['riesgo', 'Riesgo pronosticado por punto (FFWI)', `<span class="swatch" style="background:${RISK_COLORS[2]}"></span>`],
    ];
    for (const key of areaKeys.slice().reverse()) {
      const f = AREAS_GEO.features.find((x) => 'area:' + x.properties.id === key);
      const st = AREA_STYLE[f.properties.nivel] || DEFAULT_AREA_STYLE;
      items.push([key, `Área ${f.properties.nivel || ''}: ${f.properties.nombre}`,
        `<span class="swatch" style="background:transparent;border:2px solid ${st.color}"></span>`]);
    }
    if (ASP_GEO) {
      items.push(['asp', `Áreas silvestres protegidas${sameAsAsp.length ? ` (= nivel ${sameAsAsp.join(', ')})` : ''}`,
        '<span class="swatch" style="background:rgba(67,160,71,.35);border-color:#2e7d32"></span>']);
    }
    if (verifyApi()) {
      const v = window.ForestAlertVerify;
      items.splice(1, 0,
        ['falsas_alarmas', v.layerName('falsas_alarmas'), '<span class="swatch dot" style="background:#90a4ae"></span>'],
        ['otros_fuegos', v.layerName('otros_fuegos'), '<span class="swatch dot" style="background:#8d6e63"></span>']);
    }
    for (const [key, label, swatch] of items) {
      const l = document.createElement('label');
      l.innerHTML = `<input type="checkbox" ${prefs.capas[key] ? 'checked' : ''}> ${swatch}<span>${esc(label)}</span>`;
      l.querySelector('input').addEventListener('change', (ev) => {
        prefs.capas[key] = ev.target.checked;
        savePrefs();
        restack();
      });
      box.appendChild(l);
    }
  }

  function renderLegend() {
    if (!legend._div) return;
    const parts = [];
    if (prefs.capas.incendios) {
      parts.push('<b>Incendios · antigüedad</b>' + FIRE_AGE.map((a) =>
        `<div><span class="swatch dot" style="background:${a.color}"></span>${esc(a.label)}</div>`).join(''));
      parts.push('<div class="hint">Tamaño según FRP (potencia)</div>');
    }
    if (verifyApi() && prefs.capas.incendios) parts.push(window.ForestAlertVerify.legendHtml());
    if (verifyApi() && prefs.capas.falsas_alarmas) {
      parts.push('<b>Falsas alarmas</b><div><span class="swatch dot" style="background:#90a4ae"></span>verificadas como falsa alarma</div>');
    }
    if (verifyApi() && prefs.capas.otros_fuegos) {
      parts.push('<b>Otros fuegos</b><div><span class="swatch dot" style="background:#8d6e63"></span>quemas que no son incendio forestal</div>');
    }
    if (prefs.capas.deforestacion) {
      parts.push(`<b>Deforestación</b><div><span class="swatch dot" style="background:${DEFO_RECENT_COLOR}"></span>últimos 7 días</div>
        <div><span class="swatch dot" style="background:${DEFO_COLOR}"></span>anteriores</div>`);
    }
    if (prefs.capas.alertas_riesgo && riskLevels.length) {
      parts.push('<b>Avisos de riesgo</b>' + riskLevels.slice().reverse().map(([name], i) =>
        `<div><span class="swatch dot" style="background:${riskColor(riskLevels.length - 1 - i)}"></span>⚠ ${esc(name)}</div>`).join(''));
    }
    if (prefs.capas.riesgo && riskLevels.length) {
      parts.push('<b>Riesgo (FFWI)</b>' + riskLevels.slice().reverse().map(([name, thr], i) =>
        `<div><span class="swatch" style="background:${riskColor(riskLevels.length - 1 - i)}"></span>${esc(name)} (≥ ${esc(num(thr, 0))})</div>`).join('') +
        `<div><span class="swatch" style="background:${RISK_LOW};opacity:.5"></span>por debajo</div>`);
    }
    legend._body.innerHTML = parts.join('') || '<span class="hint">Sin capas de datos visibles</span>';
  }
  const legend = L.control({ position: 'bottomleft' });
  legend.onAdd = function () {
    // Plegable; en pantallas pequeñas empieza cerrada para no tapar el mapa.
    this._div = L.DomUtil.create('details', 'legend');
    this._div.open = !isPhone();
    L.DomUtil.create('summary', '', this._div).textContent = 'Leyenda';
    this._body = L.DomUtil.create('div', '', this._div);
    L.DomEvent.disableClickPropagation(this._div);
    L.DomEvent.disableScrollPropagation(this._div);
    return this._div;
  };
  legend.addTo(map);

  function bindAlert(layer, contentFn) {
    if (isPhone()) {
      layer.on('click', (ev) => {
        // _stopped corta el reparto interno de Leaflet hacia el mapa. stopPropagation
        // del DOM no basta: si no, el clic abre el detalle y el mapa lo cierra al momento.
        if (ev.originalEvent) {
          ev.originalEvent._stopped = true;
          L.DomEvent.stop(ev.originalEvent);
        }
        openDetail(contentFn());
        const ll = ev.latlng || (typeof layer.getLatLng === 'function' ? layer.getLatLng() : null);
        if (!ll) return;
        if (map.getZoom() < 11) map.flyTo(ll, 11, { duration: 0.6 });
        scheduleNudge(ll);
      });
    } else {
      layer.bindPopup(() => contentFn(), { maxWidth: 320, autoPanPadding: [20, 20] });
    }
  }
  function addPointAlert(group, latlng, style, contentFn) {
    L.circleMarker(latlng, Object.assign({
      renderer, interactive: false, bubblingMouseEvents: false,
    }, style)).addTo(group);
    const hit = L.circleMarker(latlng, {
      renderer, radius: HIT_RADIUS, stroke: false, color: '#000000', fillColor: '#000000',
      fillOpacity: 0, opacity: 0, interactive: true, bubblingMouseEvents: false,
    });
    bindAlert(hit, contentFn);
    hit.addTo(group);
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
  function peekHeight() {
    const grab = $('#sheet-grab');
    const measured = grab ? grab.offsetHeight : 88;
    const maxH = Math.max(72, window.innerHeight - navHeight() - 8);
    return Math.min(maxH, Math.max(76, measured));
  }
  function snapHeight(snap) {
    const nav = navHeight();
    const limit = Math.max(peekHeight(), window.innerHeight - nav - chromeTop() - 48);
    if (snap === 'collapsed') return peekHeight();
    if (snap === 'half') return Math.min(limit, Math.max(peekHeight() + 48, Math.round(window.innerHeight * 0.5)));
    return limit;
  }
  function setSheet(snap, animate) {
    const panel = $('#panel');
    if (!panel) return;
    if (!isPhone()) {
      panel.style.height = '';
      panel.dataset.snap = '';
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
    const toggle = $('#sheet-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', String(snap !== 'collapsed'));
    document.documentElement.style.setProperty('--sheet-offset', (h + navHeight()) + 'px');
    syncChromeVars();
    const visible = window.innerHeight - chromeTop() - h - navHeight();
    document.body.classList.toggle('map-strip-small', visible < 120);
  }
  function setSheetSummary(total, counts) {
    const el = $('#sheet-summary');
    const btn = $('#sheet-toggle');
    if (!el) return;
    let text = 'Sin datos';
    if (total === 0) text = 'Sin alertas';
    else if (typeof total === 'number') text = total === 1 ? '1 alerta' : `${total} alertas`;
    el.textContent = text;
    if (!btn) return;
    const detail = counts
      ? `${text}: ${counts.fire} incendios, ${counts.defo} deforestación, ${counts.risk} riesgo. `
      : `${text}. `;
    btn.setAttribute('aria-label', detail + (sheetSnap === 'collapsed' ? 'Mostrar la lista' : 'Ocultar la lista'));
  }
  function mapFitPadding() {
    if (!isPhone()) return { paddingTopLeft: [40, 40], paddingBottomRight: [40, 40] };
    return {
      paddingTopLeft: [28, chromeTop() + 28],
      paddingBottomRight: [28, $('#panel').getBoundingClientRect().height + navHeight() + 28],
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
  function closeDetail() {
    const detail = $('#detail');
    if (!detail || detail.hidden) return;
    detail.hidden = true;
    $('#detail-body').innerHTML = '';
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
    const body = $('#detail-body');
    body.innerHTML = html;
    bindVerifyRoot(body);
    const detail = $('#detail');
    detail.hidden = false;
    detail.scrollTop = 0;
    if (sheetSnap !== 'half') setSheet('half');
  }
  function closeMenu() {
    const menu = $('#more-menu');
    if (!menu) return;
    menu.hidden = true;
    const btn = $('#more-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function placeChips() {
    const chips = $('#chips');
    const anchor = isPhone() ? $('#sheet-chips') : $('#chips-anchor');
    if (chips && anchor && chips.parentElement !== anchor) anchor.appendChild(chips);
  }
  let toastTimer = 0;
  function toast(msg) {
    const el = $('#toast');
    if (!el) return;
    el.hidden = false;
    el.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
  }

  let drag = null;
  let dragMoved = false;
  function setupSheet() {
    const grab = $('#sheet-grab');
    if (!grab) return;
    grab.addEventListener('pointerdown', (e) => {
      if (!isPhone() || e.button > 0) return;
      if (e.target.closest('.chip')) return;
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
      if (!isPhone() || e.target.closest('.chip')) return;
      setSheet(sheetSnap === 'collapsed' ? 'half' : 'collapsed');
    });
    $('#detail-back').addEventListener('click', closeDetail);
    map.on('click', () => {
      if (isPhone() && !$('#detail').hidden) closeDetail();
    });
  }

  function flyTo(lat, lon, html, zoom) {
    const ll = L.latLng(lat, lon);
    const z = Math.max(map.getZoom(), zoom || 13);
    if (isPhone()) {
      openDetail(html);
      map.flyTo(ll, z, { duration: 0.7 });
      scheduleNudge(ll);
      return;
    }
    map.flyTo(ll, z, { duration: 0.8 });
    L.popup({ maxWidth: 320, autoPanPadding: [20, 20] }).setLatLng(ll).setContent(html).openOn(map);
  }

  // ------------------------------------------------------ cabecera y estado
  function renderHeader() {
    const up = $('#updated');
    const chips = $('#chips');
    chips.innerHTML = '';
    const banner = $('#banner');
    if (!DATA) return;
    up.textContent = `Datos: ${fmtDateTime(DATA.generado)} (${ago(DATA.generado)}) · ${tz()}`;
    const ageH = hoursAgo(DATA.generado);
    if (ageH > STALE_HOURS) {
      banner.hidden = false;
      banner.textContent = `Los datos tienen ${Math.round(ageH)} h: compruebe que el workflow de GitHub Actions se esté ejecutando.`;
    } else {
      banner.hidden = true;
    }
    const st = DATA.fuentes || {};
    const list = $('#status-list');
    list.innerHTML = '';
    for (const key of ['firms', 'gfw', 'riesgo']) {
      const s = st[key];
      if (!s) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip ' + s.estado;
      const shortName = SOURCE_NAMES[key].split(' ')[0];
      const chipIcon = { firms: '🔥', gfw: '🌳', riesgo: '⚠️' }[key] || '';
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
      li.innerHTML = `<b>${esc(SOURCE_NAMES[key])}</b>: ${esc(STATUS_ES[s.estado] || s.estado)}${s.detalle ? ' · ' + esc(s.detalle) : ''}` +
        (s.errores && s.errores.length ? `<div class="err">${s.errores.map(esc).join('<br>')}</div>` : '');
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
    const fireDays = DATA ? DATA.incendios.dias : 7;
    const fireOpts = [[6, 'últimas 6 h'], [12, 'últimas 12 h'], [24, 'últimas 24 h'], [48, 'últimas 48 h'],
      [72, 'últimos 3 días'], [120, 'últimos 5 días'], [168, 'últimos 7 días']]
      .filter(([h]) => h <= fireDays * 24);
    fireOpts.push(['', `todo (${fireDays} día(s))`]);
    fillSelect($('#f-fire-period'), fireOpts, prefs.firePeriod || '');
    prefs.firePeriod = Number($('#f-fire-period').value) || null;
    $('#f-fire-conf').value = fireConfMin();
    $('#f-fire-frp').value = prefs.fireFrp || 0;
    const defoDays = DATA && DATA.deforestacion.dias ? DATA.deforestacion.dias : 45;
    const defoOpts = [[7, 'últimos 7 días'], [15, 'últimos 15 días'], [30, 'últimos 30 días'], [45, 'últimos 45 días'],
      [90, 'últimos 90 días']].filter(([d]) => d < defoDays);
    defoOpts.push(['', `todo (${defoDays} días)`]);
    fillSelect($('#f-defo-period'), defoOpts, prefs.defoPeriod || '');
    prefs.defoPeriod = Number($('#f-defo-period').value) || null;
    const lv = $('#f-levels');
    lv.innerHTML = '';
    const present = LEVELS.filter((l) => !DATA || DATA.areas.some((a) => a.nivel === l));
    for (const l of present) {
      const lab = document.createElement('label');
      lab.className = 'check';
      lab.innerHTML = `<input type="checkbox" ${prefs.levels[l] !== false ? 'checked' : ''}> ${esc(l)}`;
      lab.querySelector('input').addEventListener('change', (ev) => {
        prefs.levels[l] = ev.target.checked; savePrefs(); renderData();
      });
      lv.appendChild(lab);
    }
    $('#fires-sort').value = prefs.firesSort;
    $('#defo-sort').value = prefs.defoSort;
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
    $('#f-defo-period').addEventListener('change', (e) => { prefs.defoPeriod = Number(e.target.value) || null; savePrefs(); renderDefo(); });
    $('#fires-sort').addEventListener('change', (e) => { prefs.firesSort = e.target.value; savePrefs(); renderFires(); });
    $('#act-sort').value = prefs.actSort;
    $('#act-sort').addEventListener('change', (e) => { prefs.actSort = e.target.value; savePrefs(); renderActive(); });
    for (const box of $$('#act-types input')) {
      box.checked = prefs.actTypes[box.value] !== false;
      box.addEventListener('change', () => { prefs.actTypes[box.value] = box.checked; savePrefs(); renderActive(); });
    }
    $('#act-fit').addEventListener('click', fitActive);
    $('#defo-sort').addEventListener('change', (e) => { prefs.defoSort = e.target.value; savePrefs(); renderDefo(); });
  }
  function renderBasemapControls() {
    const box = $('#basemaps');
    box.innerHTML = '';
    for (const [key, b] of Object.entries(BASEMAPS)) {
      const l = document.createElement('label');
      l.innerHTML = `<input type="radio" name="basemap" value="${key}" ${prefs.base === key ? 'checked' : ''}> ${esc(b.name)}`;
      l.querySelector('input').addEventListener('change', () => setBase(key));
      box.appendChild(l);
    }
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
    closeMenu();
    if (isPhone() && opts.expand && sheetSnap === 'collapsed') setSheet('half');
    if (changed) $('#sheet-scroll').scrollTop = 0;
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
      'incendios:  # NASA FIRMS\n' +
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
    throw new Error(`GitHub ${r.status}: ${why}${detail ? ' (' + detail + ')' : ''}`);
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
      const aj = validateAjustes(jsyaml.load(text));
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
      <tbody>${DATA.areas.map((a) => `<tr><td>${a.nivel ? `<span class="badge ${esc(a.nivel)}">${esc(a.nivel)}</span> ` : ''}${esc(a.nombre)}</td>
        <td>${a.avisa ? 'sí' : 'no'}</td><td>${tick(a.fuentes.includes('firms'))}</td>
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
  }
  function renderData() {
    renderHeader();
    renderFires();
    renderDefo();
    renderRisk();
    renderRiskAlerts();
    renderActive();
    renderLegend();
  }
  function rememberForOffline(url, response) {
    if (!('caches' in window) || !response || !response.ok) return;
    caches.open(SHELL_CACHE).then((cache) => cache.put(url, response)).catch(() => {});
  }
  async function fetchJson(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    rememberForOffline(url, r.clone());
    return r.json();
  }
  async function prepareOffline() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const ready = navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' })
        .then(() => navigator.serviceWorker.ready);
      await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 4000))]);
    } catch (e) { /* la página sigue funcionando en línea */ }
  }
  async function loadData(first) {
    let fresh;
    try {
      fresh = await fetchJson('data/alertas.json');
    } catch (e) {
      if (first) {
        const banner = $('#banner');
        banner.hidden = false;
        banner.textContent = 'Todavía no hay datos publicados. Se generan en cada ejecución del workflow de GitHub Actions.';
        $('#updated').textContent = 'Sin datos';
        setSheetSummary(null);
        syncChromeVars();
      }
      return;
    }
    if (DATA && fresh.generado === DATA.generado) { renderHeader(); return; }
    DATA = fresh;
    indexData();
    if (first) {
      const [w, s, e, n] = DATA.vista;
      map.fitBounds([[s, w], [n, e]]);
    }
    renderFilterControls();
    renderData();
    renderAjustes();
  }
  function rerender() {
    renderFires();
    renderActive();
    renderLegend();
  }

  function locateUser(btn) {
    if (!navigator.geolocation) {
      toast('Este navegador no puede obtener la ubicación.');
      return;
    }
    btn.disabled = true;
    btn.classList.add('is-busy');
    toast('Buscando su ubicación…');
    navigator.geolocation.getCurrentPosition((pos) => {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      const ll = L.latLng(pos.coords.latitude, pos.coords.longitude);
      if (!locateUser.marker) {
        locateUser.accuracy = L.circle(ll, {
          radius: pos.coords.accuracy || 0, color: '#1565c0', weight: 1,
          fillColor: '#42a5f5', fillOpacity: 0.15, interactive: false,
        });
        locateUser.marker = L.circleMarker(ll, {
          radius: 8, color: '#0d47a1', weight: 3, fillColor: '#42a5f5', fillOpacity: 1, interactive: false,
        });
      } else {
        locateUser.marker.setLatLng(ll);
        locateUser.accuracy.setLatLng(ll);
        locateUser.accuracy.setRadius(pos.coords.accuracy || 0);
      }
      locateUser.accuracy.addTo(map);
      locateUser.marker.addTo(map);
      if (isPhone()) setSheet('collapsed');
      map.flyTo(ll, Math.max(map.getZoom(), 13), { duration: 0.8 });
      if (isPhone()) scheduleNudge(ll);
      toast('Ubicación mostrada en el mapa.');
    }, (err) => {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      toast({
        1: 'Permiso de ubicación denegado. Puede activarlo en los ajustes del navegador.',
        2: 'No se pudo obtener la ubicación.',
        3: 'La ubicación tardó demasiado. Inténtelo de nuevo.',
      }[err.code] || 'No se pudo obtener la ubicación.');
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  }
  function addLocateControl() {
    const ctrl = L.control({ position: 'topleft' });
    ctrl.onAdd = function () {
      const wrap = L.DomUtil.create('div', 'leaflet-bar leaflet-control locate-control');
      const btn = L.DomUtil.create('button', 'locate-btn', wrap);
      btn.type = 'button';
      btn.title = 'Mi ubicación';
      btn.setAttribute('aria-label', 'Mi ubicación');
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><path d="M12 2.5v3.2M12 18.3v3.2M2.5 12h3.2M18.3 12h3.2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
      L.DomEvent.disableClickPropagation(wrap);
      L.DomEvent.disableScrollPropagation(wrap);
      L.DomEvent.on(btn, 'click', (ev) => { L.DomEvent.stop(ev); locateUser(btn); });
      return wrap;
    };
    ctrl.addTo(map);
  }

  async function init() {
    placeChips();
    addLocateControl();
    setupSheet();
    setBase(prefs.base);
    renderBasemapControls();
    bindFilterEvents();
    bindAjustesEvents();
    map.on('popupopen', (ev) => bindVerifyRoot(ev.popup.getElement()));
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
    $('#menu-legend').addEventListener('click', () => {
      closeMenu();
      const legendEl = document.querySelector('.legend');
      if (legendEl) {
        legendEl.open = true;
        if (isPhone() && sheetSnap === 'full') setSheet('half');
      }
    });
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
    renderOverlayControls();
    await loadData(true);
    restack();
    selectTab(prefs.tab);
    if (isPhone()) setSheet('collapsed', false);
    setInterval(() => loadData(false), REFRESH_MS);
  }

  // Para pruebas automáticas (mismo formato y reglas que ajustes.py).
  window.ForestAlert = { toYaml, validateAjustes, AJ_DEFAULTS, rerender, map };
  init();
}());
