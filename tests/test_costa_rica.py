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


def _pa(cfg):
    from forestalert.protected import ProtectedAreas

    return ProtectedAreas.from_config(cfg.section("protected_areas"), cfg.base_dir)


def test_protected_area_lookup(cfg):
    pa = _pa(cfg)
    pri = _areas(cfg)["cr-prioritaria"]
    btmm = [f for f in pa.features if f.name.startswith("BTMM")][0].name
    core = _find(lambda la, lo: pa.locate(la, lo).inside == [btmm], pri.bbox)
    assert pa.describe(*core).startswith("Dentro de ASP: BTMM")
    # Un punto de la franja: fuera de toda ASP, con el BTMM como la más cercana y a <= 1500 m
    ring = _find(lambda la, lo: pri.contains(la, lo) and not pa.locate(la, lo).inside, pri.bbox, 0.002)
    loc = pa.locate(*ring)
    assert loc.nearest == btmm and 0 < loc.distance_m <= 1500 * 1.01
    # San José (~20-30 km del BTMM): fuera, con aviso de capa parcial
    txt = pa.describe(9.9281, -84.0907)
    assert txt.startswith("Fuera de ASP;") and "capa de ASP parcial" in txt
    # Liberia: a >100 km de las ASP cargadas -> no se nombra una "más cercana" engañosa
    assert pa.describe(10.6346, -85.4377) == "Fuera de ASP; ninguna ASP cargada a menos de 20,0 km (capa de ASP parcial)"


def test_routing_across_levels(cfg, tmp_path):
    a = _areas(cfg)
    pri, mid = a["cr-prioritaria"], a["cr-intermedia"]
    p_core = (9.60, -83.75)
    assert pri.contains(*p_core)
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
        text = m.plain()
        assert "Detecciones nuevas: 1 " in text
        assert "Punto central CRTM05 (EPSG:5367): E " in text and "Google Maps: https://www.google.com/maps/" in text
    assert "Dentro de ASP: BTMM" in fires[0].plain()
    assert "E 527440 · N 1061516" in fires[0].plain()  # (9.60, -83.75) según PROJ: E 527439.967 N 1061515.992
    assert "Dentro de ASP: ASP vecina Z15 o Z10" in fires[1].plain()
    assert "Fuera de ASP; ninguna ASP cargada a menos de 20,0 km" in fires[2].plain()
    assert fires[0].title.endswith("PRIORITARIA") and fires[0].severity == "critical"
