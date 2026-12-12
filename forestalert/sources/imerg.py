"""NASA GPM IMERG (ejecución temprana): lluvia estimada por satélite en la celda de cada foco.

IMERG combina los satélites de microondas de la constelación GPM con infrarrojo geoestacionario
y da la precipitación cada media hora en una rejilla de 0,1° (unos 11 km). La ejecución
temprana («Early», producto GPM_3IMERGHHE versión 07 de GES DISC) se publica unas 4 horas
después de la observación y solo usa el desplazamiento de las nubes hacia adelante; la calibración
con pluviómetros es climatológica (mensual), no la del mes en curso.

No genera avisos por sí misma. Aporta contexto:
- En cada aviso de incendio y en cada foco del mapa: la lluvia estimada (mm) en la celda IMERG
  que contiene el foco durante las `window_hours` horas previas a su primera detección. Un foco
  con mucha lluvia reciente es menos probable que sea un incendio de vegetación que avance.
- Una capa del mapa con la lluvia acumulada de las últimas `window_hours` horas, por celdas.

Acceso: los archivos están en el archivo HTTPS de GES DISC y piden una cuenta gratuita de
NASA Earthdata. La clave es un «token» de usuario de Earthdata (se genera en el perfil de
urs.earthdata.nasa.gov) que se envía como «Authorization: Bearer» y se guarda en el secreto
EARTHDATA_TOKEN. Sin ese secreto la fuente se queda apagada (enabled: auto).

Datos guardados. state/imerg.json guarda, durante `retention_hours`, las medias horas ya leídas
y la lluvia (en centésimas de mm) por hora y por celda de la rejilla IMERG dentro de la región.
Cada archivo es global: se descarga entero y solo se conserva la región. Su tamaño no se pudo
medir desde aquí (el servidor no es accesible en este entorno); el estado de la fuente en el
mapa muestra los MB descargados en cada ejecución.

Formato leído (estructura del archivo HDF5 de IMERG V07B, documentada por The HDF Group y NASA):
/Grid/precipitation float32 [time][lon][lat] en mm/h, _FillValue -9999.9; /Grid/lat (1800 valores,
centros de celdas de 0,1° de −90 a 90) y /Grid/lon (3600 valores, de −180 a 180).
"""

from __future__ import annotations

import bisect
import io
import json
import logging
import math
import os
import re
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..geo import Area
from ..http import Http
from ..models import Event
from .goes import _iso, _parse_iso

log = logging.getLogger(__name__)

DEFAULT_BASE_URL = "https://gpm1.gesdisc.eosdis.nasa.gov/data/GPM_L3/GPM_3IMERGHHE.07"
CACHE_VERSION = 1
FILE_MINUTES = 30  # cada archivo cubre media hora
CELL_DEG = 0.1  # rejilla de IMERG
MAX_MAP_CELLS = 6000
# 3B-HHR-E.MS.MRG.3IMERG.20261212-S013000-E015959.0090.V07B.HDF5
FILE_RE = re.compile(
    r"3B-HHR-E\.MS\.MRG\.3IMERG\.(\d{8})-S(\d{6})-E(\d{6})\.(\d{4})\.(V\d{2}[A-Z]?)\.HDF5"
)
_LOGIN_HOST = "urs.earthdata.nasa.gov"


def _hour(dt: datetime) -> datetime:
    return dt.replace(minute=0, second=0, microsecond=0)


def file_start(name: str) -> datetime | None:
    """Inicio (UTC) de la media hora de un archivo IMERG por su nombre; None si no encaja."""
    m = FILE_RE.search(name)
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def cell_index(lat: float, lon: float) -> tuple[int, int]:
    """(i, j) de la celda de 0,1° de IMERG que contiene el punto (i desde −90, j desde −180)."""
    i = math.floor((lat + 90.0) / CELL_DEG + 1e-9)
    j = math.floor((lon + 180.0) / CELL_DEG + 1e-9)
    return min(max(i, 0), 1799), min(max(j, 0), 3599)


def cell_center(i: int, j: int) -> tuple[float, float]:
    return -90.0 + (i + 0.5) * CELL_DEG, -180.0 + (j + 0.5) * CELL_DEG


def read_rain(data: bytes, bbox: tuple[float, float, float, float]) -> tuple[dict[tuple[int, int], float], set[tuple[int, int]]]:
    """Lluvia de un archivo IMERG de media hora dentro del bbox.

    Devuelve ({(i, j): mm en la media hora}, {(i, j) sin dato}). Solo incluye en el primero las
    celdas con lluvia > 0. Lanza ValueError si el archivo no se puede leer o no tiene la estructura
    esperada.
    """
    import h5py
    import numpy as np

    try:
        f = h5py.File(io.BytesIO(data), "r")
    except OSError as exc:
        raise ValueError(f"archivo HDF5 no legible: {exc}") from exc
    with f:
        for name in ("Grid/precipitation", "Grid/lat", "Grid/lon"):
            if name not in f:
                raise ValueError(f"falta la variable {name}")
        lat = np.asarray(f["Grid/lat"][...], dtype="float64").reshape(-1)
        lon = np.asarray(f["Grid/lon"][...], dtype="float64").reshape(-1)
        var = f["Grid/precipitation"]
        if var.ndim != 3 or var.shape[0] < 1 or var.shape[1] != lon.size or var.shape[2] != lat.size:
            raise ValueError(f"Grid/precipitation tiene forma inesperada {var.shape} (se esperaba [time][lon][lat])")
        if lat.size < 2 or lon.size < 2:
            raise ValueError("rejilla de lat/lon vacía")
        dlat = float(np.median(np.diff(lat)))
        dlon = float(np.median(np.diff(lon)))
        if abs(dlat - CELL_DEG) > 1e-3 or abs(dlon - CELL_DEG) > 1e-3:
            raise ValueError(f"la rejilla no es de {CELL_DEG}° (lat {dlat:.4f}, lon {dlon:.4f})")
        w, s, e, n = bbox
        ilat = np.nonzero((lat >= s - CELL_DEG / 2) & (lat <= n + CELL_DEG / 2))[0]
        ilon = np.nonzero((lon >= w - CELL_DEG / 2) & (lon <= e + CELL_DEG / 2))[0]
        if ilat.size == 0 or ilon.size == 0:
            return {}, set()
        a0, a1 = int(ilat.min()), int(ilat.max()) + 1
        o0, o1 = int(ilon.min()), int(ilon.max()) + 1
        block = np.asarray(var[0, o0:o1, a0:a1], dtype="float64")  # [lon][lat], mm/h
        fill = var.attrs.get("_FillValue")
    rain: dict[tuple[int, int], float] = {}
    missing: set[tuple[int, int]] = set()
    bad = ~np.isfinite(block) | (block < 0)
    if fill is not None:
        try:
            bad |= np.isclose(block, float(np.asarray(fill).reshape(-1)[0]))
        except (TypeError, ValueError):
            pass
    for jo in range(block.shape[0]):
        for ia in range(block.shape[1]):
            ij = cell_index(float(lat[a0 + ia]), float(lon[o0 + jo]))
            if bad[jo, ia]:
                missing.add(ij)
            elif block[jo, ia] > 0:
                rain[ij] = float(block[jo, ia]) * FILE_MINUTES / 60.0
    return rain, missing


class ImergSource:
    name = "imerg"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.token = str(cfg.get("token") or "").strip()
        if not self.token or self.token.startswith("${"):
            raise ValueError("imerg necesita el secreto EARTHDATA_TOKEN (token de usuario de NASA Earthdata)")
        if any(ch.isspace() for ch in self.token):
            raise ValueError("imerg.token contiene espacios: copie solo el token")
        self.base_url = str(cfg.get("base_url") or DEFAULT_BASE_URL).strip().rstrip("/")
        parsed = urlparse(self.base_url)
        if parsed.scheme != "https" or not parsed.netloc.endswith(".nasa.gov"):
            raise ValueError("imerg.base_url debe ser una dirección https de un servidor .nasa.gov")

        def num(key: str, default: float, lo: float, hi: float) -> float:
            try:
                v = float(cfg.get(key, default))
            except (TypeError, ValueError) as exc:
                raise ValueError(f"imerg.{key} debe ser un número") from exc
            if not lo <= v <= hi:
                raise ValueError(f"imerg.{key} debe estar entre {lo:g} y {hi:g}")
            return v

        self.lookback_hours = num("lookback_hours", 30, 6, 72)
        self.max_files = int(num("max_files_per_run", 12, 1, 96))
        self.retention_hours = num("retention_hours", 48, 24, 168)
        self.workers = int(num("workers", 4, 1, 8))
        self.window_hours = num("window_hours", 24, 1, 72)
        if self.window_hours > self.retention_hours:
            raise ValueError("imerg.window_hours no puede superar imerg.retention_hours")
        self.min_map_mm = num("min_map_mm", 1, 0, 100)
        self.stale_minutes = num("stale_minutes", 420, 60, 2880)
        self.time_budget_s = num("time_budget_seconds", 180, 30, 900)
        self._now = now
        self.region: tuple[float, float, float, float] | None = None
        self.cache_path: Path | None = None
        self.persist_cache = True
        self._cache: dict[str, Any] | None = None
        self._updated = False
        self._errors: list[str] = []
        self._latest_available: datetime | None = None
        self.last_run: dict[str, Any] = {}
        self._index: tuple[dict[str, dict[tuple[int, int], int]], dict[str, dict[tuple[int, int], int]], list[datetime]] | None = None

    # -- configuración que fija App ----------------------------------------
    def set_region(self, bbox: tuple[float, float, float, float] | None) -> None:
        self.region = tuple(float(v) for v in bbox) if bbox else None

    def set_cache_dir(self, state_dir: Path) -> None:
        self.cache_path = Path(state_dir) / "imerg.json"

    def begin_run(self) -> None:
        self._updated = False
        self._errors = []
        self._latest_available = None
        self.last_run = {}

    @property
    def mode(self) -> str:
        return "NASA GES DISC GPM_3IMERGHHE V07 (IMERG temprano, cuenta Earthdata)"

    def now(self) -> datetime:
        return self._now or datetime.now(timezone.utc)

    @property
    def errors(self) -> list[str]:
        return list(self._errors)

    # -- caché -------------------------------------------------------------
    def _empty_cache(self) -> dict[str, Any]:
        return {"version": CACHE_VERSION, "base_url": self.base_url,
                "region": list(self.region) if self.region else None,
                "leidos": {}, "celdas": [], "faltan": []}

    def _load_cache(self) -> dict[str, Any]:
        if self._cache is not None:
            return self._cache
        cache = None
        if self.cache_path is not None and self.cache_path.is_file():
            try:
                cache = json.loads(self.cache_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.warning("IMERG: caché %s ilegible (%s); se reconstruye", self.cache_path, exc)
                cache = None
        valid = (
            isinstance(cache, dict)
            and cache.get("version") == CACHE_VERSION
            and cache.get("base_url") == self.base_url
            and cache.get("region") == (list(self.region) if self.region else None)
            and isinstance(cache.get("leidos"), dict)
            and isinstance(cache.get("celdas"), list)
            and isinstance(cache.get("faltan"), list)
        )
        if cache is not None and not valid:
            log.info("IMERG: la caché es de otra versión, producto o región; se reconstruye")
        self._cache = cache if valid else self._empty_cache()
        return self._cache

    def _save_cache(self) -> None:
        if self.cache_path is None or not self.persist_cache or self._cache is None:
            return
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.cache_path.parent, prefix=".imerg-", suffix=".json")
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
    def _get(self, url: str):
        """GET con el token. Nunca incluye el token en los mensajes de error."""
        r = self.http.get(url, headers={"Authorization": f"Bearer {self.token}"})
        host = urlparse(getattr(r, "url", "") or url).netloc
        if r.status_code in (401, 403) or host.endswith(_LOGIN_HOST):
            raise PermissionError(
                "Earthdata rechazó el token (caducado, mal copiado o sin autorizar la aplicación "
                "«NASA GESDISC DATA ARCHIVE» en el perfil de Earthdata)"
            )
        if r.status_code != 200:
            raise RuntimeError(f"HTTP {r.status_code}")
        return r

    def _list_day(self, day: datetime) -> dict[datetime, str]:
        url = f"{self.base_url}/{day:%Y}/{day.timetuple().tm_yday:03d}/"
        r = self._get(url)
        text = r.text
        out: dict[datetime, str] = {}
        for m in FILE_RE.finditer(text):
            name = m.group(0)
            start = file_start(name)
            if start is None:
                continue
            if start not in out or name > out[start]:  # la versión más reciente (V07B > V07A)
                out[start] = url + name
        return out

    def _available(self) -> dict[datetime, str]:
        """{inicio de la media hora: URL} de las últimas lookback_hours horas."""
        now = self.now()
        since = now - timedelta(hours=self.lookback_hours)
        day = since.replace(hour=0, minute=0, second=0, microsecond=0)
        out: dict[datetime, str] = {}
        while day <= now:
            try:
                listing = self._list_day(day)
            except RuntimeError as exc:
                if "HTTP 404" in str(exc):  # el directorio del día aún no existe
                    listing = {}
                else:
                    raise
            for start, url in listing.items():
                if since <= start <= now:
                    out[start] = url
            day += timedelta(days=1)
        return out

    @staticmethod
    def _read_key(start: datetime) -> tuple[str, int]:
        return _iso(_hour(start)), start.minute * 60 + start.second

    def _fetch_one(self, url: str) -> bytes:
        r = self._get(url)
        data = r.content
        if data[:8] != b"\x89HDF\r\n\x1a\n":
            raise ValueError("la respuesta no es un archivo HDF5 (¿página de inicio de sesión?)")
        return data

    def update(self) -> None:
        """Lee las medias horas nuevas (una vez por ejecución)."""
        if self._updated:
            return
        self._updated = True
        if self.region is None:
            self._errors.append("IMERG: falta la región de consulta")
            return
        cache = self._load_cache()
        now = self.now()
        try:
            available = self._available()
        except Exception as exc:  # noqa: BLE001 - se informa como error de la fuente
            self._errors.append(f"IMERG: {exc}")
            log.error("IMERG: no se pudo listar el archivo de GES DISC: %s", exc)
            available = {}
        if available:
            self._latest_available = max(available)
        read_sets = {h: set(v) for h, v in cache["leidos"].items()}
        pending = sorted((t for t in available
                          if self._read_key(t)[1] not in read_sets.get(self._read_key(t)[0], set())),
                         reverse=True)
        skipped = max(0, len(pending) - self.max_files)
        pending = pending[: self.max_files]
        rain: dict[tuple[str, int, int], float] = {}
        miss: dict[tuple[str, int, int], int] = {}
        read = failed = 0
        downloaded = 0
        t0 = time.monotonic()
        out_of_time = 0
        auth_error = False
        with ThreadPoolExecutor(max_workers=self.workers) as pool:
            for k in range(0, len(pending), self.workers):
                if auth_error:
                    out_of_time = len(pending) - k
                    break
                if time.monotonic() - t0 > self.time_budget_s:
                    out_of_time = len(pending) - k
                    break
                chunk = pending[k:k + self.workers]
                futures = [(t, pool.submit(self._fetch_one, available[t])) for t in chunk]
                for t, fut in futures:
                    try:
                        data = fut.result()
                        downloaded += len(data)
                        cells, missing = read_rain(data, self.region)
                    except PermissionError as exc:
                        failed += 1
                        if not auth_error:
                            self._errors.append(f"IMERG: {exc}")
                            log.error("IMERG: %s", exc)
                        auth_error = True
                        continue
                    except Exception as exc:  # noqa: BLE001 - un archivo dañado no detiene el resto
                        failed += 1
                        if len(self._errors) < 5:
                            self._errors.append(f"IMERG {_iso(t)}: {exc}")
                        log.warning("IMERG %s: %s", _iso(t), exc)
                        continue
                    read += 1
                    hour_iso, sec = self._read_key(t)
                    read_sets.setdefault(hour_iso, set()).add(sec)
                    for (i, j), mm in cells.items():
                        rain[(hour_iso, i, j)] = rain.get((hour_iso, i, j), 0.0) + mm
                    for i, j in missing:
                        miss[(hour_iso, i, j)] = miss.get((hour_iso, i, j), 0) + 1
        if out_of_time and not auth_error:
            log.warning("IMERG: %d archivos sin leer por el tope de tiempo (%g s)", out_of_time, self.time_budget_s)
        merged: dict[tuple[str, int, int], int] = {}
        for h, i, j, c in cache["celdas"]:
            merged[(h, int(i), int(j))] = merged.get((h, int(i), int(j)), 0) + int(c)
        for key, mm in rain.items():
            merged[key] = merged.get(key, 0) + int(round(mm * 100))
        merged_miss: dict[tuple[str, int, int], int] = {}
        for h, i, j, c in cache["faltan"]:
            merged_miss[(h, int(i), int(j))] = merged_miss.get((h, int(i), int(j)), 0) + int(c)
        for key, c in miss.items():
            merged_miss[key] = merged_miss.get(key, 0) + c
        cutoff = _iso(_hour(now - timedelta(hours=self.retention_hours)))
        pruned = (any(h < cutoff for h in read_sets) or any(k[0] < cutoff for k in merged)
                  or any(k[0] < cutoff for k in merged_miss))
        cache["leidos"] = {h: sorted(v) for h, v in sorted(read_sets.items()) if h >= cutoff}
        cache["celdas"] = [[h, i, j, c] for (h, i, j), c in sorted(merged.items()) if h >= cutoff and c > 0]
        cache["faltan"] = [[h, i, j, c] for (h, i, j), c in sorted(merged_miss.items()) if h >= cutoff]
        self._index = None
        self.last_run = {
            "disponibles": len(available),
            "leidos": read,
            "fallidos": failed,
            "omitidos_por_tope": skipped + out_of_time,
            "mb_descargados": round(downloaded / 1e6, 1),
            "mb_por_archivo": round(downloaded / 1e6 / read, 1) if read else None,
            "segundos": round(time.monotonic() - t0, 1),
        }
        log.info("IMERG: %d archivos leídos (%.1f MB, %.1f s), %d fallidos",
                 read, downloaded / 1e6, self.last_run["segundos"], failed)
        if read or pruned or (self.cache_path is not None and not self.cache_path.exists()):
            try:
                self._save_cache()
            except OSError as exc:
                log.warning("IMERG: no se pudo guardar la caché: %s", exc)

    # -- consultas -----------------------------------------------------------
    def _build_index(self):
        if self._index is None:
            cache = self._load_cache()
            by_hour: dict[str, dict[tuple[int, int], int]] = {}
            for h, i, j, c in cache["celdas"]:
                by_hour.setdefault(h, {})[(int(i), int(j))] = int(c)
            miss_hour: dict[str, dict[tuple[int, int], int]] = {}
            for h, i, j, c in cache["faltan"]:
                miss_hour.setdefault(h, {})[(int(i), int(j))] = int(c)
            times = sorted(_parse_iso(h) + timedelta(seconds=int(s))
                           for h, secs in cache["leidos"].items() for s in secs)
            self._index = (by_hour, miss_hour, times)
        return self._index

    def _last_file(self) -> datetime | None:
        _, _, times = self._build_index()
        candidates = [t for t in (self._latest_available, times[-1] if times else None) if t is not None]
        return max(candidates) if candidates else None

    def _hours(self, start: datetime, end: datetime) -> list[str]:
        """Horas completas (ISO) desde la de `start` hasta la de `end`, ambas incluidas."""
        out, h = [], _hour(start)
        while h <= end:
            out.append(_iso(h))
            h += timedelta(hours=1)
        return out

    def _window(self, end: datetime) -> tuple[list[str], int, int]:
        """(horas de la ventana, medias horas esperadas, medias horas leídas).

        Las esperadas son las de las horas completas de la ventana hasta la última media hora
        publicada: lo que aún no existe (IMERG temprano tarda unas 4 h) no cuenta como esperado,
        pero sí reduce la cobertura frente a la ventana pedida (ver near()).
        """
        start = end - timedelta(hours=self.window_hours)
        hours = self._hours(start, end)
        _, _, times = self._build_index()
        h0 = _parse_iso(hours[0])
        h1 = _parse_iso(hours[-1]) + timedelta(hours=1)
        done = bisect.bisect_left(times, h1) - bisect.bisect_left(times, h0)
        return hours, len(hours) * (60 // FILE_MINUTES), done

    def near(self, lat: float, lon: float, when: datetime | None) -> dict[str, Any] | None:
        """Lluvia (mm) en la celda IMERG del punto en las window_hours horas previas a `when`.

        Se suma por horas completas: desde la hora de (when − window_hours) hasta la hora de
        `when`, ambas incluidas. `cobertura` es la fracción de esas medias horas leídas con dato
        en esa celda (las que IMERG aún no ha publicado cuentan como faltantes). Devuelve
        {mm, cobertura, horas, celda} o None si no hay hora, región o ningún dato en la ventana.
        """
        if when is None:
            return None
        self.update()
        if self.region is None:
            return None
        end = when.astimezone(timezone.utc)
        hours, expected, done = self._window(end)
        if done <= 0 or expected <= 0:
            return None
        by_hour, miss_hour, _ = self._build_index()
        ij = cell_index(lat, lon)
        cents = sum(by_hour.get(h, {}).get(ij, 0) for h in hours)
        missing = sum(miss_hour.get(h, {}).get(ij, 0) for h in hours)
        valid = max(0, done - missing)
        if valid <= 0:
            return None
        clat, clon = cell_center(*ij)
        return {"mm": round(cents / 100.0, 1), "cobertura": round(valid / expected, 3),
                "horas": self.window_hours, "celda": [round(clat, 2), round(clon, 2)]}

    def map_payload(self, bbox: tuple[float, float, float, float]) -> dict[str, Any]:
        """Celdas con lluvia ≥ min_map_mm en las últimas window_hours horas (horas completas)."""
        self.update()
        end = self.now()
        hours, expected, done = self._window(end)
        by_hour, _, _ = self._build_index()
        agg: dict[tuple[int, int], int] = {}
        for h in hours:
            for ij, c in by_hour.get(h, {}).items():
                agg[ij] = agg.get(ij, 0) + c
        w, s, e, n = bbox
        cells = []
        for (i, j), c in agg.items():
            mm = c / 100.0
            la, lo = cell_center(i, j)
            if mm < self.min_map_mm or not (w <= lo <= e and s <= la <= n):
                continue
            cells.append([round(la, 2), round(lo, 2), round(mm, 1)])
        cells.sort(key=lambda x: -x[2])
        last = self._last_file()
        return {
            "horas": self.window_hours,
            "celda_grados": CELL_DEG,
            "minimo_mm": self.min_map_mm,
            "desde": hours[0],
            "hasta": _iso(end),
            "ultimo_dato": _iso(last + timedelta(minutes=FILE_MINUTES)) if last else None,
            "cobertura": round(done / expected, 3) if expected else 0.0,
            "maximo_mm": cells[0][2] if cells else 0.0,
            "celdas": cells[:MAX_MAP_CELLS],
            "truncado": len(cells) > MAX_MAP_CELLS,
        }

    def freshness(self) -> dict[str, Any]:
        self.update()
        last = self._last_file()
        if last is None:
            return {"estado": "desconocido", "ultimo": None,
                    "detalle": f"sin archivos en las últimas {self.lookback_hours:g} h"}
        age_min = (self.now() - last).total_seconds() / 60
        return {"estado": "atrasado" if age_min > self.stale_minutes else "ok", "ultimo": _iso(last),
                "detalle": f"última media hora publicada empezó hace {age_min / 60:.1f} h"}

    # -- interfaz de fuente -------------------------------------------------
    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        """La lluvia no se avisa sola: la fuente solo aporta contexto a los avisos y al mapa."""
        self.update()
        return [], []
