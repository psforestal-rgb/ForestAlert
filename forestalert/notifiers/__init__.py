"""Canales de notificación."""

from __future__ import annotations

import html
import logging
import smtplib
import ssl
import time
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


class Notifier:
    name = "base"

    def send(self, msg: Message) -> None:  # pragma: no cover - interfaz
        raise NotImplementedError


class TelegramNotifier(Notifier):
    name = "telegram"
    LIMIT = 4000  # límite real 4096

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.token = (cfg.get("bot_token") or "").strip()
        self.chat_ids = _list(cfg.get("chat_id"))
        if not self.token or not self.chat_ids:
            raise ValueError("telegram necesita bot_token y chat_id")

    def send(self, msg: Message) -> None:
        # Se trocea el texto plano y se escapa cada trozo, para no partir entidades HTML.
        title, body = msg.title, "\n".join(msg.lines)
        parts = split_text(body, self.LIMIT - len(title) - 20)
        for chat in self.chat_ids:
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


class WhatsAppNotifier(Notifier):
    """Envía a través del gateway propio (carpeta whatsapp-gateway/, Baileys)."""

    name = "whatsapp"
    LIMIT = 4000

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.url = (cfg.get("gateway_url") or "").rstrip("/")
        self.token = (cfg.get("token") or "").strip()
        self.targets = _list(cfg.get("to"))
        if not self.url or not self.token or not self.targets:
            raise ValueError("whatsapp necesita gateway_url, token y to (JID del grupo)")

    def send(self, msg: Message) -> None:
        body = "\n".join(msg.lines)
        parts = split_text(body, self.LIMIT - len(msg.title) - 20)
        for to in self.targets:
            for i, part in enumerate(parts):
                head = msg.title if i == 0 else f"{msg.title} ({i + 1}/{len(parts)})"
                r = self.http.post(
                    f"{self.url}/send",
                    json={"to": to, "text": f"*{head}*\n\n{part}"},
                    headers={"Authorization": f"Bearer {self.token}"},
                )
                if r.status_code != 200:
                    raise RuntimeError(f"WhatsApp gateway {to}: HTTP {r.status_code} {r.text[:200]}")


class CallMeBotNotifier(Notifier):
    """WhatsApp a SU PROPIO número vía CallMeBot (gratis; no admite grupos).

    Alta: añadir el número del bot de CallMeBot a los contactos y enviarle
    "I allow callmebot to send me messages"; responde con la apikey.
    Destinatarios: "telefono:apikey" separados por comas (cada número tiene su apikey).
    """

    name = "callmebot"
    URL = "https://api.callmebot.com/whatsapp.php"
    LIMIT = 1000

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.pause_s = float(cfg.get("pause_s", 3))
        self.recipients: list[tuple[str, str]] = []
        for item in _list(cfg.get("recipients")):
            phone, sep, key = item.partition(":")
            phone = "".join(ch for ch in phone if ch.isdigit() or ch == "+")
            if not sep or not phone or not key.strip():
                raise ValueError("callmebot.recipients debe tener el formato telefono:apikey")
            self.recipients.append((phone, key.strip()))
        if not self.recipients:
            raise ValueError("callmebot necesita recipients (telefono:apikey)")

    def send(self, msg: Message) -> None:
        parts = split_text("\n".join(msg.lines), self.LIMIT - len(msg.title) - 20)
        first = True
        for phone, key in self.recipients:
            for i, part in enumerate(parts):
                if not first:
                    time.sleep(self.pause_s)
                first = False
                head = msg.title if i == 0 else f"{msg.title} ({i + 1}/{len(parts)})"
                r = self.http.get(self.URL, params={"phone": phone, "text": f"*{head}*\n\n{part}", "apikey": key})
                body = (r.text or "")[:300]
                if r.status_code != 200 or "error" in body.lower() or "invalid" in body.lower():
                    raise RuntimeError(f"CallMeBot {phone[:4]}…: HTTP {r.status_code} {body!r}")


class EmailNotifier(Notifier):
    name = "email"

    def __init__(self, cfg: dict[str, Any], http: Http | None = None) -> None:
        self.host = (cfg.get("smtp_host") or "").strip()
        self.port = int(cfg.get("smtp_port") or 587)
        self.user = (cfg.get("username") or "").strip()
        self.password = cfg.get("password") or ""
        self.sender = (cfg.get("from") or self.user).strip()
        self.to = _list(cfg.get("to"))
        self.use_ssl = as_bool(cfg.get("ssl"), self.port == 465)
        if not self.host or not self.sender or not self.to:
            raise ValueError("email necesita smtp_host, from/username y to")

    def send(self, msg: Message) -> None:
        em = EmailMessage()
        em["Subject"] = f"[ForestAlert] {msg.title}"
        em["From"] = self.sender
        em["To"] = ", ".join(self.to)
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
        if not self.topic:
            raise ValueError("ntfy necesita topic")

    def send(self, msg: Message) -> None:
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        for part in split_text("\n".join(msg.lines), 3500):
            r = self.http.post(
                self.server,
                json={
                    "topic": self.topic,
                    "title": msg.title,
                    "message": part,
                    "priority": self.PRIORITY.get(msg.severity, 3),
                },
                headers=headers,
            )
            if r.status_code != 200:
                raise RuntimeError(f"ntfy: HTTP {r.status_code} {r.text[:200]}")


class DiscordNotifier(Notifier):
    name = "discord"

    def __init__(self, cfg: dict[str, Any], http: Http) -> None:
        self.http = http
        self.url = (cfg.get("webhook_url") or "").strip()
        if not self.url:
            raise ValueError("discord necesita webhook_url")

    def send(self, msg: Message) -> None:
        for part in split_text(msg.plain(), 1900):
            r = self.http.post(self.url, json={"content": part})
            if r.status_code not in (200, 204):
                raise RuntimeError(f"Discord: HTTP {r.status_code} {r.text[:200]}")


REGISTRY = {
    "telegram": TelegramNotifier,
    "whatsapp": WhatsAppNotifier,
    "callmebot": CallMeBotNotifier,
    "email": EmailNotifier,
    "ntfy": NtfyNotifier,
    "discord": DiscordNotifier,
}


def build_notifiers(cfg: dict[str, Any], http: Http) -> dict[str, Notifier]:
    out: dict[str, Notifier] = {}
    for name, ncfg in (cfg or {}).items():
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
