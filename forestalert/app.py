"""Orquestación: consulta fuentes, deduplica, agrupa y notifica."""

from __future__ import annotations

import logging
import os
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import cruce as cruce_mod
from . import defo_antigua
from .config import Config, as_bool
from .dashboard import DashboardBuilder, copy_static, write_site
from .geo import Area
from .http import Http
from .messages import Formatter
from .models import Event, Message
from .notifiers import Notifier, build_notifiers
from .protected import ProtectedAreas
from .satif import SatifRecorder
from .sources.fireweather import FireWeatherSource
from .sources.firms import FirmsSource
from .sources.gfw import GfwSource
from .sources.glm import GlmSource
from .sources.goes import GoesSource
from .sources.imerg import ImergSource
from .sources.sentinel3 import Sentinel3Source
from .state import State

log = logging.getLogger(__name__)

SOURCE_CLASSES = {
    "firms": FirmsSource,
    "goes": GoesSource,
    "sentinel3": Sentinel3Source,  # focos de Sentinel-3 SLSTR (cuenta EUMETSAT; apagada sin claves)
    "gfw": GfwSource,
    "fire_weather": FireWeatherSource,
    "glm": GlmSource,  # rayos: solo contexto de los avisos y del mapa, no avisa por sí misma
    "imerg": ImergSource,  # lluvia estimada: solo contexto, no avisa por sí misma
}
BOOTSTRAP_SOURCES = {"firms", "goes", "sentinel3", "gfw"}  # el riesgo meteorológico se avisa siempre
POINT_SOURCES = {"firms", "goes", "sentinel3", "gfw"}  # fuentes con detecciones puntuales


@dataclass
class RunReport:
    messages_sent: int = 0
    new_events: int = 0
    source_errors: list[str] = field(default_factory=list)
    delivery_errors: list[str] = field(default_factory=list)
    site_error: str | None = None
    satif: dict[str, Any] | None = None  # resumen del registro del SATIF (no afecta a la salida)

    @property
    def exit_code(self) -> int:
        # 2 = alguna alerta no pudo entregarse por algún canal; 3 = no se pudo generar
        # la página. Los fallos de fuentes (caídas temporales de las APIs) se
        # registran y, si notify_errors=true, se avisan una vez al día, sin marcar
        # error de salida.
        if self.delivery_errors:
            return 2
        return 3 if self.site_error else 0


def build_sources(cfg: Config, http: Http) -> list[Any]:
    sources = []
    for name, cls in SOURCE_CLASSES.items():
        scfg = cfg.section("sources", name)
        enabled = str(scfg.get("enabled", "false")).strip().lower()
        if enabled == "auto":
            try:
                sources.append(cls(scfg, http))
            except ValueError as exc:
                log.warning("Fuente %s desactivada (auto): %s", name, exc)
        elif as_bool(enabled, False):
            sources.append(cls(scfg, http))
    if not sources:
        raise ValueError("No hay ninguna fuente activada en 'sources'")
    return sources


class App:
    def __init__(self, cfg: Config, http: Http | None = None, sources=None, notifiers=None) -> None:
        self.cfg = cfg
        self.clock = None  # pruebas: función que devuelve el "ahora" (UTC) del historial
        self.http = http or Http()
        self.sources = sources if sources is not None else build_sources(cfg, self.http)
        self.notifiers: dict[str, Notifier] = (
            notifiers if notifiers is not None else build_notifiers(cfg.raw.get("notifiers") or {}, self.http)
        )
        pa_cfg = cfg.section("protected_areas")
        protected = ProtectedAreas.from_config(pa_cfg, cfg.base_dir) if pa_cfg.get("layers") else None
        self.fmt = Formatter(
            cfg.timezone,
            cfg.max_items_per_message,
            protected=protected,
            show_crtm05=as_bool(cfg.raw.get("show_crtm05"), False),
        )
        self.cluster_km = float(cfg.raw.get("cluster_km", 2.0))
        self.notify_errors = as_bool(cfg.raw.get("notify_errors"), True)
        # Registro del SATIF: con su propia sesión, que falla pronto (no retrasa la ejecución).
        self.satif = SatifRecorder(cfg.raw.get("satif") or {}, Http(timeout=30, retries=1) if http is None else self.http,
                                   cfg.state_file.parent / "satif")
        region = self._region()
        for src in self.sources:
            if hasattr(src, "set_region"):
                src.set_region(region)
            if hasattr(src, "set_cache_dir"):
                src.set_cache_dir(cfg.state_file.parent)
            if hasattr(src, "prepare"):
                cache = cfg.section("sources", src.name).get("cache_file")
                cache_path = Path(cache) if cache else cfg.state_file.parent / "forecast.json"
                if not cache_path.is_absolute():
                    cache_path = cfg.base_dir / cache_path
                src.prepare(cfg.areas, cfg.exclusive_areas, cfg.timezone, cache_path)
        glm = next((s for s in self.sources if getattr(s, "name", None) == "glm"), None)
        if glm is not None:
            self.fmt.lightning = glm.near
        imerg = next((s for s in self.sources if getattr(s, "name", None) == "imerg"), None)
        if imerg is not None:
            self.fmt.rain = imerg.near
        # Cruce de las alertas de GFW con los focos de calor previos (cruce.py).
        self.cruce_opts = cruce_mod.parse_config(cfg.raw.get("cruce_fuego"))
        self.fire_index: cruce_mod.FireIndex | None = None
        self.cruce_error: str | None = None

    def _region(self, margin: float = 0.5) -> tuple[float, float, float, float] | None:
        """bbox que cubre todas las áreas y la vista del mapa (con margen en grados)."""
        boxes = [tuple(a.bbox) for a in self.cfg.areas if getattr(a, "bbox", None)]
        view = self.cfg.raw.get("site_view")
        if view and len(view) == 4:
            boxes.append(tuple(float(v) for v in view))
        if not boxes:
            return None
        return (
            max(-180.0, min(b[0] for b in boxes) - margin),
            max(-90.0, min(b[1] for b in boxes) - margin),
            min(180.0, max(b[2] for b in boxes) + margin),
            min(90.0, max(b[3] for b in boxes) + margin),
        )

    # ------------------------------------------------------------------ envío
    def deliver(self, area: Area | None, msg: Message, report: RunReport, dry_run: bool) -> bool:
        """True si al menos un canal entregó el mensaje (o si es simulación)."""
        if dry_run or not self.notifiers:
            print("\n" + "=" * 60 + f"\n[{'SIMULACIÓN' if dry_run else 'CONSOLA'}]\n" + msg.plain())
            return True
        targets = self.notifiers
        if area is not None and area.channels is not None:
            targets = {k: v for k, v in self.notifiers.items() if k in area.channels}
            if not targets:
                log.warning("El área %s no tiene canales activos de %s", area.id, area.channels)
                print("\n" + "=" * 60 + "\n" + msg.plain())
                return True
        level = area.level if area is not None else None
        ok = False
        for name, notifier in targets.items():
            try:
                notifier.send(msg, level=level)
                ok = True
                log.info("Enviado por %s: %s (%s)", name, msg.title, msg.area_id)
            except Exception as exc:  # noqa: BLE001
                log.error("Fallo enviando por %s: %s", name, exc)
                report.delivery_errors.append(f"{name}: {exc}")
        if ok:
            report.messages_sent += 1
        return ok

    # ---------------------------------------------------------------- mensajes
    def build_messages(self, area: Area, events: list[Event]) -> list[Message]:
        msgs: list[Message] = []
        fires = [e for e in events if e.kind == "fire"]
        defo = [e for e in events if e.kind == "deforestation"]
        weather = [e for e in events if e.kind == "fire_weather"]
        if weather:
            msgs.append(self.fmt.fire_weather_message(area, weather))
        if fires:
            msgs.append(self.fmt.fire_message(area, fires, self.cluster_km))
        if defo:
            msgs.append(self.fmt.deforestation_message(area, defo, self.cluster_km))
        return msgs

    # -------------------------------------------------------------- ejecución
    def _begin_run(self, dry_run: bool) -> None:
        for src in self.sources:
            if hasattr(src, "begin_run"):
                src.begin_run()
            if hasattr(src, "persist_cache"):
                src.persist_cache = not dry_run

    def run_once(self, dry_run: bool = False, site_dir: Path | None = None) -> RunReport:
        """Una ejecución: alertas y, si se indica site_dir, la página web."""
        report = RunReport()
        self._begin_run(dry_run)
        builder = DashboardBuilder(self) if site_dir is not None else None
        if builder is not None:
            # Antes de las alertas: sin MAP_KEY, las alertas reutilizan el CSV del mapa.
            try:
                builder.collect_fires()
            except Exception as exc:  # noqa: BLE001
                log.exception("Página: no se pudieron obtener los incendios del mapa")
                builder.add_errors("firms", [str(exc)])
        self._build_fire_index(builder)
        state = State(self.cfg.state_file, self.cfg.retention_days)
        pruned = state.prune()
        if pruned:
            log.info("Estado: %d registros antiguos eliminados", pruned)
        try:
            # Primero las áreas de mayor prioridad (1 = máxima).
            for area in sorted(self.cfg.areas, key=lambda a: a.priority):
                self._run_area(area, state, report, dry_run, builder)
            self._system_notices(state, report, dry_run, builder)
        finally:
            if not dry_run:
                state.save()
        if builder is not None:
            self._write_site(builder, site_dir, report, persist=not dry_run)
        if not dry_run:
            self._record_satif(report, site_dir)
        return report

    def _build_fire_index(self, builder: DashboardBuilder | None) -> None:
        """Índice de focos previos (historial + ventana actual) para cruzar las alertas de GFW."""
        self.fire_index = None
        self.cruce_error = None
        self.fmt.prior_fire = None
        if not self.cruce_opts["activar"]:
            return
        if not any(getattr(s, "name", None) == "gfw" for s in self.sources):
            return
        try:
            now = self.clock() if self.clock else datetime.now(timezone.utc)
            today = now.astimezone(self.fmt.tz).date()
            self.fire_index = cruce_mod.build_index(
                self.cruce_opts, self.fmt.tz_name, self.cfg.state_file.parent / "historial",
                builder.fires if builder is not None else [], today)
            self.fmt.prior_fire = self.fire_index
            log.info("Cruce con fuego: %d detecciones indexadas (historial desde %s)",
                     self.fire_index.n, self.fire_index.desde)
        except Exception as exc:  # noqa: BLE001 - el cruce nunca impide los avisos
            log.exception("Cruce con fuego")
            self.cruce_error = str(exc)

    def _record_satif(self, report: RunReport, site_dir: Path | None) -> None:
        """Lee las clases del SATIF y las guarda junto al FWI propio. Nunca afecta a los avisos."""
        if not self.satif.enabled:
            return
        fw = next((s for s in self.sources if getattr(s, "name", None) == "fire_weather"), None)
        try:
            now = self.clock() if self.clock else None
            report.satif = self.satif.record(fw, self.cfg.timezone, now=now,
                                             repo_name=os.environ.get("GITHUB_REPOSITORY"), site_dir=site_dir)
        except Exception as exc:  # noqa: BLE001
            log.exception("Registro SATIF")
            report.satif = {"estado": "error", "errores": [f"SATIF: {exc}"]}
        for e in (report.satif or {}).get("errores") or []:
            log.warning("%s", e)

    def build_site(self, site_dir: Path) -> RunReport:
        """Solo la página (sin alertas ni estado): útil para verla en local."""
        report = RunReport()
        self._begin_run(dry_run=True)
        builder = DashboardBuilder(self)
        builder.collect_fires()
        self._build_fire_index(builder)
        self._write_site(builder, site_dir, report, persist=False)
        return report

    def _write_site(self, builder: DashboardBuilder, site_dir: Path, report: RunReport, persist: bool = True) -> None:
        try:
            builder.collect_deforestation()
            static = self.cfg.raw.get("site_static") or "site"
            static_dir = Path(static) if Path(static).is_absolute() else self.cfg.base_dir / static
            copy_static(static_dir, site_dir)
            write_site(builder, site_dir, history_dir=self.cfg.state_file.parent / "historial", persist=persist)
            try:
                defo_antigua.write(builder, site_dir, self.cfg.state_file.parent, persist=persist,
                                   now=self.clock() if getattr(self, "clock", None) else None)
            except Exception:  # noqa: BLE001 - el mapa ya está escrito; solo faltan las alertas viejas
                log.exception("No se pudo generar la deforestación antigua")
        except Exception as exc:  # noqa: BLE001 - las alertas ya se procesaron
            log.exception("No se pudo generar la página web")
            report.site_error = str(exc)

    def _run_area(
        self, area: Area, state: State, report: RunReport, dry_run: bool, builder: DashboardBuilder | None = None
    ) -> None:
        to_notify: list[Event] = []
        to_mark: list[str] = []
        bootstrap_counts: dict[str, int] = {}
        area_errors: list[str] = []
        for src in self.sources:
            if not area.uses_source(src.name):
                continue
            try:
                events, errors = src.fetch(area)
            except Exception as exc:  # noqa: BLE001
                events, errors = [], [f"{src.name}: {exc}"]
                log.exception("Fuente %s falló en %s", src.name, area.id)
            area_errors.extend(errors)
            if builder is not None:
                builder.add_errors(src.name, errors)
            events = self._drop_owned_by_higher_priority(area, src.name, events)
            uniq: dict[str, Event] = {}
            for e in events:
                uniq.setdefault(e.key, e)
            new = [e for k, e in uniq.items() if not state.is_seen(k)]
            scope = f"{area.id}:{src.name}"
            if (
                src.name in BOOTSTRAP_SOURCES
                and state.needs_bootstrap(scope)
                and not self.cfg.send_on_first_run
            ):
                # Arranque: lo existente se registra sin notificarlo. Solo se da por
                # completado (y se anuncia) si la fuente respondió sin errores.
                to_mark.extend(e.key for e in new)
                if not errors:
                    bootstrap_counts[src.name] = len(new)
                    if not dry_run:
                        state.set_bootstrapped(scope)
                continue
            if src.name in BOOTSTRAP_SOURCES and not errors and not dry_run:
                state.set_bootstrapped(scope)
            to_notify.extend(new)

        report.source_errors.extend(f"[{area.id}] {e}" for e in area_errors)

        if not area.notify:
            # Nivel silenciado en los ajustes: se registra lo detectado para que, al
            # reactivarlo, no se envíe en bloque lo ya ocurrido.
            if not dry_run:
                state.mark(to_mark + [e.key for e in to_notify])
            if to_notify:
                log.info("Área %s silenciada: %d evento(s) registrados sin avisar", area.id, len(to_notify))
            return
        report.new_events += len(to_notify)

        if to_mark and not dry_run:
            state.mark(to_mark)
        if bootstrap_counts:
            self.deliver(area, self.fmt.bootstrap_message(area, bootstrap_counts), report, dry_run)

        for msg in self.build_messages(area, to_notify):
            keys = [e.key for e in to_notify if msg.kind == e.kind]
            if self.deliver(area, msg, report, dry_run) and not dry_run:
                state.mark(keys)

        if area_errors and self.notify_errors and not dry_run:
            day_key = f"err:{area.id}:{datetime.now(timezone.utc).date().isoformat()}"
            if not state.is_seen(day_key):
                if self.deliver(area, self.fmt.error_message(area.id, area_errors), report, dry_run):
                    state.mark([day_key])

    def _system_notices(
        self, state: State, report: RunReport, dry_run: bool, builder: DashboardBuilder | None = None
    ) -> None:
        """Avisos de todo el sistema (no de un área): un satélite de FIRMS que no publica.

        Se envían una vez al día por producto a los destinos generales de cada canal,
        para no confundir "no hay focos" con "el satélite no está publicando".
        """
        firms = next((s for s in self.sources if s.name == "firms"), None)
        if firms is None or not hasattr(firms, "freshness"):
            return
        try:
            fresh = firms.freshness()
        except Exception as exc:  # noqa: BLE001 - informativo
            log.warning("No se pudo comprobar la frescura de FIRMS: %s", exc)
            return
        if builder is not None:
            builder.firms_freshness = fresh
        late = {p: info for p, info in fresh.items() if info.get("estado") == "atrasado"}
        if not late or not self.notify_errors:
            return
        today = datetime.now(timezone.utc).date().isoformat()
        pending = [p for p in late if not state.is_seen(f"aviso:firms-atrasado:{p}:{today}")]
        if not pending:
            return
        msg = self.fmt.stale_firms_message({p: late[p] for p in pending})
        if self.deliver(None, msg, report, dry_run) and not dry_run:
            state.mark([f"aviso:firms-atrasado:{p}:{today}" for p in pending])

    def _drop_owned_by_higher_priority(self, area: Area, source_name: str, events: list[Event]) -> list[Event]:
        """Con exclusive_areas, una detección se avisa solo en el área de mayor
        prioridad que la contiene (y que vigila esa misma fuente), para que un
        foco dentro de la zona prioritaria no se repita en la zona general."""
        if not self.cfg.exclusive_areas or source_name not in POINT_SOURCES:
            return events
        higher = [
            a for a in self.cfg.areas
            if a.id != area.id and a.priority < area.priority and a.uses_source(source_name)
        ]
        if not higher:
            return events
        return [e for e in events if not any(h.contains(e.lat, e.lon) for h in higher)]

    def loop(self, interval_s: int, healthcheck_url: str | None = None) -> None:
        from . import healthcheck  # importación local: evita un ciclo con cli

        interval_s = max(300, int(interval_s))
        log.info("Modo continuo: cada %d s", interval_s)
        while True:
            started = time.monotonic()
            healthcheck.ping(healthcheck_url, "start")
            try:
                rep = self.run_once()
                log.info(
                    "Ciclo terminado: %d eventos nuevos, %d mensajes, %d errores de fuente, %d de envío",
                    rep.new_events, rep.messages_sent, len(rep.source_errors), len(rep.delivery_errors),
                )
                healthcheck.ping(healthcheck_url, str(rep.exit_code),
                                 f"{rep.new_events} eventos nuevos, {rep.messages_sent} mensajes")
            except Exception as exc:  # noqa: BLE001
                log.exception("Error inesperado en el ciclo; se reintentará")
                healthcheck.ping(healthcheck_url, "fail", f"{type(exc).__name__}: {exc}")
            time.sleep(max(30, interval_s - (time.monotonic() - started)))
