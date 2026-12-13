"""Intermediario para guardaparques (worker/intermediario.mjs): con node, GitHub simulado."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_intermediario_en_node():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run([node, "--test", str(ROOT / "tests" / "intermediario.test.mjs")], cwd=ROOT, check=True)


def test_configuracion_sin_secretos():
    """El token y el código de administrador nunca van en wrangler.toml ni en el workflow."""
    toml = (ROOT / "worker" / "wrangler.toml").read_text(encoding="utf-8")
    assert 'name = "forestalert-intermediario"' in toml
    assert not re.search(r"^\s*(GH_TOKEN|ADMIN_CODE)\s*=", toml, re.M)
    assert not re.search(r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_", toml)
    wf = (ROOT / ".github" / "workflows" / "intermediario.yml").read_text(encoding="utf-8")
    assert "secrets.INTERMEDIARIO_GH_TOKEN" in wf and "secrets.INTERMEDIARIO_ADMIN_CODE" in wf
    assert "secret put GH_TOKEN" in wf and "secret put ADMIN_CODE" in wf
    assert not re.search(r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_", wf)
