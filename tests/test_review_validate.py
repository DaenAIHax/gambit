"""Coach review validator — contract tests.

Freezes the contract: clean reviews pass, reviews citing moves that
were never in the analysis fail with a useful detail string.
"""

from __future__ import annotations

from mrblunder.coach.validate import (
    _strip_san_decorations,
    build_retry_user_message,
    validate_review_text,
)


def test_strip_san_decorations_removes_trailing_marks():
    assert _strip_san_decorations("Nf7+") == "Nf7"
    assert _strip_san_decorations("Qxe8#") == "Qxe8"
    assert _strip_san_decorations("Bxc4!") == "Bxc4"
    assert _strip_san_decorations("Rxd1??") == "Rxd1"
    assert _strip_san_decorations("Nf3") == "Nf3"  # nothing to strip


def test_validate_review_clean_passes():
    allowed = {"Bg5", "Bxc4", "Rxb5", "Nc6", "Qd2"}
    text = "You played Bg5 (mistake). Bxc4 was simpler. Later, Rxb5 wins."
    r = validate_review_text(text, allowed)
    assert r.ok
    assert r.issues == []


def test_validate_review_flags_invented_san():
    allowed = {"Bg5", "Bxc4"}
    text = "Bg5 was wrong; better was Bxc4. After Nxf7+ Rxd8 the position collapses."
    r = validate_review_text(text, allowed)
    assert not r.ok
    issue = r.issues[0]
    assert issue.kind == "san_not_in_analysis"
    assert "Nxf7+" in issue.detail
    assert "Rxd8" in issue.detail


def test_validate_review_strips_decorations_before_matching():
    # If the LLM writes "Nxf7+" but our allowed set has bare "Nxf7"
    # (the move SAN as stored in the position row, without check
    # marks), it should still match.
    allowed = {"Nxf7"}
    r = validate_review_text("The move Nxf7+ wins the queen.", allowed)
    assert r.ok


def test_validate_review_ignores_bare_pawn_pushes():
    # SAN_PATTERN deliberately skips bare pawn pushes like "e4" because
    # they collide with square references in prose. Validator inherits
    # that — won't flag, won't crash either.
    allowed = {"Bg5"}
    r = validate_review_text("The e4 square is weak. Bg5 was bad.", allowed)
    assert r.ok


def test_validate_review_handles_castling():
    allowed = {"O-O", "O-O-O", "Bxc4"}
    r = validate_review_text("You should have castled O-O before Bxc4.", allowed)
    assert r.ok


def test_validate_review_caps_surfaced_unlisted_list():
    # Sanity: when the LLM goes wildly off-script the detail stays
    # bounded so the retry message doesn't blow up in size.
    allowed = {"Nf3"}
    invented = " ".join(f"Q{f}{r}" for f in "abcdefgh" for r in "12345678")
    r = validate_review_text(invented, allowed)
    assert not r.ok
    # cap is 8 unlisted SANs shown in the detail string
    assert r.issues[0].detail.count(",") <= 7


def test_build_retry_user_message_includes_each_issue_detail():
    from mrblunder.coach.validate import ValidationIssue

    issues = [
        ValidationIssue("san_not_in_analysis", "cited Nf7+ and Rxd8 which aren't there"),
    ]
    msg = build_retry_user_message(issues)
    assert "cited Nf7+ and Rxd8" in msg
    assert "best_pv_san" in msg  # tells the LLM what the allowed sources are
