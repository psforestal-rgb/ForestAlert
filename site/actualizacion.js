/* ForestAlert · que el mapa abierto en el teléfono se ponga al día solo (funciones sin DOM, se
 * prueban en Node).
 *
 * Dos cosas pueden quedar viejas en un teléfono que deja la página abierta (o la app instalada en
 * segundo plano) durante horas o días:
 *
 * - La versión de la app. El navegador solo busca un sw.js nuevo al abrir la página desde cero; al
 *   volver a una pestaña que quedó en segundo plano no lo busca. Por eso la página pide revisar
 *   (registration.update) al volver a la vista y cada CHECK_MS mientras se ve. Cuando el worker
 *   nuevo toma el control, la página se recarga sola si acaba de abrirse o de volver a la vista
 *   (RECENT_SHOWN_MS) y no hay nada que se pierda (shouldAutoReload); si no, muestra «Hay una
 *   versión nueva» con el botón Actualizar y se recarga sola la próxima vez que vuelva a la vista
 *   con nada en curso. Antes de recargar guarda la vista del mapa y si la ubicación seguía el
 *   punto, y los repone al abrir (snapshot / readSnapshot).
 * - Los datos. Se vuelven a leer cada 10 minutos mientras la página está abierta (app.js), pero
 *   el navegador congela esos relojes en segundo plano: al volver a la vista se leen en el acto si
 *   la última lectura fue hace más de RESUME_DATA_MS. La cabecera dice la hora de los datos y avisa
 *   cuando tienen más de STALE_HOURS (staleNote): se generan cada hora.
 *
 * Se carga antes que app.js como window.ForestAlertActualizacion. */
(function (root) {
  'use strict';

  // Cada cuánto se pregunta por una versión nueva mientras la página está a la vista.
  const CHECK_MS = 30 * 60 * 1000;
  // Entre dos revisiones (al volver a la vista varias veces seguidas), como mínimo.
  const CHECK_MIN_MS = 60 * 1000;
  // Al volver a la vista, se leen los datos si la última lectura fue hace más de esto.
  const RESUME_DATA_MS = 60 * 1000;
  // Una versión nueva que toma el control hasta este tiempo después de abrir la página o de volver
  // a ella se aplica sola: la persona todavía no está haciendo nada.
  const RECENT_SHOWN_MS = 20 * 1000;
  // Los datos se generan cada hora (minuto 7, más unos minutos de ejecución): con más de dos horas
  // ya faltó al menos una actualización.
  const STALE_HOURS = 2;
  // La vista guardada antes de una recarga automática solo se repone si la página vuelve a abrir
  // en este tiempo (si no, se abre como siempre, en el área prioritaria).
  const SNAPSHOT_MS = 60 * 1000;
  const SNAPSHOT_KEY = 'forestalert.recarga.v1';

  // state: { navigating, modalOpen, typing, refreshing } (booleanos). Recargar cortaría la
  // navegación hacia un punto, una ventana abierta (formulario de verificación, compartir…), lo que
  // se está escribiendo o la espera del botón 🔄.
  function canReload(state) {
    const s = state || {};
    return !s.navigating && !s.modalOpen && !s.typing && !s.refreshing;
  }

  // ¿Se aplica sola la versión nueva que acaba de tomar el control?
  // { now, shownAt, hidden, ...state }: shownAt es cuándo se abrió la página o volvió a la vista.
  function shouldAutoReload(o) {
    if (!o || !canReload(o)) return false;
    if (o.hidden) return true; // nadie la está mirando: al volver ya estará al día
    return Number.isFinite(o.now) && Number.isFinite(o.shownAt) && o.now - o.shownAt >= 0
      && o.now - o.shownAt < RECENT_SHOWN_MS;
  }

  function shouldCheck(lastCheck, now) {
    return !Number.isFinite(lastCheck) || now - lastCheck >= CHECK_MIN_MS || now < lastCheck;
  }

  function shouldReloadData(lastLoad, now) {
    return !Number.isFinite(lastLoad) || now - lastLoad >= RESUME_DATA_MS || now < lastLoad;
  }

  // Aviso de datos atrasados (o null). ageH: horas desde la publicación de alertas.json.
  function staleNote(ageH, compact) {
    if (!Number.isFinite(ageH) || ageH <= STALE_HOURS) return null;
    const h = ageH < 48 ? `${Math.round(ageH)} h` : `${Math.round(ageH / 24)} días`;
    return compact
      ? `Datos de hace ${h}: la actualización de cada hora se atrasó. Toque 🔄 para pedir datos nuevos.`
      : `Los datos tienen ${h}: no llegó la actualización de cada hora. Toque 🔄 para pedir datos nuevos `
        + 'o revise las ejecuciones de GitHub Actions.';
  }

  function isStale(ageH) {
    return Number.isFinite(ageH) && ageH > STALE_HOURS;
  }

  // Lo que se repone tras una recarga automática: centro y zoom del mapa y modo de la ubicación.
  function snapshot(view, locMode, now) {
    const out = { t: now };
    if (view && Number.isFinite(view.lat) && Number.isFinite(view.lon) && Number.isFinite(view.zoom)) {
      out.lat = view.lat;
      out.lon = view.lon;
      out.zoom = view.zoom;
    }
    if (locMode === 'follow' || locMode === 'show') out.loc = locMode;
    return JSON.stringify(out);
  }

  function readSnapshot(text, now) {
    if (!text) return null;
    let o;
    try { o = JSON.parse(text); } catch (e) { return null; }
    if (!o || typeof o !== 'object' || !Number.isFinite(o.t)) return null;
    if (now - o.t < 0 || now - o.t > SNAPSHOT_MS) return null;
    const out = {};
    if (Number.isFinite(o.lat) && Number.isFinite(o.lon) && Number.isFinite(o.zoom)
      && Math.abs(o.lat) <= 90 && Math.abs(o.lon) <= 180 && o.zoom >= 0 && o.zoom <= 22) {
      out.view = { lat: o.lat, lon: o.lon, zoom: o.zoom };
    }
    if (o.loc === 'follow' || o.loc === 'show') out.loc = o.loc;
    return out;
  }

  const api = {
    CHECK_MS, CHECK_MIN_MS, RESUME_DATA_MS, RECENT_SHOWN_MS, STALE_HOURS, SNAPSHOT_MS, SNAPSHOT_KEY,
    canReload, shouldAutoReload, shouldCheck, shouldReloadData, staleNote, isStale, snapshot, readSnapshot,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertActualizacion = api;
}(typeof window !== 'undefined' ? window : globalThis));
