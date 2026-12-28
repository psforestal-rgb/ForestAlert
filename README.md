# ForestAlert 🔥🌳

Sistema gratuito de **alertas de incendios forestales y deforestación** que consulta
servicios satelitales públicos y envía avisos por **tres canales: notificación en el dispositivo (ntfy, push al móvil o PC), email y Telegram**, y publica una
página web con el mapa de todas las alertas activas.

> **Herramienta de apoyo, no oficial.** ForestAlert no sustituye al SATIF, a los avisos del
> Programa Nacional de Manejo del Fuego ni a los canales oficiales del SINAC. Lo dicen la
> página (pestañas *Alertas* y *Mapa*) y el final de cada aviso de incendio, deforestación y
> riesgo. Todo foco debe verificarse en campo.

| Tipo de alerta | Fuente | Qué detecta | Latencia típica |
|---|---|---|---|
| 🔥 Incendio activo | **NASA FIRMS** (VIIRS NOAA-20 y NOAA-21, MODIS) | Focos de calor detectados por satélite | ~3 h tras el paso del satélite |
| 🔥 Incendio activo | **NOAA GOES-19** (ABI, producto FDC de disco completo) | Focos de calor cada 10 min, píxel de ~2 km; se avisan solo si se repiten en 2 barridos | ~1 h (ejecución horaria) |
| 🔥 Incendio activo (opcional) | **Copernicus Sentinel-3** SLSTR FRP (EUMETSAT) | Focos de calor de Sentinel-3A y 3B, píxel de 1 km, unos 4 pasos al día. Necesita una cuenta gratuita de EUMETSAT | < 3 h tras el paso |
| ⚡ Contexto (no avisa) | **NOAA GOES-19 GLM** (rayos) | Rayos a ≤ 10 km de cada foco en las 24 h previas, en el aviso y en el mapa; capa «Rayos» | ~1 h (ejecución horaria) |
| 🌧️ Contexto (no avisa, opcional) | **NASA GPM IMERG** temprano (lluvia) | Lluvia estimada en la celda de cada foco en las 24 h previas, en el aviso y en el mapa; capa «Lluvia». Necesita una cuenta gratuita de NASA Earthdata | ~4 h tras la observación |
| ⚠️ Riesgo de incendio | **Open-Meteo** + índice de Fosberg (FFWI); en el mapa también Chandler (CBI) y FWI canadiense | Condiciones meteorológicas favorables a la propagación (pronóstico 7 días) | Pronóstico |
| 🌳 Deforestación | **Global Forest Watch**: alertas integradas (GLAD-L + GLAD-S2 + RADD) y **DIST-ALERT** | Pérdida/perturbación de cobertura vegetal | Días a semanas |

Todo funciona con planes gratuitos: no hace falta pagar ningún servicio.

**Configuración incluida: Costa Rica**, con tres niveles de prioridad (decisión tomada en la
conversación previa archivada en `docs/conversation-archive/`):

| Nivel | Zona | Capa (`areas/`) |
|---|---|---|
| PRIORITARIA (1) | Unión de **PN Tapantí-Macizo de la Muerte, PN Los Quetzales, RF Río Macho y RB Cerro Las Vueltas** (sin RF Los Santos) **+ franja exterior de 2 km** | `cr-prioritaria-buffer-2km.geojson` |
| INTERMEDIA (2) | Todas las demás áreas silvestres protegidas (SINAC 2023, 173 entidades) | `cr-asp-sinac-2023.geojson` |
| BAJA (3) | Resto del territorio terrestre, incluidas islas e Isla del Coco | `cr-limite-terrestre-ign.geojson` (IGN 1:5000) |

Origen y verificación de las capas:
- **ASP**: descarga oficial de SINAC `Areas_Silvestres_Protegidas_v2023.zip` (agosto 2023).
- **Límite terrestre**: IGN `limiteprovincial_5k` (versión 20240703002), 7 provincias
  disueltas, obtenido de una **copia en ArcGIS Online** (los servidores del SNIT no eran
  accesibles); conviene volver a verificarlo contra el WFS del IGN cuando sea posible.
- **Zona prioritaria**: unión de P24, P28, R07 y B08 de la capa SINAC 2023 con una franja de
  2 km, calculada en CRTM05 (124 381 ha, un solo polígono sin huecos). RF Los Santos no forma
  parte del núcleo, pero 10 311 ha suyas (18 %) quedan dentro de la franja de 2 km; el resto
  de Los Santos se avisa como INTERMEDIA.
- Detalles en `areas/CR_CAPAS_OFICIALES_METADATOS.txt` y `areas/PRIORITARIA_LEEME.txt`.
Nada fuera de Costa Rica genera alertas: las detecciones se filtran con el polígono del país.
Cada detección se avisa una sola vez, en la zona de mayor prioridad que la contiene.

---

## Cómo funciona

```
              ┌──────────── cada 30-60 min ────────────┐
              ▼                                        │
  NASA FIRMS ──┐                                       │
  NOAA GOES-19 ┤                                       │
  GFW API ─────┼─► filtra por su área ─► descarta lo ya ─► agrupa en focos ─► Telegram / email /
  Open-Meteo ──┘   (bbox o polígono)    enviado (estado)   y redacta mensaje   dispositivo (ntfy)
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
🔥 ALERTA: posibles incendios activos · prioridad alta

Área: Tapantí – Los Quetzales – Río Macho – Cerro Las Vueltas + franja de 2 km
Prioridad de la zona: alta (área prioritaria)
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

## Página web con el mapa y los ajustes (GitHub Pages)

Cada ejecución del workflow publica una página en GitHub Pages
(`https://<usuario>.github.io/<repositorio>/`) con:

- **Activas** (pestaña inicial): todas las alertas vigentes juntas en el mapa y en una lista:
  focos de incendio 🔥, zonas de deforestación 🌳 y avisos de riesgo pronosticado ⚠️.
  - Se cuentan como activos los focos de incendio del periodo del mapa (`dias_mapa`) que
    cumplen la confianza y el FRP mínimos de `ajustes.yaml`, las zonas de deforestación del
    periodo revisado y los días de los próximos `dias_pronostico` en que alguna área llega al
    umbral ALTO o MUY ALTO.
  - Los avisos de riesgo salen con el mismo cálculo que los mensajes. En el mapa aparecen como
    un rombo ⚠ por punto, del color del peor día. Su ventana muestra cada día con
    FFWI, temperatura, humedad, viento, coordenadas CRTM05 y ASP.
  - Si un nivel no envía mensajes de riesgo (`riesgo.avisar_en` o `avisar_niveles`), sus
    avisos se muestran igual, pero con el borde de la tarjeta discontinuo y el marcador
    atenuado.
  - Se pueden mostrar u ocultar los tipos y ordenar: **incendios primero** (por defecto: luego
    avisos de riesgo y deforestación, cada tipo por nivel y fecha), por nivel de prioridad o por
    fecha.
    "Ver todas en el mapa" enciende las capas necesarias y encuadra todas las alertas.
  - Se aplica el filtro de niveles de la pestaña *Mapa*.
- **Mapa** con fondo a elegir (OpenStreetMap, satélite Esri con o sin nombres,
  topográfico OpenTopoMap, **claro (gris de Esri)** y **satélite del día de NASA**) y capas que se pueden ver u ocultar.
  El fondo claro era el de CARTO, que desde septiembre de 2026 pide una clave de API (sin ella las teselas salen con
  el aviso «API KEY REQUIRED», [carto.com/basemaps/apikey](https://carto.com/basemaps/apikey)); ahora es el gris
  claro de Esri (`Canvas/World_Light_Gray_Base` y sus nombres), sin clave, con detalle hasta el zoom 16 en Costa Rica.
  Esri lo tiene en «soporte maduro»: sigue publicado pero ya no se actualiza.
  **Capas y fondo se encienden y apagan en la propia Leyenda** (abajo a la izquierda del mapa): cada capa es una
  casilla con su muestra y, si está encendida, su explicación debajo; al final se elige el mapa de fondo. Capas:
  incendios (color por antigüedad, tamaño por FRP), deforestación, riesgo pronosticado (rejilla), avisos de riesgo,
  zona prioritaria y ASP (con su nombre al pasar el ratón). La zona de prioridad baja (resto del país) **no se
  dibuja** ni tiene casilla: solo interesa la prioritaria. Sigue siendo la tierra gris de fondo y no cambia nada de
  la detección, los niveles ni los avisos.
  - **Extensión de una categoría de riesgo:** al tocar una celda de la capa de riesgo, un aviso ⚠ o «Ver en el
    mapa» en la lista de puntos con mayor riesgo, una **línea azul discontinua** marca la zona contigua con esa
    categoría o una más alta (con la más baja, la zona de esa misma categoría), y la ventana dice cuántos km² son.
    Desaparece al cerrar la ventana o la ficha. Sigue los cuadros de la rejilla del pronóstico (15 km en el país,
    5 km en el área prioritaria), así que es aproximada, no un límite real del riesgo (`site/riesgozona.js`).
  - **Rayos en zonas de riesgo alto** (rombo ⚡ en la capa de avisos de riesgo, tarjeta en *Activas* y línea en el
    recuadro del área prioritaria): ver [Rayos de GOES-19](#rayos-de-goes-19-glm-noaa).
  El **contorno rojo de la zona prioritaria se dibuja siempre por encima de los puntos** (incendios,
  deforestación, riesgo), aunque haya miles; no intercepta toques, así que cada punto bajo la línea se sigue abriendo.
  Las **formas** distinguen el tipo, no solo el color: **círculo con borde blanco** para los focos de calor,
  **cuadro** para la deforestación, **rombo ⚠** para los avisos de riesgo y **línea** para los contornos de áreas
  (todas en la leyenda). La **deforestación se dibuja por zona al alejar**: por debajo del zoom 11, un cuadro por
  zona en su punto central (más grande cuantos más píxeles); desde el zoom 11, un cuadro por píxel (de 2 a 6 px,
  6 px desde el zoom 13). Así cientos de zonas no tapan el mapa del país ni los focos; el área para tocar no cambia.
  Desde el zoom 11, cada foco muestra además un **cuadro punteado con el tamaño nominal del píxel** del sensor
  (VIIRS 375 m, MODIS y Sentinel-3 1 km, GOES-19 2 km, en el nadir): el fuego puede estar en cualquier parte del cuadro.
  El contorno de las ASP es verde oscuro en los mapas claros y verde claro sobre las imágenes de satélite.
- **En el teléfono**: el punto cuya ficha está abierta lleva un **anillo azul y blanco**, y mientras la ficha está
  abierta se oculta el recuadro del área prioritaria. Ese recuadro **solo aparece si hay puntos activos en el área o los datos de FIRMS están atrasados**
  (con 0 puntos y datos al día no dice nada nuevo; la bandera roja lleva al área), y queda **plegado en una línea** (área, puntos activos
  y «⚠️ atrasado» si FIRMS lleva más de 3 h sin datos) y se despliega al tocarlo. Las capas y el fondo están en
  la **Leyenda** (también en Menú > «Leyenda y capas»). La **deforestación arranca con los últimos 7 días** mientras no
  se elija otro periodo en *Mapa* (también «todo»); el periodo elegido se guarda en el teléfono y sale en la leyenda.
  Quien ya usaba la app en el teléfono ve también los 7 días la primera vez, porque antes no se guardaba si el
  periodo «todo» era una elección.
- **Filtros**: periodo, confianza mínima y FRP mínimo de los incendios; periodo de la
  deforestación; niveles (PRIORITARIA / INTERMEDIA / BAJA). Los periodos de deforestación («últimos 7 días») se
  cuentan **hasta la alerta más reciente** de los datos, no hasta hoy: GFW publica con días o semanas de atraso
  (el 12-12-2026 la más reciente era del 03-12), y contados desde hoy los 7 días dejaban el mapa sin
  deforestación. La fecha de referencia sale bajo el selector y en la leyenda.
- **Color de la deforestación por antigüedad** de la alerta, contada desde hoy (fecha de Costa Rica) en meses
  de calendario: un mes o menos `#9a0068`, de uno a seis meses `#d93d97`, de seis meses a un año `#ec9acc` y
  más de un año `#f9e1f0`. Es un solo tono que se aclara con la edad, para que el orden se lea por la claridad
  también con daltonismo; el borde es blanco sobre las imágenes satelitales y gris oscuro sobre los mapas
  claros. Una zona (al alejar) lleva el color de su alerta más reciente. alertas.json trae solo los
  `lookback_days` días de GFW (45); las alertas más viejas del **área prioritaria** (730 días por omisión) van
  en `data/deforestacion-antigua.json`, que se consulta a GFW una vez por semana (`deforestacion_antigua` en
  config.yaml, `forestalert/defo_antigua.py`) y que la página descarga solo si se elige un periodo más largo
  (90 días, 6 meses, 1 año o «todo»). Fuera del área prioritaria se ven solo los 45 días. Solo están las
  alertas que GFW conserva: la colección de GLAD-L empieza el 1-1-2021, RADD en Centroamérica en enero de 2020,
  las de baja confianza que no se confirman se borran y DIST-ALERT guarda solo la fecha de la perturbación más
  reciente de cada píxel.
- **Listas agrupadas** por tipo (pestañas *Incendios* y *Deforestación*): cada foco o zona con
  su nivel, fecha, punto central en CRTM05, ASP en la que está o la más cercana (los mismos
  textos que los mensajes), enlace a Google Maps y botón "Ver en el mapa".
- **Riesgo**: pronóstico de 7 días por punto de rejilla, selector de día (los días vigilados
  para avisos aparecen marcados), resumen por nivel y puntos con mayor riesgo. Se elige el
  índice: **Fosberg (FFWI)**, el de los avisos; **Chandler (CBI)**, con el máximo del día o
  a las 6, 12 o 18 h; o **FWI canadiense**, diario y con la sequedad acumulada del
  combustible (sección *Pronóstico de riesgo de incendio*). Cada índice trae su leyenda con
  las clases escritas, no solo con colores.
- **Fecha**: en *Mapa* y *Riesgo* un selector abre un **día pasado** del archivo (90 días por
  defecto, `history_days`): los focos detectados ese día y el riesgo registrado. Una franja
  indica que se está viendo el archivo, con el botón «Volver a hoy».
- **Reincidencia** (🔁 en la ventana de cada punto de calor, de cada foco y en las tarjetas
  de *Incendios*): en cuántos **días anteriores distintos** hubo puntos de calor a **200 m o
  menos** del punto (distancia en línea recta entre centros de píxel), cuántas detecciones
  fueron y el día de la última. Cuenta solo días locales (hora de Costa Rica) anteriores al de
  la detección: el propio punto y las demás detecciones de ese mismo día no cuentan, ni las
  posteriores. En un foco se muestra el máximo entre sus puntos; la tarjeta solo aparece si
  hay reincidencia.
- **Actividad en 24 h** (🛰️, debajo de la reincidencia): cuántas **pasadas de satélite**
  detectaron puntos de calor a la misma distancia del punto (o de cualquier punto del foco) en
  las 24 h que terminan en esa detección (en un foco, en la última), incluida esa pasada, con
  la hora de la primera y de la última. Una pasada es un producto de FIRMS (VIIRS NOAA-20,
  VIIRS NOAA-21 o MODIS) en un momento: detecciones del mismo producto con 20 min o menos de
  diferencia son la misma pasada. Las tarjetas de *Incendios* la muestran cuando hay más de una.
  No mide horas de actividad: VIIRS y MODIS ven Costa Rica pocas veces al día (en general de
  noche o de madrugada, a media mañana y cerca del mediodía), así que entre pasadas no hay datos, y una
  pasada sin foco no se cuenta porque puede deberse a nubes o humo. El radio de las dos se cambia en *Ajustes* → «🔁 Reincidencia de focos de calor»
  (también desde el menú, «Radio de reincidencia»), entre 50 y 5000 m; se guarda en el
  navegador y se recalcula al momento, sin otra ejecución. No cambia `ajustes.yaml`, los
  mensajes ni las descargas. Los datos salen del **registro de detecciones**
  (`state/registro.json`, publicado en `data/historial/registro.json`): todas las detecciones
  FIRMS dentro de las áreas vigiladas, de cualquier confianza y FRP, de los últimos
  `recurrence_days` días (365 por defecto), hasta 60 000. Se alimenta del archivo de días, así
  que al estrenarlo empieza en el día más antiguo del archivo (hasta 90 días atrás) y crece
  cada día hasta llegar a 365; la ventana dice desde cuándo cuenta. Si GitHub borra la caché,
  se recupera de la página publicada (`site/reincidencia.js`, con pruebas en
  `tests/reincidencia.test.cjs` y `tests/reincidencia_app.test.cjs`).
- **Cerca de mí**: en *Incendios*, ordena los focos por distancia a la ubicación del
  teléfono, con rumbo («a 3,0 km al noroeste»), radio de 5, 10 o 25 km y un círculo en el
  mapa. Las distancias son en línea recta.
- **Compartir un foco**: enlace que abre el mapa en ese foco y texto listo para WhatsApp
  (fecha, coordenadas CRTM05, ASP y Google Maps).
- **Navegar con brújula** («🧭 Navegar» junto a Google Maps, FIRMS y Compartir en cada punto
  de calor, foco, zona y píxel de deforestación del mapa y de las listas): flecha hacia el destino,
  azimut respecto al norte geográfico, distancia en línea recta, precisión del GPS y estado de
  la brújula; en el mapa, la línea hasta el destino y la zona de llegada. Ver *Navegar con
  brújula y GPS Garmin*.
- **GPX (Garmin)**: descarga el foco o la zona como punto GPX para cargarlo en un GPS Garmin
  (por Garmin Explore o por cable) o en Avenza.
- **Alertas dentro del área prioritaria destacadas**: los focos de calor, las zonas de
  deforestación y los avisos de riesgo del área de nivel PRIORITARIA llevan arriba una franja
  roja con el texto «⚑ Dentro del área prioritaria», borde grueso con barra izquierda y fondo
  tenue, tanto en las tarjetas de las listas (*Activas*, *Incendios*, *Deforestación*, *Riesgo*)
  como en la ficha del punto (la hoja inferior del teléfono o la ventana emergente del mapa en
  computadora, que además lleva un contorno rojo). La franja dice con palabras dónde está la alerta,
  para que se distinga sin depender del color (al sol o sin distinguir bien el rojo). Las de nivel
  INTERMEDIA y BAJA se ven como antes. La lógica está en `site/mapa.js` (`priorityFlag`,
  `cardClass`, con pruebas en `tests/mapa.test.cjs`).
- **Prioridad de la zona en palabras**: el distintivo de cada alerta ya no muestra el nivel
  interno («BAJA», que debajo de «Confianza: alta» se leía como si la confianza del satélite
  fuera baja), sino la prioridad de la zona y dónde cayó: «Prioridad alta · área prioritaria»,
  «Prioridad media · dentro de ASP» o «Prioridad baja · fuera de ASP». Lo mismo en las tarjetas,
  la leyenda, el filtro de la pestaña Mapa, las casillas de Ajustes y los mensajes («· prioridad
  baja» en el título y «Prioridad de la zona: baja (fuera de ASP)»). Los valores internos
  (PRIORITARIA, INTERMEDIA, BAJA) no cambian en `config.yaml`, `ajustes.yaml` ni en los destinos
  por nivel. Textos en `site/mapa.js` (`levelLabel`, `levelZone`, `levelOption`) y
  `forestalert/messages.py` (`level_title`, `level_text`).
- **Recuadro del área prioritaria** (arriba a la derecha del mapa): cuántos puntos de calor
  activos hay en las áreas de mayor prioridad y en cuántos focos, la fecha y hora del más
  reciente (con «Ver» para abrirlo) y la hora de la última actualización correcta de FIRMS.
  Si no hay ninguno dentro, indica el **punto activo más cercano de fuera**: distancia al límite
  del área (en línea recta, hasta el punto más próximo del contorno), dirección desde el límite y
  cuándo se detectó, con «Ver» (`site/cercano.js`, con pruebas en `tests/cercano.test.cjs`).
  «Activo» es lo mismo que en la pestaña *Activas* (confianza y FRP mínimos de los ajustes,
  dentro de los días del mapa y sin los descartados al verificar), sin el filtro de niveles.
  Si la última consulta a FIRMS falló, lo dice y muestra la hora de la última correcta; con
  datos de más de 3 h, la hora se ve en naranja. Mientras se navega con el mapa a la vista, se
  oculta para dejar sitio al aviso de navegación.
- **Descargas**: los focos del mapa en CSV (abre en Excel), GeoJSON (QGIS) y KML (Google
  Earth, Avenza), en las pestañas *Mapa* e *Incendios*.
- **Horas de los datos** en la cabecera: última detección, hora del pronóstico y de la
  publicación. Si un satélite de FIRMS lleva horas sin datos sobre la región se avisa con su
  nombre: que no haya focos de ese satélite no significa que no haya fuego.
- **Ajustes**: formulario con los ajustes sencillos de `ajustes.yaml` (ver más abajo).
  Se guardan en el repositorio con un *token* de GitHub y, si se desea, se lanza en el acto
  una ejecución que actualiza alertas y mapa. Sin token: "Copiar YAML" y "Editar en GitHub".
- **Botón 🔄 de actualizar** en la barra superior: vuelve a leer los datos publicados y, si no
  hay nada más nuevo y el navegador tiene el *token* guardado (Ajustes → *Guardar en GitHub*,
  "Recordar"), pide una ejecución del workflow. El botón gira mientras espera y el mapa se
  actualiza solo al llegar la publicación nueva (lo vuelve a comprobar cada 30 s, hasta 15
  minutos). Sin token lleva a Ajustes para escribirlo. Para usar solo este botón basta un
  token con *Actions: Read and write*.
- **Verificar** (pestaña nueva): cada foco de calor o alerta de deforestación dentro del área
  prioritaria entra solo a un listado de requerimientos de verificación, que se marca como
  Pendiente, En verificación o Cerrada, con resultado, método, marcas, notas y foto. Lo
  registrado va a un repositorio privado aparte; se usa con el *token* de Ajustes y funciona sin señal. Detalle en [Verificación de alertas del área
  prioritaria](#verificación-de-alertas-del-área-prioritaria).
- **Verificación en campo** (opcional): con una cuenta de Supabase, un coordinador asigna
  un foco de calor a un funcionario y este lo cierra como falsa alarma, otro fuego o
  incendio forestal, con **foto** (reducida y sin EXIF) y **posición GPS** con su precisión
  y distancia al foco. Sin señal, la verificación queda guardada en el teléfono y se envía
  sola al volver la conexión. El visitante ve el estado y no lo cambia; fotos y posiciones
  solo las ven las cuentas con rol. Sin configurar Supabase, el mapa queda igual que antes.
  Guía: [SETUP-SUPABASE.md](SETUP-SUPABASE.md).
- Estado de cada fuente (correcta, con error, desactivada) y aviso si los datos tienen más
  de 3 h. Las preferencias del mapa se recuerdan en el navegador.

En el teléfono el mapa ocupa toda la pantalla. Las listas van en una hoja inferior que, cerrada,
no ocupa espacio: la abre la barra de abajo (Alertas, Incendios, Deforestación, Riesgo y Verificar; tocar
otra vez la sección abierta la agranda o la cierra) y se cierra tocando o arrastrando su asa.
Mapa y Ajustes están en el menú (botón ☰). En la cabecera, junto a 🔄, el botón 📡 resume el estado de
todas las fuentes: el punto es verde si están al día, ámbar o rojo con el número de fuentes
atrasadas o con error, y al tocarlo se abre el detalle de cada una en Mapa (en la computadora
siguen los botones por fuente en la cabecera). Al tocar una alerta, el detalle se lee en esa hoja. La ubicación del teléfono se ve siempre: se enciende sola cada vez que se abre el mapa, sin moverlo (la primera vez el navegador pide el permiso), con un punto azul y su círculo de precisión que siguen la posición mientras la página esté abierta. El botón «Mi ubicación» centra el mapa en el punto (y lo acerca si está lejos) y lo sigue (botón azul relleno); si se arrastra el mapa, el punto se sigue actualizando pero el mapa ya no se mueve solo (botón con borde azul) hasta volver a tocar el botón. El botón no apaga la ubicación. Si el permiso se negó, al abrir no se intenta (el navegador ya no pregunta) y el botón explica cómo activarlo en Chrome. Al tocar el punto se ven sus coordenadas, la precisión y hace cuánto se leyó; sin lectura nueva en 60 s el punto se pone gris (pasa con la pantalla bloqueada, porque el navegador deja de dar la posición). Al navegar hacia un punto se ve un solo punto azul, y la navegación toma también las lecturas de este punto, así no espera la primera lectura de su propio GPS. La lógica está en `site/ubicacion.js`, con pruebas en `tests/ubicacion.test.cjs`.
El mapa **abre con zoom al área prioritaria** (en el teléfono, encuadrada en la franja libre entre la barra
superior y la barra de abajo), y el botón **⚑ rojo** («Ir al área prioritaria», arriba de «Mi ubicación») vuelve a
ella. En el teléfono no hay botones + y − (se acerca con dos dedos o con dos toques); los de área prioritaria y
ubicación miden 36 px. Los créditos de los mapas van en letra pequeña, en hasta dos líneas y sin el prefijo
«Leaflet», para que no se corte el nombre del proveedor (Esri, OpenStreetMap…), que sus licencias piden mostrar.
La cabecera cabe en una línea («🔥 09:26 · ⚠️ 12:10 · act. hace 5 min»; el texto completo
está en su descripción accesible) y los avisos de datos atrasados se pueden cerrar con ✕.

**Satélite del día (NASA GIBS)**: imagen en color verdadero, útil para ver humo y nubes. La
fecha «más reciente» de GIBS sale en negro sobre Costa Rica hasta que pasa el satélite de la
tarde, y algún día un satélite no tiene datos; por eso el mapa mide la imagen sobre el país
y usa la primera con datos: VIIRS NOAA-20, luego NOAA-21 y luego MODIS Aqua, de hoy hacia
atrás. La fecha y el satélite usados se leen en la atribución del mapa.

**Satélite 30 m (NASA HLS)**: imagen de 30 m de Landsat 8/9 y Sentinel-2 (Harmonized Landsat
Sentinel-2), de NASA GIBS y sin clave, hasta el zoom 12. Sirve para ver claros, caminos y zonas
quemadas con más detalle que la imagen del día. No es diaria: cada satélite pasa cada pocos días,
cada pasada cubre una franja, llega con unos 2 días de atraso y sobre Tapantí muchas salen con
nubes. Por eso el mapa elige la fecha (`site/hls.js`): mide el área prioritaria, solo en los
píxeles de dentro, y usa la pasada más reciente con al menos el 70 % del área despejada; si no hay,
la más despejada de los últimos 45 días (con menos del 25 % no muestra ninguna). La medida va en
dos pasos: primero las 2 teselas del zoom 8 (unos 600 m por píxel), que descartan rápido las
pasadas muy nubladas; las demás se miden en las 4 teselas del zoom 10 (unos 150 m por píxel, uno de
cada 2 por eje), y vale esa medida. Busca tres fechas a la vez y guarda la elección 6 horas.
La nube se reconoce por el color: claro y casi sin tinte (el canal más bajo desde 120 de 255 y
menos de 60 de diferencia entre canales), lo que incluye bordes de nube y nube fina; las sombras
casi negras (r + g + b de 3 a 6) cuentan aparte, y solo el negro (hasta 2) es «sin datos».
Comparado con las teselas reales del 10-12-2026 (Sentinel-2): el zoom 8 sola daba 96 % despejado,
la medida nueva da 88 % (10 % nube, 2 % sombra). En un cuadro nublado, frente al zoom 12 (unos
38 m), el zoom 10 da 74 % despejado y el 12 67 %: las nubes de menos de unos 150 m, la bruma y
parte de las sombras de nubes siguen sin contarse, así que lo despejado real suele ser algo menor.
Un suelo muy claro puede contar como nube. Debajo va el satélite de Esri (otra fecha), que se ve
donde la pasada elegida no tiene imagen. Un recuadro en el mapa dice el satélite, la fecha, el
porcentaje despejado y cuánto es nube y sombra. En un día del archivo busca hacia atrás desde ese día.
La página se puede instalar: un service worker guarda la aplicación para abrirla desde
la pantalla de inicio y volver a verla si la red falla después de haberla cargado. La propia
página lo ofrece: en Chrome, Edge y Samsung Internet, cuando el navegador avisa que se puede
instalar (`beforeinstallprompt`), aparece en la cabecera «📲 Instale ForestAlert» con el botón
**Instalar**, que abre la confirmación del navegador; en iPhone y iPad, donde Safari no deja
instalar desde la página, la cabecera explica cómo agregarla con Compartir. «✕», o rechazar la
confirmación, la oculta dos semanas; mientras tanto queda «Instalar la app» en el menú. Abierta
desde su icono, o ya instalada en Chrome, no se ofrece. Firefox no informa si se puede
instalar: ahí se instala desde su menú.

**Filtros guardados en el teléfono.** El período, la confianza, el FRP y los niveles de la
pestaña Incendios, y las capas de la leyenda, se guardan en el navegador de cada equipo. Si
quedan puestos (por ejemplo «últimas 6 h», que con el paso de las horas deja el mapa sin focos),
el mapa muestra menos de lo publicado sin que se note, y en una pestaña de incógnito sí se ven.
Cuando eso ocurre, bajo la cabecera aparece «🔎 Filtros guardados en este equipo ocultan N de M
detecciones (…)» —o «La capa «Incendios» está apagada en la leyenda»— con el botón **Mostrar
todo**, que repone el período, la confianza, el FRP, los niveles y la capa de incendios. Se
compara con lo que se vería sin filtros (solo con la confianza mínima de los ajustes), de modo
que no avisa por las detecciones que los ajustes ya descartan. «✕» lo oculta hasta cerrar la
página (la lógica está en `site/filtros.js`, con pruebas en `tests/filtros.test.cjs`).

**Actualización de la app instalada.** El service worker se actualiza solo (`skipWaiting` y
`claim`). Si cambia el worker, la página recién abierta se recarga una vez para usar los archivos
nuevos; si ya se estaba usando (más de 15 s abierta) o se está navegando hacia un foco, no se
recarga: aparece «🔄 Hay una versión nueva de la app» con el botón **Actualizar**. Los archivos
de la página se piden primero a la red, así que un cambio de `app.js` llega sin hacer nada más.
La versión de la caché (`forestalert-shell-vN`) está en `site/sw.js` y en `SHELL_CACHE` de
`site/app.js`: se suben juntas para limpiar lo guardado.

**Sin señal (en campo).** Tras abrirla una vez con conexión, sin señal funcionan:
- la página y los últimos datos descargados, con el aviso «📴 Sin conexión: datos guardados
  de …» en la cabecera; al volver la señal se actualizan solos. Con señal débil, si los datos
  tardan más de 8 s, se muestran los guardados con el aviso «📶 Señal débil» y los nuevos se
  descargan aparte: aparecen en la siguiente actualización (cada 10 minutos);
- los límites de la zona prioritaria, del país y de las ASP, y un **fondo propio** con la
  tierra firme y la costa, que aparece donde no hay tesela;
- las **teselas del mapa de fondo que ya se vieron** con conexión (hasta 2000, unos 40 a
  80 MB; se borran primero las más antiguas). No se descargan zonas por adelantado: las normas
  de uso de OpenStreetMap lo prohíben. Para tenerlas, recorra antes con señal la zona y los
  acercamientos que vaya a usar;
- «Mi ubicación» y «Cerca de mí», con el GPS del teléfono;
- la verificación en campo, que queda en cola y se envía al volver la conexión.

Con señal débil, una tesela guardada se muestra si la nueva tarda más de 4 s, y se
reemplaza cuando llega. Solo se guardan teselas de servidores que permiten leerlas (CORS):
las demás se ven en línea, pero no sin señal. Desde aquí no se pudo comprobar cuáles de los
servidores de fondo envían CORS.

**Navegar con brújula y GPS Garmin.** Al tocar 🧭 Navegar se abre una pantalla con una
flecha hacia el foco o la zona, el azimut, la distancia en línea recta, la precisión del GPS y
el estado de la brújula. «Ver el mapa» la reduce a un aviso arriba del mapa, con la línea hasta
el destino; «Detener navegación» la cierra.
- **Norte geográfico.** La brújula del teléfono marca el norte magnético; se corrige con la
  declinación del Modelo Magnético Mundial WMM2025 (NOAA y BGS, válido de 2025 a 2030), calculada
  en el teléfono sin red (`site/navegacion.js`, que reproduce los valores de prueba oficiales).
  En Costa Rica, a fines de 2026, la declinación va de unos 2° al oeste en el noroeste de
  Guanacaste a casi 4° al oeste en el Caribe sur (en Dota, unos 3°), y aumenta unos 0,14° por año.
- **Brújula.** En Android, Chrome da la orientación absoluta sin pedir permiso; en iPhone se
  pide al tocar «Navegar». Si no hay brújula, la flecha marca el azimut respecto al norte y el
  aviso lo dice. Con lecturas que saltan (metales, vehículos) avisa que está inestable y
  sugiere calibrarla moviendo el teléfono en forma de 8. La brújula de un teléfono suele errar
  varios grados: para una aproximación seria, use el GPS Garmin.
- **Llegada a una zona, no a un punto.** Un foco de VIIRS es el centro de un cuadro de unos
  375 m y uno de MODIS de 1 km: se da por alcanzada la zona a 190 m (VIIRS) o 500 m (solo MODIS)
  más la precisión del GPS (tope de 200 m), y se pide buscar humo o calor alrededor. Para una
  zona de deforestación, 150 m más la precisión.
- **Pantalla encendida.** Mientras se navega se pide al navegador que no apague la pantalla
  (Screen Wake Lock); con la pantalla apagada el navegador deja de dar la posición. Si no se
  puede, el aviso lo dice.
- **GPS Garmin.** Una conexión Bluetooth directa entre la página y un GPSMAP 65s no es posible:
  Chrome en Android solo se conecta a equipos Bluetooth de baja energía con servicios
  estándar, Garmin usa un protocolo propio con sus apps, y el 65s no admite apps Connect IQ. El
  camino es el archivo GPX: «GPX (Garmin)» lo descarga (Chrome no deja compartir archivos .gpx
  directamente), se importa en la app Garmin Explore y Explore lo sincroniza al GPS por
  Bluetooth; o se copia por cable a la carpeta `Garmin/GPX` del equipo. En el GPS, el punto
  aparece como «FA foco 06dic 16h07» y se navega con su propia brújula. Avenza también abre el
  GPX. Esta parte depende de las apps de Garmin y debe probarse con el equipo.

**Formato de `data/alertas.json`** (versión 2): los píxeles de deforestación van en filas
compactas, `deforestacion.filas = {campos, valores, filas}`; en los campos con lista en
`valores`, la fila guarda la posición del valor en esa lista. `deforestacion.puntos` queda
vacío para que una página abierta con la versión anterior no falle (muestra la deforestación
vacía hasta recargarla). Si la página recibe datos de una versión que no sabe leer, conserva
los que tiene y pide cerrarla y volver a abrirla. En una prueba con 17 400 píxeles
simulados, el archivo pasó de 2,6 MB a 1 MB sin comprimir. La página y `forestalert.dashboard.expand_payload` lo devuelven a la
lista de objetos `deforestacion.puntos` de antes. Cada fuente de `fuentes` trae `ultimo_ok`,
la hora de la última publicación en que su consulta fue correcta: si la consulta de ahora
falla (`error`, o `antiguo` en el riesgo), se toma de la publicación anterior; `null` si no
se sabe.

**Activarla (una sola vez)**: *Settings → Pages → Build and deployment → Source:*
**GitHub Actions**. Hasta entonces el trabajo `deploy` del workflow fallará (las alertas no se
ven afectadas).

> ⚠️ Con un repositorio público, **la página y sus datos son públicos**: cualquiera con el
> enlace ve la ubicación de los focos y alertas (que, por otra parte, ya son datos públicos de
> NASA y GFW).

**Token para guardar ajustes desde la página**: en GitHub, *Settings → Developer settings →
Fine-grained tokens → Generate new token*, con acceso **solo a este repositorio** y permisos
*Contents: Read and write* y *Actions: Read and write*. El token solo se envía a
`api.github.com`; por defecto se guarda solo en la memoria de la pestaña. Si marca
"Recordar", queda en el almacenamiento del navegador, al que puede acceder cualquier página
publicada bajo el mismo `<usuario>.github.io`: no lo marque en equipos compartidos.

Verla en su ordenador sin publicar: `python -m forestalert site --out _site` y
`python -m http.server -d _site 8000` (abrir <http://localhost:8000>).

## Verificación de alertas del área prioritaria

Cada foco de calor o píxel de deforestación que cae dentro del área prioritaria (nivel
`PRIORITARIA`, hoy Tapantí, Los Quetzales, Río Macho y Cerro Las Vueltas con su franja de 2 km)
entra a un **listado de requerimientos de verificación**. Se ve en la pestaña **Verificar**
(en el teléfono, el botón ✅ de la barra de abajo, con el número de requerimientos abiertos).

**En el mapa.** Al tocar un foco de calor, una zona o un píxel de deforestación del área
prioritaria, la ventana (o la ficha del teléfono) muestra su **código de verificación** (por
ejemplo `D-2026-0001`) y el enlace **Abrir en Verificar**, que pasa a esa pestaña con la tarjeta
de ese requerimiento a la vista (si el filtro la ocultaba, cambia a «Todas»). Con *token* o código
de acceso también se ven el estado y el botón *Registrar verificación*. El enlace se puede copiar y
compartir: `…/ForestAlert/#verificar=D-2026-0001` abre la página directamente en esa tarjeta.
Si la alerta todavía no tiene código (entra al listado en la siguiente actualización del mapa), la
ventana lo dice. Las alertas fuera del área prioritaria no llevan código.

**Cómo se forma el listado.** Después de cada ejecución que publica el mapa, el job
`verificacion` de `forestalert.yml` (módulo `forestalert/requerimientos.py`) suma las
detecciones nuevas del área prioritaria:

- Una detección se une a un requerimiento del mismo tipo si está a menos de 2 km de alguno de sus
  puntos y dentro de su ventana de tiempo: 48 h desde la última detección para incendios, 30
  días para deforestación (GFW publica con retraso). Si no, abre uno nuevo, numerado por tipo y
  año: `F-2026-0001` (incendio) o `D-2026-0001` (deforestación).
- Un requerimiento **no se borra nunca**, aunque sus detecciones salgan de la ventana del mapa.
- Si llegan detecciones nuevas a un requerimiento ya cerrado, aparece arriba con el aviso
  «Hay detecciones nuevas después del cierre».

**Cómo se verifica.** Cada guardado agrega una entrada al historial del requerimiento (no se
borra lo anterior) y el estado vigente es el de la última:

- **Estado:** Pendiente → En verificación → Cerrada.
- **Resultado** (obligatorio al cerrar). Focos de calor: Incendio forestal activo; Incendio
  forestal no activo (extinguido o huella reciente); Fuego no forestal (quema agrícola, pastos o
  basura); Sin fuego (falso positivo); Duplicado (se elige el requerimiento principal).
  Deforestación: Pérdida de cobertura sin permiso; Pérdida con permiso o autorizada; Causa
  natural (derrumbe, vendaval, caída de árboles); Sin cambio real (nubes, sombra, cosecha).
- **Método** (obligatorio al cerrar, puede ser más de uno): SIG o imágenes; Visita de campo;
  Dron; Reporte de terceros (bomberos, vecinos, SATIF).
- **Marcas:** *No accesible* (el requerimiento queda en espera, al final de la lista) y
  *Remitida a denuncia*.
- Fecha, responsable (el teléfono recuerda el último), notas (hasta 2000 caracteres) y una foto.

**Dónde se guarda.** En dos lugares, para que lo que se registra al verificar no quede público:

| Dónde | Archivo | Lo escribe | Contenido |
|---|---|---|---|
| Rama `requerimientos` de este repositorio (público) | `requerimientos.json` | el workflow | los requerimientos y sus puntos, sacados de las alertas públicas del mapa |
| ídem | `vistos.json` | el workflow | detecciones ya contadas (se olvidan a los 190 días; lo de más de 190 días ya no se suma en las ejecuciones normales) |
| Repositorio **privado** de verificaciones | `verificaciones.json` | la página | estado, resultado, método, marcas, fecha, responsable y notas de cada verificación |
| ídem | `fotos/<requerimiento>/<entrada>.jpg` | la página | una foto por entrada |

La rama `requerimientos` aparece sola en la primera ejecución después de fusionar. Esa primera
ejecución agrega como Pendiente todas las alertas del área prioritaria que estén en la ventana del
mapa en ese momento. Ni la rama ni el sitio publicado llevan nada de lo que se registra al verificar.

El repositorio privado se llama, por omisión, como este con `-verificaciones` al final
(`psforestal-rgb/ForestAlert-verificaciones`); otro nombre se pone en `config.yaml`
(`verificaciones_repositorio`). La página escribe en su rama principal.

### Carga histórica (alertas de deforestación anteriores a la ventana del mapa)

Las ejecuciones normales solo ven los últimos `dias_revision` días de GFW (45 por omisión). Para
sumar al listado alertas más viejas hay una **carga histórica**, que se hace una vez:

- Consulta a GFW (con el mismo `GFW_API_KEY`, los mismos conjuntos y la misma confianza mínima
  que el mapa) las alertas del área prioritaria desde la fecha pedida hasta el día antes de la
  ventana de las ejecuciones normales. Pregunta por tramos de 15 días, con una pausa entre uno y
  otro. Si un tramo falla, no guarda nada.
- Los píxeles se agrupan igual que siempre (2 km y 30 días) y la superficie se calcula igual. Lo
  que ya estaba contado (`vistos.json`) no se suma otra vez y los códigos existentes no cambian.
  Un píxel viejo que cae junto a un requerimiento existente se le suma sin cambiar su fecha de
  actualización, así que no reabre una verificación cerrada.
- Los requerimientos nuevos llevan `"historica": true`. En **Verificar** no aparecen en
  *Abiertas* ni en *Pendiente* sino en el filtro **Históricas (carga inicial)**, con la marca
  🗂️. Se verifican igual que los demás; en cuanto se guarda una entrada pasan al listado normal.
  Si llega una detección nueva junto a uno de ellos, deja de ser histórico.
- Cada carga queda anotada en `requerimientos.json` (`cargas_historicas`, con la cobertura de cada
  conjunto). Un periodo ya cargado no se vuelve a sumar aunque se repita.
- No se calcula el cruce con focos de calor (el historial de focos guardado es más corto).

Cómo pedirla: en `carga-historica.txt` se pone `desde:` (primer día) y `modo:` (`simular` o
`cargar`). Al cambiar ese archivo en `main`, el workflow `carga-historica.yml` hace lo pedido; en
cualquier otra rama, o en una solicitud de cambio, solo simula: consulta a GFW y deja en el
resumen de la ejecución cuántos requerimientos saldrían, por mes, y su superficie, sin guardar
nada. También se puede correr a mano en *Actions → Carga histórica del listado de verificación →
Run workflow* (cargar, solo desde `main`). Cada conjunto de GFW guarda una historia distinta: el
resumen dice la primera y la última fecha que devolvió cada uno.

### Crear el repositorio privado (una vez)

1. En GitHub: **New repository**, nombre `ForestAlert-verificaciones`, **Private**, y marque
   *Add a README file* (así el repositorio nace con su rama principal).
2. El *token* de Ajustes tiene que poder escribir en él:
   - *Fine-grained* con *Only select repositories*: edítelo (Settings → Developer settings →
     Fine-grained tokens) y agregue `ForestAlert-verificaciones` con **Contents: Read and write**.
     Si tiene *All repositories*, ya lo incluye.
   - Clásico con permiso `repo`: ya lo incluye.
3. Abra la pestaña Verificar y toque *Recargar*. Si falta algo, la pestaña lo dice.

Si el repositorio existe pero es **público**, la página no lee ni escribe nada en él y avisa que lo
cambie a privado.

**Token.** Sin *token* ni código de acceso la pestaña Verificar no lee ni muestra nada (tampoco la
copia guardada en el teléfono) y las ventanas del mapa no muestran el estado de verificación: solo
el código, que sale de la lista pública de requerimientos (rama `requerimientos`, leída sin
*token*). Con el *token* de Ajustes se lee el listado y lo registrado, todo por la API de GitHub y
al día.

**Fotos.** El teléfono reduce la foto a 1280 px de lado mayor en JPEG (unos 150–300 KB) y, al
redibujarla, quita el EXIF con la posición GPS. Va al repositorio privado, así que no pesa en el
código ni en la página publicada, y no tiene enlace público: la página la descarga con el *token*
al tocar «Ver foto».

**Sin señal.** Lo guardado sin conexión queda en una cola del teléfono (con la foto) y se
envía al volver la conexión, al abrir la pestaña o con el botón *Enviar*. La pestaña muestra
cuántas verificaciones esperan envío. Si el almacenamiento del navegador está lleno (fotos
grandes en cola), la página lo avisa y no guarda; no se pierde en silencio. La última copia leída
queda en el teléfono para consultarla sin señal, pero solo se muestra con el *token* escrito.

**Dos personas a la vez.** Si dos teléfonos guardan al mismo tiempo, GitHub rechaza el segundo
(el archivo cambió); la página vuelve a leer, junta las dos entradas y guarda otra vez. El
workflow y la página escriben en repositorios distintos, así que no chocan entre sí.

**Limitaciones (léalas):**

- Quien tenga acceso al repositorio privado ve todo lo registrado. Para que otra persona
  verifique, lo más simple es darle un código de acceso (vea *Intermediario para guardaparques*,
  abajo); también puede agregarla como colaboradora del repositorio privado con su propio *token*.
- La lista de requerimientos (qué alertas hay que verificar, sin su estado) sí es pública, porque
  sale de las alertas públicas del mapa.
- La cola sin enviar y la última copia leída quedan en el almacenamiento del navegador del
  teléfono; se borran si se borran los datos del navegador (también la cola sin enviar).
- El historial no se borra desde la página, pero sí desde GitHub.
- No se probó en un teléfono real, a 360 px de ancho, en modo oscuro ni contra GitHub real (solo
  con un GitHub simulado en las pruebas).

La **verificación en campo** con Supabase (más arriba) es otra función, que sigue sin
configurar; esta no la usa ni la cambia.

### Intermediario para guardaparques (código por persona, sin *token*)

Para compartir el mapa con otros guardaparques sin darles un *token* de GitHub, hay un pequeño
servicio en **Cloudflare Workers** (carpeta `worker/`, gratis): el *token* queda guardado solo ahí,
como secreto, y cada persona entra con **su propio código de acceso**. El *token* nunca va en la
página: la página es pública y cualquiera podría leerlo.

**En el mapa.** Con la dirección del intermediario en `config.yaml` (`intermediario_url`), Ajustes
muestra la caja **«Acceso con código»**: la persona escribe su código, toca *Entrar* y desde ahí
usa la pestaña Verificar (listado, registro, fotos, cola sin señal) y el botón 🔄 sin *token*.
*Recordar en este teléfono* viene marcado; *Salir* lo borra del teléfono. Si en el mismo teléfono
también hay un *token* en Ajustes, la página usa el *token* (el modo de antes).

Quien entra con el código de administrador ve además la sección **Guardaparques**: la fecha en que
caduca el *token* del intermediario (con aviso 30 días antes), un formulario para crear códigos
(nombre y papel: guardaparque o administrador) y la lista de códigos con su botón *Anular*, que
pide dos toques. El código nuevo se muestra **una sola vez**, con un botón *Copiar*: envíelo a la
persona por un medio privado. Mientras no esté instalado el intermediario, la caja dice que no
responde y todo lo demás del mapa sigue igual.

**Qué puede hacer cada código:**

| | Guardaparque | Administrador |
|---|---|---|
| Ver el listado de verificación, lo registrado y las fotos | sí | sí |
| Agregar verificaciones y fotos (también desde la cola sin señal) | sí | sí |
| Botón 🔄 (una actualización cada 10 minutos para todos) | sí | sí |
| Crear y anular códigos | no | sí |
| Cambiar ajustes o código, borrar o editar lo registrado | no | no |

- Cada verificación queda **firmada por el intermediario** con el nombre del código que la guardó
  (`firmado_por`), así que nadie firma por otro. Lo ya guardado no se edita ni se borra por aquí; una
  foto que ya existe no se reemplaza.
- Los códigos tienen 16 caracteres (por ejemplo `K7QM-3XRA-9HPT-2WDN`; sin 0, O, 1, I ni L) y no
  distinguen mayúsculas, espacios ni guiones. Se muestran **una sola vez**, al crearlos. En el
  repositorio privado (`accesos.json`) queda solo su huella SHA-256 y el nombre de la persona.
- Un código anulado deja de servir en menos de un minuto.
- Si el repositorio de verificaciones no es privado, el intermediario no lee ni escribe nada en él.
- Solo responde a la página del mapa (`ORIGENES` en `worker/wrangler.toml`) y limita a 120
  solicitudes por minuto por dirección.

**Instalarlo (una vez; las cuentas son suyas):**

1. **Token de GitHub solo para el intermediario.** GitHub → Settings → Developer settings →
   Fine-grained tokens → *Generate new token*. Nombre, por ejemplo, `ForestAlert-intermediario`;
   *Only select repositories*: `ForestAlert` y `ForestAlert-verificaciones`; permisos
   **Contents: Read and write** y **Actions: Read and write** (Metadata queda en lectura). Use otro
   *token*, no el suyo de Ajustes, para poder anular uno sin afectar al otro.
2. **Token de Cloudflare.** Panel de Cloudflare → *My Profile* → *API Tokens* → *Create Token* →
   plantilla **Edit Cloudflare Workers**; limítela a su cuenta.
3. **Identificador de la cuenta de Cloudflare** (*Account ID*): aparece en el panel, en la página
   de *Workers & Pages* o en la de su cuenta.
4. **Código de administrador**: invéntelo, de 16 caracteres o más. Sirve para entrar como
   administrador y crear los códigos de los demás; guárdelo como una contraseña.
5. En GitHub, repositorio `ForestAlert` → Settings → Secrets and variables → Actions → *New
   repository secret*, cree estos cuatro:
   - `CLOUDFLARE_API_TOKEN` (paso 2)
   - `CLOUDFLARE_ACCOUNT_ID` (paso 3)
   - `INTERMEDIARIO_GH_TOKEN` (paso 1)
   - `INTERMEDIARIO_ADMIN_CODE` (paso 4)
6. Actions → **Intermediario** → *Run workflow*. Al terminar, el resumen de la ejecución muestra la
   dirección (`https://forestalert-intermediario.<su subdominio>.workers.dev`) y si responde bien.
   Después se vuelve a publicar solo cada vez que cambie `worker/` en `main`.

Mientras falte alguno de los cuatro secretos, el workflow termina sin hacer nada. Lo que firma el
código de administrador sale como «Administrador»; para otro nombre cambie `ADMIN_NOMBRE` en
`worker/wrangler.toml`.

**Limitaciones (léalas):**

- Un código filtrado permite agregar verificaciones falsas (firmadas con el nombre de ese código) y
  ver lo registrado hasta que se anule. No permite borrar nada.
- El *token* del intermediario caduca en la fecha que usted le puso; el intermediario la lee de
  GitHub y se la muestra al administrador. Al caducar, todos los códigos dejan de funcionar hasta
  que cree otro *token* y actualice el secreto `INTERMEDIARIO_GH_TOKEN` (y vuelva a correr el
  workflow).
- Plan gratuito de Cloudflare Workers: 100 000 solicitudes al día y 10 ms de procesador por
  solicitud. Para unos pocos guardaparques sobra, pero no se midió con uso real.
- El código queda guardado en el navegador del teléfono si se marca *Recordar*; quien use ese
  teléfono desbloqueado puede usarlo. Desmárquelo en teléfonos compartidos.
- Solo se probó con GitHub y el intermediario simulados en las pruebas y armando el paquete con
  `wrangler`; no se probó publicado en Cloudflare, contra GitHub real ni en un teléfono real.

## Ajustes sencillos (`ajustes.yaml`)

Opciones simples que se aplican sobre `config.yaml` (que conserva lo técnico: áreas, capas,
canales). Se editan a mano o desde la página web; un valor no válido detiene la ejecución con
un mensaje claro.

| Ajuste | Efecto |
|---|---|
| `incendios.activar` | `false` = no se avisan incendios (el mapa los sigue mostrando) |
| `incendios.confianza_minima`, `frp_minimo` | filtros de los avisos de FIRMS y de GOES-19 (en GOES-19: categorías 10-11 = high, 12-13 = nominal, 14-15 = low) |
| `incendios.dias_mapa` | días de detecciones en el mapa (1-7): ventana exacta de N × 24 h hasta el momento de publicar |
| `deforestacion.activar`, `confianza_minima`, `dias_revision` | avisos y ventana de GFW |
| `riesgo.activar`, `dias_pronostico` | avisar del riesgo pronosticado para los próximos N días |
| `riesgo.umbral_alto`, `umbral_muy_alto` | umbrales del FFWI |
| `riesgo.avisar_en` | niveles que reciben avisos de riesgo (por defecto PRIORITARIA e INTERMEDIA) |
| `avisar_niveles.<NIVEL>` | `false` = ese nivel no envía mensajes (lo detectado se registra para no enviarlo en bloque al reactivarlo) |

## Focos de GOES-19 (NOAA)

GOES-19 es el satélite geoestacionario GOES-Este (75,2° O). Su producto de nivel 2 *Fire/Hot
Spot Characterization* de disco completo (`ABI-L2-FDCF`) se publica cada 10 minutos: mientras
VIIRS y MODIS ven Costa Rica pocas veces al día, GOES-19 la mira 144 veces al día. A cambio,
su píxel es mucho mayor (unos 2,1 km en Costa Rica frente a 375 m de VIIRS) y detecta peor los
fuegos pequeños.

**Qué se lee.** Cada ejecución descarga solo los barridos nuevos de las últimas
`lookback_hours` horas (12 por defecto; con la ejecución horaria son unos 6 archivos de ~2 MB)
y guarda en `state/goes19.json` las detecciones de la región durante `retention_days` días
(7). En una prueba real con la temporada seca (20-3-2026, 16-22 UTC) se leyeron 38 barridos
(71,6 MB) en 7,3 s, con 51 detecciones en la región, la mayoría en Guanacaste.

**Categorías.** La variable `Mask` del archivo clasifica cada píxel con fuego:

| Código | Categoría | Confianza en ForestAlert |
|---|---|---|
| 10 / 30 | procesado (con FRP, temperatura y área del fuego) | high |
| 11 / 31 | saturado | high |
| 12 / 32 | con nubes | nominal |
| 13 / 33 | probabilidad alta | nominal |
| 14 / 34 | probabilidad media | low (no se lee por defecto) |
| 15 / 35 | probabilidad baja | low (no se lee por defecto) |

Los códigos 30-35 son los mismos con «filtrado temporal». El ReadMe de NOAA para GOES-19 en
madurez provisional dice que ese filtrado no funciona como se diseñó y que deben tratarse
igual que 10-15, y que la categoría de probabilidad baja tiene muchas falsas alarmas.

**Control de falsas alarmas (persistencia).** El mismo ReadMe documenta falsas alarmas por
nubes de agua aisladas, por superficies heterogéneas (suelo desnudo, lagos de enfriamiento,
zonas urbanas, costas; se repiten en los mismos lugares) y, de día, por errores de corregistro
entre las bandas 7 y 14. Por eso una detección aislada no se avisa ni se publica: un píxel se
confirma cuando él o un vecino (±1 fila o columna) tiene detecciones en al menos `min_scans`
barridos distintos (2) dentro de `persistence_minutes` (60). Las fuentes fijas de calor que se
repitan se excluyen con `exclude_points: [[lat, lon, radio_km], ...]`.

**Avisos y mapa.** Un aviso por píxel y episodio (detecciones del mismo píxel separadas por
menos de `episode_gap_hours`, 6 h): un incendio que arde varias horas se avisa una vez, con la
primera detección, el número de barridos y la FRP máxima. El mapa muestra cada detección
confirmada (un punto por barrido). Se aplican los mismos filtros que a FIRMS
(`incendios.confianza_minima` y `frp_minimo` de los ajustes); con `frp_minimo` mayor que 0 se
descartan las categorías sin FRP (11, 12, 13).

**Ubicación.** El punto es el centro del píxel, calculado con las fórmulas de la rejilla fija
del ABI (PUG vol. 3, sección 4.2.8) sobre el elipsoide, sin relieve. Visto desde 75° O, Costa
Rica está a unos 15° del cenit del satélite: un fuego a 3000 m de altitud aparece desplazado
unos 0,8 km hacia el noroeste. Con el tamaño del píxel, el fuego puede estar a 1-2 km del
punto.

Opciones en `config.yaml` (sección `sources.goes`): `enabled`, `bucket`, `product`,
`categories`, `min_scans`, `persistence_minutes`, `episode_gap_hours`, `lookback_hours`,
`max_files_per_run`, `retention_days`, `stale_minutes` (minutos sin barrido nuevo para marcar
la fuente como atrasada) y `exclude_points`. `python -m forestalert check` lista los barridos
disponibles.

Documentación usada:
- NOAA, [GOES-19 ABI L2 FireHotSpot Provisional ReadMe](https://noaasis.noaa.gov/pdf/ps-pvr/goes19/ABI/Fires%20and%20Hot%20Spots%20Characterization/Provisional/GOES-19_ABI_L2_FireHotSpot_Provisional_ReadMe.pdf)
  (madurez provisional, revisión del 5 de marzo de 2025): categorías, falsas alarmas conocidas
  y el problema del filtrado temporal.
- Google Earth Engine, [ficha de NOAA/GOES/19/FDCF](https://developers.google.com/earth-engine/datasets/catalog/NOAA_GOES_19_FDCF):
  tablas de categorías de `Mask` y de valores de `DQF`.
- AWS, [registro de NOAA GOES en Open Data](https://registry.opendata.aws/noaa-goes/): bucket y acceso sin cuenta.
- NOAA, [GOES-R PUG vol. 3 (L1b), rev. 2.3](https://origin-west-www-ospo.woc.noaa.gov/resources/documents/PUG/GS%20Series%20416-R-PUG-L1B-0347%20Vol%203%20Rev%202.3.pdf),
  sección 4.2.8: navegación de la rejilla fija. Las pruebas comprueban el ejemplo numérico de
  esa sección y el código se contrastó con la proyección `geos` de PROJ (coincide).
- Los tipos, escalas y valores de relleno de las variables (`Mask`, `Power`, `Temp`, `Area`,
  `DQF`, `x`, `y`) se tomaron de archivos reales del bucket.

**No verificado:** no se encontró un ReadMe de madurez completa (*Full*) para el producto de
GOES-19, así que se trata como provisional; NOAA lo puede haber actualizado sin que aparezca en
la búsqueda. Tampoco se ha comparado GOES-19 con FIRMS en los mismos días sobre Costa Rica (los
archivos de FIRMS de días pasados necesitan la clave), así que no hay una cifra propia de
cuántas detecciones de GOES-19 coinciden con VIIRS.

## Rayos de GOES-19 (GLM, NOAA)

El *Geostationary Lightning Mapper* (GLM) de GOES-19 detecta rayos de día y de noche. Su
producto de nivel 2 `GLM-L2-LCFA` se publica cada 20 segundos en el mismo bucket público de NOAA
en AWS que los focos de GOES-19 (`noaa-goes19`, sin clave ni cuenta).

**Qué hace ForestAlert con él (fuente `glm`):** no envía avisos propios, porque un rayo no es un
incendio. Añade contexto:

- en cada foco de un aviso de incendio, una línea como
  `Rayos (GOES-19 GLM) a ≤ 10 km en las 24 h previas: 7` (o `Sin rayos …`), contada antes de la
  primera detección del foco. Si en ese periodo faltan archivos (por ejemplo el primer día, que
  aún no hay 24 h leídas), lo dice: `(datos de solo el 40 % de ese periodo)`;
- lo mismo en la ventana de cada foco del mapa, en su tarjeta de la lista y en las descargas
  (columnas `rayos_glm_foco` y `rayos_glm_cobertura` de `focos.csv`, GeoJSON y KML);
- una capa **Rayos** en el mapa (apagada al inicio): los destellos de las últimas 24 h agrupados
  en celdas de ~5,5 km; el tamaño del punto crece con la cantidad;
- una **advertencia de rayos con riesgo alto** en la página (no envía mensajes): una celda de rayos de
  las últimas 24 h que está dentro del área prioritaria, o a 5 km o menos de su límite (la celda mide
  ~5,5 km y el error típico de ubicación es de 3,7 km), y cuyo punto de pronóstico más cercano (dentro de
  su propia celda de 5 o 15 km) llega hoy (horas que quedan) o mañana a un FFWI máximo igual o mayor que
  `riesgo.umbral_alto` (MUY ALTO desde `umbral_muy_alto`). Sale como rombo ⚡ en la capa de avisos de
  riesgo, como una tarjeta en *Activas* y como una línea «⚡ Rayos con riesgo alto» en el recuadro del área
  prioritaria (`site/rayosriesgo.js`). Solo con los datos en vivo: el archivo de días pasados no guarda rayos.
  Es para revisar la zona los días siguientes, no un incendio: un rayo puede encender un fuego que se vea
  horas o días después. No usa la lluvia de IMERG (necesita `EARTHDATA_TOKEN`), así que un rayo con
  lluvia fuerte también cuenta;

Sirve para valorar si un foco pudo empezar por un rayo y a cuál ir primero. No prueba la causa:
en Costa Rica la mayoría de los incendios forestales los provoca la gente, y un foco sin rayos
cerca no descarta un rayo que el sensor no vio.

**Cómo se calcula.** En cada ejecución se descargan solo los archivos de 20 s nuevos de las
últimas `lookback_hours` horas (3 por defecto), en paralelo, y se guardan en `state/glm.json`,
durante 48 h, el número de destellos por hora y por celda dentro de la región (áreas y vista del
mapa con 0,5° de margen) y qué archivos se leyeron. Las cuentas van por horas completas: desde la
hora de (primera detección − 24 h) hasta la hora de la primera detección, ambas incluidas, y por
el centro de cada celda. Con celdas de 0,05° el borde del radio de 10 km tiene un margen de unos
±4 km.

**Medido (12-12-2026, desde este entorno, no desde GitHub Actions):** una hora son unos 180
archivos y 69 MB (tarde seca de diciembre, 0 destellos sobre Costa Rica) a 94 MB (15-10-2026,
hora con tormentas: 374 destellos en la región); 3 h (539 archivos, 189 MB) se leyeron en 5,2 s
con 8 descargas en paralelo. En la ejecución horaria normal se leen unos 180 archivos.

| Clave en `config.yaml` (`sources.glm`) | Por defecto | Qué hace |
|---|---|---|
| `enabled` | `true` | `false` quita la línea de rayos, la capa y el estado |
| `lookback_hours` | 3 | horas revisadas en cada ejecución (cubre ejecuciones que se saltan) |
| `max_files_per_run` / `time_budget_seconds` | 600 / 240 | topes por ejecución; los archivos que no entran se leen en la siguiente |
| `workers` | 8 | descargas en paralelo |
| `retention_hours` | 48 | horas guardadas en `state/glm.json` |
| `cell_deg` | 0,05 | tamaño de celda (°) |
| `radius_km` / `window_hours` | 10 / 24 | radio y horas previas de la línea de cada foco (y horas de la capa) |
| `stale_minutes` | 30 | sin archivos nuevos en este tiempo, la fuente sale como «sin datos recientes» |

**Límites, según NOAA:**

- Es rayo **total**: dentro de la nube, entre nubes y nube-tierra, sin distinguirlos. Los que
  encienden fuegos son los nube-tierra, así que la cifra los incluye pero no los separa.
- Detecta del 70 al 90 % de los destellos (página del GLM de NESDIS); en la validación
  provisional de GOES-19 la eficiencia media fue del 75,3 %, con un 1,8 % de falsos eventos
  (reflejo del sol en agua y granjas solares, amaneceres y atardeceres sobre el mar), y el error
  de ubicación más probable fue de 3,7 km. El píxel mide ~8 km en el nadir y ~14 km en el borde.
- El producto de GOES-19 está en madurez **provisional**: NOAA advierte que el usuario debe
  revisar los datos antes de usarlos.
- La hora de cada destello se toma del inicio de su archivo (error menor de 20 s).

**Documentación consultada:**

- NOAA NESDIS, [Geostationary Lightning Mapper (GLM)](https://www.nesdis.noaa.gov/our-satellites/currently-flying/goes-east-west/geostationary-lightning-mapper-glm):
  tipos de rayo, resolución y eficiencia de detección.
- NOAA, [GOES-19 GLM Provisional ReadMe (13-3-2025)](https://noaasis.noaa.gov/pdf/ps-pvr/goes19/GLM/Provisional/GOES-19_GLM_Provisional_ReadMe.pdf):
  eficiencia del 75,3 %, falsos eventos, error de ubicación y uso desde el 12-2-2025.
- AWS, [registro de NOAA GOES en Open Data](https://registry.opendata.aws/noaa-goes/): bucket y acceso sin cuenta.
- Las variables (`flash_lat`, `flash_lon`, en float32) y el volumen por hora se tomaron de
  archivos reales del bucket.

**No verificado:** no se ha comparado el GLM con una red de rayos en tierra sobre Costa Rica ni
con incendios causados por rayo, así que no hay una cifra propia de cuántos rayos ve en la zona.
Tampoco se ha medido el tiempo de descarga desde los servidores de GitHub Actions (solo desde
este entorno); los topes de archivos y de tiempo evitan que una descarga lenta alargue la
ejecución.

## Lluvia de NASA GPM IMERG (opcional, cuenta Earthdata)

IMERG estima la lluvia cada media hora en celdas de 0,1° (unos 11 km) combinando los satélites
de microondas de la misión GPM con infrarrojo geoestacionario. ForestAlert usa la **ejecución
temprana** (producto `GPM_3IMERGHHE` versión 07 de GES DISC), que se publica unas **4 horas**
después de la observación.

Qué hace (no envía avisos propios):
- En cada aviso de incendio y en cada foco del mapa y de la lista añade una línea como
  `Lluvia estimada (NASA IMERG) en la celda del foco en las 24 h previas: 6.5 mm`
  (o `Sin lluvia estimada …`), sumada antes de la primera detección del foco (en GOES-19, el
  inicio del episodio). Si falta parte de ese periodo, lo dice con el porcentaje: con un foco
  recién detectado lo normal es un 80-85 %, porque las últimas ~4 h aún no están publicadas.
- Añade al mapa la capa **Lluvia** (apagada al inicio): lluvia de las últimas 24 h por celdas,
  en cuatro clases (1-5, 5-20, 20-50 y ≥ 50 mm).
- En las descargas, las columnas `lluvia_imerg_mm` y `lluvia_imerg_cobertura`.

Cálculo:
- Cada archivo es global; se descarga entero y solo se guarda la región de las áreas y del mapa
  (`state/imerg.json`, 48 h). La tasa del archivo (mm/h) se pasa a mm de esa media hora (× 0,5).
- Se suma por horas completas, desde la hora de (primera detección − 24 h) hasta la hora de la
  primera detección, en la celda IMERG que contiene el foco (sin radio).
- Las celdas con valor faltante (`_FillValue` −9999,9 o negativo) no cuentan como 0 mm: bajan la
  cobertura que se indica.

Activarla (los pasos de la cuenta son suyos; ForestAlert no los hace):
1. Cree una cuenta gratuita en [NASA Earthdata Login](https://urs.earthdata.nasa.gov/).
2. En su perfil de Earthdata, autorice la aplicación **NASA GESDISC DATA ARCHIVE** (es la que da
   acceso a los archivos de GES DISC).
3. En el menú **Generate Token**, genere un token y cópielo. **Caduca a los 60 días** (lo indica
   la [guía de tokens EDL de LAADS](https://ladsweb.modaps.eosdis.nasa.gov/learn/download-files-using-edl-tokens/)):
   entonces genere otro y actualice el secreto. El estado «Lluvia» del mapa dirá «Earthdata
   rechazó el token» cuando haya caducado.
4. En GitHub: Settings → Secrets and variables → Actions → New repository secret, nombre
   `EARTHDATA_TOKEN`, valor el token.
5. Compruébelo con `python -m forestalert check` (o en la siguiente ejecución, en el estado de
   las fuentes del mapa): lista las medias horas disponibles, descarga la última e indica cuántos
   MB pesa y cuántas celdas con lluvia y sin dato hay en sus áreas.

Configuración (`sources.imerg` en `config.yaml`, con `enabled: auto` se activa sola si existe el
secreto):

| Clave | Por defecto | Qué hace |
|---|---|---|
| `lookback_hours` | 30 | horas revisadas hacia atrás en cada ejecución (solo se descargan archivos nuevos) |
| `max_files_per_run` | 12 | tope de archivos de media hora por ejecución (la primera vez tarda unas 4 ejecuciones en llenar 24 h) |
| `time_budget_seconds` | 180 | tope de tiempo de descarga por ejecución |
| `workers` | 4 | descargas en paralelo |
| `retention_hours` | 48 | lluvia guardada |
| `window_hours` | 24 | horas previas al foco y periodo de la capa del mapa |
| `min_map_mm` | 1 | las celdas con menos lluvia no se dibujan |
| `stale_minutes` | 420 | sin medias horas nuevas en 7 h, la fuente se marca «sin datos recientes» |

Límites (según NASA): es una **estimación por satélite**, no un pluviómetro; la ejecución temprana
solo usa el desplazamiento de las nubes hacia adelante y una calibración climatológica mensual
(la ejecución final, mejor, llega meses después). Puede no ver lluvias pequeñas o muy cortas y
equivocarse en la cantidad de las tormentas. Una celda de 11 km no describe el combustible de un
punto concreto.

Documentación usada:
- NASA Earthdata, [ficha de GPM_3IMERGHHE V07](https://www.earthdata.nasa.gov/data/catalog/ges-disc-gpm-3imerghhe-07):
  latencia de ~4 h, media hora, 0,1°, uso de la ejecución temprana y versión 07B vigente.
- Metadatos del conjunto en [catalog.data.gov](https://catalog.data.gov/dataset/gpm-imerg-early-precipitation-l3-half-hourly-0-1-degree-x-0-1-degree-v07-gpm-3imerghhe-at--020d4):
  archivo HTTPS `https://gpm1.gesdisc.eosdis.nasa.gov/data/GPM_L3/GPM_3IMERGHHE.07/`.
- The HDF Group, [estructura de un archivo IMERG V07B](https://eosdap.hdfgroup.org/opendap/data/hdf5/3B-HHR.MS.MRG.3IMERG.20000601-S000000-E002959.0000.V07B.h5.info):
  `/Grid/precipitation` [time][lon][lat] en mm/h, `_FillValue` −9999,9, rejilla de 3600 × 1800.
- NASA LAADS, [descarga con tokens EDL](https://ladsweb.modaps.eosdis.nasa.gov/learn/download-files-using-edl-tokens/):
  cabecera `Authorization: Bearer`, validez de 60 días y que el token sirve en cualquier sitio de Earthdata.

**No verificado** (los servidores de NASA no son accesibles desde el entorno donde se programó):
- No se ha descargado ningún archivo real con este código. Los subdirectorios por año y día del
  año (`…/2026/346/`) y el nombre `3B-HHR-E.MS.MRG.3IMERG.AAAAMMDD-Shhmmss-Ehhmmss.mmmm.V07B.HDF5`
  siguen la convención de GES DISC y del archivo de ejemplo, pero no se han visto en un listado
  real. El lector valida la estructura del archivo y, si algo no encaja, lo informa como error de
  la fuente sin afectar a los avisos.
- No se ha comprobado que GES DISC acepte el token sin pasos extra; la guía de LAADS indica que
  hacen falta redirecciones y cookies, que ForestAlert sigue con su sesión HTTP.
- El tamaño de cada archivo y el tiempo de descarga desde GitHub Actions: el estado de la fuente
  muestra `mb_descargados` y `mb_por_archivo` en cada ejecución.

Por todo esto, el primer `forestalert check` con el token es la verificación real.

### Peligro de incendio de GWIS (no integrado)

Se evaluó añadir el pronóstico de FWI de GWIS (JRC/Copernicus, modelo de ECMWF, ~8 km, hasta 9
días). **No se integró** porque no tiene un acceso automático documentado: ECMWF indica que los
datos en tiempo real de CEMS-Fire solo se distribuyen por las webs de EFFIS y GWIS y un
[formulario de solicitud](https://effis.jrc.ec.europa.eu/apps/data.request.form/) (página
*Real time 10 days forecast fire danger prediction* de la documentación de CEMS en ECMWF), y el
servicio de mapas que usa el visor de GWIS no está documentado y respondía con un error de
configuración al revisarlo. Programarlo sobre ese servicio podría dejar de funcionar sin aviso.
ForestAlert ya calcula el FWI canadiense con el pronóstico de Open-Meteo (pestaña Riesgo). Para
compararlo a mano, el [visor de situación actual de GWIS](https://gwis.jrc.ec.europa.eu/apps/gwis_current_situation/)
muestra el FWI de ECMWF (clases de GWIS: bajo < 11,2; moderado 11,2-21,3; alto 21,3-38;
muy alto 38-50; extremo 50-70; muy extremo > 70). La licencia de los datos de GWIS es CC BY 4.0.

## Focos de Sentinel-3 SLSTR (opcional, cuenta EUMETSAT)

Los satélites europeos **Sentinel-3A y Sentinel-3B** llevan el radiómetro SLSTR (píxel térmico de
1 km). EUMETSAT publica su producto de focos con potencia radiativa (FRP) **casi en tiempo real**,
menos de 3 horas después de cada paso, en gránulos de 3 minutos (colección `EO:EUM:DAT:0417` del
EUMETSAT Data Store). Cada satélite pasa sobre Costa Rica unas dos veces al día (hacia las 10 h y
las 22 h locales), así que entre los dos se esperan **unos 4 pasos diarios**. Es otro sensor, otro
algoritmo y otra hora de paso que VIIRS/MODIS: sirve para contrastar y para ver focos que FIRMS
no ve en ese momento.

Qué hace ForestAlert con él:

- Cada ejecución busca (búsqueda pública, sin clave) los gránulos de las últimas 24 h que tocan
  las áreas y **solo descarga los que EUMETSAT marca con fuego detectado**, y de ellos solo el
  archivo `FRP_MWIR1km_standard.csv` (unos kB), no el producto completo.
- Cada píxel con fuego es un foco como los de FIRMS: aparece en el mapa (producto «Sentinel-3
  SLSTR (píxel de 1 km)»), entra en los avisos con el mismo ajuste de confianza mínima y FRP
  mínima de `ajustes.yaml`, en las descargas CSV/GeoJSON/KML y en el estado de fuentes
  («Sentinel-3»). Los avisos dicen «Fuente: Copernicus Sentinel-3 (EUMETSAT)».
- Confianza: EUMETSAT clasifica cada píxel en 0 baja (< 30 %), 1 nominal (30-80 %) y 2 alta
  (> 80 %) y **recomienda usar solo nominal y alta**; ForestAlert las traduce a baja, nominal y
  alta (la misma escala de FIRMS), y con el ajuste por defecto (`nominal`) las bajas solo se ven
  en el mapa, no se avisan.
- Día o noche: se toma de la columna del archivo; si no viene, se calcula con la altura del Sol en
  el píxel (umbral de 85° de cenit, el del procesador de SLSTR).

### Activarlo (lo hace usted; la cuenta es suya)

1. Cree una cuenta gratuita del **EUMETSAT Data Store** en <https://data.eumetsat.int> (botón de
   registro). Lea y, si está de acuerdo, acepte las condiciones que muestre el registro: los datos
   Sentinel de Copernicus son de uso libre y gratuito, pero la aceptación es suya.
2. Con la sesión iniciada, abra su perfil (arriba a la derecha) → pestaña **API Keys**, o vaya a
   <https://api.eumetsat.int/api-key>, y copie las dos claves: **Consumer key** y
   **Consumer secret**.
3. En GitHub: *Settings → Secrets and variables → Actions → New repository secret*, cree
   `EUMETSAT_CONSUMER_KEY` y `EUMETSAT_CONSUMER_SECRET` con esos dos valores (sin espacios).
4. En la siguiente ejecución, el resumen de *Actions* muestra «Focos Sentinel-3 ✅» y en el mapa
   aparece la ficha «Sentinel-3» en el estado de fuentes. `python -m forestalert check` comprueba
   las claves, cuenta los gránulos de las últimas 24 h y, si hay alguno con fuego, descarga uno e
   imprime las columnas del CSV.

Sin las dos claves la fuente queda apagada (`enabled: auto`) y el mapa lo indica. Para apagarla
teniendo las claves, ponga `enabled: false` en `config.yaml`.

| Opción (`config.yaml`, `sources.sentinel3`) | Por defecto | Qué hace |
|---|---|---|
| `lookback_hours` | 24 | Horas hacia atrás que se buscan en cada ejecución (6-168) |
| `max_files_per_run` | 40 | Tope de gránulos con fuego descargados por ejecución (los más recientes primero) |
| `time_budget_seconds` | 120 | Tope de tiempo de descarga por ejecución |
| `retention_days` | 7 | Días de detecciones guardadas en `state/sentinel3.json` |
| `stale_minutes` | 1080 | Sin pasos sobre la región en 18 h, la fuente se marca «sin datos recientes» |
| `exclude_points` | `[]` | Fuentes de calor fijas a ignorar: `[[lat, lon, radio_km], ...]` |

### Limitaciones que da EUMETSAT

Del [aviso de producto EUM2076909 (11-06-2026, colección 3.2)](https://user.eumetsat.int/s3/ope-eup-strapi-media/Sentinel_3_Product_Notice_SLSTR_L2_NRT_FRP_Coll_3_2_d8cc82825c.pdf):

- La rama MWIR estándar (la que se usa aquí) se procesa **de día y de noche**; la rama SWIR diurna
  todavía no está activa. Páginas más antiguas de EUMETSAT dicen que el producto es «sobre todo
  nocturno»: eso era antes de la colección 3.2.
- De día puede haber **falsas alarmas** por superficies muy reflectantes y bordes de nube (EUMETSAT
  fuerza esos píxeles a confianza baja).
- La banda S7 deja de ser lineal por encima de 305 K y se satura hacia 313 K: en fuegos intensos
  la FRP puede quedar subestimada.
- El Data Store guarda un archivo móvil de **un mes**; ForestAlert solo pide las últimas 24 h.

### Documentación consultada

- EUMETSAT, [Copernicus Sentinel-3 NRT Fire Radiative Power](https://www.eumetsat.int/S3-NRT-FRP):
  descripción, latencia (< 3 h) y píxel de 1 km.
- EUMETSAT, aviso de producto de la colección 3.2 (enlace arriba): archivos `FRP_MWIR1km_standard`
  en CSV y NetCDF, clases de confianza y limitaciones.
- Búsqueda pública del Data Store (consultada el 12-12-2026 con el rectángulo de Costa Rica):
  `https://api.eumetsat.int/data/search-products/1.0.0/os?format=json&pi=EO:EUM:DAT:0417&bbox=…`
  devolvió gránulos `S3A_SL_2_FRP____…_NR_003.SEN3` con `extraInformation.fireDetected` y, entre sus
  archivos, `FRP_MWIR1km_standard.csv`.
- Biblioteca oficial `eumdac` 4.0.0 de EUMETSAT (`token.py`, `product.py`, `endpoints.ini`): token en
  `https://api.eumetsat.int/token` con autenticación básica y `grant_type=client_credentials`, y
  descarga de un archivo suelto con `…/products/{id}/entry?name=…`.
- Ejemplo de EUMETSAT (curso NERO 2025, `sentinel3_fire_script.py`): lee
  `FRP_MWIR1km_standard.csv` de la colección `EO:EUM:DAT:0417` con las columnas `lat(deg)`,
  `lon(deg)`, `day` y `time`.

### No verificado

- **No se descargó ningún CSV real**: la descarga necesita una cuenta y este entorno no tiene una.
  Los nombres de las columnas `FRP`, `FRPerr`, `confidence_class`, `confidence`, `MWIR_BT`, `D/N` y
  `satellite` salen de un lector publicado por terceros (OpenConditions), no de una especificación
  de EUMETSAT. El lector busca las columnas por nombre y, si faltan las obligatorias (`lat`, `lon`,
  `day`, `time`, `FRP`), marca la fuente en error con el nombre de la columna que falta, en vez de
  leer datos equivocados. `python -m forestalert check` imprime la cabecera real para comprobarlo.
- No se comprobó que la búsqueda pública acepte siempre peticiones sin token ni la duración real
  del token (se usa `expires_in` de la respuesta y se renueva una vez si caduca durante la descarga).
- No se midió el tiempo real en *Actions*; por el tamaño (kB por gránulo, unos 4-8 gránulos al día
  sobre la región) debería ser de pocos segundos.
- Si el registro del Data Store pide aceptar una licencia específica para la colección antes de
  descargar, la primera ejecución lo mostrará como «EUMETSAT negó la descarga».

## Superficie aproximada de la deforestación (hectáreas)

Cada píxel, zona y requerimiento de verificación de deforestación muestra una **superficie
aproximada en hectáreas**, por ejemplo «≈ 0,22 ha (6 píxeles de 10 m y 2 de 30 m)». Se calcula
así (`forestalert/superficie.py` y la misma lógica en `site/superficie.js`):

- **Tamaño de cada píxel.** La Data API de GFW publica cada alerta como el centro de un píxel de
  una cuadrícula geográfica (EPSG:4326). Según sus recursos (rutas `.../epsg-4326/10/N/...`,
  teselas de 10° con N píxeles por lado): alertas integradas (GLAD-L + GLAD-S2 + RADD) en
  10°/100000 = **0,0001° («10 m»)**, con GLAD-L remuestreado de 30 a 10 m por GFW; DIST-ALERT en
  10°/40000 = **0,00025° («30 m»)**. `alertas.json` trae `deforestacion.pixel_m` (fuente → metros);
  si falta (datos de antes), la cuadrícula se reconoce por la coordenada del centro.
- **Superficie según la latitud.** En grados, un píxel ocupa menos metros cuanto más al norte.
  Se usa la longitud de un grado de latitud y de longitud sobre el elipsoide WGS84 en la latitud
  de cada fila de píxeles: a 9,7° N, ~121 m² (0,012 ha) por píxel de 10 m y ~759 m² (0,076 ha)
  por píxel de 30 m. La diferencia con la superficie exacta en el elipsoide es menor de 0,0001 %.
- **Sin contar dos veces.** Las dos fuentes pueden marcar el mismo terreno. Sus cuadrículas
  comparten bordes cada 0,00005°, así que cada píxel se reparte en subceldas de 0,00005° y cada
  subcelda cuenta una sola vez; la ficha de la zona dice cuánto se descontó. Un mismo píxel con
  dos fechas también cuenta una vez. En los requerimientos del 13-12-2026, D-2026-0004 suma
  1,47 ha píxel a píxel y 1,13 ha sin el solape.
- **Qué muestra.** La ficha de un píxel, su superficie; la de una zona, la de los píxeles que
  pasan los filtros (y su nota); las tarjetas de zona y de la lista Activas y el resumen de la
  lista, la cifra corta (« · ≈ 0,22 ha»). Los requerimientos de la pestaña Verificar guardan sus
  píxeles (`pixeles`, índices de fila y columna por cuadrícula) y `area_ha`; los creados antes de
  este cálculo la toman de sus puntos guardados. Con `area_minima` (más de 20 000 píxeles, más
  detecciones que puntos guardados o puntos sin cuadrícula reconocible) se muestra «≥».
- **Límites.** Es la suma de los píxeles alertados, no el borde medido del claro: un claro puede
  ocupar solo parte de un píxel, o tener partes que el satélite no marcó (nubes, otra fecha fuera
  de la ventana de 45 días). Si la lista se recortó (`truncado`), las zonas pueden quedar cortas.

## Cruce de las alertas de GFW con los focos de calor

DIST-ALERT y las alertas integradas de Global Forest Watch dicen que la vegetación de un píxel
de 30 m cambió, pero no por qué: puede ser tala, un cultivo, un deslizamiento o un incendio.
ForestAlert cruza cada píxel de alerta con los **focos de calor de los días anteriores** que
tiene guardados. Si hubo uno cerca, el aviso de deforestación y el mapa lo dicen:

> 🔥 Focos de calor previos a 300 m: 2 detecciones VIIRS (2026-12-02 al 2026-12-05).
> Probable perturbación por fuego.

- **De dónde salen los focos**: del historial diario del mapa (`state/historial/`,
  `history_days`, 90 días por defecto), que guarda todas las detecciones de FIRMS (y de
  GOES-19 y Sentinel-3 si están activos) que cayeron en un área vigilada, más las de la ventana
  actual. No hace consultas nuevas ni necesita claves.
- **Criterio** (sección `cruce_fuego` de `config.yaml`): el foco está a menos del radio de su
  sensor (VIIRS 500 m, MODIS 1000 m, Sentinel-3 1000 m; GOES-19 no se usa por defecto, porque
  su píxel de ~2 km y el desplazamiento por paralaje dan coincidencias poco fiables), su día
  local está entre `dias_antes` (30) días antes de la fecha de la alerta y `dias_despues` (0 =
  el mismo día) días después, y su confianza es al menos `confianza_minima` (nominal).
- **En el mapa**: los píxeles con foco previo tienen el borde naranja; su ventana y la de su
  zona dicen a qué distancia y de qué fechas; la tarjeta de la zona lo repite; el resumen de la
  pestaña Deforestación cuenta las zonas con foco previo; y en *Filtros* («Deforestación: foco
  de calor previo») se pueden ver solo las alertas con foco previo o solo las que no lo tienen.
- **En `data/alertas.json`**: cada píxel lleva `fuego` (distancia en metros al foco previo más
  cercano, o `null`), cada zona lleva `fuego` (`detecciones`, `primera`, `ultima`, `sensores`,
  `dist_min_m`, `pixeles`) o `null`, y `deforestacion.cruce_fuego` resume el cruce (criterio,
  `historial_desde`, zonas y píxeles con foco previo, y `pixeles_cobertura_parcial`).

Cómo leerlo:

- Es una **indicación, no una atribución**: un foco cercano no prueba que el fuego causara la
  perturbación (puede ser una quema agrícola vecina), y la falta de foco no prueba lo contrario
  (nubes o humo durante el paso del satélite, o un fuego pequeño o de sotobosque que no se
  detectó).
- **Cobertura**: el historial empieza el día en que ForestAlert empezó a guardarlo y conserva
  `history_days` días. Para una alerta cuya ventana empieza antes de `historial_desde`, «sin foco
  previo» solo vale desde esa fecha (el resumen cuenta esos píxeles en
  `pixeles_cobertura_parcial`). Con `dias_revision` de 45 días y `dias_antes` de 30, hacen falta
  75 días de historial para cubrir todas las alertas.
- **Radios**: se mide hasta el centro del píxel del foco. En el borde de la pasada el píxel de
  VIIRS llega a ~0,8 km y el de MODIS a ~2 × 4,8 km, así que algunos focos de borde de pasada
  quedan fuera del radio; subir el radio encuentra más, pero también más quemas vecinas que no
  tienen que ver. El historial no guarda el tamaño de cada píxel (`scan`/`track` de FIRMS), por
  eso el radio es fijo por sensor.
- Las confianzas de MODIS (0-100) se traducen a baja/nominal/alta como en el resto de
  ForestAlert.

### Área quemada de Copernicus (no integrada)

Se evaluó añadir el área quemada diaria de 300 m del Servicio de Vigilancia Terrestre de
Copernicus (CLMS *Burnt Area* v4, NRT), que habría confirmado el cruce con una cicatriz de
quema. **No se integró** por estas razones, revisadas el 12-12-2026:

- **No hay datos recientes**: el catálogo STAC de Copernicus Data Space
  (`stac.dataspace.copernicus.eu`, colecciones `clms_ba_global_300m_daily_v4_cog` y
  `clms_ba_global_300m_daily_v4_nc`) no tiene ningún día publicado después del 19-09-2026. El
  último aviso de producción de CLMS sobre este producto (21-09-2026) anunciaba que la versión
  diaria pasaría a usar los focos NRT de NOAA-20 desde el 1-10-2026 por el fin de Suomi NPP,
  pero a la fecha de la revisión no aparece ningún día nuevo ni un aviso que lo explique.
- **Precisión baja en tiempo casi real**: la documentación del producto da para la versión NRT
  un índice Dice de 56,5 %, no cumple el umbral de comisión de GCOS y omite muchos fuegos
  pequeños. Solo busca área quemada a menos de 20 km de un foco activo de VIIRS, así que añade
  poco a lo que ForestAlert ya cruza con esos mismos focos.
- **Necesita cuenta**: los archivos (COG de ~48 MB por banda, globales) se descargan con una
  cuenta de Copernicus Data Space y un cliente OAuth, que tendría que crear usted.

Si CLMS reanuda la publicación, se puede retomar: la consulta diaria por Sentinel Hub de
Copernicus Data Space para el recuadro de Costa Rica costaría unas 5 unidades de proceso (la
cuota gratuita es de 10 000 al mes). El área quemada mensual de NASA (VNP64A1, 500 m) tampoco
sirve para avisos: es mensual y se basa en Suomi NPP, que dejó de operar el 2-11-2026.

Fuentes: [ficha del producto diario v4](https://land.copernicus.eu/en/products/vegetation/burnt-area-v4-daily-300m),
[avisos de producción de CLMS](https://land.copernicus.eu/en/production-updates) (en especial
*Global Burnt Area production switch to NOAA-20 VIIRS source*) y el catálogo STAC citado.

## Pronóstico de riesgo de incendio

- Rejilla de puntos cada 15 km sobre tierra firme (límite IGN) y cada 5 km en la zona
  prioritaria (281 puntos). Una consulta multipunto a Open-Meteo con 8 días de pronóstico
  horario; el índice de Fosberg (FFWI) se calcula para cada hora.
- Para cada área y cada día de los próximos `dias_pronostico` (hora de Costa Rica, solo horas
  futuras) se toma el FFWI máximo de sus puntos. Si alcanza un umbral se envía **un mensaje
  por área con los días en riesgo**; un mismo día solo se vuelve a avisar si sube de nivel.
  Cada punto pertenece al área de mayor prioridad que lo contiene, como las detecciones.
- El pronóstico se guarda en `state/forecast.json` y se reutiliza 3 h (`refresh_hours`) para
  no agotar la cuota gratuita (cada punto cuenta como una llamada: ~2 400 llamadas/día de
  un máximo de 10 000). Si Open-Meteo falla se usa la última copia de menos de 24 h,
  avisándolo.

**Índices del mapa** (los avisos siguen usando solo el FFWI y sus umbrales de `ajustes.yaml`):

- **Chandler (CBI)**: `((110 − 1,373·HR) − 0,54·(10,20 − T)) · 124·10^(−0,0142·HR) / 60`, con
  T en °C y HR en %. Se calcula cada hora con el mismo pronóstico y se muestra el máximo del
  día o el valor a las 6, 12 o 18 h. Clases del Servicio Meteorológico de EE. UU.: bajo < 50,
  moderado 50–75, alto 75–90, muy alto 90–97,5, extremo ≥ 97,5.
- **FWI canadiense** (Van Wagner 1987, mismas ecuaciones que `cffdrs`/`xclim`, comprobado
  contra xclim): códigos de humedad FFMC, DMC y DC, e índices ISI, BUI y FWI, con la
  temperatura, la humedad y el viento del mediodía local y la lluvia de 24 h. La duración del
  día usa las bandas de latitud de GFWED para el trópico. Como depende de la sequedad
  acumulada, la primera ejecución lo reconstruye con `spinup_days` (60) días pasados de
  Open-Meteo, por lotes para no pasar del límite por minuto (unas 1 200 llamadas, una sola
  vez); los códigos quedan en `state/fwi.json` y cada día avanzan con el dato nuevo. Si esa
  reconstrucción falla se reintenta 6 h después, sin afectar a los avisos. Clases de EFFIS
  (Europa): muy bajo < 5,2, bajo 5,2–11,2, moderado 11,2–21,3, alto 21,3–38, muy alto 38–50,
  extremo ≥ 50. No están calibradas para Costa Rica: sirven para comparar días y lugares.
  Se apaga con `fire_weather.fwi: false`.

**Comparación con el SATIF del SINAC.** El visor oficial publica el FWI de las 6, 12 y 18 h
como un mapa de cuatro clases (Riesgo Bajo, Medio, Alto y Extremo), sin valores numéricos y
sin días pasados, y el SINAC no publica sus umbrales. Para saber qué cortes del FWI propio
reproducen esas clases, cada ejecución lee la clase oficial en cada punto de la rejilla
(tres mapas de unos 10 KB por hora, del servidor público del visor) y la guarda junto al
FWI propio calculado para esa misma hora, en `state/satif/` (una copia se publica en
`data/satif/` del sitio y sirve para recuperarlo si la caché se pierde). El FWI «a una
hora» usa las ecuaciones de siempre con el tiempo de esa hora y los códigos del día
anterior; a las 12 h coincide con el diario. Si el servidor oficial no responde se anota y
se reintenta a la hora siguiente; nunca afecta a los avisos. Se configura en `satif:` de
`config.yaml`.

**Limitación actual: el servidor del SINAC no responde a GitHub Actions.** El servidor del
visor y de sus mapas (`gestion.` y `geopgestion.incendiosforestales.cr`, misma dirección)
completa la conexión cifrada con las máquinas de GitHub y la cierra sin responder a
cualquier petición: con la identificación de ForestAlert, con una descriptiva con enlace de
contacto, con la de `python-requests`, con la de `curl` o sin ninguna, y tanto al mapa como
a `GetCapabilities` o a la raíz `/`. Otro sitio del Estado (`www.imn.ac.cr`) sí responde
desde las mismas máquinas, y el visor funciona con normalidad desde Costa Rica: todo apunta
a que el corte depende de la dirección de origen y no de la identificación (prueba del 6 de
diciembre de 2026, una máquina por variante; no se probó a hacerse pasar por un navegador).
Mientras dure, la parte del SATIF de cada día queda vacía y el motivo se anota en `errores`;
la parte propia sí se guarda, de modo que cuando haya acceso solo faltarán los días del
SATIF, que no se pueden recuperar porque el visor solo muestra el día en curso. Las vías son
pedir al PNMF del SINAC que permita el acceso desde GitHub o que facilite las clases diarias
(o sus umbrales), o registrar las clases desde un equipo en Costa Rica.

Con suficientes días, sobre todo de la época seca, se pide la comparación desde *Actions*
→ *ForestAlert* → *Run workflow* marcando «Comparar con el SATIF» (el resultado sale en el
resumen de esa ejecución), o en local con `python -m forestalert satif-ajuste`. Busca de
forma exacta los cortes que mejor reproducen las clases oficiales, con todas las clases
pesando lo mismo, da un intervalo remuestreando días, la tabla de coincidencias y avisa si
faltan días o casos de alguna clase. Opciones: `--hora 12`, `--nivel PRIORITARIA`,
`--indice ffwi` (u otro índice propio), `--desde` y `--hasta`. Los cortes que propone no son
los umbrales oficiales, que no son públicos: son los valores del FWI de ForestAlert
(Open-Meteo) que más se parecen a lo que publica el SATIF (con datos del IMN).

Ejemplo de mensaje:

```
⚠️ RIESGO de incendio pronosticado · prioridad media

Área: Áreas silvestres protegidas de Costa Rica (SINAC 2023)
Prioridad de la zona: media (dentro de ASP)
Pronóstico de condiciones meteorológicas favorables a incendios:

▸ vie 2026-12-04: MUY ALTO (FFWI máx. 80.1; 3 de 48 punto(s) en riesgo)
   Hora del máximo: 2026-12-04 13:00 (America/Costa_Rica) · Temp. 33.0 °C · Humedad 20 % · Viento 40 km/h
   Punto central CRTM05 (EPSG:5367): E … · N …
   Dentro de ASP: …
   Google Maps: https://www.google.com/maps/search/?api=1&query=…
```

---

## Elegir cómo desplegarlo (gratis)

| Opción | Coste | Requisitos |
|---|---|---|
| **A. GitHub Actions** (recomendado) | 0 € | Cuenta de GitHub; incluye la página web del mapa |
| **B. Servidor propio con Docker** | 0 € (PC/Raspberry Pi propia, o VM "Always Free" de Oracle Cloud) | Máquina encendida 24 h |

---

## Paso 1 – Claves gratuitas de las fuentes

### NASA FIRMS (`FIRMS_MAP_KEY`) – recomendado
1. Vaya a <https://firms.modaps.eosdis.nasa.gov/api/map_key/>, introduzca su email y recibirá la clave.
2. Sin clave la app también funciona: descarga los CSV globales públicos (24 h, 48 h o 7 días
   según `day_range` y `incendios.dias_mapa`; una sola descarga por producto y ejecución). Son
   pesados (el de 7 días, ~25 MB por satélite): se recortan a la región de las áreas al leerlos,
   pero con clave las consultas se limitan a Costa Rica desde el origen (recomendado).
   FIRMS entrega algo más de lo pedido (el de «48h» llega a unas 54 h; con clave se piden días UTC
   completos): al publicar se descartan las detecciones de más de `dias_mapa` × 24 h.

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

### NOAA GOES-19
No necesita clave ni cuenta: los archivos están en el repositorio público de NOAA en AWS
(bucket `noaa-goes19`, región us-east-1, acceso sin cuenta según el
[registro de Open Data de AWS](https://registry.opendata.aws/noaa-goes/)). Detalles en
[Focos de GOES-19](#focos-de-goes-19-noaa). Lo mismo vale para los rayos del GLM (mismo bucket):
[Rayos de GOES-19](#rayos-de-goes-19-glm-noaa).

### NASA Earthdata (`EARTHDATA_TOKEN`) – opcional, para la lluvia de IMERG
Cuenta gratuita y token que caduca a los 60 días. Pasos en
[Lluvia de NASA GPM IMERG](#lluvia-de-nasa-gpm-imerg-opcional-cuenta-earthdata).

### EUMETSAT (`EUMETSAT_CONSUMER_KEY` y `EUMETSAT_CONSUMER_SECRET`) – opcional, para Sentinel-3
Cuenta gratuita del EUMETSAT Data Store y sus dos claves del API. Pasos en
[Focos de Sentinel-3 SLSTR](#focos-de-sentinel-3-slstr-opcional-cuenta-eumetsat).

## Paso 2 – Canales de aviso

### Telegram (recomendado, oficial y gratis)
1. En Telegram hable con **@BotFather** → `/newbot` → copie el token (`TELEGRAM_BOT_TOKEN`).
2. Cree un grupo, añada su bot y escriba en el grupo `/start@NombreDeSuBot` (por defecto
   los bots solo reciben comandos en grupos).
3. Abra `https://api.telegram.org/bot<TOKEN>/getUpdates` y copie `chat.id`
   (en grupos es un número negativo, p. ej. `-1001234567890`) → `TELEGRAM_CHAT_ID`.

### Email
Con Gmail: active la verificación en dos pasos y cree una *contraseña de aplicación*.
`SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER`/`SMTP_FROM` = su dirección,
`SMTP_PASSWORD` = contraseña de aplicación, `ALERT_EMAILS` = destinatarios separados por comas.

### Dispositivo: ntfy (push al móvil o PC, sin cuenta)
Instale la app **ntfy**, suscríbase a un tema con nombre largo y difícil de adivinar
(p. ej. `forestalert-7f3k9q2x`) y póngalo en `NTFY_TOPIC`. Los temas de ntfy.sh son
públicos para quien conozca el nombre.

Solo existen estos tres canales (dispositivo, email y Telegram). Todos los canales usan `enabled: auto`: se activan solos cuando sus datos están definidos.

### Destinos por zona de prioridad (opcional)

Cada canal tiene un destino general, que recibe todos los niveles, y puede tener además un
destino propio para cada zona (PRIORITARIA, INTERMEDIA o BAJA). Un aviso de la zona
PRIORITARIA va al destino general y al de PRIORITARIA, sin repetir a quien esté en los dos.
Así, por ejemplo, el personal del Bloque Tapantí–Macizo de la Muerte puede recibir solo la
zona prioritaria en su propio grupo de Telegram o tema de ntfy, mientras la coordinación
recibe todo en el general. Los avisos del sistema (una fuente caída, un satélite sin datos)
van solo a los destinos generales.

Las variables son `TELEGRAM_CHAT_ID_<NIVEL>`, `ALERT_EMAILS_<NIVEL>` y `NTFY_TOPIC_<NIVEL>`
(por ejemplo `TELEGRAM_CHAT_ID_PRIORITARIA`). Los vacíos se ignoran y un canal puede
funcionar solo con destinos por zona, sin destino general. En email cada grupo recibe su
propio correo, de modo que nadie ve las direcciones de otro grupo.
`python -m forestalert test-notify` (o «Enviar un mensaje de prueba» en Actions) prueba el
destino general y cada destino por zona por separado.

## Paso 3 – Definir sus áreas

Edite `config.yaml`. Cada área se define por rectángulo, polígono o punto con radio:

```yaml
exclusive_areas: true          # cada detección solo en el área de mayor prioridad que la contiene
areas:
  - id: cr-prioritaria
    name: "Tapantí – Los Quetzales – Río Macho – Cerro Las Vueltas + franja de 2 km"
    level: PRIORITARIA         # aparece en el título del mensaje
    priority: 1                # 1 = máxima; se procesa y envía primero
    geojson: "areas/cr-prioritaria-buffer-2km.geojson"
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

Otros ajustes útiles en `config.yaml` (las confianzas, el FRP mínimo, la ventana de GFW y los
umbrales de riesgo se cambian en `ajustes.yaml`, que tiene prioridad):
- `firms.exclude_points`: fuentes de calor fijas (industrias, quemadores de gas): `[[lat, lon, radio_km]]`.
- `fire_weather.grid_km`, `fine_grid_km`, `fine_grid_areas`, `grid_within`: rejilla del pronóstico.
- `site_view`: vista general del mapa de la página. El mapa abre con zoom al área de mayor prioridad
  (`priority` más bajo, con el recuadro de su geometría); `site_view` se usa solo si ninguna área tiene recuadro.
- `timezone`: zona horaria IANA para mostrar las horas (p. ej. `Europe/Madrid`, `America/Lima`).

## Paso 4 – Desplegar

### Opción A: GitHub Actions (sin servidor)
1. En el repositorio: *Settings → Secrets and variables → Actions → New repository secret*
   y cree los secretos que vaya a usar: `FIRMS_MAP_KEY`, `GFW_API_KEY`, `TELEGRAM_BOT_TOKEN`,
   `TELEGRAM_CHAT_ID`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`,
   `ALERT_EMAILS`, `NTFY_TOPIC` (y `NTFY_TOKEN` si su tema está protegido).
   Opcionales: los destinos por zona (`TELEGRAM_CHAT_ID_PRIORITARIA`, `_INTERMEDIA`, `_BAJA`,
   y lo mismo con `ALERT_EMAILS_` y `NTFY_TOPIC_`) y `HEALTHCHECK_URL` (ver abajo).
   Opcional: en *Variables*, `FORESTALERT_TZ`.
2. Suba su `config.yaml` (no contiene secretos).
3. *Settings → Pages → Source: GitHub Actions* para publicar la página del mapa.
   **Importante:** si aparece "Deploy from a branch", la página muestra solo este README y
   no el mapa. Debe ser *GitHub Actions*.
4. *Actions → ForestAlert → Run workflow*. Marque **"Enviar un mensaje de prueba"** para
   comprobar dispositivo, email y Telegram; la página de la ejecución muestra un resumen de
   qué canales están configurados. El mapa se publica en
   `https://<usuario>.github.io/<repositorio>/`.
5. Configure el disparo horario (siguiente apartado): sin él, ForestAlert corre solo cuando
   GitHub tiene a bien ejecutar el respaldo programado, que en la práctica puede ser cada
   varias horas.

### Disparo horario (necesario, gratis)

El horario propio de GitHub Actions no es fiable para avisos: GitHub retrasa las ejecuciones
programadas cuando tiene mucha carga y, si la carga es alta, descarta algunas sin dejar
ningún error. En este repositorio, con `cron: "17 * * * *"`, corrieron 6 veces en 38 horas
(del 4 al 6 de diciembre de 2026), con huecos de 5 a 10 horas. Por eso la ejecución de cada
hora la pide otro servicio por la API de GitHub. El horario de GitHub queda como respaldo en
`respaldo-horario.yml`: cada vez que GitHub lo ejecuta mira cuándo empezó la última ejecución
de ForestAlert y, si fue hace más de 70 minutos, dispara una; si el disparo de cada hora
funciona, no hace nada.

**Con el intermediario de Cloudflare (lo recomendado si ya lo tiene publicado).** El
intermediario para guardaparques (vea *Intermediario para guardaparques*) trae un *Cron
Trigger* en `worker/wrangler.toml` (`crons = ["7 * * * *"]`): cada hora, en el minuto 7 (hora
UTC), pide una ejecución de `forestalert.yml` con `origen=horario`, salvo que ya haya una en
curso o una que empezó hace menos de 20 minutos (por ejemplo, la de una fusión a `main` o la
del botón 🔄). No hay que configurar nada más: se activa al publicar el intermediario con el
workflow *Intermediario*, cuyo resumen muestra el horario que quedó en el Worker. Usa el mismo
secreto `INTERMEDIARIO_GH_TOKEN`, que necesita *Actions: Read and write* en este repositorio.
Si el disparo falla (por ejemplo, porque el token caducó), Cloudflare marca la invocación como
fallida en *Workers & Pages → forestalert-intermediario → Logs*, el respaldo de GitHub sigue
disparando cuando puede y el mapa avisa en la cabecera de que los datos están atrasados. El
plan gratuito de Cloudflare permite este horario.

**Con cron-job.org (si no usa el intermediario).** Es un servicio externo gratuito; no lo
active junto con el intermediario, porque pediría ejecuciones de más.

1. **Token de GitHub** (solo sirve para lanzar el workflow). En GitHub: foto de perfil →
   *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate
   new token*. Nombre: «ForestAlert disparo horario». Caducidad: la que prefiera (por
   ejemplo un año; cuando caduque, cron-job.org y healthchecks.io lo avisarán). *Resource
   owner*: su usuario. *Repository access*: **Only select repositories** y elija este
   repositorio. *Permissions → Repository permissions*: **Actions: Read and write** y nada
   más. *Generate token* y cópielo (no se vuelve a mostrar).
2. **Cuenta en <https://cron-job.org>** (gratuita) → *Create cronjob*:
   - *Title*: «ForestAlert cada hora».
   - *URL*: `https://api.github.com/repos/<usuario>/<repositorio>/actions/workflows/forestalert.yml/dispatches`
   - *Execution schedule*: *Custom*, **minuto 7** de todas las horas, todos los días (lejos
     de :00, la hora de más carga).
   - *Notify me when*: active el aviso cuando falle la ejecución y cuando se desactive el
     trabajo.
   - Pestaña *Advanced*: *Request method* **POST**; en *Headers* añada
     `Accept: application/vnd.github+json`, `Authorization: Bearer <token del paso 1>`,
     `Content-Type: application/json` y `X-GitHub-Api-Version: 2026-03-10`; en *Request body*
     escriba exactamente `{"ref":"main","inputs":{"origen":"horario"}}`.
3. Pulse *Test run*. Debe responder con un código 2xx (200 o 204) y en *Actions → ForestAlert*
   debe aparecer una ejecución nueva en uno o dos minutos. Un 401 indica un token mal
   copiado o caducado; un 403 o 404, que al token le falta el repositorio o el permiso
   *Actions*; un 422, un error en el cuerpo (revise `main` y `horario`).

`origen=horario` hace que esa ejecución no repita las pruebas automáticas, que siguen
corriendo en las ejecuciones manuales. Nunca corren dos ejecuciones a la vez: si llega un
disparo mientras otra corre, espera; si llegan varios, queda en espera solo el más reciente.
Los avisos no se repiten.

### Vigilancia externa con healthchecks.io (recomendada, gratis)

Si el workflow deja de ejecutarse (caduca el token del disparo horario, el intermediario o cron-job.org falla,
se agota la cuota de minutos o falla una clave), ForestAlert no puede avisarlo por sí mismo.
Un servicio externo sí: espera una señal en cada ejecución y avisa cuando no llega.
Actívelo después del disparo horario: con solo el horario de GitHub avisaría de caídas casi
todo el día.

1. Cree una cuenta en <https://healthchecks.io>. El plan gratuito *Hobbyist* vigila hasta
   20 trabajos.
2. **Add Check**. En *Period* ponga **1 hour** (el workflow corre cada hora) y en *Grace
   Time* **30 minutes**: cubre la duración de una ejecución y los retrasos habituales de
   GitHub al arrancarla, y avisa como mucho hora y media después de la última señal.
3. Copie la *ping URL* (`https://hc-ping.com/…`) y guárdela como secreto `HEALTHCHECK_URL`.
4. En *Integrations* elija cómo quiere el aviso: el email de la cuenta ya viene activado, y
   puede añadir Telegram u otros.

Cada ejecución avisa al empezar y al terminar con su código de salida. healthchecks.io
alerta si no llega la señal a tiempo, si una ejecución falla (por ejemplo, código 2 cuando
no se pudo entregar un aviso) o si empezó y no terminó. Con `--dry-run` no se envía nada, y
si `HEALTHCHECK_URL` no está definido no se hace ninguna llamada. Si healthchecks.io no
responde, la ejecución sigue igual: cada señal espera como mucho 10 s y se intenta dos veces.

Notas: en repositorios **privados** el plan gratuito incluye 2 000 min/mes y GitHub
redondea cada trabajo al minuto: cada ejecución horaria usa de 2 a 5 minutos facturables
(ejecución y publicación), entre 1 440 y 3 600 min/mes, así que no alcanza; en **públicos**
es ilimitado. GitHub **desactiva los workflows programados tras 60 días sin actividad en un
repositorio público**: por eso el horario de GitHub está en un workflow aparte,
`respaldo-horario.yml`, y si se desactiva solo se pierde el respaldo; el disparo externo
sigue funcionando. Para reactivarlo: *Actions → ForestAlert · respaldo horario → Enable
workflow*. El estado se guarda en la caché de Actions.

### Opción B: servidor propio con Docker
Sirve un PC, una Raspberry Pi 4/5, o una VM gratuita (p. ej. Oracle Cloud *Always Free*).

```bash
git clone <su-repo> forestalert && cd forestalert
cp .env.example .env && nano .env          # rellenar claves y canales
docker compose up -d --build
docker compose exec forestalert python -m forestalert test-notify
```

Sin Docker: `pip install -r requirements.txt`, exporte las variables y ejecute
`python -m forestalert loop`, o programe `python -m forestalert run` con `cron`.

## Comandos

```bash
python -m forestalert check          # valida configuración, clave FIRMS, barridos de GOES-19, archivos del GLM, la lluvia de IMERG, las claves y gránulos de Sentinel-3 y campos de GFW
python -m forestalert test-notify    # mensaje de prueba por todos los canales activos
python -m forestalert run --dry-run  # muestra los mensajes sin enviar ni guardar estado
python -m forestalert run            # una ejecución (cron / Actions). Código 2 si falló algún envío
python -m forestalert run --site _site   # además genera la página web en _site/ (código 3 si falla)
python -m forestalert site --out _site   # solo la página: no envía mensajes ni guarda estado
python -m forestalert loop           # continuo (FORESTALERT_INTERVAL, por defecto 1800 s)
python -m forestalert gfw-key        # crea una API key de Global Forest Watch
```

## Pruebas

```bash
pip install -r requirements-dev.txt
python -m pytest -q
```

En GitHub corren solas en cada solicitud de cambios (*pull request*) hacia `main`
(`.github/workflows/pruebas.yml`), antes de fusionar.

Las pruebas simulan las respuestas de FIRMS, GOES-19 y su GLM (archivos NetCDF generados en la prueba), IMERG (archivos HDF5 generados en la prueba), el Data Store de EUMETSAT (Sentinel-3, CSV generados en la prueba), GFW, Open-Meteo y Telegram: verifican el
análisis de datos, filtros por área/confianza, agrupación, deduplicación, arranque,
reintentos de envío, troceado de mensajes, destinos por zona, índices (el FWI contra los
valores de referencia de Van Wagner), archivo de días y descargas. Si hay `node`, también
se prueban las reglas de la verificación en el navegador y la navegación con brújula
(declinación contra los valores de prueba del WMM2025, giros, radio de llegada y GPX), el cálculo
de la reincidencia y de las pasadas en 24 h (frente a un recuento por fuerza bruta), las reglas del
dibujo del mapa y del orden de la lista Activas, y el contraste (WCAG AA) de los colores de texto
en los temas claro y oscuro, y el intermediario para guardaparques (códigos, permisos, firma de
las verificaciones, fotos y 🔄, contra un GitHub simulado); si hay un Postgres local
accesible como `postgres`, las reglas de acceso (RLS) de las dos migraciones de Supabase,
incluidas las de las fotos.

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
  la presencia de fuego. El FWI canadiense del mapa sí acumula la sequedad, pero sus
  clases son las de EFFIS para Europa y no están calibradas para los ecosistemas de Costa
  Rica; tampoco hay datos de combustible ni de humedad del suelo medidos aquí.
- **Archivo de días pasados**: se conserva en la caché de GitHub Actions y se copia en la
  página publicada. Si GitHub borra la caché (7 días sin usarla), el siguiente ciclo
  recupera los días desde la página. Los días anteriores a esta versión no existen.
- **Reincidencia**: solo ve lo que guardó el registro, que empieza con el archivo de días (como
  mucho 90 días atrás al estrenarlo) y llega a 365 días con el tiempo; fuera de las áreas
  vigiladas no hay datos. Cuenta todas las confianzas, aunque el mapa las filtre. Un píxel VIIRS
  mide unos 375 m y uno MODIS 1 km, y el centro del píxel cambia de una pasada a otra: con
  200 m pueden quedar fuera detecciones repetidas del mismo sitio. Para comparar sitios, un radio
  de 375-500 m (VIIRS) o de 1000 m (MODIS) es más realista. La actividad en 24 h solo cuenta
  pasadas **con** detección; no sabe cuántas pasadas vieron el sitio sin foco (no se guardan las
  órbitas), así que «1 pasada» no prueba que el fuego se apagó.
- **Imagen satelital del día**: es la que NASA publica en GIBS, con resolución de 375 m
  (VIIRS) o 250 m (MODIS); muestra humo y nubes, no la cicatriz de un incendio pequeño.
- **Cuota de Open-Meteo por IP**: el límite gratuito es por dirección IP, y los servidores de
  GitHub Actions se comparten con otros usuarios. Si otro usuario agotó la cuota de esa IP,
  Open-Meteo responde 429 ("Daily API request limit exceeded"); la app usa entonces el último
  pronóstico guardado (< 24 h) y lo indica en la página y en el aviso de incidencia. En las
  pruebas desde un servidor en la nube se obtuvo exactamente ese error.
- **Polígonos del mapa simplificados** (20-25 m) solo para dibujar rápido; los avisos y los
  textos de ASP usan siempre la geometría exacta.
- **Verificación**: el código está probado con respuestas simuladas según los formatos
  documentados de cada API. Los nombres de los campos de fecha/confianza de GFW se
  descubren en vivo (`/fields`); ejecute `python -m forestalert check` y
  `run --dry-run` tras configurar las claves para confirmarlo con sus datos reales.

- **Focos en la costa**: el límite terrestre excluye el mar. Un píxel de incendio costero cuyo
  centro caiga en el agua no se avisaría como nivel BAJO (sí como INTERMEDIO si cae en una
  ASP con parte marina).
- **GFW sobre todo el país**: la superficie (~52 000 km²) en 45 días supera el tamaño de
  respuesta de la API. Cada dataset se pide por tramos de fechas y, si un tramo sigue siendo
  grande, por trozos de geometría. La confianza se filtra en el programa: la API no acepta
  `IS NULL`. Si la consulta falla por completo, el mapa conserva la deforestación de la
  última publicación que sí tenía píxeles. Un tramo que GFW corta con 502, 503 o 504 (una
  semana con miles de alertas tarda demasiado) se vuelve a pedir en tramos más cortos, con un
  tope de 6 particiones por ejecución para que un GFW caído no alargue la ejecución.
- **Tope de 20 000 puntos por tipo en el mapa**: cuando GFW publica un lote grande (DIST-ALERT)
  la deforestación de 45 días lo supera. Se conservan primero los del área de mayor prioridad
  y, en cada área, los más recientes; la pestaña lo indica con «lista recortada». Los avisos
  por mensaje no tienen este tope.
- **GOES-19 ve menos fuegos pequeños y ubica peor**: con un píxel de ~2 km, un fuego pequeño
  o bajo el dosel puede no detectarse, y el punto puede estar a 1-2 km del fuego real. Las
  detecciones de un solo barrido no se avisan (persistencia), así que un fuego corto que solo
  aparece una vez se pierde a cambio de menos falsas alarmas. El producto está en madurez
  provisional según NOAA.
- **Los rayos son contexto, no causa**: el GLM no distingue los rayos nube-tierra y no detecta
  todos (≈75 % según NOAA). Un foco con rayos cerca no tiene por qué ser de origen natural ni uno
  sin rayos descarta un rayo. El primer día tras activarlo, cada línea indica qué parte de las
  24 h tiene datos.
- **La lluvia de IMERG es una estimación por satélite** con unas 4 h de retraso, en celdas de
  ~11 km: orienta, pero no sustituye a un pluviómetro ni describe la humedad del combustible.
  Necesita una cuenta de NASA Earthdata y un token que caduca cada 60 días.
- **Sentinel-3 pasa pocas veces**: unos 4 pasos al día entre los dos satélites; entre pasos no
  hay datos. Su lector del CSV no se ha probado con un archivo real (ver «No verificado» en su
  sección). Necesita una cuenta de EUMETSAT.
- **Suomi NPP ya no publica**: FIRMS dejó de producir sus focos el 2 de noviembre de 2026.
  Quedan VIIRS en NOAA-20 y NOAA-21 (mismo horario) y MODIS. Si `VIIRS_SNPP_NRT` sigue en
  `config.yaml`, se omite con un aviso en el registro.
- **Rendimiento**: la carga de las capas oficiales (≈800 000 vértices) tarda ~2 s por
  ejecución y ~200 MB de memoria; cada consulta de ASP, ~3 ms.

## Sobre los materiales de la sesión con Grok (`docs/conversation-archive/`)

- Las decisiones de esa conversación (zonas de Costa Rica por niveles, Telegram como canal
  principal, GFW) están integradas aquí. Los canales de WhatsApp (pasarela no oficial y
  CallMeBot) y Discord se retiraron del proyecto; siguen en el historial de git por si se necesitan.
- `forest_alert_monitor_from_conversation.py` es solo un marcador: imprime dos líneas y no
  contiene el script de 294 líneas que describe. Ya no es necesario para las coordenadas:
  la zona prioritaria usa los polígonos oficiales de SINAC.
- **Kanari.io** no se ha integrado: no se ha podido verificar su API ni sus condiciones, y
  NASA FIRMS (su fuente principal) ya está integrada directamente.

## Otros servicios útiles (no integrados todavía)

| Servicio | Ámbito | Utilidad |
|---|---|---|
| EFFIS / GWIS (Copernicus) | Europa / global | Peligro de incendio (FWI) y áreas quemadas. GWIS se evaluó: ver [por qué no se integró](#peligro-de-incendio-de-gwis-no-integrado) |
| Área quemada de Copernicus (CLMS, 300 m) | Global | Cicatrices de quema diarias. Se evaluó: ver [por qué no se integró](#área-quemada-de-copernicus-no-integrada) |
| INPE Queimadas / DETER | Brasil | Focos de calor y deforestación oficiales de Brasil |
| MapBiomas Alerta | Latinoamérica | Alertas de deforestación validadas |
| Copernicus EMS | Global | Cartografía de emergencias activadas |

Se pueden añadir como nuevas fuentes en `forestalert/sources/` siguiendo la interfaz
`fetch(area) -> (eventos, errores)`.

## Estructura

```
forestalert/
  sources/firms.py        NASA FIRMS (API de área o CSV globales 24 h / 48 h / 7 días)
  sources/goes.py         NOAA GOES-19 ABI FDC (AWS, cada 10 min) con persistencia y caché
  sources/glm.py          NOAA GOES-19 GLM: rayos cerca de los focos y capa del mapa (AWS, cada 20 s)
  sources/sentinel3.py    Copernicus Sentinel-3 SLSTR FRP casi en tiempo real (EUMETSAT Data Store, cuenta)
  sources/imerg.py        NASA GPM IMERG temprano: lluvia en la celda de cada foco y capa del mapa (Earthdata)
  sources/gfw.py          Global Forest Watch Data API
  sources/fireweather.py  rejilla de pronóstico Open-Meteo, índices horarios y estado del FWI
  indices.py              Fosberg, Chandler y FWI canadiense, con sus clases
  history.py              archivo de días pasados para el mapa
  registro.py             registro de detecciones de 365 días para la reincidencia
  exports.py              descargas CSV, GeoJSON y KML
  healthcheck.py          señales a healthchecks.io
  satif.py                registro de las clases del SATIF y ajuste de cortes
  ajustes.py              ajustes sencillos (ajustes.yaml): validación y aplicación
  dashboard.py            datos y capas de la página web
  notifiers/__init__.py   Dispositivo (ntfy), email y Telegram
  app.py                  orquestación, deduplicación, arranque, reintentos
  messages.py             redacción de mensajes en español
  crtm05.py               proyección CRTM05 (EPSG:5367) con datum CR05
  protected.py            ASP que contiene el punto o la más cercana y su distancia
  grouping.py             agrupación de detecciones en focos
  cruce.py                cruce de las alertas de GFW con los focos de calor previos
  requerimientos.py       listado de requerimientos de verificación del área prioritaria
  historico.py            carga histórica del listado (alertas de GFW anteriores a la ventana)
  geo.py, state.py, config.py, cli.py
.github/workflows/        forestalert.yml (ejecución, disparada cada hora desde fuera) y
                          respaldo-horario.yml (horario de GitHub como respaldo)
                          e intermediario.yml (publica worker/ en Cloudflare)
                          y carga-historica.yml (carga histórica del listado)
config.yaml               áreas, fuentes y canales (sin secretos)
ajustes.yaml              ajustes sencillos (editables desde la página)
site/                     página web (HTML/CSS/JS; Leaflet 1.9.4, js-yaml 4.1.0 y supabase-js 2.86.2 en site/vendor/)
site/verificacion.js      verificación en campo: estados, foto, GPS y cola sin conexión
scripts/listado-verificacion.sh  guarda el listado en la rama requerimientos (job verificacion)
scripts/carga-historica.sh       carga histórica del listado (workflow carga-historica.yml)
site/navegacion.js        navegación con brújula: declinación WMM2025, rumbo, llegada y GPX
site/filtros.js           aviso de filtros guardados en el teléfono que ocultan focos
site/mapa.js              reglas del dibujo del mapa y de la lista Activas (píxel del sensor, zonas, orden)
site/cercano.js           punto activo más cercano a la zona prioritaria (recuadro del mapa)
site/rayosriesgo.js       rayos del GLM en el área prioritaria con riesgo pronosticado alto (advertencia del mapa)
site/riesgozona.js        extensión de una categoría de riesgo alrededor del punto tocado (línea discontinua)
site/hls.js               elige la fecha de la imagen de 30 m (NASA HLS) con el área prioritaria despejada
site/reincidencia.js      reincidencia de focos de calor (días anteriores) y pasadas con foco en 24 h
site/requerimientos.js    listado de verificación del área prioritaria: estados, resultados, cola y guardado
worker/intermediario.mjs  intermediario para guardaparques (Cloudflare Workers): códigos de acceso,
                          verificaciones firmadas, fotos y 🔄 sin token en el teléfono
supabase/migrations/      tablas, reglas (RLS) y depósito de fotos de la verificación
areas/cr-prioritaria-buffer-2km.geojson  Tapantí, Los Quetzales, Río Macho y Cerro Las Vueltas + 2 km (zona prioritaria)
areas/cr-asp-sinac-2023.geojson      ASP de SINAC 2023 (zona intermedia y nombres de ASP)
areas/cr-limite-terrestre-ign.geojson límite terrestre IGN 1:5000 (zona baja)
areas/costa-rica-consulta.geojson    geometría simplificada solo para consultar GFW
docs/conversation-archive/ material de la sesión previa con Grok
```

Datos: NASA FIRMS (LANCE/EOSDIS), NOAA GOES-19 ABI y GLM (NOAA Open Data Dissemination), NASA GPM IMERG (Huffman et al. 2023, doi:10.5067/GPM/IMERG/3B-HH-E/07, GES DISC), Copernicus Sentinel-3 (datos Copernicus Sentinel modificados [año], procesados por EUMETSAT), Global Forest Watch (WRI, UMD, Wageningen University),
Open-Meteo (CC BY 4.0), SINAC (áreas silvestres protegidas), IGN/SNIT (límite terrestre). Cite las fuentes si difunde las alertas.
