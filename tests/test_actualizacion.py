"""Que el mapa abierto se ponga al día solo, en versión y en datos (site/actualizacion.js)."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_actualizacion_en_js():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run(
        [node, "--test", str(ROOT / "tests" / "actualizacion.test.cjs")],
        cwd=ROOT, check=True,
    )


def test_disparo_de_cada_hora_en_el_intermediario():
    """El Worker pide la ejecución de cada hora (minuto 7), como el respaldo espera."""
    toml = (ROOT / "worker" / "wrangler.toml").read_text(encoding="utf-8")
    m = re.search(r"^\[triggers\]\s*\ncrons = \[([^\]]*)\]", toml, re.M)
    assert m, "falta [triggers] crons en wrangler.toml"
    assert re.findall(r'"([^"]+)"', m.group(1)) == ["7 * * * *"]
    respaldo = (ROOT / ".github" / "workflows" / "respaldo-horario.yml").read_text(encoding="utf-8")
    assert 'cron: "41 * * * *"' in respaldo
    worker = (ROOT / "worker" / "intermediario.mjs").read_text(encoding="utf-8")
    assert "async scheduled(" in worker
    assert "origen: 'horario'" in worker
