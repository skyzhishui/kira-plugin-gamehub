"""Verify a real Kira turn notice and its matching ephemeral request context."""

from types import SimpleNamespace

import director as director_module
from test_tool_schema import inject_prompt
from test_turn_director import _harness_bound, _wait


async def test_mandatory_notice_has_roll_and_choose_snapshots(monkeypatch, inject_prompt):
    monkeypatch.setattr("room.secrets.randbits", lambda _bits: 110)
    rooms, plugin, recorder, director = _harness_bound(turn_play_timeout_s=10)
    plugin.host_agent_name = "Kira"
    plugin.notice_target_session_sync = lambda room: "review-session"
    rooms.set_bot_name("Kira")
    blocks = []

    async def dispatch(plugin, sid, text, **kwargs):
        await recorder(plugin, sid, text)
        if text.startswith("[System: 对局通知 · 飞行棋"):
            request = SimpleNamespace(user_prompt=[])
            inject_prompt(plugin, SimpleNamespace(sid=sid), request)
            blocks.append(request.user_prompt)
        return True

    monkeypatch.setattr(director_module, "send_notice", dispatch)
    room, _, token = await rooms.create(
        kind="aeroplane", actor="u1", session_id="review-session", name="Alice",
        mode_options={"preset": "four"}, options={"takeoff": "56"}, opponent_name="Rei",
    )
    try:
        await room.apply(0, {"type": "move", "move": "roll"}, client_version=room.match.version)
        await _wait(lambda: len(blocks) == 1)
        first = director.grant_of(room.match.id)
        assert first is not None and first.seat == 1
        assert (await director.submit_play(room.match.id, first.key, "roll")).ok
        await _wait(lambda: len(blocks) == 2)
        assert "掷骰子" in recorder.sent[0][1] and "选择飞机" in recorder.sent[1][1]
        assert all("gamehub_context" in notice for _, notice in recorder.sent)
        assert all("飞行棋完整局面" not in notice for _, notice in recorder.sent)
        for [prompt] in blocks:
            assert prompt.name == "gamehub_context" and not prompt.persist
            text = prompt.content
            assert "飞行棋完整局面" in text
            assert "Seat 0 Alice" in text and "Seat 2 Rei" in text and "Seat 3" in text
            assert "1: in the hangar" in text and "rng" not in text and token not in text
        assert "Legal actions: roll" in blocks[0][0].content
        assert "Last roll: 5 (by Kira)" in blocks[1][0].content
        assert "Legal actions: launch 1, launch 2, launch 3, launch 4" in blocks[1][0].content
    finally:
        await director.stop()
        await room.close_all()
