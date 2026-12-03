"""NASA FIRMS: focos de calor / incendios activos casi en tiempo real.

Con MAP_KEY (gratuita, https://firms.modaps.eosdis.nasa.gov/api/map_key/) se usa
la API de área:
  /api/area/csv/{MAP_KEY}/{SOURCE}/{oeste,sur,este,norte}/{DAY_RANGE}

Sin MAP_KEY se usan los CSV globales públicos (últimas 24 h, 48 h o 7 días) y
se filtran localmente (descarga mayor, pero sin registro). En cada ejecución se
descarga como mucho un archivo por producto: si ya se descargó uno que cubre
más días (p. ej. el de 7 días para el mapa), los demás periodos se obtienen de
él filtrando por la hora de adquisición.
"""

from __future__ import annotations

import csv
import io
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from ..geo import Area, haversine_km
from ..http import Http
from ..models import Event

log = logging.getLogger(__name__)

API_BASE = "https://firms.modaps.eosdis.nasa.gov"

DEFAULT_PRODUCTS = ["VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "MODIS_NRT"]

# CSV globales públicos (sin clave). Se usan solo si no hay MAP_KEY.
_PUBLIC_FILES = {
    "MODIS_NRT": ("modis-c6.1", "MODIS_C6_1_Global"),
    "VIIRS_SNPP_NRT": ("suomi-npp-viirs-c2", "SUOMI_VIIRS_C2_Global"),
    "VIIRS_NOAA20_NRT": ("noaa-20-viirs-c2", "J1_VIIRS_C2_Global"),
    "VIIRS_NOAA21_NRT": ("noaa-21-viirs-c2", "J2_VIIRS_C2_Global"),
}
PUBLIC_WINDOWS = ((1, "24h"), (2, "48h"), (7, "7d"))  # (días que cubre, sufijo del archivo)
MAX_PUBLIC_DAYS = 7


def public_url(product: str, window: str) -> str:
    folder, prefix = _PUBLIC_FILES[product]
    return f"{API_BASE}/data/active_fire/{folder}/csv/{prefix}_{window}.csv"


PUBLIC_24H = {p: public_url(p, "24h") for p in _PUBLIC_FILES}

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


def parse_csv(text: str, product: str, bbox: tuple[float, float, float, float] | None = None) -> list[Event]:
    """Convierte el CSV de FIRMS en eventos. Lanza ValueError si no es CSV.

    Con `bbox` (oeste, sur, este, norte) se descartan al leer los puntos de fuera:
    los CSV globales tienen cientos de miles de filas y cargarlas todas agota la memoria.
    """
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
        if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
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

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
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
        self._now = now
        # Región de interés (bbox) para recortar los CSV globales al leerlos; la fija App.
        self.region: tuple[float, float, float, float] | None = None
        # Caché por ejecución: CSV públicos por (producto, días del archivo) y
        # consultas de la API por (producto, bbox, días).
        self._public_cache: dict[tuple[str, int], list[Event]] = {}
        self._api_cache: dict[tuple[str, tuple[float, ...], int], list[Event]] = {}
        if not self.map_key:
            unknown = [p for p in self.products if p not in _PUBLIC_FILES]
            if unknown:
                raise ValueError(f"Sin MAP_KEY solo se admiten {sorted(_PUBLIC_FILES)}; sobran {unknown}")
            if self.day_range > MAX_PUBLIC_DAYS:
                log.warning("FIRMS sin MAP_KEY: day_range %d > %d; se usan %d días", self.day_range,
                            MAX_PUBLIC_DAYS, MAX_PUBLIC_DAYS)
                self.day_range = MAX_PUBLIC_DAYS
            log.warning("FIRMS sin MAP_KEY: se usarán los CSV globales públicos (descarga grande)")

    @property
    def mode(self) -> str:
        return "API de área (MAP_KEY)" if self.map_key else "CSV globales públicos (sin MAP_KEY)"

    def set_region(self, bbox: tuple[float, float, float, float] | None) -> None:
        """Limita los CSV globales públicos a este bbox (no afecta a la API con MAP_KEY)."""
        self.region = tuple(float(v) for v in bbox) if bbox else None
        self._public_cache.clear()

    def begin_run(self) -> None:
        # Los CSV y las consultas se descargan una vez por ejecución (no entre ciclos).
        self._public_cache.clear()
        self._api_cache.clear()

    def check_key(self) -> dict[str, Any]:
        if not self.map_key:
            return {"map_key": "no configurada"}
        r = self.http.get(f"{API_BASE}/mapserver/mapkey_status/", params={"MAP_KEY": self.map_key})
        r.raise_for_status()
        try:
            return r.json()
        except ValueError:
            return {"respuesta": r.text[:300]}

    def _fetch_bbox(self, bbox: tuple[float, float, float, float], product: str, days: int) -> list[Event]:
        key = (product, tuple(bbox), days)
        if key not in self._api_cache:
            w, s, e, n = bbox
            url = f"{API_BASE}/api/area/csv/{self.map_key}/{product}/{w},{s},{e},{n}/{days}"
            r = self.http.get(url)
            if r.status_code != 200:
                raise RuntimeError(f"FIRMS {product}: HTTP {r.status_code}: {r.text[:200]!r}")
            self._api_cache[key] = parse_csv(r.text, product)
        return self._api_cache[key]

    def _fetch_area(self, area: Area, product: str) -> list[Event]:
        return self._fetch_bbox(area.bbox, product, self.day_range)

    def _fetch_public(self, product: str, days: int | None = None) -> list[Event]:
        """Detecciones del CSV global que cubren `days` días (por defecto day_range)."""
        days = min(MAX_PUBLIC_DAYS, max(1, int(days or self.day_range)))
        # ¿Hay ya en caché un archivo que cubra el periodo? Se usa el más pequeño.
        cached = sorted(wd for (p, wd) in self._public_cache if p == product and wd >= days)
        if cached:
            wd = cached[0]
            events = self._public_cache[(product, wd)]
            if wd == days:
                return events
            # Archivo más largo: se recorta por hora de adquisición.
            now = self._now or datetime.now(timezone.utc)
            since = now - timedelta(days=days)
            return [e for e in events if e.when is None or e.when >= since]
        wd, suffix = next((d, sfx) for d, sfx in PUBLIC_WINDOWS if d >= days)
        r = self.http.get(public_url(product, suffix))
        if r.status_code != 200:
            raise RuntimeError(f"FIRMS público {product} ({suffix}): HTTP {r.status_code}")
        text = r.text
        del r
        # Vacío = solo la cabecera (o nada). Se comprueba sin partir el texto en líneas.
        global_empty = text.strip().count("\n") == 0
        events = parse_csv(text, product, self.region)
        del text
        if global_empty:
            # Un archivo GLOBAL vacío indica que el producto no está publicando
            # (satélite o procesamiento detenido), no que no haya fuegos.
            log.warning("FIRMS %s: el archivo global (%s) no contiene detecciones; producto sin datos", product, suffix)
        self._public_cache[(product, wd)] = events
        if wd == days:
            return events
        return self._fetch_public(product, days)

    def _excluded(self, ev: Event) -> bool:
        return any(haversine_km(ev.lat, ev.lon, lat, lon) <= radius for lat, lon, radius in self.exclude)

    def _keep(self, ev: Event, area: Area) -> bool:
        if not area.contains(ev.lat, ev.lon):
            return False
        if ev.confidence is not None and CONF_RANK[ev.confidence] < CONF_RANK[self.min_conf]:
            return False
        frp = ev.attrs.get("frp")
        if self.min_frp > 0 and (frp is None or frp < self.min_frp):
            return False
        return not self._excluded(ev)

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

    def fetch_window(self, bbox: tuple[float, float, float, float], days: int) -> tuple[list[Event], list[str]]:
        """Todas las detecciones de `days` días dentro del bbox (para el mapa).

        No aplica los filtros de aviso (confianza, FRP): el mapa los aplica en
        pantalla. Sí descarta los puntos de exclude_points (fuentes fijas).
        """
        days = max(1, min(MAX_PUBLIC_DAYS if not self.map_key else 10, int(days)))
        w, s, e, n = bbox
        events: list[Event] = []
        errors: list[str] = []
        for product in self.products:
            try:
                raw = self._fetch_bbox(bbox, product, days) if self.map_key else self._fetch_public(product, days)
            except Exception as exc:  # noqa: BLE001
                log.error("FIRMS %s (mapa): %s", product, exc)
                errors.append(f"FIRMS {product}: {exc}")
                continue
            events.extend(
                ev for ev in raw if w <= ev.lon <= e and s <= ev.lat <= n and not self._excluded(ev)
            )
        return events, errors
