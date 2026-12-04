"""Índices de peligro: valores de referencia publicados y de la implementación de xclim."""

import pytest

from forestalert import indices as ix


def test_fwi_classic_van_wagner_pickett_case():
    # Ejemplo de Van Wagner y Pickett (1985): 13 de abril, 17 °C, 42 %, 25 km/h, sin lluvia,
    # desde los valores de arranque 85 / 6 / 15. Valores publicados: 87,7 · 8,5 · 19,0 · 10,9 · 8,5 · 10,1.
    d = ix.fwi_day(ix.FwiCodes(), 17.0, 42.0, 25.0, 0.0, 4, 46.0)
    assert d.codes.ffmc == pytest.approx(87.69, abs=0.01)
    assert d.codes.dmc == pytest.approx(8.55, abs=0.01)
    assert d.codes.dc == pytest.approx(19.01, abs=0.01)
    assert d.isi == pytest.approx(10.85, abs=0.01)
    assert d.bui == pytest.approx(8.49, abs=0.01)
    assert d.fwi == pytest.approx(10.10, abs=0.01)


@pytest.mark.parametrize(
    "args, expected",
    [
        # (temp, lluvia, viento, humedad, ffmc0, dmc0, dc0, mes, lat) -> [ffmc, dmc, dc, isi, bui, fwi] de xclim 1.0.1
        ((30.0, 0.0, 20.0, 35.0, 88.0, 40.0, 300.0, 3, 10.0), [91.5543, 43.4458, 306.599, 14.6609, 64.1619, 32.7474]),
        ((22.0, 12.0, 8.0, 90.0, 92.0, 70.0, 500.0, 6, 9.5), [36.003, 34.8234, 449.5093, 0.0228, 58.3465, 0.0429]),
        ((34.0, 0.0, 35.0, 18.0, 90.0, 120.0, 650.0, 2, 10.5), [95.9598, 124.9062, 657.319, 57.5559, 169.3575, 109.2366]),
    ],
)
def test_fwi_matches_xclim_reference(args, expected):
    t, p, w, h, f0, d0, c0, m, lat = args
    d = ix.fwi_day(ix.FwiCodes(f0, d0, c0), t, h, w, p, m, lat)
    got = [d.codes.ffmc, d.codes.dmc, d.codes.dc, d.isi, d.bui, d.fwi]
    assert got == pytest.approx(expected, abs=1e-3)


def test_day_length_bands_for_costa_rica():
    # Todo Costa Rica (8° a 11,2° N) cae en la franja ecuatorial de GFWED.
    for lat in (8.0, 9.9, 11.2):
        assert [ix.day_length(lat, m) for m in range(1, 13)] == [9.0] * 12
        assert [ix.day_length_factor(lat, m) for m in range(1, 13)] == [1.39] * 12
    assert ix.day_length(46.0, 4) == 12.8 and ix.day_length_factor(46.0, 4) == 0.9


def test_chandler_formula_and_limits():
    # CBI = ((110 - 1,373·HR) - 0,54·(10,20 - T)) · (124·10^(-0,0142·HR)) / 60
    expected = ((110 - 1.373 * 30) - 0.54 * (10.20 - 32)) * (124 * 10 ** (-0.0142 * 30)) / 60
    assert ix.chandler_cbi(32, 30) == pytest.approx(expected)
    assert ix.chandler_cbi(15, 100) == 0.0  # la fórmula da negativo con aire saturado
    assert ix.chandler_cbi(35, 10) > ix.chandler_cbi(35, 30) > ix.chandler_cbi(25, 30)


def test_classes():
    assert ix.classify(49.9, ix.CBI_CLASSES) == "bajo"
    assert ix.classify(97.5, ix.CBI_CLASSES) == "extremo"
    assert ix.classify(5.1, ix.FWI_CLASSES) == "muy bajo"
    assert ix.classify(21.3, ix.FWI_CLASSES) == "alto"
    assert ix.classify(None, ix.FWI_CLASSES) is None


def test_ffwi_kept_in_fireweather_module():
    from forestalert.sources.fireweather import fosberg_ffwi

    assert fosberg_ffwi is ix.fosberg_ffwi
