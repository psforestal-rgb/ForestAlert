"""NOAA GOES-19 GLM: rayos (destellos) cerca de los focos de calor, como contexto.

El Geostationary Lightning Mapper (GLM) de GOES-19 detecta el rayo total (dentro de la nube,
entre nubes y nube-tierra, sin distinguirlos) de día y de noche. Su producto de nivel 2
«Lightning Cluster-Filter Algorithm» (GLM-L2-LCFA) se publica cada 20 segundos, gratis y sin
cuenta, en el mismo bucket público de NOAA en AWS que el producto de focos (noaa-goes19).

No genera avisos por sí mismo: un rayo no es un incendio. Sirve para dos cosas:
- En cada aviso de incendio y en cada foco del mapa: cuántos destellos hubo a menos de
  `radius_km` en las `window_hours` horas previas a la primera detección del foco. Ayuda a
  valorar si un fuego pudo empezar por un rayo (en Costa Rica la gran mayoría de los incendios
  forestales los causa la gente) y a decidir a qué foco ir primero.
- Una capa del mapa con los destellos de las últimas `window_hours` horas, por celdas.

Datos guardados. Para no descargar lo mismo dos veces, state/glm.json guarda, durante
`retention_hours`, los archivos ya leídos y el número de destellos por hora y por celda de
`cell_deg` grados (0,05° ≈ 5,5 km por defecto) dentro de la región (bbox de las áreas y del mapa).
Cada archivo de 20 s pesa unos 0,4-0,5 MB: una hora son 180 archivos y de 69 MB (sin tormentas)
a 94 MB (con tormentas) según lo medido en diciembre de 2026. Se descargan en paralelo
(`workers`) con un tope de archivos y de tiempo por ejecución.

Precisión (ReadMe de NOAA para GLM de GOES-19 en madurez provisional, 13-3-2025): eficiencia
de detección media del 75 %, menor en algunas tormentas; 1,8 % de falsos eventos (reflejo del
sol en lagos, ríos, mar y granjas solares; amaneceres y atardeceres sobre el mar); error de
ubicación más probable de 3,7 km. El píxel del GLM mide unos 8 km en el nadir. Por eso las
celdas son de ~5 km y el radio por defecto es de 10 km. La hora de cada destello se toma del
inicio de su archivo (error < 20 s) y los recuentos se suman por horas completas.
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

from ..geo import Area, haversine_km
from ..http import Http
from ..models import Event
from .goes import _iso, _parse_iso, list_keys, scan_start

log = logging.getLogger(__name__)

DEFAULT_BUCKET = "noaa-goes19"
DEFAULT_PRODUCT = "GLM-L2-LCFA"
CACHE_VERSION = 1
FILE_SECONDS = 20  # cada archivo LCFA cubre 20 s
FILES_PER_HOUR = 3600 // FILE_SECONDS
MAX_MAP_CELLS = 6000


def _hour(dt: datetime) -> datetime:
    return dt.replace(minute=0, second=0, microsecond=0)


def read_flashes(data: bytes, bbox: tuple[float, float, float, float]) -> list[tuple[float, float]]:
    """(lat, lon) de los destellos de un archivo LCFA dentro del bbox.

    Lanza ValueError si el archivo no se puede leer o no tiene flash_lat / flash_lon.
    """
    import h5py
    import numpy as np

    try:
        f = h5py.File(io.BytesIO(data), "r")
    except OSError as exc:
        raise ValueError(f"archivo NetCDF/HDF5 no legible: {exc}") from exc
    with f:
        for name in ("flash_lat", "flash_lon"):
            if name not in f:
                raise ValueError(f"falta la variable {name}")
        lat = np.asarray(f["flash_lat"][...], dtype="float64").reshape(-1)
        lon = np.asarray(f["flash_lon"][...], dtype="float64").reshape(-1)
    if lat.shape != lon.shape:
        raise ValueError("flash_lat y flash_lon tienen tamaños distintos")
    w, s, e, n = bbox
    ok = np.isfinite(lat) & np.isfinite(lon) & (lon >= w) & (lon <= e) & (lat >= s) & (lat <= n)
    return list(zip(lat[ok].tolist(), lon[ok].tolist()))


class GlmSource:
    name = "glm"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.bucket = str(cfg.get("bucket") or DEFAULT_BUCKET).strip()
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", self.bucket):
            raise ValueError(f"glm.bucket no es un nombre de bucket válido: {self.bucket!r}")
        self.product = str(cfg.get("product") or DEFAULT_PRODUCT).strip()
        if self.product != DEFAULT_PRODUCT:
            raise ValueError(f"glm.product debe ser {DEFAULT_PRODUCT}")

        def num(key: str, default: float, lo: float, hi: float) -> float:
            try:
                v = float(cfg.get(key, default))
            except (TypeError, ValueError) as exc:
                raise ValueError(f"glm.{key} debe ser un número") from exc
            if not lo <= v <= hi:
                raise ValueError(f"glm.{key} debe estar entre {lo:g} y {hi:g}")
            return v

        self.lookback_hours = num("lookback_hours", 3, 1, 12)
        self.max_files = int(num("max_files_per_run", 600, 1, 2000))
        self.retention_hours = num("retention_hours", 48, 24, 168)
        self.cell_deg = num("cell_deg", 0.05, 0.01, 0.5)
        self.workers = int(num("workers", 8, 1, 16))
        self.radius_km = num("radius_km", 10, 1, 50)
        self.window_hours = num("window_hours", 24, 1, 72)
        if self.window_hours > self.retention_hours:
            raise ValueError("glm.window_hours no puede superar glm.retention_hours")
        self.stale_minutes = num("stale_minutes", 30, 5, 1440)
        self.time_budget_s = num("time_budget_seconds", 240, 30, 900)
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
        self._index: tuple[dict[str, list[tuple[int, int, int]]], list[datetime]] | None = None

    # -- configuración que fija App ----------------------------------------
    def set_region(self, bbox: tuple[float, float, float, float] | None) -> None:
        self.region = tuple(float(v) for v in bbox) if bbox else None

    def set_cache_dir(self, state_dir: Path) -> None:
        self.cache_path = Path(state_dir) / "glm.json"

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

    @property
    def errors(self) -> list[str]:
        return list(self._errors)

    # -- caché -------------------------------------------------------------
    def _empty_cache(self) -> dict[str, Any]:
        return {"version": CACHE_VERSION, "producto": self.product, "bucket": self.bucket,
                "region": list(self.region) if self.region else None, "celda": self.cell_deg,
                "leidos": {}, "celdas": []}

    def _load_cache(self) -> dict[str, Any]:
        if self._cache is not None:
            return self._cache
        cache = None
        if self.cache_path is not None and self.cache_path.is_file():
            try:
                cache = json.loads(self.cache_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.warning("GLM: caché %s ilegible (%s); se reconstruye", self.cache_path, exc)
                cache = None
        valid = (
            isinstance(cache, dict)
            and cache.get("version") == CACHE_VERSION
            and cache.get("producto") == self.product
            and cache.get("bucket") == self.bucket
            and cache.get("region") == (list(self.region) if self.region else None)
            and cache.get("celda") == self.cell_deg
            and isinstance(cache.get("leidos"), dict)
            and isinstance(cache.get("celdas"), list)
        )
        if cache is not None and not valid:
            log.info("GLM: la caché es de otra versión, región o tamaño de celda; se reconstruye")
        self._cache = cache if valid else self._empty_cache()
        return self._cache

    def _save_cache(self) -> None:
        if self.cache_path is None or not self.persist_cache or self._cache is None:
            return
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.cache_path.parent, prefix=".glm-", suffix=".json")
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
    def _available(self) -> dict[datetime, str]:
        """{inicio del archivo: clave} de las últimas lookback_hours horas."""
        now = self.now()
        since = now - timedelta(hours=self.lookback_hours)
        hour = _hour(since)
        out: dict[datetime, str] = {}
        while hour <= now:
            prefix = f"{self.product}/{hour:%Y}/{hour.timetuple().tm_yday:03d}/{hour:%H}/"
            for key in list_keys(self.http, self.base_url, prefix):
                start = scan_start(key)
                if start is None or start < since or start > now:
                    continue
                start = start.replace(microsecond=0)
                if start not in out or key > out[start]:
                    out[start] = key
            hour += timedelta(hours=1)
        return out

    @staticmethod
    def _read_key(start: datetime) -> tuple[str, int]:
        """(hora ISO, segundo dentro de la hora) con que se anota un archivo leído."""
        return _iso(_hour(start)), start.minute * 60 + start.second

    def _fetch_one(self, key: str) -> bytes:
        r = self.http.get(f"{self.base_url}/{key}")
        if r.status_code != 200:
            raise RuntimeError(f"HTTP {r.status_code}")
        return r.content

    def update(self) -> None:
        """Lee los archivos nuevos (una vez por ejecución)."""
        if self._updated:
            return
        self._updated = True
        if self.region is None:
            self._errors.append("GLM: falta la región de consulta")
            return
        cache = self._load_cache()
        now = self.now()
        try:
            available = self._available()
        except Exception as exc:  # noqa: BLE001 - se informa como error de la fuente
            self._errors.append(f"GLM: {exc}")
            log.error("GLM: no se pudo listar %s: %s", self.bucket, exc)
            available = {}
        if available:
            self._latest_available = max(available)
        read_sets = {h: set(v) for h, v in cache["leidos"].items()}
        pending = sorted((t for t in available
                          if self._read_key(t)[1] not in read_sets.get(self._read_key(t)[0], set())),
                         reverse=True)
        skipped = max(0, len(pending) - self.max_files)
        pending = pending[: self.max_files]  # los más recientes primero
        counts: dict[tuple[str, int, int], int] = {}
        read = failed = flashes = 0
        downloaded = 0
        t0 = time.monotonic()
        out_of_time = 0
        batch = max(1, self.workers * 4)
        with ThreadPoolExecutor(max_workers=self.workers) as pool:
            for i in range(0, len(pending), batch):
                if time.monotonic() - t0 > self.time_budget_s:
                    out_of_time = len(pending) - i
                    break
                chunk = pending[i:i + batch]
                futures = [(t, pool.submit(self._fetch_one, available[t])) for t in chunk]
                for t, fut in futures:
                    try:
                        data = fut.result()
                        downloaded += len(data)
                        pts = read_flashes(data, self.region)
                    except Exception as exc:  # noqa: BLE001 - un archivo dañado no detiene el resto
                        failed += 1
                        if len(self._errors) < 5:
                            self._errors.append(f"GLM {_iso(t)}: {exc}")
                        log.warning("GLM %s: %s", _iso(t), exc)
                        continue
                    read += 1
                    hour_iso, sec = self._read_key(t)
                    read_sets.setdefault(hour_iso, set()).add(sec)
                    flashes += len(pts)
                    for la, lo in pts:
                        k = (hour_iso, math.floor(la / self.cell_deg), math.floor(lo / self.cell_deg))
                        counts[k] = counts.get(k, 0) + 1
        if out_of_time:
            log.warning("GLM: %d archivos sin leer por el tope de tiempo (%g s)", out_of_time, self.time_budget_s)
        # Suma a las celdas guardadas.
        merged: dict[tuple[str, int, int], int] = {}
        for h, i, j, n in cache["celdas"]:
            merged[(h, int(i), int(j))] = merged.get((h, int(i), int(j)), 0) + int(n)
        for k, n in counts.items():
            merged[k] = merged.get(k, 0) + n
        # Retención: se descartan las horas anteriores a retention_hours.
        cutoff = _iso(_hour(now - timedelta(hours=self.retention_hours)))
        pruned = any(h < cutoff for h in read_sets) or any(k[0] < cutoff for k in merged)
        cache["leidos"] = {h: sorted(v) for h, v in sorted(read_sets.items()) if h >= cutoff}
        cache["celdas"] = [[h, i, j, n] for (h, i, j), n in sorted(merged.items()) if h >= cutoff]
        self._index = None
        self.last_run = {
            "disponibles": len(available),
            "leidos": read,
            "fallidos": failed,
            "omitidos_por_tope": skipped + out_of_time,
            "mb_descargados": round(downloaded / 1e6, 1),
            "destellos_region": flashes,
            "segundos": round(time.monotonic() - t0, 1),
        }
        log.info("GLM: %d archivos leídos (%.1f MB, %.1f s), %d destellos en la región, %d fallidos",
                 read, downloaded / 1e6, self.last_run["segundos"], flashes, failed)
        if read or pruned or (self.cache_path is not None and not self.cache_path.exists()):
            try:
                self._save_cache()
            except OSError as exc:
                log.warning("GLM: no se pudo guardar la caché: %s", exc)

    # -- consultas -----------------------------------------------------------
    def _build_index(self) -> tuple[dict[str, list[tuple[int, int, int]]], list[datetime]]:
        """Celdas agrupadas por hora y lista ordenada de los inicios de archivo leídos."""
        if self._index is None:
            cache = self._load_cache()
            by_hour: dict[str, list[tuple[int, int, int]]] = {}
            for h, i, j, n in cache["celdas"]:
                by_hour.setdefault(h, []).append((int(i), int(j), int(n)))
            times = sorted(_parse_iso(h) + timedelta(seconds=int(s))
                           for h, secs in cache["leidos"].items() for s in secs)
            self._index = (by_hour, times)
        return self._index

    def _last_file(self) -> datetime | None:
        _, times = self._build_index()
        candidates = [t for t in (self._latest_available, times[-1] if times else None) if t is not None]
        return max(candidates) if candidates else None

    def coverage(self, start: datetime, end: datetime) -> float:
        """Fracción de los archivos de 20 s con inicio en [start, end) que se han leído (0-1).

        El final se recorta al último archivo publicado: lo que aún no existe no cuenta como hueco.
        """
        self.update()
        _, times = self._build_index()
        last = self._last_file()
        if last is not None:
            end = min(end, last + timedelta(seconds=FILE_SECONDS))
        expected = (end - start).total_seconds() / FILE_SECONDS
        if expected <= 0:
            return 0.0
        done = bisect.bisect_left(times, end) - bisect.bisect_left(times, start)
        return min(1.0, done / expected)

    def _hours(self, start: datetime, end: datetime) -> list[str]:
        """Horas completas (ISO) desde la de `start` hasta la de `end`, ambas incluidas."""
        out, h = [], _hour(start)
        while h <= end:
            out.append(_iso(h))
            h += timedelta(hours=1)
        return out

    def _center(self, i: int, j: int) -> tuple[float, float]:
        return (i + 0.5) * self.cell_deg, (j + 0.5) * self.cell_deg

    def near(self, lat: float, lon: float, when: datetime | None) -> dict[str, Any] | None:
        """Destellos a ≤ radius_km del punto en las window_hours horas previas a `when`.

        Se cuentan por horas completas: desde la hora de (when − window_hours) hasta la hora de
        `when`, ambas incluidas, y por el centro de cada celda. Devuelve
        {n, cobertura, radio_km, horas, ultimo} o None si no hay hora, región o ningún archivo leído
        en la ventana.
        """
        if when is None:
            return None
        self.update()
        if self.region is None:
            return None
        end = when.astimezone(timezone.utc)
        start = end - timedelta(hours=self.window_hours)
        cov = self.coverage(start, end)
        if cov <= 0:
            return None
        by_hour, _ = self._build_index()
        dlat = self.radius_km / 111.0 + self.cell_deg
        dlon = dlat / max(0.05, math.cos(math.radians(lat)))
        n = 0
        last = None
        for h in self._hours(start, end):
            for i, j, count in by_hour.get(h, ()):
                la, lo = self._center(i, j)
                if abs(la - lat) > dlat or abs(lo - lon) > dlon:
                    continue
                if haversine_km(lat, lon, la, lo) <= self.radius_km:
                    n += count
                    last = h
        return {"n": n, "cobertura": round(cov, 3), "radio_km": self.radius_km, "horas": self.window_hours,
                "ultima_hora": last}

    def map_payload(self, bbox: tuple[float, float, float, float]) -> dict[str, Any]:
        """Celdas con destellos en las últimas window_hours horas (horas completas) dentro del bbox."""
        self.update()
        end = self.now()
        start = end - timedelta(hours=self.window_hours)
        by_hour, _ = self._build_index()
        w, s, e, n = bbox
        agg: dict[tuple[int, int], list[Any]] = {}
        for h in self._hours(start, end):
            for i, j, count in by_hour.get(h, ()):
                cell = agg.setdefault((i, j), [0, h])
                cell[0] += count
                cell[1] = max(cell[1], h)
        cells, total = [], 0
        for (i, j), (count, last) in agg.items():
            la, lo = self._center(i, j)
            if not (w <= lo <= e and s <= la <= n):
                continue
            total += count
            cells.append([round(la, 4), round(lo, 4), count, last])
        cells.sort(key=lambda c: (-c[2], c[3]))
        return {
            "horas": self.window_hours,
            "celda_grados": self.cell_deg,
            "radio_km": self.radius_km,
            "desde": _iso(_hour(start)),
            "hasta": _iso(end),
            "total": total,
            "cobertura": round(self.coverage(start, end), 3),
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
                "detalle": f"último archivo hace {age_min:.0f} min"}

    # -- interfaz de fuente -------------------------------------------------
    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        """Los rayos no se avisan solos: la fuente solo aporta contexto a los avisos y al mapa."""
        self.update()
        return [], []
