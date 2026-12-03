"""Pruebas con las capas reales de Costa Rica incluidas en areas/."""

from pathlib import Path

import pytest

from forestalert.app import App
from forestalert.config import load_config

from .test_app import RecNotifier, ev

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def cfg():
    return load_config(ROOT / "config.yaml")


def _areas(cfg):
    return {a.id: a for a in cfg.areas}


def _find(pred, bbox, step=0.004):
    w, s, e, n = bbox
    lat = s
    while lat <= n:
        lon = w
        while lon <= e:
            if pred(lat, lon):
                return lat, lon
            lon += step
        lat += step
    raise AssertionError("no se encontró punto de prueba")


def test_levels(cfg):
    a = _areas(cfg)
    assert [(x.id, x.priority, x.level) for x in sorted(cfg.areas, key=lambda x: x.priority)] == [
        ("cr-prioritaria", 1, "PRIORITARIA"),
        ("cr-intermedia", 2, "INTERMEDIA"),
        ("costa-rica", 3, "BAJA"),
    ]
    assert a["cr-prioritaria"].sources == ["firms", "gfw", "fire_weather"]


def test_layers_nested_in_country(cfg):
    a = _areas(cfg)
    cr, pri, mid = a["costa-rica"], a["cr-prioritaria"], a["cr-intermedia"]
    for area in (pri, mid):
        for poly in area.polygons:
            for lon, lat in poly[0][::25]:
                assert cr.contains(lat, lon)


def test_subzone_labels(cfg):
    pri = _areas(cfg)["cr-prioritaria"]
    core = _find(lambda la, lo: pri.contains(la, lo) and pri.subzone(la, lo) == "Dentro del BTMM (ASP)", pri.bbox)
    ring = _find(lambda la, lo: pri.contains(la, lo) and pri.subzone(la, lo) == "Franja exterior de 1500 m", pri.bbox, 0.002)
    assert core and ring


def test_routing_across_levels(cfg, tmp_path):
    a = _areas(cfg)
    pri, mid = a["cr-prioritaria"], a["cr-intermedia"]
    p_core = _find(lambda la, lo: pri.subzone(la, lo) == "Dentro del BTMM (ASP)" and pri.contains(la, lo), pri.bbox)
    p_mid = _find(mid.contains, mid.bbox, 0.002)
    p_low = (10.6346, -85.4377)  # Liberia
    p_out = (12.1150, -86.2362)  # Managua: fuera del país
    points = [ev("core", *p_core), ev("mid", *p_mid), ev("low", *p_low), ev("out", *p_out)]

    class Src:
        name = "firms"

        def fetch(self, area):
            return [e for e in points if area.contains(e.lat, e.lon)], []

    cfg.state_file = tmp_path / "state.json"
    cfg.send_on_first_run = True
    rec = RecNotifier()
    App(cfg, sources=[Src()], notifiers={"rec": rec}).run_once()
    fires = [m for m in rec.sent if m.kind == "fire"]
    assert [m.area_id for m in fires] == ["cr-prioritaria", "cr-intermedia", "costa-rica"]
    for m in fires:
        assert "Detecciones nuevas: 1 " in m.plain()
    assert "Zona: Dentro del BTMM (ASP)" in fires[0].plain()
    assert fires[0].title.endswith("PRIORITARIA") and fires[0].severity == "critical"
