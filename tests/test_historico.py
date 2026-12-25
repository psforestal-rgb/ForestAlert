"""Carga histórica del listado de verificación (requerimientos.update_historico, historico.py,
GfwSource.fetch_range y scripts/carga-historica.sh)."""

from __future__ import annotations

import json
import re
import math
import os
import shutil
import subprocess
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from forestalert import historico as H
from forestalert import requerimientos as R
from forestalert import superficie as sup
from forestalert.config import load_config
from forestalert.sources.gfw import DATASET_LABELS, GfwSource

from .conftest import FakeResponse

ROOT = Path(__file__).resolve().parents[1]
BASE = "https://data-api.globalforestwatch.org"
NOW = datetime(2026, 12, 15, 14, 0, tzinfo=timezone.utc)
LAT, LON = 9.70, -83.78  # dentro del área prioritaria (Tapantí)
KM = 0.009
INTEG = DATASET_LABELS["gfw_integrated_alerts"]
DIST = DATASET_LABELS["umd_glad_dist_alerts"]


def areas():
    return [{"id": "cr-prioritaria", "nombre": "Prioritaria", "nivel": "PRIORITARIA", "prioridad": 1},
            {"id": "costa-rica", "nombre": "Costa Rica", "nivel": "BAJA", "prioridad": 3}]


def centro(v, metros):
    """Centro del píxel de la cuadrícula de GFW que contiene v (como vienen las alertas reales)."""
    g = sup.GRADOS[metros]
    return (math.floor(v / g) + 0.5) * g


def px(lat, lon, fecha, fuente=INTEG, area="cr-prioritaria"):
    m = 30 if fuente == DIST else 10
    return {"lat": round(centro(lat, m), 5), "lon": round(centro(lon, m), 5), "fecha": fecha, "conf": "high",
            "fuente": fuente, "area": area}


def data(puntos, fires=()):
    return {"areas": areas(), "incendios": {"focos": [], "puntos": list(fires)},
            "deforestacion": {"zonas": [], "puntos": list(puntos),
                              "pixel_m": {INTEG: 10, DIST: 30}}}


def existente():
    """Listado como el de hoy: un requerimiento de deforestación del 10 de noviembre, cerrado."""
    d = data([px(LAT, LON, "2026-11-10"), px(LAT + 0.0001, LON, "2026-11-12")])
    state, vistos, _ = R.update(None, None, d, datetime(2026, 12, 13, 6, 36, tzinfo=timezone.utc))
    return state, vistos


# ------------------------------------------------------------------ update_historico
def test_carga_historica_abre_historicos_y_amplia_sin_reabrir():
    state, vistos = existente()
    antes = {r["id"]: dict(r) for r in state["requerimientos"]}
    hist = data([
        px(LAT + 0.0002, LON, "2026-10-25"),              # junto a D-2026-0001 (2 km, 30 días): se le suma
        px(LAT + 0.0001, LON, "2026-11-12"),               # ya contado (vistos) y fuera del periodo
        px(LAT + 10 * KM, LON, "2026-06-01"),              # lejos: requerimiento histórico nuevo
        px(LAT + 10 * KM + 0.0001, LON, "2026-06-03"),     # se agrupa con el anterior
        px(LAT + 10 * KM, LON + 0.00025, "2026-06-03", fuente=DIST),
        px(LAT - 10 * KM, LON, "2026-04-30"),              # antes de «desde»
        px(9.0, -85.0, "2026-07-01", area="costa-rica"),    # fuera del área prioritaria
    ], fires=[{"lat": LAT, "lon": LON, "fecha": "2026-07-01T10:00:00Z", "producto": "VIIRS_NOAA20_NRT",
               "area": "cr-prioritaria", "foco": 0}])
    new, nv, res = R.update_historico(state, vistos, hist, "2026-05-01", "2026-10-31", NOW)
    reqs = {r["id"]: r for r in new["requerimientos"]}
    assert sorted(reqs) == ["D-2026-0001", "D-2026-0002"]
    d1 = reqs["D-2026-0001"]
    assert d1["primera"] == "2026-10-25T00:00:00Z" and d1["n"] == antes["D-2026-0001"]["n"] + 1
    # No reabre una verificación cerrada: «actualizado» no cambia y no se marca histórico.
    assert d1["actualizado"] == antes["D-2026-0001"]["actualizado"]
    assert "historica" not in d1 and d1["n_historico"] == 1
    assert d1["area_ha"] > antes["D-2026-0001"]["area_ha"]
    d2 = reqs["D-2026-0002"]
    assert d2["historica"] is True and d2["n"] == 3 and d2["n_historico"] == 3
    assert (d2["primera"], d2["ultima"]) == ("2026-06-01T00:00:00Z", "2026-06-03T00:00:00Z")
    assert d2["fuentes"] == sorted([INTEG, DIST])
    # 2 píxeles de 10 m + 1 de 30 m (sin solape) ≈ 0,0244 + 0,0759 ha
    assert 0.09 < d2["area_ha"] < 0.11
    assert d2["creado"] == d2["actualizado"] == "2026-12-15T14:00:00Z"
    assert new["contadores"] == {"D-2026": 2}
    assert res["detecciones"] == 4 and res["nuevos"] == 1 and res["ampliados"] == ["D-2026-0001"]
    assert res["ids"] == ["D-2026-0002"] and res["detecciones_periodo"] == 4 and res["ya_contadas"] == 0
    assert res["por_mes"] == {"2026-06": {"requerimientos": 1, "area_ha": d2["area_ha"], "pixeles": 3}}
    carga = new["cargas_historicas"][-1]
    assert (carga["desde"], carga["hasta"], carga["detecciones"], carga["nuevos"]) == ("2026-05-01", "2026-10-31", 4, 1)
    # vistos olvida lo de más de VISTOS_DIAS (190) días: junio ya no está, octubre sí.
    fechas = sorted(k.split("|")[2] for k in nv["claves"])
    assert "2026-06-01" not in fechas and "2026-10-25" in fechas


def test_repetir_la_carga_no_duplica_aunque_vistos_haya_olvidado():
    state, vistos = existente()
    hist = data([px(LAT + 10 * KM, LON, "2026-06-01"), px(LAT + 20 * KM, LON, "2026-09-20")])
    s1, v1, r1 = R.update_historico(state, vistos, hist, "2026-05-01", "2026-10-31", NOW)
    assert r1["nuevos"] == 2
    s2, v2, r2 = R.update_historico(s1, v1, hist, "2026-05-01", "2026-10-31", NOW + timedelta(days=1))
    assert r2["detecciones"] == 0 and r2["nuevos"] == 0 and r2["en_cargas_previas"] == 2
    assert s2["requerimientos"] == s1["requerimientos"]
    assert len(s2["cargas_historicas"]) == 1  # una carga sin efecto no se vuelve a anotar
    # Un periodo solapado solo suma lo que queda fuera de lo ya cargado.
    s3, _, r3 = R.update_historico(s2, v2, data(hist["deforestacion"]["puntos"] + [px(LAT + 30 * KM, LON, "2026-04-20")]),
                                   "2026-04-01", "2026-10-31", NOW + timedelta(days=2))
    assert r3["detecciones"] == 1 and r3["nuevos"] == 1
    assert [c["desde"] for c in s3["cargas_historicas"]] == ["2026-05-01", "2026-04-01"]


def test_ejecucion_normal_tras_la_carga():
    state, vistos = existente()
    hist = data([px(LAT + 10 * KM, LON, "2026-06-01"), px(LAT + 20 * KM, LON, "2026-10-20")])
    s1, v1, _ = R.update_historico(state, vistos, hist, "2026-05-01", "2026-10-31", NOW)
    later = NOW + timedelta(days=1)
    # Lo que la ejecución normal vuelve a ver (si se amplía dias_revision) ya está en vistos, o es
    # de más de VISTOS_DIAS días: no entra otra vez.
    s2, _, r2 = R.update(s1, v1, data([px(LAT + 10 * KM, LON, "2026-06-01"), px(LAT + 20 * KM, LON, "2026-10-20")]), later)
    assert r2["detecciones"] == 0 and s2["requerimientos"] == s1["requerimientos"]
    # Una detección nueva junto a un histórico lo saca de los históricos (hay actividad reciente).
    s3, _, r3 = R.update(s1, v1, data([px(LAT + 20 * KM + 0.0001, LON, "2026-11-05")]), later)
    h = next(r for r in s3["requerimientos"] if r["id"] == "D-2026-0003")
    assert r3["actualizados"] == 1 and "historica" not in h and h["actualizado"] == R._iso(later)


def test_ejecucion_normal_no_suma_lo_que_vistos_ya_olvido():
    old = (NOW - timedelta(days=R.VISTOS_DIAS + 5)).date().isoformat()
    state, _, res = R.update(None, None, data([px(LAT, LON, old)]), NOW)
    assert res["detecciones"] == 0 and state["requerimientos"] == []


def test_vistos_dura_mas_que_la_ventana_mas_larga_de_gfw():
    from forestalert.ajustes import validate

    with pytest.raises(ValueError):
        validate({"deforestacion": {"dias_revision": R.VISTOS_DIAS}})
    assert R.VISTOS_DIAS > 180
    validate({"deforestacion": {"dias_revision": 180}})


def test_fechas_no_validas():
    for desde, hasta in [("2026-05", "2026-10-31"), ("2026-10-31", "2026-05-01"), ("2026-05-01", "2027-01-01")]:
        with pytest.raises(ValueError):
            R.update_historico(None, None, data([]), desde, hasta, NOW)


# -------------------------------------------------------------- GfwSource.fetch_range
def gfw_http(fake_http, rows_by_ds, calls):
    def query(ds):
        def handler(url, kw):
            sql = kw["json"]["sql"]
            calls.append((ds, sql))
            a = sql.split(">= '")[1][:10]
            b = sql.split("< '")[1][:10]
            out = [r for r in rows_by_ds.get(ds, []) if a <= r[f"{ds}__date"] < b]
            return FakeResponse(json_data={"status": "success", "data": out})
        return handler

    routes = {}
    for ds in ("gfw_integrated_alerts", "umd_glad_dist_alerts"):
        routes[("GET", f"{BASE}/dataset/{ds}/latest/fields")] = FakeResponse(json_data={"data": [
            {"name": f"{ds}__date"}, {"name": f"{ds}__confidence"}]})
        routes[("POST", f"{BASE}/dataset/{ds}/latest/query/json")] = query(ds)
    return fake_http(routes)


def row(ds, lat, lon, fecha, conf="high"):
    m = 30 if ds == "umd_glad_dist_alerts" else 10
    return {"latitude": centro(lat, m), "longitude": centro(lon, m), f"{ds}__date": fecha, f"{ds}__confidence": conf}


def source(http):
    return GfwSource({"api_key": "K", "lookback_days": 45, "datasets": [
        {"id": "gfw_integrated_alerts", "min_confidence": "high"},
        {"id": "umd_glad_dist_alerts", "min_confidence": "high"}]}, http)


def test_fetch_range_por_tramos_y_cobertura(fake_http, monkeypatch):
    monkeypatch.setattr("forestalert.sources.gfw.time.sleep", lambda s: None)
    calls = []
    rows = {
        "gfw_integrated_alerts": [row("gfw_integrated_alerts", LAT, LON, "2026-05-03"),
                                  row("gfw_integrated_alerts", LAT, LON + 0.001, "2026-06-20", "nominal")],
        "umd_glad_dist_alerts": [row("umd_glad_dist_alerts", LAT, LON, "2026-06-10")],
    }
    src = source(gw := gfw_http(fake_http, rows, calls))
    cfg = load_config(ROOT / "config.yaml")
    area = H.priority_areas(cfg)[0]
    events, errors, cob = src.fetch_range(area, date(2026, 5, 1), date(2026, 7, 1), step_days=15, pause_s=0)
    assert errors == []
    # 61 días en tramos de 15: 5 consultas por conjunto, sin huecos ni solapes.
    integ = [sql for ds, sql in calls if ds == "gfw_integrated_alerts"]
    assert len(integ) == 5
    assert "'2026-05-01'" in integ[0] and "< '2026-05-16'" in integ[0] and "< '2026-07-01'" in integ[-1]
    assert cob["gfw_integrated_alerts"] == {"filas": 2, "desde": "2026-05-03", "hasta": "2026-06-20", "errores": 0}
    assert cob["umd_glad_dist_alerts"]["desde"] == "2026-06-10"
    assert sorted(e.attrs["date"] for e in events) == ["2026-05-03", "2026-06-10"]  # nominal se descarta
    assert gw.calls  # usó la API simulada


# --------------------------------------------------------------------- historico.run
def test_run_simula_carga_y_reutiliza_lo_consultado(tmp_path, fake_http, monkeypatch):
    monkeypatch.setattr("forestalert.sources.gfw.time.sleep", lambda s: None)
    cfg = load_config(ROOT / "config.yaml")
    state, vistos = existente()
    R._write_json(tmp_path / R.ARCHIVO, state)
    R._write_json(tmp_path / R.ARCHIVO_VISTOS, vistos)
    calls = []
    rows = {"gfw_integrated_alerts": [row("gfw_integrated_alerts", LAT - 10 * KM, LON, "2026-06-01")],
            "umd_glad_dist_alerts": [row("umd_glad_dist_alerts", LAT - 10 * KM, LON, "2026-06-02"),
                                     row("umd_glad_dist_alerts", 9.0, -85.0, "2026-06-02")]}
    gfw = source(gfw_http(fake_http, rows, calls))
    datos = tmp_path / "trabajo" / "datos.json"

    r = H.run(cfg, tmp_path, "2026-05-01", None, simular=True, gfw=gfw, now=NOW, datos=datos)
    assert r["hasta"] == "2026-10-31"  # hoy menos dias_revision (45)
    assert r["nuevos"] == 1 and r["detecciones"] == 2 and r["simulacion"] is True
    assert r["cobertura"]["umd_glad_dist_alerts"]["pixeles_area_confianza"] == 1
    assert json.loads((tmp_path / R.ARCHIVO).read_text()) == state  # la simulación no guarda
    texto = H.format_summary(r)
    assert "simulación" in texto and "D-2026-0002" in texto and "| 2026-06 | 1 | 2 |" in texto

    # Segunda vez con lo guardado en datos: no consulta GFW.
    n = len(calls)
    r2 = H.run(cfg, tmp_path, "2026-05-01", None, simular=False, gfw=gfw, now=NOW, datos=datos)
    assert len(calls) == n and r2["nuevos"] == 1
    saved = json.loads((tmp_path / R.ARCHIVO).read_text())
    h = next(x for x in saved["requerimientos"] if x["id"] == "D-2026-0002")
    assert h["historica"] is True and h["asp"]  # ASP calculada con la capa del SINAC
    assert saved["cargas_historicas"][0]["cobertura"]["gfw_integrated_alerts"]["filas"] == 1

    # La clave de cada píxel coincide con la que genera el mapa: la ejecución normal no lo repite.
    mapa = data([px(LAT - 10 * KM, LON, "2026-06-01")])
    _, _, res = R.update(saved, json.loads((tmp_path / R.ARCHIVO_VISTOS).read_text()), mapa, NOW)
    assert res["detecciones"] == 0


def test_run_no_guarda_si_falla_un_tramo(tmp_path, fake_http, monkeypatch):
    monkeypatch.setattr("forestalert.sources.gfw.time.sleep", lambda s: None)
    cfg = load_config(ROOT / "config.yaml")
    http = fake_http({
        ("GET", f"{BASE}/dataset/"): FakeResponse(json_data={"data": []}),
        ("POST", f"{BASE}/dataset/"): FakeResponse(status=401, text="unauthorized"),
    })
    with pytest.raises(RuntimeError, match="no respondió"):
        H.run(cfg, tmp_path, "2026-05-01", None, simular=False, gfw=source(http), now=NOW)
    assert not (tmp_path / R.ARCHIVO).exists()


def test_run_sin_periodo(tmp_path):
    cfg = load_config(ROOT / "config.yaml")
    with pytest.raises(ValueError, match="nada que cargar"):
        H.run(cfg, tmp_path, "2026-11-15", None, simular=True, now=NOW)


# ------------------------------------------------------------ scripts/carga-historica.sh
pytestmark_git = pytest.mark.skipif(shutil.which("git") is None or shutil.which("bash") is None,
                                    reason="hace falta git y bash")


def git(*args, cwd):
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=env).stdout


@pytestmark_git
def test_script_simula_carga_y_no_repite(tmp_path):
    remote = tmp_path / "remoto.git"
    git("init", "-q", "--bare", str(remote), cwd=tmp_path)
    seed = tmp_path / "seed"
    seed.mkdir()
    git("init", "-q", "-b", "requerimientos", cwd=seed)
    state, vistos = existente()
    R._write_json(seed / R.ARCHIVO, state)
    R._write_json(seed / R.ARCHIVO_VISTOS, vistos)
    git("add", ".", cwd=seed)
    git("commit", "-q", "-m", "inicio", cwd=seed)
    git("push", "-q", str(remote), "requerimientos", cwd=seed)

    cfg = load_config(ROOT / "config.yaml")
    hasta = H.window_start(cfg, datetime.now(timezone.utc).date()).isoformat()
    hist = data([px(LAT + 10 * KM, LON, "2026-06-01")])

    def run(work, modo):
        trabajo = tmp_path / work / "carga-historica-trabajo"
        trabajo.mkdir(parents=True)
        # Lo consultado a GFW, ya guardado: el script no sale a internet.
        (trabajo / "datos.json").write_text(json.dumps({"desde": "2026-05-01", "hasta": hasta, "data": hist,
                                                        "cobertura": {}}), encoding="utf-8")
        env = dict(os.environ, REMOTO=str(remote), ESPERA="0", GITHUB_STEP_SUMMARY=str(tmp_path / f"{work}.md"))
        env.pop("GH_TOKEN", None)
        env.pop("RAMA", None)
        return subprocess.run(["bash", str(ROOT / "scripts" / "carga-historica.sh"), str(ROOT),
                               str(tmp_path / work / "registro"), "2026-05-01", modo],
                              capture_output=True, text=True, env=env)

    r = run("w1", "simular")
    assert r.returncode == 0, r.stderr
    assert "no se guardó nada" in r.stdout and "Requerimientos nuevos (históricos): 1" in r.stdout
    assert git("rev-list", "--count", "requerimientos", cwd=remote).strip() == "1"

    r = run("w2", "cargar")
    assert r.returncode == 0, r.stderr
    assert "guardada en la rama requerimientos" in r.stdout
    saved = json.loads(git("show", "requerimientos:requerimientos.json", cwd=remote))
    assert [x["id"] for x in saved["requerimientos"] if x.get("historica")] == ["D-2026-0002"]
    assert "Requerimientos nuevos" in (tmp_path / "w2.md").read_text(encoding="utf-8")

    r = run("w3", "cargar")
    assert r.returncode == 0, r.stderr
    assert "Sin cambios" in r.stdout
    assert git("rev-list", "--count", "requerimientos", cwd=remote).strip() == "2"

    bad = subprocess.run(["bash", str(ROOT / "scripts" / "carga-historica.sh"), str(ROOT), str(tmp_path / "w4"),
                          "mayo", "cargar"], capture_output=True, text=True, env=dict(os.environ, REMOTO=str(remote)))
    assert bad.returncode == 1 and "no válida" in bad.stdout


def test_workflow_solo_carga_desde_main():
    wf = (ROOT / ".github" / "workflows" / "carga-historica.yml").read_text(encoding="utf-8")
    assert 'if [ "$REF" != "refs/heads/main" ] && [ "$modo" != "simular" ]' in wf
    assert "secrets.GFW_API_KEY" in wf and "carga-historica.txt" in wf
    # Las entradas no se pegan en el script (se pasan por variables de entorno).
    assert "${{ inputs.desde }}" not in wf.split("run: |")[1]
    assert "${{ inputs.hasta }}" not in wf.split("run: |")[1]
    assert '"$DESDE" "$MODO" "$HASTA"' in wf
    pedido = (ROOT / "carga-historica.txt").read_text(encoding="utf-8")
    assert re.search(r"^desde: \d{4}-\d{2}-\d{2}$", pedido, re.M)
    hasta = re.search(r"^hasta: (\d{4}-\d{2}-\d{2})$", pedido, re.M)
    if hasta:
        desde = re.search(r"^desde: (\d{4}-\d{2}-\d{2})$", pedido, re.M).group(1)
        assert desde < hasta.group(1)
