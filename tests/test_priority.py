from pathlib import Path

import pytest

from forestalert.app import App
from forestalert.config import load_config
from forestalert.geo import Area, haversine_km

from .test_app import RecNotifier, StubSource, ev, make_cfg

ROOT = Path(__file__).resolve().parents[1]


def test_point_radius_area():
    a = Area.from_config({"id": "p", "point": [9.6, -83.8], "radius_km": 1.5}, ROOT)
    assert a.contains(9.6, -83.8)
    assert a.contains(9.6 + 1.3 / 111.0, -83.8)       # ~1,3 km al norte: dentro
    assert not a.contains(9.6 + 1.7 / 111.0, -83.8)   # ~1,7 km al norte: fuera
    for lon, lat in a.polygons[0][0]:
        assert haversine_km(9.6, -83.8, lat, lon) == pytest.approx(1.5, rel=0.01)


def test_point_requires_radius():
    with pytest.raises(ValueError):
        Area.from_config({"id": "p", "point": [9.6, -83.8]}, ROOT)


def test_costa_rica_boundary():
    a = Area.from_config({"id": "cr", "geojson": "areas/cr-limite-terrestre-ign.geojson"}, ROOT)
    assert a.contains(9.9281, -84.0907)        # San José
    assert a.contains(10.6346, -85.4377)       # Liberia
    assert a.contains(9.9913, -83.0415)        # Limón
    assert a.contains(5.5282, -87.0574)        # Isla del Coco
    assert not a.contains(12.1150, -86.2362)   # Managua (Nicaragua)
    assert not a.contains(8.4273, -82.4308)    # David (Panamá)
    assert not a.contains(9.0, -86.0)          # Océano Pacífico


def test_exclusive_areas_route_to_highest_priority(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    high = Area(id="alta", name="Alta", bbox=(-63.05, -10.05, -62.95, -9.95), priority=1, level="PRIORITARIA")
    low = cfg.areas[0]
    low.priority, low.level = 3, "BAJA"
    cfg.areas = [low, high]
    inside, outside = ev("in", -10.0, -63.0), ev("out", -10.3, -63.3)

    class Src:
        name = "firms"

        def fetch(self, area):
            return [e for e in (inside, outside) if area.contains(e.lat, e.lon)], []

    rec = RecNotifier()
    App(cfg, sources=[Src()], notifiers={"rec": rec}).run_once()
    fires = [m for m in rec.sent if m.kind == "fire"]
    assert [m.area_id for m in fires] == ["alta", "a"]  # primero la prioritaria
    assert fires[0].title.endswith("· prioridad alta") and fires[0].severity == "critical"
    assert "Detecciones nuevas: 1" in fires[0].plain() and "Detecciones nuevas: 1" in fires[1].plain()


def test_not_exclusive_if_higher_area_skips_source(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    high = Area(id="alta", name="Alta", bbox=(-63.05, -10.05, -62.95, -9.95), priority=1, sources=["fire_weather"])
    cfg.areas[0].priority = 3
    cfg.areas.append(high)
    src = StubSource("firms", [([ev("in", -10.0, -63.0)], [])])
    rec = RecNotifier()
    App(cfg, sources=[src], notifiers={"rec": rec}).run_once()
    # El área alta no vigila FIRMS: la detección no se pierde, se avisa en la baja.
    assert [m.area_id for m in rec.sent if m.kind == "fire"] == ["a"]


def test_config_rejects_unknown_area_source(tmp_path):
    (tmp_path / "c.yaml").write_text("areas:\n  - id: x\n    bbox: [0,0,1,1]\n    sources: [kanari]\n")
    with pytest.raises(ValueError):
        load_config(tmp_path / "c.yaml")


def test_repo_config_loads():
    cfg = load_config(ROOT / "config.yaml")
    cr = [a for a in cfg.areas if a.id == "costa-rica"][0]
    assert cr.level == "BAJA" and cr.priority == 3 and cr.sources == ["firms", "goes", "sentinel3", "gfw"]
    assert cr.query_polygons is not None


def test_retired_channels():
    import pytest

    from forestalert.notifiers import build_notifiers

    for name in ("whatsapp", "callmebot", "discord"):
        with pytest.raises(ValueError, match="se retiró"):
            build_notifiers({name: {"enabled": True}}, None)


def test_texto_de_prioridad_en_mensajes():
    """El nivel interno se escribe como prioridad de la zona; uno desconocido queda tal cual."""
    from forestalert.messages import Formatter, level_text, level_title

    assert level_title("PRIORITARIA") == "prioridad alta"
    assert level_title("INTERMEDIA") == "prioridad media"
    assert level_title("BAJA") == "prioridad baja"
    assert level_text("BAJA") == "baja (fuera de ASP)"
    assert level_text("INTERMEDIA") == "media (dentro de ASP)"
    assert level_text("PRIORITARIA") == "alta (área prioritaria)"
    assert level_title("OTRO") == "OTRO" and level_text("OTRO") == "OTRO"
    area = Area(id="b", name="Costa Rica (resto del país)", bbox=(-86.0, 8.0, -82.5, 11.3), priority=3, level="BAJA")
    assert Formatter.title("🔥 ALERTA", area) == "🔥 ALERTA · prioridad baja"
    assert Formatter.header(area) == ["Área: Costa Rica (resto del país)", "Prioridad de la zona: baja (fuera de ASP)"]
    sin_nivel = Area(id="x", name="X", bbox=(-86.0, 8.0, -82.5, 11.3), priority=3)
    assert Formatter.title("🔥 ALERTA", sin_nivel) == "🔥 ALERTA" and Formatter.header(sin_nivel) == ["Área: X"]
