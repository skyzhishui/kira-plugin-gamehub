import json
import time
from dataclasses import replace
from types import SimpleNamespace

import context
import director as director_module
from engine.games.uno import uno
from engine.games.uno.cards import DECK
from engine.match import LogEntry, agent_view_text, status_of
from game_agent import GameAgent
from talk import TableTalk
from test_tools import _event
from test_turn_director import _harness_bound, _wait
from tools import TURN_KEY, game_state


def _position(state, *, current=0):
    deck = list(DECK)
    for card in ("R5", "Y7", "R3", "B9", "RR"):
        deck.remove(card)
    top = {"card": "R5", "color": "R"}
    state = {**state, "top": top, "discard": [top.copy()], "deck": [*deck, "R3"],
             "hands": [["Y7"], ["B9", "RR"]], "current": current}
    assert not uno.validate_state(state)
    return state


async def test_spectator_and_unbound_chat_have_no_private_draw(monkeypatch, tmp_path):
    monkeypatch.setattr(uno, "ready", True)
    rooms, plugin, _, director = _harness_bound()
    rooms.event_hook = None
    sid = "webchat:dm:u1"
    plugin.notice_target_session_sync = lambda _room: sid
    room, _, _ = await rooms.create(kind="uno", players=2, actor=sid, session_id=sid, now=1000)
    room.match = replace(room.match, state=_position(room.match.state))
    await room.apply(0, {"type": "move", "move": "  DRAW  "})
    assert room.match.log[-1].to_dict() == {"seat": 0, "move": "draw", "t": room.match.log[-1].t}
    view = room.view(None)["view"]
    assert view["drawn"] is None and view["hand"] == [] and view["legal"] == []
    assert json.dumps(view).find("R3") == -1
    assert room.view(0)["view"]["drawn"] == {"seat": 0, "card": "R3"}
    assert room.view(1)["view"]["drawn"] is None
    assert "你的手牌：Y7" in agent_view_text(room.match, 0)
    assert "B9" not in agent_view_text(room.match, 0)
    surfaces = (
        await game_state(plugin, _event(sid)),
        await game_state(plugin, _event("webchat:dm:outsider"), match_id=room.match.id),
        context.build_game_state_context(plugin, sid),
        TableTalk._fields(SimpleNamespace(), room.match, {"seat": 0}, status_of(room.match))["board"],
    )
    for output in surfaces:
        assert "顶牌 R5" in output
        assert all(secret not in output for secret in ("Y7", "R3", "B9", "你的手牌")), output

    plugin.data_dir = tmp_path
    agent = GameAgent(plugin)
    snap = await agent._snapshot(room, 1)
    assert snap.board_hash == ""
    await agent._log(snap, source="none", move="PRIVATE_REJECTION", model="test", fallback="illegal", retries=1, started=time.monotonic())
    decision = json.loads((tmp_path / "decision_log.jsonl").read_text())
    assert "board_hash" not in decision and decision["move"] == ""
    await director.stop()


async def test_group_turn_grant_exposes_only_current_granted_seat(monkeypatch):
    monkeypatch.setattr(uno, "ready", True)
    rooms, plugin, recorder, director = _harness_bound(turn_play_timeout_s=10)
    async def send_notice(plugin, target, text, **_kwargs):
        return await recorder(plugin, target, text)

    monkeypatch.setattr(director_module, "send_notice", send_notice)
    rooms.event_hook = None
    sid = "gamehub:group:shared"
    plugin.notice_target_session_sync = lambda _room: sid
    room, _, _ = await rooms.create(
        kind="uno", players=2, actor=sid, session_id=sid, now=1000,
        mode_options={"preset": "duel_turn"},
    )
    room.match = replace(room.match, state=_position(room.match.state, current=1),
                         log=[LogEntry(seat=i % 2, move="draw", t=i) for i in range(510)])
    try:
        grant = await director.grant_turn(room, 1, director_module.NORI_TURN)
        await _wait(lambda: bool(recorder.sent))
        assert grant.notice_sent and grant.session_id == sid
        assert all(secret not in recorder.sent[-1][1] for secret in ("B9", "RR", "Y7"))
        private = context.build_game_state_context(plugin, sid)
        assert "你的手牌：B9、RR" in private and "Y7" not in private
        bound = {"match_id": room.match.id, "grant": grant.key, "seat": 1}
        event = SimpleNamespace(sid=sid, extra={TURN_KEY: bound})
        assert "你的手牌：B9、RR" in await game_state(plugin, event)
        outsider = SimpleNamespace(sid="webchat:dm:outsider", extra={TURN_KEY: bound})
        assert "授权已结束" in await game_state(plugin, outsider)
        await director.note_tag_rejected(sid, grant, "PRIVATE_ATTEMPT_B9", "PRIVATE_ERROR")
        assert grant.last_rejection is None
        assert "PRIVATE_ATTEMPT" not in context.build_game_state_context(plugin, sid)

        # Doudizhu-parity rule: the granted seat's private state rides the
        # ephemeral block whenever its grant is live for that session (the
        # shared page session included); a session without the live grant
        # keeps the block public, and the block lists every seat at 3/4 tables.
        grant.shared_session = True
        shared_block = context.build_game_state_context(plugin, sid)
        assert "你的手牌：B9、RR" in shared_block
        assert "座位0" in shared_block and "座位1" in shared_block
        stale_sid = "gamehub:gm:other"
        assert "你的手牌" not in context.build_game_state_context(plugin, stale_sid)

        await room.apply_ai_move(1, "rr", expected_move_count=510)
        assert room.match.state["current"] == 1 and len(room.match.log) == 511
        assert room.match.log[-1].move == "play RR"
        assert "你的手牌" not in context.build_game_state_context(plugin, sid)
        assert "授权已结束" in await game_state(plugin, event)
    finally:
        await director.stop()
