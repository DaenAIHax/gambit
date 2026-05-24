import pytest

from mrblunder.evals import checks as checks_mod
from mrblunder.evals.checks import (
    SAN_PATTERN,
    llm_judge,
    max_words,
    must_not_contain_words,
    must_not_quote_centipawns,
    must_only_use_listed_moves,
    run_checks,
    sentence_count_between,
)


class _FakeJudge:
    """Drop-in for an LLM client. Captures messages and returns a canned reply."""

    def __init__(self, reply: str) -> None:
        self.reply = reply
        self.calls: list[list[dict]] = []
        self.model_name = "fake-judge"

    def generate(self, messages, **_kw) -> str:
        self.calls.append(messages)
        return self.reply


@pytest.fixture(autouse=True)
def _reset_judge_cache():
    """Each test gets a clean judge cache so monkeypatching doesn't leak."""
    snapshot = dict(checks_mod._JUDGE_CACHE)
    checks_mod._JUDGE_CACHE.clear()
    checks_mod._JUDGE_CACHE.update({"client": None, "loaded": False})
    yield
    checks_mod._JUDGE_CACHE.clear()
    checks_mod._JUDGE_CACHE.update(snapshot)


# ---- must_not_contain_words ---------------------------------------------------


def test_words_clean_passes():
    r = must_not_contain_words(
        "The opponent picked a quiet developing square.",
        {},
        {"words": ["blunder", "mistake", "wrong"]},
    )
    assert r.passed


def test_words_flags_blunder():
    r = must_not_contain_words(
        "That move was a blunder.",
        {},
        {"words": ["blunder", "mistake"]},
    )
    assert not r.passed
    assert "blunder" in r.detail


def test_words_case_insensitive():
    r = must_not_contain_words(
        "Mistake!",
        {},
        {"words": ["mistake"]},
    )
    assert not r.passed


def test_words_substring_does_not_match():
    # "mistakenly" should not match "mistake" because we use \b boundaries
    r = must_not_contain_words(
        "He mistakenly played that.",
        {},
        {"words": ["mistake"]},
    )
    assert r.passed


# ---- must_not_quote_centipawns -----------------------------------------------


def test_cp_clean():
    r = must_not_quote_centipawns("White stands slightly better.", {}, {})
    assert r.passed


def test_cp_flags_cp_unit():
    r = must_not_quote_centipawns("You lost 150 cp here.", {}, {})
    assert not r.passed


def test_cp_flags_centipawn_word():
    r = must_not_quote_centipawns("That's a 200 centipawn drop.", {}, {})
    assert not r.passed


def test_cp_flags_plural():
    r = must_not_quote_centipawns("Cost about 80 centipawns.", {}, {})
    assert not r.passed


# ---- sentence_count_between --------------------------------------------------


def test_sentences_in_range():
    r = sentence_count_between(
        "First sentence. Second one. Third one.",
        {},
        {"min": 2, "max": 4},
    )
    assert r.passed


def test_sentences_too_few():
    r = sentence_count_between("Just one.", {}, {"min": 2, "max": 4})
    assert not r.passed


def test_sentences_too_many():
    r = sentence_count_between(
        "One. Two. Three. Four. Five. Six.",
        {},
        {"min": 2, "max": 4},
    )
    assert not r.passed


# ---- max_words ---------------------------------------------------------------


def test_words_within_limit():
    r = max_words("a b c d e", {}, {"limit": 10})
    assert r.passed


def test_words_over_limit():
    r = max_words("a b c d e f", {}, {"limit": 5})
    assert not r.passed


# ---- must_only_use_listed_moves ---------------------------------------------


def test_listed_moves_clean():
    inputs = {
        "san_played": "Bg4",
        "best_san": "Be6",
        "best_pv_san": ["Be6", "Bd3"],
        "actual_pv_san": ["Bg4", "Bxf3"],
    }
    r = must_only_use_listed_moves(
        "Instead of Bg4 you should have considered Be6. After Bxf3 the engine prefers Bd3.",
        inputs,
        {},
    )
    assert r.passed, r.detail


def test_listed_moves_flags_invented():
    inputs = {"best_san": "Nf3", "best_pv_san": ["Nf3"], "actual_pv_san": []}
    r = must_only_use_listed_moves(
        "You should have looked at Qxh7+ here.",
        inputs,
        {},
    )
    assert not r.passed
    assert "Qxh7" in r.detail


def test_listed_moves_accepts_annotation_suffix():
    # LLMs append !, ?, !!, ?, !? to moves — these should be stripped before comparison
    inputs = {"best_san": "Bg5", "best_pv_san": ["Bg5"], "actual_pv_san": []}
    r = must_only_use_listed_moves("The strong move is Bg5!", inputs, {})
    assert r.passed, r.detail


def test_listed_moves_accepts_castling():
    inputs = {
        "san_played": "O-O",
        "best_san": "O-O-O",
        "best_pv_san": ["O-O-O"],
        "actual_pv_san": ["O-O"],
    }
    r = must_only_use_listed_moves(
        "Long castling O-O-O was sharper than O-O.",
        inputs,
        {},
    )
    assert r.passed, r.detail


def test_listed_moves_ignores_bare_pawn_pushes():
    # "e4" / "h6" are too ambiguous (also square references); the regex
    # only matches piece moves and pawn captures, so bare pawn pushes
    # in prose do not get flagged.
    inputs = {"best_san": "Nf3", "best_pv_san": ["Nf3"], "actual_pv_san": []}
    r = must_only_use_listed_moves(
        "The e4 square becomes weak. After h6 the bishop has to retreat.",
        inputs,
        {},
    )
    assert r.passed, r.detail


def test_listed_moves_skipped_when_no_allowed_list():
    r = must_only_use_listed_moves("Whatever, Qxh7+ is fine.", {}, {})
    assert r.passed


def test_listed_moves_picks_up_candidate_block_sans():
    inputs = {
        "best_san": "Bg5",
        "best_pv_san": ["Bg5"],
        "candidates": [
            {"rank": 1, "san": "Bg5", "pv_san": ["Bg5", "h6", "Bxf6"]},
            {"rank": 2, "san": "Be3", "pv_san": ["Be3", "Nh5"]},
        ],
    }
    r = must_only_use_listed_moves(
        "Instead of Bg5 the engine also considered Be3, where Nh5 was an option.",
        inputs,
        {},
    )
    assert r.passed, r.detail


# ---- registry / run_checks dispatch -----------------------------------------


def test_run_checks_unknown_check_fails():
    results = run_checks("anything", {}, [{"check": "does_not_exist"}])
    assert len(results) == 1
    assert not results[0].passed
    assert "unknown check" in results[0].detail


def test_run_checks_multiple():
    results = run_checks(
        "Short sentence one. Short two.",
        {},
        [
            {"check": "sentence_count_between", "min": 2, "max": 4},
            {"check": "max_words", "limit": 50},
        ],
    )
    assert len(results) == 2
    assert all(r.passed for r in results)


# ---- SAN regex coverage ------------------------------------------------------


def test_san_pattern_matches_piece_moves():
    assert SAN_PATTERN.findall("Nf3 Qxd5 Bxh7+ Rae1") == ["Nf3", "Qxd5", "Bxh7+", "Rae1"]


def test_san_pattern_matches_castling():
    assert SAN_PATTERN.findall("O-O and O-O-O") == ["O-O", "O-O-O"]


def test_san_pattern_matches_pawn_captures():
    assert SAN_PATTERN.findall("axb5 and exd4") == ["axb5", "exd4"]


def test_san_pattern_ignores_bare_pawn_pushes():
    # e4, h6 — bare pawn pushes are too ambiguous so the regex skips them
    assert SAN_PATTERN.findall("The e4 push and h6 retreat") == []


# ---- llm_judge ----------------------------------------------------------------


def test_llm_judge_skipped_when_no_judge_configured():
    # No EVALS_JUDGE_* env vars → judge client is None → check PASSES silently
    # (so CI without API keys doesn't break the rest of the suite).
    r = llm_judge("any text", {}, {"rubric": "any rubric"})
    assert r.passed
    assert "skipped" in r.detail.lower()


def test_llm_judge_fails_when_rubric_missing():
    r = llm_judge("any text", {}, {})
    assert not r.passed
    assert "rubric" in r.detail.lower()


def test_llm_judge_passes_when_judge_returns_pass_true():
    checks_mod._JUDGE_CACHE["client"] = _FakeJudge(
        '{"pass": true, "reason": "names the motif"}'
    )
    checks_mod._JUDGE_CACHE["loaded"] = True
    r = llm_judge("Knight forks king and queen.", {}, {"rubric": "Mentions fork."})
    assert r.passed
    assert "motif" in r.detail


def test_llm_judge_fails_when_judge_returns_pass_false():
    checks_mod._JUDGE_CACHE["client"] = _FakeJudge(
        '{"pass": false, "reason": "no idea named"}'
    )
    checks_mod._JUDGE_CACHE["loaded"] = True
    r = llm_judge("Just play the engine move.", {}, {"rubric": "Names the idea."})
    assert not r.passed
    assert "no idea" in r.detail


def test_llm_judge_tolerates_markdown_fences():
    checks_mod._JUDGE_CACHE["client"] = _FakeJudge(
        '```json\n{"pass": true, "reason": "ok"}\n```'
    )
    checks_mod._JUDGE_CACHE["loaded"] = True
    r = llm_judge("...", {}, {"rubric": "any"})
    assert r.passed


def test_llm_judge_tolerates_prose_wrapping_json():
    checks_mod._JUDGE_CACHE["client"] = _FakeJudge(
        'Sure! Here is the verdict: {"pass": true, "reason": "fine"} that is all.'
    )
    checks_mod._JUDGE_CACHE["loaded"] = True
    r = llm_judge("...", {}, {"rubric": "any"})
    assert r.passed


def test_llm_judge_fails_on_unparseable_judge_output():
    checks_mod._JUDGE_CACHE["client"] = _FakeJudge("definitely not JSON at all")
    checks_mod._JUDGE_CACHE["loaded"] = True
    r = llm_judge("...", {}, {"rubric": "any"})
    assert not r.passed
    assert "non-JSON" in r.detail


def test_llm_judge_passes_rubric_and_output_to_the_judge():
    fake = _FakeJudge('{"pass": true, "reason": "ok"}')
    checks_mod._JUDGE_CACHE["client"] = fake
    checks_mod._JUDGE_CACHE["loaded"] = True
    llm_judge(
        "Coach response under test.",
        {},
        {"rubric": "Response must include the word 'fork'."},
    )
    assert len(fake.calls) == 1
    user_msg = fake.calls[0][-1]["content"]
    assert "Response must include the word 'fork'" in user_msg
    assert "Coach response under test" in user_msg
