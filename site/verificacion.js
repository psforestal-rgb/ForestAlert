/* Verificación en campo de focos de calor.
   No hace nada visible si site/supabase-config.js sigue vacío.
   El identificador de cada alerta es firms|fecha UTC|lat 4 decimales|lon 4 decimales,
   para que el estado siga siendo el mismo cuando el mapa se regenera.

   Evidencia de campo: foto (reducida en el teléfono, sin EXIF), posición GPS con su
   precisión y hora de la observación. Cada verificación se guarda primero en el
   teléfono (IndexedDB) y luego se envía; sin conexión queda en cola y se envía sola. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof document !== 'undefined') {
    try {
      root.ForestAlertVerify = api.boot(root);
    } catch (err) {
      root.ForestAlertVerify = { enabled: false };
      if (typeof console !== 'undefined') console.error(err);
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var ESTADOS = { pendiente: 'Pendiente', en_proceso: 'En proceso', verificado: 'Verificado' };
  var RESULTADOS = {
    falsa_alarma: 'Falsa alarma',
    otro_fuego: 'Otro fuego',
    incendio_forestal: 'Incendio forestal',
  };
  var FILTER_KEY = 'forestalert.verificacion.v1';
  // Copias para trabajar sin conexión (la cuenta, los estados y la lista de funcionarios).
  var ACTOR_KEY = 'forestalert.verificacion.cuenta';
  var STATUS_KEY = 'forestalert.verificacion.estados';
  var FUNC_KEY = 'forestalert.verificacion.funcionarios';
  var BUCKET = 'verificacion-fotos';
  // 1600 px de lado mayor y JPEG 0,7 dejan una foto de campo legible en 200-600 KB.
  // El depósito admite hasta 2 MiB (2 097 152 bytes); se deja margen.
  var FOTO = { maxEdge: 1600, quality: 0.7, minQuality: 0.5, maxBytes: 2000000 };
  // GPS: se espera hasta 20 s y se queda la mejor lectura; con ±15 m o menos se para antes.
  var GPS = { goodM: 15, weakM: 100, waitMs: 20000, farM: 2000 };
  var OBS_PAST_DAYS = 30; // igual que el servidor
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  var FOTO_PATH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|webp)$/;

  function alertId(fecha, lat, lon) {
    var raw = String(fecha || '');
    var day = /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : 'sin-fecha';
    return 'firms|' + day + '|' + round4(lat) + '|' + round4(lon);
  }

  function round4(n) {
    var x = Number(n);
    if (!Number.isFinite(x)) return 'nan';
    return x.toFixed(4);
  }

  function isConfigured(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    var url = String(cfg.url || '').trim();
    var key = String(cfg.anonKey || '').trim();
    if (!url || !key) return false;
    if (/tu-proyecto|your-project|example\.supabase|reemplace|placeholder/i.test(url)) return false;
    if (/tu_clave|tu-clave|your-anon|anon-key|reemplace|placeholder/i.test(key)) return false;
    var parsed;
    try { parsed = new URL(url); } catch (e) { return false; }
    var host = parsed.hostname;
    var local = host === 'localhost' || host === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return false;
    if (key.length < 20) return false;
    return true;
  }

  function decideMode(cfg, search) {
    if (isConfigured(cfg)) return 'supabase';
    var q = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    if (q.get('verificacion') === 'demo') return 'demo';
    return 'off';
  }

  function bucketOf(status) {
    if (!status || status.estado !== 'verificado') return 'main';
    if (status.resultado === 'falsa_alarma') return 'falsa';
    if (status.resultado === 'otro_fuego') return 'otro';
    return 'main';
  }

  function passesFilterOf(status, filter) {
    var estado = status && status.estado ? status.estado : 'pendiente';
    var f = filter || {};
    if (estado === 'verificado') {
      if (!status || status.resultado !== 'incendio_forestal') return false;
      return f.verificado !== false;
    }
    return f[estado] !== false;
  }

  function markerOptionsOf(status, bucketName) {
    if (bucketName === 'falsa') {
      return { color: '#37474f', weight: 1.5, fillColor: '#90a4ae', fillOpacity: 0.95 };
    }
    if (bucketName === 'otro') {
      return { color: '#3e2723', weight: 1.5, fillColor: '#8d6e63', fillOpacity: 0.95 };
    }
    var estado = status && status.estado ? status.estado : 'pendiente';
    if (estado === 'en_proceso') return { color: '#1565c0', weight: 3 };
    if (estado === 'verificado') return { color: '#1b6e45', weight: 3 };
    return null;
  }

  function normalizeWrite(actor, prev, input, profiles) {
    if (!actor || (actor.rol !== 'coordinador' && actor.rol !== 'funcionario')) {
      throw new Error('No tiene permiso para cambiar el estado.');
    }
    var estado = input.estado;
    var resultado = input.resultado || null;
    var asignado = input.asignado_a || null;
    var nota = input.nota == null ? null : String(input.nota).trim();
    if (nota === '') nota = null;
    if (nota && nota.length > 500) throw new Error('La nota admite hasta 500 caracteres.');

    if (estado === 'pendiente') {
      resultado = null;
      asignado = null;
    } else if (estado === 'en_proceso') {
      resultado = null;
      if (!asignado) throw new Error('En proceso requiere un funcionario asignado.');
    } else if (estado === 'verificado') {
      if (!RESULTADOS[resultado]) throw new Error('Resultado de verificación no válido.');
    } else {
      throw new Error('Estado no válido.');
    }

    if (asignado) {
      var who = profiles && profiles.get(asignado);
      if (!who || who.rol !== 'funcionario') throw new Error('Solo se puede asignar a un funcionario.');
    }

    if (actor.rol === 'funcionario') {
      if (!prev || prev.asignado_a !== actor.id) {
        throw new Error('Solo puede verificar alertas asignadas a usted.');
      }
      if (estado !== 'verificado' || asignado !== actor.id) {
        throw new Error('Solo puede verificar alertas asignadas a usted.');
      }
    }
    return { estado: estado, resultado: resultado, asignado_a: asignado, nota: nota };
  }

  // ------------------------------------------------------- evidencia de campo
  // Tamaño final de la foto: el lado mayor no pasa de maxEdge y nunca se agranda.
  function scaleDims(w, h, maxEdge) {
    var W = Number(w);
    var H = Number(h);
    if (!(W > 0) || !(H > 0)) throw new Error('No se pudo leer el tamaño de la foto.');
    var k = Math.min(1, Number(maxEdge) / Math.max(W, H));
    return { w: Math.max(1, Math.round(W * k)), h: Math.max(1, Math.round(H * k)) };
  }

  // UUID v4 para cada observación (RFC 4122). Sirve para que un reenvío no la duplique.
  function newClienteId(cryptoObj) {
    var c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16);
    if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (var i = 0; i < 16; i += 1) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var hex = Array.prototype.map.call(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  // La foto va en la carpeta de quien la sube (lo exige el almacenamiento).
  function fotoPath(uid, clienteId, mime) {
    if (!UUID_RE.test(String(uid || '')) || !UUID_RE.test(String(clienteId || ''))) {
      throw new Error('No se pudo preparar la foto: identificador no válido.');
    }
    return uid + '/' + clienteId + (mime === 'image/webp' ? '.webp' : '.jpg');
  }

  // Distancia en metros sobre la esfera (haversine, radio medio 6 371 008,8 m).
  function distanceM(lat1, lon1, lat2, lon2) {
    var R = 6371008.8;
    var rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad;
    var dLon = (lon2 - lon1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
      + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function fmtMeters(m) {
    var x = Number(m);
    if (!Number.isFinite(x)) return 's/d';
    if (x < 100) return Math.round(x) + ' m';
    if (x < 1000) return (Math.round(x / 10) * 10) + ' m';
    return (x / 1000).toFixed(1).replace('.', ',') + ' km';
  }

  function checkTime(value, now, message) {
    var t = Date.parse(value);
    if (!Number.isFinite(t) || t > now + 10 * 60000 || t < now - OBS_PAST_DAYS * 86400000) {
      throw new Error(message);
    }
    return new Date(t).toISOString();
  }

  // Mismas reglas que el servidor (validar_observacion y la restricción del GPS).
  function normalizeObs(obs, nowMs) {
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    var o = obs || {};
    if (!UUID_RE.test(String(o.cliente_id || ''))) throw new Error('Falta el identificador de la observación.');
    var out = {
      cliente_id: o.cliente_id,
      observado_en: checkTime(o.observado_en, now,
        'La hora de la observación no es válida (futura o de hace más de ' + OBS_PAST_DAYS + ' días).'),
      foto_path: o.foto_path || null,
      lat: null,
      lon: null,
      precision_m: null,
      gps_en: null,
    };
    var hasGps = o.lat != null || o.lon != null || o.precision_m != null || o.gps_en != null;
    if (hasGps) {
      var lat = Number(o.lat);
      var lon = Number(o.lon);
      var acc = Number(o.precision_m);
      if (o.lat == null || o.lon == null || !(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) {
        throw new Error('La posición GPS no es válida.');
      }
      if (o.precision_m == null || !(acc >= 0 && acc <= 50000)) throw new Error('La precisión del GPS no es válida.');
      out.lat = Math.round(lat * 1e7) / 1e7;
      out.lon = Math.round(lon * 1e7) / 1e7;
      out.precision_m = Math.round(acc * 10) / 10;
      out.gps_en = checkTime(o.gps_en, now,
        'La hora de la posición GPS no es válida (futura o de hace más de ' + OBS_PAST_DAYS + ' días).');
    }
    if (out.foto_path && !FOTO_PATH_RE.test(out.foto_path)) throw new Error('La ruta de la foto no es válida.');
    return out;
  }

  function errText(err) {
    if (!err) return '';
    var parts = [err.message, err.error_description, err.details, err.hint, err.name, err.error];
    if (err.originalError) parts.push(err.originalError.message, err.originalError.name);
    return parts.filter(function (x) { return typeof x === 'string' && x; }).join(' ');
  }

  // 'red': se reintenta solo; 'sesion': hay que volver a entrar; 'rechazo': el servidor dijo que no.
  function classifyError(err, online) {
    if (online === false) return 'red';
    var msg = errText(err);
    var status = Number(err && (err.status != null ? err.status : err.statusCode));
    if (/failed to fetch|networkerror|network request failed|\bload failed|fetch failed|timed? ?out|aborted|err_internet|err_network|err_connection/i.test(msg)) {
      return 'red';
    }
    if (status >= 500 || status === 408 || status === 429) return 'red';
    if (status === 401 || (err && (err.code === 'PGRST301' || err.code === 'PGRST303'))
        || /jwt expired|token is expired|refresh token|auth session missing|not authenticated|entre para/i.test(msg)) {
      return 'sesion';
    }
    return 'rechazo';
  }

  // Estados que ve esta persona: los del servidor más sus verificaciones aún sin enviar.
  function overlayStatuses(serverMap, items, actorId) {
    var out = new Map(serverMap || []);
    if (!actorId) return out;
    (items || []).slice().sort(function (a, b) { return String(a.creado).localeCompare(String(b.creado)); })
      .forEach(function (it) {
        if (!it || it.actor_id !== actorId || it.estado_envio === 'rechazado' || !it.input) return;
        var prev = out.get(it.alert_id) || {};
        var who = null;
        if (it.input.asignado_a && it.input.asignado_a === prev.asignado_a) who = prev.asignado_nombre || null;
        else if (it.input.asignado_a && it.input.asignado_a === it.actor_id) who = it.actor_nombre || null;
        out.set(it.alert_id, {
          alert_id: it.alert_id,
          estado: it.input.estado,
          resultado: it.input.resultado || null,
          asignado_a: it.input.asignado_a || null,
          asignado_nombre: who,
          nota: it.input.nota || null,
          updated_at: it.creado,
          sin_enviar: true,
        });
      });
    return out;
  }

  function summarizeQueue(items, actorId) {
    var s = { total: 0, espera: 0, sesion: 0, rechazadas: 0, otras: 0 };
    (items || []).forEach(function (it) {
      s.total += 1;
      if (it.actor_id !== actorId) { s.otras += 1; return; }
      if (it.estado_envio === 'rechazado') s.rechazadas += 1;
      else if (it.estado_envio === 'sesion') s.sesion += 1;
      else s.espera += 1;
    });
    return s;
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function describeItem(it) {
    var i = it && it.input ? it.input : {};
    var que = i.estado === 'verificado' && RESULTADOS[i.resultado] ? RESULTADOS[i.resultado] : (ESTADOS[i.estado] || i.estado || '');
    var extra = [];
    if (it && (it.foto || it.foto_path)) extra.push('con foto');
    if (it && it.obs && it.obs.lat != null) extra.push('con GPS ±' + fmtMeters(it.obs.precision_m));
    return que + (extra.length ? ' · ' + extra.join(' y ') : '');
  }

  function publicProfile(p) {
    if (!p) return null;
    return { id: p.id, email: p.email, nombre: p.nombre, rol: p.rol };
  }

  function createStore(users) {
    var profiles = new Map();
    var statuses = new Map();
    var history = [];
    var observations = [];
    var fotos = new Map();
    var sessionId = null;
    var seq = 1;
    (users || []).forEach(function (u) {
      profiles.set(u.id, {
        id: u.id, email: String(u.email).toLowerCase(), nombre: u.nombre,
        rol: u.rol, password: u.password,
      });
    });

    function actor() {
      return sessionId ? profiles.get(sessionId) || null : null;
    }
    function profileMap() {
      var m = new Map();
      profiles.forEach(function (p) { m.set(p.id, p); });
      return m;
    }
    function save(input) {
      var a = actor();
      var prev = statuses.get(input.alert_id) || null;
      var norm = normalizeWrite(a, prev, input, profileMap());
      var who = norm.asignado_a ? profiles.get(norm.asignado_a) : null;
      var row = {
        alert_id: input.alert_id,
        estado: norm.estado,
        resultado: norm.resultado,
        asignado_a: norm.asignado_a,
        asignado_nombre: who ? who.nombre : null,
        nota: norm.nota,
        updated_at: new Date().toISOString(),
        updated_by: a.id,
      };
      var same = prev && prev.estado === row.estado && prev.resultado === row.resultado
        && prev.asignado_a === row.asignado_a && prev.nota === row.nota;
      statuses.set(row.alert_id, row);
      if (!same) {
        history.push({
          id: seq++, alert_id: row.alert_id, estado: row.estado, resultado: row.resultado,
          asignado_a: row.asignado_a, asignado_nombre: row.asignado_nombre,
          actor_id: a.id, actor_nombre: a.nombre, actor_rol: a.rol, nota: row.nota,
          creado_en: new Date(Date.now() + history.length).toISOString(),
        });
      }
      return row;
    }

    return {
      signIn: function (email, password) {
        var found = null;
        profiles.forEach(function (p) {
          if (p.email === String(email || '').toLowerCase().trim() && p.password === password) found = p;
        });
        if (!found) throw new Error('Correo o contraseña incorrectos.');
        sessionId = found.id;
        return publicProfile(found);
      },
      signOut: function () { sessionId = null; },
      current: function () { return publicProfile(actor()); },
      profileByEmail: function (email) {
        var found = null;
        profiles.forEach(function (p) {
          if (p.email === String(email).toLowerCase()) found = p;
        });
        return found ? publicProfile(found) : null;
      },
      updateNombre: function (nombre) {
        var a = actor();
        if (!a) throw new Error('Entre para cambiar su nombre.');
        var limpio = String(nombre || '').trim();
        if (!limpio || limpio.length > 80) throw new Error('El nombre admite hasta 80 caracteres.');
        a.nombre = limpio;
        return publicProfile(a);
      },
      listFuncionarios: function () {
        var a = actor();
        if (!a || a.rol !== 'coordinador') return [];
        var out = [];
        profiles.forEach(function (p) { if (p.rol === 'funcionario') out.push(publicProfile(p)); });
        out.sort(function (x, y) { return String(x.nombre).localeCompare(String(y.nombre), 'es'); });
        return out;
      },
      invite: function (email, rol) {
        var a = actor();
        if (!a || a.rol !== 'coordinador') throw new Error('Solo un coordinador puede preparar cuentas.');
        var v = String(email || '').toLowerCase().trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) throw new Error('Escriba un correo válido.');
        if (rol !== 'coordinador' && rol !== 'funcionario') throw new Error('El rol debe ser coordinador o funcionario.');
        var coords = 0;
        profiles.forEach(function (p) { if (p.rol === 'coordinador') coords += 1; });
        var existing = null;
        profiles.forEach(function (p) { if (p.email === v) existing = p; });
        if (existing && existing.rol === 'coordinador' && rol !== 'coordinador' && coords <= 1) {
          throw new Error('Tiene que quedar al menos un coordinador.');
        }
        if (existing) existing.rol = rol;
        else {
          var id = newClienteId();
          profiles.set(id, { id: id, email: v, nombre: v.split('@')[0], rol: rol, password: 'demo' });
        }
        return 'Listo: ' + v + ' queda como ' + rol;
      },
      save: save,
      // Como el almacenamiento: solo cuentas con rol y en su carpeta; no se sobrescribe.
      putFoto: function (path, blob, url) {
        var a = actor();
        if (!a || !a.rol) throw new Error('new row violates row-level security policy');
        if (String(path).split('/')[0] !== a.id) throw new Error('new row violates row-level security policy');
        if (!fotos.has(path)) fotos.set(path, url || null);
        return path;
      },
      dropFoto: function (path) {
        if (observations.some(function (o) { return o.foto_path === path; })) return false;
        return fotos.delete(path);
      },
      // Como registrar_verificacion: estado y observación juntos; un reenvío no duplica.
      saveField: function (input, obs) {
        var a = actor();
        if (!a) throw new Error('Entre para guardar la verificación');
        var o = normalizeObs(obs, Date.now());
        if (o.foto_path) {
          if (o.foto_path.split('/')[0] !== a.id) throw new Error('La foto debe estar en la carpeta de quien la sube');
          if (!fotos.has(o.foto_path)) throw new Error('La foto no está en el almacenamiento: vuelva a enviarla');
        }
        var row = save(input);
        var dup = observations.some(function (x) { return x.cliente_id === o.cliente_id; });
        if (!dup) {
          observations.push(Object.assign({}, o, {
            alert_id: row.alert_id, actor_id: a.id, actor_nombre: a.nombre,
            estado: row.estado, resultado: row.resultado, creado_en: new Date().toISOString(),
          }));
        }
        return row;
      },
      observationsFor: function (id) {
        var a = actor();
        if (!a || !a.rol) return [];
        return observations.filter(function (o) { return o.alert_id === id; })
          .sort(function (x, y) { return x.observado_en < y.observado_en ? 1 : -1; })
          .map(function (o) { return Object.assign({}, o, { foto_url: o.foto_path ? fotos.get(o.foto_path) || null : null }); });
      },
      rows: function () { return Array.from(statuses.values()); },
      historyFor: function (id) {
        return history.filter(function (h) { return h.alert_id === id; })
          .sort(function (a, b) {
            if (a.creado_en === b.creado_en) return b.id - a.id;
            return a.creado_en < b.creado_en ? 1 : -1;
          });
      },
    };
  }

  function demoUsers() {
    return [
      { id: '11111111-1111-4111-8111-111111111111', email: 'ana@forestalert.local', nombre: 'Ana', rol: 'coordinador', password: 'demo' },
      { id: '22222222-2222-4222-8222-222222222222', email: 'luis@forestalert.local', nombre: 'Luis', rol: 'funcionario', password: 'demo' },
      { id: '33333333-3333-4333-8333-333333333333', email: 'maria@forestalert.local', nombre: 'María', rol: 'funcionario', password: 'demo' },
    ];
  }

  function seedDemo(store, points) {
    var ana = store.profileByEmail('ana@forestalert.local');
    var luis = store.profileByEmail('luis@forestalert.local');
    var ids = points.map(function (p) { return p.id; });
    store.signIn(ana.email, 'demo');
    [0, 1, 2, 3].forEach(function (i) {
      if (!ids[i]) return;
      var notas = [
        'Revisar por la mañana, cerca del lindero.',
        'Posible frente en el borde del bosque.',
        'Podría ser un techo.',
        'Humo en un potrero.',
      ];
      store.save({ alert_id: ids[i], estado: 'en_proceso', asignado_a: luis.id, nota: notas[i] });
    });
    store.signIn(luis.email, 'demo');
    if (ids[1]) store.save({ alert_id: ids[1], estado: 'verificado', resultado: 'incendio_forestal', asignado_a: luis.id, nota: 'Incendio forestal confirmado. Sigue activo.' });
    if (ids[2]) store.save({ alert_id: ids[2], estado: 'verificado', resultado: 'falsa_alarma', asignado_a: luis.id, nota: 'Reflejo en un techo metálico. No hay fuego.' });
    if (ids[3]) store.save({ alert_id: ids[3], estado: 'verificado', resultado: 'otro_fuego', asignado_a: luis.id, nota: 'Quema agrícola controlada, con permiso.' });
    store.signOut();
  }

  // ------------------------------------------------------------- cola local
  // Sin IndexedDB (navegación privada de algunos navegadores) la cola vive en memoria:
  // se avisa, porque al cerrar la página se perdería.
  function memoryQueue() {
    var m = new Map();
    return {
      persistent: false,
      all: function () { return Promise.resolve(Array.from(m.values())); },
      put: function (item) { m.set(item.cliente_id, item); return Promise.resolve(); },
      remove: function (id) { m.delete(id); return Promise.resolve(); },
    };
  }

  function idbQueue(idb) {
    var dbp = null;
    function open() {
      if (!dbp) {
        dbp = new Promise(function (resolve, reject) {
          var req = idb.open('forestalert-verificacion', 1);
          req.onupgradeneeded = function () {
            var db = req.result;
            if (!db.objectStoreNames.contains('cola')) db.createObjectStore('cola', { keyPath: 'cliente_id' });
          };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error || new Error('IndexedDB no disponible')); };
        });
      }
      return dbp;
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction('cola', mode);
          var req = fn(tx.objectStore('cola'));
          tx.oncomplete = function () { resolve(req ? req.result : undefined); };
          tx.onerror = function () { reject(tx.error); };
          tx.onabort = function () { reject(tx.error || new Error('Se canceló la escritura en el teléfono.')); };
        });
      });
    }
    return {
      persistent: true,
      ready: open,
      all: function () { return run('readonly', function (st) { return st.getAll(); }).then(function (r) { return r || []; }); },
      put: function (item) { return run('readwrite', function (st) { return st.put(item); }); },
      remove: function (id) { return run('readwrite', function (st) { return st.delete(id); }); },
    };
  }

  function createQueue(win) {
    var mem = memoryQueue();
    var idb = null;
    try { if (win && win.indexedDB) idb = idbQueue(win.indexedDB); } catch (e) { idb = null; }
    if (!idb) return mem;
    var q = { persistent: true };
    var target = idb.ready().then(function () { return idb; }, function () { q.persistent = false; return mem; });
    ['all', 'put', 'remove'].forEach(function (k) {
      q[k] = function (arg) { return target.then(function (t) { return t[k](arg); }); };
    });
    return q;
  }

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC[c]; });
  }

  function badgeHtml(status) {
    var estado = status && status.estado ? status.estado : 'pendiente';
    var pend = status && status.sin_enviar ? ' <span class="v-badge sin-enviar">sin enviar</span>' : '';
    if (estado === 'verificado' && status.resultado && RESULTADOS[status.resultado]) {
      return '<span class="v-badge ' + esc(status.resultado) + '">' + esc(RESULTADOS[status.resultado]) + '</span>' + pend;
    }
    return '<span class="v-badge ' + esc(estado) + '">' + esc(ESTADOS[estado] || estado) + '</span>' + pend;
  }

  function humanError(err) {
    var msg = errText(err) || String(err || '');
    if (/invalid login credentials/i.test(msg)) return 'Correo o contraseña incorrectos.';
    if (/email not confirmed/i.test(msg)) return 'Falta confirmar el correo. Revise su bandeja o pida un enlace.';
    if (/user already registered/i.test(msg)) return 'Ya existe una cuenta con ese correo. Entre o pida un enlace.';
    if (/rate limit|too many/i.test(msg)) return 'Demasiados intentos. Espere un momento.';
    if (/failed to fetch|networkerror|network request failed|\bload failed|fetch failed|err_internet|err_network|err_connection/i.test(msg)) {
      return 'No hay conexión con Supabase. El mapa sigue disponible.';
    }
    if (/PGRST202|could not find the function|registrar_verificacion|PGRST205|alert_observacion.*(does not exist|not find)/i.test(msg)) {
      return 'Falta aplicar en Supabase la migración 20261204150000_verificacion_campo.sql (SETUP-SUPABASE.md, paso 2).';
    }
    if (/payload too large|maximum allowed size|exceeded/i.test(msg)) return 'La foto pesa demasiado (máximo 2 MB).';
    if (/mime type|invalid_mime/i.test(msg)) return 'Formato de foto no admitido: solo JPEG o WebP.';
    if (/bucket not found/i.test(msg)) return 'Falta el depósito de fotos en Supabase (SETUP-SUPABASE.md, paso 2).';
    if (/row-level security|permission denied|42501|PGRST116|0 rows|unauthorized/i.test(msg)) return 'No puede modificar esta alerta.';
    if (/jwt expired|token is expired|refresh token|auth session missing/i.test(msg)) return 'La sesión caducó: entre de nuevo a su cuenta.';
    if (/jwt|apikey|api key|service_role/i.test(msg)) return 'Supabase rechazó la petición: revise la clave anónima de supabase-config.js.';
    if (/solo puede|solo se puede|en proceso requiere|resultado de verificación|nota admite|estado no válido|correo válido|al menos un coordinador|no tiene permiso|preparar cuentas|nombre admite|rol debe ser|entre para|carpeta de quien|no está en el almacenamiento|hora de la observación|hora de la posición|identificador de la observación|alerta no tiene estado|posición gps|precisión del gps|ruta de la foto/i.test(msg)) {
      return msg.replace(/^.*ERROR:\s*/, '').replace(/\s+$/, '');
    }
    return 'No se pudo completar: ' + msg.slice(0, 240);
  }

  function fmtWhen(iso) {
    if (!iso) return '';
    try {
      return new Intl.DateTimeFormat('es-CR', {
        timeZone: 'America/Costa_Rica', dateStyle: 'medium', timeStyle: 'short',
      }).format(new Date(iso));
    } catch (e) {
      return String(iso);
    }
  }

  function loadFilter() {
    try {
      var v = JSON.parse(localStorage.getItem(FILTER_KEY) || '{}');
      return {
        pendiente: v.pendiente !== false,
        en_proceso: v.en_proceso !== false,
        verificado: v.verificado !== false,
      };
    } catch (e) {
      return { pendiente: true, en_proceso: true, verificado: true };
    }
  }

  function cacheGet(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
  }
  function cacheSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* lleno o privado */ }
  }
  function cacheDel(key) {
    try { localStorage.removeItem(key); } catch (e) { /* privado */ }
  }
  function isOnline() {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  // ------------------------------------------------------ foto y GPS (navegador)
  function decodeImage(file) {
    function viaImg() {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, release: function () { URL.revokeObjectURL(url); } });
        };
        img.onerror = function () {
          URL.revokeObjectURL(url);
          reject(new Error('No se pudo leer la foto: formato no compatible con este navegador.'));
        };
        img.src = url;
      });
    }
    if (typeof createImageBitmap !== 'function') return viaImg();
    // 'from-image' endereza la foto según su EXIF antes de que el lienzo lo descarte.
    return createImageBitmap(file, { imageOrientation: 'from-image' })
      .catch(function () { return createImageBitmap(file); })
      .then(function (bmp) {
        return { source: bmp, width: bmp.width, height: bmp.height, release: function () { if (bmp.close) bmp.close(); } };
      }, viaImg);
  }

  function canvasBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) {
        if (b) resolve(b); else reject(new Error('No se pudo preparar la foto.'));
      }, type, quality);
    });
  }

  // Reduce la foto y la vuelve a codificar en JPEG: el lienzo no copia el EXIF
  // (ni la posición GPS ni el modelo del teléfono que traiga el archivo original).
  async function compressPhoto(file) {
    if (!file || !/^image\//.test(file.type || 'image/')) throw new Error('Elija una imagen.');
    var img = await decodeImage(file);
    try {
      var edges = [FOTO.maxEdge, 1280, 1024];
      for (var e = 0; e < edges.length; e += 1) {
        var d = scaleDims(img.width, img.height, edges[e]);
        var canvas = document.createElement('canvas');
        canvas.width = d.w;
        canvas.height = d.h;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff'; // las PNG con transparencia no quedan negras en JPEG
        ctx.fillRect(0, 0, d.w, d.h);
        ctx.drawImage(img.source, 0, 0, d.w, d.h);
        for (var q = FOTO.quality; q >= FOTO.minQuality - 1e-9; q -= 0.1) {
          var blob = await canvasBlob(canvas, 'image/jpeg', Math.round(q * 10) / 10);
          if (blob.size <= FOTO.maxBytes) return { blob: blob, w: d.w, h: d.h };
        }
      }
      throw new Error('La foto sigue pesando más de 2 MB después de reducirla.');
    } finally {
      img.release();
    }
  }

  // Lee el GPS durante unos segundos y se queda con la lectura más precisa.
  function measurePosition(onProgress) {
    return new Promise(function (resolve, reject) {
      var geo = typeof navigator !== 'undefined' ? navigator.geolocation : null;
      if (!geo) { reject(new Error('Este navegador no puede obtener la posición.')); return; }
      var best = null;
      var done = false;
      var watchId = null;
      var timer = null;
      function finish(error) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (watchId !== null) geo.clearWatch(watchId);
        if (best) {
          resolve({
            lat: best.coords.latitude,
            lon: best.coords.longitude,
            precision_m: best.coords.accuracy,
            gps_en: new Date(best.timestamp || Date.now()).toISOString(),
          });
        } else {
          reject(error || new Error('No se obtuvo la posición. Pruebe en un claro, con el cielo a la vista.'));
        }
      }
      timer = setTimeout(function () { finish(); }, GPS.waitMs);
      watchId = geo.watchPosition(function (pos) {
        if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos;
        if (onProgress) onProgress(best.coords.accuracy);
        if (best.coords.accuracy <= GPS.goodM) finish();
      }, function (err) {
        if (err && err.code === 1) {
          finish(new Error('Permiso de ubicación denegado. Actívelo en los ajustes del navegador.'));
        }
        // Otros errores (sin señal, tiempo agotado): se sigue esperando hasta el límite.
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: GPS.waitMs });
    });
  }

  function boot(window) {
    var ctrl = {
      enabled: false,
      mode: 'off',
      actor: null,
      actorOffline: false,
      statuses: new Map(),
      view: new Map(),
      points: [],
      funcionarios: [],
      filter: loadFilter(),
      seeded: false,
      alertId: alertId,
      queue: null,
      queueItems: [],
      inflight: new Set(),
    };
    // Lo que se está llenando en el formulario de una alerta (foto y GPS).
    var draft = { id: null, foto: null, fotoUrl: null, fotoInfo: '', gps: null, measuring: false };
    var bannerParts = {};

    function statusOf(id) {
      return ctrl.view.get(id) || {
        alert_id: id, estado: 'pendiente', resultado: null, asignado_a: null, asignado_nombre: null, nota: null,
      };
    }
    function rebuildView() {
      ctrl.view = overlayStatuses(ctrl.statuses, ctrl.queueItems, ctrl.actor ? ctrl.actor.id : null);
    }
    function setServerStatuses(map) {
      ctrl.statuses = map;
      rebuildView();
    }
    ctrl.bucket = function (id) { return bucketOf(ctrl.view.get(id)); };
    ctrl.passesFilter = function (id) { return passesFilterOf(ctrl.view.get(id), ctrl.filter); };
    ctrl.markerOptions = function (id, bucketName) { return markerOptionsOf(ctrl.view.get(id), bucketName); };
    ctrl.legendHtml = function () {
      return '<b>Estado de verificación</b>'
        + '<div><span class="swatch dot" style="background:#e8590c;box-shadow:0 0 0 2px #3e1f00"></span>Pendiente</div>'
        + '<div><span class="swatch dot" style="background:#e8590c;box-shadow:0 0 0 2px #1565c0"></span>En proceso</div>'
        + '<div><span class="swatch dot" style="background:#e8590c;box-shadow:0 0 0 2px #1b6e45"></span>Incendio forestal</div>';
    };
    ctrl.layerName = function (key) {
      var bucket = key === 'falsas_alarmas' ? 'falsa' : 'otro';
      var n = 0;
      var seen = new Set();
      ctrl.points.forEach(function (p) {
        if (seen.has(p.id)) return;
        seen.add(p.id);
        if (ctrl.bucket(p.id) === bucket) n += 1;
      });
      return (key === 'falsas_alarmas' ? 'Falsas alarmas' : 'Otros fuegos') + ' (' + n + ')';
    };
    ctrl.popupHtml = function (id) {
      var s = statusOf(id);
      var who = s.asignado_nombre ? '<p>Asignada a ' + esc(s.asignado_nombre) + '</p>' : '';
      var note = s.nota ? '<p class="hint">' + esc(s.nota) + '</p>' : '';
      return '<div class="v-pop">' + badgeHtml(s) + who + note
        + '<p><button type="button" class="v-btn" data-fa-open="' + esc(id) + '">Ver estado</button></p></div>';
    };
    ctrl.summaryHtml = function (ids) {
      var uniq = [];
      var seen = new Set();
      (ids || []).forEach(function (id) {
        if (!seen.has(id)) { seen.add(id); uniq.push(id); }
      });
      if (!uniq.length) return '';
      if (uniq.length === 1) {
        var s = statusOf(uniq[0]);
        var who = s.asignado_nombre ? '<span>asignada a ' + esc(s.asignado_nombre) + '</span>' : '';
        return '<p class="v-sum">' + badgeHtml(s) + who
          + '<button type="button" class="v-touch" data-fa-open="' + esc(uniq[0]) + '">Ver estado</button></p>';
      }
      return '<p class="v-sum">Varios puntos en este foco. Elija uno en el mapa para ver su estado.</p>';
    };
    ctrl.notePoints = function (puntos) {
      var list = [];
      var seen = new Set();
      (puntos || []).forEach(function (p) {
        var id = alertId(p.fecha, p.lat, p.lon);
        if (seen.has(id)) return;
        seen.add(id);
        list.push({ id: id, lat: p.lat, lon: p.lon, fecha: p.fecha, frp: p.frp });
      });
      ctrl.points = list;
      if (ctrl.mode === 'demo' && !ctrl.seeded && list.length) {
        try {
          seedDemo(ctrl.backend.store, list);
          ctrl.seeded = true;
        } catch (e) { /* se reintenta en el siguiente dibujo */ }
      }
      if (ctrl.mode === 'demo' && ctrl.backend) {
        setServerStatuses(new Map(ctrl.backend.store.rows().map(function (r) { return [r.alert_id, r]; })));
      }
    };
    ctrl.open = function (id) { openAlert(id); };

    function rerenderMap() {
      var fa = window.ForestAlert;
      if (fa && typeof fa.rerender === 'function') fa.rerender();
    }
    function paintAuth() {
      rebuildView();
      var label = ctrl.actor ? (ctrl.actor.nombre || 'Cuenta') : 'Entrar';
      ['auth-btn', 'menu-auth'].forEach(function (id) {
        var btn = document.getElementById(id);
        if (!btn) return;
        btn.hidden = false;
        btn.textContent = label;
        btn.setAttribute('aria-haspopup', 'dialog');
      });
    }
    function showBanner() {
      var el = document.getElementById('v-banner');
      if (!el) return;
      var keys = Object.keys(bannerParts);
      if (!keys.length) { el.hidden = true; el.innerHTML = ''; }
      else {
        el.hidden = false;
        el.innerHTML = keys.map(function (k) {
          var p = bannerParts[k];
          return '<div class="banner-row"><span class="banner-text">' + esc(p.text) + '</span>'
            + (p.action ? '<button type="button" class="banner-btn" data-v-banner="' + esc(k) + '">' + esc(p.action) + '</button>' : '')
            + '</div>';
        }).join('');
        el.querySelectorAll('[data-v-banner]').forEach(function (b) {
          b.addEventListener('click', function () { openAccount(); });
        });
      }
      window.dispatchEvent(new Event('resize'));
    }
    function setBannerPart(key, text, action) {
      var prev = bannerParts[key];
      if (!text) {
        if (!prev) return;
        delete bannerParts[key];
      } else {
        if (prev && prev.text === text && prev.action === action) return;
        bannerParts[key] = { text: text, action: action || null };
      }
      showBanner();
    }
    function saveFilter() {
      try { localStorage.setItem(FILTER_KEY, JSON.stringify(ctrl.filter)); } catch (e) { /* privado */ }
    }
    function syncFilterChecks() {
      document.querySelectorAll('[data-v-filter]').forEach(function (box) {
        box.querySelectorAll('input').forEach(function (input) {
          input.checked = ctrl.filter[input.value] !== false;
        });
      });
    }
    function mountFilters() {
      var keys = [
        ['pendiente', 'Pendiente'],
        ['en_proceso', 'En proceso'],
        ['verificado', 'Incendio forestal'],
      ];
      document.querySelectorAll('[data-v-filter]').forEach(function (box) {
        box.innerHTML = '';
        keys.forEach(function (pair) {
          var lab = document.createElement('label');
          lab.className = 'check';
          lab.innerHTML = '<input type="checkbox" value="' + pair[0] + '"> ' + pair[1];
          var input = lab.querySelector('input');
          input.checked = ctrl.filter[pair[0]] !== false;
          input.addEventListener('change', function () {
            ctrl.filter[pair[0]] = input.checked;
            saveFilter();
            syncFilterChecks();
            rerenderMap();
          });
          box.appendChild(lab);
        });
      });
      document.querySelectorAll('.v-filter').forEach(function (el) { el.hidden = false; });
    }
    function profileMap() {
      var m = new Map();
      ctrl.funcionarios.forEach(function (p) { m.set(p.id, p); });
      if (ctrl.actor) m.set(ctrl.actor.id, ctrl.actor);
      return m;
    }
    function setBusy(on) {
      ctrl.busy = on;
      document.querySelectorAll('#v-body .v-btn, #v-body .v-touch, #v-body input[type="file"]').forEach(function (b) { b.disabled = on; });
    }
    function flash(text, isErr) {
      var el = document.getElementById('v-msg');
      if (!el) return;
      el.className = 'v-msg' + (isErr ? ' err' : ' ok');
      el.textContent = text || '';
    }
    function openShell(title) {
      var modal = document.getElementById('v-modal');
      var titleEl = document.getElementById('v-title');
      if (!modal || !titleEl) return;
      ctrl.busy = false; // cada ventana nueva empieza sin una operación en curso
      titleEl.textContent = title;
      modal.hidden = false;
      document.body.classList.add('v-lock');
      var closeBtn = modal.querySelector('.v-head .v-btn');
      if (closeBtn) closeBtn.focus();
    }
    function close() {
      var modal = document.getElementById('v-modal');
      if (modal) modal.hidden = true;
      document.body.classList.remove('v-lock');
    }
    function historyHtml(rows) {
      if (!rows || !rows.length) return '<p class="hint">Sin cambios todavía. Sigue pendiente.</p>';
      return '<ul class="v-history">' + rows.map(function (h) {
        var que = ESTADOS[h.estado] || h.estado;
        if (h.estado === 'verificado' && RESULTADOS[h.resultado]) que += ' · ' + RESULTADOS[h.resultado];
        var quien = h.actor_nombre || 'Alguien';
        if (h.actor_rol) quien += ' (' + h.actor_rol + ')';
        var extra = h.asignado_nombre ? ' · asignada a ' + h.asignado_nombre : '';
        var nota = h.nota ? '<br><span class="hint">«' + esc(h.nota) + '»</span>' : '';
        return '<li><b>' + esc(fmtWhen(h.creado_en)) + '</b> · ' + esc(quien) + ' · ' + esc(que) + esc(extra) + nota + '</li>';
      }).join('') + '</ul>';
    }
    function gmapsLink(lat, lon, text) {
      return '<a href="https://www.google.com/maps/search/?api=1&query=' + Number(lat).toFixed(6) + ',' + Number(lon).toFixed(6)
        + '" target="_blank" rel="noopener">' + esc(text) + '</a>';
    }
    function gpsLine(g, point) {
      var txt = Number(g.lat).toFixed(5) + ', ' + Number(g.lon).toFixed(5) + ' · ±' + fmtMeters(g.precision_m);
      if (point) txt += ' · a ' + fmtMeters(distanceM(point.lat, point.lon, g.lat, g.lon)) + ' del foco (línea recta)';
      return txt;
    }
    function observationsHtml(rows, point) {
      if (!rows || !rows.length) return '<p class="hint">Todavía no hay fotos ni posiciones registradas en el sitio.</p>';
      return '<ul class="v-obs">' + rows.map(function (o) {
        var que = o.estado === 'verificado' && RESULTADOS[o.resultado] ? RESULTADOS[o.resultado] : (ESTADOS[o.estado] || o.estado || '');
        var head = '<b>' + esc(fmtWhen(o.observado_en)) + '</b> · ' + esc(o.actor_nombre || 'Alguien') + ' · ' + esc(que);
        var gps = o.lat != null
          ? '<br>📍 ' + esc(gpsLine(o, point)) + ' · ' + gmapsLink(o.lat, o.lon, 'Mapa')
          : '<br><span class="hint">Sin posición GPS.</span>';
        var foto = '';
        if (o.foto_url) {
          foto = '<a class="v-obs-foto" href="' + esc(o.foto_url) + '" target="_blank" rel="noopener">'
            + '<img src="' + esc(o.foto_url) + '" alt="Foto de campo de ' + esc(o.actor_nombre || 'la verificación') + '" loading="lazy"></a>';
        } else if (o.foto_path) {
          foto = '<br><span class="hint">Foto no disponible ahora (sin conexión o enlace caducado).</span>';
        }
        var late = o.creado_en && Date.parse(o.creado_en) - Date.parse(o.observado_en) > 10 * 60000
          ? '<br><span class="hint">Enviada el ' + esc(fmtWhen(o.creado_en)) + ' (sin conexión en el sitio).</span>' : '';
        return '<li>' + head + gps + late + foto + '</li>';
      }).join('') + '</ul>';
    }
    function pointOf(id) {
      for (var i = 0; i < ctrl.points.length; i += 1) if (ctrl.points[i].id === id) return ctrl.points[i];
      return null;
    }

    // --------------------------------------------------------- caché y cola
    async function ensureFuncionarios() {
      if (!ctrl.actor || ctrl.actor.rol !== 'coordinador') { ctrl.funcionarios = []; return; }
      try {
        ctrl.funcionarios = await ctrl.backend.listFuncionarios();
        if (ctrl.mode === 'supabase') cacheSet(FUNC_KEY, ctrl.funcionarios);
      } catch (e) {
        var cached = cacheGet(FUNC_KEY);
        if (classifyError(e, isOnline()) === 'red' && Array.isArray(cached)) { ctrl.funcionarios = cached; return; }
        throw e;
      }
    }
    async function reloadStatuses() {
      if (ctrl.mode === 'demo') {
        setServerStatuses(new Map(ctrl.backend.store.rows().map(function (r) { return [r.alert_id, r]; })));
        return;
      }
      var rows;
      try {
        rows = await ctrl.backend.loadStatuses();
      } catch (e) {
        var cached = cacheGet(STATUS_KEY);
        if (classifyError(e, isOnline()) === 'red' && cached && Array.isArray(cached.rows)) {
          if (!ctrl.statuses.size) setServerStatuses(new Map(cached.rows.map(function (r) { return [r.alert_id, r]; })));
          setBannerPart('carga', 'Sin conexión: se muestran los estados de verificación del ' + fmtWhen(cached.t) + '.');
          return;
        }
        throw e;
      }
      cacheSet(STATUS_KEY, { t: new Date().toISOString(), rows: rows });
      setBannerPart('carga', null);
      setServerStatuses(new Map(rows.map(function (r) { return [r.alert_id, r]; })));
    }
    // Cuenta actual. Sin conexión se usa la última conocida en este teléfono, para poder
    // seguir registrando verificaciones; el envío espera a que la sesión vuelva a valer.
    async function refreshActor() {
      var actor;
      try {
        actor = await ctrl.backend.current();
      } catch (e) {
        if (classifyError(e, isOnline()) !== 'red') throw e;
        actor = undefined;
      }
      if (actor) {
        ctrl.actor = actor;
        ctrl.actorOffline = false;
        if (ctrl.mode === 'supabase') cacheSet(ACTOR_KEY, actor);
      } else if (actor === undefined || !isOnline()) {
        ctrl.actor = ctrl.mode === 'supabase' ? cacheGet(ACTOR_KEY) : null;
        ctrl.actorOffline = !!ctrl.actor;
      } else {
        ctrl.actor = null;
        ctrl.actorOffline = false;
        cacheDel(ACTOR_KEY);
        cacheDel(FUNC_KEY);
      }
      paintAuth();
      try { await ensureFuncionarios(); } catch (e) { /* el formulario avisa si no hay lista */ }
      return ctrl.actor;
    }
    function refreshQueue() {
      if (!ctrl.queue) return Promise.resolve([]);
      return ctrl.queue.all().then(function (items) {
        ctrl.queueItems = items || [];
        rebuildView();
        paintQueueBanner();
        return ctrl.queueItems;
      }, function () { return ctrl.queueItems; });
    }
    function paintQueueBanner() {
      var s = summarizeQueue(ctrl.queueItems, ctrl.actor ? ctrl.actor.id : null);
      var parts = [];
      if (s.espera) {
        parts.push('📤 ' + plural(s.espera, 'verificación sin enviar', 'verificaciones sin enviar')
          + (s.espera === 1 ? ': se enviará sola' : ': se enviarán solas') + ' al volver la conexión.');
      }
      if (s.sesion) parts.push('🔑 ' + plural(s.sesion, 'verificación espera', 'verificaciones esperan') + ' a que entre de nuevo a su cuenta.');
      if (s.rechazadas) {
        parts.push('⚠️ ' + plural(s.rechazadas, 'verificación no se aceptó', 'verificaciones no se aceptaron')
          + (s.rechazadas === 1 ? ': revísela en Cuenta.' : ': revíselas en Cuenta.'));
      }
      if (s.otras && !ctrl.actor) {
        parts.push('📤 Hay ' + plural(s.otras, 'verificación', 'verificaciones') + ' sin enviar en este teléfono: entre con su cuenta para '
          + (s.otras === 1 ? 'enviarla.' : 'enviarlas.'));
      }
      if (ctrl.queue && ctrl.queue.persistent === false && s.total) parts.push('Este navegador no guarda la cola: no cierre la página hasta enviarlas.');
      setBannerPart('cola', parts.join(' '), parts.length ? 'Ver' : null);
    }
    var persistAsked = false;
    function requestPersist() {
      if (persistAsked) return;
      persistAsked = true;
      try {
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
      } catch (e) { /* sin API */ }
    }
    async function submitItem(item) {
      ctrl.inflight.add(item.cliente_id);
      try {
        var obs = normalizeObs(Object.assign({}, item.obs, { foto_path: item.foto_path || null }), Date.now());
        if (item.foto && !item.foto_path) {
          item.foto_path = await ctrl.backend.uploadFoto(item);
          obs.foto_path = item.foto_path;
          try { await ctrl.queue.put(item); } catch (e) { /* se reintenta igual: la subida es idempotente */ }
        }
        return await ctrl.backend.submit(item.input, obs);
      } finally {
        ctrl.inflight.delete(item.cliente_id);
      }
    }
    async function discardItem(item) {
      await ctrl.queue.remove(item.cliente_id);
      if (item.foto_path && ctrl.backend.removeFoto) {
        try { await ctrl.backend.removeFoto(item.foto_path); } catch (e) { /* queda una foto suelta; no estorba */ }
      }
    }
    var flushing = null;
    function flushQueue() {
      if (flushing) return flushing;
      if (!ctrl.backend || !ctrl.backend.submit || !ctrl.queue) return Promise.resolve();
      flushing = (async function () {
        var items = await refreshQueue();
        if (!items.length || !isOnline()) return;
        var uid = null;
        try { uid = await ctrl.backend.sessionUserId(); } catch (e) { uid = null; }
        if (!uid) return;
        var mine = items.filter(function (it) {
          return it.actor_id === uid && it.estado_envio !== 'rechazado' && !ctrl.inflight.has(it.cliente_id);
        }).sort(function (a, b) { return String(a.creado).localeCompare(String(b.creado)); });
        if (!mine.length) return;
        var sent = 0;
        for (var i = 0; i < mine.length; i += 1) {
          var it = mine[i];
          try {
            await submitItem(it);
            await ctrl.queue.remove(it.cliente_id);
            sent += 1;
          } catch (e) {
            var kind = classifyError(e, isOnline());
            it.intentos = (it.intentos || 0) + 1;
            it.error = humanError(e);
            it.estado_envio = kind === 'rechazo' ? 'rechazado' : kind === 'sesion' ? 'sesion' : 'espera';
            await ctrl.queue.put(it);
            if (kind !== 'rechazo') break; // sin red o sin sesión: los demás fallarían igual
          }
        }
        await refreshQueue();
        if (sent) {
          try { await reloadStatuses(); } catch (e) { /* se ve en el próximo ciclo */ }
        }
        rerenderMap();
      })().catch(function (e) {
        if (typeof console !== 'undefined') console.error(e);
      }).then(function () { flushing = null; });
      return flushing;
    }

    // ---------------------------------------------------- ventana de una alerta
    async function openAlert(id) {
      if (ctrl.actor && ctrl.actor.rol === 'coordinador') {
        try { await ensureFuncionarios(); } catch (e) { /* el formulario avisa si no hay lista */ }
      }
      openShell('Estado de la alerta');
      var body = document.getElementById('v-body');
      if (!body) return;
      var s = statusOf(id);
      var p = pointOf(id);
      var where = p
        ? '<p>' + esc(fmtWhen(p.fecha)) + '<br>Lat/Lon: ' + Number(p.lat).toFixed(5) + ', ' + Number(p.lon).toFixed(5)
          + (p.frp != null ? ' · FRP ' + esc(String(p.frp)) + ' MW' : '') + '</p>'
          + '<p class="links">' + gmapsLink(p.lat, p.lon, 'Google Maps') + '</p>'
        : '<p class="hint">' + esc(id) + '</p>';
      var withRole = ctrl.actor && ctrl.actor.rol;
      body.innerHTML = where + '<p>' + badgeHtml(s) + '</p>'
        + (s.asignado_nombre ? '<p>Asignada a <b>' + esc(s.asignado_nombre) + '</b></p>' : '')
        + (s.nota ? '<p class="hint">Nota: ' + esc(s.nota) + '</p>' : '')
        + queueBoxHtml(id)
        + '<div id="v-actions"></div><p id="v-msg" class="v-msg" role="status" aria-live="polite"></p>'
        + (withRole ? '<h3 class="v-sub">Observaciones de campo</h3><div id="v-obs"><p class="hint">Cargando…</p></div>' : '')
        + '<h3 class="v-sub">Historial</h3><div id="v-hist"><p class="hint">Cargando historial…</p></div>';
      wireQueueButtons(body, function () { openAlert(id); });
      renderActions(id, s);
      var jobs = [];
      jobs.push(ctrl.backend.history(id).then(function (rows) {
        var hist = document.getElementById('v-hist');
        if (hist) hist.innerHTML = historyHtml(rows);
      }, function (e) {
        var hist = document.getElementById('v-hist');
        if (hist) {
          hist.innerHTML = '<p class="v-msg err">' + esc(classifyError(e, isOnline()) === 'red'
            ? 'Sin conexión: el historial se verá al volver la conexión.' : humanError(e)) + '</p>';
        }
      }));
      if (withRole && ctrl.backend.observations) {
        jobs.push(ctrl.backend.observations(id).then(function (rows) {
          var box = document.getElementById('v-obs');
          if (box) box.innerHTML = observationsHtml(rows, p);
        }, function (e) {
          var box = document.getElementById('v-obs');
          if (box) {
            box.innerHTML = '<p class="v-msg err">' + esc(classifyError(e, isOnline()) === 'red'
              ? 'Sin conexión: las observaciones se verán al volver la conexión.' : humanError(e)) + '</p>';
          }
        }));
      }
      await Promise.all(jobs);
    }

    function queueBoxHtml(alertIdValue) {
      var items = ctrl.queueItems.filter(function (it) { return !alertIdValue || it.alert_id === alertIdValue; })
        .sort(function (a, b) { return String(b.creado).localeCompare(String(a.creado)); });
      if (!items.length) return '';
      var me = ctrl.actor ? ctrl.actor.id : null;
      return '<div class="v-queue"><b>' + (alertIdValue ? 'Guardado en este teléfono, sin enviar' : 'Envíos pendientes en este teléfono') + '</b>'
        + '<ul>' + items.map(function (it) {
          var st = it.actor_id !== me
            ? 'De otra cuenta (' + esc(it.actor_nombre || 'sin nombre') + '): se envía cuando esa persona entre.'
            : it.estado_envio === 'rechazado' ? 'No se aceptó: ' + esc(it.error || 'sin detalle')
              : it.estado_envio === 'sesion' ? 'Espera a que entre de nuevo a su cuenta.'
                : 'Esperando conexión' + (it.intentos ? ' (' + plural(it.intentos, 'intento', 'intentos') + ')' : '') + '.';
          var where = alertIdValue ? '' : '<br><span class="hint">' + esc(it.alert_id) + '</span>';
          var retry = it.actor_id === me && (it.estado_envio === 'rechazado' || it.estado_envio === 'sesion' || it.intentos)
            ? '<button type="button" class="v-btn" data-v-retry="' + esc(it.cliente_id) + '">Reintentar ahora</button>' : '';
          return '<li><b>' + esc(fmtWhen(it.obs && it.obs.observado_en)) + '</b> · ' + esc(describeItem(it)) + where
            + '<br>' + st
            + '<span class="v-queue-btns">' + retry
            + '<button type="button" class="v-btn" data-v-discard="' + esc(it.cliente_id) + '">Descartar</button></span></li>';
        }).join('') + '</ul></div>';
    }
    function wireQueueButtons(scope, after) {
      scope.querySelectorAll('[data-v-retry]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var it = ctrl.queueItems.find(function (x) { return x.cliente_id === b.getAttribute('data-v-retry'); });
          if (!it) return;
          it.estado_envio = 'espera';
          it.error = null;
          await ctrl.queue.put(it);
          b.disabled = true;
          b.textContent = 'Enviando…';
          await flushQueue();
          after();
        });
      });
      // Dos toques para descartar: evita perder una verificación por un roce.
      scope.querySelectorAll('[data-v-discard]').forEach(function (b) {
        var armed = 0;
        b.addEventListener('click', async function () {
          if (!armed) {
            armed = setTimeout(function () { armed = 0; b.textContent = 'Descartar'; }, 4000);
            b.textContent = '¿Descartar? Toque otra vez';
            return;
          }
          clearTimeout(armed);
          var it = ctrl.queueItems.find(function (x) { return x.cliente_id === b.getAttribute('data-v-discard'); });
          if (it) await discardItem(it);
          await refreshQueue();
          rerenderMap();
          after();
        });
      });
    }

    function renderActions(id, s) {
      var box = document.getElementById('v-actions');
      if (!box) return;
      var actor = ctrl.actor;
      if (!actor) {
        box.innerHTML = '<p>Los visitantes ven el estado y no lo cambian.</p>'
          + '<button type="button" class="v-btn primary" data-v-login>Entrar para cambiar el estado</button>';
        box.querySelector('[data-v-login]').addEventListener('click', openAccount);
        return;
      }
      if (!actor.rol) {
        box.innerHTML = '<p>Su cuenta aún no tiene un rol. Pida al coordinador que le invite con el correo <b>'
          + esc(actor.email) + '</b>.</p>';
        return;
      }
      if (actor.rol === 'funcionario' && s.asignado_a !== actor.id) {
        box.innerHTML = '<p>Solo puede verificar las alertas que le asignaron. Esta no está a su nombre.</p>';
        return;
      }
      var offline = ctrl.actorOffline || !isOnline()
        ? '<p class="v-note">Sin conexión: la verificación se guarda en este teléfono y se envía sola al volver la conexión.</p>' : '';
      var nota = '<label class="v-field">Nota (opcional)<textarea id="v-nota" maxlength="500" rows="3"></textarea></label>';
      var radios = '<fieldset class="v-outcomes"><legend>Resultado de la verificación</legend>'
        + Object.keys(RESULTADOS).map(function (key) {
          var checked = s.resultado === key ? ' checked' : '';
          return '<label class="v-choice"><input type="radio" name="resultado" value="' + key + '"' + checked + '> '
            + esc(RESULTADOS[key]) + '</label>';
        }).join('') + '</fieldset>';
      if (actor.rol === 'funcionario') {
        box.innerHTML = offline + radios + evidenceHtml() + nota
          + '<div class="v-actions"><button type="button" class="v-btn primary" data-v-save>Guardar verificación</button></div>';
        wireEvidence(box, id);
        box.querySelector('[data-v-save]').addEventListener('click', function () { saveVerificado(id, actor.id); });
        return;
      }
      var options = ctrl.funcionarios.map(function (f) {
        var sel = s.asignado_a === f.id ? ' selected' : '';
        return '<option value="' + esc(f.id) + '"' + sel + '>' + esc(f.nombre || f.email) + '</option>';
      }).join('');
      var assign = ctrl.funcionarios.length
        ? '<label class="v-field">Funcionario<select id="v-func"><option value="">Elegir…</option>' + options + '</select></label>'
          + '<div class="v-actions"><button type="button" class="v-btn primary" data-v-assign>Asignar (pasa a En proceso)</button></div>'
        : '<p class="hint">No hay funcionarios todavía. Invítalos desde Cuenta.</p>';
      box.innerHTML = offline + assign + radios + evidenceHtml() + nota
        + '<div class="v-actions">'
        + '<button type="button" class="v-btn primary" data-v-save>Guardar como verificado</button>'
        + '<button type="button" class="v-btn" data-v-pend>Volver a pendiente</button>'
        + '</div>';
      wireEvidence(box, id);
      var assignBtn = box.querySelector('[data-v-assign]');
      if (assignBtn) assignBtn.addEventListener('click', function () { saveAsignar(id); });
      box.querySelector('[data-v-save]').addEventListener('click', function () {
        saveVerificado(id, s.asignado_a || null);
      });
      box.querySelector('[data-v-pend]').addEventListener('click', function () { savePendiente(id); });
    }

    // ----------------------------------------------------- foto y GPS del formulario
    function evidenceHtml() {
      return '<fieldset class="v-evid"><legend>Evidencia de campo (opcional, va con la verificación)</legend>'
        + '<div class="v-evid-row">'
        + '<label class="v-btn v-file">📷 Tomar foto<input type="file" accept="image/*" capture="environment" class="v-sr" data-v-foto></label>'
        + '<label class="v-btn v-file">🖼️ Elegir de la galería<input type="file" accept="image/*" class="v-sr" data-v-foto></label>'
        + '</div>'
        + '<div id="v-foto-prev" class="v-foto-prev" hidden></div>'
        + '<button type="button" class="v-btn" data-v-gps>📍 Registrar mi posición</button>'
        + '<p id="v-gps-out" class="v-gps-out" aria-live="polite"></p>'
        + '<p class="hint">La foto se reduce (1600 px) y se le quitan los datos EXIF antes de subirla. '
        + 'Solo la ven las cuentas con rol.</p>'
        + '</fieldset>';
    }
    function resetDraft(id) {
      if (draft.fotoUrl) URL.revokeObjectURL(draft.fotoUrl);
      draft = { id: id, foto: null, fotoUrl: null, fotoInfo: '', gps: null, measuring: false };
    }
    function paintFoto(busyText) {
      var box = document.getElementById('v-foto-prev');
      if (!box) return;
      if (busyText) { box.hidden = false; box.innerHTML = '<p class="hint">' + esc(busyText) + '</p>'; return; }
      if (!draft.foto) { box.hidden = true; box.innerHTML = ''; return; }
      box.hidden = false;
      box.innerHTML = '<img src="' + esc(draft.fotoUrl) + '" alt="Foto que se enviará">'
        + '<p class="hint">' + esc(draft.fotoInfo) + '</p>'
        + '<button type="button" class="v-btn" data-v-nofoto>Quitar foto</button>';
      box.querySelector('[data-v-nofoto]').addEventListener('click', function () {
        if (draft.fotoUrl) URL.revokeObjectURL(draft.fotoUrl);
        draft.foto = null;
        draft.fotoUrl = null;
        draft.fotoInfo = '';
        paintFoto();
      });
    }
    function paintGps(progressM) {
      var out = document.getElementById('v-gps-out');
      var btn = document.querySelector('#v-actions [data-v-gps]');
      if (!out) return;
      if (draft.measuring) {
        out.className = 'v-gps-out';
        out.textContent = progressM != null
          ? 'Midiendo… ±' + fmtMeters(progressM) + ' (espera hasta ' + Math.round(GPS.waitMs / 1000) + ' s o ±' + GPS.goodM + ' m)'
          : 'Buscando la señal GPS…';
        if (btn) { btn.disabled = true; btn.textContent = '📍 Midiendo…'; }
        return;
      }
      if (btn) { btn.disabled = !!ctrl.busy; btn.textContent = draft.gps ? '📍 Volver a medir' : '📍 Registrar mi posición'; }
      if (!draft.gps) { out.textContent = ''; return; }
      var p = pointOf(draft.id);
      var warn = [];
      if (draft.gps.precision_m > GPS.weakM) warn.push('Precisión baja: si puede, vuelva a medir en un claro.');
      if (p && distanceM(p.lat, p.lon, draft.gps.lat, draft.gps.lon) > GPS.farM) {
        warn.push('Está lejos del foco: confirme que es el sitio correcto.');
      }
      out.className = 'v-gps-out' + (warn.length ? ' warn' : '');
      out.innerHTML = '📍 ' + esc(gpsLine(draft.gps, p)) + (warn.length ? '<br>' + esc(warn.join(' ')) : '');
    }
    function wireEvidence(box, id) {
      if (draft.id !== id) resetDraft(id);
      box.querySelectorAll('input[data-v-foto]').forEach(function (input) {
        input.addEventListener('change', function () {
          var file = input.files && input.files[0];
          input.value = '';
          if (!file) return;
          paintFoto('Preparando la foto…');
          compressPhoto(file).then(function (out) {
            if (draft.id !== id) return;
            if (draft.fotoUrl) URL.revokeObjectURL(draft.fotoUrl);
            draft.foto = out.blob;
            draft.fotoUrl = URL.createObjectURL(out.blob);
            draft.fotoInfo = out.w + ' × ' + out.h + ' px · ' + Math.round(out.blob.size / 1024) + ' KB, sin EXIF';
            paintFoto();
          }, function (e) {
            paintFoto();
            flash(e && e.message ? e.message : 'No se pudo leer la foto.', true);
          });
        });
      });
      var gpsBtn = box.querySelector('[data-v-gps]');
      if (gpsBtn) {
        gpsBtn.addEventListener('click', function () {
          if (draft.measuring) return;
          draft.measuring = true;
          paintGps();
          measurePosition(function (acc) { if (draft.id === id) paintGps(acc); }).then(function (fix) {
            if (draft.id !== id) return;
            draft.measuring = false;
            draft.gps = fix;
            paintGps();
          }, function (e) {
            if (draft.id !== id) return;
            draft.measuring = false;
            paintGps();
            flash(e && e.message ? e.message : 'No se obtuvo la posición.', true);
          });
        });
      }
      paintFoto();
      paintGps();
    }

    function notaValue() {
      var el = document.getElementById('v-nota');
      return el ? el.value : '';
    }
    // Asignar y reabrir: necesitan conexión (los hace la coordinación, no el trabajo de campo).
    async function commit(input) {
      try {
        setBusy(true);
        var prev = ctrl.view.get(input.alert_id) || null;
        var norm = normalizeWrite(ctrl.actor, prev, input, profileMap());
        await ctrl.backend.save(Object.assign({ alert_id: input.alert_id }, norm));
        await reloadStatuses();
        rerenderMap();
        await openAlert(input.alert_id);
        flash('Estado guardado.');
      } catch (e) {
        flash(humanError(e), true);
        setBusy(false);
      }
    }
    // La verificación se guarda primero en el teléfono y después se envía.
    async function commitField(input) {
      if (ctrl.busy) return;
      var id = input.alert_id;
      var item;
      try {
        setBusy(true);
        if (draft.measuring) throw new Error('Espere a que termine de medir la posición.');
        var norm = normalizeWrite(ctrl.actor, ctrl.view.get(id) || null, input, profileMap());
        var clienteId = newClienteId();
        var g = draft.id === id ? draft.gps : null;
        var obs = normalizeObs({
          cliente_id: clienteId,
          observado_en: new Date().toISOString(),
          lat: g ? g.lat : null,
          lon: g ? g.lon : null,
          precision_m: g ? g.precision_m : null,
          gps_en: g ? g.gps_en : null,
        }, Date.now());
        item = {
          cliente_id: clienteId,
          actor_id: ctrl.actor.id,
          actor_nombre: ctrl.actor.nombre || ctrl.actor.email || null,
          alert_id: id,
          input: Object.assign({ alert_id: id }, norm),
          obs: obs,
          foto: draft.id === id ? draft.foto : null,
          foto_tipo: draft.id === id && draft.foto ? (draft.foto.type || 'image/jpeg') : null,
          foto_path: null,
          creado: new Date().toISOString(),
          intentos: 0,
          estado_envio: 'espera',
          error: null,
        };
        await ctrl.queue.put(item);
        requestPersist();
      } catch (e) {
        flash(humanError(e), true);
        setBusy(false);
        return;
      }
      var kind = null;
      var err = null;
      try {
        await submitItem(item);
      } catch (e) {
        err = e;
        kind = classifyError(e, isOnline());
      }
      try {
        if (!err) {
          await ctrl.queue.remove(item.cliente_id);
        } else if (kind === 'rechazo') {
          // Con conexión y rechazada: no se deja en cola; el formulario conserva foto y GPS.
          await discardItem(item);
        } else {
          item.intentos = 1;
          item.estado_envio = kind === 'sesion' ? 'sesion' : 'espera';
          item.error = humanError(err);
          await ctrl.queue.put(item);
        }
      } catch (e) { /* la cola se relee abajo */ }
      if (!err || kind !== 'rechazo') resetDraft(id);
      await refreshQueue();
      if (!err) {
        try { await reloadStatuses(); } catch (e) { /* el estado nuevo llega en el próximo ciclo */ }
      }
      rerenderMap();
      ctrl.busy = false;
      await openAlert(id);
      if (!err) flash('Verificación guardada.');
      else if (kind === 'rechazo') flash(humanError(err), true);
      else if (kind === 'sesion') flash('Quedó guardada en este teléfono. Entre de nuevo a su cuenta para enviarla.', true);
      else flash('Sin conexión: quedó guardada en este teléfono y se enviará sola al volver la conexión.');
    }
    function saveAsignar(id) {
      var sel = document.getElementById('v-func');
      if (!sel || !sel.value) { flash('Elija un funcionario.', true); return; }
      commit({ alert_id: id, estado: 'en_proceso', asignado_a: sel.value, nota: notaValue() });
    }
    function saveVerificado(id, asignado) {
      var checked = document.querySelector('#v-actions input[name="resultado"]:checked');
      if (!checked) { flash('Elija el resultado: falsa alarma, otro fuego o incendio forestal.', true); return; }
      commitField({
        alert_id: id, estado: 'verificado', resultado: checked.value,
        asignado_a: asignado, nota: notaValue(),
      });
    }
    function savePendiente(id) {
      commit({ alert_id: id, estado: 'pendiente', nota: notaValue() });
    }

    function openAccount() {
      openShell(ctrl.actor ? 'Cuenta' : 'Entrar');
      var body = document.getElementById('v-body');
      if (!body) return;
      var queueBox = queueBoxHtml(null);
      if (!ctrl.actor) {
        var demo = ctrl.mode === 'demo'
          ? '<p class="hint">Vista de prueba, no se guarda en Supabase. Coordinadora: ana@forestalert.local. Funcionarios: luis@forestalert.local y maria@forestalert.local. Contraseña: demo.</p>'
          : '';
        body.innerHTML = demo
          + '<form id="v-auth" novalidate>'
          + '<label class="v-field">Correo<input id="v-email" type="email" autocomplete="username" inputmode="email" required></label>'
          + '<label class="v-field">Contraseña<input id="v-pass" type="password" autocomplete="current-password"></label>'
          + '<label class="v-field">Nombre (solo al crear la cuenta)<input id="v-nombre" type="text" autocomplete="name" maxlength="80"></label>'
          + '<div class="v-actions">'
          + '<button type="button" class="v-btn primary" data-v-in>Entrar</button>'
          + '<button type="button" class="v-btn" data-v-up>Crear cuenta</button>'
          + '<button type="button" class="v-btn" data-v-link>Enviarme un enlace</button>'
          + '</div><p id="v-msg" class="v-msg" role="status" aria-live="polite"></p></form>'
          + queueBox;
        body.querySelector('[data-v-in]').addEventListener('click', onSignIn);
        body.querySelector('[data-v-up]').addEventListener('click', onSignUp);
        body.querySelector('[data-v-link]').addEventListener('click', onLink);
        wireQueueButtons(body, openAccount);
        var email = body.querySelector('#v-email');
        if (email) email.focus();
        return;
      }
      var rolTxt = ctrl.actor.rol === 'coordinador'
        ? 'Coordinador: puede asignar cualquier alerta y cambiar cualquier estado.'
        : ctrl.actor.rol === 'funcionario'
          ? 'Funcionario: solo puede verificar las alertas que le asignaron.'
          : 'Su cuenta aún no tiene un rol. Pida que le inviten con este correo.';
      var offline = ctrl.actorOffline
        ? '<p class="v-note">Sin conexión: se usa la última sesión guardada en este teléfono. Puede registrar verificaciones; se envían al volver la conexión.</p>'
        : '';
      var invite = '';
      if (ctrl.actor.rol === 'coordinador') {
        invite = '<h3 class="v-sub">Invitar</h3>'
          + '<label class="v-field">Correo<input id="v-inv-email" type="email" autocomplete="off"></label>'
          + '<label class="v-field">Rol<select id="v-inv-rol"><option value="funcionario">Funcionario</option>'
          + '<option value="coordinador">Coordinador</option></select></label>'
          + '<div class="v-actions"><button type="button" class="v-btn primary" data-v-inv>Preparar cuenta</button></div>';
      }
      body.innerHTML = offline + '<p>' + esc(ctrl.actor.email) + '</p><p>' + esc(rolTxt) + '</p>'
        + queueBox
        + '<label class="v-field">Nombre<input id="v-nombre" type="text" maxlength="80" value="' + esc(ctrl.actor.nombre || '') + '"></label>'
        + '<div class="v-actions"><button type="button" class="v-btn" data-v-name>Guardar nombre</button>'
        + '<button type="button" class="v-btn" data-v-out>Salir</button></div>'
        + invite + '<p id="v-msg" class="v-msg" role="status" aria-live="polite"></p>';
      body.querySelector('[data-v-name]').addEventListener('click', onNombre);
      body.querySelector('[data-v-out]').addEventListener('click', onSignOut);
      wireQueueButtons(body, openAccount);
      var inv = body.querySelector('[data-v-inv]');
      if (inv) inv.addEventListener('click', onInvite);
    }

    function emailPass() {
      return {
        email: (document.getElementById('v-email').value || '').trim(),
        password: document.getElementById('v-pass').value || '',
        nombre: (document.getElementById('v-nombre').value || '').trim(),
      };
    }
    async function afterAuth(message) {
      await refreshActor();
      setBusy(false);
      flushQueue();
      if (message) { openAccount(); flash(message); return; }
      close();
    }
    async function onSignIn() {
      var f = emailPass();
      if (!f.email || !f.password) { flash('Escriba el correo y la contraseña.', true); return; }
      try {
        setBusy(true);
        await ctrl.backend.signIn(f.email, f.password);
        await afterAuth();
      } catch (e) { flash(humanError(e), true); setBusy(false); }
    }
    async function onSignUp() {
      var f = emailPass();
      if (!f.email || !f.password) { flash('Escriba el correo y una contraseña.', true); return; }
      if (f.password.length < 6) { flash('La contraseña debe tener al menos 6 caracteres.', true); return; }
      try {
        setBusy(true);
        var msg = await ctrl.backend.signUp(f.email, f.password, f.nombre);
        await afterAuth(msg);
        openAccount();
        flash(msg);
      } catch (e) { flash(humanError(e), true); setBusy(false); }
    }
    async function onLink() {
      var f = emailPass();
      if (!f.email) { flash('Escriba el correo.', true); return; }
      try {
        setBusy(true);
        var msg = await ctrl.backend.sendLink(f.email);
        flash(msg);
        setBusy(false);
      } catch (e) { flash(humanError(e), true); setBusy(false); }
    }
    async function onNombre() {
      var nombre = (document.getElementById('v-nombre').value || '').trim();
      try {
        setBusy(true);
        ctrl.actor = await ctrl.backend.updateNombre(nombre);
        if (ctrl.mode === 'supabase') cacheSet(ACTOR_KEY, ctrl.actor);
        paintAuth();
        flash('Nombre guardado.');
        setBusy(false);
      } catch (e) { flash(humanError(e), true); setBusy(false); }
    }
    async function onSignOut() {
      try { await ctrl.backend.signOut(); } catch (e) { /* sin conexión: la sesión local se borra igual */ }
      cacheDel(ACTOR_KEY);
      cacheDel(FUNC_KEY);
      ctrl.actor = null;
      ctrl.actorOffline = false;
      ctrl.funcionarios = [];
      paintAuth();
      paintQueueBanner();
      rerenderMap();
      openAccount();
    }
    async function onInvite() {
      var email = (document.getElementById('v-inv-email').value || '').trim();
      var rol = document.getElementById('v-inv-rol').value;
      try {
        setBusy(true);
        var msg = await ctrl.backend.invite(email, rol);
        await ensureFuncionarios();
        flash(msg + ' Cuando esa persona cree su cuenta o pida un enlace con ese correo, tendrá ese rol.');
        setBusy(false);
      } catch (e) { flash(humanError(e), true); setBusy(false); }
    }

    function bindChrome() {
      ['auth-btn', 'menu-auth'].forEach(function (id) {
        var btn = document.getElementById(id);
        if (!btn || btn._vBound) return;
        btn._vBound = true;
        btn.addEventListener('click', function () {
          var menu = document.getElementById('more-menu');
          var more = document.getElementById('more-btn');
          if (menu) menu.hidden = true;
          if (more) more.setAttribute('aria-expanded', 'false');
          openAccount();
        });
      });
      var modal = document.getElementById('v-modal');
      if (modal && !modal._vBound) {
        modal._vBound = true;
        modal.addEventListener('click', function (e) {
          if (e.target.closest('[data-v-close]')) close();
        });
      }
      if (!ctrl._keyBound) {
        ctrl._keyBound = true;
        document.addEventListener('keydown', function (e) {
          if (e.key === 'Escape') close();
        });
      }
      mountFilters();
      paintAuth();
    }
    // Envío de la cola: al volver la conexión, al volver a la página y cada minuto.
    function bindQueue() {
      window.addEventListener('online', function () { flushQueue(); });
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') flushQueue();
      });
      refreshQueue().then(function () { rerenderMap(); flushQueue(); });
    }

    var mode = decideMode(window.FORESTALERT_SUPABASE, window.location ? window.location.search : '');
    ctrl.mode = mode;
    if (mode === 'off') return ctrl;
    ctrl.queue = createQueue(window);

    if (mode === 'demo') {
      var store = createStore(demoUsers());
      var offlineError = function () { return Promise.reject(new TypeError('Failed to fetch')); };
      ctrl.backend = {
        store: store,
        signIn: function (email, password) { return Promise.resolve(store.signIn(email, password)); },
        signUp: function () { return Promise.reject(new Error('En la vista de prueba entre con la contraseña demo.')); },
        sendLink: function () { return Promise.reject(new Error('En la vista de prueba no se envían correos. Entre con la contraseña demo.')); },
        signOut: function () { store.signOut(); return Promise.resolve(); },
        current: function () { return Promise.resolve(store.current()); },
        sessionUserId: function () { var c = store.current(); return Promise.resolve(c ? c.id : null); },
        updateNombre: function (nombre) { return Promise.resolve(store.updateNombre(nombre)); },
        listFuncionarios: function () { return Promise.resolve(store.listFuncionarios()); },
        invite: function (email, rol) { return Promise.resolve(store.invite(email, rol)); },
        save: function (row) {
          if (!isOnline()) return offlineError();
          return Promise.resolve().then(function () { return store.save(row); });
        },
        // La vista de prueba imita la red: sin conexión, falla como fetch.
        uploadFoto: function (item) {
          if (!isOnline()) return offlineError();
          return Promise.resolve().then(function () {
            var path = fotoPath(item.actor_id, item.cliente_id, item.foto_tipo);
            return store.putFoto(path, item.foto, URL.createObjectURL(item.foto));
          });
        },
        submit: function (input, obs) {
          if (!isOnline()) return offlineError();
          return Promise.resolve().then(function () { return store.saveField(input, obs); });
        },
        removeFoto: function (path) { store.dropFoto(path); return Promise.resolve(); },
        observations: function (id) { return Promise.resolve(store.observationsFor(id)); },
        history: function (id) { return Promise.resolve(store.historyFor(id)); },
      };
      ctrl.enabled = true;
      bindChrome();
      bindQueue();
      setInterval(flushQueue, 60000);
      return ctrl;
    }

    startSupabase(window, ctrl, {
      bindChrome: bindChrome,
      bindQueue: bindQueue,
      refreshActor: refreshActor,
      setBannerPart: setBannerPart,
      reloadStatuses: reloadStatuses,
      rerenderMap: rerenderMap,
      flushQueue: flushQueue,
    });
    return ctrl;
  }

  function redirectTo(window) {
    return window.location.origin + window.location.pathname;
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('No se pudo cargar el cliente de Supabase.')); };
      document.head.appendChild(s);
    });
  }

  function startSupabase(window, ctrl, hooks) {
    var cfg = window.FORESTALERT_SUPABASE;
    loadScript('vendor/supabase.js').then(function () {
      if (!window.supabase || !window.supabase.createClient) throw new Error('No se pudo cargar el cliente de Supabase.');
      var client = window.supabase.createClient(cfg.url, cfg.anonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
        },
      });
      ctrl.backend = supabaseBackend(client, window);
      client.auth.onAuthStateChange(function () {
        // Fuera del callback: supabase-js no admite otra llamada de auth dentro de él.
        setTimeout(function () {
          hooks.refreshActor().then(function () { hooks.rerenderMap(); hooks.flushQueue(); })
            .catch(function () { /* sigue el mapa */ });
        }, 0);
      });
      ctrl.enabled = true;
      hooks.bindChrome();
      return hooks.refreshActor();
    }).then(function () {
      return hooks.reloadStatuses().catch(function (e) {
        hooks.setBannerPart('carga', 'No se pudieron cargar los estados de verificación. El mapa sigue disponible.');
        if (typeof console !== 'undefined') console.error(e);
      });
    }).then(function () {
      hooks.rerenderMap();
      hooks.bindQueue();
      setInterval(function () {
        hooks.reloadStatuses().then(hooks.rerenderMap).catch(function () { /* sigue el mapa */ });
        hooks.flushQueue();
      }, 60000);
    }).catch(function (e) {
      hooks.setBannerPart('carga', humanError(e));
    });

    function withStatus(out) {
      // supabase-js deja el código HTTP en la respuesta, no en el error: se copia para clasificarlo.
      var e = out.error;
      if (e && typeof e === 'object' && e.status == null && out.status != null) {
        try { e.status = out.status; } catch (x) { /* objeto congelado */ }
      }
      return e;
    }

    function supabaseBackend(client) {
      return {
        signIn: function (email, password) {
          return client.auth.signInWithPassword({ email: email, password: password }).then(function (res) {
            if (res.error) throw res.error;
            return hooks.refreshActor();
          });
        },
        signUp: function (email, password, nombre) {
          return client.auth.signUp({
            email: email,
            password: password,
            options: { data: { nombre: nombre || undefined }, emailRedirectTo: redirectTo(window) },
          }).then(function (res) {
            if (res.error) throw res.error;
            if (res.data && res.data.session) {
              return hooks.refreshActor().then(function () { return 'Cuenta creada.'; });
            }
            return 'Cuenta creada. Si pide confirmación, abra el correo y vuelva al mapa.';
          });
        },
        sendLink: function (email) {
          return client.auth.signInWithOtp({
            email: email,
            options: { emailRedirectTo: redirectTo(window) },
          }).then(function (res) {
            if (res.error) throw res.error;
            return 'Le enviamos un enlace a su correo. Ábralo en este dispositivo.';
          });
        },
        signOut: function () { return client.auth.signOut(); },
        current: function () {
          return client.auth.getSession().then(function (res) {
            if (res.error) throw res.error; // p. ej. no se pudo renovar la sesión sin conexión
            var session = res.data && res.data.session;
            if (!session) return null;
            return client.from('profiles').select('id,email,nombre,rol').eq('id', session.user.id).maybeSingle()
              .then(function (out) {
                if (out.error) throw withStatus(out);
                return out.data || null;
              });
          });
        },
        sessionUserId: function () {
          return client.auth.getSession().then(function (res) {
            var session = !res.error && res.data && res.data.session;
            return session ? session.user.id : null;
          });
        },
        updateNombre: function (nombre) {
          return client.auth.getSession().then(function (res) {
            var session = res.data && res.data.session;
            if (!session) throw new Error('Entre para cambiar su nombre.');
            return client.from('profiles').update({ nombre: nombre }).eq('id', session.user.id).select('id,email,nombre,rol').single();
          }).then(function (out) {
            if (out.error) throw withStatus(out);
            return out.data;
          });
        },
        listFuncionarios: function () {
          return client.from('profiles').select('id,email,nombre,rol').eq('rol', 'funcionario').order('nombre')
            .then(function (out) {
              if (out.error) throw withStatus(out);
              return out.data || [];
            });
        },
        invite: function (email, rol) {
          return client.rpc('preparar_cuenta', { p_email: email, p_rol: rol }).then(function (out) {
            if (out.error) throw withStatus(out);
            return out.data || 'Listo.';
          });
        },
        loadStatuses: function () {
          var all = [];
          function page(from) {
            return client.from('alert_status')
              .select('alert_id,estado,resultado,asignado_a,asignado_nombre,nota,updated_at')
              .range(from, from + 999)
              .then(function (out) {
                if (out.error) throw withStatus(out);
                var rows = out.data || [];
                all = all.concat(rows);
                if (rows.length === 1000) return page(from + 1000);
                return all;
              });
          }
          return page(0);
        },
        history: function (id) {
          return client.from('alert_status_history').select('*').eq('alert_id', id)
            .order('creado_en', { ascending: false }).limit(50)
            .then(function (out) {
              if (out.error) throw withStatus(out);
              return out.data || [];
            });
        },
        // Asignar y reabrir (sin observación).
        save: function (row) {
          return client.rpc('registrar_verificacion', {
            p_alert_id: row.alert_id,
            p_estado: row.estado,
            p_resultado: row.resultado,
            p_asignado_a: row.asignado_a,
            p_nota: row.nota,
            p_obs: null,
          }).then(function (out) {
            if (out.error) throw withStatus(out);
            return out.data;
          });
        },
        // Sube la foto a la carpeta de su autor. Repetir la subida no duplica: si ya está, vale.
        uploadFoto: function (item) {
          var path = fotoPath(item.actor_id, item.cliente_id, item.foto_tipo);
          return client.storage.from(BUCKET).upload(path, item.foto, {
            contentType: item.foto_tipo || 'image/jpeg',
            upsert: false,
            cacheControl: '31536000',
          }).then(function (out) {
            if (out.error) {
              var e = out.error;
              var code = String(e.statusCode || e.status || '');
              if (code === '409' || /already exists|duplicate/i.test(errText(e))) return path;
              if (e.status == null && code) {
                try { e.status = Number(code); } catch (x) { /* congelado */ }
              }
              throw e;
            }
            return path;
          });
        },
        submit: function (input, obs) {
          return client.rpc('registrar_verificacion', {
            p_alert_id: input.alert_id,
            p_estado: input.estado,
            p_resultado: input.resultado,
            p_asignado_a: input.asignado_a,
            p_nota: input.nota,
            p_obs: obs,
          }).then(function (out) {
            if (out.error) throw withStatus(out);
            return out.data;
          });
        },
        removeFoto: function (path) {
          return client.storage.from(BUCKET).remove([path]).then(function (out) {
            if (out.error) throw out.error;
          });
        },
        observations: function (id) {
          return client.from('alert_observacion')
            .select('cliente_id,actor_nombre,estado,resultado,foto_path,lat,lon,precision_m,gps_en,observado_en,creado_en')
            .eq('alert_id', id).order('observado_en', { ascending: false }).limit(20)
            .then(function (out) {
              if (out.error) throw withStatus(out);
              var rows = out.data || [];
              var paths = rows.map(function (r) { return r.foto_path; }).filter(Boolean);
              if (!paths.length) return rows;
              // Enlaces firmados de una hora: el depósito es privado.
              return client.storage.from(BUCKET).createSignedUrls(paths, 3600).then(function (res) {
                var byPath = {};
                if (!res.error) {
                  (res.data || []).forEach(function (s) {
                    if (s && s.signedUrl && !s.error) byPath[s.path] = s.signedUrl;
                  });
                }
                return rows.map(function (r) {
                  return Object.assign({}, r, { foto_url: r.foto_path ? byPath[r.foto_path] || null : null });
                });
              });
            });
        },
      };
    }
  }

  return {
    ESTADOS: ESTADOS,
    RESULTADOS: RESULTADOS,
    FOTO: FOTO,
    GPS: GPS,
    alertId: alertId,
    round4: round4,
    isConfigured: isConfigured,
    decideMode: decideMode,
    bucketOf: bucketOf,
    passesFilterOf: passesFilterOf,
    markerOptionsOf: markerOptionsOf,
    normalizeWrite: normalizeWrite,
    scaleDims: scaleDims,
    newClienteId: newClienteId,
    fotoPath: fotoPath,
    distanceM: distanceM,
    fmtMeters: fmtMeters,
    normalizeObs: normalizeObs,
    classifyError: classifyError,
    overlayStatuses: overlayStatuses,
    summarizeQueue: summarizeQueue,
    describeItem: describeItem,
    memoryQueue: memoryQueue,
    createQueue: createQueue,
    createStore: createStore,
    demoUsers: demoUsers,
    seedDemo: seedDemo,
    humanError: humanError,
    boot: boot,
  };
});
