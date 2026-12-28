/* ForestAlert · ubicación del teléfono en el mapa (funciones sin DOM, se prueban en Node).
 *
 * La ubicación se enciende sola al abrir el mapa (la primera vez el navegador pide el permiso) y
 * sigue la posición mientras la página está abierta (watchPosition). Tiene tres modos:
 *   'off'    sin ubicación (permiso negado, navegador sin GPS o página sin https);
 *   'follow' muestra el punto y mueve el mapa para mantenerlo a la vista;
 *   'show'   muestra el punto pero no mueve el mapa (al abrir, o tras arrastrar el mapa).
 * El botón «Mi ubicación» solo centra: off → follow (vuelve a intentar); show → follow;
 * follow → follow (vuelve a centrar). No la apaga, porque debe verse siempre.
 * Arrastrar el mapa: follow → show. Permiso denegado: cualquier modo → off.
 *
 * Aquí están las transiciones, los textos de error en español, cuándo una posición es vieja y
 * cuándo conviene volver a ordenar las listas por distancia. Se carga antes que app.js como
 * window.ForestAlertUbicacion. */
(function (root) {
  'use strict';

  // Sin posición nueva en este tiempo, el punto se pinta gris y la ficha dice «sin posición reciente».
  const STALE_MS = 60 * 1000;
  // Las listas ordenadas por distancia se rehacen si la persona se movió esta distancia o pasó este
  // tiempo desde la última vez (rehacerlas en cada lectura del GPS, cada 1-2 s, gasta batería).
  const REFRESH_KM = 0.1;
  const REFRESH_MS = 2 * 60 * 1000;
  // Precisión (m) a partir de la cual se avisa: por encima de 1 km casi seguro no es el GPS.
  const ACC_MODERADA_M = 100;
  const ACC_BAJA_M = 1000;
  // Opciones de watchPosition: GPS (alta precisión), posiciones de hasta 10 s, 20 s por lectura.
  const WATCH_OPTIONS = { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 };

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Modo siguiente. evento: 'tap' (botón), 'drag' (la persona arrastró el mapa), 'denied' (sin
  // permiso), 'stop' (apagado por código). Un evento desconocido deja el modo como está.
  function nextMode(mode, evento) {
    const m = mode === 'follow' || mode === 'show' ? mode : 'off';
    if (evento === 'denied' || evento === 'stop') return 'off';
    if (evento === 'tap') return 'follow';
    if (evento === 'drag') return m === 'follow' ? 'show' : m;
    return m;
  }

  // Motivo por el que no se puede ni intentar: '' si se puede.
  // env: { secure: window.isSecureContext, hasGeo: 'geolocation' in navigator }.
  function unsupportedText(env) {
    const e = env || {};
    if (e.secure === false) {
      return 'La ubicación solo funciona si el mapa se abre con una dirección segura (https://), '
        + 'como la de GitHub Pages. Esta copia se abrió sin conexión segura y el navegador no da la posición.';
    }
    if (!e.hasGeo) return 'Este navegador no puede dar la ubicación del teléfono.';
    return '';
  }

  // Texto y si hay que apagar, según el código de GeolocationPositionError:
  // 1 PERMISSION_DENIED, 2 POSITION_UNAVAILABLE, 3 TIMEOUT. Con 2 y 3 watchPosition sigue
  // intentando, así que el modo no cambia.
  function errorInfo(code) {
    if (code === 1) {
      return {
        stop: true,
        texto: 'Permiso de ubicación denegado. Para activarlo en Chrome: toque el candado (o ⓘ) junto a la '
          + 'dirección › Permisos › Ubicación › Permitir, y vuelva a tocar el botón de ubicación.',
      };
    }
    if (code === 2) {
      return {
        stop: false,
        texto: 'El teléfono no da la posición: revise que la ubicación (GPS) del teléfono esté encendida. '
          + 'Se sigue intentando.',
      };
    }
    if (code === 3) {
      return {
        stop: false,
        texto: 'Aún sin señal GPS. Se sigue intentando; bajo el dosel o en cañones puede tardar varios minutos.',
      };
    }
    return { stop: false, texto: 'No se pudo obtener la ubicación. Se sigue intentando.' };
  }

  // '' con buena precisión; si no, una advertencia corta.
  function accuracyNote(acc) {
    if (typeof acc !== 'number' || !(acc > 0)) return '';
    if (acc > ACC_BAJA_M) return 'precisión baja: probablemente es la ubicación por red, no por GPS';
    if (acc > ACC_MODERADA_M) return 'precisión moderada';
    return '';
  }

  // «±12 m» o «±1,4 km».
  function accuracyText(acc) {
    if (typeof acc !== 'number' || !(acc > 0)) return 'precisión desconocida';
    if (acc < 1000) return `±${Math.round(acc)} m`;
    return `±${(Math.round(acc / 100) / 10).toFixed(1).replace('.', ',')} km`;
  }

  function isStale(t, now, limitMs) {
    if (typeof t !== 'number') return true;
    return now - t > (typeof limitMs === 'number' ? limitMs : STALE_MS);
  }

  // «hace 5 s», «hace 3 min», «hace 2 h».
  function ageText(t, now) {
    const s = Math.max(0, Math.round((now - t) / 1000));
    if (s < 60) return `hace ${s} s`;
    const min = Math.round(s / 60);
    if (min < 60) return `hace ${min} min`;
    return `hace ${Math.round(min / 60)} h`;
  }

  // ¿Rehacer las listas? prev y cur: { lat, lon, t }.
  function shouldRefreshLists(prev, cur) {
    if (!cur) return false;
    if (!prev) return true;
    if (haversineKm(prev.lat, prev.lon, cur.lat, cur.lon) >= REFRESH_KM) return true;
    return cur.t - prev.t >= REFRESH_MS;
  }

  // ¿Mover el mapa en modo 'follow'? Solo si el punto se aleja más de `px` del centro de la parte
  // visible (evita que el mapa tiemble con cada lectura del GPS). dx, dy en píxeles.
  function shouldPan(dx, dy, px) {
    const lim = typeof px === 'number' ? px : 40;
    return Math.hypot(dx, dy) > lim;
  }

  // «9.65431, -83.80122» (5 decimales ≈ 1 m).
  function latLonText(lat, lon) {
    return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  }

  const api = {
    STALE_MS, REFRESH_KM, REFRESH_MS, ACC_MODERADA_M, ACC_BAJA_M, WATCH_OPTIONS,
    nextMode, unsupportedText, errorInfo, accuracyNote, accuracyText, isStale, ageText,
    shouldRefreshLists, shouldPan, latLonText,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ForestAlertUbicacion = api;
}(typeof window !== 'undefined' ? window : globalThis));
