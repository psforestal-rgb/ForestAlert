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

Además del FFWI (el índice de los avisos), la página muestra dos índices de
referencia calculados con los mismos datos (ver forestalert/indices.py):
- Índice de Chandler (CBI), horario: máximo del día y valores a las 6, 12 y 18 h.
- Fire Weather Index canadiense (FWI), diario, con la meteorología del mediodía
  local y la lluvia de las 24 h anteriores. Sus códigos de humedad se arrastran
  de un día a otro y se guardan en fwi.json, junto al caché. La primera vez
  (o tras más de dos días sin ejecutarse) se reconstruyen con spinup_days días de
  datos pasados de Open-Meteo, en lotes pequeños y espaciados para no superar el
  límite por minuto de la cuota gratuita. Se activa con fwi: true.
Ninguno de los dos cambia los avisos: los mensajes siguen usando solo el FFWI.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import tempfile
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ..geo import Area
from ..http import Http
from ..indices import (
    CBI_CLASSES,
    FWI_CLASSES,
    FwiCodes,
    chandler_cbi,
    fosberg_ffwi,
    fwi_day,
)
from ..models import Event

log = logging.getLogger(__name__)

API_URL = "https://api.open-meteo.com/v1/forecast"
FETCH_DAYS = 8  # días UTC pedidos: cubren 7 días locales completos en América
PAST_DAYS = 2  # días pasados en la misma consulta: lluvia y mediodías para el FWI (no cambia la cuota)
MAP_DAYS = 7  # días locales que se publican en el mapa
FIXED_HOURS = (6, 12, 18)  # horas locales con valor propio en el mapa (como el visor del SINAC)
CACHE_VERSION = 2
FWI_STATE_VERSION = 1
FWI_KEEP_DAYS = 10  # días de resultados del FWI que se conservan en el estado (para el historial)
SPINUP_RETRY_HOURS = 6.0  # tras un fallo de la reconstrucción del FWI, esperar esto antes de reintentar
_KM_PER_DEG = 111.32
_HOURLY = ("temperature_2m", "relative_humidity_2m", "wind_speed_10m", "precipitation")

__all__ = ["FireWeatherSource", "GridPoint", "DayPeak", "build_grid", "fosberg_ffwi", "f_to_c"]


def f_to_c(f: float) -> float:
    return (f - 32) * 5 / 9


def mph_to_kmh(v: float) -> float:
    return v * 1.609344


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
        # FWI canadiense (opcional): estado de los códigos y reconstrucción inicial.
        fwi_on = cfg.get("fwi", False)
        self.fwi_enabled = fwi_on if isinstance(fwi_on, bool) else str(fwi_on).strip().lower() in {"1", "true", "yes", "si", "sí", "on"}
        self.spinup_days = int(cfg.get("spinup_days", 60))
        if not (7 <= self.spinup_days <= 92):
            raise ValueError("fire_weather.spinup_days debe estar entre 7 y 92 (límite de Open-Meteo)")
        self.spinup_batch_size = max(1, min(200, int(cfg.get("spinup_batch_size", 20))))
        self.spinup_pause_s = max(0.0, float(cfg.get("spinup_pause_s", 15)))
        self._now = now
        self.tz = ZoneInfo("UTC")
        self.exclusive = True
        self.areas: list[Area] = []
        self.points: list[GridPoint] = []
        self.cache_file: Path | None = None
        self.fwi_state_file: Path | None = None
        self.persist_cache = True
        self._forecast: dict[str, Any] | None = None  # {"fetched_at", "hash", "time", "data"}
        self._ffwi: list[list[float | None]] | None = None
        self._cbi: list[list[float | None]] | None = None
        self._whens: list[datetime] = []
        self._tindex: dict[datetime, int] = {}
        self._fwi_state: dict[str, Any] | None = None
        self._fwi_days: list[dict[date, list[float]]] | None = None  # por punto: fecha -> [ffmc, dmc, dc, isi, bui, fwi]
        self._fwi_error: str | None = None
        self._fwi_info: str | None = None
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
        # Estado del FWI junto al caché del pronóstico (state/fwi.json con la configuración de serie).
        self.fwi_state_file = cache_file.parent / "fwi.json" if cache_file is not None else None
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
    def _hourly_request(self, chunk: list[GridPoint], extra: dict[str, Any]) -> list[dict[str, Any]]:
        params = {
            "latitude": ",".join(f"{p.lat:.4f}" for p in chunk),
            "longitude": ",".join(f"{p.lon:.4f}" for p in chunk),
            "hourly": ",".join(_HOURLY),
            "timezone": "UTC",
            **extra,
        }
        r = self.http.get(API_URL, params=params)
        if r.status_code != 200:
            raise RuntimeError(f"Open-Meteo HTTP {r.status_code}: {r.text[:200]!r}")
        payload = r.json()
        items = payload if isinstance(payload, list) else [payload]
        if len(items) != len(chunk):
            raise RuntimeError(f"Open-Meteo devolvió {len(items)} ubicaciones para {len(chunk)} pedidas")
        return items

    @staticmethod
    def _columns(item: Any, times: list[str] | None) -> tuple[list[str], list[list[float | None]]]:
        hourly = item.get("hourly") if isinstance(item, dict) else None
        if not hourly or "time" not in hourly:
            raise RuntimeError(f"Open-Meteo sin 'hourly': {str(item)[:200]}")
        t = list(hourly["time"])
        if times is not None and t != times:
            raise RuntimeError("Open-Meteo devolvió horas distintas entre ubicaciones")
        cols: list[list[float | None]] = []
        for k in _HOURLY:
            col = hourly.get(k)
            if col is None and k == "precipitation":
                col = [None] * len(t)  # sin lluvia no hay FWI, pero el FFWI sigue
            col = list(col or [])
            if len(col) != len(t):
                raise RuntimeError("Open-Meteo: series horarias incompletas")
            cols.append(col)
        return t, cols

    def _download(self) -> dict[str, Any]:
        times: list[str] | None = None
        data: list[list[list[float | None]]] = []
        for start in range(0, len(self.points), self.batch_size):
            chunk = self.points[start : start + self.batch_size]
            items = self._hourly_request(chunk, {
                "temperature_unit": "fahrenheit",
                "wind_speed_unit": "mph",
                "forecast_days": FETCH_DAYS,
                "past_days": PAST_DAYS,
            })
            for item in items:
                times, cols = self._columns(item, times)
                data.append(cols)
        return {
            "version": CACHE_VERSION,
            "fetched_at": self.now().timestamp(),
            "hash": _points_hash(self.points),
            "time": times or [],
            "data": data,  # por punto: [temperatura °F, humedad %, viento mph, lluvia mm]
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

    def _write_json(self, path: Path | None, c: dict[str, Any]) -> None:
        if not path or not self.persist_cache:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.stem}-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(c, fh, separators=(",", ":"))
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _write_cache(self, c: dict[str, Any]) -> None:
        self._write_json(self.cache_file, c)

    def _age_h(self, c: dict[str, Any]) -> float:
        return (self.now().timestamp() - float(c["fetched_at"])) / 3600

    def _set_forecast(self, c: dict[str, Any]) -> None:
        self._forecast = c
        self._whens = [datetime.fromisoformat(t).replace(tzinfo=timezone.utc) for t in c["time"]]
        self._tindex = {w: k for k, w in enumerate(self._whens)}
        ffwi: list[list[float | None]] = []
        cbi: list[list[float | None]] = []
        for temps, rhs, winds, *_ in c["data"]:
            row: list[float | None] = []
            crow: list[float | None] = []
            for t, h, w in zip(temps, rhs, winds):
                row.append(None if None in (t, h, w) else fosberg_ffwi(float(t), float(h), float(w)))
                crow.append(None if None in (t, h) else chandler_cbi(f_to_c(float(t)), float(h)))
            ffwi.append(row)
            cbi.append(crow)
        self._ffwi = ffwi
        self._cbi = cbi
        self._fwi_days = None  # se recalcula con el pronóstico nuevo

    def _clear_forecast(self) -> None:
        self._forecast = None
        self._ffwi = None
        self._cbi = None
        self._whens = []
        self._tindex = {}
        self._fwi_days = None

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
            self._update_fwi()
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
                self._update_fwi()
            else:
                self._clear_forecast()
                self._run_error = f"Open-Meteo: {exc}"
            return self._run_error
        self._set_forecast(fresh)
        self._write_cache(fresh)
        self._update_fwi()
        return None

    # -------------------------------------------------------- FWI canadiense
    def _local_noon_utc(self, d: date) -> datetime:
        return datetime(d.year, d.month, d.day, 12, tzinfo=self.tz).astimezone(timezone.utc)

    def _local_hour_utc(self, d: date, hour: int) -> datetime:
        return datetime(d.year, d.month, d.day, hour, tzinfo=self.tz).astimezone(timezone.utc)

    @staticmethod
    def _noon_inputs(
        whens: list[datetime], tindex: dict[datetime, int], cols: list[list[float | None]],
        noon: datetime, metric: bool,
    ) -> tuple[float, float, float, float] | None:
        """(temp °C, humedad %, viento km/h, lluvia 24 h mm) del mediodía; None si falta algo."""
        k = tindex.get(noon)
        if k is None or k < 23:
            return None
        temps, rhs, winds, precs = cols[0], cols[1], cols[2], cols[3]
        t, h, w = temps[k], rhs[k], winds[k]
        window = precs[k - 23 : k + 1]
        if None in (t, h, w) or len(window) != 24 or any(v is None for v in window):
            return None
        rain = float(sum(float(v) for v in window))
        if metric:
            return float(t), float(h), float(w), rain
        return f_to_c(float(t)), float(h), mph_to_kmh(float(w)), rain

    def _computable_days(self, whens: list[datetime], tindex: dict[datetime, int]) -> list[date]:
        if not whens:
            return []
        first = whens[0].astimezone(self.tz).date()
        last = whens[-1].astimezone(self.tz).date()
        out = []
        d = first
        while d <= last:
            noon = self._local_noon_utc(d)
            k = tindex.get(noon)
            if k is not None and k >= 23:
                out.append(d)
            d += timedelta(days=1)
        return out

    def _read_fwi_state(self) -> dict[str, Any] | None:
        if not self.fwi_state_file or not self.fwi_state_file.exists():
            return None
        try:
            st = json.loads(self.fwi_state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            log.warning("Estado del FWI ilegible (%s); se reconstruye", exc)
            return None
        if st.get("version") != FWI_STATE_VERSION or st.get("hash") != _points_hash(self.points):
            return None
        if not isinstance(st.get("puntos"), list) or len(st["puntos"]) != len(self.points):
            return None
        return st

    def _observed_until(self) -> datetime:
        # Las horas de Open-Meteo anteriores a "ahora - 1 h" se tratan como observadas.
        return self.now() - timedelta(hours=1)

    def _spinup(self, idx: list[int]) -> tuple[dict[int, dict[str, Any]], str | None]:
        """Reconstruye los códigos de los puntos `idx` con `spinup_days` días pasados."""
        out: dict[int, dict[str, Any]] = {}
        limit = self._observed_until()
        first_batch = True
        for start in range(0, len(idx), self.spinup_batch_size):
            chunk_idx = idx[start : start + self.spinup_batch_size]
            if not first_batch and self.spinup_pause_s > 0:
                time.sleep(self.spinup_pause_s)  # límite por minuto de Open-Meteo
            first_batch = False
            try:
                items = self._hourly_request([self.points[i] for i in chunk_idx], {
                    "past_days": self.spinup_days,
                    "forecast_days": 1,
                })
            except Exception as exc:  # noqa: BLE001
                return out, f"FWI: no se pudo reconstruir el estado inicial ({exc})"
            times: list[str] | None = None
            for i, item in zip(chunk_idx, items):
                try:
                    times, cols = self._columns(item, times)
                except RuntimeError as exc:
                    return out, f"FWI: {exc}"
                whens = [datetime.fromisoformat(t).replace(tzinfo=timezone.utc) for t in times]
                tindex = {w: k for k, w in enumerate(whens)}
                codes = FwiCodes()
                last: date | None = None
                dias: dict[str, list[float]] = {}
                for d in self._computable_days(whens, tindex):
                    noon = self._local_noon_utc(d)
                    if noon > limit:
                        break
                    inp = self._noon_inputs(whens, tindex, cols, noon, metric=True)
                    if inp is None:
                        if last is not None:
                            break  # hueco en los datos: se para en el último día completo
                        continue
                    res = fwi_day(codes, *inp, d.month, self.points[i].lat)
                    codes = res.codes
                    last = d
                    dias[d.isoformat()] = _fwi_row(res)
                if last is not None:
                    out[i] = {"fecha": last.isoformat(), "codigos": [codes.ffmc, codes.dmc, codes.dc],
                              "dias": _trim_days(dias)}
        return out, None

    def _update_fwi(self) -> None:
        """Avanza los códigos del FWI con el pronóstico actual y calcula los días del mapa."""
        self._fwi_days = None
        self._fwi_error = None
        self._fwi_info = None
        if not self.fwi_enabled or self._forecast is None:
            return
        whens, tindex = self._whens, self._tindex
        data = self._forecast["data"]
        st = self._fwi_state if self._fwi_state and self._fwi_state.get("hash") == _points_hash(self.points) else None
        if st is None:
            st = self._read_fwi_state()
        if st is None:
            st = {"version": FWI_STATE_VERSION, "hash": _points_hash(self.points), "puntos": [None] * len(self.points)}
        computable = self._computable_days(whens, tindex)
        first_ok = computable[0] if computable else None

        def needs_spinup(entry: Any) -> bool:
            if not entry or first_ok is None:
                return True
            try:
                last = date.fromisoformat(entry["fecha"])
            except (KeyError, TypeError, ValueError):
                return True
            return last + timedelta(days=1) < first_ok

        missing = [i for i, e in enumerate(st["puntos"]) if needs_spinup(e)]
        if missing and first_ok is not None:
            failed_at = st.get("reconstruccion_fallida")
            recent_fail = (
                failed_at is not None and (self.now().timestamp() - float(failed_at)) / 3600 < SPINUP_RETRY_HOURS
            )
            if recent_fail:
                self._fwi_error = "FWI: la reconstrucción del estado inicial falló hace poco; se reintentará más tarde"
            else:
                log.info("FWI: reconstruyendo el estado inicial de %d punto(s) con %d días", len(missing), self.spinup_days)
                rebuilt, err = self._spinup(missing)
                for i, entry in rebuilt.items():
                    st["puntos"][i] = entry
                if err:
                    self._fwi_error = err
                    st["reconstruccion_fallida"] = self.now().timestamp()
                else:
                    st.pop("reconstruccion_fallida", None)
                    self._fwi_info = f"estado inicial reconstruido con {self.spinup_days} días de datos"

        limit = self._observed_until()
        days_out: list[dict[date, list[float]]] = []
        for i, entry in enumerate(st["puntos"]):
            out: dict[date, list[float]] = {}
            if needs_spinup(entry):
                days_out.append(out)
                continue
            for k, v in (entry.get("dias") or {}).items():
                try:
                    out[date.fromisoformat(k)] = list(v)
                except ValueError:
                    continue
            last = date.fromisoformat(entry["fecha"])
            codes = FwiCodes(*entry["codigos"])
            committed = dict(entry.get("dias") or {})
            commit_codes, commit_last = codes, last
            run_codes = codes
            chain_ok = True
            for d in computable:
                if d <= last:
                    continue
                noon = self._local_noon_utc(d)
                inp = self._noon_inputs(whens, tindex, data[i], noon, metric=False)
                if inp is None:
                    chain_ok = False
                    break
                res = fwi_day(run_codes, *inp, d.month, self.points[i].lat)
                run_codes = res.codes
                out[d] = _fwi_row(res)
                if chain_ok and noon <= limit and d == commit_last + timedelta(days=1):
                    commit_codes, commit_last = res.codes, d
                    committed[d.isoformat()] = _fwi_row(res)
            st["puntos"][i] = {
                "fecha": commit_last.isoformat(),
                "codigos": [commit_codes.ffmc, commit_codes.dmc, commit_codes.dc],
                "dias": _trim_days(committed),
            }
            days_out.append(out)
        self._fwi_state = st
        self._fwi_days = days_out
        if not any(days_out) and not self._fwi_error:
            self._fwi_error = "FWI: sin datos suficientes (lluvia o mediodía fuera del pronóstico)"
        self._write_json(self.fwi_state_file, st)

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
        whens = self._whens
        local_dates = [w.astimezone(self.tz).date() for w in whens]
        out: list[dict[date, DayPeak]] = []
        for cols, row in zip(self._forecast["data"], self._ffwi):
            temps, rhs, winds = cols[0], cols[1], cols[2]
            peaks: dict[date, DayPeak] = {}
            for k, v in enumerate(row):
                if v is None or whens[k] < start or local_dates[k] not in days:
                    continue
                d = local_dates[k]
                if d not in peaks or v > peaks[d].ffwi:
                    peaks[d] = DayPeak(v, whens[k], float(temps[k]), float(rhs[k]), float(winds[k]))
            out.append(peaks)
        return out

    def daily_cbi_max(self) -> list[dict[date, float]]:
        """Por punto: CBI máximo de cada día local, con las mismas horas que el FFWI."""
        if not self._forecast or self._cbi is None:
            return []
        start = self.now().replace(minute=0, second=0, microsecond=0)
        days = set(self.local_days())
        local_dates = [w.astimezone(self.tz).date() for w in self._whens]
        out: list[dict[date, float]] = []
        for row in self._cbi:
            mx: dict[date, float] = {}
            for k, v in enumerate(row):
                if v is None or self._whens[k] < start or local_dates[k] not in days:
                    continue
                d = local_dates[k]
                if v > mx.get(d, -1.0):
                    mx[d] = v
            out.append(mx)
        return out

    def fixed_hours(self, i: int, d: date) -> list[list[float | None]]:
        """[[FFWI, CBI], ...] a las horas locales de FIXED_HOURS (incluye horas ya pasadas)."""
        out: list[list[float | None]] = []
        for h in FIXED_HOURS:
            k = self._tindex.get(self._local_hour_utc(d, h))
            if k is None or self._ffwi is None or self._cbi is None:
                out.append([None, None])
                continue
            f, c = self._ffwi[i][k], self._cbi[i][k]
            out.append([None if f is None else round(f, 1), None if c is None else round(c, 1)])
        return out

    def hour_values(self, d: date, hour: int) -> list[dict[str, Any] | None]:
        """Por punto, el tiempo de la hora local `hour` del día `d` y los índices de esa hora.

        "fwi" es [ffmc, dmc, dc, isi, bui, fwi] calculado con las ecuaciones de siempre pero
        tomando esa hora como hora de observación (temperatura, humedad y viento de esa hora,
        lluvia de las 24 h anteriores) a partir de los códigos del día anterior. Es lo que
        permite comparar con un sistema que publica el FWI a las 6, 12 y 18 h. A las 12 h
        coincide con el FWI diario (salvo el redondeo de los códigos guardados).
        """
        if not self._forecast:
            return []
        when = self._local_hour_utc(d, hour)
        k = self._tindex.get(when)
        prev = d - timedelta(days=1)
        out: list[dict[str, Any] | None] = []
        for i, cols in enumerate(self._forecast["data"]):
            inp = self._noon_inputs(self._whens, self._tindex, cols, when, metric=False)
            if inp is None or k is None:
                out.append(None)
                continue
            t, h, w, rain = inp
            row: dict[str, Any] = {
                "t": t, "hr": h, "v": w, "lluvia24": rain,
                "ffwi": self._ffwi[i][k] if self._ffwi is not None else None,
                "cbi": self._cbi[i][k] if self._cbi is not None else None,
                "fwi": None,
            }
            pv = self._fwi_days[i].get(prev) if self._fwi_days and i < len(self._fwi_days) else None
            if pv is not None:
                res = fwi_day(FwiCodes(pv[0], pv[1], pv[2]), t, h, w, rain, d.month, self.points[i].lat)
                row["fwi"] = _fwi_row(res)
            out.append(row)
        return out

    def fwi_values(self, i: int, d: date) -> list[float] | None:
        if not self._fwi_days or i >= len(self._fwi_days):
            return None
        v = self._fwi_days[i].get(d)
        return list(v) if v is not None else None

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
                        "wind_kmh": round(mph_to_kmh(pk.wind_mph)),
                        "points_at_risk": n_risk,
                        "points_total": len(idx),
                    },
                )
            )
        return events, errors

    # ---------------------------------------------------------------- mapa
    def indices_info(self) -> dict[str, Any]:
        return {
            "horas": list(FIXED_HOURS),
            "cbi": {"clases": [[n, v] for n, v in CBI_CLASSES]},
            "fwi": {
                "activo": self.fwi_enabled,
                "clases": [[n, v] for n, v in FWI_CLASSES],
                "error": self._fwi_error,
                "nota": self._fwi_info,
            },
        }

    def map_payload(self) -> dict[str, Any]:
        """Datos para la página web: valores diarios por punto de la rejilla.

        Cada día de `d` es None o una lista:
          [0] FFWI máximo, [1] hora del máximo (UTC), [2] temperatura °C, [3] humedad %,
          [4] viento km/h (todo a la hora del máximo del FFWI), [5] CBI máximo del día,
          [6] [[FFWI, CBI] a las 6, 12 y 18 h locales], [7] FWI del día
          [FFMC, DMC, DC, ISI, BUI, FWI] o None si no está disponible.
        """
        error = self.ensure_forecast()
        days = self.local_days()
        payload: dict[str, Any] = {
            "dias": [d.isoformat() for d in days],
            "dias_alerta": self.forecast_days,
            "umbrales": {name: v for name, v in self.levels},
            "pronostico_utc": None,
            "error": error,
            "indices": self.indices_info(),
            "puntos": [],
        }
        if self._forecast is None:
            return payload
        payload["pronostico_utc"] = datetime.fromtimestamp(
            float(self._forecast["fetched_at"]), timezone.utc
        ).isoformat(timespec="seconds").replace("+00:00", "Z")
        cbi_max = self.daily_cbi_max()
        for i, (p, peaks) in enumerate(zip(self.points, self.daily_peaks())):
            vals = []
            for d in days:
                pk = peaks.get(d)
                if pk is None:
                    vals.append(None)
                    continue
                cmax = cbi_max[i].get(d) if cbi_max else None
                fwi = self.fwi_values(i, d)
                vals.append([
                    round(pk.ffwi, 1),
                    pk.when.isoformat(timespec="minutes").replace("+00:00", "Z"),
                    round(f_to_c(pk.temp_f), 1),
                    round(pk.rh),
                    round(mph_to_kmh(pk.wind_mph)),
                    None if cmax is None else round(cmax, 1),
                    self.fixed_hours(i, d),
                    None if fwi is None else [round(x, 1) for x in fwi],
                ])
            payload["puntos"].append(
                {"lat": p.lat, "lon": p.lon, "km": p.km, "area": p.areas[0] if p.areas else None, "d": vals}
            )
        return payload

    def history_day(self, d: date) -> list[dict[str, Any]] | None:
        """Valores de un día local por punto (para el historial). None sin pronóstico.

        Usa todas las horas del día (también las ya pasadas): es el registro del día,
        no un pronóstico. El FWI sale del estado guardado o del cálculo en curso.
        """
        if self._forecast is None or self._ffwi is None or self._cbi is None:
            return None
        local_dates = [w.astimezone(self.tz).date() for w in self._whens]
        ks = [k for k, ld in enumerate(local_dates) if ld == d]
        if not ks:
            return None
        out = []
        for i, p in enumerate(self.points):
            ff = [(self._ffwi[i][k], k) for k in ks if self._ffwi[i][k] is not None]
            cb = [self._cbi[i][k] for k in ks if self._cbi[i][k] is not None]
            if not ff:
                continue
            fmax, kmax = max(ff)
            temps, rhs, winds = self._forecast["data"][i][0], self._forecast["data"][i][1], self._forecast["data"][i][2]
            fwi = self.fwi_values(i, d)
            if fwi is None and self._fwi_state:
                entry = self._fwi_state["puntos"][i] if i < len(self._fwi_state["puntos"]) else None
                stored = (entry or {}).get("dias", {}).get(d.isoformat()) if entry else None
                fwi = list(stored) if stored else None
            out.append({
                "lat": p.lat, "lon": p.lon, "km": p.km, "area": p.areas[0] if p.areas else None,
                "v": [
                    round(fmax, 1),
                    self._whens[kmax].isoformat(timespec="minutes").replace("+00:00", "Z"),
                    round(f_to_c(float(temps[kmax])), 1),
                    round(float(rhs[kmax])),
                    round(mph_to_kmh(float(winds[kmax]))),
                    round(max(cb), 1) if cb else None,
                    self.fixed_hours(i, d),
                    None if fwi is None else [round(x, 1) for x in fwi],
                ],
            })
        return out


def _fwi_row(res: Any) -> list[float]:
    c = res.codes
    return [round(c.ffmc, 3), round(c.dmc, 3), round(c.dc, 3), round(res.isi, 3), round(res.bui, 3), round(res.fwi, 3)]


def _trim_days(dias: dict[str, list[float]]) -> dict[str, list[float]]:
    keys = sorted(dias)[-FWI_KEEP_DAYS:]
    return {k: dias[k] for k in keys}
