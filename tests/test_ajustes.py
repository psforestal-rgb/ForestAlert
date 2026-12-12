import json

import pytest
import yaml

from forestalert import ajustes
from forestalert.config import KNOWN_SOURCES, load_config


def test_defaults_and_roundtrip():
    d = ajustes.validate({})
    assert d == ajustes.validate(None)
    assert ajustes.validate(yaml.safe_load(ajustes.to_yaml(d))) == d
    custom = ajustes.validate({
        "incendios": {"activar": False, "confianza_minima": "HIGH", "frp_minimo": 12.5, "dias_mapa": 7},
        "riesgo": {"umbral_alto": 40, "umbral_muy_alto": 62.5, "avisar_en": ["baja", "PRIORITARIA", "BAJA"]},
        "avisar_niveles": {"INTERMEDIA": False},
    })
    assert custom["incendios"]["confianza_minima"] == "high"
    assert custom["riesgo"]["avisar_en"] == ["PRIORITARIA", "BAJA"]  # sin duplicados, orden fijo
    assert ajustes.validate(yaml.safe_load(ajustes.to_yaml(custom))) == custom
    assert "frp_minimo: 12.5 " in ajustes.to_yaml(custom) and "umbral_alto: 40 " in ajustes.to_yaml(custom)


def test_sources_constant_matches_config():
    assert set(ajustes.SOURCES) == KNOWN_SOURCES


@pytest.mark.parametrize("data, msg", [
    ({"incendio": {}}, "secciones desconocidas"),
    ({"incendios": {"activo": True}}, "opciones desconocidas"),
    ({"incendios": {"activar": "sí"}}, "true o false"),
    ({"incendios": {"confianza_minima": "media"}}, "confianza_minima"),
    ({"incendios": {"dias_mapa": 8}}, "entre 1 y 7"),
    ({"incendios": {"dias_mapa": 2.5}}, "entero"),
    ({"incendios": {"frp_minimo": True}}, "número"),
    ({"deforestacion": {"dias_revision": 3}}, "entre 7 y 180"),
    ({"riesgo": {"umbral_alto": 80, "umbral_muy_alto": 70}}, "mayor que"),
    ({"riesgo": {"avisar_en": "PRIORITARIA"}}, "lista"),
    ({"riesgo": {"avisar_en": ["ALTA"]}}, "admite solo"),
    ({"avisar_niveles": {"MEDIA": True}}, "opciones desconocidas"),
    ([1, 2], "mapa YAML"),
])
def test_invalid_values(data, msg):
    with pytest.raises(ValueError, match=msg):
        ajustes.validate(data)


RAW = {
    "sources": {"firms": {"min_confidence": "low"}, "gfw": {"datasets": ["a", {"id": "b", "version": "v1"}]}},
    "areas": [
        {"id": "p", "level": "PRIORITARIA", "sources": ["firms", "gfw"]},
        {"id": "i", "level": "intermedia"},
        {"id": "b", "level": "BAJA", "sources": ["firms", "fire_weather"]},
        {"id": "x", "sources": ["firms", "fire_weather"]},  # sin nivel
    ],
}


def test_apply():
    aj = ajustes.validate({
        "incendios": {"confianza_minima": "high", "frp_minimo": 5, "dias_mapa": 4},
        "deforestacion": {"activar": False, "confianza_minima": "highest", "dias_revision": 30},
        "riesgo": {"dias_pronostico": 5, "avisar_en": ["PRIORITARIA"]},
        "avisar_niveles": {"BAJA": False},
    })
    out = ajustes.apply(RAW, aj)
    assert RAW["sources"]["firms"]["min_confidence"] == "low"  # el original no se modifica
    assert out["sources"]["firms"] == {"min_confidence": "high", "min_frp": 5.0}
    assert out["sources"]["goes"] == {"min_confidence": "high", "min_frp": 5.0}  # mismos filtros que FIRMS
    assert out["sources"]["sentinel3"] == {"min_confidence": "high", "min_frp": 5.0}
    assert out["dashboard"] == {"fire_days": 4}
    assert out["sources"]["gfw"]["lookback_days"] == 30
    assert out["sources"]["gfw"]["datasets"] == [
        {"id": "a", "min_confidence": "highest"}, {"id": "b", "version": "v1", "min_confidence": "highest"}]
    assert out["sources"]["fire_weather"] == {"forecast_days": 5, "levels": {"alto": 50.0, "muy alto": 75.0}}
    areas = {a["id"]: a for a in out["areas"]}
    assert areas["p"]["sources"] == ["firms", "fire_weather"]  # sin gfw; con riesgo
    assert areas["i"]["sources"] == ["firms", "goes", "sentinel3"]  # sources ausente = todas; sin gfw ni riesgo
    assert areas["b"]["sources"] == ["firms"] and areas["b"]["notify"] is False
    assert areas["x"]["sources"] == ["firms", "fire_weather"] and "notify" not in areas["x"]
    assert "notify" not in areas["p"]


def test_apply_risk_off_and_fires_off():
    aj = ajustes.validate({"incendios": {"activar": False}, "riesgo": {"activar": False}})
    areas = {a["id"]: a for a in ajustes.apply(RAW, aj)["areas"]}
    assert areas["p"]["sources"] == ["gfw"]
    assert areas["i"]["sources"] == ["gfw"]
    assert areas["x"]["sources"] == []


def _write_config(tmp_path, extra=""):
    (tmp_path / "config.yaml").write_text(
        "areas:\n"
        "  - {id: p, bbox: [-84, 9, -83, 10], level: PRIORITARIA, sources: [firms]}\n"
        "  - {id: b, bbox: [-85, 8, -82, 11], level: BAJA, priority: 3}\n" + extra,
        encoding="utf-8",
    )
    return tmp_path / "config.yaml"


def test_load_config_applies_ajustes(tmp_path):
    path = _write_config(tmp_path)
    cfg = load_config(path)
    assert cfg.ajustes is None  # sin ajustes.yaml: configuración tal cual
    assert [a.sources for a in cfg.areas] == [["firms"], None]

    (tmp_path / "ajustes.yaml").write_text("avisar_niveles: {BAJA: false}\nriesgo: {avisar_en: [PRIORITARIA]}\n")
    cfg = load_config(path)
    assert cfg.ajustes["avisar_niveles"]["BAJA"] is False
    p, b = cfg.areas
    assert p.sources == ["firms", "fire_weather"] and p.notify is True
    assert b.sources == ["firms", "goes", "sentinel3", "gfw"] and b.notify is False  # sin sources = todas
    assert cfg.ajustes_file == tmp_path / "ajustes.yaml"


def test_load_config_bad_or_missing_ajustes(tmp_path):
    path = _write_config(tmp_path)
    (tmp_path / "ajustes.yaml").write_text("riesgo: {dias_pronostico: 9}\n")
    with pytest.raises(ValueError, match="dias_pronostico"):
        load_config(path)
    (tmp_path / "ajustes.yaml").write_text("riesgo: [\n")
    with pytest.raises(ValueError, match="YAML válido"):
        load_config(path)
    path = _write_config(tmp_path, 'ajustes_file: "otro.yaml"\n')
    with pytest.raises(FileNotFoundError):
        load_config(path)


def test_repo_ajustes_file_is_valid():
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    data = ajustes.load(root / "ajustes.yaml")
    assert data is not None
    # El archivo del repositorio tiene exactamente el formato que genera la página
    assert (root / "ajustes.yaml").read_text(encoding="utf-8") == ajustes.to_yaml(data)
    json.dumps(data)  # serializable para la página
