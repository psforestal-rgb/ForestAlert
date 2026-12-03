"""Geometría mínima sin dependencias: áreas por bbox o GeoJSON."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

EARTH_RADIUS_KM = 6371.0088

Ring = list[tuple[float, float]]  # (lon, lat)
Polygon = list[Ring]  # anillo exterior + huecos


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def _point_in_ring(lon: float, lat: float, ring: Ring) -> bool:
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > lat) != (yj > lat):
            x_cross = (xj - xi) * (lat - yi) / (yj - yi) + xi
            if lon < x_cross:
                inside = not inside
        j = i
    return inside


def point_in_polygon(lon: float, lat: float, poly: Polygon) -> bool:
    if not poly or not _point_in_ring(lon, lat, poly[0]):
        return False
    return not any(_point_in_ring(lon, lat, hole) for hole in poly[1:])


def _polygons_from_geometry(geom: dict[str, Any]) -> list[Polygon]:
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Polygon":
        return [[[(float(x), float(y)) for x, y, *_ in ring] for ring in coords]]
    if gtype == "MultiPolygon":
        return [[[(float(x), float(y)) for x, y, *_ in ring] for ring in poly] for poly in coords]
    if gtype == "GeometryCollection":
        out: list[Polygon] = []
        for g in geom.get("geometries", []):
            out.extend(_polygons_from_geometry(g))
        return out
    raise ValueError(f"Tipo de geometría no soportado para áreas: {gtype!r} (use Polygon/MultiPolygon)")


def polygons_from_geojson(data: dict[str, Any]) -> list[Polygon]:
    t = data.get("type")
    if t == "FeatureCollection":
        out: list[Polygon] = []
        for feat in data.get("features", []):
            out.extend(polygons_from_geojson(feat))
        return out
    if t == "Feature":
        geom = data.get("geometry")
        if not geom:
            return []
        return _polygons_from_geometry(geom)
    return _polygons_from_geometry(data)


def load_geojson_polygons(path_value: str | Path, base_dir: Path) -> list[Polygon]:
    path = Path(path_value)
    if not path.is_absolute():
        path = base_dir / path
    with open(path, encoding="utf-8") as fh:
        polygons = polygons_from_geojson(json.load(fh))
    if not polygons:
        raise ValueError(f"El GeoJSON {path} no contiene polígonos")
    return polygons


def validate_bbox(bbox: list[float] | tuple[float, ...]) -> tuple[float, float, float, float]:
    if len(bbox) != 4:
        raise ValueError("bbox debe ser [oeste, sur, este, norte]")
    w, s, e, n = (float(v) for v in bbox)
    if not (-180 <= w <= 180 and -180 <= e <= 180 and -90 <= s <= 90 and -90 <= n <= 90):
        raise ValueError(f"bbox fuera de rango: {bbox}")
    if w >= e or s >= n:
        raise ValueError(f"bbox inválido (oeste<este y sur<norte): {bbox}")
    return w, s, e, n


def circle_polygon(lat: float, lon: float, radius_km: float, segments: int = 64) -> Polygon:
    """Polígono que aproxima un círculo geodésico (válido para radios pequeños/medios)."""
    if radius_km <= 0:
        raise ValueError("radius_km debe ser > 0")
    d = radius_km / EARTH_RADIUS_KM
    p1, l1 = math.radians(lat), math.radians(lon)
    ring: Ring = []
    for i in range(segments):
        brg = 2 * math.pi * i / segments
        p2 = math.asin(math.sin(p1) * math.cos(d) + math.cos(p1) * math.sin(d) * math.cos(brg))
        l2 = l1 + math.atan2(math.sin(brg) * math.sin(d) * math.cos(p1), math.cos(d) - math.sin(p1) * math.sin(p2))
        ring.append((round(math.degrees(l2), 6), round(math.degrees(p2), 6)))
    ring.append(ring[0])
    return [ring]


@dataclass
class Area:
    id: str
    name: str
    bbox: tuple[float, float, float, float]  # oeste, sur, este, norte
    polygons: list[Polygon] = field(default_factory=list)
    channels: list[str] | None = None  # None = todos los canales activos
    priority: int = 3  # 1 = máxima prioridad
    level: str | None = None  # etiqueta visible, p. ej. "PRIORITARIA"
    sources: list[str] | None = None  # None = todas las fuentes activas
    # Subzonas solo para etiquetar (p. ej. "dentro del área protegida" frente a "franja").
    subzones: list[tuple[str, list[Polygon]]] = field(default_factory=list)
    default_subzone: str | None = None

    @classmethod
    def from_config(cls, cfg: dict[str, Any], base_dir: Path) -> "Area":
        area_id = str(cfg.get("id") or "").strip()
        if not area_id:
            raise ValueError("Cada área necesita un 'id'")
        name = str(cfg.get("name") or area_id)
        polygons: list[Polygon] = []
        if cfg.get("point") is not None:
            if cfg.get("geojson"):
                raise ValueError(f"El área {area_id!r}: use 'point' o 'geojson', no ambos")
            pt = cfg["point"]
            if len(pt) != 2:
                raise ValueError(f"El área {area_id!r}: 'point' debe ser [lat, lon]")
            plat, plon = float(pt[0]), float(pt[1])
            if not (-90 <= plat <= 90 and -180 <= plon <= 180):
                raise ValueError(f"El área {area_id!r}: 'point' fuera de rango")
            if cfg.get("radius_km") is None:
                raise ValueError(f"El área {area_id!r}: 'point' requiere 'radius_km'")
            polygons = [circle_polygon(plat, plon, float(cfg["radius_km"]))]
        if cfg.get("geojson"):
            polygons = load_geojson_polygons(cfg["geojson"], base_dir)
        if cfg.get("bbox") is not None:
            bbox = validate_bbox(cfg["bbox"])
        elif polygons:
            xs = [x for p in polygons for x, _ in p[0]]
            ys = [y for p in polygons for _, y in p[0]]
            bbox = validate_bbox([min(xs), min(ys), max(xs), max(ys)])
        else:
            raise ValueError(f"El área {area_id!r} necesita 'bbox' o 'geojson'")
        channels = cfg.get("channels")
        if channels is not None:
            channels = [str(c) for c in channels]
        sources = cfg.get("sources")
        if sources is not None:
            sources = [str(x) for x in sources]
        priority = int(cfg.get("priority", 3))
        if priority < 1:
            raise ValueError(f"El área {area_id!r}: 'priority' debe ser >= 1 (1 = máxima)")
        level = cfg.get("level")
        subzones: list[tuple[str, list[Polygon]]] = []
        for sz in cfg.get("subzones") or []:
            if not sz.get("name") or not sz.get("geojson"):
                raise ValueError(f"El área {area_id!r}: cada subzona necesita 'name' y 'geojson'")
            subzones.append((str(sz["name"]), load_geojson_polygons(sz["geojson"], base_dir)))
        default_subzone = cfg.get("default_subzone")
        return cls(
            id=area_id,
            name=name,
            bbox=bbox,
            polygons=polygons,
            channels=channels,
            priority=priority,
            level=str(level) if level else None,
            sources=sources,
            subzones=subzones,
            default_subzone=str(default_subzone) if default_subzone else None,
        )

    def subzone(self, lat: float, lon: float) -> str | None:
        """Nombre de la primera subzona que contiene el punto, o la subzona por defecto."""
        for name, polys in self.subzones:
            if any(point_in_polygon(lon, lat, p) for p in polys):
                return name
        return self.default_subzone if self.subzones else None

    def uses_source(self, source_name: str) -> bool:
        return self.sources is None or source_name in self.sources

    def contains(self, lat: float, lon: float) -> bool:
        w, s, e, n = self.bbox
        if not (w <= lon <= e and s <= lat <= n):
            return False
        if not self.polygons:
            return True
        return any(point_in_polygon(lon, lat, p) for p in self.polygons)

    def geojson_geometry(self) -> dict[str, Any]:
        """Geometría a enviar a GFW (MultiPolygon o rectángulo del bbox)."""
        if self.polygons:
            return {
                "type": "MultiPolygon",
                "coordinates": [[[list(pt) for pt in ring] for ring in poly] for poly in self.polygons],
            }
        w, s, e, n = self.bbox
        return {
            "type": "Polygon",
            "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
        }

    def center(self) -> tuple[float, float]:
        w, s, e, n = self.bbox
        return (s + n) / 2, (w + e) / 2

    def sample_points(self, max_points: int) -> list[tuple[float, float]]:
        """Rejilla regular (lat, lon) dentro del área, como máximo max_points."""
        max_points = max(1, int(max_points))
        if max_points == 1:
            return [self._inside_or_center(*self.center())]
        side = max(1, int(math.isqrt(max_points)))
        w, s, e, n = self.bbox
        pts: list[tuple[float, float]] = []
        for i in range(side):
            for j in range(side):
                lat = s + (i + 0.5) * (n - s) / side
                lon = w + (j + 0.5) * (e - w) / side
                if self.contains(lat, lon):
                    pts.append((round(lat, 4), round(lon, 4)))
        if not pts:
            pts = [self._inside_or_center(*self.center())]
        return pts[:max_points]

    def _inside_or_center(self, lat: float, lon: float) -> tuple[float, float]:
        if self.contains(lat, lon) or not self.polygons:
            return round(lat, 4), round(lon, 4)
        # Centroide de vértices del primer anillo como alternativa
        ring = self.polygons[0][0]
        clat = sum(y for _, y in ring) / len(ring)
        clon = sum(x for x, _ in ring) / len(ring)
        return round(clat, 4), round(clon, 4)
