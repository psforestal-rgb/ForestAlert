"""Pruebas de la fuente de rayos NOAA GOES-19 GLM (producto GLM-L2-LCFA).

Los archivos se generan con h5py con las variables flash_lat / flash_lon (float32), como en los
archivos reales de NOAA (un archivo cada 20 s). Para que las pruebas sean rápidas, los archivos
vacíos comparten los mismos bytes.
"""

from __future__ import annotations

import csv
import io
import json
from datetime import datetime, timedelta, timezone

import pytest

h5py = pytest.importorskip("h5py")
np = pytest.importorskip("numpy")

from forestalert.app import App  # noqa: E402
from forestalert.config import Config  # noqa: E402
from forestalert.geo import Area, haversine_km  # noqa: E402
from forestalert.grouping import Cluster  # noqa: E402
from forestalert.messages import Formatter, lightning_text  # noqa: E402
from forestalert.models import Event  # noqa: E402
from forestalert.sources.glm import GlmSource, read_flashes  # noqa: E402

from .test_dashboard import FakeFirms  # noqa: E402

REGION = (-87.6, 7.0, -81.5, 12.0)
FIRE = (10.05, -85.24)


# ------------------------------------------------------------ archivo sintético
_BLOBS: dict[tuple, bytes] = {}


def make_lcfa(flashes=(), drop=None) -> bytes:
    key = (tuple(flashes), drop)
    if key not in _BLOBS:
        bio = io.BytesIO()
        with h5py.File(bio, "w") as f:
            lat = np.array([p[0] for p in flashes], dtype="float32")
            lon = np.array([p[1] for p in flashes], dtype="float32")
            if drop != "flash_lat":
                f.create_dataset("flash_lat", data=lat)
            if drop != "flash_lon":
                f.create_dataset("flash_lon", data=lon)
            f.create_dataset("flash_count", data=np.int32(len(flashes)))
            f.attrs["platform_ID"] = "G19"
        _BLOBS[key] = bio.getvalue()
    return _BLOBS[key]


class Resp:
    def __init__(self, status=200, content=b""):
        self.status_code = status
        self.content = content


def key_for(t: datetime) -> str:
    doy = t.timetuple().tm_yday
    e = t + timedelta(seconds=20)
    return (f"GLM-L2-LCFA/{t:%Y}/{doy:03d}/{t:%H}/OR_GLM-L2-LCFA_G19_s{t:%Y}{doy:03d}{t:%H%M%S}0"
            f"_e{e:%Y}{e.timetuple().tm_yday:03d}{e:%H%M%S}0_c{e:%Y}{e.timetuple().tm_yday:03d}{e:%H%M%S}0.nc")


class FakeS3:
    """Bucket simulado: un archivo cada 20 s entre start y end; flashes = {inicio: [(lat, lon)]}."""

    base = "https://noaa-goes19.s3.amazonaws.com"

    def __init__(self, start, end, flashes=None, page_size=1000, broken=(), list_status=200):
        self.files = {}
        t = start
        while t <= end:
            self.files[key_for(t)] = list((flashes or {}).get(t, ()))
            t += timedelta(seconds=20)
        self.page_size = page_size
        self.broken = {key_for(b) for b in broken}
        self.list_status = list_status
        self.listings = []
        self.downloads = []

    def get(self, url, params=None, **kw):
        if url == self.base + "/":
            return self._list(params or {})
        key = url[len(self.base) + 1:]
        self.downloads.append(key)
        if key in self.broken:
            return Resp(200, b"no es un archivo hdf5")
        if key not in self.files:
            return Resp(404)
        return Resp(200, make_lcfa(self.files[key]))

    def _list(self, params):
        if self.list_status != 200:
            return Resp(self.list_status, b"error")
        prefix = params["prefix"]
        self.listings.append((prefix, params.get("continuation-token")))
        keys = sorted(k for k in self.files if k.startswith(prefix))
        start = int(params.get("continuation-token") or 0)
        page = keys[start:start + self.page_size]
        more = start + self.page_size < len(keys)
        body = ['<?xml version="1.0" encoding="UTF-8"?>',
                '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
                f"<IsTruncated>{'true' if more else 'false'}</IsTruncated>"]
        if more:
            body.append(f"<NextContinuationToken>{start + self.page_size}</NextContinuationToken>")
        body += [f"<Contents><Key>{k}</Key><Size>400000</Size></Contents>" for k in page]
        body.append("</ListBucketResult>")
        return Resp(200, "".join(body).encode())


T0 = datetime(2026, 10, 15, 18, 0, tzinfo=timezone.utc)


def source(s3, tmp_path, now, **cfg):
    cfg.setdefault("workers", 2)
    src = GlmSource(cfg, s3, now=now)
    src.set_region(REGION)
    src.set_cache_dir(tmp_path)
    src.begin_run()
    return src


def offset(lat, lon, km_north):
    """Punto a km_north km al norte de lat/lon."""
    return lat + km_north / 111.2, lon


# --------------------------------------------------------------------- lectura
def test_read_flashes_filters_region_and_invalid():
    data = make_lcfa([(10.0, -85.0), (25.0, -80.0), (float("nan"), -85.0), (9.0, -90.0)])
    assert read_flashes(data, REGION) == [(10.0, -85.0)]
    assert len(read_flashes(data, (-180, -90, 180, 90))) == 3  # el NaN nunca cuenta


def test_read_flashes_bad_files():
    with pytest.raises(ValueError, match="no legible"):
        read_flashes(b"basura", REGION)
    with pytest.raises(ValueError, match="flash_lon"):
        read_flashes(make_lcfa([(10.0, -85.0)], drop="flash_lon"), REGION)


# --------------------------------------------------------------- descarga
def test_reads_new_files_only_and_counts_by_hour_and_cell(tmp_path):
    flashes = {T0 + timedelta(minutes=10): [FIRE, FIRE, (20.0, -60.0)],
               T0 + timedelta(minutes=70): [FIRE]}
    s3 = FakeS3(T0, T0 + timedelta(hours=2), flashes)
    src = source(s3, tmp_path, now=T0 + timedelta(hours=1, minutes=59, seconds=50), lookback_hours=2)
    src.update()
    assert src.last_run["leidos"] == 360 and src.last_run["fallidos"] == 0
    assert src.last_run["destellos_region"] == 3  # el de (20, -60) queda fuera de la región
    cache = json.loads((tmp_path / "glm.json").read_text())
    rows = {(h, n) for h, _, _, n in cache["celdas"]}
    assert rows == {("2026-10-15T18:00:00Z", 2), ("2026-10-15T19:00:00Z", 1)}
    assert len(cache["leidos"]["2026-10-15T18:00:00Z"]) == 180
    # Una ejecución nueva, 10 min después, solo descarga los archivos nuevos.
    s3.files.update({key_for(T0 + timedelta(hours=2, seconds=20 * i)): [] for i in range(1, 31)})
    src2 = source(s3, tmp_path, now=T0 + timedelta(hours=2, minutes=10), lookback_hours=2)
    s3.downloads.clear()
    src2.update()
    assert len(s3.downloads) == 31 and src2.last_run["leidos"] == 31


def test_listing_is_paginated(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=59, seconds=40), page_size=50)
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=59, seconds=50), lookback_hours=1)
    src.update()
    assert src.last_run["disponibles"] == 180
    assert sum(1 for _, tok in s3.listings if tok) >= 3


def test_broken_file_is_retried_next_run(tmp_path):
    bad = T0 + timedelta(minutes=5)
    s3 = FakeS3(T0, T0 + timedelta(minutes=10), {bad: [FIRE]}, broken=[bad])
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=10, seconds=5))
    src.update()
    assert src.last_run["fallidos"] == 1 and any("GLM" in e for e in src.errors)
    s3.broken.clear()
    src2 = source(s3, tmp_path, now=T0 + timedelta(minutes=10, seconds=5))
    s3.downloads.clear()
    src2.update()
    assert s3.downloads == [key_for(bad)] and src2.last_run["destellos_region"] == 1


def test_max_files_reads_newest_first(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=59, seconds=40))
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=59, seconds=50), lookback_hours=1, max_files_per_run=10)
    src.update()
    assert src.last_run["leidos"] == 10 and src.last_run["omitidos_por_tope"] == 170
    assert sorted(s3.downloads)[0] == key_for(T0 + timedelta(minutes=56, seconds=40))


def test_time_budget_stops_downloads(tmp_path, monkeypatch):
    import forestalert.sources.glm as glm_mod

    clock = iter(range(0, 10_000, 100))  # cada consulta del reloj avanza 100 s
    monkeypatch.setattr(glm_mod.time, "monotonic", lambda: next(clock))
    s3 = FakeS3(T0, T0 + timedelta(minutes=59, seconds=40))
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=59, seconds=50), lookback_hours=1,
                 time_budget_seconds=150)
    src.update()
    assert 0 < src.last_run["leidos"] < 180
    assert src.last_run["leidos"] + src.last_run["omitidos_por_tope"] == 180


def test_listing_error_is_reported(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=5), list_status=503)
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=6))
    assert src.fetch(Area(id="a", name="A", bbox=(-86, 8, -82.5, 11.3))) == ([], [])
    assert src.errors and "503" in src.errors[0]
    assert src.near(*FIRE, T0 + timedelta(minutes=6)) is None
    assert src.freshness()["estado"] == "desconocido"


def test_retention_prunes_old_hours(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=10), {T0: [FIRE]})
    source(s3, tmp_path, now=T0 + timedelta(minutes=10, seconds=5)).update()
    later = T0 + timedelta(hours=30)
    s3b = FakeS3(later - timedelta(minutes=5), later)
    src = source(s3b, tmp_path, now=later + timedelta(seconds=5), retention_hours=24)
    src.update()
    cache = json.loads((tmp_path / "glm.json").read_text())
    assert all(h >= "2026-10-16T00:00:00Z" for h in cache["leidos"]) and cache["celdas"] == []


def test_cache_rebuilt_when_region_or_cell_changes(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=2), {T0: [FIRE]})
    source(s3, tmp_path, now=T0 + timedelta(minutes=2, seconds=5)).update()
    src = GlmSource({"cell_deg": 0.1, "workers": 1}, s3, now=T0 + timedelta(minutes=2, seconds=5))
    src.set_region(REGION)
    src.set_cache_dir(tmp_path)
    s3.downloads.clear()
    src.update()
    assert len(s3.downloads) == 7  # lo vuelve a leer todo con la celda nueva


def test_dry_run_does_not_write_cache(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=2))
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=2, seconds=5))
    src.persist_cache = False
    src.update()
    assert not (tmp_path / "glm.json").exists()


# --------------------------------------------------------------- consultas
def test_near_counts_radius_and_window(tmp_path):
    now = T0 + timedelta(hours=1, minutes=59, seconds=50)
    near5 = offset(*FIRE, 5)
    far20 = offset(*FIRE, 20)
    flashes = {T0 + timedelta(minutes=1): [near5, near5, far20],
               T0 + timedelta(hours=1, minutes=30): [FIRE]}
    s3 = FakeS3(T0, T0 + timedelta(hours=2), flashes)
    src = source(s3, tmp_path, now=now, lookback_hours=2, window_hours=1)
    # Foco detectado a las 19:40: ventana de horas completas 18:00-19:59 → 3 destellos a ≤ 10 km.
    info = src.near(*FIRE, T0 + timedelta(hours=1, minutes=40))
    assert info["n"] == 3 and info["radio_km"] == 10 and info["horas"] == 1
    assert info["cobertura"] == 1.0 and info["ultima_hora"] == "2026-10-15T19:00:00Z"
    # Foco detectado a las 18:20: la hora de las 19 no cuenta (es posterior).
    assert src.near(*FIRE, T0 + timedelta(minutes=20))["n"] == 2
    # Lejos de todo: sin rayos, pero con datos.
    assert src.near(9.0, -83.0, now)["n"] == 0
    assert src.near(*FIRE, None) is None


def test_near_reports_partial_coverage_and_none_without_data(tmp_path):
    now = T0 + timedelta(minutes=59, seconds=50)
    s3 = FakeS3(T0, T0 + timedelta(minutes=59, seconds=40))
    src = source(s3, tmp_path, now=now, lookback_hours=1)  # window_hours 24 por defecto
    info = src.near(*FIRE, now)
    assert 0.04 < info["cobertura"] < 0.05  # 1 h leída de 24
    # Un foco de hace dos días: no hay ningún archivo leído en su ventana.
    assert src.near(*FIRE, now - timedelta(days=2)) is None


def test_coverage_ignores_files_not_yet_published(tmp_path):
    now = T0 + timedelta(minutes=59, seconds=50)
    s3 = FakeS3(T0, T0 + timedelta(minutes=50))  # NOAA va 10 min atrasado
    src = source(s3, tmp_path, now=now, lookback_hours=1)
    assert src.coverage(T0, now) == 1.0


def test_map_payload(tmp_path):
    now = T0 + timedelta(minutes=59, seconds=50)
    flashes = {T0 + timedelta(minutes=1): [FIRE, FIRE, (8.5, -82.0)], T0 + timedelta(minutes=2): [FIRE]}
    s3 = FakeS3(T0, T0 + timedelta(minutes=59, seconds=40), flashes)
    src = source(s3, tmp_path, now=now, lookback_hours=1, window_hours=24)
    mp = src.map_payload((-86.5, 8.0, -82.5, 11.3))  # (8.5, -82.0) queda fuera del mapa
    assert mp["total"] == 3 and len(mp["celdas"]) == 1 and mp["truncado"] is False
    lat, lon, n, last = mp["celdas"][0]
    assert n == 3 and last == "2026-10-15T18:00:00Z"
    assert haversine_km(lat, lon, *FIRE) < 5
    assert mp["horas"] == 24 and mp["celda_grados"] == 0.05


def test_freshness(tmp_path):
    s3 = FakeS3(T0, T0 + timedelta(minutes=5))
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=10))
    assert src.freshness()["estado"] == "ok"
    src2 = source(s3, tmp_path, now=T0 + timedelta(minutes=50))
    assert src2.freshness()["estado"] == "atrasado"


@pytest.mark.parametrize("cfg, msg", [
    ({"bucket": "Mal_Bucket"}, "bucket"),
    ({"product": "ABI-L2-FDCF"}, "product"),
    ({"lookback_hours": 0}, "lookback_hours"),
    ({"lookback_hours": "x"}, "lookback_hours"),
    ({"max_files_per_run": 0}, "max_files_per_run"),
    ({"retention_hours": 10}, "retention_hours"),
    ({"cell_deg": 1}, "cell_deg"),
    ({"workers": 40}, "workers"),
    ({"radius_km": 0}, "radius_km"),
    ({"window_hours": 100}, "window_hours"),
    ({"window_hours": 48, "retention_hours": 24}, "window_hours"),
    ({"time_budget_seconds": 5}, "time_budget_seconds"),
])
def test_invalid_config(cfg, msg):
    with pytest.raises(ValueError, match=msg):
        GlmSource(cfg, None)


def test_missing_region_is_an_error(tmp_path):
    src = GlmSource({}, FakeS3(T0, T0), now=T0)
    src.begin_run()
    src.update()
    assert src.errors == ["GLM: falta la región de consulta"]


# ---------------------------------------------------------------- mensajes
def _fire_event(when):
    return Event(kind="fire", source="FIRMS VIIRS_NOAA20_NRT", key="k1", lat=FIRE[0], lon=FIRE[1], when=when,
                 confidence="high", attrs={"frp": 30.0, "product": "VIIRS_NOAA20_NRT"})


def test_lightning_text():
    assert lightning_text({"n": 4, "cobertura": 1.0, "radio_km": 10.0, "horas": 24.0}) == \
        "Rayos (GOES-19 GLM) a ≤ 10 km en las 24 h previas: 4"
    assert lightning_text({"n": 0, "cobertura": 0.5, "radio_km": 10, "horas": 24}) == \
        "Sin rayos (GOES-19 GLM) a ≤ 10 km en las 24 h previas (datos de solo el 50 % de ese periodo)"


def test_fire_message_lightning_line_and_failure():
    area = Area(id="cr", name="Costa Rica", bbox=(-86, 8, -82.5, 11.3), priority=1)
    when = T0 + timedelta(hours=1)
    fmt = Formatter("America/Costa_Rica", 10)
    calls = []

    def near(lat, lon, t):
        calls.append(t)
        return {"n": 7, "cobertura": 1.0, "radio_km": 10.0, "horas": 24.0}

    fmt.lightning = near
    text = fmt.fire_message(area, [_fire_event(when)], 2.0).plain()
    assert "Rayos (GOES-19 GLM) a ≤ 10 km en las 24 h previas: 7" in text and calls == [when]

    def broken(*a):
        raise RuntimeError("caído")

    fmt.lightning = broken
    text = fmt.fire_message(area, [_fire_event(when)], 2.0).plain()
    assert "Rayos" not in text and "ALERTA" in fmt.fire_message(area, [_fire_event(when)], 2.0).title
    fmt.lightning = None
    assert "Rayos" not in fmt.fire_message(area, [_fire_event(when)], 2.0).plain()


def test_lightning_uses_goes_episode_start():
    fmt = Formatter("UTC", 10)
    seen = []
    fmt.lightning = lambda lat, lon, t: seen.append(t) or None
    first = T0
    ev = Event(kind="fire", source="NOAA GOES-19", key="g", lat=FIRE[0], lon=FIRE[1], when=T0 + timedelta(hours=2),
               confidence="high", attrs={"product": "GOES19_FDC", "primera": first, "barridos": 12})
    assert fmt.lightning_line(Cluster([ev])) is None and seen == [first]


# ---------------------------------------------------------------- integración
def test_app_integration(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    now = T0 + timedelta(hours=1, minutes=59, seconds=50)
    monkeypatch.setattr(dash_mod, "_now", lambda: now)
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    area = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1, level="PRIORITARIA",
                sources=["firms"])
    cfg = Config(raw={"cluster_km": 2.0, "site_static": "site", "areas": [{"id": "cr"}],
                      "sources": {"firms": {}, "glm": {}}},
                 base_dir=tmp_path, areas=[area], state_file=tmp_path / "state" / "state.json",
                 retention_days=120, send_on_first_run=True, timezone="America/Costa_Rica",
                 max_items_per_message=10)
    s3 = FakeS3(T0, T0 + timedelta(hours=2), {T0 + timedelta(minutes=30): [offset(*FIRE, 3)] * 2})
    glm = GlmSource({"lookback_hours": 2, "window_hours": 2, "workers": 2}, s3, now=now)
    rec = RecNotifier()
    app = App(cfg, sources=[FakeFirms([_fire_event(T0 + timedelta(hours=1, minutes=50))]), glm],
              notifiers={"rec": rec})
    assert glm.region is not None and glm.cache_path == tmp_path / "state" / "glm.json"
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and rep.new_events == 1
    text = rec.sent[0].plain()
    # El foco se detectó a las 19:50 y los archivos empiezan a las 18:00: faltan 10 de los 120 min.
    assert "Rayos (GOES-19 GLM) a ≤ 10 km en las 2 h previas: 2 (datos de solo el 92 % de ese periodo)" in text
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    st = data["fuentes"]["glm"]
    assert st["estado"] == "ok" and st["lectura"]["leidos"] == 360 and st["radio_km"] == 10
    foco = data["incendios"]["focos"][0]
    assert foco["rayos"]["n"] == 2 and foco["rayos"]["cobertura"] == 0.917
    assert data["rayos"]["total"] == 2 and len(data["rayos"]["celdas"]) == 1
    csv_text = (tmp_path / "_site" / "data" / "descargas" / "focos.csv").read_text(encoding="utf-8-sig")
    row = next(csv.DictReader(io.StringIO(csv_text)))
    assert row["rayos_glm_foco"] == "2" and row["rayos_glm_cobertura"] == "0.917"
    # La fuente de rayos nunca genera avisos propios.
    assert all("Rayos" not in m.title for m in rec.sent)


def test_app_without_glm_has_no_lightning(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    now = T0
    monkeypatch.setattr(dash_mod, "_now", lambda: now)
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    area = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1)
    cfg = Config(raw={"site_static": "site", "areas": [{"id": "cr"}], "sources": {"firms": {}}},
                 base_dir=tmp_path, areas=[area], state_file=tmp_path / "state" / "state.json",
                 retention_days=120, send_on_first_run=True, timezone="UTC", max_items_per_message=10)
    app = App(cfg, sources=[FakeFirms([_fire_event(T0)])], notifiers={})
    assert app.fmt.lightning is None
    app.run_once(dry_run=True, site_dir=tmp_path / "_site")
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    assert data["rayos"] is None and data["fuentes"]["glm"]["estado"] == "desactivada"
    assert data["incendios"]["focos"][0]["rayos"] is None
