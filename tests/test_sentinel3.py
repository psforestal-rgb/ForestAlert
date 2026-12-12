"""Pruebas de la fuente de focos Copernicus Sentinel-3 SLSTR FRP (EUMETSAT Data Store, EO:EUM:DAT:0417).

El Data Store se simula: la búsqueda devuelve el JSON con la forma observada en la búsqueda pública
real (12-12-2026: id, properties.date, productInformation, extraInformation.fireDetected y
links.sip-entries), y los CSV FRP_MWIR1km_standard.csv son sintéticos con la estructura que usan los
lectores publicados (metadatos con «#», cabecera con unidades entre paréntesis, una fila por píxel).
El formato exacto del CSV real no está verificado aquí (ver README).
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, quote, urlparse

import pytest

from forestalert import ajustes
from forestalert.app import App, build_sources
from forestalert.config import Config
from forestalert.geo import Area
from forestalert.sources import sentinel3 as s3mod
from forestalert.sources.sentinel3 import (
    API_HOST,
    COLLECTION_ID,
    DOWNLOAD_BASE,
    ENTRY_NAME,
    SEARCH_URL,
    TOKEN_URL,
    Sentinel3Source,
    product_info,
    read_frp_csv,
    solar_zenith_deg,
)

from .test_dashboard import FakeFirms

KEY, SECRET = "key-abc", "secret-xyz"
REGION = (-87.6, 7.0, -81.5, 12.0)
T0 = datetime(2026, 12, 12, 0, 0, tzinfo=timezone.utc)
CR = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1)

HEADER = ("lat(deg),lon(deg),day,time,FRP(MW),FRPerr(MW),confidence_class,confidence(%),MWIR_BT(K),D/N,"
          "satellite,actrack,altrack")


def at(h, m=0):
    return T0 + timedelta(hours=h, minutes=m)


def make_csv(rows, header=HEADER, meta=True):
    """rows: (lat, lon, datetime, frp, clase, pct, dn, sat)."""
    lines = []
    if meta:
        lines += ["#product_name,S3A_SL_2_FRP____", "#processing_baseline,FRP_NRT.003.02", "#ipf_version,4.5"]
    lines.append(header)
    for lat, lon, t, frp, clase, pct, dn, sat in rows:
        lines.append(f"{lat},{lon},{t:%Y-%m-%d},{t:%H:%M:%S},{frp},1.5,{clase},{pct},330.2,{dn},{sat},1.1,1.0")
    return "\r\n".join(lines) + "\r\n"


def pid_for(sat, start):
    end = start + timedelta(minutes=3)
    pub = start + timedelta(hours=2)
    return (f"{sat}_SL_2_FRP____{start:%Y%m%dT%H%M%S}_{end:%Y%m%dT%H%M%S}_{pub:%Y%m%dT%H%M%S}"
            "_0179_147_168______MAR_O_NR_003.SEN3")


def entry_href(pid):
    return (DOWNLOAD_BASE + quote(pid, safe="") + "/entry?name=" + quote(f"{pid}/{ENTRY_NAME}", safe=""))


class Resp:
    def __init__(self, status=200, data=None, content=b""):
        self.status_code = status
        self._data = data
        self.content = content if data is None else json.dumps(data).encode()
        self.text = self.content.decode("utf-8", "replace")

    def json(self):
        if self._data is None:
            raise ValueError("no JSON")
        return self._data


class FakeStore:
    """Data Store simulado. granules = [(pid, fuego, csv_text)]."""

    def __init__(self, granules, key=KEY, secret=SECRET, search_status=200, token_ttl=3600,
                 expire_first_download=False, sip_entries=True):
        self.granules = list(granules)
        self.key, self.secret = key, secret
        self.search_status = search_status
        self.token_ttl = token_ttl
        self.expire_first_download = expire_first_download
        self.sip_entries = sip_entries
        self.tokens_issued = 0
        self.searches = []
        self.downloads = []
        self.valid_tokens = set()

    # búsqueda (pública) y descarga (con token)
    def get(self, url, params=None, headers=None, **kw):
        if url == SEARCH_URL:
            self.searches.append(dict(params))
            if self.search_status != 200:
                return Resp(self.search_status, content=b"error")
            assert params["pi"] == COLLECTION_ID and params["format"] == "json"
            start = datetime.strptime(params["dtstart"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            end = datetime.strptime(params["dtend"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            sel = [g for g in self.granules if start <= product_info(g[0])["inicio"] <= end]
            si, c = int(params["si"]), int(params["c"])
            feats = []
            for pid, fire, _ in sel[si:si + c]:
                info = product_info(pid)
                links = {"data": [{"href": DOWNLOAD_BASE + quote(pid, safe="")}]}
                if self.sip_entries:
                    links["sip-entries"] = [
                        {"title": f"{pid}/FRP_SWIR500m.nc", "href": entry_href(pid).replace(ENTRY_NAME, "FRP_SWIR500m.nc")},
                        {"title": f"{pid}/{ENTRY_NAME}", "href": entry_href(pid), "mediaType": "text/csv"},
                    ]
                props = {"title": pid, "date": f"{info['inicio']:%Y-%m-%dT%H:%M:%S}.36Z/{info['fin']:%Y-%m-%dT%H:%M:%S}.36Z",
                         "productInformation": {"productType": "SL_2_FRP___", "size": 1002, "timeliness": "NR"},
                         "links": links}
                if fire is not None:
                    props["extraInformation"] = {"fireDetected": fire}
                feats.append({"id": pid, "properties": props})
            return Resp(200, {"totalResults": len(sel), "features": feats})
        u = urlparse(url)
        assert u.netloc == API_HOST
        token = (headers or {}).get("Authorization", "").removeprefix("Bearer ")
        if token not in self.valid_tokens:
            return Resp(401, content=b"Unauthorized")
        if self.expire_first_download:
            self.expire_first_download = False
            self.valid_tokens.discard(token)
            return Resp(401, content=b"Token expired")
        self.downloads.append(url)
        name = parse_qs(u.query)["name"][0]
        pid = name.split("/")[0]
        for g_pid, _, text in self.granules:
            if g_pid == pid and name == f"{pid}/{ENTRY_NAME}":
                return Resp(200, content=text.encode("utf-8"))
        return Resp(404, content=b"Not Found")

    def post(self, url, auth=None, data=None, **kw):
        assert url == TOKEN_URL and data == {"grant_type": "client_credentials"}
        if auth != (self.key, self.secret):
            return Resp(401, {"error": "invalid_client"})
        self.tokens_issued += 1
        tok = f"tok-{self.tokens_issued}"
        self.valid_tokens.add(tok)
        return Resp(200, {"access_token": tok, "token_type": "Bearer", "expires_in": self.token_ttl})


def source(store, tmp_path, now, **cfg):
    cfg.setdefault("consumer_key", KEY)
    cfg.setdefault("consumer_secret", SECRET)
    src = Sentinel3Source(cfg, store, now=now)
    src.set_region(REGION)
    src.set_cache_dir(tmp_path)
    src.begin_run()
    return src


FIRE_A = (10.2012, -85.3321)
FIRE_B = (9.8765, -84.1234)


def g_day(h=16, m=0, sat="S3A", rows=None, fire=True):
    start = at(h, m)
    if rows is None:
        rows = [(FIRE_A[0], FIRE_A[1], start + timedelta(seconds=40), 25.3, 2, 91.0, "D", sat)]
    return (pid_for(sat, start), fire, make_csv(rows))


# ------------------------------------------------------------------ lector del CSV
def test_read_frp_csv_columns_confidence_and_daynight():
    t = at(16, 1)
    text = make_csv([
        (10.2, -85.3, t, 25.3, 2, 91.0, "D", "S3A"),
        (10.3, -85.4, t, -1, 0, 12.0, "N", "S3B"),
        (10.4, -85.5, t, 4.0, "", 55.0, "", ""),  # sin clase: se deduce del %, día/noche por el Sol
    ])
    dets = read_frp_csv(text, satellite="Sentinel-3A")
    assert [d["clase"] for d in dets] == [2, 0, 1]
    assert dets[0]["frp"] == 25.3 and dets[0]["frp_err"] == 1.5 and dets[0]["bt_k"] == 330.2
    assert dets[0]["t"] == t and dets[0]["satelite"] == "Sentinel-3A" and dets[1]["satelite"] == "Sentinel-3B"
    assert dets[1]["frp"] is None  # FRP negativa = sin dato
    assert dets[2]["dn"] == "D" and dets[2]["satelite"] == "Sentinel-3A"  # 10 h locales


def test_read_frp_csv_without_comment_marks_and_fractional_seconds():
    text = "Product: S3B FRP\nBaseline 003\nlat (deg),lon (deg),Day,Time,FRP (MW)\n9.5,-84.0,2026-12-12,04:00:01.250,3.2\n"
    d = read_frp_csv(text)[0]
    assert d["t"] == at(4).replace(second=1, microsecond=250000)
    assert d["clase"] is None and d["dn"] == "N"  # 22 h locales
    assert read_frp_csv("#meta\n" + HEADER + "\n") == []  # gránulo sin filas


@pytest.mark.parametrize("text,msg", [
    ("#solo metadatos\n#otra\n", "cabecera"),
    ("lat(deg),lon(deg),day,time\n1,2,2026-12-12,00:00:00\n", "frp"),
    (HEADER + "\n91,-84,2026-12-12,00:00:00,1,1,1,50,300,N,S3A,1,1\n", "coordenadas"),
    (HEADER + "\n9,-84,2026-12-12,25:00:00,1,1,1,50,300,N,S3A,1,1\n", "hour"),
    (HEADER + "\n9,-84\n", "campos"),
])
def test_read_frp_csv_errors(text, msg):
    with pytest.raises(ValueError, match=msg):
        read_frp_csv(text)


def test_product_info_and_solar_zenith():
    info = product_info("S3B_SL_2_FRP____20261212T151207_20261212T151507_20261212T165422_0179_128_025______MAR_O_NR_003.SEN3")
    assert info == {"satellite": "Sentinel-3B", "inicio": datetime(2026, 12, 12, 15, 12, 7, tzinfo=timezone.utc),
                    "fin": datetime(2026, 12, 12, 15, 15, 7, tzinfo=timezone.utc)}
    assert product_info("S3A_SL_2_LST____20261212T151207_x.SEN3") is None
    assert product_info("../../etc/passwd") is None
    assert 30 < solar_zenith_deg(9.9, -84.0, at(16)) < 50  # 10 h en Costa Rica, diciembre
    assert solar_zenith_deg(9.9, -84.0, at(4)) > 120  # 22 h


# ------------------------------------------------------------------ descarga
def test_downloads_only_granules_with_fire_and_reads_once(tmp_path):
    store = FakeStore([g_day(16, 0), g_day(16, 3, fire=False), g_day(4, 0, sat="S3B", fire=None,
                       rows=[(FIRE_B[0], FIRE_B[1], at(4, 1), 8.0, 1, 50.0, "N", "S3B")])])
    src = source(store, tmp_path, at(18))
    src.update()
    assert src.errors == []
    assert len(store.downloads) == 2 and store.tokens_issued == 1  # el gránulo sin fuego no se baja
    assert src.last_run["granulos"] == 3 and src.last_run["con_fuego"] == 2 and src.last_run["leidos"] == 2
    assert src.last_run["detecciones_nuevas"] == 2
    cache = json.loads((tmp_path / "sentinel3.json").read_text(encoding="utf-8"))
    assert len(cache["leidos"]) == 3 and len(cache["detecciones"]) == 2
    assert KEY not in json.dumps(cache) and SECRET not in json.dumps(cache) and "tok-" not in json.dumps(cache)
    # Siguiente ejecución: nada nuevo, ni token ni descargas.
    src2 = source(store, tmp_path, at(19))
    src2.update()
    assert len(store.downloads) == 2 and store.tokens_issued == 1 and len(src2._events()) == 2


def test_no_token_requested_without_fire(tmp_path):
    store = FakeStore([g_day(16, 0, fire=False)])
    src = source(store, tmp_path, at(18))
    src.update()
    assert store.tokens_issued == 0 and store.downloads == [] and src.errors == []
    search = store.searches[0]
    assert search["bbox"] == "-87.6,7,-81.5,12" and search["dtstart"] == "2026-12-11T18:00:00Z"


def test_region_filter_and_reprocessed_duplicate(tmp_path):
    rows = [(FIRE_A[0], FIRE_A[1], at(16, 1), 25.3, 2, 91.0, "D", "S3A"),
            (14.5, -90.5, at(16, 1), 40.0, 2, 95.0, "D", "S3A")]  # Guatemala: fuera de la región
    first = g_day(16, 0, rows=rows)
    reproc = (first[0].replace("20261212T180000", "20261212T190000"), True, first[2])
    assert reproc[0] != first[0]
    store = FakeStore([first, reproc])
    src = source(store, tmp_path, at(20))
    src.update()
    assert len(store.downloads) == 2 and len(src._events()) == 1


def test_uses_sip_entry_url_only_on_eumetsat_host():
    pid = pid_for("S3A", at(16))
    good = {"links": {"sip-entries": [{"title": f"{pid}/{ENTRY_NAME}", "href": entry_href(pid)}]}}
    assert Sentinel3Source._entry_url(pid, good) == entry_href(pid)
    evil = {"links": {"sip-entries": [{"title": f"{pid}/{ENTRY_NAME}", "href": "https://evil.example/x"}]}}
    assert Sentinel3Source._entry_url(pid, evil) == entry_href(pid)
    assert "%2FFRP_MWIR1km_standard.csv" in Sentinel3Source._entry_url(pid, {})


def test_download_refuses_other_hosts(tmp_path):
    src = source(FakeStore([]), tmp_path, at(18))
    with pytest.raises(ValueError, match="fuera del API"):
        src._download("https://evil.example/data/download/x")


def test_without_sip_entries_builds_the_url(tmp_path):
    store = FakeStore([g_day(16, 0)], sip_entries=False)
    src = source(store, tmp_path, at(18))
    src.update()
    assert src.errors == [] and len(src._events()) == 1


def test_rejected_keys_are_reported_without_leaking(tmp_path):
    store = FakeStore([g_day(16, 0), g_day(16, 3)], secret="otro")
    src = source(store, tmp_path, at(18))
    src.update()
    assert len(src.errors) == 1 and "rechazó las claves" in src.errors[0]
    assert KEY not in src.errors[0] and SECRET not in src.errors[0]
    assert src.last_run["fallidos"] == 1 and store.downloads == []
    cache = json.loads((tmp_path / "sentinel3.json").read_text(encoding="utf-8"))
    assert cache["leidos"] == {}  # se reintenta en la próxima ejecución


def test_expired_token_is_renewed_once(tmp_path):
    store = FakeStore([g_day(16, 0)], expire_first_download=True)
    src = source(store, tmp_path, at(18))
    src.update()
    assert src.errors == [] and store.tokens_issued == 2 and len(src._events()) == 1


def test_broken_csv_is_reported_and_retried(tmp_path):
    pid, _, _ = g_day(16, 0)
    store = FakeStore([(pid, True, "<html>error</html>")])
    src = source(store, tmp_path, at(18))
    src.update()
    assert len(src.errors) == 1 and "cabecera" in src.errors[0] and src.last_run["fallidos"] == 1
    store.granules = [g_day(16, 0)]
    src2 = source(store, tmp_path, at(19))
    src2.update()
    assert src2.errors == [] and len(src2._events()) == 1


def test_search_error_is_reported(tmp_path):
    src = source(FakeStore([], search_status=503), tmp_path, at(18))
    src.update()
    assert src.errors == ["Sentinel-3: búsqueda en el Data Store: HTTP 503"]
    assert src.freshness()["estado"] == "desconocido"


def test_pagination(tmp_path, monkeypatch):
    monkeypatch.setattr(s3mod, "PAGE_SIZE", 2)
    store = FakeStore([g_day(10, m, fire=False) for m in (0, 3, 6, 9, 12)])
    src = source(store, tmp_path, at(18))
    src.update()
    assert [p["si"] for p in store.searches] == [0, 2, 4] and src.last_run["granulos"] == 5


def test_max_files_newest_first_and_time_budget(tmp_path, monkeypatch):
    store = FakeStore([g_day(16, m) for m in (0, 3, 6)])
    src = source(store, tmp_path, at(18), max_files_per_run=2)
    src.update()
    assert len(store.downloads) == 2 and src.last_run["omitidos_por_tope"] == 1
    assert all("T1606" in u or "T1603" in u for u in store.downloads)
    # El tercero queda pendiente y se lee en la siguiente ejecución.
    src2 = source(store, tmp_path, at(19), max_files_per_run=2)
    src2.update()
    assert len(store.downloads) == 3
    # Tope de tiempo agotado: no se descarga nada más.
    store2 = FakeStore([g_day(16, m) for m in (0, 3)])
    clock = iter([0.0] + [1000.0] * 50)
    monkeypatch.setattr(s3mod.time, "monotonic", lambda: next(clock))
    src3 = source(store2, tmp_path / "b", at(18))
    src3.update()
    assert store2.downloads == [] and src3.last_run["omitidos_por_tope"] == 2


def test_retention_and_region_change_and_dry_run(tmp_path):
    store = FakeStore([g_day(16, 0)])
    src = source(store, tmp_path, at(18), retention_days=1)
    src.update()
    assert len(src._events()) == 1
    later = source(FakeStore([]), tmp_path, at(18) + timedelta(days=1, hours=1), retention_days=1)
    later.update()
    assert later._events() == []
    other = Sentinel3Source({"consumer_key": KEY, "consumer_secret": SECRET}, store, now=at(18))
    other.set_region((-90.0, 13.0, -88.0, 15.0))
    other.set_cache_dir(tmp_path)
    assert other._load_cache()["detecciones"] == []
    dry = source(FakeStore([g_day(16, 0)]), tmp_path / "dry", at(18))
    dry.persist_cache = False
    dry.update()
    assert not (tmp_path / "dry" / "sentinel3.json").exists() and len(dry._events()) == 1


def test_missing_region_is_an_error(tmp_path):
    src = Sentinel3Source({"consumer_key": KEY, "consumer_secret": SECRET}, FakeStore([]), now=at(18))
    src.update()
    assert src.errors == ["Sentinel-3: falta la región de consulta"]


# ------------------------------------------------------------------ eventos
def test_fetch_filters_and_events(tmp_path):
    t = at(16, 1)
    rows = [(10.2, -85.3, t, 25.3, 2, 91.0, "D", "S3A"),   # alta
            (10.5, -85.6, t, 3.0, 1, 60.0, "D", "S3A"),    # nominal, FRP baja
            (10.8, -85.0, t, 50.0, 0, 20.0, "D", "S3A"),   # baja
            (11.9, -87.0, t, 9.0, 2, 90.0, "D", "S3A"),    # fuera del área (dentro de la región)
            (9.9, -84.1, t, 12.0, 2, 92.0, "D", "S3A")]    # en un punto excluido
    store = FakeStore([g_day(16, 0, rows=rows)])
    src = source(store, tmp_path, at(18), exclude_points=[[9.9, -84.1, 1]])
    events, errors = src.fetch(CR)
    assert errors == [] and sorted(e.lat for e in events) == [10.2, 10.5]
    ev = next(e for e in events if e.lat == 10.2)
    assert ev.source == "Sentinel-3 SLSTR FRP S3A" and ev.confidence == "high" and ev.when == t
    assert ev.key == "s3frp:10.2000:-85.3000:2026-12-12T16:01:00Z"
    assert ev.attrs["product"] == "S3_SLSTR_FRP" and ev.attrs["satellite"] == "Sentinel-3A"
    assert ev.attrs["daynight"] == "D" and ev.attrs["instrument"] == "SLSTR" and ev.attrs["frp"] == 25.3
    src_hi = source(store, tmp_path, at(18), min_confidence="high", min_frp=10, exclude_points=[[9.9, -84.1, 1]])
    assert [e.lat for e in src_hi.fetch(CR)[0]] == [10.2]
    win, _ = src.fetch_window(REGION, 1)
    assert len(win) == 4  # el mapa recibe también la baja y la de fuera del área, no la excluida
    assert src.fetch_window(REGION, 1)[0] and source(store, tmp_path, at(18) + timedelta(days=2)).fetch_window(REGION, 1)[0] == []


def test_freshness(tmp_path):
    store = FakeStore([g_day(4, 0, fire=False)])
    src = source(store, tmp_path, at(10))
    assert src.freshness() == {"estado": "ok", "ultimo": "2026-12-12T04:00:00Z",
                               "detalle": "último paso sobre la región hace 6.0 h"}
    late = source(store, tmp_path, at(23), lookback_hours=24)
    assert late.freshness()["estado"] == "atrasado"


@pytest.mark.parametrize("cfg,msg", [
    ({"consumer_key": ""}, "EUMETSAT_CONSUMER_KEY"),
    ({"consumer_secret": "${EUMETSAT_CONSUMER_SECRET}"}, "EUMETSAT_CONSUMER_SECRET"),
    ({"consumer_key": "a b"}, "espacios"),
    ({"lookback_hours": 2}, "lookback_hours"),
    ({"min_confidence": "highest"}, "min_confidence"),
    ({"exclude_points": [[1, 2]]}, "exclude_points"),
])
def test_invalid_config(cfg, msg):
    full = {"consumer_key": KEY, "consumer_secret": SECRET, **cfg}
    with pytest.raises(ValueError, match=msg):
        Sentinel3Source(full, FakeStore([]))


def test_auto_enable_needs_both_keys():
    def cfg(s3):
        return Config(raw={"sources": {"firms": {"enabled": True}, "sentinel3": s3}}, base_dir=None, areas=[CR],
                      state_file=None, retention_days=1, send_on_first_run=True, timezone="UTC",
                      max_items_per_message=10)

    off = {"enabled": "auto", "consumer_key": KEY, "consumer_secret": ""}
    assert "sentinel3" not in [s.name for s in build_sources(cfg(off), FakeStore([]))]
    on = {"enabled": "auto", "consumer_key": KEY, "consumer_secret": SECRET}
    assert "sentinel3" in [s.name for s in build_sources(cfg(on), FakeStore([]))]


def test_ajustes_apply_to_sentinel3():
    raw = {"sources": {"sentinel3": {"enabled": "auto"}},
           "areas": [{"id": "a", "level": "BAJA", "sources": ["firms", "goes", "sentinel3", "gfw"]}]}
    aj = ajustes.validate({"incendios": {"confianza_minima": "high", "frp_minimo": 5}})
    out = ajustes.apply(raw, aj)
    assert out["sources"]["sentinel3"]["min_confidence"] == "high" and out["sources"]["sentinel3"]["min_frp"] == 5
    off = ajustes.apply(raw, ajustes.validate({"incendios": {"activar": False}}))
    assert "sentinel3" not in off["areas"][0]["sources"] and "gfw" in off["areas"][0]["sources"]


# ------------------------------------------------------------------ integración
def _cfg(tmp_path, sources):
    area = Area(id="cr", name="Costa Rica", bbox=(-86.0, 8.0, -82.5, 11.3), priority=1, level="PRIORITARIA",
                sources=["firms", "sentinel3"])
    return Config(raw={"cluster_km": 2.0, "site_static": "site", "areas": [{"id": "cr"}], "sources": sources},
                  base_dir=tmp_path, areas=[area], state_file=tmp_path / "state" / "state.json",
                  retention_days=120, send_on_first_run=True, timezone="America/Costa_Rica",
                  max_items_per_message=10)


def test_app_integration(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    from .test_app import RecNotifier

    now = at(18)
    monkeypatch.setattr(dash_mod, "_now", lambda: now)
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    cfg = _cfg(tmp_path, {"firms": {}, "sentinel3": {"consumer_key": KEY, "consumer_secret": SECRET}})
    store = FakeStore([g_day(16, 0)])
    s3 = Sentinel3Source({"consumer_key": KEY, "consumer_secret": SECRET}, store, now=now)
    rec = RecNotifier()
    app = App(cfg, sources=[FakeFirms([]), s3], notifiers={"rec": rec})
    assert s3.region is not None and s3.cache_path == tmp_path / "state" / "sentinel3.json"
    rep = app.run_once(site_dir=tmp_path / "_site")
    assert rep.exit_code == 0 and rep.new_events == 1
    text = rec.sent[0].plain()
    assert "Sentinel-3 SLSTR FRP S3A" in text and "Fuente: Copernicus Sentinel-3 (EUMETSAT)." in text
    assert "Sentinel-3: píxel de 1 km del SLSTR" in text and "NASA FIRMS" not in text.split("Fuente:")[1]
    raw = (tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8")
    data = json.loads(raw)
    st = data["fuentes"]["sentinel3"]
    assert st["estado"] == "ok" and st["ultimo_paso"] == "2026-12-12T16:00:00Z" and st["lectura"]["leidos"] == 1
    assert st["ultima_deteccion_region"] == "2026-12-12T16:00Z"  # el sitio usa minutos
    pt = data["incendios"]["puntos"][0]
    assert pt["producto"] == "S3_SLSTR_FRP" and pt["satelite"] == "Sentinel-3A" and pt["dn"] == "D" and pt["conf"] == "high"
    for secret in (KEY, SECRET, "tok-1"):
        assert secret not in raw
    # Una segunda ejecución no repite el aviso.
    rep2 = app.run_once(site_dir=tmp_path / "_site")
    assert rep2.new_events == 0 and len(rec.sent) == 1


def test_mixed_sources_line():
    from forestalert.messages import Formatter
    from forestalert.models import Event

    fmt = Formatter("America/Costa_Rica", 10)
    evs = [Event(kind="fire", source="FIRMS VIIRS_NOAA20_NRT", key="a", lat=10.2, lon=-85.3, when=at(7),
                 confidence="high", attrs={"frp": 3.0, "product": "VIIRS_NOAA20_NRT"}),
           Event(kind="fire", source="Sentinel-3 SLSTR FRP S3B", key="b", lat=10.201, lon=-85.301, when=at(4),
                 confidence="nominal", attrs={"frp": 5.0, "product": "S3_SLSTR_FRP"})]
    text = fmt.fire_message(CR, evs, 2.0).plain()
    assert "Fuente: NASA FIRMS y Copernicus Sentinel-3 (EUMETSAT)." in text


def test_app_without_keys_reports_status(tmp_path, monkeypatch):
    import forestalert.dashboard as dash_mod

    monkeypatch.setattr(dash_mod, "_now", lambda: at(18))
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "index.html").write_text("<!doctype html>")
    for s3cfg, msg in (({"enabled": "auto", "consumer_key": "", "consumer_secret": ""}, "EUMETSAT_CONSUMER_KEY"),
                       ({"enabled": "auto", "consumer_key": KEY, "consumer_secret": SECRET}, "no válidas"),
                       ({"enabled": False, "consumer_key": KEY, "consumer_secret": SECRET}, "desactivada en config")):
        cfg = _cfg(tmp_path, {"firms": {}, "sentinel3": s3cfg})
        app = App(cfg, sources=[FakeFirms([])], notifiers={})
        app.run_once(dry_run=True, site_dir=tmp_path / "_site")
        data = json.loads((tmp_path / "_site" / "data" / "alertas.json").read_text(encoding="utf-8"))
        st = data["fuentes"]["sentinel3"]
        assert st["estado"] == "desactivada" and msg in st["detalle"]
