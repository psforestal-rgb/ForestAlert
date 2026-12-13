"""Listado de requerimientos de verificación (forestalert/requerimientos.py)."""

from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

from forestalert import requerimientos as R
from forestalert.dashboard import compact_payload

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 12, 13, 12, 0, tzinfo=timezone.utc)
# Tapantí, dentro del área prioritaria de prueba; 1 km ≈ 0,009° de latitud.
LAT, LON = 9.70, -83.78
KM = 0.009


def areas():
    return [
        {"id": "cr-prioritaria", "nombre": "Tapantí – Los Quetzales", "nivel": "PRIORITARIA", "prioridad": 1},
        {"id": "cr-intermedia", "nombre": "Intermedia", "nivel": "INTERMEDIA", "prioridad": 2},
        {"id": "costa-rica", "nombre": "Costa Rica", "nivel": "BAJA", "prioridad": 3},
    ]


def fire(lat, lon, fecha, area="cr-prioritaria", prod="VIIRS_NOAA20_NRT", frp=5.0, foco=0, conf="nominal"):
    return {"lat": lat, "lon": lon, "fecha": fecha, "conf": conf, "frp": frp, "producto": prod,
            "satelite": "N20", "dn": "D", "area": area, "foco": foco, "crtm05": [0, 0]}


def defo(lat, lon, fecha, area="cr-prioritaria", fuente="GLAD-S2", zona=0, fuego=None):
    p = {"lat": lat, "lon": lon, "fecha": fecha, "conf": "high", "fuente": fuente, "area": area, "zona": zona}
    if fuego:
        p["fuego"] = fuego
    return p


def data(fires=(), defos=(), focos=None, zonas=None):
    return {
        "version": 2,
        "areas": areas(),
        "incendios": {"dias": 7, "focos": focos or [{"id": 0, "asp": "Dentro de ASP: PN Tapantí"}],
                      "puntos": list(fires), "truncado": False},
        "deforestacion": {"dias": 45, "zonas": zonas or [{"id": 0, "asp": "Fuera de ASP"}],
                          "puntos": list(defos), "truncado": False},
    }


def test_solo_el_area_prioritaria():
    d = data(fires=[fire(LAT, LON, "2026-12-12T18:00:00Z"),
                    fire(10.5, -85.4, "2026-12-12T18:00:00Z", area="costa-rica"),
                    fire(9.9, -84.0, "2026-12-12T18:00:00Z", area="cr-intermedia")])
    state, vistos, res = R.update(None, None, d, NOW)
    reqs = state["requerimientos"]
    assert [r["id"] for r in reqs] == ["F-2026-0001"]
    r = reqs[0]
    assert r["tipo"] == "incendio" and r["area"] == "cr-prioritaria" and r["n"] == 1
    assert r["asp"] == "Dentro de ASP: PN Tapantí"
    assert r["frp_max"] == 5.0 and r["conf"] == ["nominal"] and r["fuentes"] == ["VIIRS_NOAA20_NRT"]
    assert r["primera"] == r["ultima"] == "2026-12-12T18:00:00Z"
    assert r["creado"] == "2026-12-13T12:00:00Z"
    assert isinstance(r["crtm05"], list) and len(r["crtm05"]) == 2
    assert state["areas"] == {"cr-prioritaria": "Tapantí – Los Quetzales"}
    assert res == {"nuevos": 1, "actualizados": 0, "detecciones": 1}
    assert len(vistos["claves"]) == 1


def test_sin_area_prioritaria_no_crea_nada():
    d = data(fires=[fire(LAT, LON, "2026-12-12T18:00:00Z")])
    for a in d["areas"]:
        a["nivel"] = "BAJA"
    state, _, res = R.update(None, None, d, NOW)
    assert state["requerimientos"] == [] and res["detecciones"] == 0


def test_agrupa_por_distancia_y_tiempo():
    d = data(fires=[
        fire(LAT, LON, "2026-12-10T08:00:00Z"),
        fire(LAT + 1.5 * KM, LON, "2026-12-10T20:00:00Z", frp=30, conf="high", prod="GOES19_FDC"),  # 1,5 km: mismo
        fire(LAT + 3 * KM, LON, "2026-12-11T10:00:00Z"),  # 1,5 km del anterior: se encadena
        fire(LAT + 10 * KM, LON, "2026-12-11T10:00:00Z"),  # 7 km: otro requerimiento
        fire(LAT, LON, "2026-12-13T09:00:00Z"),  # mismo sitio, 47 h después de la última: mismo
    ])
    state, _, res = R.update(None, None, d, NOW)
    reqs = state["requerimientos"]
    assert [r["id"] for r in reqs] == ["F-2026-0001", "F-2026-0002"]
    a = reqs[0]
    assert a["n"] == 4 and a["frp_max"] == 30.0
    assert a["conf"] == ["high", "nominal"] and a["fuentes"] == ["GOES19_FDC", "VIIRS_NOAA20_NRT"]
    assert a["primera"] == "2026-12-10T08:00:00Z" and a["ultima"] == "2026-12-13T09:00:00Z"
    assert len(a["puntos"]) == 3  # posiciones distintas
    assert res == {"nuevos": 2, "actualizados": 0, "detecciones": 5}


def test_mismo_sitio_mas_de_48_h_despues_es_otro_requerimiento():
    d = data(fires=[fire(LAT, LON, "2026-12-01T08:00:00Z"), fire(LAT, LON, "2026-12-03T09:00:00Z")])
    state, _, _ = R.update(None, None, d, NOW)
    assert [r["n"] for r in state["requerimientos"]] == [1, 1]


def test_incendio_y_deforestacion_no_se_mezclan():
    d = data(fires=[fire(LAT, LON, "2026-12-12T08:00:00Z")], defos=[defo(LAT, LON, "2026-12-12")])
    state, _, _ = R.update(None, None, d, NOW)
    assert [(r["id"], r["tipo"]) for r in state["requerimientos"]] == [
        ("D-2026-0001", "deforestacion"), ("F-2026-0001", "incendio")]


def test_deforestacion_ventana_de_30_dias_y_cruce_con_fuego():
    d = data(defos=[
        defo(LAT, LON, "2026-11-01"),
        defo(LAT + KM, LON, "2026-11-25", fuego={"n": 1}),  # 24 días después y a 1 km
        defo(LAT, LON + 0.5 * KM, "2026-12-30"),  # 35 días después de la última: nuevo
    ])
    state, _, _ = R.update(None, None, d, NOW)
    reqs = state["requerimientos"]
    assert [r["n"] for r in reqs] == [2, 1]
    assert reqs[0]["fuego"] is True and "fuego" not in reqs[1]
    assert reqs[0]["primera"] == "2026-11-01T00:00:00Z" and reqs[0]["ultima"] == "2026-11-25T00:00:00Z"
    assert reqs[0]["asp"] == "Fuera de ASP" and "frp_max" not in reqs[0]


def test_filas_compactas_de_deforestacion():
    d = compact_payload(data(defos=[defo(LAT, LON, "2026-12-01"), defo(LAT, LON + KM, "2026-12-02")]))
    assert d["deforestacion"]["puntos"] == []
    state, _, _ = R.update(None, None, d, NOW)
    assert [r["n"] for r in state["requerimientos"]] == [2]


def test_no_cuenta_dos_veces_y_no_borra_lo_que_sale_del_mapa():
    d1 = data(fires=[fire(LAT, LON, "2026-12-12T08:00:00Z")])
    s1, v1, r1 = R.update(None, None, d1, NOW)
    s2, v2, r2 = R.update(s1, v1, d1, NOW)
    assert r2 == {"nuevos": 0, "actualizados": 0, "detecciones": 0}
    assert s2 == s1 and v2 == v1
    # La siguiente publicación ya no trae ese punto (salió de la ventana) y trae uno nuevo cerca.
    d3 = data(fires=[fire(LAT + 0.5 * KM, LON, "2026-12-13T07:00:00Z")])
    s3, v3, r3 = R.update(s2, v2, d3, NOW)
    assert r3 == {"nuevos": 0, "actualizados": 1, "detecciones": 1}
    assert [r["n"] for r in s3["requerimientos"]] == [2]
    # Otra sin ningún punto: el listado queda igual.
    s4, _, _ = R.update(s3, v3, data(), NOW)
    assert s4["requerimientos"] == s3["requerimientos"]


def test_numeracion_por_tipo_y_anio_sigue_tras_reiniciar():
    d = data(fires=[fire(LAT, LON, "2026-12-31T23:00:00Z"), fire(LAT + 20 * KM, LON, "2027-01-03T08:00:00Z")])
    s, v, _ = R.update(None, None, d, NOW)
    assert [r["id"] for r in s["requerimientos"]] == ["F-2026-0001", "F-2027-0001"]
    d2 = data(fires=[fire(LAT + 40 * KM, LON, "2027-01-04T08:00:00Z")])
    s2, _, _ = R.update(s, v, d2, NOW)
    assert s2["requerimientos"][-1]["id"] == "F-2027-0002"


def test_vistos_olvida_lo_viejo():
    old = data(fires=[fire(LAT, LON, "2026-06-01T08:00:00Z")])
    s, v, _ = R.update(None, None, old, datetime(2026, 6, 2, tzinfo=timezone.utc))
    assert len(v["claves"]) == 1
    s2, v2, _ = R.update(s, v, data(), NOW)
    assert v2["claves"] == {} and len(s2["requerimientos"]) == 1


def test_datos_incompletos_se_ignoran():
    bad = data(fires=[{"lat": None, "lon": LON, "fecha": "2026-12-12T08:00:00Z", "area": "cr-prioritaria"},
                      {"lat": LAT, "lon": LON, "fecha": "no es fecha", "area": "cr-prioritaria"},
                      "texto"])
    bad["deforestacion"] = None
    state, _, res = R.update(None, None, bad, NOW)
    assert state["requerimientos"] == [] and res["detecciones"] == 0


def test_limite_de_posiciones_guardadas(monkeypatch):
    monkeypatch.setattr(R, "MAX_PUNTOS", 3)
    pts = [fire(LAT + i * 0.0005, LON, f"2026-12-12T0{i}:00:00Z") for i in range(6)]
    state, _, _ = R.update(None, None, data(fires=pts), NOW)
    r = state["requerimientos"][0]
    assert r["n"] == 6 and len(r["puntos"]) == 3


def test_linea_de_comandos(tmp_path):
    alertas = tmp_path / "alertas.json"
    alertas.write_text(json.dumps(data(fires=[fire(LAT, LON, "2026-12-12T08:00:00Z")])), encoding="utf-8")
    reg = tmp_path / "registro"
    cmd = [sys.executable, "-m", "forestalert.requerimientos", "--alertas", str(alertas), "--dir", str(reg)]
    out = subprocess.run(cmd, cwd=ROOT, check=True, capture_output=True, text=True)
    assert "1 nuevos" in out.stdout
    first = (reg / R.ARCHIVO).read_text(encoding="utf-8")
    assert json.loads(first)["requerimientos"][0]["id"] == "F-2026-0001"
    assert (reg / R.ARCHIVO_VISTOS).exists()
    # Sin detecciones nuevas no reescribe el archivo (así no hay commit).
    out2 = subprocess.run(cmd, cwd=ROOT, check=True, capture_output=True, text=True)
    assert "0 nuevos" in out2.stdout
    assert (reg / R.ARCHIVO).read_text(encoding="utf-8") == first
    bad = tmp_path / "malo.json"
    bad.write_text("[]", encoding="utf-8")
    fail = subprocess.run([sys.executable, "-m", "forestalert.requerimientos", "--alertas", str(bad), "--dir", str(reg)],
                          cwd=ROOT, capture_output=True, text=True)
    assert fail.returncode == 1 and "no es un alertas.json" in fail.stderr


def test_el_modulo_solo_usa_la_biblioteca_estandar():
    # El job de verificación lo corre sin instalar dependencias.
    code = ("import sys, forestalert.requerimientos; "
            "bad=[m for m in ('yaml','requests','numpy','h5py') if m in sys.modules]; "
            "print(','.join(bad)); sys.exit(1 if bad else 0)")
    r = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


# ------------------------------------------------------------------ superficie (ha)
INTEG = "Alertas integradas GFW (GLAD-L + GLAD-S2 + RADD)"
DIST = "DIST-ALERT (UMD, perturbación de vegetación)"


def _c(k, g):
    """Centro de un píxel de la cuadrícula de GFW, redondeado como en alertas.json."""
    return round((k + 0.5) * g, 5)


def test_superficie_de_un_requerimiento_de_deforestacion():
    from forestalert import superficie as S
    i10, j10 = 97000, -837800  # ~9,70° N, -83,78°
    pts = [defo(_c(i10 + k, 0.0001), _c(j10, 0.0001), "2026-12-01", fuente=INTEG) for k in range(3)]
    # El mismo terreno, otra fecha (GFW actualizó el píxel): no suma superficie.
    pts.append(defo(_c(i10, 0.0001), _c(j10, 0.0001), "2026-12-05", fuente=INTEG))
    d = data(defos=pts)
    d["deforestacion"]["pixel_m"] = {INTEG: 10, DIST: 30}
    state, _, _ = R.update(None, None, d, NOW)
    r = state["requerimientos"][0]
    assert r["n"] == 4
    assert r["pixeles"] == {"10": [[i10, j10], [i10 + 1, j10], [i10 + 2, j10]]}
    expected = sum(S.area_celda_m2((i10 + k + 0.5) * 0.0001, 0.0001) for k in range(3)) / 10000
    assert r["area_ha"] == round(expected, 4)
    assert "area_minima" not in r
    assert all("_pixset" not in x for x in state["requerimientos"])

    # Una detección de DIST-ALERT que cubre esos píxeles: se cuenta una vez el terreno común.
    i30, j30 = (i10 * 2) // 5, (j10 * 2) // 5
    d2 = data(defos=[defo(_c(i30, 0.00025), _c(j30, 0.00025), "2026-12-08", fuente=DIST)])
    state2, _, res = R.update(state, None, d2, NOW)
    r2 = state2["requerimientos"][0]
    assert res["detecciones"] == 1 and r2["n"] == 5
    assert r2["pixeles"]["30"] == [[i30, j30]]
    cells = [(10, i10 + k, j10) for k in range(3)] + [(30, i30, j30)]
    assert r2["area_ha"] == round(S.superficie(cells)["ha"], 4)
    assert r2["area_ha"] < round(S.superficie(cells)["suma_ha"], 4)


def test_superficie_de_requerimientos_anteriores_desde_sus_puntos():
    # Formato de la rama antes de este cambio: sin «pixeles» ni «area_ha».
    viejo = {
        "version": 1, "contadores": {"D-2026": 2},
        "requerimientos": [
            {"id": "D-2026-0001", "tipo": "deforestacion", "area": "cr-prioritaria", "lat": 9.6232, "lon": -83.87,
             "primera": "2026-11-08T00:00:00Z", "ultima": "2026-11-17T00:00:00Z", "n": 3, "fuentes": [INTEG, DIST],
             "conf": ["high"], "puntos": [[9.62325, -83.87445], [9.62335, -83.87445], [9.62213, -83.88587]],
             "creado": "2026-12-13T06:36:32Z", "actualizado": "2026-12-13T06:36:32Z"},
            {"id": "D-2026-0002", "tipo": "deforestacion", "area": "cr-prioritaria", "lat": 9.7, "lon": -83.8,
             "primera": "2026-11-08T00:00:00Z", "ultima": "2026-11-08T00:00:00Z", "n": 250, "fuentes": [INTEG],
             "conf": ["high"], "puntos": [[9.73675, -83.82955]],
             "creado": "2026-12-13T06:36:32Z", "actualizado": "2026-12-13T06:36:32Z"},
            {"id": "F-2026-0001", "tipo": "incendio", "area": "cr-prioritaria", "lat": 9.7, "lon": -83.8,
             "primera": "2026-12-01T00:00:00Z", "ultima": "2026-12-01T00:00:00Z", "n": 1, "fuentes": ["X"],
             "conf": [], "puntos": [[9.7, -83.8]], "creado": "2026-12-13T06:36:32Z"},
        ],
    }
    state, _, res = R.update(viejo, {"claves": {}}, data(), NOW)
    assert res["detecciones"] == 0
    r1, r2, f1 = state["requerimientos"]
    assert {k: len(v) for k, v in r1["pixeles"].items()} == {"10": 2, "30": 1}
    assert r1["area_ha"] == 0.1002 and "area_minima" not in r1
    assert r1["actualizado"] == "2026-12-13T06:36:32Z", "rellenar la superficie no es una detección nueva"
    assert r2["area_minima"] is True, "250 detecciones y un solo punto guardado: superficie mínima"
    assert r2["area_ha"] == 0.0121
    assert "pixeles" not in f1 and "area_ha" not in f1
    # Con los píxeles ya guardados no se recalcula desde los puntos.
    again, _, _ = R.update(state, {"claves": {}}, data(), NOW)
    assert again == state


def test_superficie_minima_con_puntos_sin_cuadricula_y_tope(monkeypatch):
    d = data(defos=[defo(LAT, LON, "2026-12-01")])  # 9.70, -83.78: no es centro de un píxel de GFW
    state, _, _ = R.update(None, None, d, NOW)
    r = state["requerimientos"][0]
    assert r["area_minima"] is True and r["area_ha"] == 0
    monkeypatch.setattr(R, "MAX_PIXELES", 2)
    pts = [defo(_c(97000 + k, 0.0001), _c(-837800, 0.0001), "2026-12-01", fuente=INTEG) for k in range(3)]
    state, _, _ = R.update(None, None, data(defos=pts), NOW)
    r = state["requerimientos"][0]
    assert len(r["pixeles"]["10"]) == 2 and r["area_minima"] is True
