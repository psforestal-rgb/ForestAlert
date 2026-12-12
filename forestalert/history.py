"""Historial diario para consultar días pasados en el mapa.

Cada publicación actualiza un archivo por día local en state/historial/AAAA-MM-DD.json
(se conserva entre ejecuciones con la caché de Actions, como el estado de alertas) y
copia todos los días conservados al sitio, en data/historial/, con un índice
data/historial/indice.json.

Contenido de cada día:
- incendios: todas las detecciones de FIRMS de ese día local que cayeron en un área
  vigilada (se van sumando ejecución tras ejecución, sin repetirse) y sus focos.
- riesgo: los valores por punto de rejilla de ese día (FFWI, Chandler, horas fijas y
  FWI). Se actualizan mientras el día está dentro del pronóstico con horas pasadas
  (hoy, ayer y anteayer) y quedan fijos después.

Si la caché se pierde, se recupera el historial publicado en GitHub Pages (una vez).

Al final se actualiza el registro largo de detecciones (registro.py, recurrence_days), del que
la página calcula la reincidencia de cada foco de calor.
"""

from __future__ import annotations

import json
import logging
import os
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .grouping import cluster_events
from .models import Event
from .registro import DEFAULT_RECURRENCE_DAYS, pages_register_url, update_register
from .registro import FILE_NAME as REGISTER_FILE

if TYPE_CHECKING:  # pragma: no cover
    from .dashboard import DashboardBuilder

log = logging.getLogger(__name__)

HISTORY_VERSION = 1
DEFAULT_RETENTION_DAYS = 90
_DAY_FILE = re.compile(r"^\d{4}-\d{2}-\d{2}\.json$")
INDEX = "indice.json"


def _tz(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).isoformat(timespec="minutes").replace("+00:00", "Z")


def _read(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("version") == HISTORY_VERSION else None


def _write(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def point_key(p: dict[str, Any]) -> str:
    return f"{p.get('producto')}|{p.get('fecha')}|{float(p['lat']):.4f}|{float(p['lon']):.4f}"


def _focos(points: list[dict[str, Any]], builder: "DashboardBuilder", cluster_km: float) -> list[dict[str, Any]]:
    """Agrupa los puntos del día en focos. Escribe en cada punto el índice de su foco ("foco")."""
    events = []
    for p in points:
        when = datetime.fromisoformat(p["fecha"].replace("Z", "+00:00")) if p.get("fecha") else None
        events.append(Event(kind="fire", source=str(p.get("producto")), key=point_key(p), lat=p["lat"], lon=p["lon"],
                            when=when, confidence=p.get("conf"), attrs={"frp": p.get("frp"), "area": p.get("area")}))
    clusters = cluster_events(events, cluster_km)
    clusters.sort(key=lambda c: (c.last or datetime.min.replace(tzinfo=timezone.utc)), reverse=True)
    prio = {a.id: a.priority for a in builder.areas}
    by_key = {point_key(p): p for p in points}
    out = []
    for ci, c in enumerate(clusters):
        area = min((e.attrs.get("area") for e in c.events), key=lambda a: prio.get(a, 99))
        for e in c.events:
            by_key[e.key]["foco"] = ci
        out.append({
            "id": ci,
            "lat": round(c.lat, 5),
            "lon": round(c.lon, 5),
            "n": c.size,
            "frp_max": c.max_attr("frp"),
            "primera": _iso(c.first),
            "ultima": _iso(c.last),
            "conf": c.confidences(),
            "productos": sorted({str(e.source) for e in c.events}),
            "area": area,
            **builder._location(c.lat, c.lon),
        })
    return out


def recover_from_pages(history_dir: Path, base_url: str | None, max_files: int, session: Any = None) -> int:
    """Descarga el historial publicado si el local se perdió. Devuelve los días recuperados."""
    if not base_url or (history_dir / INDEX).exists():
        return 0
    try:
        import requests

        http = session or requests
        r = http.get(f"{base_url}/{INDEX}", timeout=20)
        if r.status_code != 200:
            return 0
        days = [d.get("fecha") for d in (r.json().get("dias") or []) if isinstance(d, dict)]
        n = 0
        for d in days[:max_files]:
            if not d or not _DAY_FILE.match(f"{d}.json"):
                continue
            rr = http.get(f"{base_url}/{d}.json", timeout=20)
            if rr.status_code != 200:
                continue
            data = rr.json()
            if isinstance(data, dict) and data.get("version") == HISTORY_VERSION and data.get("fecha") == d:
                _write(history_dir / f"{d}.json", data)
                n += 1
        if n:
            log.info("Historial: %d día(s) recuperados de la publicación anterior", n)
        return n
    except Exception as exc:  # noqa: BLE001 - no impedir la publicación nueva
        log.info("No se pudo recuperar el historial publicado (%s)", exc)
        return 0


def pages_history_url(repo_name: str | None) -> str | None:
    if not repo_name or "/" not in repo_name:
        return None
    owner, name = repo_name.split("/", 1)
    if name.lower() == f"{owner}.github.io".lower():
        return f"https://{owner}.github.io/data/historial"
    return f"https://{owner}.github.io/{name}/data/historial"


def update_history(
    builder: "DashboardBuilder",
    payload: dict[str, Any],
    out_dir: Path,
    history_dir: Path | None,
    retention_days: int = DEFAULT_RETENTION_DAYS,
    persist: bool = True,
    now: datetime | None = None,
    session: Any = None,
) -> dict[str, Any]:
    """Actualiza el historial y lo copia al sitio. Devuelve el resumen para alertas.json."""
    retention_days = max(1, int(retention_days))
    now = now or datetime.now(timezone.utc)
    tz = _tz(str(payload.get("zona_horaria") or "UTC"))
    today = now.astimezone(tz).date()
    oldest = today - timedelta(days=retention_days - 1)
    site_hist = out_dir / "data" / "historial"
    work: dict[str, dict[str, Any]] = {}

    if history_dir is not None and persist:
        recover_from_pages(history_dir, pages_history_url((payload.get("repositorio") or {}).get("nombre")),
                           retention_days, session)

    def load(day: str) -> dict[str, Any]:
        if day in work:
            return work[day]
        data = _read(history_dir / f"{day}.json") if history_dir is not None else None
        if data is None:
            data = {"version": HISTORY_VERSION, "fecha": day, "zona_horaria": str(payload.get("zona_horaria") or "UTC"),
                    "incendios": {"puntos": [], "focos": []}, "riesgo": None}
        work[day] = data
        return data

    # --- incendios: detecciones del día local, sin repetirse entre ejecuciones
    by_day: dict[str, list[dict[str, Any]]] = {}
    for p in (payload.get("incendios") or {}).get("puntos") or []:
        if not p.get("fecha"):
            continue
        d = datetime.fromisoformat(p["fecha"].replace("Z", "+00:00")).astimezone(tz).date()
        if d < oldest or d > today:
            continue
        item = {k: p.get(k) for k in ("lat", "lon", "fecha", "conf", "frp", "producto", "satelite", "dn", "area", "crtm05")}
        by_day.setdefault(d.isoformat(), []).append(item)
    cluster_km = float(builder.cfg.raw.get("cluster_km", 2.0))
    for day, pts in by_day.items():
        snap = load(day)
        merged = {point_key(x): x for x in snap["incendios"]["puntos"]}
        for x in pts:
            merged[point_key(x)] = x
        points = sorted(merged.values(), key=lambda x: x.get("fecha") or "")
        snap["incendios"] = {"puntos": points, "focos": _focos(points, builder, cluster_km)}
        snap["actualizado"] = _iso(now)

    # --- riesgo: días con horas ya transcurridas (hoy y los dos anteriores)
    fw = builder.source("fire_weather")
    if fw is not None and hasattr(fw, "history_day"):
        for back in range(0, 3):
            d = today - timedelta(days=back)
            if d < oldest:
                continue
            try:
                rows = fw.history_day(d)
            except Exception as exc:  # noqa: BLE001 - el historial no debe romper la página
                log.warning("Historial de riesgo %s: %s", d, exc)
                rows = None
            if not rows:
                continue
            for r in rows:
                r["crtm05"] = builder._location(r["lat"], r["lon"])["crtm05"]
            snap = load(d.isoformat())
            snap["riesgo"] = {
                "puntos": rows,
                "pronostico_utc": (payload.get("riesgo") or {}).get("pronostico_utc"),
                "umbrales": (payload.get("riesgo") or {}).get("umbrales"),
            }
            snap["actualizado"] = _iso(now)

    # --- guardar, depurar y publicar
    if history_dir is not None and persist:
        for day, snap in work.items():
            _write(history_dir / f"{day}.json", snap)
    sources: dict[str, Path] = {}
    if history_dir is not None and history_dir.is_dir():
        for f in history_dir.iterdir():
            if _DAY_FILE.match(f.name):
                sources[f.stem] = f
    index_days = []
    keep: dict[str, dict[str, Any]] = {}
    for day in sorted(set(sources) | set(work), reverse=True):
        if date.fromisoformat(day) < oldest:
            if persist and day in sources:
                try:
                    sources[day].unlink()
                except OSError:
                    pass
            continue
        snap = work.get(day) or _read(sources[day])
        if snap is None:
            continue
        keep[day] = snap
        risk = snap.get("riesgo") or {}
        vals = [r["v"] for r in risk.get("puntos") or [] if r.get("v")]
        fwis = [v[7][5] for v in vals if len(v) > 7 and v[7]]
        index_days.append({
            "fecha": day,
            "focos": len((snap.get("incendios") or {}).get("focos") or []),
            "puntos": len((snap.get("incendios") or {}).get("puntos") or []),
            "riesgo": bool(vals),
            "ffwi_max": max((v[0] for v in vals), default=None),
            "fwi_max": max(fwis, default=None),
        })
    for day, snap in keep.items():
        _write(site_hist / f"{day}.json", snap)
    index = {"version": HISTORY_VERSION, "generado": _iso(now), "retencion_dias": retention_days, "dias": index_days}
    _write(site_hist / INDEX, index)
    if history_dir is not None and persist:
        _write(history_dir / INDEX, index)
    summary: dict[str, Any] = {"indice": "data/historial/indice.json", "dias": len(index_days),
                               "retencion_dias": retention_days}

    # --- registro largo de detecciones (reincidencia de focos de calor, ver registro.py)
    try:
        hist_url = pages_history_url((payload.get("repositorio") or {}).get("nombre"))
        summary["registro"] = update_register(
            keep,
            str(payload.get("zona_horaria") or "UTC"),
            today,
            out_dir,
            history_dir.parent / REGISTER_FILE if history_dir is not None else None,
            int(builder.cfg.raw.get("recurrence_days", DEFAULT_RECURRENCE_DAYS)),
            persist,
            pages_register_url(hist_url),
            now=now,
            session=session,
        )
    except Exception as exc:  # noqa: BLE001 - el registro no debe impedir el historial ni el mapa
        log.exception("No se pudo actualizar el registro de reincidencia")
        summary["registro"] = {"error": str(exc)}
    return summary
