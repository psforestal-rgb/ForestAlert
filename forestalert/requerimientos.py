"""Listado de requerimientos de verificación de alertas del área prioritaria.

Cada foco de calor o píxel de deforestación que cae dentro de un área de nivel PRIORITARIA
entra a un listado persistente de «requerimientos de verificación». El listado vive en la
rama `requerimientos` del propio repositorio (ver el job «verificacion» de
.github/workflows/forestalert.yml) y lo lee la página del mapa (pestaña Verificar).

Este módulo solo agrupa detecciones en requerimientos, con datos de las alertas públicas.
El estado de cada verificación (Pendiente, En verificación, Cerrada, resultado, método,
notas, responsable y foto) lo escribe la página en un repositorio PRIVADO aparte
(verificaciones.json y fotos/), con el token de GitHub del usuario; nunca en este.

Reglas:
- Un requerimiento nunca se borra, aunque sus detecciones salgan de la ventana del mapa.
- Una detección nueva se suma a un requerimiento del mismo tipo si está a menos de
  RADIO_KM de alguno de sus puntos y dentro de la ventana de tiempo del tipo
  (VENTANA_HORAS_INCENDIO desde su última detección; VENTANA_DIAS_DEFORESTACION para
  deforestación, que GFW publica con retraso). Si no, abre un requerimiento nuevo.
- `vistos` (archivo aparte) guarda la clave de cada detección ya contada, para no contarla
  dos veces en la ejecución siguiente; se olvidan las de más de VISTOS_DIAS días.

Solo usa la biblioteca estándar: el job lo ejecuta sin instalar dependencias.

Uso: python -m forestalert.requerimientos --alertas _site/data/alertas.json --dir registro/
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable

from .crtm05 import to_crtm05

VERSION = 1
NIVEL = "PRIORITARIA"
RADIO_KM = 2.0  # igual que cluster_km de config.yaml: el mismo criterio que agrupa focos en el mapa
VENTANA_HORAS_INCENDIO = 48
VENTANA_DIAS_DEFORESTACION = 30
VISTOS_DIAS = 120  # más que la ventana de GFW (45 días) y que la del mapa de incendios
MAX_PUNTOS = 200  # posiciones distintas guardadas por requerimiento (para el mapa y la agrupación)
ARCHIVO = "requerimientos.json"
ARCHIVO_VISTOS = "vistos.json"
PREFIJO = {"incendio": "F", "deforestacion": "D"}


# ---------------------------------------------------------------------------- utilidades
def _parse_when(value: Any) -> datetime | None:
    """ISO con hora (incendios) o fecha sola (deforestación) -> datetime en UTC."""
    if not isinstance(value, str) or not value:
        return None
    text = value.strip()
    try:
        if len(text) == 10:
            return datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def _num(value: Any) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def decode_rows(block: Any) -> list[dict[str, Any]]:
    """Filas compactas de deforestación (dashboard.encode_rows) -> lista de objetos.

    Copia de dashboard.decode_rows para no importar el módulo del mapa (y sus dependencias).
    """
    if not isinstance(block, dict) or not isinstance(block.get("campos"), list):
        return []
    fields = block["campos"]
    values = block.get("valores") or {}
    out = []
    for row in block.get("filas") or []:
        out.append({k: (values[k][v] if k in values and v is not None else v) for k, v in zip(fields, row)})
    return out


def priority_areas(data: dict[str, Any]) -> dict[str, str]:
    """{id: nombre} de las áreas de nivel PRIORITARIA del alertas.json publicado."""
    out = {}
    for a in data.get("areas") or []:
        if isinstance(a, dict) and str(a.get("nivel") or "").upper() == NIVEL and a.get("id"):
            out[str(a["id"])] = str(a.get("nombre") or a["id"])
    return out


# ------------------------------------------------------------------------ detecciones
def detections(data: dict[str, Any], areas: dict[str, str]) -> list[dict[str, Any]]:
    """Detecciones del área prioritaria, en orden cronológico, normalizadas.

    Cada una: tipo, clave (única y estable), lat, lon, cuando (datetime), area, fuente,
    conf, frp, fuego (cruce con focos previos), asp, crtm05 (del foco o zona del mapa).
    """
    out: list[dict[str, Any]] = []
    inc = data.get("incendios") if isinstance(data.get("incendios"), dict) else {}
    focos = {f.get("id"): f for f in inc.get("focos") or [] if isinstance(f, dict)}
    for p in inc.get("puntos") or []:
        if not isinstance(p, dict) or p.get("area") not in areas:
            continue
        lat, lon, when = _num(p.get("lat")), _num(p.get("lon")), _parse_when(p.get("fecha"))
        if lat is None or lon is None or when is None:
            continue
        prod = str(p.get("producto") or "?")
        foco = focos.get(p.get("foco")) or {}
        out.append({
            "tipo": "incendio",
            "clave": f"I|{prod}|{p.get('fecha')}|{lat:.4f}|{lon:.4f}",
            "lat": lat, "lon": lon, "cuando": when, "area": p["area"],
            "fuente": prod, "conf": p.get("conf"), "frp": _num(p.get("frp")),
            "fuego": None, "asp": foco.get("asp"),
        })
    de = data.get("deforestacion") if isinstance(data.get("deforestacion"), dict) else {}
    puntos = de.get("puntos") or []
    if not puntos and isinstance(de.get("filas"), dict):
        puntos = decode_rows(de.get("filas"))
    zonas = {z.get("id"): z for z in de.get("zonas") or [] if isinstance(z, dict)}
    for p in puntos:
        if not isinstance(p, dict) or p.get("area") not in areas:
            continue
        lat, lon, when = _num(p.get("lat")), _num(p.get("lon")), _parse_when(p.get("fecha"))
        if lat is None or lon is None or when is None:
            continue
        src = str(p.get("fuente") or "?")
        zona = zonas.get(p.get("zona")) or {}
        out.append({
            "tipo": "deforestacion",
            "clave": f"D|{src}|{p.get('fecha')}|{lat:.4f}|{lon:.4f}",
            "lat": lat, "lon": lon, "cuando": when, "area": p["area"],
            "fuente": src, "conf": p.get("conf"), "frp": None,
            "fuego": bool(p.get("fuego")) or None, "asp": zona.get("asp"),
        })
    out.sort(key=lambda d: (d["cuando"], d["clave"]))
    return out


def _clave_fecha(clave: str) -> datetime | None:
    parts = clave.split("|")
    return _parse_when(parts[2]) if len(parts) >= 5 else None


# ------------------------------------------------------------------------ agrupación
def _window(tipo: str) -> timedelta:
    if tipo == "incendio":
        return timedelta(hours=VENTANA_HORAS_INCENDIO)
    return timedelta(days=VENTANA_DIAS_DEFORESTACION)


def _matches(req: dict[str, Any], d: dict[str, Any]) -> bool:
    if req.get("tipo") != d["tipo"]:
        return False
    first, last = _parse_when(req.get("primera")), _parse_when(req.get("ultima"))
    if first is None or last is None:
        return False
    win = _window(d["tipo"])
    if not (first - win <= d["cuando"] <= last + win):
        return False
    pts = req.get("puntos") or []
    near = any(_km(d["lat"], d["lon"], q[0], q[1]) <= RADIO_KM for q in pts if len(q) >= 2)
    return near or _km(d["lat"], d["lon"], req["lat"], req["lon"]) <= RADIO_KM


def _new_id(state: dict[str, Any], tipo: str, when: datetime) -> str:
    key = f"{PREFIJO[tipo]}-{when.year}"
    counters = state.setdefault("contadores", {})
    counters[key] = int(counters.get(key) or 0) + 1
    return f"{key}-{counters[key]:04d}"


def _add(req: dict[str, Any], d: dict[str, Any]) -> None:
    when = d["cuando"]
    first, last = _parse_when(req.get("primera")), _parse_when(req.get("ultima"))
    if first is None or when < first:
        req["primera"] = _iso(when)
    if last is None or when > last:
        req["ultima"] = _iso(when)
    req["n"] = int(req.get("n") or 0) + 1
    fuentes = set(req.get("fuentes") or [])
    fuentes.add(d["fuente"])
    req["fuentes"] = sorted(fuentes)
    if d["conf"] not in (None, ""):
        conf = set(str(c) for c in req.get("conf") or [])
        conf.add(str(d["conf"]))
        req["conf"] = sorted(conf)
    if d["frp"] is not None and (req.get("frp_max") is None or d["frp"] > req["frp_max"]):
        req["frp_max"] = round(d["frp"], 1)
    if d["fuego"]:
        req["fuego"] = True
    if d["asp"] and not req.get("asp"):
        req["asp"] = d["asp"]
    pos = [round(d["lat"], 5), round(d["lon"], 5)]
    pts = req.setdefault("puntos", [])
    if pos not in pts and len(pts) < MAX_PUNTOS:
        pts.append(pos)
    if pts:
        req["lat"] = round(sum(q[0] for q in pts) / len(pts), 5)
        req["lon"] = round(sum(q[1] for q in pts) / len(pts), 5)
    try:
        e, n = to_crtm05(req["lat"], req["lon"])
        req["crtm05"] = [round(e), round(n)]
    except Exception:  # noqa: BLE001 - la coordenada CRTM05 es solo referencia
        req["crtm05"] = None


def update(
    state: dict[str, Any] | None,
    vistos: dict[str, Any] | None,
    data: dict[str, Any],
    now: datetime | None = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, int]]:
    """Suma las detecciones nuevas del área prioritaria al listado.

    Devuelve (listado, vistos, resumen) con resumen = {"nuevos": n, "actualizados": n,
    "detecciones": n}. No modifica los diccionarios de entrada.
    """
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    state = json.loads(json.dumps(state)) if isinstance(state, dict) else {}
    seen = dict((vistos or {}).get("claves") or {}) if isinstance(vistos, dict) else {}
    state.setdefault("version", VERSION)
    reqs: list[dict[str, Any]] = [r for r in state.get("requerimientos") or [] if isinstance(r, dict) and r.get("id")]
    areas = priority_areas(data)
    names = dict(state.get("areas") or {})
    names.update(areas)
    nuevos: set[str] = set()
    tocados: set[str] = set()
    count = 0
    for d in detections(data, areas):
        if d["clave"] in seen:
            continue
        # El requerimiento compatible más reciente (por su última detección).
        cands = [r for r in reqs if _matches(r, d)]
        if cands:
            req = max(cands, key=lambda r: r.get("ultima") or "")
        else:
            req = {
                "id": _new_id(state, d["tipo"], d["cuando"]),
                "tipo": d["tipo"],
                "area": d["area"],
                "lat": round(d["lat"], 5),
                "lon": round(d["lon"], 5),
                "primera": None,
                "ultima": None,
                "n": 0,
                "fuentes": [],
                "conf": [],
                "puntos": [],
                "creado": _iso(now),
            }
            if d["tipo"] == "incendio":
                req["frp_max"] = None
            reqs.append(req)
            nuevos.add(req["id"])
        _add(req, d)
        req["actualizado"] = _iso(now)
        tocados.add(req["id"])
        seen[d["clave"]] = req["id"]
        count += 1
    limit = now - timedelta(days=VISTOS_DIAS)
    seen = {k: v for k, v in seen.items() if (_clave_fecha(k) or now) >= limit}
    state["requerimientos"] = reqs
    state["areas"] = names
    state["radio_km"] = RADIO_KM
    if count or "actualizado" not in state:
        state["actualizado"] = _iso(now)
    resumen = {"nuevos": len(nuevos), "actualizados": len(tocados - nuevos), "detecciones": count}
    return state, {"version": VERSION, "claves": dict(sorted(seen.items()))}, resumen


# ---------------------------------------------------------------------------- archivos
def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def run(alertas: Path, directory: Path, now: datetime | None = None) -> dict[str, int]:
    data = _read_json(alertas)
    if not isinstance(data, dict):
        raise ValueError(f"{alertas} no es un alertas.json válido")
    state = _read_json(directory / ARCHIVO)
    vistos = _read_json(directory / ARCHIVO_VISTOS)
    if state is not None and not isinstance(state, dict):
        raise ValueError(f"{directory / ARCHIVO} no tiene el formato esperado")
    new_state, new_vistos, resumen = update(state, vistos, data, now)
    if state is None or resumen["detecciones"] or new_vistos != vistos or new_state != state:
        _write_json(directory / ARCHIVO, new_state)
        _write_json(directory / ARCHIVO_VISTOS, new_vistos)
    return resumen


def main(argv: Iterable[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--alertas", type=Path, required=True, help="alertas.json generado por el mapa")
    ap.add_argument("--dir", type=Path, required=True, help="carpeta de la rama de requerimientos")
    args = ap.parse_args(list(argv) if argv is not None else None)
    try:
        r = run(args.alertas, args.dir)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"Requerimientos de verificación: {exc}", file=sys.stderr)
        return 1
    print(
        f"Requerimientos de verificación: {r['nuevos']} nuevos, {r['actualizados']} con detecciones nuevas "
        f"({r['detecciones']} detecciones del área prioritaria sin contar antes)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
