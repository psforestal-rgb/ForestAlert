import json
import math
from datetime import datetime, timezone
from pathlib import Path

import pytest

import forestalert.dashboard as dash_mod
from forestalert.app import App
from forestalert.config import Config
from forestalert.dashboard import compact_payload, decode_rows, encode_rows, expand_payload, simplify_ring
from forestalert.geo import Area
from forestalert.models import Event

from .test_app import RecNotifier

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 12, 4, 0, 0, tzinfo=timezone.utc)  # las detecciones de prueba son del 3-12-2026


@pytest.fixture(autouse=True)
def fixed_clock(monkeypatch):
    """La ventana de incendios depende de la hora actual: se fija para que las pruebas no caduquen."""
    monkeypatch.setattr(dash_mod, "_now", lambda: NOW)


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
                                   "workflow": "forestalert.yml",
                                   "verificaciones": "dueno/repo-verificaciones", "intermediario": None}
    assert data["zona_horaria"] == "America/Costa_Rica"
    inc = data["incendios"]
    assert len(inc["puntos"]) == 3 and len(inc["focos"]) == 2  # f4 fuera de las áreas
    by_area = {f["area"]: f for f in inc["focos"]}
    assert by_area["zona"]["n"] == 2 and by_area["zona"]["frp_max"] == 12.0
    assert by_area["zona"]["conf"] == ["high", "low"] and by_area["zona"]["ultima"] == "2026-12-03T12:00Z"
    assert all(len(p["crtm05"]) == 2 for p in inc["puntos"])
    assert by_area["zona"]["asp"] is None  # sin capa de ASP configurada
    de = data["deforestacion"]
    assert de["puntos"] == [] and de["filas"]["campos"][:2] == ["lat", "lon"], "se publica en filas compactas"
    assert data["version"] == 2
    de = expand_payload(data)["deforestacion"]
    assert [z["area"] for z in de["zonas"]] == ["pais", "zona"]  # más reciente primero
    assert de["puntos"][0]["fecha"] == "2026-11-25"
    # Tamaño del píxel de cada fuente, para la superficie en hectáreas (site/superficie.js).
    assert de["pixel_m"] == {"Alertas integradas GFW (GLAD-L + GLAD-S2 + RADD)": 10}
    assert data["fuentes"]["firms"]["estado"] == "ok"
    assert data["fuentes"]["gfw"]["estado"] == "error" and data["fuentes"]["gfw"]["errores"] == ["GFW x: HTTP 503"]
    assert data["fuentes"]["riesgo"]["estado"] == "desactivada" and data["riesgo"] is None
    assert data["ajustes_archivo"] is False and data["ajustes"]["incendios"]["dias_mapa"] == 2

    areas = json.loads((out / "capas" / "areas.geojson").read_text(encoding="utf-8"))
    assert [f["properties"]["id"] for f in areas["features"]] == ["zona", "pais"]
    # «pais» no tiene forma, solo recuadro: la página no lo dibuja como tierra firme.
    assert [f["properties"].get("recuadro") for f in areas["features"]] == [None, True]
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
    assert saved["deforestacion"]["puntos"] == [], "vacío para páginas con el app.js anterior"
    assert expand_payload(saved)["deforestacion"]["puntos"][0]["fecha"] == "2026-11-20"
    assert saved["fuentes"]["gfw"]["estado"] == "error"

    # La publicación anterior ya en filas compactas (la de ahora) también se aprovecha.
    (out / "data" / "alertas.json").write_text(json.dumps(compact_payload(previous)), encoding="utf-8")
    again = load_previous_alerts(out, None)
    assert again["deforestacion"]["puntos"][0]["fecha"] == "2026-11-20"

    # Un archivo dañado (índice fuera de rango) no impide la publicación: se ignora.
    bad = compact_payload(previous)
    bad["deforestacion"]["filas"]["filas"][0][2] = 99
    (out / "data" / "alertas.json").write_text(json.dumps(bad), encoding="utf-8")
    assert load_previous_alerts(out, None) is None


def test_compact_rows_round_trip_and_size():
    import random
    rnd = random.Random(7)
    pts = [{"lat": round(rnd.uniform(8.1, 11.1), 5), "lon": round(rnd.uniform(-85.9, -82.6), 5),
            "fecha": f"2026-{rnd.randint(9, 12):02d}-{rnd.randint(1, 28):02d}",
            "conf": rnd.choice(["high", "nominal", "highest"]), "fuente": rnd.choice(["GLAD-S2", "RADD", "DIST"]),
            "area": rnd.choice(["cr-prioritaria", "cr-intermedia", "costa-rica"]), "zona": rnd.randint(0, 2500)}
           for _ in range(20000)]
    pts[3]["conf"] = None                 # valores ausentes
    pts[5]["extra"] = {"x": 1}            # una clave que no tienen los demás no se pierde
    block = encode_rows(pts)
    assert block["campos"] == ["lat", "lon", "fecha", "conf", "fuente", "area", "zona", "extra"]
    assert set(block["valores"]) == {"fecha", "conf", "fuente", "area"}
    back = decode_rows(json.loads(json.dumps(block)))
    assert back == [dict({k: None for k in block["campos"]}, **p) for p in pts]
    as_objects = len(json.dumps(pts, separators=(",", ":")))
    as_rows = len(json.dumps(block, separators=(",", ":")))
    assert as_rows < 0.5 * as_objects, (as_rows, as_objects)
    assert decode_rows(None) == [] and decode_rows({"campos": ["a"]}) == []
    # Lo que no tiene filas (publicaciones antiguas, otras claves) queda igual.
    old = {"deforestacion": {"puntos": [{"lat": 1}]}}
    assert expand_payload(old) is old and compact_payload({"x": 1}) == {"x": 1}


# ------------------------------------------------------ descargas e historial
import csv as _csv  # noqa: E402
import io as _io  # noqa: E402

from forestalert import history as hist_mod  # noqa: E402
from forestalert.history import recover_from_pages as real_recover  # noqa: E402

NOW_H = datetime(2026, 12, 4, 15, 0, tzinfo=timezone.utc)  # 09:00 en Costa Rica


def _app(tmp_path, fires, fw=None):
    cfg = make_cfg(tmp_path)
    sources = [FakeFirms(fires)] + ([fw] if fw else [])
    app = App(cfg, sources=sources, notifiers={"rec": RecNotifier()})
    app.clock = lambda: NOW_H
    return app


def test_downloads_csv_geojson_kml(tmp_path):
    fires = [fire("f1", 9.70, -83.70, 10, frp=12.0), fire("f3", 10.60, -85.40, 15)]
    app = _app(tmp_path, fires)
    app.run_once(site_dir=tmp_path / "_site")
    out = tmp_path / "_site"
    data = json.loads((out / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["descargas"]["focos"] == 2
    raw = (out / "data" / "descargas" / "focos.csv").read_text(encoding="utf-8")
    assert raw.startswith("﻿")
    rows = list(_csv.DictReader(_io.StringIO(raw.lstrip("﻿"))))
    assert len(rows) == 2 and rows[0]["fecha_local"].endswith("-06:00")
    assert {r["nivel"] for r in rows} == {"PRIORITARIA", "BAJA"} and rows[0]["confianza"] == "alta"
    gj = json.loads((out / "data" / "descargas" / "focos.geojson").read_text(encoding="utf-8"))
    assert len(gj["features"]) == 2 and gj["features"][0]["geometry"]["type"] == "Point"
    kml = (out / "data" / "descargas" / "focos.kml").read_text(encoding="utf-8")
    assert kml.count("<Placemark>") == 2 and "<coordinates>-83.7,9.7,0</coordinates>" in kml


def test_history_accumulates_dedupes_and_prunes(tmp_path):
    state_hist = tmp_path / "state" / "historial"
    # Un día viejo, fuera de la retención de 90 días: se borra
    state_hist.mkdir(parents=True)
    (state_hist / "2026-01-01.json").write_text(json.dumps({"version": 1, "fecha": "2026-01-01",
                                                             "incendios": {"puntos": [], "focos": []}, "riesgo": None}))
    app = _app(tmp_path, [fire("f1", 9.70, -83.70, 10, frp=12.0)])
    app.run_once(site_dir=tmp_path / "_site")
    # Segunda ejecución: el mismo punto otra vez y uno nuevo del mismo día
    app.sources[0].events = [fire("f1", 9.70, -83.70, 10, frp=12.0), fire("f2", 9.71, -83.71, 13, frp=4.0)]
    app.run_once(site_dir=tmp_path / "_site2")
    day = json.loads((state_hist / "2026-12-03.json").read_text(encoding="utf-8"))
    assert len(day["incendios"]["puntos"]) == 2 and len(day["incendios"]["focos"]) == 1
    assert {p["foco"] for p in day["incendios"]["puntos"]} == {0} and day["incendios"]["focos"][0]["id"] == 0
    assert day["incendios"]["focos"][0]["productos"] == ["VIIRS_NOAA20_NRT"]
    assert not (state_hist / "2026-01-01.json").exists()
    idx = json.loads((tmp_path / "_site2" / "data" / "historial" / "indice.json").read_text(encoding="utf-8"))
    assert [d["fecha"] for d in idx["dias"]] == ["2026-12-03"] and idx["dias"][0]["puntos"] == 2
    assert (tmp_path / "_site2" / "data" / "historial" / "2026-12-03.json").exists()
    data = json.loads((tmp_path / "_site2" / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["historial"]["dias"] == 1 and data["historial"]["retencion_dias"] == 90


def test_history_dry_run_does_not_touch_state(tmp_path):
    app = _app(tmp_path, [fire("f1", 9.70, -83.70, 10)])
    app.run_once(dry_run=True, site_dir=tmp_path / "_site")
    assert not (tmp_path / "state" / "historial").exists()
    assert (tmp_path / "_site" / "data" / "historial" / "2026-12-03.json").exists()


class FakeFireWeatherHist(FakeFireWeather):
    def history_day(self, d):
        if d.isoformat() != "2026-12-03":
            return None
        return [{"lat": 9.75, "lon": -83.75, "km": 5, "area": "zona",
                 "v": [61.0, "2026-12-03T19:00Z", 33.0, 25, 30, 99.0, [[1, 2], [3, 4], [5, 6]], [90, 50, 300, 9, 70, 31.2]]}]


def test_history_keeps_risk_of_past_days(tmp_path):
    app = _app(tmp_path, [], fw=FakeFireWeatherHist())
    app.run_once(site_dir=tmp_path / "_site")
    day = json.loads((tmp_path / "state" / "historial" / "2026-12-03.json").read_text(encoding="utf-8"))
    assert day["riesgo"]["puntos"][0]["v"][7][5] == 31.2 and len(day["riesgo"]["puntos"][0]["crtm05"]) == 2
    idx = json.loads((tmp_path / "_site" / "data" / "historial" / "indice.json").read_text(encoding="utf-8"))
    assert idx["dias"][0]["riesgo"] is True and idx["dias"][0]["ffwi_max"] == 61.0 and idx["dias"][0]["fwi_max"] == 31.2


def test_channels_summary_has_no_secrets(tmp_path):
    from forestalert.notifiers import NtfyNotifier

    cfg = make_cfg(tmp_path)
    n = NtfyNotifier({"topic": "secreto-general", "por_nivel": {"PRIORITARIA": "secreto-zona"}}, http=None)
    app = App(cfg, sources=[FakeFirms([])], notifiers={"ntfy": n})
    app.clock = lambda: NOW_H
    app.run_once(dry_run=True, site_dir=tmp_path / "_site")
    raw = (tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8")
    data = json.loads(raw)
    assert data["canales"] == {"general": ["ntfy"], "por_nivel": {"PRIORITARIA": ["ntfy"], "INTERMEDIA": [], "BAJA": []}}
    assert "secreto" not in raw


class _Resp:
    def __init__(self, status, data=None):
        self.status_code = status
        self._data = data

    def json(self):
        return self._data


class _Session:
    def __init__(self, files):
        self.files = files
        self.urls = []

    def get(self, url, timeout=None):
        self.urls.append(url)
        name = url.rsplit("/", 1)[-1]
        return _Resp(200, self.files[name]) if name in self.files else _Resp(404)


def test_recover_history_from_pages(tmp_path):
    base = "https://dueno.github.io/repo/data/historial"
    snap = {"version": 1, "fecha": "2026-12-02", "incendios": {"puntos": [], "focos": []}, "riesgo": None}
    s = _Session({"indice.json": {"dias": [{"fecha": "2026-12-02"}, {"fecha": "../malo"}, {"fecha": "2026-12-01"}]},
                  "2026-12-02.json": snap})
    n = real_recover(tmp_path / "h", base, 90, session=s)
    assert n == 1 and (tmp_path / "h" / "2026-12-02.json").exists()
    assert all("malo" not in u for u in s.urls)
    # Con índice local no se descarga nada
    (tmp_path / "h" / "indice.json").write_text("{}")
    assert real_recover(tmp_path / "h", base, 90, session=s) == 0
    assert hist_mod.pages_history_url("dueno/dueno.github.io") == "https://dueno.github.io/data/historial"


def test_last_success_per_source(tmp_path):
    from forestalert.dashboard import mark_last_success, write_site

    now = "2026-12-07T02:10:00Z"

    def payload(**estados):
        return {"generado": now, "fuentes": {k: {"estado": v} for k, v in estados.items()}}

    ok = mark_last_success(payload(firms="ok", gfw="atrasado", riesgo="desactivada"), None)
    assert ok["fuentes"]["firms"]["ultimo_ok"] == now
    assert ok["fuentes"]["gfw"]["ultimo_ok"] == now  # atrasado: la consulta respondió
    assert "ultimo_ok" not in ok["fuentes"]["riesgo"]

    prev = {"generado": "2026-12-07T01:10:00Z",
            "fuentes": {"firms": {"estado": "ok", "ultimo_ok": "2026-12-07T01:10:00Z"},
                        "gfw": {"estado": "error", "ultimo_ok": "2026-12-06T20:00:00Z"},
                        "riesgo": {"estado": "ok"}}}
    failed = mark_last_success(payload(firms="error", gfw="error", riesgo="antiguo"), prev)
    assert failed["fuentes"]["firms"]["ultimo_ok"] == "2026-12-07T01:10:00Z"
    assert failed["fuentes"]["gfw"]["ultimo_ok"] == "2026-12-06T20:00:00Z"  # se arrastra
    assert failed["fuentes"]["riesgo"]["ultimo_ok"] == "2026-12-07T01:10:00Z"  # anterior sin el campo

    unknown = mark_last_success(payload(firms="error"), {"generado": "x", "fuentes": {"firms": {"estado": "error"}}})
    assert unknown["fuentes"]["firms"]["ultimo_ok"] is None
    assert mark_last_success(payload(firms="error"), None)["fuentes"]["firms"]["ultimo_ok"] is None

    # write_site lee la publicación anterior cuando FIRMS falla.
    class Builder:
        def build(self):
            return {"generado": now, "repositorio": None,
                    "fuentes": {"firms": {"estado": "error", "errores": ["HTTP 500"]}, "gfw": {"estado": "ok"}},
                    "incendios": {"puntos": []}, "deforestacion": {"puntos": []}, "riesgo": None}

        def build_layers(self):
            return {}

    out = tmp_path / "site"
    (out / "data").mkdir(parents=True)
    (out / "data" / "alertas.json").write_text(json.dumps(prev), encoding="utf-8")
    written = write_site(Builder(), out)
    assert written["fuentes"]["firms"]["ultimo_ok"] == "2026-12-07T01:10:00Z"
    assert written["fuentes"]["gfw"]["ultimo_ok"] == now


def test_truncation_keeps_priority_area(tmp_path, monkeypatch):
    """Con más píxeles que el tope, se recortan los viejos de menor prioridad, no los prioritarios."""
    from datetime import timedelta

    import forestalert.dashboard as dash
    from forestalert.config import load_config
    from forestalert.dashboard import DashboardBuilder

    cfg = load_config(ROOT / "config.yaml")
    app = App(cfg, sources=[FakeFirms([])], notifiers={})
    builder = DashboardBuilder(app)
    by_id = {a.id: a for a in builder.areas}
    prio, rest = by_id["cr-prioritaria"], by_id["costa-rica"]
    t0 = datetime(2026, 11, 1, tzinfo=timezone.utc)

    def ev(i, lat, lon, days):
        return Event(kind="deforestation", source="GFW", key=f"d{i}", lat=lat, lon=lon,
                     when=t0 + timedelta(days=days), confidence="high", attrs={"label": "x"})

    old_prio = [(prio, ev(i, 9.60 + i * 0.03, -83.75, 0)) for i in range(3)]  # los más viejos
    new_rest = [(rest, ev(10 + i, 10.5 + i * 0.03, -85.3, 20)) for i in range(5)]
    builder.defo = new_rest + old_prio
    monkeypatch.setattr(dash, "MAX_POINTS", 4)
    payload = builder._defo_payload()
    areas = [p["area"] for p in payload["puntos"]]
    assert payload["truncado"] is True and len(areas) == 4
    assert areas.count("cr-prioritaria") == 3  # los prioritarios se conservan todos
    assert areas.count("costa-rica") == 1
    kept = [p for p in payload["puntos"] if p["area"] == "costa-rica"]
    assert kept[0]["fecha"] == "2026-11-21"


def _fire_at(key, when, lat=9.70, lon=-83.70):
    return Event(kind="fire", source="FIRMS VIIRS_NOAA20_NRT", key=key, lat=lat, lon=lon, when=when,
                 confidence="high", attrs={"frp": 5.0, "product": "VIIRS_NOAA20_NRT", "satellite": "N20", "daynight": "D"})


def test_fire_window_is_exactly_fire_days(tmp_path):
    """FIRMS entrega más de lo pedido (~54 h el CSV público): solo se publican las últimas 24 × días h."""
    from datetime import timedelta

    from forestalert.dashboard import DashboardBuilder

    fires = [
        _fire_at("justo", NOW - timedelta(hours=48), 9.70, -83.70),        # el límite entra
        _fire_at("dentro", NOW - timedelta(hours=47, minutes=59), 9.71, -83.71),
        _fire_at("pasado", NOW - timedelta(hours=48, minutes=1), 9.72, -83.72),
        _fire_at("viejo", NOW - timedelta(hours=54), 9.73, -83.73),
        _fire_at("naive", (NOW - timedelta(hours=10)).replace(tzinfo=None), 9.74, -83.74),  # sin zona: UTC
        _fire_at("sin_hora", None, 9.75, -83.75),
    ]
    app = App(make_cfg(tmp_path), sources=[FakeFirms(fires)], notifiers={})
    builder = DashboardBuilder(app)
    assert builder.fire_days == 2
    builder.collect_fires()
    assert {e.key for e in builder.fires} == {"justo", "dentro", "naive", "sin_hora"}


def test_fire_window_follows_dias_mapa(tmp_path):
    from datetime import timedelta

    from forestalert.dashboard import DashboardBuilder

    app = App(make_cfg(tmp_path), sources=[FakeFirms([
        _fire_at("a", NOW - timedelta(hours=20)), _fire_at("b", NOW - timedelta(hours=30), 9.71, -83.71),
        _fire_at("c", NOW - timedelta(hours=60), 9.72, -83.72)])], notifiers={})
    builder = DashboardBuilder(app)
    builder.fire_days = 1
    builder.collect_fires()
    assert {e.key for e in builder.fires} == {"a"}
    builder.fire_days = 3
    builder.collect_fires()
    assert {e.key for e in builder.fires} == {"a", "b", "c"}


def test_fire_window_published_in_site(tmp_path):
    """Lo que se publica en alertas.json respeta la ventana, y `dias` coincide."""
    from datetime import timedelta

    fires = [_fire_at("nuevo", NOW - timedelta(hours=5)), _fire_at("viejo", NOW - timedelta(hours=53), 9.71, -83.71)]
    app = App(make_cfg(tmp_path), sources=[FakeFirms(fires)], notifiers={})
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.site_error is None
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["incendios"]["dias"] == 2
    assert [p["fecha"] for p in data["incendios"]["puntos"]] == ["2026-12-03T19:00Z"]


def test_intermediario_url_solo_https(tmp_path, monkeypatch):
    """La dirección del intermediario para guardaparques llega a la página solo si es https."""
    from types import SimpleNamespace

    from forestalert.dashboard import DashboardBuilder

    monkeypatch.setenv("GITHUB_REPOSITORY", "dueno/repo")
    cfg = make_cfg(tmp_path)
    casos = {
        "https://forestalert-intermediario.dueno.workers.dev/": "https://forestalert-intermediario.dueno.workers.dev",
        "https://x.example/api": "https://x.example/api",
        "http://x.example": None,
        "javascript:alert(1)": None,
        "https://x.example/a b": None,
        "": None,
    }
    for url, esperado in casos.items():
        cfg.raw["intermediario_url"] = url
        b = DashboardBuilder(SimpleNamespace(cfg=cfg, sources=[]))
        assert b._repo()["intermediario"] == esperado, url
