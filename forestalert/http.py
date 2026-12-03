"""Sesión HTTP con reintentos y User-Agent genérico."""

from __future__ import annotations

import requests
from requests.adapters import HTTPAdapter
from urllib3.exceptions import MaxRetryError, ResponseError
from urllib3.util.retry import Retry

from . import __version__

DEFAULT_TIMEOUT = 60
MAX_RETRY_AFTER_S = 30


class CappedRetry(Retry):
    """Reintentos que no obedecen un Retry-After largo.

    Algunos servicios (p. ej. Open-Meteo al agotar la cuota por hora) responden 429
    con Retry-After de horas. Esperar bloquearía toda la ejecución: si el valor
    supera MAX_RETRY_AFTER_S no se reintenta y se devuelve la respuesta, que la
    fuente informa como error; la siguiente ejecución lo volverá a intentar.
    """

    def increment(self, method=None, url=None, response=None, error=None, _pool=None, _stacktrace=None):
        if response is not None:
            retry_after = self.get_retry_after(response)
            if retry_after is not None and retry_after > MAX_RETRY_AFTER_S:
                raise MaxRetryError(
                    _pool, url, ResponseError(f"Retry-After {retry_after:.0f} s > {MAX_RETRY_AFTER_S} s")
                )
        return super().increment(method, url, response, error, _pool, _stacktrace)


class Http:
    def __init__(self, timeout: int = DEFAULT_TIMEOUT, retries: int = 3) -> None:
        self.timeout = timeout
        self.session = requests.Session()
        retry = CappedRetry(
            total=retries,
            connect=retries,
            read=retries,
            status=retries,
            backoff_factor=2,
            status_forcelist=(429, 500, 502, 503, 504),
            allowed_methods=frozenset({"GET", "POST"}),
            respect_retry_after_header=True,
            raise_on_status=False,
        )
        adapter = HTTPAdapter(max_retries=retry)
        self.session.mount("https://", adapter)
        self.session.mount("http://", adapter)
        self.session.headers["User-Agent"] = f"ForestAlert/{__version__}"

    def get(self, url: str, **kw) -> requests.Response:
        kw.setdefault("timeout", self.timeout)
        return self.session.get(url, **kw)

    def post(self, url: str, **kw) -> requests.Response:
        """`once=True` no reintenta: sirve para un error de tamaño, que no se arregla repitiendo."""
        once = kw.pop("once", False)
        kw.setdefault("timeout", self.timeout)
        if not once:
            return self.session.post(url, **kw)
        headers = dict(self.session.headers)
        headers.update(kw.pop("headers", None) or {})
        return requests.post(url, headers=headers, **kw)
