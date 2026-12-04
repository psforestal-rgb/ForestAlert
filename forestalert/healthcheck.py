"""Vigilancia externa: avisa a healthchecks.io (u otro servicio compatible) en cada ejecución.

Si ForestAlert deja de ejecutarse (GitHub desactiva el workflow, se agota el plan,
el servidor se apaga...) nadie se entera mirando el mapa. Con HEALTHCHECK_URL
definida, cada ejecución envía:
  <url>/start            al empezar
  <url>/<código>         al terminar (0 = bien; 2 = algún envío falló; 3 = la página falló)
  <url>/fail             si la ejecución se interrumpe por un error inesperado
y el servicio externo avisa (correo, Telegram, etc.) si un ping no llega a tiempo o
llega con fallo. Es la API de https://healthchecks.io/docs/http_api/ (plan gratuito).

Los pings no bloquean nunca la ejecución: si fallan, solo se registra un aviso.
"""

from __future__ import annotations

import logging
import re

import requests

log = logging.getLogger(__name__)

TIMEOUT_S = 10
MAX_BODY = 10_000  # el servicio guarda hasta 100 kB; basta con un resumen
_SUFFIX_RE = re.compile(r"^(start|fail|log|[0-9]{1,3})?$")


def valid_url(url: str | None) -> str | None:
    """URL limpia (https, sin barra final) o None si no hay o no es válida."""
    u = (url or "").strip().rstrip("/")
    if not u:
        return None
    if not u.startswith("https://"):
        log.warning("HEALTHCHECK_URL debe empezar por https://; se ignora")
        return None
    return u


def ping(url: str | None, suffix: str = "", body: str | None = None, session=None) -> bool:
    """Envía un ping. True si el servicio respondió 2xx; nunca lanza excepciones."""
    base = valid_url(url)
    if base is None:
        return False
    if not _SUFFIX_RE.match(suffix or ""):
        raise ValueError(f"sufijo de ping no válido: {suffix!r}")
    if suffix and suffix.isdigit() and not 0 <= int(suffix) <= 255:
        raise ValueError("el código de salida debe estar entre 0 y 255")
    target = f"{base}/{suffix}" if suffix else base
    http = session or requests
    for attempt in (1, 2):
        try:
            data = (body or "")[:MAX_BODY].encode("utf-8")
            r = http.post(target, data=data, timeout=TIMEOUT_S)
            if 200 <= r.status_code < 300:
                return True
            log.warning("Vigilancia externa: HTTP %s al enviar el ping %s", r.status_code, suffix or "ok")
            return False
        except Exception as exc:  # noqa: BLE001 - nunca detener ForestAlert por esto
            if attempt == 2:
                log.warning("Vigilancia externa: no se pudo enviar el ping %s (%s)", suffix or "ok", exc)
    return False
