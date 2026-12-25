"""Página web (GitHub Pages): datos de alertas, riesgo y capas de referencia.

Genera, dentro del directorio del sitio:
  data/alertas.json   detecciones actuales (incendios, deforestación), pronóstico
                      de riesgo por punto de rejilla, estado de las fuentes y ajustes
  data/descargas/     focos de calor en CSV, GeoJSON y KML (ver exports.py)
  data/historial/     un archivo por día para consultar días pasados (ver history.py)
  capas/areas.geojson áreas vigiladas (una entidad por área, con nivel y prioridad)
  capas/asp.geojson   áreas silvestres protegidas con el nombre que usan los mensajes

Las capas se simplifican (Douglas-Peucker, conservando vértices originales) solo
para dibujarlas rápido; los cálculos de las alertas usan siempre la geometría
exacta. Las ubicaciones (CRTM05, ASP) son las mismas que en los mensajes.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from . import __version__
from . import ajustes as ajustes_mod
from . import superficie
from .crtm05 import to_crtm05
from . import defo_antigua
from .cruce import annotate_deforestation
from .exports import write_downloads
from .history import DEFAULT_RETENTION_DAYS, update_history
from .geo import Area, polygons_from_geojson
from .grouping import cluster_events
from .models import Event
from .protected import feature_label
from .sources.gfw import DATASET_LABELS

if TYPE_CHECKING:  # pragma: no cover
    from .app import App

log = logging.getLogger(__name__)

DATA_VERSION = 2  # 2: deforestacion.puntos se publica en filas compactas (deforestacion.filas)
# Campos de texto repetidos que en las filas compactas se guardan como índice a su lista de valores.
CODED_FIELDS = ("fecha", "conf", "fuente", "area", "producto", "satelite", "dn")
MAX_POINTS = 20000  # por tipo; si se supera se conservan las áreas de mayor prioridad y, en cada una, lo más reciente


def _priority_then_newest(items: list[tuple[Area, Event]]) -> list[tuple[Area, Event]]:
    """Orden para recortar: primero el área de mayor prioridad y, dentro de ella, lo más
    reciente. Así, si hay más de MAX_POINTS, se pierden los más viejos de las áreas de menor
    prioridad y nunca los del área prioritaria (la deforestación pasa de 20 000 píxeles en
    45 días cuando GFW publica un lote de DIST-ALERT)."""
    oldest = datetime.min.replace(tzinfo=timezone.utc)
    newest_first = sorted(items, key=lambda ae: ae[1].when or oldest, reverse=True)
    return sorted(newest_first, key=lambda ae: ae[0].priority)  # estable: conserva lo reciente
SIMPLIFY_M = {"areas": 20.0, "asp": 25.0}
_M_PER_DEG = 111320.0


# ---------------------------------------------------------------- utilidades
def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).isoformat(timespec="minutes").replace("+00:00", "Z")


def _crtm(lat: float, lon: float) -> list[int]:
    e, n = to_crtm05(lat, lon)
    return [round(e), round(n)]


def _dp_keep(xs: list[float], ys: list[float], tol: float) -> list[bool]:
    """Douglas-Peucker iterativo: marca los vértices que se conservan."""
    n = len(xs)
    keep = [False] * n
    keep[0] = keep[-1] = True
    tol2 = tol * tol
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b <= a + 1:
            continue
        ax, ay, bx, by = xs[a], ys[a], xs[b], ys[b]
        dx, dy = bx - ax, by - ay
        den = dx * dx + dy * dy
        best, idx = -1.0, -1
        for i in range(a + 1, b):
            px, py = xs[i] - ax, ys[i] - ay
            if den == 0:
                d2 = px * px + py * py
            else:
                t = max(0.0, min(1.0, (px * dx + py * dy) / den))
                qx, qy = px - t * dx, py - t * dy
                d2 = qx * qx + qy * qy
            if d2 > best:
                best, idx = d2, i
        if best > tol2:
            keep[idx] = True
            stack.append((a, idx))
            stack.append((idx, b))
    return keep


def simplify_ring(ring: list[tuple[float, float]], tol_m: float) -> list[list[float]] | None:
    """Simplifica un anillo cerrado (lon, lat). None si colapsa (menor que la tolerancia)."""
    if len(ring) < 4:
        return None
    lat0 = ring[0][1]
    kx = _M_PER_DEG * math.cos(math.radians(lat0))
    xs = [p[0] * kx for p in ring]
    ys = [p[1] * _M_PER_DEG for p in ring]
    # Un anillo cerrado se parte en dos tramos por el vértice más alejado del inicio
    # para que el primer/último vértice no sea arbitrario.
    far = max(range(len(ring)), key=lambda i: (xs[i] - xs[0]) ** 2 + (ys[i] - ys[0]) ** 2)
    if far == 0:
        return None
    k1 = _dp_keep(xs[: far + 1], ys[: far + 1], tol_m)
    k2 = _dp_keep(xs[far:], ys[far:], tol_m)
    keep = k1[:-1] + k2
    out = [[round(ring[i][0], 5), round(ring[i][1], 5)] for i, k in enumerate(keep) if k]
    if len(out) < 4:
        return None
    if out[0] != out[-1]:
        out.append(out[0])
    return out


def simplify_polygons(polys: list, tol_m: float) -> list:
    out = []
    for poly in polys:
        shell = simplify_ring(poly[0], tol_m)
        if shell is None:
            continue
        holes = [h for h in (simplify_ring(r, tol_m) for r in poly[1:]) if h is not None]
        out.append([shell] + holes)
    return out


def _feature(polys: list, props: dict[str, Any]) -> dict[str, Any] | None:
    if not polys:
        return None
    return {"type": "Feature", "properties": props, "geometry": {"type": "MultiPolygon", "coordinates": polys}}


def _utc(when: datetime) -> datetime:
    return when if when.tzinfo is not None else when.replace(tzinfo=timezone.utc)


def _now() -> datetime:
    """Hora de referencia de la ventana de incendios (se sustituye en las pruebas)."""
    return datetime.now(timezone.utc)


# --------------------------------------------------------------- constructor
class DashboardBuilder:
    def __init__(self, app: "App") -> None:
        self.app = app
        self.cfg = app.cfg
        dcfg = self.cfg.section("dashboard")
        self.fire_days = max(1, min(7, int(dcfg.get("fire_days", 2))))
        self.areas = sorted(self.cfg.areas, key=lambda a: a.priority)
        self.errors: dict[str, list[str]] = {}
        self.firms_freshness: dict[str, dict[str, Any]] | None = None
        self.fires: list[Event] = []
        self.defo: list[tuple[Area, Event]] = []

    def source(self, name: str) -> Any:
        return next((s for s in self.app.sources if s.name == name), None)

    def add_errors(self, name: str, errors: list[str]) -> None:
        bucket = self.errors.setdefault(name, [])
        for e in errors:
            if e not in bucket:
                bucket.append(e)

    def owner(self, lat: float, lon: float) -> Area | None:
        return next((a for a in self.areas if a.contains(lat, lon)), None)

    # -- recogida de datos ---------------------------------------------------
    def collect_fires(self) -> None:
        """Debe llamarse antes de las alertas: sin MAP_KEY, el archivo descargado
        para el mapa se reutiliza para las alertas (una descarga por producto)."""
        point_sources = [s for s in (self.source("firms"), self.source("goes"), self.source("sentinel3"))
                         if s is not None]
        if not point_sources or not self.areas:
            return
        bbox = (
            min(a.bbox[0] for a in self.areas),
            min(a.bbox[1] for a in self.areas),
            max(a.bbox[2] for a in self.areas),
            max(a.bbox[3] for a in self.areas),
        )
        events: list[Event] = []
        for src in point_sources:
            try:
                found, errors = src.fetch_window(bbox, self.fire_days)
            except Exception as exc:  # noqa: BLE001 - una fuente caída no impide la otra
                log.exception("Página: %s falló", src.name)
                found, errors = [], [f"{src.name}: {exc}"]
            self.add_errors(src.name, errors)
            events.extend(found)
        uniq: dict[str, Event] = {}
        for e in events:
            uniq.setdefault(e.key, e)
        # Ventana exacta: FIRMS entrega más de lo pedido (el CSV público «48h» llega a ~54 h y con
        # MAP_KEY se piden días UTC completos, hasta ~72 h). El mapa dice «últimos N días»: se
        # publican solo las detecciones de las últimas N × 24 h.
        cutoff = _now() - timedelta(hours=24 * self.fire_days)
        fresh = [e for e in uniq.values() if e.when is None or _utc(e.when) >= cutoff]
        if len(fresh) != len(uniq):
            log.info("Incendios: %d detecciones de más de %d h descartadas de la ventana del mapa",
                     len(uniq) - len(fresh), 24 * self.fire_days)
        self.fires = fresh

    def collect_deforestation(self) -> None:
        """Usa las consultas ya hechas por las alertas (caché por geometría)."""
        gfw = self.source("gfw")
        if gfw is None:
            return
        seen: set[str] = set()
        for area in self.areas:  # de mayor a menor prioridad: cada píxel queda en la más prioritaria
            events, errors = gfw.fetch(area)
            self.add_errors("gfw", errors)
            for e in events:
                if e.key not in seen:
                    seen.add(e.key)
                    self.defo.append((area, e))

    # -- construcción --------------------------------------------------------
    def _location(self, lat: float, lon: float) -> dict[str, Any]:
        protected = self.app.fmt.protected
        return {
            "crtm05": _crtm(lat, lon),
            "asp": protected.describe(lat, lon) if protected is not None else None,
        }

    def _fires_payload(self) -> dict[str, Any]:
        owned: list[tuple[Area, Event]] = []
        for e in self.fires:
            a = self.owner(e.lat, e.lon)
            if a is not None:
                owned.append((a, e))
        owned = _priority_then_newest(owned)
        truncated = len(owned) > MAX_POINTS
        owned = owned[:MAX_POINTS]
        area_of = {e.key: a for a, e in owned}
        clusters = cluster_events([e for _, e in owned], float(self.cfg.raw.get("cluster_km", 2.0)))
        clusters.sort(key=lambda c: (c.last or datetime.min.replace(tzinfo=timezone.utc)), reverse=True)
        focos, points = [], []
        for ci, c in enumerate(clusters):
            area = min((area_of[e.key] for e in c.events), key=lambda a: a.priority)
            focos.append({
                "id": ci,
                "lat": round(c.lat, 5),
                "lon": round(c.lon, 5),
                "n": c.size,
                "frp_max": c.max_attr("frp"),
                "primera": _iso(c.first),
                "ultima": _iso(c.last),
                "conf": c.confidences(),
                "productos": sorted({str(e.attrs.get("product")) for e in c.events}),
                "area": area.id,
                "rayos": self._lightning_near(c),
                "lluvia": self._rain_near(c),
                **self._location(c.lat, c.lon),
            })
            for e in c.events:
                points.append({
                    "lat": round(e.lat, 5),
                    "lon": round(e.lon, 5),
                    "fecha": _iso(e.when),
                    "conf": e.confidence,
                    "frp": e.attrs.get("frp"),
                    "producto": e.attrs.get("product"),
                    "satelite": e.attrs.get("satellite"),
                    "dn": e.attrs.get("daynight"),
                    "area": area_of[e.key].id,
                    "foco": ci,
                    "crtm05": _crtm(e.lat, e.lon),
                })
        return {"dias": self.fire_days, "focos": focos, "puntos": points, "truncado": truncated}

    def _lightning_near(self, c: Any) -> dict[str, Any] | None:
        """Rayos de GOES-19 GLM cerca del foco antes de su primera detección (None sin datos)."""
        glm = self.source("glm")
        if glm is None:
            return None
        firsts = [e.attrs.get("primera") or e.when for e in c.events if (e.attrs.get("primera") or e.when)]
        if not firsts:
            return None
        try:
            return glm.near(c.lat, c.lon, min(firsts))
        except Exception as exc:  # noqa: BLE001 - el contexto de rayos no impide el mapa
            log.warning("Rayos GLM cerca de un foco: %s", exc)
            self.add_errors("glm", [f"GLM: {exc}"])
            return None

    def _lightning_payload(self, bbox: tuple[float, float, float, float]) -> dict[str, Any] | None:
        glm = self.source("glm")
        if glm is None:
            return None
        try:
            return glm.map_payload(bbox)
        except Exception as exc:  # noqa: BLE001 - la capa de rayos no impide el mapa
            log.exception("Capa de rayos GLM")
            self.add_errors("glm", [f"GLM: {exc}"])
            return None

    def _rain_near(self, c: Any) -> dict[str, Any] | None:
        """Lluvia de IMERG en la celda del foco antes de su primera detección (None sin datos)."""
        imerg = self.source("imerg")
        if imerg is None:
            return None
        firsts = [e.attrs.get("primera") or e.when for e in c.events if (e.attrs.get("primera") or e.when)]
        if not firsts:
            return None
        try:
            return imerg.near(c.lat, c.lon, min(firsts))
        except Exception as exc:  # noqa: BLE001 - el contexto de lluvia no impide el mapa
            log.warning("Lluvia IMERG en un foco: %s", exc)
            self.add_errors("imerg", [f"IMERG: {exc}"])
            return None

    def _rain_payload(self, bbox: tuple[float, float, float, float]) -> dict[str, Any] | None:
        imerg = self.source("imerg")
        if imerg is None:
            return None
        try:
            return imerg.map_payload(bbox)
        except Exception as exc:  # noqa: BLE001 - la capa de lluvia no impide el mapa
            log.exception("Capa de lluvia IMERG")
            self.add_errors("imerg", [f"IMERG: {exc}"])
            return None

    def _defo_payload(self) -> dict[str, Any]:
        items = _priority_then_newest(self.defo)
        truncated = len(items) > MAX_POINTS
        items = items[:MAX_POINTS]
        area_of = {e.key: a for a, e in items}
        clusters = cluster_events([e for _, e in items], float(self.cfg.raw.get("cluster_km", 2.0)))
        clusters.sort(key=lambda c: (c.last or datetime.min.replace(tzinfo=timezone.utc)), reverse=True)
        zonas, points = [], []
        for ci, c in enumerate(clusters):
            area = min((area_of[e.key] for e in c.events), key=lambda a: a.priority)
            zonas.append({
                "id": ci,
                "lat": round(c.lat, 5),
                "lon": round(c.lon, 5),
                "n": c.size,
                "primera": c.first.date().isoformat() if c.first else None,
                "ultima": c.last.date().isoformat() if c.last else None,
                "conf": c.confidences(),
                "fuentes": sorted({str(e.attrs.get("label", e.source)) for e in c.events}),
                "area": area.id,
                **self._location(c.lat, c.lon),
            })
            for e in c.events:
                points.append({
                    "lat": round(e.lat, 5),
                    "lon": round(e.lon, 5),
                    "fecha": e.when.date().isoformat() if e.when else None,
                    "conf": e.confidence,
                    "fuente": e.attrs.get("label", e.source),
                    "area": area_of[e.key].id,
                    "zona": ci,
                })
        gfw = self.source("gfw")
        out = {
            "dias": gfw.lookback_days if gfw is not None else None,
            "zonas": zonas,
            "puntos": points,
            "truncado": truncated,
            # Metros del píxel de cada fuente (su «fuente» en los puntos), para la superficie
            # aproximada en hectáreas que calcula la página (site/superficie.js).
            "pixel_m": superficie.pixel_m_de_datasets(
                [d.get("id") for d in getattr(gfw, "datasets", None) or [] if isinstance(d, dict)], DATASET_LABELS),
        }
        out["cruce_fuego"] = self._fire_crossing(out)
        # Alertas más viejas del área prioritaria, en un archivo aparte (defo_antigua.py).
        antigua = defo_antigua.meta(self)
        if antigua:
            out["antigua"] = antigua
        return out

    def _fire_crossing(self, de: dict[str, Any]) -> dict[str, Any]:
        """Marca los píxeles y zonas de GFW con focos de calor previos cerca (cruce.py)."""
        opts = getattr(self.app, "cruce_opts", None) or {}
        idx = getattr(self.app, "fire_index", None)
        if not opts.get("activar"):
            return {"activo": False, "detalle": "Desactivado en config.yaml (cruce_fuego.activar)"}
        error = getattr(self.app, "cruce_error", None)
        if idx is None:
            return {"activo": False, "detalle": f"Error: {error}" if error else "Sin alertas de Global Forest Watch"}
        try:
            return annotate_deforestation(de, idx)
        except Exception as exc:  # noqa: BLE001 - el cruce no impide el mapa
            log.exception("Cruce con focos de calor")
            for p in de.get("puntos") or []:
                p.pop("fuego", None)
            for z in de.get("zonas") or []:
                z.pop("fuego", None)
            return {"activo": False, "detalle": f"Error: {exc}"}

    def _risk_alerts(self, fw: Any) -> list[dict[str, Any]]:
        """Días con riesgo por área, con la misma lógica que los mensajes (fetch).

        Se calculan para todas las áreas; `avisa` indica si esa área envía mensajes
        de riesgo (fuente fire_weather asignada y nivel no silenciado). Las áreas que
        avisan usan exactamente el cálculo de los mensajes; las que no, ceden sus
        puntos a las áreas de mayor prioridad, como en el resto del mapa.
        """
        out: list[dict[str, Any]] = []
        for area in self.areas:
            uses = area.uses_source(fw.name)
            events, _ = fw.fetch(area, by_priority_only=not uses)
            for ev in events:
                a = ev.attrs
                out.append({
                    "area": area.id,
                    "avisa": uses and area.notify,
                    "fecha": a["date"],
                    "nivel": a["level"],
                    "ffwi": a["ffwi"],
                    "hora": _iso(ev.when),
                    "temp_c": a["temp_c"],
                    "rh": a["rh"],
                    "viento_kmh": a["wind_kmh"],
                    "puntos_riesgo": a["points_at_risk"],
                    "puntos_total": a["points_total"],
                    "lat": ev.lat,
                    "lon": ev.lon,
                    **self._location(ev.lat, ev.lon),
                })
        return out

    def _status(self, risk: dict[str, Any] | None) -> dict[str, Any]:
        out: dict[str, Any] = {}
        firms = self.source("firms")
        if firms is None:
            out["firms"] = {"estado": "desactivada", "detalle": "Fuente desactivada en config.yaml"}
        else:
            errs = self.errors.get("firms", [])
            fresh = self.firms_freshness
            if fresh is None and hasattr(firms, "freshness"):
                try:
                    fresh = firms.freshness()
                except Exception as exc:  # noqa: BLE001 - informativo
                    log.warning("Frescura de FIRMS: %s", exc)
                    fresh = None
            region_last: dict[str, str] = {}
            for e in self.fires:
                p = str(e.attrs.get("product"))
                iso = _iso(e.when)
                if iso and (p not in region_last or iso > region_last[p]):
                    region_last[p] = iso
            productos = {}
            for p in firms.products:
                info = dict((fresh or {}).get(p) or {"estado": "desconocido"})
                info["ultima_deteccion_region"] = region_last.get(p)
                productos[p] = info
            late = [p for p, i in productos.items() if i.get("estado") == "atrasado"]
            estado = "error" if errs else ("atrasado" if late else "ok")
            out["firms"] = {
                "estado": estado,
                "detalle": firms.mode + (f" · sin datos recientes: {', '.join(late)}" if late else ""),
                "productos": firms.products,
                "frescura": productos,
                "errores": errs[:10],
            }
        goes = self.source("goes")
        if goes is None:
            out["goes"] = {"estado": "desactivada", "detalle": "Fuente desactivada en config.yaml"}
        else:
            errs = self.errors.get("goes", [])
            try:
                fresh = goes.freshness()
            except Exception as exc:  # noqa: BLE001 - informativo
                log.warning("Frescura de GOES: %s", exc)
                fresh = {"estado": "desconocido", "detalle": str(exc)}
            last_region = max((_iso(e.when) for e in self.fires
                               if e.attrs.get("product") == "GOES19_FDC" and e.when is not None), default=None)
            if errs:
                estado = "error"
            elif fresh.get("estado") == "atrasado":
                estado = "atrasado"
            else:
                estado = "ok"
            detalle = goes.mode
            if fresh.get("detalle"):
                detalle += " · " + fresh["detalle"]
            out["goes"] = {
                "estado": estado,
                "detalle": detalle,
                "ultimo_barrido": fresh.get("ultimo"),
                "ultima_deteccion_region": last_region,
                "confirmacion": f"{goes.min_scans} barridos en {goes.persistence_minutes:g} min (píxel o vecino)",
                "lectura": goes.last_run,
                "errores": errs[:10],
            }
        s3 = self.source("sentinel3")
        if s3 is None:
            s3cfg = self.cfg.section("sources", "sentinel3")
            keys = [str(s3cfg.get(k) or "").strip() for k in ("consumer_key", "consumer_secret")]
            out["sentinel3"] = {
                "estado": "desactivada",
                "detalle": (
                    "Faltan las claves EUMETSAT_CONSUMER_KEY y EUMETSAT_CONSUMER_SECRET (cuenta gratuita de EUMETSAT)"
                    if not all(keys)
                    else "Claves no válidas: ver el registro de la ejecución"
                    if str(s3cfg.get("enabled", "false")).strip().lower() == "auto"
                    else "Fuente desactivada en config.yaml"
                ),
            }
        else:
            errs = self.errors.get("sentinel3", []) + [e for e in s3.errors if e not in self.errors.get("sentinel3", [])]
            try:
                fresh = s3.freshness()
            except Exception as exc:  # noqa: BLE001 - informativo
                log.warning("Frescura de Sentinel-3: %s", exc)
                fresh = {"estado": "desconocido", "detalle": str(exc)}
            last_region = max((_iso(e.when) for e in self.fires
                               if e.attrs.get("product") == "S3_SLSTR_FRP" and e.when is not None), default=None)
            if errs:
                estado = "error"
            elif fresh.get("estado") == "atrasado":
                estado = "atrasado"
            else:
                estado = "ok"
            detalle = s3.mode
            if fresh.get("detalle"):
                detalle += " · " + fresh["detalle"]
            out["sentinel3"] = {
                "estado": estado,
                "detalle": detalle,
                "ultimo_paso": fresh.get("ultimo"),
                "ultima_deteccion_region": last_region,
                "lectura": s3.last_run,
                "errores": errs[:10],
            }
        glm = self.source("glm")
        if glm is None:
            out["glm"] = {"estado": "desactivada", "detalle": "Fuente desactivada en config.yaml"}
        else:
            try:
                fresh = glm.freshness()
            except Exception as exc:  # noqa: BLE001 - informativo
                log.warning("Frescura de GLM: %s", exc)
                fresh = {"estado": "desconocido", "detalle": str(exc)}
            errs = self.errors.get("glm", []) + [e for e in glm.errors if e not in self.errors.get("glm", [])]
            if errs:
                estado = "error"
            elif fresh.get("estado") == "atrasado":
                estado = "atrasado"
            else:
                estado = "ok"
            detalle = glm.mode
            if fresh.get("detalle"):
                detalle += " · " + fresh["detalle"]
            out["glm"] = {
                "estado": estado,
                "detalle": detalle,
                "ultimo_archivo": fresh.get("ultimo"),
                "radio_km": glm.radius_km,
                "horas": glm.window_hours,
                "lectura": glm.last_run,
                "errores": errs[:10],
            }
        imerg = self.source("imerg")
        if imerg is None:
            token = str(self.cfg.section("sources", "imerg").get("token") or "").strip()
            out["imerg"] = {
                "estado": "desactivada",
                "detalle": ("Falta la clave EARTHDATA_TOKEN (cuenta gratuita de NASA Earthdata)"
                            if not token or token.startswith("${") else "Fuente desactivada en config.yaml"),
            }
        else:
            try:
                fresh = imerg.freshness()
            except Exception as exc:  # noqa: BLE001 - informativo
                log.warning("Frescura de IMERG: %s", exc)
                fresh = {"estado": "desconocido", "detalle": str(exc)}
            errs = self.errors.get("imerg", []) + [e for e in imerg.errors if e not in self.errors.get("imerg", [])]
            if errs:
                estado = "error"
            elif fresh.get("estado") == "atrasado":
                estado = "atrasado"
            else:
                estado = "ok"
            detalle = imerg.mode
            if fresh.get("detalle"):
                detalle += " · " + fresh["detalle"]
            out["imerg"] = {
                "estado": estado,
                "detalle": detalle,
                "ultimo_archivo": fresh.get("ultimo"),
                "horas": imerg.window_hours,
                "lectura": imerg.last_run,
                "errores": errs[:10],
            }
        gfw = self.source("gfw")
        if gfw is None:
            key = (self.cfg.section("sources", "gfw").get("api_key") or "").strip()
            out["gfw"] = {
                "estado": "desactivada",
                "detalle": "Falta la clave GFW_API_KEY" if not key else "Fuente desactivada en config.yaml",
            }
        else:
            errs = self.errors.get("gfw", [])
            out["gfw"] = {
                "estado": "error" if errs else "ok",
                "detalle": ", ".join(d["id"] for d in gfw.datasets),
                "errores": errs[:10],
            }
        if risk is None:
            out["riesgo"] = {"estado": "desactivada", "detalle": "Fuente desactivada en config.yaml"}
        else:
            err = risk.get("error")
            if err and risk.get("puntos"):
                estado = "antiguo"
            elif err:
                estado = "error"
            else:
                estado = "ok"
            fwi = (risk.get("indices") or {}).get("fwi") or {}
            detalle = f"Open-Meteo, {len(risk.get('puntos') or [])} puntos"
            if fwi.get("activo"):
                detalle += " · FWI: " + ("con aviso" if fwi.get("error") else "correcto")
            out["riesgo"] = {
                "estado": estado,
                "detalle": detalle,
                # El FWI es de referencia: su fallo se informa, pero no cambia el estado de los avisos.
                "errores": ([err] if err else []) + ([fwi["error"]] if fwi.get("error") else []),
            }
        return out

    def _channels(self) -> dict[str, Any]:
        """Qué canales tienen destino general y cuáles destino propio por nivel (sin datos privados)."""
        notifs = getattr(self.app, "notifiers", {}) or {}
        general = sorted(n for n, x in notifs.items() if getattr(x, "default", None))
        por_nivel = {
            lv: sorted(n for n, x in notifs.items() if lv in (getattr(x, "por_nivel", None) or {}))
            for lv in ("PRIORITARIA", "INTERMEDIA", "BAJA")
        }
        return {"general": general, "por_nivel": por_nivel}

    def _repo(self) -> dict[str, Any] | None:
        repo = os.environ.get("GITHUB_REPOSITORY")
        if not repo:
            return None
        aj_path = "ajustes.yaml"
        if self.cfg.ajustes_file is not None:
            try:
                aj_path = Path(os.path.relpath(self.cfg.ajustes_file, Path.cwd())).as_posix()
            except ValueError:
                pass
        # Repositorio PRIVADO donde la página guarda las verificaciones del área prioritaria
        # (notas, responsables, fotos). Por omisión «<este repositorio>-verificaciones».
        verif = str(self.cfg.raw.get("verificaciones_repositorio") or "").strip() or f"{repo}-verificaciones"
        # Intermediario para guardaparques (worker/, Cloudflare Workers): la página lo usa con un
        # código de acceso cuando no hay token de GitHub. Solo una dirección https sin espacios.
        inter = str(self.cfg.raw.get("intermediario_url") or "").strip().rstrip("/")
        if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::\d+)?(?:/[A-Za-z0-9._~/-]*)?", inter):
            inter = ""
        return {
            "nombre": repo,
            "rama": os.environ.get("GITHUB_REF_NAME") or None,
            "ajustes": aj_path,
            "workflow": os.environ.get("FORESTALERT_WORKFLOW", "forestalert.yml"),
            "verificaciones": verif,
            "intermediario": inter or None,
        }

    def build(self) -> dict[str, Any]:
        fw = self.source("fire_weather")
        risk = fw.map_payload() if fw is not None else None
        if risk is not None:
            if risk.get("error"):
                self.add_errors("fire_weather", [risk["error"]])
            for p in risk["puntos"]:
                p["crtm05"] = _crtm(p["lat"], p["lon"])
            risk["alertas"] = self._risk_alerts(fw) if risk["puntos"] else []
        view = self.cfg.raw.get("site_view")
        if view is not None:
            try:
                w, s, e, n = (float(x) for x in view)
            except (TypeError, ValueError) as exc:
                raise ValueError("site_view debe ser [oeste, sur, este, norte]") from exc
        elif self.areas:
            w = min(a.bbox[0] for a in self.areas)
            s = min(a.bbox[1] for a in self.areas)
            e = max(a.bbox[2] for a in self.areas)
            n = max(a.bbox[3] for a in self.areas)
        else:
            w, s, e, n = -180.0, -60.0, 180.0, 75.0
        aj = self.cfg.ajustes or ajustes_mod.validate({})
        # Antes del estado de las fuentes: sus errores deben verse en él.
        fires = self._fires_payload()
        lightning = self._lightning_payload((w, s, e, n))
        rain = self._rain_payload((w, s, e, n))
        return {
            "version": DATA_VERSION,
            "programa": f"ForestAlert {__version__}",
            "generado": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "zona_horaria": self.app.fmt.tz_name,
            "repositorio": self._repo(),
            "vista": [w, s, e, n],
            "ajustes": aj,
            "ajustes_archivo": self.cfg.ajustes is not None,
            "areas": [
                {
                    "id": a.id,
                    "nombre": a.name,
                    "nivel": a.level,
                    "prioridad": a.priority,
                    "avisa": a.notify,
                    "fuentes": a.sources if a.sources is not None else sorted(ajustes_mod.SOURCES),
                    "bbox": list(a.bbox),
                }
                for a in self.areas
            ],
            "fuentes": self._status(risk),
            "canales": self._channels(),
            "incendios": fires,
            "deforestacion": self._defo_payload(),
            "riesgo": risk,
            "rayos": lightning,
            "lluvia": rain,
        }

    # -- capas -----------------------------------------------------------------
    def build_layers(self) -> dict[str, dict[str, Any]]:
        base = self.cfg.base_dir
        pa_cfg = self.cfg.section("protected_areas")
        asp_files = set()
        asp_feats = []
        for layer in pa_cfg.get("layers") or []:
            path = Path(layer["geojson"])
            if not path.is_absolute():
                path = base / path
            asp_files.add(path.resolve())
            data = json.loads(path.read_text(encoding="utf-8"))
            feats = data.get("features") if data.get("type") == "FeatureCollection" else [data]
            for i, ft in enumerate(feats):
                polys = polygons_from_geojson(ft)
                name = feature_label(ft.get("properties") or {}, layer, f"{path.stem} #{i + 1}")
                f = _feature(simplify_polygons(polys, SIMPLIFY_M["asp"]), {"nombre": name})
                if f:
                    asp_feats.append(f)
        area_feats = []
        for a in self.areas:
            raw = next((x for x in self.cfg.raw.get("areas") or [] if str(x.get("id")) == a.id), {})
            src = raw.get("geojson")
            same_as_asp = bool(src) and (base / str(src)).resolve() in asp_files
            props = {"id": a.id, "nombre": a.name, "nivel": a.level, "prioridad": a.priority,
                     "igual_que_asp": same_as_asp}
            if same_as_asp:
                # Misma geometría que la capa de ASP: la página dibuja esa capa.
                area_feats.append({"type": "Feature", "properties": props, "geometry": None})
                continue
            polys = a.polygons
            if not polys:
                w, s, e, n = a.bbox
                polys = [[[(w, s), (e, s), (e, n), (w, n), (w, s)]]]
                props["recuadro"] = True  # solo el recuadro del área, no su forma
            f = _feature(simplify_polygons(polys, SIMPLIFY_M["areas"]), props)
            if f:
                area_feats.append(f)
        return {
            "areas.geojson": {"type": "FeatureCollection", "features": area_feats},
            "asp.geojson": {"type": "FeatureCollection", "features": asp_feats},
        }


def encode_rows(points: list[dict[str, Any]], coded: tuple[str, ...] = CODED_FIELDS) -> dict[str, Any]:
    """Lista de objetos -> {campos, valores, filas}.

    Los 20 000 píxeles de deforestación como objetos repiten las mismas claves y textos en cada
    uno (unos 2,5 MB); en filas, con los textos repetidos sustituidos por su índice en
    `valores[campo]`, ocupan menos de la mitad. Los campos salen de todas las claves, en el
    orden en que aparecen, así que no se pierde ninguno. La página y decode_rows deshacen el
    cambio.
    """
    fields = list(dict.fromkeys(k for p in points for k in p))
    values: dict[str, list[Any]] = {}
    index: dict[str, dict[Any, int]] = {}
    for k in fields:
        if k in coded and all(isinstance(p.get(k), (str, type(None))) for p in points):
            values[k] = []
            index[k] = {}
    rows = []
    for p in points:
        row = []
        for k in fields:
            v = p.get(k)
            if k in index and v is not None:
                pos = index[k].get(v)
                if pos is None:
                    pos = index[k][v] = len(values[k])
                    values[k].append(v)
                v = pos
            row.append(v)
        rows.append(row)
    return {"campos": fields, "valores": values, "filas": rows}


def decode_rows(block: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Inversa de encode_rows (los campos ausentes de un punto vuelven como None)."""
    if not isinstance(block, dict) or not isinstance(block.get("campos"), list):
        return []
    fields = block["campos"]
    values = block.get("valores") or {}
    out = []
    for row in block.get("filas") or []:
        out.append({
            k: (values[k][v] if k in values and v is not None else v)
            for k, v in zip(fields, row)
        })
    return out


def compact_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Copia para publicar: los píxeles de deforestación pasan a deforestacion.filas.

    deforestacion.puntos queda como lista vacía: una página abierta con el app.js anterior
    (sin decodificar filas) muestra la deforestación vacía hasta recargar, en vez de fallar.
    """
    de = payload.get("deforestacion")
    if not isinstance(de, dict) or not isinstance(de.get("puntos"), list):
        return payload
    out = dict(payload)
    out["deforestacion"] = {k: v for k, v in de.items() if k != "puntos"}
    out["deforestacion"]["puntos"] = []
    out["deforestacion"]["filas"] = encode_rows(de["puntos"])
    return out


def expand_payload(data: Any) -> Any:
    """Publicación leída (nueva o antigua) -> deforestacion.puntos como lista de objetos."""
    de = data.get("deforestacion") if isinstance(data, dict) else None
    if isinstance(de, dict) and isinstance(de.get("filas"), dict):
        de["puntos"] = decode_rows(de.pop("filas"))
    return data


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def copy_static(src: Path, out_dir: Path) -> None:
    """Copia los archivos estáticos de la página (site/) al directorio de salida."""
    if not src.is_dir():
        raise FileNotFoundError(f"No existe el directorio de la página {src}")
    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, out_dir, dirs_exist_ok=True, ignore=shutil.ignore_patterns("data"))


def pages_alerts_url(repo_name: str | None) -> str | None:
    """URL del alertas.json publicado en GitHub Pages para este repositorio."""
    if not repo_name or "/" not in repo_name:
        return None
    owner, name = repo_name.split("/", 1)
    if not owner or not name:
        return None
    if name.lower() == f"{owner}.github.io".lower():
        return f"https://{owner}.github.io/data/alertas.json"
    return f"https://{owner}.github.io/{name}/data/alertas.json"


def _with_deforestation(data: Any) -> dict[str, Any] | None:
    if isinstance(data, dict) and (data.get("deforestacion") or {}).get("puntos"):
        return data
    return None


def _any_publication(data: Any) -> dict[str, Any] | None:
    return data if isinstance(data, dict) and data.get("generado") else None


def load_previous_alerts(
    out_dir: Path, repo: dict[str, Any] | None, need_deforestation: bool = True
) -> dict[str, Any] | None:
    """Última publicación: la local o, si no sirve, la de GitHub Pages. Con need_deforestation,
    solo una que todavía tenga píxeles de deforestación."""
    check = _with_deforestation if need_deforestation else _any_publication
    local = out_dir / "data" / "alertas.json"
    if local.is_file():
        try:
            found = check(expand_payload(json.loads(local.read_text(encoding="utf-8"))))
        except Exception as exc:  # noqa: BLE001 - un archivo dañado no debe impedir la publicación nueva
            log.info("No se pudo leer %s (%s)", local, exc)
            found = None
        if found:
            return found
    url = pages_alerts_url((repo or {}).get("nombre"))
    if not url:
        return None
    try:
        import requests
        response = requests.get(url, timeout=20)
        if response.status_code != 200:
            log.info("Publicación anterior HTTP %s (%s)", response.status_code, url)
            return None
        return check(expand_payload(response.json()))
    except Exception as exc:  # noqa: BLE001 - no impedir la publicación nueva
        log.info("No se pudo leer la publicación anterior (%s)", exc)
        return None


def keep_previous_deforestation(payload: dict[str, Any], previous: dict[str, Any] | None) -> dict[str, Any]:
    """Si GFW falla y no hay píxeles nuevos, conserva los de la publicación anterior."""
    if not previous:
        return payload
    new = payload.get("deforestacion") or {}
    old = previous.get("deforestacion") or {}
    gfw = (payload.get("fuentes") or {}).get("gfw") or {}
    if gfw.get("estado") != "error" or new.get("puntos") or not old.get("puntos"):
        return payload
    payload["deforestacion"] = old
    # Si la publicación anterior ya conservaba datos, su generado es el de un fallo,
    # no el de la última consulta correcta.
    prev_gfw = (previous.get("fuentes") or {}).get("gfw") or {}
    when = prev_gfw.get("conservado_desde") or previous.get("generado")
    note = "se conservan las alertas de la última publicación correcta"
    if when:
        note += f" ({when})"
    detalle = gfw.get("detalle") or ""
    gfw["detalle"] = f"{detalle} · {note}" if detalle else note
    gfw["conservado_desde"] = when
    log.warning("GFW no devolvió alertas; se conservan %d píxeles publicados antes", len(old.get("puntos") or []))
    return payload


# Estados de una fuente que no son una consulta correcta ("antiguo": se publicó el pronóstico anterior).
FAILED_STATES = ("error", "antiguo")


def mark_last_success(payload: dict[str, Any], previous: dict[str, Any] | None) -> dict[str, Any]:
    """Pone en cada fuente `ultimo_ok`: la hora de la última publicación en que su consulta fue
    correcta. Si ahora falló, la toma de la publicación anterior; None si no se sabe."""
    generado = payload.get("generado")
    prev_fuentes = (previous or {}).get("fuentes") or {}
    for key, st in (payload.get("fuentes") or {}).items():
        if not isinstance(st, dict) or st.get("estado") == "desactivada":
            continue
        if st.get("estado") not in FAILED_STATES:
            st["ultimo_ok"] = generado
            continue
        prev = prev_fuentes.get(key) if isinstance(prev_fuentes.get(key), dict) else {}
        when = prev.get("ultimo_ok")
        if not when and prev.get("estado") and prev.get("estado") not in FAILED_STATES + ("desactivada",):
            when = (previous or {}).get("generado")  # publicación anterior a este campo
        st["ultimo_ok"] = when
    return payload


def write_site(
    builder: DashboardBuilder, out_dir: Path, history_dir: Path | None = None, persist: bool = True
) -> dict[str, Any]:
    """Escribe la página. `history_dir` guarda el historial entre ejecuciones; con
    persist=False (simulación, `site`) se lee pero no se modifica."""
    payload = builder.build()
    fuentes = payload.get("fuentes") or {}
    repo = payload.get("repositorio")
    # La publicación anterior solo hace falta si alguna fuente falló.
    gfw = fuentes.get("gfw") or {}
    previous = None
    if gfw.get("estado") == "error" and not (payload.get("deforestacion") or {}).get("puntos"):
        previous = load_previous_alerts(out_dir, repo)
        payload = keep_previous_deforestation(payload, previous)
    failed = any(isinstance(st, dict) and st.get("estado") in FAILED_STATES for st in fuentes.values())
    if failed and previous is None:
        previous = load_previous_alerts(out_dir, repo, need_deforestation=False)
    mark_last_success(payload, previous)
    try:
        payload["descargas"] = write_downloads(payload, out_dir)
    except Exception as exc:  # noqa: BLE001 - las descargas no deben impedir el mapa
        log.exception("No se pudieron generar las descargas")
        payload["descargas"] = {"error": str(exc)}
    try:
        retention = int(builder.cfg.raw.get("history_days", DEFAULT_RETENTION_DAYS))
        clock = getattr(builder.app, "clock", None)
        payload["historial"] = update_history(builder, payload, out_dir, history_dir, retention, persist,
                                              now=clock() if clock else None)
    except Exception as exc:  # noqa: BLE001 - el historial no debe impedir el mapa
        log.exception("No se pudo actualizar el historial")
        payload["historial"] = {"error": str(exc)}
    _write_json(out_dir / "data" / "alertas.json", compact_payload(payload))
    for name, fc in builder.build_layers().items():
        _write_json(out_dir / "capas" / name, fc)
    log.info(
        "Página: %d incendios, %d deforestación, %d puntos de riesgo -> %s",
        len(payload["incendios"]["puntos"]),
        len(payload["deforestacion"]["puntos"]),
        len((payload["riesgo"] or {}).get("puntos") or []),
        out_dir,
    )
    return payload
