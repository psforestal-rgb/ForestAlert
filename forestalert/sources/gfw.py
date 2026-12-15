"""Global Forest Watch Data API: alertas de deforestación / perturbación.

Requiere una API key gratuita (cuenta en globalforestwatch.org; ver
`python -m forestalert gfw-key`). Consulta:
  POST https://data-api.globalforestwatch.org/dataset/{dataset}/latest/query/json
  cabecera x-api-key, cuerpo {"sql": ..., "geometry": GeoJSON}

Los nombres de los campos de fecha y confianza se descubren con
GET /dataset/{dataset}/latest/fields; si no se puede, se usan los
convencionales "{dataset}__date" / "{dataset}__confidence" o los que se
indiquen en la configuración (date_field / confidence_field).
"""

from __future__ import annotations

import json
import logging
import re
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

from ..geo import Area
from ..http import Http
from ..models import Event

log = logging.getLogger(__name__)

API_BASE = "https://data-api.globalforestwatch.org"

CONF_RANK = {"low": 0, "nominal": 1, "high": 2, "highest": 3}

DATASET_LABELS = {
    "gfw_integrated_alerts": "Alertas integradas GFW (GLAD-L + GLAD-S2 + RADD)",
    "umd_glad_dist_alerts": "DIST-ALERT (UMD, perturbación de vegetación)",
    "umd_glad_landsat_alerts": "GLAD-L (Landsat)",
    "umd_glad_sentinel2_alerts": "GLAD-S2 (Sentinel-2)",
    "wur_radd_alerts": "RADD (radar Sentinel-1)",
}

_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# Por debajo de esto no se parte más la geometría (~0,4° ≈ 45 km).
_MIN_SPLIT_DEG = 0.4
# Tope de peticiones de un dataset y una geometría, para no entrar en bucle.
_MAX_REQUESTS = 80


class PayloadTooLarge(RuntimeError):
    """La respuesta de GFW supera el tamaño que acepta su función."""


class GatewayError(RuntimeError):
    """GFW respondió 502, 503 o 504: en la práctica, una consulta que tardó demasiado (por
    ejemplo una semana con miles de alertas DIST-ALERT). Se reintenta con ventanas más cortas."""


GATEWAY_STATUS = (502, 503, 504)
# Particiones por errores de pasarela en toda la ejecución (todas las áreas y conjuntos). Cada
# fallo así puede tardar medio minuto: sin tope, un GFW caído alargaría la ejecución más allá
# de su límite de tiempo. Con el tope, una semana lenta se recupera y un GFW caído se informa pronto.
_MAX_GATEWAY_SPLITS = 6


def _is_payload_too_large(text: str) -> bool:
    t = (text or "").lower()
    return "responsesizetoolarge" in t or "payload size" in t or "maximum allowed payload" in t


def _walk_coords(obj: Any, acc: list[tuple[float, float]]) -> None:
    if isinstance(obj, (list, tuple)):
        if len(obj) >= 2 and isinstance(obj[0], (int, float)) and isinstance(obj[1], (int, float)):
            acc.append((float(obj[0]), float(obj[1])))
        else:
            for item in obj:
                _walk_coords(item, acc)


def geometry_bbox(geometry: dict[str, Any]) -> tuple[float, float, float, float]:
    acc: list[tuple[float, float]] = []
    _walk_coords(geometry.get("coordinates"), acc)
    if not acc:
        raise ValueError("geometría sin coordenadas")
    xs = [p[0] for p in acc]
    ys = [p[1] for p in acc]
    return min(xs), min(ys), max(xs), max(ys)


def _clip_ring(ring: list[tuple[float, float]], box: tuple[float, float, float, float]) -> list[tuple[float, float]] | None:
    """Recorta un anillo contra un rectángulo (Sutherland–Hodgman)."""
    w, s, e, n = box

    def clip(points: list[tuple[float, float]], inside, cross) -> list[tuple[float, float]]:
        if not points:
            return []
        out: list[tuple[float, float]] = []
        prev = points[-1]
        for cur in points:
            if inside(cur):
                if not inside(prev):
                    out.append(cross(prev, cur))
                out.append(cur)
            elif inside(prev):
                out.append(cross(prev, cur))
            prev = cur
        return out

    def x_at(p, q, x):
        dx = q[0] - p[0]
        t = 0.0 if dx == 0 else (x - p[0]) / dx
        return (x, p[1] + t * (q[1] - p[1]))

    def y_at(p, q, y):
        dy = q[1] - p[1]
        t = 0.0 if dy == 0 else (y - p[1]) / dy
        return (p[0] + t * (q[0] - p[0]), y)

    pts = list(ring)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    pts = clip(pts, lambda p: p[0] >= w, lambda a, b: x_at(a, b, w))
    pts = clip(pts, lambda p: p[0] <= e, lambda a, b: x_at(a, b, e))
    pts = clip(pts, lambda p: p[1] >= s, lambda a, b: y_at(a, b, s))
    pts = clip(pts, lambda p: p[1] <= n, lambda a, b: y_at(a, b, n))
    if len(pts) < 3:
        return None
    return _clean_ring(pts)


def _ring_area(ring: list[tuple[float, float]]) -> float:
    pts = ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring
    area = 0.0
    for i, (x, y) in enumerate(pts):
        x2, y2 = pts[(i + 1) % len(pts)]
        area += x * y2 - x2 * y
    return abs(area) / 2


def _clean_ring(pts: list[tuple[float, float]]) -> list[tuple[float, float]] | None:
    """Quita vértices repetidos tras redondear y descarta anillos sin área."""
    cleaned: list[tuple[float, float]] = []
    for x, y in pts:
        point = (round(x, 5), round(y, 5))
        if not cleaned or cleaned[-1] != point:
            cleaned.append(point)
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1]:
        cleaned = cleaned[:-1]
    distinct = set(cleaned)
    if len(distinct) < 3:
        return None
    closed = cleaned + [cleaned[0]]
    if _ring_area(closed) <= 1e-12:
        return None
    return closed


def _polygons_of(geometry: dict[str, Any]) -> list[list[list[tuple[float, float]]]]:
    gtype = geometry.get("type")
    coords = geometry.get("coordinates") or []
    if gtype == "Polygon":
        return [[ring for ring in coords]]
    if gtype == "MultiPolygon":
        return [[ring for ring in poly] for poly in coords]
    raise ValueError(f"geometría {gtype} no admitida para partir")


def split_geometry(geometry: dict[str, Any]) -> list[dict[str, Any]]:
    """Parte la geometría en hasta cuatro trozos. Vacío si ya es pequeña."""
    w, s, e, n = geometry_bbox(geometry)
    if (e - w) < _MIN_SPLIT_DEG and (n - s) < _MIN_SPLIT_DEG:
        return []
    mx, my = (w + e) / 2, (s + n) / 2
    boxes = [(w, s, mx, my), (mx, s, e, my), (w, my, mx, n), (mx, my, e, n)]
    pieces: list[dict[str, Any]] = []
    for box in boxes:
        polys = []
        for poly in _polygons_of(geometry):
            clipped = []
            for index, ring in enumerate(poly):
                part = _clip_ring([(float(x), float(y)) for x, y in ring], box)
                if part:
                    clipped.append([[x, y] for x, y in part])
                elif index == 0:
                    clipped = []
                    break
            if clipped:
                polys.append(clipped)
        if polys:
            pieces.append({"type": "MultiPolygon", "coordinates": polys})
    return pieces if len(pieces) >= 2 else []


def _dedupe_rows(rows: list[dict[str, Any]], date_f: str) -> list[dict[str, Any]]:
    seen: set[tuple] = set()
    out: list[dict[str, Any]] = []
    for row in rows:
        key = (row.get("latitude"), row.get("longitude"), row.get(date_f))
        if key in seen:
            continue
        seen.add(key)
        out.append(row)
    return out


def _ident(name: str) -> str:
    if not _IDENT_RE.match(name):
        raise ValueError(f"Nombre de campo no válido: {name!r}")
    return name


def pick_fields(dataset: str, field_names: list[str]) -> tuple[str | None, str | None]:
    """Elige campo de fecha y de confianza entre los que publica el dataset."""
    names = [n for n in field_names if n]
    date_f = conf_f = None
    if f"{dataset}__date" in names:
        date_f = f"{dataset}__date"
    else:
        cands = [n for n in names if n.endswith("__date")]
        date_f = cands[0] if len(cands) == 1 else None
    if f"{dataset}__confidence" in names:
        conf_f = f"{dataset}__confidence"
    else:
        cands = [n for n in names if n.endswith("__confidence")]
        conf_f = cands[0] if len(cands) == 1 else None
    return date_f, conf_f


def _parse_date(value: Any) -> datetime | None:
    if value is None:
        return None
    s = str(value).strip()
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        try:
            dt = datetime.fromisoformat(s[:10])
        except ValueError:
            return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def normalize_confidence(value: Any) -> str | None:
    if value is None:
        return None
    s = str(value).strip().lower()
    return s or None


class GfwSource:
    name = "gfw"

    def __init__(self, cfg: dict[str, Any], http: Http, today: date | None = None) -> None:
        self.http = http
        self.api_key = (cfg.get("api_key") or "").strip()
        if not self.api_key:
            raise ValueError("gfw.api_key vacío: defina GFW_API_KEY o desactive la fuente")
        self.origin = (cfg.get("origin") or "").strip()
        self.lookback_days = max(1, int(cfg.get("lookback_days", 45)))
        self.table = _ident(str(cfg.get("table", "results")))
        self.datasets: list[dict[str, Any]] = []
        for d in cfg.get("datasets") or [{"id": "gfw_integrated_alerts", "min_confidence": "high"}]:
            if isinstance(d, str):
                d = {"id": d}
            ds = _ident(str(d["id"]))
            min_conf = str(d.get("min_confidence", "nominal")).lower()
            if min_conf not in CONF_RANK:
                raise ValueError(f"{ds}: min_confidence debe ser uno de {list(CONF_RANK)}")
            self.datasets.append(
                {
                    "id": ds,
                    "version": str(d.get("version", "latest")),
                    "min_confidence": min_conf,
                    "date_field": d.get("date_field"),
                    "confidence_field": d.get("confidence_field"),
                }
            )
        self._today = today
        self._fields_cache: dict[str, tuple[str, str | None]] = {}
        # Caché por ejecución: varias áreas con la misma geometría de consulta
        # (p. ej. todo el país) hacen una sola petición por dataset.
        self._query_cache: dict[tuple[str, str], list[dict[str, Any]] | Exception] = {}
        self._gateway_left = _MAX_GATEWAY_SPLITS

    def begin_run(self) -> None:
        self._query_cache.clear()
        self._gateway_left = _MAX_GATEWAY_SPLITS

    @property
    def headers(self) -> dict[str, str]:
        h = {"x-api-key": self.api_key, "Content-Type": "application/json"}
        if self.origin:
            h["Origin"] = self.origin
        return h

    def _resolve_fields(self, ds: dict[str, Any]) -> tuple[str, str | None]:
        dsid = ds["id"]
        if dsid in self._fields_cache:
            return self._fields_cache[dsid]
        date_f = ds.get("date_field")
        conf_f = ds.get("confidence_field")
        if not date_f:
            try:
                r = self.http.get(f"{API_BASE}/dataset/{dsid}/{ds['version']}/fields", headers=self.headers)
                r.raise_for_status()
                items = r.json().get("data") or []
                names = [str(i.get("name") or i.get("pixel_meaning") or "") for i in items if isinstance(i, dict)]
                d_found, c_found = pick_fields(dsid, names)
                date_f = d_found
                conf_f = conf_f or c_found
            except Exception as exc:  # noqa: BLE001
                log.warning("GFW %s: no se pudieron leer los campos (%s); se usan los convencionales", dsid, exc)
            if not date_f:
                date_f = f"{dsid}__date"
                conf_f = conf_f or f"{dsid}__confidence"
        result = (_ident(str(date_f)), _ident(str(conf_f)) if conf_f else None)
        self._fields_cache[dsid] = result
        return result

    def build_sql(self, date_f: str, conf_f: str | None, since: date, until: date | None = None,
                  min_confidence: str | None = None) -> str:
        cols = ["latitude", "longitude", date_f] + ([conf_f] if conf_f else [])
        where = f"{date_f} >= '{since.isoformat()}'"
        if until is not None:
            where += f" AND {date_f} < '{until.isoformat()}'"
        # La confianza no se filtra aquí. `IS NULL` lo traduce la API a un operador
        # "missing" y responde HTTP 422. rows_to_events aplica el umbral.
        del conf_f, min_confidence
        return f"SELECT {', '.join(cols)} FROM {self.table} WHERE {where}"

    def _step_days(self, geometry: dict[str, Any]) -> int:
        """Ventana inicial: el país entero no cabe de una vez; un área pequeña sí."""
        w, s, e, n = geometry_bbox(geometry)
        span = max(e - w, n - s)
        if span > 2:
            return 7
        if span > 1:
            return 15
        return 10_000

    def query(self, ds: dict[str, Any], area: Area) -> tuple[list[dict[str, Any]], list[str]]:
        geometry = area.geojson_geometry()
        key = (ds["id"], json.dumps(geometry, sort_keys=True))
        if key not in self._query_cache:
            try:
                self._query_cache[key] = self._query(ds, geometry)
            except Exception as exc:  # noqa: BLE001 - también se cachea el fallo
                self._query_cache[key] = exc
        cached = self._query_cache[key]
        if isinstance(cached, Exception):
            raise cached
        return cached

    def _query(
        self,
        ds: dict[str, Any],
        geometry: dict[str, Any],
        since: date | None = None,
        until: date | None = None,
        step: int | None = None,
        pause_s: float = 0.0,
    ) -> tuple[list[dict[str, Any]], list[str]]:
        """Filas del conjunto en [since, until). Por omisión, la ventana de lookback_days hasta hoy."""
        date_f, conf_f = self._resolve_fields(ds)
        today = self._today or datetime.now(timezone.utc).date()
        if since is None:
            since = today - timedelta(days=self.lookback_days)
        if until is None:
            until = today + timedelta(days=1)
        step = step or self._step_days(geometry)
        rows: list[dict[str, Any]] = []
        errors: list[str] = []
        budget = [_MAX_REQUESTS]
        cur = since
        while cur < until:
            nxt = min(until, cur + timedelta(days=step))
            part_rows, part_errors = self._fetch_window(ds, geometry, date_f, conf_f, cur, nxt, 0, budget)
            rows.extend(part_rows)
            errors.extend(part_errors)
            cur = nxt
            if pause_s > 0 and cur < until:
                time.sleep(pause_s)  # carga histórica: no apurar la API de GFW
        return _dedupe_rows(rows, date_f), errors

    def _fetch_window(self, ds, geometry, date_f, conf_f, start, end, depth, budget):
        label = f"GFW {ds['id']} {start.isoformat()} a {end.isoformat()}"
        if budget[0] <= 0:
            return [], [f"{label}: se alcanzó el límite de consultas; este tramo no se pidió"]
        budget[0] -= 1
        try:
            return self._post_query(ds, geometry, date_f, conf_f, start, end), []
        except (PayloadTooLarge, GatewayError) as exc:
            span = (end - start).days
            gateway = isinstance(exc, GatewayError)
            if gateway:
                # Solo se parte en el tiempo, y mientras quede tope de particiones.
                if span <= 1 or self._gateway_left <= 0:
                    return [], [f"{label}: {exc}"]
                self._gateway_left -= 1
            if depth < 8 and span > 1:
                mid = start + timedelta(days=span // 2)
                left, lerr = self._fetch_window(ds, geometry, date_f, conf_f, start, mid, depth + 1, budget)
                right, rerr = self._fetch_window(ds, geometry, date_f, conf_f, mid, end, depth + 1, budget)
                return left + right, lerr + rerr
            pieces = split_geometry(geometry) if depth < 8 else []
            if len(pieces) >= 2:
                rows: list[dict[str, Any]] = []
                errors: list[str] = []
                for piece in pieces:
                    prows, perrs = self._fetch_window(ds, piece, date_f, conf_f, start, end, depth + 1, budget)
                    rows.extend(prows)
                    errors.extend(perrs)
                return rows, errors
            return [], [f"{label}: {exc}"]
        except Exception as exc:  # noqa: BLE001 - un tramo caído no anula los demás
            return [], [f"{label}: {exc}"]

    def _post_query(self, ds, geometry, date_f, conf_f, start, end) -> list[dict[str, Any]]:
        body = {
            "sql": self.build_sql(date_f, conf_f, start, end, ds["min_confidence"]),
            "geometry": geometry,
        }
        url = f"{API_BASE}/dataset/{ds['id']}/{ds['version']}/query/json"
        # Sin reintentos automáticos: un payload demasiado grande se parte, no se repite.
        r = self.http.post(url, json=body, headers=self.headers, once=True)
        text = r.text or ""
        if r.status_code != 200:
            msg = f"HTTP {r.status_code}: {text[:400]}"
            if _is_payload_too_large(text):
                raise PayloadTooLarge(msg)
            if r.status_code in GATEWAY_STATUS:
                raise GatewayError(msg)
            raise RuntimeError(msg)
        try:
            payload = r.json()
        except ValueError as exc:
            raise RuntimeError(f"Respuesta GFW no es JSON: {text[:300]!r}") from exc
        if isinstance(payload, dict) and payload.get("status") not in (None, "success"):
            msg = f"Respuesta GFW: {str(payload)[:400]}"
            if _is_payload_too_large(str(payload)):
                raise PayloadTooLarge(msg)
            raise RuntimeError(msg)
        rows = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise RuntimeError(f"Respuesta GFW sin 'data': {str(payload)[:300]}")
        return [dict(row, __date_field=date_f, __conf_field=conf_f) for row in rows if isinstance(row, dict)]

    def rows_to_events(self, ds: dict[str, Any], area: Area, rows: list[dict[str, Any]]) -> list[Event]:
        events: list[Event] = []
        min_rank = CONF_RANK[ds["min_confidence"]]
        label = DATASET_LABELS.get(ds["id"], ds["id"])
        for row in rows:
            try:
                lat = float(row["latitude"])
                lon = float(row["longitude"])
            except (KeyError, TypeError, ValueError):
                continue
            if not area.contains(lat, lon):
                continue
            raw_date = row.get(row.get("__date_field") or "")
            conf_field = row.get("__conf_field")
            conf = normalize_confidence(row.get(conf_field)) if conf_field else None
            # Valores de confianza desconocidos se conservan (no se descartan en silencio).
            if conf in CONF_RANK and CONF_RANK[conf] < min_rank:
                continue
            events.append(
                Event(
                    kind="deforestation",
                    source=f"GFW {ds['id']}",
                    key=f"gfw:{ds['id']}:{lat:.5f}:{lon:.5f}:{raw_date}",
                    lat=lat,
                    lon=lon,
                    when=_parse_date(raw_date),
                    confidence=conf,
                    attrs={"dataset": ds["id"], "label": label, "date": str(raw_date)},
                )
            )
        return events

    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        events: list[Event] = []
        errors: list[str] = []
        for ds in self.datasets:
            try:
                rows, chunk_errors = self.query(ds, area)
            except Exception as exc:  # noqa: BLE001
                log.error("GFW %s (%s): %s", ds["id"], area.id, exc)
                errors.append(f"GFW {ds['id']}: {exc}")
                continue
            for msg in chunk_errors:
                log.error("%s (%s)", msg, area.id)
            errors.extend(chunk_errors)
            events.extend(self.rows_to_events(ds, area, rows))
        return events, errors

    def fetch_range(
        self, area: Area, since: date, until: date, step_days: int = 15, pause_s: float = 1.0
    ) -> tuple[list[Event], list[str], dict[str, dict[str, Any]]]:
        """Alertas del área con fecha en [since, until), para la carga histórica del listado.

        Consulta por tramos de step_days días (los que no caben se parten solos, como en fetch) con
        una pausa entre tramos, sin la caché de la ejecución. Además de los eventos y errores
        devuelve, por conjunto, cuántas filas trajo GFW y su fecha mínima y máxima (antes de filtrar
        por confianza y por el área exacta): sirve para saber desde cuándo hay datos.
        """
        if until <= since:
            return [], [], {}
        events: list[Event] = []
        errors: list[str] = []
        cobertura: dict[str, dict[str, Any]] = {}
        geometry = area.geojson_geometry()
        for ds in self.datasets:
            try:
                rows, chunk_errors = self._query(ds, geometry, since, until, max(1, int(step_days)), pause_s)
            except Exception as exc:  # noqa: BLE001
                log.error("GFW %s (%s): %s", ds["id"], area.id, exc)
                errors.append(f"GFW {ds['id']}: {exc}")
                cobertura[ds["id"]] = {"filas": 0, "desde": None, "hasta": None, "error": str(exc)}
                continue
            errors.extend(chunk_errors)
            dates = sorted(
                d.date().isoformat() for d in (_parse_date(r.get(r.get("__date_field") or "")) for r in rows) if d
            )
            cobertura[ds["id"]] = {
                "filas": len(rows),
                "desde": dates[0] if dates else None,
                "hasta": dates[-1] if dates else None,
                "errores": len(chunk_errors),
            }
            events.extend(self.rows_to_events(ds, area, rows))
        return events, errors, cobertura


def create_api_key(http: Http, username: str, password: str, alias: str, organization: str, email: str) -> str:
    """Obtiene un token con usuario/contraseña de GFW y crea una API key."""
    r = http.post(f"{API_BASE}/auth/token", data={"username": username, "password": password})
    if r.status_code != 200:
        raise RuntimeError(f"/auth/token HTTP {r.status_code}: {r.text[:300]}")
    token = (r.json().get("data") or {}).get("access_token")
    if not token:
        raise RuntimeError(f"/auth/token sin access_token: {r.text[:300]}")
    r = http.post(
        f"{API_BASE}/auth/apikey",
        json={"alias": alias, "organization": organization, "email": email, "domains": []},
        headers={"Authorization": f"Bearer {token}"},
    )
    if r.status_code not in (200, 201):
        raise RuntimeError(f"/auth/apikey HTTP {r.status_code}: {r.text[:300]}")
    key = (r.json().get("data") or {}).get("api_key")
    if not key:
        raise RuntimeError(f"/auth/apikey sin api_key: {r.text[:300]}")
    return key
