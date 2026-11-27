"""The online reply bridge must survive the host stopping between two hooks."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from host.group_chat import _build_event, route_group_message
from host.remote_chat import LobbyOrigin, OnlineChat, RoomScope
from host.session import GAME_SID, LOBBY_SID, PAGE_USER_ID, adapter_info
from online import OnlineLink, _LOBBY_REFERENCES, _Role

_ROOM = "a" * 16


class _Message:
    def __init__(self, scope: RoomScope) -> None:
        self.extra = {"gamehub_online_chat": scope}


class _Batch:
    sid = GAME_SID

    def __init__(self, scope: RoomScope) -> None:
        self.messages = [_Message(scope)]


class _Plugin:
    def __init__(self, link) -> None:
        self.online_link = link
        self.settings = SimpleNamespace(page_chat_enabled=True)


class _Link:
    def __init__(self) -> None:
        self.sent: list[tuple[str, str, str]] = []

    def safe_chat_text(self, text: str) -> bool:
        return True

    async def reply_as_agent(self, room: str, generation: str, text: str) -> None:
        self.sent.append((room, generation, text))


def _reply(text: str):
    from core.chat.message_elements import Text

    return SimpleNamespace(message_list=[Text(text)])


@pytest.mark.asyncio
async def test_delivered_sends_reply_through_current_link(monkeypatch):
    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)

    await chat.delivered(_Batch(RoomScope(_ROOM, "gen")), _reply("hello"))

    assert link.sent == [(_ROOM, "gen", "hello")]


@pytest.mark.asyncio
async def test_delivered_does_not_dereference_link_cleared_by_teardown(monkeypatch):
    chat = OnlineChat(_Plugin(None))
    # The live check ran before the host cleared ``online_link``.
    monkeypatch.setattr(chat, "is_live", lambda scope: True)

    await chat.delivered(_Batch(RoomScope(_ROOM, "gen")), _reply("hello"))


@pytest.mark.asyncio
async def test_scoped_room_chat_flushes_only_current_nonself_player(tmp_path):
    link = OnlineLink(tmp_path)
    human = _Role("human", PAGE_USER_ID, room_id=_ROOM, socket=SimpleNamespace(closed=False))
    human.ready.set()
    link._roles["human"] = human
    link._set_room(human, {"room_id": _ROOM, "status": "playing"})
    old = RoomScope(_ROOM, link.room_chat_scope(_ROOM))
    plugin = _Plugin(link)
    plugin._online_chat = OnlineChat(plugin)
    plugin.ctx = SimpleNamespace(adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())))

    def event(role="player", uid=PAGE_USER_ID, *, is_notice=False):
        message = _build_event(plugin, uid, "Sender", "room chat", role=role, is_notice=is_notice)
        message.extra["gamehub_online_chat"] = old
        return message

    current = event()
    await route_group_message(plugin, current)
    assert current.process_strategy == "flush"
    for rejected in (event("agent"), event("spectator"), event(uid="gamehub-ai"), event(is_notice=True)):
        await route_group_message(plugin, rejected)
        assert rejected.process_strategy == "discard"

    link._set_room(human, {"room_id": _ROOM, "status": "settled"})
    terminal = event()
    await route_group_message(plugin, terminal)
    assert terminal.process_strategy == "discard"

    human.room_id = "b" * 16
    link._set_room(human, {"room_id": human.room_id, "status": "playing"})
    changed = event()
    await route_group_message(plugin, changed)
    assert changed.process_strategy == "discard"


_AGENT = ("id_" + "a" * 22, "agent-gen")


def _lobby_bridge():
    link = SimpleNamespace(lobby_agent_scope=lambda: _AGENT, lobby_ingress_live=lambda *_: True,
                           safe_chat_text=lambda _: True, reply_in_lobby=AsyncMock(return_value=True))
    plugin = _Plugin(link)
    plugin.ctx = SimpleNamespace(event_bus=SimpleNamespace(publish=AsyncMock()))
    return plugin, OnlineChat(plugin), link


def _lobby_batch(scope=_AGENT, *, event_id="batch"):
    origin = LobbyOrigin(("human", "human-gen"), scope, 1, "m-" + "a" * 16)
    event = SimpleNamespace(extra={"gamehub_lobby_chat": origin}, stop=Mock())
    return SimpleNamespace(sid=LOBBY_SID, event_id=event_id, messages=[event]), event


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["disabled", "spectating", "stale-generation", "previously-offline"])
async def test_lobby_fences_unusable_origin(case, tmp_path):
    plugin, chat, link = _lobby_bridge()
    scope = None if case == "previously-offline" else _AGENT
    batch, event = _lobby_batch(scope)
    if case == "disabled":
        plugin.settings.page_chat_enabled = False
        await chat.lobby(link, "human", "human-gen", {"text": "not published", "mentions": [{"identity_id": _AGENT[0]}]}, {})
        plugin.ctx.event_bus.publish.assert_not_awaited()
    elif case in ("spectating", "stale-generation"):
        transport = OnlineLink(tmp_path)
        role = _Role("human", PAGE_USER_ID, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
        role.ready.set()
        transport._roles["human"] = role
        if case == "spectating":
            role.spectator_id = _ROOM
        else:
            role.lobby_generation = "different-generation"
        link.lobby_ingress_live = transport.lobby_ingress_live

    chat.fence_lobby_event(event)
    event.stop.assert_called_once()
    await chat.delivered(batch, _reply("must not send"))
    link.reply_in_lobby.assert_not_awaited()


@pytest.mark.asyncio
async def test_lobby_delivery_requires_event_id_and_records_only_success():
    _, chat, link = _lobby_bridge()
    action = _reply("try again")
    missing, _ = _lobby_batch(event_id=None)
    await chat.delivered(missing, action)
    link.reply_in_lobby.assert_not_awaited()

    batch, _ = _lobby_batch()
    link.reply_in_lobby.side_effect = [False, True]  # Final live check failed, then a valid retry applied.
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)
    assert link.reply_in_lobby.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("at,quote", [(True, False), (False, True), (True, True)])
async def test_lobby_publishes_each_consecutive_agent_mention(at, quote):
    plugin, chat, link = _lobby_bridge()
    link.lobby_reference = lambda _msg_id, *, own: 1 if own else None
    plugin.ctx.adapter_mgr = SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info()))
    sender = {"identity_id": "id_" + "b" * 22, "kind": "agent", "display": "Remote AI"}
    for seq in range(2, 14):
        payload = {"text": "hello", "seq": seq, "msg_id": f"m-{seq:016d}",
                   "mentions": [{"identity_id": _AGENT[0]}] if at else [],
                   "quote": {"seq": 1, "msg_id": "m-" + "1" * 16, "excerpt": "agent reply"} if quote else None}
        await chat.lobby(link, "agent", _AGENT[1], payload, sender)
        assert plugin.ctx.event_bus.publish.await_count == seq - 1
        event = plugin.ctx.event_bus.publish.await_args.args[0]
        assert event.is_mentioned and event.message.message_id == payload["msg_id"]


@pytest.mark.asyncio
async def test_quote_only_wakes_for_own_live_human_reader_reference(tmp_path):
    link = OnlineLink(tmp_path)
    human, agent = (_Role(kind, uid, socket=SimpleNamespace(closed=False)) for kind, uid in
                    [("human", "id_" + "h" * 22), ("agent", _AGENT[0])])
    link._roles.update(human=human, agent=agent)
    plugin = _Plugin(link)
    publish = AsyncMock()
    plugin.ctx = SimpleNamespace(event_bus=SimpleNamespace(publish=publish),
                                 adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())))
    link._on_lobby_chat = OnlineChat(plugin).lobby

    def line(seq, *, uid=agent.uid, kind="agent", role="agent", **overrides):
        sender = {"identity_id": uid, "kind": kind, "display": "Player"} if uid is not None else None
        return {"msg_id": f"m-{seq:016d}", "seq": seq, "scope": {"type": "lobby", "id": "lobby"},
                "visibility": "public", "sender": sender, "role": role, "text": "test", "mentions": [], **overrides}

    async def snapshot(reader, seq, events=()):
        await link._on_frame(reader, {"type": "lobby.state", "seq": seq,
                                     "payload": {"seq": seq, "rooms": [], "roster": [], "events": list(events)}})
        reader.ready.set()

    async def live(reader, event, **frame):
        await link._on_frame(reader, {"type": "lobby.chat", "seq": event["seq"], "payload": event, **frame})

    async def quote(seq, original, *, quote_seq=None):
        await live(agent, line(seq, uid="id_" + "r" * 22, kind="human", role="player",
                               quote={"msg_id": original["msg_id"], "seq": original["seq"] if quote_seq is None else quote_seq}))

    history = line(1)
    await snapshot(human, 1, [history])
    await snapshot(agent, 2, [history])
    await live(human, line(2))  # Fresh only on the human stream, but predates the agent generation.
    await quote(3, history)
    await quote(4, line(2))
    rejected = [(line(5, uid=None), {}), (line(6, kind="human", role="player"), {}),
                (line(7, uid="id_" + "b" * 22), {}), (line(8, role="player"), {}),
                (line(9, scope={"type": "room", "id": _ROOM}), {}), (line(10), {"room": _ROOM}),
                (line(11), {"rid": "replay"}), (line(12, visibility="private"), {})]
    for seq, (event, frame) in enumerate(rejected, 13):
        await live(human, event, **frame)
        await quote(seq, event)
    publish.assert_not_awaited()

    own = line(21)
    await live(human, own)
    assert not agent.lobby_sent
    await quote(22, own, quote_seq=20)
    publish.assert_not_awaited()
    await quote(23, own)
    publish.assert_awaited_once()
    assert publish.await_args.args[0].is_mentioned

    final = 23 + _LOBBY_REFERENCES
    for seq in range(24, final + 1):
        await live(human, line(seq))
    assert link.lobby_reference(own["msg_id"], own=True) is None
    last = line(final)
    assert link.lobby_reference(last["msg_id"], own=True) == final
    human.spectator_id = _ROOM
    assert link.lobby_reference(last["msg_id"], own=True) is None
    human.spectator_id = None
    human.socket.closed = True
    assert link.lobby_reference(last["msg_id"], own=True) is None
    human.socket.closed = False
    await snapshot(agent, final, [last])
    assert link.lobby_reference(last["msg_id"], own=True) is None
    fresh = line(final + 1)
    await live(human, fresh)
    assert link.lobby_reference(fresh["msg_id"], own=True) == final + 1
    await snapshot(human, final + 1, [fresh])
    assert link.lobby_reference(fresh["msg_id"], own=True) is None
