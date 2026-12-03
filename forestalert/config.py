"""Carga de configuración YAML con interpolación de variables de entorno.

Los secretos (claves, tokens) NO se escriben en el YAML: se referencian como
${NOMBRE} o ${NOMBRE:-valor_por_defecto} y se leen del entorno.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from . import ajustes as ajustes_mod
from .geo import Area

log = logging.getLogger(__name__)

KNOWN_SOURCES = set(ajustes_mod.SOURCES)

_ENV_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")


def _interpolate(value: Any) -> Any:
    if isinstance(value, str):
        def repl(m: re.Match) -> str:
            return os.environ.get(m.group(1)) or (m.group(2) if m.group(2) is not None else "")

        return _ENV_RE.sub(repl, value)
    if isinstance(value, list):
        return [_interpolate(v) for v in value]
    if isinstance(value, dict):
        return {k: _interpolate(v) for k, v in value.items()}
    return value


def as_bool(value: Any, default: bool = False) -> bool:
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "si", "sí", "on"}


@dataclass
class Config:
    raw: dict[str, Any]
    base_dir: Path
    areas: list[Area]
    state_file: Path
    retention_days: int
    send_on_first_run: bool
    timezone: str
    max_items_per_message: int
    exclusive_areas: bool = True
    ajustes: dict[str, Any] | None = None  # ajustes.yaml validado (None si no existe)
    ajustes_file: Path | None = None

    def section(self, *path: str) -> dict[str, Any]:
        node: Any = self.raw
        for p in path:
            node = (node or {}).get(p) if isinstance(node, dict) else None
        return node if isinstance(node, dict) else {}


def load_config(path: str | Path) -> Config:
    path = Path(path).resolve()
    with open(path, encoding="utf-8") as fh:
        raw = yaml.safe_load(fh) or {}
    if not isinstance(raw, dict):
        raise ValueError("La configuración debe ser un mapa YAML")
    raw = _interpolate(raw)
    base_dir = path.parent

    # Ajustes sencillos (ajustes.yaml junto a config.yaml, o la ruta de 'ajustes_file').
    aj_value = os.environ.get("FORESTALERT_AJUSTES") or raw.get("ajustes_file") or "ajustes.yaml"
    aj_file = Path(str(aj_value))
    if not aj_file.is_absolute():
        aj_file = base_dir / aj_file
    aj = ajustes_mod.load(aj_file)
    if aj is not None:
        raw = ajustes_mod.apply(raw, aj)
        log.info("Ajustes aplicados desde %s", aj_file)
    elif raw.get("ajustes_file") or os.environ.get("FORESTALERT_AJUSTES"):
        raise FileNotFoundError(f"No existe el archivo de ajustes {aj_file}")

    areas_cfg = raw.get("areas") or []
    if not areas_cfg:
        raise ValueError("Defina al menos un área en 'areas'")
    areas = [Area.from_config(a, base_dir) for a in areas_cfg]
    ids = [a.id for a in areas]
    dup = {i for i in ids if ids.count(i) > 1}
    if dup:
        raise ValueError(f"IDs de área duplicados: {sorted(dup)}")
    for a in areas:
        unknown = set(a.sources or []) - KNOWN_SOURCES
        if unknown:
            raise ValueError(f"El área {a.id!r} usa fuentes desconocidas {sorted(unknown)}; opciones: {sorted(KNOWN_SOURCES)}")

    state_file = Path(raw.get("state_file") or "state/state.json")
    if not state_file.is_absolute():
        state_file = base_dir / state_file

    return Config(
        raw=raw,
        base_dir=base_dir,
        areas=areas,
        state_file=state_file,
        retention_days=int(raw.get("retention_days", 120)),
        send_on_first_run=as_bool(raw.get("send_on_first_run"), False),
        timezone=str(raw.get("timezone") or "UTC"),
        max_items_per_message=max(1, int(raw.get("max_items_per_message", 10))),
        exclusive_areas=as_bool(raw.get("exclusive_areas"), True),
        ajustes=aj,
        ajustes_file=aj_file if aj is not None else None,
    )
