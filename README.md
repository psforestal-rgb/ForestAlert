# ForestAlert 🔥🌳

Sistema gratuito de **alertas de incendios forestales y deforestación** que consulta
servicios satelitales públicos y envía mensajes a **Telegram, WhatsApp (grupo, con su
cuenta), email, ntfy (push al móvil) y Discord**.

| Tipo de alerta | Fuente | Qué detecta | Latencia típica |
|---|---|---|---|
| 🔥 Incendio activo | **NASA FIRMS** (VIIRS S-NPP, NOAA-20, NOAA-21, MODIS) | Focos de calor detectados por satélite | ~3 h tras el paso del satélite |
| ⚠️ Riesgo de incendio | **Open-Meteo** + índice de Fosberg (FFWI) | Condiciones meteorológicas favorables a la propagación (pronóstico 48 h) | Pronóstico |
| 🌳 Deforestación | **Global Forest Watch**: alertas integradas (GLAD-L + GLAD-S2 + RADD) y **DIST-ALERT** | Pérdida/perturbación de cobertura vegetal | Días a semanas |

Todo funciona con planes gratuitos: no hace falta pagar ningún servicio.

---

## Cómo funciona

```
              ┌──────────── cada 30-60 min ────────────┐
              ▼                                        │
  NASA FIRMS ─┐                                        │
  GFW API ────┼─► filtra por su área ─► descarta lo ya ─► agrupa en focos ─► Telegram / WhatsApp /
  Open-Meteo ─┘   (bbox o polígono)    enviado (estado)   y redacta mensaje   email / ntfy / Discord
```

- **Sin duplicados**: guarda en `state/state.json` qué detecciones ya avisó.
- **Primera ejecución sin avalancha**: registra lo existente y envía solo "✅ monitoreo iniciado".
  Después avisa solo de lo nuevo (configurable con `send_on_first_run`).
- **Agrupación**: las detecciones a menos de `cluster_km` (2 km) se resumen como un solo foco,
  ordenados por potencia radiativa (FRP).
- **Resiliencia**: reintentos HTTP; si una fuente cae, el resto sigue y se avisa una sola vez
  al día de la incidencia; si un canal falla, la alerta se reintenta en el siguiente ciclo
  (salvo que otro canal ya la haya entregado).

Ejemplo de mensaje:

```
🔥 ALERTA: posibles incendios activos

Área: Reserva El Bosque
Detecciones nuevas: 9 (confianza alta: 4) en 2 foco(s)

1) 7 detección(es) · FRP máx 38.5 MW · conf. alta/nominal
   Última: 2026-12-03 13:42 (America/Bogota) · VIIRS_NOAA20_NRT, VIIRS_SNPP_NRT
   https://www.google.com/maps/search/?api=1&query=-9.98112,-63.00410
2) 2 detección(es) · FRP máx 6.1 MW · conf. nominal
   ...
Mapa FIRMS: https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@-63.0041,-9.9811,11.0z
Fuente: NASA FIRMS. Un foco de calor puede ser fuego agrícola, industrial o un falso positivo: verificar.
```

---

## Elegir cómo desplegarlo (gratis)

| Opción | Coste | WhatsApp | Requisitos |
|---|---|---|---|
| **A. GitHub Actions** (recomendado para empezar) | 0 € | Solo si la pasarela de WhatsApp está en otra máquina accesible por Internet | Cuenta de GitHub |
| **B. Servidor propio con Docker** | 0 € (PC/Raspberry Pi propia, o VM "Always Free" de Oracle Cloud) | ✅ Sí, todo en la misma máquina | Máquina encendida 24 h |

**Por qué WhatsApp necesita una máquina encendida**: no existe una API oficial y gratuita
que permita a una cuenta personal escribir en un grupo. La API oficial de Meta (WhatsApp
Cloud API) exige número de empresa, cobra los mensajes iniciados por la empresa y no está
pensada para grupos personales. La única vía gratuita con *su* cuenta es vincularla como
"dispositivo vinculado" (como WhatsApp Web) con la librería no oficial **Baileys**, y esa
sesión debe permanecer conectada.

> ⚠️ **Riesgo**: automatizar una cuenta personal infringe las condiciones de uso de WhatsApp
> y puede provocar la **suspensión de la cuenta**. Para reducirlo: use un número secundario
> si puede, envíe solo a su grupo, mantenga el bajo volumen que produce esta app (pausa mínima
> de 4 s entre mensajes) y **active también Telegram** como canal de respaldo.
> Telegram es oficial, gratuito, admite grupos y no tiene este riesgo.

---

## Paso 1 – Claves gratuitas de las fuentes

### NASA FIRMS (`FIRMS_MAP_KEY`) – recomendado
1. Vaya a <https://firms.modaps.eosdis.nasa.gov/api/map_key/>, introduzca su email y recibirá la clave.
2. Sin clave la app también funciona: descarga los CSV globales de las últimas 24 h (más pesados).

### Global Forest Watch (`GFW_API_KEY`) – para deforestación
1. Cree una cuenta gratuita en <https://www.globalforestwatch.org> (menú *My GFW*).
2. Genere la clave con la propia app:
   ```bash
   pip install -r requirements.txt
   python -m forestalert gfw-key
   ```
   Pide su usuario y contraseña de GFW (no se guardan) y muestra la API key.
3. Si no define `GFW_API_KEY`, la fuente GFW se desactiva sola (`enabled: auto`).

### Open-Meteo
No necesita clave (uso no comercial gratuito).

## Paso 2 – Canales de aviso

### Telegram (recomendado, oficial y gratis)
1. En Telegram hable con **@BotFather** → `/newbot` → copie el token (`TELEGRAM_BOT_TOKEN`).
2. Cree un grupo, añada su bot y escriba en el grupo `/start@NombreDeSuBot` (por defecto
   los bots solo reciben comandos en grupos).
3. Abra `https://api.telegram.org/bot<TOKEN>/getUpdates` y copie `chat.id`
   (en grupos es un número negativo, p. ej. `-1001234567890`) → `TELEGRAM_CHAT_ID`.

### WhatsApp (grupo, con su cuenta) – requiere opción B
1. Genere un token para la pasarela: `openssl rand -hex 24` → `WA_GATEWAY_TOKEN`.
2. Arranque la pasarela (ver opción B) y vincule su teléfono:
   *WhatsApp → Ajustes → Dispositivos vinculados → Vincular dispositivo* y escanee el QR de
   `docker compose logs -f whatsapp`. Alternativa sin QR: defina `WA_PAIRING_NUMBER`
   (su número con prefijo de país, solo dígitos) y use *Vincular con número de teléfono*.
3. Obtenga el identificador del grupo:
   ```bash
   curl -s -H "Authorization: Bearer $WA_GATEWAY_TOKEN" http://127.0.0.1:3000/groups
   ```
   Copie el `id` del grupo (termina en `@g.us`) → `WA_GROUP_JID`.
4. La sesión se guarda en `data/whatsapp/`. Si cierra la sesión desde el teléfono,
   borre esa carpeta y vuelva a vincular.

### Email
Con Gmail: active la verificación en dos pasos y cree una *contraseña de aplicación*.
`SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER`/`SMTP_FROM` = su dirección,
`SMTP_PASSWORD` = contraseña de aplicación, `ALERT_EMAILS` = destinatarios separados por comas.

### ntfy (push al móvil sin cuenta)
Instale la app **ntfy**, suscríbase a un tema con nombre largo y difícil de adivinar
(p. ej. `forestalert-7f3k9q2x`) y póngalo en `NTFY_TOPIC`. Los temas de ntfy.sh son
públicos para quien conozca el nombre.

### Discord
Ajustes del canal → Integraciones → Webhooks → copiar URL → `DISCORD_WEBHOOK_URL`.

Todos los canales usan `enabled: auto`: se activan solos cuando sus datos están definidos.

## Paso 3 – Definir sus áreas

Edite `config.yaml`. Cada área se define por rectángulo o por polígono:

```yaml
areas:
  - id: reserva
    name: "Reserva El Bosque"
    bbox: [-74.20, 4.50, -73.90, 4.80]      # [oeste, sur, este, norte] en grados decimales
  - id: finca
    name: "Finca La Esperanza"
    geojson: "areas/finca.geojson"           # Polygon / MultiPolygon
    channels: [telegram]                      # opcional: solo estos canales
```

Para dibujar un polígono y descargarlo como GeoJSON puede usar <https://geojson.io>.
Recomendación: áreas de hasta unos miles de km² por entrada; GFW limita el tamaño de las
consultas sobre geometrías personalizadas. Para regiones mayores, divídalas en varias áreas.

Otros ajustes útiles en `config.yaml`:
- `firms.min_confidence` (`low`/`nominal`/`high`) y `firms.min_frp` para reducir falsos positivos.
- `firms.exclude_points`: fuentes de calor fijas (industrias, quemadores de gas): `[[lat, lon, radio_km]]`.
- `gfw.datasets[].min_confidence` (`nominal`/`high`/`highest`).
- `fire_weather.levels`: umbrales del índice FFWI (por defecto alto ≥ 50, muy alto ≥ 75).
- `timezone`: zona horaria IANA para mostrar las horas (p. ej. `Europe/Madrid`, `America/Lima`).

## Paso 4 – Desplegar

### Opción A: GitHub Actions (sin servidor)
1. En el repositorio: *Settings → Secrets and variables → Actions → New repository secret*
   y cree los secretos que vaya a usar: `FIRMS_MAP_KEY`, `GFW_API_KEY`, `TELEGRAM_BOT_TOKEN`,
   `TELEGRAM_CHAT_ID`, `SMTP_*`, `ALERT_EMAILS`, `NTFY_TOPIC`, `DISCORD_WEBHOOK_URL`…
   Opcional: en *Variables*, `FORESTALERT_TZ`.
2. Suba su `config.yaml` (no contiene secretos).
3. *Actions → ForestAlert → Run workflow*. Marque "Simulación" la primera vez para ver los
   mensajes en el registro sin enviarlos. Después se ejecuta solo cada hora.

Notas: en repositorios **privados** el plan gratuito incluye 2 000 min/mes (cada ejecución
tarda ~1 min → ~720 min/mes); en **públicos** es ilimitado. GitHub **desactiva los
workflows programados tras 60 días sin actividad en el repositorio** (le avisa por email);
basta con volver a activarlo o hacer un commit. El estado se guarda en la caché de Actions.

WhatsApp desde Actions solo es posible si la pasarela corre en otra máquina y es accesible
por HTTPS (p. ej. con un túnel gratuito de Cloudflare), definiendo `WA_GATEWAY_URL`,
`WA_GATEWAY_TOKEN` y `WA_GROUP_JID` como secretos. Si va a tener una máquina encendida de
todos modos, la opción B es más sencilla.

### Opción B: servidor propio con Docker (incluye WhatsApp)
Sirve un PC, una Raspberry Pi 4/5, o una VM gratuita (p. ej. Oracle Cloud *Always Free*).

```bash
git clone <su-repo> forestalert && cd forestalert
cp .env.example .env && nano .env          # rellenar claves y canales
docker compose --profile whatsapp up -d --build
docker compose logs -f whatsapp            # escanear el QR (solo la primera vez)
curl -s -H "Authorization: Bearer <WA_GATEWAY_TOKEN>" http://127.0.0.1:3000/groups
# poner el id del grupo en WA_GROUP_JID dentro de .env y:
docker compose up -d
docker compose exec forestalert python -m forestalert test-notify
```

Sin WhatsApp: `docker compose up -d --build` (sin `--profile whatsapp`).

Sin Docker: `pip install -r requirements.txt`, exporte las variables y ejecute
`python -m forestalert loop`, o programe `python -m forestalert run` con `cron`.
La pasarela: `cd whatsapp-gateway && npm ci && WA_GATEWAY_TOKEN=... node index.js`.

## Comandos

```bash
python -m forestalert check          # valida configuración, clave FIRMS y campos de GFW
python -m forestalert test-notify    # mensaje de prueba por todos los canales activos
python -m forestalert run --dry-run  # muestra los mensajes sin enviar ni guardar estado
python -m forestalert run            # una ejecución (cron / Actions). Código 2 si falló algún envío
python -m forestalert loop           # continuo (FORESTALERT_INTERVAL, por defecto 1800 s)
python -m forestalert gfw-key        # crea una API key de Global Forest Watch
```

## Pruebas

```bash
pip install -r requirements-dev.txt
python -m pytest -q
```

Las pruebas simulan las respuestas de FIRMS, GFW, Open-Meteo y Telegram: verifican el
análisis de datos, filtros por área/confianza, agrupación, deduplicación, arranque,
reintentos de envío y troceado de mensajes.

---

## Limitaciones (léalas)

- **Un foco FIRMS no siempre es un incendio forestal**: puede ser una quema agrícola,
  una industria, un volcán o un reflejo. Los mensajes lo indican; use `exclude_points`,
  `min_confidence` y `min_frp` para afinar. Las nubes y el humo denso impiden detectar.
- **Las alertas de deforestación llegan con retraso**: la fecha mostrada es la de la
  detección; GFW puede publicarla días o semanas después (por eso `lookback_days: 45`).
  Las alertas de confianza baja/nominal pueden ser falsas y confirmarse más tarde.
- **El índice de Fosberg es solo meteorológico**: no tiene en cuenta la sequedad del
  combustible ni la sequía acumulada. Indica condiciones favorables a la propagación, no
  la presencia de fuego. Para Europa, el FWI de EFFIS es una referencia más completa.
- **WhatsApp no oficial**: ver el aviso de riesgo arriba. Mantenga Telegram como respaldo.
- **Verificación**: el código está probado con respuestas simuladas según los formatos
  documentados de cada API. Los nombres de los campos de fecha/confianza de GFW se
  descubren en vivo (`/fields`); ejecute `python -m forestalert check` y
  `run --dry-run` tras configurar las claves para confirmarlo con sus datos reales.

## Otros servicios útiles (no integrados todavía)

| Servicio | Ámbito | Utilidad |
|---|---|---|
| EFFIS / GWIS (Copernicus) | Europa / global | Peligro de incendio (FWI) y áreas quemadas |
| INPE Queimadas / DETER | Brasil | Focos de calor y deforestación oficiales de Brasil |
| MapBiomas Alerta | Latinoamérica | Alertas de deforestación validadas |
| Copernicus EMS | Global | Cartografía de emergencias activadas |

Se pueden añadir como nuevas fuentes en `forestalert/sources/` siguiendo la interfaz
`fetch(area) -> (eventos, errores)`.

## Estructura

```
forestalert/
  sources/firms.py        NASA FIRMS (API de área o CSV global 24 h)
  sources/gfw.py          Global Forest Watch Data API
  sources/fireweather.py  Open-Meteo + índice de Fosberg
  notifiers/__init__.py   Telegram, WhatsApp, email, ntfy, Discord
  app.py                  orquestación, deduplicación, arranque, reintentos
  messages.py             redacción de mensajes en español
  grouping.py             agrupación de detecciones en focos
  geo.py, state.py, config.py, cli.py
whatsapp-gateway/         pasarela WhatsApp (Node.js + Baileys)
.github/workflows/        ejecución programada gratuita
config.yaml               áreas, fuentes y canales (sin secretos)
```

Datos: NASA FIRMS (LANCE/EOSDIS), Global Forest Watch (WRI, UMD, Wageningen University),
Open-Meteo (CC BY 4.0). Cite las fuentes si difunde las alertas.
