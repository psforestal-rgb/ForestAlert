import pytest

from forestalert import healthcheck
from forestalert.app import RunReport
from forestalert.cli import run_report_text


class Resp:
    def __init__(self, status):
        self.status_code = status


class Session:
    def __init__(self, statuses=None, boom=0):
        self.calls = []
        self.statuses = list(statuses or [200])
        self.boom = boom

    def post(self, url, data=None, timeout=None):
        self.calls.append((url, data, timeout))
        if self.boom:
            self.boom -= 1
            raise ConnectionError("sin red")
        return Resp(self.statuses.pop(0) if self.statuses else 200)


def test_ping_urls_and_body():
    s = Session(statuses=[200, 200, 200])
    url = "https://hc-ping.com/5bf66975-d4c7-4bf5-bcc8-b8d8a82ea278/"
    assert healthcheck.ping(url, "start", session=s)
    assert healthcheck.ping(url, "0", "todo bien", session=s)
    assert healthcheck.ping(url, "fail", "x" * 20_000, session=s)
    assert [c[0] for c in s.calls] == [
        "https://hc-ping.com/5bf66975-d4c7-4bf5-bcc8-b8d8a82ea278/start",
        "https://hc-ping.com/5bf66975-d4c7-4bf5-bcc8-b8d8a82ea278/0",
        "https://hc-ping.com/5bf66975-d4c7-4bf5-bcc8-b8d8a82ea278/fail",
    ]
    assert s.calls[1][1] == b"todo bien" and len(s.calls[2][1]) == healthcheck.MAX_BODY
    assert all(c[2] == healthcheck.TIMEOUT_S for c in s.calls)


def test_ping_never_raises_and_skips_bad_urls():
    assert healthcheck.ping(None, "start") is False
    assert healthcheck.ping("", "0") is False
    s = Session()
    assert healthcheck.ping("http://inseguro.example/x", "0", session=s) is False and s.calls == []
    flaky = Session(boom=1)
    assert healthcheck.ping("https://hc-ping.com/abc", "0", session=flaky) is True and len(flaky.calls) == 2
    down = Session(boom=5)
    assert healthcheck.ping("https://hc-ping.com/abc", "0", session=down) is False
    assert healthcheck.ping("https://hc-ping.com/abc", "0", session=Session(statuses=[404])) is False
    with pytest.raises(ValueError):
        healthcheck.ping("https://hc-ping.com/abc", "../x", session=Session())
    with pytest.raises(ValueError):
        healthcheck.ping("https://hc-ping.com/abc", "300", session=Session())


def test_cli_pings_start_and_exit_code(monkeypatch, tmp_path):
    from forestalert import cli

    sent = []
    monkeypatch.setattr(healthcheck, "ping", lambda url, suffix="", body=None, session=None: sent.append((url, suffix, body)))

    class FakeApp:
        def __init__(self, cfg):
            pass

        def run_once(self, dry_run=False, site_dir=None):
            rep = RunReport()
            rep.delivery_errors.append("telegram: caído")
            return rep

    class Cfg:
        raw = {"healthcheck_url": "https://hc-ping.com/desde-config"}

    monkeypatch.setattr(cli, "App", FakeApp)
    monkeypatch.setattr(cli, "load_config", lambda path: Cfg())
    monkeypatch.setenv("HEALTHCHECK_URL", "https://hc-ping.com/desde-entorno")
    assert cli.main(["run"]) == 2
    assert [(u, s) for u, s, _ in sent] == [("https://hc-ping.com/desde-entorno", "start"),
                                            ("https://hc-ping.com/desde-entorno", "2")]
    assert "telegram: caído" in sent[-1][2]
    sent.clear()
    assert cli.main(["run", "--dry-run"]) == 2
    assert [u for u, _, _ in sent] == [None, None]  # la simulación no avisa a la vigilancia


def test_report_text():
    rep = RunReport(new_events=3, messages_sent=2)
    rep.site_error = "disco lleno"
    txt = run_report_text(rep)
    assert "3 eventos nuevos" in txt and "Página web: disco lleno" in txt
