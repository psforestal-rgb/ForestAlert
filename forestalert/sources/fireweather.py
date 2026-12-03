"""Riesgo meteorológico de incendio (pronóstico) con Open-Meteo (gratis, sin clave).

Índice: Fosberg Fire Weather Index (FFWI; Fosberg 1978), calculado a partir de
temperatura, humedad relativa y viento a 10 m. Es un índice meteorológico: no
considera el estado del combustible ni la sequía acumulada, por eso se
presenta como "condiciones favorables a la propagación", no como certeza.
Rango habitual 0-100; >= 50 suele considerarse significativo.
"""

from __future__ import annotations

import logging
import math
from datetime import datetime, timedelta, timezone
from typing import Any

from ..geo import Area
from ..http import Http
from ..models import Event

log = logging.getLogger(__name__)

API_URL = "https://api.open-meteo.com/v1/forecast"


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


class FireWeatherSource:
    name = "fire_weather"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.forecast_hours = min(16 * 24, max(1, int(cfg.get("forecast_hours", 48))))
        self.points = max(1, int(cfg.get("sample_points", 4)))
        levels = cfg.get("levels") or {"alto": 50, "muy alto": 75}
        self.levels = sorted(((str(k), float(v)) for k, v in levels.items()), key=lambda kv: kv[1])
        self._now = now

    def level_for(self, value: float) -> str | None:
        lvl = None
        for name, threshold in self.levels:
            if value >= threshold:
                lvl = name
        return lvl

    def _forecast(self, lat: float, lon: float) -> dict[str, Any]:
        params = {
            "latitude": lat,
            "longitude": lon,
            "hourly": "temperature_2m,relative_humidity_2m,wind_speed_10m",
            "temperature_unit": "fahrenheit",
            "wind_speed_unit": "mph",
            "timezone": "UTC",
            "forecast_days": min(16, math.ceil(self.forecast_hours / 24) + 1),
        }
        r = self.http.get(API_URL, params=params)
        if r.status_code != 200:
            raise RuntimeError(f"Open-Meteo HTTP {r.status_code}: {r.text[:200]!r}")
        data = r.json()
        if "hourly" not in data:
            raise RuntimeError(f"Open-Meteo sin 'hourly': {str(data)[:200]}")
        return data["hourly"]

    def peak(self, hourly: dict[str, Any]) -> tuple[float, datetime, float, float, float] | None:
        now = self._now or datetime.now(timezone.utc)
        start = now.replace(minute=0, second=0, microsecond=0)
        end = start + timedelta(hours=self.forecast_hours)
        best = None
        for t, temp, rh, wind in zip(
            hourly.get("time", []),
            hourly.get("temperature_2m", []),
            hourly.get("relative_humidity_2m", []),
            hourly.get("wind_speed_10m", []),
        ):
            if None in (temp, rh, wind):
                continue
            when = datetime.fromisoformat(t).replace(tzinfo=timezone.utc)
            if not (start <= when <= end):
                continue
            v = fosberg_ffwi(float(temp), float(rh), float(wind))
            if best is None or v > best[0]:
                best = (v, when, float(temp), float(rh), float(wind))
        return best

    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        events: list[Event] = []
        errors: list[str] = []
        best_overall = None
        for lat, lon in area.sample_points(self.points):
            try:
                pk = self.peak(self._forecast(lat, lon))
            except Exception as exc:  # noqa: BLE001
                log.error("Open-Meteo (%s @ %s,%s): %s", area.id, lat, lon, exc)
                errors.append(f"Open-Meteo {lat},{lon}: {exc}")
                continue
            if pk and (best_overall is None or pk[0] > best_overall[0][0]):
                best_overall = (pk, lat, lon)
        if best_overall:
            (value, when, temp_f, rh, wind_mph), lat, lon = best_overall
            level = self.level_for(value)
            if level:
                events.append(
                    Event(
                        kind="fire_weather",
                        source="Open-Meteo / FFWI",
                        key=f"ffwi:{area.id}:{when.date().isoformat()}:{level}",
                        lat=lat,
                        lon=lon,
                        when=when,
                        confidence=level,
                        attrs={
                            "ffwi": round(value, 1),
                            "level": level,
                            "lowest_level": self.levels[0][0],
                            "temp_c": round(f_to_c(temp_f), 1),
                            "rh": round(rh),
                            "wind_kmh": round(wind_mph * 1.609344),
                        },
                    )
                )
        return events, errors
