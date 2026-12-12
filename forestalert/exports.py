"""Descargas de los focos de calor del mapa: CSV, GeoJSON y KML.

Se generan en cada publicación, dentro del sitio, en data/descargas/:
  focos.csv      una fila por detección (UTF-8 con BOM para que Excel lea las tildes)
  focos.geojson  una entidad Point por detección (WGS 84)
  focos.kml      un Placemark por detección (Google Earth, Avenza, QGIS)
Contienen todas las detecciones del periodo del mapa, sin filtros de confianza ni
FRP (los mismos datos que dibuja la página), con nivel, área, foco y ASP.
rayos_glm_foco: destellos de GOES-19 GLM a ≤ radio_km del foco en las horas previas a su primera
detección (vacío si no hay datos de rayos); rayos_glm_cobertura: fracción de ese periodo con datos.
lluvia_imerg_mm: lluvia estimada por NASA IMERG (ejecución temprana) en la celda de 0,1° del foco en
las horas previas a su primera detección (vacío sin datos); lluvia_imerg_cobertura: fracción de ese
periodo con datos.
"""

from __future__ import annotations

import csv
import io
import json
import os
from datetime import datetime
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

CSV_FIELDS = [
    "fecha_utc", "fecha_local", "latitud", "longitud", "crtm05_este", "crtm05_norte", "producto",
    "satelite", "confianza", "frp_mw", "dia_noche", "nivel", "area", "foco", "asp_del_foco",
    "rayos_glm_foco", "rayos_glm_cobertura", "lluvia_imerg_mm", "lluvia_imerg_cobertura",
]
CONF_ES = {"low": "baja", "nominal": "nominal", "high": "alta"}


def _tz(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _local(iso: str | None, tz: ZoneInfo) -> str:
    if not iso:
        return ""
    dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    return dt.astimezone(tz).isoformat(timespec="minutes")


def rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Filas con nombres en español a partir de alertas.json (incendios)."""
    tz = _tz(str(payload.get("zona_horaria") or "UTC"))
    inc = payload.get("incendios") or {}
    focos = {f["id"]: f for f in inc.get("focos") or []}
    areas = {a["id"]: a for a in payload.get("areas") or []}
    out = []
    for p in inc.get("puntos") or []:
        f = focos.get(p.get("foco")) or {}
        a = areas.get(p.get("area")) or {}
        e, n = (p.get("crtm05") or [None, None])[:2]
        out.append({
            "fecha_utc": p.get("fecha") or "",
            "fecha_local": _local(p.get("fecha"), tz),
            "latitud": p.get("lat"),
            "longitud": p.get("lon"),
            "crtm05_este": e,
            "crtm05_norte": n,
            "producto": p.get("producto") or "",
            "satelite": p.get("satelite") or "",
            "confianza": CONF_ES.get(p.get("conf"), p.get("conf") or ""),
            "frp_mw": p.get("frp"),
            "dia_noche": {"D": "día", "N": "noche"}.get(p.get("dn"), p.get("dn") or ""),
            "nivel": a.get("nivel") or "",
            "area": a.get("nombre") or p.get("area") or "",
            "foco": p.get("foco"),
            "asp_del_foco": f.get("asp") or "",
            "rayos_glm_foco": (f.get("rayos") or {}).get("n"),
            "rayos_glm_cobertura": (f.get("rayos") or {}).get("cobertura"),
            "lluvia_imerg_mm": (f.get("lluvia") or {}).get("mm"),
            "lluvia_imerg_cobertura": (f.get("lluvia") or {}).get("cobertura"),
        })
    return out


def to_csv(items: list[dict[str, Any]]) -> str:
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=CSV_FIELDS, lineterminator="\r\n")
    w.writeheader()
    for r in items:
        w.writerow({k: ("" if r.get(k) is None else r.get(k)) for k in CSV_FIELDS})
    return "﻿" + buf.getvalue()


def to_geojson(items: list[dict[str, Any]], generated: str | None) -> dict[str, Any]:
    feats = []
    for r in items:
        props = {k: v for k, v in r.items() if k not in ("latitud", "longitud")}
        feats.append({
            "type": "Feature",
            "properties": props,
            "geometry": {"type": "Point", "coordinates": [r["longitud"], r["latitud"]]},
        })
    return {"type": "FeatureCollection", "name": "focos_de_calor", "generado": generated, "features": feats}


def to_kml(items: list[dict[str, Any]], generated: str | None) -> str:
    def cell(label: str, value: Any) -> str:
        return f"<tr><td>{escape(label)}</td><td>{escape('' if value is None else str(value))}</td></tr>"

    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>',
        f"<name>Focos de calor · ForestAlert · {escape(generated or '')}</name>",
        '<Style id="foco"><IconStyle><color>ff0c59e8</color><scale>0.9</scale>'
        "<Icon><href>https://maps.google.com/mapfiles/kml/shapes/firedept.png</href></Icon></IconStyle></Style>",
    ]
    for r in items:
        desc = "<table>" + "".join(cell(k, r.get(k)) for k in CSV_FIELDS) + "</table>"
        name = f"{r['fecha_local'] or r['fecha_utc']} · {r['producto']}"
        parts.append(
            "<Placemark>"
            f"<name>{escape(name)}</name>"
            "<styleUrl>#foco</styleUrl>"
            f"<description><![CDATA[{desc}]]></description>"
            f"<Point><coordinates>{r['longitud']},{r['latitud']},0</coordinates></Point>"
            "</Placemark>"
        )
    parts.append("</Document></kml>")
    return "\n".join(parts) + "\n"


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def write_downloads(payload: dict[str, Any], out_dir: Path) -> dict[str, Any]:
    """Escribe las tres descargas y devuelve la entrada para alertas.json."""
    items = rows(payload)
    gen = payload.get("generado")
    base = out_dir / "data" / "descargas"
    _write_text(base / "focos.csv", to_csv(items))
    _write_text(base / "focos.geojson", json.dumps(to_geojson(items, gen), ensure_ascii=False, separators=(",", ":")))
    _write_text(base / "focos.kml", to_kml(items, gen))
    return {
        "focos": len(items),
        "archivos": {"csv": "data/descargas/focos.csv", "geojson": "data/descargas/focos.geojson",
                     "kml": "data/descargas/focos.kml"},
    }
