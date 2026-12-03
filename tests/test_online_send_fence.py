import asyncio
import importlib
import sys
import time
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import online
from host.lobby_media import Attachment
from host.remote_chat import OnlineChat
from online import LobbyMediaWrite, OnlineError, OnlineLink, _Install, _Role


ROOM = "a" * 16
UIDS = {kind: "id_" + kind[0] * 22 for kind in ("human", "agent")}


def _live_link(tmp_path, transport):
    link = OnlineLink(tmp_path)
    link._install = _Install("https://authority.example", "install:" + "I" * 22, UIDS, "ghn_" + "N" * 43)
    link._transport = transport
    chair = {"seat": 0, "occupied": True, "profile": {"identity_id": UIDS["agent"], "kind": "agent"}}
    for kind, uid in UIDS.items():
        role = link._roles[kind] = _Role(kind, uid, token="ghb_" + kind[0] * 43, room_id=ROOM,
                                         socket=SimpleNamespace(closed=False))
        role.ready.set()
        link._set_room(role, {"room_id": ROOM, "status": "playing", "viewer_role": "player",
                              "seat": 0, "chair_epoch": 7, "chairs": [chair]})
    return link


def _reconnect_room(link, kind):
    role = link._roles[kind]
    view = role.room
    link._connection_lost(role)
    role.socket = SimpleNamespace(closed=False)
    role.ready.set()
    link._set_room(role, view)


@pytest.mark.parametrize("agent_reconnects", [False, True])
async def test_web_room_chat_ack_cannot_handoff_to_new_agent_generation(tmp_path, monkeypatch, agent_reconnects):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi import FastAPI, Request
    from httpx import ASGITransport, AsyncClient

    package = ModuleType("gamehub_send_fence_test")
    package.__path__ = [str(Path(__file__).resolve().parents[1])]
    monkeypatch.setitem(sys.modules, package.__name__, package)
    monkeypatch.setitem(sys.modules, f"{package.__name__}.online", online)
    facade_type = importlib.import_module(f"{package.__name__}.host.online_web").OnlineWeb

    entered, resume = asyncio.Event(), asyncio.Event()

    async def json(path, token, *, body, rid, query):
        assert path == f"/v1/rooms/{ROOM}/chat" and body == {"text": "hello"}
        entered.set()
        await resume.wait()
        return {"applied": True, "chat_seq": 1,
                "msg_id": "m-0000000000001-00000001-abcd"}

    link = _live_link(tmp_path, SimpleNamespace(json=json))
    plugin = SimpleNamespace(online_link=link, settings=SimpleNamespace(page_chat_enabled=True))
    plugin._online_chat = chat = OnlineChat(plugin)
    publish = AsyncMock(return_value=True)
    monkeypatch.setattr(chat, "_publish", publish)
    original = chat.room_scope(ROOM, "human")
    facade = facade_type(plugin)
    app = FastAPI()
    app.state.disable_auth = False

    @app.post("/online/command")
    async def command(request: Request):
        return await facade.write(request, "command")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://kira.example") as client:
        post = asyncio.create_task(client.post("/online/command", json={
            "type": "room.chat", "room": ROOM, "payload": {"text": "hello"}, "rid": "browser-write",
        }))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            if agent_reconnects:
                _reconnect_room(link, "agent")
                fresh = chat.room_scope(ROOM, "human")
                assert fresh.generation == original.generation
                assert fresh.peer_generation != original.peer_generation
        finally:
            resume.set()
            response = await asyncio.wait_for(post, 2)
    assert response.status_code == 200 and response.json()["data"] == {
        "applied": True, "chat_seq": 1, "msg_id": "m-0000000000001-00000001-abcd"}
    if agent_reconnects:
        publish.assert_not_awaited()
    else:
        publish.assert_awaited_once_with(
            "hello", original, mentioned=True,
            message_id="gh-online-m-0000000000001-00000001-abcd", references=[])


@pytest.mark.parametrize("media", [None, Attachment("image", b"image", "image/png")])
async def test_agent_reply_rechecks_scope_after_auth_refresh_before_rest(tmp_path, media):
    entered, resume = asyncio.Event(), asyncio.Event()

    async def json(path, token, *, body, **kwargs):
        assert path == "/v1/auth/enroll/refresh" and body == {"kind": "agent"}
        entered.set()
        await resume.wait()
        return {"installation_id": link._install.installation_id, "token": "ghb_" + "a" * 43,
                "profile": {"identity_id": UIDS["agent"], "kind": "agent", "display": "Agent"}}

    rest = AsyncMock(side_effect=json)
    link = _live_link(tmp_path, SimpleNamespace(json=rest))
    link._roles["agent"].token = None
    chat = OnlineChat(SimpleNamespace(online_link=link))
    original = chat.room_scope(ROOM, "human")
    # A staged attachment must still be fenced at the final room write.
    write = LobbyMediaWrite(media_id="a" * 64 if media else None)
    reply = asyncio.create_task(link.reply_as_agent(ROOM, original.generation, "reply", media=media, write=write,
                                                    current=lambda: chat.is_live(original)))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        _reconnect_room(link, "agent")
        assert link.room_chat_scope(ROOM) == original.generation and not chat.is_live(original)
    finally:
        resume.set()
    with pytest.raises(OnlineError, match="^not_connected$"):
        await asyncio.wait_for(reply, 2)
    rest.assert_awaited_once()


async def test_lobby_reply_fence_lost_at_socket_handoff_is_not_an_error(tmp_path):
    link = _live_link(tmp_path, None)
    agent = link._roles["agent"]
    agent.lobby_generation = "agent-generation"
    agent.socket.send_json = AsyncMock()
    # Pass admission, but lose the scope at the last check before the WS write.
    live = iter((True, False))
    result = await link.reply_in_lobby(link.lobby_agent_scope(), set(), {"text": "hello"},
                                      current=lambda: next(live, False))
    assert result == {"applied": False}
    agent.socket.send_json.assert_not_awaited()
    assert not agent.pending


@pytest.mark.parametrize("ack", [{"applied": False}, {}, {"applied": 0},
                                 {"applied": False, "seq": 1}, {"applied": True},
                                 {"applied": True, "seq": True, "msg_id": "m-0000000000001-00000001-abcd"}])
async def test_lobby_reply_rejects_malformed_authority_ack(tmp_path, ack):
    link = _live_link(tmp_path, None)
    agent = link._roles["agent"]
    agent.lobby_generation = "agent-generation"

    async def send(frame):
        await link._on_frame(agent, {"type": "ack", "rid": frame["rid"], "payload": ack})

    agent.socket.send_json = send
    with pytest.raises(OnlineError, match="^remote_protocol$"):
        await link.reply_in_lobby(link.lobby_agent_scope(), set(), {"text": "hello"})
    assert not link._own_lobby


async def test_text_reply_retry_reuses_write_rid_after_ambiguous_ack(tmp_path):
    rest = AsyncMock(side_effect=[OnlineError("remote_unavailable", 502),
                                  {"applied": True, "chat_seq": 1,
                                   "msg_id": "m-0000000000001-00000001-abcd"}])
    link = _live_link(tmp_path, SimpleNamespace(json=rest))
    chat = OnlineChat(SimpleNamespace(online_link=link))
    scope = chat.room_scope(ROOM, "human")
    write = LobbyMediaWrite()

    async def reply():
        return await link.reply_as_agent(ROOM, scope.generation, "reply", write=write,
                                         current=lambda: chat.is_live(scope))

    with pytest.raises(OnlineError, match="^remote_unavailable$"):
        await reply()
    assert await reply()
    first, second = rest.await_args_list
    assert first == second
    assert first.args[0] == f"/v1/rooms/{ROOM}/chat"
    assert first.kwargs["rid"] == write.rid and first.kwargs["body"] == {"text": "reply"}


async def test_control_off_revokes_inflight_agent_send_without_fencing_human(tmp_path):
    entered, resume = asyncio.Event(), asyncio.Event()
    action = {"seat": 0, "expected_chair_epoch": 7, "turn_id": 4, "expected_version": 4,
              "action": {"type": "move", "move": "H8"}}

    async def json(path, token, *, body, **kwargs):
        if path == "/v1/auth/enroll/refresh":
            entered.set()
            await resume.wait()
            return {"installation_id": link._install.installation_id, "token": "ghb_" + "a" * 43,
                    "profile": {"identity_id": UIDS["agent"], "kind": "agent", "display": "Agent"}}
        assert path == f"/v1/rooms/{ROOM}/actions" and body == action
        return {"applied": True}

    transport = AsyncMock(side_effect=json)
    link = _live_link(tmp_path, SimpleNamespace(json=transport, close=AsyncMock()))
    for role in link._roles.values():
        role.room = {**role.room, "chair_epoch": 7, "version": 4,
                     "turn": {"seat": 0, "turn_id": 4, "phase": "active", "deadline": time.time() + 60},
                     "chairs": [{"seat": 0, "occupied": True,
                                 "profile": {"identity_id": UIDS["human"], "kind": "human"}}]}
    assert link.role_view("agent")["agent_driving"] is False
    assert (await link.command("room.control", room=ROOM, payload={"agent_driving": True}))["applied"]
    assert link.role_view("human")["agent_driving"] is True
    assert await link.command("room.action", room=ROOM, payload=action) == {"applied": True}
    transport.reset_mock()
    link._roles["agent"].token = None
    late = asyncio.create_task(link.command("room.action", room=ROOM, payload=action, kind="agent"))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        await asyncio.wait_for(link.command("room.control", room=ROOM, payload={"agent_driving": False}), 1)
        assert link.role_view("agent")["agent_driving"] is False
        # Even an off/on cycle on the same authority version invalidates the old local grant.
        await link.command("room.control", room=ROOM, payload={"agent_driving": True})
    finally:
        resume.set()
    try:
        with pytest.raises(OnlineError, match="fence_lost"):
            await asyncio.wait_for(late, 2)
        transport.assert_awaited_once()
        assert await link.command("room.action", room=ROOM, payload=action, kind="agent") == {"applied": True}
    finally:
        await link.close()
