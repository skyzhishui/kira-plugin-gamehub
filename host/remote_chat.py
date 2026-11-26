"""Bridge only authenticated, accepted local speech into Kira's chat pipeline."""

from __future__ import annotations

import asyncio
import re
from collections import OrderedDict
from typing import NamedTuple

from .session import GAME_SID, LOBBY_SID, PAGE_USER_ID

if __package__.count("."):
    from ..online import OnlineError, _RID, _SECRET_TEXT
else:  # Standalone plugin tests.
    from online import OnlineError, _RID, _SECRET_TEXT

_MAX_TEXT = 500
_MAX_SEEN = 1024
_SCOPE_KEY = "gamehub_online_chat"
_ROOM_ID = re.compile(r"[a-z2-7]{16}")


class RoomScope(NamedTuple):
    room: str
    generation: str


def remote_scope(item) -> RoomScope | None:
    extra = getattr(item, "extra", None)
    scope = extra.get(_SCOPE_KEY) if isinstance(extra, dict) else None
    return scope if type(scope) is RoomScope else None


def bypass_game_hooks(event) -> bool:
    sid = str(getattr(event, "sid", "") or "")
    if sid == LOBBY_SID:
        return True
    return sid == GAME_SID and any(remote_scope(m) is not None for m in (getattr(event, "messages", None) or [event]))


def _reply_scope(batch) -> RoomScope | None:
    messages = getattr(batch, "messages", None) or [batch]
    scopes = {remote_scope(m) for m in messages}
    if None in scopes or len(scopes) != 1:
        return None
    return scopes.pop()


def _text(value) -> str:
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if not value or len(value) > _MAX_TEXT or _SECRET_TEXT.search(value):
        return ""
    return value


class OnlineChat:
    def __init__(self, plugin) -> None:
        self._plugin = plugin
        self._seen: OrderedDict[tuple, None] = OrderedDict()
        self._terminal: OrderedDict[tuple, str] = OrderedDict()
        self._terminal_lock = asyncio.Lock()

    def is_live(self, scope: RoomScope) -> bool:
        link = getattr(self._plugin, "online_link", None)
        return link is not None and link.room_chat_scope(scope.room) == scope.generation

    async def accepted(self, link, command, room, payload, result, *, generation=None):
        """Called only after the authenticated human transport accepted a write.

        Never subscribe to remote chat here. Authority echoes, replay history,
        quotes and mentions are presentation data, not host conversation input.
        """
        if (command not in ("lobby.chat", "room.chat") or link is not self._plugin.online_link
                or not getattr(self._plugin.settings, "page_chat_enabled", True)
                or result.get("applied") is not True or not isinstance(payload, dict)):
            return
        text = _text(payload.get("text"))
        identity = link.local_chat_identity()
        seq = result.get("version" if command == "lobby.chat" else "chat_seq")
        if not text or not link.safe_chat_text(text) or not isinstance(identity, str) or type(seq) is not int or seq < 1:
            return
        if command == "room.chat" and (not isinstance(room, str) or not _ROOM_ID.fullmatch(room) or generation is None):
            return
        key = (identity, command, room, seq)
        if key in self._seen:
            return
        self._seen[key] = None
        if len(self._seen) > _MAX_SEEN:
            self._seen.popitem(last=False)

        await self._publish(text, RoomScope(room, generation) if command == "room.chat" else None)

    async def terminal(self, link, room: str, generation: str, payload, rid) -> dict:
        if (not isinstance(payload, dict) or payload.keys() != {"text"} or not (text := _text(payload["text"]))
                or not link.safe_chat_text(text)):
            raise OnlineError("invalid_request")
        if rid is not None and (not isinstance(rid, str) or not _RID.fullmatch(rid) or _SECRET_TEXT.search(rid)):
            raise OnlineError("invalid_request")
        if not getattr(self._plugin.settings, "page_chat_enabled", True):
            raise OnlineError("chat_disabled", 403)
        async with self._terminal_lock:
            if link is not self._plugin.online_link or link.terminal_chat_scope(room) != generation:
                raise OnlineError("not_in_room", 409)
            key = (link.local_chat_identity(), room, rid) if rid is not None else None
            previous = self._terminal.get(key)
            if previous is None:
                if not await self._publish(text, RoomScope(room, generation)):
                    raise OnlineError("online_unavailable", 503)
                if key is not None:
                    self._terminal[key] = text
                    if len(self._terminal) > _MAX_SEEN:
                        self._terminal.popitem(last=False)
            elif previous != text:
                raise OnlineError("rid_conflict", 409)
        return {"applied": True, "local_only": True}

    async def _publish(self, text: str, scope: RoomScope | None) -> bool:
        from core.plugin import logger
        from .group_chat import _build_event

        try:
            event = _build_event(self._plugin, PAGE_USER_ID, "Admin", text, role="player",
                                 group_id="room" if scope is not None else "lobby")
            if scope is not None:
                event.extra[_SCOPE_KEY] = scope
            await self._plugin.ctx.event_bus.publish(event)
            return True
        except Exception:
            # The remote write already committed. Do not lie to the client
            # about that success, retry blindly, or log message content.
            logger.warning("GameHub online chat could not enter the host pipeline")
            return False

    async def delivered(self, batch, action) -> None:
        if str(getattr(batch, "sid", "") or "") != GAME_SID:
            return
        scope = _reply_scope(batch)
        if scope is None or not self.is_live(scope) or not getattr(self._plugin.settings, "page_chat_enabled", True):
            return
        from core.chat.message_elements import Text
        from core.plugin import logger

        elements = getattr(action, "message_list", ()) or ()
        text = _text("".join(e.text for e in elements if isinstance(e, Text)))
        # `_stop_online` clears the link as soon as the host stops; a reply that
        # was already in flight must not dereference it here.
        link = getattr(self._plugin, "online_link", None)
        if not text or link is None or not link.safe_chat_text(text):
            return
        try:
            await link.reply_as_agent(scope.room, scope.generation, text)
        except OnlineError:
            logger.warning("GameHub online agent chat was not sent")
