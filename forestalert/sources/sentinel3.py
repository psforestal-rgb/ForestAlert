"""Copernicus Sentinel-3 SLSTR: focos de calor con FRP en tiempo casi real (EUMETSAT).

Sentinel-3A y Sentinel-3B llevan el radiómetro SLSTR (píxel térmico de 1 km). EUMETSAT
publica el producto de nivel 2 «Fire Radiative Power» en tiempo casi real (SL_2_FRP___,
colección EO:EUM:DAT:0417 del EUMETSAT Data Store) en gránulos de 3 minutos, menos de 3 horas
después de la observación. Cada satélite pasa sobre Costa Rica unas dos veces al día (una de día,
hacia las 10 h locales, y otra de noche, hacia las 22 h), así que entre los dos se esperan unos
cuatro pasos diarios. Es una fuente independiente de FIRMS (otro sensor, otro algoritmo, otra
hora de paso): sirve para ver focos en horas en que VIIRS no pasa y para contrastar detecciones.

Lo que dice EUMETSAT (aviso de producto EUM2076909 v1, 11-06-2026, colección 3.2):
- Rama «MWIR 1 km estándar»: es la que se usa aquí (archivo FRP_MWIR1km_standard.csv de cada
  gránulo). Se procesa de día y de noche. La rama SWIR diurna aún no está activa.
- Clases de confianza: 2 = alta (confianza radiométrica > 80 %), 1 = nominal (30-80 %),
  0 = baja (< 30 %; también se fuerza a 0 cuando el píxel tiene un reflector brillante o un borde
  de nube). EUMETSAT recomienda usar solo «nominal» y «alta»; por eso el mínimo por defecto es
  nominal (el mismo ajuste «confianza_minima» de FIRMS y GOES-19).
- Falsas alarmas diurnas por superficies muy reflectantes y bordes de nube, y la banda S7 se
  satura hacia 313 K: verificar en campo como con cualquier foco de calor.
- El Data Store guarda un archivo móvil de un mes de productos en tiempo casi real.

Acceso (EUMETSAT Data Store):
- La búsqueda (OpenSearch, .../data/search-products/.../os) es pública: se filtra por colección,
  rectángulo (bbox) y hora de observación, y cada producto trae «fireDetected». Solo se descargan
  los gránulos con fuego detectado.
- La descarga necesita una cuenta gratuita de EUMETSAT y su par de claves del API
  (consumer key y consumer secret, en https://api.eumetsat.int/api-key). Con ellas se pide un
  token OAuth2 (POST https://api.eumetsat.int/token, autenticación básica,
  grant_type=client_credentials), igual que la biblioteca oficial eumdac de EUMETSAT. Del
  gránulo se baja solo el archivo FRP_MWIR1km_standard.csv (unos pocos kB), no el producto zip.
- Sin las dos claves la fuente queda apagada (enabled: auto).

Formato del CSV (no hay especificación pública de la colección 3 que lo describa: lo que sigue
se deduce del código de EUMETSAT y de otros lectores publicados; ver README, «No verificado»):
líneas de metadatos al principio (con «#»), una línea de cabecera separada por comas cuyos
nombres llevan la unidad entre paréntesis (p. ej. «lat(deg)», «FRP(MW)») y una fila por píxel
con fuego. Columnas usadas: lat, lon, day (AAAA-MM-DD), time (hh:mm:ss, UTC), FRP y, si están,
FRPerr, confidence_class (0/1/2), confidence (%), MWIR_BT, D/N y satellite. El lector busca las
columnas por nombre (sin la unidad, sin distinguir mayúsculas) y falla con un mensaje claro si
faltan las obligatorias, en vez de leer datos equivocados en silencio.

Día o noche: se toma de la columna D/N si existe; si no, se calcula con el ángulo cenital solar
en el píxel y la hora (umbral de 85°, el que usa el procesador de SLSTR).
"""

from __future__ import annotations

import csv
import io
import json
import logging
import math
import os
import re
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

from ..geo import Area, haversine_km
from ..http import Http
from ..models import Event
from .firms import CONF_RANK

log = logging.getLogger(__name__)

API_HOST = "api.eumetsat.int"
COLLECTION_ID = "EO:EUM:DAT:0417"
SEARCH_URL = f"https://{API_HOST}/data/search-products/1.0.0/os"
TOKEN_URL = f"https://{API_HOST}/token"
DOWNLOAD_BASE = f"https://{API_HOST}/data/download/1.0.0/collections/{quote(COLLECTION_ID, safe='')}/products/"
ENTRY_NAME = "FRP_MWIR1km_standard.csv"
PRODUCT_ID = "S3_SLSTR_FRP"  # identificador del producto en el mapa, el historial y las descargas
SOURCE_LABEL = "Sentinel-3 SLSTR FRP"
CACHE_VERSION = 1
PAGE_SIZE = 100
MAX_PAGES = 10
DAY_ZENITH_DEG = 85.0

CONF_BY_CLASS = {2: "high", 1: "nominal", 0: "low"}

# S3A_SL_2_FRP____20261212T155046_20261212T155346_20261212T173347_0179_147_168______MAR_O_NR_003.SEN3
PRODUCT_RE = re.compile(r"^(S3[AB])_SL_2_FRP____(\d{8}T\d{6})_(\d{8}T\d{6})_(\d{8}T\d{6})_[A-Za-z0-9_]+\.SEN3$")


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def _parse_product_time(s: str) -> datetime:
    return datetime.strptime(s, "%Y%m%dT%H%M%S").replace(tzinfo=timezone.utc)


def product_info(product_id: str) -> dict[str, Any] | None:
    """Satélite e inicio/fin de observación a partir del identificador del gránulo."""
    m = PRODUCT_RE.match(product_id)
    if not m:
        return None
    try:
        start, end = _parse_product_time(m.group(2)), _parse_product_time(m.group(3))
    except ValueError:
        return None
    return {"satellite": "Sentinel-3" + m.group(1)[-1], "inicio": start, "fin": end}


def solar_zenith_deg(lat: float, lon: float, when: datetime) -> float:
    """Ángulo cenital solar aproximado (ecuaciones de la NOAA Global Monitoring Division).

    Error de unas décimas de grado: suficiente para decidir día o noche con un umbral de 85°.
    """
    t = when.astimezone(timezone.utc)
    doy = t.timetuple().tm_yday
    hours = t.hour + t.minute / 60 + t.second / 3600
    gamma = 2 * math.pi / 365 * (doy - 1 + (hours - 12) / 24)
    eqtime = 229.18 * (0.000075 + 0.001868 * math.cos(gamma) - 0.032077 * math.sin(gamma)
                       - 0.014615 * math.cos(2 * gamma) - 0.040849 * math.sin(2 * gamma))
    decl = (0.006918 - 0.399912 * math.cos(gamma) + 0.070257 * math.sin(gamma)
            - 0.006758 * math.cos(2 * gamma) + 0.000907 * math.sin(2 * gamma)
            - 0.002697 * math.cos(3 * gamma) + 0.00148 * math.sin(3 * gamma))
    tst = hours * 60 + eqtime + 4 * lon  # tiempo solar verdadero, minutos
    ha = math.radians(tst / 4 - 180)
    phi = math.radians(lat)
    cosz = math.sin(phi) * math.sin(decl) + math.cos(phi) * math.cos(decl) * math.cos(ha)
    return math.degrees(math.acos(max(-1.0, min(1.0, cosz))))


def _norm(name: str) -> str:
    """'FRP(MW)' -> 'frp'; ' confidence_class (0-2) ' -> 'confidence_class'; 'D/N' -> 'd/n'."""
    return re.sub(r"\s*\(.*\)\s*$", "", name.strip().lstrip("#").strip()).strip().lower()


def _num(value: str | None) -> float | None:
    if value is None:
        return None
    s = value.strip()
    if not s:
        return None
    try:
        v = float(s)
    except ValueError:
        return None
    return v if math.isfinite(v) else None


def _parse_time(day: str, hhmmss: str) -> datetime:
    day, hhmmss = day.strip(), hhmmss.strip()
    base = datetime.strptime(day, "%Y-%m-%d")
    m = re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?", hhmmss)
    if not m:
        raise ValueError(f"hora no válida: {hhmmss!r}")
    hh, mm, ss = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
    frac = m.group(4) or ""
    micro = int((frac + "000000")[:6]) if frac else 0
    return base.replace(hour=hh, minute=mm, second=ss, microsecond=micro, tzinfo=timezone.utc)


REQUIRED = ("lat", "lon", "day", "time", "frp")


def read_frp_csv(text: str, satellite: str | None = None) -> list[dict[str, Any]]:
    """Detecciones de un FRP_MWIR1km_standard.csv.

    Devuelve dicts con lat, lon, t (datetime UTC), frp (MW o None), frp_err, clase (0/1/2 o
    None), confianza_pct, bt_k, dn ('D'/'N') y satelite. Lanza ValueError si no encuentra la
    cabecera o faltan columnas obligatorias.
    """
    lines = text.splitlines()
    header_idx = None
    cols: list[str] = []
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            continue
        names = [_norm(x) for x in next(csv.reader([stripped.lstrip("#")]))]
        if "lat" in names and "lon" in names:
            header_idx, cols = i, names
            break
        if stripped.startswith("#"):
            continue
    if header_idx is None:
        raise ValueError("el CSV de FRP no tiene una cabecera con columnas lat y lon")
    missing = [c for c in REQUIRED if c not in cols]
    if missing:
        raise ValueError(f"al CSV de FRP le faltan columnas: {', '.join(missing)} (cabecera: {', '.join(cols)})")
    pos = {c: cols.index(c) for c in cols}
    out: list[dict[str, Any]] = []
    for row in csv.reader(l for l in lines[header_idx + 1:] if l.strip() and not l.lstrip().startswith("#")):
        if len(row) <= max(pos[c] for c in REQUIRED):
            raise ValueError(f"fila del CSV de FRP con {len(row)} campos (la cabecera tiene {len(cols)})")

        def get(name: str, row: list[str] = row) -> str | None:
            i = pos.get(name)
            return row[i] if i is not None and i < len(row) else None

        lat, lon = _num(get("lat")), _num(get("lon"))
        if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError(f"coordenadas no válidas en el CSV de FRP: {get('lat')!r}, {get('lon')!r}")
        t = _parse_time(get("day") or "", get("time") or "")
        frp = _num(get("frp"))
        if frp is not None and frp < 0:
            frp = None
        frp_err = _num(get("frperr"))
        if frp_err is not None and frp_err < 0:
            frp_err = None
        cls = _num(get("confidence_class"))
        pct = _num(get("confidence"))
        if pct is not None and not 0 <= pct <= 100:
            pct = None
        if cls is not None and int(cls) == cls and int(cls) in CONF_BY_CLASS:
            clase = int(cls)
        elif pct is not None:  # mismas fronteras que el aviso de producto: < 30 %, 30-80 %, > 80 %
            clase = 2 if pct > 80 else (1 if pct >= 30 else 0)
        else:
            clase = None
        dn = (get("d/n") or "").strip().upper()[:1]
        if dn not in ("D", "N"):
            dn = "D" if solar_zenith_deg(lat, lon, t) < DAY_ZENITH_DEG else "N"
        sat = (get("satellite") or "").strip() or satellite
        if sat and re.fullmatch(r"S3[AB]", sat, re.I):
            sat = "Sentinel-3" + sat[-1].upper()
        bt = _num(get("mwir_bt"))
        out.append({
            "lat": lat, "lon": lon, "t": t,
            "frp": round(frp, 3) if frp is not None else None,
            "frp_err": round(frp_err, 3) if frp_err is not None else None,
            "clase": clase, "confianza_pct": pct,
            "bt_k": round(bt, 2) if bt is not None and bt > 0 else None,
            "dn": dn, "satelite": sat,
        })
    return out


def confidence_of(clase: int | None) -> str | None:
    return CONF_BY_CLASS.get(clase) if clase is not None else None


class Sentinel3Source:
    name = "sentinel3"

    def __init__(self, cfg: dict[str, Any], http: Http, now: datetime | None = None) -> None:
        self.http = http
        self.key = str(cfg.get("consumer_key") or "").strip()
        self.secret = str(cfg.get("consumer_secret") or "").strip()
        for label, val in (("EUMETSAT_CONSUMER_KEY", self.key), ("EUMETSAT_CONSUMER_SECRET", self.secret)):
            if not val or val.startswith("${"):
                raise ValueError(f"sentinel3 necesita el secreto {label} (claves del API de EUMETSAT)")
            if any(ch.isspace() for ch in val):
                raise ValueError(f"{label} contiene espacios: copie solo la clave")

        def num(key: str, default: float, lo: float, hi: float) -> float:
            try:
                v = float(cfg.get(key, default))
            except (TypeError, ValueError) as exc:
                raise ValueError(f"sentinel3.{key} debe ser un número") from exc
            if not lo <= v <= hi:
                raise ValueError(f"sentinel3.{key} debe estar entre {lo:g} y {hi:g}")
            return v

        self.lookback_hours = num("lookback_hours", 24, 6, 168)
        self.max_files = int(num("max_files_per_run", 40, 1, 200))
        self.retention_days = num("retention_days", 7, 1, 30)
        self.stale_minutes = num("stale_minutes", 1080, 180, 4320)
        self.time_budget_s = num("time_budget_seconds", 120, 20, 600)
        self.min_conf = str(cfg.get("min_confidence", "nominal")).strip().lower()
        if self.min_conf not in CONF_RANK:
            raise ValueError("sentinel3.min_confidence debe ser low, nominal o high")
        self.min_frp = num("min_frp", 0, 0, 100000)
        self.exclude: list[tuple[float, float, float]] = []
        for item in cfg.get("exclude_points") or []:
            try:
                lat, lon, radius = (float(x) for x in item)
            except (TypeError, ValueError) as exc:
                raise ValueError("sentinel3.exclude_points: cada punto es [lat, lon, radio_km]") from exc
            self.exclude.append((lat, lon, radius))
        self._now = now
        self.region: tuple[float, float, float, float] | None = None
        self.cache_path: Path | None = None
        self.persist_cache = True
        self._cache: dict[str, Any] | None = None
        self._updated = False
        self._errors: list[str] = []
        self._token: str | None = None
        self._token_exp = 0.0
        self._latest_available: datetime | None = None
        self.last_run: dict[str, Any] = {}

    # -- configuración que fija App ----------------------------------------
    def set_region(self, bbox: tuple[float, float, float, float] | None) -> None:
        self.region = tuple(float(v) for v in bbox) if bbox else None

    def set_cache_dir(self, state_dir: Path) -> None:
        self.cache_path = Path(state_dir) / "sentinel3.json"

    def begin_run(self) -> None:
        self._updated = False
        self._errors = []
        self._latest_available = None
        self.last_run = {}

    @property
    def mode(self) -> str:
        return f"EUMETSAT Data Store {COLLECTION_ID} (SLSTR FRP casi real, cuenta EUMETSAT)"

    def now(self) -> datetime:
        return self._now or datetime.now(timezone.utc)

    @property
    def errors(self) -> list[str]:
        return list(self._errors)

    # -- caché -------------------------------------------------------------
    def _empty_cache(self) -> dict[str, Any]:
        return {"version": CACHE_VERSION, "region": list(self.region) if self.region else None,
                "leidos": {}, "detecciones": []}

    def _load_cache(self) -> dict[str, Any]:
        if self._cache is not None:
            return self._cache
        cache = None
        if self.cache_path is not None and self.cache_path.is_file():
            try:
                cache = json.loads(self.cache_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.warning("Sentinel-3: caché %s ilegible (%s); se reconstruye", self.cache_path, exc)
                cache = None
        valid = (
            isinstance(cache, dict)
            and cache.get("version") == CACHE_VERSION
            and cache.get("region") == (list(self.region) if self.region else None)
            and isinstance(cache.get("leidos"), dict)
            and isinstance(cache.get("detecciones"), list)
        )
        if cache is not None and not valid:
            log.info("Sentinel-3: la caché es de otra versión o región; se reconstruye")
        self._cache = cache if valid else self._empty_cache()
        return self._cache

    def _save_cache(self) -> None:
        if self.cache_path is None or not self.persist_cache or self._cache is None:
            return
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.cache_path.parent, prefix=".sentinel3-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(self._cache, fh, ensure_ascii=False, separators=(",", ":"))
            os.replace(tmp, self.cache_path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # -- acceso al Data Store ------------------------------------------------
    def _access_token(self) -> str:
        """Token OAuth2 del API de EUMETSAT. Nunca incluye las claves en los mensajes de error."""
        if self._token and time.time() < self._token_exp - 60:
            return self._token
        r = self.http.post(TOKEN_URL, auth=(self.key, self.secret), data={"grant_type": "client_credentials"})
        if r.status_code in (400, 401, 403):
            raise PermissionError("EUMETSAT rechazó las claves del API (consumer key/secret mal copiadas o revocadas)")
        if r.status_code != 200:
            raise RuntimeError(f"token de EUMETSAT: HTTP {r.status_code}")
        try:
            data = r.json()
            token = str(data["access_token"])
            expires = float(data.get("expires_in") or 600)
        except (ValueError, KeyError, TypeError) as exc:
            raise RuntimeError("token de EUMETSAT: respuesta sin access_token") from exc
        if not token or any(ch.isspace() for ch in token):
            raise RuntimeError("token de EUMETSAT: respuesta no válida")
        self._token, self._token_exp = token, time.time() + expires
        return token

    def _search(self, since: datetime, until: datetime) -> list[dict[str, Any]]:
        """Gránulos de la región observados entre since y until (búsqueda pública)."""
        w, s, e, n = self.region  # type: ignore[misc]
        found: list[dict[str, Any]] = []
        total = None
        for page in range(MAX_PAGES):
            params = {
                "format": "json", "pi": COLLECTION_ID, "si": page * PAGE_SIZE, "c": PAGE_SIZE,
                "bbox": f"{w:g},{s:g},{e:g},{n:g}",
                "dtstart": _iso(since), "dtend": _iso(until),
            }
            r = self.http.get(SEARCH_URL, params=params)
            if r.status_code != 200:
                raise RuntimeError(f"búsqueda en el Data Store: HTTP {r.status_code}")
            try:
                data = r.json()
                feats = data.get("features") or []
                total = int(data.get("totalResults", len(feats)))
            except (ValueError, TypeError, AttributeError) as exc:
                raise RuntimeError("búsqueda en el Data Store: respuesta no es JSON válido") from exc
            for f in feats:
                if not isinstance(f, dict):
                    continue
                pid = str(f.get("id") or (f.get("properties") or {}).get("title") or "")
                info = product_info(pid)
                if info is None:
                    continue
                props = f.get("properties") or {}
                extra = props.get("extraInformation") or {}
                fire = extra.get("fireDetected") if isinstance(extra, dict) else None
                found.append({"id": pid, **info, "fuego": fire, "url": self._entry_url(pid, props)})
            if (page + 1) * PAGE_SIZE >= total or not feats:
                break
        else:
            self._errors.append(f"Sentinel-3: la búsqueda devolvió más de {MAX_PAGES * PAGE_SIZE} gránulos; "
                                "se leyeron los primeros")
        return found

    @staticmethod
    def _entry_url(pid: str, props: dict[str, Any]) -> str:
        """Dirección del CSV dentro del gránulo: la del propio resultado si es del API de EUMETSAT."""
        links = props.get("links") or {}
        for item in links.get("sip-entries") or []:
            if not isinstance(item, dict):
                continue
            if str(item.get("title") or "").endswith("/" + ENTRY_NAME):
                href = str(item.get("href") or "")
                u = urlparse(href)
                if u.scheme == "https" and u.netloc == API_HOST and "/data/download/" in u.path:
                    return href
        return DOWNLOAD_BASE + quote(pid, safe="") + "/entry?name=" + quote(f"{pid}/{ENTRY_NAME}", safe="")

    def _download(self, url: str) -> str:
        u = urlparse(url)
        if u.scheme != "https" or u.netloc != API_HOST:  # el token solo viaja al API de EUMETSAT
            raise ValueError("dirección de descarga fuera del API de EUMETSAT")
        token = self._access_token()
        r = self.http.get(url, headers={"Authorization": f"Bearer {token}"})
        if r.status_code in (401, 403):
            # Un token recién caducado: se pide otro una sola vez.
            self._token = None
            token = self._access_token()
            r = self.http.get(url, headers={"Authorization": f"Bearer {token}"})
            if r.status_code in (401, 403):
                raise PermissionError("EUMETSAT negó la descarga (revise la cuenta y sus claves del API)")
        if r.status_code != 200:
            raise RuntimeError(f"HTTP {r.status_code}")
        try:
            text = r.content.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValueError("el CSV de FRP no es texto UTF-8") from exc
        return text

    # -- actualización -------------------------------------------------------
    def update(self) -> None:
        """Busca los gránulos nuevos y lee los que tienen fuego (una vez por ejecución)."""
        if self._updated:
            return
        self._updated = True
        if self.region is None:
            self._errors.append("Sentinel-3: falta la región de consulta")
            return
        t0 = time.monotonic()
        cache = self._load_cache()
        now = self.now()
        since = now - timedelta(hours=self.lookback_hours)
        stats = {"granulos": 0, "con_fuego": 0, "leidos": 0, "fallidos": 0, "omitidos_por_tope": 0,
                 "detecciones_nuevas": 0, "kb_descargados": 0.0, "segundos": 0.0}
        try:
            granules = self._search(since, now)
        except Exception as exc:  # noqa: BLE001 - la fuente caída no detiene la ejecución
            self._errors.append(f"Sentinel-3: {exc}")
            granules = []
        stats["granulos"] = len(granules)
        if granules:
            self._latest_available = max(g["inicio"] for g in granules)
        leidos: dict[str, str] = cache["leidos"]
        pending = [g for g in granules if g["id"] not in leidos]
        for g in pending:
            if g["fuego"] is False:  # sin fuego: no hay nada que descargar
                leidos[g["id"]] = _iso(g["inicio"])
        todo = sorted((g for g in pending if g["fuego"] is not False), key=lambda g: g["inicio"], reverse=True)
        stats["con_fuego"] = len(todo)
        if len(todo) > self.max_files:
            stats["omitidos_por_tope"] = len(todo) - self.max_files
            todo = todo[: self.max_files]
        known = {d["k"] for d in cache["detecciones"]}
        for g in todo:
            if time.monotonic() - t0 > self.time_budget_s:
                stats["omitidos_por_tope"] += 1
                continue
            try:
                text = self._download(g["url"])
                dets = read_frp_csv(text, satellite=g["satellite"])
            except PermissionError as exc:
                self._errors.append(f"Sentinel-3: {exc}")
                stats["fallidos"] += 1
                break  # sin permiso, el resto fallaría igual
            except Exception as exc:  # noqa: BLE001
                self._errors.append(f"Sentinel-3 {g['id'][:31]}: {exc}")
                stats["fallidos"] += 1
                continue
            stats["leidos"] += 1
            stats["kb_descargados"] += len(text.encode("utf-8")) / 1024
            w, s, e, n = self.region
            for d in dets:
                if not (w <= d["lon"] <= e and s <= d["lat"] <= n):
                    continue
                k = f"{d['lat']:.4f}:{d['lon']:.4f}:{_iso(d['t'])}"
                if k in known:  # el mismo píxel en un gránulo reprocesado
                    continue
                known.add(k)
                cache["detecciones"].append({
                    "k": k, "lat": round(d["lat"], 5), "lon": round(d["lon"], 5), "t": _iso(d["t"]),
                    "frp": d["frp"], "frp_err": d["frp_err"], "clase": d["clase"],
                    "pct": d["confianza_pct"], "bt": d["bt_k"], "dn": d["dn"],
                    "sat": d["satelite"] or g["satellite"], "granulo": g["id"][:47],
                })
                stats["detecciones_nuevas"] += 1
            leidos[g["id"]] = _iso(g["inicio"])
        # Retención.
        keep_from = now - timedelta(days=self.retention_days)
        cache["detecciones"] = [d for d in cache["detecciones"] if _parse_iso(d["t"]) >= keep_from]
        horizon = now - timedelta(hours=max(self.lookback_hours, 24) + 24)
        cache["leidos"] = {k: v for k, v in leidos.items() if _parse_iso(v) >= horizon}
        stats["kb_descargados"] = round(stats["kb_descargados"], 1)
        stats["segundos"] = round(time.monotonic() - t0, 1)
        self.last_run = stats
        try:
            self._save_cache()
        except OSError as exc:
            self._errors.append(f"Sentinel-3: no se pudo guardar la caché ({exc})")

    # -- eventos -----------------------------------------------------------
    def _excluded(self, lat: float, lon: float) -> bool:
        return any(haversine_km(lat, lon, la, lo) <= r for la, lo, r in self.exclude)

    @staticmethod
    def _event(d: dict[str, Any]) -> Event:
        t = _parse_iso(d["t"])
        sat = d.get("sat") or "Sentinel-3"
        short = "S3" + sat[-1] if sat.startswith("Sentinel-3") and sat[-1] in "AB" else "S3"
        return Event(
            kind="fire",
            source=f"{SOURCE_LABEL} {short}",
            key=f"s3frp:{d['lat']:.4f}:{d['lon']:.4f}:{d['t']}",
            lat=float(d["lat"]),
            lon=float(d["lon"]),
            when=t,
            confidence=confidence_of(d.get("clase")),
            attrs={
                "frp": d.get("frp"),
                "brightness": d.get("bt"),
                "satellite": sat,
                "instrument": "SLSTR",
                "daynight": d.get("dn"),
                "product": PRODUCT_ID,
                "frp_incertidumbre": d.get("frp_err"),
                "confianza_pct": d.get("pct"),
            },
        )

    def _events(self) -> list[Event]:
        self.update()
        return [self._event(d) for d in (self._cache or {}).get("detecciones") or []
                if not self._excluded(d["lat"], d["lon"])]

    def _keep(self, ev: Event, area: Area) -> bool:
        if not area.contains(ev.lat, ev.lon):
            return False
        # Sin clase de confianza no se puede aplicar el mínimo: se avisa solo si el mínimo es low.
        rank = CONF_RANK[ev.confidence] if ev.confidence is not None else CONF_RANK["low"]
        if rank < CONF_RANK[self.min_conf]:
            return False
        frp = ev.attrs.get("frp")
        if self.min_frp > 0 and (frp is None or frp < self.min_frp):
            return False
        return True

    # -- interfaz de fuente -----------------------------------------------
    def fetch(self, area: Area) -> tuple[list[Event], list[str]]:
        """Cada píxel con fuego dentro del área que cumple la confianza y la FRP mínimas."""
        events = self._events()
        return [e for e in events if self._keep(e, area)], list(self._errors)

    def fetch_window(self, bbox: tuple[float, float, float, float], days: int) -> tuple[list[Event], list[str]]:
        """Todas las detecciones de los últimos `days` días (el mapa filtra en pantalla)."""
        w, s, e, n = bbox
        since = self.now() - timedelta(days=max(1, int(days)))
        events = [ev for ev in self._events()
                  if ev.when is not None and ev.when >= since and w <= ev.lon <= e and s <= ev.lat <= n]
        return events, list(self._errors)

    def freshness(self) -> dict[str, Any]:
        """Último gránulo de la región publicado en el Data Store y su antigüedad."""
        self.update()
        last = self._latest_available
        if last is None:
            seen = [_parse_iso(v) for v in ((self._cache or {}).get("leidos") or {}).values()]
            last = max(seen) if seen else None
        if last is None:
            return {"estado": "desconocido", "ultimo": None,
                    "detalle": f"sin gránulos de la región en las últimas {self.lookback_hours:g} h"}
        age_min = (self.now() - last).total_seconds() / 60
        return {
            "estado": "atrasado" if age_min > self.stale_minutes else "ok",
            "ultimo": _iso(last),
            "detalle": f"último paso sobre la región hace {age_min / 60:.1f} h",
        }
