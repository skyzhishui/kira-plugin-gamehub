"""Bridge accepted room speech and live, authoritative lobby speech to Kira."""

from __future__ import annotations

import asyncio
import re
from collections import OrderedDict
from typing import NamedTuple

from .session import GAME_SID, LOBBY_SID, PAGE_USER_ID

if __package__.count("."):
    from ..online import OnlineError, _LOBBY_MSG_ID, _RID, _SECRET_TEXT, _UID, _matches
else:  # Standalone plugin tests.
    from online import OnlineError, _LOBBY_MSG_ID, _RID, _SECRET_TEXT, _UID, _matches

_MAX_TEXT = 500
_MAX_SEEN = 1024
_SCOPE_KEY = "gamehub_online_chat"
_LOBBY_KEY = "gamehub_lobby_chat"
_ROOM_ID = re.compile(r"[a-z2-7]{16}")


class RoomScope(NamedTuple):
    room: str
    generation: str


class LobbyOrigin(NamedTuple):
    ingress: tuple[str, str]
    agent: tuple[str, str] | None
    seq: int
    msg_id: str


def _lobby_origin(item) -> LobbyOrigin | None:
    extra = getattr(item, "extra", None)
    origin = extra.get(_LOBBY_KEY) if isinstance(extra, dict) else None
    return origin if type(origin) is LobbyOrigin else None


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
        self._lobby_sent: OrderedDict[tuple, object] = OrderedDict()
        self._lobby_pending: set[tuple] = set()
        self._terminal_lock = asyncio.Lock()

    def is_live(self, scope: RoomScope) -> bool:
        link = getattr(self._plugin, "online_link", None)
        return link is not None and link.room_chat_scope(scope.room) == scope.generation

    async def accepted(self, link, command, room, payload, result, *, generation=None):
        """Mirror authenticated room writes; the lobby has a separate live contract."""
        if (command != "room.chat" or link is not self._plugin.online_link
                or not getattr(self._plugin.settings, "page_chat_enabled", True)
                or result.get("applied") is not True or not isinstance(payload, dict)):
            return
        text = _text(payload.get("text"))
        identity = link.local_chat_identity()
        seq = result.get("chat_seq")
        if not text or not link.safe_chat_text(text) or not isinstance(identity, str) or type(seq) is not int or seq < 1:
            return
        if not isinstance(room, str) or not _ROOM_ID.fullmatch(room) or generation is None:
            return
        key = (identity, command, room, seq)
        if key in self._seen:
            return
        self._seen[key] = None
        if len(self._seen) > _MAX_SEEN:
            self._seen.popitem(last=False)

        await self._publish(text, RoomScope(room, generation))

    def _enabled(self) -> bool:
        return getattr(self._plugin.settings, "page_chat_enabled", True)

    async def lobby(self, link, kind: str, generation: str, payload: dict, sender: dict) -> None:
        if link is not self._plugin.online_link or not self._enabled() or not link.lobby_ingress_live(kind, generation):
            return
        scope = link.lobby_agent_scope()
        if scope is None:
            return  # The authority displays the message, but there is no reply path.
        text = _text(payload.get("text"))
        mentions = payload.get("mentions")
        agent_uid = scope[0]
        if not text or not link.safe_chat_text(text) or not isinstance(mentions, list) or len(mentions) > 8:
            return
        if any(not isinstance(m, dict) or not _matches(_UID, m.get("identity_id")) for m in mentions):
            return
        quote = payload.get("quote")
        if not (isinstance(quote, dict) and type(quote.get("seq")) is int and 0 < quote["seq"] < payload["seq"]
                and _matches(_LOBBY_MSG_ID, quote.get("msg_id"))):
            quote = None
        at = any(m["identity_id"] == agent_uid for m in mentions)
        quote_only = not at and quote is not None and link.lobby_reference(quote["msg_id"], own=True) == quote["seq"]
        mentioned = at or quote_only
        if kind != "human" and not mentioned:
            return

        from core.chat.message_elements import At, Reply
        from .group_chat import _build_event

        def hint(value, limit):
            return value if isinstance(value, str) and len(value) <= limit and link.safe_chat_text(value) else None

        refs = [At(m["identity_id"], hint(m.get("display"), 128)) for m in mentions]
        if quote is not None:
            refs.append(Reply(quote["msg_id"], message_content=hint(quote.get("excerpt"), 160)))

        origin = LobbyOrigin((kind, generation), scope, payload["seq"], payload["msg_id"])
        event = _build_event(self._plugin, PAGE_USER_ID if kind == "human" else sender["identity_id"],
                             "Admin" if kind == "human" else hint(sender["display"], 128) or "Player",
                             text, role="agent" if sender["kind"] == "agent" else "player",
                             group_id="lobby", message_id=origin.msg_id,
                             self_id=agent_uid, mentioned=mentioned, references=refs)
        event.extra[_LOBBY_KEY] = origin
        await self._plugin.ctx.event_bus.publish(event)

    def fence_lobby_event(self, event) -> None:
        origin = _lobby_origin(event)
        if origin is None:
            return
        link = self._plugin.online_link
        if (link is None or not self._enabled() or not link.lobby_ingress_live(*origin.ingress)
                or origin.agent is None or link.lobby_agent_scope() != origin.agent):
            event.stop()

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

    async def _publish(self, text: str, scope: RoomScope) -> bool:
        from core.plugin import logger
        from .group_chat import _build_event

        try:
            event = _build_event(self._plugin, PAGE_USER_ID, "Admin", text, role="player")
            event.extra[_SCOPE_KEY] = scope
            await self._plugin.ctx.event_bus.publish(event)
            return True
        except Exception:
            # The remote write already committed. Do not lie to the client
            # about that success, retry blindly, or log message content.
            logger.warning("GameHub online chat could not enter the host pipeline")
            return False

    async def delivered(self, batch, action) -> None:
        sid = str(getattr(batch, "sid", "") or "")
        if sid not in (GAME_SID, LOBBY_SID) or not self._enabled():
            return
        from core.chat.message_elements import At, Reply, Text
        from core.plugin import logger

        elements = getattr(action, "message_list", ()) or ()
        text = _text("".join(e.text for e in elements if isinstance(e, Text)))
        # `_stop_online` clears the link as soon as the host stops; a reply that
        # was already in flight must not dereference it here.
        link = getattr(self._plugin, "online_link", None)
        if not text or link is None or not link.safe_chat_text(text):
            return
        try:
            if sid == GAME_SID:
                scope = _reply_scope(batch)
                if scope is not None and self.is_live(scope):
                    await link.reply_as_agent(scope.room, scope.generation, text)
            else:
                messages = getattr(batch, "messages", None) or [batch]
                origins = [_lobby_origin(message) for message in messages]
                scope = link.lobby_agent_scope()
                if scope is None or any(item is None or item.agent != scope or not link.lobby_ingress_live(*item.ingress)
                                        for item in origins):
                    return
                event_id = getattr(batch, "event_id", None)
                if not isinstance(event_id, str) or not event_id:
                    return
                key = (event_id, id(action))
                if key in self._lobby_sent or key in self._lobby_pending:
                    return
                # Only explicit references from the model are sent; automatic
                # quoting could bounce an otherwise plain reply between agents.
                payload = {"text": text}
                # Kira sees accepted local player messages under its native
                # admin sender ID; resolve that alias to the authority UID.
                targets = (link.local_chat_identity() if e.pid == PAGE_USER_ID else e.pid
                           for e in elements if isinstance(e, At))
                mentions = dict.fromkeys(uid for uid in targets if _matches(_UID, uid))
                if mentions:
                    payload["mentions"] = [{"identity_id": uid} for uid in list(mentions)[:8]]
                for element in elements:
                    if (isinstance(element, Reply) and _matches(_LOBBY_MSG_ID, element.message_id)
                            and (seq := link.lobby_reference(element.message_id)) is not None):
                        payload["quote"] = {"seq": seq, "msg_id": element.message_id}
                        break
                self._lobby_pending.add(key)
                try:
                    if await link.reply_in_lobby(scope, {item.ingress for item in origins}, payload):
                        self._lobby_sent[key] = action
                        if len(self._lobby_sent) > _MAX_SEEN:
                            self._lobby_sent.popitem(last=False)
                finally:
                    self._lobby_pending.discard(key)
        except OnlineError:
            logger.warning("GameHub online agent chat was not sent")
