"""Pronóstico de riesgo meteorológico de incendio con Open-Meteo (gratis, sin clave).

Índice: Fosberg Fire Weather Index (FFWI; Fosberg 1978), calculado hora a hora
con temperatura, humedad relativa y viento a 10 m del pronóstico. Es un índice
meteorológico: no considera el estado del combustible ni la sequía acumulada,
por eso se presenta como "condiciones favorables a la propagación", no como
certeza de incendio. Rango habitual 0-100; >= 50 suele considerarse significativo.

Funcionamiento:
- Rejilla regular de puntos (grid_km, p. ej. 15 km) sobre las áreas indicadas en
  grid_within (p. ej. el límite terrestre del país), más fina (fine_grid_km) en
  las áreas de fine_grid_areas (p. ej. la zona prioritaria).
- Una consulta multipunto a Open-Meteo (en lotes) con 8 días de pronóstico. El
  resultado se guarda en cache_file y se reutiliza durante refresh_hours para no
  agotar la cuota gratuita; si una actualización falla se usa la última copia
  mientras no supere max_stale_hours (avisándolo).
- Para cada área y cada día de los próximos forecast_days (zona horaria local)
  se toma el FFWI máximo de sus puntos desde la hora actual. Si alcanza un
  umbral se genera un evento por (área, día, nivel): un mismo día solo se vuelve
  a avisar si sube de nivel.
- Con exclusive_areas, cada punto se asigna al área de mayor prioridad que lo
  contiene y que vigila el riesgo, como las detecciones.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import tempfile
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..geo import Area
from ..http import Http
from ..models import Event

log = logging.getLogger(__name__)

API_URL = "https://api.open-meteo.com/v1/forecast"
FETCH_DAYS = 8  # días UTC pedidos: cubren 7 días locales completos en América
MAP_DAYS = 7  # días locales que se publican en el mapa
CACHE_VERSION = 1
_KM_PER_DEG = 111.32


def fosberg_ffwi(temp_f: float, rh: float, wind_mph: float) -> float:
    """FFWI de Fosberg. temp en °F, humedad relativa en %, viento en mph."""
    h = min(100.0, max(0.0, rh))
    t = temp_f
    if h < 10:
        m = 0.03229 + 0.281073 * h - 0.000578 * h * t
    elif h <= 50:
        m = 2.22749 + 0.160107 * h - 0.01478 * t
    else:
        m = 21.0606 + 0.005565 * h * h - 0.00035 * h * t - 0.483199 * h
    m = max(0.0, m)
    x = m / 30.0
    eta = max(0.0, 1 - 2 * x + 1.5 * x * x - 0.5 * x ** 3)
    return eta * math.sqrt(1 + wind_mph * wind_mph) / 0.3002


def f_to_c(f: float) -> float:
    return (f - 32) * 5 / 9


@dataclass(frozen=True)
class GridPoint:
    lat: float
    lon: float
    km: float  # separación de la rejilla a la que pertenece
    areas: tuple[str, ...]  # áreas que lo contienen, de mayor a menor prioridad


@dataclass
class DayPeak:
    ffwi: float
    when: datetime  # UTC
    temp_f: float
    rh: float
    wind_mph: float


def _lattice(bbox: tuple[float, float, float, float], km: float, ref_lat: float) -> list[tuple[float, float]]:
    """Puntos de una rejilla alineada globalmente (múltiplos de la separación)."""
    w, s, e, n = bbox
    dlat = km / _KM_PER_DEG
    dlon = km / (_KM_PER_DEG * max(0.05, math.cos(math.radians(ref_lat))))
    pts = []
    for i in range(math.ceil(s / dlat), math.floor(n / dlat) + 1):
        for j in range(math.ceil(w / dlon), math.floor(e / dlon) + 1):
            pts.append((round(i * dlat, 4), round(j * dlon, 4)))
    return pts


def build_grid(
    areas: list[Area],
    grid_km: float,
    fine_km: float | None = None,
    fine_ids: list[str] | None = None,
    within_ids: list[str] | None = None,
) -> list[GridPoint]:
    by_prio = sorted(areas, key=lambda a: a.priority)
    ids = {a.id for a in areas}
    for name, lst in (("grid_within", within_ids), ("fine_grid_areas", fine_ids)):
        unknown = set(lst or []) - ids
        if unknown:
            raise ValueError(f"fire_weather.{name}: áreas desconocidas {sorted(unknown)}")
    mask = [a for a in areas if a.id in within_ids] if within_ids else list(areas)
    fine = [a for a in areas if a.id in (fine_ids or [])] if fine_km else []
    if not mask:
        return []
    w = min(a.bbox[0] for a in mask)
    s = min(a.bbox[1] for a in mask)
    e = max(a.bbox[2] for a in mask)
    n = max(a.bbox[3] for a in mask)
    ref_lat = (s + n) / 2

    def in_mask(lat: float, lon: float) -> bool:
        return any(a.contains(lat, lon) for a in mask)

    raw: list[tuple[float, float, float]] = []
    for lat, lon in _lattice((w, s, e, n), grid_km, ref_lat):
        if in_mask(lat, lon) and not any(f.contains(lat, lon) for f in fine):
            raw.append((lat, lon, grid_km))
    for f in fine:
        for lat, lon in _lattice(f.bbox, fine_km, ref_lat):
            if f.contains(lat, lon) and in_mask(lat, lon):
                raw.append((lat, lon, fine_km))

    seen: set[tuple[float, float]] = set()
    points: list[GridPoint] = []
    for lat, lon, km in raw:
        if (lat, lon) in seen:
            continue
        seen.add((lat, lon))
        points.append(GridPoint(lat, lon, km, tuple(a.id for a in by_prio if a.contains(lat, lon))))
    # Áreas pequeñas sin ningún punto: se añade uno interior.
    for a in by_prio:
        if not any(a.id in p.areas for p in points):
            lat, lon = a.sample_points(1)[0]
            if (lat, lon) not in seen:
                seen.add((lat, lon))
                points.append(GridPoint(lat, lon, fine_km or grid_km,
                                        tuple(x.id for x in by_prio if x.contains(lat, lon)) or (a.id,)))
    return points


def _points_hash(points: list[GridPoint]) -> str:
    payload = json.dumps([[p.lat, p.lon] for p in points], separators=(",", ":"))
    return hashlib.sha1(payload.encode()).hexdigest()


class FireWeatherSource:
    name = "fire_weather"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.grid_km = float(cfg.get("grid_km", 15))
        if not (1 <= self.grid_km <= 200):
            raise ValueError("fire_weather.grid_km debe estar entre 1 y 200")
        fine = cfg.get("fine_grid_km")
        self.fine_km = float(fine) if fine not in (None, "") else None
        if self.fine_km is not None and not (1 <= self.fine_km <= self.grid_km):
            raise ValueError("fire_weather.fine_grid_km debe estar entre 1 y grid_km")
        self.fine_ids = [str(x) for x in cfg.get("fine_grid_areas") or []]
        self.within_ids = [str(x) for x in cfg.get("grid_within") or []]
        self.forecast_days = int(cfg.get("forecast_days", 3))
        if not (1 <= self.forecast_days <= MAP_DAYS):
            raise ValueError(f"fire_weather.forecast_days debe estar entre 1 y {MAP_DAYS}")
        levels = cfg.get("levels") or {"alto": 50, "muy alto": 75}
        self.levels = sorted(((str(k), float(v)) for k, v in levels.items()), key=lambda kv: kv[1])
        if not self.levels:
            raise ValueError("fire_weather.levels no puede estar vacío")
        self.refresh_hours = float(cfg.get("refresh_hours", 3))
        self.max_stale_hours = float(cfg.get("max_stale_hours", 24))
        self.batch_size = max(1, min(1000, int(cfg.get("batch_size", 100))))
        self.max_points = int(cfg.get("max_points", 1500))
        self._now = now
        self.tz = ZoneInfo("UTC")
        self.exclusive = True
        self.areas: list[Area] = []
        self.points: list[GridPoint] = []
        self.cache_file: Path | None = None
        self.persist_cache = True
        self._forecast: dict[str, Any] | None = None  # {"fetched_at", "hash", "time", "data"}
        self._ffwi: list[list[float | None]] | None = None
        self._run_loaded = False
        self._run_error: str | None = None

    # ----------------------------------------------------------- preparación
    def prepare(self, areas: list[Area], exclusive: bool, tz_name: str, cache_file: Path | None) -> None:
        self.areas = sorted(areas, key=lambda a: a.priority)
        self.exclusive = exclusive
        try:
            self.tz = ZoneInfo(tz_name)
        except (ZoneInfoNotFoundError, ValueError):
            self.tz = ZoneInfo("UTC")
        self.cache_file = cache_file
        self.points = build_grid(areas, self.grid_km, self.fine_km, self.fine_ids, self.within_ids)
        if len(self.points) > self.max_points:
            raise ValueError(
                f"fire_weather: la rejilla tiene {len(self.points)} puntos (> max_points {self.max_points}); "
                "aumente grid_km para no agotar la cuota gratuita de Open-Meteo"
            )
        log.info("Riesgo meteorológico: rejilla de %d puntos", len(self.points))

    def begin_run(self) -> None:
        self._run_loaded = False
        self._run_error = None

    def now(self) -> datetime:
        return self._now or datetime.now(timezone.utc)

    def level_for(self, value: float) -> str | None:
        lvl = None
        for name, threshold in self.levels:
            if value >= threshold:
                lvl = name
        return lvl

    # ------------------------------------------------------------- descarga
    def _download(self) -> dict[str, Any]:
        times: list[str] | None = None
        data: list[list[list[float | None]]] = []
        for start in range(0, len(self.points), self.batch_size):
            chunk = self.points[start : start + self.batch_size]
            params = {
                "latitude": ",".join(f"{p.lat:.4f}" for p in chunk),
                "longitude": ",".join(f"{p.lon:.4f}" for p in chunk),
                "hourly": "temperature_2m,relative_humidity_2m,wind_speed_10m",
                "temperature_unit": "fahrenheit",
                "wind_speed_unit": "mph",
                "timezone": "UTC",
                "forecast_days": FETCH_DAYS,
            }
            r = self.http.get(API_URL, params=params)
            if r.status_code != 200:
                raise RuntimeError(f"Open-Meteo HTTP {r.status_code}: {r.text[:200]!r}")
            payload = r.json()
            items = payload if isinstance(payload, list) else [payload]
            if len(items) != len(chunk):
                raise RuntimeError(f"Open-Meteo devolvió {len(items)} ubicaciones para {len(chunk)} pedidas")
            for item in items:
                hourly = item.get("hourly") if isinstance(item, dict) else None
                if not hourly or "time" not in hourly:
                    raise RuntimeError(f"Open-Meteo sin 'hourly': {str(item)[:200]}")
                if times is None:
                    times = list(hourly["time"])
                elif list(hourly["time"]) != times:
                    raise RuntimeError("Open-Meteo devolvió horas distintas entre ubicaciones")
                cols = [hourly.get(k) or [] for k in ("temperature_2m", "relative_humidity_2m", "wind_speed_10m")]
                if any(len(c) != len(times) for c in cols):
                    raise RuntimeError("Open-Meteo: series horarias incompletas")
                data.append(cols)
        return {
            "version": CACHE_VERSION,
            "fetched_at": self.now().timestamp(),
            "hash": _points_hash(self.points),
            "time": times or [],
            "data": data,
        }

    def _read_cache(self) -> dict[str, Any] | None:
        if not self.cache_file or not self.cache_file.exists():
            return None
        try:
            c = json.loads(self.cache_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            log.warning("Caché de pronóstico ilegible (%s); se ignora", exc)
            return None
        if c.get("version") != CACHE_VERSION or c.get("hash") != _points_hash(self.points):
            return None
        return c

    def _write_cache(self, c: dict[str, Any]) -> None:
        if not self.cache_file or not self.persist_cache:
            return
        self.cache_file.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.cache_file.parent, prefix=".forecast-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(c, fh, separators=(",", ":"))
            os.replace(tmp, self.cache_file)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _age_h(self, c: dict[str, Any]) -> float:
        return (self.now().timestamp() - float(c["fetched_at"])) / 3600

    def _set_forecast(self, c: dict[str, Any]) -> None:
        self._forecast = c
        ffwi: list[list[float | None]] = []
        for temps, rhs, winds in c["data"]:
            row: list[float | None] = []
            for t, h, w in zip(temps, rhs, winds):
                row.append(None if None in (t, h, w) else fosberg_ffwi(float(t), float(h), float(w)))
            ffwi.append(row)
        self._ffwi = ffwi

    def ensure_forecast(self) -> str | None:
        """Carga el pronóstico (memoria, caché o Open-Meteo). Devuelve un texto de
        error si la actualización falló (aunque se use una copia anterior)."""
        if self._run_loaded:
            return self._run_error
        self._run_loaded = True
        self._run_error = None
        if not self.points:
            self._run_error = "Riesgo: la rejilla no tiene puntos"
            return self._run_error
        current = self._forecast if self._forecast and self._forecast.get("hash") == _points_hash(self.points) else None
        if current is None:
            current = self._read_cache()
        if current is not None and self._age_h(current) < self.refresh_hours:
            if current is not self._forecast:
                self._set_forecast(current)
            return None
        try:
            fresh = self._download()
        except Exception as exc:  # noqa: BLE001
            log.error("Open-Meteo: %s", exc)
            if current is not None and self._age_h(current) < self.max_stale_hours:
                if current is not self._forecast:
                    self._set_forecast(current)
                self._run_error = (
                    f"Open-Meteo: {exc}; se usa el pronóstico de hace {self._age_h(current):.1f} h"
                )
            else:
                self._forecast = None
                self._ffwi = None
                self._run_error = f"Open-Meteo: {exc}"
            return self._run_error
        self._set_forecast(fresh)
        self._write_cache(fresh)
        return None

    # -------------------------------------------------------------- cálculo
    def local_days(self) -> list[date]:
        today = self.now().astimezone(self.tz).date()
        return [today + timedelta(days=i) for i in range(MAP_DAYS)]

    def daily_peaks(self) -> list[dict[date, DayPeak]]:
        """Por punto: FFWI máximo de cada día local, solo con horas >= ahora."""
        if not self._forecast or self._ffwi is None:
            return []
        start = self.now().replace(minute=0, second=0, microsecond=0)
        days = set(self.local_days())
        whens = [datetime.fromisoformat(t).replace(tzinfo=timezone.utc) for t in self._forecast["time"]]
        local_dates = [w.astimezone(self.tz).date() for w in whens]
        out: list[dict[date, DayPeak]] = []
        for (temps, rhs, winds), row in zip(self._forecast["data"], self._ffwi):
            peaks: dict[date, DayPeak] = {}
            for k, v in enumerate(row):
                if v is None or whens[k] < start or local_dates[k] not in days:
                    continue
                d = local_dates[k]
                if d not in peaks or v > peaks[d].ffwi:
                    peaks[d] = DayPeak(v, whens[k], float(temps[k]), float(rhs[k]), float(winds[k]))
            out.append(peaks)
        return out

    def _owned_points(self, area: Area, by_priority_only: bool = False) -> list[int]:
        """Índices de puntos cuyo riesgo se avisa en `area`.

        Con exclusividad, un punto se cede a las áreas de mayor prioridad que también
        avisan riesgo. Con `by_priority_only` (mapa de un área que no avisa riesgo) se
        cede a cualquier área de mayor prioridad, para no repetir el mismo punto.
        """
        higher = {
            a.id for a in self.areas
            if a.id != area.id and a.priority < area.priority
            and (by_priority_only or a.uses_source(self.name))
        } if self.exclusive else set()
        return [
            i for i, p in enumerate(self.points)
            if area.id in p.areas and not (higher & set(p.areas))
        ]

    def fetch(self, area: Area, by_priority_only: bool = False) -> tuple[list[Event], list[str]]:
        error = self.ensure_forecast()
        errors = [error] if error else []
        if self._ffwi is None:
            return [], errors
        idx = self._owned_points(area, by_priority_only)
        if not idx:
            return [], errors
        peaks = self.daily_peaks()
        events: list[Event] = []
        lowest = self.levels[0][1]
        for d in self.local_days()[: self.forecast_days]:
            best: tuple[DayPeak, GridPoint] | None = None
            n_risk = 0
            for i in idx:
                pk = peaks[i].get(d)
                if pk is None:
                    continue
                if pk.ffwi >= lowest:
                    n_risk += 1
                if best is None or pk.ffwi > best[0].ffwi:
                    best = (pk, self.points[i])
            if best is None:
                continue
            pk, pt = best
            level = self.level_for(pk.ffwi)
            if not level:
                continue
            events.append(
                Event(
                    kind="fire_weather",
                    source="Open-Meteo / FFWI",
                    key=f"ffwi:{area.id}:{d.isoformat()}:{level}",
                    lat=pt.lat,
                    lon=pt.lon,
                    when=pk.when,
                    confidence=level,
                    attrs={
                        "date": d.isoformat(),
                        "ffwi": round(pk.ffwi, 1),
                        "level": level,
                        "lowest_level": self.levels[0][0],
                        "temp_c": round(f_to_c(pk.temp_f), 1),
                        "rh": round(pk.rh),
                        "wind_kmh": round(pk.wind_mph * 1.609344),
                        "points_at_risk": n_risk,
                        "points_total": len(idx),
                    },
                )
            )
        return events, errors

    # ---------------------------------------------------------------- mapa
    def map_payload(self) -> dict[str, Any]:
        """Datos para la página web: valores diarios por punto de la rejilla."""
        error = self.ensure_forecast()
        days = self.local_days()
        payload: dict[str, Any] = {
            "dias": [d.isoformat() for d in days],
            "dias_alerta": self.forecast_days,
            "umbrales": {name: v for name, v in self.levels},
            "pronostico_utc": None,
            "error": error,
            "puntos": [],
        }
        if self._forecast is None:
            return payload
        payload["pronostico_utc"] = datetime.fromtimestamp(
            float(self._forecast["fetched_at"]), timezone.utc
        ).isoformat(timespec="seconds").replace("+00:00", "Z")
        for p, peaks in zip(self.points, self.daily_peaks()):
            vals = []
            for d in days:
                pk = peaks.get(d)
                if pk is None:
                    vals.append(None)
                else:
                    vals.append([
                        round(pk.ffwi, 1),
                        pk.when.isoformat(timespec="minutes").replace("+00:00", "Z"),
                        round(f_to_c(pk.temp_f), 1),
                        round(pk.rh),
                        round(pk.wind_mph * 1.609344),
                    ])
            payload["puntos"].append(
                {"lat": p.lat, "lon": p.lon, "km": p.km, "area": p.areas[0] if p.areas else None, "d": vals}
            )
        return payload
