"""Cruce de las alertas de GFW con los focos de calor previos (forestalert/cruce.py)."""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone

import pytest

from forestalert import cruce
from forestalert.app import App
from forestalert.config import Config
from forestalert.dashboard import expand_payload
from forestalert.geo import Area
from forestalert.messages import Formatter
from forestalert.models import Event

TZ = "America/Costa_Rica"
LAT, LON = 10.5, -85.4
CR = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1, level="PRIORITARIA")


def offset(lat, lon, north_m=0.0, east_m=0.0):
    import math

    m_per_deg = math.radians(1) * 6371008.8  # la misma esfera que cruce.distance_m
    return lat + north_m / m_per_deg, lon + east_m / (m_per_deg * math.cos(math.radians(lat)))


def pt(lat, lon, fecha, producto="VIIRS_NOAA20_NRT", conf="high"):
    return {"lat": lat, "lon": lon, "fecha": fecha, "producto": producto, "conf": conf}


def opts(**kw):
    raw = {}
    raw.update(kw)
    return cruce.parse_config(raw)


def write_day(hist, day, points):
    hist.mkdir(parents=True, exist_ok=True)
    (hist / f"{day}.json").write_text(json.dumps({
        "version": 1, "fecha": day, "zona_horaria": TZ, "incendios": {"puntos": points, "focos": []}, "riesgo": None,
    }), encoding="utf-8")


# ----------------------------------------------------------------- configuración
def test_parse_config_defaults_and_overrides():
    o = cruce.parse_config(None)
    assert o == {"activar": True, "dias_antes": 30, "dias_despues": 0, "confianza_minima": "nominal",
                 "radios_m": {"viirs": 500, "modis": 1000, "sentinel3": 1000, "goes": 0}}
    o = cruce.parse_config({"dias_antes": 10, "dias_despues": 2, "confianza_minima": "HIGH",
                            "radios_m": {"goes": 2500, "viirs": 400}})
    assert o["dias_antes"] == 10 and o["dias_despues"] == 2 and o["confianza_minima"] == "high"
    assert o["radios_m"] == {"viirs": 400, "modis": 1000, "sentinel3": 1000, "goes": 2500}
    assert cruce.parse_config({"activar": False})["activar"] is False


@pytest.mark.parametrize("raw, msg", [
    ({"activar": "si"}, "activar"),
    ({"dias_antes": 0}, "dias_antes"),
    ({"dias_antes": 91}, "dias_antes"),
    ({"dias_antes": 5.5}, "dias_antes"),
    ({"dias_despues": 8}, "dias_despues"),
    ({"dias_despues": True}, "dias_despues"),
    ({"confianza_minima": "alta"}, "confianza_minima"),
    ({"radios_m": [500]}, "radios_m"),
    ({"radios_m": {"landsat": 100}}, "landsat"),
    ({"radios_m": {"viirs": -1}}, "viirs"),
    ({"radios_m": {"viirs": 6000}}, "viirs"),
    ({"radios_m": {"viirs": 0, "modis": 0, "sentinel3": 0, "goes": 0}}, "al menos una"),
])
def test_parse_config_errors(raw, msg):
    with pytest.raises(ValueError, match=msg):
        cruce.parse_config(raw)


def test_family_of():
    assert cruce.family_of("VIIRS_NOAA21_NRT") == "viirs"
    assert cruce.family_of("MODIS_NRT") == "modis"
    assert cruce.family_of("S3_SLSTR_FRP") == "sentinel3"
    assert cruce.family_of("GOES19_FDC") == "goes"
    assert cruce.family_of("LANDSAT_NRT") is None and cruce.family_of(None) is None


def test_distance_m():
    lat2, lon2 = offset(LAT, LON, north_m=300, east_m=400)
    assert cruce.distance_m(LAT, LON, lat2, lon2) == pytest.approx(500, abs=2)


# ------------------------------------------------------------------------ índice
def test_near_radius_by_sensor_window_and_confidence():
    idx = cruce.FireIndex(opts(), TZ)
    v_in = offset(LAT, LON, east_m=450)
    v_out = offset(LAT, LON, east_m=560)
    m_in = offset(LAT, LON, north_m=900)
    g_near = offset(LAT, LON, north_m=100)
    # 2026-12-05 18:00 UTC = 12:00 local del 5 de diciembre.
    idx.add_point(pt(*v_in, "2026-12-05T18:00Z"))
    idx.add_point(pt(*v_out, "2026-12-05T18:00Z"))
    idx.add_point(pt(*m_in, "2026-12-01T19:30Z", producto="MODIS_NRT", conf="nominal"))
    idx.add_point(pt(*g_near, "2026-12-05T18:00Z", producto="GOES19_FDC"))  # GOES: radio 0, no se usa
    idx.add_point(pt(*offset(LAT, LON, east_m=50), "2026-12-05T18:00Z", conf="low"))  # confianza baja
    assert idx.n == 3 and idx.ignored["familia"] == 1 and idx.ignored["confianza"] == 1
    m = idx.near(LAT, LON, "2026-12-10")
    assert m.n == 2 and round(m.dist_min_m) == 450
    s = m.summary()
    assert s == {"detecciones": 2, "primera": "2026-12-01", "ultima": "2026-12-05", "sensores": ["VIIRS", "MODIS"],
                 "dist_min_m": 450}
    # Ventana: 30 días antes y el mismo día; un foco posterior a la alerta no cuenta.
    assert idx.near(LAT, LON, "2026-12-05").n == 2
    assert idx.near(LAT, LON, "2026-12-04").n == 1  # solo el MODIS del 1
    assert idx.near(LAT, LON, "2026-11-30") is None
    assert idx.near(LAT, LON, "2027-01-04").n == 1  # el 5-12 está a 30 días; el 1-12 no
    assert idx.near(LAT, LON, "2027-01-05") is None
    assert idx.near(LAT, LON, None) is None and idx.near(LAT, LON, "no-fecha") is None


def test_local_day_and_days_after():
    # 2026-12-06 03:00 UTC es el 5 de diciembre a las 21:00 en Costa Rica.
    idx = cruce.FireIndex(opts(), TZ)
    idx.add_point(pt(LAT, LON, "2026-12-06T03:00Z"))
    assert idx.near(LAT, LON, "2026-12-05").n == 1
    idx2 = cruce.FireIndex(opts(dias_despues=2), TZ)
    idx2.add_point(pt(LAT, LON, "2026-12-07T18:00Z"))
    assert idx2.near(LAT, LON, "2026-12-05").n == 1
    assert idx2.near(LAT, LON, "2026-12-04") is None


def test_goes_radius_when_enabled_and_dedupe():
    idx = cruce.FireIndex(opts(radios_m={"goes": 2500}), TZ)
    g = offset(LAT, LON, north_m=2000)
    assert idx.add_point(pt(*g, "2026-12-05T18:00Z", producto="GOES19_FDC"))
    assert not idx.add_point(pt(*g, "2026-12-05T18:00Z", producto="GOES19_FDC"))  # repetida
    m = idx.near(LAT, LON, "2026-12-06")
    assert m.n == 1 and m.summary()["sensores"] == ["GOES-19"]


def test_load_history_and_coverage(tmp_path):
    hist = tmp_path / "historial"
    write_day(hist, "2026-11-20", [pt(LAT, LON, "2026-11-20T18:00Z")])
    write_day(hist, "2026-12-05", [pt(*offset(LAT, LON, east_m=200), "2026-12-05T18:00Z", producto="S3_SLSTR_FRP",
                                      conf="nominal")])
    (hist / "indice.json").write_text("{}")
    (hist / "2026-12-06.json").write_text("{roto")
    idx = cruce.FireIndex(opts(), TZ)
    assert idx.load_history(hist) == 2
    assert idx.desde == date(2026, 11, 20) and idx.n == 2
    m = idx.near(LAT, LON, "2026-12-08")
    assert m.n == 2 and m.summary()["sensores"] == ["VIIRS", "Sentinel-3"]
    # La ventana de una alerta del 8-12 empieza el 8-11, antes del historial: cobertura parcial.
    assert idx.coverage(date(2026, 12, 8)) == "parcial"
    assert idx.coverage(date(2026, 12, 25)) == "completa"
    assert cruce.FireIndex(opts(), TZ).coverage(date(2026, 12, 8)) == "sin_datos"
    # Con `oldest`, los días anteriores no se leen.
    idx2 = cruce.FireIndex(opts(), TZ)
    assert idx2.load_history(hist, oldest=date(2026, 12, 1)) == 1 and idx2.desde == date(2026, 12, 5)
    assert cruce.FireIndex(opts(), TZ).load_history(tmp_path / "no-existe") == 0


def test_build_index_with_current_events(tmp_path):
    ev = Event(kind="fire", source="FIRMS", key="k", lat=LAT, lon=LON,
               when=datetime(2026, 12, 11, 19, 0, tzinfo=timezone.utc), confidence="nominal",
               attrs={"product": "VIIRS_NOAA21_NRT"})
    idx = cruce.build_index(opts(), TZ, tmp_path / "historial", [ev], today=date(2026, 12, 12))
    assert idx.n == 1 and idx.desde == date(2026, 12, 11)
    assert idx.near(LAT, LON, "2026-12-12").n == 1


# ------------------------------------------------------------------ mapa y avisos
def defo_payload():
    near = offset(LAT, LON, east_m=300)
    return {
        "zonas": [{"id": 0, "n": 2}, {"id": 1, "n": 1}],
        "puntos": [
            {"lat": near[0], "lon": near[1], "fecha": "2026-12-10", "zona": 0},
            {"lat": LAT + 0.02, "lon": LON, "fecha": "2026-12-10", "zona": 0},
            {"lat": 9.9, "lon": -84.0, "fecha": "2026-12-10", "zona": 1},
        ],
    }


def test_annotate_deforestation():
    idx = cruce.FireIndex(opts(), TZ)
    idx.add_point(pt(LAT, LON, "2026-12-03T18:00Z"))
    idx.desde = date(2026, 12, 1)
    de = defo_payload()
    out = cruce.annotate_deforestation(de, idx)
    assert [p["fuego"] for p in de["puntos"]] == [300, None, None]
    assert de["zonas"][0]["fuego"] == {"detecciones": 1, "primera": "2026-12-03", "ultima": "2026-12-03",
                                       "sensores": ["VIIRS"], "dist_min_m": 300, "pixeles": 1}
    assert de["zonas"][1]["fuego"] is None
    assert out["activo"] and out["zonas_con_fuego"] == 1 and out["pixeles_con_fuego"] == 1
    assert out["historial_desde"] == "2026-12-01" and out["pixeles_cobertura_parcial"] == 3
    assert out["radios_m"] == {"VIIRS": 500, "MODIS": 1000, "Sentinel-3": 1000, "GOES-19": 0}


def test_fire_line_text():
    m = cruce.FireMatch()
    m.detecciones = [cruce.Detection(LAT, LON, None, date(2026, 12, 2), "viirs", "V"),
                     cruce.Detection(LAT, LON, None, date(2026, 12, 5), "modis", "M"),
                     cruce.Detection(LAT, LON, None, date(2026, 12, 5), "sentinel3", "S")]
    m.dist_min_m = 321.6
    assert cruce.fire_line(m, lambda d: d.isoformat()) == (
        "🔥 Focos de calor previos a 322 m: 3 detecciones VIIRS, MODIS y Sentinel-3 (2026-12-02 al 2026-12-05). "
        "Probable perturbación por fuego.")
    m.detecciones = m.detecciones[:1]
    assert cruce.fire_line(m, lambda d: d.isoformat(), pixels=1) == (
        "🔥 Focos de calor previos a 322 m: 1 detección VIIRS (2026-12-02), junto a 1 píxel de la zona. "
        "Probable perturbación por fuego.")


def defo_event(key, lat, lon, day):
    return Event(kind="deforestation", source="GFW umd_glad_dist_alerts", key=key, lat=lat, lon=lon,
                 when=datetime.fromisoformat(f"{day}T00:00+00:00"), confidence="high",
                 attrs={"label": "DIST-ALERT (UMD, perturbación de vegetación)", "date": day})


def test_deforestation_message_line():
    fmt = Formatter(TZ, 10)
    evs = [defo_event("a", *offset(LAT, LON, east_m=300), "2026-12-10"),
           defo_event("b", *offset(LAT, LON, east_m=900), "2026-12-10")]
    plain = fmt.deforestation_message(CR, evs, 2.0).plain()
    assert "Focos de calor previos" not in plain  # sin índice no hay línea
    idx = cruce.FireIndex(opts(), TZ)
    idx.add_point(pt(LAT, LON, "2026-12-03T18:00Z"))
    fmt.prior_fire = idx
    plain = fmt.deforestation_message(CR, evs, 2.0).plain()
    assert ("🔥 Focos de calor previos a 300 m: 1 detección VIIRS (2026-12-03), junto a 1 píxel de la zona. "
            "Probable perturbación por fuego.") in plain

    class Broken:
        def near(self, *a):
            raise RuntimeError("roto")

    fmt.prior_fire = Broken()
    assert "Alertas nuevas: 2" in fmt.deforestation_message(CR, evs, 2.0).plain()


# ----------------------------------------------------------------- integración
class FakeGfw:
    name = "gfw"
    lookback_days = 45
    datasets = [{"id": "umd_glad_dist_alerts"}]

    def __init__(self, events):
        self.events = events

    def fetch(self, area):
        return [e for e in self.events if area.contains(e.lat, e.lon)], []


def _cfg(tmp_path, extra=None):
    area = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1, level="PRIORITARIA",
                sources=["gfw"])
    raw = {"cluster_km": 2.0, "site_static": "site", "areas": [{"id": "cr"}], "sources": {"gfw": {}}}
    raw.update(extra or {})
    (tmp_path / "site").mkdir(exist_ok=True)
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    return Config(raw=raw, base_dir=tmp_path, areas=[area], state_file=tmp_path / "state" / "state.json",
                  retention_days=120, send_on_first_run=True, timezone=TZ, max_items_per_message=10)


def _read_site(tmp_path):
    return expand_payload(json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8")))


def test_app_integration(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    monkeypatch.setattr(dash_mod, "_now", lambda: datetime(2026, 12, 12, 18, 0, tzinfo=timezone.utc))
    write_day(tmp_path / "state" / "historial", "2026-12-03", [pt(LAT, LON, "2026-12-03T18:00Z")])
    cfg = _cfg(tmp_path)
    rec = RecNotifier()
    gfw = FakeGfw([defo_event("a", *offset(LAT, LON, east_m=300), "2026-12-10"),
                   defo_event("b", 9.9, -84.0, "2026-12-10")])
    app = App(cfg, sources=[gfw], notifiers={"rec": rec})
    app.clock = lambda: datetime(2026, 12, 12, 18, 0, tzinfo=timezone.utc)
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0
    text = "\n".join(m.plain() for m in rec.sent)
    assert "🔥 Focos de calor previos a 300 m: 1 detección VIIRS (2026-12-03). Probable perturbación por fuego." in text
    assert text.count("Focos de calor previos") == 1
    data = _read_site(tmp_path)
    de = data["deforestacion"]
    assert "fuego" in json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text())["deforestacion"]["filas"]["campos"]
    by_lat = {round(p["lat"], 3): p for p in de["puntos"]}
    assert by_lat[round(LAT, 3)]["fuego"] == 300 and by_lat[9.9]["fuego"] is None
    fire_zones = [z for z in de["zonas"] if z.get("fuego")]
    assert len(fire_zones) == 1 and fire_zones[0]["fuego"]["sensores"] == ["VIIRS"]
    cf = de["cruce_fuego"]
    assert cf["activo"] and cf["zonas_con_fuego"] == 1 and cf["historial_desde"] == "2026-12-03"


def test_app_crossing_disabled_or_without_gfw(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    monkeypatch.setattr(dash_mod, "_now", lambda: datetime(2026, 12, 12, 18, 0, tzinfo=timezone.utc))
    write_day(tmp_path / "state" / "historial", "2026-12-03", [pt(LAT, LON, "2026-12-03T18:00Z")])
    ev = defo_event("a", *offset(LAT, LON, east_m=300), "2026-12-10")
    rec = RecNotifier()
    app = App(_cfg(tmp_path, {"cruce_fuego": {"activar": False}}), sources=[FakeGfw([ev])], notifiers={"rec": rec})
    app.run_once(dry_run=True, site_dir=tmp_path / "_site")
    de = _read_site(tmp_path)["deforestacion"]
    assert de["cruce_fuego"] == {"activo": False, "detalle": "Desactivado en config.yaml (cruce_fuego.activar)"}
    assert all("fuego" not in p for p in de["puntos"])
    app = App(_cfg(tmp_path), sources=[], notifiers={})
    app.run_once(dry_run=True, site_dir=tmp_path / "_site")
    assert _read_site(tmp_path)["deforestacion"]["cruce_fuego"]["detalle"] == "Sin alertas de Global Forest Watch"


def test_invalid_config_stops_app(tmp_path):
    with pytest.raises(ValueError, match="dias_antes"):
        App(_cfg(tmp_path, {"cruce_fuego": {"dias_antes": 0}}), sources=[], notifiers={})


def test_index_error_does_not_break_alerts(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    monkeypatch.setattr(dash_mod, "_now", lambda: datetime(2026, 12, 12, 18, 0, tzinfo=timezone.utc))

    def boom(*a, **k):
        raise RuntimeError("disco lleno")

    monkeypatch.setattr(cruce, "build_index", boom)
    rec = RecNotifier()
    app = App(_cfg(tmp_path), sources=[FakeGfw([defo_event("a", LAT, LON, "2026-12-10")])], notifiers={"rec": rec})
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and len(rec.sent) == 1
    cf = _read_site(tmp_path)["deforestacion"]["cruce_fuego"]
    assert cf == {"activo": False, "detalle": "Error: disco lleno"}
