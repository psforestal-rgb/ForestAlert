/* Verificación en campo de focos de calor.
   No hace nada visible si site/supabase-config.js sigue vacío.
   El identificador de cada alerta es firms|fecha UTC|lat 4 decimales|lon 4 decimales,
   para que el estado siga siendo el mismo cuando el mapa se regenera. */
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

  function publicProfile(p) {
    if (!p) return null;
    return { id: p.id, email: p.email, nombre: p.nombre, rol: p.rol };
  }

  function createStore(users) {
    var profiles = new Map();
    var statuses = new Map();
    var history = [];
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
          var id = 'demo-' + (seq++);
          profiles.set(id, { id: id, email: v, nombre: v.split('@')[0], rol: rol, password: 'demo' });
        }
        return 'Listo: ' + v + ' queda como ' + rol;
      },
      save: function (input) {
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

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC[c]; });
  }

  function badgeHtml(status) {
    var estado = status && status.estado ? status.estado : 'pendiente';
    if (estado === 'verificado' && status.resultado && RESULTADOS[status.resultado]) {
      return '<span class="v-badge ' + esc(status.resultado) + '">' + esc(RESULTADOS[status.resultado]) + '</span>';
    }
    return '<span class="v-badge ' + esc(estado) + '">' + esc(ESTADOS[estado] || estado) + '</span>';
  }

  function humanError(err) {
    var msg = (err && (err.message || err.error_description)) || String(err || '');
    if (/invalid login credentials/i.test(msg)) return 'Correo o contraseña incorrectos.';
    if (/email not confirmed/i.test(msg)) return 'Falta confirmar el correo. Revise su bandeja o pida un enlace.';
    if (/user already registered/i.test(msg)) return 'Ya existe una cuenta con ese correo. Entre o pida un enlace.';
    if (/rate limit|too many/i.test(msg)) return 'Demasiados intentos. Espere un momento.';
    if (/failed to fetch|network|load/i.test(msg)) return 'No hay conexión con Supabase. El mapa sigue disponible.';
    if (/row-level security|permission denied|42501|PGRST116|0 rows/i.test(msg)) return 'No puede modificar esta alerta.';
    if (/jwt|apikey|service_role/i.test(msg)) return 'Supabase rechazó la petición.';
    if (/solo puede|solo se puede|en proceso requiere|resultado de verificación|nota admite|estado no válido|correo válido|al menos un coordinador|no tiene permiso|preparar cuentas|nombre admite|rol debe ser/i.test(msg)) {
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

  function boot(window) {
    var ctrl = {
      enabled: false,
      mode: 'off',
      actor: null,
      statuses: new Map(),
      points: [],
      funcionarios: [],
      filter: loadFilter(),
      seeded: false,
      alertId: alertId,
    };

    function statusOf(id) {
      return ctrl.statuses.get(id) || {
        alert_id: id, estado: 'pendiente', resultado: null, asignado_a: null, asignado_nombre: null, nota: null,
      };
    }
    ctrl.bucket = function (id) { return bucketOf(ctrl.statuses.get(id)); };
    ctrl.passesFilter = function (id) { return passesFilterOf(ctrl.statuses.get(id), ctrl.filter); };
    ctrl.markerOptions = function (id, bucketName) { return markerOptionsOf(ctrl.statuses.get(id), bucketName); };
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
        ctrl.statuses = new Map(ctrl.backend.store.rows().map(function (r) { return [r.alert_id, r]; }));
      }
    };
    ctrl.open = function (id) { openAlert(id); };

    function rerenderMap() {
      var fa = window.ForestAlert;
      if (fa && typeof fa.rerender === 'function') fa.rerender();
    }
    function paintAuth() {
      var label = ctrl.actor ? (ctrl.actor.nombre || 'Cuenta') : 'Entrar';
      ['auth-btn', 'menu-auth'].forEach(function (id) {
        var btn = document.getElementById(id);
        if (!btn) return;
        btn.hidden = false;
        btn.textContent = label;
        btn.setAttribute('aria-haspopup', 'dialog');
      });
    }
    function showBanner(text) {
      var el = document.getElementById('v-banner');
      if (!el) return;
      if (!text) { el.hidden = true; el.textContent = ''; }
      else { el.hidden = false; el.textContent = text; }
      window.dispatchEvent(new Event('resize'));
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
      document.querySelectorAll('#v-body .v-btn, #v-body .v-touch').forEach(function (b) { b.disabled = on; });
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
    function pointOf(id) {
      for (var i = 0; i < ctrl.points.length; i += 1) if (ctrl.points[i].id === id) return ctrl.points[i];
      return null;
    }

    async function ensureFuncionarios() {
      if (!ctrl.actor || ctrl.actor.rol !== 'coordinador') { ctrl.funcionarios = []; return; }
      ctrl.funcionarios = await ctrl.backend.listFuncionarios();
    }
    async function reloadStatuses() {
      if (ctrl.mode === 'demo') {
        ctrl.statuses = new Map(ctrl.backend.store.rows().map(function (r) { return [r.alert_id, r]; }));
        return;
      }
      var rows = await ctrl.backend.loadStatuses();
      ctrl.statuses = new Map(rows.map(function (r) { return [r.alert_id, r]; }));
    }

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
          + '<p class="links"><a href="https://www.google.com/maps/search/?api=1&query='
          + Number(p.lat).toFixed(5) + ',' + Number(p.lon).toFixed(5)
          + '" target="_blank" rel="noopener">Google Maps</a></p>'
        : '<p class="hint">' + esc(id) + '</p>';
      body.innerHTML = where + '<p>' + badgeHtml(s) + '</p>'
        + (s.asignado_nombre ? '<p>Asignada a <b>' + esc(s.asignado_nombre) + '</b></p>' : '')
        + (s.nota ? '<p class="hint">Nota: ' + esc(s.nota) + '</p>' : '')
        + '<div id="v-actions"></div><p id="v-msg" class="v-msg" role="status" aria-live="polite"></p>'
        + '<h3 class="v-sub">Historial</h3><div id="v-hist"><p class="hint">Cargando historial…</p></div>';
      renderActions(id, s);
      try {
        var rows = await ctrl.backend.history(id);
        var hist = document.getElementById('v-hist');
        if (hist) hist.innerHTML = historyHtml(rows);
      } catch (e) {
        var histErr = document.getElementById('v-hist');
        if (histErr) histErr.innerHTML = '<p class="v-msg err">' + esc(humanError(e)) + '</p>';
      }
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
      var nota = '<label class="v-field">Nota (opcional)<textarea id="v-nota" maxlength="500" rows="3"></textarea></label>';
      var radios = '<fieldset class="v-outcomes"><legend>Resultado de la verificación</legend>'
        + Object.keys(RESULTADOS).map(function (key) {
          var checked = s.resultado === key ? ' checked' : '';
          return '<label class="v-choice"><input type="radio" name="resultado" value="' + key + '"' + checked + '> '
            + esc(RESULTADOS[key]) + '</label>';
        }).join('') + '</fieldset>';
      if (actor.rol === 'funcionario') {
        box.innerHTML = radios + nota
          + '<div class="v-actions"><button type="button" class="v-btn primary" data-v-save>Guardar verificación</button></div>';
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
      box.innerHTML = assign + radios + nota
        + '<div class="v-actions">'
        + '<button type="button" class="v-btn primary" data-v-save>Guardar como verificado</button>'
        + '<button type="button" class="v-btn" data-v-pend>Volver a pendiente</button>'
        + '</div>';
      var assignBtn = box.querySelector('[data-v-assign]');
      if (assignBtn) assignBtn.addEventListener('click', function () { saveAsignar(id); });
      box.querySelector('[data-v-save]').addEventListener('click', function () {
        saveVerificado(id, s.asignado_a || null);
      });
      box.querySelector('[data-v-pend]').addEventListener('click', function () { savePendiente(id); });
    }

    function notaValue() {
      var el = document.getElementById('v-nota');
      return el ? el.value : '';
    }
    async function commit(input) {
      try {
        setBusy(true);
        var prev = ctrl.statuses.get(input.alert_id) || null;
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
    function saveAsignar(id) {
      var sel = document.getElementById('v-func');
      if (!sel || !sel.value) { flash('Elija un funcionario.', true); return; }
      commit({ alert_id: id, estado: 'en_proceso', asignado_a: sel.value, nota: notaValue() });
    }
    function saveVerificado(id, asignado) {
      var checked = document.querySelector('#v-actions input[name="resultado"]:checked');
      if (!checked) { flash('Elija el resultado: falsa alarma, otro fuego o incendio forestal.', true); return; }
      commit({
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
          + '</div><p id="v-msg" class="v-msg" role="status" aria-live="polite"></p></form>';
        body.querySelector('[data-v-in]').addEventListener('click', onSignIn);
        body.querySelector('[data-v-up]').addEventListener('click', onSignUp);
        body.querySelector('[data-v-link]').addEventListener('click', onLink);
        var email = body.querySelector('#v-email');
        if (email) email.focus();
        return;
      }
      var rolTxt = ctrl.actor.rol === 'coordinador'
        ? 'Coordinador: puede asignar cualquier alerta y cambiar cualquier estado.'
        : ctrl.actor.rol === 'funcionario'
          ? 'Funcionario: solo puede verificar las alertas que le asignaron.'
          : 'Su cuenta aún no tiene un rol. Pida que le inviten con este correo.';
      var invite = '';
      if (ctrl.actor.rol === 'coordinador') {
        invite = '<h3 class="v-sub">Invitar</h3>'
          + '<label class="v-field">Correo<input id="v-inv-email" type="email" autocomplete="off"></label>'
          + '<label class="v-field">Rol<select id="v-inv-rol"><option value="funcionario">Funcionario</option>'
          + '<option value="coordinador">Coordinador</option></select></label>'
          + '<div class="v-actions"><button type="button" class="v-btn primary" data-v-inv>Preparar cuenta</button></div>';
      }
      body.innerHTML = '<p>' + esc(ctrl.actor.email) + '</p><p>' + esc(rolTxt) + '</p>'
        + '<label class="v-field">Nombre<input id="v-nombre" type="text" maxlength="80" value="' + esc(ctrl.actor.nombre || '') + '"></label>'
        + '<div class="v-actions"><button type="button" class="v-btn" data-v-name>Guardar nombre</button>'
        + '<button type="button" class="v-btn" data-v-out>Salir</button></div>'
        + invite + '<p id="v-msg" class="v-msg" role="status" aria-live="polite"></p>';
      body.querySelector('[data-v-name]').addEventListener('click', onNombre);
      body.querySelector('[data-v-out]').addEventListener('click', onSignOut);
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
      ctrl.actor = await ctrl.backend.current();
      paintAuth();
      await ensureFuncionarios();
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
        paintAuth();
        flash('Nombre guardado.');
        setBusy(false);
      } catch (e) { flash(humanError(e), true); setBusy(false); }
    }
    async function onSignOut() {
      await ctrl.backend.signOut();
      ctrl.actor = null;
      ctrl.funcionarios = [];
      paintAuth();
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

    var mode = decideMode(window.FORESTALERT_SUPABASE, window.location ? window.location.search : '');
    ctrl.mode = mode;
    if (mode === 'off') return ctrl;

    if (mode === 'demo') {
      var store = createStore(demoUsers());
      ctrl.backend = {
        store: store,
        signIn: function (email, password) { return Promise.resolve(store.signIn(email, password)); },
        signUp: function () { return Promise.reject(new Error('En la vista de prueba entre con la contraseña demo.')); },
        sendLink: function () { return Promise.reject(new Error('En la vista de prueba no se envían correos. Entre con la contraseña demo.')); },
        signOut: function () { store.signOut(); return Promise.resolve(); },
        current: function () { return Promise.resolve(store.current()); },
        updateNombre: function (nombre) { return Promise.resolve(store.updateNombre(nombre)); },
        listFuncionarios: function () { return Promise.resolve(store.listFuncionarios()); },
        invite: function (email, rol) { return Promise.resolve(store.invite(email, rol)); },
        save: function (row) { return Promise.resolve(store.save(row)); },
        history: function (id) { return Promise.resolve(store.historyFor(id)); },
      };
      ctrl.enabled = true;
      bindChrome();
      return ctrl;
    }

    startSupabase(window, ctrl, bindChrome, paintAuth, showBanner, reloadStatuses, ensureFuncionarios, rerenderMap);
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

  function startSupabase(window, ctrl, bindChrome, paintAuth, showBanner, reloadStatuses, ensureFuncionarios, rerenderMap) {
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
        refreshSession().then(rerenderMap).catch(function () { /* sigue el mapa */ });
      });
      ctrl.enabled = true;
      bindChrome();
      return refreshSession();
    }).then(function () {
      return reloadStatuses().catch(function (e) {
        showBanner('No se pudieron cargar los estados de verificación. El mapa sigue disponible.');
        if (typeof console !== 'undefined') console.error(e);
      });
    }).then(function () {
      rerenderMap();
      setInterval(function () {
        reloadStatuses().then(rerenderMap).catch(function () { /* sigue el mapa */ });
      }, 60000);
    }).catch(function (e) {
      showBanner(humanError(e));
    });

    function refreshSession() {
      return ctrl.backend.current().then(function (actor) {
        ctrl.actor = actor;
        paintAuth();
        return ensureFuncionarios();
      });
    }

    function supabaseBackend(client) {
      return {
        signIn: function (email, password) {
          return client.auth.signInWithPassword({ email: email, password: password }).then(function (res) {
            if (res.error) throw res.error;
            return refreshSession().then(function () { return ctrl.actor; });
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
              return refreshSession().then(function () { return 'Cuenta creada.'; });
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
            var session = res.data && res.data.session;
            if (!session) return null;
            return client.from('profiles').select('id,email,nombre,rol').eq('id', session.user.id).maybeSingle()
              .then(function (out) {
                if (out.error) throw out.error;
                return out.data || null;
              });
          });
        },
        updateNombre: function (nombre) {
          return client.auth.getSession().then(function (res) {
            var session = res.data && res.data.session;
            if (!session) throw new Error('Entre para cambiar su nombre.');
            return client.from('profiles').update({ nombre: nombre }).eq('id', session.user.id).select('id,email,nombre,rol').single();
          }).then(function (out) {
            if (out.error) throw out.error;
            return out.data;
          });
        },
        listFuncionarios: function () {
          return client.from('profiles').select('id,email,nombre,rol').eq('rol', 'funcionario').order('nombre')
            .then(function (out) {
              if (out.error) throw out.error;
              return out.data || [];
            });
        },
        invite: function (email, rol) {
          return client.rpc('preparar_cuenta', { p_email: email, p_rol: rol }).then(function (out) {
            if (out.error) throw out.error;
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
                if (out.error) throw out.error;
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
              if (out.error) throw out.error;
              return out.data || [];
            });
        },
        save: function (row) {
          var payload = {
            alert_id: row.alert_id,
            estado: row.estado,
            resultado: row.resultado,
            asignado_a: row.asignado_a,
            nota: row.nota,
          };
          var q = ctrl.actor && ctrl.actor.rol === 'funcionario'
            ? client.from('alert_status').update(payload).eq('alert_id', row.alert_id).select().single()
            : client.from('alert_status').upsert(payload, { onConflict: 'alert_id' }).select().single();
          return q.then(function (out) {
            if (out.error) throw out.error;
            return out.data;
          });
        },
      };
    }
  }

  return {
    ESTADOS: ESTADOS,
    RESULTADOS: RESULTADOS,
    alertId: alertId,
    round4: round4,
    isConfigured: isConfigured,
    decideMode: decideMode,
    bucketOf: bucketOf,
    passesFilterOf: passesFilterOf,
    markerOptionsOf: markerOptionsOf,
    normalizeWrite: normalizeWrite,
    createStore: createStore,
    demoUsers: demoUsers,
    seedDemo: seedDemo,
    humanError: humanError,
    boot: boot,
  };
});
