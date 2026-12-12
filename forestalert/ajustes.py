"""Ajustes sencillos (ajustes.yaml) que se aplican sobre config.yaml.

ajustes.yaml contiene solo opciones simples, pensadas para editarse desde la
página web o a mano. config.yaml conserva la configuración técnica (áreas,
capas, canales). Cada ajuste se valida; un valor no válido detiene la
ejecución con un mensaje claro en lugar de usarse en silencio.

Los ajustes por nivel (avisar_niveles, riesgo.avisar_en) solo afectan a las
áreas que tienen `level` PRIORITARIA, INTERMEDIA o BAJA en config.yaml.
"""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

import yaml

FIRMS_CONF = ("low", "nominal", "high")
GFW_CONF = ("nominal", "high", "highest")
NIVELES = ("PRIORITARIA", "INTERMEDIA", "BAJA")
SOURCES = ("firms", "goes", "sentinel3", "gfw", "fire_weather")

DEFAULTS: dict[str, Any] = {
    "incendios": {"activar": True, "confianza_minima": "nominal", "frp_minimo": 0.0, "dias_mapa": 2},
    "deforestacion": {"activar": True, "confianza_minima": "high", "dias_revision": 45},
    "riesgo": {
        "activar": True,
        "dias_pronostico": 3,
        "umbral_alto": 50.0,
        "umbral_muy_alto": 75.0,
        "avisar_en": ["PRIORITARIA", "INTERMEDIA"],
    },
    "avisar_niveles": {"PRIORITARIA": True, "INTERMEDIA": True, "BAJA": True},
}


def _bool(v: Any, name: str) -> bool:
    if isinstance(v, bool):
        return v
    raise ValueError(f"ajustes: {name} debe ser true o false (recibido {v!r})")


def _choice(v: Any, options: tuple[str, ...], name: str) -> str:
    s = str(v).strip().lower()
    if s not in options:
        raise ValueError(f"ajustes: {name} debe ser uno de {list(options)} (recibido {v!r})")
    return s


def _num(v: Any, lo: float, hi: float, name: str, integer: bool = False) -> float | int:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError(f"ajustes: {name} debe ser un número (recibido {v!r})")
    if not (lo <= v <= hi):
        raise ValueError(f"ajustes: {name} debe estar entre {lo:g} y {hi:g} (recibido {v!r})")
    if integer:
        if int(v) != v:
            raise ValueError(f"ajustes: {name} debe ser un número entero (recibido {v!r})")
        return int(v)
    return float(v)


def _levels(v: Any, name: str) -> list[str]:
    if v is None:
        return []
    if not isinstance(v, list):
        raise ValueError(f"ajustes: {name} debe ser una lista, p. ej. [PRIORITARIA, INTERMEDIA]")
    out: list[str] = []
    for item in v:
        s = str(item).strip().upper()
        if s not in NIVELES:
            raise ValueError(f"ajustes: {name} admite solo {list(NIVELES)} (recibido {item!r})")
        if s not in out:
            out.append(s)
    # Orden fijo (de mayor a menor prioridad) para que el archivo sea estable.
    return [n for n in NIVELES if n in out]


def validate(data: Any) -> dict[str, Any]:
    """Devuelve los ajustes completos y validados (con valores por defecto)."""
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise ValueError("ajustes: el archivo debe ser un mapa YAML")
    unknown = set(data) - set(DEFAULTS)
    if unknown:
        raise ValueError(f"ajustes: secciones desconocidas {sorted(unknown)}; válidas: {list(DEFAULTS)}")
    out = copy.deepcopy(DEFAULTS)
    for section, values in data.items():
        if values is None:
            continue
        if not isinstance(values, dict):
            raise ValueError(f"ajustes: '{section}' debe ser un mapa")
        bad = set(values) - set(DEFAULTS[section])
        if bad:
            raise ValueError(f"ajustes: opciones desconocidas en '{section}': {sorted(bad)}")
        out[section].update(values)

    i, d, r, n = out["incendios"], out["deforestacion"], out["riesgo"], out["avisar_niveles"]
    i["activar"] = _bool(i["activar"], "incendios.activar")
    i["confianza_minima"] = _choice(i["confianza_minima"], FIRMS_CONF, "incendios.confianza_minima")
    i["frp_minimo"] = float(_num(i["frp_minimo"], 0, 10000, "incendios.frp_minimo"))
    i["dias_mapa"] = _num(i["dias_mapa"], 1, 7, "incendios.dias_mapa", integer=True)
    d["activar"] = _bool(d["activar"], "deforestacion.activar")
    d["confianza_minima"] = _choice(d["confianza_minima"], GFW_CONF, "deforestacion.confianza_minima")
    d["dias_revision"] = _num(d["dias_revision"], 7, 180, "deforestacion.dias_revision", integer=True)
    r["activar"] = _bool(r["activar"], "riesgo.activar")
    r["dias_pronostico"] = _num(r["dias_pronostico"], 1, 7, "riesgo.dias_pronostico", integer=True)
    r["umbral_alto"] = float(_num(r["umbral_alto"], 1, 200, "riesgo.umbral_alto"))
    r["umbral_muy_alto"] = float(_num(r["umbral_muy_alto"], 1, 200, "riesgo.umbral_muy_alto"))
    if r["umbral_muy_alto"] <= r["umbral_alto"]:
        raise ValueError("ajustes: riesgo.umbral_muy_alto debe ser mayor que riesgo.umbral_alto")
    r["avisar_en"] = _levels(r["avisar_en"], "riesgo.avisar_en")
    for k in NIVELES:
        n[k] = _bool(n[k], f"avisar_niveles.{k}")
    return out


def load(path: Path) -> dict[str, Any] | None:
    """Lee y valida ajustes.yaml; None si el archivo no existe."""
    if not path.exists():
        return None
    with open(path, encoding="utf-8") as fh:
        try:
            data = yaml.safe_load(fh)
        except yaml.YAMLError as exc:
            raise ValueError(f"ajustes: {path.name} no es YAML válido: {exc}") from exc
    return validate(data)


def _section(node: dict[str, Any], key: str) -> dict[str, Any]:
    value = node.get(key)
    if not isinstance(value, dict):
        value = {}
        node[key] = value
    return value


def apply(raw: dict[str, Any], aj: dict[str, Any]) -> dict[str, Any]:
    """Aplica los ajustes sobre la configuración cruda (devuelve una copia).

    - activar=false en incendios/deforestación: deja de avisar ese tipo (se quitan
      las fuentes de las áreas: firms, goes y sentinel3, o gfw), pero siguen activas para el mapa.
    - confianza_minima y frp_minimo de incendios valen para FIRMS, GOES-19 y Sentinel-3.
    - riesgo: la fuente fire_weather se asigna solo a las áreas cuyo nivel está en
      riesgo.avisar_en (y a ninguna si riesgo.activar=false). El mapa de riesgo se
      calcula igualmente.
    - avisar_niveles: un nivel en false no envía mensajes (los eventos se registran
      como vistos para no enviarlos en bloque al reactivarlo).
    """
    raw = copy.deepcopy(raw)
    sources = _section(raw, "sources")
    i, d, r = aj["incendios"], aj["deforestacion"], aj["riesgo"]

    firms = _section(sources, "firms")
    firms["min_confidence"] = i["confianza_minima"]
    firms["min_frp"] = i["frp_minimo"]
    _section(raw, "dashboard")["fire_days"] = i["dias_mapa"]
    goes = _section(sources, "goes")
    goes["min_confidence"] = i["confianza_minima"]
    goes["min_frp"] = i["frp_minimo"]
    s3 = _section(sources, "sentinel3")
    s3["min_confidence"] = i["confianza_minima"]
    s3["min_frp"] = i["frp_minimo"]

    gfw = _section(sources, "gfw")
    gfw["lookback_days"] = d["dias_revision"]
    datasets = gfw.get("datasets") or [{"id": "gfw_integrated_alerts"}, {"id": "umd_glad_dist_alerts"}]
    gfw["datasets"] = [
        dict(ds, min_confidence=d["confianza_minima"]) if isinstance(ds, dict)
        else {"id": str(ds), "min_confidence": d["confianza_minima"]}
        for ds in datasets
    ]

    fw = _section(sources, "fire_weather")
    fw["forecast_days"] = r["dias_pronostico"]
    fw["levels"] = {"alto": r["umbral_alto"], "muy alto": r["umbral_muy_alto"]}

    for area in raw.get("areas") or []:
        if not isinstance(area, dict):
            continue
        srcs = [str(s) for s in area["sources"]] if area.get("sources") is not None else list(SOURCES)
        if not i["activar"]:
            srcs = [x for x in srcs if x not in ("firms", "goes", "sentinel3")]
        if not d["activar"] and "gfw" in srcs:
            srcs.remove("gfw")
        level = str(area.get("level") or "").strip().upper()
        if level in NIVELES:
            want_risk = r["activar"] and level in r["avisar_en"]
            if want_risk and "fire_weather" not in srcs:
                srcs.append("fire_weather")
            if not aj["avisar_niveles"][level]:
                area["notify"] = False
        else:
            want_risk = r["activar"] and "fire_weather" in srcs
        if not want_risk and "fire_weather" in srcs:
            srcs.remove("fire_weather")
        area["sources"] = srcs
    return raw


def to_yaml(aj: dict[str, Any]) -> str:
    """Serializa con comentarios. site/app.js genera exactamente el mismo formato."""
    i, d, r, n = aj["incendios"], aj["deforestacion"], aj["riesgo"], aj["avisar_niveles"]

    def b(v: bool) -> str:
        return "true" if v else "false"

    def num(v: float) -> str:
        return str(int(v)) if float(v).is_integer() else repr(float(v))

    avisar_en = "[" + ", ".join(r["avisar_en"]) + "]"
    return (
        "# Ajustes sencillos de ForestAlert. Se pueden editar aquí o desde la página web.\n"
        "# La configuración técnica (áreas, capas, canales) está en config.yaml.\n"
        "\n"
        "incendios:  # NASA FIRMS, NOAA GOES-19 y Sentinel-3 (si está activado)\n"
        f"  activar: {b(i['activar'])}  # false = no avisar incendios (el mapa los sigue mostrando)\n"
        f"  confianza_minima: {i['confianza_minima']}  # low | nominal | high\n"
        f"  frp_minimo: {num(i['frp_minimo'])}  # potencia radiativa mínima en MW (0 = sin filtro)\n"
        f"  dias_mapa: {i['dias_mapa']}  # días de detecciones en el mapa (1-7)\n"
        "\n"
        "deforestacion:  # Global Forest Watch (requiere GFW_API_KEY)\n"
        f"  activar: {b(d['activar'])}\n"
        f"  confianza_minima: {d['confianza_minima']}  # nominal | high | highest\n"
        f"  dias_revision: {d['dias_revision']}  # ventana de búsqueda de alertas (7-180 días)\n"
        "\n"
        "riesgo:  # pronóstico meteorológico de riesgo de incendio (índice de Fosberg, Open-Meteo)\n"
        f"  activar: {b(r['activar'])}\n"
        f"  dias_pronostico: {r['dias_pronostico']}  # días hacia adelante que se vigilan (1-7)\n"
        f"  umbral_alto: {num(r['umbral_alto'])}  # FFWI desde el que el riesgo es ALTO\n"
        f"  umbral_muy_alto: {num(r['umbral_muy_alto'])}  # FFWI desde el que es MUY ALTO\n"
        f"  avisar_en: {avisar_en}  # niveles que reciben avisos de riesgo\n"
        "\n"
        "avisar_niveles:  # enviar mensajes de cada nivel (el mapa los muestra siempre)\n"
        f"  PRIORITARIA: {b(n['PRIORITARIA'])}\n"
        f"  INTERMEDIA: {b(n['INTERMEDIA'])}\n"
        f"  BAJA: {b(n['BAJA'])}\n"
    )
