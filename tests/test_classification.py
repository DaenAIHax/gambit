from mrblunder.analysis.classification import classify_cp_loss


def test_zero_loss_is_best():
    assert classify_cp_loss(0) == "best"


def test_small_loss_is_best():
    assert classify_cp_loss(29) == "best"


def test_threshold_30_becomes_good():
    assert classify_cp_loss(30) == "good"
    assert classify_cp_loss(99) == "good"


def test_threshold_100_becomes_inaccuracy():
    assert classify_cp_loss(100) == "inaccuracy"
    assert classify_cp_loss(199) == "inaccuracy"


def test_threshold_200_becomes_mistake():
    assert classify_cp_loss(200) == "mistake"
    assert classify_cp_loss(299) == "mistake"


def test_threshold_300_and_above_is_blunder():
    assert classify_cp_loss(300) == "blunder"
    assert classify_cp_loss(800) == "blunder"
    assert classify_cp_loss(99_999) == "blunder"
