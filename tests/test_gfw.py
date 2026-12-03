from datetime import date

import pytest

from forestalert.geo import Area
from forestalert.sources.gfw import GfwSource, pick_fields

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
        "FROM results WHERE gfw_integrated_alerts__date >= '2026-11-23'"
    )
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
