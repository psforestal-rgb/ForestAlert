"""Proyección CRTM05 (EPSG:5367), sistema oficial de Costa Rica.

Mercator Transversa: latitud origen 0°, meridiano central -84°, k0 = 0.9999,
falso este 500 000 m, falso norte 0 m, elipsoide WGS84 (datum CR05).
Implementación con las series de Krüger de 6.º orden (Karney 2011) y la
transformación de datum EPSG "CR05 to WGS 84 (2)" (Helmert de 7 parámetros,
convención coordinate frame, precisión declarada 1 m): los resultados coinciden
con PROJ/QGIS al milímetro. El cambio de datum mueve las coordenadas < 1 m,
irrelevante frente al píxel de los satélites (375 m VIIRS, 1 km MODIS), pero se
aplica para que las coordenadas sean idénticas a las de un SIG.
"""

from __future__ import annotations

import math

A_WGS84 = 6378137.0
F_WGS84 = 1 / 298.257223563
LON0 = -84.0
K0 = 0.9999
FALSE_EASTING = 500000.0
FALSE_NORTHING = 0.0

# EPSG "CR05 to WGS 84 (2)": CR05 -> WGS84, convención coordinate frame.
_TX, _TY, _TZ = -0.16959, 0.35312, 0.51846  # m
_ARCSEC = math.pi / (180 * 3600)
_RX, _RY, _RZ = -0.03385 * _ARCSEC, 0.16325 * _ARCSEC, -0.03446 * _ARCSEC  # rad
_S = 0.03693e-6  # adimensional (ppm)
_E2 = F_WGS84 * (2 - F_WGS84)

_n = F_WGS84 / (2 - F_WGS84)
_e = math.sqrt(F_WGS84 * (2 - F_WGS84))
_A = A_WGS84 / (1 + _n) * (1 + _n**2 / 4 + _n**4 / 64 + _n**6 / 256)
_ALPHA = (
    _n / 2 - 2 * _n**2 / 3 + 5 * _n**3 / 16 + 41 * _n**4 / 180 - 127 * _n**5 / 288 + 7891 * _n**6 / 37800,
    13 * _n**2 / 48 - 3 * _n**3 / 5 + 557 * _n**4 / 1440 + 281 * _n**5 / 630 - 1983433 * _n**6 / 1935360,
    61 * _n**3 / 240 - 103 * _n**4 / 140 + 15061 * _n**5 / 26880 + 167603 * _n**6 / 181440,
    49561 * _n**4 / 161280 - 179 * _n**5 / 168 + 6601661 * _n**6 / 7257600,
    34729 * _n**5 / 80640 - 3418889 * _n**6 / 1995840,
    212378941 * _n**6 / 319334400,
)
_BETA = (
    _n / 2 - 2 * _n**2 / 3 + 37 * _n**3 / 96 - _n**4 / 360 - 81 * _n**5 / 512 + 96199 * _n**6 / 604800,
    _n**2 / 48 + _n**3 / 15 - 437 * _n**4 / 1440 + 46 * _n**5 / 105 - 1118711 * _n**6 / 3870720,
    17 * _n**3 / 480 - 37 * _n**4 / 840 - 209 * _n**5 / 4480 + 5569 * _n**6 / 90720,
    4397 * _n**4 / 161280 - 11 * _n**5 / 504 - 830251 * _n**6 / 7257600,
    4583 * _n**5 / 161280 - 108847 * _n**6 / 3991680,
    20648693 * _n**6 / 638668800,
)


def _geodetic_to_cart(lat: float, lon: float, h: float = 0.0) -> tuple[float, float, float]:
    phi, lam = math.radians(lat), math.radians(lon)
    nu = A_WGS84 / math.sqrt(1 - _E2 * math.sin(phi) ** 2)
    return (
        (nu + h) * math.cos(phi) * math.cos(lam),
        (nu + h) * math.cos(phi) * math.sin(lam),
        (nu * (1 - _E2) + h) * math.sin(phi),
    )


def _cart_to_geodetic(x: float, y: float, z: float) -> tuple[float, float]:
    lon = math.atan2(y, x)
    p = math.hypot(x, y)
    phi = math.atan2(z, p * (1 - _E2))
    for _ in range(10):
        nu = A_WGS84 / math.sqrt(1 - _E2 * math.sin(phi) ** 2)
        h = p / math.cos(phi) - nu
        new = math.atan2(z, p * (1 - _E2 * nu / (nu + h)))
        if abs(new - phi) < 1e-15:
            phi = new
            break
        phi = new
    return math.degrees(phi), math.degrees(lon)


def _helmert(x: float, y: float, z: float, inverse: bool) -> tuple[float, float, float]:
    """Helmert coordinate frame CR05->WGS84 (inverse=True: WGS84->CR05)."""
    if not inverse:
        m = 1 + _S
        return (
            _TX + m * (x + _RZ * y - _RY * z),
            _TY + m * (-_RZ * x + y + _RX * z),
            _TZ + m * (_RY * x - _RX * y + z),
        )
    x, y, z = x - _TX, y - _TY, z - _TZ
    m = 1 + _S
    # Inversa de la matriz de rotación de ángulo pequeño = su traspuesta (error ~1e-12).
    return (
        (x - _RZ * y + _RY * z) / m,
        (_RZ * x + y - _RX * z) / m,
        (-_RY * x + _RX * y + z) / m,
    )


def wgs84_to_cr05(lat: float, lon: float) -> tuple[float, float]:
    return _cart_to_geodetic(*_helmert(*_geodetic_to_cart(lat, lon), inverse=True))


def cr05_to_wgs84(lat: float, lon: float) -> tuple[float, float]:
    return _cart_to_geodetic(*_helmert(*_geodetic_to_cart(lat, lon), inverse=False))


def to_crtm05(lat: float, lon: float, datum_shift: bool = True) -> tuple[float, float]:
    """(lat, lon) WGS84 en grados -> (Este, Norte) CRTM05 en metros."""
    if datum_shift:
        lat, lon = wgs84_to_cr05(lat, lon)
    phi = math.radians(lat)
    lam = math.radians(lon - LON0)
    t = math.sinh(math.atanh(math.sin(phi)) - _e * math.atanh(_e * math.sin(phi)))
    xi_p = math.atan2(t, math.cos(lam))
    eta_p = math.atanh(math.sin(lam) / math.sqrt(1 + t * t))
    xi, eta = xi_p, eta_p
    for j, a in enumerate(_ALPHA, start=1):
        xi += a * math.sin(2 * j * xi_p) * math.cosh(2 * j * eta_p)
        eta += a * math.cos(2 * j * xi_p) * math.sinh(2 * j * eta_p)
    return FALSE_EASTING + K0 * _A * eta, FALSE_NORTHING + K0 * _A * xi


def from_crtm05(easting: float, northing: float, datum_shift: bool = True) -> tuple[float, float]:
    """(Este, Norte) CRTM05 en metros -> (lat, lon) WGS84 en grados."""
    xi = (northing - FALSE_NORTHING) / (K0 * _A)
    eta = (easting - FALSE_EASTING) / (K0 * _A)
    xi_p, eta_p = xi, eta
    for j, b in enumerate(_BETA, start=1):
        xi_p -= b * math.sin(2 * j * xi) * math.cosh(2 * j * eta)
        eta_p -= b * math.cos(2 * j * xi) * math.sinh(2 * j * eta)
    tau_p = math.sin(xi_p) / math.sqrt(math.sinh(eta_p) ** 2 + math.cos(xi_p) ** 2)
    lam = math.atan2(math.sinh(eta_p), math.cos(xi_p))
    # Iteración de Newton para tau = tan(phi) a partir de tau' (Karney 2011, ec. 19-21)
    tau = tau_p
    for _ in range(10):
        sigma = math.sinh(_e * math.atanh(_e * tau / math.sqrt(1 + tau * tau)))
        tau_i = tau * math.sqrt(1 + sigma * sigma) - sigma * math.sqrt(1 + tau * tau)
        d = (tau_p - tau_i) / math.sqrt(1 + tau_i * tau_i) * (1 + (1 - _e * _e) * tau * tau) / (
            (1 - _e * _e) * math.sqrt(1 + tau * tau)
        )
        tau += d
        if abs(d) < 1e-14:
            break
    lat, lon = math.degrees(math.atan(tau)), LON0 + math.degrees(lam)
    return cr05_to_wgs84(lat, lon) if datum_shift else (lat, lon)


def format_crtm05(lat: float, lon: float) -> str:
    e, n = to_crtm05(lat, lon)
    return f"E {e:.0f} · N {n:.0f}"
