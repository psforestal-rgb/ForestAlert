from datetime import datetime, timezone

from forestalert.app import App
from forestalert.config import Config
from forestalert.geo import Area
from forestalert.grouping import cluster_events
from forestalert.models import Event, Message
from forestalert.notifiers import TelegramNotifier, build_notifiers, split_text

from .conftest import FakeResponse


def ev(key, lat=-10.0, lon=-63.0, kind="fire", conf="high", **attrs):
    return Event(kind=kind, source="FIRMS VIIRS_NOAA20_NRT", key=key, lat=lat, lon=lon,
                 when=datetime(2026, 12, 2, 17, 12, tzinfo=timezone.utc), confidence=conf,
                 attrs={"frp": 10.0, **attrs})


class StubSource:
    def __init__(self, name, batches):
        self.name = name
        self.batches = list(batches)

    def fetch(self, area):
        return self.batches.pop(0)


class RecNotifier:
    name = "rec"

    def __init__(self, fail=False):
        self.sent = []
        self.fail = fail

    def send(self, msg, level=None):
        if self.fail:
            raise RuntimeError("caído")
        self.sent.append(msg)
        self.levels = getattr(self, "levels", []) + [level]


def make_cfg(tmp_path, first_run=False):
    return Config(raw={"cluster_km": 2.0, "notify_errors": True}, base_dir=tmp_path,
                  areas=[Area(id="a", name="Área A", bbox=(-63.5, -10.5, -62.5, -9.5))],
                  state_file=tmp_path / "state.json", retention_days=120,
                  send_on_first_run=first_run, timezone="America/Bogota", max_items_per_message=10)


def test_bootstrap_then_only_new(tmp_path):
    src = StubSource("firms", [([ev("k1"), ev("k2")], []), ([ev("k1"), ev("k2"), ev("k3", lat=-10.3)], []),
                               ([ev("k3", lat=-10.3)], [])])
    rec = RecNotifier()
    app = App(make_cfg(tmp_path), sources=[src], notifiers={"rec": rec})

    app.run_once()
    assert len(rec.sent) == 1 and "Monitoreo iniciado" in rec.sent[0].plain()

    app.run_once()
    assert len(rec.sent) == 2
    assert rec.sent[1].kind == "fire" and "Detecciones nuevas: 1" in rec.sent[1].plain()

    rep = app.run_once()
    assert len(rec.sent) == 2 and rep.new_events == 0  # nada repetido


def test_bootstrap_not_completed_when_source_failed(tmp_path):
    src = StubSource("firms", [([], ["FIRMS X: caído"]), ([ev("k1")], [])])
    rec = RecNotifier()
    app = App(make_cfg(tmp_path), sources=[src], notifiers={"rec": rec})
    app.run_once()
    assert not any("Monitoreo iniciado" in m.plain() for m in rec.sent)  # no anuncia un arranque fallido
    app.run_once()
    # 2.ª ejecución sigue siendo "arranque": no inunda con históricos
    assert any("Monitoreo iniciado" in m.plain() and "firms: 1" in m.plain() for m in rec.sent)
    assert not any(m.kind == "fire" for m in rec.sent)


def test_failed_delivery_is_retried(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    src = StubSource("firms", [([ev("k1")], []), ([ev("k1")], [])])
    bad = RecNotifier(fail=True)
    app = App(cfg, sources=[src], notifiers={"bad": bad})
    rep = app.run_once()
    assert rep.exit_code == 2 and rep.delivery_errors
    good = RecNotifier()
    app.notifiers = {"good": good}
    app.run_once()
    assert len(good.sent) == 1 and good.sent[0].kind == "fire"


def test_error_notice_once_per_day(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    src = StubSource("gfw", [([], ["GFW x: HTTP 500"])] * 2)
    rec = RecNotifier()
    app = App(cfg, sources=[src], notifiers={"rec": rec})
    app.run_once()
    app.run_once()
    assert sum("incidencia" in m.title for m in rec.sent) == 1


def test_dry_run_does_not_save_state(tmp_path, capsys):
    cfg = make_cfg(tmp_path, first_run=True)
    app = App(cfg, sources=[StubSource("firms", [([ev("k1")], [])])], notifiers={"rec": RecNotifier()})
    app.run_once(dry_run=True)
    assert not cfg.state_file.exists()
    assert "SIMULACIÓN" in capsys.readouterr().out


def test_area_channel_filter(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    cfg.areas[0].channels = ["b"]
    a, b = RecNotifier(), RecNotifier()
    app = App(cfg, sources=[StubSource("firms", [([ev("k1")], [])])], notifiers={"a": a, "b": b})
    app.run_once()
    assert not a.sent and len(b.sent) == 1


def test_clustering_groups_nearby_points():
    events = [ev("1", -10.0, -63.0), ev("2", -10.005, -63.005), ev("3", -10.3, -63.3)]
    sizes = sorted(c.size for c in cluster_events(events, 2.0))
    assert sizes == [1, 2]


def test_deforestation_message(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    events = [Event(kind="deforestation", source="GFW gfw_integrated_alerts", key=f"g{i}", lat=-10 + i * 0.0001,
                    lon=-63.0, when=datetime(2026, 11, 20, tzinfo=timezone.utc), confidence="highest",
                    attrs={"label": "Alertas integradas GFW"}) for i in range(5)]
    rec = RecNotifier()
    App(cfg, sources=[StubSource("gfw", [(events, [])])], notifiers={"rec": rec}).run_once()
    text = rec.sent[0].plain()
    assert "5 píxel(es) en 1 zona(s)" in text and "conf. máxima" in text and rec.sent[0].severity == "critical"


def test_split_text_respects_limit():
    text = "\n".join("línea %03d " % i + "x" * 50 for i in range(200))
    parts = split_text(text, 500)
    assert all(len(p) <= 500 for p in parts)
    assert "\n".join(parts) == text
    assert split_text("a" * 1200, 500) == ["a" * 500, "a" * 500, "a" * 200]


def test_telegram_escapes_html(fake_http):
    sent = []

    def ok(url, kw):
        sent.append(kw["json"])
        return FakeResponse(json_data={"ok": True})

    http = fake_http({("POST", "https://api.telegram.org/botT/sendMessage"): ok})
    TelegramNotifier({"bot_token": "T", "chat_id": "-100, -200"}, http).send(
        Message(title="A<B", lines=["x & y", "<script>"], area_id="a"))
    assert [s["chat_id"] for s in sent] == ["-100", "-200"]
    assert sent[0]["text"] == "<b>A&lt;B</b>\n\nx &amp; y\n&lt;script&gt;"


def test_auto_enable(fake_http):
    n = build_notifiers({"telegram": {"enabled": "auto", "bot_token": "", "chat_id": ""},
                         "ntfy": {"enabled": "auto", "topic": "t"}}, fake_http({}))
    assert list(n) == ["ntfy"]


def test_muted_area_marks_without_sending(tmp_path):
    cfg = make_cfg(tmp_path, first_run=True)
    cfg.areas[0].notify = False
    src = StubSource("firms", [([ev("k1")], ["FIRMS X: caído"]), ([ev("k1")], [])])
    rec = RecNotifier()
    app = App(cfg, sources=[src], notifiers={"rec": rec})
    rep = app.run_once()
    assert rec.sent == [] and rep.new_events == 0  # ni alerta ni aviso de error
    cfg.areas[0].notify = True  # al reactivar, lo ya registrado no se envía
    app.run_once()
    assert rec.sent == []


def test_fire_weather_grouped_message(tmp_path):
    def risk(day, level, ffwi):
        return Event(kind="fire_weather", source="Open-Meteo / FFWI", key=f"ffwi:a:{day}:{level}",
                     lat=-10.0, lon=-63.0, when=datetime.fromisoformat(f"{day}T19:00+00:00"), confidence=level,
                     attrs={"date": day, "ffwi": ffwi, "level": level, "lowest_level": "alto", "temp_c": 33.0,
                            "rh": 20, "wind_kmh": 40, "points_at_risk": 3, "points_total": 12})

    src = StubSource("fire_weather", [([risk("2026-12-05", "alto", 55.0), risk("2026-12-04", "muy alto", 80.1)], []),
                                      ([risk("2026-12-05", "alto", 55.0)], [])])
    rec = RecNotifier()
    app = App(make_cfg(tmp_path), sources=[src], notifiers={"rec": rec})
    app.run_once()
    assert len(rec.sent) == 1
    text = rec.sent[0].plain()
    assert rec.sent[0].kind == "fire_weather" and rec.sent[0].severity == "critical"
    assert text.index("vie 2026-12-04: MUY ALTO (FFWI máx. 80.1; 3 de 12") < text.index("sáb 2026-12-05: ALTO")
    app.run_once()
    assert len(rec.sent) == 1  # mismo día y nivel: no se repite


class FreshSource(StubSource):
    def __init__(self, fresh):
        super().__init__("firms", [([], [])] * 10)
        self.fresh = fresh

    def freshness(self):
        return self.fresh


def test_stale_satellite_notice_once_per_day(tmp_path):
    late = {"VIIRS_NOAA20_NRT": {"estado": "atrasado", "detalle": "último dato global hace 30.0 h"},
            "MODIS_NRT": {"estado": "ok"}}
    rec = RecNotifier()
    app = App(make_cfg(tmp_path, first_run=True), sources=[FreshSource(late)], notifiers={"rec": rec})
    app.run_once()
    notices = [m for m in rec.sent if m.kind == "sistema"]
    assert len(notices) == 1 and "VIIRS_NOAA20_NRT" in notices[0].plain() and "MODIS_NRT" not in notices[0].plain()
    app.run_once()
    assert len([m for m in rec.sent if m.kind == "sistema"]) == 1


# --------------------------------------------------------- destinos por zona
import pytest  # noqa: E402

from forestalert.notifiers import EmailNotifier, NtfyNotifier  # noqa: E402


def test_ntfy_topics_by_level(fake_http):
    posted = []
    http = fake_http({("POST", "https://ntfy.sh"): lambda url, kw: (posted.append(kw["json"]["topic"]),
                                                                    FakeResponse(json_data={"id": "1"}))[1]})
    n = NtfyNotifier({"topic": "general", "por_nivel": {"PRIORITARIA": "zona-p", "BAJA": ""}}, http)
    msg = Message(title="t", lines=["x"], area_id="a")
    n.send(msg, level="PRIORITARIA")
    n.send(msg, level="INTERMEDIA")
    n.send(msg)
    assert posted == ["general", "zona-p", "general", "general"]
    assert n.levels() == ["PRIORITARIA"]
    # Solo con temas por nivel (sin general): se activa y no envía avisos sin nivel
    solo = NtfyNotifier({"por_nivel": {"intermedia": "zona-i"}}, http)
    posted.clear()
    solo.send(msg, level="INTERMEDIA")
    solo.send(msg)
    assert posted == ["zona-i"]
    with pytest.raises(ValueError, match="nivel desconocido"):
        NtfyNotifier({"topic": "x", "por_nivel": {"URGENTE": "y"}}, http)
    with pytest.raises(ValueError):
        NtfyNotifier({"por_nivel": {"BAJA": ""}}, http)


def test_telegram_level_group_without_duplicates(fake_http):
    sent = []

    def route(url, kw):
        sent.append(kw["json"]["chat_id"])
        return FakeResponse(json_data={"ok": True})

    http = fake_http({("POST", "https://api.telegram.org/"): route})
    t = TelegramNotifier({"bot_token": "T", "chat_id": "-1,-2", "por_nivel": {"PRIORITARIA": "-2,-3"}}, http)
    t.send(Message(title="t", lines=["x"], area_id="a"), level="PRIORITARIA")
    assert sent == ["-1", "-2", "-3"]  # -2 está en los dos grupos: un solo envío


def test_email_groups_are_separate_messages(monkeypatch):
    sent = []

    class FakeSMTP:
        def __init__(self, *a, **k):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def starttls(self, context=None):
            pass

        def login(self, u, p):
            pass

        def send_message(self, em):
            sent.append(em["To"])

    import forestalert.notifiers as nmod
    monkeypatch.setattr(nmod.smtplib, "SMTP", FakeSMTP)
    e = EmailNotifier({"smtp_host": "smtp.x", "from": "a@x.org", "to": "jefa@x.org",
                       "por_nivel": {"PRIORITARIA": "campo1@x.org, campo2@x.org"}})
    e.send(Message(title="t", lines=["x"], area_id="a"), level="PRIORITARIA")
    assert sent == ["jefa@x.org", "campo1@x.org, campo2@x.org"]


def test_deliver_passes_area_level(tmp_path):
    rec = RecNotifier()
    cfg = make_cfg(tmp_path, first_run=True)
    cfg.areas[0].level = "PRIORITARIA"
    app = App(cfg, sources=[StubSource("firms", [([ev("k1")], [])])], notifiers={"rec": rec})
    app.run_once()
    assert rec.sent and rec.levels == ["PRIORITARIA"]


def test_one_failing_group_does_not_block_others(fake_http):
    posted = []

    def route(url, kw):
        topic = kw["json"]["topic"]
        posted.append(topic)
        return FakeResponse(status=500, text="no") if topic == "general" else FakeResponse(json_data={})

    n = NtfyNotifier({"topic": "general", "por_nivel": {"BAJA": "zona-b"}}, fake_http({("POST", "https://ntfy.sh"): route}))
    with pytest.raises(RuntimeError, match="500"):
        n.send(Message(title="t", lines=["x"], area_id="a"), level="BAJA")
    assert posted == ["general", "zona-b"]
