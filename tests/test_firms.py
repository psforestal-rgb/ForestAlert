import pytest

from forestalert.geo import Area
from forestalert.sources.firms import FirmsSource, normalize_confidence, parse_csv

from .conftest import FakeResponse

VIIRS_CSV = """latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight
-10.0,-63.0,340.1,0.4,0.4,2026-12-02,1712,N20,VIIRS,h,2.0NRT,295.1,25.3,D
-10.001,-63.001,331.0,0.4,0.4,2026-12-02,1712,N20,VIIRS,n,2.0NRT,290.0,8.1,D
-10.2,-63.2,310.0,0.4,0.4,2026-12-02,512,N20,VIIRS,l,2.0NRT,280.0,1.2,N
5.0,5.0,330.0,0.4,0.4,2026-12-02,1712,N20,VIIRS,h,2.0NRT,290.0,9.0,D
"""

MODIS_CSV = """latitude,longitude,brightness,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_t31,frp,daynight
-10.1,-63.1,320.5,1.0,1.0,2026-12-02,1405,Terra,MODIS,85,6.1NRT,300.2,40.0,D
"""


def area():
    return Area(id="a", name="A", bbox=(-63.5, -10.5, -62.5, -9.5))


def test_confidence_normalization():
    assert normalize_confidence("h") == "high"
    assert normalize_confidence("nominal") == "nominal"
    assert normalize_confidence("29") == "low"
    assert normalize_confidence("30") == "nominal"
    assert normalize_confidence("80") == "high"
    assert normalize_confidence("") is None


def test_parse_csv_fields():
    evs = parse_csv(VIIRS_CSV, "VIIRS_NOAA20_NRT")
    assert len(evs) == 4
    e = evs[0]
    assert e.kind == "fire" and e.confidence == "high"
    assert e.attrs["frp"] == 25.3
    assert e.when.isoformat() == "2026-12-02T17:12:00+00:00"
    assert evs[2].when.isoformat() == "2026-12-02T05:12:00+00:00"  # acq_time 512 -> 05:12


def test_parse_csv_error_text():
    with pytest.raises(ValueError):
        parse_csv("Invalid MAP_KEY.", "VIIRS_NOAA20_NRT")


def test_fetch_with_key_filters(fake_http):
    http = fake_http({
        ("GET", "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY/VIIRS_NOAA20_NRT/-63.5,-10.5,-62.5,-9.5/2"): FakeResponse(text=VIIRS_CSV),
        ("GET", "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY/MODIS_NRT/"): FakeResponse(text=MODIS_CSV),
    })
    src = FirmsSource({"map_key": "KEY", "products": ["VIIRS_NOAA20_NRT", "MODIS_NRT"], "min_confidence": "nominal",
                       "exclude_points": [[-10.1, -63.1, 1]]}, http)
    events, errors = src.fetch(area())
    assert errors == []
    # Se descartan: confianza baja, fuera del área (5,5) y el punto MODIS excluido.
    assert sorted(e.attrs["frp"] for e in events) == [8.1, 25.3]


def test_fetch_reports_errors_and_continues(fake_http):
    http = fake_http({
        ("GET", "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY/VIIRS_NOAA20_NRT/"): FakeResponse(status=500, text="boom"),
        ("GET", "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY/MODIS_NRT/"): FakeResponse(text=MODIS_CSV),
    })
    src = FirmsSource({"map_key": "KEY", "products": ["VIIRS_NOAA20_NRT", "MODIS_NRT"]}, http)
    events, errors = src.fetch(area())
    assert len(events) == 1 and len(errors) == 1


def test_public_fallback_downloads_once(fake_http):
    http = fake_http({("GET", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/"): FakeResponse(text=VIIRS_CSV)})
    src = FirmsSource({"products": ["VIIRS_NOAA20_NRT"]}, http)
    src.fetch(area())
    src.fetch(area())
    assert len(http.calls) == 1


def test_public_cache_cleared_each_run(fake_http):
    http = fake_http({("GET", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/"): FakeResponse(text=VIIRS_CSV)})
    src = FirmsSource({"products": ["VIIRS_NOAA20_NRT"]}, http)
    src.fetch(area())
    src.begin_run()
    src.fetch(area())
    assert len(http.calls) == 2


def _csv_with_times(rows):
    header = "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n"
    return header + "".join(f"{lat},{lon},330,0.4,0.4,{d},{t},N20,VIIRS,n,2.0NRT,290,5.0,D\n" for lat, lon, d, t in rows)


def test_public_window_selection_and_reuse(fake_http):
    from datetime import datetime, timezone

    now = datetime(2026, 12, 3, 18, 0, tzinfo=timezone.utc)
    seven = _csv_with_times([
        (-10.0, -63.0, "2026-12-03", "1000"),   # hace 8 h
        (-10.1, -63.1, "2026-12-02", "0600"),   # hace 36 h
        (-10.2, -63.2, "2026-11-28", "1200"),   # hace 5,25 días
    ])
    http = fake_http({
        ("GET", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_Global_7d.csv"):
            FakeResponse(text=seven),
        ("GET", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_Global_48h.csv"):
            FakeResponse(text=seven),
    })
    src = FirmsSource({"products": ["VIIRS_NOAA20_NRT"], "day_range": 2, "min_confidence": "low"}, http, now=now)
    # Mapa (7 días) primero: un solo archivo, que luego se reutiliza para las alertas
    pts, errs = src.fetch_window((-64, -11, -62, -9), 7)
    assert errs == [] and len(pts) == 3
    events, _ = src.fetch(area())
    assert len(http.calls) == 1 and http.calls[0][1].endswith("_7d.csv")
    assert sorted(e.lat for e in events) == [-10.1, -10.0]  # recortado a 48 h por hora de adquisición

    # Sin mapa, day_range=2 descarga directamente el archivo de 48 h (sin recortar)
    src.begin_run()
    events, _ = src.fetch(area())
    assert http.calls[-1][1].endswith("_48h.csv") and len(events) == 3


def test_public_day_range_capped(fake_http, caplog):
    src = FirmsSource({"products": ["MODIS_NRT"], "day_range": 9}, fake_http({}))
    assert src.day_range == 7


def test_fetch_window_bbox_and_exclusions(fake_http):
    http = fake_http({("GET", "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY/VIIRS_NOAA20_NRT/-64,-11,-62,-9/5"):
                      FakeResponse(text=VIIRS_CSV)})
    src = FirmsSource({"map_key": "KEY", "products": ["VIIRS_NOAA20_NRT"], "min_confidence": "high",
                       "exclude_points": [[-10.2, -63.2, 1.0]]}, http)
    pts, errs = src.fetch_window((-64, -11, -62, -9), 5)
    # Todas las confianzas (el mapa filtra en pantalla), sin el punto excluido ni el de fuera del bbox
    assert errs == [] and sorted(p.confidence for p in pts) == ["high", "nominal"]
    src.fetch_window((-64, -11, -62, -9), 5)
    assert len(http.calls) == 1  # caché por (producto, bbox, días)


def test_parse_csv_bbox_filter():
    from forestalert.sources.firms import parse_csv

    text = (
        "latitude,longitude,acq_date,acq_time,confidence,frp\n"
        "9.9,-84.0,2026-12-01,0300,n,5\n"
        "40.0,10.0,2026-12-01,0300,n,5\n"
    )
    assert len(parse_csv(text, "VIIRS_NOAA20_NRT")) == 2
    kept = parse_csv(text, "VIIRS_NOAA20_NRT", (-86.5, 7.5, -82.0, 11.75))
    assert [(e.lat, e.lon) for e in kept] == [(9.9, -84.0)]


# ------------------------------------------------------------------ frescura
from datetime import date, datetime, timezone  # noqa: E402

from forestalert.sources.firms import parse_availability  # noqa: E402


def test_parse_availability_both_formats():
    by_product = "data_id,min_date,max_date\nMODIS_NRT,2026-10-01,2026-12-04\nVIIRS_NOAA20_NRT,2026-10-01,2026-12-01\n"
    assert parse_availability(by_product) == {"MODIS_NRT": date(2026, 12, 4), "VIIRS_NOAA20_NRT": date(2026, 12, 1)}
    by_date = ("sensor,date,sp,nrt\nMODIS_NRT,2026-12-03,false,true\nMODIS_NRT,2026-12-04,false,true\n"
               "MODIS_SP,2026-12-02,true,false\nVIIRS_SNPP_NRT,2026-12-05,false,false\n")
    out = parse_availability(by_date)
    assert out["MODIS_NRT"] == date(2026, 12, 4) and "VIIRS_SNPP_NRT" not in out
    with pytest.raises(ValueError):
        parse_availability("Invalid MAP_KEY.")


def test_public_freshness_uses_global_latest(fake_http):
    # El último dato del archivo global (5,0, 5,0 a las 17:12) está fuera del área, pero cuenta.
    http = fake_http({("GET", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/"): FakeResponse(text=VIIRS_CSV)})
    now = datetime(2026, 12, 2, 20, 0, tzinfo=timezone.utc)
    src = FirmsSource({"products": ["VIIRS_NOAA20_NRT"]}, http, now=now)
    src.fetch(area())
    f = src.freshness()["VIIRS_NOAA20_NRT"]
    assert f["estado"] == "ok" and f["ultimo"] == "2026-12-02T17:12Z" and f["tipo"] == "hora"
    late = FirmsSource({"products": ["VIIRS_NOAA20_NRT"]}, http, now=datetime(2026, 12, 3, 12, 0, tzinfo=timezone.utc))
    late.fetch(area())
    assert late.freshness()["VIIRS_NOAA20_NRT"]["estado"] == "atrasado"
    # Archivo global vacío (solo cabecera): el producto no publica
    empty = fake_http({("GET", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/"):
                       FakeResponse(text=VIIRS_CSV.splitlines()[0] + "\n")})
    e = FirmsSource({"products": ["VIIRS_NOAA20_NRT"]}, empty, now=now)
    e.fetch(area())
    assert e.freshness()["VIIRS_NOAA20_NRT"]["estado"] == "atrasado"


def test_keyed_freshness_uses_availability(fake_http):
    http = fake_http({
        ("GET", "https://firms.modaps.eosdis.nasa.gov/api/data_availability/csv/KEY/ALL"):
            FakeResponse(text="data_id,min_date,max_date\nMODIS_NRT,2026-10-01,2026-12-04\nVIIRS_NOAA20_NRT,2026-10-01,2026-12-01\n"),
    })
    src = FirmsSource({"map_key": "KEY", "products": ["VIIRS_NOAA20_NRT", "MODIS_NRT", "VIIRS_NOAA21_NRT"]}, http,
                      now=datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc))
    f = src.freshness()
    assert f["MODIS_NRT"]["estado"] == "ok" and f["VIIRS_NOAA20_NRT"]["estado"] == "atrasado"
    assert f["VIIRS_NOAA21_NRT"]["estado"] == "desconocido"
    src.freshness()
    assert len(http.calls) == 1  # una consulta por ejecución
    down = fake_http({("GET", "https://firms.modaps.eosdis.nasa.gov/api/data_availability/"): FakeResponse(status=503, text="x")})
    s2 = FirmsSource({"map_key": "KEY", "products": ["MODIS_NRT"]}, down)
    assert s2.freshness()["MODIS_NRT"]["estado"] == "desconocido"


def test_retired_products_are_skipped(caplog):
    import pytest
    from forestalert.sources.firms import DEFAULT_PRODUCTS, RETIRED_PRODUCTS

    assert not set(DEFAULT_PRODUCTS) & set(RETIRED_PRODUCTS)
    src = FirmsSource({"products": ["VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT"]}, None)
    assert src.products == ["VIIRS_NOAA20_NRT"] and src.retired == ["VIIRS_SNPP_NRT"]
    assert "retirado" in caplog.text
    with pytest.raises(ValueError):
        FirmsSource({"products": ["VIIRS_SNPP_NRT"]}, None)
