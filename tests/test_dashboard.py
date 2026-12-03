import json
import math
from datetime import datetime, timezone
from pathlib import Path

from forestalert.app import App
from forestalert.config import Config
from forestalert.dashboard import simplify_ring
from forestalert.geo import Area
from forestalert.models import Event

from .test_app import RecNotifier

ROOT = Path(__file__).resolve().parents[1]


def test_simplify_ring_keeps_original_vertices_and_shape():
    # Círculo de ~1 km con 720 vértices: con 25 m de tolerancia quedan pocos vértices
    ring = [(-84 + 0.009 * math.cos(math.radians(a / 2)), 9.9 + 0.009 * math.sin(math.radians(a / 2)))
            for a in range(720)]
    ring.append(ring[0])
    out = simplify_ring(ring, 25.0)
    assert out[0] == out[-1] and 8 <= len(out) < 60
    originals = {(round(x, 5), round(y, 5)) for x, y in ring}
    assert all((x, y) in originals for x, y in out)
    # Un anillo más pequeño que la tolerancia colapsa
    tiny = [(-84, 9.9), (-84.00001, 9.9), (-84.00001, 9.90001), (-84, 9.9)]
    assert simplify_ring(tiny, 25.0) is None


class FakeFirms:
    name = "firms"
    mode = "API de área (MAP_KEY)"
    products = ["VIIRS_NOAA20_NRT"]

    def __init__(self, events):
        self.events = events
        self.window_calls = []

    def fetch_window(self, bbox, days):
        self.window_calls.append((bbox, days))
        return self.events, []

    def fetch(self, area):
        return [e for e in self.events if area.contains(e.lat, e.lon)], []


class FakeGfw:
    name = "gfw"
    lookback_days = 45
    datasets = [{"id": "gfw_integrated_alerts"}]

    def __init__(self, events):
        self.events = events

    def fetch(self, area):
        return [e for e in self.events if area.contains(e.lat, e.lon)], ["GFW x: HTTP 503"]


def fire(key, lat, lon, hour, frp=5.0, conf="high"):
    return Event(kind="fire", source="FIRMS VIIRS_NOAA20_NRT", key=key, lat=lat, lon=lon,
                 when=datetime(2026, 12, 3, hour, 0, tzinfo=timezone.utc), confidence=conf,
                 attrs={"frp": frp, "product": "VIIRS_NOAA20_NRT", "satellite": "N20", "daynight": "D"})


def defo(key, lat, lon, day):
    return Event(kind="deforestation", source="GFW gfw_integrated_alerts", key=key, lat=lat, lon=lon,
                 when=datetime.fromisoformat(f"{day}T00:00+00:00"), confidence="high",
                 attrs={"label": "Alertas integradas", "date": day})


def make_cfg(tmp_path):
    ring = [(-84.0, 9.5), (-83.5, 9.5), (-83.5, 10.0), (-84.0, 10.0), (-84.0, 9.5)]
    zona = Area(id="zona", name="Zona", bbox=(-84.0, 9.5, -83.5, 10.0), polygons=[[ring]], priority=1,
                level="PRIORITARIA")
    pais = Area(id="pais", name="País", bbox=(-86.0, 8.0, -82.5, 11.0), priority=3, level="BAJA")
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    return Config(raw={"cluster_km": 2.0, "site_static": "site",
                       "areas": [{"id": "zona"}, {"id": "pais"}]},
                  base_dir=tmp_path, areas=[zona, pais], state_file=tmp_path / "state" / "state.json",
                  retention_days=120, send_on_first_run=False, timezone="America/Costa_Rica",
                  max_items_per_message=10)


def test_run_once_writes_site(tmp_path, monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "dueno/repo")
    monkeypatch.setenv("GITHUB_REF_NAME", "rama")
    fires = [
        fire("f1", 9.70, -83.70, 10, frp=12.0),          # zona prioritaria
        fire("f2", 9.701, -83.701, 12, frp=3.0, conf="low"),  # mismo foco
        fire("f3", 10.60, -85.40, 15),                    # resto del país
        fire("f4", 12.00, -86.20, 16),                    # fuera de todas las áreas
    ]
    cfg = make_cfg(tmp_path)
    firms = FakeFirms(fires)
    gfw = FakeGfw([defo("d1", 9.80, -83.60, "2026-11-20"), defo("d2", 10.0, -84.5, "2026-11-25")])
    app = App(cfg, sources=[firms, gfw], notifiers={"rec": RecNotifier()})
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.site_error is None and rep.exit_code == 0
    assert firms.window_calls == [((-86.0, 8.0, -82.5, 11.0), 2)]

    out = tmp_path / "_site"
    assert (out / "index.html").exists()
    data = json.loads((out / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["repositorio"] == {"nombre": "dueno/repo", "rama": "rama", "ajustes": "ajustes.yaml",
                                   "workflow": "forestalert.yml"}
    assert data["zona_horaria"] == "America/Costa_Rica"
    inc = data["incendios"]
    assert len(inc["puntos"]) == 3 and len(inc["focos"]) == 2  # f4 fuera de las áreas
    by_area = {f["area"]: f for f in inc["focos"]}
    assert by_area["zona"]["n"] == 2 and by_area["zona"]["frp_max"] == 12.0
    assert by_area["zona"]["conf"] == ["high", "low"] and by_area["zona"]["ultima"] == "2026-12-03T12:00Z"
    assert all(len(p["crtm05"]) == 2 for p in inc["puntos"])
    assert by_area["zona"]["asp"] is None  # sin capa de ASP configurada
    de = data["deforestacion"]
    assert [z["area"] for z in de["zonas"]] == ["pais", "zona"]  # más reciente primero
    assert de["puntos"][0]["fecha"] == "2026-11-25"
    assert data["fuentes"]["firms"]["estado"] == "ok"
    assert data["fuentes"]["gfw"]["estado"] == "error" and data["fuentes"]["gfw"]["errores"] == ["GFW x: HTTP 503"]
    assert data["fuentes"]["riesgo"]["estado"] == "desactivada" and data["riesgo"] is None
    assert data["ajustes_archivo"] is False and data["ajustes"]["incendios"]["dias_mapa"] == 2

    areas = json.loads((out / "capas" / "areas.geojson").read_text(encoding="utf-8"))
    assert [f["properties"]["id"] for f in areas["features"]] == ["zona", "pais"]
    assert areas["features"][0]["geometry"]["type"] == "MultiPolygon"


class FakeFireWeather:
    """Fuente de riesgo simulada: un aviso por área, sin red."""

    name = "fire_weather"

    def __init__(self, with_points=True):
        self.with_points = with_points
        self.fetched = []

    def map_payload(self):
        puntos = []
        if self.with_points:
            puntos = [{"lat": 9.75, "lon": -83.75, "km": 5, "area": "zona",
                       "d": [[95.0, "2026-12-04T18:00Z", 35.0, 20, 50]]}]
        return {"dias": ["2026-12-04"], "dias_alerta": 3, "umbrales": {"ALTO": 50.0, "MUY ALTO": 80.0},
                "pronostico_utc": "2026-12-03T12:00:00Z", "error": None, "puntos": puntos}

    def fetch(self, area, by_priority_only=False):
        self.fetched.append((area.id, by_priority_only))
        lat, lon = (9.75, -83.75) if area.id == "zona" else (10.5, -85.2)
        ev = Event(kind="fire_weather", source="Open-Meteo FFWI", key=f"{area.id}|2026-12-04|MUY ALTO",
                   lat=lat, lon=lon, when=datetime(2026, 12, 4, 18, 0, tzinfo=timezone.utc), confidence=None,
                   attrs={"date": "2026-12-04", "level": "MUY ALTO", "ffwi": 95.0, "temp_c": 35.0, "rh": 20,
                          "wind_kmh": 50, "points_at_risk": 2, "points_total": 10})
        return [ev], []


def test_risk_alerts_in_site(tmp_path):
    cfg = make_cfg(tmp_path)
    zona, pais = cfg.areas
    pais.sources = ["firms"]  # el país no tiene la fuente de riesgo: se muestra pero no avisa
    fw = FakeFireWeather()
    app = App(cfg, sources=[FakeFirms([]), fw], notifiers={"rec": RecNotifier()})
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.site_error is None
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    alertas = data["riesgo"]["alertas"]
    assert [a["area"] for a in alertas] == ["zona", "pais"]
    by_area = {a["area"]: a for a in alertas}
    z = by_area["zona"]
    assert z["avisa"] is True and by_area["pais"]["avisa"] is False
    assert z["fecha"] == "2026-12-04" and z["nivel"] == "MUY ALTO" and z["ffwi"] == 95.0
    assert z["hora"] == "2026-12-04T18:00Z" and z["viento_kmh"] == 50 and z["rh"] == 20
    assert z["puntos_riesgo"] == 2 and z["puntos_total"] == 10
    assert len(z["crtm05"]) == 2 and z["asp"] is None
    assert data["riesgo"]["puntos"][0]["crtm05"] == z["crtm05"]
    assert data["fuentes"]["riesgo"]["estado"] == "ok"
    # El área que avisa usa el cálculo de los mensajes; la que no, cede puntos por prioridad
    assert ("zona", False) in fw.fetched and ("pais", True) in fw.fetched and ("zona", True) not in fw.fetched

    # Un área silenciada (notify: false) sigue en el mapa pero no avisa
    zona.notify = False
    App(cfg, sources=[FakeFirms([]), fw], notifiers={"rec": RecNotifier()}).run_once(site_dir=tmp_path / "_s2")
    data = json.loads((tmp_path / "_s2" / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert [a["avisa"] for a in data["riesgo"]["alertas"]] == [False, False]


def test_risk_alerts_empty_without_forecast(tmp_path):
    cfg = make_cfg(tmp_path)
    fw = FakeFireWeather(with_points=False)
    app = App(cfg, sources=[FakeFirms([]), fw], notifiers={"rec": RecNotifier()})
    app.run_once(site_dir=tmp_path / "_site")
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["riesgo"]["alertas"] == [] and data["riesgo"]["puntos"] == []


def test_site_error_gives_exit_code_3(tmp_path):
    cfg = make_cfg(tmp_path)
    cfg.raw["site_static"] = "no-existe"
    rec = RecNotifier()
    rep = App(cfg, sources=[FakeFirms([])], notifiers={"rec": rec}).run_once(site_dir=tmp_path / "_site")
    assert rep.site_error and rep.exit_code == 3


def test_real_config_layers(tmp_path):
    """Capas de la página con la configuración real: ASP con los mismos nombres que los mensajes."""
    from forestalert.config import load_config
    from forestalert.dashboard import DashboardBuilder

    cfg = load_config(ROOT / "config.yaml")
    app = App(cfg, sources=[FakeFirms([])], notifiers={})
    builder = DashboardBuilder(app)
    layers = builder.build_layers()
    asp = layers["asp.geojson"]["features"]
    assert len(asp) == 173
    assert any(f["properties"]["nombre"] == "Parque Nacional Tapanti-Macizo de la Muerte (P24)" for f in asp)
    areas = {f["properties"]["id"]: f for f in layers["areas.geojson"]["features"]}
    assert areas["cr-intermedia"]["properties"]["igual_que_asp"] is True and areas["cr-intermedia"]["geometry"] is None
    assert areas["cr-prioritaria"]["geometry"]["type"] == "MultiPolygon"
    size = len(json.dumps(layers["asp.geojson"])) + len(json.dumps(layers["areas.geojson"]))
    assert size < 2_000_000  # ligeras para el navegador


def test_keeps_previous_deforestation_when_gfw_fails(tmp_path):
    from forestalert.dashboard import keep_previous_deforestation, load_previous_alerts, write_site

    previous = {
        "generado": "2026-12-03T20:22:59Z",
        "deforestacion": {
            "dias": 45,
            "zonas": [{"id": 0}],
            "puntos": [{"lat": 9.5, "lon": -83.7, "fecha": "2026-11-20"}],
            "truncado": False,
        },
    }
    payload = {
        "repositorio": {"nombre": "dueno/repo"},
        "deforestacion": {"dias": 45, "zonas": [], "puntos": [], "truncado": False},
        "fuentes": {"gfw": {"estado": "error", "detalle": "gfw_integrated_alerts", "errores": ["HTTP 422"]}},
        "incendios": {"puntos": []},
        "riesgo": None,
    }
    kept = keep_previous_deforestation(payload, previous)
    assert kept["deforestacion"]["puntos"][0]["lat"] == 9.5
    assert kept["fuentes"]["gfw"]["conservado_desde"] == "2026-12-03T20:22:59Z"
    assert "última publicación correcta" in kept["fuentes"]["gfw"]["detalle"]

    again_payload = {
        "deforestacion": {"dias": 45, "zonas": [], "puntos": [], "truncado": False},
        "fuentes": {"gfw": {"estado": "error", "detalle": "gfw_integrated_alerts", "errores": ["HTTP 422"]}},
    }
    again_previous = {
        "generado": "2026-12-03T22:42:53Z",
        "deforestacion": previous["deforestacion"],
        "fuentes": {"gfw": {"estado": "error", "conservado_desde": "2026-12-03T20:22:59Z"}},
    }
    again = keep_previous_deforestation(again_payload, again_previous)
    assert again["fuentes"]["gfw"]["conservado_desde"] == "2026-12-03T20:22:59Z"
    assert "2026-12-03T22:42:53Z" not in again["fuentes"]["gfw"]["detalle"]

    fresh = keep_previous_deforestation(
        {"deforestacion": {"puntos": []}, "fuentes": {"gfw": {"estado": "ok", "detalle": "x"}}},
        previous,
    )
    assert fresh["deforestacion"]["puntos"] == []

    partial = keep_previous_deforestation(
        {"deforestacion": {"puntos": [{"lat": 8.0}]}, "fuentes": {"gfw": {"estado": "error", "detalle": "x"}}},
        previous,
    )
    assert partial["deforestacion"]["puntos"] == [{"lat": 8.0}]

    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "alertas.json").write_text(json.dumps(previous), encoding="utf-8")
    assert load_previous_alerts(tmp_path, {"nombre": "dueno/repo"})["generado"] == "2026-12-03T20:22:59Z"

    class Builder:
        def build(self):
            return {
                "repositorio": None,
                "deforestacion": {"dias": 45, "zonas": [], "puntos": [], "truncado": False},
                "fuentes": {"gfw": {"estado": "error", "detalle": "gfw", "errores": ["HTTP 422"]}},
                "incendios": {"puntos": []},
                "riesgo": None,
            }

        def build_layers(self):
            return {}

    out = tmp_path / "site"
    # El archivo anterior está en otro directorio: se siembra en la salida.
    out.mkdir()
    (out / "data").mkdir()
    (out / "data" / "alertas.json").write_text(json.dumps(previous), encoding="utf-8")
    written = write_site(Builder(), out)
    saved = json.loads((out / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert written["deforestacion"]["zonas"] == [{"id": 0}]
    assert saved["deforestacion"]["puntos"][0]["fecha"] == "2026-11-20"
    assert saved["fuentes"]["gfw"]["estado"] == "error"
