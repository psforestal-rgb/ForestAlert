from datetime import date

import pytest

from forestalert.geo import Area
from forestalert.sources.gfw import GfwSource, pick_fields, split_geometry

from .conftest import FakeResponse

BASE = "https://data-api.globalforestwatch.org"


def area():
    return Area(id="a", name="A", bbox=(-63.5, -10.5, -62.5, -9.5))


def test_pick_fields():
    names = ["latitude", "longitude", "gfw_integrated_alerts__date", "gfw_integrated_alerts__confidence"]
    assert pick_fields("gfw_integrated_alerts", names) == ("gfw_integrated_alerts__date", "gfw_integrated_alerts__confidence")
    assert pick_fields("x", ["a__date", "b__confidence"]) == ("a__date", "b__confidence")
    assert pick_fields("x", ["a__date", "b__date"]) == (None, None)


def test_requires_key():
    with pytest.raises(ValueError):
        GfwSource({}, http=None)


def test_query_and_filter(fake_http):
    captured = {}

    def query(url, kw):
        captured.update(kw)
        return FakeResponse(json_data={"status": "success", "data": [
            {"latitude": -10.0, "longitude": -63.0, "gfw_integrated_alerts__date": "2026-11-20", "gfw_integrated_alerts__confidence": "highest"},
            {"latitude": -10.0, "longitude": -63.1, "gfw_integrated_alerts__date": "2026-11-21", "gfw_integrated_alerts__confidence": "nominal"},
            {"latitude": -10.0, "longitude": -63.2, "gfw_integrated_alerts__date": "2026-11-22", "gfw_integrated_alerts__confidence": "high"},
            {"latitude": 3.0, "longitude": 3.0, "gfw_integrated_alerts__date": "2026-11-22", "gfw_integrated_alerts__confidence": "high"},
        ]})

    http = fake_http({
        ("GET", f"{BASE}/dataset/gfw_integrated_alerts/latest/fields"): FakeResponse(json_data={"data": [
            {"name": "gfw_integrated_alerts__date"}, {"name": "gfw_integrated_alerts__confidence"}]}),
        ("POST", f"{BASE}/dataset/gfw_integrated_alerts/latest/query/json"): query,
    })
    src = GfwSource({"api_key": "K", "lookback_days": 10,
                     "datasets": [{"id": "gfw_integrated_alerts", "min_confidence": "high"}]}, http, today=date(2026, 12, 3))
    events, errors = src.fetch(area())
    assert errors == []
    assert [e.confidence for e in events] == ["highest", "high"]
    assert captured["headers"]["x-api-key"] == "K"
    assert captured["json"]["sql"] == (
        "SELECT latitude, longitude, gfw_integrated_alerts__date, gfw_integrated_alerts__confidence "
        "FROM results WHERE gfw_integrated_alerts__date >= '2026-11-23' "
        "AND gfw_integrated_alerts__date < '2026-12-04'"
    )
    assert "IS NULL" not in captured["json"]["sql"]
    assert "missing" not in captured["json"]["sql"].lower()
    assert captured["json"]["geometry"]["type"] == "Polygon"
    assert events[0].when.date() == date(2026, 11, 20)


def test_fields_fallback_and_http_error(fake_http):
    http = fake_http({
        ("GET", f"{BASE}/dataset/umd_glad_dist_alerts/latest/fields"): FakeResponse(status=500),
        ("POST", f"{BASE}/dataset/umd_glad_dist_alerts/latest/query/json"): FakeResponse(status=422, json_data={"detail": "bad"}),
    })
    src = GfwSource({"api_key": "K", "datasets": ["umd_glad_dist_alerts"]}, http)
    events, errors = src.fetch(area())
    assert events == [] and "HTTP 422" in errors[0]
    assert src._fields_cache["umd_glad_dist_alerts"] == ("umd_glad_dist_alerts__date", "umd_glad_dist_alerts__confidence")


def test_rejects_sql_injection_in_field_names():
    with pytest.raises(ValueError):
        GfwSource({"api_key": "K", "datasets": [{"id": "x; DROP"}]}, http=None)


def test_query_cache_per_run(fake_http):
    calls = []

    def query(url, kw):
        calls.append(1)
        return FakeResponse(json_data={"status": "success", "data": []})

    http = fake_http({
        ("GET", f"{BASE}/dataset/gfw_integrated_alerts/latest/fields"): FakeResponse(json_data={"data": []}),
        ("POST", f"{BASE}/dataset/gfw_integrated_alerts/latest/query/json"): query,
    })
    src = GfwSource({"api_key": "K", "datasets": ["gfw_integrated_alerts"]}, http)
    a1, a2 = area(), area()
    a2.id = "otra"
    src.fetch(a1)
    src.fetch(a2)          # misma geometría: no repite la consulta
    assert len(calls) == 1
    src.begin_run()
    src.fetch(a1)
    assert len(calls) == 2


def test_splits_when_payload_is_too_large(fake_http):
    """Una ventana que responde ResponseSizeTooLarge se parte; los trozos pequeños se conservan."""
    calls = []

    def query(url, kw):
        sql = kw["json"]["sql"]
        calls.append(sql)
        start = sql.split(">= '")[1][:10]
        end = sql.split("< '")[1][:10]
        span = (date.fromisoformat(end) - date.fromisoformat(start)).days
        if span > 5:
            return FakeResponse(status=500, text=(
                '{"status":"error","message":"Function.ResponseSizeTooLarge: '
                'Response payload size exceeded maximum allowed payload size (6291556 bytes)"}'
            ))
        return FakeResponse(json_data={"status": "success", "data": [
            {"latitude": 9.5, "longitude": -84.0, "gfw_integrated_alerts__date": start,
             "gfw_integrated_alerts__confidence": "high"},
        ]})

    http = fake_http({
        ("GET", f"{BASE}/dataset/gfw_integrated_alerts/latest/fields"): FakeResponse(json_data={"data": []}),
        ("POST", f"{BASE}/dataset/gfw_integrated_alerts/latest/query/json"): query,
    })
    # Más de 2°: la primera ventana es de 7 días, no cabe y se parte en dos.
    big = Area(id="pais", name="País", bbox=(-86.0, 8.0, -82.5, 11.2))
    src = GfwSource({"api_key": "K", "lookback_days": 10,
                     "datasets": [{"id": "gfw_integrated_alerts", "min_confidence": "high"}]},
                    http, today=date(2026, 12, 3))
    events, errors = src.fetch(big)
    assert errors == []
    assert len(events) == 3  # 7 días partido en dos + el tramo final de 4
    assert len(calls) == 4
    assert all(call[2].get("once") is True for call in http.calls if call[0] == "POST")


def test_chunk_error_keeps_other_chunks(fake_http):
    def query(url, kw):
        sql = kw["json"]["sql"]
        if ">= '2026-11-30'" in sql:
            return FakeResponse(status=422, text="bad chunk")
        return FakeResponse(json_data={"status": "success", "data": [
            {"latitude": 9.5, "longitude": -84.0, "gfw_integrated_alerts__date": "2026-11-24",
             "gfw_integrated_alerts__confidence": "high"},
        ]})

    http = fake_http({
        ("GET", f"{BASE}/dataset/gfw_integrated_alerts/latest/fields"): FakeResponse(json_data={"data": []}),
        ("POST", f"{BASE}/dataset/gfw_integrated_alerts/latest/query/json"): query,
    })
    big = Area(id="pais", name="País", bbox=(-86.0, 8.0, -82.5, 11.2))
    src = GfwSource({"api_key": "K", "lookback_days": 10,
                     "datasets": ["gfw_integrated_alerts"]}, http, today=date(2026, 12, 3))
    events, errors = src.fetch(big)
    assert len(events) == 1
    assert errors and "HTTP 422" in errors[0]


def test_split_of_costa_rica_has_no_degenerate_rings():
    import json
    from pathlib import Path
    root = Path(__file__).resolve().parents[1]
    raw = json.loads((root / "areas" / "costa-rica-consulta.geojson").read_text(encoding="utf-8"))
    geom = raw["features"][0]["geometry"]
    pieces = split_geometry(geom)
    assert pieces
    for piece in pieces:
        for poly in piece["coordinates"]:
            for ring in poly:
                distinct = {tuple(pt) for pt in ring[:-1]}
                assert len(distinct) >= 3
                area = 0.0
                for i, (x, y) in enumerate(ring[:-1]):
                    x2, y2 = ring[(i + 1) % (len(ring) - 1)]
                    area += x * y2 - x2 * y
                assert abs(area) > 1e-8


def test_split_geometry_clips_and_stops_when_small():
    geom = {"type": "Polygon", "coordinates": [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]}
    pieces = split_geometry(geom)
    assert len(pieces) == 4
    tiny = {"type": "Polygon", "coordinates": [[[0, 0], [0.2, 0], [0.2, 0.2], [0, 0.2], [0, 0]]]}
    assert split_geometry(tiny) == []


def test_gateway_error_retries_with_shorter_windows(fake_http):
    """Un 502 de la pasarela (consulta lenta) se reintenta partiendo la ventana, no se pierde."""
    calls = []

    def query(url, kw):
        sql = kw["json"]["sql"]
        calls.append(sql)
        start = sql.split(">= '")[1][:10]
        end = sql.split("< '")[1][:10]
        if (date.fromisoformat(end) - date.fromisoformat(start)).days > 4:
            return FakeResponse(status=502, text="<html><h1>502 Bad Gateway</h1></html>")
        return FakeResponse(json_data={"status": "success", "data": [
            {"latitude": 9.5, "longitude": -84.0, "gfw_integrated_alerts__date": start,
             "gfw_integrated_alerts__confidence": "high"},
        ]})

    http = fake_http({
        ("GET", f"{BASE}/dataset/gfw_integrated_alerts/latest/fields"): FakeResponse(json_data={"data": []}),
        ("POST", f"{BASE}/dataset/gfw_integrated_alerts/latest/query/json"): query,
    })
    big = Area(id="pais", name="País", bbox=(-86.0, 8.0, -82.5, 11.2))
    src = GfwSource({"api_key": "K", "lookback_days": 10,
                     "datasets": [{"id": "gfw_integrated_alerts", "min_confidence": "high"}]},
                    http, today=date(2026, 12, 3))
    events, errors = src.fetch(big)
    assert errors == []
    assert len(events) == 3  # 7 días partido en 3 y 4 + el tramo final de 4
    assert len(calls) == 4


def test_gateway_error_that_persists_is_reported(fake_http):
    http = fake_http({
        ("GET", f"{BASE}/dataset/gfw_integrated_alerts/latest/fields"): FakeResponse(json_data={"data": []}),
        ("POST", f"{BASE}/dataset/gfw_integrated_alerts/latest/query/json"):
            lambda url, kw: FakeResponse(status=503, text="Service Unavailable"),
    })
    src = GfwSource({"api_key": "K", "lookback_days": 3, "datasets": ["gfw_integrated_alerts"]},
                    http, today=date(2026, 12, 3))
    events, errors = src.fetch(area())
    assert events == [] and errors and "HTTP 503" in errors[0]
    # Un GFW caído no multiplica las consultas: como mucho 2 por partición permitida, más la primera.
    from forestalert.sources.gfw import _MAX_GATEWAY_SPLITS
    posts = len([c for c in http.calls if c[0] == "POST"])
    assert posts <= 1 + 2 * _MAX_GATEWAY_SPLITS
    big = Area(id="pais", name="País", bbox=(-86.0, 8.0, -82.5, 11.2))
    src.fetch(big)  # el tope es de toda la ejecución: el país ya no se parte
    assert len([c for c in http.calls if c[0] == "POST"]) - posts <= 7
    src.begin_run()
    assert src._gateway_left == _MAX_GATEWAY_SPLITS
