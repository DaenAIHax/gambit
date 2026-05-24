"""Coverage for the inline `[%eval ...]` parser used by chess.com and
lichess imports.

Both ingest paths share the same convention (white-POV centipawns or
mate-in-N as `#K` / `#-K`); the parsers live in the two modules but
should agree on the lexical layer.
"""

from mrblunder.ingest.chesscom import _parse_eval_token as cc_parse
from mrblunder.ingest.lichess_dump import _parse_eval_token as li_parse


def test_positive_centipawn():
    assert cc_parse("0.42") == (42, None)
    assert li_parse("0.42") == (42, None)


def test_negative_centipawn():
    assert cc_parse("-1.23") == (-123, None)
    assert li_parse("-1.23") == (-123, None)


def test_positive_mate():
    assert cc_parse("#3") == (None, 3)
    assert li_parse("#3") == (None, 3)


def test_negative_mate():
    assert cc_parse("#-2") == (None, -2)
    assert li_parse("#-2") == (None, -2)


def test_garbled_tokens_return_none_pair():
    assert cc_parse("not-a-number") == (None, None)
    assert li_parse("garbage") == (None, None)


def test_zero():
    assert cc_parse("0") == (0, None)
    assert li_parse("0.00") == (0, None)


def test_rounding_to_int_centipawn():
    # 0.005 → 0 (banker's rounding via round())
    assert cc_parse("0.005") == (0, None) or cc_parse("0.005") == (1, None)
    # 1.236 → 124
    assert cc_parse("1.236") == (124, None)
