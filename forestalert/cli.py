"""Interfaz de línea de comandos.

  python -m forestalert run          # una ejecución (ideal para cron / GitHub Actions)
  python -m forestalert run --dry-run
  python -m forestalert run --site _site   # además genera la página web en _site/
  python -m forestalert site --out _site   # solo la página (sin alertas ni estado)
  python -m forestalert loop --interval 1800
  python -m forestalert check        # valida configuración y claves
  python -m forestalert test-notify  # envía un mensaje de prueba a todos los canales
  python -m forestalert gfw-key      # crea una API key de Global Forest Watch
"""

from __future__ import annotations

import argparse
import getpass
import json
import logging
import os
import sys
from datetime import timedelta
from pathlib import Path

from . import __version__
from . import healthcheck
from .app import App, build_sources
from .config import load_config
from .http import Http
from .models import Message
from .notifiers import build_notifiers
from .sources.firms import FirmsSource
from .sources.gfw import GfwSource, create_api_key
from .sources.glm import GlmSource
from .sources.imerg import ImergSource, read_rain
from .sources.goes import GoesSource
from .sources.sentinel3 import Sentinel3Source, read_frp_csv


def _setup_logging(verbose: bool) -> None:
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )


def _healthcheck_url(cfg) -> str | None:
    return os.environ.get("HEALTHCHECK_URL") or (cfg.raw.get("healthcheck_url") or None)


def run_report_text(rep) -> str:
    lines = [
        f"ForestAlert {__version__}: {rep.new_events} eventos nuevos, {rep.messages_sent} mensajes, "
        f"{len(rep.source_errors)} errores de fuente, {len(rep.delivery_errors)} errores de envío.",
    ]
    lines += [f"- {e}" for e in (rep.delivery_errors + rep.source_errors)[:20]]
    if rep.site_error:
        lines.append(f"- Página web: {rep.site_error}")
    sat = getattr(rep, "satif", None)
    if sat and sat.get("estado") not in (None, "desactivado"):
        horas = ", ".join(f"{h} h" for h in sorted(sat.get("horas") or {}))
        lines.append(f"- Registro SATIF: {sat.get('estado')}"
                     + (f" ({horas} leídas; {sat.get('dias')} días registrados)" if horas else ""))
        lines += [f"  {e}" for e in (sat.get("errores") or [])[:3]]
    return "\n".join(lines)


def cmd_run(args) -> int:
    cfg = load_config(args.config)
    # En simulación no se avisa a la vigilancia: no es una ejecución real.
    hc = None if args.dry_run else _healthcheck_url(cfg)
    healthcheck.ping(hc, "start")
    try:
        app = App(cfg)
        rep = app.run_once(dry_run=args.dry_run, site_dir=Path(args.site) if args.site else None)
    except BaseException as exc:
        healthcheck.ping(hc, "fail", f"ForestAlert se interrumpió: {type(exc).__name__}: {exc}")
        raise
    logging.info(
        "Fin: %d eventos nuevos, %d mensajes enviados, %d errores de fuente, %d errores de envío",
        rep.new_events, rep.messages_sent, len(rep.source_errors), len(rep.delivery_errors),
    )
    for e in rep.source_errors + rep.delivery_errors:
        logging.warning("  %s", e)
    if rep.site_error:
        logging.error("Página web: %s", rep.site_error)
    healthcheck.ping(hc, str(rep.exit_code), run_report_text(rep))
    return rep.exit_code


def cmd_site(args) -> int:
    rep = App(load_config(args.config), notifiers={}).build_site(Path(args.out))
    if rep.site_error:
        logging.error("Página web: %s", rep.site_error)
    else:
        print(f"Página generada en {args.out}. Para verla: python -m http.server -d {args.out} 8000")
    return rep.exit_code


def cmd_loop(args) -> int:
    cfg = load_config(args.config)
    App(cfg).loop(args.interval, healthcheck_url=_healthcheck_url(cfg))
    return 0


def cmd_check(args) -> int:
    cfg = load_config(args.config)
    http = Http()
    ok = True
    print(f"Configuración OK: {len(cfg.areas)} área(s): " + ", ".join(f"{a.id} {a.bbox}" for a in cfg.areas))
    try:
        sources = build_sources(cfg, http)
        print("Fuentes activas:", ", ".join(s.name for s in sources))
    except Exception as exc:  # noqa: BLE001
        print("ERROR en fuentes:", exc)
        return 1
    try:
        notifiers = build_notifiers(cfg.raw.get("notifiers") or {}, http)
        print("Canales activos:", ", ".join(notifiers) or "(ninguno: se imprimirá en consola)")
    except Exception as exc:  # noqa: BLE001
        print("ERROR en canales:", exc)
        ok = False
    for s in sources:
        if isinstance(s, FirmsSource):
            try:
                print("FIRMS MAP_KEY:", json.dumps(s.check_key(), ensure_ascii=False))
            except Exception as exc:  # noqa: BLE001
                print("FIRMS MAP_KEY: no verificable:", exc)
                ok = False
        if isinstance(s, GoesSource):
            try:
                scans = s._available_scans()
                last = max(scans) if scans else None
                print(f"GOES {s.bucket}/{s.product}: {len(scans)} barridos en las últimas {s.lookback_hours:g} h"
                      + (f", el último {last}" if last else ""))
                if not scans:
                    ok = False
            except Exception as exc:  # noqa: BLE001
                print(f"GOES {s.bucket}: ERROR {exc}")
                ok = False
        if isinstance(s, GlmSource):
            try:
                avail = s._available()
                last = max(avail) if avail else None
                print(f"GLM {s.bucket}/{s.product}: {len(avail)} archivos en las últimas {s.lookback_hours:g} h"
                      + (f", el último {last}" if last else ""))
                if not avail:
                    ok = False
            except Exception as exc:  # noqa: BLE001
                print(f"GLM {s.bucket}: ERROR {exc}")
                ok = False
        if isinstance(s, ImergSource):
            try:
                avail = s._available()
                last = max(avail) if avail else None
                print(f"IMERG: {len(avail)} medias horas en las últimas {s.lookback_hours:g} h"
                      + (f", la última empieza {last}" if last else ""))
                if last is None:
                    ok = False
                else:
                    data = s._fetch_one(avail[last])
                    bbox = (-180.0, -90.0, 180.0, 90.0)
                    if cfg.areas:
                        bbox = (min(a.bbox[0] for a in cfg.areas), min(a.bbox[1] for a in cfg.areas),
                                max(a.bbox[2] for a in cfg.areas), max(a.bbox[3] for a in cfg.areas))
                    rain, missing = read_rain(data, bbox)
                    print(f"IMERG: último archivo leído: {len(data) / 1e6:.1f} MB, {len(rain)} celdas con lluvia"
                          f" y {len(missing)} sin dato en las áreas")
            except Exception as exc:  # noqa: BLE001
                print(f"IMERG: ERROR {exc}")
                ok = False
        if isinstance(s, Sentinel3Source):
            try:
                bbox = (-180.0, -90.0, 180.0, 90.0)
                if cfg.areas:
                    bbox = (min(a.bbox[0] for a in cfg.areas), min(a.bbox[1] for a in cfg.areas),
                            max(a.bbox[2] for a in cfg.areas), max(a.bbox[3] for a in cfg.areas))
                s.set_region(bbox)
                s._access_token()  # comprueba las claves; el token no se imprime
                print("Sentinel-3: claves del API de EUMETSAT aceptadas")
                now = s.now()
                granules = s._search(now - timedelta(hours=s.lookback_hours), now)
                with_fire = [g for g in granules if g["fuego"] is not False]
                last = max((g["inicio"] for g in granules), default=None)
                print(f"Sentinel-3: {len(granules)} gránulos sobre las áreas en las últimas {s.lookback_hours:g} h"
                      f" ({len(with_fire)} con fuego)" + (f", el último {last}" if last else ""))
                if with_fire:
                    g = max(with_fire, key=lambda x: x["inicio"])
                    text = s._download(g["url"])
                    header = next((ln for ln in text.splitlines() if "lat" in ln.lower() and "lon" in ln.lower()), "")
                    dets = read_frp_csv(text, satellite=g["satellite"])
                    print(f"Sentinel-3: {g['id'][:47]}: {len(text.encode()) / 1024:.1f} kB, {len(dets)} píxeles con fuego")
                    print(f"Sentinel-3: columnas del CSV: {header.strip()[:300]}")
            except Exception as exc:  # noqa: BLE001
                print(f"Sentinel-3: ERROR {exc}")
                ok = False
        if isinstance(s, GfwSource):
            for ds in s.datasets:
                try:
                    date_f, conf_f = s._resolve_fields(ds)
                    print(f"GFW {ds['id']}: fecha={date_f} confianza={conf_f}")
                except Exception as exc:  # noqa: BLE001
                    print(f"GFW {ds['id']}: ERROR {exc}")
                    ok = False
    return 0 if ok else 1


def cmd_test_notify(args) -> int:
    cfg = load_config(args.config)
    notifiers = build_notifiers(cfg.raw.get("notifiers") or {}, Http())
    if not notifiers:
        print("No hay canales activos en 'notifiers'.")
        return 1
    msg = Message(
        title="🧪 Prueba de ForestAlert",
        lines=["Si recibe este mensaje, el canal está bien configurado.", f"Versión {__version__}"],
        area_id="test",
    )
    rc = 0
    for name, n in notifiers.items():
        # Destino general y, por separado, el de cada zona de prioridad configurada.
        checks = [(None, msg, True)] if n.default else []
        for level in n.levels():
            lm = Message(title=f"{msg.title} · {level}", lines=msg.lines + [f"Destino de la zona {level}."],
                         area_id="test")
            checks.append((level, lm, False))
        for level, m, include_default in checks:
            label = f"{name} ({level})" if level else name
            try:
                n.send(m, level=level, include_default=include_default)
                print(f"{label}: OK")
            except Exception as exc:  # noqa: BLE001
                print(f"{label}: ERROR {exc}")
                rc = 1
    return rc


def cmd_satif(args) -> int:
    from datetime import date

    from . import satif

    cfg = load_config(args.config)
    folder = Path(args.dir) if args.dir else cfg.state_file.parent / "satif"
    hours = (6, 12, 18) if args.hora == "todas" else (int(args.hora),)
    text = satif.report(
        folder, index=args.indice, hours=hours,
        desde=date.fromisoformat(args.desde) if args.desde else None,
        hasta=date.fromisoformat(args.hasta) if args.hasta else None,
        nivel=args.nivel, rounds=args.remuestreos, balanced=not args.sin_equilibrar,
    )
    print(text)
    return 0


def cmd_gfw_key(args) -> int:
    print("Cree antes una cuenta gratuita en https://www.globalforestwatch.org (Mi GFW).")
    user = os.environ.get("GFW_USERNAME") or input("Email/usuario GFW: ").strip()
    pwd = os.environ.get("GFW_PASSWORD") or getpass.getpass("Contraseña GFW: ")
    org = input("Organización (texto libre): ").strip() or "Particular"
    key = create_api_key(Http(), user, pwd, alias=args.alias, organization=org, email=user)
    print("\nAPI key creada. Guárdela como secreto GFW_API_KEY:\n" + key)
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="forestalert", description="Alertas de incendios y deforestación")
    p.add_argument("--version", action="version", version=__version__)
    p.add_argument("-c", "--config", default=os.environ.get("FORESTALERT_CONFIG", "config.yaml"))
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="Una ejecución")
    r.add_argument("--dry-run", action="store_true", help="Muestra los mensajes sin enviar ni guardar estado")
    r.add_argument("--site", metavar="DIR", help="Genera también la página web (mapa) en DIR")
    r.set_defaults(func=cmd_run)
    st = sub.add_parser("site", help="Genera solo la página web (no envía ni guarda estado)")
    st.add_argument("--out", default="_site", help="Directorio de salida (por defecto _site)")
    st.set_defaults(func=cmd_site)
    lp = sub.add_parser("loop", help="Ejecución continua")
    lp.add_argument("--interval", type=int, default=int(os.environ.get("FORESTALERT_INTERVAL", 1800)))
    lp.set_defaults(func=cmd_loop)
    sub.add_parser("check", help="Valida configuración y claves").set_defaults(func=cmd_check)
    sub.add_parser("test-notify", help="Mensaje de prueba").set_defaults(func=cmd_test_notify)
    sa = sub.add_parser("satif-ajuste", help="Compara el registro del SATIF con el FWI propio y propone cortes")
    sa.add_argument("--dir", help="Carpeta del registro (por defecto state/satif junto al estado)")
    sa.add_argument("--indice", default="fwi", choices=["fwi", "fwi_diario", "isi", "bui", "ffmc", "ffwi", "cbi"],
                    help="Valor propio que se compara (por defecto el FWI de la misma hora)")
    sa.add_argument("--hora", default="todas", choices=["6", "12", "18", "todas"])
    sa.add_argument("--desde", metavar="AAAA-MM-DD")
    sa.add_argument("--hasta", metavar="AAAA-MM-DD")
    sa.add_argument("--nivel", choices=["PRIORITARIA", "INTERMEDIA", "BAJA"], help="Solo puntos de ese nivel")
    sa.add_argument("--remuestreos", type=int, default=200, help="Remuestreos por días para el intervalo (0 = ninguno)")
    sa.add_argument("--sin-equilibrar", action="store_true", help="Que pese más la clase con más casos")
    sa.set_defaults(func=cmd_satif)
    g = sub.add_parser("gfw-key", help="Crea una API key de GFW")
    g.add_argument("--alias", default="forestalert")
    g.set_defaults(func=cmd_gfw_key)
    args = p.parse_args(argv)
    _setup_logging(args.verbose)
    try:
        return args.func(args)
    except (ValueError, FileNotFoundError) as exc:
        logging.error("%s", exc)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
