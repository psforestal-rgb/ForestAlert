"""Archivo de alertas de deforestación antiguas del área prioritaria (defo_antigua.py)."""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from forestalert import defo_antigua as da
from forestalert.dashboard import decode_rows
from forestalert.geo import Area
from forestalert.models import Event

NOW = datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc)
PRIO = Area(id="cr-prioritaria", name="Prioritaria", bbox=(-84, 9.5, -83.5, 10), priority=1, level="PRIORITARIA")
OTRA = Area(id="cr-intermedia", name="ASP", bbox=(-86, 8, -82, 11), priority=2, level="INTERMEDIA")


class FakeGfw:
    name = "gfw"
    lookback_days = 45
    datasets = [{"id": "gfw_integrated_alerts", "min_confidence": "high"}]

    def __init__(self, events=None, errors=None):
        self.events = events or []
        self.errors = errors or []
        self.calls = []

    def fetch_range(self, area, since, until, step, pause):
        self.calls.append((area.id, since, until, step))
        return list(self.events), list(self.errors), {"gfw_integrated_alerts": {"filas": len(self.events)}}


def ev(i, day):
    return Event(kind="deforestation", source="GFW gfw_integrated_alerts", key=f"k{i}", lat=9.7 + i * 0.0001,
                 lon=-83.8, when=datetime.fromisoformat(day).replace(tzinfo=timezone.utc), confidence="high",
                 attrs={"label": "GFW alertas integradas"})


def builder(gfw, raw=None):
    return SimpleNamespace(
        cfg=SimpleNamespace(raw=raw or {}),
        areas=[PRIO, OTRA],
        source=lambda name: gfw if name == "gfw" else None,
        _location=lambda lat, lon: {"crtm05": [0, 0], "asp": "ASP de prueba"},
        _repo=lambda: None,
    )


def test_settings_defaults_and_limits():
    cfg = SimpleNamespace(raw={})
    assert da.settings(cfg) == {"enabled": True, "dias": 730, "refrescar_dias": 7}
    cfg = SimpleNamespace(raw={"deforestacion_antigua": {"dias": 99999, "refrescar_dias": 0, "enabled": False}})
    assert da.settings(cfg) == {"enabled": False, "dias": da.MAX_DAYS, "refrescar_dias": 1}


def test_window_overlaps_recent_window_while_valid():
    s = {"dias": 730, "refrescar_dias": 7}
    since, until = da.window(date(2026, 12, 25), 45, s)
    assert since == date(2024, 12, 25)
    # La ventana de alertas.json empieza el 10 de noviembre; el archivo llega 8 días más allá, de
    # modo que generado hasta 7 días antes sigue tocando la ventana de ese día.
    assert until == date(2026, 11, 18)
    _, until_old = da.window(date(2026, 12, 18), 45, s)
    assert until_old >= date(2026, 12, 25) - timedelta(days=45)


def test_only_priority_areas_and_meta():
    b = builder(FakeGfw())
    assert [a.id for a in da.target_areas(b)] == ["cr-prioritaria"]
    assert da.meta(b) == {"archivo": "data/deforestacion-antigua.json", "dias": 730, "areas": ["cr-prioritaria"]}
    assert da.meta(builder(None)) is None
    assert da.meta(builder(FakeGfw(), {"deforestacion_antigua": {"enabled": False}})) is None


def test_write_queries_gfw_and_caches(tmp_path):
    gfw = FakeGfw([ev(0, "2026-03-01"), ev(1, "2026-03-02"), ev(1, "2026-03-02")])
    out = tmp_path / "site"
    state = tmp_path / "state"
    res = da.write(builder(gfw), out, state, persist=True, now=NOW)
    assert res["origen"] == "gfw" and res["pixeles"] == 2 and res["estado"] == "ok"
    assert gfw.calls == [("cr-prioritaria", date(2024, 12, 25), date(2026, 11, 18), da.STEP_DAYS)]
    data = json.loads((out / "data" / da.FILE_NAME).read_text(encoding="utf-8"))
    pts = decode_rows(data["filas"])
    assert {p["fecha"] for p in pts} == {"2026-03-01", "2026-03-02"}
    assert all(p["zona"].startswith("a") and p["area"] == "cr-prioritaria" for p in pts)
    assert data["zonas"][0]["id"] == "a0" and data["zonas"][0]["antigua"] is True
    assert data["parametros"]["areas"] == ["cr-prioritaria"]
    assert (state / da.FILE_NAME).is_file()
    # Al día siguiente se reutiliza el guardado sin consultar GFW.
    gfw2 = FakeGfw([ev(5, "2026-04-01")])
    res2 = da.write(builder(gfw2), out, state, persist=True, now=NOW + timedelta(days=1))
    assert res2["origen"] == "estado" and gfw2.calls == []
    # Pasados refrescar_dias se vuelve a consultar.
    res3 = da.write(builder(gfw2), out, state, persist=True, now=NOW + timedelta(days=8))
    assert res3["origen"] == "gfw" and len(gfw2.calls) == 1


def test_simulation_does_not_save_state(tmp_path):
    da.write(builder(FakeGfw([ev(0, "2026-03-01")])), tmp_path / "site", tmp_path / "state", persist=False, now=NOW)
    assert not (tmp_path / "state" / da.FILE_NAME).exists()
    assert (tmp_path / "site" / "data" / da.FILE_NAME).exists()


def test_total_failure_keeps_previous_file(tmp_path):
    state = tmp_path / "state"
    da.write(builder(FakeGfw([ev(0, "2026-03-01")])), tmp_path / "site", state, persist=True, now=NOW)
    failing = FakeGfw([], ["GFW gfw_integrated_alerts: HTTP 500"])
    res = da.write(builder(failing), tmp_path / "site", state, persist=True, now=NOW + timedelta(days=10))
    assert res["origen"] == "anterior" and res["pixeles"] == 1
    data = json.loads((tmp_path / "site" / "data" / da.FILE_NAME).read_text(encoding="utf-8"))
    assert "aviso" in data and data["generado"].startswith("2026-12-25")


def test_failure_without_previous_publishes_error(tmp_path):
    res = da.write(builder(FakeGfw([], ["HTTP 500"])), tmp_path / "site", tmp_path / "state", persist=True, now=NOW)
    assert res["estado"] == "error" and res["pixeles"] == 0
    assert not (tmp_path / "state" / da.FILE_NAME).exists()


def test_changed_parameters_are_not_reused(tmp_path):
    state = tmp_path / "state"
    da.write(builder(FakeGfw([ev(0, "2026-03-01")])), tmp_path / "site", state, persist=True, now=NOW)
    gfw = FakeGfw([ev(0, "2026-03-01")])
    res = da.write(builder(gfw, {"deforestacion_antigua": {"dias": 365}}), tmp_path / "site", state,
                   persist=True, now=NOW + timedelta(hours=1))
    assert res["origen"] == "gfw" and gfw.calls[0][1] == date(2025, 12, 25)


def test_failed_query_is_not_repeated_every_hour(tmp_path):
    state = tmp_path / "state"
    da.write(builder(FakeGfw([ev(0, "2026-03-01")])), tmp_path / "site", state, persist=True, now=NOW)
    failing = FakeGfw([], ["HTTP 500"])
    later = NOW + timedelta(days=10)
    da.write(builder(failing), tmp_path / "site", state, persist=True, now=later)
    assert len(failing.calls) == 1
    res = da.write(builder(failing), tmp_path / "site", state, persist=True, now=later + timedelta(hours=1))
    assert len(failing.calls) == 1 and res["origen"] == "anterior"
    ok = FakeGfw([ev(3, "2026-05-01")])
    res = da.write(builder(ok), tmp_path / "site", state, persist=True, now=later + timedelta(hours=7))
    assert res["origen"] == "gfw" and not (state / (da.FILE_NAME + ".intento")).exists()
