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
  dos veces en la ejecución siguiente; se olvidan las de más de VISTOS_DIAS días. Por eso una
  ejecución normal no suma detecciones de más de VISTOS_DIAS días: ya no se puede saber si se
  contaron (VISTOS_DIAS es mayor que la ventana más larga de GFW que admite ajustes.yaml).
- Carga histórica (update_historico, forestalert/historico.py): suma una sola vez las alertas
  de deforestación de un periodo anterior a la ventana de GFW. Los requerimientos que abre llevan
  «historica»: true, y la página no los cuenta entre las Pendientes hasta que alguien registra
  algo en ellos (pestaña Verificar, filtro «Históricas»). Si una ejecución normal les suma una
  detección, dejan de ser históricos. Cada carga queda en «cargas_historicas» (desde, hasta) y
  no se vuelve a sumar ese periodo, aunque sus claves ya no estén en `vistos`. Las detecciones
  históricas que caen junto a un requerimiento existente (misma regla de distancia y ventana)
  se suman a él sin cambiar su «actualizado», para no reabrir una verificación cerrada.
- Deforestación: cada requerimiento guarda sus píxeles («pixeles»: índices de fila y columna en
  la cuadrícula de 10 m o de 30 m de GFW) y su superficie aproximada («area_ha», sin contar dos
  veces el terreno que marcan las dos fuentes; ver superficie.py). Los requerimientos anteriores
  a este cálculo la obtienen de sus «puntos». «area_minima» indica que faltan píxeles (más de
  MAX_PIXELES, o puntos sin cuadrícula reconocible): la superficie real es al menos esa.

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

from . import superficie as sup
from .crtm05 import to_crtm05

VERSION = 1
NIVEL = "PRIORITARIA"
RADIO_KM = 2.0  # igual que cluster_km de config.yaml: el mismo criterio que agrupa focos en el mapa
VENTANA_HORAS_INCENDIO = 48
VENTANA_DIAS_DEFORESTACION = 30
# Más que la ventana más larga de GFW que admite ajustes.yaml (dias_revision: hasta 180) y que la
# del mapa de incendios: toda detección que una ejecución puede volver a ver sigue en `vistos`.
VISTOS_DIAS = 190
MAX_PUNTOS = 200  # posiciones distintas guardadas por requerimiento (para el mapa y la agrupación)
MAX_PIXELES = 20000  # píxeles guardados por requerimiento de deforestación (para su superficie)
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
    pixel_m = de.get("pixel_m") if isinstance(de.get("pixel_m"), dict) else None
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
            "metros": sup.metros_del_punto(lat, lon, p.get("fuente"), pixel_m),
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
    if d["tipo"] == "deforestacion":
        _add_pixel(req, d["lat"], d["lon"], d.get("metros"))
    try:
        e, n = to_crtm05(req["lat"], req["lon"])
        req["crtm05"] = [round(e), round(n)]
    except Exception:  # noqa: BLE001 - la coordenada CRTM05 es solo referencia
        req["crtm05"] = None


# ------------------------------------------------------------------- superficie
def _add_pixel(req: dict[str, Any], lat: float, lon: float, metros: int | None) -> None:
    """Suma el píxel de una detección de deforestación a req["pixeles"] (sin repetir)."""
    if metros not in sup.GRADOS:
        req["area_minima"] = True
        return
    pix = req.setdefault("pixeles", {})
    # Índice temporal para no buscar en las listas (se quita antes de guardar: _drop_index).
    seen = req.get("_pixset")
    if seen is None:
        seen = {(k, int(ij[0]), int(ij[1])) for k, lista in pix.items() for ij in lista or [] if len(ij) >= 2}
        req["_pixset"] = seen
    i, j = sup.pixel(lat, lon, metros)
    key = (str(metros), i, j)
    if key in seen:
        return
    if len(seen) >= MAX_PIXELES:
        req["area_minima"] = True
        return
    seen.add(key)
    pix.setdefault(str(metros), []).append([i, j])


def _backfill_pixels(req: dict[str, Any]) -> bool:
    """Requerimiento de deforestación anterior al cálculo de superficie: píxeles desde sus puntos.

    La cuadrícula de cada punto se reconoce por su coordenada (superficie.inferir_metros). Si el
    requerimiento contó más detecciones que puntos guardados, la superficie queda como mínima.
    Devuelve True si cambió algo.
    """
    if req.get("tipo") != "deforestacion" or isinstance(req.get("pixeles"), dict):
        return False
    req["pixeles"] = {}
    pts = [q for q in req.get("puntos") or [] if isinstance(q, (list, tuple)) and len(q) >= 2]
    for q in pts:
        lat, lon = _num(q[0]), _num(q[1])
        if lat is None or lon is None:
            req["area_minima"] = True
            continue
        _add_pixel(req, lat, lon, sup.inferir_metros(lat, lon))
    if int(req.get("n") or 0) > len(pts):
        req["area_minima"] = True
    return True


def _set_area(req: dict[str, Any]) -> None:
    pix = req.get("pixeles") or {}
    cells = []
    for key, lista in pix.items():
        try:
            m = int(key)
        except (TypeError, ValueError):
            continue
        for ij in lista or []:
            if isinstance(ij, (list, tuple)) and len(ij) >= 2:
                cells.append((m, int(ij[0]), int(ij[1])))
    for key in list(pix):
        pix[key] = sorted(pix[key])
    req["area_ha"] = round(sup.superficie(cells)["ha"], 4)


def _prepare(state: dict[str, Any] | None, vistos: dict[str, Any] | None):
    state = json.loads(json.dumps(state)) if isinstance(state, dict) else {}
    seen = dict((vistos or {}).get("claves") or {}) if isinstance(vistos, dict) else {}
    state.setdefault("version", VERSION)
    reqs: list[dict[str, Any]] = [r for r in state.get("requerimientos") or [] if isinstance(r, dict) and r.get("id")]
    # Antes de sumar detecciones: los requerimientos de deforestación sin píxeles (anteriores al
    # cálculo de superficie) los toman de sus puntos.
    rellenados = {r["id"] for r in reqs if _backfill_pixels(r)}
    return state, seen, reqs, rellenados


def _merge(
    state: dict[str, Any],
    seen: dict[str, Any],
    reqs: list[dict[str, Any]],
    dets: Iterable[dict[str, Any]],
    now: datetime,
    historica: bool,
) -> tuple[set[str], set[str], int]:
    """Suma las detecciones (ya filtradas) a los requerimientos. Devuelve (nuevos, tocados, n)."""
    nuevos: set[str] = set()
    tocados: set[str] = set()
    count = 0
    for d in dets:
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
            if historica:
                req["historica"] = True
                req["actualizado"] = _iso(now)
            reqs.append(req)
            nuevos.add(req["id"])
        _add(req, d)
        if historica:
            # Píxeles viejos: no son detecciones nuevas, no reabren una verificación cerrada.
            req["n_historico"] = int(req.get("n_historico") or 0) + 1
        else:
            req["actualizado"] = _iso(now)
            # Una detección de una ejecución normal: hay actividad reciente, deja de ser histórico.
            req.pop("historica", None)
        tocados.add(req["id"])
        seen[d["clave"]] = req["id"]
        count += 1
    return nuevos, tocados, count


def _finish(
    state: dict[str, Any],
    seen: dict[str, Any],
    reqs: list[dict[str, Any]],
    rellenados: set[str],
    tocados: set[str],
    names: dict[str, str],
    count: int,
    now: datetime,
) -> tuple[dict[str, Any], dict[str, Any]]:
    for req in reqs:
        if req.get("tipo") == "deforestacion" and (req["id"] in rellenados or req["id"] in tocados or "area_ha" not in req):
            _set_area(req)
        req.pop("_pixset", None)  # índice temporal de _add_pixel
    limit = now - timedelta(days=VISTOS_DIAS)
    seen = {k: v for k, v in seen.items() if (_clave_fecha(k) or now) >= limit}
    state["requerimientos"] = reqs
    state["areas"] = names
    state["radio_km"] = RADIO_KM
    if count or "actualizado" not in state:
        state["actualizado"] = _iso(now)
    return state, {"version": VERSION, "claves": dict(sorted(seen.items()))}


def _en_carga_historica(state: dict[str, Any], d: dict[str, Any]) -> bool:
    """La detección es de deforestación y su fecha cae en un periodo ya cargado como histórico."""
    if d["tipo"] != "deforestacion":
        return False
    for c in state.get("cargas_historicas") or []:
        a, b = _parse_when((c or {}).get("desde")), _parse_when((c or {}).get("hasta"))
        if a is not None and b is not None and a <= d["cuando"] < b:
            return True
    return False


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
    state, seen, reqs, rellenados = _prepare(state, vistos)
    areas = priority_areas(data)
    names = dict(state.get("areas") or {})
    names.update(areas)
    # De más de VISTOS_DIAS días ya no se sabe si se contaron (sus claves se olvidan): no se suman.
    floor = now - timedelta(days=VISTOS_DIAS)
    dets = [d for d in detections(data, areas) if d["cuando"] >= floor]
    nuevos, tocados, count = _merge(state, seen, reqs, dets, now, historica=False)
    state, new_vistos = _finish(state, seen, reqs, rellenados, tocados, names, count, now)
    resumen = {"nuevos": len(nuevos), "actualizados": len(tocados - nuevos), "detecciones": count}
    return state, new_vistos, resumen


def update_historico(
    state: dict[str, Any] | None,
    vistos: dict[str, Any] | None,
    data: dict[str, Any],
    desde: str,
    hasta: str,
    now: datetime | None = None,
    detalle: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Carga histórica: suma una vez las alertas de deforestación con fecha en [desde, hasta).

    `data` tiene la forma de alertas.json (solo «areas» y «deforestacion»). Las fechas son días
    (AAAA-MM-DD; `hasta` no se incluye). Salta lo ya contado (`vistos`) y lo que cae en un periodo
    ya cargado antes. Abre requerimientos con «historica»: true; lo que cae junto a uno existente
    se le suma sin tocar su «actualizado». Registra la carga en «cargas_historicas» (con
    `detalle`, p. ej. la cobertura por conjunto). Devuelve (listado, vistos, resumen).
    """
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    a, b = _parse_when(desde), _parse_when(hasta)
    if a is None or b is None or len(str(desde)) != 10 or len(str(hasta)) != 10:
        raise ValueError("desde y hasta deben ser fechas AAAA-MM-DD")
    if b <= a:
        raise ValueError(f"periodo vacío: {desde} a {hasta}")
    if b > now:
        raise ValueError("la carga histórica no puede llegar al futuro")
    state, seen, reqs, rellenados = _prepare(state, vistos)
    previas = [c for c in state.get("cargas_historicas") or [] if isinstance(c, dict)]
    areas = priority_areas(data)
    names = dict(state.get("areas") or {})
    names.update(areas)
    todas = [d for d in detections(data, areas) if d["tipo"] == "deforestacion" and a <= d["cuando"] < b]
    ya_cargadas = [d for d in todas if _en_carga_historica(state, d)]
    vistas = [d for d in todas if d["clave"] in seen and not _en_carga_historica(state, d)]
    pendientes = [d for d in todas if d["clave"] not in seen and not _en_carga_historica(state, d)]
    ids_previos = {r["id"] for r in reqs}
    nuevos, tocados, count = _merge(state, seen, reqs, pendientes, now, historica=True)
    state, new_vistos = _finish(state, seen, reqs, rellenados, tocados, names, count, now)
    nuevos_reqs = [r for r in reqs if r["id"] in nuevos]
    ampliados = sorted(tocados & ids_previos)
    carga = {
        "desde": desde,
        "hasta": hasta,
        "fecha": _iso(now),
        "detecciones": count,
        "nuevos": len(nuevos),
        "ampliados": ampliados,
    }
    if detalle:
        carga.update(detalle)
    if count or not any(c.get("desde") == desde and c.get("hasta") == hasta for c in previas):
        state["cargas_historicas"] = previas + [carga]
    resumen = {
        "desde": desde,
        "hasta": hasta,
        "detecciones_periodo": len(todas),
        "ya_contadas": len(vistas),
        "en_cargas_previas": len(ya_cargadas),
        "detecciones": count,
        "nuevos": len(nuevos),
        "ampliados": ampliados,
        "ids": sorted(nuevos, key=lambda x: (len(x), x)),
        "area_ha_nuevos": round(sum(float(r.get("area_ha") or 0) for r in nuevos_reqs), 2),
        "area_minima": any(r.get("area_minima") for r in nuevos_reqs),
        "por_mes": _por_mes(nuevos_reqs),
        "primera": min((r["primera"] for r in nuevos_reqs), default=None),
        "ultima": max((r["ultima"] for r in nuevos_reqs), default=None),
    }
    return state, new_vistos, resumen


def _por_mes(reqs: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Requerimientos y hectáreas por mes de su primera detección."""
    out: dict[str, dict[str, Any]] = {}
    for r in reqs:
        mes = str(r.get("primera") or "")[:7] or "?"
        m = out.setdefault(mes, {"requerimientos": 0, "area_ha": 0.0, "pixeles": 0})
        m["requerimientos"] += 1
        m["area_ha"] = round(m["area_ha"] + float(r.get("area_ha") or 0), 4)
        m["pixeles"] += int(r.get("n") or 0)
    return dict(sorted(out.items()))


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
