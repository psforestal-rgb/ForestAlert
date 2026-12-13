// Pruebas del botón 🔄 de la barra superior (bloque «botón de actualizar» de site/app.js),
// con dobles de prueba en lugar de la página, el mapa y GitHub: node tests/actualizar.test.cjs
const fs = require('fs');
const vm = require('vm');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'site', 'app.js'), 'utf8');
const a = src.indexOf('  // ------------------------------------------------------- botón de actualizar');
const b = src.indexOf('  // ---------------------------------------------------------------- ajustes');
if (a < 0 || b < 0) throw new Error('bloque no encontrado');
const block = src.slice(a, b);
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('FALLA:', m); } else console.log('ok -', m); };

function make(opts) {
  const log = { toasts: [], gh: [], tabs: [], loads: 0, inter: [] };
  const btn = { disabled: false, classList: { s: new Set(), toggle(c, on) { on ? this.s.add(c) : this.s.delete(c); }, contains(c) { return this.s.has(c); } },
    title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const box = { hidden: false, open: false };
  const input = { focused: false, focus() { this.focused = true; } };
  const accBox = { hidden: false, open: false };
  const accInput = { focused: false, focus() { this.focused = true; } };
  const timers = [];
  const ctx = {
    navigator: { onLine: opts.online !== false },
    LIVE: { generado: '2026-12-12T12:01:02Z' }, DATA: null,
    $: (s) => ({ '#refresh-btn': btn, '#gh-box': box, '#gh-token': input, '#acc-box': accBox, '#acc-code': accInput })[s] || null,
    toast: (m) => log.toasts.push(m),
    fmtDateTime: (x) => x,
    repo: () => (opts.repo === null ? null : { nombre: 'u/ForestAlert', rama: 'main', workflow: 'forestalert.yml' }),
    getToken: () => opts.token || '',
    interUrl: () => (opts.inter ? 'https://intermediario.example' : ''),
    getCode: () => (opts.inter && opts.code) || '',
    inter: async (p, o) => { log.inter.push([p, o]); if (opts.interError) { const e = new Error(opts.interError); e.status = opts.interStatus; throw e; } return opts.interRes || { pedida: true }; },
    selectTab: (n) => log.tabs.push(n),
    gh: async (p, o) => { log.gh.push([p, o]); if (opts.ghError) throw new Error(opts.ghError); return null; },
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].dead = true; },
    Date: { now: () => ctx.__now }, __now: 0,
  };
  ctx.loadData = async () => { log.loads++; if (opts.onLoad) opts.onLoad(ctx, log.loads); };
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.refreshNow = refreshNow; this.watchNewData = watchNewData; this.publishedAt = publishedAt;', ctx);
  return { ctx, log, btn, box, input, accBox, accInput, timers };
}
const tickAll = async (t) => { for (const x of t.timers) if (!x.dead) await x.fn(); };

(async () => {
  // 1) Ya había datos nuevos publicados: no pide ejecución.
  let t = make({ token: 'x', onLoad: (c) => { c.LIVE = { generado: '2026-12-12T15:05:00Z' }; } });
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 0, 'con datos nuevos ya publicados no se pide ejecución');
  ok(/Mapa al día/.test(t.log.toasts[0]), 'avisa «Mapa al día»');
  ok(!t.btn.disabled, 'botón libre al terminar');

  // 2) Sin token: lleva a Ajustes y abre «Guardar en GitHub».
  t = make({});
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 0 && t.log.tabs[0] === 'ajustes', 'sin token va a Ajustes sin llamar a GitHub');
  ok(t.box.open && t.input.focused, 'abre la caja del token y enfoca el campo');
  ok(!t.btn.disabled, 'botón libre sin token');

  // 3) Con token: pide la ejecución y espera la publicación nueva.
  t = make({ token: 'x' });
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 1, 'pide una ejecución');
  ok(t.log.gh[0][0] === '/repos/u/ForestAlert/actions/workflows/forestalert.yml/dispatches', 'ruta de dispatch correcta');
  ok(t.log.gh[0][1].method === 'POST' && JSON.parse(t.log.gh[0][1].body).ref === 'main', 'POST con ref main');
  ok(t.btn.disabled && t.btn.classList.contains('is-busy'), 'botón girando mientras espera');
  ok(t.timers.length === 1 && t.timers[0].ms === 30000, 'vuelve a leer cada 30 s');
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 1, 'un segundo toque mientras espera no pide otra ejecución');
  await tickAll(t);
  ok(t.btn.disabled, 'sigue esperando si no hay datos nuevos');
  t.ctx.LIVE = { generado: '2026-12-12T16:10:00Z' };
  await tickAll(t);
  ok(!t.btn.disabled && /Mapa actualizado/.test(t.log.toasts.at(-1)), 'al llegar datos nuevos avisa y libera el botón');
  ok(t.timers[0].dead, 'deja de vigilar');

  // 4) Plazo agotado.
  t = make({ token: 'x' });
  await t.ctx.refreshNow();
  t.ctx.__now = 15 * 60 * 1000 + 1;
  await tickAll(t);
  ok(!t.btn.disabled && /15 minutos/.test(t.log.toasts.at(-1)), 'a los 15 min sin datos avisa y libera el botón');

  // 5) Token rechazado.
  t = make({ token: 'x', ghError: 'GitHub 401: token no válido o caducado' });
  await t.ctx.refreshNow();
  ok(t.log.tabs[0] === 'ajustes' && /401/.test(t.log.toasts.at(-1)) && !t.btn.disabled, 'token rechazado: lleva a Ajustes con el motivo');

  // 6) Error de red de GitHub.
  t = make({ token: 'x', ghError: 'Failed to fetch' });
  await t.ctx.refreshNow();
  ok(t.log.tabs.length === 0 && /Failed to fetch/.test(t.log.toasts.at(-1)), 'otro error: lo muestra sin mover de pestaña');

  // 7) Sin conexión.
  t = make({ token: 'x', online: false });
  await t.ctx.refreshNow();
  ok(t.log.loads === 0 && t.log.gh.length === 0 && /Sin conexión/.test(t.log.toasts[0]), 'sin conexión no intenta nada');

  // 8) Publicación sin repositorio.
  t = make({ token: 'x', repo: null });
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 0 && /no indica su repositorio/.test(t.log.toasts[0]), 'sin repositorio solo recarga');

  // 9) Con intermediario y sin token ni código: lleva a escribir el código.
  t = make({ inter: true });
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 0 && t.log.inter.length === 0 && t.log.tabs[0] === 'ajustes', 'sin token ni código va a Ajustes');
  ok(t.accBox.open && t.accInput.focused && !t.box.open, 'abre la caja del código, no la del token');
  ok(/código de acceso/.test(t.log.toasts.at(-1)), 'pide el código de acceso');

  // 10) Con código: pide la ejecución al intermediario, no a GitHub.
  t = make({ inter: true, code: 'ABCD-EFGH-JKMN-PQRS' });
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 0 && t.log.inter.length === 1, 'pide la ejecución por el intermediario');
  ok(t.log.inter[0][0] === '/api/actualizar' && t.log.inter[0][1].method === 'POST', 'POST /api/actualizar');
  ok(/Ejecución pedida/.test(t.log.toasts.at(-1)) && t.btn.disabled && t.timers.length === 1, 'espera la publicación nueva');

  // 11) Con código, otra persona la pidió hace poco: no se pide otra, pero espera los datos.
  t = make({ inter: true, code: 'X', interRes: { pedida: false, en_curso: true } });
  await t.ctx.refreshNow();
  ok(/en curso/.test(t.log.toasts.at(-1)) && t.timers.length === 1, 'actualización en curso: avisa y espera');
  t = make({ inter: true, code: 'X', interRes: { pedida: false, en_curso: false } });
  await t.ctx.refreshNow();
  ok(/hace menos de 10 minutos/.test(t.log.toasts.at(-1)), 'pedida hace poco: avisa');

  // 12) Código anulado: lleva a Ajustes con el motivo.
  t = make({ inter: true, code: 'X', interError: 'Código de acceso no válido o anulado.', interStatus: 401 });
  await t.ctx.refreshNow();
  ok(t.log.tabs[0] === 'ajustes' && /anulado/.test(t.log.toasts.at(-1)) && !t.btn.disabled, 'código rechazado: a Ajustes, botón libre');

  // 13) Con token y código, se usa el token.
  t = make({ inter: true, code: 'X', token: 'tok' });
  await t.ctx.refreshNow();
  ok(t.log.gh.length === 1 && t.log.inter.length === 0, 'con token se usa GitHub directo');

  console.log(failures ? `${failures} FALLAS` : 'TODO OK');
  process.exit(failures ? 1 : 0);
})();
