"""Construcción de mensajes en español a partir de los eventos nuevos."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .geo import Area
from .grouping import Cluster, cluster_events
from .models import Event, Message

CONF_ES = {"low": "baja", "nominal": "nominal", "high": "alta", "highest": "máxima"}


def maps_link(lat: float, lon: float) -> str:
    return f"https://www.google.com/maps/search/?api=1&query={lat:.5f},{lon:.5f}"


def firms_map_link(lat: float, lon: float) -> str:
    return f"https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@{lon:.4f},{lat:.4f},11.0z"


def gfw_map_link() -> str:
    return "https://www.globalforestwatch.org/map/"


class Formatter:
    def __init__(self, tz_name: str, max_items: int) -> None:
        try:
            self.tz = ZoneInfo(tz_name)
        except (ZoneInfoNotFoundError, ValueError):
            self.tz = ZoneInfo("UTC")
        self.tz_name = tz_name if self.tz.key == tz_name else "UTC"
        self.max_items = max_items

    def fmt_dt(self, dt: datetime | None, with_time: bool = True) -> str:
        if dt is None:
            return "fecha desconocida"
        local = dt.astimezone(self.tz)
        return local.strftime("%Y-%m-%d %H:%M") + f" ({self.tz_name})" if with_time else local.strftime("%Y-%m-%d")

    @staticmethod
    def header(area: Area) -> list[str]:
        lines = [f"Área: {area.name}"]
        if area.level:
            lines.append(f"Nivel de prioridad: {area.level}")
        return lines

    @staticmethod
    def zone_of(area: Area, c: Cluster) -> str | None:
        if not area.subzones:
            return None
        names = sorted({z for z in (area.subzone(e.lat, e.lon) for e in c.events) if z})
        return " / ".join(names) if names else None

    @staticmethod
    def zone_summary(area: Area, events: list[Event]) -> list[str]:
        if not area.subzones:
            return []
        counts: dict[str, int] = {}
        for e in events:
            z = area.subzone(e.lat, e.lon) or "sin subzona"
            counts[z] = counts.get(z, 0) + 1
        return ["Por zona: " + " · ".join(f"{k}: {v}" for k, v in sorted(counts.items()))]

    @staticmethod
    def title(base: str, area: Area) -> str:
        return f"{base} · {area.level}" if area.level else base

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
        ] + self.zone_summary(area, events) + [""]
        for i, c in enumerate(clusters[: self.max_items], 1):
            frp = c.max_attr("frp")
            sats = ", ".join(s.replace("FIRMS ", "") for s in c.sources())
            lines.append(
                f"{i}) {c.size} detección(es) · FRP máx {frp:.1f} MW · conf. {self._conf(c)}"
                if frp is not None
                else f"{i}) {c.size} detección(es) · conf. {self._conf(c)}"
            )
            lines.append(f"   Última: {self.fmt_dt(c.last)} · {sats}")
            zone = self.zone_of(area, c)
            if zone:
                lines.append(f"   Zona: {zone}")
            lines.append(f"   {maps_link(c.lat, c.lon)}")
        if len(clusters) > self.max_items:
            lines.append(f"… y {len(clusters) - self.max_items} foco(s) más.")
        top = clusters[0]
        lines += [
            "",
            f"Mapa FIRMS: {firms_map_link(top.lat, top.lon)}",
            "Fuente: NASA FIRMS. Un foco de calor puede ser fuego agrícola, industrial o un falso positivo: verificar.",
        ]
        sev = "critical" if n_high or (top.max_attr("frp") or 0) >= 50 or area.priority == 1 else "warning"
        return Message(
            title=self.title("🔥 ALERTA: posibles incendios activos", area),
            lines=lines,
            area_id=area.id,
            severity=sev,
            kind="fire",
        )

    def deforestation_message(self, area: Area, events: list[Event], cluster_km: float) -> Message:
        lines = self.header(area) + [f"Alertas nuevas: {len(events)} píxel(es)"] + self.zone_summary(area, events) + [""]
        by_ds: dict[str, list[Event]] = {}
        for e in events:
            by_ds.setdefault(e.attrs.get("label", e.source), []).append(e)
        shown = 0
        for label, evs in by_ds.items():
            clusters = sorted(cluster_events(evs, cluster_km), key=lambda c: c.size, reverse=True)
            lines.append(f"▸ {label}: {len(evs)} píxel(es) en {len(clusters)} zona(s)")
            for c in clusters:
                if shown >= self.max_items:
                    break
                shown += 1
                # Cada píxel ~10-30 m; el número de píxeles orienta sobre el tamaño, no es superficie exacta.
                zone = self.zone_of(area, c)
                lines.append(
                    f"   • {c.size} px · conf. {self._conf(c)} · fecha {self.fmt_dt(c.last, with_time=False)}"
                    + (f" · {zone}" if zone else "")
                )
                lines.append(f"     {maps_link(c.lat, c.lon)}")
        total_clusters = sum(len(cluster_events(v, cluster_km)) for v in by_ds.values())
        if total_clusters > shown:
            lines.append(f"… y {total_clusters - shown} zona(s) más.")
        lines += [
            "",
            f"Mapa GFW: {gfw_map_link()}",
            "Fuente: Global Forest Watch. La fecha es la de detección satelital; las alertas pueden publicarse días después.",
        ]
        high = any(e.confidence in ("high", "highest") for e in events)
        return Message(
            title=self.title("🌳 ALERTA: posible deforestación", area),
            lines=lines,
            area_id=area.id,
            severity="critical" if high or area.priority == 1 else "warning",
            kind="deforestation",
        )

    def fire_weather_message(self, area: Area, ev: Event) -> Message:
        a = ev.attrs
        lines = self.header(area) + [
            f"Riesgo: {str(a['level']).upper()} (FFWI {a['ffwi']})",
            f"Máximo previsto: {self.fmt_dt(ev.when)}",
            f"Temp. {a['temp_c']} °C · Humedad {a['rh']} % · Viento {a['wind_kmh']} km/h",
            f"Punto: {maps_link(ev.lat, ev.lon)}",
            "",
            "Índice meteorológico (Fosberg) con pronóstico Open-Meteo: indica condiciones favorables "
            "a la propagación, no la existencia de un incendio. Extreme precauciones y evite quemas.",
        ]
        sev = "warning" if a["level"] == a.get("lowest_level") else "critical"
        return Message(
            title=self.title("⚠️ RIESGO de incendio por meteorología", area), lines=lines, area_id=area.id, severity=sev,
            kind="fire_weather",
        )

    def bootstrap_message(self, area: Area, counts: dict[str, int]) -> Message:
        lines = self.header(area) + ["Monitoreo iniciado. Registros existentes marcados como ya vistos:"]
        lines += [f"  • {k}: {v}" for k, v in counts.items()]
        lines.append("Desde ahora solo se notificarán detecciones nuevas.")
        return Message(title="✅ ForestAlert activo", lines=lines, area_id=area.id)

    def error_message(self, area_id: str, errors: list[str]) -> Message:
        lines = ["Algunas fuentes fallaron en esta ejecución (se reintentará):"]
        lines += [f"  • {e[:300]}" for e in errors[:10]]
        return Message(title="⚙️ ForestAlert: incidencia técnica", lines=lines, area_id=area_id, severity="info")

