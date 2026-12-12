import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class FakeResponse:
    def __init__(self, status=200, text="", json_data=None, content_type=None):
        self.status_code = status
        self._json = json_data
        self.text = text if json_data is None else json.dumps(json_data)
        self.headers = {"content-type": content_type or ("application/json" if json_data is not None else "text/plain")}

    def json(self):
        if self._json is None:
            raise ValueError("no json")
        return self._json

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class FakeHttp:
    """Devuelve respuestas según el prefijo de URL y registra las llamadas."""

    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def _match(self, method, url, kw):
        self.calls.append((method, url, kw))
        for (m, prefix), resp in self.routes.items():
            if m == method and url.startswith(prefix):
                return resp(url, kw) if callable(resp) else resp
        raise AssertionError(f"Ruta no simulada: {method} {url}")

    def get(self, url, **kw):
        return self._match("GET", url, kw)

    def post(self, url, **kw):
        return self._match("POST", url, kw)


@pytest.fixture
def fake_http():
    return FakeHttp


@pytest.fixture(autouse=True)
def _no_pages_recovery(monkeypatch):
    """Las pruebas no deben descargar el historial publicado en GitHub Pages."""
    import forestalert.history as history
    import forestalert.registro as registro
    import forestalert.satif as satif

    monkeypatch.setattr(history, "recover_from_pages", lambda *a, **k: 0)
    monkeypatch.setattr(satif, "recover_from_pages", lambda *a, **k: 0)
    monkeypatch.setattr(registro, "recover_register", lambda *a, **k: False)
