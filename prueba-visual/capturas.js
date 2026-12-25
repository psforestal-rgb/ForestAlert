// Capturas a 360 px (claro y oscuro) del mapa con los colores de antigüedad de la deforestación.
const { chromium } = require('playwright');
const fs = require('fs');
const OUT = 'prueba-visual/capturas';
fs.mkdirSync(OUT, { recursive: true });
const BASE = 'http://127.0.0.1:8000/';
const views = {
  zonas: { lat: 9.66, lon: -83.70, zoom: 10 },
  pixeles: { lat: 9.68, lon: -83.445, zoom: 14 },
};
(async () => {
  const browser = await chromium.launch();
  const log = [];
  for (const scheme of ['light', 'dark']) {
    for (const base of ['osm', 'sat', 'claro']) {
      for (const [vname, v] of Object.entries(views)) {
        for (const periodo of [null, 7]) {
          if (periodo && (base !== 'osm' || vname !== 'zonas')) continue;
          const ctx = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, colorScheme: scheme, isMobile: true, hasTouch: true });
          await ctx.addInitScript(([prefs, snap]) => {
            localStorage.setItem('forestalert.prefs.v1', JSON.stringify(prefs));
            sessionStorage.setItem('forestalert.recarga.v1', JSON.stringify(Object.assign({ t: Date.now() }, snap)));
          }, [{ base, defoPeriod: periodo, defoPeriodElegido: true }, v]);
          const page = await ctx.newPage();
          page.on('console', (m) => { if (m.type() === 'error') log.push(`${scheme}/${base}/${vname}: ${m.text()}`); });
          page.on('pageerror', (e) => log.push(`${scheme}/${base}/${vname} PAGEERROR: ${e.message}`));
          await page.goto(BASE, { waitUntil: 'load' });
          await page.waitForTimeout(6000);
          const name = `${scheme}-${base}-${vname}${periodo ? '-7dias' : ''}`;
          await page.screenshot({ path: `${OUT}/${name}.png` });
          // Leyenda abierta
          try {
            await page.click('#more-btn');
            await page.click('#menu-legend');
            await page.waitForTimeout(800);
            await page.evaluate(() => {
              const all = Array.from(document.querySelectorAll('.hint'));
              const h = all.find((e) => /antigüedad de la alerta/.test(e.textContent));
              if (h) h.scrollIntoView({ block: 'start' });
            });
            await page.waitForTimeout(400);
            await page.screenshot({ path: `${OUT}/${name}-leyenda.png` });
          } catch (e) { log.push(`${name} leyenda: ${e.message}`); }
          await ctx.close();
        }
      }
    }
  }
  // Ventanas de un píxel: centro del mapa sobre un píxel conocido a zoom 17 y toque en el centro.
  for (const [nombre, lat, lon] of [['mas-de-un-anio', 9.68705, -83.44185], ['reciente', 9.67425, -83.45025]]) {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await ctx.addInitScript(([prefs, snap]) => {
      localStorage.setItem('forestalert.prefs.v1', JSON.stringify(prefs));
      sessionStorage.setItem('forestalert.recarga.v1', JSON.stringify(Object.assign({ t: Date.now() }, snap)));
    }, [{ base: 'sat', defoPeriod: null, defoPeriodElegido: true }, { lat, lon, zoom: 17 }]);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => log.push(`ventana ${nombre} PAGEERROR: ${e.message}`));
    await page.goto(BASE, { waitUntil: 'load' });
    await page.waitForTimeout(6000);
    const box = await page.locator('.leaflet-container').first().boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${OUT}/ventana-${nombre}.png` });
    const txt = await page.locator('.leaflet-popup-content').first().innerText().catch(() => '');
    log.push(`ventana ${nombre}: ` + txt.replace(/\s+/g, ' ').slice(0, 500));
    if (nombre === 'reciente') {
      const leg = await page.evaluate(() => { const d = document.querySelector('.leaflet-control details'); return d ? d.innerText : ''; });
      log.push('leyenda: ' + leg.replace(/\s+/g, ' ').slice(0, 1500));
      const opts = await page.evaluate(() => Array.from(document.querySelectorAll('#f-defo-period option')).map((o) => o.textContent));
      log.push('periodos: ' + opts.join(' | '));
      const sum = await page.evaluate(() => (document.querySelector('#defo-summary') || {}).textContent || '');
      log.push('resumen deforestación: ' + sum);
    }
    await ctx.close();
  }
  fs.writeFileSync(`${OUT}/registro.txt`, log.join('\n') + '\n');
  await browser.close();
})();
