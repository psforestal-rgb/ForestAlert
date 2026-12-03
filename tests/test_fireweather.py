import json
from datetime import datetime, timedelta, timezone

import pytest

from forestalert.geo import Area
from forestalert.sources.fireweather import FireWeatherSource, build_grid, fosberg_ffwi

from .conftest import FakeResponse

URL = "https://api.open-meteo.com/v1/forecast"
NOW = datetime(2026, 12, 3, 16, 0, tzinfo=timezone.utc)  # 10:00 en Costa Rica (UTC-6)


def test_ffwi_reference_values():
    # Con humedad 100 % el contenido de humedad equivalente es alto -> índice ~0
    assert fosberg_ffwi(50, 100, 0) == pytest.approx(0, abs=0.5)
    # Seco (m≈0 -> eta=1) y sin viento: 1/0.3002
    assert fosberg_ffwi(100, 0, 0) == pytest.approx(1 / 0.3002, rel=0.05)
    # Monótono: más viento y menos humedad => mayor índice
    assert fosberg_ffwi(95, 10, 25) > fosberg_ffwi(95, 30, 25) > fosberg_ffwi(95, 30, 5)
    # Caso caluroso, seco y ventoso supera el umbral 50
    assert fosberg_ffwi(100, 8, 30) > 50


def square(area_id, w, s, e, n, priority=3, sources=None):
    ring = [(w, s), (e, s), (e, n), (w, n), (w, s)]
    return Area(id=area_id, name=area_id.upper(), bbox=(w, s, e, n), polygons=[[ring]], priority=priority,
                sources=sources)


def test_build_grid_mask_fine_and_priority():
    big = square("pais", -84.0, 9.0, -83.0, 10.0, priority=3)
    small = square("zona", -83.6, 9.4, -83.4, 9.6, priority=1)
    sea = square("mar", -85.0, 9.0, -84.2, 10.0, priority=2)  # fuera de la máscara
    pts = build_grid([big, small, sea], grid_km=20, fine_km=5, fine_ids=["zona"], within_ids=["pais"])
    assert pts, "la rejilla no puede estar vacía"
    assert all(-84.0 <= p.lon <= -83.0 and 9.0 <= p.lat <= 10.0 for p in pts if p.areas != ("mar",))
    coarse = [p for p in pts if p.km == 20]
    fine = [p for p in pts if p.km == 5 and p.areas != ("mar",)]
    # Ningún punto grueso dentro de la zona fina; los finos están todos dentro y ordenados por prioridad
    assert not any(small.contains(p.lat, p.lon) for p in coarse)
    assert fine and all(p.areas == ("zona", "pais") for p in fine)
    # La rejilla fina tiene ~ (22 km / 5 km)^2 puntos
    assert 12 <= len(fine) <= 30
    # El área "mar" queda fuera de la máscara, pero recibe un punto propio para no quedar sin datos
    assert [p.areas for p in pts if "mar" in p.areas] == [("mar",)]
    # Separación gruesa ~20 km: unas (111 km / 20 km)^2 ≈ 30 celdas en 1°x1°
    assert 20 <= len(coarse) <= 40


def test_build_grid_unknown_area():
    with pytest.raises(ValueError, match="grid_within"):
        build_grid([square("a", 0, 0, 1, 1)], 10, within_ids=["x"])


def _hours(start: datetime, n: int) -> list[str]:
    return [(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M") for i in range(n)]


def make_route(values_by_lat, calls=None):
    """Simula la respuesta multipunto de Open-Meteo. values_by_lat(lat, hora) -> (tF, rh, mph)."""

    def route(url, kw):
        params = kw["params"]
        lats = [float(x) for x in params["latitude"].split(",")]
        if calls is not None:
            calls.append(len(lats))
        times = _hours(datetime(2026, 12, 3, tzinfo=timezone.utc), 24 * params["forecast_days"])
        out = []
        for lat in lats:
            rows = [values_by_lat(lat, datetime.fromisoformat(t).replace(tzinfo=timezone.utc)) for t in times]
            out.append({"hourly": {
                "time": times,
                "temperature_2m": [r[0] for r in rows],
                "relative_humidity_2m": [r[1] for r in rows],
                "wind_speed_10m": [r[2] for r in rows],
            }})
        return FakeResponse(json_data=out if len(out) > 1 else out[0])

    return route


CALM = (70.0, 80.0, 3.0)
EXTREME = (100.0, 5.0, 40.0)  # FFWI muy alto


def setup_source(fake_http, values, tmp_path, cfg=None, calls=None, now=NOW):
    zona = square("zona", -84.0, 9.0, -83.9, 9.1, priority=1, sources=["fire_weather"])
    pais = square("pais", -84.5, 8.5, -83.5, 9.5, priority=2, sources=["fire_weather"])
    http = fake_http({("GET", URL): make_route(values, calls)})
    base = {"grid_km": 20, "fine_grid_km": 5, "fine_grid_areas": ["zona"], "forecast_days": 3,
            "levels": {"alto": 50, "muy alto": 75}}
    src = FireWeatherSource({**base, **(cfg or {})}, http, now=now)
    src.prepare([zona, pais], True, "America/Costa_Rica", tmp_path / "forecast.json")
    src.begin_run()
    return src, zona, pais, http


def test_events_by_local_day_and_exclusivity(fake_http, tmp_path):
    def values(lat, when):
        local = when - timedelta(hours=6)
        # Riesgo extremo solo en la zona prioritaria y solo el 4 (hora local 13:00) y el 3 a las 06:00 local
        in_zona = 9.0 <= lat <= 9.1
        if in_zona and local.day == 4 and local.hour == 13:
            return EXTREME
        if in_zona and local.day == 3 and local.hour == 6:  # ya pasó (ahora son las 10:00): se ignora
            return EXTREME
        return CALM

    src, zona, pais, _ = setup_source(fake_http, values, tmp_path)
    events, errors = src.fetch(zona)
    assert errors == []
    assert [e.attrs["date"] for e in events] == ["2026-12-04"]
    ev = events[0]
    assert ev.key == "ffwi:zona:2026-12-04:muy alto"
    assert ev.when == datetime(2026, 12, 4, 19, 0, tzinfo=timezone.utc)
    assert ev.attrs["points_at_risk"] == ev.attrs["points_total"] > 0
    assert ev.attrs["temp_c"] == pytest.approx(37.8, abs=0.1) and ev.attrs["wind_kmh"] == 64
    # Los puntos de la zona prioritaria no se repiten en el área general
    events_pais, _ = src.fetch(pais)
    assert events_pais == []


def test_exclusivity_when_higher_area_does_not_notify(fake_http, tmp_path):
    """Si la zona prioritaria no avisa riesgo, sus puntos se avisan en el área general;
    para el mapa (by_priority_only) siguen siendo de la zona prioritaria."""
    def values(lat, when):
        local = when - timedelta(hours=6)
        return EXTREME if 9.0 <= lat <= 9.1 and local.day == 4 and local.hour == 13 else CALM

    src, zona, pais, _ = setup_source(fake_http, values, tmp_path)
    zona.sources = []  # la zona prioritaria no tiene la fuente de riesgo
    pais_events, _ = src.fetch(pais)
    assert [e.attrs["date"] for e in pais_events] == ["2026-12-04"]
    assert pais_events[0].attrs["points_total"] == len([p for p in src.points if "pais" in p.areas])
    # Mapa: el área general cede los puntos de la zona prioritaria, como si esta avisara
    assert src.fetch(pais, by_priority_only=True)[0] == []
    zona_events, _ = src.fetch(zona, by_priority_only=True)
    assert [e.key for e in zona_events] == ["ffwi:zona:2026-12-04:muy alto"]
    # Sin ninguna área con la fuente (riesgo desactivado) tampoco se repiten puntos
    pais.sources = []
    assert src.fetch(pais, by_priority_only=True)[0] == []


def test_forecast_days_window(fake_http, tmp_path):
    def values(lat, when):
        local = when - timedelta(hours=6)
        return EXTREME if local.day == 6 and local.hour == 12 else CALM  # 3 días después de hoy

    src, zona, _, _ = setup_source(fake_http, values, tmp_path, cfg={"forecast_days": 3})
    assert src.fetch(zona)[0] == []  # 3, 4 y 5 de diciembre
    src4, zona4, _, _ = setup_source(fake_http, values, tmp_path / "b", cfg={"forecast_days": 4})
    assert [e.attrs["date"] for e in src4.fetch(zona4)[0]] == ["2026-12-06"]


def test_cache_reuse_stale_and_expiry(fake_http, tmp_path):
    calls = []
    src, zona, _, _ = setup_source(fake_http, lambda lat, w: EXTREME, tmp_path, calls=calls)
    src.fetch(zona)
    n_first = len(calls)
    assert n_first >= 1 and (tmp_path / "forecast.json").exists()

    # Nueva instancia 1 h después: usa la caché del archivo, sin llamar a Open-Meteo
    calls2 = []
    src2, zona2, _, _ = setup_source(fake_http, lambda lat, w: EXTREME, tmp_path, calls=calls2,
                                     now=NOW)
    ev, err = src2.fetch(zona2)
    assert calls2 == [] and err == []

    # Caché antigua (5 h) y Open-Meteo caído: se usa la copia y se informa
    data = json.loads((tmp_path / "forecast.json").read_text())
    data["fetched_at"] -= 5 * 3600
    (tmp_path / "forecast.json").write_text(json.dumps(data))
    zona3 = square("zona", -84.0, 9.0, -83.9, 9.1, priority=1, sources=["fire_weather"])
    pais3 = square("pais", -84.5, 8.5, -83.5, 9.5, priority=2, sources=["fire_weather"])
    down = fake_http({("GET", URL): FakeResponse(status=429, text="limit")})
    src3 = FireWeatherSource({"grid_km": 20, "fine_grid_km": 5, "fine_grid_areas": ["zona"]}, down,
                             now=NOW)
    src3.prepare([zona3, pais3], True, "America/Costa_Rica", tmp_path / "forecast.json")
    src3.begin_run()
    _, err = src3.fetch(zona3)
    assert len(err) == 1 and "429" in err[0] and "pronóstico de hace 5." in err[0]
    assert src3.map_payload()["puntos"]

    # Más antigua que max_stale_hours: sin datos
    data["fetched_at"] -= 30 * 3600
    (tmp_path / "forecast.json").write_text(json.dumps(data))
    src3._forecast = None
    src3._ffwi = None
    src3.begin_run()
    events, err = src3.fetch(zona3)
    assert events == [] and len(err) == 1 and "se usa" not in err[0]
    assert src3.map_payload()["puntos"] == []


def test_dry_run_does_not_write_cache(fake_http, tmp_path):
    src, zona, _, _ = setup_source(fake_http, lambda lat, w: CALM, tmp_path)
    src.persist_cache = False
    src.fetch(zona)
    assert not (tmp_path / "forecast.json").exists()


def test_batches_and_location_count_check(fake_http, tmp_path):
    calls = []
    src, zona, _, _ = setup_source(fake_http, lambda lat, w: CALM, tmp_path, cfg={"batch_size": 7}, calls=calls)
    src.fetch(zona)
    assert sum(calls) == len(src.points) and max(calls) <= 7

    bad = fake_http({("GET", URL): FakeResponse(json_data=[{"hourly": {"time": []}}])})
    src.http = bad
    src._forecast = None
    src.persist_cache = False
    (tmp_path / "forecast.json").unlink()
    src.begin_run()
    events, err = src.fetch(zona)
    assert events == [] and "ubicaciones" in err[0]


def test_map_payload(fake_http, tmp_path):
    src, *_ = setup_source(fake_http, lambda lat, w: EXTREME, tmp_path)
    p = src.map_payload()
    assert p["dias"][0] == "2026-12-03" and len(p["dias"]) == 7 and p["dias_alerta"] == 3
    assert p["umbrales"] == {"alto": 50.0, "muy alto": 75.0}
    pt = p["puntos"][0]
    assert set(pt) == {"lat", "lon", "km", "area", "d"} and len(pt["d"]) == 7
    ffwi, when, t, rh, wind = pt["d"][0]
    assert ffwi > 75 and when.endswith("Z") and rh == 5


def test_too_many_points(fake_http, tmp_path):
    with pytest.raises(ValueError, match="max_points"):
        setup_source(fake_http, lambda lat, w: CALM, tmp_path, cfg={"grid_km": 1, "fine_grid_km": 1, "max_points": 50})
