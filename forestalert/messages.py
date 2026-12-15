"""Construcción de mensajes en español a partir de los eventos nuevos."""

from __future__ import annotations

import logging
from datetime import date, datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .crtm05 import format_crtm05
from .cruce import FireMatch, fire_line
from .geo import Area
from .grouping import Cluster, cluster_events
from .models import Event, Message
from .protected import ProtectedAreas

DIAS_ES = ("lun", "mar", "mié", "jue", "vie", "sáb", "dom")
CONF_ES = {"low": "baja", "nominal": "nominal", "high": "alta", "highest": "máxima"}
# Al final de los avisos: quien los recibe en el teléfono no debe confundirlos con un aviso oficial.
# Prioridad de la zona en palabras. Los niveles internos (PRIORITARIA, INTERMEDIA, BAJA) siguen igual
# en config.yaml, ajustes y destinos por nivel; solo cambia el texto del mensaje, para que «BAJA» no
# se lea como la confianza del satélite ni «INTERMEDIA» como el nivel de riesgo (igual que en el mapa,
# site/mapa.js). Un nivel que no es de los tres conocidos se muestra tal cual.
NIVEL_PRIORIDAD = {"PRIORITARIA": "alta", "INTERMEDIA": "media", "BAJA": "baja"}
NIVEL_ZONA = {"PRIORITARIA": "área prioritaria", "INTERMEDIA": "dentro de ASP", "BAJA": "fuera de ASP"}


def level_title(level: str) -> str:
    """Final del título: «prioridad baja»; un nivel desconocido queda como estaba."""
    return f"prioridad {NIVEL_PRIORIDAD[level]}" if level in NIVEL_PRIORIDAD else level


def level_text(level: str) -> str:
    """Renglón del mensaje: «baja (fuera de ASP)»; un nivel desconocido queda como estaba."""
    return f"{NIVEL_PRIORIDAD[level]} ({NIVEL_ZONA[level]})" if level in NIVEL_PRIORIDAD else level


NO_OFICIAL = "ForestAlert es una herramienta de apoyo: no sustituye al SATIF ni a los avisos oficiales del SINAC."


def maps_link(lat: float, lon: float) -> str:
    return f"https://www.google.com/maps/search/?api=1&query={lat:.5f},{lon:.5f}"


def firms_map_link(lat: float, lon: float) -> str:
    return f"https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@{lon:.4f},{lat:.4f},11.0z"


def gfw_map_link() -> str:
    return "https://www.globalforestwatch.org/map/"


def lightning_text(info: dict) -> str:
    """Frase sobre los rayos cerca de un foco a partir de GlmSource.near()."""
    radio = f"{info['radio_km']:g}"
    horas = f"{info['horas']:g}"
    cov = float(info.get("cobertura") or 0)
    if info["n"]:
        txt = f"Rayos (GOES-19 GLM) a ≤ {radio} km en las {horas} h previas: {info['n']}"
    else:
        txt = f"Sin rayos (GOES-19 GLM) a ≤ {radio} km en las {horas} h previas"
    if cov < 0.95:
        txt += f" (datos de solo el {cov * 100:.0f} % de ese periodo)"
    return txt


def rain_text(info: dict) -> str:
    """Frase sobre la lluvia estimada en la celda de un foco a partir de ImergSource.near()."""
    horas = f"{info['horas']:g}"
    cov = float(info.get("cobertura") or 0)
    mm = float(info.get("mm") or 0)
    if mm > 0:
        txt = f"Lluvia estimada (NASA IMERG) en la celda del foco en las {horas} h previas: {mm:.1f} mm"
    else:
        txt = f"Sin lluvia estimada (NASA IMERG) en la celda del foco en las {horas} h previas"
    if cov < 0.95:
        txt += f" (datos de solo el {cov * 100:.0f} % de ese periodo)"
    return txt


class Formatter:
    def __init__(
        self,
        tz_name: str,
        max_items: int,
        protected: ProtectedAreas | None = None,
        show_crtm05: bool = False,
    ) -> None:
        try:
            self.tz = ZoneInfo(tz_name)
        except (ZoneInfoNotFoundError, ValueError):
            self.tz = ZoneInfo("UTC")
        self.tz_name = tz_name if self.tz.key == tz_name else "UTC"
        self.max_items = max_items
        self.protected = protected
        self.show_crtm05 = show_crtm05
        # Rayos cerca de un foco (GOES-19 GLM): función (lat, lon, hora) -> dict | None. La fija App.
        self.lightning = None
        self.rain = None  # ImergSource.near: lluvia en la celda del foco (contexto)
        # Cruce con focos de calor previos (cruce.FireIndex) para las alertas de GFW. La fija App.
        self.prior_fire = None

    def fmt_dt(self, dt: datetime | None, with_time: bool = True) -> str:
        if dt is None:
            return "fecha desconocida"
        local = dt.astimezone(self.tz)
        return local.strftime("%Y-%m-%d %H:%M") + f" ({self.tz_name})" if with_time else local.strftime("%Y-%m-%d")

    @staticmethod
    def header(area: Area) -> list[str]:
        lines = [f"Área: {area.name}"]
        if area.level:
            lines.append(f"Prioridad de la zona: {level_text(area.level)}")
        return lines

    @staticmethod
    def title(base: str, area: Area) -> str:
        return f"{base} · {level_title(area.level)}" if area.level else base

    def location_lines(self, lat: float, lon: float, indent: str = "   ") -> list[str]:
        """Punto central: coordenadas CRTM05, relación con ASP y enlace a Google Maps."""
        lines: list[str] = []
        if self.show_crtm05:
            lines.append(f"{indent}Punto central CRTM05 (EPSG:5367): {format_crtm05(lat, lon)}")
        else:
            lines.append(f"{indent}Punto central: {lat:.5f}, {lon:.5f}")
        if self.protected is not None:
            lines.append(f"{indent}{self.protected.describe(lat, lon)}")
        lines.append(f"{indent}Google Maps: {maps_link(lat, lon)}")
        return lines

    @staticmethod
    def _conf(c: Cluster) -> str:
        cs = c.confidences()
        return "/".join(CONF_ES.get(x, x) for x in cs) if cs else "s/d"

    def fire_message(self, area: Area, events: list[Event], cluster_km: float) -> Message:
        clusters = sorted(
            cluster_events(events, cluster_km),
            key=lambda c: (c.max_attr("frp") or 0, c.size),
            reverse=True,
        )
        n_high = sum(1 for e in events if e.confidence == "high")
        lines = self.header(area) + [
            f"Detecciones nuevas: {len(events)} (confianza alta: {n_high}) en {len(clusters)} foco(s)",
            "",
        ]
        for i, c in enumerate(clusters[: self.max_items], 1):
            frp = c.max_attr("frp")
            sats = ", ".join(s.replace("FIRMS ", "") for s in c.sources())
            lines.append(
                f"{i}) {c.size} detección(es) · FRP máx {frp:.1f} MW · conf. {self._conf(c)}"
                if frp is not None
                else f"{i}) {c.size} detección(es) · conf. {self._conf(c)}"
            )
            lines.append(f"   Última: {self.fmt_dt(c.last)} · {sats}")
            goes = [e for e in c.events if e.attrs.get("product") == "GOES19_FDC"]
            if goes:
                firsts = [e.attrs.get("primera") or e.when for e in goes if (e.attrs.get("primera") or e.when)]
                scans = max(int(e.attrs.get("barridos") or 1) for e in goes)
                lines.append(
                    f"   GOES-19: {len(goes)} píxel(es) · primera detección {self.fmt_dt(min(firsts) if firsts else None)}"
                    f" · hasta {scans} barrido(s) de 10 min por píxel"
                )
            ray = self.lightning_line(c)
            if ray:
                lines.append(ray)
            rain = self.rain_line(c)
            if rain:
                lines.append(rain)
            lines += self.location_lines(c.lat, c.lon)
        if len(clusters) > self.max_items:
            lines.append(f"… y {len(clusters) - self.max_items} foco(s) más.")
        top = clusters[0]
        has_goes = any(e.attrs.get("product") == "GOES19_FDC" for e in events)
        has_s3 = any(e.attrs.get("product") == "S3_SLSTR_FRP" for e in events)
        has_firms = any(e.attrs.get("product") not in ("GOES19_FDC", "S3_SLSTR_FRP") for e in events)
        names = [x for x, on in (("NASA FIRMS", has_firms), ("NOAA GOES-19", has_goes),
                                 ("Copernicus Sentinel-3 (EUMETSAT)", has_s3)) if on]
        fuentes = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " y " + names[-1]
        lines += [
            "",
            f"Mapa FIRMS: {firms_map_link(top.lat, top.lon)}",
            f"Fuente: {fuentes}. Un foco de calor puede ser fuego agrícola, industrial o un falso positivo: verificar.",
        ]
        if has_goes:
            lines.append(
                "GOES-19: píxel de unos 2 km (la ubicación es el centro del píxel); producto de NOAA en "
                "madurez provisional."
            )
        if has_s3:
            lines.append(
                "Sentinel-3: píxel de 1 km del SLSTR, producto casi en tiempo real de EUMETSAT; de día "
                "puede dar falsas alarmas por superficies brillantes o bordes de nube."
            )
        lines.append(NO_OFICIAL)
        sev = "critical" if n_high or (top.max_attr("frp") or 0) >= 50 or area.priority == 1 else "warning"
        return Message(
            title=self.title("🔥 ALERTA: posibles incendios activos", area),
            lines=lines,
            area_id=area.id,
            severity=sev,
            kind="fire",
        )

    def lightning_line(self, c: Cluster, indent: str = "   ") -> str | None:
        """Rayos (GOES-19 GLM) cerca del foco antes de su primera detección; None si no hay datos."""
        if self.lightning is None:
            return None
        firsts = [e.attrs.get("primera") or e.when for e in c.events if (e.attrs.get("primera") or e.when)]
        try:
            info = self.lightning(c.lat, c.lon, min(firsts) if firsts else None)
        except Exception:  # noqa: BLE001 - el contexto de rayos nunca impide el aviso
            logging.getLogger(__name__).exception("Rayos GLM")
            return None
        if not info:
            return None
        return indent + lightning_text(info)

    def rain_line(self, c: Cluster, indent: str = "   ") -> str | None:
        """Lluvia estimada por IMERG en la celda del foco antes de su primera detección; None sin datos."""
        if self.rain is None:
            return None
        firsts = [e.attrs.get("primera") or e.when for e in c.events if (e.attrs.get("primera") or e.when)]
        try:
            info = self.rain(c.lat, c.lon, min(firsts) if firsts else None)
        except Exception:  # noqa: BLE001 - el contexto de lluvia nunca impide el aviso
            logging.getLogger(__name__).exception("Lluvia IMERG")
            return None
        if not info:
            return None
        return indent + rain_text(info)

    def prior_fire_line(self, c: Cluster, indent: str = "   ") -> str | None:
        """Focos de calor previos cerca de los píxeles de la zona (cruce.py); None si no hay."""
        if self.prior_fire is None:
            return None
        agg = FireMatch()
        seen: set[int] = set()
        pixels = 0
        try:
            for e in c.events:
                m = self.prior_fire.near(e.lat, e.lon, e.when)
                if m is None:
                    continue
                pixels += 1
                for d in m.detecciones:
                    if id(d) not in seen:
                        seen.add(id(d))
                        agg.detecciones.append(d)
                if agg.dist_min_m is None or m.dist_min_m < agg.dist_min_m:
                    agg.dist_min_m = m.dist_min_m
        except Exception:  # noqa: BLE001 - el cruce nunca impide el aviso
            logging.getLogger(__name__).exception("Cruce con focos de calor")
            return None
        if not agg.detecciones:
            return None
        return indent + fire_line(agg, lambda d: d.isoformat(), pixels if pixels < c.size else None)

    def deforestation_message(self, area: Area, events: list[Event], cluster_km: float) -> Message:
        lines = self.header(area) + [f"Alertas nuevas: {len(events)} píxel(es)", ""]
        by_ds: dict[str, list[Event]] = {}
        for e in events:
            by_ds.setdefault(e.attrs.get("label", e.source), []).append(e)
        shown = 0
        total_clusters = 0
        for label, evs in by_ds.items():
            clusters = sorted(cluster_events(evs, cluster_km), key=lambda c: c.size, reverse=True)
            total_clusters += len(clusters)
            lines.append(f"▸ {label}: {len(evs)} píxel(es) en {len(clusters)} zona(s)")
            for c in clusters:
                if shown >= self.max_items:
                    break
                shown += 1
                # Cada píxel ~10-30 m; el número de píxeles orienta sobre el tamaño, no es superficie exacta.
                lines.append(
                    f"   • {c.size} px · conf. {self._conf(c)} · fecha {self.fmt_dt(c.last, with_time=False)}"
                )
                fire = self.prior_fire_line(c, indent="     ")
                if fire:
                    lines.append(fire)
                lines += self.location_lines(c.lat, c.lon, indent="     ")
        if total_clusters > shown:
            lines.append(f"… y {total_clusters - shown} zona(s) más.")
        lines += [
            "",
            f"Mapa GFW: {gfw_map_link()}",
            "Fuente: Global Forest Watch. La fecha es la de detección satelital; las alertas pueden publicarse días después.",
            NO_OFICIAL,
        ]
        high = any(e.confidence in ("high", "highest") for e in events)
        return Message(
            title=self.title("🌳 ALERTA: posible deforestación", area),
            lines=lines,
            area_id=area.id,
            severity="critical" if high or area.priority == 1 else "warning",
            kind="deforestation",
        )

    def fire_weather_message(self, area: Area, events: list[Event]) -> Message:
        """Un mensaje por área con los días de riesgo nuevos (o que suben de nivel)."""
        evs = sorted(events, key=lambda e: e.attrs["date"])
        lines = self.header(area) + [
            "Pronóstico de condiciones meteorológicas favorables a incendios:",
            "",
        ]
        for ev in evs:
            a = ev.attrs
            d = date.fromisoformat(a["date"])
            lines.append(
                f"▸ {DIAS_ES[d.weekday()]} {d.isoformat()}: {str(a['level']).upper()} "
                f"(FFWI máx. {a['ffwi']}; {a['points_at_risk']} de {a['points_total']} punto(s) en riesgo)"
            )
            lines.append(
                f"   Hora del máximo: {self.fmt_dt(ev.when)} · Temp. {a['temp_c']} °C · "
                f"Humedad {a['rh']} % · Viento {a['wind_kmh']} km/h"
            )
            lines += self.location_lines(ev.lat, ev.lon)
        lines += [
            "",
            "Índice de Fosberg (FFWI) calculado con el pronóstico de Open-Meteo: indica condiciones "
            "favorables a la propagación, no la existencia de un incendio. Extreme precauciones y evite quemas.",
            NO_OFICIAL,
        ]
        critical = any(e.attrs["level"] != e.attrs.get("lowest_level") for e in evs)
        return Message(
            title=self.title("⚠️ RIESGO de incendio pronosticado", area),
            lines=lines,
            area_id=area.id,
            severity="critical" if critical else "warning",
            kind="fire_weather",
        )

    def bootstrap_message(self, area: Area, counts: dict[str, int]) -> Message:
        lines = self.header(area) + ["Monitoreo iniciado. Registros existentes marcados como ya vistos:"]
        lines += [f"  • {k}: {v}" for k, v in counts.items()]
        lines.append("Desde ahora solo se notificarán detecciones nuevas.")
        return Message(title="✅ ForestAlert activo", lines=lines, area_id=area.id)

    def stale_firms_message(self, late: dict[str, dict]) -> Message:
        """Aviso de satélites que no publican datos recientes (una vez al día)."""
        lines = [
            "Estos productos de NASA FIRMS no tienen datos recientes. Mientras dure, la ausencia de "
            "focos en el mapa NO significa que no haya fuego:",
        ]
        for product, info in late.items():
            lines.append(f"  • {product}: {info.get('detalle') or 'sin datos recientes'}")
        lines.append("Se sigue con los demás satélites. Estado en https://firms.modaps.eosdis.nasa.gov/")
        return Message(
            title="🛰️ ForestAlert: satélite sin datos recientes",
            lines=lines,
            area_id="sistema",
            severity="warning",
            kind="sistema",
        )

    def error_message(self, area_id: str, errors: list[str]) -> Message:
        lines = ["Algunas fuentes fallaron en esta ejecución (se reintentará):"]
        lines += [f"  • {e[:300]}" for e in errors[:10]]
        return Message(title="⚙️ ForestAlert: incidencia técnica", lines=lines, area_id=area_id, severity="info")
