"""Aviso de cercano guardados que ocultan focos (JS): se prueba con node."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_cercano_en_js():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run(
        [node, "--test", str(ROOT / "tests" / "cercano.test.cjs")],
        cwd=ROOT, check=True,
    )
