from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp import WSMsgType

from online import OnlineError, OnlineLink, _Role


ROOM = "abcdefghijklmnop"
HISTORY = {"seq": 3, "scope": {"type": "lobby", "id": "lobby"}, "visibility": "public",
           "msg_id": "m-abcdefghijklmnop", "text": "historical"}


def _state(seq=3, rid=None, *, events=None):
    return {"type": "lobby.state", "rid": rid, "seq": seq,
            "payload": {"seq": seq, "rooms": [], "roster": [], "events": events or []}}


def _ack(request, applied=True):
    return {"type": "ack", "rid": request["rid"], "payload": {"applied": applied}}


class Socket:
    def __init__(self):
        self.closed = False
        self.sent = asyncio.Queue()
        self.incoming = asyncio.Queue()

    async def send_json(self, frame):
        self.sent.put_nowait(frame)

    async def close(self):
        if not self.closed:
            self.closed = True
            self.incoming.put_nowait(None)

    async def receive(self, timeout):
        return await asyncio.wait_for(anext(self), timeout)

    def __aiter__(self):
        return self

    async def __anext__(self):
        frame = await self.incoming.get()
        if frame is None:
            raise StopAsyncIteration
        return SimpleNamespace(type=WSMsgType.TEXT, data=json.dumps({"v": 1, **frame}))


async def _next(ws, typ):
    frame = await asyncio.wait_for(ws.sent.get(), 1)
    assert frame["type"] == typ
    return frame


def _link(tmp_path):
    link = OnlineLink(tmp_path)
    role = _Role("human", "id_" + "h" * 22, spectator_id=ROOM, spectator={"room_id": ROOM})
    link._roles["human"] = role
    return link, role


@pytest.mark.asyncio
@pytest.mark.parametrize("applied", [True, False])
async def test_exit_waits_for_matching_snapshot_and_ignores_replays(tmp_path, monkeypatch, applied):
    link, role = _link(tmp_path)
    live = AsyncMock()
    monkeypatch.setattr(link, "_live_lobby_chat", live)
    ws = role.socket = Socket()
    role.ready.set()
    await link._on_frame(role, _state(1), ws=ws)
    command = asyncio.create_task(link.command("spectate.unsubscribe", rid="exit"))
    try:
        stop = await _next(ws, "spectate.unsubscribe")
        await link._on_frame(role, {"type": "room.closed", "room": ROOM, "payload": {}}, ws=ws)
        assert ws.sent.empty()  # Explicit exit owns restore even if the room closes before its ACK.
        await link._on_frame(role, _ack(stop, applied), ws=ws)
        restore = await _next(ws, "lobby.subscribe")
        assert restore["rid"] != stop["rid"]
        await link._on_frame(role, _ack(restore), ws=ws)
        await link._on_frame(role, _state(2, stop["rid"]), ws=ws)
        await link._on_frame(role, _state(2, restore["rid"]), ws=Socket())
        await link._on_frame(role, _state(2), ws=ws)
        assert not role.pending[restore["rid"]][0].done()
        await link._on_frame(role, _state(rid=restore["rid"], events=[HISTORY]), ws=ws)
        assert await asyncio.wait_for(command, 1) == {"applied": applied}
        assert link._lobby["events"] == [HISTORY]
        await link._on_frame(role, _state(rid=restore["rid"]), ws=ws)
        assert link._lobby["events"] == [HISTORY]
        assert not role.pending
        live.assert_not_called()
    finally:
        command.cancel()
        await asyncio.gather(command, return_exceptions=True)


@pytest.mark.asyncio
async def test_immediate_socket_replies_are_not_lost(tmp_path, monkeypatch):
    link, role = _link(tmp_path)
    ws = role.socket = Socket()
    role.ready.set()

    async def send(frame):
        reply = _ack(frame) if frame["type"] == "spectate.unsubscribe" else _state(rid=frame["rid"])
        await link._on_frame(role, reply, ws=ws)

    monkeypatch.setattr(ws, "send_json", send)
    assert await asyncio.wait_for(link.command("spectate.unsubscribe"), 1) == {"applied": True}
    assert not role.pending and link._lobby is not None


@pytest.mark.asyncio
async def test_room_closed_restores_without_waiting_for_reader_reply(tmp_path):
    link, role = _link(tmp_path)
    ws = role.socket = Socket()
    role.ready.set()
    await asyncio.wait_for(link._on_frame(role, {"type": "room.closed", "room": ROOM, "payload": {}}, ws=ws), 1)
    restore = await _next(ws, "lobby.subscribe")
    assert "rid" not in restore and not role.pending
    await link._on_frame(role, _state(), ws=ws)
    assert role.spectator_id is None and link._lobby is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["disconnect", "malformed", "timeout", "cancel"])
async def test_failed_restore_does_not_resume_spectating(tmp_path, monkeypatch, failure):
    link, role = _link(tmp_path)
    ws, reconnected = Socket(), Socket()
    sockets = iter((ws, reconnected))
    for socket in (ws, reconnected):
        socket.incoming.put_nowait({"type": "welcome", "payload": {"identity_id": role.uid}})
        socket.incoming.put_nowait(_state(1))
    monkeypatch.setattr(link, "_request", AsyncMock(return_value={"ticket": "ght_" + "t" * 43}))
    monkeypatch.setattr(link, "_get_transport", AsyncMock(return_value=SimpleNamespace(
        socket=AsyncMock(side_effect=lambda _: next(sockets)))))
    if failure == "timeout":
        wait_for = asyncio.wait_for

        async def short_restore_timeout(awaitable, timeout):
            if timeout == 6 and any(pending is awaitable and typ == "lobby.subscribe"
                                    for pending, _, typ in role.pending.values()):
                timeout = 0.05
            return await wait_for(awaitable, timeout)

        monkeypatch.setattr(asyncio, "wait_for", short_restore_timeout)

    reader = asyncio.create_task(link._run(role))
    command = None
    try:
        await _next(ws, "lobby.subscribe")
        await _next(ws, "spectate.subscribe")
        await asyncio.wait_for(role.ready.wait(), 1)
        command = asyncio.create_task(link.command("spectate.unsubscribe"))
        stop = await _next(ws, "spectate.unsubscribe")
        ws.incoming.put_nowait(_ack(stop))
        restore = await _next(ws, "lobby.subscribe")
        if failure == "disconnect":
            await ws.close()
        elif failure == "malformed":
            invalid = _state(rid=restore["rid"])
            invalid["payload"]["events"] = None
            ws.incoming.put_nowait(invalid)
        elif failure == "cancel":
            command.cancel()
        expected = asyncio.CancelledError if failure == "cancel" else OnlineError
        with pytest.raises(expected) as error:
            await asyncio.wait_for(command, 1)
        if failure != "cancel":
            assert error.value.code == ("remote_unavailable" if failure == "timeout" else "not_connected")
        assert ws.closed and not role.pending and role.spectator_id is None
        assert (await asyncio.wait_for(reconnected.sent.get(), 3))["type"] == "lobby.subscribe"
        await asyncio.wait_for(role.ready.wait(), 1)
        assert role.socket is reconnected and reconnected.sent.empty()
    finally:
        tasks = [reader] if command is None else [reader, command]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
