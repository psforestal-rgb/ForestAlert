/* ForestAlert · aviso de filtros guardados que ocultan focos: funciones sin DOM (se prueban en Node).
 *
 * Los filtros de la pestaña Incendios (período, confianza, FRP, niveles) y la capa «Incendios» de
 * la leyenda se guardan en el navegador de cada equipo. Si quedan puestos, el mapa puede mostrar
 * menos focos de los publicados sin que se note (en una pestaña nueva o de incógnito sí se ven).
 * Esta función calcula cuántas detecciones oculta lo guardado, comparando con lo que se vería con
 * los filtros por defecto (solo la confianza mínima de los ajustes), y redacta el aviso.
 * Se carga antes que app.js como window.ForestAlertFiltros. */
(function (root) {
  'use strict';

  const CONF_RANK = { low: 0, nominal: 1, high: 2 };
  const CONF_ES = { low: 'baja', nominal: 'nominal', high: 'alta', highest: 'máxima' };
  const LEVELS = ['PRIORITARIA', 'INTERMEDIA', 'BAJA'];
  // Prioridad de la zona en palabras (las mismas de site/mapa.js, LEVEL_LABEL y LEVEL_ZONE), para
  // que en el aviso no se confunda con la «confianza mínima» que puede ir al lado.
  const LEVEL_TEXT = { PRIORITARIA: 'alta (área prioritaria)', INTERMEDIA: 'media (dentro de ASP)', BAJA: 'baja (fuera de ASP)' };

  function hoursAgo(iso, now) {
    const t = Date.parse(iso);
    return Number.isNaN(t) ? 0 : (now - t) / 3600000;
  }

  // Misma regla que firePass de app.js, con los filtros dados.
  function passes(p, f, opts) {
    const lvl = opts.levelOf(p.area);
    if (lvl !== opts.noLevel && f.levels[lvl] === false) return false;
    if (f.period && hoursAgo(p.fecha, opts.now) > f.period) return false;
    if (p.conf && CONF_RANK[p.conf] !== undefined && CONF_RANK[p.conf] < CONF_RANK[f.conf]) return false;
    if (f.frp > 0 && (p.frp === null || p.frp === undefined || p.frp < f.frp)) return false;
    return true;
  }

  function periodText(h) {
    return h % 24 === 0 && h >= 48 ? `últimos ${h / 24} días` : `últimas ${h} h`;
  }

  /* points: detecciones publicadas ({ fecha, conf, frp, area }).
   * prefs: lo guardado en el equipo ({ firePeriod, fireConf, fireFrp, levels, capas }).
   * opts: { minConf (confianza mínima de los ajustes), levelOf(areaId), noLevel, now (ms) }.
   * Devuelve null si lo guardado no oculta nada; si no, { key, hidden, total, layerOff, reasons, text }. */
  function explainHiddenFires(points, prefs, opts) {
    if (!Array.isArray(points) || !points.length) return null;
    const minConf = CONF_RANK[opts.minConf] !== undefined ? opts.minConf : 'nominal';
    const layerOff = !!(prefs.capas && prefs.capas.incendios === false);
    const levels = prefs.levels || {};
    const current = {
      period: Number(prefs.firePeriod) || 0,
      conf: CONF_RANK[prefs.fireConf] !== undefined ? prefs.fireConf : minConf,
      frp: Number(prefs.fireFrp) || 0,
      levels,
    };
    const base = { period: 0, conf: minConf, frp: 0, levels: {} };
    let total = 0;
    let shown = 0;
    for (const p of points) {
      if (!passes(p, base, opts)) continue;
      total += 1;
      if (passes(p, current, opts)) shown += 1;
    }
    const hidden = total - shown;
    if (!total || (hidden <= 0 && !layerOff)) return null;

    const reasons = [];
    if (current.period) reasons.push(`período: ${periodText(current.period)}`);
    if (CONF_RANK[current.conf] > CONF_RANK[minConf]) reasons.push(`confianza mínima ${CONF_ES[current.conf]}`);
    if (current.frp > 0) reasons.push(`FRP mínimo ${current.frp} MW`);
    const off = LEVELS.filter((l) => levels[l] === false);
    if (off.length) reasons.push(`${off.length === 1 ? 'prioridad de zona apagada' : 'prioridades de zona apagadas'}: ${off.map((l) => LEVEL_TEXT[l] || l.toLowerCase()).join(', ')}`);

    const parts = [];
    if (layerOff) parts.push('La capa «Incendios» está apagada en la leyenda.');
    if (hidden > 0 && reasons.length) {
      parts.push(`Filtros guardados en este equipo ocultan ${hidden} de ${total} ${total === 1 ? 'detección' : 'detecciones'} (${reasons.join('; ')}).`);
    }
    if (!parts.length) return null;
    return { key: `${hidden}|${total}|${layerOff ? 1 : 0}|${reasons.join(',')}`, hidden, total, layerOff, reasons, text: parts.join(' ') };
  }

  const api = { explainHiddenFires, periodText, LEVEL_TEXT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertFiltros = api;
}(typeof self !== 'undefined' ? self : this));
