"""Descarga de datos históricos del área prioritaria (BTMM) para mapas e informes de un periodo.

Se ejecuta en GitHub Actions (flujo «Datos históricos», rama historico-datos), donde están los
secretos FIRMS_MAP_KEY y GFW_API_KEY y hay salida a internet. No cambia el mapa, el listado de
verificación ni el estado de ForestAlert: solo escribe en la carpeta de salida.

Qué guarda (todo en --salida):

- focos_firms.csv: focos de calor de NASA FIRMS dentro del rectángulo del área prioritaria (con
  un margen), de todos los sensores con datos en el periodo. Para cada sensor y día se usa la
  versión «estándar» (SP, procesada con más cuidado) si FIRMS ya la publica para ese día y, si
  no, la casi en tiempo real (NRT). Columnas originales de FIRMS más «producto» (fuente pedida).
- cobertura_firms.csv: por sensor y día, qué versión se usó (SP, NRT o ninguna) y cuántas filas.
- disponibilidad_firms.csv: respuesta original del servicio de disponibilidad de FIRMS.
- ffwi_diario.csv: FFWI de Fosberg (la misma fórmula de ForestAlert, forestalert.indices) en cada
  punto de la rejilla del área prioritaria (la misma rejilla del mapa: 5 km), por día local
  (America/Costa_Rica): máximo horario, hora del máximo, temperatura, humedad y viento de esa
  hora, y lluvia del día. Dos series:
    * «pronostico_archivado»: el archivo de pronósticos de Open-Meteo (Historical Forecast API),
      el mismo tipo de dato con el que ForestAlert calcula el FFWI cada día (best_match).
    * «reanalisis_era5»: el reanálisis ERA5 de Copernicus (Open-Meteo Historical Weather API),
      para comparar y para fechas sin pronóstico archivado.
- gfw_pixeles.json: píxeles de alerta de Global Forest Watch del área prioritaria con su fecha,
  confianza y conjunto (los mismos conjuntos y confianza mínima que ForestAlert), y la cobertura
  de cada conjunto.
- historial_publicado/: copia de los días del historial que publica el mapa (data/historial) que
  caen en el periodo, más registro.json e indice.json, para comparar con lo reconstruido.
- resumen.json y resumen.md: qué se pidió, qué se obtuvo y los errores.

Uso:
    python scripts/historico_datos.py --desde 2026-11-01 --hasta 2026-11-30 --salida datos/x
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import logging
import os
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from forestalert import historico  # noqa: E402
from forestalert.config import load_config  # noqa: E402
from forestalert.indices import fosberg_ffwi  # noqa: E402
from forestalert.sources.fireweather import build_grid  # noqa: E402
from forestalert.sources.gfw import GfwSource  # noqa: E402
from forestalert.http import Http  # noqa: E402

log = logging.getLogger("historico_datos")

TZ = ZoneInfo("America/Costa_Rica")
FIRMS_BASE = "https://firms.modaps.eosdis.nasa.gov"
FIRMS_DAYS = 5          # días por consulta de área (el máximo que la API acepta hoy es 5)
FIRMS_PAUSE_S = 1.0
FIRMS_MARGIN_DEG = 0.05  # margen del rectángulo (~5,5 km): el filtrado exacto se hace después
# Sensor -> (producto estándar, producto casi en tiempo real). Suomi NPP dejó de publicarse
# el 2-11-2026 (config.yaml); se pide igual para fechas anteriores.
FIRMS_SENSORS = {
    "VIIRS_SNPP": ("VIIRS_SNPP_SP", "VIIRS_SNPP_NRT"),
    "VIIRS_NOAA20": ("VIIRS_NOAA20_SP", "VIIRS_NOAA20_NRT"),
    "VIIRS_NOAA21": ("VIIRS_NOAA21_SP", "VIIRS_NOAA21_NRT"),
    "MODIS": ("MODIS_SP", "MODIS_NRT"),
}
# serie -> (dirección, parámetros extra). «reanalisis_era5_land» pide el modelo de forma explícita:
# sin «models», el archivo de Open-Meteo puede devolver la misma mezcla de modelos que el archivo
# de pronósticos (en la descarga de dic-2026 las dos primeras series salieron idénticas).
OM_SERIES = {
    "pronostico_archivado": ("https://historical-forecast-api.open-meteo.com/v1/forecast", {}),
    "reanalisis_era5": ("https://archive-api.open-meteo.com/v1/archive", {}),
    "reanalisis_era5_land": ("https://archive-api.open-meteo.com/v1/archive", {"models": "era5_land"}),
    "reanalisis_era5_puro": ("https://archive-api.open-meteo.com/v1/archive", {"models": "era5"}),
}
OM_HOURLY = ("temperature_2m", "relative_humidity_2m", "wind_speed_10m", "precipitation")
OM_BATCH = 10            # puntos por consulta
OM_MAX_DAYS = 92         # días por consulta
OM_PAUSE_S = 2.0
PAGES_BASE = "https://psforestal-rgb.github.io/ForestAlert/data/historial"


def daterange(a: date, b: date):
    d = a
    while d <= b:
        yield d
        d += timedelta(days=1)


def get(session: requests.Session, url: str, params: dict[str, Any] | None = None, tries: int = 4) -> requests.Response:
    last: Exception | None = None
    for k in range(tries):
        try:
            r = session.get(url, params=params, timeout=120)
            if r.status_code in (429, 500, 502, 503, 504):
                raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]!r}")
            return r
        except (requests.RequestException, RuntimeError) as exc:
            last = exc
            wait = 15 * (k + 1)
            log.warning("%s: %s (reintento en %d s)", url.split("?")[0][:90], exc, wait)
            time.sleep(wait)
    raise RuntimeError(f"sin respuesta tras {tries} intentos: {last}")


# ----------------------------------------------------------------------------- FIRMS
def firms_availability(session: requests.Session, key: str, out: Path) -> dict[str, tuple[date, date]]:
    r = get(session, f"{FIRMS_BASE}/api/data_availability/csv/{key}/all")
    text = r.text
    (out / "disponibilidad_firms.csv").write_text(text, encoding="utf-8")
    if r.status_code != 200 or "data_id" not in text.lower():
        raise RuntimeError(f"FIRMS disponibilidad: HTTP {r.status_code}: {text[:200]!r}")
    avail: dict[str, tuple[date, date]] = {}
    for row in csv.DictReader(io.StringIO(text)):
        row = {str(k).strip().lower(): (v or "").strip() for k, v in row.items() if k}
        try:
            avail[row["data_id"]] = (date.fromisoformat(row["min_date"][:10]), date.fromisoformat(row["max_date"][:10]))
        except (KeyError, ValueError):
            continue
    return avail


def firms_plan(avail: dict[str, tuple[date, date]], desde: date, hasta: date) -> dict[str, list[tuple[date, str | None]]]:
    plan: dict[str, list[tuple[date, str | None]]] = {}
    for sensor, (sp, nrt) in FIRMS_SENSORS.items():
        days = []
        for d in daterange(desde, hasta):
            prod = None
            for p in (sp, nrt):
                if p in avail and avail[p][0] <= d <= avail[p][1]:
                    prod = p
                    break
            days.append((d, prod))
        plan[sensor] = days
    return plan


def firms_download(session: requests.Session, key: str, bbox: tuple[float, float, float, float],
                   plan: dict[str, list[tuple[date, str | None]]], out: Path) -> dict[str, Any]:
    w, s, e, n = bbox
    rows_out: list[dict[str, str]] = []
    header: list[str] = []
    cobertura: list[dict[str, Any]] = []
    errores: list[str] = []
    for sensor, days in plan.items():
        # tramos consecutivos con el mismo producto, de hasta FIRMS_DAYS días
        tramos: list[tuple[str | None, list[date]]] = []
        for d, p in days:
            if tramos and tramos[-1][0] == p and len(tramos[-1][1]) < FIRMS_DAYS:
                tramos[-1][1].append(d)
            else:
                tramos.append((p, [d]))
        for prod, ds in tramos:
            if prod is None:
                cobertura.extend({"sensor": sensor, "fecha": d.isoformat(), "producto": "", "filas": 0} for d in ds)
                continue
            url = f"{FIRMS_BASE}/api/area/csv/{key}/{prod}/{w:.4f},{s:.4f},{e:.4f},{n:.4f}/{len(ds)}/{ds[0].isoformat()}"
            r = get(session, url)
            text = r.text.strip()
            if r.status_code != 200 or not text.lower().startswith(("latitude", "country_id")):
                msg = f"FIRMS {prod} {ds[0]}+{len(ds)}: HTTP {r.status_code}: {text[:160]!r}"
                log.error(msg)
                errores.append(msg)
                cobertura.extend({"sensor": sensor, "fecha": d.isoformat(), "producto": prod, "filas": None} for d in ds)
                time.sleep(FIRMS_PAUSE_S)
                continue
            reader = csv.DictReader(io.StringIO(text))
            for c in reader.fieldnames or []:
                if c not in header:
                    header.append(c)
            per_day = {d.isoformat(): 0 for d in ds}
            for row in reader:
                row["producto"] = prod
                rows_out.append(row)
                if row.get("acq_date") in per_day:
                    per_day[row["acq_date"]] += 1
            cobertura.extend({"sensor": sensor, "fecha": k, "producto": prod, "filas": v} for k, v in per_day.items())
            time.sleep(FIRMS_PAUSE_S)
    cols = header + ["producto"]
    with (out / "focos_firms.csv").open("w", newline="", encoding="utf-8") as f:
        wr = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        wr.writeheader()
        wr.writerows(rows_out)
    with (out / "cobertura_firms.csv").open("w", newline="", encoding="utf-8") as f:
        wr = csv.DictWriter(f, fieldnames=["sensor", "fecha", "producto", "filas"])
        wr.writeheader()
        wr.writerows(cobertura)
    return {"filas": len(rows_out), "errores": errores}


# Sin MAP_KEY: archivos anuales por país que FIRMS publica sin registro (data/country). Se prueban
# varios nombres de carpeta porque FIRMS los ha cambiado; se anota qué respondió cada uno.
PAIS_CARPETAS = [("modis", "MODIS"), ("viirs-snpp", "VIIRS_SNPP"), ("viirs-jpss1", "VIIRS_NOAA20"),
                 ("viirs-noaa20", "VIIRS_NOAA20"), ("viirs-jpss2", "VIIRS_NOAA21"), ("viirs-noaa21", "VIIRS_NOAA21")]


def firms_sin_clave(session: requests.Session, bbox: tuple[float, float, float, float], desde: date, hasta: date,
                    out: Path) -> dict[str, Any]:
    w, s, e, n = bbox
    filas: list[dict[str, str]] = []
    header: list[str] = []
    pruebas = []
    for anio in range(desde.year, hasta.year + 1):
        for carpeta, sensor_id in PAIS_CARPETAS:
            url = f"{FIRMS_BASE}/data/country/{carpeta}/{anio}/{carpeta}_{anio}_Costa_Rica.csv"
            try:
                r = session.get(url, timeout=180)
            except requests.RequestException as exc:
                pruebas.append({"url": url, "estado": f"error {exc}"})
                continue
            texto = r.text if r.status_code == 200 else ""
            ok = texto.lower().startswith(("latitude", "country_id"))
            n_rango = 0
            fechas = []
            if ok:
                rd = csv.DictReader(io.StringIO(texto))
                for c in rd.fieldnames or []:
                    if c not in header:
                        header.append(c)
                for row in rd:
                    try:
                        la, lo = float(row["latitude"]), float(row["longitude"])
                        d = date.fromisoformat(row["acq_date"][:10])
                    except (KeyError, ValueError):
                        continue
                    fechas.append(d)
                    if w <= lo <= e and s <= la <= n and desde - timedelta(days=1) <= d <= hasta + timedelta(days=1):
                        row["producto"] = f"{sensor_id}_{'NRT' if 'NRT' in str(row.get('version', '')).upper() else 'SP'}"
                        row["archivo_pais"] = carpeta
                        filas.append(row)
                        n_rango += 1
            pruebas.append({"url": url, "estado": r.status_code, "csv": ok, "filas_en_rango": n_rango,
                            "fecha_min": min(fechas).isoformat() if fechas else None,
                            "fecha_max": max(fechas).isoformat() if fechas else None})
            time.sleep(FIRMS_PAUSE_S)
    cols = header + ["producto", "archivo_pais"]
    with (out / "focos_firms.csv").open("w", newline="", encoding="utf-8") as f:
        wr = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        wr.writeheader()
        wr.writerows(filas)
    (out / "pruebas_firms_sin_clave.json").write_text(json.dumps(pruebas, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"modo": "sin MAP_KEY: archivos anuales por país", "filas": len(filas), "pruebas": pruebas}


# ----------------------------------------------------------------------------- FFWI
def ffwi_download(session: requests.Session, points: list[Any], desde: date, hasta: date, out: Path) -> dict[str, Any]:
    """FFWI diario por punto y serie. Pide un día UTC de más a cada lado para cubrir los días locales."""
    res: dict[str, Any] = {}
    diag: dict[str, Any] = {}
    res["diagnostico"] = diag
    fields = ["serie", "lat", "lon", "fecha", "ffwi_max", "hora_max_local", "temp_c", "hr", "viento_kmh",
              "lluvia_mm", "horas"]
    with (out / "ffwi_diario.csv").open("w", newline="", encoding="utf-8") as f:
        wr = csv.DictWriter(f, fieldnames=fields)
        wr.writeheader()
        for serie, (url, extra) in OM_SERIES.items():
            n_filas, errores = 0, []
            start_utc = desde - timedelta(days=1)
            end_utc = hasta + timedelta(days=1)
            if serie.startswith("reanalisis"):
                # ERA5 se publica con ~5 días de atraso
                end_utc = min(end_utc, datetime.now(timezone.utc).date() - timedelta(days=6))
            if end_utc < start_utc:
                res[serie] = {"filas": 0, "errores": ["sin datos en el periodo"]}
                continue
            for b in range(0, len(points), OM_BATCH):
                chunk = points[b:b + OM_BATCH]
                # horas acumuladas por punto y día local a través de todos los tramos de fechas: un día
                # local queda repartido entre dos tramos UTC y debe calcularse con todas sus horas.
                acum: list[dict[date, dict[str, Any]]] = [dict() for _ in chunk]
                t0 = start_utc
                while t0 <= end_utc:
                    t1 = min(end_utc, t0 + timedelta(days=OM_MAX_DAYS - 1))
                    params = {
                        "latitude": ",".join(f"{p.lat:.4f}" for p in chunk),
                        "longitude": ",".join(f"{p.lon:.4f}" for p in chunk),
                        "hourly": ",".join(OM_HOURLY),
                        "start_date": t0.isoformat(), "end_date": t1.isoformat(),
                        "timezone": "UTC", "temperature_unit": "fahrenheit", "wind_speed_unit": "mph",
                        **extra,
                    }
                    try:
                        r = get(session, url, params)
                        if r.status_code != 200:
                            raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]!r}")
                        payload = r.json()
                        items = payload if isinstance(payload, list) else [payload]
                        if len(items) != len(chunk):
                            raise RuntimeError(f"{len(items)} ubicaciones para {len(chunk)}")
                    except (RuntimeError, ValueError) as exc:
                        msg = f"{serie} {t0}..{t1} puntos {b}-{b + len(chunk) - 1}: {exc}"
                        log.error(msg)
                        errores.append(msg)
                        t0 = t1 + timedelta(days=1)
                        continue
                    if b == 0 and t0 == start_utc:
                        h0 = items[0].get("hourly") or {}
                        diag.setdefault(serie, {
                            "claves": sorted((items[0] or {}).keys()),
                            "modelo_o_rejilla": {k: items[0].get(k) for k in ("latitude", "longitude", "elevation",
                                                                                "generationtime_ms") if k in items[0]},
                            "nulos": {k: sum(1 for v in (h0.get(k) or []) if v is None) for k in OM_HOURLY},
                            "horas": len(h0.get("time") or []),
                        })
                    for por_dia, item in zip(acum, items):
                        h = item.get("hourly") or {}
                        times = h.get("time") or []
                        cols = [h.get(k) or [None] * len(times) for k in OM_HOURLY]
                        for k, t in enumerate(times):
                            when = datetime.fromisoformat(t).replace(tzinfo=timezone.utc)
                            dl = when.astimezone(TZ)
                            d = dl.date()
                            if d < desde or d > hasta:
                                continue
                            tf, rh, wm, pr = (c[k] for c in cols)
                            e = por_dia.setdefault(d, {"max": None, "lluvia": 0.0, "lluvia_ok": True, "horas": 0})
                            if pr is None:
                                e["lluvia_ok"] = False
                            else:
                                e["lluvia"] += float(pr)
                            if tf is None or rh is None or wm is None:
                                continue
                            e["horas"] += 1
                            v = fosberg_ffwi(float(tf), float(rh), float(wm))
                            if e["max"] is None or v > e["max"][0]:
                                e["max"] = (v, dl.hour, (float(tf) - 32) * 5 / 9, float(rh), float(wm) * 1.609344)
                    time.sleep(OM_PAUSE_S)
                    t0 = t1 + timedelta(days=1)
                for p, por_dia in zip(chunk, acum):
                    for d, e in sorted(por_dia.items()):
                        if e["max"] is None:
                            continue
                        v, hh, tc, rh, wk = e["max"]
                        wr.writerow({
                            "serie": serie, "lat": f"{p.lat:.4f}", "lon": f"{p.lon:.4f}", "fecha": d.isoformat(),
                            "ffwi_max": round(v, 2), "hora_max_local": hh, "temp_c": round(tc, 2),
                            "hr": round(rh, 1), "viento_kmh": round(wk, 2),
                            "lluvia_mm": round(e["lluvia"], 2) if e["lluvia_ok"] else "",
                            "horas": e["horas"],
                        })
                        n_filas += 1
            res[serie] = {"filas": n_filas, "errores": errores}
    return res


# ----------------------------------------------------------------------------- GFW
def gfw_download(cfg: Any, area: Any, desde: date, hasta: date, out: Path) -> dict[str, Any]:
    gfw_cfg = cfg.section("sources", "gfw")
    if not str(gfw_cfg.get("api_key") or "").strip():
        return {"error": "falta GFW_API_KEY"}
    gfw = GfwSource(gfw_cfg, Http())
    data, errors, cobertura = historico.fetch(gfw, [area], desde, hasta + timedelta(days=1))
    payload = {"desde": desde.isoformat(), "hasta": hasta.isoformat(),
               "conjuntos": [{"id": d["id"], "confianza_minima": d["min_confidence"]} for d in gfw.datasets],
               "pixel_m": data["deforestacion"].get("pixel_m"),
               "puntos": data["deforestacion"]["puntos"], "cobertura": cobertura, "errores": errors}
    (out / "gfw_pixeles.json").write_text(json.dumps(payload, ensure_ascii=False, indent=0), encoding="utf-8")
    return {"pixeles": len(payload["puntos"]), "errores": errors, "cobertura": cobertura}


# ----------------------------------------------------------------------- historial publicado
def pages_copy(session: requests.Session, desde: date, hasta: date, out: Path) -> dict[str, Any]:
    d_out = out / "historial_publicado"
    d_out.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M")
    copiados, faltan = [], []
    r = get(session, f"{PAGES_BASE}/indice.json", {"v": stamp})
    if r.status_code != 200:
        return {"error": f"indice.json HTTP {r.status_code}"}
    (d_out / "indice.json").write_bytes(r.content)
    dias = {x.get("fecha") for x in (r.json().get("dias") or [])}
    for d in daterange(desde, hasta):
        if d.isoformat() not in dias:
            faltan.append(d.isoformat())
            continue
        rr = get(session, f"{PAGES_BASE}/{d.isoformat()}.json", {"v": stamp})
        if rr.status_code == 200:
            (d_out / f"{d.isoformat()}.json").write_bytes(rr.content)
            copiados.append(d.isoformat())
        else:
            faltan.append(d.isoformat())
    rr = get(session, f"{PAGES_BASE}/registro.json", {"v": stamp})
    if rr.status_code == 200:
        (d_out / "registro.json").write_bytes(rr.content)
    return {"dias_copiados": len(copiados), "dias_sin_historial": len(faltan), "registro": rr.status_code == 200}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default="config.yaml")
    ap.add_argument("--desde", required=True)
    ap.add_argument("--hasta", required=True)
    ap.add_argument("--salida", type=Path, required=True)
    ap.add_argument("--solo", default="firms,ffwi,gfw,historial", help="partes a descargar, separadas por comas")
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    desde, hasta = date.fromisoformat(a.desde), date.fromisoformat(a.hasta)
    if hasta < desde:
        print("hasta es anterior a desde", file=sys.stderr)
        return 1
    partes = {x.strip() for x in a.solo.split(",") if x.strip()}
    out = a.salida
    out.mkdir(parents=True, exist_ok=True)
    cfg = load_config(a.config)
    area = next(x for x in cfg.areas if x.id == "cr-prioritaria")
    resumen: dict[str, Any] = {"desde": desde.isoformat(), "hasta": hasta.isoformat(),
                               "generado": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                               "area": {"id": area.id, "nombre": area.name, "bbox": area.bbox}}
    session = requests.Session()
    session.headers["User-Agent"] = "ForestAlert-historico"

    if "firms" in partes:
        key = os.environ.get("FIRMS_MAP_KEY", "").strip()
        w, s, e, n = area.bbox
        bbox = (w - FIRMS_MARGIN_DEG, s - FIRMS_MARGIN_DEG, e + FIRMS_MARGIN_DEG, n + FIRMS_MARGIN_DEG)
        if not key:
            resumen["firms"] = firms_sin_clave(session, bbox, desde, hasta, out)
        else:
            try:
                avail = firms_availability(session, key, out)
                plan = firms_plan(avail, desde, hasta)
                resumen["firms"] = firms_download(session, key, bbox, plan, out)
                resumen["firms"]["bbox"] = bbox
                resumen["firms"]["disponibilidad"] = {k: [v[0].isoformat(), v[1].isoformat()] for k, v in avail.items()}
            except RuntimeError as exc:
                resumen["firms"] = {"error": str(exc)}

    if "ffwi" in partes:
        fw = cfg.section("sources", "fire_weather")
        grid = build_grid(cfg.areas, float(fw.get("grid_km", 15)), float(fw.get("fine_grid_km") or 0) or None,
                          [str(x) for x in fw.get("fine_grid_areas") or []], [str(x) for x in fw.get("grid_within") or []])
        pts = [p for p in grid if area.id in p.areas]
        resumen["ffwi"] = {"puntos": len(pts), **ffwi_download(session, pts, desde, hasta, out)}

    if "gfw" in partes:
        try:
            resumen["gfw"] = gfw_download(cfg, area, desde, hasta, out)
        except Exception as exc:  # noqa: BLE001 - se informa en el resumen
            resumen["gfw"] = {"error": str(exc)}

    if "historial" in partes:
        try:
            resumen["historial"] = pages_copy(session, desde, hasta, out)
        except RuntimeError as exc:
            resumen["historial"] = {"error": str(exc)}

    (out / "resumen.json").write_text(json.dumps(resumen, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    md = [f"### Datos históricos {desde} a {hasta}", ""]
    for k in ("firms", "ffwi", "gfw", "historial"):
        if k in resumen:
            v = {kk: vv for kk, vv in resumen[k].items() if kk not in ("disponibilidad", "cobertura")}
            md.append(f"- **{k}**: `{json.dumps(v, ensure_ascii=False, default=str)[:600]}`")
    (out / "resumen.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    print("\n".join(md))
    fallo = any(isinstance(resumen.get(k), dict) and resumen[k].get("error") for k in ("firms", "gfw"))
    # sin MAP_KEY no se da por fallo: el resumen dice qué archivos respondieron
    return 2 if fallo else 0


if __name__ == "__main__":
    raise SystemExit(main())
