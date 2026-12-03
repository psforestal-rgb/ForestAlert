import json

import pytest

from forestalert.geo import Area, haversine_km, point_in_polygon, polygons_from_geojson, validate_bbox


def test_haversine_known_distance():
    # Madrid - Barcelona ≈ 505 km
    assert haversine_km(40.4168, -3.7038, 41.3874, 2.1686) == pytest.approx(505, abs=5)


def test_point_in_polygon_with_hole():
    outer = [(0, 0), (10, 0), (10, 10), (0, 10), (0, 0)]
    hole = [(4, 4), (6, 4), (6, 6), (4, 6), (4, 4)]
    poly = [outer, hole]
    assert point_in_polygon(1, 1, poly)
    assert not point_in_polygon(5, 5, poly)
    assert not point_in_polygon(11, 5, poly)


def test_validate_bbox_rejects_inverted():
    with pytest.raises(ValueError):
        validate_bbox([10, 0, 5, 5])
    with pytest.raises(ValueError):
        validate_bbox([0, 0, 200, 5])


def test_area_from_geojson(tmp_path):
    gj = {
        "type": "Feature",
        "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [2, 0], [0, 2], [0, 0]]]},
    }
    (tmp_path / "a.geojson").write_text(json.dumps(gj))
    area = Area.from_config({"id": "t", "geojson": "a.geojson"}, tmp_path)
    assert area.bbox == (0, 0, 2, 2)
    assert area.contains(0.5, 0.5)
    assert not area.contains(1.8, 1.8)  # dentro del bbox, fuera del triángulo
    geom = area.geojson_geometry()
    assert geom["type"] == "MultiPolygon"
    for lat, lon in area.sample_points(9):
        assert area.contains(lat, lon)


def test_multipolygon_parsing():
    gj = {"type": "MultiPolygon", "coordinates": [[[[0, 0], [1, 0], [1, 1], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 5]]]]}
    assert len(polygons_from_geojson(gj)) == 2


def test_area_requires_geometry(tmp_path):
    with pytest.raises(ValueError):
        Area.from_config({"id": "x"}, tmp_path)
