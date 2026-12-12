"""Online terminal events: known reasons and no-winner frames reach talk/director.

The tests assert only the dispatched event protocol and the text consumers
publish; they never inspect a reconstructed status object or other internals.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_talk import _Ctx, _Plugin, _settings

import director as director_module
import online_room as online_room_module
from director import TurnDirector
from engine import (
    NewMatchOptions,
    NewSeat,
    apply_match_action,
    create_match,
    view_match,
)
from online_room import OnlineRoom, OnlineRooms
from talk import TableTalk

GOLDEN = Path(__file__).parent / "golden/engine/gomoku-diagonal.json"


class _Link:
    control_revision = 0

    def __init__(self, snapshot):
        self.snapshot = snapshot

    def role_view(self, kind):
        return self.snapshot

    def agent_room_chat_scope(self, room_id):
        return "probe-generation"

    def terminal_chat_scope(self, room_id, *, kind="human"):
        return "probe-generation"

    def owns_agent_seat(self, room):
        seat = room.get("seat")
        row = next((c for c in room.get("chairs") or [] if c.get("seat") == seat), None)
        return bool(row and (row.get("profile") or {}).get("kind") == "agent")

    def agent_move_mode(self, room):
        if room.get("status") != "playing" or not self.owns_agent_seat(room):
            return None
        return "own"


def _initial_match():
    return create_match(
        NewMatchOptions(
            id="observation-result",
            kind="gomoku",
            now=1,
            seed=42,
            seats=[
                NewSeat(kind="human", name="玩家1", joined=True, token=""),
                NewSeat(kind="human", name="玩家2", joined=True, token=""),
            ],
        )
    )


def _finished_match():
    case = json.loads(GOLDEN.read_text())
    match = create_match(
        NewMatchOptions(
            id="observation-result",
            kind=case["kind"],
            now=1,
            seed=case["seed"],
            seats=[
                NewSeat(kind="human", name="玩家1", joined=True, token=""),
                NewSeat(kind="human", name="玩家2", joined=True, token=""),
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


def _snapshot(match, *, status, outcome, owner_kind):
    view = json.loads(json.dumps(view_match(match, 0)["view"]))
    view["kind"] = match.kind
    first_kind = "agent" if owner_kind == "agent" else "human"
    return {
        "room_id": "a" * 16,
        "kind": match.kind,
        "status": status,
        "seat": 0,
        "chair_epoch": 3,
        "version": match.version + 1,
        "agent_driving": owner_kind == "agent",
        "view": view,
        "turn": None,
        "outcome": outcome,
        "chairs": [
            {
                "seat": 0,
                "occupied": True,
                "profile": {"display": "玩家1", "kind": first_kind},
            },
            {
                "seat": 1,
                "occupied": True,
                "profile": {"display": "玩家2", "kind": "human"},
            },
        ],
    }


async def _dispatch(monkeypatch, snapshot):
    monkeypatch.setattr(
        online_room_module, "ensure_online_room_session", AsyncMock(return_value=True)
    )
    dispatched = []

    async def dispatch(room, event):
        dispatched.append(event)

    plugin = SimpleNamespace(runtime=SimpleNamespace(dispatch_online_event=dispatch))
    link = _Link(snapshot)
    online = OnlineRooms(plugin, link)
    room = OnlineRoom(online, snapshot)
    online.rooms[room.room_id] = room
    await online._dispatch_event(
        room, {"status": "playing", "version": snapshot["version"] - 1}, snapshot
    )
    assert len(dispatched) == 1
    return room, dispatched[0]


async def _director_text(monkeypatch, room, event):
    sent = []

    async def fake_send(plugin, sid, text, **kwargs):
        sent.append(text)
        return True

    monkeypatch.setattr(director_module, "send_notice", fake_send)
    director = TurnDirector(
        SimpleNamespace(stopping=False, settings=SimpleNamespace(agent_name="nori"))
    )
    room.session_id = "test-session"  # keep the sender path local to the fake
    await director.notify_stage(room, event)
    assert sent, "director did not publish an over notice"
    return sent[0]


async def _talk_text(room, event):
    plugin = _Plugin(
        _settings(
            table_talk_prompt_template="[System: {event}]",
            talk_min_interval_s=0.0,
            talk_cooldown_s=0.0,
        ),
        _Ctx(),
    )
    talk = TableTalk(plugin)
    assert await talk._dispatch(room, event) == "sent"
    return plugin.ctx.sent[-1][1]


@pytest.mark.asyncio
async def test_reason_only_resign_is_announced_by_director_and_talk(monkeypatch):
    snapshot = _snapshot(
        _initial_match(),
        status="settled",
        outcome={"reason": "resign"},
        owner_kind="agent",
    )
    room, event = await _dispatch(monkeypatch, snapshot)

    assert event["type"] == "over" and event["over"] is True
    assert event["result_text"] == "对局结束 · 认输"

    director_text = await _director_text(monkeypatch, room, event)
    assert "对局结束" in director_text and "认输" in director_text
    assert "落子" not in director_text and "轮到" not in director_text

    teammate = _snapshot(
        _initial_match(),
        status="settled",
        outcome={"reason": "resign"},
        owner_kind="human",
    )
    teammate_room, teammate_event = await _dispatch(monkeypatch, teammate)
    talk_text = await _talk_text(teammate_room, teammate_event)
    assert "对局结束" in talk_text and "认输" in talk_text
    assert "落子" not in talk_text and "轮到" not in talk_text


@pytest.mark.asyncio
async def test_missing_winners_on_a_finished_board_never_guesses_a_winner(monkeypatch):
    snapshot = _snapshot(
        _finished_match(),
        status="settled",
        outcome={"reason": "five"},
        owner_kind="agent",
    )
    room, event = await _dispatch(monkeypatch, snapshot)

    assert event["result_text"] == "已结束"
    director_text = await _director_text(monkeypatch, room, event)
    teammate = _snapshot(
        _finished_match(),
        status="settled",
        outcome={"reason": "five"},
        owner_kind="human",
    )
    teammate_room, teammate_event = await _dispatch(monkeypatch, teammate)
    talk_text = await _talk_text(teammate_room, teammate_event)

    for text in (event["result_text"], director_text, talk_text):
        assert "胜" not in text and "黑连五" not in text
        assert "落子" not in text and "轮到" not in text


@pytest.mark.asyncio
async def test_known_reason_skips_position_rebuild(monkeypatch):
    monkeypatch.setattr(
        online_room_module,
        "status_of",
        lambda _match: (_ for _ in ()).throw(
            AssertionError("derived position rebuilt")
        ),
    )
    snapshot = _snapshot(
        _finished_match(),
        status="settled",
        outcome={"winners": [0], "reason": "resign"},
        owner_kind="agent",
    )
    _room, event = await _dispatch(monkeypatch, snapshot)

    assert event["result_text"] == "玩家1 胜 · 认输"


@pytest.mark.asyncio
async def test_missing_winners_skips_position_rebuild(monkeypatch):
    monkeypatch.setattr(
        online_room_module,
        "status_of",
        lambda _match: (_ for _ in ()).throw(
            AssertionError("derived position rebuilt")
        ),
    )
    snapshot = _snapshot(
        _finished_match(),
        status="settled",
        outcome={"reason": "five"},
        owner_kind="agent",
    )
    _room, event = await _dispatch(monkeypatch, snapshot)

    assert event["result_text"] == "已结束"


@pytest.mark.asyncio
async def test_valid_winners_with_unknown_reason_keeps_derived_finish(monkeypatch):
    snapshot = _snapshot(
        _finished_match(),
        status="settled",
        outcome={"winners": [0], "reason": "five"},
        owner_kind="agent",
    )
    room, event = await _dispatch(monkeypatch, snapshot)

    assert event["result_text"] == "玩家1 胜 · 黑连五"
    director_text = await _director_text(monkeypatch, room, event)
    assert "玩家1 胜 · 黑连五" in director_text
    assert "落子" not in director_text and "轮到" not in director_text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "expected"),
    [
        ("abandoned", "对局已放弃"),
        ("archived", "对局已归档"),
    ],
)
async def test_terminal_without_outcome_uses_status_fallback(
    monkeypatch, status, expected
):
    snapshot = _snapshot(
        _initial_match(), status=status, outcome=None, owner_kind="agent"
    )
    room, event = await _dispatch(monkeypatch, snapshot)

    assert event["result_text"] == expected
    director_text = await _director_text(monkeypatch, room, event)
    teammate = _snapshot(
        _initial_match(), status=status, outcome=None, owner_kind="human"
    )
    teammate_room, teammate_event = await _dispatch(monkeypatch, teammate)
    talk_text = await _talk_text(teammate_room, teammate_event)

    for text in (event["result_text"], director_text, talk_text):
        assert expected in text
        assert "落子" not in text and "轮到" not in text
