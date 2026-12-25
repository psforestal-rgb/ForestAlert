// Capturas a 360 px (claro y oscuro) del mapa con los colores de antigüedad de la deforestación.
const { chromium } = require('playwright');
const fs = require('fs');
const OUT = 'prueba-visual/capturas';
fs.mkdirSync(OUT, { recursive: true });
const BASE = 'http://127.0.0.1:8000/';
const views = {
  zonas: { lat: 9.66, lon: -83.70, zoom: 10 },
  pixeles: { lat: 9.6966, lon: -83.4894, zoom: 14 },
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
            const det = page.locator('.leaflet-control details[open], details.legend[open]').first();
            await page.screenshot({ path: `${OUT}/${name}-leyenda.png` });
            if (await det.count()) await det.screenshot({ path: `${OUT}/${name}-leyenda-recorte.png` });
          } catch (e) { log.push(`${name} leyenda: ${e.message}`); }
          await ctx.close();
        }
      }
    }
  }
  // Ventana de un píxel antiguo (clic en el centro del mapa a zoom 14)
  {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await ctx.addInitScript(([prefs, snap]) => {
      localStorage.setItem('forestalert.prefs.v1', JSON.stringify(prefs));
      sessionStorage.setItem('forestalert.recarga.v1', JSON.stringify(Object.assign({ t: Date.now() }, snap)));
    }, [{ base: 'sat', defoPeriod: null, defoPeriodElegido: true }, { lat: 9.6966, lon: -83.4894, zoom: 15 }]);
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: 'load' });
    await page.waitForTimeout(6000);
    const paths = page.locator('path.leaflet-interactive');
    const n = await paths.count();
    log.push(`cuadros interactivos a zoom 15: ${n}`);
    for (let i = n - 1; i >= 0 && i >= n - 40; i -= 1) {
      try {
        await paths.nth(i).click({ timeout: 1500, force: true });
        await page.waitForTimeout(600);
        if (await page.locator('.leaflet-popup-content').count()) break;
      } catch (e) { /* siguiente */ }
    }
    await page.screenshot({ path: `${OUT}/ventana-pixel.png` });
    const txt = await page.locator('.leaflet-popup-content').first().innerText().catch(() => '');
    log.push('ventana: ' + txt.replace(/\s+/g, ' ').slice(0, 400));
    const leg = await page.evaluate(() => { const d = document.querySelector('.leaflet-control details'); return d ? d.innerText : ''; });
    log.push('leyenda: ' + leg.replace(/\s+/g, ' ').slice(0, 900));
    const opts = await page.evaluate(() => Array.from(document.querySelectorAll('#f-defo-period option')).map((o) => o.textContent));
    log.push('periodos: ' + opts.join(' | '));
    await ctx.close();
  }
  fs.writeFileSync(`${OUT}/registro.txt`, log.join('\n') + '\n');
  await browser.close();
})();
