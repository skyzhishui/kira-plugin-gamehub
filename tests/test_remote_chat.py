"""The online reply bridge must survive the host stopping between two hooks."""

from __future__ import annotations

import base64
import wave
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from host.group_chat import _build_event, route_group_message
from host.remote_chat import LobbyOrigin, OnlineChat, RoomScope
from host.session import LOBBY_SID, ONLINE_ROOM_GROUP, ONLINE_ROOM_SID, PAGE_USER_ID, adapter_info
from online import OnlineError, OnlineLink, _LOBBY_REFERENCES, _Role

_ROOM = "a" * 16


async def test_external_spectator_broadcast_archives_once_without_triggering(tmp_path):
    plugin = SimpleNamespace(settings=SimpleNamespace(page_chat_enabled=True), ctx=SimpleNamespace(
        db=SimpleNamespace(save_chat_session=AsyncMock()), message_history=SimpleNamespace(record_incoming_safely=AsyncMock()),
        adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())),
        event_bus=SimpleNamespace(publish=AsyncMock())))
    bridge = OnlineChat(plugin)
    link = plugin.online_link = OnlineLink(tmp_path, on_spectator_chat=bridge.spectator)
    event = {"scope": {"type": "room", "id": _ROOM}, "visibility": "room", "seq": 1, "seat": None,
             "msg_id": "spectator-line", "role": "spectator", "text": "观众留言",
             "sender": {"identity_id": "id_" + "s" * 22, "display": "Guest", "kind": "human"}}
    for kind in ("human", "agent"):
        role = link._roles[kind] = _Role(kind, "id_" + kind[0] * 22, room_id=_ROOM)
        link._set_room(role, {"room_id": _ROOM, "status": "playing"})
        await link._on_frame(role, {"type": "room.chat", "room": _ROOM, "payload": event})
        assert role.room["chat"]["events"] == [event]
    archived = plugin.ctx.message_history.record_incoming_safely
    archived.assert_awaited_once()
    message, sid, _ = archived.await_args.args
    assert message.sender.nickname == "Guest" and message.message_id == "spectator-line"
    assert sid == ONLINE_ROOM_SID and not message.is_mentioned and not message.is_notice
    plugin.ctx.event_bus.publish.assert_not_awaited()


class _Message:
    def __init__(self, scope: RoomScope) -> None:
        self.extra = {"gamehub_online_chat": scope}


class _Batch:
    sid = ONLINE_ROOM_SID

    def __init__(self, scope: RoomScope) -> None:
        self.messages = [_Message(scope)]


class _Plugin:
    def __init__(self, link) -> None:
        self.online_link = link
        self.settings = SimpleNamespace(page_chat_enabled=True)


class _Link:
    def __init__(self) -> None:
        self.sent: list[tuple[str, str, str]] = []
        self.media: list[object] = []
        self.writes: list[object] = []
        self.current: list[object] = []

    def safe_chat_text(self, text: str) -> bool:
        return True

    async def reply_as_agent(self, room: str, generation: str, text: str, *, media=None, write=None,
                             current=None) -> bool:
        self.sent.append((room, generation, text))
        self.media.append(media)
        self.writes.append(write)
        self.current.append(current)
        return True


def _reply(text: str):
    from core.chat.message_elements import Text

    return SimpleNamespace(message_list=[Text(text)])


def _png(color="red"):
    from PIL import Image

    buffer = BytesIO()
    Image.new("RGB", (4, 4), color).save(buffer, "PNG")
    return buffer.getvalue()


def _animated_image(fmt):
    from PIL import Image

    buffer = BytesIO()
    with Image.new("RGB", (4, 4), "red") as first, Image.new("RGB", (4, 4), "blue") as second:
        first.save(buffer, fmt, save_all=True, append_images=[second], duration=100, loop=0)
    return buffer.getvalue()


def _wav():
    buffer = BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        output.writeframes(bytes(1600))
    return buffer.getvalue()


def _opus():
    def page(seq, flags, packet):
        raw = bytearray(b"OggS\0" + bytes([flags]) + bytes(8) + b"test" + seq.to_bytes(4, "little")
                        + bytes(4) + bytes([1, len(packet)]) + packet)
        crc = 0
        for byte in raw:
            crc ^= byte << 24
            for _ in range(8):
                crc = ((crc << 1) ^ (0x04c11db7 if crc & 0x80000000 else 0)) & 0xffffffff
        raw[22:26] = crc.to_bytes(4, "little")
        return raw

    return bytes(page(0, 2, b"OpusHead\x01\x01" + bytes(9)) + page(1, 0, b"OpusTags" + bytes(8))
                 + page(2, 4, b"\xf8\xff\xfe"))


@pytest.mark.parametrize("mime", ["image/jpeg", "image/webp", "audio/mpeg", "audio/ogg"])
def test_lobby_attachment_validation_uses_bytes_not_declared_mime(mime):
    from PIL import Image as PillowImage
    from core.chat.message_elements import Image, Record
    from host.lobby_media import LobbyMediaError, attachment

    if mime.startswith("image/"):
        buffer = BytesIO()
        PillowImage.new("RGB", (4, 4), "blue").save(buffer, mime.split("/")[1])
        data, element = buffer.getvalue(), Image
    else:
        frame = b"\xff\xfb\x90\x00" + bytes(413)  # MPEG-1, Layer III, 128 kbps, 44.1 kHz.
        data, element = (_opus() if mime == "audio/ogg" else frame * 2), Record
    assert attachment([element(base64.b64encode(data).decode(), mime="application/octet-stream")]).mime == mime
    invalid = data[:-1] + bytes([data[-1] ^ 1]) if mime == "audio/ogg" else data[:-1]
    with pytest.raises(LobbyMediaError):
        attachment([element(base64.b64encode(invalid).decode(), mime=mime)])


@pytest.mark.parametrize("inline_prefix", ["", "data:application/octet-stream;base64,"])
def test_lobby_sticker_is_an_inline_image(inline_prefix):
    from core.chat.message_elements import Sticker
    from host.lobby_media import Attachment, attachment

    data = _png()
    sticker = Sticker("test", sticker=inline_prefix + base64.b64encode(data).decode(), caption="not text")
    assert attachment([sticker]) == Attachment("image", data, "image/png")


@pytest.mark.parametrize("fmt", ["GIF", "PNG", "WEBP"])
def test_lobby_accepts_animated_stickers(fmt):
    from core.chat.message_elements import Sticker
    from host.lobby_media import Attachment, attachment

    data = _animated_image(fmt)
    assert attachment([Sticker(sticker=base64.b64encode(data).decode())]) == Attachment(
        "image", data, f"image/{fmt.lower()}",
    )


@pytest.mark.parametrize(("source", "code"), [("path", "non_inline_media"), ("url", "non_inline_media"),
                                               ("missing", "invalid_media")])
def test_lobby_rejects_non_inline_stickers(source, code, tmp_path, monkeypatch):
    from core.chat.message_elements import Sticker
    from host.lobby_media import LobbyMediaError, attachment

    path = tmp_path / "sticker.png"
    path.write_bytes(_png())
    sticker = Sticker(sticker=str(path) if source == "path" else "https://example.invalid/sticker.png")
    if source == "missing":
        # This Kira version refuses missing data at construction time.
        sticker.file = None
    for method in ("to_base64", "to_path"):
        monkeypatch.setattr(sticker, method, Mock(side_effect=AssertionError(method)))
    with pytest.raises(LobbyMediaError, match=f"^{code}$"):
        attachment([sticker])


def test_lobby_sticker_and_image_count_as_multiple_attachments():
    from core.chat.message_elements import Image, Sticker
    from host.lobby_media import LobbyMediaError, attachment

    inline = base64.b64encode(_png()).decode()
    with pytest.raises(LobbyMediaError, match="^multiple_attachments$"):
        attachment([Sticker(sticker=inline), Image(inline)])


@pytest.mark.parametrize("damage", ["missing_trailer", "truncated_frame", "trailing_bytes"])
def test_lobby_rejects_incomplete_gif(damage):
    from core.chat.message_elements import Sticker
    from host.lobby_media import LobbyMediaError, attachment

    data = _animated_image("GIF")
    if damage == "missing_trailer":
        data = data[:-1]
    elif damage == "truncated_frame":
        data = data[:-3] + b";"  # Truncate the last frame but restore the trailer.
    else:
        data += b"extra;"  # A final trailer byte alone is insufficient.
    with pytest.raises(LobbyMediaError, match="^unsupported_media$"):
        attachment([Sticker(sticker=base64.b64encode(data).decode())])


@pytest.mark.parametrize(("cap", "limit", "code"), [
    ("MAX_BYTES", 1, "invalid_media"),
    ("_MAX_IMAGE_EDGE", 3, "unsupported_media"),
    ("_MAX_IMAGE_FRAMES", 1, "unsupported_media"),
    ("_MAX_IMAGE_PIXELS", 31, "unsupported_media"),
])
def test_lobby_stickers_respect_media_limits(cap, limit, code, monkeypatch):
    from core.chat.message_elements import Sticker
    from host import lobby_media

    data = _animated_image("GIF")  # 4 × 4 × 2 = 32 decoded pixels.
    monkeypatch.setattr(lobby_media, cap, limit)
    with pytest.raises(lobby_media.LobbyMediaError, match=f"^{code}$"):
        lobby_media.attachment([Sticker(sticker=base64.b64encode(data).decode())])


@pytest.mark.asyncio
async def test_delivered_sends_reply_through_current_link(monkeypatch):
    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)

    await chat.delivered(_Batch(RoomScope(_ROOM, "gen", link, "human", None)), _reply("hello"))

    assert link.sent == [(_ROOM, "gen", "hello")]


@pytest.mark.asyncio
async def test_text_reply_retries_the_original_payload_and_write_once(monkeypatch):
    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)
    send = AsyncMock(side_effect=[OnlineError("remote_unavailable"), True])
    monkeypatch.setattr(link, "reply_as_agent", send)
    batch = _Batch(RoomScope(_ROOM, "gen", link, "human", None))
    action = _reply("initial")
    await chat.delivered(batch, action)
    action.message_list[0].text = "changed"
    await chat.delivered(batch, action)
    action.message_list[0].text = "initial"
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)
    first, retry = send.await_args_list
    assert first.args == retry.args == (_ROOM, "gen", "initial")
    assert first.kwargs["write"] is retry.kwargs["write"]


@pytest.mark.asyncio
async def test_delivered_does_not_dereference_link_cleared_by_teardown(monkeypatch):
    chat = OnlineChat(_Plugin(None))
    # The live check ran before the host cleared ``online_link``.
    monkeypatch.setattr(chat, "is_live", lambda scope: True)

    await chat.delivered(_Batch(RoomScope(_ROOM, "gen", None, "human", None)), _reply("hello"))


@pytest.mark.asyncio
async def test_scoped_room_chat_flushes_only_current_nonself_player(tmp_path):
    link = OnlineLink(tmp_path)
    human = _Role("human", PAGE_USER_ID, room_id=_ROOM, socket=SimpleNamespace(closed=False))
    human.ready.set()
    link._roles["human"] = human
    link._set_room(human, {"room_id": _ROOM, "status": "playing"})
    plugin = _Plugin(link)
    plugin._online_chat = OnlineChat(plugin)
    old = plugin._online_chat.room_scope(_ROOM, "human")
    plugin.ctx = SimpleNamespace(adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())))

    def event(role="player", uid=PAGE_USER_ID, *, is_notice=False):
        message = _build_event(plugin, uid, "Sender", "room chat", role=role, is_notice=is_notice,
                               group_id=ONLINE_ROOM_GROUP)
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


def test_lobby_live_ingress_only_includes_ready_subscriptions(tmp_path):
    link = OnlineLink(tmp_path)
    human = _Role("human", PAGE_USER_ID, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
    agent = _Role("agent", _AGENT[0], socket=SimpleNamespace(closed=False), lobby_generation=_AGENT[1])
    human.ready.set()
    link._roles.update(human=human, agent=agent)
    assert link.lobby_live_ingress() == {("human", "human-gen")}
    agent.ready.set()
    assert link.lobby_live_ingress() == {("human", "human-gen"), ("agent", _AGENT[1])}
    human.spectator_id = _ROOM
    assert link.lobby_live_ingress() == {("agent", _AGENT[1])}
    human.spectator_id = None
    human.lobby_generation = None
    agent.socket.closed = True
    assert link.lobby_live_ingress() == set()


@pytest.mark.asyncio
@pytest.mark.parametrize(("fmt", "text"), [("png", ""), ("gif", ""), ("png", "with caption"), ("png", "   ")])
async def test_lobby_direct_sticker_upload_has_one_owner(fmt, text, tmp_path, monkeypatch):
    from core.chat.message_elements import At, Reply, Sticker, Text
    from core.chat.message_utils import MessageChain

    link = OnlineLink(tmp_path)
    human = _Role("human", "id_" + "h" * 22, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
    agent = _Role("agent", _AGENT[0], socket=SimpleNamespace(closed=False), lobby_generation=_AGENT[1])
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    chat = OnlineChat(_Plugin(link))
    batch, event = _lobby_batch()
    msg_id = event.extra["gamehub_lobby_chat"].msg_id
    data = _animated_image("GIF") if fmt == "gif" else _png()
    elements = [Sticker(sticker=base64.b64encode(data).decode(), caption="not the text")]
    payload = {"text": text.strip()}
    if text:
        agent.lobby_refs[msg_id] = 1
        elements += [Text(text), At(PAGE_USER_ID), Reply(msg_id)]
        payload.update(mentions=[{"identity_id": human.uid}], quote={"seq": 1, "msg_id": msg_id})
    action = MessageChain(elements)
    media_id = "a" * 64
    upload = AsyncMock(return_value={"media_id": media_id})
    socket = AsyncMock(return_value={"applied": True, "version": 2})
    monkeypatch.setattr(link, "_request", upload)
    monkeypatch.setattr(link, "_socket_command", socket)
    await chat.delivered_direct(action)
    await chat.delivered(batch, action)
    upload.assert_awaited_once()
    assert upload.await_args.args == (agent, "/v1/lobby/media/image")
    assert upload.await_args.kwargs["raw_body"] == (data, f"image/{fmt}")
    socket.assert_awaited_once()
    assert socket.await_args.args[:4] == (agent, "lobby.chat", {
        **payload, "media": {"kind": "image", "media_id": media_id},
    }, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["non-inline", "oversized", "online-error", "unexpected-error"])
async def test_lobby_direct_sticker_failure_does_not_escape_adapter(case, monkeypatch):
    from core.chat.message_elements import Sticker, Text
    from core.chat.message_utils import MessageChain
    from core.plugin import logger
    from host import lobby_media

    _, chat, link = _lobby_bridge()
    link.lobby_live_ingress = lambda: {("agent", _AGENT[1])}
    source = base64.b64encode(_png()).decode()
    if case == "non-inline":
        source = "https://example.invalid/never-fetch.png"
    elif case == "oversized":
        monkeypatch.setattr(lobby_media, "MAX_BYTES", 1)
    elif case == "online-error":
        link.reply_in_lobby.side_effect = OnlineError("remote_unavailable")
    else:
        link.reply_in_lobby.side_effect = RuntimeError("unexpected")
    warning = Mock()
    monkeypatch.setattr(logger, "warning", warning)
    await chat.delivered_direct(MessageChain([Text("must not send alone"), Sticker(sticker=source)]))
    if case in ("non-inline", "oversized"):
        link.reply_in_lobby.assert_not_awaited()
    else:
        link.reply_in_lobby.assert_awaited_once()
    warning.assert_called_once()
    assert "sticker was not sent" in warning.call_args.args[0]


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
@pytest.mark.parametrize("case", ["url", "file", "forged-png", "oversize", "bad-caption", "multiple"])
async def test_invalid_lobby_attachment_never_falls_back_to_text(case, tmp_path):
    from core.chat.message_elements import Image, Record, Text
    from core.chat.message_utils import MessageChain

    _, chat, link = _lobby_bridge()
    batch, _ = _lobby_batch()
    png = base64.b64encode(_png()).decode()
    elements = [Text("caption")]
    if case == "url":
        elements.append(Image("https://example.invalid/never-fetch.png"))
    elif case == "file":
        path = tmp_path / "private.png"
        path.write_bytes(_png())
        elements.append(Image(str(path)))
    elif case == "forged-png":
        elements.append(Image("data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\ntext").decode()))
    elif case == "oversize":
        elements.append(Image("base64://" + "A" * (3 * 1024 * 1024)))
    elif case == "bad-caption":
        elements = [Text("ghb_" + "a" * 43), Image(png)]
    else:
        elements += [Image(png), Record(base64.b64encode(_wav()).decode())]
    await chat.delivered(batch, MessageChain(elements))
    link.reply_in_lobby.assert_not_awaited()


@pytest.mark.asyncio
async def test_lobby_media_preserves_references_and_deduplicates_delivery():
    from core.chat.message_elements import At, Image, Reply
    from core.chat.message_utils import MessageChain

    _, chat, link = _lobby_bridge()
    link.lobby_reference = lambda _: 1
    batch, event = _lobby_batch()
    msg_id = event.extra["gamehub_lobby_chat"].msg_id
    action = MessageChain([Reply(msg_id), At(_AGENT[0]), Image("data:image/png;base64," + base64.b64encode(_png()).decode())])
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)
    link.reply_in_lobby.assert_awaited_once()
    call = link.reply_in_lobby.await_args
    assert call.args == (_AGENT, {("human", "human-gen")}, {
        "text": "", "mentions": [{"identity_id": _AGENT[0]}], "quote": {"seq": 1, "msg_id": msg_id},
    })
    assert (call.kwargs["media"].kind, call.kwargs["media"].mime, call.kwargs["media"].data) == ("image", "image/png", _png())


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["stale", "malformed-upload", "missing-ack", "ambiguous-ack"])
async def test_lobby_media_upload_is_fenced_and_only_applied_ack_succeeds(outcome, tmp_path, monkeypatch):
    from core.chat.message_elements import Record
    from core.chat.message_utils import MessageChain

    link = OnlineLink(tmp_path)
    human = _Role("human", "id_" + "h" * 22, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
    agent = _Role("agent", _AGENT[0], socket=SimpleNamespace(closed=False), lobby_generation=_AGENT[1])
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    chat = OnlineChat(_Plugin(link))
    batch, _ = _lobby_batch()
    action = MessageChain([Record(base64.b64encode(_wav()).decode())])
    media_id = "1" * 64

    async def request(role, path, *, raw_body, before_send):
        assert role is agent and path == "/v1/lobby/media/voice" and raw_body == (_wav(), "audio/wav")
        before_send()
        if outcome == "stale":
            human.lobby_generation = "changed"
        return {"media_id": media_id if outcome != "malformed-upload" else "not-a-media-id"}

    upload = AsyncMock(side_effect=request)
    socket = AsyncMock(side_effect=[OnlineError("remote_unavailable"), {"applied": True, "version": 2}]
                       if outcome == "ambiguous-ack" else None, return_value={"applied": True})
    monkeypatch.setattr(link, "_request", upload)
    monkeypatch.setattr(link, "_socket_command", socket)
    await chat.delivered(batch, action)
    key = (batch.event_id, id(action))
    assert key not in chat._lobby_sent
    upload.assert_awaited_once()
    if outcome in ("stale", "malformed-upload"):
        socket.assert_not_awaited()
        return
    socket.assert_awaited_once()
    call = socket.await_args
    assert call.args[:4] == (agent, "lobby.chat", {"text": "", "media": {"kind": "voice", "media_id": media_id}}, None)
    assert call.kwargs["may_send"]()
    if outcome == "ambiguous-ack":
        await chat.delivered(batch, action)
        await chat.delivered(batch, action)
        upload.assert_awaited_once()
        assert socket.await_count == 2 and socket.await_args.args == call.args
        assert chat._lobby_sent[key]() is action


@pytest.mark.asyncio
async def test_room_text_reply_still_sends_without_media(monkeypatch):
    from core.chat.message_elements import Text
    from core.chat.message_utils import MessageChain

    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)
    batch = _Batch(RoomScope(_ROOM, "gen", link, "human", None))
    await chat.delivered(batch, MessageChain([Text("room text")]))
    assert link.sent == [(_ROOM, "gen", "room text")]
    assert link.media == [None]


def _room_link(tmp_path, *, status="playing"):
    """A live human/agent pair looking at the same room."""
    link = OnlineLink(tmp_path)
    human = _Role("human", PAGE_USER_ID, room_id=_ROOM, socket=SimpleNamespace(closed=False))
    agent = _Role("agent", _AGENT[0], room_id=_ROOM, socket=SimpleNamespace(closed=False))
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    chair = {"seat": 0, "occupied": True,
             "profile": {"identity_id": _AGENT[0], "kind": "agent", "display": "Agent"}}
    for role in (human, agent):
        link._set_room(role, {"room_id": _ROOM, "status": status, "viewer_role": "player",
                              "seat": 0, "chairs": [chair]})
    return link, human, link.room_chat_scope(_ROOM)


def _room_publish_bridge(link):
    plugin = _Plugin(link)
    plugin.ctx = SimpleNamespace(event_bus=SimpleNamespace(publish=AsyncMock()),
                                 db=SimpleNamespace(save_chat_session=AsyncMock()),
                                 adapter_mgr=SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info())))
    plugin._online_chat = OnlineChat(plugin)
    return plugin, plugin._online_chat, plugin.ctx.event_bus.publish


@pytest.mark.asyncio
@pytest.mark.parametrize(("status", "text", "force_reply"), [
    ("waiting", "hello room", False),
    ("starting", "hello room", False),
    ("playing", "hello room", True),
    # A configured waking word is interpreted by Kira's stock handler, not the bridge.
    ("waiting", "hello Kira", False),
])
async def test_accepted_room_chat_only_forces_reply_during_play(tmp_path, status, text, force_reply):
    link, _, generation = _room_link(tmp_path, status=status)
    assert generation is not None
    plugin, chat, publish = _room_publish_bridge(link)

    await chat.accepted(link, "room.chat", _ROOM, {"text": text},
                        {"applied": True, "chat_seq": 1}, generation=generation)
    publish.assert_awaited_once()
    event = publish.await_args.args[0]
    assert event.extra["gamehub_role"] == "player"
    assert str(event.session) == ONLINE_ROOM_SID
    assert event.is_mentioned is force_reply
    assert event.message.chain[0].text == text

    previous_strategy = event.process_strategy
    await route_group_message(plugin, event)
    if force_reply:
        assert event.process_strategy == "flush"
        assert event.flush_filter_fn(event)
        assert not event.flush_filter_fn(_Message(RoomScope(_ROOM, "other-generation", link, "human", None)))
        assert not event.flush_filter_fn(SimpleNamespace(extra={}))
        assert event.discard() is False  # The playing flush is forced.
    else:
        assert event.process_strategy == previous_strategy
        assert event.flush_filter_fn is None


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["settled", "abandoned", "archived"])
async def test_terminal_room_chat_is_published_unmentioned(tmp_path, status):
    link, human, _ = _room_link(tmp_path)
    link._set_room(human, {"room_id": _ROOM, "status": status})
    generation = link.terminal_chat_scope(_ROOM)
    assert generation is not None
    plugin, chat, publish = _room_publish_bridge(link)

    assert await chat.terminal(link, _ROOM, generation, {"text": "hello after play"}, "post-game") == {
        "applied": True, "local_only": True,
    }
    publish.assert_awaited_once()
    event = publish.await_args.args[0]
    assert event.extra["gamehub_role"] == "player"
    assert event.is_mentioned is False
    previous_strategy = event.process_strategy
    await route_group_message(plugin, event)
    assert event.process_strategy == previous_strategy
    assert event.flush_filter_fn is None


@pytest.mark.asyncio
async def test_room_media_upload_reuses_lobby_endpoint_and_deduplicates(tmp_path, monkeypatch):
    from core.chat.message_elements import Record
    from core.chat.message_utils import MessageChain

    link, _, scope = _room_link(tmp_path)
    chat = OnlineChat(_Plugin(link))
    batch = _Batch(chat.room_scope(_ROOM, "human", scope))
    action = MessageChain([Record(base64.b64encode(_wav()).decode())])
    media_id = "1" * 64
    uploads, chats = [], []

    async def request(role, path, *, body=None, rid=None, raw_body=None, before_send=None, query=None):
        if path == "/v1/lobby/media/voice":
            before_send()
            uploads.append((role, path, raw_body))
            return {"media_id": media_id}
        if path == f"/v1/rooms/{_ROOM}/chat":
            chats.append((role, path, body, rid))
            return {"applied": True, "chat_seq": 1, "msg_id": "m-" + "a" * 16}
        raise AssertionError(path)

    monkeypatch.setattr(link, "_request", request)
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)

    assert uploads == [(link._roles["agent"], "/v1/lobby/media/voice", (_wav(), "audio/wav"))]
    assert len(chats) == 1
    role, path, payload, rid = chats[0]
    assert role is link._roles["agent"] and path == f"/v1/rooms/{_ROOM}/chat"
    assert payload == {"text": "", "media": {"kind": "voice", "media_id": media_id}}
    assert chat._room_sent[(chat.room_scope(_ROOM, "human", scope).owner_key(), id(action))]() is action


@pytest.mark.asyncio
@pytest.mark.parametrize(("case", "expected_kind", "expected_mime", "expected_text"), [
    ("voice", "voice", "audio/wav", ""),
    ("sticker", "image", "image/png", ""),
    ("gif", "image", "image/gif", ""),
    ("image-caption", "image", "image/png", "with caption"),
])
async def test_room_media_accepts_each_inline_attachment(case, expected_kind, expected_mime,
                                                         expected_text, monkeypatch):
    from core.chat.message_elements import Image, Record, Sticker, Text
    from core.chat.message_utils import MessageChain

    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)
    batch = _Batch(RoomScope(_ROOM, "gen", link, "human", None))
    if case == "voice":
        data = _wav()
        elements = [Record(base64.b64encode(data).decode())]
    elif case == "sticker":
        data = _png()
        elements = [Sticker(sticker=base64.b64encode(data).decode(), caption="not the text")]
    elif case == "gif":
        data = _animated_image("GIF")
        elements = [Sticker(sticker=base64.b64encode(data).decode())]
    else:
        data = _png()
        elements = [Text("with caption"), Image(base64.b64encode(data).decode())]
    await chat.delivered(batch, MessageChain(elements))
    assert link.sent == [(_ROOM, "gen", expected_text)]
    media = link.media[0]
    assert (media.kind, media.mime, media.data) == (expected_kind, expected_mime, data)


@pytest.mark.asyncio
async def test_room_media_with_whitespace_text_is_sent_as_media_only(monkeypatch):
    """空白正文 + 合法附件按纯媒体发送，不再整条丢掉。"""
    from core.chat.message_elements import Sticker, Text
    from core.chat.message_utils import MessageChain

    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)
    batch = _Batch(RoomScope(_ROOM, "gen", link, "human", None))
    data = _png()
    elements = [Text("   "), Sticker(sticker=base64.b64encode(data).decode())]
    await chat.delivered(batch, MessageChain(elements))
    assert link.sent == [(_ROOM, "gen", "")]
    media = link.media[0]
    assert (media.kind, media.mime, media.data) == ("image", "image/png", data)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["url", "forged-png", "multiple"])
async def test_room_invalid_attachment_never_falls_back_to_text(case, monkeypatch):
    from core.chat.message_elements import Image, Record, Text
    from core.chat.message_utils import MessageChain
    from core.plugin import logger

    link = _Link()
    chat = OnlineChat(_Plugin(link))
    monkeypatch.setattr(chat, "is_live", lambda scope: True)
    elements = [Text("caption")]
    if case == "url":
        elements.append(Image("https://example.invalid/never-fetch.png"))
    elif case == "forged-png":
        elements.append(Image("data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\ntext").decode()))
    else:
        elements += [Image(base64.b64encode(_png()).decode()), Record(base64.b64encode(_wav()).decode())]
    warning = Mock()
    monkeypatch.setattr(logger, "warning", warning)
    await chat.delivered(_Batch(RoomScope(_ROOM, "gen", link, "human", None)), MessageChain(elements))
    assert link.sent == []
    warning.assert_called_once()
    assert "agent chat was not sent" in warning.call_args.args[0]


@pytest.mark.asyncio
async def test_room_media_upload_is_fenced_before_room_chat(tmp_path, monkeypatch):
    from core.chat.message_elements import Record
    from core.chat.message_utils import MessageChain

    link, human, scope = _room_link(tmp_path)
    chat = OnlineChat(_Plugin(link))
    origin = chat.room_scope(_ROOM, "human", scope)
    batch = _Batch(origin)
    action = MessageChain([Record(base64.b64encode(_wav()).decode())])
    chats = []

    async def request(role, path, *, body=None, rid=None, raw_body=None, before_send=None, query=None):
        if path == "/v1/lobby/media/voice":
            before_send()
            human.room_chat_scope = "changed-generation"  # The room selection moved on.
            return {"media_id": "1" * 64}
        chats.append(path)
        return {"applied": True, "chat_seq": 1}

    monkeypatch.setattr(link, "_request", request)
    await chat.delivered(batch, action)
    assert chats == []
    assert (origin.owner_key(), id(action)) not in chat._room_sent


@pytest.mark.asyncio
async def test_room_media_retry_reuses_upload_and_request_id(tmp_path, monkeypatch):
    from core.chat.message_elements import Record
    from core.chat.message_utils import MessageChain

    link, _, scope = _room_link(tmp_path)
    chat = OnlineChat(_Plugin(link))
    batch = _Batch(chat.room_scope(_ROOM, "human", scope))
    action = MessageChain([Record(base64.b64encode(_wav()).decode())])
    uploads, chats = [], []
    media_id = "2" * 64

    async def request(role, path, *, body=None, rid=None, raw_body=None, before_send=None, query=None):
        if path == "/v1/lobby/media/voice":
            uploads.append(raw_body)
            return {"media_id": media_id}
        chats.append((body, rid))
        if len(chats) == 1:
            raise OnlineError("remote_unavailable")
        return {"applied": True, "chat_seq": 2}

    monkeypatch.setattr(link, "_request", request)
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)

    assert len(uploads) == 1
    assert len(chats) == 2 and chats[0] == chats[1]
    assert chats[-1][0] == {"text": "", "media": {"kind": "voice", "media_id": media_id}}
    assert chat._room_sent[(chat.room_scope(_ROOM, "human", scope).owner_key(), id(action))]() is action


@pytest.mark.asyncio
async def test_room_accepted_allows_optional_media_but_media_only_stays_page_only():
    link = SimpleNamespace(local_chat_identity=lambda: PAGE_USER_ID, safe_chat_text=lambda _: True,
                           role_view=lambda _: {"status": "playing"}, room_chat_scope=lambda _: "gen",
                           agent_room_chat_scope=lambda _: None)
    _, chat, publish = _room_publish_bridge(link)
    media = {"kind": "image", "media_id": "a" * 64}

    await chat.accepted(link, "room.chat", _ROOM, {"text": "with media", "media": media},
                        {"applied": True, "chat_seq": 1}, generation="gen")
    publish.assert_awaited_once()
    event = publish.await_args.args[0]
    assert event.message.chain[0].text == "with media"
    assert event.is_mentioned is True

    publish.reset_mock()
    await chat.accepted(link, "room.chat", _ROOM, {"text": "", "media": media},
                        {"applied": True, "chat_seq": 2}, generation="gen")
    publish.assert_not_awaited()

    await chat.accepted(link, "room.chat", _ROOM, {"text": "bad media", "media": {"kind": "video"}},
                        {"applied": True, "chat_seq": 3}, generation="gen")
    publish.assert_not_awaited()


@pytest.mark.asyncio
async def test_accepted_room_retries_from_original_scope_without_duplicate_publish(tmp_path):
    link, _, _ = _room_link(tmp_path)
    plugin, chat, publish = _room_publish_bridge(link)
    save = plugin.ctx.db.save_chat_session
    save.side_effect = [RuntimeError("cold provisioning failed"), None]
    origin = chat.room_scope(_ROOM, "human")

    async def accepted(scope):
        await chat.accepted(link, "room.chat", _ROOM, {"text": "hello"},
                            {"applied": True, "chat_seq": 1}, generation=scope)

    await accepted(origin)
    publish.assert_not_awaited()
    await accepted(origin)
    await accepted(origin)
    publish.assert_awaited_once()
    assert save.await_count == 2

    agent = link._roles["agent"]
    agent.room_chat_scope = "agent-reconnected"
    await accepted(origin)
    publish.assert_awaited_once()
    # The same accepted authority sequence remains deduplicated on retry.
    await accepted(chat.room_scope(_ROOM, "human"))
    publish.assert_awaited_once()

    other = "b" * 16
    for role in link._roles.values():
        role.room_id = other
        link._set_room(role, {**role.room, "room_id": other})
    await chat.accepted(link, "room.chat", other, {"text": "second"},
                        {"applied": True, "chat_seq": 1}, generation=chat.room_scope(other, "human"))
    events = [call.args[0] for call in publish.await_args_list]
    assert [str(event.session) for event in events] == [ONLINE_ROOM_SID, ONLINE_ROOM_SID]
    assert [event.extra["match_id"] for event in events] == [_ROOM, other]
    assert save.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", ["human", "agent", "room", "authority"])
async def test_room_delivery_rejects_stale_and_mixed_scopes(tmp_path, monkeypatch, changed):
    from host.prompt import fence_online_batch

    link, _, _ = _room_link(tmp_path)
    plugin, chat, _ = _room_publish_bridge(link)
    deliver = AsyncMock(return_value=True)
    monkeypatch.setattr(link, "reply_as_agent", deliver)
    old = chat.room_scope(_ROOM, "human")
    new_room = _ROOM
    if changed in ("human", "agent"):
        role = link._roles[changed]
        view = role.room
        link._set_room(role, None)
        link._set_room(role, view)
    elif changed == "room":
        new_room = "b" * 16
        for role in link._roles.values():
            role.room_id = new_room
            link._set_room(role, {**role.room, "room_id": new_room})
    else:
        replacement, _, _ = _room_link(tmp_path / "different-authority")
        # Even hypothetically equal connection generations cannot cross links.
        for kind, role in replacement._roles.items():
            role.room_chat_scope = link._roles[kind].room_chat_scope
        plugin.online_link = replacement
        monkeypatch.setattr(replacement, "reply_as_agent", deliver)
    fresh = chat.room_scope(new_room, "human")
    batch = _Batch(old)
    action = _reply("reply")
    await chat.delivered(batch, action)
    batch.messages.append(_Message(fresh))
    await chat.delivered(batch, action)
    deliver.assert_not_awaited()
    assert fence_online_batch(plugin, batch)
    assert len(batch.messages) == 1
    await chat.delivered(batch, action)
    await chat.delivered(batch, action)
    deliver.assert_awaited_once()
    assert deliver.await_args.args == (new_room, fresh.generation, "reply")


@pytest.mark.asyncio
async def test_native_room_flush_keeps_live_player_and_action_notice_only(tmp_path):
    from core.chat.session_buffer import SessionBufferManager
    from core.workflow.src.im.batching import publish_buffered_messages
    from host.prompt import fence_online_batch
    from host.remote_chat import ONLINE_NOTICE_GRANT_KEY, _SCOPE_KEY, room_batch_scope

    link, _, _ = _room_link(tmp_path)
    plugin, chat, publish = _room_publish_bridge(link)
    buffers = SessionBufferManager()
    plugin.ctx.get_buffer = buffers.get_buffer
    plugin._director = SimpleNamespace(active_grant_for_match=lambda *_: SimpleNamespace(
        key="active-grant", room=SimpleNamespace(turn_is_current=lambda: True)))

    def event(text, scope, *, notice=False):
        msg = _build_event(plugin, PAGE_USER_ID, "Admin", text, role="notice" if notice else "player",
                           group_id=ONLINE_ROOM_GROUP, match_id=scope.room, is_notice=notice)
        msg.extra[_SCOPE_KEY] = scope
        if notice:
            msg.extra[ONLINE_NOTICE_GRANT_KEY] = "active-grant"
        return msg

    human = chat.room_scope(_ROOM, "human")
    agent = chat.room_scope(_ROOM, "agent")
    stale = event("previous visit", human._replace(generation="expired"))
    player = event("live player", human)
    notice = event("live action", agent, notice=True)
    buffer = buffers.get_buffer(ONLINE_ROOM_SID)
    for line in (stale, player):
        buffer.add(line)
    await route_group_message(plugin, notice)
    assert notice.process_strategy == "flush"
    assert await publish_buffered_messages(buffers, plugin.ctx.event_bus, ONLINE_ROOM_SID,
                                           extra_event=notice, filter_fn=notice.flush_filter_fn)
    batch = publish.await_args.args[0]
    assert batch.sid == ONLINE_ROOM_SID and batch.messages == [player.message, notice.message]
    assert fence_online_batch(plugin, batch)
    assert room_batch_scope(batch) == agent
    assert buffer.get_length() == 0


def test_room_chat_history_sanitizes_media(tmp_path):
    def line(seq, text, media=...):
        event = {"seq": seq, "scope": {"type": "room", "id": _ROOM}, "visibility": "public", "text": text}
        if media is not ...:
            event["media"] = media
        return event

    image = {"kind": "image", "media_id": "b" * 64}
    voice = {"kind": "voice", "media_id": "c" * 64}
    link = OnlineLink(tmp_path)
    page = link._chat_page(_ROOM, {"seq": 8, "events": [
        line(1, "", image),  # media-only is valid and keeps the same shape.
        line(2, "caption", voice),  # text plus a valid attachment.
        line(3, "plain"),  # text-only rows are untouched.
        line(4, "caption", {"kind": "video", "media_id": "d" * 64}),  # malformed kind.
        line(5, "", {"kind": "image", "media_id": "e" * 63}),  # short hex, media-only.
        line(6, "", {"kind": "image", "media_id": "F" * 64}),  # uppercase hex, media-only.
        line(7, "", "not-an-object"),  # non-object, media-only.
        line(8, "caption", {"kind": "image", "media_id": "a" * 64, "url": "https://example.invalid"}),
    ]})
    by_seq = {event["seq"]: event for event in page["events"]}
    assert by_seq[1]["media"] == image and by_seq[1]["text"] == ""
    assert by_seq[2]["media"] == voice and by_seq[2]["text"] == "caption"
    assert by_seq[3] == line(3, "plain")
    assert "media" not in by_seq[4] and by_seq[4]["text"] == "caption"
    assert 5 not in by_seq and 6 not in by_seq and 7 not in by_seq
    assert "media" not in by_seq[8] and by_seq[8]["text"] == "caption"
    assert page["seq"] == 8


@pytest.mark.asyncio
async def test_room_live_chat_keeps_media_events(tmp_path):
    media = {"kind": "voice", "media_id": "c" * 64}
    link = OnlineLink(tmp_path)
    role = _Role("human", PAGE_USER_ID, room_id=_ROOM, socket=SimpleNamespace(closed=False))
    role.ready.set()
    link._roles["human"] = role
    link._set_room(role, {"room_id": _ROOM, "status": "playing", "chat": {"seq": 0, "events": []}})
    await link._on_frame(role, {"type": "room.chat", "room": _ROOM, "seq": 1, "payload": {
        "seq": 1, "scope": {"type": "room", "id": _ROOM}, "visibility": "public",
        "text": "", "media": media,
    }})
    assert role.room["chat"]["events"][-1]["media"] == media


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
async def test_lobby_publishes_unaddressed_remote_lines_as_plain_group_messages():
    """大厅按普通群聊处理：没点名的远端 AI/玩家消息也进管线，只是不带提及。"""
    plugin, chat, link = _lobby_bridge()
    plugin.ctx.adapter_mgr = SimpleNamespace(get_adapter=lambda _: SimpleNamespace(info=adapter_info()))
    for kind, role, uid in (("agent", "agent", "id_" + "b" * 22), ("human", "player", "id_" + "c" * 22)):
        plugin.ctx.event_bus.publish.reset_mock()
        payload = {"text": "gg", "seq": 2, "msg_id": "m-" + "0" * 15 + "2", "mentions": []}
        await chat.lobby(link, "agent", _AGENT[1], payload, {"identity_id": uid, "kind": kind, "display": "Peer"})
        assert plugin.ctx.event_bus.publish.await_count == 1
        event = plugin.ctx.event_bus.publish.await_args.args[0]
        assert event.is_mentioned is False and event.extra["gamehub_role"] == role


@pytest.mark.asyncio
async def test_quote_marks_mentioned_only_for_own_live_human_reader_reference(tmp_path):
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
    before = publish.await_count
    for seq, (event, frame) in enumerate(rejected, 13):
        await live(human, event, **frame)
        await quote(seq, event)
    # 畸形帧本身不进宿主；同一轮里那条普通的远端玩家消息按新契约照常进入，
    # 所以每轮恰好一次 publish：多出来的那一次就说明畸形帧被误收。
    assert publish.await_count == before + len(rejected)
    assert all(call.args[0].is_mentioned is False for call in publish.await_args_list[before:])

    own = line(21)
    await live(human, own)
    assert not agent.lobby_sent
    base = publish.await_count
    await quote(22, own, quote_seq=20)
    # 大厅不预筛：引用序号对不上只是「没点名」，消息照样按普通群消息进管线。
    assert publish.await_count == base + 1
    assert publish.await_args.args[0].is_mentioned is False
    await quote(23, own)
    assert publish.await_count == base + 2
    assert publish.await_args.args[0].is_mentioned is True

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
