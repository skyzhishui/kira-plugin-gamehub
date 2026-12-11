"""The shared terminal-result decision for online rooms and public observations."""

import pytest

from engine.match import MatchStatus
from engine.types import Outcome
from online_result import REASON_TEXT, STATUS_FALLBACK, terminal_status, winners_valid


@pytest.mark.parametrize(
    ("winners", "total", "valid"),
    [
        ([], 2, True),
        ([0], 2, True),
        ([0, 1], 2, True),
        (None, 2, False),
        ("0", 2, False),
        ([True], 2, False),
        ([2], 2, False),
        ([-1], 2, False),
        ([0.0], 2, False),
    ],
)
def test_winners_valid_accepts_only_authoritative_seat_lists(winners, total, valid):
    assert winners_valid(winners, total) is valid


def test_known_reason_wins_without_deriving_a_natural_finish():
    status = terminal_status(
        ["玩家1", "玩家2"],
        [0],
        "resign",
        derived=object(),  # never inspected when the reason is known
    )

    assert status.waiting_on == []
    assert status.outcome is not None and status.outcome.winners == [0]
    assert status.result_text == "玩家1 胜 · 认输"
    assert status.outcome.text == "认输"


def test_matching_derived_status_is_reused_verbatim():
    derived = MatchStatus(
        waiting_on=[],
        outcome=Outcome(winners=[0], text="黑连五"),
        result_text="玩家1 胜 · 黑连五",
    )

    status = terminal_status(["玩家1", "玩家2"], [0], "five", derived=derived)

    assert status is derived


@pytest.mark.parametrize(
    "derived",
    [
        MatchStatus([], Outcome(winners=[1], text="白连五"), "玩家2 胜 · 白连五"),
        MatchStatus([], None, None),
        None,
    ],
)
def test_derived_status_is_ignored_unless_its_winners_match(derived):
    status = terminal_status(["玩家1", "玩家2"], [0], "five", derived=derived)

    assert status.outcome is not None and status.outcome.winners == [0]
    assert status.result_text == "玩家1 胜"
    assert status.outcome.text == "玩家1 胜"


@pytest.mark.parametrize("winners", [None, "0", [True], [2], [-1]])
def test_invalid_winners_never_fabricate_a_victor(winners):
    status = terminal_status(["玩家1", "玩家2"], winners, "unknown")

    assert status.waiting_on == []
    assert status.outcome is None
    assert status.result_text == "已结束"
    assert "胜" not in status.result_text


def test_authoritative_empty_winners_is_a_draw_only_for_draw_reasons():
    status = terminal_status(["玩家1", "玩家2"], [], "draw")

    assert status.outcome is not None and status.outcome.winners == []
    assert status.outcome.text == "和局"
    assert status.result_text == "和局"


def test_empty_winners_without_a_draw_reason_keeps_a_neutral_line():
    status = terminal_status(["玩家1", "玩家2"], [], "unknown")

    assert status.outcome is not None and status.outcome.winners == []
    assert status.result_text == "对局结束"


@pytest.mark.parametrize(("reason", "text"), list(REASON_TEXT.items()))
def test_known_reason_detail_is_used_without_a_derived_finish(reason, text):
    status = terminal_status(["玩家1", "玩家2"], [1], reason)

    assert status.result_text == f"玩家2 胜 · {text}"
    assert status.outcome is not None and status.outcome.text == text


@pytest.mark.parametrize(("status_name", "text"), list(STATUS_FALLBACK.items()))
def test_terminal_status_fallback_never_guesses_a_winner(status_name, text):
    status = terminal_status(["玩家1", "玩家2"], None, None, status=status_name)

    assert status.outcome is None
    assert status.result_text == text
    assert "胜" not in status.result_text


@pytest.mark.parametrize("reason", [["draw"], {"code": "draw"}])
def test_malformed_reason_keeps_the_no_winner_result(reason):
    status = terminal_status(["玩家1", "玩家2"], [], reason)

    assert status.outcome is not None and status.outcome.winners == []
    assert status.result_text == "对局结束"
