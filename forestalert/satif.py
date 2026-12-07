"""Registro de las clases del SATIF junto al FWI de ForestAlert, y ajuste de umbrales.

El visor oficial del SINAC (SATIF) publica cada día el FWI de las 6, 12 y 18 h como un
mapa de cuatro clases (Riesgo Bajo, Medio, Alto y Extremo), sin valores numéricos y sin
días pasados. Para saber qué cortes en el FWI de ForestAlert reproducen esas clases, en
cada ejecución se lee la clase oficial en cada punto de la rejilla de riesgo y se guarda
al lado del FWI propio de ese punto y esa hora. Con suficientes días (la época seca), el
comando ``satif-ajuste`` busca los cortes que mejor coinciden.

Archivos (state/satif/, se conservan con la caché de Actions y se copian al sitio en
data/satif/ para recuperarlos si la caché se pierde):

- puntos.json: los puntos de rejilla (lat, lon, área, nivel) y su huella.
- AAAA-MM-DD.json: por día local, las lecturas del SATIF por hora (cada mapa distinto que
  apareció ese día, con desde/hasta) y los valores de ForestAlert de esas horas.

Las clases se guardan como una cadena con un carácter por punto: 0 bajo, 1 medio,
2 alto, 3 extremo y "-" sin dato (fuera del mapa o color desconocido).

El registro nunca afecta a los avisos: un fallo se anota y se reintenta en la próxima hora.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import random
import re
import struct
import zlib
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

log = logging.getLogger(__name__)

SATIF_VERSION = 1
DEFAULT_URL = "https://geopgestion.incendiosforestales.cr/GeoP/fwi"
# Capas del visor oficial (MapServer). Solo existe el día en curso.
LAYERS = {
    6: "fwi_hoy_alertatemprana_6am_day",
    12: "fwi_hoy_alertatemprana_12md_day",
    18: "fwi_hoy_alertatemprana_6pm_day",
}
CLASSES = ("bajo", "medio", "alto", "extremo")
# Colores de la leyenda oficial, comprobados en el mapa (PNG RGBA sin suavizado):
# verde, amarillo, naranja y rojo.
LEGEND = {(15, 161, 49): 0, (225, 225, 14): 1, (214, 145, 42): 2, (222, 0, 0): 3}
COLOR_TOLERANCE = 30  # distancia RGB máxima a un color de la leyenda
PIXEL_DEG = 0.005  # ~550 m: más fino que las celdas de 1 km del SATIF
MAX_SIDE = 2000
NO_DATA = "-"


def has_classes(classes: str) -> bool:
    """True si al menos un punto tiene una clase de la leyenda (no todo «sin dato»)."""
    return any(ch != NO_DATA for ch in classes)


INDEX = "indice.json"
POINTS = "puntos.json"
_DAY_FILE = re.compile(r"^\d{4}-\d{2}-\d{2}\.json$")
MAX_ERRORS_PER_DAY = 24


# ------------------------------------------------------------------ PNG
def decode_png(data: bytes) -> tuple[int, int, list[bytes]]:
    """Decodifica un PNG a filas RGBA (4 bytes por píxel).

    Admite lo que produce un servidor WMS: 8 bits por canal, sin entrelazar, en color
    verdadero (tipos 2 y 6) o con paleta (tipo 3, con transparencia tRNS).
    """
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("la respuesta no es una imagen PNG")
    pos = 8
    ihdr = None
    palette = b""
    trns = b""
    idat: list[bytes] = []
    while pos + 8 <= len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            ihdr = struct.unpack(">IIBBBBB", chunk)
        elif ctype == b"PLTE":
            palette = chunk
        elif ctype == b"tRNS":
            trns = chunk
        elif ctype == b"IDAT":
            idat.append(chunk)
        elif ctype == b"IEND":
            break
    if ihdr is None:
        raise ValueError("PNG sin cabecera")
    width, height, depth, color, _comp, _filter, interlace = ihdr
    if depth != 8 or color not in (2, 3, 6) or interlace != 0:
        raise ValueError(f"PNG no admitido (profundidad {depth}, tipo {color}, entrelazado {interlace})")
    if color == 3 and not palette:
        raise ValueError("PNG con paleta pero sin PLTE")
    bpp = {2: 3, 3: 1, 6: 4}[color]
    stride = width * bpp
    raw = zlib.decompress(b"".join(idat))
    if len(raw) < height * (stride + 1):
        raise ValueError("PNG incompleto")
    rows: list[bytes] = []
    prev = bytearray(stride)
    i = 0
    for _y in range(height):
        ftype = raw[i]
        line = bytearray(raw[i + 1:i + 1 + stride])
        i += 1 + stride
        if ftype == 1:  # Sub
            for x in range(bpp, stride):
                line[x] = (line[x] + line[x - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 0xFF
        elif ftype == 3:  # Average
            for x in range(stride):
                left = line[x - bpp] if x >= bpp else 0
                line[x] = (line[x] + ((left + prev[x]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for x in range(stride):
                a = line[x - bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x - bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                line[x] = (line[x] + pred) & 0xFF
        elif ftype != 0:
            raise ValueError(f"PNG con filtro desconocido {ftype}")
        rows.append(bytes(line))
        prev = line
    if color == 6:
        return width, height, rows
    out: list[bytes] = []
    if color == 2:
        for r in rows:
            o = bytearray(width * 4)
            o[0::4], o[1::4], o[2::4] = r[0::3], r[1::3], r[2::3]
            o[3::4] = b"\xff" * width
            out.append(bytes(o))
        return width, height, out
    lut = []
    for k in range(len(palette) // 3):
        alpha = trns[k] if k < len(trns) else 255
        lut.append(bytes(palette[3 * k:3 * k + 3]) + bytes([alpha]))
    for r in rows:
        out.append(b"".join(lut[v] if v < len(lut) else b"\x00\x00\x00\x00" for v in r))
    return width, height, out


def classify_rgba(r: int, g: int, b: int, a: int) -> int | None:
    """Clase de la leyenda oficial más parecida al color, o None (transparente o desconocido)."""
    if a < 128:
        return None
    best, dist = None, None
    for (lr, lg, lb), k in LEGEND.items():
        d = (r - lr) ** 2 + (g - lg) ** 2 + (b - lb) ** 2
        if dist is None or d < dist:
            best, dist = k, d
    return best if dist is not None and dist <= COLOR_TOLERANCE ** 2 else None


def sample_classes(png: bytes, bbox: tuple[float, float, float, float], points: list[tuple[float, float]]) -> str:
    """Clase oficial en cada punto (lat, lon) de un mapa GetMap en EPSG:4326 con ese bbox.

    Vale el píxel del punto. Si es transparente (p. ej. en la costa), la clase más frecuente
    de los 8 vecinos; si no hay ninguna, sin dato.
    """
    width, height, rows = decode_png(png)
    w, s, e, n = bbox

    def at(x: int, y: int) -> int | None:
        if not (0 <= x < width and 0 <= y < height):
            return None
        o = x * 4
        px = rows[y][o:o + 4]
        return classify_rgba(px[0], px[1], px[2], px[3])

    out = []
    for lat, lon in points:
        x = int((lon - w) / (e - w) * width)
        y = int((n - lat) / (n - s) * height)
        k = at(x, y)
        if k is None:
            votes: dict[int, int] = {}
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    v = at(x + dx, y + dy)
                    if v is not None:
                        votes[v] = votes.get(v, 0) + 1
            if votes:
                k = max(sorted(votes), key=lambda c: votes[c])
        out.append(NO_DATA if k is None else str(k))
    return "".join(out)


# --------------------------------------------------------------- archivos
def _tz(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="minutes").replace("+00:00", "Z")


def _read(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("version") == SATIF_VERSION else None


def _write(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def _r(v: Any, nd: int = 1) -> float | None:
    return None if v is None else round(float(v), nd)


def pages_satif_url(repo_name: str | None) -> str | None:
    if not repo_name or "/" not in repo_name:
        return None
    owner, name = repo_name.split("/", 1)
    if name.lower() == f"{owner}.github.io".lower():
        return f"https://{owner}.github.io/data/satif"
    return f"https://{owner}.github.io/{name}/data/satif"


def recover_from_pages(satif_dir: Path, base_url: str | None, max_files: int, session: Any = None) -> int:
    """Descarga el registro publicado si el local se perdió. Devuelve los días recuperados."""
    if not base_url or (satif_dir / INDEX).exists():
        return 0
    try:
        import requests

        http = session or requests
        r = http.get(f"{base_url}/{INDEX}", timeout=20)
        if r.status_code != 200:
            return 0
        days = [d.get("fecha") for d in (r.json().get("dias") or []) if isinstance(d, dict)]
        rp = http.get(f"{base_url}/{POINTS}", timeout=20)
        if rp.status_code == 200 and isinstance(rp.json(), dict) and rp.json().get("version") == SATIF_VERSION:
            _write(satif_dir / POINTS, rp.json())
        n = 0
        for d in days[:max_files]:
            if not d or not _DAY_FILE.match(f"{d}.json"):
                continue
            rr = http.get(f"{base_url}/{d}.json", timeout=20)
            if rr.status_code != 200:
                continue
            data = rr.json()
            if isinstance(data, dict) and data.get("version") == SATIF_VERSION and data.get("fecha") == d:
                _write(satif_dir / f"{d}.json", data)
                n += 1
        if n:
            log.info("SATIF: %d día(s) del registro recuperados de la publicación anterior", n)
        return n
    except Exception as exc:  # noqa: BLE001 - no impedir la ejecución
        log.info("No se pudo recuperar el registro SATIF publicado (%s)", exc)
        return 0


# --------------------------------------------------------------- registro
def _is_network_error(exc: BaseException) -> bool:
    try:
        import requests
    except ImportError:  # pragma: no cover
        return False
    return isinstance(exc, (requests.ConnectionError, requests.Timeout))


class SatifRecorder:
    """Lee el mapa oficial y guarda las clases al lado de los valores propios."""

    def __init__(self, cfg: dict[str, Any], http: Any, satif_dir: Path) -> None:
        on = cfg.get("enabled", False)
        self.enabled = on if isinstance(on, bool) else str(on).strip().lower() in {"1", "true", "yes", "si", "sí", "on"}
        self.url = str(cfg.get("url") or DEFAULT_URL)
        self.retention_days = max(30, int(cfg.get("retention_days", 400)))
        self.timeout = max(5, int(cfg.get("timeout_s", 30)))
        pub = cfg.get("publish", True)
        self.publish = pub if isinstance(pub, bool) else str(pub).strip().lower() in {"1", "true", "yes", "si", "sí", "on"}
        self.http = http
        self.dir = satif_dir

    # -- lectura del mapa oficial
    @staticmethod
    def bbox_for(points: list[tuple[float, float]], margin: float = 0.05) -> tuple[float, float, float, float]:
        lats = [p[0] for p in points]
        lons = [p[1] for p in points]
        return (min(lons) - margin, min(lats) - margin, max(lons) + margin, max(lats) + margin)

    @staticmethod
    def size_for(bbox: tuple[float, float, float, float]) -> tuple[int, int]:
        w, s, e, n = bbox
        return (max(1, min(MAX_SIDE, round((e - w) / PIXEL_DEG))), max(1, min(MAX_SIDE, round((n - s) / PIXEL_DEG))))

    def fetch_map(self, hour: int, bbox: tuple[float, float, float, float]) -> bytes:
        width, height = self.size_for(bbox)
        params = {
            "SERVICE": "WMS", "VERSION": "1.1.1", "REQUEST": "GetMap", "LAYERS": LAYERS[hour], "STYLES": "",
            "SRS": "EPSG:4326", "BBOX": ",".join(f"{v:.5f}" for v in bbox), "WIDTH": width, "HEIGHT": height,
            "FORMAT": "image/png", "TRANSPARENT": "TRUE",
        }
        r = self.http.get(self.url, params=params, timeout=self.timeout)
        if r.status_code != 200:
            raise RuntimeError(f"HTTP {r.status_code}")
        body = r.content
        if not body.startswith(b"\x89PNG"):
            raise RuntimeError(f"el servidor no devolvió una imagen: {body[:120]!r}")
        return body

    # -- registro diario
    def record(self, fw: Any, tz_name: str, now: datetime | None = None, repo_name: str | None = None,
               site_dir: Path | None = None) -> dict[str, Any]:
        """Una lectura. Devuelve un resumen para el registro de la ejecución."""
        if not self.enabled:
            return {"estado": "desactivado"}
        now = now or datetime.now(timezone.utc)
        tz = _tz(tz_name)
        today = now.astimezone(tz).date()
        if fw is None or not getattr(fw, "points", None):
            return {"estado": "sin rejilla de riesgo"}
        recover_from_pages(self.dir, pages_satif_url(repo_name), self.retention_days)
        pts = fw.points
        latlon = [(p.lat, p.lon) for p in pts]
        phash = hashlib.sha1(json.dumps([[p.lat, p.lon] for p in pts], separators=(",", ":")).encode()).hexdigest()
        levels = {a.id: getattr(a, "level", None) for a in getattr(fw, "areas", [])}
        points_doc = {
            "version": SATIF_VERSION, "hash": phash,
            "puntos": [[p.lat, p.lon, p.areas[0] if p.areas else None,
                        levels.get(p.areas[0]) if p.areas else None] for p in pts],
        }
        old_points = _read(self.dir / POINTS)
        if old_points is None or old_points.get("hash") != phash:
            _write(self.dir / POINTS, points_doc)

        day = self._load_day(today, tz_name, phash)
        summary: dict[str, Any] = {"estado": "ok", "fecha": today.isoformat(), "horas": {}, "errores": []}
        bbox = self.bbox_for(latlon)
        yesterday = self._load_existing(today - timedelta(days=1))
        for hour in LAYERS:
            try:
                classes = sample_classes(self.fetch_map(hour, bbox), bbox, latlon)
                if not has_classes(classes):
                    # Imagen válida pero sin ningún color de la leyenda en los puntos (capa vacía,
                    # aún sin publicar o mal dibujada): es una lectura fallida, no un mapa del día.
                    # Si se guardara, pasaría a ser la última lectura y el ajuste ignoraría la buena.
                    raise ValueError("el mapa no tiene ninguna clase de la leyenda en los puntos "
                                     "(imagen vacía o sin publicar)")
            except Exception as exc:  # noqa: BLE001 - nunca afecta a los avisos
                msg = f"SATIF {hour} h: {exc}"
                summary["errores"].append(msg)
                errs = day.setdefault("errores", [])
                errs.append({"t": _iso(now), "hora": hour, "error": str(exc)[:300]})
                del errs[:-MAX_ERRORS_PER_DAY]
                if _is_network_error(exc):
                    break  # servidor caído: no se insiste con las otras horas en esta ejecución
                continue
            snaps = day["satif"].setdefault(str(hour), [])
            if snaps and snaps[-1]["clases"] == classes:
                snaps[-1]["hasta"] = _iso(now)
            else:
                prev_last = None
                if not snaps and yesterday is not None:
                    ys = [x for x in (yesterday.get("satif") or {}).get(str(hour)) or [] if has_classes(x.get("clases", ""))]
                    prev_last = ys[-1]["clases"] if ys else None
                snaps.append({
                    "desde": _iso(now), "hasta": _iso(now), "clases": classes,
                    # Si el primer mapa del día es igual al último de ayer, puede que el SATIF
                    # aún no haya publicado el de hoy: el ajuste usa el último mapa del día.
                    "igual_que_ayer": prev_last == classes,
                })
            counts = {name: classes.count(str(k)) for k, name in enumerate(CLASSES)}
            counts["sin_dato"] = classes.count(NO_DATA)
            summary["horas"][hour] = counts

        # Valores de ForestAlert de hoy y de ayer (ayer ya con las horas observadas).
        for d, doc in ((today, day), (today - timedelta(days=1), yesterday)):
            if doc is None:
                continue
            vals = self._own_values(fw, d)
            if vals is not None:
                doc["forestalert"] = {"actualizado": _iso(now), **vals}
                if doc is yesterday:
                    _write(self.dir / f"{d.isoformat()}.json", doc)
        day["actualizado"] = _iso(now)
        _write(self.dir / f"{today.isoformat()}.json", day)
        index = self._prune_and_index(today)
        if site_dir is not None and self.publish:
            self._publish(site_dir, index)
        summary["dias"] = len(index["dias"])
        if summary["errores"]:
            # «ok» solo si todas las horas dieron un mapa con clases: así un mapa vacío o una hora
            # fallida no pasan por lecturas correctas.
            summary["estado"] = "parcial" if summary["horas"] else "error"
        return summary

    def _load_day(self, d: date, tz_name: str, phash: str) -> dict[str, Any]:
        doc = _read(self.dir / f"{d.isoformat()}.json")
        if doc is None or doc.get("puntos_hash") != phash:
            if doc is not None:
                log.warning("SATIF: la rejilla cambió; el registro del %s empieza de nuevo", d)
            doc = {"version": SATIF_VERSION, "fecha": d.isoformat(), "zona_horaria": tz_name,
                   "puntos_hash": phash, "satif": {}, "forestalert": None}
        return doc

    def _load_existing(self, d: date) -> dict[str, Any] | None:
        return _read(self.dir / f"{d.isoformat()}.json")

    @staticmethod
    def _own_values(fw: Any, d: date) -> dict[str, Any] | None:
        try:
            fw.ensure_forecast()
            hours: dict[str, Any] = {}
            any_value = False
            for hour in LAYERS:
                rows = fw.hour_values(d, hour)
                cols: dict[str, list[Any]] = {k: [] for k in ("fwi", "isi", "bui", "ffmc", "dmc", "dc", "ffwi", "cbi",
                                                               "t", "hr", "v", "lluvia24")}
                for row in rows:
                    f = row.get("fwi") if row else None
                    for j, k in enumerate(("ffmc", "dmc", "dc", "isi", "bui", "fwi")):
                        cols[k].append(_r(f[j]) if f else None)
                    for k in ("ffwi", "cbi", "t", "hr", "v", "lluvia24"):
                        cols[k].append(_r(row.get(k)) if row else None)
                    any_value = any_value or bool(row)
                hours[str(hour)] = cols
            noon = []
            for i in range(len(fw.points)):
                v = fw.fwi_values(i, d)
                noon.append(_r(v[5]) if v else None)
            if not any_value:
                return None
            return {"horas": hours, "fwi_diario": noon}
        except Exception as exc:  # noqa: BLE001
            log.warning("SATIF: no se pudieron calcular los valores propios del %s (%s)", d, exc)
            return None

    def _prune_and_index(self, today: date) -> dict[str, Any]:
        oldest = today - timedelta(days=self.retention_days - 1)
        days = []
        if self.dir.is_dir():
            for f in sorted(self.dir.iterdir()):
                if not _DAY_FILE.match(f.name):
                    continue
                if date.fromisoformat(f.stem) < oldest:
                    try:
                        f.unlink()
                    except OSError:
                        pass
                    continue
                doc = _read(f)
                if doc is None:
                    continue
                horas = {h: len(v) for h, v in (doc.get("satif") or {}).items()}
                days.append({"fecha": f.stem, "lecturas": horas, "propios": bool(doc.get("forestalert"))})
        index = {"version": SATIF_VERSION, "dias": sorted(days, key=lambda x: x["fecha"], reverse=True)}
        _write(self.dir / INDEX, index)
        return index

    def _publish(self, site_dir: Path, index: dict[str, Any]) -> None:
        dest = site_dir / "data" / "satif"
        dest.mkdir(parents=True, exist_ok=True)
        for f in self.dir.iterdir():
            if _DAY_FILE.match(f.name) or f.name in (INDEX, POINTS):
                (dest / f.name).write_bytes(f.read_bytes())


# ------------------------------------------------------------------ ajuste
INDEX_KEYS = ("fwi", "fwi_diario", "isi", "bui", "ffmc", "ffwi", "cbi")


def load_pairs(satif_dir: Path, index: str = "fwi", hours: Iterable[int] = (6, 12, 18),
               desde: date | None = None, hasta: date | None = None, nivel: str | None = None,
               incluir_iguales: bool = False) -> list[tuple[float, int, str, int, int]]:
    """(valor propio, clase oficial, fecha, hora, punto) de cada día registrado.

    Usa el último mapa del SATIF de cada día y hora (el más reciente es el del día). Si ese
    mapa es el primero del día y es igual al último de ayer, se descarta salvo que se pida:
    puede ser el de ayer todavía.
    """
    if index not in INDEX_KEYS:
        raise ValueError(f"índice desconocido {index!r}; use uno de {', '.join(INDEX_KEYS)}")
    pts_doc = _read(satif_dir / POINTS)
    levels = [p[3] for p in pts_doc["puntos"]] if pts_doc else None
    out: list[tuple[float, int, str, int, int]] = []
    for f in sorted(satif_dir.glob("*.json")):
        if not _DAY_FILE.match(f.name):
            continue
        d = date.fromisoformat(f.stem)
        if (desde and d < desde) or (hasta and d > hasta):
            continue
        doc = _read(f)
        if not doc or not doc.get("forestalert"):
            continue
        if pts_doc and doc.get("puntos_hash") != pts_doc.get("hash"):
            continue  # rejilla distinta: no se puede emparejar punto a punto
        own = doc["forestalert"]
        for hour in hours:
            # Las lecturas sin ninguna clase no cuentan (no se guardan desde que se filtran al
            # registrar, pero un archivo anterior podría tenerlas).
            snaps = [x for x in ((doc.get("satif") or {}).get(str(hour)) or []) if has_classes(x.get("clases", ""))]
            if not snaps:
                continue
            last = snaps[-1]
            if last.get("igual_que_ayer") and len(snaps) == 1 and not incluir_iguales:
                continue
            if index == "fwi_diario":
                vals = own.get("fwi_diario") or []
            else:
                vals = ((own.get("horas") or {}).get(str(hour)) or {}).get(index) or []
            for i, ch in enumerate(last["clases"]):
                if ch == NO_DATA or i >= len(vals) or vals[i] is None:
                    continue
                if nivel and (levels is None or i >= len(levels) or levels[i] != nivel):
                    continue
                out.append((float(vals[i]), int(ch), f.stem, hour, i))
    return out


def fit_thresholds(pairs: list[tuple[float, int]], n_classes: int = 4, balanced: bool = True) -> dict[str, Any]:
    """Cortes en el valor propio que mejor reproducen las clases oficiales.

    Programación dinámica sobre los valores ordenados: prueba de forma exacta todos los
    cortes posibles (las clases quedan en orden y un mismo valor no se reparte entre dos
    clases). Con balanced=True cada clase pesa lo mismo; si no, la clase más frecuente
    («bajo») decidiría casi todo. Solo se buscan cortes entre clases con casos: el corte
    que toca una clase sin ningún caso queda indeterminado (None).
    """
    counts = [0] * n_classes
    for _, k in pairs:
        counts[k] += 1
    observed = [k for k in range(n_classes) if counts[k]]
    empty = {"n": len(pairs), "cortes": [None] * (n_classes - 1), "limites": [], "conteos": counts}
    if len(observed) < 2:
        return {**empty, **evaluate(pairs, [], observed[0] if observed else 0, n_classes)}
    weights = {k: (1.0 / counts[k]) if balanced else 1.0 for k in observed}
    groups: list[tuple[float, dict[int, int]]] = []
    for v, k in sorted(pairs):
        if groups and groups[-1][0] == v:
            groups[-1][1][k] = groups[-1][1].get(k, 0) + 1
        else:
            groups.append((v, {k: 1}))
    m, q = len(groups), len(observed)
    neg = float("-inf")
    # f[j][g]: mejor puntuación con los primeros g grupos y el último en la clase observada <= j.
    f = [[neg] * (m + 1) for _ in range(q)]
    took = [[False] * (m + 1) for _ in range(q)]
    for j in range(q):
        f[j][0] = 0.0
    for g in range(1, m + 1):
        cnt = groups[g - 1][1]
        for j in range(q):
            k = observed[j]
            take = f[j][g - 1] + cnt.get(k, 0) * weights[k]
            stay = f[j - 1][g] if j > 0 else neg
            if take >= stay:
                f[j][g], took[j][g] = take, True
            else:
                f[j][g], took[j][g] = stay, False
    assign = [0] * m
    j, g = q - 1, m
    while g > 0:
        if took[j][g]:
            assign[g - 1] = j
            g -= 1
        else:
            j -= 1
    # Límite entre clases observadas consecutivas: punto medio entre el último valor de una
    # y el primero de la siguiente.
    limits: list[tuple[int, int, float]] = []
    for j in range(1, q):
        below = max((groups[i][0] for i in range(m) if assign[i] < j), default=None)
        above = min((groups[i][0] for i in range(m) if assign[i] >= j), default=None)
        if below is not None and above is not None:
            limits.append((observed[j - 1], observed[j], round((below + above) / 2, 2)))
    cuts: list[float | None] = [None] * (n_classes - 1)
    for lo, hi, value in limits:
        if hi == lo + 1:
            cuts[lo] = value
    return {"n": len(pairs), "cortes": cuts, "limites": limits, "conteos": counts,
            **evaluate(pairs, limits, observed[0], n_classes)}


def predict(value: float, limits: list[tuple[int, int, float]], first: int = 0) -> int:
    k = first
    for _lo, hi, cut in limits:
        if value >= cut:
            k = hi
        else:
            break
    return k


def evaluate(pairs: list[tuple[float, int]], limits: list[tuple[int, int, float]], first: int = 0,
             n_classes: int = 4) -> dict[str, Any]:
    conf = [[0] * n_classes for _ in range(n_classes)]  # [oficial][propia]
    for v, k in pairs:
        conf[k][predict(v, limits, first)] += 1
    n = len(pairs)
    hits = sum(conf[k][k] for k in range(n_classes))
    near = sum(conf[a][b] for a in range(n_classes) for b in range(n_classes) if abs(a - b) <= 1)
    recall = [(conf[k][k] / sum(conf[k])) if sum(conf[k]) else None for k in range(n_classes)]
    seen = [r for r in recall if r is not None]
    return {
        "acierto": hits / n if n else None,
        "acierto_equilibrado": sum(seen) / len(seen) if seen else None,
        "a_una_clase": near / n if n else None,
        "acierto_por_clase": recall,
        "confusion": conf,
    }


def bootstrap(pairs: list[tuple[float, int, str]], rounds: int = 200, seed: int = 1, balanced: bool = True) -> list[tuple[float, float] | None]:
    """Intervalo 5–95 % de cada corte, remuestreando días (los puntos de un día no son independientes)."""
    by_day: dict[str, list[tuple[float, int]]] = {}
    for v, k, d, *_ in pairs:
        by_day.setdefault(d, []).append((v, k))
    days = sorted(by_day)
    if len(days) < 2:
        return [None, None, None]
    rng = random.Random(seed)
    samples: list[list[float]] = [[], [], []]
    for _ in range(rounds):
        sample: list[tuple[float, int]] = []
        for _d in range(len(days)):
            sample.extend(by_day[days[rng.randrange(len(days))]])
        res = fit_thresholds(sample, balanced=balanced)
        for j, c in enumerate(res["cortes"]):
            if c is not None:
                samples[j].append(c)
    out: list[tuple[float, float] | None] = []
    for s in samples:
        if len(s) < rounds * 0.5:
            out.append(None)
            continue
        s.sort()
        out.append((s[int(0.05 * (len(s) - 1))], s[int(0.95 * (len(s) - 1))]))
    return out


def status(satif_dir: Path) -> dict[str, Any]:
    """Días con archivo, cuántos tienen valores propios y la última lectura del mapa oficial."""
    files = sorted((f for f in satif_dir.glob("*.json") if _DAY_FILE.match(f.name)), reverse=True) \
        if satif_dir.is_dir() else []
    n_own = 0
    last = None
    for f in files:
        doc = _read(f)
        if not doc:
            continue
        n_own += 1 if doc.get("forestalert") else 0
        if last is None:
            ends = [x[-1]["hasta"] for x in (doc.get("satif") or {}).values() if x]
            last = max(ends) if ends else None
    return {"dias": len(files), "con_valores_propios": n_own, "ultima_lectura": last}


def _n(v: float) -> str:
    return f"{v:.1f}".replace(".", ",")


def report(satif_dir: Path, index: str = "fwi", hours: Iterable[int] = (6, 12, 18), desde: date | None = None,
           hasta: date | None = None, nivel: str | None = None, rounds: int = 200, balanced: bool = True) -> str:
    """Informe en Markdown (sirve para la consola y para el resumen de Actions)."""
    hours = tuple(hours)
    st = status(satif_dir)
    lines = ["## Comparación con el SATIF", ""]
    lines.append(f"Días registrados: {st['dias']} (con valores propios: {st['con_valores_propios']}). "
                 f"Última lectura del mapa oficial: {st['ultima_lectura'] or 'ninguna'}.")
    pairs = load_pairs(satif_dir, index=index, hours=hours, desde=desde, hasta=hasta, nivel=nivel)
    days = sorted({p[2] for p in pairs})
    lines.append(f"Índice propio: {index}; horas: {', '.join(f'{h} h' for h in hours)}"
                 + (f"; nivel: {nivel}" if nivel else "") + f". Casos: {len(pairs)} de {len(days)} días.")
    lines.append("")
    if not pairs:
        lines.append("Todavía no hay casos para comparar.")
        return "\n".join(lines)
    res = fit_thresholds([(v, k) for v, k, *_ in pairs], balanced=balanced)
    ci = bootstrap(pairs, rounds=rounds, balanced=balanced) if rounds > 0 else [None, None, None]
    lines.append("Casos por clase oficial: " + ", ".join(f"{CLASSES[k]} {res['conteos'][k]}" for k in range(4)) + ".")
    lines.append("")
    for lo, hi, c in res["limites"]:
        rng = ""
        if hi == lo + 1 and ci[lo]:
            rng = f" (intervalo 5–95 % remuestreando días: {_n(ci[lo][0])} a {_n(ci[lo][1])})"
        skipped = [CLASSES[k] for k in range(lo + 1, hi)]
        note = f" (no hubo casos «{'», «'.join(skipped)}»)" if skipped else ""
        lines.append(f"- De {CLASSES[lo]} a {CLASSES[hi]}{note}: {index} ≥ {_n(c)}{rng}")
    if not res["limites"]:
        lines.append("- Solo hay casos de una clase: no se puede calcular ningún corte.")
    lines.append("")
    lines.append(f"Con esos cortes la clase propia coincide con la oficial en el {100 * res['acierto']:.0f} % de los casos "
                 f"(equilibrado por clase: {100 * res['acierto_equilibrado']:.0f} %; a una clase o menos: "
                 f"{100 * res['a_una_clase']:.0f} %).")
    lines.append("")
    lines.append("Filas: clase oficial. Columnas: clase propia con esos cortes.")
    lines.append("")
    lines.append("| oficial \\ propia | " + " | ".join(CLASSES) + " |")
    lines.append("|---|" + "---|" * 4)
    for k in range(4):
        lines.append(f"| {CLASSES[k]} | " + " | ".join(str(x) for x in res["confusion"][k]) + " |")
    lines.append("")
    warn = []
    if len(days) < 30:
        warn.append(f"solo {len(days)} días (conviene al menos 30, con días de la época seca)")
    for k in range(1, 4):
        if res["conteos"][k] < 50:
            warn.append(f"pocos casos «{CLASSES[k]}» ({res['conteos'][k]})")
    if warn:
        lines.append("Cuidado: " + "; ".join(warn) + ". Los cortes pueden cambiar mucho con más datos.")
        lines.append("")
    lines.append("Estos cortes no son los umbrales oficiales: son los valores del FWI de ForestAlert "
                 "(Open-Meteo) que mejor reproducen las clases que publica el SATIF.")
    return "\n".join(lines)
