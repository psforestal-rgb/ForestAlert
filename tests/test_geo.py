import json
import math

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


def test_overlapping_polygons_are_a_union(tmp_path):
    # Dos polígonos solapados (como ASP superpuestas): el solape debe contar como dentro.
    gj = {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]}},
        {"type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [[[1, 1], [3, 1], [3, 3], [1, 3], [1, 1]]]}},
    ]}
    (tmp_path / "o.geojson").write_text(json.dumps(gj))
    area = Area.from_config({"id": "o", "geojson": "o.geojson"}, tmp_path)
    assert area.contains(1.5, 1.5)  # en ambos
    assert area.contains(0.5, 0.5) and area.contains(2.5, 2.5)
    assert not area.contains(2.5, 0.5)


def test_geometrycollection_ignores_lines():
    gj = {"type": "GeometryCollection", "geometries": [
        {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]},
        {"type": "LineString", "coordinates": [[0, 0], [5, 5]]},
    ]}
    assert len(polygons_from_geojson(gj)) == 1


def test_polygon_index_matches_ray_casting():
    import random

    from forestalert.geo import PolygonIndex

    random.seed(4)
    ring = [(math.cos(t) * (1 + 0.3 * math.sin(7 * t)), math.sin(t) * (1 + 0.3 * math.sin(7 * t)))
            for t in [2 * math.pi * i / 500 for i in range(500)]]
    ring.append(ring[0])
    hole = [(0.2 * math.cos(t), 0.2 * math.sin(t)) for t in [2 * math.pi * i / 50 for i in range(50)]]
    hole.append(hole[0])
    poly = [ring, hole]
    idx = PolygonIndex([poly])
    for _ in range(5000):
        x, y = random.uniform(-1.5, 1.5), random.uniform(-1.5, 1.5)
        assert idx.contains(x, y) == point_in_polygon(x, y, poly)
