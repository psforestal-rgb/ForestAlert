"""Estado persistente: qué alertas ya se notificaron (deduplicación)."""

from __future__ import annotations

import json
import logging
import os
import tempfile
import time
from pathlib import Path

log = logging.getLogger(__name__)

STATE_VERSION = 1


class State:
    def __init__(self, path: Path, retention_days: int = 120) -> None:
        self.path = path
        self.retention_s = max(1, retention_days) * 86400
        self.seen: dict[str, float] = {}
        self.bootstrapped: set[str] = set()
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            # No se borra: se renombra para poder inspeccionarlo.
            backup = self.path.with_suffix(self.path.suffix + f".corrupt-{int(time.time())}")
            log.error("Estado ilegible (%s); se renombra a %s y se empieza de cero", exc, backup)
            try:
                self.path.rename(backup)
            except OSError:
                pass
            return
        self.seen = {str(k): float(v) for k, v in data.get("seen", {}).items()}
        self.bootstrapped = set(data.get("bootstrapped", []))

    def is_seen(self, key: str) -> bool:
        return key in self.seen

    def mark(self, keys, now: float | None = None) -> None:
        ts = time.time() if now is None else now
        for k in keys:
            self.seen.setdefault(k, ts)

    def needs_bootstrap(self, scope: str) -> bool:
        return scope not in self.bootstrapped

    def set_bootstrapped(self, scope: str) -> None:
        self.bootstrapped.add(scope)

    def prune(self, now: float | None = None) -> int:
        ts = time.time() if now is None else now
        old = [k for k, v in self.seen.items() if ts - v > self.retention_s]
        for k in old:
            del self.seen[k]
        return len(old)

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": STATE_VERSION,
            "saved_at": time.time(),
            "bootstrapped": sorted(self.bootstrapped),
            "seen": self.seen,
        }
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".state-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, separators=(",", ":"))
            os.replace(tmp, self.path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
