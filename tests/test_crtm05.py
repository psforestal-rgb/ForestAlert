import math
import random

import pytest

from forestalert.crtm05 import format_crtm05, from_crtm05, to_crtm05
from forestalert.protected import ProtectedAreas, _Feature, format_distance

# Valores de referencia calculados con PROJ 9.8.1 (pyproj 3.8.0), EPSG:4326 -> EPSG:5367,
# operación "Inverse of CR05 to WGS 84 (2) + Costa Rica TM 2005".
REFERENCE = [
    ((9.9281, -84.0907), (490054.483, 1097793.666)),   # San José
    ((5.5282, -87.0574), (161098.764, 612106.542)),    # Isla del Coco
    ((11.2, -85.9), (292480.313, 1239133.858)),
    ((8.03, -82.55), (659841.360, 888163.191)),
    ((9.6, -83.75), (527439.967, 1061515.992)),        # BTMM
]


@pytest.mark.parametrize("latlon,en", REFERENCE)
def test_matches_proj(latlon, en):
    e, n = to_crtm05(*latlon)
    assert e == pytest.approx(en[0], abs=0.002)
    assert n == pytest.approx(en[1], abs=0.002)


def test_round_trip():
    random.seed(3)
    for _ in range(2000):
        lat, lon = random.uniform(5.4, 11.3), random.uniform(-87.2, -82.4)
        la, lo = from_crtm05(*to_crtm05(lat, lon))
        assert la == pytest.approx(lat, abs=1e-10) and lo == pytest.approx(lon, abs=1e-10)


def test_central_meridian_and_format():
    e, _ = to_crtm05(9.5, -84.0, datum_shift=False)
    assert e == pytest.approx(500000, abs=1e-6)
    assert format_crtm05(9.9281, -84.0907) == "E 490054 · N 1097794"


def test_format_distance():
    assert format_distance(850.4) == "850 m"
    assert format_distance(2449) == "2,4 km"


def test_locate_distance_to_square():
    # Cuadrado de 1 km en CRTM05; un punto 500 m al este debe dar ~500 m.
    e0, n0 = 500000.0, 1100000.0
    sq = [[(e0, n0), (e0 + 1000, n0), (e0 + 1000, n0 + 1000), (e0, n0 + 1000), (e0, n0)]]
    pa = ProtectedAreas([_Feature("Cuadro", [sq], (e0, n0, e0 + 1000, n0 + 1000))], complete=True)
    lat, lon = from_crtm05(e0 + 1500, n0 + 500)
    loc = pa.locate(lat, lon)
    assert loc.inside == [] and loc.nearest == "Cuadro"
    assert loc.distance_m == pytest.approx(500 / 0.9999, rel=1e-4)
    assert pa.describe(lat, lon) == "Fuera de ASP; más cercana: Cuadro a 500 m"
    inside = from_crtm05(e0 + 500, n0 + 500)
    assert pa.describe(*inside) == "Dentro de ASP: Cuadro"
    assert math.isfinite(loc.distance_m)
    limited = ProtectedAreas(pa.features, complete=False, max_distance_m=400)
    assert limited.describe(lat, lon) == "Fuera de ASP; ninguna ASP cargada a menos de 400 m (capa de ASP parcial)"
