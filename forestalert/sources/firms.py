"""NASA FIRMS: focos de calor / incendios activos casi en tiempo real.

Con MAP_KEY (gratuita, https://firms.modaps.eosdis.nasa.gov/api/map_key/) se usa
la API de área:
  /api/area/csv/{MAP_KEY}/{SOURCE}/{oeste,sur,este,norte}/{DAY_RANGE}

Sin MAP_KEY se usan los CSV globales públicos (últimas 24 h, 48 h o 7 días) y
se filtran localmente (descarga mayor, pero sin registro). En cada ejecución se
descarga como mucho un archivo por producto: si ya se descargó uno que cubre
más días (p. ej. el de 7 días para el mapa), los demás periodos se obtienen de
él filtrando por la hora de adquisición.

Frescura de cada satélite (para no confundir "no hay focos" con "el satélite no
está publicando"):
- Sin MAP_KEY: la hora de adquisición más reciente de todo el archivo global.
- Con MAP_KEY: la fecha más reciente que publica el servicio de disponibilidad
  de datos (/api/data_availability/csv/MAP_KEY/ALL), una consulta por ejecución.
Un producto se da por atrasado si su último dato global tiene más de stale_hours
horas (12 por defecto) o si su última fecha disponible es anterior a ayer (UTC).
"""

from __future__ import annotations

import csv
import io
import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any

from ..geo import Area, haversine_km
from ..http import Http
from ..models import Event

log = logging.getLogger(__name__)

API_BASE = "https://firms.modaps.eosdis.nasa.gov"

DEFAULT_PRODUCTS = ["VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "MODIS_NRT"]

# Productos que FIRMS dejó de publicar: se descartan aunque estén en config.yaml, porque un
# producto que ya no existe saldría siempre «sin datos recientes» y taparía los avisos reales.
RETIRED_PRODUCTS = {
    "VIIRS_SNPP_NRT": "Suomi NPP: FIRMS dejó de publicar sus datos el 2 de noviembre de 2026",
}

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


def parse_csv(
    text: str,
    product: str,
    bbox: tuple[float, float, float, float] | None = None,
    stats: dict[str, Any] | None = None,
) -> list[Event]:
    """Convierte el CSV de FIRMS en eventos. Lanza ValueError si no es CSV.

    Con `bbox` (oeste, sur, este, norte) se descartan al leer los puntos de fuera:
    los CSV globales tienen cientos de miles de filas y cargarlas todas agota la memoria.
    Con `stats` se guarda en stats["ultima"] la adquisición más reciente de todo el
    archivo (también de los puntos fuera del bbox): sirve para saber si el producto publica.
    """
    stripped = text.lstrip()
    if not stripped:
        return []
    first_line = stripped.splitlines()[0].lower()
    if "latitude" not in first_line or "longitude" not in first_line:
        # FIRMS devuelve errores como texto plano (p. ej. "Invalid MAP_KEY.")
        raise ValueError(f"Respuesta de FIRMS no reconocida para {product}: {stripped[:200]!r}")
    events: list[Event] = []
    latest_key = ""  # "AAAA-MM-DD HHMM": se compara como texto, sin convertir cada fila
    for row in csv.DictReader(io.StringIO(stripped)):
        acq_date = row.get("acq_date", "") or ""
        acq_time = row.get("acq_time", "") or ""
        if stats is not None:
            k = f"{acq_date.strip()} {str(acq_time).strip().zfill(4)}"
            if k > latest_key:
                latest_key = k
        lat = _float(row, "latitude")
        lon = _float(row, "longitude")
        if lat is None or lon is None:
            continue
        if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            continue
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
    if stats is not None and latest_key:
        d, _, t = latest_key.partition(" ")
        stats["ultima"] = _parse_when(d, t)
    return events


def parse_availability(text: str) -> dict[str, date]:
    """Última fecha disponible por producto del servicio data_availability de FIRMS.

    Admite las dos formas documentadas por terceros: una fila por producto con
    min_date/max_date, o una fila por fecha y producto (con columnas sp/nrt).
    Lanza ValueError si la respuesta no es un CSV reconocible.
    """
    stripped = text.strip()
    if not stripped:
        raise ValueError("respuesta vacía")
    reader = csv.DictReader(io.StringIO(stripped))
    cols = [c.strip().lower() for c in (reader.fieldnames or [])]
    if not cols or ("max_date" not in cols and "date" not in cols):
        raise ValueError(f"formato no reconocido: {stripped[:120]!r}")
    out: dict[str, date] = {}
    for raw in reader:
        row = {str(k).strip().lower(): (v or "").strip() for k, v in raw.items() if k is not None}
        pid = row.get("data_id") or row.get("sensor") or row.get(cols[0], "")
        if not pid:
            continue
        value = row.get("max_date") or row.get("date") or ""
        if "nrt" in row and "max_date" not in row and row["nrt"].lower() not in {"true", "1", "yes", "t"}:
            continue
        try:
            d = date.fromisoformat(value[:10])
        except ValueError:
            continue
        if pid not in out or d > out[pid]:
            out[pid] = d
    if not out:
        raise ValueError(f"sin fechas reconocibles: {stripped[:120]!r}")
    return out


class FirmsSource:
    name = "firms"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.map_key = (cfg.get("map_key") or "").strip()
        configured = [str(p) for p in (cfg.get("products") or DEFAULT_PRODUCTS)]
        self.retired = [p for p in configured if p in RETIRED_PRODUCTS]
        for p in self.retired:
            log.warning("FIRMS %s retirado (%s): se omite; quítelo de config.yaml", p, RETIRED_PRODUCTS[p])
        self.products = [p for p in configured if p not in RETIRED_PRODUCTS]
        if not self.products:
            raise ValueError("firms.products: ninguno de los productos configurados sigue activo en FIRMS")
        self.day_range = min(10, max(1, int(cfg.get("day_range", 2))))
        self.min_conf = str(cfg.get("min_confidence", "nominal")).lower()
        if self.min_conf not in CONF_RANK:
            raise ValueError("firms.min_confidence debe ser low, nominal o high")
        self.min_frp = float(cfg.get("min_frp", 0) or 0)
        self.stale_hours = float(cfg.get("stale_hours", 12))
        if not (1 <= self.stale_hours <= 240):
            raise ValueError("firms.stale_hours debe estar entre 1 y 240")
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
        # Frescura por ejecución: última adquisición global (sin clave) y disponibilidad (con clave).
        self._latest: dict[str, datetime] = {}
        self._availability: dict[str, date] | None = None
        self._availability_error: str | None = None
        self._availability_loaded = False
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
        self._latest.clear()
        self._availability = None
        self._availability_error = None
        self._availability_loaded = False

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
        stats: dict[str, Any] = {}
        events = parse_csv(text, product, self.region, stats)
        del text
        last = stats.get("ultima")
        if last is not None and (product not in self._latest or last > self._latest[product]):
            self._latest[product] = last
        if global_empty:
            # Un archivo GLOBAL vacío indica que el producto no está publicando
            # (satélite o procesamiento detenido), no que no haya fuegos.
            log.warning("FIRMS %s: el archivo global (%s) no contiene detecciones; producto sin datos", product, suffix)
        self._public_cache[(product, wd)] = events
        if wd == days:
            return events
        return self._fetch_public(product, days)

    # ---------------------------------------------------------- frescura
    def _load_availability(self) -> None:
        if self._availability_loaded:
            return
        self._availability_loaded = True
        try:
            r = self.http.get(f"{API_BASE}/api/data_availability/csv/{self.map_key}/ALL")
            if r.status_code != 200:
                raise RuntimeError(f"HTTP {r.status_code}: {r.text[:120]!r}")
            self._availability = parse_availability(r.text)
        except Exception as exc:  # noqa: BLE001 - la frescura es informativa
            self._availability_error = f"FIRMS disponibilidad: {exc}"
            log.warning("%s", self._availability_error)

    def freshness(self) -> dict[str, dict[str, Any]]:
        """Estado de publicación de cada producto (ok / atrasado / desconocido).

        Sin MAP_KEY usa la última adquisición de los archivos globales descargados en
        esta ejecución; con MAP_KEY, la fecha más reciente del servicio de disponibilidad.
        """
        now = self._now or datetime.now(timezone.utc)
        out: dict[str, dict[str, Any]] = {}
        if self.map_key:
            self._load_availability()
        for product in self.products:
            info: dict[str, Any] = {"estado": "desconocido", "ultimo": None, "tipo": None, "detalle": None}
            if not self.map_key:
                last = self._latest.get(product)
                if last is not None:
                    age_h = (now - last).total_seconds() / 3600
                    info.update(
                        tipo="hora",
                        ultimo=last.isoformat(timespec="minutes").replace("+00:00", "Z"),
                        estado="atrasado" if age_h > self.stale_hours else "ok",
                        detalle=f"último dato global hace {age_h:.1f} h",
                    )
                elif any(p == product for p, _ in self._public_cache):
                    info.update(estado="atrasado", detalle="el archivo global no tiene detecciones")
            else:
                last_day = (self._availability or {}).get(product)
                if last_day is not None:
                    lag = (now.date() - last_day).days
                    info.update(
                        tipo="fecha",
                        ultimo=last_day.isoformat(),
                        estado="atrasado" if lag >= 2 else "ok",
                        detalle=f"datos hasta {last_day.isoformat()} (UTC)",
                    )
                elif self._availability_error:
                    info["detalle"] = self._availability_error
                elif self._availability is not None:
                    info["detalle"] = "el servicio de disponibilidad no lista este producto"
            out[product] = info
        return out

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
