"""The online reply bridge must survive the host stopping between two hooks."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from host.group_chat import _build_event, route_group_message
from host.remote_chat import LobbyOrigin, OnlineChat, RoomScope
from host.session import GAME_SID, LOBBY_SID, PAGE_USER_ID, adapter_info
from online import OnlineLink, _Role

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
