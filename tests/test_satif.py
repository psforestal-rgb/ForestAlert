"""Registro de clases del SATIF y ajuste de umbrales."""

import json
import random
import struct
import zlib
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest
import requests

from forestalert import satif
from forestalert.satif import (
    LAYERS,
    NO_DATA,
    SatifRecorder,
    classify_rgba,
    decode_png,
    fit_thresholds,
    load_pairs,
    sample_classes,
)
from forestalert.satif import recover_from_pages as _recover  # la de verdad (conftest la anula en el resto)

from .conftest import FakeResponse

GREEN, YELLOW, ORANGE, RED = (15, 161, 49), (225, 225, 14), (214, 145, 42), (222, 0, 0)


# ------------------------------------------------------------ PNG de prueba
def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if pa <= pb and pa <= pc else (b if pb <= pc else c)


def encode_png(rows, color=6, palette=None, trns=None, filters=None):
    """PNG de 8 bits con el filtro indicado por fila (para probar los cinco)."""
    width = len(rows[0]) // {2: 3, 3: 1, 6: 4}[color]
    bpp = {2: 3, 3: 1, 6: 4}[color]
    raw = bytearray()
    prev = bytes(len(rows[0]))
    for y, row in enumerate(rows):
        f = filters[y % len(filters)] if filters else 0
        out = bytearray()
        for x, v in enumerate(row):
            a = row[x - bpp] if x >= bpp else 0
            b = prev[x]
            c = prev[x - bpp] if x >= bpp else 0
            pred = {0: 0, 1: a, 2: b, 3: (a + b) >> 1, 4: _paeth(a, b, c)}[f]
            out.append((v - pred) & 0xFF)
        raw += bytes([f]) + out
        prev = row

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, len(rows), 8, color, 0, 0, 0))
    if palette:
        png += chunk(b"PLTE", b"".join(bytes(p) for p in palette))
    if trns:
        png += chunk(b"tRNS", bytes(trns))
    return png + chunk(b"IDAT", zlib.compress(bytes(raw))) + chunk(b"IEND", b"")


def rgba_map(width, height, color_at):
    rows = []
    for y in range(height):
        row = bytearray()
        for x in range(width):
            c = color_at(x, y)
            row += bytes(c + (255,)) if c else b"\x00\x00\x00\x00"
        rows.append(bytes(row))
    return rows


def test_decode_png_all_filters_and_color_types():
    rng = random.Random(3)
    rows = [bytes(rng.randrange(256) for _ in range(7 * 4)) for _ in range(10)]
    w, h, out = decode_png(encode_png(rows, filters=[0, 1, 2, 3, 4]))
    assert (w, h) == (7, 10) and out == rows
    rgb = [bytes(rng.randrange(256) for _ in range(5 * 3)) for _ in range(4)]
    _, _, out = decode_png(encode_png(rgb, color=2, filters=[4, 3, 2, 1]))
    assert out[2][:4] == rgb[2][:3] + b"\xff"
    pal = [GREEN, RED, (0, 0, 0)]
    idx = [bytes([0, 1, 2, 1]), bytes([2, 2, 0, 0])]
    _, _, out = decode_png(encode_png(idx, color=3, palette=pal, trns=[255, 255, 0], filters=[1, 2]))
    assert out[0] == bytes(GREEN + (255,)) + bytes(RED + (255,)) + b"\x00\x00\x00\x00" + bytes(RED + (255,))
    with pytest.raises(ValueError, match="no es una imagen PNG"):
        decode_png(b"<html>error</html>")


def test_classify_and_sample():
    assert classify_rgba(*GREEN, 255) == 0
    assert classify_rgba(*YELLOW, 255) == 1
    assert classify_rgba(*ORANGE, 255) == 2
    assert classify_rgba(*RED, 255) == 3
    assert classify_rgba(220, 10, 5, 255) == 3  # casi rojo
    assert classify_rgba(0, 0, 255, 255) is None  # color ajeno a la leyenda
    assert classify_rgba(*RED, 0) is None  # transparente
    # Mapa 100×50 sobre el bbox (-86, 8, -82, 10): mitad oeste verde, este rojo,
    # y una franja transparente (mar) en la columna 60 con amarillo a su lado.
    bbox = (-86.0, 8.0, -82.0, 10.0)

    def color(x, y):
        if x == 60:
            return None
        if 61 <= x <= 62:
            return YELLOW
        if x >= 90:
            return None
        return GREEN if x < 50 else RED

    png = encode_png(rgba_map(100, 50, color), filters=[0, 1, 2, 3, 4])
    lon = lambda x: -86.0 + (x + 0.5) * 0.04  # noqa: E731
    pts = [(9.0, lon(10)), (9.0, lon(70)), (9.0, lon(60)), (9.0, lon(95)), (11.0, -84.0)]
    assert sample_classes(png, bbox, pts) == "03" + "1" + NO_DATA + NO_DATA


# ----------------------------------------------------------- registro diario
@dataclass
class P:
    lat: float
    lon: float
    km: float = 15
    areas: tuple = ("zona",)


@dataclass
class A:
    id: str
    level: str


class FakeFW:
    """Fuente de riesgo mínima: tres puntos y valores conocidos por hora."""

    name = "fire_weather"

    def __init__(self):
        self.points = [P(9.5, -84.9), P(9.5, -83.6, areas=("pais",)), P(10.5, -85.5, areas=("pais",))]
        self.areas = [A("zona", "PRIORITARIA"), A("pais", "BAJA")]

    def ensure_forecast(self):
        return None

    def hour_values(self, d, hour):
        return [{"t": 25.0, "hr": 60.0, "v": 10.0, "lluvia24": 0.0, "ffwi": 10.0 + i, "cbi": 20.0,
                 "fwi": [85.0, 10.0, 100.0, 4.0, 15.0, float(hour + i)]} for i in range(3)]

    def fwi_values(self, i, d):
        return [85.0, 10.0, 100.0, 4.0, 15.0, 12.0 + i]


def wms_route(colors_by_hour, calls=None):
    """GetMap simulado: el color de cada mitad del mapa depende de la capa (hora)."""
    by_layer = {v: k for k, v in LAYERS.items()}

    def route(url, kw):
        p = kw["params"]
        if calls is not None:
            calls.append(p["LAYERS"])
        hour = by_layer[p["LAYERS"]]
        w, h = int(p["WIDTH"]), int(p["HEIGHT"])
        west, east = colors_by_hour[hour]
        png = encode_png(rgba_map(w, h, lambda x, y: west if x < w // 2 else east), filters=[1])
        r = FakeResponse(status=200, content_type="image/png")
        r.content = png
        return r

    return route


def test_record_day_snapshots_values_and_publication(fake_http, tmp_path):
    fw = FakeFW()
    colors = {6: (GREEN, GREEN), 12: (GREEN, YELLOW), 18: (GREEN, GREEN)}
    calls = []
    http = fake_http({("GET", satif.DEFAULT_URL): wms_route(colors, calls)})
    rec = SatifRecorder({"enabled": True}, http, tmp_path / "satif")
    t1 = datetime(2026, 12, 4, 13, 17, tzinfo=timezone.utc)  # 07:17 en Costa Rica
    s = rec.record(fw, "America/Costa_Rica", now=t1, site_dir=tmp_path / "site")
    assert s["estado"] == "ok" and s["fecha"] == "2026-12-04" and not s["errores"]
    assert len(calls) == 3
    # bbox de 2,0° × 1,1° (puntos más 0,05° de margen) a 0,005° por píxel
    p = http.calls[0][2]["params"]
    assert (p["WIDTH"], p["HEIGHT"]) == (400, 220) and p["SRS"] == "EPSG:4326"
    assert p["BBOX"] == "-85.55000,9.45000,-83.55000,10.55000"
    day = json.loads((tmp_path / "satif" / "2026-12-04.json").read_text())
    # puntos: oeste, este y oeste del bbox
    assert day["satif"]["12"][0]["clases"] == "010"
    assert day["satif"]["6"][0]["clases"] == "000"
    assert day["forestalert"]["horas"]["12"]["fwi"] == [12.0, 13.0, 14.0]
    assert day["forestalert"]["fwi_diario"] == [12.0, 13.0, 14.0]
    pts = json.loads((tmp_path / "satif" / "puntos.json").read_text())
    assert pts["puntos"][0][2:] == ["zona", "PRIORITARIA"] and pts["puntos"][1][3] == "BAJA"
    # Publicado en el sitio con su índice
    assert (tmp_path / "site" / "data" / "satif" / "2026-12-04.json").exists()
    idx = json.loads((tmp_path / "site" / "data" / "satif" / "indice.json").read_text())
    assert idx["dias"][0]["fecha"] == "2026-12-04" and idx["dias"][0]["lecturas"]["12"] == 1

    # Una hora después, mismo mapa: se alarga la lectura. Cambia el de 12 h: lectura nueva.
    t2 = t1 + timedelta(hours=1)
    rec.record(fw, "America/Costa_Rica", now=t2)
    colors[12] = (ORANGE, RED)
    rec.record(fw, "America/Costa_Rica", now=t2 + timedelta(hours=1))
    day = json.loads((tmp_path / "satif" / "2026-12-04.json").read_text())
    assert len(day["satif"]["6"]) == 1 and day["satif"]["6"][0]["hasta"] == "2026-12-04T15:17Z"
    assert [x["clases"] for x in day["satif"]["12"]] == ["010", "232"]

    # Día siguiente, primera lectura igual a la última de ayer: se marca.
    rec.record(fw, "America/Costa_Rica", now=t1 + timedelta(days=1))
    nxt = json.loads((tmp_path / "satif" / "2026-12-05.json").read_text())
    assert nxt["satif"]["12"][0]["igual_que_ayer"] is True
    assert nxt["satif"]["6"][0]["igual_que_ayer"] is True


def test_record_errors_fail_fast_and_never_raise(fake_http, tmp_path):
    fw = FakeFW()

    def down(url, kw):
        raise requests.ConnectionError("sin conexión")

    http = fake_http({("GET", satif.DEFAULT_URL): down})
    rec = SatifRecorder({"enabled": True}, http, tmp_path / "satif")
    s = rec.record(fw, "America/Costa_Rica", now=datetime(2026, 12, 4, 18, tzinfo=timezone.utc))
    assert s["estado"] == "error" and len(http.calls) == 1, "sin red no se insiste con las otras horas"
    day = json.loads((tmp_path / "satif" / "2026-12-04.json").read_text())
    assert day["errores"][0]["hora"] == 6 and day["forestalert"] is not None

    def html(url, kw):
        r = FakeResponse(status=200, text="<ServiceException>")
        r.content = b"<ServiceException>"
        return r

    http2 = fake_http({("GET", satif.DEFAULT_URL): html})
    s2 = SatifRecorder({"enabled": True}, http2, tmp_path / "satif").record(
        fw, "America/Costa_Rica", now=datetime(2026, 12, 4, 19, tzinfo=timezone.utc))
    assert len(http2.calls) == 3 and all("no devolvió una imagen" in e for e in s2["errores"])
    assert SatifRecorder({"enabled": False}, http2, tmp_path / "x").record(fw, "UTC") == {"estado": "desactivado"}


def test_empty_map_is_a_failed_reading_and_keeps_the_good_one(fake_http, tmp_path):
    fw = FakeFW()
    colors = {6: (GREEN, YELLOW), 12: (ORANGE, RED), 18: (GREEN, GREEN)}
    http = fake_http({("GET", satif.DEFAULT_URL): wms_route(colors)})
    rec = SatifRecorder({"enabled": True}, http, tmp_path / "satif")
    t1 = datetime(2026, 12, 4, 13, 17, tzinfo=timezone.utc)
    assert rec.record(fw, "America/Costa_Rica", now=t1)["estado"] == "ok"

    # Una hora después la capa de 12 h llega como imagen válida pero transparente.
    colors[12] = (None, None)
    s = rec.record(fw, "America/Costa_Rica", now=t1 + timedelta(hours=1))
    assert s["estado"] == "parcial", "una hora sin clases no puede pasar por una lectura correcta"
    assert set(s["horas"]) == {6, 18}
    assert len(s["errores"]) == 1 and "ninguna clase de la leyenda" in s["errores"][0]
    assert len(http.calls) == 6, "no es un fallo de red: se siguen leyendo las otras horas"
    day = json.loads((tmp_path / "satif" / "2026-12-04.json").read_text())
    assert [x["clases"] for x in day["satif"]["12"]] == ["232"], "el mapa bueno sigue siendo el del día"
    assert day["errores"][-1]["hora"] == 12
    pairs = load_pairs(tmp_path / "satif", hours=(12,))
    assert sorted(c for _, c, *_ in pairs) == [2, 2, 3]

    # Las tres capas vacías: error, y nada se sobrescribe.
    colors.update({6: (None, None), 18: (None, None)})
    s = rec.record(fw, "America/Costa_Rica", now=t1 + timedelta(hours=2))
    assert s["estado"] == "error" and len(s["errores"]) == 3 and not s["horas"]
    day = json.loads((tmp_path / "satif" / "2026-12-04.json").read_text())
    assert [len(day["satif"][h]) for h in ("6", "12", "18")] == [1, 1, 1]


def test_load_pairs_ignores_readings_without_classes(fake_http, tmp_path):
    """Un archivo anterior al filtro podría tener una lectura vacía al final del día."""
    fw = FakeFW()
    http = fake_http({("GET", satif.DEFAULT_URL): wms_route({6: (GREEN, RED), 12: (GREEN, RED), 18: (GREEN, RED)})})
    rec = SatifRecorder({"enabled": True}, http, tmp_path / "satif")
    rec.record(fw, "America/Costa_Rica", now=datetime(2026, 12, 4, 13, 17, tzinfo=timezone.utc))
    f = tmp_path / "satif" / "2026-12-04.json"
    doc = json.loads(f.read_text())
    doc["satif"]["6"].append({"desde": "2026-12-04T20:17Z", "hasta": "2026-12-04T20:17Z",
                              "clases": NO_DATA * 3, "igual_que_ayer": False})
    f.write_text(json.dumps(doc))
    assert sorted(c for _, c, *_ in load_pairs(tmp_path / "satif", hours=(6,))) == [0, 0, 3]

    # Al día siguiente, el primer mapa se compara con el último mapa CON clases de ayer.
    rec.record(fw, "America/Costa_Rica", now=datetime(2026, 12, 5, 13, 17, tzinfo=timezone.utc))
    nxt = json.loads((tmp_path / "satif" / "2026-12-05.json").read_text())
    assert nxt["satif"]["6"][0]["igual_que_ayer"] is True


def test_retention_prunes_old_days(fake_http, tmp_path):
    fw = FakeFW()
    http = fake_http({("GET", satif.DEFAULT_URL): wms_route({h: (GREEN, GREEN) for h in LAYERS})})
    rec = SatifRecorder({"enabled": True, "retention_days": 30}, http, tmp_path / "satif")
    old = tmp_path / "satif" / "2026-10-01.json"
    old.parent.mkdir(parents=True)
    old.write_text(json.dumps({"version": 1, "fecha": "2026-10-01", "satif": {}}))
    rec.record(fw, "America/Costa_Rica", now=datetime(2026, 12, 4, 18, tzinfo=timezone.utc))
    assert not old.exists()


def test_recover_from_pages(tmp_path):
    day = {"version": 1, "fecha": "2026-12-01", "puntos_hash": "h", "satif": {}, "forestalert": None}

    class S:
        def get(self, url, timeout):
            if url.endswith("indice.json"):
                return FakeResponse(json_data={"version": 1, "dias": [{"fecha": "2026-12-01"}, {"fecha": "../x"}]})
            if url.endswith("puntos.json"):
                return FakeResponse(json_data={"version": 1, "hash": "h", "puntos": []})
            return FakeResponse(json_data=day)

    n = _recover(tmp_path, "https://u.github.io/R/data/satif", 400, S())
    assert n == 1 and (tmp_path / "2026-12-01.json").exists() and (tmp_path / "puntos.json").exists()
    assert satif.pages_satif_url("u/ForestAlert") == "https://u.github.io/ForestAlert/data/satif"


# ------------------------------------------------------------------ ajuste
def _synthetic(tmp_path: Path, cuts=(10.0, 20.0, 35.0), days=40, noise=1.5, seed=5, classes_max=3):
    """Registro con cortes conocidos: la clase oficial sale del FWI propio más un poco de ruido."""
    rng = random.Random(seed)
    folder = tmp_path / "satif"
    folder.mkdir()
    n_pts = 50
    (folder / "puntos.json").write_text(json.dumps({
        "version": 1, "hash": "h",
        "puntos": [[9.0, -84.0, "zona", "PRIORITARIA" if i < 10 else "BAJA"] for i in range(n_pts)],
    }))
    start = date(2027, 1, 10)
    for k in range(days):
        d = start + timedelta(days=k)
        horas, sat = {}, {}
        for h in (6, 12, 18):
            vals = [round(rng.uniform(0, 50), 1) for _ in range(n_pts)]
            cls = []
            for v in vals:
                x = v + rng.gauss(0, noise)
                c = sum(1 for t in cuts if x >= t)
                cls.append(str(min(c, classes_max)))
            horas[str(h)] = {"fwi": vals}
            sat[str(h)] = [{"desde": "x", "hasta": "x", "clases": "".join(cls), "igual_que_ayer": False}]
        (folder / f"{d.isoformat()}.json").write_text(json.dumps({
            "version": 1, "fecha": d.isoformat(), "puntos_hash": "h", "satif": sat,
            "forestalert": {"horas": horas, "fwi_diario": horas["12"]["fwi"]},
        }))
    return folder


def test_fit_recovers_known_thresholds(tmp_path):
    folder = _synthetic(tmp_path)
    pairs = load_pairs(folder)
    assert len(pairs) == 40 * 3 * 50
    res = fit_thresholds([(v, k) for v, k, *_ in pairs])
    for got, want in zip(res["cortes"], (10.0, 20.0, 35.0)):
        assert got == pytest.approx(want, abs=1.0)
    assert res["acierto"] > 0.85 and res["a_una_clase"] > 0.99
    ci = satif.bootstrap(pairs, rounds=40)
    for (lo, hi), want in zip(ci, (10.0, 20.0, 35.0)):
        assert lo - 1.0 <= want <= hi + 1.0
    # Filtros: hora y nivel
    assert len(load_pairs(folder, hours=(12,))) == 40 * 50
    assert len(load_pairs(folder, nivel="PRIORITARIA")) == 40 * 3 * 10


def test_fit_exact_on_separable_data_and_missing_classes():
    pairs = [(v, 0) for v in (1, 2, 3)] + [(v, 1) for v in (5, 6)] + [(v, 2) for v in (9, 9.5)]
    res = fit_thresholds(pairs)
    assert res["cortes"] == [4.0, 7.5, None], "sin casos «extremo» no hay corte alto→extremo"
    assert res["acierto"] == 1.0
    # Sin casos «alto» pero con «extremo»: el límite medio→extremo existe; los cortes vecinos no.
    pairs2 = [(1, 0), (2, 0), (5, 1), (6, 1), (20, 3), (25, 3)]
    res2 = fit_thresholds(pairs2)
    assert res2["cortes"] == [3.5, None, None]
    assert res2["limites"] == [(0, 1, 3.5), (1, 3, 13.0)]
    assert res2["acierto"] == 1.0
    # Un mismo valor nunca se reparte entre dos clases
    res3 = fit_thresholds([(5, 0), (5, 0), (5, 1), (8, 1)])
    assert res3["limites"] == [(0, 1, 6.5)]
    assert fit_thresholds([])["cortes"] == [None, None, None]
    assert fit_thresholds([(3, 1), (4, 1)])["limites"] == []


def test_balanced_weighting_keeps_rare_classes():
    # 1000 «bajo» repartidos hasta 30 y 20 «alto» entre 25 y 30: sin equilibrar, el corte se va
    # al final para no perder ningún «bajo»; equilibrado, los «alto» cuentan.
    rng = random.Random(1)
    pairs = [(round(rng.uniform(0, 30), 1), 0) for _ in range(1000)] + [(round(rng.uniform(25, 30), 1), 2) for _ in range(20)]
    eq = fit_thresholds(pairs, balanced=True)
    raw = fit_thresholds(pairs, balanced=False)
    assert eq["limites"][0][2] < 26 and eq["acierto_por_clase"][2] > 0.9
    assert raw["acierto"] >= eq["acierto"]


def test_report_and_first_map_equal_to_yesterday(tmp_path):
    folder = _synthetic(tmp_path, days=5)
    # Día con un único mapa igual al de ayer: se descarta por defecto.
    f = sorted(folder.glob("2027-*.json"))[-1]
    doc = json.loads(f.read_text())
    doc["satif"]["12"][0]["igual_que_ayer"] = True
    f.write_text(json.dumps(doc))
    assert len(load_pairs(folder, hours=(12,))) == 4 * 50
    assert len(load_pairs(folder, hours=(12,), incluir_iguales=True)) == 5 * 50
    txt = satif.report(folder, rounds=20)
    assert "Comparación con el SATIF" in txt and "De bajo a medio" in txt and "solo 5 días" in txt
    assert "no son los umbrales oficiales" in txt
    assert "Todavía no hay casos" in satif.report(tmp_path / "vacia")
    with pytest.raises(ValueError, match="índice desconocido"):
        load_pairs(folder, index="nada")


# --------------------------------------------------------- en la ejecución
def test_app_records_satif_and_skips_on_dry_run(fake_http, tmp_path):
    from forestalert.app import App

    from .test_dashboard import FakeFireWeather, FakeFirms, RecNotifier, make_cfg

    class FW(FakeFireWeather, FakeFW):
        def __init__(self):
            FakeFireWeather.__init__(self)
            FakeFW.__init__(self)

    cfg = make_cfg(tmp_path)
    cfg.raw["satif"] = {"enabled": True}
    calls = []
    http = fake_http({("GET", satif.DEFAULT_URL): wms_route({h: (GREEN, RED) for h in LAYERS}, calls)})
    app = App(cfg, http=http, sources=[FakeFirms([]), FW()], notifiers={"rec": RecNotifier()})
    app.clock = lambda: datetime(2026, 12, 4, 18, tzinfo=timezone.utc)
    app.run_once(dry_run=True, site_dir=tmp_path / "_dry")
    assert calls == [] and not (tmp_path / "state" / "satif").exists(), "la simulación no lee ni guarda"
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and rep.satif["estado"] == "ok" and len(calls) == 3
    assert (tmp_path / "state" / "satif" / "2026-12-04.json").exists()
    assert (tmp_path / "_site" / "data" / "satif" / "2026-12-04.json").exists()
    from forestalert.cli import run_report_text

    assert "Registro SATIF: ok (6 h, 12 h, 18 h leídas; 1 días registrados)" in run_report_text(rep)


def test_app_satif_failure_never_changes_exit_code(fake_http, tmp_path):
    from forestalert.app import App

    from .test_dashboard import FakeFireWeather, FakeFirms, RecNotifier, make_cfg

    class FW(FakeFireWeather, FakeFW):
        def __init__(self):
            FakeFireWeather.__init__(self)
            FakeFW.__init__(self)

        def hour_values(self, d, hour):
            raise RuntimeError("fallo interno")

    cfg = make_cfg(tmp_path)
    cfg.raw["satif"] = {"enabled": True}
    http = fake_http({("GET", satif.DEFAULT_URL): lambda url, kw: (_ for _ in ()).throw(requests.Timeout("lento"))})
    app = App(cfg, http=http, sources=[FakeFirms([]), FW()], notifiers={"rec": RecNotifier()})
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and rep.satif["estado"] == "error"
