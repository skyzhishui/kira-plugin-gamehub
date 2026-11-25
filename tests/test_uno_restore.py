"""Restore UNO rooms after closing and reopening Kira's real SQLite store."""

import json
from contextlib import asynccontextmanager
from dataclasses import replace

import pytest

from engine.games.uno import uno
from engine.games.uno.cards import DECK
from host.settings import Settings
from host.store import GamehubMatch, MatchStore
from room import RoomManager


@asynccontextmanager
async def _store(path):
    store = MatchStore(path)
    await store.init()
    try:
        yield store
    finally:
        await store.close()


def _position(state, pending):
    hands = [["Y1"] if pending == "draw" else ["WD4", "R1"], ["G2"], ["B3"], ["R4"]]
    top = {"card": "R5", "color": "R"}
    next_draw = ["R5"] if pending == "draw" else []
    deck = list(DECK)
    for card in [top["card"], *next_draw, *(c for hand in hands for c in hand)]:
        deck.remove(card)
    state = {**state, "hands": hands, "deck": deck + next_draw, "top": top, "discard": [top]}
    assert uno.validate_state(state) == ""
    return state


@pytest.mark.parametrize(("preset", "drivers", "pending"), [
    ("duel_turn", ["human", "turn"], None),
    ("trio", ["human", "turn", "agent"], None),
    ("four", ["human", "turn", "agent", "bot"], "draw"),
    ("four", ["human", "turn", "agent", "bot"], "challenge"),
])
async def test_uno_restore_sqlite(tmp_path, monkeypatch, preset, drivers, pending):
    monkeypatch.setattr(uno, "ready", True)
    config = Settings({})
    before_log = [] if pending is None else ["draw" if pending == "draw" else "play WD4 G"]
    async with _store(tmp_path) as store:
        manager = RoomManager(repository=store, config=config)
        room, seat, token = await manager.create(
            kind="uno", players=len(drivers), mode_options={"preset": preset},
            actor="alice", session_id="private-alice",
        )
        assert seat == 0
        match_id = room.match.id
        if pending:
            room.match = replace(room.match, state=_position(room.match.state, pending))
            raw = " DRAW " if pending == "draw" else " wd4 g "
            await manager.apply_for_token(match_id, token, {"type": "move", "move": raw})
        saved = room.match
        async with store.session() as session:
            row = await session.get(GamehubMatch, match_id)
            assert json.loads(row.state_json) == saved.state
            assert [entry["move"] for entry in json.loads(row.log_json)] == before_log
            persisted_mode = json.loads(row.mode_options_json)
            assert persisted_mode["preset"] == preset
            assert persisted_mode["seat_drivers"] == drivers and persisted_mode["nori_seat"] == 1
        await room.close_all()

    async with _store(tmp_path) as store:
        restarted = RoomManager(repository=store, config=config)
        await restarted.restore()
        restored = restarted.get_room(match_id)
        assert restored is not None and restored is not room
        assert restarted.find_by_actor("alice") is restored
        assert restored.match.to_dict() == saved.to_dict()

        public = restored.view(None)
        game = public["view"]
        assert public["me"] is game["you"] is None
        assert public["mode_options"]["preset"] == preset
        assert public["mode_options"]["nori_seat"] == 1
        assert [s["driver"] for s in public["seats"]] == drivers
        assert "state" not in public and all("token" not in s for s in public["seats"])
        assert game.keys().isdisjoint({"hands", "deck", "seed", "rng"})
        assert game["hand"] == game["legal"] == []
        assert game["drawn"] is None and game["myTurn"] is False
        if pending == "challenge":
            assert game["phase"] == "challenge" and game["current"] == 1
            assert game["challenge"] == {"by": 1, "of": 0, "card": "WD4", "prevColor": "R"}
            assert restored.view(1)["view"]["legal"] == ["challenge", "pass"]
            updated, error = await restored.apply_ai_move(1, " CHALLENGE ", expected_move_count=len(before_log))
            assert updated is not None and not error
            assert updated.state["challenge"] is None and updated.state["phase"] == "play"
            assert len(updated.state["hands"][0]) == game["counts"][0] + 4
            expected_move = "challenge"
        else:
            own = restored.view(0)["view"]
            if pending == "draw":
                assert game["counts"] == [2, 1, 1, 1] and game["current"] == 0
                assert own["drawn"] == {"seat": 0, "card": "R5"}
                assert "end" in own["legal"] and restored.view(1)["view"]["drawn"] is None
            expected_move = "end" if pending == "draw" else own["legal"][0]
            updated = await restarted.apply_for_token(
                match_id, token, {"type": "move", "move": expected_move}, client_version=saved.version,
            )
            if pending == "draw":
                assert updated.state["drawn"] is None and updated.state["current"] == 1

        assert updated.version == saved.version + 1
        assert [entry.move for entry in updated.log] == [*before_log, expected_move]
        assert set(updated.log[-1].to_dict()) == {"seat", "move", "t"}
        assert (await store.get(match_id)).to_dict() == updated.to_dict()
        await restored.close_all()
