"""Live chat WS: hello tail/cursor, incremental chat frames and ping/pong."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from host.online_chat_ws import serve_online_chat_ws
from live_chat import LiveChatStore
from online import OnlineLink, _Role


def _mid(n: int) -> str:
    return f"m-{n:013d}-{n:08d}-abcd"


def _event(n: int, *, scope="lobby") -> dict:
    return {
        "msg_id": _mid(n), "seq": n,
        "sender": {"identity_id": "id_" + "b" * 22, "kind": "human", "display": "Peer"},
        "role": "player", "text": f"line {n}",
        "scope": {"type": "lobby", "id": "lobby"} if scope == "lobby" else {"type": "room", "id": scope},
        "ts": 1764000000.0 + n,
    }


class _WS:
    def __init__(self, params):
        self.query_params = params
        self.sent = []
        self.incoming = asyncio.Queue()
        self.closed = False

    async def send_json(self, payload):
        self.sent.append(payload)

    async def receive_json(self):
        value = await self.incoming.get()
        if value is None:
            raise RuntimeError("closed")
        return value

    async def close(self, code=1000, reason=""):
        self.closed = True


async def _wait_for(predicate, timeout=1.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not met")


def _plugin(store):
    link = SimpleNamespace(local_chat_identity=lambda: "id_" + "h" * 22,
                           live_store=lambda: store)
    return SimpleNamespace(online_link=link, _online_chat_ws_counts={})


@pytest.mark.asyncio
async def test_hello_replays_tail_and_streams_chat_with_ping_pong():
    store = LiveChatStore()
    store.append("lobby", _event(1))
    cursor = store.cursor("lobby")
    ws = _WS({"scope": "lobby", "epoch": cursor.epoch, "offset": "0"})
    task = asyncio.create_task(serve_online_chat_ws(_plugin(store), ws))
    try:
        await _wait_for(lambda: any(frame["type"] == "hello" for frame in ws.sent))
        hello = next(frame for frame in ws.sent if frame["type"] == "hello")
        assert hello["gap"] is False
        assert [line["msg_id"] for line in hello["lines"]] == [_mid(1)]
        store.append("lobby", _event(2))
        await _wait_for(lambda: any(frame["type"] == "chat" for frame in ws.sent))
        chat = next(frame for frame in ws.sent if frame["type"] == "chat")
        assert chat["line"]["msg_id"] == _mid(2)
        ws.incoming.put_nowait({"type": "ping", "t": 7})
        await _wait_for(lambda: any(frame["type"] == "pong" for frame in ws.sent))
        assert next(frame for frame in ws.sent if frame["type"] == "pong")["t"] == 7
    finally:
        ws.incoming.put_nowait(None)
        await asyncio.wait_for(task, 1)
    assert ws.closed is True


@pytest.mark.asyncio
async def test_unknown_epoch_reports_gap_instead_of_fake_history():
    store = LiveChatStore()
    store.append("lobby", _event(1))
    ws = _WS({"scope": "lobby", "epoch": "stale", "offset": "0"})
    task = asyncio.create_task(serve_online_chat_ws(_plugin(store), ws))
    try:
        await _wait_for(lambda: any(frame["type"] == "hello" for frame in ws.sent))
        hello = next(frame for frame in ws.sent if frame["type"] == "hello")
        assert hello["gap"] is True
    finally:
        ws.incoming.put_nowait(None)
        await asyncio.wait_for(task, 1)


@pytest.mark.asyncio
async def test_invalid_scope_is_rejected_before_subscription():
    store = LiveChatStore()
    ws = _WS({"scope": "other"})
    await serve_online_chat_ws(_plugin(store), ws)
    assert ws.sent == [{"type": "error", "code": "invalid_request"}]
    assert ws.closed is True
    assert store.scopes() == []


@pytest.mark.asyncio
async def test_only_associated_room_can_subscribe(tmp_path):
    link = OnlineLink(tmp_path)
    plugin = SimpleNamespace(online_link=link)
    current, watched, stale = "a" * 16, "b" * 16, "c" * 16
    socket = SimpleNamespace(closed=False)
    human = _Role("human", "human", socket=socket, spectator_id=watched, spectator={"room_id": watched})
    agent = _Role("agent", "agent", socket=socket, room_id=current, room={"room_id": current})
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    for n, room in enumerate((current, watched, stale), 1):
        store = link.live_store()
        store.append(f"room:{room}", _event(n, scope=room))
        cursor = store.cursor(f"room:{room}")
        ws = _WS({"scope": "room", "room": room, "epoch": cursor.epoch, "offset": "0"})
        ws.incoming.put_nowait(None)
        await serve_online_chat_ws(plugin, ws)
        if room == stale:
            assert ws.sent == [{"type": "error", "code": "invalid_request"}]
        else:
            assert [line["msg_id"] for line in ws.sent[0]["lines"]] == [_mid(n)]
        assert ws.closed


@pytest.mark.asyncio
async def test_slow_subscriber_gets_recoverable_gap_error():
    store = LiveChatStore(queue_limit=1)

    class SlowHello(_WS):
        async def send_json(self, payload):
            await super().send_json(payload)
            if payload["type"] == "hello":
                store.append("lobby", _event(1))
                store.append("lobby", _event(2))

    ws = SlowHello({"scope": "lobby"})
    await asyncio.wait_for(serve_online_chat_ws(_plugin(store), ws), 1)
    assert ws.sent[-1] == {"type": "error", "code": "gap"}
    assert ws.closed
