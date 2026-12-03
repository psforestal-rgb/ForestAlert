import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from forestalert.http import Http


class _Handler(BaseHTTPRequestHandler):
    hits = 0

    def do_GET(self):  # noqa: N802
        type(self).hits += 1
        if self.path == "/long":
            self.send_response(429)
            self.send_header("Retry-After", "39886")
        elif self.path == "/short" and type(self).hits == 1:
            self.send_response(503)
            self.send_header("Retry-After", "1")
        else:
            self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


@pytest.fixture
def server():
    _Handler.hits = 0
    srv = HTTPServer(("127.0.0.1", 0), _Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def test_long_retry_after_returns_immediately(server, monkeypatch):
    monkeypatch.delenv("HTTP_PROXY", raising=False)
    monkeypatch.delenv("http_proxy", raising=False)
    http = Http(timeout=5)
    http.session.trust_env = False
    t0 = time.monotonic()
    r = http.get(server + "/long")
    assert r.status_code == 429
    assert time.monotonic() - t0 < 5
    assert _Handler.hits == 1  # sin reintentos


def test_short_retry_after_is_retried(server):
    http = Http(timeout=5)
    http.session.trust_env = False
    r = http.get(server + "/short")
    assert r.status_code == 200 and _Handler.hits == 2
