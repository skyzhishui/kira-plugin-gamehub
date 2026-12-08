"""``lobby.result`` frame: validate, mirror once, inject once as a normal line."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from chat_history import SYSTEM_USER_ID, _is_public_chat_row, _project_row, line_from_event
from host.remote_chat import LobbyOrigin, OnlineChat
from host.session import LOBBY_SID, adapter_info
from live_chat import valid_chat_event
from online import OnlineLink, _Role

HUMAN = "id_" + "h" * 22
AGENT = "id_" + "a" * 22


def _mid(n: int) -> str:
    return f"m-{n:013d}-{n:08d}-abcd"


def _result(n: int, **extra) -> dict:
    payload = {
        "msg_id": _mid(n),
        "scope": {"type": "lobby", "id": "lobby"},
        "seq": n,
        "sender": {"identity_id": "", "kind": "human", "display": "对局播报"},
        "role": "system",
        "text": "对局结束 · 五子棋：小林 胜（黑连五）",
        "mentions": [],
        "quote": None,
        "visibility": "public",
        "seat": None,
        "ts": 1764000000.0 + n,
        "result": {"room_id": "a" * 16, "kind": "gomoku",
                   "outcome": {"winners": [0]}, "participants": []},
    }
    payload.update(extra)
    return payload


def _frame(payload: dict, **extra) -> dict:
    frame = {"type": "lobby.result", "seq": payload["seq"], "payload": payload}
    frame.update(extra)
    return frame


def _archived_row(sender_id: str, *, sender_name: str = "对局播报", n: int = 1):
    from core.chat.message_elements import Text

    return SimpleNamespace(
        id=f"row-{n}",
        platform_message_id="gh-online-" + _mid(n),
        direction="incoming",
        sender_id=sender_id,
        sender_name=sender_name,
        timestamp=1764000000 + n,
        chain=[Text("对局结束 · 五子棋：小林 胜（黑连五）")],
        is_notice=False,
    )


def _bridge(tmp_path, *, lobby_result_enabled=None):
    link = OnlineLink(tmp_path, lobby_result_enabled=lobby_result_enabled)
    human = _Role("human", HUMAN, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
    agent = _Role("agent", AGENT, socket=SimpleNamespace(closed=False), lobby_generation="agent-gen")
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    return link, human, agent


def _chat_payload(n: int, **extra) -> dict:
    payload = {
        "msg_id": _mid(n),
        "scope": {"type": "lobby", "id": "lobby"},
        "seq": n,
        "sender": {"identity_id": HUMAN, "kind": "human", "display": "小林"},
        "role": "player",
        "text": "你好",
        "mentions": [],
        "quote": None,
        "visibility": "public",
        "seat": None,
        "ts": 1764000000.0 + n,
    }
    payload.update(extra)
    return payload


def _chat_bus(link, *, published=None, history=None):
    published = [] if published is None else published

    async def publish(event):
        published.append(event)

    ctx = SimpleNamespace(event_bus=SimpleNamespace(publish=publish),
                          adapter_mgr=SimpleNamespace(
                              get_adapter=lambda _: SimpleNamespace(info=adapter_info())))
    if history is not None:
        ctx.message_history = history
    return SimpleNamespace(online_link=link,
                           settings=SimpleNamespace(page_chat_enabled=True), ctx=ctx), published


def _reply(text: str):
    from core.chat.message_elements import Text

    return SimpleNamespace(message_list=[Text(text)])


@pytest.mark.asyncio
async def test_frame_is_validated_before_store_and_callback(tmp_path):
    link, human, _ = _bridge(tmp_path)
    inject = AsyncMock()
    link._on_lobby_result = inject

    for frame in (
        _frame(_result(1), seq=2),  # envelope seq does not match payload seq
        _frame(_result(1, scope={"type": "room", "id": "a" * 16})),
        _frame(_result(1, visibility="private")),
        _frame({**_result(1), "msg_id": "m-bad"}),
    ):
        await link._on_frame(human, frame, ws=human.socket)

    inject.assert_not_awaited()
    assert link.live_store().tail("lobby") == []


@pytest.mark.asyncio
async def test_both_sockets_mirror_once_and_only_agent_injects(tmp_path):
    link, human, agent = _bridge(tmp_path)
    inject = AsyncMock()
    link._on_lobby_result = inject
    payload = _result(1)

    await link._on_frame(agent, _frame(payload), ws=agent.socket)
    await link._on_frame(human, _frame(payload), ws=human.socket)

    inject.assert_awaited_once()
    # (link, kind, generation, payload) mirrors the on_lobby_chat callback.
    assert inject.await_args.args[0] is link
    assert inject.await_args.args[1:3] == ("agent", "agent-gen")
    assert inject.await_args.args[3]["msg_id"] == _mid(1)
    assert [row["msg_id"] for row in link.live_store().tail("lobby")] == [_mid(1)]
    # A failed handoff must not lose the result: it falls back to the silent archive.
    link._on_lobby_result, link._on_chat_mirror = AsyncMock(side_effect=RuntimeError), Mock()
    await link._on_frame(agent, _frame(_result(2)), ws=agent.socket)
    link._on_chat_mirror.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(("returned", "mirrors"), [(False, 1), (True, 0), (None, 0)])
async def test_result_mirrors_only_when_the_handoff_reports_not_delivered(tmp_path, returned, mirrors):
    """Only an explicit False means "in the store but not delivered".

    True (published) and None (a plain callback, or a frame that must stay
    dropped) must not archive a second time, so neither the old unconditional
    ``delivered = True`` nor a ``bool(result)`` conversion can pass this.
    """
    link, _human, agent = _bridge(tmp_path)
    link._on_lobby_result = AsyncMock(return_value=returned)
    link._on_chat_mirror = Mock()

    await link._on_frame(agent, _frame(_result(1)), ws=agent.socket)

    link._on_lobby_result.assert_awaited_once()
    assert link._on_chat_mirror.call_count == mirrors
    assert [row["msg_id"] for row in link.live_store().tail("lobby")] == [_mid(1)]


@pytest.mark.asyncio
async def test_replayed_frame_is_not_injected_twice(tmp_path):
    link, _human, agent = _bridge(tmp_path)
    inject = AsyncMock()
    link._on_lobby_result = inject
    payload = _result(1)

    await link._on_frame(agent, _frame(payload), ws=agent.socket)
    # A reconnect replays the same authority frame on a fresh generation.
    agent.lobby_generation = "agent-gen-2"
    await link._on_frame(agent, _frame(payload), ws=agent.socket)

    inject.assert_awaited_once()
    assert [row["msg_id"] for row in link.live_store().tail("lobby")] == [_mid(1)]


@pytest.mark.asyncio
async def test_human_only_socket_mirrors_without_injecting(tmp_path):
    link, human, _ = _bridge(tmp_path)
    link._roles.pop("agent")
    inject = AsyncMock()
    link._on_lobby_result = inject
    link._on_chat_mirror = Mock()

    await link._on_frame(human, _frame(_result(1)), ws=human.socket)

    inject.assert_not_awaited()
    # The agent is absent, so the human socket archives the result silently.
    link._on_chat_mirror.assert_called_once()
    assert link._on_chat_mirror.call_args.args[0] == "lobby"
    assert link._on_chat_mirror.call_args.args[1]["msg_id"] == _mid(1)
    assert [row["msg_id"] for row in link.live_store().tail("lobby")] == [_mid(1)]


@pytest.mark.asyncio
async def test_result_aware_reads_strictly_and_drops_when_off(tmp_path):
    from host.settings import Settings, coerce_bool
    assert Settings({}).online_result_aware_enabled is True
    assert coerce_bool(Settings({"online_result_aware_enabled": "false"}).online_result_aware_enabled) is False
    link, human, agent = _bridge(tmp_path, lobby_result_enabled=False)
    inject, mirror = link._on_lobby_result, link._on_chat_mirror = AsyncMock(), Mock()
    await link._on_frame(agent, _frame(_result(1)), ws=agent.socket)
    link._roles.pop("agent")
    await link._on_frame(human, _frame(_result(1)), ws=human.socket)
    assert (inject.await_count, mirror.call_count, agent.lobby_seq, human.lobby_seq) == (0, 0, -1, -1)
    await link._on_frame(human, {"type": "lobby.chat", "seq": 2, "payload": _chat_payload(2)}, ws=human.socket)
    assert [row["msg_id"] for row in link.live_store().tail("lobby")] == [_mid(2)]


@pytest.mark.asyncio
async def test_unknown_frame_types_stay_ignored(tmp_path):
    link, _, agent = _bridge(tmp_path)
    inject = AsyncMock()
    link._on_lobby_result = inject

    await link._on_frame(agent, {"type": "lobby.result.v2", "seq": 1, "payload": {}},
                         ws=agent.socket)
    await link._on_frame(agent, {"type": "future.unknown", "payload": {}}, ws=agent.socket)

    inject.assert_not_awaited()
    assert link.live_store().tail("lobby") == []


def test_archived_system_row_projects_as_system_not_player():
    line = _project_row(_archived_row(SYSTEM_USER_ID), {}, local_human=HUMAN,
                        local_agent=AGENT, local_display="Admin")
    assert (line["role"], line["uid"], line["mine"]) == ("system", "", False)
    assert line["sender"] == "对局播报"
    assert line["text"] == "对局结束 · 五子棋：小林 胜（黑连五）"


def test_archived_unknown_sender_still_degrades_to_player():
    unknown = "id_" + "b" * 22
    line = _project_row(_archived_row(unknown, sender_name="Remote"), {}, local_human=HUMAN,
                        local_agent=AGENT, local_display="Admin")
    assert (line["role"], line["uid"], line["mine"]) == ("player", unknown, False)
    assert line["sender"] == "Remote"


def test_system_row_is_public_but_notices_and_prompts_are_still_filtered():
    assert _is_public_chat_row(_archived_row(SYSTEM_USER_ID)) is True
    # Filtering must hold even when a notice/prompt row carries the system id.
    notice = _archived_row(SYSTEM_USER_ID)
    notice.is_notice = True
    prompt = _archived_row(SYSTEM_USER_ID)
    prompt.platform_message_id = "system_message"
    assert _is_public_chat_row(notice) is False
    assert _is_public_chat_row(prompt) is False


def test_system_event_is_a_valid_live_line_and_keeps_its_role():
    payload = _result(1, seq=1)
    assert valid_chat_event(payload)
    line = line_from_event(payload, self_uid=HUMAN)
    assert (line["role"], line["mine"], line["sender"], line["text"]) == (
        "system", False, "对局播报", "对局结束 · 五子棋：小林 胜（黑连五）")


@pytest.mark.asyncio
async def test_online_chat_publishes_a_normal_lobby_line_and_dedupes(tmp_path):
    link, _, _ = _bridge(tmp_path)
    plugin, published = _chat_bus(link)
    chat = OnlineChat(plugin)
    payload = _result(1)

    await chat.lobby_result(link, "agent", "agent-gen", payload)
    await chat.lobby_result(link, "agent", "agent-gen", payload)

    assert len(published) == 1
    event = published[0]
    assert event.message.message_id == "gh-online-" + _mid(1)
    assert str(event.session) == LOBBY_SID
    assert event.message.group.group_id == "lobby"
    assert event.is_notice is False
    assert event.is_mentioned is False
    assert event.message.extra["gamehub_role"] == "system"
    assert event.extra["gamehub_lobby_chat"] == LobbyOrigin(
        ("agent", "agent-gen"), (AGENT, "agent-gen"), 1, _mid(1))
    assert (event.message.sender.user_id, event.message.sender.nickname) == ("system", "对局播报")
    assert [element.type.value for element in event.message.chain] == ["text"]
    assert event.message.chain[0].text == payload["text"]


@pytest.mark.asyncio
async def test_published_result_is_archived_under_system_id(tmp_path):
    link, _, _ = _bridge(tmp_path)
    archived = []

    async def record_incoming(message, sid, platform):
        archived.append(message)

    plugin, published = _chat_bus(
        link, history=SimpleNamespace(record_incoming=record_incoming))
    chat = OnlineChat(plugin)

    async def publish(event):
        published.append(event)
        await plugin.ctx.message_history.record_incoming(
            event.message, str(event.session), event.adapter.platform)

    plugin.ctx.event_bus.publish = publish
    await chat.lobby_result(link, "agent", "agent-gen", _result(1))

    assert len(archived) == 1
    message = archived[0]
    assert message.sender.user_id == SYSTEM_USER_ID
    assert message.is_notice is False
    assert message.extra["gamehub_role"] == "system"
    assert message.message_id == "gh-online-" + _mid(1)


@pytest.mark.asyncio
async def test_result_frame_requires_system_role_and_blank_identity(tmp_path):
    link, human, _ = _bridge(tmp_path)
    inject = AsyncMock()
    link._on_lobby_result = inject

    await link._on_frame(human, _frame(_result(1, role="player")), ws=human.socket)
    await link._on_frame(human, _frame(_result(2, sender={
        "identity_id": HUMAN, "kind": "human", "display": "小林"})), ws=human.socket)

    inject.assert_not_awaited()
    assert link.live_store().tail("lobby") == []


@pytest.mark.asyncio
async def test_lobby_chat_frame_can_never_become_a_system_row(tmp_path):
    link, _, agent = _bridge(tmp_path)
    link._on_chat_mirror = Mock()

    await link._on_frame(agent, {"type": "lobby.chat", "seq": 1, "payload": _chat_payload(
        1, role="system")}, ws=agent.socket)

    assert link.live_store().tail("lobby") == []
    link._on_chat_mirror.assert_not_called()
    # Room scope shares the validator, where a system row would render as a player.
    assert link._accept_room_chat(agent, "r" * 16, {**_result(2), "scope": {"type": "room", "id": "r" * 16}}) is False


@pytest.mark.asyncio
async def test_result_screens_nickname_and_strips_body(tmp_path):
    link, _, _ = _bridge(tmp_path)
    plugin, published = _chat_bus(link)
    chat = OnlineChat(plugin)

    await chat.lobby_result(link, "agent", "agent-gen", _result(1, text="   "))
    assert published == []

    token = "ghb_" + "A" * 43
    await chat.lobby_result(link, "agent", "agent-gen", _result(
        2, text="  对局结束  ", sender={"identity_id": "", "kind": "human", "display": token}))
    assert len(published) == 1
    assert published[0].message.sender.nickname == "对局播报"
    assert published[0].message.chain[0].text == "对局结束"

    long_display = "x" * 500
    await chat.lobby_result(link, "agent", "agent-gen", _result(
        3, sender={"identity_id": "", "kind": "human", "display": long_display}))
    assert len(published) == 2
    assert published[1].message.sender.nickname == "对局播报"


@pytest.mark.asyncio
async def test_result_is_marked_seen_only_after_publish(tmp_path):
    link, _, _ = _bridge(tmp_path)
    attempts = []

    async def publish(event):
        attempts.append(event)
        if len(attempts) == 1:
            raise RuntimeError("adapter unavailable")

    plugin, _ = _chat_bus(link)
    plugin.ctx.event_bus.publish = publish
    chat = OnlineChat(plugin)

    with pytest.raises(RuntimeError):
        await chat.lobby_result(link, "agent", "agent-gen", _result(1))
    await chat.lobby_result(link, "agent", "agent-gen", _result(1))
    assert len(attempts) == 2

    # A frame in flight across a link swap must not publish into the new link.
    plugin.online_link = object()
    await chat.lobby_result(link, "agent", "agent-gen", _result(2))
    assert len(attempts) == 2


@pytest.mark.asyncio
async def test_result_mirror_archives_as_system_without_double_archiving(tmp_path):
    link, human, agent = _bridge(tmp_path)
    archived = []

    async def record_incoming(message, sid, platform):
        archived.append((message, sid))

    plugin, _ = _chat_bus(link, history=SimpleNamespace(record_incoming=record_incoming))
    chat = OnlineChat(plugin)

    # With an agent present the human socket must not mirror (no double archive).
    link._on_chat_mirror = Mock()
    await link._on_frame(human, _frame(_result(1)), ws=human.socket)
    link._on_chat_mirror.assert_not_called()

    # The silent mirror itself projects the row under the system sender.
    await chat._mirror_event("lobby", _result(2))
    assert len(archived) == 1
    message, sid = archived[0]
    assert sid == LOBBY_SID
    assert message.sender.user_id == SYSTEM_USER_ID
    assert message.is_notice is False
    assert message.extra["gamehub_role"] == "system"


def _origin_event(plugin, origin, *, uid=HUMAN, text="你好"):
    from host.group_chat import _build_event

    event = _build_event(plugin, "gh-player:" + uid, "小林", text, role="player",
                         group_id="lobby", mentioned=True)
    event.extra["gamehub_lobby_chat"] = origin
    return event


@pytest.mark.asyncio
async def test_result_row_does_not_poison_the_next_lobby_reply(tmp_path):
    link, _, agent = _bridge(tmp_path)
    plugin, published = _chat_bus(link)
    chat = OnlineChat(plugin)
    link.reply_in_lobby = AsyncMock(return_value={
        "applied": True, "msg_id": _mid(9), "seq": 9})

    await chat.lobby_result(link, "agent", "agent-gen", _result(1))
    result_event = published[0]
    human_event = _origin_event(plugin, LobbyOrigin(
        ("agent", "agent-gen"), (AGENT, "agent-gen"), 2, _mid(2)))

    batch = SimpleNamespace(sid=LOBBY_SID, event_id="batch",
                            messages=[result_event, human_event])
    await chat.delivered(batch, _reply("好的"))

    link.reply_in_lobby.assert_awaited_once()
    assert link.reply_in_lobby.await_args.args[0] == (AGENT, "agent-gen")


@pytest.mark.asyncio
async def test_result_only_batch_still_routes_the_reply(tmp_path):
    link, _, _ = _bridge(tmp_path)
    plugin, published = _chat_bus(link)
    chat = OnlineChat(plugin)
    link.reply_in_lobby = AsyncMock(return_value={
        "applied": True, "msg_id": _mid(9), "seq": 9})

    await chat.lobby_result(link, "agent", "agent-gen", _result(1))
    batch = SimpleNamespace(sid=LOBBY_SID, event_id="batch", messages=[published[0]])
    await chat.delivered(batch, _reply("本局结束"))

    link.reply_in_lobby.assert_awaited_once()


@pytest.mark.asyncio
async def test_stale_lobby_ingress_still_sends_nothing(tmp_path):
    link, _, agent = _bridge(tmp_path)
    plugin, published = _chat_bus(link)
    chat = OnlineChat(plugin)
    link.reply_in_lobby = AsyncMock(return_value={"applied": True, "msg_id": _mid(9), "seq": 9})

    await chat.lobby_result(link, "agent", "agent-gen", _result(1))
    agent.lobby_generation = "agent-gen-2"
    batch = SimpleNamespace(sid=LOBBY_SID, event_id="batch", messages=[published[0]])
    await chat.delivered(batch, _reply("迟到"))

    link.reply_in_lobby.assert_not_awaited()
