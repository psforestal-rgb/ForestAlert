# Monitor de Alertas de Incendios Forestales y Deforestación

Aplicación gratuita que emite alertas cuando se detectan posibles incendios forestales o deforestación usando servicios abiertos:

- **Incendios**: [Kanari.io](https://kanari.io) (agrega NASA FIRMS + GOES + Meteosat, sin clave, clusters) o directamente [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/) (MAP_KEY gratuito).
- **Deforestación**: [Global Forest Watch Data API](https://www.globalforestwatch.org/help/developers) (clave gratuita).

Todo es gratuito. Las alertas se pueden enviar a Telegram (recomendado, oficial y gratuito) o a WhatsApp (no oficial, con riesgos).

## Requisitos

- Python 3.8+
- `requests` y `pandas` (`pip install requests pandas`)

## Áreas de interés (Costa Rica)

- **Prioritaria**: 1.5 km alrededor de la unión de PN Tapantí, PN Los Quetzales, RF Río Macho y RB Cerro Vueltas (bbox aproximado en el script alrededor de Cerro de la Muerte).
- **Intermedia**: Otras áreas protegidas de CR (placeholder; se puede mejorar con shapefiles de SINAC/WDPA).
- **Baja**: Resto de Costa Rica.
- Nada fuera de CR.

## Claves API (debes crearlas tú)

No puedo crearlas por ti (requieren registro personal):

1. **FIRMS MAP_KEY** (opcional si usas Kanari): https://firms.modaps.eosdis.nasa.gov/api/map_key/ → registro gratuito.
2. **GFW API Key**: Cuenta en https://www.globalforestwatch.org → Developer / API key gratuito.
3. **WhatsApp CallMeBot** (para enviar a tu número personal, gratis): Sigue https://www.callmebot.com/blog/free-api-whatsapp-messages/ (añade el número del bot, envía "I allow callmebot to send me messages", obtén apikey). Limitado a tu número, no grupos fácilmente. Riesgo bajo pero no oficial.

Para grupos WhatsApp: self-hosted (WAHA/open-wa) con tu cuenta → riesgo de ban.

**Telegram recomendado** para grupo (oficial, gratis, sin riesgo).

## Demo funcional

Sí: con Kanari (sin claves) el script detecta incendios en CR, clasifica por nivel de prioridad y puede notificar. GFW requiere tu clave para deforestación completa. Prueba localmente.

Variables de entorno:
```
FIRMS_MAP_KEY=tu_clave
GFW_API_KEY=tu_clave
TELEGRAM_BOT_TOKEN=token
TELEGRAM_CHAT_ID=id_del_grupo
```

## Ejecución

```bash
python forest_alert_monitor.py
```

Para monitoreo continuo: cron, GitHub Actions (cada 30 min), o un Grok Bot routine.

## Despliegue gratuito

- **GitHub Actions**: Workflow cron que ejecuta el script.
- **Grok Bot**: El Bot puede correr el script periódicamente en el cloud computer del usuario.
- Local / Raspberry Pi / free tier (Render, etc., con limitaciones).

## Notas importantes

- Los datos satelitales tienen latencia (~3h) y pueden tener falsos positivos (industrias, quemas controladas).
- No sustituye alertas oficiales. En emergencia llama a autoridades locales.
- WhatsApp no oficial puede resultar en bloqueo de cuenta. Telegram es más seguro y gratuito.
- Ajusta filtros (MIN_FRP, MIN_CONFIDENCE) según tu región para reducir ruido.
- Para GFW, verifica los nombres de campos exactos con el endpoint `/dataset/{name}/latest/fields`.

## Próximos pasos

- Mejorar parsing de respuesta GFW (estructura puede variar).
- Añadir clustering de puntos cercanos.
- Mapa simple o enlace a Google Maps / GFW.
- Más fuentes (Sentinel via Copernicus, etc.).

¡Listo para usar y extender!
