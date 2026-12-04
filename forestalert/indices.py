"""Índices meteorológicos de peligro de incendio (funciones puras, sin dependencias).

- Fosberg Fire Weather Index (FFWI; Fosberg 1978): horario, con temperatura,
  humedad relativa y viento. Es el índice de los avisos de ForestAlert.
- Chandler Burning Index (CBI; Chandler et al. 1983): horario, con temperatura y
  humedad relativa. Fórmula y clases usadas por el Servicio Meteorológico de EE. UU.
- Sistema canadiense del Fire Weather Index (FWI; Van Wagner 1987): diario, con
  la temperatura, la humedad y el viento del mediodía local y la lluvia de las 24 h
  anteriores. Arrastra de un día a otro tres códigos de humedad del combustible
  (FFMC, DMC y DC), así que necesita el valor del día anterior.

Las ecuaciones del FWI siguen la implementación de referencia de xclim (que
replica el código R de cffdrs del Servicio Forestal Canadiense) y los factores de
duración del día por latitud de GFWED (Field et al. 2015): entre 15° S y 15° N se
usan 9 h (DMC) y 1,39 (DC), que es el caso de todo Costa Rica.

Las clases que acompañan a CBI y FWI son las publicadas para esos índices
(CBI: NWS de EE. UU.; FWI: clasificación armonizada de EFFIS para Europa). Ninguna
está calibrada para Costa Rica: sirven de referencia, no de umbral de aviso.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

# Valores de arranque estándar de los códigos (inicio de temporada, Van Wagner 1987).
FFMC_START = 85.0
DMC_START = 6.0
DC_START = 15.0

# Clases de referencia: (nombre, valor mínimo), de menor a mayor.
CBI_CLASSES: list[tuple[str, float]] = [
    ("bajo", 0.0),
    ("moderado", 50.0),
    ("alto", 75.0),
    ("muy alto", 90.0),
    ("extremo", 97.5),
]
FWI_CLASSES: list[tuple[str, float]] = [
    ("muy bajo", 0.0),
    ("bajo", 5.2),
    ("moderado", 11.2),
    ("alto", 21.3),
    ("muy alto", 38.0),
    ("extremo", 50.0),
]

# Factores por latitud (GFWED; los mismos que xclim). Índice 0 = enero.
_DAY_LENGTHS = (
    (11.5, 10.5, 9.2, 7.9, 6.8, 6.2, 6.5, 7.4, 8.7, 10.0, 11.2, 11.8),  # 90° S a 30° S
    (10.1, 9.6, 9.1, 8.5, 8.1, 7.8, 7.9, 8.3, 8.9, 9.4, 9.9, 10.2),  # 30° S a 15° S
    (9.0,) * 12,  # 15° S a 15° N
    (7.9, 8.4, 8.9, 9.5, 9.9, 10.2, 10.1, 9.7, 9.1, 8.6, 8.1, 7.8),  # 15° N a 30° N
    (6.5, 7.5, 9.0, 12.8, 13.9, 13.9, 12.4, 10.9, 9.4, 8.0, 7.0, 6.0),  # 30° N a 90° N
)
_DAY_LENGTH_FACTORS = (
    (6.4, 5.0, 2.4, 0.4, -1.6, -1.6, -1.6, -1.6, -1.6, 0.9, 3.8, 5.8),  # 90° S a 15° S
    (1.39,) * 12,  # 15° S a 15° N
    (-1.6, -1.6, -1.6, 0.9, 3.8, 5.8, 6.4, 5.0, 2.4, 0.4, -1.6, -1.6),  # 15° N a 90° N
)


def classify(value: float | None, classes: list[tuple[str, float]]) -> str | None:
    """Nombre de la clase de `value` (la de mayor mínimo que no lo supera)."""
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return None
    name = classes[0][0]
    for n, lo in classes:
        if value >= lo:
            name = n
    return name


# --------------------------------------------------------------------- horarios
def fosberg_ffwi(temp_f: float, rh: float, wind_mph: float) -> float:
    """FFWI de Fosberg. Temperatura en °F, humedad relativa en %, viento en mph."""
    h = min(100.0, max(0.0, rh))
    t = temp_f
    if h < 10:
        m = 0.03229 + 0.281073 * h - 0.000578 * h * t
    elif h <= 50:
        m = 2.22749 + 0.160107 * h - 0.01478 * t
    else:
        m = 21.0606 + 0.005565 * h * h - 0.00035 * h * t - 0.483199 * h
    m = max(0.0, m)
    x = m / 30.0
    eta = max(0.0, 1 - 2 * x + 1.5 * x * x - 0.5 * x ** 3)
    return eta * math.sqrt(1 + wind_mph * wind_mph) / 0.3002


def chandler_cbi(temp_c: float, rh: float) -> float:
    """Chandler Burning Index. Temperatura en °C, humedad relativa en %.

    CBI = ((110 - 1,373·HR) - 0,54·(10,20 - T)) · (124 · 10^(-0,0142·HR)) / 60.
    Con humedad muy alta la fórmula da negativos: se devuelven como 0.
    """
    h = min(100.0, max(0.0, rh))
    cbi = ((110.0 - 1.373 * h) - 0.54 * (10.20 - temp_c)) * (124.0 * 10 ** (-0.0142 * h)) / 60.0
    return max(0.0, cbi)


# --------------------------------------------------------------- FWI canadiense
def _band(lat: float, bounds: tuple[float, ...]) -> int:
    for i, b in enumerate(bounds):
        if lat < b:
            return i
    return len(bounds)


def day_length(lat: float, month: int) -> float:
    """Duración efectiva del día para el DMC (GFWED)."""
    # Límites: -30, -15, 15, 30 (mismo reparto que xclim._day_length).
    return _DAY_LENGTHS[_band(lat, (-30.0, -15.0, 15.0, 30.0))][month - 1]


def day_length_factor(lat: float, month: int) -> float:
    """Factor de duración del día para el DC (GFWED)."""
    return _DAY_LENGTH_FACTORS[_band(lat, (-15.0, 15.0))][month - 1]


def ffmc_step(ffmc0: float, temp: float, rh: float, wind: float, rain: float) -> float:
    """Fine Fuel Moisture Code del día (Van Wagner 1987, ecuaciones 1-10)."""
    h = min(100.0, max(0.0, rh))
    mo = 147.2 * (101.0 - ffmc0) / (59.5 + ffmc0)
    if rain > 0.5:
        rf = rain - 0.5
        wet = 42.5 * rf * math.exp(-100.0 / (251.0 - mo)) * (1.0 - math.exp(-6.93 / rf))
        if mo > 150.0:
            mo = mo + wet + 0.0015 * (mo - 150.0) ** 2 * math.sqrt(rf)
        else:
            mo = mo + wet
        mo = min(mo, 250.0)
    ed = 0.942 * h ** 0.679 + 11.0 * math.exp((h - 100.0) / 10.0) + 0.18 * (21.1 - temp) * (1.0 - math.exp(-0.115 * h))
    if mo > ed:
        kl = 0.424 * (1.0 - (h / 100.0) ** 1.7) + 0.0694 * math.sqrt(wind) * (1.0 - (h / 100.0) ** 8)
        kd = kl * 0.581 * math.exp(0.0365 * temp)
        m = ed + (mo - ed) / 10.0 ** kd
    elif mo < ed:
        ew = 0.618 * h ** 0.753 + 10.0 * math.exp((h - 100.0) / 10.0) + 0.18 * (21.1 - temp) * (1.0 - math.exp(-0.115 * h))
        if mo < ew:
            kl = 0.424 * (1.0 - ((100.0 - h) / 100.0) ** 1.7) + 0.0694 * math.sqrt(wind) * (1.0 - ((100.0 - h) / 100.0) ** 8)
            kw = kl * 0.581 * math.exp(0.0365 * temp)
            m = ew - (ew - mo) / 10.0 ** kw
        else:
            m = mo
    else:
        m = mo
    return min(101.0, max(0.0, 59.5 * (250.0 - m) / (147.2 + m)))


def dmc_step(dmc0: float, temp: float, rh: float, rain: float, month: int, lat: float) -> float:
    """Duff Moisture Code del día (ecuaciones 11-17)."""
    h = min(100.0, max(0.0, rh))
    rk = 0.0 if temp < -1.1 else 1.894 * (temp + 1.1) * (100.0 - h) * day_length(lat, month) * 1e-4
    if rain > 1.5:
        rw = 0.92 * rain - 1.27
        wmi = 20.0 + 280.0 / math.exp(0.023 * dmc0)
        if dmc0 <= 33.0:
            b = 100.0 / (0.5 + 0.3 * dmc0)
        elif dmc0 <= 65.0:
            b = 14.0 - 1.3 * math.log(dmc0)
        else:
            b = 6.2 * math.log(dmc0) - 17.2
        wmr = wmi + 1000.0 * rw / (48.77 + b * rw)
        pr = 43.43 * (5.6348 - math.log(wmr - 20.0))
    else:
        pr = dmc0
    pr = max(pr, 0.0)
    return max(pr + rk, 0.0)


def dc_step(dc0: float, temp: float, rain: float, month: int, lat: float) -> float:
    """Drought Code del día (ecuaciones 18-23)."""
    t = max(temp, -2.8)
    pe = max((0.36 * (t + 2.8) + day_length_factor(lat, month)) / 2.0, 0.0)
    if rain > 2.8:
        rw = 0.83 * rain - 1.27
        smi = 800.0 * math.exp(-dc0 / 400.0)
        dr = dc0 - 400.0 * math.log(1.0 + 3.937 * rw / smi)
        return dr + pe if dr > 0.0 else pe
    return dc0 + pe


def isi_from(ffmc: float, wind: float) -> float:
    """Initial Spread Index (ecuaciones 24-26)."""
    mo = 147.2 * (101.0 - ffmc) / (59.5 + ffmc)
    ff = 19.1152 * math.exp(-0.1386 * mo) * (1.0 + mo ** 5.31 / 49300000.0)
    return ff * math.exp(0.05039 * wind)


def bui_from(dmc: float, dc: float) -> float:
    """Build Up Index (ecuación 27)."""
    if dmc == 0 and dc == 0:
        return 0.0
    if dmc <= 0.4 * dc:
        bui = 0.8 * dc * dmc / (dmc + 0.4 * dc)
    else:
        bui = dmc - (1.0 - 0.8 * dc / (dmc + 0.4 * dc)) * (0.92 + (0.0114 * dmc) ** 1.7)
    return max(bui, 0.0)


def fwi_from(isi: float, bui: float) -> float:
    """Fire Weather Index (ecuaciones 28-30)."""
    if bui <= 80.0:
        bb = 0.1 * isi * (0.626 * bui ** 0.809 + 2.0)
    else:
        bb = 0.1 * isi * (1000.0 / (25.0 + 108.64 / math.exp(0.023 * bui)))
    if bb <= 1.0:
        return bb
    return math.exp(2.72 * (0.434 * math.log(bb)) ** 0.647)


@dataclass(frozen=True)
class FwiCodes:
    """Códigos de humedad que se arrastran de un día al siguiente."""

    ffmc: float = FFMC_START
    dmc: float = DMC_START
    dc: float = DC_START


@dataclass(frozen=True)
class FwiDay:
    codes: FwiCodes
    isi: float
    bui: float
    fwi: float


def fwi_day(prev: FwiCodes, temp: float, rh: float, wind_kmh: float, rain_mm: float, month: int, lat: float) -> FwiDay:
    """Un día del sistema FWI con la meteorología del mediodía local.

    temp en °C, rh en %, wind_kmh en km/h y rain_mm = lluvia de las 24 h hasta el mediodía.
    """
    wind = max(0.0, wind_kmh)
    rain = max(0.0, rain_mm)
    codes = FwiCodes(
        ffmc=ffmc_step(prev.ffmc, temp, rh, wind, rain),
        dmc=dmc_step(prev.dmc, temp, rh, rain, month, lat),
        dc=dc_step(prev.dc, temp, rain, month, lat),
    )
    isi = isi_from(codes.ffmc, wind)
    bui = bui_from(codes.dmc, codes.dc)
    return FwiDay(codes=codes, isi=isi, bui=bui, fwi=fwi_from(isi, bui))
