"""Public text and image consumers share a detached, allowlisted observation."""

import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from engine import (
    NewMatchOptions,
    NewSeat,
    apply_match_action,
    create_match,
    status_of,
    view_match,
)
from engine.games.chess import _board_text as chess_board_text
from engine.games.gomoku import board_text as gomoku_board_text
from engine.games.reversi import board_text as reversi_board_text
from engine.match import LogEntry, MatchChat
from observation import (
    local_observation,
    observation_summary,
    observation_text,
    online_observation,
)
from online import OnlineLink
from online_result import terminal_status

KINDS = ["gomoku", "reversi", "chess", "doudizhu", "uno", "aeroplane"]


def test_invalid_optional_cards_do_not_hide_local_board():
    match = match_of("gomoku")
    match.log.extend(
        [
            LogEntry(seat=0, move="H8", t=1, cards=["invalid"]),
            LogEntry(seat=1, move="H9", t=2, cards=["S7"]),
        ]
    )
    observation = local_observation(match)
    assert [row["move"] for row in observation["log"]] == ["H8", "H9"]
    assert "cards" not in observation["log"][0]
    assert observation["log"][1]["cards"] == ["S7"]
    assert "完整公开局面" in observation_text(observation)


@pytest.mark.parametrize("kind", KINDS)
def test_seats_cannot_exceed_game_capacity(kind):
    match = match_of(kind)
    snapshot = snapshot_of(match)
    from engine import games

    maximum = games.get(kind).players.max
    snapshot["chairs"].extend([{"seat": -1}, {"seat": maximum}, {"seat": 10**9}])
    snapshot["view"]["counts"] = [0] * (maximum + 1)
    snapshot.update(
        status="settled", outcome={"winners": [maximum], "reason": "resign"}
    )
    observation = online_observation(snapshot)
    assert len(observation["seats"]) <= maximum
    assert observation["status"]["outcome"] is None


def match_of(kind):
    count = {"doudizhu": 3, "aeroplane": 4}.get(kind, 2)
    return create_match(
        NewMatchOptions(
            id="observation-test",
            kind=kind,
            now=1,
            seed=42,
            seats=[
                NewSeat(
                    kind="human", name=f"玩家{i + 1}", joined=True, token="SECRET_TOKEN"
                )
                for i in range(count)
            ],
        )
    )


def snapshot_of(match):
    return {
        "room_id": "a" * 16,
        "kind": match.kind,
        "version": match.version,
        "status": "playing",
        "view": view_match(match, 0)["view"],
        "turn": {"seat": 0},
        "outcome": None,
        "chairs": [
            {
                "seat": i,
                "occupied": True,
                "profile": {"display": s.name, "kind": "human"},
            }
            for i, s in enumerate(match.seats)
        ],
    }


def replay_finished(case_name):
    case = json.loads(
        (Path(__file__).parent / "golden/engine" / f"{case_name}.json").read_text()
    )
    count = case.get("players", 2)
    match = create_match(
        NewMatchOptions(
            id="observation-test",
            kind=case["kind"],
            now=1,
            seed=case["seed"],
            options=case["options"],
            seats=[
                NewSeat(kind="human", name=f"玩家{i + 1}", joined=True, token="")
                for i in range(count)
            ],
        )
    )
    for seat, move, _ in case["steps"]:
        result = apply_match_action(
            match, seat, {"type": "move", "move": move}, 2, autoplay_bots=False
        )
        assert result.ok
        match = result.match
    return match


@pytest.mark.parametrize("kind", KINDS)
def test_public_projection_keeps_full_board_names_and_no_secrets(kind):
    match = match_of(kind)
    snapshot = snapshot_of(match)
    snapshot["view"]["private_canary"] = "SECRET_PRIVATE"
    snapshot["chat"] = [{"text": "SECRET_CHAT"}]
    for observation in (local_observation(match), online_observation(snapshot)):
        text = observation_text(observation)
        assert "观战视角" in text and "玩家1" in text and "最近公开动作" in text
        assert observation["me"] is None and observation["view"]["you"] is None
        assert "SECRET" not in json.dumps(observation)
        assert "chat" not in observation
        assert not observation["view"].get("hand")


@pytest.mark.parametrize(
    ("kind", "formatter", "legend"),
    [
        ("gomoku", gomoku_board_text, "X黑 O白 .空"),
        (
            "reversi",
            lambda view: reversi_board_text(view, mark_color=None),
            "X黑 O白 .空",
        ),
        (
            "chess",
            lambda view: chess_board_text(view["board"]),
            "大写白方、小写黑方、.为空",
        ),
    ],
)
def test_public_observation_reuses_board_formatter(kind, formatter, legend):
    observation = local_observation(match_of(kind))
    view = observation["view"]
    text = observation_text(observation)
    assert legend in text
    assert formatter(view) in text
    assert json.dumps(view, ensure_ascii=False) in text
    assert "暂无动作记录" in text


@pytest.mark.parametrize(
    "kinds", [("agent", "agent"), ("human", "agent"), ("agent", "human")]
)
def test_online_observation_preserves_independent_seat_identities(kinds):
    snapshot = snapshot_of(match_of("gomoku"))
    for chair, kind, name in zip(
        snapshot["chairs"], kinds, ("诺里", "汐祈（Seki）"), strict=True
    ):
        chair["profile"].update(kind=kind, display=name)

    observation = online_observation(snapshot)

    assert observation["mode_options"] == {"schema": 2, "seat_drivers": list(kinds)}
    assert [seat["driver"] for seat in observation["seats"]] == list(kinds)
    assert [seat["name"] for seat in observation["seats"]] == ["诺里", "汐祈（Seki）"]


def test_local_legacy_metadata_outside_observation_does_not_reject_board():
    match = match_of("gomoku")
    match.chat.append(MatchChat(seat=0, text="SECRET_CHAT", t=1, at=None))
    match.log.append(LogEntry(seat=0, move="OUTSIDE_WINDOW", t="legacy"))
    match.log.extend(LogEntry(seat=0, move=f"A{i}", t=i) for i in range(1, 11))

    observation = local_observation(match)
    assert [entry["move"] for entry in observation["log"]] == [
        f"A{i}" for i in range(1, 11)
    ]
    assert "chat" not in observation
    assert "观战视角" in observation_text(observation)


def test_local_observation_keeps_bottom_hidden_before_landlord_selection():
    match = match_of("doudizhu")
    assert match.state["bottom"]
    observation = local_observation(match)
    assert observation["view"]["bottom"] is None
    assert observation["view"]["hand"] == []


@pytest.mark.parametrize(
    ("outcome", "expected_winners", "result"),
    [
        ({"reason": "resign"}, None, "对局结束 · 认输"),
        ({"reason": "resign", "winners": None}, None, "对局结束 · 认输"),
        ({"reason": "forfeit", "winners": [True, 99]}, None, "对局结束 · 超时判负"),
        ({"reason": "draw", "winners": []}, [], "和局"),
        ({"reason": "five", "winners": [0]}, [0], "玩家1 胜"),
        (None, None, "已结束"),
    ],
)
def test_online_terminal_observation_preserves_only_authoritative_winners(
    outcome, expected_winners, result
):
    snapshot = snapshot_of(match_of("gomoku"))
    snapshot.update(status="settled", outcome=outcome)
    observation = online_observation(snapshot)
    status = observation["status"]
    assert status["waitingOn"] == []
    if expected_winners is None:
        assert status["outcome"] is None
    else:
        assert status["outcome"]["winners"] == expected_winners
    assert status["resultText"] == result
    assert "结果：" + result in observation_text(observation)
    if expected_winners is None:
        # Unknown winners must never be turned into a fabricated victor.
        assert "胜" not in result


@pytest.mark.parametrize(
    ("status", "result"),
    [
        ("settled", "已结束"),
        ("abandoned", "对局已放弃"),
        ("archived", "对局已归档"),
    ],
)
def test_online_terminal_without_outcome_uses_status_fallback(status, result):
    snapshot = snapshot_of(match_of("gomoku"))
    snapshot.update(status=status, outcome=None)
    observation = online_observation(snapshot)
    assert observation["status"]["resultText"] == result
    assert "胜" not in observation["status"]["resultText"]


@pytest.mark.parametrize("status", [{}, []])
def test_online_terminal_unhashable_status_falls_back_safely(status):
    snapshot = snapshot_of(match_of("gomoku"))
    snapshot.update(status=status, outcome={"reason": "unknown"})

    assert online_observation(snapshot)["status"] == {
        "waitingOn": [],
        "outcome": None,
        "resultText": "已结束",
    }


@pytest.mark.parametrize("reason", [["draw"], {"code": "draw"}])
def test_online_terminal_status_unhashable_reason_preserves_no_winner_result(reason):
    status = terminal_status(["玩家1", "玩家2"], [], reason)

    assert status.waiting_on == []
    assert status.outcome is not None and status.outcome.winners == []
    assert status.result_text == "对局结束"


@pytest.mark.parametrize(
    ("case", "winners", "reason"),
    [
        ("gomoku-diagonal", [0], "five"),
        ("reversi-pass-draw", [], "draw"),
    ],
)
def test_online_natural_result_matches_existing_local_broadcast(case, winners, reason):
    match = replay_finished(case)
    expected = status_of(match).result_text
    snapshot = snapshot_of(match)
    snapshot.update(
        seat=0, status="settled", outcome={"winners": winners, "reason": reason}
    )

    observation = online_observation(snapshot)

    # Natural win/draw wording comes from the same derived status as the room
    # broadcast, not just from the authoritative winners list.
    assert observation["status"]["resultText"] == expected
    assert expected in observation_text(observation)


def test_online_known_reason_skips_derived_natural_result(monkeypatch):
    match = replay_finished("gomoku-diagonal")
    snapshot = snapshot_of(match)
    snapshot.update(
        seat=0, status="settled", outcome={"winners": [0], "reason": "resign"}
    )
    derive = Mock()
    monkeypatch.setattr("observation.derived_status", derive)

    observation = online_observation(snapshot)

    derive.assert_not_called()
    assert observation["status"]["resultText"] == "玩家1 胜 · 认输"


def test_online_derived_result_is_ignored_when_winners_disagree():
    match = replay_finished("gomoku-diagonal")
    snapshot = snapshot_of(match)
    snapshot.update(
        seat=0, status="settled", outcome={"winners": [1], "reason": "five"}
    )

    observation = online_observation(snapshot)

    # The reconstructed position says seat 0 won; the authority says seat 1.
    # Never mix the two: fall back without the derived reason.
    assert observation["status"]["resultText"] == "玩家2 胜"
    assert "黑连五" not in observation["status"]["resultText"]


def test_online_natural_result_degrades_safely_without_seat():
    match = replay_finished("gomoku-diagonal")
    snapshot = snapshot_of(match)
    snapshot.pop("seat", None)
    snapshot.update(status="settled", outcome={"winners": [0], "reason": "five"})

    observation = online_observation(snapshot)

    assert observation["status"]["resultText"] == "玩家1 胜"


def test_online_natural_result_degrades_safely_with_seat_and_unreconstructable_view():
    snapshot = snapshot_of(replay_finished("gomoku-diagonal"))
    snapshot.update(
        seat=0, status="settled", outcome={"winners": [0], "reason": "five"}
    )
    # The board is still public, but without the last move the position cannot be rebuilt.
    del snapshot["view"]["last"]

    observation = online_observation(snapshot)

    assert observation["view"]["cells"] == snapshot["view"]["cells"]
    assert observation["status"]["outcome"]["winners"] == [0]
    assert observation["status"]["resultText"] == "玩家1 胜"


@pytest.mark.asyncio
async def test_online_history_fenced_to_snapshot_version_and_public_projection(
    tmp_path,
):
    link = OnlineLink(tmp_path)
    snapshot = snapshot_of(match_of("gomoku"))
    snapshot["version"] = 14
    link.role_view = Mock(return_value=snapshot)
    link.command = AsyncMock(
        return_value={
            "moves": [
                {"seq": i, "seat": i % 2, "action": "move", "move": f"A{i}", "t": 1}
                for i in range(3, 17)
            ]
        }
    )
    try:
        result = await link.agent_observation()
        assert len(result["log"]) == 10
        assert result["log"][-1]["move"] == "A14"
        assert result["log"][0]["move"] == "A5"
        link.command.assert_awaited_once_with(
            "room.move.history", room="a" * 16, kind="agent", payload={"since": 3}
        )
        link.command.reset_mock()
        await link.agent_observation(include_actions=False)
        link.command.assert_not_awaited()
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_online_room_switch_discards_observation(tmp_path):
    from online import OnlineError

    link = OnlineLink(tmp_path)
    snapshot = snapshot_of(match_of("gomoku"))
    link.role_view = Mock(side_effect=[snapshot, None])
    link.command = AsyncMock(return_value={"moves": []})
    try:
        with pytest.raises(OnlineError):
            await link.agent_observation()
    finally:
        await link.close()


@pytest.mark.parametrize("profile", [None, "legacy-profile", [], 1])
def test_online_observation_bad_profile_uses_public_seat_fallback(profile):
    snapshot = snapshot_of(match_of("chess"))
    snapshot["chairs"][0]["profile"] = profile
    observation = online_observation(snapshot)
    assert observation["seats"][0]["name"] == "座位 1"
    assert observation["seats"][0]["kind"] == "human"
    assert "观战视角" in observation_text(observation)


def test_observation_summary_has_match_players_and_result_without_board_or_actions():
    match = match_of("gomoku")
    match.log.append(LogEntry(seat=0, move="H8", t=1))
    observation = local_observation(match)
    summary = observation_summary(observation)

    assert "五子棋，观战视角" in summary and "玩家1（黑）" in summary
    assert "H8" not in summary
    assert "完整公开局面" not in summary and "最近公开动作" not in summary
    assert json.dumps(observation["view"], ensure_ascii=False) not in summary
