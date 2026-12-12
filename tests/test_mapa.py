"""Reglas del dibujo del mapa y de la lista Activas (JS, site/mapa.js): se prueba con node."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_mapa_en_js():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run(
        [node, "--test", str(ROOT / "tests" / "mapa.test.cjs")],
        cwd=ROOT, check=True,
    )
