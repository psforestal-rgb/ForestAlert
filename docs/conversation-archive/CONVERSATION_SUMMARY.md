# Resumen de la conversación con Grok sobre ForestAlert

Fecha: diciembre 2026

## Objetivo del usuario
Crear una app gratuita que emita alertas y envíe mensajes cuando se detecten posibilidades de incendios forestales y deforestación usando FIRMS, Global Forest Watch y servicios relacionados. Preferencia por WhatsApp a un grupo (usando cuenta personal). Todo gratis. Si es necesario, transferir a Grok Bot.

## Decisiones técnicas
- Fuentes: Kanari.io (sin clave, agrega FIRMS + otros) para incendios; GFW Data API para deforestación.
- AOI Costa Rica: Prioritaria (bbox aproximado alrededor de unión Tapantí / Los Quetzales / Río Macho / Cerro Vueltas cerca de Cerro de la Muerte), intermedia (otras áreas protegidas), baja (resto de CR). Nada fuera de CR.
- Notificaciones: Telegram recomendado (oficial, gratis). WhatsApp: CallMeBot para personal o self-hosted (riesgo de ban).
- Arquitectura: Script Python con polling, deduplicación (JSON state), clasificación por nivel.
- Despliegue: GitHub Actions, Grok Bot routine, local.

## Archivos generados en esta sesión
- `forest_alert_monitor.py`: Script principal de monitoreo (filtrado CR, niveles de prioridad, Kanari + GFW, notificaciones).
- `README_forest_alerts.md`: Guía de setup.

## Estado
Demo funcional para incendios con Kanari (sin claves). GFW requiere clave del usuario. Claves deben ser creadas por el usuario (FIRMS, GFW, Telegram/CallMeBot).

El repositorio ForestAlert ya contiene una estructura más completa del proyecto. Estos archivos son el material inicial de la conversación.
