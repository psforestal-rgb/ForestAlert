"""Pruebas de la fuente NOAA GOES-19 (producto FDC del ABI).

Los archivos NetCDF-4 se generan en la prueba con h5py, con los mismos tipos, atributos y
parámetros de proyección que los archivos reales de NOAA (rejilla de 5424 x 5424), pero
recortados a una ventana pequeña alrededor de Costa Rica para que pesen poco.
"""

from __future__ import annotations

import io
import json
import math
from datetime import datetime, timedelta, timezone

import pytest

h5py = pytest.importorskip("h5py")
np = pytest.importorskip("numpy")

from forestalert import ajustes  # noqa: E402
from forestalert.app import App  # noqa: E402
from forestalert.config import Config  # noqa: E402
from forestalert.geo import Area  # noqa: E402
from forestalert.messages import Formatter  # noqa: E402
from forestalert.sources import goes as goes_mod  # noqa: E402
from forestalert.sources.goes import (  # noqa: E402
    PRODUCT_ID,
    FixedGrid,
    GoesSource,
    confidence_of,
    read_scan,
    scan_start,
)

# Parámetros reales de goes_imager_projection y de x/y en ABI-L2-FDCF de GOES-19.
H_PERSP = 35786023.0
REQ = 6378137.0
RPOL = 6356752.31414
LON0 = -75.0
XS, X0 = 5.6e-05, -0.151844
YS, Y0 = -5.6e-05, 0.151844
FULL = 5424

REAL_GRID = FixedGrid(H_PERSP, REQ, RPOL, LON0, XS, X0, YS, Y0, FULL, FULL)
CR_BBOX = (-86.0, 8.0, -82.5, 11.3)


# ------------------------------------------------------------ archivo sintético
def _sub_grid():
    """Ventana de la rejilla real que cubre CR_BBOX con margen (fila0, col0, filas, columnas)."""
    r0, r1, c0, c1 = REAL_GRID.window(CR_BBOX, margin=6)
    return r0, c0, r1 - r0, c1 - c0


R0, C0, NY, NX = _sub_grid()


def cell_of(lat, lon):
    """(fila, columna) de la rejilla real del píxel que contiene lat/lon."""
    x, y = REAL_GRID.latlon_to_xy(lat, lon)
    return int(round((y - Y0) / YS)), int(round((x - X0) / XS))


def center_of(fila, col):
    lat, lon = REAL_GRID.xy_to_latlon(col * XS + X0, fila * YS + Y0)
    return float(lat), float(lon)


def fcell(lat, lon):
    """(fila, columna) del píxel dentro del archivo sintético, que es un recorte de la rejilla
    (en un archivo real de NOAA son iguales a los de cell_of)."""
    fila, col = cell_of(lat, lon)
    return fila - R0, col - C0


def make_fdc(fires=(), drop=None):
    """Bytes de un archivo FDC sintético.

    fires: dicts con lat, lon, cat y opcionalmente frp (MW), temp (K), area (m²), dqf.
    Las filas y columnas del archivo son las de la rejilla real (x/y con el desplazamiento
    de la ventana), así que las coordenadas coinciden con las de un archivo de NOAA.
    """
    bio = io.BytesIO()
    with h5py.File(bio, "w") as f:
        proj = f.create_dataset("goes_imager_projection", data=np.int32(-2147483647))
        proj.attrs["perspective_point_height"] = np.array([H_PERSP])
        proj.attrs["semi_major_axis"] = np.array([REQ])
        proj.attrs["semi_minor_axis"] = np.array([RPOL])
        proj.attrs["longitude_of_projection_origin"] = np.array([LON0])
        # x/y: enteros con scale_factor/add_offset en float32, como en los archivos reales.
        # El add_offset se desplaza para que el índice 0 del archivo sea la columna C0 / fila R0.
        x = f.create_dataset("x", data=np.arange(NX, dtype="int16"))
        x.attrs["scale_factor"] = np.array([XS], dtype="float32")
        x.attrs["add_offset"] = np.array([X0 + C0 * XS], dtype="float32")
        y = f.create_dataset("y", data=np.arange(NY, dtype="int16"))
        y.attrs["scale_factor"] = np.array([YS], dtype="float32")
        y.attrs["add_offset"] = np.array([Y0 + R0 * YS], dtype="float32")

        mask = np.full((NY, NX), 100, dtype="int16")  # 100 = sin fuego (procesado)
        power = np.full((NY, NX), -9.0, dtype="float32")
        temp = np.full((NY, NX), 65535, dtype="uint16")
        area = np.full((NY, NX), 65535, dtype="uint16")
        dqf = np.full((NY, NX), 1, dtype="uint8")
        for fire in fires:
            fila, col = cell_of(fire["lat"], fire["lon"])
            r, c = fila - R0, col - C0
            mask[r, c] = fire["cat"]
            dqf[r, c] = fire.get("dqf", 0)
            if fire.get("frp") is not None:
                power[r, c] = fire["frp"]
            if fire.get("temp") is not None:
                temp[r, c] = int(round((fire["temp"] - 400.0) / 0.054936669766902924))
            if fire.get("area") is not None:
                area[r, c] = int(round((fire["area"] - 4000.0) / 60.98))
        for name, data, attrs in (
            ("Mask", mask, {"_FillValue": np.array([-99], "int16"), "valid_range": np.array([0, 245], "int16")}),
            ("Power", power, {"_FillValue": np.array([-9.0], "float32"),
                              "valid_range": np.array([0.0, 200000.0], "float32")}),
            ("Temp", temp, {"_FillValue": np.array([65535], "uint16"), "valid_range": np.array([0, 65530], "uint16"),
                            "scale_factor": np.array([0.054936669766902924], "float32"),
                            "add_offset": np.array([400.0], "float32")}),
            ("Area", area, {"_FillValue": np.array([65535], "uint16"), "valid_range": np.array([0, 65530], "uint16"),
                            "scale_factor": np.array([60.98], "float32"), "add_offset": np.array([4000.0], "float32")}),
            ("DQF", dqf, {"_FillValue": np.array([255], "uint8"), "valid_range": np.array([0, 5], "uint8")}),
        ):
            if name == drop:
                continue
            ds = f.create_dataset(name, data=data, chunks=(min(64, NY), min(64, NX)), compression="gzip")
            for k, v in attrs.items():
                ds.attrs[k] = v
    return bio.getvalue()


# ------------------------------------------------------------------ S3 simulado
class Resp:
    def __init__(self, status=200, content=b""):
        self.status_code = status
        self.content = content


def key_for(t: datetime) -> str:
    doy = t.timetuple().tm_yday
    s = f"{t:%Y}{doy:03d}{t:%H%M%S}{t.microsecond // 100000}"
    e = (t + timedelta(minutes=9, seconds=30))
    e_s = f"{e:%Y}{e.timetuple().tm_yday:03d}{e:%H%M%S}0"
    return f"ABI-L2-FDCF/{t:%Y}/{doy:03d}/{t:%H}/OR_ABI-L2-FDCF-M6_G19_s{s}_e{e_s}_c{e_s}.nc"


class FakeS3:
    """Bucket simulado: scans = {inicio del barrido: lista de fuegos}. page_size fuerza la paginación."""

    base = "https://noaa-goes19.s3.amazonaws.com"

    def __init__(self, scans, page_size=1000, broken=()):
        self.files = {key_for(t): fires for t, fires in scans.items()}
        self.page_size = page_size
        self.broken = set(broken)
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
        return Resp(200, make_fdc(self.files[key]))

    def _list(self, params):
        assert params["list-type"] == "2"
        prefix = params["prefix"]
        self.listings.append((prefix, params.get("continuation-token")))
        keys = sorted(k for k in self.files if k.startswith(prefix))
        start = int(params.get("continuation-token") or 0)
        page = keys[start:start + self.page_size]
        more = start + self.page_size < len(keys)
        body = ['<?xml version="1.0" encoding="UTF-8"?>',
                '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
                f"<Prefix>{prefix}</Prefix><KeyCount>{len(page)}</KeyCount>",
                f"<IsTruncated>{'true' if more else 'false'}</IsTruncated>"]
        if more:
            body.append(f"<NextContinuationToken>{start + self.page_size}</NextContinuationToken>")
        for k in page:
            body.append(f"<Contents><Key>{k}</Key><Size>2000000</Size></Contents>")
        body.append("</ListBucketResult>")
        return Resp(200, "".join(body).encode())


T0 = datetime(2026, 3, 20, 18, 0, 0, 200000, tzinfo=timezone.utc)  # barridos a :00.2, :10.2 ...
NOW = datetime(2026, 3, 20, 20, 5, tzinfo=timezone.utc)
FIRE = {"lat": 10.05, "lon": -85.24, "cat": 10, "frp": 120.5, "temp": 650.0, "area": 9000.0}
CR_AREA = Area(id="cr", name="Costa Rica", bbox=CR_BBOX, priority=1, level="PRIORITARIA")


def scans_every_10(n, fires, start=T0):
    return {start + timedelta(minutes=10 * i): list(fires) for i in range(n)}


def source(s3, tmp_path, now=NOW, **cfg):
    src = GoesSource(cfg, s3, now=now)
    src.set_region(CR_BBOX)
    src.set_cache_dir(tmp_path)
    src.begin_run()
    return src


# --------------------------------------------------------------------- básicos
def test_scan_start_and_confidence():
    assert scan_start("x/OR_ABI-L2-FDCF-M6_G19_s20263461800208_e20263461809516_c1.nc") == datetime(
        2026, 12, 12, 18, 0, 20, 800000, tzinfo=timezone.utc)
    assert scan_start("otro.nc") is None
    assert scan_start("OR_ABI_s20263661800208_e.nc") is None  # 2026 tiene 365 días: el 366 no existe
    assert [confidence_of(c) for c in (10, 11, 12, 13, 14, 15)] == ["high", "high", "nominal", "nominal", "low", "low"]
    assert [confidence_of(c) for c in (30, 31, 32, 33, 34, 35)] == ["high", "high", "nominal", "nominal", "low", "low"]


def test_fixed_grid_roundtrip_and_visibility():
    for lat, lon in ((10.05, -85.24), (9.93, -84.08), (8.5, -83.0), (0.0, -75.0), (-30.0, -60.0)):
        x, y = REAL_GRID.latlon_to_xy(lat, lon)
        la, lo = REAL_GRID.xy_to_latlon(x, y)
        assert abs(float(la) - lat) < 1e-7 and abs(float(lo) - lon) < 1e-7
    assert REAL_GRID.latlon_to_xy(10.0, 100.0) is None  # al otro lado de la Tierra
    lat, lon = REAL_GRID.xy_to_latlon(0.2, 0.2)  # fuera del disco
    assert math.isnan(float(lat)) and math.isnan(float(lon))
    # Valores de referencia de la PUG (vol. 3, 4.2.8.1, ejemplo con GOES-East en -75°):
    # x = -0.024052, y = 0.095340 rad -> 33.846162° N, -84.690932° E.
    la, lo = REAL_GRID.xy_to_latlon(-0.024052, 0.095340)
    assert abs(float(la) - 33.846162) < 1e-4 and abs(float(lo) - (-84.690932)) < 1e-4


def test_pixel_size_in_costa_rica_is_about_2_km():
    fila, col = cell_of(10.05, -85.24)
    from forestalert.geo import haversine_km

    a, b, c = center_of(fila, col), center_of(fila, col + 1), center_of(fila + 1, col)
    assert 1.9 < haversine_km(*a, *b) < 2.3
    assert 1.9 < haversine_km(*a, *c) < 2.3


def test_window_covers_bbox():
    r0, r1, c0, c1 = REAL_GRID.window(CR_BBOX)
    for lat, lon in ((8.0, -86.0), (11.3, -82.5), (8.0, -82.5), (11.3, -86.0)):
        fila, col = cell_of(lat, lon)
        assert r0 <= fila < r1 and c0 <= col < c1
    with pytest.raises(ValueError, match="disco visible"):
        REAL_GRID.window((100.0, 0.0, 110.0, 10.0))


# ------------------------------------------------------------------- lectura
def test_read_scan_values_and_categories():
    data = make_fdc([
        FIRE,
        {"lat": 9.6, "lon": -84.6, "cat": 32},                   # con nubes: sin FRP ni temperatura
        {"lat": 10.6, "lon": -85.5, "cat": 15, "frp": 3.0},      # probabilidad baja: no se pide
        {"lat": 12.5, "lon": -86.2, "cat": 10, "frp": 9.0},      # fuera del bbox (Nicaragua)
    ])
    out = read_scan(data, CR_BBOX, set(goes_mod.DEFAULT_CATEGORIES))
    assert len(out) == 2
    by_cat = {d["cat"]: d for d in out}
    d = by_cat[10]
    assert (d["fila"], d["col"]) == fcell(FIRE["lat"], FIRE["lon"])
    lat, lon = center_of(d["fila"] + R0, d["col"] + C0)
    assert abs(d["lat"] - lat) < 1e-4 and abs(d["lon"] - lon) < 1e-4
    assert abs(d["lat"] - FIRE["lat"]) < 0.02 and abs(d["lon"] - FIRE["lon"]) < 0.02  # dentro del píxel de ~2 km
    assert d["frp"] == 120.5 and abs(d["temp"] - 650.0) < 0.06 and abs(d["area"] - 9000.0) < 61 and d["dqf"] == 0
    assert by_cat[32]["frp"] is None and by_cat[32]["temp"] is None and by_cat[32]["area"] is None
    # Con la categoría 15 pedida, también aparece.
    assert {d["cat"] for d in read_scan(data, CR_BBOX, {10, 15})} == {10, 15}
    assert read_scan(make_fdc([]), CR_BBOX, {10}) == []


def test_read_scan_rejects_bad_files():
    with pytest.raises(ValueError, match="no legible"):
        read_scan(b"basura", CR_BBOX, {10})
    with pytest.raises(ValueError, match="falta la variable Power"):
        read_scan(make_fdc([FIRE], drop="Power"), CR_BBOX, {10})


# ------------------------------------------------------- descarga y persistencia
def test_single_scan_is_not_confirmed(tmp_path):
    s3 = FakeS3({T0: [FIRE]})
    src = source(s3, tmp_path)
    events, errors = src.fetch(CR_AREA)
    assert errors == [] and events == []
    assert src.fetch_window(CR_BBOX, 2) == ([], [])
    eps = src.confirmed_episodes()
    assert len(eps) == 1 and eps[0]["confirmado"] is False


def test_persistent_fire_alerts_once_per_pixel_episode(tmp_path):
    s3 = FakeS3(scans_every_10(4, [FIRE]))
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=35))
    events, errors = src.fetch(CR_AREA)
    assert errors == []
    assert len(events) == 1
    ev = events[0]
    fila, col = fcell(FIRE["lat"], FIRE["lon"])
    assert ev.key == f"goes:{PRODUCT_ID}:{fila}:{col}:20260320T180000Z"
    assert ev.when == T0.replace(microsecond=0) + timedelta(minutes=30)  # última detección
    assert ev.attrs["primera"] == T0.replace(microsecond=0) and ev.attrs["barridos"] == 4
    assert ev.attrs["frp"] == 120.5 and ev.attrs["product"] == PRODUCT_ID and ev.confidence == "high"
    assert ev.source == "GOES-19 FDC"
    # El mapa recibe un punto por barrido.
    pts, _ = src.fetch_window(CR_BBOX, 2)
    assert len(pts) == 4 and len({p.key for p in pts}) == 4
    assert all(p.attrs["product"] == PRODUCT_ID and p.attrs["temp_fuego_k"] for p in pts)
    # Lecturas: los 4 barridos publicados en las 12 h de búsqueda.
    assert src.last_run["leidos"] == 4 and src.last_run["detecciones_nuevas"] == 4
    assert src.freshness()["estado"] == "ok"


def test_neighbour_pixel_confirms_and_episode_gap_splits(tmp_path):
    fila, col = cell_of(FIRE["lat"], FIRE["lon"])
    nb_lat, nb_lon = center_of(fila, col + 1)
    far_lat, far_lon = center_of(fila, col + 3)
    fila, col = fila - R0, col - C0  # índices dentro del archivo sintético
    scans = {
        T0: [FIRE, {"lat": far_lat, "lon": far_lon, "cat": 13}],
        T0 + timedelta(minutes=10): [{"lat": nb_lat, "lon": nb_lon, "cat": 12}],
        # Mismo píxel 7 h después: otro episodio (episode_gap_hours = 6), también confirmado.
        T0 + timedelta(hours=7): [FIRE],
        T0 + timedelta(hours=7, minutes=20): [FIRE],
    }
    now = T0 + timedelta(hours=7, minutes=25)
    src = source(FakeS3(scans), tmp_path, now=now)
    events, _ = src.fetch(CR_AREA)
    keys = sorted(e.key for e in events)
    # El píxel principal: dos episodios; el vecino: confirmado por el principal; el lejano no.
    assert keys == sorted([
        f"goes:{PRODUCT_ID}:{fila}:{col}:20260320T180000Z",
        f"goes:{PRODUCT_ID}:{fila}:{col}:20260321T010000Z",
        f"goes:{PRODUCT_ID}:{fila}:{col + 1}:20260320T181000Z",
    ])
    # Con min_scans=3 ninguno se confirma en el primer episodio (2 barridos).
    src3 = source(FakeS3(scans), tmp_path / "b", now=now, min_scans=3)
    assert src3.fetch(CR_AREA)[0] == []


def test_episode_key_is_stable_across_runs_and_cache_is_incremental(tmp_path):
    scans = scans_every_10(12, [FIRE])  # 18:00 a 19:50
    s3 = FakeS3({t: f for t, f in scans.items() if t < T0 + timedelta(minutes=30)})
    first = source(s3, tmp_path, now=T0 + timedelta(minutes=25))
    ev1, _ = first.fetch(CR_AREA)
    assert len(s3.downloads) == 3
    cache = json.loads((tmp_path / "goes19.json").read_text())
    assert cache["version"] == 1 and len(cache["barridos"]) == 3 and len(cache["detecciones"]) == 3
    assert cache["categorias"] == sorted(goes_mod.DEFAULT_CATEGORIES)

    s3.files = {key_for(t): f for t, f in scans.items()}
    s3.downloads.clear()
    second = source(s3, tmp_path, now=T0 + timedelta(minutes=115))
    ev2, _ = second.fetch(CR_AREA)
    assert len(s3.downloads) == 9  # solo los barridos nuevos
    assert [e.key for e in ev1] == [e.key for e in ev2]  # el mismo episodio: no se vuelve a avisar
    assert ev2[0].attrs["barridos"] == 12
    # update() solo una vez por ejecución
    second.fetch(CR_AREA)
    second.fetch_window(CR_BBOX, 2)
    assert len(s3.downloads) == 9


def test_listing_pagination_and_reprocessed_scans(tmp_path):
    scans = scans_every_10(6, [FIRE])
    s3 = FakeS3(scans, page_size=2)
    # Un barrido reprocesado: dos archivos con el mismo inicio; se usa el de nombre mayor.
    dup = key_for(T0).replace("_c2026", "_c2027")
    s3.files[dup] = [FIRE]
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=55))
    avail = src._available_scans()
    assert len(avail) == 6 and avail["2026-03-20T18:00:00Z"] == dup
    tokens = [t for p, t in s3.listings if p.endswith("/18/")]
    assert tokens == [None, "2", "4", "6"]  # 7 archivos en páginas de 2


def test_lookback_cap_newest_first_and_broken_files(tmp_path):
    scans = scans_every_10(8, [FIRE])
    broken = key_for(T0 + timedelta(minutes=60))
    s3 = FakeS3(scans, broken=[broken])
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=75), max_files_per_run=5)
    src.update()
    lr = src.last_run
    assert lr["disponibles"] == 8 and lr["omitidos_por_tope"] == 3 and lr["fallidos"] == 1 and lr["leidos"] == 4
    assert s3.downloads[0] == key_for(T0 + timedelta(minutes=70))  # el más reciente primero
    assert len(src.errors) == 1 and "2026-03-20T19:00:00Z" in src.errors[0]
    cache = json.loads((tmp_path / "goes19.json").read_text())
    assert "2026-03-20T19:00:00Z" not in cache["barridos"]  # el dañado se vuelve a intentar


def test_listing_error_is_reported(tmp_path):
    class Down:
        def get(self, url, **kw):
            return Resp(503)

    src = source(Down(), tmp_path)
    events, errors = src.fetch(CR_AREA)
    assert events == [] and errors and "HTTP 503" in errors[0]
    assert src.freshness()["estado"] == "desconocido"


def test_retention_and_freshness(tmp_path):
    s3 = FakeS3(scans_every_10(3, [FIRE]))
    src = source(s3, tmp_path, now=T0 + timedelta(minutes=25))
    src.update()
    later = T0 + timedelta(days=8)
    old = source(FakeS3({}), tmp_path, now=later, retention_days=7)
    old.update()
    cache = json.loads((tmp_path / "goes19.json").read_text())
    assert cache["detecciones"] == [] and cache["barridos"] == {}
    # Sin barridos publicados en 12 h ni en la caché.
    assert old.freshness()["estado"] == "desconocido"
    # Último barrido de hace 90 min con stale_minutes 60: atrasado.
    s3b = FakeS3({T0: []})
    late = source(s3b, tmp_path / "c", now=T0 + timedelta(minutes=90))
    f = late.freshness()
    assert f["estado"] == "atrasado" and f["ultimo"] == "2026-03-20T18:00:00Z"


def test_cache_rebuilt_when_categories_change(tmp_path):
    s3 = FakeS3(scans_every_10(2, [FIRE]))
    source(s3, tmp_path, now=T0 + timedelta(minutes=15)).update()
    s3.downloads.clear()
    source(s3, tmp_path, now=T0 + timedelta(minutes=15)).update()
    assert s3.downloads == []
    source(s3, tmp_path, now=T0 + timedelta(minutes=15), categories=[10, 11, 30, 31]).update()
    assert len(s3.downloads) == 2


def test_dry_run_does_not_write_cache(tmp_path):
    src = source(FakeS3(scans_every_10(2, [FIRE])), tmp_path, now=T0 + timedelta(minutes=15))
    src.persist_cache = False
    src.update()
    assert not (tmp_path / "goes19.json").exists()


def test_alert_filters(tmp_path):
    other = {"lat": 9.6, "lon": -84.6, "cat": 13}  # probabilidad alta: confianza nominal, sin FRP
    scans = scans_every_10(3, [FIRE, other])
    now = T0 + timedelta(minutes=25)
    assert len(source(FakeS3(scans), tmp_path / "a", now=now).fetch(CR_AREA)[0]) == 2
    assert len(source(FakeS3(scans), tmp_path / "b", now=now, min_confidence="high").fetch(CR_AREA)[0]) == 1
    assert len(source(FakeS3(scans), tmp_path / "c", now=now, min_frp=50).fetch(CR_AREA)[0]) == 1
    excl = source(FakeS3(scans), tmp_path / "d", now=now, exclude_points=[[10.05, -85.24, 3]])
    assert len(excl.fetch(CR_AREA)[0]) == 1
    assert len(excl.fetch_window(CR_BBOX, 2)[0]) == 3  # el mapa también omite el punto excluido
    small = Area(id="s", name="S", bbox=(-84.7, 9.5, -84.5, 9.7), priority=1)
    assert len(source(FakeS3(scans), tmp_path / "e", now=now).fetch(small)[0]) == 1


@pytest.mark.parametrize("cfg, msg", [
    ({"bucket": "Bucket_Malo"}, "bucket"),
    ({"product": "ABI-L2-ACMF"}, "producto FDC"),
    ({"categories": [10, 99]}, "desconocidas"),
    ({"categories": ["x"]}, "lista de números"),
    ({"min_scans": 0}, "min_scans"),
    ({"persistence_minutes": 5}, "persistence_minutes"),
    ({"episode_gap_hours": 0.5}, "episode_gap_hours"),
    ({"lookback_hours": 72}, "lookback_hours"),
    ({"max_files_per_run": 500}, "max_files_per_run"),
    ({"retention_days": 60}, "retention_days"),
    ({"stale_minutes": 5}, "stale_minutes"),
    ({"min_confidence": "alta"}, "min_confidence"),
])
def test_invalid_config(cfg, msg):
    with pytest.raises(ValueError, match=msg):
        GoesSource(cfg, FakeS3({}))


def test_missing_region_is_an_error(tmp_path):
    src = GoesSource({}, FakeS3({}), now=NOW)
    src.begin_run()
    assert src.fetch(CR_AREA) == ([], ["GOES: falta la región de consulta"])


# --------------------------------------------------------------- integración
def test_ajustes_apply_fire_filters_to_goes():
    aj = ajustes.validate({"incendios": {"confianza_minima": "high", "frp_minimo": 10}})
    out = ajustes.apply({"areas": [{"id": "a", "sources": ["firms", "goes", "gfw"]}]}, aj)
    assert out["sources"]["goes"] == {"min_confidence": "high", "min_frp": 10.0}
    off = ajustes.apply({"areas": [{"id": "a", "sources": ["firms", "goes", "gfw"]}]},
                        ajustes.validate({"incendios": {"activar": False}}))
    assert off["areas"][0]["sources"] == ["gfw"]


def test_fire_message_mentions_goes():
    fmt = Formatter("America/Costa_Rica", 10)
    src = GoesSource({}, FakeS3({}), now=NOW)
    ep = {"fila": 1, "col": 2, "lat": 10.05, "lon": -85.24, "inicio": T0.replace(microsecond=0),
          "fin": T0.replace(microsecond=0) + timedelta(minutes=50), "barridos": 6, "frp_max": 120.5, "cat": 10}
    msg = fmt.fire_message(CR_AREA, [src._episode_event(ep)], 2.0)
    text = msg.plain()
    assert "GOES-19: 1 píxel(es)" in text and "hasta 6 barrido(s)" in text
    assert "Fuente: NOAA GOES-19." in text and "madurez provisional" in text and "NASA FIRMS." not in text


def _cfg(tmp_path):
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    area = Area(id="cr", name="Costa Rica", bbox=CR_BBOX, priority=1, level="PRIORITARIA", sources=["goes"])
    return Config(raw={"cluster_km": 2.0, "site_static": "site", "areas": [{"id": "cr"}],
                       "sources": {"goes": {}}},
                  base_dir=tmp_path, areas=[area], state_file=tmp_path / "state" / "state.json",
                  retention_days=120, send_on_first_run=True, timezone="America/Costa_Rica",
                  max_items_per_message=10)


def test_app_integration_alerts_map_and_status(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    now = T0 + timedelta(minutes=35)
    monkeypatch.setattr(dash_mod, "_now", lambda: now)
    cfg = _cfg(tmp_path)
    src = GoesSource({}, FakeS3(scans_every_10(4, [FIRE])), now=now)
    rec = RecNotifier()
    app = App(cfg, sources=[src], notifiers={"rec": rec})
    assert src.cache_path == tmp_path / "state" / "goes19.json"
    assert src.region is not None
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and rep.new_events == 1
    assert any("GOES-19" in m.plain() for m in rec.sent)
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    st = data["fuentes"]["goes"]
    assert st["estado"] == "ok" and st["ultimo_barrido"] == "2026-03-20T18:30:00Z"
    assert st["lectura"]["leidos"] == 4 and st["confirmacion"].startswith("2 barridos en 60 min")
    assert st["ultima_deteccion_region"] == "2026-03-20T18:30Z"  # formato de la página (minutos)
    assert (tmp_path / "state" / "goes19.json").exists()
    # La segunda ejecución no vuelve a avisar el mismo episodio.
    rec.sent.clear()
    assert app.run_once().new_events == 0 and rec.sent == []
