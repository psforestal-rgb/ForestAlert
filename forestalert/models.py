"""Estructuras de datos comunes."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any


@dataclass(frozen=True)
class Event:
    """Una detección individual (foco de calor, píxel de alerta, riesgo)."""

    kind: str  # "fire" | "deforestation" | "fire_weather"
    source: str  # p. ej. "FIRMS VIIRS_NOAA20_NRT", "GFW gfw_integrated_alerts"
    key: str  # identificador estable para deduplicar
    lat: float
    lon: float
    when: datetime | None  # instante (UTC) o fecha de la detección
    confidence: str | None = None
    attrs: dict[str, Any] = field(default_factory=dict, compare=False, hash=False)


@dataclass
class Message:
    """Mensaje neutro respecto al canal; cada notificador lo renderiza."""

    title: str
    lines: list[str]
    area_id: str
    severity: str = "info"  # info | warning | critical
    kind: str = ""  # tipo de evento que resume ("fire", "deforestation", ...)

    def plain(self) -> str:
        return self.title + "\n\n" + "\n".join(self.lines)
