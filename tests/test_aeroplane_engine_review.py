"""Shared-engine regressions for the aeroplane review."""

from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest

from engine import NewMatchOptions, NewSeat, apply_match_action, create_match, games, status_of
from engine.games.aeroplane.board import AEROPLANE_CENTRE
from engine.match import MAX_LOG, LogEntry, Match, autoplay
from room import GameRoom


def _match(kind="aeroplane", first="bot", *, takeoff="6"):
    return create_match(
        NewMatchOptions(
            id=f"review-{kind}", kind=kind, seed=2, now=1,
            seats=[NewSeat(first, "private-seat-token", "Alice"), NewSeat("human", "", "Rei")],
            options={"takeoff": takeoff}, autoplay_bots=False,
        )
    )


def _long_history(match):
    return replace(match, log=[LogEntry(i % 2, "earlier move", i + 1) for i in range(MAX_LOG)])


@pytest.mark.parametrize("kind", ["aeroplane", "gomoku"])
def test_autoplay_keeps_long_aeroplane_history_and_gomoku_cap(kind):
    match = _long_history(_match(kind))
    next_match = autoplay(match, 501)
    assert next_match.version == match.version
    assert next_match.updated_at == match.updated_at
    assert next_match.state != match.state
    assert next_match.log[-1].seat == 0 and next_match.log[-1].t == 501
    assert next_match.log[:-1] == (match.log if kind == "aeroplane" else match.log[1:])


@pytest.mark.parametrize("kind", ["aeroplane", "gomoku"])
@pytest.mark.asyncio
async def test_room_resign_persists_long_aeroplane_history_and_gomoku_cap(kind):
    match = _long_history(_match(kind, first="human"))
    saves = []

    async def save(updated, status):
        saves.append((updated.to_dict(), status))

    room = GameRoom(match, repository=SimpleNamespace(save=save))
    try:
        result = await room.apply(0, {"type": "resign"}, client_version=match.version, now=501)
        assert result.log[-1] == LogEntry(0, "resign", 501)
        assert result.log[:-1] == (match.log if kind == "aeroplane" else match.log[1:])
        assert result.version == match.version + 1
        [(snapshot, status)] = saves
        assert status == "over"
        restored = Match.from_dict(snapshot)
        assert status_of(restored).outcome.winners == [1]
        assert restored.log == result.log
    finally:
        await room.close_all()


def test_chat_context_reports_public_positions_actions_and_turn_for_any_viewer():
    match = _match(first="human", takeoff="56")  # seed 2 first rolls a five
    mod = games.get("aeroplane")
    names = ["Alice", "Rei"]
    initial = mod.chat_context(match.state, 0, names)
    rolled = apply_match_action(match, 0, {"type": "move", "move": "roll"}, 2)
    assert rolled.ok
    choose = deepcopy(rolled.match.state)
    choose["planes"][0] = [-1, 0, 53, AEROPLANE_CENTRE]
    choose["planes"][1][0] = 1  # Gold is board colour 2, not seat index 1.
    choose["events"][0]["private_note"] = "nested-private-marker"
    before = deepcopy(choose)

    text = mod.chat_context(choose, None, names)
    assert isinstance(text, str)
    assert text == mod.chat_context({**choose, "rng": 3141592653, "token": "private-marker"}, None, names)
    assert choose == before
    assert "private-marker" not in text
    assert 'Legal actions: roll' in initial and "No roll yet" in initial
    for fact in (
        "Seat 0 Alice · Rose (pink) 粉", "Seat 1 Rei · Gold 金", "Take-off roll: 5 or 6",
        "1/4 home", "1: in the hangar", "2: on the take-off square", "3: in the home column",
        "4: home", "1: on square 27", "Turn 1", "Alice · choose", "Last roll: 5 (by Alice)",
        "Alice rolled 5", "Legal actions: launch 1, move 2, move 3", "move 2 → lands on square 5",
    ):
        assert fact in text
    assert "(you)" not in text
    assert "Seat 1 Seat 1" not in mod.chat_context(choose, None)
    assert "(you)" in mod.chat_context(choose, 1, names)
    third_six = mod.chat_context({**choose, "roll": 6, "sixes": 3}, None, names)
    assert "Consecutive sixes this turn: 3" in third_six
    assert "Third 6: the selected plane goes back to the hangar and the turn ends." in third_six

    launch = apply_match_action(rolled.match, 0, {"type": "move", "move": "launch 1"}, 3)
    assert launch.ok
    next_turn = mod.chat_context(launch.match.state, 1, names)
    assert "Turn 2" in next_turn and "Rei · roll" in next_turn
    assert "Previous turn (Alice)" in next_turn and "Alice launched plane 1" in next_turn
    assert "Last selected plane: Alice #1" in next_turn
    finished = mod.chat_context({**choose, "phase": "over", "winner": 1}, None, names)
    assert "Game over: Rei won" in finished
    assert "Legal actions" not in finished
