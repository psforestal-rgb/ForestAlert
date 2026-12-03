"""Localiza un punto respecto a las áreas silvestres protegidas (ASP).

Para cada punto indica en qué ASP se encuentra o, si no está en ninguna,
cuál es la más cercana y a qué distancia. Los cálculos se hacen en CRTM05
(metros) con corrección del factor de escala, por lo que la distancia es la
distancia en el terreno (elipsoide) con error < 0,01 %. Para estas relaciones
geométricas se omite el cambio de datum CR05/WGS84 (una traslación casi uniforme
< 0,5 m que afecta igual al punto y a los polígonos); las coordenadas que se
muestran en los mensajes sí lo aplican.

Índices (exactos, sin aproximar la geometría):
- dentro/fuera: PolygonIndex (aristas por franjas horizontales) por ASP;
- más cercana: segmentos agrupados en bloques con su rectángulo envolvente;
  se exploran por distancia mínima posible y se detiene la búsqueda cuando
  ningún bloque restante puede mejorar el resultado.
"""

from __future__ import annotations

import heapq
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .crtm05 import FALSE_EASTING, K0, to_crtm05
from .geo import PolygonIndex, polygons_from_geojson

_R_MEAN = 6371008.8
_CHUNK = 32  # segmentos por bloque


@dataclass
class _Feature:
    name: str
    polygons: list  # anillos en (E, N) metros
    bbox: tuple[float, float, float, float]  # minE, minN, maxE, maxN


@dataclass
class Location:
    inside: list[str]
    nearest: str | None = None
    distance_m: float | None = None


class _SafeDict(dict):
    def __missing__(self, key: str) -> str:
        return ""


def _seg_dist2(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return (px - ax) ** 2 + (py - ay) ** 2
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    cx, cy = ax + t * dx, ay + t * dy
    return (px - cx) ** 2 + (py - cy) ** 2


def _bbox_dist2(x: float, y: float, bb: tuple[float, float, float, float]) -> float:
    dx = max(bb[0] - x, 0.0, x - bb[2])
    dy = max(bb[1] - y, 0.0, y - bb[3])
    return dx * dx + dy * dy


def format_distance(m: float) -> str:
    if m < 1000:
        return f"{m:.0f} m"
    return f"{m / 1000:.1f} km".replace(".", ",")


def feature_label(props: dict[str, Any], layer: dict[str, Any], fallback: str) -> str:
    """Nombre visible: plantilla `label` (p. ej. "{cat_manejo} {nombre_asp} ({codigo})"),
    o `name_field` (+ `code_field`), o `name` fijo."""
    if layer.get("label"):
        text = str(layer["label"]).format_map(_SafeDict({k: ("" if v is None else v) for k, v in props.items()}))
        text = " ".join(text.replace("()", "").split())
        return text or fallback
    if layer.get("name_field"):
        name = str(props.get(layer["name_field"]) or "").strip() or fallback
        code_field = layer.get("code_field")
        if code_field and props.get(code_field):
            name = f"{props[code_field]} {name}"
        return name
    return str(layer["name"])


class ProtectedAreas:
    def __init__(self, features: list[_Feature], complete: bool, max_distance_m: float | None = None) -> None:
        if not features:
            raise ValueError("protected_areas: no se cargó ninguna geometría")
        self.features = features
        self.complete = complete
        # Con una capa parcial, una "más cercana" lejana suele ser falsa (hay ASP no
        # cargadas más próximas): por encima de este límite no se nombra ninguna.
        self.max_distance_m = max_distance_m
        self._pip = [PolygonIndex(f.polygons) for f in features]
        self._chunks: list[tuple[tuple[float, float, float, float], int, list]] = []
        for fi, f in enumerate(features):
            for poly in f.polygons:
                for ring in poly:
                    for start in range(0, len(ring) - 1, _CHUNK):
                        pts = ring[start : start + _CHUNK + 1]
                        xs = [p[0] for p in pts]
                        ys = [p[1] for p in pts]
                        self._chunks.append(((min(xs), min(ys), max(xs), max(ys)), fi, pts))

    @classmethod
    def from_config(cls, cfg: dict[str, Any], base_dir: Path) -> "ProtectedAreas":
        from .config import as_bool

        feats: list[_Feature] = []
        for layer in cfg.get("layers") or []:
            path = Path(layer["geojson"])
            if not path.is_absolute():
                path = base_dir / path
            if not (layer.get("label") or layer.get("name_field") or layer.get("name")):
                raise ValueError(f"protected_areas: la capa {path.name} necesita 'label', 'name_field' o 'name'")
            data = json.loads(path.read_text(encoding="utf-8"))
            features = data.get("features") if data.get("type") == "FeatureCollection" else [data]
            for i, ft in enumerate(features):
                polys = polygons_from_geojson(ft)
                if not polys:
                    continue
                name = feature_label(ft.get("properties") or {}, layer, f"{path.stem} #{i + 1}")
                proj = [[[to_crtm05(lat, lon, datum_shift=False) for lon, lat in ring] for ring in poly] for poly in polys]
                es = [e for poly in proj for e, _ in poly[0]]
                ns = [n for poly in proj for _, n in poly[0]]
                feats.append(_Feature(name, proj, (min(es), min(ns), max(es), max(ns))))
        max_km = cfg.get("max_distance_km")
        max_m = float(max_km) * 1000 if max_km not in (None, "") else None
        if max_m is not None and max_m <= 0:
            raise ValueError("protected_areas.max_distance_km debe ser > 0")
        return cls(feats, complete=as_bool(cfg.get("complete"), False), max_distance_m=max_m)

    def locate(self, lat: float, lon: float) -> Location:
        x, y = to_crtm05(lat, lon, datum_shift=False)
        inside: list[str] = []
        for f, idx in zip(self.features, self._pip):
            if idx.contains(x, y) and f.name not in inside:
                inside.append(f.name)
        if inside:
            return Location(inside=inside)
        heap = [(_bbox_dist2(x, y, bb), i) for i, (bb, _, _) in enumerate(self._chunks)]
        heapq.heapify(heap)
        best_d2 = math.inf
        best_fi = -1
        while heap:
            lb, ci = heapq.heappop(heap)
            if lb >= best_d2:
                break
            _, fi, pts = self._chunks[ci]
            for i in range(len(pts) - 1):
                d2 = _seg_dist2(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1])
                if d2 < best_d2:
                    best_d2, best_fi = d2, fi
        # Distancia en cuadrícula -> terreno: dividir por el factor de escala local de la TM.
        k = K0 * (1 + (x - FALSE_EASTING) ** 2 / (2 * _R_MEAN**2))
        return Location(inside=[], nearest=self.features[best_fi].name, distance_m=math.sqrt(best_d2) / k)

    def describe(self, lat: float, lon: float) -> str:
        loc = self.locate(lat, lon)
        if loc.inside:
            return "Dentro de ASP: " + " / ".join(loc.inside)
        suffix = "" if self.complete else " (capa de ASP parcial)"
        if self.max_distance_m is not None and loc.distance_m > self.max_distance_m:
            return f"Fuera de ASP; ninguna ASP cargada a menos de {format_distance(self.max_distance_m)}{suffix}"
        return f"Fuera de ASP; más cercana: {loc.nearest} a {format_distance(loc.distance_m)}{suffix}"
