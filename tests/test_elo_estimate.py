from mrblunder.profile.elo_estimate import BandStat, _band_midpoint, _interpolate


def test_band_midpoint_under():
    assert _band_midpoint("<1200") == 1100


def test_band_midpoint_open_top():
    assert _band_midpoint("2400+") == 2500


def test_band_midpoint_range():
    # integer division floors: (1200+1399)//2 = 1299
    assert _band_midpoint("1200-1399") == 1299
    assert _band_midpoint("1600-1799") == 1699


def _bands():
    return [
        BandStat("<1200", 1100, mean_cp_loss=300, n_games=50, n_moves=2000),
        BandStat("1200-1399", 1300, mean_cp_loss=210, n_games=80, n_moves=2400),
        BandStat("1400-1599", 1500, mean_cp_loss=160, n_games=80, n_moves=2400),
        BandStat("1600-1799", 1700, mean_cp_loss=120, n_games=80, n_moves=2400),
        BandStat("1800-1999", 1900, mean_cp_loss=85, n_games=80, n_moves=2400),
        BandStat("2000-2199", 2100, mean_cp_loss=60, n_games=80, n_moves=2400),
        BandStat("2400+", 2500, mean_cp_loss=35, n_games=80, n_moves=2400),
    ]


def test_above_weakest_clamps_low():
    est, band, mode, lo, hi = _interpolate(user_mean=350, bands=_bands())
    assert est == 1100
    assert band == "<1200"
    assert mode == "lower-bound"


def test_below_strongest_clamps_high():
    est, band, mode, lo, hi = _interpolate(user_mean=20, bands=_bands())
    assert est == 2500
    assert band == "2400+"
    assert mode == "upper-bound"


def test_interpolates_between_bands():
    # 165 sits between 1400-1599 (mean 160) and 1200-1399 (mean 210)
    # closer to 1400-1599's mean → estimate near 1500
    est, band, mode, lo, hi = _interpolate(user_mean=165, bands=_bands())
    assert mode == "between"
    assert lo.rating_band == "1200-1399"
    assert hi.rating_band == "1400-1599"
    # estimate strictly inside the bracket midpoints
    assert 1300 <= est <= 1500


def test_empty_bands_means_no_data():
    est, band, mode, lo, hi = _interpolate(user_mean=100, bands=[])
    assert est is None and band is None
    assert mode == "no-data"
