"""Pruebas de la fuente de lluvia NASA GPM IMERG temprano (GPM_3IMERGHHE V07, GES DISC).

Los archivos se generan con h5py con la estructura de IMERG V07B: /Grid/precipitation float32
[time][lon][lat] en mm/h con _FillValue -9999.9, /Grid/lat y /Grid/lon con los centros de celdas
de 0,1°. Para que sean pequeños, la rejilla sintética cubre solo América Central (los archivos
reales son globales; el lector usa lat/lon del archivo, no posiciones fijas).
"""

from __future__ import annotations

import csv
import io
import json
from datetime import datetime, timedelta, timezone

import pytest

h5py = pytest.importorskip("h5py")
np = pytest.importorskip("numpy")

from forestalert.app import App, build_sources  # noqa: E402
from forestalert.config import Config  # noqa: E402
from forestalert.geo import Area  # noqa: E402
from forestalert.grouping import Cluster  # noqa: E402
from forestalert.messages import Formatter, rain_text  # noqa: E402
from forestalert.models import Event  # noqa: E402
from forestalert.sources.imerg import (  # noqa: E402
    DEFAULT_BASE_URL,
    ImergSource,
    cell_center,
    cell_index,
    file_start,
    read_rain,
)

from .test_dashboard import FakeFirms  # noqa: E402

TOKEN = "tok-123"
REGION = (-87.6, 7.0, -81.5, 12.0)
FIRE = (10.05, -85.24)  # celda IMERG con centro (10.05, -85.25)
FIRE_CELL = (10.05, -85.25)
LAT = np.round(5.05 + 0.1 * np.arange(100), 2).astype("float32")  # 5.05 … 14.95
LON = np.round(-89.95 + 0.1 * np.arange(110), 2).astype("float32")  # -89.95 … -79.05
T0 = datetime(2026, 10, 15, 0, 0, tzinfo=timezone.utc)


# ------------------------------------------------------------ archivo sintético
_BLOBS: dict[tuple, bytes] = {}


def _idx(arr, v):
    return int(np.argmin(np.abs(arr.astype("float64") - v)))


def make_imerg(rates=(), missing=(), drop=None, shape=None, step=0.1) -> bytes:
    """rates: ((lat, lon, mm/h), ...) en centros de celda; missing: ((lat, lon), ...) con _FillValue."""
    key = (tuple(rates), tuple(missing), drop, shape, step)
    if key not in _BLOBS:
        lat = LAT if step == 0.1 else np.round(5.05 + step * np.arange(100), 3).astype("float32")
        prec = np.zeros((1, LON.size, lat.size), dtype="float32")
        for la, lo, v in rates:
            prec[0, _idx(LON, lo), _idx(lat, la)] = v
        for la, lo in missing:
            prec[0, _idx(LON, lo), _idx(lat, la)] = -9999.9
        if shape == "lat-lon":
            prec = np.transpose(prec, (0, 2, 1)).copy()
        bio = io.BytesIO()
        with h5py.File(bio, "w") as f:
            g = f.create_group("Grid")
            if drop != "precipitation":
                d = g.create_dataset("precipitation", data=prec, compression="gzip")
                d.attrs["_FillValue"] = np.float32(-9999.9)
                d.attrs["units"] = "mm/hr"
            if drop != "lat":
                g.create_dataset("lat", data=lat)
            g.create_dataset("lon", data=LON)
        _BLOBS[key] = bio.getvalue()
    return _BLOBS[key]


def name_for(t: datetime) -> str:
    e = t + timedelta(minutes=29, seconds=59)
    return (f"3B-HHR-E.MS.MRG.3IMERG.{t:%Y%m%d}-S{t:%H%M%S}-E{e:%H%M%S}."
            f"{t.hour * 60 + t.minute:04d}.V07B.HDF5")


class Resp:
    def __init__(self, status=200, content=b"", url=""):
        self.status_code = status
        self.content = content
        self.text = content.decode("utf-8", "replace") if isinstance(content, bytes) else content
        self.url = url


class FakeDisc:
    """Archivo HTTPS de GES DISC simulado: un archivo cada 30 min entre start y end.

    rain = {inicio: ((lat, lon, mm/h), ...)}, missing = {inicio: ((lat, lon), ...)}.
    """

    base = DEFAULT_BASE_URL

    def __init__(self, start, end, rain=None, missing=None, broken=(), token=TOKEN, login_on_download=False,
                 list_status=200):
        self.files = {}
        t = start
        while t <= end:
            self.files[t] = (tuple((rain or {}).get(t, ())), tuple((missing or {}).get(t, ())))
            t += timedelta(minutes=30)
        self.broken = set(broken)
        self.token = token
        self.login_on_download = login_on_download
        self.list_status = list_status
        self.listings = []
        self.downloads = []
        self.headers = []

    def _dir(self, t):
        return f"{self.base}/{t:%Y}/{t.timetuple().tm_yday:03d}/"

    def get(self, url, headers=None, **kw):
        self.headers.append(dict(headers or {}))
        if (headers or {}).get("Authorization") != f"Bearer {self.token}":
            return Resp(401, b"Unauthorized", url)
        if url.endswith("/"):
            self.listings.append(url)
            if self.list_status != 200:
                return Resp(self.list_status, b"error", url)
            names = [name_for(t) for t in sorted(self.files) if self._dir(t) == url]
            if not names:
                return Resp(404, b"Not Found", url)
            body = "<html><body><table>" + "".join(
                f'<tr><td><a href="{n}">{n}</a></td><td><a href="{n}.xml">{n}.xml</a></td></tr>' for n in names
            ) + "</table></body></html>"
            return Resp(200, body.encode(), url)
        self.downloads.append(url)
        if self.login_on_download:
            return Resp(200, b"<html>Earthdata Login</html>", "https://urs.earthdata.nasa.gov/oauth/authorize?x=1")
        for t, (rates, miss) in self.files.items():
            if url == self._dir(t) + name_for(t):
                if t in self.broken:
                    return Resp(200, b"<html>error</html>", url)
                return Resp(200, make_imerg(rates, miss), url)
        return Resp(404, b"Not Found", url)


def source(disc, tmp_path, now, **cfg):
    cfg.setdefault("token", TOKEN)
    cfg.setdefault("workers", 2)
    src = ImergSource(cfg, disc, now=now)
    src.set_region(REGION)
    src.set_cache_dir(tmp_path)
    src.begin_run()
    return src


def at(h, m=0):
    return T0 + timedelta(hours=h, minutes=m)


# --------------------------------------------------------------------- lectura
def test_file_start_and_cells():
    assert file_start(name_for(at(13, 30))) == at(13, 30)
    assert file_start("3B-HHR-E.MS.MRG.3IMERG.20261015-S133000-E135959.0810.V07B.HDF5.xml") == at(13, 30)
    assert file_start("otro.HDF5") is None
    assert cell_index(*FIRE) == (1000, 947)
    assert cell_center(1000, 947) == pytest.approx(FIRE_CELL)
    assert cell_index(-90, -180) == (0, 0) and cell_index(90, 180) == (1799, 3599)


def test_read_rain_converts_filters_and_marks_missing():
    data = make_imerg(rates=((10.05, -85.25, 4.0), (10.15, -85.25, 0.0), (13.95, -79.55, 6.0), (11.95, -84.05, -3.0)),
                      missing=((9.05, -84.05),))
    rain, missing = read_rain(data, REGION)
    # 4 mm/h durante media hora = 2 mm; 13.95/-79.55 queda fuera de la región; 0 no se guarda.
    assert rain == {cell_index(10.05, -85.25): pytest.approx(2.0)}
    assert missing == {cell_index(9.05, -84.05), cell_index(11.95, -84.05)}  # _FillValue y negativo
    assert read_rain(data, (0.0, 0.0, 1.0, 1.0)) == ({}, set())


@pytest.mark.parametrize("data,msg", [
    (b"<html>login</html>", "no legible"),
    (make_imerg(drop="precipitation"), "Grid/precipitation"),
    (make_imerg(drop="lat"), "Grid/lat"),
    (make_imerg(shape="lat-lon"), "forma inesperada"),
    (make_imerg(step=0.25), "no es de 0.1"),
])
def test_read_rain_bad_files(data, msg):
    with pytest.raises(ValueError, match=msg):
        read_rain(data, REGION)


def test_reads_new_files_only_with_token_and_sums_by_hour(tmp_path):
    rain = {at(10): ((10.05, -85.25, 4.0),), at(10, 30): ((10.05, -85.25, 2.0),), at(11): ((10.05, -85.25, 1.0),)}
    disc = FakeDisc(at(8), at(11, 30), rain)
    now = at(16)  # IMERG temprano: la última media hora publicada empieza a las 11:30
    src = source(disc, tmp_path, now=now, lookback_hours=8)
    src.update()
    assert src.last_run["leidos"] == 8 and src.last_run["fallidos"] == 0 and src.errors == []
    assert all(h.get("Authorization") == f"Bearer {TOKEN}" for h in disc.headers)
    cache = json.loads((tmp_path / "imerg.json").read_text(encoding="utf-8"))
    i, j = cell_index(*FIRE)
    assert ["2026-10-15T10:00:00Z", i, j, 300] in cache["celdas"]  # 2 + 1 mm, en centésimas
    assert ["2026-10-15T11:00:00Z", i, j, 50] in cache["celdas"]
    assert cache["leidos"]["2026-10-15T10:00:00Z"] == [0, 1800]
    assert TOKEN not in (tmp_path / "imerg.json").read_text(encoding="utf-8")
    # Segunda ejecución: nada nuevo que descargar.
    n = len(disc.downloads)
    src2 = source(disc, tmp_path, now=now, lookback_hours=8)
    src2.update()
    assert len(disc.downloads) == n and src2.last_run["leidos"] == 0


def test_max_files_reads_newest_first(tmp_path):
    disc = FakeDisc(at(8), at(11, 30))
    src = source(disc, tmp_path, now=at(16), lookback_hours=8, max_files_per_run=3)
    src.update()
    assert [file_start(u) for u in disc.downloads] == [at(11, 30), at(11), at(10, 30)]
    assert src.last_run["omitidos_por_tope"] == 5


def test_time_budget_stops_downloads(tmp_path, monkeypatch):
    import forestalert.sources.imerg as mod

    ticks = iter([0, 0, 1000, 1000, 1000, 1000])
    monkeypatch.setattr(mod.time, "monotonic", lambda: next(ticks, 1000))
    disc = FakeDisc(at(8), at(11, 30))
    src = source(disc, tmp_path, now=at(16), lookback_hours=8, workers=2, time_budget_seconds=30)
    src.update()
    assert src.last_run["leidos"] == 2 and src.last_run["omitidos_por_tope"] == 6


def test_day_directory_not_yet_created_is_ignored(tmp_path):
    disc = FakeDisc(at(20), at(23, 30))
    src = source(disc, tmp_path, now=at(23, 59) + timedelta(hours=1), lookback_hours=6)  # ya es el día 16
    src.update()
    assert src.errors == [] and src.last_run["leidos"] == 8
    assert any(u.endswith("/2026/289/") for u in disc.listings)  # 16-10 no existe aún (404)


def test_rejected_token_is_reported_without_leaking_it(tmp_path):
    disc = FakeDisc(at(8), at(11, 30), token="otro")
    src = source(disc, tmp_path, now=at(16), lookback_hours=8)
    src.update()
    assert len(src.errors) == 1 and "Earthdata rechazó el token" in src.errors[0]
    assert TOKEN not in src.errors[0] and disc.downloads == []


def test_login_page_stops_downloads(tmp_path):
    disc = FakeDisc(at(8), at(11, 30), login_on_download=True)
    src = source(disc, tmp_path, now=at(16), lookback_hours=8, workers=2)
    src.update()
    assert len(disc.downloads) == 2  # el primer lote; los demás no se intentan
    assert src.errors == [src.errors[0]] and "NASA GESDISC DATA ARCHIVE" in src.errors[0]
    assert src.last_run["fallidos"] == 2 and src.last_run["omitidos_por_tope"] == 6


def test_listing_error_is_reported(tmp_path):
    disc = FakeDisc(at(8), at(11, 30), list_status=500)
    src = source(disc, tmp_path, now=at(16), lookback_hours=8)
    src.update()
    assert src.errors == ["IMERG: HTTP 500"] and src.freshness()["estado"] == "desconocido"


def test_broken_file_is_retried_next_run(tmp_path):
    disc = FakeDisc(at(10), at(11, 30), broken={at(11)})
    src = source(disc, tmp_path, now=at(16), lookback_hours=8)
    src.update()
    assert src.last_run["leidos"] == 3 and src.last_run["fallidos"] == 1
    assert "no es un archivo HDF5" in src.errors[0]
    disc.broken.clear()
    src2 = source(disc, tmp_path, now=at(16), lookback_hours=8)
    src2.update()
    assert src2.last_run["leidos"] == 1 and file_start(disc.downloads[-1]) == at(11)


def test_retention_prunes_and_cache_rebuilt_on_region_change(tmp_path):
    disc = FakeDisc(at(0), at(1, 30), {at(0): ((10.05, -85.25, 4.0),)})
    src = source(disc, tmp_path, now=at(6), lookback_hours=8)
    src.update()
    assert json.loads((tmp_path / "imerg.json").read_text(encoding="utf-8"))["celdas"]
    later = FakeDisc(at(50), at(50, 30))
    src2 = source(later, tmp_path, now=at(54), lookback_hours=6, retention_hours=48)
    src2.update()
    cache = json.loads((tmp_path / "imerg.json").read_text(encoding="utf-8"))
    assert cache["celdas"] == [] and set(cache["leidos"]) == {"2026-10-17T02:00:00Z"}
    src3 = ImergSource({"token": TOKEN, "lookback_hours": 6}, FakeDisc(at(50), at(50)), now=at(54))
    src3.set_region((-86.0, 8.0, -82.0, 11.5))
    src3.set_cache_dir(tmp_path)
    src3.update()
    assert src3.last_run["leidos"] == 1  # la caché era de otra región: se reconstruye


def test_dry_run_does_not_write_cache(tmp_path):
    src = source(FakeDisc(at(10), at(10)), tmp_path, now=at(14))
    src.persist_cache = False
    src.update()
    assert not (tmp_path / "imerg.json").exists()


# --------------------------------------------------------------- consultas
def test_near_sums_window_and_reports_coverage(tmp_path):
    rain = {at(2): ((10.05, -85.25, 2.0),), at(9, 30): ((10.05, -85.25, 3.0), (10.15, -85.25, 9.0)),
            at(10): ((10.05, -85.25, 1.0),)}
    disc = FakeDisc(at(0), at(11, 30), rain)
    src = source(disc, tmp_path, now=at(16), lookback_hours=17, window_hours=2)
    # Foco a las 11:20: horas completas 09:00-11:59 = 6 medias horas, todas publicadas.
    info = src.near(*FIRE, at(11, 20))
    assert info == {"mm": 2.0, "cobertura": 1.0, "horas": 2.0, "celda": [10.05, -85.25]}
    # La celda vecina (10.15) no cuenta para este foco.
    # Foco a las 13:10: ventana 11:00-13:59, solo 11:00 y 11:30 publicadas (IMERG tarda ~4 h).
    late = src.near(*FIRE, at(13, 10))
    assert late["mm"] == 0.0 and late["cobertura"] == pytest.approx(2 / 6, abs=1e-3)
    assert src.near(*FIRE, None) is None
    assert src.near(*FIRE, at(20)) is None  # ninguna media hora leída en la ventana


def test_near_missing_cell_values_reduce_coverage(tmp_path):
    disc = FakeDisc(at(9), at(10, 30), missing={at(9): ((10.05, -85.25),), at(9, 30): ((10.05, -85.25),)})
    src = source(disc, tmp_path, now=at(16), lookback_hours=8, window_hours=1)
    info = src.near(*FIRE, at(10, 10))  # horas 09:00 y 10:00: 4 medias horas, 2 sin dato en la celda
    assert info["cobertura"] == 0.5 and info["mm"] == 0.0
    all_missing = FakeDisc(at(9), at(9, 30), missing={at(9): ((10.05, -85.25),), at(9, 30): ((10.05, -85.25),)})
    src2 = source(all_missing, tmp_path / "b", now=at(16), lookback_hours=8, window_hours=1)
    assert src2.near(*FIRE, at(9, 40)) is None


def test_map_payload(tmp_path):
    rain = {at(10): ((10.05, -85.25, 30.0), (10.15, -85.25, 1.0), (11.05, -84.05, 4.0))}
    disc = FakeDisc(at(0), at(11, 30), rain)
    src = source(disc, tmp_path, now=at(15, 45), lookback_hours=16, window_hours=12, min_map_mm=1,
                 max_files_per_run=40)
    p = src.map_payload((-86.0, 8.0, -82.5, 11.3))
    # 30 mm/h → 15 mm; 4 mm/h → 2 mm; 1 mm/h → 0,5 mm (bajo el mínimo).
    assert p["celdas"] == [[10.05, -85.25, 15.0], [11.05, -84.05, 2.0]]
    assert p["maximo_mm"] == 15.0 and p["horas"] == 12 and p["celda_grados"] == 0.1
    assert p["desde"] == "2026-10-15T03:00:00Z" and p["ultimo_dato"] == "2026-10-15T12:00:00Z"
    assert p["cobertura"] == pytest.approx(18 / 26, abs=1e-3) and p["truncado"] is False
    assert src.map_payload((-84.5, 10.5, -83.5, 11.5))["celdas"] == [[11.05, -84.05, 2.0]]


def test_freshness(tmp_path):
    disc = FakeDisc(at(8), at(11, 30))
    ok = source(disc, tmp_path, now=at(15, 30)).freshness()
    assert ok["estado"] == "ok" and ok["ultimo"] == "2026-10-15T11:30:00Z"
    old = source(disc, tmp_path, now=at(19)).freshness()
    assert old["estado"] == "atrasado"
    none = source(FakeDisc(at(1), at(1)), tmp_path / "n", now=at(60)).freshness()
    assert none["estado"] == "desconocido"


@pytest.mark.parametrize("cfg,msg", [
    ({"token": ""}, "EARTHDATA_TOKEN"),
    ({"token": "${EARTHDATA_TOKEN}"}, "EARTHDATA_TOKEN"),
    ({"token": "abc def"}, "espacios"),
    ({"token": TOKEN, "base_url": "http://gpm1.gesdisc.eosdis.nasa.gov/data"}, "https"),
    ({"token": TOKEN, "base_url": "https://ejemplo.com/GPM"}, "nasa.gov"),
    ({"token": TOKEN, "max_files_per_run": 0}, "max_files_per_run"),
    ({"token": TOKEN, "workers": "x"}, "número"),
    ({"token": TOKEN, "window_hours": 72, "retention_hours": 48}, "window_hours"),
])
def test_invalid_config(cfg, msg):
    with pytest.raises(ValueError, match=msg):
        ImergSource(cfg, FakeDisc(at(0), at(0)))


def test_auto_enable_needs_token():
    area = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1)

    def cfg(imerg):
        return Config(raw={"sources": {"firms": {"enabled": True}, "imerg": imerg}}, base_dir=None, areas=[area],
                      state_file=None, retention_days=1, send_on_first_run=True, timezone="UTC",
                      max_items_per_message=10)

    names = [s.name for s in build_sources(cfg({"enabled": "auto", "token": ""}), FakeDisc(at(0), at(0)))]
    assert "imerg" not in names
    names = [s.name for s in build_sources(cfg({"enabled": "auto", "token": TOKEN}), FakeDisc(at(0), at(0)))]
    assert "imerg" in names


def test_missing_region_is_an_error(tmp_path):
    src = ImergSource({"token": TOKEN}, FakeDisc(at(0), at(0)), now=at(5))
    src.update()
    assert src.errors == ["IMERG: falta la región de consulta"] and src.near(*FIRE, at(1)) is None


# ------------------------------------------------------------------ mensajes
def _fire_event(when):
    return Event(kind="fire", source="FIRMS VIIRS_NOAA20_NRT", key="k1", lat=FIRE[0], lon=FIRE[1], when=when,
                 confidence="high", attrs={"frp": 30.0, "product": "VIIRS_NOAA20_NRT"})


def test_rain_text():
    assert rain_text({"mm": 12.34, "cobertura": 1.0, "horas": 24.0}) == \
        "Lluvia estimada (NASA IMERG) en la celda del foco en las 24 h previas: 12.3 mm"
    assert rain_text({"mm": 0.0, "cobertura": 0.83, "horas": 24}) == \
        "Sin lluvia estimada (NASA IMERG) en la celda del foco en las 24 h previas (datos de solo el 83 % de ese periodo)"


def test_fire_message_rain_line_and_failure():
    area = Area(id="cr", name="Costa Rica", bbox=(-86, 8, -82.5, 11.3), priority=1)
    when = at(12)
    fmt = Formatter("America/Costa_Rica", 10)
    calls = []
    fmt.rain = lambda lat, lon, t: calls.append(t) or {"mm": 5.0, "cobertura": 1.0, "horas": 24.0}
    text = fmt.fire_message(area, [_fire_event(when)], 2.0).plain()
    assert "Lluvia estimada (NASA IMERG) en la celda del foco en las 24 h previas: 5.0 mm" in text and calls == [when]

    def broken(*a):
        raise RuntimeError("caído")

    fmt.rain = broken
    assert "Lluvia" not in fmt.fire_message(area, [_fire_event(when)], 2.0).plain()
    fmt.rain = None
    assert "Lluvia" not in fmt.fire_message(area, [_fire_event(when)], 2.0).plain()


def test_rain_uses_goes_episode_start():
    fmt = Formatter("UTC", 10)
    seen = []
    fmt.rain = lambda lat, lon, t: seen.append(t) or None
    ev = Event(kind="fire", source="NOAA GOES-19", key="g", lat=FIRE[0], lon=FIRE[1], when=at(14),
               confidence="high", attrs={"product": "GOES19_FDC", "primera": at(12), "barridos": 12})
    assert fmt.rain_line(Cluster([ev])) is None and seen == [at(12)]


# ---------------------------------------------------------------- integración
def _cfg(tmp_path, sources):
    area = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1, level="PRIORITARIA",
                sources=["firms"])
    return Config(raw={"cluster_km": 2.0, "site_static": "site", "areas": [{"id": "cr"}], "sources": sources},
                  base_dir=tmp_path, areas=[area], state_file=tmp_path / "state" / "state.json",
                  retention_days=120, send_on_first_run=True, timezone="America/Costa_Rica",
                  max_items_per_message=10)


def test_app_integration(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    now = at(16)
    monkeypatch.setattr(dash_mod, "_now", lambda: now)
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    cfg = _cfg(tmp_path, {"firms": {}, "imerg": {"token": TOKEN}})
    rain = {at(9): ((10.05, -85.25, 10.0),), at(11, 30): ((10.05, -85.25, 3.0),)}
    disc = FakeDisc(at(0), at(11, 30), rain)
    imerg = ImergSource({"token": TOKEN, "lookback_hours": 17, "max_files_per_run": 40, "window_hours": 6,
                         "workers": 2}, disc, now=now)
    rec = RecNotifier()
    app = App(cfg, sources=[FakeFirms([_fire_event(at(13, 50))]), imerg], notifiers={"rec": rec})
    assert imerg.region is not None and imerg.cache_path == tmp_path / "state" / "imerg.json"
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and rep.new_events == 1
    text = rec.sent[0].plain()
    # Foco a las 13:50: horas 07:00-13:59 = 14 medias horas, publicadas hasta la de 11:30 (10).
    assert ("Lluvia estimada (NASA IMERG) en la celda del foco en las 6 h previas: 6.5 mm "
            "(datos de solo el 71 % de ese periodo)") in text
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    st = data["fuentes"]["imerg"]
    assert st["estado"] == "ok" and st["lectura"]["leidos"] == 24 and st["horas"] == 6
    foco = data["incendios"]["focos"][0]
    assert foco["lluvia"]["mm"] == 6.5 and foco["lluvia"]["cobertura"] == 0.714
    assert data["lluvia"]["celdas"] == [[10.05, -85.25, 1.5]]  # 10:00-16:59: solo la media hora de 11:30
    csv_text = (tmp_path / "_site" / "data" / "descargas" / "focos.csv").read_text(encoding="utf-8-sig")
    row = next(csv.DictReader(io.StringIO(csv_text)))
    assert row["lluvia_imerg_mm"] == "6.5" and row["lluvia_imerg_cobertura"] == "0.714"
    assert all("Lluvia" not in m.title for m in rec.sent)
    site_text = (tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8")
    assert TOKEN not in site_text


def test_app_without_imerg_reports_missing_token(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    monkeypatch.setattr(dash_mod, "_now", lambda: at(16))
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    cfg = _cfg(tmp_path, {"firms": {}, "imerg": {"enabled": "auto", "token": ""}})
    app = App(cfg, sources=[FakeFirms([_fire_event(at(13))])], notifiers={})
    assert app.fmt.rain is None
    app.run_once(dry_run=True, site_dir=tmp_path / "_site")
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["lluvia"] is None and data["incendios"]["focos"][0]["lluvia"] is None
    st = data["fuentes"]["imerg"]
    assert st["estado"] == "desactivada" and "EARTHDATA_TOKEN" in st["detalle"]
