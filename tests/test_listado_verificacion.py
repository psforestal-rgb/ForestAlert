"""scripts/listado-verificacion.sh contra un repositorio git local (sin GitHub)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "listado-verificacion.sh"
LAT, LON = 9.70, -83.78

pytestmark = pytest.mark.skipif(shutil.which("git") is None or shutil.which("bash") is None,
                                reason="hace falta git y bash")


def git(*args, cwd):
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True, env=env).stdout


def alertas(tmp_path, puntos, name="alertas.json"):
    data = {
        "areas": [{"id": "cr-prioritaria", "nombre": "Prioritaria", "nivel": "PRIORITARIA", "prioridad": 1}],
        "incendios": {"focos": [], "puntos": puntos},
        "deforestacion": {"zonas": [], "puntos": []},
    }
    p = tmp_path / name
    p.write_text(json.dumps(data), encoding="utf-8")
    return p


def fire(lat, fecha):
    return {"lat": lat, "lon": LON, "fecha": fecha, "producto": "VIIRS_NOAA20_NRT", "area": "cr-prioritaria", "foco": 0}


def run(tmp_path, remote, alert_file, work, **env):
    e = dict(os.environ, REMOTO=str(remote), ESPERA="0", GITHUB_STEP_SUMMARY=str(tmp_path / "summary.md"))
    e.pop("GH_TOKEN", None)
    e.pop("RAMA", None)  # por omisión, «requerimientos» (lo mismo que pone el workflow)
    e.update(env)
    return subprocess.run(["bash", str(SCRIPT), str(ROOT), str(alert_file), str(tmp_path / work)],
                          capture_output=True, text=True, env=e)


def show(remote, path):
    return subprocess.run(["git", "show", f"requerimientos:{path}"], cwd=remote, capture_output=True, text=True)


def test_crea_la_rama_y_la_actualiza_sin_borrar_otros_cambios(tmp_path):
    remote = tmp_path / "remoto.git"
    git("init", "-q", "--bare", str(remote), cwd=tmp_path)

    r1 = run(tmp_path, remote, alertas(tmp_path, [fire(LAT, "2026-12-12T08:00:00Z")]), "w1")
    assert r1.returncode == 0, r1.stderr
    assert "se crea vacía" in r1.stdout and "1 nuevos" in r1.stdout
    files = sorted(git("ls-tree", "--name-only", "requerimientos", cwd=remote).split())
    # Solo datos de las alertas públicas: nada de lo que se registra al verificar.
    assert files == ["README.md", "requerimientos.json", "vistos.json"]
    assert "repositorio privado" in show(remote, "README.md").stdout
    assert "1 nuevos" in (tmp_path / "summary.md").read_text(encoding="utf-8")

    # Alguien cambia otro archivo de la rama entre dos ejecuciones.
    other = tmp_path / "otro"
    git("clone", "-q", "--branch", "requerimientos", str(remote), str(other), cwd=tmp_path)
    (other / "README.md").write_text("# editado a mano\n", encoding="utf-8")
    git("commit", "-q", "-am", "edición", cwd=other)
    git("push", "-q", "origin", "requerimientos", cwd=other)

    # Ejecución siguiente: un foco nuevo lejos y el viejo ya fuera de la ventana del mapa.
    r2 = run(tmp_path, remote, alertas(tmp_path, [fire(LAT + 0.2, "2026-12-13T08:00:00Z")], "a2.json"), "w2")
    assert r2.returncode == 0, r2.stderr
    reqs = json.loads(show(remote, "requerimientos.json").stdout)["requerimientos"]
    assert [r["id"] for r in reqs] == ["F-2026-0001", "F-2026-0002"]
    assert show(remote, "README.md").stdout == "# editado a mano\n"

    # Sin nada nuevo no hace commit.
    before = git("rev-parse", "requerimientos", cwd=remote)
    r3 = run(tmp_path, remote, alertas(tmp_path, [fire(LAT + 0.2, "2026-12-13T08:00:00Z")], "a3.json"), "w3")
    assert r3.returncode == 0 and "Sin cambios" in r3.stdout
    assert git("rev-parse", "requerimientos", cwd=remote) == before
    # Nunca toca main ni otras ramas.
    assert git("branch", "--list", cwd=remote).split() == ["requerimientos"]
    assert show(remote, "verificaciones.json").returncode != 0


def test_reintenta_si_el_envio_falla(tmp_path):
    remote = tmp_path / "remoto.git"
    git("init", "-q", "--bare", str(remote), cwd=tmp_path)
    assert run(tmp_path, remote, alertas(tmp_path, [fire(LAT, "2026-12-12T08:00:00Z")]), "w1").returncode == 0
    # El remoto rechaza el primer envío (como cuando la página guardó en medio): el job vuelve
    # a traer la rama, aplica su cambio encima y envía otra vez.
    flag = tmp_path / "rechazado"
    hook = remote / "hooks" / "pre-receive"
    hook.write_text(f"#!/bin/sh\nif [ ! -e '{flag}' ]; then touch '{flag}'; exit 1; fi\nexit 0\n", encoding="utf-8")
    hook.chmod(0o755)
    r = run(tmp_path, remote, alertas(tmp_path, [fire(LAT + 0.2, "2026-12-13T08:00:00Z")], "a2.json"), "w2")
    assert r.returncode == 0, r.stdout + r.stderr
    assert flag.exists()
    reqs = json.loads(show(remote, "requerimientos.json").stdout)["requerimientos"]
    assert len(reqs) == 2


def test_alertas_invalidas_fallan_sin_enviar(tmp_path):
    remote = tmp_path / "remoto.git"
    git("init", "-q", "--bare", str(remote), cwd=tmp_path)
    bad = tmp_path / "malo.json"
    bad.write_text("[]", encoding="utf-8")
    r = run(tmp_path, remote, bad, "w")
    assert r.returncode != 0
    assert git("branch", "--list", cwd=remote).strip() == ""
