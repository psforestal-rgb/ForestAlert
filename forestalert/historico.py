"""Carga histórica de alertas de deforestación del área prioritaria al listado de verificación.

El listado (requerimientos.py) solo recibe lo que publica cada ejecución, y GFW se consulta con
una ventana de `lookback_days` días (45 por omisión). Esta carga, que se hace una vez, pide a
Global Forest Watch las alertas del área prioritaria desde una fecha anterior hasta el comienzo
de esa ventana, con los mismos conjuntos y la misma confianza mínima de config.yaml / ajustes.yaml,
y las suma al listado como requerimientos «históricos» (requerimientos.update_historico).

- Solo están las alertas que GFW conserva: las de confianza baja que nunca se confirmaron se
  borran de sus datos, y aquí además se filtra por la confianza mínima de la configuración.
- No se cruzan con focos de calor previos (el historial de focos guarda 90 días).
- Consulta por tramos de días con una pausa entre tramos, para no apurar la API de GFW.

Uso (en el workflow «Carga histórica», con GFW_API_KEY):
    python -m forestalert.historico --dir registro/ --desde 2026-05-01 [--simular]
`--hasta` por omisión es el primer día de la ventana actual de GFW (hoy menos lookback_days):
desde ahí en adelante se encargan las ejecuciones normales.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable

from . import requerimientos as rq
from . import superficie
from .config import Config, load_config
from .geo import Area
from .http import Http
from .models import Event
from .protected import ProtectedAreas
from .sources.gfw import DATASET_LABELS, GfwSource

log = logging.getLogger(__name__)

STEP_DAYS = 15  # tramo de cada consulta a GFW (se parte solo si la respuesta es demasiado grande)
PAUSE_S = 1.0   # pausa entre tramos


def priority_areas(cfg: Config) -> list[Area]:
    return [a for a in cfg.areas if str(a.level or "").upper() == rq.NIVEL]


def window_start(cfg: Config, today: date) -> date:
    """Primer día de la ventana de GFW de las ejecuciones normales (hoy menos lookback_days)."""
    lookback = int(cfg.section("sources", "gfw").get("lookback_days", 45))
    return today - timedelta(days=max(1, lookback))


def events_to_data(areas: list[Area], events: Iterable[tuple[Area, Event]], dataset_ids: list[str]) -> dict[str, Any]:
    """Eventos de GFW -> dict con la forma de alertas.json (como DashboardBuilder._defo_payload).

    Mismo redondeo, fecha y nombre de fuente que el mapa: las claves de requerimientos.py coinciden
    con las que generan las ejecuciones normales y no se cuenta dos veces un píxel.
    """
    puntos = []
    seen: set[str] = set()
    for area, e in events:
        if e.key in seen:
            continue
        seen.add(e.key)
        puntos.append({
            "lat": round(e.lat, 5),
            "lon": round(e.lon, 5),
            "fecha": e.when.date().isoformat() if e.when else None,
            "conf": e.confidence,
            "fuente": e.attrs.get("label", e.source),
            "area": area.id,
        })
    return {
        "areas": [{"id": a.id, "nombre": a.name, "nivel": a.level, "prioridad": a.priority} for a in areas],
        "deforestacion": {
            "zonas": [],
            "puntos": puntos,
            "pixel_m": superficie.pixel_m_de_datasets(dataset_ids, DATASET_LABELS),
        },
    }


def fetch(gfw: GfwSource, areas: list[Area], since: date, until: date) -> tuple[dict[str, Any], list[str], dict[str, Any]]:
    events: list[tuple[Area, Event]] = []
    errors: list[str] = []
    cobertura: dict[str, Any] = {}
    for area in areas:
        evs, errs, cob = gfw.fetch_range(area, since, until, STEP_DAYS, PAUSE_S)
        events.extend((area, e) for e in evs)
        errors.extend(errs)
        for ds, info in cob.items():
            cobertura[f"{area.id}:{ds}" if len(areas) > 1 else ds] = info
    data = events_to_data(areas, events, [d["id"] for d in gfw.datasets])
    # Píxeles por conjunto tras filtrar por confianza y por el área exacta.
    por_fuente: dict[str, int] = {}
    for p in data["deforestacion"]["puntos"]:
        por_fuente[p["fuente"]] = por_fuente.get(p["fuente"], 0) + 1
    for ds in gfw.datasets:
        info = cobertura.get(ds["id"])
        if isinstance(info, dict):
            info["pixeles_area_confianza"] = por_fuente.get(DATASET_LABELS.get(ds["id"], ds["id"]), 0)
            info["confianza_minima"] = ds["min_confidence"]
    return data, errors, cobertura


def add_asp(state: dict[str, Any], ids: Iterable[str], protected: ProtectedAreas | None) -> None:
    """Área silvestre protegida (o la más cercana) de los requerimientos nuevos, en su centro."""
    if protected is None:
        return
    wanted = set(ids)
    for r in state.get("requerimientos") or []:
        if r.get("id") in wanted and not r.get("asp"):
            try:
                r["asp"] = protected.describe(float(r["lat"]), float(r["lon"]))
            except Exception as exc:  # noqa: BLE001 - es solo una referencia
                log.warning("ASP de %s: %s", r.get("id"), exc)


def run(
    cfg: Config,
    directory: Path,
    desde: str,
    hasta: str | None,
    simular: bool,
    gfw: GfwSource | None = None,
    now: datetime | None = None,
    datos: Path | None = None,
) -> dict[str, Any]:
    """Consulta GFW (o lee `datos`, si existe: lo guardado por un intento anterior) y suma al listado.

    Con `datos`, lo consultado se guarda ahí: si el envío a la rama choca con otra ejecución, el
    script vuelve a aplicar la carga sobre el listado nuevo sin repetir las consultas.
    """
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    since = date.fromisoformat(desde)
    until = date.fromisoformat(hasta) if hasta else window_start(cfg, now.date())
    if until <= since:
        raise ValueError(f"no hay nada que cargar: {since} no es anterior a {until} (comienzo de la ventana de GFW)")
    areas = priority_areas(cfg)
    if not areas:
        raise ValueError(f"config.yaml no tiene áreas de nivel {rq.NIVEL}")
    cached = rq._read_json(datos) if datos is not None else None
    if isinstance(cached, dict) and cached.get("desde") == since.isoformat() and cached.get("hasta") == until.isoformat():
        data, cobertura = cached["data"], cached["cobertura"]
    else:
        if gfw is None:
            gfw = GfwSource(cfg.section("sources", "gfw"), Http())
        data, errors, cobertura = fetch(gfw, areas, since, until)
        if errors:
            # Un tramo que falla dejaría un hueco que luego no se vuelve a pedir: no se guarda nada.
            raise RuntimeError("GFW no respondió todos los tramos: " + " | ".join(errors[:5]))
        if datos is not None:
            rq._write_json(datos, {"desde": since.isoformat(), "hasta": until.isoformat(), "data": data, "cobertura": cobertura})
    state = rq._read_json(directory / rq.ARCHIVO)
    vistos = rq._read_json(directory / rq.ARCHIVO_VISTOS)
    if state is not None and not isinstance(state, dict):
        raise ValueError(f"{directory / rq.ARCHIVO} no tiene el formato esperado")
    new_state, new_vistos, resumen = rq.update_historico(
        state, vistos, data, since.isoformat(), until.isoformat(), now,
        detalle={"cobertura": cobertura},
    )
    pa_cfg = cfg.section("protected_areas")
    protected = ProtectedAreas.from_config(pa_cfg, cfg.base_dir) if pa_cfg.get("layers") else None
    add_asp(new_state, resumen["ids"], protected)
    resumen["cobertura"] = cobertura
    resumen["simulacion"] = simular
    if not simular:
        rq._write_json(directory / rq.ARCHIVO, new_state)
        rq._write_json(directory / rq.ARCHIVO_VISTOS, new_vistos)
    return resumen


def format_summary(r: dict[str, Any]) -> str:
    lines = [
        f"### Carga histórica del listado de verificación{' (simulación: no se guardó nada)' if r.get('simulacion') else ''}",
        f"Periodo: {r['desde']} a {r['hasta']} (sin incluir {r['hasta']}).",
        "",
        "| Conjunto | Filas de GFW | Primera fecha | Última fecha | Píxeles en el área con la confianza mínima |",
        "|---|---|---|---|---|",
    ]
    for ds, c in (r.get("cobertura") or {}).items():
        lines.append(f"| {ds} | {c.get('filas')} | {c.get('desde') or '—'} | {c.get('hasta') or '—'} | {c.get('pixeles_area_confianza', '—')} |")
    lines += [
        "",
        f"- Detecciones del periodo: {r['detecciones_periodo']} (ya contadas antes: {r['ya_contadas']}; en cargas históricas previas: {r['en_cargas_previas']}).",
        f"- Detecciones sumadas: {r['detecciones']}.",
        f"- Requerimientos nuevos (históricos): {r['nuevos']}"
        + (f", de {r['ids'][0]} a {r['ids'][-1]}" if r["ids"] else "")
        + f"; superficie {r['area_ha_nuevos']} ha{' (mínima)' if r.get('area_minima') else ''}.",
        f"- Requerimientos existentes ampliados: {', '.join(r['ampliados']) or 'ninguno'}.",
    ]
    if r.get("por_mes"):
        lines += ["", "| Mes (primera detección) | Requerimientos | Píxeles | Hectáreas |", "|---|---|---|---|"]
        for mes, m in r["por_mes"].items():
            lines.append(f"| {mes} | {m['requerimientos']} | {m['pixeles']} | {m['area_ha']:.2f} |")
    return "\n".join(lines) + "\n"


def main(argv: Iterable[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default="config.yaml")
    ap.add_argument("--dir", type=Path, required=True, help="carpeta de la rama de requerimientos")
    ap.add_argument("--desde", required=True, help="primer día (AAAA-MM-DD)")
    ap.add_argument("--hasta", default=None, help="día siguiente al último (por omisión, comienzo de la ventana de GFW)")
    ap.add_argument("--simular", action="store_true", help="calcular y resumir sin guardar")
    ap.add_argument("--resumen", type=Path, default=None, help="guardar el resumen en JSON")
    ap.add_argument("--datos", type=Path, default=None, help="guardar (o reutilizar) lo consultado a GFW")
    args = ap.parse_args(list(argv) if argv is not None else None)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    try:
        cfg = load_config(args.config)
        r = run(cfg, args.dir, args.desde, args.hasta, args.simular, datos=args.datos)
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        print(f"Carga histórica: {exc}", file=sys.stderr)
        return 1
    print(format_summary(r))
    if args.resumen:
        args.resumen.write_text(json.dumps(r, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
