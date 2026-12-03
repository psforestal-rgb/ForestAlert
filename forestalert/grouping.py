"""Agrupa detecciones cercanas en "focos" para no saturar los mensajes."""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass

from .geo import haversine_km
from .models import Event


@dataclass
class Cluster:
    events: list[Event]

    @property
    def size(self) -> int:
        return len(self.events)

    @property
    def lat(self) -> float:
        return sum(e.lat for e in self.events) / self.size

    @property
    def lon(self) -> float:
        return sum(e.lon for e in self.events) / self.size

    def max_attr(self, name: str) -> float | None:
        vals = [e.attrs.get(name) for e in self.events if isinstance(e.attrs.get(name), (int, float))]
        return max(vals) if vals else None

    @property
    def first(self):
        ws = [e.when for e in self.events if e.when]
        return min(ws) if ws else None

    @property
    def last(self):
        ws = [e.when for e in self.events if e.when]
        return max(ws) if ws else None

    def sources(self) -> list[str]:
        return sorted({e.source for e in self.events})

    def confidences(self) -> list[str]:
        return sorted({e.confidence for e in self.events if e.confidence})


def cluster_events(events: list[Event], radius_km: float) -> list[Cluster]:
    """Enlace simple (single-linkage) con rejilla; O(n) aproximadamente."""
    if not events:
        return []
    if radius_km <= 0:
        return [Cluster([e]) for e in events]
    cell_deg = radius_km / 111.0
    parent = list(range(len(events)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    grid: dict[tuple[int, int], list[int]] = defaultdict(list)
    for i, e in enumerate(events):
        # La longitud se escala por cos(lat) para celdas aproximadamente cuadradas.
        lon_scale = max(0.05, math.cos(math.radians(e.lat)))
        gx = math.floor(e.lon * lon_scale / cell_deg)
        gy = math.floor(e.lat / cell_deg)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid.get((gx + dx, gy + dy), ()):
                    if haversine_km(e.lat, e.lon, events[j].lat, events[j].lon) <= radius_km:
                        union(i, j)
        grid[(gx, gy)].append(i)

    groups: dict[int, list[Event]] = defaultdict(list)
    for i, e in enumerate(events):
        groups[find(i)].append(e)
    return list(Cluster(v) for v in groups.values())
