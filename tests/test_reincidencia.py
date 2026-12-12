"""Registro de detecciones para la reincidencia (registro.py) y su cálculo en la página (JS)."""

from __future__ import annotations

import json
import shutil
import subprocess
from datetime import date, datetime, timezone
from pathlib import Path

import pytest

from forestalert import registro
from forestalert.registro import FIELDS, decode, encode, recover_register, update_register

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 12, 10, 18, 0, tzinfo=timezone.utc)
TODAY = date(2026, 12, 10)
TZ = "America/Costa_Rica"


def test_reincidencia_en_js():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run([node, "--test", str(ROOT / "tests" / "reincidencia.test.cjs")], cwd=ROOT, check=True)


def test_reincidencia_en_la_pagina():
    """Ventanas, tarjetas y radio en Ajustes del bloque de app.js (tests/reincidencia_app.test.cjs)."""
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run([node, "--test", str(ROOT / "tests" / "reincidencia_app.test.cjs")], cwd=ROOT, check=True)


def _snap(day, points):
    return {"version": 1, "fecha": day, "incendios": {"puntos": points, "focos": []}, "riesgo": None}


def _pt(lat, lon, fecha, producto="VIIRS_NOAA20_NRT"):
    return {"lat": lat, "lon": lon, "fecha": fecha, "producto": producto, "conf": "nominal", "frp": 3.0}


def test_encode_decode_round_trip():
    rows = [
        {"lat": 10.5, "lon": -85.4, "min": 100, "dia": "2026-12-01", "producto": "MODIS_NRT"},
        {"lat": 10.50001, "lon": -85.40002, "min": 50, "dia": "2026-11-30", "producto": "VIIRS_SNPP_NRT"},
    ]
    block = encode(rows)
    assert block["campos"] == FIELDS and block["dias"] == ["2026-11-30", "2026-12-01"]
    out = decode({"version": 1, **block})
    assert [r["min"] for r in out] == [50, 100]  # ordenado por hora
    assert out[1] == rows[0]
    assert decode({"campos": ["lat"]}) == [] and decode(None) == []
    # Filas mal formadas o con índices fuera de rango se descartan
    bad = {"version": 1, **block, "filas": block["filas"] + [[1, 2, 3, 9, 0], ["x", 2, 3, 0, 0], [1, 2]]}
    assert len(decode(bad)) == 2


def test_register_merges_history_dedupes_and_publishes(tmp_path):
    state = tmp_path / "state" / "registro.json"
    snaps = {
        "2026-12-09": _snap("2026-12-09", [_pt(10.5, -85.4, "2026-12-09T19:10Z")]),
        "2026-12-10": _snap("2026-12-10", [_pt(10.5, -85.4, "2026-12-10T08:00Z"),
                                           _pt(10.6, -85.3, "2026-12-10T08:00Z", "MODIS_NRT"),
                                           {"lat": 1, "lon": 2}]),  # sin fecha: se ignora
    }
    s = update_register(snaps, TZ, TODAY, tmp_path / "_site", state, 365, True, None, now=NOW)
    assert s == {"archivo": "data/historial/registro.json", "detecciones": 3, "inicio": "2026-12-09",
                 "retencion_dias": 365, "recortado": False}
    pub = json.loads((tmp_path / "_site" / "data" / "historial" / "registro.json").read_text(encoding="utf-8"))
    assert pub == json.loads(state.read_text(encoding="utf-8"))
    assert pub["zona_horaria"] == TZ and pub["inicio"] == "2026-12-09" and pub["generado"] == "2026-12-10T18:00Z"
    rows = decode(pub)
    assert sorted(r["dia"] for r in rows) == ["2026-12-09", "2026-12-10", "2026-12-10"]
    minute = int((datetime(2026, 12, 9, 19, 10, tzinfo=timezone.utc) - datetime(1970, 1, 1, tzinfo=timezone.utc))
                 .total_seconds() // 60)
    assert rows[0]["min"] == minute

    # Siguiente ejecución: el historial ya no tiene el 9 (p. ej. pasó de su retención), pero el
    # registro lo conserva; el mismo punto del 10 no se repite.
    snaps2 = {"2026-12-10": snaps["2026-12-10"]}
    s2 = update_register(snaps2, TZ, TODAY, tmp_path / "_site2", state, 365, True, None, now=NOW)
    assert s2["detecciones"] == 3 and s2["inicio"] == "2026-12-09"


def test_register_prunes_by_retention(tmp_path):
    state = tmp_path / "registro.json"
    old_rows = [{"lat": 10.5, "lon": -85.4, "min": 1, "dia": "2025-12-10", "producto": "MODIS_NRT"},
                {"lat": 10.5, "lon": -85.4, "min": 2, "dia": "2025-12-11", "producto": "MODIS_NRT"}]
    state.write_text(json.dumps({"version": 1, "inicio": "2025-12-01", **encode(old_rows)}), encoding="utf-8")
    s = update_register({}, TZ, TODAY, tmp_path / "_site", state, 365, True, None, now=NOW)
    # 365 días hasta el 10-12-2026 inclusive empiezan el 11-12-2025
    assert s["inicio"] == "2025-12-11" and s["detecciones"] == 1
    assert decode(json.loads(state.read_text(encoding="utf-8")))[0]["dia"] == "2025-12-11"


def test_register_without_history_starts_today(tmp_path):
    s = update_register({}, TZ, TODAY, tmp_path / "_site", tmp_path / "registro.json", 365, True, None, now=NOW)
    assert s["inicio"] == "2026-12-10" and s["detecciones"] == 0


def test_register_dry_run_does_not_touch_state(tmp_path):
    state = tmp_path / "state" / "registro.json"
    snaps = {"2026-12-10": _snap("2026-12-10", [_pt(10.5, -85.4, "2026-12-10T08:00Z")])}
    s = update_register(snaps, TZ, TODAY, tmp_path / "_site", state, 365, False, None, now=NOW)
    assert s["detecciones"] == 1 and not state.exists()
    assert (tmp_path / "_site" / "data" / "historial" / "registro.json").exists()


def test_register_cap_keeps_newest_and_moves_start(tmp_path, monkeypatch):
    monkeypatch.setattr(registro, "MAX_ROWS", 3)
    snaps = {
        "2026-12-08": _snap("2026-12-08", [_pt(10.5, -85.4, "2026-12-08T08:00Z")]),
        "2026-12-09": _snap("2026-12-09", [_pt(10.5, -85.4, "2026-12-09T08:00Z"), _pt(10.5, -85.5, "2026-12-09T09:00Z")]),
        "2026-12-10": _snap("2026-12-10", [_pt(10.5, -85.4, "2026-12-10T08:00Z"), _pt(10.5, -85.5, "2026-12-10T09:00Z")]),
    }
    s = update_register(snaps, TZ, TODAY, tmp_path / "_site", tmp_path / "r.json", 365, True, None, now=NOW)
    # Quedan las 3 más recientes (una del 9 y dos del 10); el 9 queda incompleto, así que la
    # cobertura empieza el 10.
    assert s["recortado"] is True and s["inicio"] == "2026-12-10" and s["detecciones"] == 2


class _Resp:
    def __init__(self, status, data=None):
        self.status_code = status
        self._data = data

    def json(self):
        return self._data


class _Session:
    def __init__(self, resp):
        self.resp = resp
        self.urls = []

    def get(self, url, timeout=None):
        self.urls.append(url)
        return self.resp


def test_recover_register_only_when_missing_and_valid(tmp_path):
    path = tmp_path / "registro.json"
    good = {"version": 1, "inicio": "2026-09-01", **encode([])}
    assert recover_register(path, "https://x/data/historial/registro.json", _Session(_Resp(200, good))) is True
    assert json.loads(path.read_text(encoding="utf-8"))["inicio"] == "2026-09-01"
    s = _Session(_Resp(200, good))
    assert recover_register(path, "https://x/r.json", s) is False and s.urls == []  # ya existe
    other = tmp_path / "otro.json"
    assert recover_register(other, "https://x/r.json", _Session(_Resp(404))) is False
    assert recover_register(other, "https://x/r.json", _Session(_Resp(200, {"version": 1, "campos": ["lat"]}))) is False
    assert recover_register(other, None) is False and not other.exists()
    assert registro.pages_register_url("https://d.github.io/r/data/historial") == \
        "https://d.github.io/r/data/historial/registro.json"
    assert registro.pages_register_url(None) is None


def test_run_once_publishes_register(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_dashboard import NOW as DASH_NOW
    from .test_dashboard import _app, fire

    monkeypatch.setattr(dash_mod, "_now", lambda: DASH_NOW)  # ventana de incendios fija, como en test_dashboard
    app = _app(tmp_path, [fire("f1", 9.70, -83.70, 10, frp=12.0)])
    app.run_once(site_dir=tmp_path / "_site")
    data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
    reg = data["historial"]["registro"]
    assert reg["archivo"] == "data/historial/registro.json" and reg["detecciones"] == 1
    assert reg["retencion_dias"] == 365  # recurrence_days por defecto
    assert (tmp_path / "state" / "registro.json").exists()
    pub = json.loads((tmp_path / "_site" / reg["archivo"]).read_text(encoding="utf-8"))
    assert decode(pub)[0]["dia"] == "2026-12-03"
    # El archivo del registro no se confunde con un día del historial
    idx = json.loads((tmp_path / "_site" / "data" / "historial" / "indice.json").read_text(encoding="utf-8"))
    assert [d["fecha"] for d in idx["dias"]] == ["2026-12-03"]
