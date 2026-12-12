"""NOAA GOES-19 ABI: focos de calor cada 10 minutos (producto FDC de disco completo).

GOES-19 es el satélite geoestacionario GOES-Este (75,2° O) desde el 7 de abril de 2025. Su
producto de nivel 2 «Fire/Hot Spot Characterization» de disco completo (ABI-L2-FDCF) se
publica cada 10 minutos, gratis y sin cuenta, en el repositorio público de NOAA en AWS
(bucket noaa-goes19, NOAA Open Data Dissemination). Cada archivo NetCDF-4 (unos 2 MB) trae la
rejilla fija del ABI (2 km en el nadir; unos 2,1 km en Costa Rica) con:
  Mask   categoría del píxel (fuego, nube, agua, sin fuego...)
  Power  potencia radiativa del fuego (FRP, MW), solo en la categoría «processed»
  Temp   temperatura del fuego (K) y Area (m²), también solo en «processed»
  DQF    indicador de calidad

Categorías de fuego (atributo flag_meanings del archivo y ReadMe de NOAA):
  10 processed (la más confiable; con FRP, temperatura y área)
  11 saturated (muy confiable; el sensor se saturó y no hay FRP)
  12 cloud contaminated (confiable, parcialmente tapado por nubes)
  13 high possibility · 14 medium possibility · 15 low possibility
  30-35 las mismas con «filtrado temporal» (fuego a ±1 píxel en las 12 h anteriores)
El ReadMe de madurez provisional de GOES-19 (5 de marzo de 2025) advierte que el filtrado
temporal no funciona como se diseñó y que esos píxeles deben tratarse igual que los demás
(30 = 10, etc.), y que la categoría «low possibility» trae muchas falsas alarmas. Por eso, por
defecto solo se guardan 10-13 y 30-33.

Control de falsas alarmas (persistencia). El mismo ReadMe documenta falsas alarmas por nubes de
agua aisladas, por heterogeneidad de la superficie (suelo desnudo junto a cultivos, lagos de
enfriamiento, zonas urbanas, costas) y por errores de corregistro entre las bandas 7 y 14. Las
detecciones de un solo barrido se guardan pero NO se avisan ni se publican: un píxel queda
«confirmado» cuando, en ese píxel o en uno vecino (±1 fila/columna), hay detecciones en al
menos `min_scans` barridos distintos dentro de `persistence_minutes`. Las falsas alarmas
recurrentes en un mismo lugar (fuentes fijas de calor) se excluyen con exclude_points.

Avisos y mapa:
- Mapa: cada detección de un episodio confirmado (un punto por barrido de 10 minutos).
- Avisos: un evento por píxel y episodio (detecciones del mismo píxel separadas por menos de
  `episode_gap_hours`), con la hora de la última detección, el número de barridos y la FRP
  máxima. Así un incendio que arde varias horas se avisa una vez por píxel, no cada hora.

Descargas. Las detecciones de la región (bbox de las áreas y del mapa) se guardan en
state/goes19.json (`retention_days`, 7 por defecto) junto con la lista de barridos ya leídos:
cada ejecución descarga solo los barridos nuevos de las últimas `lookback_hours` horas (12 por
defecto, hasta `max_files_per_run` archivos). Con la ejecución horaria son unos 6 archivos
(12 MB). Si el estado se pierde, se reconstruye con las últimas `lookback_hours` horas.

Ubicación. Lat/lon del centro del píxel con las fórmulas de la rejilla fija del ABI (GOES-R
Product User Guide, vol. 3, sección 4.2.8), sobre el elipsoide GRS80: el relieve no se corrige.
En Costa Rica el ángulo cenital del satélite es de unos 15°, así que un fuego a 3 000 m de
altitud aparece desplazado unos 0,8 km hacia el noroeste (lejos del punto subsatelital).
"""

from __future__ import annotations

import io
import json
import logging
import math
import os
import re
import tempfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ..geo import Area, haversine_km
from ..http import Http
from ..models import Event
from .firms import CONF_RANK

log = logging.getLogger(__name__)

DEFAULT_BUCKET = "noaa-goes19"
DEFAULT_PRODUCT = "ABI-L2-FDCF"
PRODUCT_ID = "GOES19_FDC"  # identificador del producto en el mapa, el historial y las descargas
SOURCE_LABEL = "GOES-19 FDC"
CACHE_VERSION = 1
S3_NS = {"s": "http://s3.amazonaws.com/doc/2006-03-01/"}

# Categorías de fuego del producto (flag_values / flag_meanings de la variable Mask).
CATEGORIES: dict[int, str] = {
    10: "procesado",
    11: "saturado",
    12: "con nubes",
    13: "probabilidad alta",
    14: "probabilidad media",
    15: "probabilidad baja",
    30: "procesado (filtrado temporal)",
    31: "saturado (filtrado temporal)",
    32: "con nubes (filtrado temporal)",
    33: "probabilidad alta (filtrado temporal)",
    34: "probabilidad media (filtrado temporal)",
    35: "probabilidad baja (filtrado temporal)",
}
DEFAULT_CATEGORIES = (10, 11, 12, 13, 30, 31, 32, 33)
# Confianza en la escala de ForestAlert (la de FIRMS: low < nominal < high), por categoría.
_CONF_BY_BASE = {10: "high", 11: "high", 12: "nominal", 13: "nominal", 14: "low", 15: "low"}

# OR_ABI-L2-FDCF-M6_G19_s20263462030208_e..._c....nc -> inicio del barrido (año, día juliano, hhmmss).
_SCAN_RE = re.compile(r"_s(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})(\d)_")


def confidence_of(category: int) -> str:
    base = category - 20 if category >= 30 else category
    return _CONF_BY_BASE.get(base, "low")


def scan_start(key: str) -> datetime | None:
    """Inicio del barrido a partir del nombre del archivo (UTC)."""
    m = _SCAN_RE.search(key)
    if not m:
        return None
    year, doy, hh, mm, ss, tenth = (int(g) for g in m.groups())
    try:
        day = datetime(year, 1, 1, tzinfo=timezone.utc) + timedelta(days=doy - 1)
    except ValueError:
        return None
    if doy < 1 or day.year != year:  # día juliano inexistente (p. ej. 366 en un año común)
        return None
    return day.replace(hour=hh, minute=mm, second=ss, microsecond=tenth * 100000)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def list_keys(http: Http, base_url: str, prefix: str) -> list[str]:
    """Claves .nc de un prefijo de un bucket público de S3 (ListObjectsV2, con paginación)."""
    keys: list[str] = []
    token: str | None = None
    while True:
        params = {"list-type": "2", "prefix": prefix}
        if token:
            params["continuation-token"] = token
        r = http.get(base_url + "/", params=params)
        if r.status_code != 200:
            raise RuntimeError(f"listado {prefix}: HTTP {r.status_code}")
        try:
            root = ET.fromstring(r.content)
        except ET.ParseError as exc:
            raise RuntimeError(f"listado {prefix}: respuesta no es XML ({exc})") from exc
        for c in root.findall("s:Contents", S3_NS):
            k = c.findtext("s:Key", default="", namespaces=S3_NS)
            if k.endswith(".nc"):
                keys.append(k)
        if root.findtext("s:IsTruncated", default="false", namespaces=S3_NS) != "true":
            break
        token = root.findtext("s:NextContinuationToken", default="", namespaces=S3_NS) or None
        if not token:
            break
    return keys


# ------------------------------------------------------------- rejilla fija
class FixedGrid:
    """Rejilla fija del ABI: conversión entre (x, y) en radianes y latitud/longitud.

    Fórmulas del GOES-R Product User Guide (PUG), vol. 3, sección 4.2.8.1 (lat/lon a partir
    de x/y) y 4.2.8.2 (x/y a partir de lat/lon), con los parámetros de goes_imager_projection
    de cada archivo.
    """

    def __init__(self, h_persp: float, req: float, rpol: float, lon0: float,
                 x_scale: float, x_offset: float, y_scale: float, y_offset: float, nx: int, ny: int) -> None:
        self.H = h_persp + req  # distancia del satélite al centro de la Tierra (m)
        self.req = req
        self.rpol = rpol
        self.lon0 = lon0
        self.x_scale, self.x_offset = x_scale, x_offset
        self.y_scale, self.y_offset = y_scale, y_offset
        self.nx, self.ny = nx, ny

    def signature(self) -> tuple[float, ...]:
        return (round(self.H, 3), round(self.req, 3), round(self.rpol, 5), self.lon0, self.x_scale,
                self.x_offset, self.y_scale, self.y_offset, self.nx, self.ny)

    def xy_to_latlon(self, x, y):
        """x, y en radianes (escalares o arrays de numpy) -> (lat, lon) en grados.
        NaN fuera del disco terrestre."""
        import numpy as np

        x = np.asarray(x, dtype="float64")
        y = np.asarray(y, dtype="float64")
        req2_rpol2 = (self.req / self.rpol) ** 2
        a = np.sin(x) ** 2 + np.cos(x) ** 2 * (np.cos(y) ** 2 + req2_rpol2 * np.sin(y) ** 2)
        b = -2.0 * self.H * np.cos(x) * np.cos(y)
        c = self.H ** 2 - self.req ** 2
        disc = b * b - 4.0 * a * c
        with np.errstate(invalid="ignore"):
            rs = (-b - np.sqrt(disc)) / (2.0 * a)
        sx = rs * np.cos(x) * np.cos(y)
        sy = -rs * np.sin(x)
        sz = rs * np.cos(x) * np.sin(y)
        lat = np.degrees(np.arctan(req2_rpol2 * sz / np.sqrt((self.H - sx) ** 2 + sy ** 2)))
        lon = self.lon0 - np.degrees(np.arctan(sy / (self.H - sx)))
        return lat, lon

    def latlon_to_xy(self, lat: float, lon: float) -> tuple[float, float] | None:
        """Lat/lon (grados) -> (x, y) en radianes; None si el punto no lo ve el satélite."""
        e2 = (self.req ** 2 - self.rpol ** 2) / self.req ** 2
        phi_c = math.atan((self.rpol ** 2 / self.req ** 2) * math.tan(math.radians(lat)))
        rc = self.rpol / math.sqrt(1.0 - e2 * math.cos(phi_c) ** 2)
        dlon = math.radians(lon - self.lon0)
        sx = self.H - rc * math.cos(phi_c) * math.cos(dlon)
        sy = -rc * math.cos(phi_c) * math.sin(dlon)
        sz = rc * math.sin(phi_c)
        # Visible solo si el punto mira hacia el satélite.
        if self.H * (self.H - sx) < sy * sy + (self.req ** 2 / self.rpol ** 2) * sz * sz:
            return None
        x = math.asin(-sy / math.sqrt(sx * sx + sy * sy + sz * sz))
        y = math.atan(sz / sx)
        return x, y

    def window(self, bbox: tuple[float, float, float, float], margin: int = 2) -> tuple[int, int, int, int]:
        """(fila0, fila1, col0, col1) del recorte de la rejilla que cubre el bbox (fin exclusivo)."""
        w, s, e, n = bbox
        cols: list[float] = []
        rows: list[float] = []
        steps = 40
        for i in range(steps + 1):
            for lat, lon in (
                (s + (n - s) * i / steps, w), (s + (n - s) * i / steps, e),
                (s, w + (e - w) * i / steps), (n, w + (e - w) * i / steps),
            ):
                xy = self.latlon_to_xy(lat, lon)
                if xy is None:
                    continue
                cols.append((xy[0] - self.x_offset) / self.x_scale)
                rows.append((xy[1] - self.y_offset) / self.y_scale)
        if not cols:
            raise ValueError(f"GOES: la región {bbox} no está en el disco visible del satélite")
        r0 = max(0, int(math.floor(min(rows))) - margin)
        r1 = min(self.ny, int(math.ceil(max(rows))) + margin + 1)
        c0 = max(0, int(math.floor(min(cols))) - margin)
        c1 = min(self.nx, int(math.ceil(max(cols))) + margin + 1)
        if r0 >= r1 or c0 >= c1:
            raise ValueError(f"GOES: la región {bbox} queda fuera de la rejilla del producto")
        return r0, r1, c0, c1


def _attr(var: Any, name: str, default: float | None = None) -> float | None:
    v = var.attrs.get(name)
    if v is None:
        return default
    try:
        return float(v[0]) if hasattr(v, "__len__") else float(v)
    except (TypeError, ValueError, IndexError):
        return default


def grid_from_file(f: Any) -> FixedGrid:
    proj = f["goes_imager_projection"]
    x, y = f["x"], f["y"]
    return FixedGrid(
        h_persp=_attr(proj, "perspective_point_height"),
        req=_attr(proj, "semi_major_axis"),
        rpol=_attr(proj, "semi_minor_axis"),
        lon0=_attr(proj, "longitude_of_projection_origin"),
        x_scale=_attr(x, "scale_factor"),
        x_offset=_attr(x, "add_offset"),
        y_scale=_attr(y, "scale_factor"),
        y_offset=_attr(y, "add_offset"),
        nx=int(x.shape[0]),
        ny=int(y.shape[0]),
    )


def read_scan(data: bytes, bbox: tuple[float, float, float, float], categories: set[int]) -> list[dict[str, Any]]:
    """Detecciones de un archivo FDC dentro del bbox, con las categorías indicadas.

    Devuelve dicts con fila, columna, lat, lon, cat, frp (MW), temp (K), area (m²) y dqf.
    Lanza ValueError si el archivo no tiene la estructura esperada.
    """
    import h5py
    import numpy as np

    try:
        f = h5py.File(io.BytesIO(data), "r")
    except OSError as exc:
        raise ValueError(f"archivo NetCDF/HDF5 no legible: {exc}") from exc
    with f:
        for name in ("Mask", "Power", "Temp", "Area", "DQF", "x", "y", "goes_imager_projection"):
            if name not in f:
                raise ValueError(f"falta la variable {name}")
        grid = grid_from_file(f)
        r0, r1, c0, c1 = grid.window(bbox)
        mask = f["Mask"][r0:r1, c0:c1].astype("int32")
        hit = np.isin(mask, sorted(categories))
        if not hit.any():
            return []
        rr, cc = np.nonzero(hit)
        rows = rr + r0
        cols = cc + c0
        xs = f["x"][:].astype("float64")[cols] * grid.x_scale + grid.x_offset
        ys = f["y"][:].astype("float64")[rows] * grid.y_scale + grid.y_offset
        lat, lon = grid.xy_to_latlon(xs, ys)

        def scaled(name: str) -> list[float | None]:
            var = f[name]
            raw = var[r0:r1, c0:c1][rr, cc]
            fill = _attr(var, "_FillValue")
            vmin, vmax = None, None
            vr = var.attrs.get("valid_range")
            if vr is not None and len(vr) == 2:
                vmin, vmax = float(vr[0]), float(vr[1])
            scale = _attr(var, "scale_factor", 1.0)
            offset = _attr(var, "add_offset", 0.0)
            out: list[float | None] = []
            for v in raw.tolist():
                v = float(v)
                if (fill is not None and v == fill) or math.isnan(v) or (vmin is not None and not vmin <= v <= vmax):
                    out.append(None)
                else:
                    out.append(v * scale + offset)
            return out

        frp = scaled("Power")
        temp = scaled("Temp")
        area = scaled("Area")
        dqf = f["DQF"][r0:r1, c0:c1][rr, cc].tolist()
    out = []
    w, s, e, n = bbox
    for i in range(len(rows)):
        la, lo = float(lat[i]), float(lon[i])
        if math.isnan(la) or math.isnan(lo) or not (w <= lo <= e and s <= la <= n):
            continue
        out.append({
            "fila": int(rows[i]),
            "col": int(cols[i]),
            "lat": round(la, 5),
            "lon": round(lo, 5),
            "cat": int(mask[rr[i], cc[i]]),
            "frp": None if frp[i] is None else round(frp[i], 2),
            "temp": None if temp[i] is None else round(temp[i], 1),
            "area": None if area[i] is None else round(area[i]),
            "dqf": int(dqf[i]),
        })
    return out


# ----------------------------------------------------------------- fuente
class GoesSource:
    name = "goes"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.bucket = str(cfg.get("bucket") or DEFAULT_BUCKET).strip()
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", self.bucket):
            raise ValueError(f"goes.bucket no es un nombre de bucket válido: {self.bucket!r}")
        self.product = str(cfg.get("product") or DEFAULT_PRODUCT).strip()
        if not re.fullmatch(r"ABI-L2-FDC[FCM][12]?", self.product):
            raise ValueError("goes.product debe ser un producto FDC del ABI, p. ej. ABI-L2-FDCF")
        cats = cfg.get("categories")
        cats = list(DEFAULT_CATEGORIES) if cats in (None, "", []) else cats
        try:
            self.categories = {int(c) for c in cats}
        except (TypeError, ValueError) as exc:
            raise ValueError("goes.categories debe ser una lista de números, p. ej. [10, 11, 13]") from exc
        bad = self.categories - set(CATEGORIES)
        if bad:
            raise ValueError(f"goes.categories: categorías de fuego desconocidas {sorted(bad)}; válidas {sorted(CATEGORIES)}")
        self.min_scans = int(cfg.get("min_scans", 2))
        if not 1 <= self.min_scans <= 12:
            raise ValueError("goes.min_scans debe estar entre 1 y 12")
        self.persistence_minutes = float(cfg.get("persistence_minutes", 60))
        if not 10 <= self.persistence_minutes <= 720:
            raise ValueError("goes.persistence_minutes debe estar entre 10 y 720")
        self.episode_gap_hours = float(cfg.get("episode_gap_hours", 6))
        if not 1 <= self.episode_gap_hours <= 72:
            raise ValueError("goes.episode_gap_hours debe estar entre 1 y 72")
        self.lookback_hours = float(cfg.get("lookback_hours", 12))
        if not 1 <= self.lookback_hours <= 48:
            raise ValueError("goes.lookback_hours debe estar entre 1 y 48")
        self.max_files = int(cfg.get("max_files_per_run", 80))
        if not 1 <= self.max_files <= 300:
            raise ValueError("goes.max_files_per_run debe estar entre 1 y 300")
        self.retention_days = float(cfg.get("retention_days", 7))
        if not 1 <= self.retention_days <= 30:
            raise ValueError("goes.retention_days debe estar entre 1 y 30")
        self.stale_minutes = float(cfg.get("stale_minutes", 60))
        if not 20 <= self.stale_minutes <= 1440:
            raise ValueError("goes.stale_minutes debe estar entre 20 y 1440")
        self.min_conf = str(cfg.get("min_confidence", "nominal")).lower()
        if self.min_conf not in CONF_RANK:
            raise ValueError("goes.min_confidence debe ser low, nominal o high")
        self.min_frp = float(cfg.get("min_frp", 0) or 0)
        self.exclude: list[tuple[float, float, float]] = []
        for item in cfg.get("exclude_points") or []:
            lat, lon, radius = (float(x) for x in item)
            self.exclude.append((lat, lon, radius))
        self.base_url = f"https://{self.bucket}.s3.amazonaws.com"
        self._now = now
        self.region: tuple[float, float, float, float] | None = None
        self.cache_path: Path | None = None
        self.persist_cache = True
        self._cache: dict[str, Any] | None = None
        self._updated = False
        self._errors: list[str] = []
        self._latest_available: datetime | None = None
        self.last_run: dict[str, Any] = {}

    # -- configuración que fija App ----------------------------------------
    def set_region(self, bbox: tuple[float, float, float, float] | None) -> None:
        self.region = tuple(float(v) for v in bbox) if bbox else None

    def set_cache_dir(self, state_dir: Path) -> None:
        self.cache_path = Path(state_dir) / "goes19.json"

    def begin_run(self) -> None:
        self._updated = False
        self._errors = []
        self._latest_available = None
        self.last_run = {}

    @property
    def mode(self) -> str:
        return f"NOAA {self.bucket} {self.product} (AWS, sin clave)"

    def now(self) -> datetime:
        return self._now or datetime.now(timezone.utc)

    # -- caché -------------------------------------------------------------
    def _empty_cache(self) -> dict[str, Any]:
        return {"version": CACHE_VERSION, "producto": self.product, "bucket": self.bucket,
                "region": list(self.region) if self.region else None, "categorias": sorted(self.categories),
                "barridos": {}, "detecciones": []}

    def _load_cache(self) -> dict[str, Any]:
        if self._cache is not None:
            return self._cache
        cache = None
        if self.cache_path is not None and self.cache_path.is_file():
            try:
                cache = json.loads(self.cache_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.warning("GOES: caché %s ilegible (%s); se reconstruye", self.cache_path, exc)
                cache = None
        valid = (
            isinstance(cache, dict)
            and cache.get("version") == CACHE_VERSION
            and cache.get("producto") == self.product
            and cache.get("bucket") == self.bucket
            and cache.get("region") == (list(self.region) if self.region else None)
            # Las detecciones guardadas son solo las de las categorías elegidas al leerlas:
            # si cambian, hay que volver a leer los barridos.
            and cache.get("categorias") == sorted(self.categories)
            and isinstance(cache.get("barridos"), dict)
            and isinstance(cache.get("detecciones"), list)
        )
        if cache is not None and not valid:
            log.info("GOES: la caché es de otra versión, producto, región o categorías; se reconstruye")
        self._cache = cache if valid else self._empty_cache()
        return self._cache

    def _save_cache(self) -> None:
        if self.cache_path is None or not self.persist_cache or self._cache is None:
            return
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.cache_path.parent, prefix=".goes19-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(self._cache, fh, ensure_ascii=False, separators=(",", ":"))
            os.replace(tmp, self.cache_path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # -- descarga ----------------------------------------------------------
    def _list_hour(self, hour: datetime) -> list[str]:
        prefix = f"{self.product}/{hour:%Y}/{hour.timetuple().tm_yday:03d}/{hour:%H}/"
        return list_keys(self.http, self.base_url, prefix)

    def _available_scans(self) -> dict[str, str]:
        """{inicio del barrido (ISO): clave del archivo} de las últimas lookback_hours horas."""
        now = self.now()
        since = now - timedelta(hours=self.lookback_hours)
        hour = since.replace(minute=0, second=0, microsecond=0)
        out: dict[str, str] = {}
        while hour <= now:
            for key in self._list_hour(hour):
                start = scan_start(key)
                if start is None or start < since or start > now:
                    continue
                iso = _iso(start)
                # Si NOAA reprocesa un barrido, quedan dos archivos: se usa el último por nombre.
                if iso not in out or key > out[iso]:
                    out[iso] = key
            hour += timedelta(hours=1)
        return out

    def update(self) -> None:
        """Lee los barridos nuevos (una vez por ejecución)."""
        if self._updated:
            return
        self._updated = True
        if self.region is None:
            self._errors.append("GOES: falta la región de consulta")
            return
        cache = self._load_cache()
        now = self.now()
        try:
            available = self._available_scans()
        except Exception as exc:  # noqa: BLE001 - se informa como error de la fuente
            self._errors.append(f"GOES: {exc}")
            log.error("GOES: no se pudo listar %s: %s", self.bucket, exc)
            available = {}
        if available:
            self._latest_available = _parse_iso(max(available))
        pending = sorted((iso for iso in available if iso not in cache["barridos"]), reverse=True)
        skipped = max(0, len(pending) - self.max_files)
        pending = pending[: self.max_files]  # los más recientes primero
        if skipped:
            log.warning("GOES: %d barridos sin leer por el tope max_files_per_run=%d", skipped, self.max_files)
        read = failed = 0
        downloaded = 0
        new_rows: list[list[Any]] = []
        for iso in pending:
            key = available[iso]
            try:
                r = self.http.get(f"{self.base_url}/{key}")
                if r.status_code != 200:
                    raise RuntimeError(f"HTTP {r.status_code}")
                data = r.content
                downloaded += len(data)
                dets = read_scan(data, self.region, self.categories)
            except Exception as exc:  # noqa: BLE001 - un archivo dañado no detiene el resto
                failed += 1
                msg = f"GOES {iso}: {exc}"
                if len(self._errors) < 5:
                    self._errors.append(msg)
                log.warning("%s", msg)
                continue
            read += 1
            cache["barridos"][iso] = len(dets)
            for d in dets:
                new_rows.append([iso, d["fila"], d["col"], d["lat"], d["lon"], d["cat"], d["frp"],
                                 d["temp"], d["area"], d["dqf"]])
        cache["detecciones"].extend(new_rows)
        # Retención.
        cutoff = _iso(now - timedelta(days=self.retention_days))
        before = (len(cache["barridos"]), len(cache["detecciones"]))
        cache["barridos"] = {k: v for k, v in cache["barridos"].items() if k >= cutoff}
        cache["detecciones"] = sorted((d for d in cache["detecciones"] if d[0] >= cutoff),
                                      key=lambda d: (d[0], d[1], d[2]))
        pruned = before != (len(cache["barridos"]), len(cache["detecciones"]))
        self.last_run = {
            "disponibles": len(available),
            "leidos": read,
            "fallidos": failed,
            "omitidos_por_tope": skipped,
            "mb_descargados": round(downloaded / 1e6, 1),
            "detecciones_nuevas": len(new_rows),
        }
        log.info("GOES: %d barridos leídos (%.1f MB), %d detecciones nuevas en la región, %d fallidos",
                 read, downloaded / 1e6, len(new_rows), failed)
        if read or pruned or (self.cache_path is not None and not self.cache_path.exists()):
            try:
                self._save_cache()
            except OSError as exc:
                log.warning("GOES: no se pudo guardar la caché: %s", exc)

    # -- persistencia y episodios -----------------------------------------
    def _detections(self) -> list[dict[str, Any]]:
        cache = self._load_cache()
        out = []
        for row in cache["detecciones"]:
            iso, fila, col, lat, lon, cat, frp, temp, area, dqf = row
            if int(cat) not in self.categories:
                continue
            out.append({"t": _parse_iso(iso), "iso": iso, "fila": int(fila), "col": int(col), "lat": float(lat),
                        "lon": float(lon), "cat": int(cat), "frp": frp, "temp": temp, "area": area, "dqf": dqf})
        return out

    def confirmed_episodes(self) -> list[dict[str, Any]]:
        """Episodios de cada píxel con la marca de confirmación por persistencia."""
        dets = self._detections()
        window = timedelta(minutes=self.persistence_minutes)
        by_cell: dict[tuple[int, int], list[dict[str, Any]]] = {}
        for d in dets:
            by_cell.setdefault((d["fila"], d["col"]), []).append(d)
        # Barridos distintos con detección en el píxel o sus vecinos, para cada detección.
        for d in dets:
            scans = set()
            for dr in (-1, 0, 1):
                for dc in (-1, 0, 1):
                    for o in by_cell.get((d["fila"] + dr, d["col"] + dc), ()):
                        if abs(o["t"] - d["t"]) <= window:
                            scans.add(o["iso"])
            d["confirmada"] = len(scans) >= self.min_scans
        gap = timedelta(hours=self.episode_gap_hours)
        episodes: list[dict[str, Any]] = []
        for (fila, col), items in by_cell.items():
            items.sort(key=lambda d: d["t"])
            current: list[dict[str, Any]] = []
            for d in items:
                if current and d["t"] - current[-1]["t"] > gap:
                    episodes.append(self._episode(fila, col, current))
                    current = []
                current.append(d)
            if current:
                episodes.append(self._episode(fila, col, current))
        return episodes

    @staticmethod
    def _episode(fila: int, col: int, items: list[dict[str, Any]]) -> dict[str, Any]:
        frps = [d["frp"] for d in items if d["frp"] is not None]
        best_cat = min(items, key=lambda d: (CONF_RANK[confidence_of(d["cat"])] * -1, d["cat"]))["cat"]
        return {
            "fila": fila,
            "col": col,
            "lat": items[0]["lat"],
            "lon": items[0]["lon"],
            "inicio": items[0]["t"],
            "fin": items[-1]["t"],
            "barridos": len({d["iso"] for d in items}),
            "frp_max": max(frps) if frps else None,
            "cat": best_cat,
            "confirmado": any(d["confirmada"] for d in items),
            "detecciones": items,
        }

    def _excluded(self, lat: float, lon: float) -> bool:
        return any(haversine_km(lat, lon, la, lo) <= r for la, lo, r in self.exclude)

    @staticmethod
    def _point_event(d: dict[str, Any]) -> Event:
        conf = confidence_of(d["cat"])
        return Event(
            kind="fire",
            source=SOURCE_LABEL,
            key=f"goes:{PRODUCT_ID}:{d['fila']}:{d['col']}:{d['iso']}",
            lat=d["lat"],
            lon=d["lon"],
            when=d["t"],
            confidence=conf,
            attrs={
                "frp": d["frp"],
                "brightness": None,
                "satellite": "GOES-19",
                "instrument": "ABI",
                "daynight": None,
                "product": PRODUCT_ID,
                "categoria": CATEGORIES.get(d["cat"], str(d["cat"])),
                "temp_fuego_k": d["temp"],
                "area_fuego_m2": d["area"],
            },
        )

    def _episode_event(self, ep: dict[str, Any]) -> Event:
        start = _iso(ep["inicio"]).replace("-", "").replace(":", "")
        return Event(
            kind="fire",
            source=SOURCE_LABEL,
            key=f"goes:{PRODUCT_ID}:{ep['fila']}:{ep['col']}:{start}",
            lat=ep["lat"],
            lon=ep["lon"],
            when=ep["fin"],
            confidence=confidence_of(ep["cat"]),
            attrs={
                "frp": ep["frp_max"],
                "brightness": None,
                "satellite": "GOES-19",
                "instrument": "ABI",
                "daynight": None,
                "product": PRODUCT_ID,
                "categoria": CATEGORIES.get(ep["cat"], str(ep["cat"])),
                "barridos": ep["barridos"],
                "primera": ep["inicio"],
            },
        )

    def _keep(self, ev: Event, area: Area) -> bool:
        if not area.contains(ev.lat, ev.lon):
            return False
        if ev.confidence is not None and CONF_RANK[ev.confidence] < CONF_RANK[self.min_conf]:
            return False
        frp = ev.attrs.get("frp")
        if self.min_frp > 0 and (frp is None or frp < self.min_frp):
            return False
        return not self._excluded(ev.lat, ev.lon)

    # -- interfaz de fuente -----------------------------------------------
    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        """Un evento por píxel y episodio confirmado, dentro del área (para los avisos)."""
        self.update()
        events = [self._episode_event(ep) for ep in self.confirmed_episodes() if ep["confirmado"]]
        return [e for e in events if self._keep(e, area)], list(self._errors)

    def fetch_window(self, bbox: tuple[float, float, float, float], days: int) -> tuple[list[Event], list[str]]:
        """Cada detección de los episodios confirmados de los últimos `days` días (para el mapa).

        No aplica los filtros de aviso (confianza, FRP): el mapa los aplica en pantalla. Sí
        descarta los puntos de exclude_points.
        """
        self.update()
        w, s, e, n = bbox
        since = self.now() - timedelta(days=max(1, int(days)))
        events: list[Event] = []
        for ep in self.confirmed_episodes():
            if not ep["confirmado"]:
                continue
            for d in ep["detecciones"]:
                if d["t"] < since or not (w <= d["lon"] <= e and s <= d["lat"] <= n):
                    continue
                if self._excluded(d["lat"], d["lon"]):
                    continue
                events.append(self._point_event(d))
        return events, list(self._errors)

    def freshness(self) -> dict[str, Any]:
        """Estado de publicación: último barrido disponible y su antigüedad."""
        self.update()
        last = self._latest_available
        if last is None:
            processed = sorted((self._cache or {}).get("barridos") or {})
            last = _parse_iso(processed[-1]) if processed else None
        if last is None:
            return {"estado": "desconocido", "ultimo": None, "detalle": "sin barridos en las últimas "
                    f"{self.lookback_hours:g} h"}
        age_min = (self.now() - last).total_seconds() / 60
        return {
            "estado": "atrasado" if age_min > self.stale_minutes else "ok",
            "ultimo": _iso(last),
            "detalle": f"último barrido hace {age_min:.0f} min",
        }

    @property
    def errors(self) -> list[str]:
        return list(self._errors)
