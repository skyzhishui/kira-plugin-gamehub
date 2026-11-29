"""Pass 1 在线走子：提示统一 + 兜底/重试栅栏（spec §7，Kira 侧同名夹具）。

两仓（Nori / Kira）各自实现同一张行为表，不共享代码；这里的 12 个场景与
Nori 仓 ``tests/test_remote_fallback.py`` 同名同义。断言只看可观察行为：
写请求形状、请求号/动作复用、模型调用次数、日志分类与提示文本。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from importlib import import_module
from pathlib import Path
from types import SimpleNamespace

import pytest

import remote_agent
from engine import games, types
from online import OnlineError, OnlineLink, _Role
from remote_agent import (
    MAX_MODEL_CALLS_PER_TURN,
    MARGIN,
    RemoteAgent,
    RemoteDecision,
)

ROOM = "abcdefghijklmnop"
UID = "agent-uid"


# --------------------------------------------------------------------------
#  夹具
# --------------------------------------------------------------------------


def _link(tmp_path):
    link = OnlineLink(tmp_path)
    role = _Role("agent", UID, token="bearer", room_id=ROOM, socket=SimpleNamespace(closed=False))
    link._roles["agent"] = role
    role.ready.set()
    return link, role


class Wire:
    """Scripted authority: records every write and answers in order.

    An answer may be a dict (ack), an exception instance (raised), or a callable
    ``answer(body, rid)``.
    """

    def __init__(self, answers=None):
        self.answers = list(answers or [])
        self.writes = []

    async def json(self, path, token, *, body=None, rid=None, query=None):
        self.writes.append({"path": path, "body": body, "rid": rid})
        answer = self.answers.pop(0) if self.answers else {"applied": True, "room_id": ROOM}
        if isinstance(answer, BaseException):
            raise answer
        return answer(body, rid) if callable(answer) else answer


def _wire(link, monkeypatch, answers=None):
    wire = Wire(answers)

    async def get_transport():
        return wire

    monkeypatch.setattr(link, "_get_transport", get_transport)
    return wire


def _chairs(total, ours=0, names=None):
    names = names or {}
    chairs = []
    for seat in range(total):
        profile = {
            "identity_id": UID if seat == ours else f"other-{seat}",
            "kind": "agent" if seat == ours else "human",
        }
        if seat in names:
            profile["display"] = names[seat]
        chairs.append({"seat": seat, "occupied": True, "profile": profile})
    return chairs


def _room(*, view, kind=None, seat=0, total=2, phase="active", deadline=None, version=1,
          epoch=2, turn_id=7, status="playing", names=None, chat=None):
    room = {
        "room_id": ROOM,
        "status": status,
        "viewer_role": "player",
        "seat": seat,
        "chair_epoch": epoch,
        "version": version,
        "kind": kind or view.get("kind"),
        "chairs": _chairs(total, ours=seat, names=names),
        "view": view,
        "turn": {
            "seat": seat,
            "phase": phase,
            "turn_id": turn_id,
            "deadline": time.time() + 60 if deadline is None else deadline,
        },
    }
    if chat is not None:
        room["chat"] = chat
    return room


def _project(kind, total, moves=(), seat=None, seed=7):
    """Advance a real engine state and project it the way the authority does."""
    mod = games.get(kind)
    state = mod.create(types.CreateContext(seed=seed, players=total))
    for move in moves:
        mover, = mod.waiting_on(state)
        result = mod.apply(state, mover, move if move is not None else mod.bot(state, mover))
        assert isinstance(result, types.MoveResultOk), result
        state = result.state
    seated = mod.waiting_on(state)[0] if seat is None else seat
    view = json.loads(json.dumps(mod.view(state, seated)))
    view["kind"] = mod.kind
    if mod.kind == "doudizhu":
        view.pop("viewer")
        for play in (view["trick"], *view["recent"], *view["latest"]):
            if play is not None:
                play.pop("name")
        for hint in view["hints"]:
            hint.pop("name")
    elif mod.kind == "chess":
        view.pop("fen")
    return view, state, seated


class Provider:
    """Scripted LLM provider: records requests and answers with queued moves."""

    def __init__(self, moves=(), *, delay=None):
        self.moves = list(moves)
        self.delay = delay
        self.calls = 0
        self.prompts = []

    async def chat(self, request, *, reasoning_effort):
        self.calls += 1
        self.prompts.append(request.messages[-1]["content"])
        if self.delay is not None:
            await asyncio.sleep(self.delay)
        if not self.moves:
            return SimpleNamespace(text_response="", tool_calls=[])
        move = self.moves.pop(0)
        return SimpleNamespace(text_response="", tool_calls=[{
            "id": f"call-{self.calls}", "type": "function",
            "function": {"name": "play", "arguments": json.dumps({"move": move})},
        }])


def _decision(providers, *, timeout=30.0, rounds=1):
    resolved = dict(providers)

    def resolve(name):
        return resolved.get(name)

    settings = SimpleNamespace(
        ai_mode="agent", ai_models=list(resolved), ai_timeout=timeout,
        ai_agent_rounds=rounds, game_agent_reasoning_effort="low",
        ai_agent_prompt="", agent_name="Kira", agent_persona="测试",
    )
    return RemoteDecision(SimpleNamespace(settings=settings, ctx=SimpleNamespace(get_llm_client=resolve)))


class Script:
    """Fake decision driver so a test owns the model phase."""

    def __init__(self, step):
        self.step = step
        self.calls = 0

    async def run_remote(self, kind, seat, read_view, submit, **options):
        self.calls += 1
        return await self.step(self, read_view, submit, options)

    def remote_available(self):
        return True


async def _until(predicate, timeout=2.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached in time")


@pytest.fixture
def warnings():
    """Collect the plugin logger's warnings (the host logger does not propagate)."""
    messages = []

    class Collect(logging.Handler):
        def emit(self, record):
            messages.append(record.getMessage())

    handler = Collect(level=logging.WARNING)
    target = remote_agent.logger
    target.addHandler(handler)
    previous = target.level
    target.setLevel(logging.DEBUG)
    try:
        yield messages
    finally:
        target.removeHandler(handler)
        target.setLevel(previous)


# --------------------------------------------------------------------------
#  §7 场景夹具
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fence_change_mid_decision(tmp_path, monkeypatch, warnings):
    """1. fence_change_mid_decision → 迟到提交被拒，无双提交。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    cancelled = asyncio.Event()

    async def step(script, read_view, submit, options):
        try:
            if script.calls == 1:
                await asyncio.Future()  # the fence changes underneath this decision
            return await submit("H8")
        except asyncio.CancelledError:
            assert await submit("H8") == "fence_lost"
            cancelled.set()
            raise

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1))
        await _until(lambda: script.calls == 1)
        link._set_room(role, _room(view=view, kind="gomoku", version=2))
        await asyncio.wait_for(cancelled.wait(), 2)
        await _until(lambda: wire.writes and not agent._tasks)
        assert [write["body"]["expected_version"] for write in wire.writes] == [2]
    finally:
        await agent.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [
    pytest.param(OSError("response lost"), id="transport-exception"),
    pytest.param(OnlineError("remote_unavailable", 502), id="remote-unavailable"),
    pytest.param(OnlineError("remote_protocol", 502), id="remote-protocol"),
])
async def test_ack_lost_same_rid_move(tmp_path, monkeypatch, warnings, error):
    """2. ack_lost_same_rid_move → 复用同一 rid + 动作重放，判 applied。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [error, {"applied": True, "room_id": ROOM}])

    async def step(script, read_view, submit, options):
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        record = agent._turns[ROOM]
        assert record.attempts == 1 and not record.committed and record.rid is not None
        link._set_room(role, {**room, "turn": {**room["turn"], "phase": "reminder"}})
        await _until(lambda: len(wire.writes) == 2)
        await _until(lambda: not agent._tasks)
        assert script.calls == 1, "a replay must not decide again"
        assert wire.writes[1] == wire.writes[0]
        assert record.committed and record.rid is None and record.move is None
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_pending_replay_after_transient_disconnect(tmp_path, monkeypatch, warnings):
    """断线取消任务后，同一 fence 重连仍要 replay 未确认的写（不能被闸门饿死）。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OSError("response lost"), {"applied": True, "room_id": ROOM}])

    async def step(script, read_view, submit, options):
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        record = agent._turns[ROOM]
        assert record.rid is not None and not record.committed
        link._set_room(role, None)  # 链路短暂丢失：取消任务但保留 ledger
        link._set_room(role, room)  # 同一 fence、phase/deadline 都没变
        await _until(lambda: len(wire.writes) == 2)
        await _until(lambda: not agent._tasks)
        assert script.calls == 1, "a pending replay must not decide again"
        assert wire.writes[1]["rid"] == wire.writes[0]["rid"]
        assert wire.writes[1]["body"] == wire.writes[0]["body"]
        assert record.committed and record.rid is None
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_pending_replay_without_fresh_room_stops_spinning(tmp_path, monkeypatch, warnings):
    """重放时本地复核拿不到局面：清掉未确认的写，不能每 15s 空转。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OSError("response lost")])

    async def step(script, read_view, submit, options):
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        record = agent._turns[ROOM]
        assert record.rid is not None
        # 帧仍带同一 fence，但链路视图拿不到这间房（座位/授权已变）。
        link._set_room(role, None)
        agent._room_changed(room)
        await _until(lambda: not agent._tasks)
        assert record.rid is None and record.move is None
        assert len(wire.writes) == 1
        # 同一帧再来也不会再空转。
        agent._room_changed(room)
        await asyncio.sleep(0.05)
        assert len(wire.writes) == 1 and script.calls == 1
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_no_view_retries_after_backoff(tmp_path, monkeypatch, warnings):
    """决策期间 no_view（没有写出）：退避到期后同一 fence 重入一次。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)

    async def step(script, read_view, submit, options):
        if script.calls == 1:
            return "no_view"
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: any("no_view" in line for line in warnings))
        record = agent._turns[ROOM]
        assert record.retry_at and record.done is None and not record.committed
        agent._room_changed(room)
        await asyncio.sleep(0.05)
        assert script.calls == 1  # 退避未到期不重入
        record.retry_at = time.time() - 1
        agent._room_changed(room)
        await _until(lambda: record.committed and not agent._tasks)
        assert script.calls == 2 and len(wire.writes) == 1
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_reconnect_after_cancelled_illegal_retries(tmp_path, monkeypatch, warnings):
    """取消时没有未确认的写（非法落子后 rid 已清空）：重连同一 fence 仍要重新决策。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OnlineError("illegal_move", 400), {"applied": True, "room_id": ROOM}])
    reached = asyncio.Event()
    gate = asyncio.Event()

    async def step(script, read_view, submit, options):
        if script.calls == 1:
            assert await submit("Z99") == "illegal"
            reached.set()
            await gate.wait()
            return "illegal"
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await asyncio.wait_for(reached.wait(), 2)
        record = agent._turns[ROOM]
        assert record.attempts == 1 and not record.committed
        assert record.rid is None and record.move is None
        link._set_room(role, None)  # 断线取消任务
        await _until(lambda: not agent._tasks)
        link._set_room(role, room)  # 同一 fence 恢复
        await _until(lambda: record.committed and not agent._tasks)
        assert script.calls == 2 and len(wire.writes) == 2
        assert wire.writes[1]["rid"] != wire.writes[0]["rid"]
        assert wire.writes[1]["body"]["action"]["move"] == "H8"
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_rid_reuse_different_move(tmp_path, monkeypatch, warnings):
    """3. rid_reuse_different_move → rid_conflict 归类，无热循环。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OnlineError("rid_conflict", 409)])

    async def step(script, read_view, submit, options):
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        assert any("rid_conflict" in line for line in warnings)
        agent_turns = agent._turns[ROOM]
        assert agent_turns.done == "rid_conflict"
        assert agent_turns.rid is None and agent_turns.move is None
        link._set_room(role, {**room, "turn": {**room["turn"], "phase": "reminder"}})
        await asyncio.sleep(0.05)
        assert len(wire.writes) == 1 and script.calls == 1
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_turn_expired_on_submit(tmp_path, monkeypatch, warnings):
    """4. turn_expired_on_submit → 终态，该 fence 不再重试。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OnlineError("turn_expired", 409)])

    async def step(script, read_view, submit, options):
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        assert any("turn_expired" in line for line in warnings)
        record = agent._turns[ROOM]
        assert record.rid is None and record.move is None
        link._set_room(role, {**room, "turn": {**room["turn"], "phase": "final"}})
        await asyncio.sleep(0.05)
        assert len(wire.writes) == 1 and script.calls == 1
        assert not agent._tasks
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_skip_expired_keeps_the_fence_open(tmp_path, monkeypatch, warnings):
    """§9 D1：skip_expired 不关闭 fence；复评不足廉价 skip，延长/推进后可复活。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["H8"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    expired = _room(view=view, kind="gomoku", version=1, deadline=time.time() - 5)
    try:
        link._set_room(role, expired)
        await _until(lambda: any("skip_expired" in line for line in warnings))
        await _until(lambda: not agent._tasks)
        record = agent._turns[ROOM]
        assert record.done is None and "skip_expired" not in (record.done or "")
        assert record.attempts == 0 and provider.calls == 0 and wire.writes == []
        # An unrelated frame with the same fence/deadline re-evaluates nothing.
        link._set_room(role, {**expired, "chat": {"seq": 1, "events": []}})
        await asyncio.sleep(0.05)
        assert provider.calls == 0 and wire.writes == [] and (agent._task is None or agent._task.done())
        # extend_turn by a little: still inside the margin → cheap skip, no write.
        soon = {**expired, "turn": {**expired["turn"], "deadline": time.time() + MARGIN / 2}}
        link._set_room(role, soon)
        await asyncio.sleep(0.05)
        assert provider.calls == 0 and wire.writes == [] and record.attempts == 0
        # Phase progress alone also only re-evaluates inside the margin.
        alert = {**soon, "turn": {**soon["turn"], "phase": "reminder"}}
        link._set_room(role, alert)
        await asyncio.sleep(0.05)
        assert provider.calls == 0 and wire.writes == []
        # A real extension revives the same fence: the model runs and the turn commits.
        extended = {**alert, "turn": {**alert["turn"], "deadline": time.time() + 60}}
        link._set_room(role, extended)
        await _until(lambda: wire.writes and not agent._tasks)
        assert provider.calls == 1 and record.committed and record.done is None
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_unrelated_room_event_does_not_rerun_the_decision(tmp_path, monkeypatch, warnings):
    """§9 D2：非 spawn 结果（这里 reconstruct_failed）后，无关房间事件不得再跑模型/bot。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider([])  # no tool call → no model move → rule bot → rebuild fails
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, state, seat = _project("gomoku", 2, ["H8"], None)
    broken = {**view, "last": next(index for index, cell in enumerate(state["cells"]) if cell == 0)}
    room = _room(view=broken, kind="gomoku", seat=seat, version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: any("reconstruct_failed" in line for line in warnings))
        await _until(lambda: not agent._tasks)
        record = agent._turns[ROOM]
        assert record.spawned and record.attempts == 0 and record.done is None
        assert provider.calls == 1 and wire.writes == []
        # Chat/profile frames re-project the same fence: same phase, same deadline.
        for index in range(2):
            link._set_room(role, {**room, "chat": {"seq": index + 1, "events": []}})
            await asyncio.sleep(0.05)
        assert provider.calls == 1 and wire.writes == []
        assert agent._task is None or agent._task.done()
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_phase_advance_reopens_a_stalled_fence(tmp_path, monkeypatch, warnings):
    """§9 D2：phase 前进允许再试（同一 fence 的兜底在 final 阶段落子）。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider([])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, state, seat = _project("gomoku", 2, ["H8"], None)
    broken = {**view, "last": next(index for index, cell in enumerate(state["cells"]) if cell == 0)}
    room = _room(view=broken, kind="gomoku", seat=seat, version=1)
    expected = games.get("gomoku").bot(_ENGINE_MATCH.state_from_public_view("gomoku", view, seat), seat)
    try:
        link._set_room(role, room)
        await _until(lambda: any("reconstruct_failed" in line for line in warnings))
        await _until(lambda: not agent._tasks)
        assert wire.writes == []
        fixed = {**room, "view": view, "turn": {**room["turn"], "phase": "final"}}
        link._set_room(role, fixed)
        await _until(lambda: wire.writes and not agent._tasks)
        assert expected and wire.writes[0]["body"]["action"]["move"] == expected
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_authority_stale_is_terminal(tmp_path, monkeypatch, warnings):
    """§9 D3：服务端 stale_turn = 终态（fence 已死），不再重试。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OnlineError("stale_turn", 409)])
    calls = []

    async def step(script, read_view, submit, options):
        calls.append(read_view() is not None)
        return await submit("H8")

    agent = RemoteAgent(link, Script(step))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        record = agent._turns[ROOM]
        assert record.done == "turn_expired" and record.attempts == 1
        assert record.rid is None and record.move is None
        assert any("turn_expired" in line for line in warnings)
        link._set_room(role, {**room, "turn": {**room["turn"], "phase": "reminder"}})
        await asyncio.sleep(0.05)
        assert len(calls) == 1 and len(wire.writes) == 1
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_local_recheck_reports_fence_lost_and_stays_soft(tmp_path, monkeypatch, warnings):
    """§9 D3：只有本地发送前复核失败是 fence_lost（软、不计数、可再试）。"""
    link, role = _link(tmp_path)
    _wire(link, monkeypatch)
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    link._set_room(role, room)
    try:
        # Real online.py recheck: the payload no longer matches the projection.
        with pytest.raises(OnlineError) as denied:
            await link.command(
                "room.action", room=ROOM, kind="agent", own_agent_move=True,
                payload={"seat": 0, "expected_chair_epoch": room["chair_epoch"], "turn_id": 99,
                         "expected_version": room["version"], "action": {"type": "move", "move": "H8"}},
            )
        assert denied.value.code == "fence_lost"
        # The caller treats that code as soft: no attempt, no attempted record,
        # and the fence stays open for the next projection.
        calls = []

        async def step(script, read_view, submit, options):
            calls.append(read_view() is not None)
            return await submit("H8")

        agent = RemoteAgent(link, Script(step))
        agent.start()
        wire = Wire([OnlineError("fence_lost", 409)])
        wire.answers.append({"applied": True, "room_id": ROOM})

        async def get_transport():
            return wire

        monkeypatch.setattr(link, "_get_transport", get_transport)
        try:
            link._set_room(role, room)
            await _until(lambda: any("fence_lost" in line for line in warnings))
            await _until(lambda: not agent._tasks)
            record = agent._turns[ROOM]
            assert record.done is None and record.attempts == 0
            assert record.rid is None and record.move is None and not record.committed
            # Still soft: a later phase reopens the fence and the retry applies.
            link._set_room(role, {**room, "turn": {**room["turn"], "phase": "reminder"}})
            await _until(lambda: record.committed and not agent._tasks)
            assert len(calls) == 2
        finally:
            await agent.close()
    finally:
        await link.close()


@pytest.mark.asyncio
async def test_reminder_retry_after_failed_first(tmp_path, monkeypatch, warnings):
    """5. reminder_retry_after_failed_first → 在跑首试不因 phase 取消；无进展不重试。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OSError("response lost"), {"applied": True, "room_id": ROOM}])
    released = asyncio.Event()

    async def step(script, read_view, submit, options):
        if script.calls == 1:
            await released.wait()
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: script.calls == 1)
        reminder = {**room, "turn": {**room["turn"], "phase": "reminder"}}
        link._set_room(role, reminder)
        await asyncio.sleep(0.05)
        record = agent._turns[ROOM]
        assert len(agent._tasks) == 1 and script.calls == 1 and record.phase_last == "active"
        released.set()
        await _until(lambda: not agent._tasks)
        assert record.attempts == 1 and not record.committed
        # Same fence, no phase progress: the unanswered write is replayed as-is
        # (same rid + move), never decided again.
        link._set_room(role, room)
        await _until(lambda: len(wire.writes) == 2)
        await _until(lambda: not agent._tasks)
        assert script.calls == 1 and record.committed
        assert wire.writes[1]["rid"] == wire.writes[0]["rid"]
        assert wire.writes[1]["body"] == wire.writes[0]["body"]
        # A committed turn ignores a later phase frame (no second write).
        link._set_room(role, reminder)
        await asyncio.sleep(0.05)
        assert script.calls == 1 and len(wire.writes) == 2
        # attempts cap: a new fence record at the cap is not dispatched again.
        fresh = _room(view=view, kind="gomoku", version=3, phase="reminder")
        agent._turns[ROOM] = remote_agent._Turn((7, 2, 3), "active", attempts=MAX_MODEL_CALLS_PER_TURN)
        link._set_room(role, fresh)
        await asyncio.sleep(0.05)
        assert script.calls == 1 and len(wire.writes) == 2
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_final_phase_dispatch_survives_attempt_cap(tmp_path, monkeypatch, warnings):
    """final 阶段在写次数用尽后仍有且仅有一次规则 bot 兜底（与 Nori 同账本）。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["A1"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    try:
        agent._turns[ROOM] = remote_agent._Turn((7, 2, 3), "active", attempts=MAX_MODEL_CALLS_PER_TURN)
        link._set_room(role, _room(view=view, kind="gomoku", version=3, phase="final"))
        await _until(lambda: wire.writes and not agent._tasks)
        assert provider.calls == 0  # final 只走规则 bot
        assert len(wire.writes) == 1
        # 同一 final 阶段再延长 deadline 不会无限刷 bot。
        link._set_room(role, _room(view=view, kind="gomoku", version=3, phase="final",
                                   deadline=time.time() + 120))
        await asyncio.sleep(0.05)
        assert len(wire.writes) == 1
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_final_phase_skips_llm(tmp_path, monkeypatch, warnings):
    """6. final_phase_skips_llm → 0 次模型调用，直接兜底提交。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["A1"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1, phase="final"))
        await _until(lambda: wire.writes and not agent._tasks)
        assert provider.calls == 0
        assert len(wire.writes) == 1 and wire.writes[0]["body"]["action"]["type"] == "move"
        assert wire.writes[0]["body"]["action"]["move"]
        assert agent._turns[ROOM].committed
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_illegal_exhausted_fallback(tmp_path, monkeypatch, warnings):
    """7. illegal_exhausted_fallback → 模型连非法后规则 bot 单发提交。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OnlineError("illegal_move", 400)] * MAX_MODEL_CALLS_PER_TURN)
    provider = Provider(["ZZ9"] * MAX_MODEL_CALLS_PER_TURN)
    agent = RemoteAgent(link, _decision({"test:game": provider}, rounds=10))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1))
        await _until(lambda: len(wire.writes) > MAX_MODEL_CALLS_PER_TURN)
        await _until(lambda: not agent._tasks)
        assert provider.calls == MAX_MODEL_CALLS_PER_TURN
        assert [write["body"]["action"]["move"] for write in wire.writes[:-1]] == ["ZZ9"] * MAX_MODEL_CALLS_PER_TURN
        fallback = wire.writes[-1]["body"]["action"]["move"]
        assert fallback and fallback != "ZZ9"
        assert agent._turns[ROOM].committed
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_reconstruct_failed(tmp_path, monkeypatch, warnings):
    """8. reconstruct_failed → warning，无提交。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)

    async def step(script, read_view, submit, options):
        return "no_move"

    agent = RemoteAgent(link, Script(step))
    agent.start()
    view, state, seat = _project("gomoku", 2, ["H8"], None)
    broken = {**view, "last": next(index for index, cell in enumerate(state["cells"]) if cell == 0)}
    assert _ENGINE_MATCH.state_from_public_view("gomoku", broken, seat) is None
    try:
        link._set_room(role, _room(view=broken, kind="gomoku", seat=seat, version=1, phase="final"))
        await _until(lambda: not agent._tasks and any("reconstruct_failed" in line for line in warnings))
        assert wire.writes == []
        assert agent._turns[ROOM].attempts == 0
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_low_remaining_skips_llm(tmp_path, monkeypatch, warnings):
    """9. low_remaining_skips_llm → 预算不足时不调模型，仅兜底。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["A1"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    deadline = time.time() + MARGIN + 2.5
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1, deadline=deadline))
        await _until(lambda: wire.writes and not agent._tasks)
        assert provider.calls == 0
        assert wire.writes[0]["body"]["action"]["move"]
        assert agent._turns[ROOM].committed
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_model_failover_within_budget(tmp_path, monkeypatch, warnings):
    """10. model_failover_within_budget → 模型 1 超时后换模型 2，总数 ≤ 4。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    slow, fast = Provider(["A1"], delay=5.0), Provider(["H8"])
    agent = RemoteAgent(link, _decision({"slow:one": slow, "fast:two": fast}, timeout=0.4))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1))
        await _until(lambda: wire.writes and not agent._tasks)
        assert (slow.calls, fast.calls) == (1, 1)
        assert slow.calls + fast.calls <= MAX_MODEL_CALLS_PER_TURN
        assert wire.writes[0]["body"]["action"]["move"] == "H8"
        assert agent._turns[ROOM].committed
    finally:
        await agent.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,total", [("doudizhu", 3), ("uno", 2)])
async def test_hidden_info_no_leak(kind, total, tmp_path, monkeypatch, warnings):
    """11. hidden_info_no_leak → 提示与日志里没有对手暗牌。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider([])  # no tool call → model produces no move → rule bot
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, state, seat = _project(kind, total, [], None)
    key = "cards" if kind == "doudizhu" else "hands"
    private = [card for index, hand in enumerate(state[key]) if index != seat for card in hand]
    view_text = json.dumps(view, ensure_ascii=False)
    hidden = [card for card in private if card not in view_text]
    # 真实 engine 重建：对手暗牌只留占位，兜底 bot 只看得到本席视野。
    rebuilt = _ENGINE_MATCH.state_from_public_view(kind, view, seat)
    assert rebuilt is not None
    assert all(card is None for index, hand in enumerate(rebuilt[key]) if index != seat for card in hand)
    try:
        link._set_room(role, _room(view=view, kind=kind, seat=seat, total=total, version=1))
        await _until(lambda: wire.writes and not agent._tasks)
        assert hidden and provider.prompts
        prompt = provider.prompts[0]
        log_text = " | ".join(warnings)
        assert "None" not in prompt and "None" not in log_text
        assert not [card for card in hidden if card in prompt]
        assert not [card for card in hidden if card in log_text]
        assert agent._turns[ROOM].committed
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_expired_snapshot_still_evaluated(tmp_path, monkeypatch, warnings):
    """12. expired_snapshot_still_evaluated → 过期快照仍产出 grant，按预算 skip_expired。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["A1"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1, deadline=time.time() - 5))
        await _until(lambda: any("skip_expired" in line for line in warnings))
        await _until(lambda: not agent._tasks)
        assert agent._current is not None, "the read gate must no longer use the clock"
        assert wire.writes == [] and provider.calls == 0
        assert agent._turns[ROOM].attempts == 0
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_delegate_link_down_is_classified_not_retried(tmp_path, monkeypatch, warnings):
    """§6: 代打链路断（服务端 stale）→ 单独归类，只保观测。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch, [OnlineError("stale_turn", 409)])

    async def step(script, read_view, submit, options):
        return await submit("H8")

    script = Script(step)
    agent = RemoteAgent(link, script)
    monkeypatch.setattr(link, "agent_move_mode", lambda room: "delegate")
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    room = _room(view=view, kind="gomoku", version=1)
    try:
        link._set_room(role, room)
        await _until(lambda: wire.writes and not agent._tasks)
        assert any("delegate_link_down" in line for line in warnings)
        assert agent._turns[ROOM].done == "delegate_link_down"
        link._set_room(role, {**room, "turn": {**room["turn"], "phase": "reminder"}})
        await asyncio.sleep(0.05)
        assert len(wire.writes) == 1 and script.calls == 1
    finally:
        await agent.close()


# --------------------------------------------------------------------------
#  与真实 engine 函数的集成（engine 车道已落地，不再 mock）
# --------------------------------------------------------------------------

_PREFIX = "nori_plugin_gamehub." if (Path(__file__).resolve().parents[1] / "__init__.py").is_file() else ""
_ENGINE_MATCH = import_module(f"{_PREFIX}engine.match")


@pytest.mark.parametrize("kind,total,moves", [
    ("gomoku", 2, ["H8"]),
    ("reversi", 2, ["D6"]),
    ("chess", 2, ["e2e4"]),
    ("doudizhu", 3, ["pass"]),
    ("aeroplane", 2, ["roll"]),
    ("uno", 2, [None]),
])
def test_prompt_is_the_real_engine_render(kind, total, moves):
    """集成断言：adapter 的提示就是 engine 真实渲染的逐字结果。"""
    view, _state, seat = _project(kind, total, moves, None)
    names = ["Alice", "Bob", "Eve"][:total]
    room = {"chairs": _chairs(total, ours=seat, names=dict(enumerate(names)))}
    rebuilt = _ENGINE_MATCH.state_from_public_view(kind, view, seat)
    assert rebuilt is not None, "the authority projection must rebuild"
    text = remote_agent._view_prompt(kind, seat, view, room)
    assert text == _ENGINE_MATCH.agent_view_text_from_view(
        kind, view, seat, names=names, chat_lines=None,
        include_rules=False, include_move_syntax=False,
    )
    assert "Current position:" in text and "Status:" in text
    # chat_lines=None shows no chat block; rules live once in the stable prefix.
    assert "Recent messages:" not in text and "Rules:" not in text
    assert f"You are {names[seat]} in seat {seat}" in text
    if games.get(kind).supports_levels:
        # assistance_text=None: the engine computes 代打 candidates on our turn.
        assert "Bot top-3 recommendations" in text


@pytest.mark.asyncio
async def test_fallback_move_is_the_real_engine_bot_move(tmp_path, monkeypatch, warnings):
    """集成断言：兜底提交的动作就是 engine 对该重建局面的规则 bot 结果。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    agent = RemoteAgent(link, _decision({"test:game": Provider(["A1"])}))
    agent.start()
    view, _state, seat = _project("gomoku", 2, ["H8"], None)
    rebuilt = _ENGINE_MATCH.state_from_public_view("gomoku", view, seat)
    expected = games.get("gomoku").bot(rebuilt, seat)
    try:
        link._set_room(role, _room(view=view, kind="gomoku", seat=seat, total=2, version=1, phase="final"))
        await _until(lambda: wire.writes and not agent._tasks)
        assert expected and wire.writes[0]["body"]["action"]["move"] == expected
    finally:
        await agent.close()


# --------------------------------------------------------------------------
#  提示路径（§1）：房间显示名 / 公开聊天 ≤3 / 降级
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_prompt_uses_room_names_and_recent_chat(tmp_path, monkeypatch, warnings):
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["H8"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, _state, _seat = _project("gomoku", 2, [], 0)
    chat = {"seq": 5, "events": [
        {"seq": index, "text": f"第{index}句", "sender": {"display": "Bob"}} for index in range(1, 6)
    ]}
    try:
        link._set_room(role, _room(view=view, kind="gomoku", version=1,
                                  names={0: "Alice", 1: "Bob"}, chat=chat))
        await _until(lambda: wire.writes and not agent._tasks)
        prompt = provider.prompts[0]
        assert "Game online · Gomoku" in prompt
        assert "You are Alice in seat 0" in prompt
        assert "Bob: 第3句" in prompt and "Bob: 第4句" in prompt and "Bob: 第5句" in prompt
        assert "第1句" not in prompt and "第2句" not in prompt
        assert "本席位当前局面（JSON）" not in prompt
        assert "None" not in prompt
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_degraded_prompt_falls_back_to_raw_json(tmp_path, monkeypatch, warnings):
    """§1: 真实 engine 拒绝重建（返回 None）→ degraded_prompt，回退裸 JSON。"""
    link, role = _link(tmp_path)
    wire = _wire(link, monkeypatch)
    provider = Provider(["G7"])
    agent = RemoteAgent(link, _decision({"test:game": provider}))
    agent.start()
    view, state, seat = _project("gomoku", 2, ["H8"], None)
    # A self-inconsistent projection: the last stone is not the mover's colour.
    broken = {**view, "last": next(index for index, cell in enumerate(state["cells"]) if cell == 0)}
    assert _ENGINE_MATCH.state_from_public_view("gomoku", broken, seat) is None
    try:
        link._set_room(role, _room(view=broken, kind="gomoku", seat=seat, version=1))
        await _until(lambda: wire.writes and not agent._tasks)
        assert any("degraded_prompt" in line for line in warnings)
        prompt = provider.prompts[0]
        assert "本席位当前局面（JSON）：" in prompt and '"kind": "gomoku"' in prompt
        assert wire.writes[0]["body"]["action"]["move"] == "G7"
    finally:
        await agent.close()
