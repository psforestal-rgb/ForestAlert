"""Reglas de verificación (JS) y políticas RLS (Postgres local)."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_reglas_de_verificacion_en_js():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node no está instalado")
    subprocess.run(
        [node, "--test", str(ROOT / "tests" / "verificacion.test.cjs")],
        cwd=ROOT, check=True,
    )


def test_rls_por_rol():
    psql = shutil.which("psql")
    if psql is None:
        pytest.skip("psql no está instalado")
    probe = subprocess.run(
        ["sudo", "-u", "postgres", "psql", "-d", "postgres", "-c", "select 1"],
        capture_output=True, text=True,
    )
    if probe.returncode != 0:
        pytest.skip("no hay un Postgres local accesible como postgres")

    # Todas las migraciones, en el orden de su nombre (el mismo en que se pegan en Supabase).
    files = sorted((ROOT / "supabase" / "migrations").glob("*.sql"))
    assert len(files) >= 2, files
    migration = "\n\n".join(f.read_text(encoding="utf-8") for f in files)
    harness = (ROOT / "tests" / "verificacion_rls.sql").read_text(encoding="utf-8")
    marker = "-- @@MIGRATION@@"
    if marker not in harness:
        raise AssertionError("el arnés no tiene el marcador de la migración")
    sql_path = Path("/tmp/forestalert_rls.sql")
    sql_path.write_text(harness.replace(marker, migration), encoding="utf-8")
    sql_path.chmod(0o644)

    subprocess.run(
        ["sudo", "-u", "postgres", "psql", "-d", "postgres", "-c",
         "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'forestalert_rls' AND pid <> pg_backend_pid()"],
        check=False, capture_output=True, text=True,
    )
    subprocess.run(
        ["sudo", "-u", "postgres", "psql", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
         "DROP DATABASE IF EXISTS forestalert_rls"],
        check=True, capture_output=True, text=True,
    )
    subprocess.run(
        ["sudo", "-u", "postgres", "psql", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
         "CREATE DATABASE forestalert_rls"],
        check=True, capture_output=True, text=True,
    )
    run = subprocess.run(
        ["sudo", "-u", "postgres", "psql", "-d", "forestalert_rls", "-v", "ON_ERROR_STOP=1", "-f", str(sql_path)],
        capture_output=True, text=True,
    )
    if run.returncode != 0 or "RLS OK" not in run.stdout:
        raise AssertionError(f"RLS falló\n--- stdout ---\n{run.stdout}\n--- stderr ---\n{run.stderr}")
