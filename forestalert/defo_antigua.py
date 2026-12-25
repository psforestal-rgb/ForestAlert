"""Alertas de deforestación antiguas del área prioritaria, en un archivo aparte del mapa.

El mapa (data/alertas.json) trae las alertas de GFW de la ventana de `lookback_days` días (45 por
omisión) de todo el país y se publica cada hora. Para colorear la deforestación por antigüedad
(un mes o menos, uno a seis meses, seis meses a un año y más de un año) hacen falta alertas más
viejas. Traerlas en alertas.json lo haría mucho más pesado en cada actualización, así que van en
data/deforestacion-antigua.json:

- Solo el área de nivel PRIORITARIA (con su franja), que es donde se trabaja.
- Desde `dias` días atrás (730 por omisión) hasta un poco después del comienzo de la ventana de
  alertas.json: el archivo se rehace cada `refrescar_dias` días (7 por omisión), y mientras no
  pase ese tiempo el tramo se sigue juntando con la ventana del mapa sin dejar huecos. La página
  descarta del archivo lo que ya trae alertas.json (las fechas desde el comienzo de su ventana y
  los píxeles que se repiten).
- Mismos conjuntos y confianza mínima que el mapa (config.yaml / ajustes.yaml).
- Se guarda en el estado (state/, caché de Actions) para no consultar GFW en cada ejecución; si
  la caché se pierde, se reutiliza el publicado en GitHub Pages mientras siga vigente.
- La página solo lo descarga cuando el periodo elegido pasa de la ventana de alertas.json.

Solo están las alertas que GFW conserva: las de baja confianza que no se confirman se borran de
sus datos (GLAD a los 180 días, RADD a los 90) y DIST-ALERT guarda solo la fecha de la
perturbación más reciente de cada píxel.
"""

from __future__ import annotations

import json
import logging
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from . import superficie
from .geo import Area
from .grouping import cluster_events
from .models import Event
from .sources.gfw import DATASET_LABELS

if TYPE_CHECKING:  # pragma: no cover
    from .dashboard import DashboardBuilder

log = logging.getLogger(__name__)

FILE_NAME = "deforestacion-antigua.json"
VERSION = 1
DEFAULT_DAYS = 730
MAX_DAYS = 2190  # seis años: la colección de GLAD-L en GFW empieza el 1 de enero de 2021
DEFAULT_REFRESH = 7
STEP_DAYS = 30  # tramo de cada consulta (se parte solo si la respuesta es demasiado grande)
PAUSE_S = 1.0
MAX_ERRORS_SHOWN = 10


def settings(cfg: Any) -> dict[str, Any]:
    """Sección «deforestacion_antigua» de config.yaml con sus valores por omisión."""
    raw = cfg.raw.get("deforestacion_antigua") or {}
    if not isinstance(raw, dict):
        raw = {}
    enabled = raw.get("enabled", True)
    try:
        days = int(raw.get("dias", DEFAULT_DAYS))
    except (TypeError, ValueError):
        days = DEFAULT_DAYS
    try:
        refresh = int(raw.get("refrescar_dias", DEFAULT_REFRESH))
    except (TypeError, ValueError):
        refresh = DEFAULT_REFRESH
    return {
        "enabled": enabled is not False and str(enabled).lower() not in ("false", "no", "0"),
        "dias": max(60, min(MAX_DAYS, days)),
        "refrescar_dias": max(1, min(30, refresh)),
    }


def target_areas(builder: "DashboardBuilder") -> list[Area]:
    """Áreas del archivo: las de nivel PRIORITARIA (en orden de prioridad)."""
    return [a for a in builder.areas if str(a.level or "").upper() == "PRIORITARIA"]


def window(gen_day: date, lookback_days: int, s: dict[str, Any]) -> tuple[date, date]:
    """[desde, hasta) del archivo generado el día gen_day.

    hasta pasa refrescar_dias (y uno de margen) del comienzo de la ventana de alertas.json, para
    que mientras el archivo esté vigente no quede un hueco entre los dos.
    """
    recent_start = gen_day - timedelta(days=max(1, lookback_days))
    until = recent_start + timedelta(days=s["refrescar_dias"] + 1)
    since = gen_day - timedelta(days=s["dias"])
    return since, min(until, gen_day + timedelta(days=1))


def params(areas: list[Area], gfw: Any, s: dict[str, Any]) -> dict[str, Any]:
    """Lo que debe coincidir para reutilizar un archivo anterior."""
    return {
        "version": VERSION,
        "areas": [a.id for a in areas],
        "dias": s["dias"],
        "conjuntos": [{"id": d["id"], "confianza_minima": d["min_confidence"]} for d in gfw.datasets],
    }


def meta(builder: "DashboardBuilder") -> dict[str, Any] | None:
    """Lo que alertas.json dice del archivo (para los periodos de la página), o None."""
    s = settings(builder.cfg)
    gfw = builder.source("gfw")
    if not s["enabled"] or not hasattr(gfw, "fetch_range") or not target_areas(builder):
        return None
    return {"archivo": f"data/{FILE_NAME}", "dias": s["dias"], "areas": [a.id for a in target_areas(builder)]}


def _parse_dt(value: Any) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def reusable(data: Any, want: dict[str, Any], now: datetime, s: dict[str, Any]) -> bool:
    """Si un archivo anterior sirve: mismos parámetros, sin error y de menos de refrescar_dias."""
    if not isinstance(data, dict) or data.get("parametros") != want:
        return False
    if data.get("estado") not in ("ok", "parcial"):
        return False
    gen = _parse_dt(data.get("generado"))
    if gen is None or gen > now + timedelta(hours=1):
        return False
    return now - gen < timedelta(days=s["refrescar_dias"])


def _pages_url(repo_name: str | None) -> str | None:
    from .dashboard import pages_alerts_url

    url = pages_alerts_url(repo_name)
    return url.rsplit("/", 1)[0] + "/" + FILE_NAME if url else None


def _read_local(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None
    except Exception as exc:  # noqa: BLE001 - un archivo dañado se vuelve a generar
        log.info("No se pudo leer %s (%s)", path, exc)
        return None


def _read_published(repo_name: str | None) -> Any:
    url = _pages_url(repo_name)
    if not url:
        return None
    try:
        import requests

        r = requests.get(url, timeout=20)
        if r.status_code != 200:
            log.info("Deforestación antigua publicada: HTTP %s (%s)", r.status_code, url)
            return None
        return r.json()
    except Exception as exc:  # noqa: BLE001 - no impedir la publicación nueva
        log.info("No se pudo leer la deforestación antigua publicada (%s)", exc)
        return None


RETRY_HOURS = 6  # tras una consulta fallida, horas antes de volver a intentarlo


def _recent_attempt(marker: Path, now: datetime) -> bool:
    data = _read_local(marker)
    when = _parse_dt(data.get("intento")) if isinstance(data, dict) else None
    return when is not None and timedelta(0) <= now - when < timedelta(hours=RETRY_HOURS)


def build_payload(
    builder: "DashboardBuilder",
    areas: list[Area],
    events: list[tuple[Area, Event]],
    errors: list[str],
    since: date,
    until: date,
    now: datetime,
    want: dict[str, Any],
    cobertura: dict[str, Any],
) -> dict[str, Any]:
    """Eventos -> archivo con la forma de deforestacion de alertas.json (zonas y filas compactas).

    Las zonas se arman como en el mapa (cluster_km), con identificadores «a0», «a1»… para que no
    choquen con los de alertas.json.
    """
    from .dashboard import CODED_FIELDS, encode_rows

    seen: set[str] = set()
    uniq: list[tuple[Area, Event]] = []
    for area, e in events:
        if e.key in seen:
            continue
        seen.add(e.key)
        uniq.append((area, e))
    area_of = {e.key: a for a, e in uniq}
    clusters = cluster_events([e for _, e in uniq], float(builder.cfg.raw.get("cluster_km", 2.0)))
    clusters.sort(key=lambda c: (c.last or datetime.min.replace(tzinfo=timezone.utc)), reverse=True)
    zonas: list[dict[str, Any]] = []
    puntos: list[dict[str, Any]] = []
    for ci, c in enumerate(clusters):
        zid = f"a{ci}"
        area = min((area_of[e.key] for e in c.events), key=lambda a: a.priority)
        zonas.append({
            "id": zid,
            "lat": round(c.lat, 5),
            "lon": round(c.lon, 5),
            "n": c.size,
            "primera": c.first.date().isoformat() if c.first else None,
            "ultima": c.last.date().isoformat() if c.last else None,
            "conf": c.confidences(),
            "fuentes": sorted({str(e.attrs.get("label", e.source)) for e in c.events}),
            "area": area.id,
            "antigua": True,
            **builder._location(c.lat, c.lon),
        })
        for e in c.events:
            puntos.append({
                "lat": round(e.lat, 5),
                "lon": round(e.lon, 5),
                "fecha": e.when.date().isoformat() if e.when else None,
                "conf": e.confidence,
                "fuente": e.attrs.get("label", e.source),
                "area": area_of[e.key].id,
                "zona": zid,
            })
    if errors and not puntos:
        estado = "error"
    elif errors:
        estado = "parcial"
    else:
        estado = "ok"
    return {
        "version": VERSION,
        "generado": now.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "desde": since.isoformat(),
        "hasta": until.isoformat(),  # exclusivo
        "parametros": want,
        "estado": estado,
        "errores": errors[:MAX_ERRORS_SHOWN],
        "n_errores": len(errors),
        "cobertura": cobertura,
        "pixel_m": superficie.pixel_m_de_datasets([d["id"] for d in want["conjuntos"]], DATASET_LABELS),
        "zonas": zonas,
        "puntos": [],
        "filas": encode_rows(puntos, CODED_FIELDS + ("zona",)),
    }


def fetch(builder: "DashboardBuilder", areas: list[Area], since: date, until: date) -> tuple[list, list, dict]:
    gfw = builder.source("gfw")
    events: list[tuple[Area, Event]] = []
    errors: list[str] = []
    cobertura: dict[str, Any] = {}
    for area in areas:
        evs, errs, cob = gfw.fetch_range(area, since, until, STEP_DAYS, PAUSE_S)
        events.extend((area, e) for e in evs)
        errors.extend(errs)
        for ds, info in cob.items():
            cobertura[f"{area.id}:{ds}"] = info
    return events, errors, cobertura


def write(
    builder: "DashboardBuilder",
    out_dir: Path,
    state_dir: Path | None,
    persist: bool = True,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Escribe out_dir/data/deforestacion-antigua.json y devuelve un resumen (o None si no aplica).

    Orden: el guardado en el estado si está vigente; si no, el publicado en Pages si está vigente;
    si no, se consulta GFW. Si la consulta falla por completo y hay uno anterior (aunque esté
    vencido), se publica ese, con su fecha, para no dejar el mapa sin las alertas antiguas.
    """
    from .dashboard import _write_json

    s = settings(builder.cfg)
    gfw = builder.source("gfw")
    areas = target_areas(builder)
    if not s["enabled"] or not hasattr(gfw, "fetch_range") or not areas:
        return None
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    want = params(areas, gfw, s)
    cache = state_dir / FILE_NAME if state_dir is not None else None
    target = out_dir / "data" / FILE_NAME

    cached = _read_local(cache) if cache is not None else None
    data = cached if reusable(cached, want, now, s) else None
    origin = "estado" if data is not None else None
    repo = (builder._repo() or {}).get("nombre")
    published = None
    if data is None:
        published = _read_published(repo)
        if reusable(published, want, now, s):
            data, origin = published, "publicado"
    marker = state_dir / (FILE_NAME + ".intento") if state_dir is not None else None
    if data is None and marker is not None and _recent_attempt(marker, now):
        # GFW falló hace poco: no se repiten las consultas en cada ejecución horaria.
        old = next((d for d in (cached, published)
                    if isinstance(d, dict) and d.get("parametros") == want and d.get("filas")), None)
        if old is not None:
            data, origin = old, "anterior"
    if data is None:
        since, until = window(now.date(), gfw.lookback_days, s)
        events, errors, cobertura = fetch(builder, areas, since, until)
        fresh = build_payload(builder, areas, events, errors, since, until, now, want, cobertura)
        origin = "gfw"
        if fresh["estado"] == "error":
            # Sin nada nuevo: el anterior de los mismos parámetros, aunque esté vencido.
            old = next((d for d in (cached, published)
                        if isinstance(d, dict) and d.get("parametros") == want and d.get("filas")), None)
            if old is not None:
                old = dict(old)
                old["aviso"] = f"GFW falló el {now.date().isoformat()}; se conservan las alertas consultadas el {old.get('generado')}"
                data, origin = old, "anterior"
            else:
                data = fresh
        else:
            data = fresh
        for msg in errors[:MAX_ERRORS_SHOWN]:
            log.warning("Deforestación antigua: %s", msg)
        if persist and marker is not None:
            if fresh["estado"] == "error":
                _write_json(marker, {"intento": now.isoformat(timespec="seconds")})
            elif marker.exists():
                marker.unlink()
    _write_json(target, data)
    if persist and cache is not None and origin == "gfw" and data.get("estado") in ("ok", "parcial"):
        _write_json(cache, data)
    n = len((data.get("filas") or {}).get("filas") or [])
    log.info("Deforestación antigua: %d píxeles, %s a %s (%s, %s)", n, data.get("desde"), data.get("hasta"),
             data.get("estado"), origin)
    return {"pixeles": n, "estado": data.get("estado"), "origen": origin, "generado": data.get("generado")}
