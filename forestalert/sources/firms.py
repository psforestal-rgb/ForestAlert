"""NASA FIRMS: focos de calor / incendios activos casi en tiempo real.

Con MAP_KEY (gratuita, https://firms.modaps.eosdis.nasa.gov/api/map_key/) se usa
la API de área:
  /api/area/csv/{MAP_KEY}/{SOURCE}/{oeste,sur,este,norte}/{DAY_RANGE}

Sin MAP_KEY se usan los CSV globales públicos de las últimas 24 h y se filtran
localmente (descarga mayor, pero sin registro).
"""

from __future__ import annotations

import csv
import io
import logging
from datetime import datetime, timezone
from typing import Any

from ..geo import Area, haversine_km
from ..http import Http
from ..models import Event

log = logging.getLogger(__name__)

API_BASE = "https://firms.modaps.eosdis.nasa.gov"

DEFAULT_PRODUCTS = ["VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "MODIS_NRT"]

# CSV globales de 24 h (sin clave). Se usan solo si no hay MAP_KEY.
PUBLIC_24H = {
    "MODIS_NRT": f"{API_BASE}/data/active_fire/modis-c6.1/csv/MODIS_C6_1_Global_24h.csv",
    "VIIRS_SNPP_NRT": f"{API_BASE}/data/active_fire/suomi-npp-viirs-c2/csv/SUOMI_VIIRS_C2_Global_24h.csv",
    "VIIRS_NOAA20_NRT": f"{API_BASE}/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_Global_24h.csv",
    "VIIRS_NOAA21_NRT": f"{API_BASE}/data/active_fire/noaa-21-viirs-c2/csv/J2_VIIRS_C2_Global_24h.csv",
}

CONF_RANK = {"low": 0, "nominal": 1, "high": 2}
_VIIRS_CONF = {"l": "low", "low": "low", "n": "nominal", "nominal": "nominal", "h": "high", "high": "high"}


def normalize_confidence(raw: str | None) -> str | None:
    """VIIRS usa l/n/h; MODIS usa 0-100 (bajo <30, nominal 30-79, alto >=80)."""
    if raw is None:
        return None
    v = str(raw).strip().lower()
    if not v:
        return None
    if v in _VIIRS_CONF:
        return _VIIRS_CONF[v]
    try:
        num = float(v)
    except ValueError:
        return None
    if num < 30:
        return "low"
    if num < 80:
        return "nominal"
    return "high"


def _parse_when(acq_date: str, acq_time: str) -> datetime | None:
    try:
        t = str(acq_time).strip().zfill(4)
        return datetime.strptime(f"{acq_date.strip()} {t}", "%Y-%m-%d %H%M").replace(tzinfo=timezone.utc)
    except (ValueError, AttributeError):
        return None


def _float(row: dict[str, str], *names: str) -> float | None:
    for n in names:
        v = row.get(n)
        if v not in (None, ""):
            try:
                return float(v)
            except ValueError:
                continue
    return None


def parse_csv(text: str, product: str) -> list[Event]:
    """Convierte el CSV de FIRMS en eventos. Lanza ValueError si no es CSV."""
    stripped = text.lstrip()
    if not stripped:
        return []
    first_line = stripped.splitlines()[0].lower()
    if "latitude" not in first_line or "longitude" not in first_line:
        # FIRMS devuelve errores como texto plano (p. ej. "Invalid MAP_KEY.")
        raise ValueError(f"Respuesta de FIRMS no reconocida para {product}: {stripped[:200]!r}")
    events: list[Event] = []
    for row in csv.DictReader(io.StringIO(stripped)):
        lat = _float(row, "latitude")
        lon = _float(row, "longitude")
        if lat is None or lon is None:
            continue
        acq_date = row.get("acq_date", "")
        acq_time = row.get("acq_time", "")
        conf = normalize_confidence(row.get("confidence"))
        events.append(
            Event(
                kind="fire",
                source=f"FIRMS {product}",
                key=f"firms:{product}:{lat:.4f}:{lon:.4f}:{acq_date}:{str(acq_time).zfill(4)}",
                lat=lat,
                lon=lon,
                when=_parse_when(acq_date, acq_time),
                confidence=conf,
                attrs={
                    "frp": _float(row, "frp"),
                    "brightness": _float(row, "bright_ti4", "brightness"),
                    "satellite": row.get("satellite"),
                    "instrument": row.get("instrument"),
                    "daynight": row.get("daynight"),
                    "product": product,
                },
            )
        )
    return events


class FirmsSource:
    name = "firms"

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.map_key = (cfg.get("map_key") or "").strip()
        self.products = [str(p) for p in (cfg.get("products") or DEFAULT_PRODUCTS)]
        self.day_range = min(10, max(1, int(cfg.get("day_range", 2))))
        self.min_conf = str(cfg.get("min_confidence", "nominal")).lower()
        if self.min_conf not in CONF_RANK:
            raise ValueError("firms.min_confidence debe ser low, nominal o high")
        self.min_frp = float(cfg.get("min_frp", 0) or 0)
        self.exclude = []
        for item in cfg.get("exclude_points") or []:
            lat, lon, radius = (float(x) for x in item)
            self.exclude.append((lat, lon, radius))
        self._public_cache: dict[str, list[Event]] = {}
        if not self.map_key:
            unknown = [p for p in self.products if p not in PUBLIC_24H]
            if unknown:
                raise ValueError(f"Sin MAP_KEY solo se admiten {sorted(PUBLIC_24H)}; sobran {unknown}")
            log.warning("FIRMS sin MAP_KEY: se usarán los CSV globales de 24 h (descarga grande)")

    def begin_run(self) -> None:
        # El CSV global de 24 h se descarga una vez por ejecución (no entre ciclos).
        self._public_cache.clear()

    def check_key(self) -> dict[str, Any]:
        if not self.map_key:
            return {"map_key": "no configurada"}
        r = self.http.get(f"{API_BASE}/mapserver/mapkey_status/", params={"MAP_KEY": self.map_key})
        r.raise_for_status()
        try:
            return r.json()
        except ValueError:
            return {"respuesta": r.text[:300]}

    def _fetch_area(self, area: Area, product: str) -> list[Event]:
        w, s, e, n = area.bbox
        url = f"{API_BASE}/api/area/csv/{self.map_key}/{product}/{w},{s},{e},{n}/{self.day_range}"
        r = self.http.get(url)
        if r.status_code != 200:
            raise RuntimeError(f"FIRMS {product}: HTTP {r.status_code}: {r.text[:200]!r}")
        return parse_csv(r.text, product)

    def _fetch_public(self, product: str) -> list[Event]:
        if product not in self._public_cache:
            r = self.http.get(PUBLIC_24H[product])
            if r.status_code != 200:
                raise RuntimeError(f"FIRMS público {product}: HTTP {r.status_code}")
            events = parse_csv(r.text, product)
            if not events:
                # Un archivo GLOBAL de 24 h vacío indica que el producto no está publicando
                # (satélite o procesamiento detenido), no que no haya fuegos.
                log.warning("FIRMS %s: el archivo global de 24 h no contiene detecciones; producto sin datos", product)
            self._public_cache[product] = events
        return self._public_cache[product]

    def _keep(self, ev: Event, area: Area) -> bool:
        if not area.contains(ev.lat, ev.lon):
            return False
        if ev.confidence is not None and CONF_RANK[ev.confidence] < CONF_RANK[self.min_conf]:
            return False
        frp = ev.attrs.get("frp")
        if self.min_frp > 0 and (frp is None or frp < self.min_frp):
            return False
        for lat, lon, radius in self.exclude:
            if haversine_km(ev.lat, ev.lon, lat, lon) <= radius:
                return False
        return True

    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        events: list[Event] = []
        errors: list[str] = []
        for product in self.products:
            try:
                raw = self._fetch_area(area, product) if self.map_key else self._fetch_public(product)
            except Exception as exc:  # noqa: BLE001 - se informa y se sigue con el resto
                log.error("FIRMS %s (%s): %s", product, area.id, exc)
                errors.append(f"FIRMS {product}: {exc}")
                continue
            events.extend(ev for ev in raw if self._keep(ev, area))
        return events, errors
