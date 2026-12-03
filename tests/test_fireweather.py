from datetime import datetime, timezone

import pytest

from forestalert.geo import Area
from forestalert.sources.fireweather import FireWeatherSource, fosberg_ffwi

from .conftest import FakeResponse


def test_ffwi_reference_values():
    # Con humedad 100 % el contenido de humedad equivalente es alto -> índice ~0
    assert fosberg_ffwi(50, 100, 0) == pytest.approx(0, abs=0.5)
    # Seco (m≈0 -> eta=1) y sin viento: 1/0.3002
    assert fosberg_ffwi(100, 0, 0) == pytest.approx(1 / 0.3002, rel=0.05)
    # Monótono: más viento y menos humedad => mayor índice
    assert fosberg_ffwi(95, 10, 25) > fosberg_ffwi(95, 30, 25) > fosberg_ffwi(95, 30, 5)
    # Caso caluroso, seco y ventoso supera el umbral 50
    assert fosberg_ffwi(100, 8, 30) > 50


def test_peak_and_event(fake_http):
    now = datetime(2026, 12, 3, 10, 0, tzinfo=timezone.utc)
    hourly = {
        "time": ["2026-12-03T09:00", "2026-12-03T12:00", "2026-12-03T15:00", "2026-12-06T15:00"],
        "temperature_2m": [70, 95, 100, 110],
        "relative_humidity_2m": [60, 15, 8, 2],
        "wind_speed_10m": [5, 20, 30, 60],
    }
    http = fake_http({("GET", "https://api.open-meteo.com/v1/forecast"): FakeResponse(json_data={"hourly": hourly})})
    src = FireWeatherSource({"forecast_hours": 48, "sample_points": 1, "levels": {"alto": 50, "muy alto": 75}}, http, now=now)
    events, errors = src.fetch(Area(id="a", name="A", bbox=(0, 0, 1, 1)))
    assert errors == []
    assert len(events) == 1
    ev = events[0]
    # Se ignoran la hora pasada (09:00) y la que excede 48 h (día 6)
    assert ev.when == datetime(2026, 12, 3, 15, 0, tzinfo=timezone.utc)
    assert ev.attrs["level"] == src.level_for(ev.attrs["ffwi"])
    assert ev.key.startswith("ffwi:a:2026-12-03:")


def test_no_event_below_threshold(fake_http):
    hourly = {"time": ["2026-12-03T12:00"], "temperature_2m": [60], "relative_humidity_2m": [80], "wind_speed_10m": [3]}
    http = fake_http({("GET", "https://api.open-meteo.com/v1/forecast"): FakeResponse(json_data={"hourly": hourly})})
    src = FireWeatherSource({"sample_points": 1}, http, now=datetime(2026, 12, 3, 10, tzinfo=timezone.utc))
    events, errors = src.fetch(Area(id="a", name="A", bbox=(0, 0, 1, 1)))
    assert events == [] and errors == []
