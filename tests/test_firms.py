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
