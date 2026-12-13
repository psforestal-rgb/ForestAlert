"""Superficie aproximada (hectáreas) de las alertas de deforestación de Global Forest Watch.

GFW publica cada alerta como un píxel de una cuadrícula geográfica (EPSG:4326) y su API de
consultas devuelve el centro de cada píxel (latitude, longitude). Las cuadrículas, según los
recursos («assets») de cada conjunto en la Data API de GFW (ruta .../epsg-4326/10/N/...: teselas
de 10° con N píxeles por lado):

- gfw_integrated_alerts (GLAD-L + GLAD-S2 + RADD): 10°/100000 -> 0,0001° por píxel («10 m»;
  GFW remuestrea los píxeles de 30 m de GLAD-L a esta cuadrícula de 10 m).
- umd_glad_dist_alerts (DIST-ALERT): 10°/40000 -> 0,00025° por píxel («30 m»).

En grados, la superficie de un píxel depende de la latitud: a 9,7° N un píxel de 0,0001° mide
~11,06 m (N-S) × ~10,97 m (E-O) ≈ 121 m², y uno de 0,00025° ≈ 760 m². Se calcula con la
longitud de un grado de latitud y de longitud sobre el elipsoide WGS84 (fórmulas en serie de
coseno habituales, error < 1 m por grado), en la latitud del centro de cada fila de píxeles.

Solape: las dos fuentes pueden marcar el mismo terreno. Las dos cuadrículas comparten los bordes
cada 0,00005° (0,0001 = 2 × 0,00005 y 0,00025 = 5 × 0,00005, y las teselas empiezan en múltiplos
de 10°), así que la unión exacta se obtiene repartiendo cada píxel en subceldas de 0,00005° y
contando cada subcelda una sola vez. Con una sola cuadrícula basta contar píxeles distintos.

Es una superficie aproximada: suma el tamaño de los píxeles alertados, no mide el borde real de
la perturbación (un claro puede ocupar solo parte de un píxel, o tener partes que el satélite no
marcó).

Solo usa la biblioteca estándar (lo importa forestalert.requerimientos). La página tiene la misma
lógica en site/superficie.js; las pruebas comparan las dos.
"""

from __future__ import annotations

import math
from typing import Any, Iterable

# Metros nominales -> tamaño del píxel en grados (cuadrícula de GFW).
GRADOS = {10: 0.0001, 30: 0.00025}
# Subcelda común a las dos cuadrículas, para contar una sola vez el terreno que se solapa.
SUBCELDA = 0.00005
_FACTOR = {m: round(g / SUBCELDA) for m, g in GRADOS.items()}  # 10 -> 2, 30 -> 5

# Conjunto de GFW -> metros nominales del píxel (verificado en los recursos de la Data API).
DATASET_METROS = {
    "gfw_integrated_alerts": 10,
    "umd_glad_dist_alerts": 30,
}

# Tolerancia (fracción de píxel) para reconocer el centro de un píxel en una coordenada
# redondeada a 5 decimales (error máximo 0,000005°: 0,05 de un píxel de 10 m).
_TOL = 0.1


def metros_por_grado(lat: float) -> tuple[float, float]:
    """(metros por grado de latitud, metros por grado de longitud) en la latitud dada (WGS84)."""
    p = math.radians(lat)
    m_lat = 111132.92 - 559.82 * math.cos(2 * p) + 1.175 * math.cos(4 * p) - 0.0023 * math.cos(6 * p)
    m_lon = 111412.84 * math.cos(p) - 93.5 * math.cos(3 * p) + 0.118 * math.cos(5 * p)
    return m_lat, m_lon


def area_celda_m2(lat_centro: float, grados: float) -> float:
    """Superficie (m²) de una celda cuadrada de `grados` de lado centrada en esa latitud."""
    m_lat, m_lon = metros_por_grado(lat_centro)
    return (grados * m_lat) * (grados * m_lon)


def _es_centro(valor: float, grados: float) -> bool:
    frac = valor / grados - math.floor(valor / grados)
    return abs(frac - 0.5) <= _TOL


def inferir_metros(lat: float, lon: float) -> int | None:
    """Cuadrícula de un punto por la forma de su coordenada (para datos sin la fuente).

    Primero 10 m: el centro de un píxel de 30 m nunca es centro de uno de 10 m (cae a un cuarto
    de píxel), pero algunos centros de 10 m sí parecen centros de 30 m. None si no es centro de
    ninguna de las dos.
    """
    for m in (10, 30):
        g = GRADOS[m]
        if _es_centro(lat, g) and _es_centro(lon, g):
            return m
    return None


def metros_de_fuente(fuente: Any, pixel_m: dict[str, Any] | None = None) -> int | None:
    """Metros del píxel según el nombre de la fuente del punto (o None si no se sabe)."""
    if fuente is None:
        return None
    s = str(fuente)
    if pixel_m and s in pixel_m:
        try:
            m = int(pixel_m[s])
        except (TypeError, ValueError):
            m = None
        if m in GRADOS:
            return m
    if s in DATASET_METROS:
        return DATASET_METROS[s]
    low = s.lower()
    if "dist-alert" in low or "umd_glad_dist" in low:
        return 30
    if "integrad" in low or "gfw_integrated" in low:
        return 10
    return None


def metros_del_punto(lat: float, lon: float, fuente: Any = None, pixel_m: dict[str, Any] | None = None) -> int | None:
    """Metros del píxel: por la fuente si se conoce y la coordenada lo confirma; si no, por la coordenada."""
    m = metros_de_fuente(fuente, pixel_m)
    if m is not None and _es_centro(lat, GRADOS[m]) and _es_centro(lon, GRADOS[m]):
        return m
    return inferir_metros(lat, lon)


def pixel(lat: float, lon: float, metros: int) -> tuple[int, int]:
    """Índices (fila, columna) del píxel de la cuadrícula que contiene el punto."""
    g = GRADOS[metros]
    return math.floor(lat / g), math.floor(lon / g)


def superficie(pixeles: Iterable[tuple[int, int, int]]) -> dict[str, Any]:
    """Superficie de un conjunto de píxeles (metros, fila, columna), sin contar dos veces el solape.

    Devuelve {"ha", "suma_ha" (sin descontar solapes), "solape_ha", "n": {10: píxeles, 30: píxeles}}.
    """
    unicos: set[tuple[int, int, int]] = set()
    for m, i, j in pixeles:
        if m in GRADOS:
            unicos.add((int(m), int(i), int(j)))
    n = {m: 0 for m in GRADOS}
    suma = 0.0
    for m, i, _ in unicos:
        n[m] += 1
        g = GRADOS[m]
        suma += area_celda_m2((i + 0.5) * g, g)
    if sum(1 for m in GRADOS if n[m]) <= 1:
        union = suma
    else:
        celdas: set[tuple[int, int]] = set()
        for m, i, j in unicos:
            f = _FACTOR[m]
            for a in range(f):
                for b in range(f):
                    celdas.add((i * f + a, j * f + b))
        filas: dict[int, float] = {}
        union = 0.0
        for i, _ in celdas:
            if i not in filas:
                filas[i] = area_celda_m2((i + 0.5) * SUBCELDA, SUBCELDA)
            union += filas[i]
    return {
        "ha": union / 10000.0,
        "suma_ha": suma / 10000.0,
        "solape_ha": max(0.0, (suma - union) / 10000.0) if suma - union > 1e-6 else 0.0,
        "n": n,
    }


def superficie_de_puntos(puntos: Iterable[dict[str, Any]], pixel_m: dict[str, Any] | None = None) -> dict[str, Any]:
    """Superficie de puntos de deforestación del mapa ({lat, lon, fuente}).

    Además de lo de `superficie`, "sin_tamano" cuenta los puntos cuya cuadrícula no se reconoce
    (no suman superficie).
    """
    pix: list[tuple[int, int, int]] = []
    sin = 0
    for p in puntos:
        try:
            lat, lon = float(p["lat"]), float(p["lon"])
        except (KeyError, TypeError, ValueError):
            sin += 1
            continue
        m = metros_del_punto(lat, lon, p.get("fuente"), pixel_m)
        if m is None:
            sin += 1
            continue
        i, j = pixel(lat, lon, m)
        pix.append((m, i, j))
    out = superficie(pix)
    out["sin_tamano"] = sin
    return out


def pixel_m_de_datasets(dataset_ids: Iterable[str], etiquetas: dict[str, str]) -> dict[str, int]:
    """{etiqueta de la fuente en el mapa: metros} de los conjuntos con cuadrícula conocida."""
    out: dict[str, int] = {}
    for ds in dataset_ids:
        m = DATASET_METROS.get(ds)
        if m is not None:
            out[etiquetas.get(ds, ds)] = m
    return out
