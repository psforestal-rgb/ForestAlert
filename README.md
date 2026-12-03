# ForestAlert 🔥🌳

Sistema gratuito de **alertas de incendios forestales y deforestación** que consulta
servicios satelitales públicos y envía mensajes a **Telegram, WhatsApp (grupo con su cuenta,
o a su número con CallMeBot), email, ntfy (push al móvil) y Discord**.

| Tipo de alerta | Fuente | Qué detecta | Latencia típica |
|---|---|---|---|
| 🔥 Incendio activo | **NASA FIRMS** (VIIRS S-NPP, NOAA-20, NOAA-21, MODIS) | Focos de calor detectados por satélite | ~3 h tras el paso del satélite |
| ⚠️ Riesgo de incendio | **Open-Meteo** + índice de Fosberg (FFWI) | Condiciones meteorológicas favorables a la propagación (pronóstico 48 h) | Pronóstico |
| 🌳 Deforestación | **Global Forest Watch**: alertas integradas (GLAD-L + GLAD-S2 + RADD) y **DIST-ALERT** | Pérdida/perturbación de cobertura vegetal | Días a semanas |

Todo funciona con planes gratuitos: no hace falta pagar ningún servicio.

**Configuración incluida: Costa Rica**, con tres niveles de prioridad (decisión tomada en la
conversación previa archivada en `docs/conversation-archive/`):

| Nivel | Zona | Capa (`areas/`) |
|---|---|---|
| PRIORITARIA (1) | **BTMM** (unión de PN Los Quetzales, RB Cerro Las Vueltas, PN Tapantí-Macizo de la Muerte, RF Río Macho y RF Los Santos) **+ franja exterior de 1500 m** | `cr-btmm-buffer-1500m.geojson` |
| INTERMEDIA (2) | Todas las demás áreas silvestres protegidas (SINAC 2023, 173 entidades) | `cr-asp-sinac-2023.geojson` |
| BAJA (3) | Resto del territorio terrestre, incluidas islas e Isla del Coco | `cr-limite-terrestre-ign.geojson` (IGN 1:5000) |

Origen y verificación de las capas:
- **ASP**: descarga oficial de SINAC `Areas_Silvestres_Protegidas_v2023.zip` (agosto 2023).
- **Límite terrestre**: IGN `limiteprovincial_5k` (versión 20240703002), 7 provincias
  disueltas, obtenido de una **copia en ArcGIS Online** (los servidores del SNIT no eran
  accesibles); conviene volver a verificarlo contra el WFS del IGN cuando sea posible.
- **BTMM + franja**: calculada en CRTM05 a partir de la capa de ASP (versión de atributos
  2019-11-19, la misma que tienen los cinco componentes en la capa de 2023: el BTMM de 2023
  difiere 3,8 ha / 1,0 ha y queda entero dentro de la zona prioritaria).
- Detalles en `areas/CR_CAPAS_OFICIALES_METADATOS.txt` y `areas/BTMM_LEEME.txt`.
Nada fuera de Costa Rica genera alertas: las detecciones se filtran con el polígono del país.
Cada detección se avisa una sola vez, en la zona de mayor prioridad que la contiene.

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
🔥 ALERTA: posibles incendios activos · PRIORITARIA

Área: BTMM + franja de 1500 m (Tapantí – Los Quetzales – Río Macho – Cerro Las Vueltas – Los Santos)
Nivel de prioridad: PRIORITARIA
Detecciones nuevas: 3 (confianza alta: 3) en 2 foco(s)

1) 2 detección(es) · FRP máx 22.4 MW · conf. alta
   Última: 2026-12-03 13:40 (America/Costa_Rica) · VIIRS_NOAA20_NRT
   Punto central CRTM05 (EPSG:5367): E 527385 · N 1061571
   Dentro de ASP: Parque Nacional Tapanti-Macizo de la Muerte (P24)
   Google Maps: https://www.google.com/maps/search/?api=1&query=9.60050,-83.75050
2) 1 detección(es) · FRP máx 5.2 MW · conf. alta
   Última: 2026-12-03 13:40 (America/Costa_Rica) · VIIRS_NOAA20_NRT
   Punto central CRTM05 (EPSG:5367): E 518230 · N 1040719
   Fuera de ASP; más cercana: Reserva Forestal Los Santos (R03) a 1,4 km
   Google Maps: https://www.google.com/maps/search/?api=1&query=9.41200,-83.83400

Mapa FIRMS: https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@-83.7505,9.6005,11.0z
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

### WhatsApp a su propio número con CallMeBot (gratis, sin riesgo de bloqueo)
Servicio gratuito que envía mensajes de WhatsApp **a su número personal** (no a grupos).
1. Siga las instrucciones de <https://www.callmebot.com/blog/free-api-whatsapp-messages/>:
   añada el número del bot a sus contactos y envíele `I allow callmebot to send me messages`.
2. Le responde con su `apikey`. Configure `CALLMEBOT_RECIPIENTS=50688887777:SU_APIKEY`
   (número con prefijo de país; varios destinatarios separados por comas, cada uno con su apikey).
3. Funciona desde GitHub Actions (no requiere máquina encendida).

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

Edite `config.yaml`. Cada área se define por rectángulo, polígono o punto con radio:

```yaml
exclusive_areas: true          # cada detección solo en el área de mayor prioridad que la contiene
areas:
  - id: cr-prioritaria
    name: "BTMM + franja de 1500 m"
    level: PRIORITARIA         # aparece en el título del mensaje
    priority: 1                # 1 = máxima; se procesa y envía primero
    geojson: "areas/cr-btmm-buffer-1500m.geojson"
    sources: [firms, gfw, fire_weather]
  - id: torre-vigilancia       # ejemplo de círculo alrededor de un punto
    point: [9.60, -83.80]      # [lat, lon]
    radius_km: 3
  - id: costa-rica
    name: "Costa Rica (resto del país)"
    level: BAJA
    priority: 3
    geojson: "areas/cr-limite-terrestre-ign.geojson"   # Polygon / MultiPolygon
    query_geojson: "areas/costa-rica-consulta.geojson" # versión simplificada para consultar GFW
    sources: [firms, gfw]
    channels: [telegram]                  # opcional: solo estos canales
  - id: reserva
    bbox: [-84.20, 9.50, -83.90, 9.80]    # [oeste, sur, este, norte] en grados decimales
```

`query_geojson` es una geometría simplificada que se envía a las APIs (GFW limita el tamaño
de las consultas); el filtrado final se hace siempre con la geometría exacta de `geojson`.
`areas/costa-rica-consulta.geojson` (1156 vértices) se generó ampliando 500 m el límite IGN
y simplificándolo 200 m en CRTM05: contiene todo el límite con al menos 300 m de margen.

### Ubicación en cada alerta: CRTM05, área protegida y Google Maps

Para cada foco (o zona de deforestación) el mensaje indica, sobre su **punto central**
(media de las detecciones agrupadas):

- **Coordenadas CRTM05 (EPSG:5367)** en metros (`show_crtm05: true`). Se calculan con la
  transformación oficial "CR05 to WGS 84 (2)" y las series de Krüger: coinciden con
  PROJ/QGIS al milímetro (verificado en 20 000 puntos de todo el país).
- **Área silvestre protegida (ASP)**: en cuál está o, si no está en ninguna, la más cercana
  y la distancia en el terreno (verificado contra Shapely/PROJ: diferencia 0,000 m).
- **Enlace a Google Maps** del punto central.

```yaml
show_crtm05: true
protected_areas:
  complete: true             # la capa contiene todas las ASP (si no, se avisa "capa parcial")
  # max_distance_km: 20      # opcional: no nombrar la "más cercana" más allá de esa distancia
  layers:
    - geojson: "areas/cr-asp-sinac-2023.geojson"
      label: "{cat_manejo} {nombre_asp} ({codigo})"   # plantilla con campos de la capa
```

Notas sobre la capa de SINAC:
- Se usa `cat_manejo` y no `siglas_cat`, porque esta última es errónea en Z21 Tortuguero
  (figura "PN", es Zona Protectora) y R03 Los Santos (figura "PN", es Reserva Forestal).
- Los nombres van como en la fuente, mayoritariamente sin tildes (p. ej. "Tapanti").
- Dos códigos se repiten con nombres distintos en la fuente (V12 Mata Redonda / Rio General;
  Z16 Cerro El Chompipe / Tivives); la alerta muestra código y nombre, sin ambigüedad.
- Si un punto cae en ASP superpuestas (p. ej. Cabo Blanco como AMM y RNA), se nombran todas.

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
   `TELEGRAM_CHAT_ID`, `CALLMEBOT_RECIPIENTS`, `SMTP_*`, `ALERT_EMAILS`, `NTFY_TOPIC`, `DISCORD_WEBHOOK_URL`…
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

- **Hueco de la zona prioritaria**: la capa BTMM + franja tiene un hueco de 14,7 ha (cerca
  de 9,694 N, −83,907 O) geométricamente correcto: todos sus puntos están a más de 1500 m
  del BTMM. Lo que ocurra ahí se avisa como nivel BAJO (o INTERMEDIO si cae en una ASP).
- **Focos en la costa**: el límite terrestre excluye el mar. Un píxel de incendio costero cuyo
  centro caiga en el agua no se avisaría como nivel BAJO (sí como INTERMEDIO si cae en una
  ASP con parte marina).
- **GFW sobre todo el país**: aunque la geometría de consulta es pequeña (1156 vértices), la
  superficie (~52 000 km²) puede superar los límites de tiempo de la API de GFW. Si
  `check`/`run` muestra ese error, quite `gfw` de `sources` en `costa-rica` y `cr-intermedia`.
- **Rendimiento**: la carga de las capas oficiales (≈800 000 vértices) tarda ~2 s por
  ejecución y ~200 MB de memoria; cada consulta de ASP, ~3 ms.

## Sobre los materiales de la sesión con Grok (`docs/conversation-archive/`)

- Las decisiones de esa conversación (zonas de Costa Rica por niveles, Telegram como canal
  principal, CallMeBot, GFW) están integradas aquí.
- `forest_alert_monitor_from_conversation.py` es solo un marcador: imprime dos líneas y no
  contiene el script de 294 líneas que describe. Ya no es necesario para las coordenadas:
  la zona prioritaria usa los polígonos reales del BTMM.
- **Kanari.io** no se ha integrado: no se ha podido verificar su API ni sus condiciones, y
  NASA FIRMS (su fuente principal) ya está integrada directamente.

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
  notifiers/__init__.py   Telegram, WhatsApp, CallMeBot, email, ntfy, Discord
  app.py                  orquestación, deduplicación, arranque, reintentos
  messages.py             redacción de mensajes en español
  crtm05.py               proyección CRTM05 (EPSG:5367) con datum CR05
  protected.py            ASP que contiene el punto o la más cercana y su distancia
  grouping.py             agrupación de detecciones en focos
  geo.py, state.py, config.py, cli.py
whatsapp-gateway/         pasarela WhatsApp (Node.js + Baileys)
.github/workflows/        ejecución programada gratuita
config.yaml               áreas, fuentes y canales (sin secretos)
areas/cr-btmm-buffer-1500m.geojson   BTMM + franja de 1500 m (zona prioritaria)
areas/cr-asp-sinac-2023.geojson      ASP de SINAC 2023 (zona intermedia y nombres de ASP)
areas/cr-limite-terrestre-ign.geojson límite terrestre IGN 1:5000 (zona baja)
areas/costa-rica-consulta.geojson    geometría simplificada solo para consultar GFW
docs/conversation-archive/ material de la sesión previa con Grok
```

Datos: NASA FIRMS (LANCE/EOSDIS), Global Forest Watch (WRI, UMD, Wageningen University),
Open-Meteo (CC BY 4.0), SINAC (áreas silvestres protegidas), IGN/SNIT (límite terrestre). Cite las fuentes si difunde las alertas.
