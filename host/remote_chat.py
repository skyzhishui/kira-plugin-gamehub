"""Bridge accepted room speech and live, authoritative lobby speech to Kira."""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections import OrderedDict
from typing import NamedTuple
from weakref import ref

from .lobby_media import LobbyMediaError, attachment
from .session import LOBBY_SID, ONLINE_ROOM_GROUP, ONLINE_ROOM_SID, PAGE_USER_ID, ensure_online_room_session

if __package__.count("."):
    from ..online import LobbyMediaWrite, OnlineError, _LOBBY_MSG_ID, _RID, _SECRET_TEXT, _UID, _matches, _media_ref
else:  # Standalone plugin tests.
    from online import LobbyMediaWrite, OnlineError, _LOBBY_MSG_ID, _RID, _SECRET_TEXT, _UID, _matches, _media_ref

_MAX_TEXT = 500
_MAX_SEEN = 1024
_SCOPE_KEY = "gamehub_online_chat"
ONLINE_NOTICE_GRANT_KEY = "gamehub_online_notice_grant"
_LOBBY_KEY = "gamehub_lobby_chat"
_ROOM_ID = re.compile(r"[a-z2-7]{16}")


class RoomScope(NamedTuple):
    room: str
    generation: str
    link: object
    source: str
    peer_generation: str | None

    def owner_key(self):
        human, agent = ((self.peer_generation, self.generation) if self.source in {"agent", "agent_terminal"}
                        else (self.generation, self.peer_generation))
        return id(self.link), self.room, human, agent, self.source in {"terminal", "agent_terminal"}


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
    return sid == LOBBY_SID


def room_batch_scope(batch) -> RoomScope | None:
    messages = getattr(batch, "messages", None) or [batch]
    scopes = [remote_scope(m) for m in messages]
    scope = scopes[-1]
    if scope is None or any(other is None or other.owner_key() != scope.owner_key() for other in scopes):
        return None
    return scope


def _text(value) -> str:
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if not value or len(value) > _MAX_TEXT or _SECRET_TEXT.search(value):
        return ""
    return value


def _lobby_payload(elements, link, text: str) -> dict:
    from core.chat.message_elements import At, Reply

    payload = {"text": text}
    # Resolve the host's local admin alias to the authority UID.
    targets = (link.local_chat_identity() if e.pid == PAGE_USER_ID else e.pid
               for e in elements if isinstance(e, At))
    mentions = dict.fromkeys(uid for uid in targets if _matches(_UID, uid))
    if mentions:
        payload["mentions"] = [{"identity_id": uid} for uid in list(mentions)[:8]]
    # Forward explicit references only; automatic quoting can bounce replies between agents.
    for element in elements:
        if (isinstance(element, Reply) and _matches(_LOBBY_MSG_ID, element.message_id)
                and (seq := link.lobby_reference(element.message_id)) is not None):
            payload["quote"] = {"seq": seq, "msg_id": element.message_id}
            break
    return payload


class OnlineChat:
    def __init__(self, plugin) -> None:
        self._plugin = plugin
        self._seen: OrderedDict[tuple, None] = OrderedDict()
        self._terminal: OrderedDict[tuple, str] = OrderedDict()
        self._lobby_sent: OrderedDict[tuple, object] = OrderedDict()
        self._lobby_pending: set[tuple] = set()
        self._lobby_media_writes: OrderedDict[tuple, tuple[ref, LobbyMediaWrite, dict, tuple[str, bytes]]] = OrderedDict()
        self._room_sent: OrderedDict[tuple, object] = OrderedDict()
        self._room_pending: set[tuple] = set()
        self._room_writes: OrderedDict[tuple, tuple[object, LobbyMediaWrite, str, tuple[str, bytes] | None]] = OrderedDict()
        self._terminal_lock = asyncio.Lock()

    def room_scope(self, room: str, source: str, generation: str | None = None) -> RoomScope | None:
        link = getattr(self._plugin, "online_link", None)
        if link is None:
            return None
        human = link.room_chat_scope(room)
        agent = link.agent_room_chat_scope(room)
        if source == "terminal":
            own, peer = link.terminal_chat_scope(room), None
        elif source == "agent_terminal":
            own, peer = link.terminal_chat_scope(room, kind="agent"), None
        elif source == "agent":
            own, peer = agent, human
        elif source == "human":
            own, peer = human, agent
        else:
            return None
        if own is None or (generation is not None and generation != own):
            return None
        return RoomScope(room, own, link, source, peer)

    def is_live(self, scope: RoomScope) -> bool:
        if getattr(self._plugin, "online_link", None) is not scope.link:
            return False
        live = self.room_scope(scope.room, scope.source, scope.generation)
        return live is not None and live.owner_key() == scope.owner_key()

    def room_playing(self, scope: RoomScope) -> bool:
        return (scope.source == "human" and self.is_live(scope)
                and (scope.link.role_view("human") or {}).get("status") == "playing")

    async def spectator(self, link, room: str, payload: dict) -> None:
        if link is not self._plugin.online_link or not self._enabled():
            return
        sender, text = payload.get("sender"), payload.get("text")
        if not isinstance(sender, dict) or not isinstance(text, str) or not text.strip():
            return
        if not isinstance(sender.get("identity_id"), str) or not isinstance(sender.get("display"), str):
            return
        from .group_chat import append_spectator_history

        # Both readers may see the same authority broadcast. Reserve one entry
        # by room/seq, not by the receiving role or subscription generation.
        key = (link, room, payload["seq"])
        if key in self._seen:
            return
        self._seen[key] = None
        if len(self._seen) > _MAX_SEEN:
            self._seen.popitem(last=False)
        try:
            await ensure_online_room_session(self._plugin)
            if link is self._plugin.online_link:
                await append_spectator_history(self._plugin, sender["identity_id"], sender["display"], text,
                                               match_id=room, group_id=ONLINE_ROOM_GROUP,
                                               message_id=payload.get("msg_id") or f"{room}:{payload['seq']}")
        except Exception:
            from core.plugin import logger
            logger.warning("GameHub spectator message could not enter host history")

    async def accepted(self, link, command, room, payload, result, *, generation=None):
        """Mirror authenticated room writes; the lobby has a separate live contract."""
        if (command != "room.chat" or link is not self._plugin.online_link
                or not getattr(self._plugin.settings, "page_chat_enabled", True)
                or result.get("applied") is not True or not isinstance(payload, dict)):
            return
        # Accept the authority's optional attachment reference without
        # inventing a local download path. Like the lobby, only text wakes the
        # host; a media-only line stays in the room's own page history.
        if payload.get("media") is not None and _media_ref(payload["media"]) is None:
            return
        text = _text(payload.get("text"))
        identity = link.local_chat_identity()
        seq = result.get("chat_seq")
        if not text or not link.safe_chat_text(text) or not isinstance(identity, str) or type(seq) is not int or seq < 1:
            return
        if not isinstance(room, str) or not _ROOM_ID.fullmatch(room) or generation is None:
            return
        scope = generation if type(generation) is RoomScope else self.room_scope(room, "human", generation)
        if (scope is None or scope.link is not link or scope.source != "human" or scope.room != room
                or not self.is_live(scope)):
            return
        key = (id(link), identity, room, scope.generation, seq)
        if key in self._seen:
            return
        # Reserve before awaiting; a failed publication may retry from the same origin.
        self._seen[key] = None
        published = False
        try:
            published = await self._publish(text, scope, mentioned=self.room_playing(scope))
        finally:
            if not published:
                self._seen.pop(key, None)
        if len(self._seen) > _MAX_SEEN:
            self._seen.popitem(last=False)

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
        # 大厅按普通群聊处理：本机玩家、远端玩家和远端 AI 的每条消息都进管线，
        # `mentioned` 只表示「被本机 AI @ 或引用它的消息」。回不回交给宿主会话
        # 自己的唤醒词/未提及设置，这里既不过滤也不强制触发。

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

    def _lobby_reply_route(self, batch, link):
        if link is None or self._plugin.online_link is not link or not self._enabled():
            return None
        scope = link.lobby_agent_scope()
        origins = [_lobby_origin(message) for message in (getattr(batch, "messages", None) or [batch])]
        if scope is None or any(origin is None or origin.agent != scope or not link.lobby_ingress_live(*origin.ingress)
                                for origin in origins):
            return None
        return scope, {origin.ingress for origin in origins}

    async def register_lobby_media_tags(self, batch, tags) -> None:
        """Only the scoped lobby may generate native media for this adapter."""
        if str(getattr(batch, "sid", "") or "") != LOBBY_SID:
            return
        # Kira's higher-priority stock hook reads event capabilities directly.
        # Replace its media tags (including selfie, which can read paths) even
        # when this batch is stale or no compatible provider is configured.
        # Keep the stock sticker tag: it only loads host-configured stickers.
        tags.unregister("img", "selfie", "record")
        link = self._plugin.online_link
        route = self._lobby_reply_route(batch, link)
        if route is None:
            return
        from .lobby_media_tags import register_lobby_media

        await register_lobby_media(self._plugin.ctx, batch.sid, tags, batch.supported_elements,
                                   current=lambda: self._lobby_reply_route(batch, link) == route)

    async def terminal(self, link, room: str, generation: str, payload, rid) -> dict:
        if (not isinstance(payload, dict) or payload.keys() != {"text"} or not (text := _text(payload["text"]))
                or not link.safe_chat_text(text)):
            raise OnlineError("invalid_request")
        if rid is not None and (not isinstance(rid, str) or not _RID.fullmatch(rid) or _SECRET_TEXT.search(rid)):
            raise OnlineError("invalid_request")
        if not getattr(self._plugin.settings, "page_chat_enabled", True):
            raise OnlineError("chat_disabled", 403)
        async with self._terminal_lock:
            scope = self.room_scope(room, "terminal", generation)
            if link is not self._plugin.online_link or scope is None or generation is None:
                raise OnlineError("not_in_room", 409)
            key = (id(link), room, scope.generation, rid) if rid is not None else None
            previous = self._terminal.get(key)
            if previous is None:
                # Terminal chat is local, but uses the same stock wake gate as the lobby.
                if not await self._publish(text, scope, mentioned=False):
                    raise OnlineError("online_unavailable", 503)
                if key is not None:
                    self._terminal[key] = text
                    if len(self._terminal) > _MAX_SEEN:
                        self._terminal.popitem(last=False)
            elif previous != text:
                raise OnlineError("rid_conflict", 409)
        return {"applied": True, "local_only": True}

    async def _publish(self, text: str, scope: RoomScope, *, mentioned: bool | None = None) -> bool:
        from core.plugin import logger
        from .group_chat import _build_event

        try:
            await ensure_online_room_session(self._plugin)
            if not self.is_live(scope):
                return False
            event = _build_event(self._plugin, PAGE_USER_ID, "Admin", text, role="player", mentioned=mentioned,
                                 group_id=ONLINE_ROOM_GROUP, match_id=scope.room)
            event.extra[_SCOPE_KEY] = scope
            await self._plugin.ctx.event_bus.publish(event)
            return True
        except Exception:
            # The remote write already committed. Do not lie to the client
            # about that success, retry blindly, or log message content.
            logger.warning("GameHub online chat could not enter the host pipeline")
            return False

    async def delivered_direct(self, action) -> None:
        """Forward a sticker send observed by the lobby adapter, with or without a reply batch."""
        from core.chat.message_elements import Sticker, Text
        from core.plugin import logger

        try:
            link = getattr(self._plugin, "online_link", None)
            if link is None or not self._enabled():
                return
            elements = getattr(action, "message_list", ()) or ()
            if not any(isinstance(element, Sticker) for element in elements):
                return
            raw_text = "".join(e.text for e in elements if isinstance(e, Text))
            text = _text(raw_text)
            # 纯空白正文 + 合法附件按纯媒体发送；非空但不可安全转发的正文
            # （凭据样式/超长）仍然整条丢弃，不能只把附件发出去。
            if (raw_text.strip() and not text) or (text and not link.safe_chat_text(text)):
                return
            scope = link.lobby_agent_scope()
            ingress = link.lobby_live_ingress()
            if scope is None or not ingress:
                return
            media = await asyncio.to_thread(attachment, elements)
            if not text and media is None:
                return
            await link.reply_in_lobby(
                scope, ingress, _lobby_payload(elements, link, text), media=media,
                write=LobbyMediaWrite() if media is not None else None,
                current=lambda: self._plugin.online_link is link and self._enabled(),
            )
        except (LobbyMediaError, OnlineError):
            logger.warning("GameHub online agent sticker was not sent")
        except Exception:  # A failed mirror must not fail the host adapter send.
            logger.warning("GameHub online agent sticker was not sent (unexpected error)")

    async def delivered(self, batch, action) -> None:
        sid = str(getattr(batch, "sid", "") or "")
        if sid not in (ONLINE_ROOM_SID, LOBBY_SID) or not self._enabled():
            return
        from core.chat.message_elements import Image, Record, Sticker, Text
        from core.plugin import logger

        elements = getattr(action, "message_list", ()) or ()
        if sid == LOBBY_SID and any(isinstance(element, Sticker) for element in elements):
            return  # The adapter sink owns all lobby sticker sends.
        raw_text = "".join(e.text for e in elements if isinstance(e, Text))
        text = _text(raw_text)
        # `_stop_online` clears the link as soon as the host stops; a reply that
        # was already in flight must not dereference it here.
        link = getattr(self._plugin, "online_link", None)
        if link is None or (text and not link.safe_chat_text(text)):
            return
        try:
            if sid == ONLINE_ROOM_SID:
                scope = room_batch_scope(batch)
                if scope is None or scope.source in {"terminal", "agent_terminal"} or not self.is_live(scope):
                    return
                # An element that cannot become a valid attachment must not
                # degrade into a text-only send (same contract as the lobby).
                # 空白正文 + 合法附件按纯媒体发送；非空但不可安全转发的正文
                # （凭据样式/超长）仍然整条丢弃。
                if raw_text.strip() and not text:
                    return
                media = (await asyncio.to_thread(attachment, elements)
                         if any(isinstance(e, (Image, Record, Sticker)) for e in elements) else None)
                if media is None and not text:
                    return
                key = (scope.owner_key(), id(action))
                previous = self._room_sent.get(key)
                if (previous() if isinstance(previous, ref) else previous) is action or key in self._room_pending:
                    return
                self._room_pending.add(key)
                try:
                    def current():
                        return self._plugin.online_link is link and self.is_live(scope) and self._enabled()

                    if not current():
                        return
                    signature = (media.kind, hashlib.sha256(media.data).digest()) if media is not None else None
                    prior = self._room_writes.get(key)
                    if prior is not None and (prior[0]() if isinstance(prior[0], ref) else prior[0]) is not action:
                        prior = None
                    if prior is None:
                        write = LobbyMediaWrite()
                        self._room_writes[key] = ref(action) if media is not None else action, write, text, signature
                        self._room_writes.move_to_end(key)
                        if len(self._room_writes) > _MAX_SEEN:
                            self._room_writes.popitem(last=False)
                    else:
                        # A retry needs the original request, including any staged media ID.
                        _, write, original_text, original_signature = prior
                        if signature != original_signature or text != original_text:
                            return
                    applied = await link.reply_as_agent(scope.room, scope.generation, text,
                                                        media=media, write=write, current=current)
                    if applied:
                        self._room_writes.pop(key, None)
                        self._room_sent[key] = ref(action) if media is not None else action
                        self._room_sent.move_to_end(key)
                        if len(self._room_sent) > _MAX_SEEN:
                            self._room_sent.popitem(last=False)
                finally:
                    self._room_pending.discard(key)
            else:
                route = self._lobby_reply_route(batch, link)
                if route is None or (raw_text.strip() and not text):
                    return
                scope, ingress = route
                event_id = getattr(batch, "event_id", None)
                if not isinstance(event_id, str) or not event_id:
                    return
                key = (event_id, id(action))
                previous = self._lobby_sent.get(key)
                if (previous() if isinstance(previous, ref) else previous) is action or key in self._lobby_pending:
                    return
                payload = _lobby_payload(elements, link, text)
                self._lobby_pending.add(key)
                try:
                    media = (await asyncio.to_thread(attachment, elements)
                             if any(isinstance(e, (Image, Record)) for e in elements) else None)
                    if self._lobby_reply_route(batch, link) != route or (not text and media is None):
                        return
                    prior = self._lobby_media_writes.get(key)
                    if prior is not None and prior[0]() is not action:
                        prior = None
                    if media is None:
                        if prior is not None:
                            return
                        applied = await link.reply_in_lobby(scope, ingress, payload)
                    else:
                        signature = (media.kind, hashlib.sha256(media.data).digest())
                        if prior is None:
                            write = LobbyMediaWrite()
                            self._lobby_media_writes[key] = ref(action), write, payload, signature
                            self._lobby_media_writes.move_to_end(key)
                            if len(self._lobby_media_writes) > _MAX_SEEN:
                                self._lobby_media_writes.popitem(last=False)
                        else:
                            # A retry needs both the original media ID and the original command payload.
                            _, write, original_payload, original_signature = prior
                            if signature != original_signature or payload["text"] != original_payload["text"]:
                                return
                            payload = original_payload
                        applied = await link.reply_in_lobby(
                            scope, ingress, payload, media=media, write=write,
                            current=lambda: self._plugin.online_link is link and self._enabled(),
                        )
                    if applied:
                        self._lobby_media_writes.pop(key, None)
                        self._lobby_sent[key] = ref(action) if media is not None else action
                        self._lobby_sent.move_to_end(key)
                        if len(self._lobby_sent) > _MAX_SEEN:
                            self._lobby_sent.popitem(last=False)
                finally:
                    self._lobby_pending.discard(key)
        except (LobbyMediaError, OnlineError):
            logger.warning("GameHub online agent chat was not sent")
