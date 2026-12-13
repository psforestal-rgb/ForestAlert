"""Listado de verificación en la página (site/requerimientos.js y el bloque de app.js): con node."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("archivo", ["requerimientos.test.cjs", "verificar_app.test.cjs", "acceso.test.cjs"])
def test_verificacion_en_js(archivo):
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run(
        [node, "--test", str(ROOT / "tests" / archivo)],
        cwd=ROOT, check=True,
    )
