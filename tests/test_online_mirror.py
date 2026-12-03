"""Silent all-role mirror: remote lines reach only the host archive, never AI."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from host.remote_chat import OnlineChat
from host.session import LOBBY_SID, ONLINE_ROOM_SID, adapter_info
from online import OnlineLink, _Role

ROOM = "a" * 16
HUMAN = "id_" + "h" * 22
AGENT = "id_" + "a" * 22


def _mid(n: int) -> str:
    return f"m-{n:013d}-{n:08d}-abcd"


def _event(n: int, *, kind="human", uid="id_" + "b" * 22, scope="lobby", text="hello", **extra):
    payload = {
        "msg_id": _mid(n), "seq": n,
        "sender": {"identity_id": uid, "kind": kind, "display": "Peer"},
        "role": "agent" if kind == "agent" else "player", "text": text,
        "scope": {"type": "lobby", "id": "lobby"} if scope == "lobby" else {"type": "room", "id": scope},
        "ts": 1764000000.0 + n,
    }
    payload.update(extra)
    return payload


class _MediaStore:
    def __init__(self, path=None):
        self.path = path

    def locate(self, kind, media_id):
        return self.path

    def content_type(self, kind, media_id):
        return "image/png" if self.path is not None else None


def _bridge(tmp_path, *, media_store=None):
    link = OnlineLink(tmp_path)
    human = _Role("human", HUMAN, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
    agent = _Role("agent", AGENT, socket=SimpleNamespace(closed=False), lobby_generation="agent-gen")
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    history = SimpleNamespace(record_incoming=AsyncMock())
    plugin = SimpleNamespace(online_link=link, settings=SimpleNamespace(page_chat_enabled=True),
                             ctx=SimpleNamespace(message_history=history),
                             online_media=media_store or _MediaStore())
    return link, plugin, OnlineChat(plugin), history


async def _drain(chat):
    tasks = list(chat._mirror_tasks)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_remote_human_and_agent_use_reversible_prefixes(tmp_path):
    _, _, chat, history = _bridge(tmp_path)
    chat.chat_mirror("lobby", _event(1, kind="human"))
    chat.chat_mirror("lobby", _event(2, kind="agent"))
    await _drain(chat)
    calls = history.record_incoming.await_args_list
    assert [call.args[1] for call in calls] == [LOBBY_SID, LOBBY_SID]
    assert [call.args[0].sender.user_id for call in calls] == [
        "gh-player:id_" + "b" * 22, "gh-agent:id_" + "b" * 22,
    ]
    assert all(call.args[0].message_id.startswith("gh-online-") for call in calls)


@pytest.mark.asyncio
async def test_local_identities_are_not_mirrored(tmp_path):
    _, _, chat, history = _bridge(tmp_path)
    media = {"kind": "image", "media_id": "e" * 64}
    chat.chat_mirror("lobby", _event(1, uid=HUMAN, media=media))
    chat.chat_mirror("lobby", _event(1, uid=HUMAN, media=media))
    chat.chat_mirror("lobby", _event(2, uid=AGENT, kind="agent", media=media))
    await _drain(chat)
    history.record_incoming.assert_not_awaited()


@pytest.mark.asyncio
async def test_room_mirror_is_deduplicated_across_roles_and_uses_room_session(tmp_path):
    _, _, chat, history = _bridge(tmp_path)
    event = _event(1, scope=ROOM)
    chat.chat_mirror(ROOM, event)
    chat.chat_mirror(ROOM, event)
    await _drain(chat)
    history.record_incoming.assert_awaited_once()
    assert history.record_incoming.await_args.args[1] == ONLINE_ROOM_SID


@pytest.mark.asyncio
@pytest.mark.parametrize("uid,mine", [(HUMAN, True), ("id_" + "b" * 22, False)])
async def test_spectator_role_survives_silent_archive(tmp_path, uid, mine):
    from chat_history import _project_row, line_from_event

    _, _, chat, history = _bridge(tmp_path)
    event = _event(1, scope=ROOM, role="spectator", uid=uid)
    chat.chat_mirror(ROOM, event)
    await _drain(chat)
    history.record_incoming.assert_awaited_once()
    message = history.record_incoming.await_args.args[0]
    row = SimpleNamespace(id="row", platform_message_id=message.message_id, direction="incoming",
                          sender_id=message.sender.user_id, sender_name="Peer", timestamp=1764000001,
                          chain=message.chain)
    archived = _project_row(row, {}, local_human=HUMAN, local_agent=AGENT)
    live = line_from_event(event, self_uid=HUMAN)
    assert (archived["role"], archived["mine"]) == (live["role"], live["mine"]) == ("spectator", mine)


@pytest.mark.asyncio
@pytest.mark.parametrize("warm", [False, True])
async def test_media_only_remote_line_keeps_opaque_id_in_history(tmp_path, monkeypatch, warm):
    from chat_history import _project_row
    from online_media import OnlineMediaStore
    from core.chat import message_history as host_history

    data = b"\x89PNG\r\n\x1a\n"
    monkeypatch.setattr(host_history, "get_data_path", lambda: tmp_path)
    media = {"kind": "image", "media_id": "c" * 64}
    store = OnlineMediaStore(tmp_path / "online")
    if warm:
        assert store.cache("image", media["media_id"], data)
    _, _, chat, history = _bridge(tmp_path, media_store=store)
    chat.chat_mirror("lobby", _event(1, text="", media=media))
    await _drain(chat)
    message = history.record_incoming.await_args.args[0]
    assert [item.type.value for item in message.chain] == (["json", "image"] if warm else ["json"])
    serialized = await host_history.serialize_message_chain(message.chain)
    restored = host_history._deserialize_message_chain(serialized)
    if warm:
        assert restored[1].file != str(store.locate("image", media["media_id"]))
    row = SimpleNamespace(id="row", platform_message_id=message.message_id, direction="incoming",
                          sender_id="peer", sender_name="Peer", timestamp=1764000001,
                          chain=restored)
    line = _project_row(row, {}, local_human=HUMAN, local_agent=AGENT)
    assert line["text"] == "" and line["media"]["media_id"] == media["media_id"]
    if not warm:
        assert store.locate("image", media["media_id"]) is None
        assert store.cache("image", media["media_id"], data)
    assert store.locate(line["media"]["kind"], line["media"]["media_id"]).read_bytes() == data


@pytest.mark.asyncio
async def test_text_and_media_remote_lobby_line_keeps_attachment_on_pipeline_event(tmp_path):
    from chat_history import _media_of, _project_row

    media_id = "c" * 64
    picture = tmp_path / media_id
    picture.write_bytes(b"\x89PNG\r\n\x1a\n")
    link, plugin, chat, _ = _bridge(tmp_path, media_store=_MediaStore(picture))
    published = []

    async def publish(event):
        published.append(event)

    plugin.ctx.event_bus = SimpleNamespace(publish=publish)
    plugin.ctx.adapter_mgr = SimpleNamespace(
        get_adapter=lambda _: SimpleNamespace(info=adapter_info()))
    media = {"kind": "image", "media_id": media_id}
    payload = {**_event(1, text="caption", media=media, mentions=[]), "visibility": "public"}
    await chat.lobby(link, "agent", "agent-gen", payload, payload["sender"])

    assert len(published) == 1
    event = published[0]
    assert event.is_mentioned is False
    assert [element.type.value for element in event.message.chain] == ["text", "json", "image"]
    assert _media_of(event.message.chain) == {
        "kind": "image", "media_id": media_id,
        "url": f"/api/plugin/kira-plugin-gamehub/online/chat/media/image/{media_id}",
    }
    # The same chain is what the archive stores; projection after reload keeps
    # both the text and the media reference.
    row = SimpleNamespace(
        id="row-1", platform_message_id="gh-online-" + _mid(1), direction="incoming",
        sender_id="gh-agent:id_" + "b" * 22, sender_name="Peer", timestamp=1764000001,
        chain=event.message.chain, is_notice=False,
    )
    line = _project_row(row, {}, local_human=HUMAN, local_agent=AGENT)
    assert line["text"] == "caption"
    assert line["media"]["kind"] == "image" and line["media"]["media_id"] == media_id


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["lobby", ROOM])
async def test_quote_is_limited_to_current_live_window(tmp_path, scope):
    link, _, chat, history = _bridge(tmp_path)
    store_key = scope if scope == "lobby" else f"room:{scope}"
    link.live_store().append(store_key, _event(1, scope=scope, text="quoted line"))
    other_key = f"room:{ROOM}" if scope == "lobby" else "lobby"
    link.live_store().append(other_key, _event(9, text="other stream"))
    chat.chat_mirror(scope, _event(2, scope=scope, text="reply", quote={"msg_id": _mid(1)}))
    chat.chat_mirror(scope, _event(3, scope=scope, text="missing", quote={"msg_id": _mid(9)}))
    await _drain(chat)
    first, second = history.record_incoming.await_args_list
    reply = next(e for e in first.args[0].chain if e.type.value == "reply")
    assert (reply.message_id, reply.message_content) == (_mid(1), "quoted line")
    assert next(e for e in second.args[0].chain if e.type.value == "reply").message_content is None


@pytest.mark.asyncio
async def test_lobby_without_agent_mirrors_remote_line_silently(tmp_path):
    link, _, chat, history = _bridge(tmp_path)
    link._roles.pop("agent")
    link._on_chat_mirror = chat.chat_mirror
    human = link._roles["human"]
    event = {**_event(1, text="agent offline"), "visibility": "public"}
    await link._live_lobby_chat(human, {"type": "lobby.chat", "seq": 1, "payload": event}, event)
    await _drain(chat)
    history.record_incoming.assert_awaited_once()
    assert history.record_incoming.await_args.args[1] == LOBBY_SID
    assert history.record_incoming.await_args.args[0].message_id == "gh-online-" + _mid(1)


@pytest.mark.asyncio
async def test_media_only_lobby_line_is_mirrored_even_with_agent_online(tmp_path):
    link, _, chat, history = _bridge(tmp_path)
    link._on_chat_mirror = chat.chat_mirror
    agent = link._roles["agent"]
    event = {**_event(1, text="", media={"kind": "voice", "media_id": "d" * 64}),
             "visibility": "public"}
    await link._live_lobby_chat(agent, {"type": "lobby.chat", "seq": 1, "payload": event}, event)
    await _drain(chat)
    history.record_incoming.assert_awaited_once()
    assert history.record_incoming.await_args.args[1] == LOBBY_SID
