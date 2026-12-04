"""Canales de notificación.

Cada canal tiene un destino general (recibe todos los niveles) y, opcionalmente,
destinos propios por zona de prioridad en `por_nivel` (PRIORITARIA, INTERMEDIA,
BAJA). Un mensaje de un área con nivel va al destino general y al de su nivel; así
cada persona se suscribe solo a la zona que le interesa. Los avisos del sistema
(sin área, p. ej. un satélite sin datos) van solo a los destinos generales.
"""

from __future__ import annotations

import html
import logging
import smtplib
import ssl
from email.message import EmailMessage
from typing import Any

from ..config import as_bool
from ..http import Http
from ..models import Message

log = logging.getLogger(__name__)


def split_text(text: str, limit: int) -> list[str]:
    """Divide por líneas sin superar `limit` caracteres por trozo."""
    chunks: list[str] = []
    current = ""
    for line in text.split("\n"):
        while len(line) > limit:  # línea individual demasiado larga
            if current:
                chunks.append(current)
                current = ""
            chunks.append(line[:limit])
            line = line[limit:]
        candidate = f"{current}\n{line}" if current else line
        if len(candidate) > limit:
            chunks.append(current)
            current = line
        else:
            current = candidate
    if current:
        chunks.append(current)
    return chunks or [""]


def _list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(v).strip() for v in value if str(v).strip()]
    return [p.strip() for p in str(value).split(",") if p.strip()]


LEVELS = ("PRIORITARIA", "INTERMEDIA", "BAJA")


def _por_nivel(cfg: dict[str, Any], channel: str) -> dict[str, list[str]]:
    """Destinos por nivel: {"PRIORITARIA": [...], ...}; los vacíos se omiten."""
    raw = cfg.get("por_nivel") or {}
    if not isinstance(raw, dict):
        raise ValueError(f"{channel}.por_nivel debe ser un mapa nivel -> destino")
    out: dict[str, list[str]] = {}
    for level, value in raw.items():
        lv = str(level).strip().upper()
        if lv not in LEVELS:
            raise ValueError(f"{channel}.por_nivel: nivel desconocido {level!r}; opciones: {', '.join(LEVELS)}")
        dest = _list(value)
        if dest:
            out[lv] = dest
    return out


def _unique(items: list[str]) -> list[str]:
    seen: set[str] = set()
    return [x for x in items if not (x in seen or seen.add(x))]


class Notifier:
    name = "base"
    default: list[str] = []
    por_nivel: dict[str, list[str]] = {}

    def targets(self, level: str | None, include_default: bool = True) -> list[list[str]]:
        """Grupos de destinos para un mensaje: el general y el del nivel (sin repetir).

        Cada grupo se envía por separado, para que, por ejemplo, un correo de un nivel no
        muestre las direcciones del grupo general.
        """
        groups: list[list[str]] = []
        used: set[str] = set()
        if include_default and self.default:
            groups.append(list(self.default))
            used.update(self.default)
        extra = [d for d in self.por_nivel.get(str(level or "").upper(), []) if d not in used]
        if extra:
            groups.append(extra)
        return groups

    def levels(self) -> list[str]:
        return [lv for lv in LEVELS if lv in self.por_nivel]

    def send(self, msg: Message, level: str | None = None, include_default: bool = True) -> None:
        """Envía a cada grupo de destinos; si alguno falla, sigue con los demás y lo informa al final."""
        errors: list[str] = []
        for group in self.targets(level, include_default):
            try:
                self.send_to(msg, group)
            except Exception as exc:  # noqa: BLE001 - se informa tras intentar todos los grupos
                errors.append(str(exc))
        if errors:
            raise RuntimeError("; ".join(errors))

    def send_to(self, msg: Message, group: list[str]) -> None:  # pragma: no cover - interfaz
        raise NotImplementedError


class TelegramNotifier(Notifier):
    name = "telegram"
    LIMIT = 4000  # límite real 4096

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.token = (cfg.get("bot_token") or "").strip()
        self.chat_ids = _list(cfg.get("chat_id"))
        self.default = self.chat_ids
        self.por_nivel = _por_nivel(cfg, "telegram")
        if not self.token or not (self.chat_ids or self.por_nivel):
            raise ValueError("telegram necesita bot_token y chat_id (o chat_id por nivel en por_nivel)")

    def send_to(self, msg: Message, group: list[str]) -> None:
        # Se trocea el texto plano y se escapa cada trozo, para no partir entidades HTML.
        title, body = msg.title, "\n".join(msg.lines)
        parts = split_text(body, self.LIMIT - len(title) - 20)
        for chat in _unique(group):
            for i, part in enumerate(parts):
                head = title if i == 0 else f"{title} ({i + 1}/{len(parts)})"
                text = f"<b>{html.escape(head)}</b>\n\n{html.escape(part)}"
                r = self.http.post(
                    f"https://api.telegram.org/bot{self.token}/sendMessage",
                    json={
                        "chat_id": chat,
                        "text": text,
                        "parse_mode": "HTML",
                        "disable_web_page_preview": True,
                        "disable_notification": msg.severity == "info",
                    },
                )
                data = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
                if r.status_code != 200 or not data.get("ok"):
                    raise RuntimeError(f"Telegram {chat}: HTTP {r.status_code} {str(data or r.text)[:200]}")


class EmailNotifier(Notifier):
    name = "email"

    def __init__(self, cfg: dict[str, Any], http: Http | None = None) -> None:
        self.host = (cfg.get("smtp_host") or "").strip()
        self.port = int(cfg.get("smtp_port") or 587)
        self.user = (cfg.get("username") or "").strip()
        self.password = cfg.get("password") or ""
        self.sender = (cfg.get("from") or self.user).strip()
        self.to = _list(cfg.get("to"))
        self.default = self.to
        self.por_nivel = _por_nivel(cfg, "email")
        self.use_ssl = as_bool(cfg.get("ssl"), self.port == 465)
        if not self.host or not self.sender or not (self.to or self.por_nivel):
            raise ValueError("email necesita smtp_host, from/username y to (o destinatarios por nivel en por_nivel)")

    def send_to(self, msg: Message, group: list[str]) -> None:
        em = EmailMessage()
        em["Subject"] = f"[ForestAlert] {msg.title}"
        em["From"] = self.sender
        em["To"] = ", ".join(_unique(group))
        em.set_content(msg.plain())
        ctx = ssl.create_default_context()
        if self.use_ssl:
            with smtplib.SMTP_SSL(self.host, self.port, context=ctx, timeout=60) as s:
                if self.user:
                    s.login(self.user, self.password)
                s.send_message(em)
        else:
            with smtplib.SMTP(self.host, self.port, timeout=60) as s:
                s.starttls(context=ctx)
                if self.user:
                    s.login(self.user, self.password)
                s.send_message(em)


class NtfyNotifier(Notifier):
    name = "ntfy"
    PRIORITY = {"info": 3, "warning": 4, "critical": 5}

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.server = (cfg.get("server") or "https://ntfy.sh").rstrip("/")
        self.topic = (cfg.get("topic") or "").strip()
        self.token = (cfg.get("token") or "").strip()
        self.default = [self.topic] if self.topic else []
        self.por_nivel = _por_nivel(cfg, "ntfy")
        if not (self.topic or self.por_nivel):
            raise ValueError("ntfy necesita topic (o temas por nivel en por_nivel)")

    def send_to(self, msg: Message, group: list[str]) -> None:
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        for topic in _unique(group):
            for part in split_text("\n".join(msg.lines), 3500):
                r = self.http.post(
                    self.server,
                    json={
                        "topic": topic,
                        "title": msg.title,
                        "message": part,
                        "priority": self.PRIORITY.get(msg.severity, 3),
                    },
                    headers=headers,
                )
                if r.status_code != 200:
                    raise RuntimeError(f"ntfy: HTTP {r.status_code} {r.text[:200]}")


REGISTRY = {
    "telegram": TelegramNotifier,
    "email": EmailNotifier,
    "ntfy": NtfyNotifier,
}


# Canales retirados: ForestAlert avisa solo por dispositivo (ntfy), email y Telegram.
RETIRED = {"whatsapp": "WhatsApp", "callmebot": "WhatsApp", "discord": "Discord"}


def build_notifiers(cfg: dict[str, Any], http: Http) -> dict[str, Notifier]:
    out: dict[str, Notifier] = {}
    for name, ncfg in (cfg or {}).items():
        if name in RETIRED:
            raise ValueError(
                f"El canal {name!r} ({RETIRED[name]}) se retiró de ForestAlert: quite esa sección de 'notifiers'. "
                "Canales disponibles: telegram, email y ntfy (dispositivo)"
            )
        if name not in REGISTRY:
            raise ValueError(f"Notificador desconocido: {name!r}. Opciones: {sorted(REGISTRY)}")
        ncfg = ncfg or {}
        enabled = str(ncfg.get("enabled", "false")).strip().lower()
        if enabled == "auto":
            # Se activa solo si están todos los datos necesarios (útil con secretos de CI).
            try:
                out[name] = REGISTRY[name](ncfg, http)
            except ValueError as exc:
                log.info("Canal %s desactivado (auto): %s", name, exc)
            continue
        if not as_bool(enabled, False):
            continue
        out[name] = REGISTRY[name](ncfg, http)
    return out
