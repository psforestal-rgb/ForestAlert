"""Registro de detecciones para la reincidencia de focos de calor.

La página cuenta, para cada detección de FIRMS, en cuántos días anteriores hubo focos de calor
a una distancia dada (por defecto 200 m, se cambia en Ajustes). Para eso necesita las
detecciones pasadas de un periodo más largo que el historial diario (history_days, 90 días):
este registro las guarda hasta `recurrence_days` (365 por defecto) en state/registro.json (caché
de Actions, como el resto del estado) y publica una copia compacta en
data/historial/registro.json. Si la caché se pierde se recupera la copia publicada (una vez).

Se alimenta de los días del historial (history.py): todas las detecciones de FIRMS que cayeron
en un área vigilada, sin filtros de confianza ni de FRP, sin repetirse entre ejecuciones.

Formato (filas compactas, una por detección):
  campos     ["lat", "lon", "min", "dia", "producto"]
  min        minutos desde 1970-01-01 UTC de la detección
  dia        índice en `dias` (día local, AAAA-MM-DD, en `zona_horaria`)
  producto   índice en `productos` (VIIRS_NOAA20_NRT, MODIS_NRT, ...)
  inicio     primer día local que el registro cubre entero: antes de esa fecha no hay datos,
             así que un sitio «sin reincidencia» lo es solo desde `inicio`.
"""

from __future__ import annotations

import json
import logging
import os
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

REGISTER_VERSION = 1
DEFAULT_RECURRENCE_DAYS = 365
MAX_ROWS = 60000  # tope de seguridad del archivo publicado (~2 MB); se conservan las más recientes
FILE_NAME = "registro.json"
FIELDS = ["lat", "lon", "min", "dia", "producto"]
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _minutes(iso: str) -> int:
    dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int((dt - _EPOCH).total_seconds() // 60)


def _row_key(producto: str, minute: int, lat: float, lon: float) -> str:
    # Mismo criterio que history.point_key: producto, hora (al minuto) y posición a 4 decimales.
    return f"{producto}|{minute}|{lat:.4f}|{lon:.4f}"


def _read(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("version") == REGISTER_VERSION else None


def _write(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def decode(data: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Filas del registro -> [{lat, lon, min, dia, producto}]. Descarta filas mal formadas."""
    if not isinstance(data, dict) or data.get("campos") != FIELDS:
        return []
    dias = data.get("dias") or []
    prods = data.get("productos") or []
    out = []
    for row in data.get("filas") or []:
        try:
            lat, lon, minute, di, pi = row
            day = dias[int(di)]
            prod = prods[int(pi)]
            if not isinstance(day, str) or not _DAY.match(day):
                continue
            out.append({"lat": float(lat), "lon": float(lon), "min": int(minute), "dia": day, "producto": str(prod)})
        except (TypeError, ValueError, IndexError):
            continue
    return out


def encode(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """[{lat, lon, min, dia, producto}] -> bloque compacto (ordenado por hora)."""
    rows = sorted(rows, key=lambda r: (r["min"], r["producto"], r["lat"], r["lon"]))
    dias = sorted({r["dia"] for r in rows})
    prods = sorted({r["producto"] for r in rows})
    di = {d: i for i, d in enumerate(dias)}
    pi = {p: i for i, p in enumerate(prods)}
    filas = [[round(r["lat"], 5), round(r["lon"], 5), r["min"], di[r["dia"]], pi[r["producto"]]] for r in rows]
    return {"campos": list(FIELDS), "dias": dias, "productos": prods, "filas": filas}


def pages_register_url(history_url: str | None) -> str | None:
    return f"{history_url}/{FILE_NAME}" if history_url else None


def recover_register(path: Path, url: str | None, session: Any = None) -> bool:
    """Si el registro local no existe, descarga el publicado. Devuelve True si lo recuperó."""
    if not url or path.exists():
        return False
    try:
        import requests

        http = session or requests
        r = http.get(url, timeout=30)
        if r.status_code != 200:
            return False
        data = r.json()
        if not isinstance(data, dict) or data.get("version") != REGISTER_VERSION or data.get("campos") != FIELDS:
            return False
        _write(path, data)
        log.info("Registro de reincidencia: %d detecciones recuperadas de la publicación anterior",
                 len(data.get("filas") or []))
        return True
    except Exception as exc:  # noqa: BLE001 - no impedir la publicación nueva
        log.info("No se pudo recuperar el registro publicado (%s)", exc)
        return False


def update_register(
    snapshots: dict[str, dict[str, Any]],
    tz_name: str,
    today: date,
    out_dir: Path,
    state_path: Path | None,
    retention_days: int = DEFAULT_RECURRENCE_DAYS,
    persist: bool = True,
    pages_url: str | None = None,
    now: datetime | None = None,
    session: Any = None,
) -> dict[str, Any]:
    """Une el registro guardado con los días del historial (`snapshots`: día -> archivo del día),
    recorta a `retention_days` y lo publica. Devuelve el resumen para alertas.json."""
    retention_days = max(1, int(retention_days))
    now = now or datetime.now(timezone.utc)
    oldest = today - timedelta(days=retention_days - 1)

    if state_path is not None and persist:
        recover_register(state_path, pages_url, session)
    old = _read(state_path) if state_path is not None else None

    merged: dict[str, dict[str, Any]] = {}
    for r in decode(old):
        merged[_row_key(r["producto"], r["min"], r["lat"], r["lon"])] = r

    # Días que cubre el historial: un día con archivo es un día vigilado (aunque no tuviera focos).
    hist_days = sorted(d for d in snapshots if _DAY.match(d))
    for day in hist_days:
        for p in ((snapshots[day] or {}).get("incendios") or {}).get("puntos") or []:
            try:
                lat, lon = float(p["lat"]), float(p["lon"])
                minute = _minutes(str(p["fecha"]))
            except (KeyError, TypeError, ValueError):
                continue
            prod = str(p.get("producto"))
            merged[_row_key(prod, minute, lat, lon)] = {"lat": lat, "lon": lon, "min": minute, "dia": day,
                                                        "producto": prod}

    # Inicio de la cobertura: el más antiguo entre lo ya registrado y el historial disponible.
    candidates = [today]
    if old and isinstance(old.get("inicio"), str) and _DAY.match(old["inicio"]):
        candidates.append(date.fromisoformat(old["inicio"]))
    if hist_days:
        candidates.append(date.fromisoformat(hist_days[0]))
    start = max(min(candidates), oldest)

    rows = [r for r in merged.values() if date.fromisoformat(r["dia"]) >= start and date.fromisoformat(r["dia"]) <= today]
    truncated = False
    if len(rows) > MAX_ROWS:
        rows.sort(key=lambda r: r["min"], reverse=True)
        rows = rows[:MAX_ROWS]
        truncated = True
        # El día más antiguo que queda puede estar incompleto: la cobertura empieza al siguiente.
        start = date.fromisoformat(min(r["dia"] for r in rows)) + timedelta(days=1)
        rows = [r for r in rows if date.fromisoformat(r["dia"]) >= start]
        log.warning("Registro de reincidencia recortado a %d detecciones (desde %s)", len(rows), start)

    payload = {
        "version": REGISTER_VERSION,
        "generado": now.astimezone(timezone.utc).isoformat(timespec="minutes").replace("+00:00", "Z"),
        "zona_horaria": tz_name,
        "retencion_dias": retention_days,
        "inicio": start.isoformat(),
        "recortado": truncated,
        **encode(rows),
    }
    if state_path is not None and persist:
        _write(state_path, payload)
    _write(out_dir / "data" / "historial" / FILE_NAME, payload)
    return {
        "archivo": f"data/historial/{FILE_NAME}",
        "detecciones": len(rows),
        "inicio": start.isoformat(),
        "retencion_dias": retention_days,
        "recortado": truncated,
    }
