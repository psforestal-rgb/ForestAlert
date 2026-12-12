"""Cruce de las alertas de perturbación de GFW con los focos de calor anteriores.

DIST-ALERT (y las alertas integradas de GFW) dicen que la vegetación de un píxel de 30 m
cambió, pero no por qué: puede ser tala, un cultivo, un deslizamiento o un incendio. Si en
los días anteriores a la fecha de la alerta hubo un foco de calor de satélite (FIRMS,
Sentinel-3 y, si se activa, GOES-19) a poca distancia del píxel, es probable que la
perturbación sea una quema. Este módulo hace ese cruce.

De dónde salen los focos: del historial diario (state/historial/AAAA-MM-DD.json, history.py),
que guarda todas las detecciones que cayeron en un área vigilada durante `history_days`
(90 por defecto), más las de la ventana actual del mapa. El historial empieza el día en que
ForestAlert empezó a guardarlo: para una alerta cuya ventana empieza antes de ese día, «sin
foco previo» solo vale desde el inicio del historial («cobertura parcial»).

Criterio (configurable en config.yaml, sección `cruce_fuego`):
- distancia entre el píxel de la alerta y el centro del píxel del foco, como máximo el radio
  de su familia de sensor (VIIRS 500 m, MODIS 1000 m, Sentinel-3 1000 m, GOES-19 0 = no se
  usa: su píxel de ~2 km sobre Costa Rica y el desplazamiento por paralaje dan coincidencias
  poco fiables);
- fecha local del foco entre `dias_antes` días antes de la fecha de la alerta y
  `dias_despues` días después (0 = el mismo día de la alerta);
- confianza del foco al menos `confianza_minima` (nominal por defecto).

El resultado es una indicación, no una atribución: un foco cercano no prueba que el fuego
causara la perturbación (puede ser una quema agrícola vecina), y la falta de foco no prueba
lo contrario (nubes, humo o un fuego pequeño o de sotobosque que el satélite no detectó).
"""

from __future__ import annotations

import json
import logging
import math
import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

log = logging.getLogger(__name__)

FAMILIES = ("viirs", "modis", "sentinel3", "goes")
DEFAULT_RADII_M = {"viirs": 500, "modis": 1000, "sentinel3": 1000, "goes": 0}
FAMILY_LABEL = {"viirs": "VIIRS", "modis": "MODIS", "sentinel3": "Sentinel-3", "goes": "GOES-19"}
CONF_RANK = {"low": 0, "nominal": 1, "high": 2}
MAX_RADIUS_M = 5000
_DAY_FILE = re.compile(r"^(\d{4}-\d{2}-\d{2})\.json$")
_EARTH_M = 6371008.8


def family_of(product: Any) -> str | None:
    p = str(product or "").upper()
    if p.startswith("VIIRS"):
        return "viirs"
    if p.startswith("MODIS"):
        return "modis"
    if p.startswith("S3_SLSTR"):
        return "sentinel3"
    if p.startswith("GOES"):
        return "goes"
    return None


def distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * _EARTH_M * math.asin(min(1.0, math.sqrt(a)))


def _tz(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _parse_when(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _as_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if not value:
        return None
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


def parse_config(raw: Any) -> dict[str, Any]:
    """Sección `cruce_fuego` de config.yaml -> opciones validadas (ValueError si no valen)."""
    cfg = raw if isinstance(raw, dict) else {}
    out: dict[str, Any] = {"activar": True, "dias_antes": 30, "dias_despues": 0,
                           "confianza_minima": "nominal", "radios_m": dict(DEFAULT_RADII_M)}
    if "activar" in cfg:
        if not isinstance(cfg["activar"], bool):
            raise ValueError("cruce_fuego.activar debe ser true o false")
        out["activar"] = cfg["activar"]
    for key, lo, hi in (("dias_antes", 1, 90), ("dias_despues", 0, 7)):
        if key in cfg:
            v = cfg[key]
            if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
                raise ValueError(f"cruce_fuego.{key} debe ser un número entero entre {lo} y {hi}")
            out[key] = v
    if "confianza_minima" in cfg:
        c = str(cfg["confianza_minima"]).lower()
        if c not in CONF_RANK:
            raise ValueError("cruce_fuego.confianza_minima debe ser low, nominal o high")
        out["confianza_minima"] = c
    radios = cfg.get("radios_m")
    if radios is not None:
        if not isinstance(radios, dict):
            raise ValueError("cruce_fuego.radios_m debe ser una lista de familia: metros")
        for k, v in radios.items():
            if k not in FAMILIES:
                raise ValueError(f"cruce_fuego.radios_m: familia desconocida {k!r} (use {', '.join(FAMILIES)})")
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= MAX_RADIUS_M:
                raise ValueError(f"cruce_fuego.radios_m.{k} debe estar entre 0 y {MAX_RADIUS_M} m")
            out["radios_m"][k] = int(v)
    if not any(out["radios_m"].values()):
        raise ValueError("cruce_fuego.radios_m: al menos una familia necesita un radio mayor que 0")
    return out


@dataclass
class Detection:
    lat: float
    lon: float
    when: datetime | None
    day: date
    family: str
    product: str


@dataclass
class FireMatch:
    """Focos de calor previos cerca de un punto."""

    detecciones: list[Detection] = field(default_factory=list)
    dist_min_m: float | None = None

    @property
    def n(self) -> int:
        return len(self.detecciones)

    def summary(self) -> dict[str, Any]:
        days = sorted(d.day for d in self.detecciones)
        fams = sorted({d.family for d in self.detecciones}, key=FAMILIES.index)
        return {
            "detecciones": self.n,
            "primera": days[0].isoformat() if days else None,
            "ultima": days[-1].isoformat() if days else None,
            "sensores": [FAMILY_LABEL[f] for f in fams],
            "dist_min_m": round(self.dist_min_m) if self.dist_min_m is not None else None,
        }


class FireIndex:
    """Índice espacial de detecciones de focos de calor por día local."""

    def __init__(self, options: dict[str, Any], tz_name: str = "UTC") -> None:
        self.opt = options
        self.tz = _tz(tz_name)
        self.radii = {k: float(v) for k, v in options["radios_m"].items() if v and v > 0}
        self.max_radius = max(self.radii.values()) if self.radii else 0.0
        self.min_rank = CONF_RANK[options["confianza_minima"]]
        # Celdas de ~1,1 km en latitud; en longitud se amplía la búsqueda según la latitud.
        self.cell_deg = 0.01
        self._cells: dict[tuple[int, int], list[Detection]] = {}
        self._keys: set[tuple[str, str, float, float]] = set()
        self.desde: date | None = None  # primer día local cubierto por el historial
        self.n = 0
        self.ignored = {"familia": 0, "confianza": 0, "sin_fecha": 0}

    # -- carga ---------------------------------------------------------------
    def add_point(self, p: dict[str, Any], day: date | None = None) -> bool:
        fam = family_of(p.get("producto"))
        if fam is None or fam not in self.radii:
            self.ignored["familia"] += 1
            return False
        conf = p.get("conf")
        if conf in CONF_RANK and CONF_RANK[conf] < self.min_rank:
            self.ignored["confianza"] += 1
            return False
        when = _parse_when(p.get("fecha"))
        if day is None:
            if when is None:
                self.ignored["sin_fecha"] += 1
                return False
            day = when.astimezone(self.tz).date()
        try:
            lat, lon = float(p["lat"]), float(p["lon"])
        except (KeyError, TypeError, ValueError):
            return False
        key = (str(p.get("producto")), str(p.get("fecha")), round(lat, 4), round(lon, 4))
        if key in self._keys:
            return False
        self._keys.add(key)
        d = Detection(lat, lon, when, day, fam, str(p.get("producto")))
        self._cells.setdefault(self._cell(lat, lon), []).append(d)
        self.n += 1
        return True

    def load_history(self, history_dir: Path | None, oldest: date | None = None) -> int:
        """Lee los días del historial (más recientes que `oldest`). Devuelve los días leídos."""
        if history_dir is None or not history_dir.is_dir():
            return 0
        days = 0
        for f in sorted(history_dir.iterdir()):
            m = _DAY_FILE.match(f.name)
            if not m:
                continue
            try:
                day = date.fromisoformat(m.group(1))
            except ValueError:
                continue
            if oldest is not None and day < oldest:
                continue
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.warning("Cruce con fuego: no se pudo leer %s (%s)", f.name, exc)
                continue
            points = ((data or {}).get("incendios") or {}).get("puntos") or []
            for p in points:
                if isinstance(p, dict):
                    self.add_point(p, day)
            days += 1
            if self.desde is None or day < self.desde:
                self.desde = day
        return days

    def add_events(self, events: Iterable[Any]) -> None:
        """Detecciones actuales (Event de las fuentes de incendio)."""
        for e in events:
            when = e.when
            self.add_point({
                "lat": e.lat, "lon": e.lon, "producto": (e.attrs or {}).get("product"),
                "conf": e.confidence, "fecha": when.isoformat() if when else None,
            })
            if when is not None:
                day = _parse_when(when).astimezone(self.tz).date()
                if self.desde is None or day < self.desde:
                    self.desde = day

    # -- consulta --------------------------------------------------------------
    def _cell(self, lat: float, lon: float) -> tuple[int, int]:
        return (math.floor(lat / self.cell_deg), math.floor(lon / self.cell_deg))

    def window(self, alert_day: date) -> tuple[date, date]:
        return (alert_day - timedelta(days=self.opt["dias_antes"]),
                alert_day + timedelta(days=self.opt["dias_despues"]))

    def coverage(self, alert_day: date) -> str:
        """completa | parcial | sin_datos: si el historial cubre la ventana de la alerta."""
        if self.desde is None:
            return "sin_datos"
        start, _ = self.window(alert_day)
        return "completa" if self.desde <= start else "parcial"

    def near(self, lat: float, lon: float, alert_day: Any) -> FireMatch | None:
        """Focos previos a la alerta dentro del radio de su sensor (None si no hay ninguno)."""
        day = _as_date(alert_day)
        if day is None or not self._cells or self.max_radius <= 0:
            return None
        start, end = self.window(day)
        # 111 000 m por grado: algo menos que el valor real, así el recuadro de búsqueda sobra.
        dlat = self.max_radius / 111_000.0
        dlon = self.max_radius / (111_000.0 * max(0.05, math.cos(math.radians(lat))))
        c0 = self._cell(lat - dlat, lon - dlon)
        c1 = self._cell(lat + dlat, lon + dlon)
        match = FireMatch()
        for ci in range(c0[0], c1[0] + 1):
            for cj in range(c0[1], c1[1] + 1):
                for d in self._cells.get((ci, cj), ()):
                    if not start <= d.day <= end:
                        continue
                    dist = distance_m(lat, lon, d.lat, d.lon)
                    if dist <= self.radii[d.family]:
                        match.detecciones.append(d)
                        if match.dist_min_m is None or dist < match.dist_min_m:
                            match.dist_min_m = dist
        return match if match.detecciones else None


def build_index(options: dict[str, Any], tz_name: str, history_dir: Path | None,
                current: Iterable[Any] = (), today: date | None = None) -> FireIndex:
    """Índice con el historial (los días que puede necesitar el cruce) y los focos actuales."""
    idx = FireIndex(options, tz_name)
    oldest = None
    if today is not None:
        # Alertas de GFW de hasta 180 días (dias_revision) más la ventana del cruce.
        oldest = today - timedelta(days=180 + options["dias_antes"])
    idx.load_history(history_dir, oldest)
    idx.add_events(current)
    return idx


def annotate_deforestation(de: dict[str, Any], idx: FireIndex) -> dict[str, Any]:
    """Añade el cruce a deforestacion (payload del mapa): `fuego` en cada píxel (distancia en m
    al foco previo más cercano, o None) y en cada zona (resumen o None), y el resumen general
    `cruce_fuego`. Devuelve ese resumen."""
    zonas = {z["id"]: z for z in de.get("zonas") or []}
    per_zone: dict[int, FireMatch] = {}
    px_zone: dict[int, int] = {}
    partial = 0
    for p in de.get("puntos") or []:
        m = idx.near(p["lat"], p["lon"], p.get("fecha"))
        day = _as_date(p.get("fecha"))
        if day is not None and idx.coverage(day) != "completa":
            partial += 1
        if m is None:
            p["fuego"] = None
            continue
        p["fuego"] = round(m.dist_min_m)
        z = p.get("zona")
        px_zone[z] = px_zone.get(z, 0) + 1
        agg = per_zone.setdefault(z, FireMatch())
        seen = {id(d) for d in agg.detecciones}
        agg.detecciones.extend(d for d in m.detecciones if id(d) not in seen)
        if agg.dist_min_m is None or m.dist_min_m < agg.dist_min_m:
            agg.dist_min_m = m.dist_min_m
    for zid, z in zonas.items():
        agg = per_zone.get(zid)
        z["fuego"] = dict(agg.summary(), pixeles=px_zone[zid]) if agg is not None else None
    return {
        "activo": True,
        "dias_antes": idx.opt["dias_antes"],
        "dias_despues": idx.opt["dias_despues"],
        "confianza_minima": idx.opt["confianza_minima"],
        "radios_m": {FAMILY_LABEL[k]: v for k, v in idx.opt["radios_m"].items()},
        "historial_desde": idx.desde.isoformat() if idx.desde else None,
        "detecciones_indexadas": idx.n,
        "zonas_con_fuego": sum(1 for z in zonas.values() if z.get("fuego")),
        "pixeles_con_fuego": sum(px_zone.values()),
        "pixeles_cobertura_parcial": partial,
    }


def _join(items: list[str]) -> str:
    return items[0] if len(items) == 1 else ", ".join(items[:-1]) + " y " + items[-1]


def fire_line(match: FireMatch, fmt_day, pixels: int | None = None) -> str:
    """Texto para un aviso: «🔥 Focos de calor previos a 320 m: 3 detecciones VIIRS
    (2026-12-02 al 2026-12-05). Probable perturbación por fuego.». Con `pixels`, cuántos
    píxeles de la zona tienen un foco cerca (cuando no son todos)."""
    s = match.summary()
    first, last = _as_date(s["primera"]), _as_date(s["ultima"])
    when = fmt_day(first) if first == last else f"{fmt_day(first)} al {fmt_day(last)}"
    det = "detección" if s["detecciones"] == 1 else "detecciones"
    where = f", junto a {pixels} píxel{'es' if pixels != 1 else ''} de la zona" if pixels else ""
    return (f"🔥 Focos de calor previos a {s['dist_min_m']} m: {s['detecciones']} {det} "
            f"{_join(s['sensores'])} ({when}){where}. Probable perturbación por fuego.")
