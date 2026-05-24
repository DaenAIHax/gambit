from mrblunder.analysis.post_game import _cp_loss


def test_no_loss_when_player_played_best():
    # player at +50 (mover POV), move keeps eval at +50 from mover POV.
    # eval after move stored from opponent POV → -50.
    # cp_loss = 50 + (-50) = 0
    assert _cp_loss(prev_cp=50, prev_mate=None, next_cp=-50, next_mate=None) == 0


def test_typical_inaccuracy():
    # mover was +50 → after move, opponent eval is +30 (so mover is -30)
    # i.e. mover lost 80cp
    assert _cp_loss(prev_cp=50, prev_mate=None, next_cp=30, next_mate=None) == 80


def test_blunder_swings_evaluation():
    # mover was +200, after blunder opponent's eval is +200 (mover at -200)
    # cp_loss = 200 + 200 = 400
    assert _cp_loss(prev_cp=200, prev_mate=None, next_cp=200, next_mate=None) == 400


def test_negative_clamped_to_zero():
    # if engine flip-flops slightly between depths, cp_loss may be negative;
    # we clamp to 0 (a move can't be "better than best")
    assert _cp_loss(prev_cp=20, prev_mate=None, next_cp=-25, next_mate=None) == 0


def test_mate_evaluations_skipped():
    assert _cp_loss(prev_cp=None, prev_mate=3, next_cp=-50, next_mate=None) is None
    assert _cp_loss(prev_cp=50, prev_mate=None, next_cp=None, next_mate=-3) is None
    assert _cp_loss(prev_cp=None, prev_mate=2, next_cp=None, next_mate=-2) is None


def test_missing_evals_return_none():
    assert _cp_loss(None, None, None, None) is None
    assert _cp_loss(prev_cp=None, prev_mate=None, next_cp=10, next_mate=None) is None
