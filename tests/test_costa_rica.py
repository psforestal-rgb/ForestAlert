"""Pruebas con las capas oficiales de Costa Rica incluidas en areas/."""

from pathlib import Path

import pytest

from forestalert.app import App
from forestalert.config import load_config
from forestalert.crtm05 import to_crtm05
from forestalert.geo import PolygonIndex
from forestalert.protected import ProtectedAreas

from .test_app import RecNotifier, ev

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def cfg():
    return load_config(ROOT / "config.yaml")


@pytest.fixture(scope="module")
def pa(cfg):
    return ProtectedAreas.from_config(cfg.section("protected_areas"), cfg.base_dir)


def _areas(cfg):
    return {a.id: a for a in cfg.areas}


def test_levels(cfg):
    assert [(x.id, x.priority, x.level) for x in sorted(cfg.areas, key=lambda x: x.priority)] == [
        ("cr-prioritaria", 1, "PRIORITARIA"),
        ("cr-intermedia", 2, "INTERMEDIA"),
        ("costa-rica", 3, "BAJA"),
    ]
    assert _areas(cfg)["cr-prioritaria"].sources == ["firms", "goes", "sentinel3", "gfw", "fire_weather"]


def test_official_asp_layer(pa):
    assert pa.complete and len(pa.features) == 173
    names = {f.name for f in pa.features}
    for expected in (
        "Parque Nacional Tapanti-Macizo de la Muerte (P24)",
        "Parque Nacional Los Quetzales (P28)",
        "Reserva Biologica Cerro Las Vueltas (B08)",
        "Reserva Forestal Rio Macho (R07)",
        "Reserva Forestal Los Santos (R03)",       # siglas_cat dice "PN": se usa cat_manejo
        "Zona Protectora Tortuguero (Z21)",        # idem
    ):
        assert expected in names


def test_named_asp_lookup(pa):
    assert pa.describe(9.60, -83.75) == "Dentro de ASP: Parque Nacional Tapanti-Macizo de la Muerte (P24)"
    # Valores comprobados con Shapely + PROJ (EPSG:5367)
    loc = pa.locate(10.6346, -85.4377)  # Liberia
    assert loc.inside == [] and loc.nearest == "Parque Nacional Rincon de la Vieja (P09)"
    assert loc.distance_m == pytest.approx(11300, abs=60)
    assert pa.describe(9.9281, -84.0907).startswith("Fuera de ASP; más cercana: Zona Protectora Cerro de Escazu (Z01) a 5,")
    assert "parcial" not in pa.describe(9.9281, -84.0907)


def test_geometrycollection_feature_with_lines_is_loaded(pa):
    # B09 y Z03 vienen como GeometryCollection (polígonos + líneas residuales de make_valid)
    names = {f.name for f in pa.features}
    assert any("(B09)" in n for n in names) and any("(Z03)" in n for n in names)


def test_query_geometry_contains_boundary(cfg):
    cr = _areas(cfg)["costa-rica"]
    idx = [PolygonIndex([p]) for p in cr.query_polygons]
    n = 0
    for poly in cr.polygons:
        for ring in poly:
            for lon, lat in ring[::40]:
                n += 1
                assert any(i.contains(lon, lat) for i in idx), (lat, lon)
    assert n > 10000


def test_priority_zone_inside_country(cfg):
    a = _areas(cfg)
    for lon, lat in a["cr-prioritaria"].polygons[0][0][::10]:
        assert a["costa-rica"].contains(lat, lon)


def test_routing_across_levels(cfg, tmp_path):
    p_core = (9.60, -83.75)            # PN Tapantí (zona prioritaria)
    p_mid = (10.80, -85.35)            # PN Rincón de la Vieja (ASP fuera del BTMM)
    p_low = (10.6346, -85.4377)        # Liberia
    p_out = (12.1150, -86.2362)        # Managua: fuera del país
    a = _areas(cfg)
    assert a["cr-prioritaria"].contains(*p_core)
    assert a["cr-intermedia"].contains(*p_mid) and not a["cr-prioritaria"].contains(*p_mid)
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
    e, n = to_crtm05(*p_core)
    assert f"E {e:.0f} · N {n:.0f}" in fires[0].plain()
    assert "Dentro de ASP: Parque Nacional Tapanti-Macizo de la Muerte (P24)" in fires[0].plain()
    assert "Dentro de ASP: Parque Nacional Rincon de la Vieja (P09)" in fires[1].plain()
    assert "Fuera de ASP; más cercana: Parque Nacional Rincon de la Vieja (P09)" in fires[2].plain()
    assert fires[0].title.endswith("· prioridad alta") and fires[0].severity == "critical"
    # La prioridad de la zona va en palabras, separada de la confianza del satélite.
    assert "Prioridad de la zona: alta (área prioritaria)" in fires[0].plain()
    assert fires[1].title.endswith("· prioridad media")
    assert "Prioridad de la zona: media (dentro de ASP)" in fires[1].plain()
    assert fires[2].title.endswith("· prioridad baja")
    assert "Prioridad de la zona: baja (fuera de ASP)" in fires[2].plain()
    assert all("Nivel de prioridad" not in m.plain() and "BAJA" not in m.plain() for m in fires)
