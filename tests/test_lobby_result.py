"""``lobby.result`` frame: validate, mirror once, inject once as a normal line."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from chat_history import SYSTEM_USER_ID, _is_public_chat_row, _project_row, line_from_event
from host.remote_chat import OnlineChat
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


def _bridge(tmp_path):
    link = OnlineLink(tmp_path)
    human = _Role("human", HUMAN, socket=SimpleNamespace(closed=False), lobby_generation="human-gen")
    agent = _Role("agent", AGENT, socket=SimpleNamespace(closed=False), lobby_generation="agent-gen")
    for role in (human, agent):
        role.ready.set()
        link._roles[role.kind] = role
    return link, human, agent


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
    assert inject.await_args.args[0]["msg_id"] == _mid(1)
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

    await link._on_frame(human, _frame(_result(1)), ws=human.socket)

    inject.assert_not_awaited()
    assert [row["msg_id"] for row in link.live_store().tail("lobby")] == [_mid(1)]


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
    notice = SimpleNamespace(is_notice=True, platform_message_id="gh-online-" + _mid(2))
    prompt = SimpleNamespace(is_notice=False, platform_message_id="system_message")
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
    published = []

    async def publish(event):
        published.append(event)

    plugin = SimpleNamespace(
        online_link=link,
        settings=SimpleNamespace(page_chat_enabled=True),
        ctx=SimpleNamespace(event_bus=SimpleNamespace(publish=publish),
                            adapter_mgr=SimpleNamespace(
                                get_adapter=lambda _: SimpleNamespace(info=adapter_info()))),
    )
    chat = OnlineChat(plugin)
    payload = _result(1)

    await chat.lobby_result(payload)
    await chat.lobby_result(payload)

    assert len(published) == 1
    event = published[0]
    assert event.message.message_id == "gh-online-" + _mid(1)
    assert str(event.session) == LOBBY_SID
    assert event.message.group.group_id == "lobby"
    assert event.is_notice is False
    assert event.is_mentioned is False
    assert event.message.extra["gamehub_role"] == "system"
    assert "gamehub_lobby_chat" not in event.message.extra
    assert (event.message.sender.user_id, event.message.sender.nickname) == ("system", "对局播报")
    assert [element.type.value for element in event.message.chain] == ["text"]
    assert event.message.chain[0].text == payload["text"]