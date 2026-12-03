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

    def begin_run(self) -> None:
        self._query_cache.clear()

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

    def build_sql(self, date_f: str, conf_f: str | None, since: date) -> str:
        cols = ["latitude", "longitude", date_f] + ([conf_f] if conf_f else [])
        return f"SELECT {', '.join(cols)} FROM {self.table} WHERE {date_f} >= '{since.isoformat()}'"

    def query(self, ds: dict[str, Any], area: Area) -> list[dict[str, Any]]:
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

    def _query(self, ds: dict[str, Any], geometry: dict[str, Any]) -> list[dict[str, Any]]:
        date_f, conf_f = self._resolve_fields(ds)
        today = self._today or datetime.now(timezone.utc).date()
        since = today - timedelta(days=self.lookback_days)
        body = {"sql": self.build_sql(date_f, conf_f, since), "geometry": geometry}
        url = f"{API_BASE}/dataset/{ds['id']}/{ds['version']}/query/json"
        r = self.http.post(url, json=body, headers=self.headers)
        if r.status_code != 200:
            raise RuntimeError(f"HTTP {r.status_code}: {r.text[:300]!r}")
        payload = r.json()
        if isinstance(payload, dict) and payload.get("status") not in (None, "success"):
            raise RuntimeError(f"Respuesta GFW: {str(payload)[:300]}")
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
                rows = self.query(ds, area)
            except Exception as exc:  # noqa: BLE001
                log.error("GFW %s (%s): %s", ds["id"], area.id, exc)
                errors.append(f"GFW {ds['id']}: {exc}")
                continue
            events.extend(self.rows_to_events(ds, area, rows))
        return events, errors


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
