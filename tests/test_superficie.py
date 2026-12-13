"""Superficie aproximada (ha) de las alertas de deforestación: forestalert/superficie.py y la
misma lógica en site/superficie.js (se comparan las dos con node)."""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path

import pytest

from forestalert import superficie as S

ROOT = Path(__file__).resolve().parents[1]

INTEG = "Alertas integradas GFW (GLAD-L + GLAD-S2 + RADD)"
DIST = "DIST-ALERT (UMD, perturbación de vegetación)"


def _exact_m2(lat0: float, g: float) -> float:
    """Superficie exacta de una celda sobre el elipsoide WGS84 (latitud auténtica, q de Snyder)."""
    a = 6378137.0
    f = 1 / 298.257223563
    e2 = f * (2 - f)
    e = math.sqrt(e2)

    def q(p: float) -> float:
        s = math.sin(p)
        return s / (1 - e2 * s * s) + (1 / (2 * e)) * math.log((1 + e * s) / (1 - e * s))

    p1, p2 = math.radians(lat0 - g / 2), math.radians(lat0 + g / 2)
    return a * a * (1 - e2) * math.radians(g) / 2 * (q(p2) - q(p1))


def _center(index: int, g: float) -> float:
    """Centro de un píxel, redondeado a 5 decimales como en alertas.json."""
    return round((index + 0.5) * g, 5)


@pytest.mark.parametrize("lat", [0.0, 8.0, 9.7, 11.2, 45.0])
@pytest.mark.parametrize("g", [0.0001, 0.00025])
def test_area_de_la_celda_coincide_con_el_elipsoide(lat, g):
    assert S.area_celda_m2(lat, g) == pytest.approx(_exact_m2(lat, g), rel=1e-5)


def test_valores_de_referencia_en_costa_rica():
    # A 9,7° N: ~121,4 m² (10 m de GFW) y ~758,6 m² (30 m).
    assert S.area_celda_m2(9.7, 0.0001) == pytest.approx(121.377, abs=0.01)
    assert S.area_celda_m2(9.7, 0.00025) == pytest.approx(758.606, abs=0.01)


def test_reconoce_la_cuadricula_por_la_coordenada():
    # Puntos reales del listado de requerimientos (rama requerimientos, 13-12-2026).
    assert S.inferir_metros(9.62325, -83.87445) == 10
    assert S.inferir_metros(9.70385, -83.42705) == 10
    assert S.inferir_metros(9.62213, -83.88587) == 30
    assert S.inferir_metros(9.69363, -83.42963) == 30
    assert S.inferir_metros(9.6232, -83.8744) is None  # borde de píxel, no centro


def test_un_centro_de_30_m_nunca_parece_de_10_m():
    for k in range(-2000, 2000):
        v = _center(k, 0.00025)
        assert S.inferir_metros(v, v) == 30, v
    for k in range(-2000, 2000):
        v = _center(k, 0.0001)
        assert S.inferir_metros(v, v) == 10, v


def test_fuente_y_tabla_de_la_publicacion():
    assert S.metros_de_fuente(INTEG) == 10
    assert S.metros_de_fuente(DIST) == 30
    assert S.metros_de_fuente("gfw_integrated_alerts") == 10
    assert S.metros_de_fuente("umd_glad_dist_alerts") == 30
    assert S.metros_de_fuente("Otra fuente") is None
    assert S.metros_de_fuente("Otra fuente", {"Otra fuente": 30}) == 30
    assert S.metros_de_fuente(INTEG, {INTEG: 7}) == 10  # tamaño desconocido en la tabla: se ignora
    # Si la coordenada no es centro de la cuadrícula de su fuente, manda la coordenada.
    assert S.metros_del_punto(9.62213, -83.88587, INTEG) == 30
    assert S.pixel_m_de_datasets(["gfw_integrated_alerts", "umd_glad_dist_alerts", "otro"],
                                 {"gfw_integrated_alerts": INTEG, "umd_glad_dist_alerts": DIST}) == {INTEG: 10, DIST: 30}


def test_pixeles_de_una_fuente():
    i, j = 96232, -838745
    pts = [{"lat": _center(i + k, 0.0001), "lon": _center(j, 0.0001), "fuente": INTEG} for k in range(4)]
    res = S.superficie_de_puntos(pts)
    expected = sum(S.area_celda_m2((i + k + 0.5) * 0.0001, 0.0001) for k in range(4)) / 10000
    assert res["ha"] == pytest.approx(expected)
    assert res["n"] == {10: 4, 30: 0} and res["solape_ha"] == 0 and res["sin_tamano"] == 0
    # El mismo píxel dos veces (otra fecha) cuenta una vez.
    assert S.superficie_de_puntos(pts + pts[:1])["ha"] == pytest.approx(expected)


def test_solape_entre_fuentes_se_cuenta_una_vez():
    # Un píxel de 30 m (0,00025°) y, dentro de él, cuatro píxeles de 10 m: la unión es el de 30 m.
    i30, j30 = 38488, -335544  # 9.622° N, -83.886°
    lat0, lon0 = i30 * 0.00025, j30 * 0.00025  # esquina SO (múltiplo de 0,00005°)
    i10, j10 = round(lat0 / 0.0001), round(lon0 / 0.0001)
    assert abs(i10 * 0.0001 - lat0) < 1e-9 and abs(j10 * 0.0001 - lon0) < 1e-9
    big = {"lat": _center(i30, 0.00025), "lon": _center(j30, 0.00025), "fuente": DIST}
    small = [{"lat": _center(i10 + a, 0.0001), "lon": _center(j10 + b, 0.0001), "fuente": INTEG}
             for a in range(2) for b in range(2)]
    res = S.superficie_de_puntos([big] + small)
    a30 = S.area_celda_m2((i30 + 0.5) * 0.00025, 0.00025) / 10000
    assert res["ha"] == pytest.approx(a30, rel=1e-6)
    assert res["n"] == {10: 4, 30: 1}
    assert res["solape_ha"] == pytest.approx(res["suma_ha"] - a30, rel=1e-6)
    # Un píxel de 10 m que se sale del de 30 m (el tercero de la fila cruza su borde: 0,00025 = 2,5 × 0,0001).
    edge = {"lat": _center(i10, 0.0001), "lon": _center(j10 + 2, 0.0001), "fuente": INTEG}
    res2 = S.superficie_de_puntos([big, edge])
    half10 = S.area_celda_m2((i10 + 0.5) * 0.0001, 0.0001) / 10000 / 2
    assert res2["ha"] == pytest.approx(a30 + half10, rel=1e-4)


def test_puntos_sin_cuadricula_no_suman():
    res = S.superficie_de_puntos([{"lat": 9.6232, "lon": -83.8744}, {"lat": "x", "lon": 1}])
    assert res["ha"] == 0 and res["sin_tamano"] == 2


def test_requerimientos_reales_de_la_rama():
    # D-2026-0004 (79 puntos, 71 de 10 m y 8 de 30 m, parte solapada) del 13-12-2026: con unión
    # 1,1349 ha; sumando sin descontar el solape, ~1,47 ha.
    path = ROOT / "tests" / "datos" / "req_D-2026-0004.json"
    req = json.loads(path.read_text(encoding="utf-8"))
    res = S.superficie_de_puntos([{"lat": a, "lon": b} for a, b in req["puntos"]])
    assert res["n"] == {10: 71, 30: 8}
    assert res["ha"] == pytest.approx(1.1349, abs=5e-5)
    assert res["solape_ha"] == pytest.approx(0.3338, abs=5e-5)


def test_igual_que_la_pagina():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    req = json.loads((ROOT / "tests" / "datos" / "req_D-2026-0004.json").read_text(encoding="utf-8"))
    casos = [
        [{"lat": a, "lon": b} for a, b in req["puntos"]],
        [{"lat": 9.62325, "lon": -83.87445, "fuente": INTEG}, {"lat": 9.62213, "lon": -83.88587, "fuente": DIST}],
        [{"lat": 10.95005, "lon": -85.60005, "fuente": INTEG}],
        [],
    ]
    script = (
        "const S = require(process.argv[1]);"
        "const casos = JSON.parse(process.argv[2]);"
        "console.log(JSON.stringify(casos.map((c) => S.superficieDePuntos(c))));"
    )
    out = subprocess.run([node, "-e", script, str(ROOT / "site" / "superficie.js"), json.dumps(casos)],
                         check=True, capture_output=True, text=True).stdout
    js = json.loads(out)
    for caso, r in zip(casos, js):
        py = S.superficie_de_puntos(caso)
        assert r["ha"] == pytest.approx(py["ha"], rel=1e-12, abs=1e-15)
        assert r["solape_ha"] == pytest.approx(py["solape_ha"], rel=1e-9, abs=1e-12)
        assert {int(k): v for k, v in r["n"].items()} == py["n"]
        assert r["sin_tamano"] == py["sin_tamano"]


def test_superficie_en_js():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run([node, "--test", str(ROOT / "tests" / "superficie.test.cjs")], cwd=ROOT, check=True)
