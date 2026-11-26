"""The online reply bridge must survive the host stopping between two hooks."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from host.remote_chat import OnlineChat, RoomScope
from host.session import GAME_SID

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