"""Bridge accepted room speech and live, authoritative lobby speech to Kira."""

from __future__ import annotations

import asyncio
import hashlib
import re
import time
from collections import OrderedDict
from typing import NamedTuple
from weakref import ref

from .lobby_media import LobbyMediaError, attachment
from .session import LOBBY_SID, ONLINE_ROOM_GROUP, ONLINE_ROOM_SID, PAGE_USER_ID, ensure_online_room_session

if __package__.count("."):
    from ..chat_history import (AGENT_USER_PREFIX, GH_ONLINE_PREFIX, PLAYER_USER_PREFIX, SPECTATOR_USER_PREFIX,
                                SYSTEM_USER_ID)
    from ..live_chat import room_store_key
    from ..online import LobbyMediaWrite, OnlineError, _LOBBY_MSG_ID, _RID, _SECRET_TEXT, _UID, _matches, _media_ref
else:  # Standalone plugin tests.
    from chat_history import (AGENT_USER_PREFIX, GH_ONLINE_PREFIX, PLAYER_USER_PREFIX, SPECTATOR_USER_PREFIX,
                              SYSTEM_USER_ID)
    from live_chat import room_store_key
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


def _hint(link, value, limit: int) -> str | None:
    """A bounded, credential-free display name, or None when unusable."""
    return value if (isinstance(value, str) and len(value) <= limit
                     and link.safe_chat_text(value)) else None


def _local_display(link) -> str:
    """This install's online nickname for its own human.

    A line accepted by the authority is archived and published under the name
    peers already see ("saku"), never the host page's fixed "Admin" alias.
    Falls back only when the online profile is unavailable.
    """
    get = getattr(link, "self_display", None)
    if callable(get):
        try:
            display = get("human")
        except Exception:  # a partial link still has to archive the accepted line
            display = ""
        if isinstance(display, str) and display.strip():
            return display.strip()
    return "Admin"


def _lobby_payload(elements, link, text: str) -> dict:
    from core.chat.message_elements import At, Reply

    payload = {"text": text}
    # Resolve the host's local admin alias to the authority UID.
    targets = (link.local_chat_identity() if e.pid == PAGE_USER_ID else e.pid
               for e in elements if isinstance(e, At))
    mentions = dict.fromkeys(uid for uid in targets if _matches(_UID, uid))
    if mentions:
        payload["mentions"] = [{"identity_id": uid} for uid in list(mentions)[:8]]
    # Forward explicit references only; the authority accepts just the msg_id.
    for element in elements:
        if isinstance(element, Reply) and _matches(_LOBBY_MSG_ID, element.message_id):
            payload["quote"] = {"msg_id": element.message_id}
            break
    return payload


def _quote_id(payload: dict) -> str | None:
    quote = payload.get("quote") if isinstance(payload, dict) else None
    if (isinstance(quote, dict) and quote.keys() == {"msg_id"}
            and _matches(_LOBBY_MSG_ID, quote.get("msg_id"))):
        return quote["msg_id"]
    return None


def _quote_excerpt(link, scope: str, msg_id: str) -> str | None:
    """Resolve a quote only inside the current live window / own-line index."""
    if scope == "lobby" and (own := link.own_lobby_excerpt(msg_id)) is not None:
        return own[0][:160] or None
    store = link.live_store()
    event = store.find("lobby" if scope == "lobby" else room_store_key(scope), msg_id)
    if not isinstance(event, dict):
        return None
    text = event.get("text")
    return text[:160] if isinstance(text, str) and text else None


def _roster_displays(link) -> dict[str, str | None]:
    """Authority displays for local mentions; never trust the page payload."""
    getter = getattr(link, "state", None)
    try:
        state = getter() if callable(getter) else None
    except Exception:  # noqa: BLE001 - a missing snapshot degrades to no nickname
        return {}
    lobby = state.get("lobby") if isinstance(state, dict) else None
    displays: dict[str, str | None] = {}
    for row in (lobby or {}).get("roster") or ():
        if not isinstance(row, dict):
            continue
        uid, display = row.get("identity_id"), row.get("display")
        if isinstance(uid, str):
            displays[uid] = display if isinstance(display, str) else None
    return displays


class OnlineChat:
    def __init__(self, plugin) -> None:
        self._plugin = plugin
        self._seen: OrderedDict[tuple, None] = OrderedDict()
        self._terminal: OrderedDict[tuple, str] = OrderedDict()
        self._lobby_sent: OrderedDict[tuple, object] = OrderedDict()
        self._lobby_pending: set[tuple] = set()
        # ACK-derived authority ids for the adapter-owned lobby sticker send.
        # The host row is created before the adapter ACK, so its delivery hook
        # looks the id up here instead of sending the sticker a second time.
        self._direct_lobby: OrderedDict[int, tuple[int, object, str]] = OrderedDict()
        self._lobby_media_writes: OrderedDict[tuple, tuple[ref, LobbyMediaWrite, dict, tuple[str, bytes]]] = OrderedDict()
        self._room_sent: OrderedDict[tuple, object] = OrderedDict()
        self._room_pending: set[tuple] = set()
        self._room_writes: OrderedDict[tuple, tuple[object, LobbyMediaWrite, str, tuple[str, bytes] | None]] = OrderedDict()
        self._terminal_lock = asyncio.Lock()
        self._mirror_seen: OrderedDict[tuple[str, str], None] = OrderedDict()
        self._mirror_pending: set[tuple[str, str]] = set()
        self._mirror_tasks: set[asyncio.Task] = set()
        self._ack_lobby_seen: OrderedDict[tuple[str, str], None] = OrderedDict()
        # Authority game-result ids already injected, so a reconnect/replay
        # cannot publish the same broadcast twice.
        self._result_seen: OrderedDict[str, None] = OrderedDict()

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
        """ACK-triggered local room write: trigger the host or archive silently."""
        if (command != "room.chat" or link is not self._plugin.online_link
                or not self._enabled() or not isinstance(result, dict)
                or result.get("applied") is not True or not isinstance(payload, dict)):
            return
        if payload.get("media") is not None and _media_ref(payload["media"]) is None:
            return
        text = _text(payload.get("text"))
        identity = link.local_chat_identity()
        msg_id, seq = result.get("msg_id"), result.get("chat_seq")
        if (not text or not link.safe_chat_text(text) or not isinstance(identity, str)
                or not _matches(_LOBBY_MSG_ID, msg_id) or type(seq) is not int or seq < 1):
            return
        if not isinstance(room, str) or not _ROOM_ID.fullmatch(room) or generation is None:
            return
        scope = generation if type(generation) is RoomScope else self.room_scope(room, "human", generation)
        if (scope is None or scope.link is not link or scope.source != "human" or scope.room != room
                or not self.is_live(scope)):
            return
        key = (id(link), identity, room, scope.generation, msg_id)
        if key in self._seen:
            return
        # Reserve before awaiting; a failed publication may retry from the same origin.
        self._seen[key] = None
        published = False
        try:
            if self.room_playing(scope):
                published = await self._publish(
                    text, scope, mentioned=True, message_id=GH_ONLINE_PREFIX + msg_id,
                    references=self._references(link, payload, scope.room),
                )
            else:
                await self._archive_line(
                    link, scope=room, msg_id=msg_id, text=text, uid=PAGE_USER_ID,
                    display=_local_display(link), role="player", quote=_quote_id(payload),
                )
                published = True
        finally:
            if not published:
                self._seen.pop(key, None)
        if len(self._seen) > _MAX_SEEN:
            self._seen.popitem(last=False)

    async def acknowledged_lobby(self, link, payload: dict, result: dict) -> None:
        """ACK-triggered local lobby write: the host pipeline owns persistence."""
        if (link is not self._plugin.online_link or not self._enabled()
                or not isinstance(payload, dict) or not isinstance(result, dict)
                or result.get("applied") is not True):
            return
        text = _text(payload.get("text"))
        msg_id, seq = result.get("msg_id"), result.get("seq")
        if not text or not link.safe_chat_text(text) or not _matches(_LOBBY_MSG_ID, msg_id):
            return
        key = ("lobby", msg_id)
        if key in self._ack_lobby_seen:
            return
        self._ack_lobby_seen[key] = None
        if len(self._ack_lobby_seen) > _MAX_SEEN:
            self._ack_lobby_seen.popitem(last=False)
        link.remember_own_lobby(msg_id, text, _local_display(link))
        # Same mention semantics as live remote lines: an explicit @ for this
        # agent or a quote of one of this connection's own lines.
        scope = link.lobby_agent_scope()
        displays = _roster_displays(link)
        mentions = [{**item, "display": displays.get(item["identity_id"])}
                    for item in (payload.get("mentions") or [])[:8]
                    if isinstance(item, dict) and _matches(_UID, item.get("identity_id"))]
        quote_id = _quote_id(payload)
        at = scope is not None and any(item["identity_id"] == scope[0] for item in mentions)
        mentioned = at or (quote_id is not None and link.is_own_lobby(quote_id))
        from .group_chat import _build_event

        event = _build_event(
            self._plugin, PAGE_USER_ID, _local_display(link), text, role="player", group_id="lobby",
            message_id=GH_ONLINE_PREFIX + msg_id, self_id=link.lobby_agent_uid() or "gamehub-ai",
            mentioned=mentioned,
            references=self._references(link, {**payload, "mentions": mentions}, "lobby"),
        )
        # The ACK's origin lets the reply batch resolve this line to the live
        # agent ingress; using the human ingress would make the route stale as
        # soon as that browser subscription changes.
        if scope is not None and type(seq) is int and 0 < seq < (1 << 63):
            event.extra[_LOBBY_KEY] = LobbyOrigin(("agent", scope[1]), scope, seq, msg_id)
        try:
            await self._plugin.ctx.event_bus.publish(event)
        except Exception:
            self._ack_lobby_seen.pop(key, None)
            raise

    def _references(self, link, payload: dict, scope: str) -> list:
        from core.chat.message_elements import At, Reply

        refs = []
        mentions = payload.get("mentions") if isinstance(payload, dict) else None
        if isinstance(mentions, list):
            for item in mentions[:8]:
                if not isinstance(item, dict) or not _matches(_UID, item.get("identity_id")):
                    continue
                display = item.get("display")
                refs.append(At(item["identity_id"],
                               display if isinstance(display, str) and len(display) <= 128 else None))
        quote_id = _quote_id(payload)
        if quote_id is not None:
            refs.append(Reply(quote_id, message_content=_quote_excerpt(link, scope, quote_id)))
        return refs

    def chat_mirror(self, scope: str, event: dict) -> None:
        """Silent all-role mirror for room and agent-absent lobby frames."""
        task = asyncio.create_task(self._mirror_event(scope, event))
        self._mirror_tasks.add(task)
        task.add_done_callback(self._mirror_tasks.discard)

    async def _mirror_event(self, scope: str, event: dict) -> None:
        link = self._plugin.online_link
        if link is None or not self._enabled() or not isinstance(scope, str) or not isinstance(event, dict):
            return
        msg_id, sender = event.get("msg_id"), event.get("sender")
        if not _matches(_LOBBY_MSG_ID, msg_id) or not isinstance(sender, dict):
            return
        uid, kind = sender.get("identity_id"), sender.get("kind")
        system = event.get("role") == "system"
        if system:
            # A result broadcast is only ever a lobby line and always projects
            # under the bare system id, never as a player.
            if scope != "lobby":
                return
        elif not _matches(_UID, uid) or kind not in ("human", "agent"):
            return
        spectator = scope != "lobby" and event.get("role") == "spectator"
        if not system and kind == "human" and uid == link.local_chat_identity() and not spectator:
            return  # local player is persisted by its ACK
        if not system and kind == "agent" and uid == link.lobby_agent_uid():
            return  # local AI outbound is persisted by the host send chain
        if scope == "lobby":
            sid, group = LOBBY_SID, "lobby"
        elif _ROOM_ID.fullmatch(scope):
            sid, group = ONLINE_ROOM_SID, ONLINE_ROOM_GROUP
        else:
            return
        key = (scope, msg_id)
        if key in self._mirror_seen or key in self._mirror_pending:
            return
        self._mirror_pending.add(key)
        try:
            media = event.get("media")
            queue = getattr(self._plugin, "queue_online_media", None)
            queued = queue(media) if isinstance(media, dict) and callable(queue) else None
            if queued is not None and hasattr(queued, "__await__"):
                try:
                    await asyncio.shield(queued)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass  # cache failure degrades to text/placeholder
            text = _text(event.get("text")) or ""
            chain = self._chain(link, text, media, event.get("quote"), scope)
            if not chain:
                return
            if system:
                archive_uid, archive_role = SYSTEM_USER_ID, "system"
                # Same bounded, credential-free name as the injection path, with
                # the same 「对局播报」 fallback: an empty or unusable display must
                # not archive the broadcast under another identity's name.
                archive_display = _hint(link, sender.get("display"), 128) or "对局播报"
            else:
                prefix = (SPECTATOR_USER_PREFIX if spectator
                          else PLAYER_USER_PREFIX if kind == "human" else AGENT_USER_PREFIX)
                archive_uid, archive_role = prefix + uid, ("spectator" if spectator else kind)
                archive_display = sender.get("display") if isinstance(sender.get("display"), str) else ""
            await self._archive_now(link, sid=sid, group=group, message_id=GH_ONLINE_PREFIX + msg_id,
                                    chain=chain, uid=archive_uid,
                                    display=archive_display,
                                    timestamp=event.get("ts"), role=archive_role,
                                    match_id=scope if scope != "lobby" else "")
            self._mirror_seen[key] = None
            if len(self._mirror_seen) > _MAX_SEEN:
                self._mirror_seen.popitem(last=False)
        finally:
            self._mirror_pending.discard(key)

    async def _archive_line(self, link, *, scope: str, msg_id: str, text: str, uid: str,
                            display: str, role: str, quote: str | None = None) -> None:
        sid, group = (LOBBY_SID, "lobby") if scope == "lobby" else (ONLINE_ROOM_SID, ONLINE_ROOM_GROUP)
        chain = self._chain(link, text, None, quote, scope)
        if not chain:
            return
        await self._archive_now(link, sid=sid, group=group, message_id=GH_ONLINE_PREFIX + msg_id,
                                chain=chain, uid=uid, display=display, timestamp=int(time.time()),
                                role=role, match_id=scope if scope != "lobby" else "")

    def _chain(self, link, text: str, media, quote, scope: str) -> list:
        from core.chat.message_elements import Json, Reply, Text

        chain = []
        if text:
            chain.append(Text(text))
        if isinstance(ref := _media_ref(media), dict):
            # The host archives native files by content digest, not by authority ID.
            # Keep the wire reference first for the online history projection.
            chain.append(Json(ref))
            element = self._media_element(ref)
            if element is not None:
                chain.append(element)
        quote_id = _quote_id({"quote": quote}) if isinstance(quote, dict) else (
            quote if isinstance(quote, str) else None)
        if quote_id is not None and _matches(_LOBBY_MSG_ID, quote_id):
            chain.append(Reply(quote_id, message_content=_quote_excerpt(link, scope, quote_id)))
        return chain

    def _media_element(self, media):
        store = getattr(self._plugin, "online_media", None)
        if store is None or not isinstance(media, dict):
            return None
        kind, media_id = media.get("kind"), media.get("media_id")
        path = store.locate(kind, media_id)
        if path is None:
            return None
        from core.chat.message_elements import Image, Record

        mime = store.content_type(kind, media_id)
        return Record(str(path), mime=mime) if kind == "voice" else Image(str(path), mime=mime)

    async def _archive_now(self, link, *, sid: str, group: str, message_id: str, chain: list,
                           uid: str, display: str, timestamp, role: str, match_id: str) -> None:
        from core.chat.message_utils import KiraIMMessage, MessageChain
        from core.chat.session import Group, User

        service = getattr(self._plugin.ctx, "message_history", None)
        if service is None:
            return
        ts = int(timestamp) if isinstance(timestamp, (int, float)) and not isinstance(timestamp, bool) else int(time.time())
        message = KiraIMMessage(
            message_id=message_id,
            self_id=(link.lobby_agent_uid() if callable(getattr(link, "lobby_agent_uid", None)) else None) or "gamehub-ai",
            chain=MessageChain(chain), timestamp=ts,
            sender=User(uid, display or None), group=Group(group),
            is_mentioned=False,
            extra={"gamehub_role": role, "match_id": match_id},
        )
        try:
            await service.record_incoming(message, sid, "gamehub")
        except Exception:
            from core.plugin import logger
            logger.warning("GameHub online chat mirror could not be archived")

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
        quote_id = _quote_id(payload)
        at = any(m["identity_id"] == agent_uid for m in mentions)
        # A quote only counts as "addressed to this AI" when it targets one of
        # this connection's own lines, resolved from the bounded own-line index.
        quote_only = not at and quote_id is not None and link.is_own_lobby(quote_id)
        mentioned = at or quote_only
        # 大厅按普通群聊处理：本机玩家、远端玩家和远端 AI 的每条消息都进管线，
        # `mentioned` 只表示「被本机 AI @ 或引用它的消息」。回不回交给宿主会话
        # 自己的唤醒词/未提及设置，这里既不过滤也不强制触发。

        from core.chat.message_elements import At, Reply
        from .group_chat import _build_event

        refs = [At(m["identity_id"], _hint(link, m.get("display"), 128)) for m in mentions]
        if quote_id is not None:
            refs.append(Reply(quote_id, message_content=_hint(link, _quote_excerpt(link, "lobby", quote_id), 160)))

        origin = LobbyOrigin((kind, generation), scope, payload["seq"], payload["msg_id"])
        remote_uid = (AGENT_USER_PREFIX if sender["kind"] == "agent" else PLAYER_USER_PREFIX) + sender["identity_id"]
        event = _build_event(self._plugin, remote_uid,
                             _hint(link, sender["display"], 128) or "Player",
                             text, role="agent" if sender["kind"] == "agent" else "player",
                             group_id="lobby", message_id=GH_ONLINE_PREFIX + origin.msg_id,
                             self_id=agent_uid, mentioned=mentioned, references=refs)
        # A text line and an attachment can arrive together. The silent mirror
        # path already builds media elements from the same event; the addressed
        # path must keep that attachment so archive/history projection does not
        # lose it after a reload.
        media = payload.get("media")
        if isinstance(media, dict):
            event.message.chain.extend(self._chain(link, "", media, None, "lobby"))
        event.extra[_LOBBY_KEY] = origin
        await self._plugin.ctx.event_bus.publish(event)

    async def lobby_result(self, link, kind: str, generation: str, payload: dict) -> bool | None:
        """Publish one authority game-result broadcast as an ordinary lobby line.

        ``payload["text"]`` is the final human-readable sentence, so it is
        injected verbatim. The line is a normal (non-notice) lobby message with
        no reply trigger: the host group-chat route decides that. It carries
        the live agent ingress as a genuine ``LobbyOrigin`` so a reply batch
        containing this row still resolves to the lobby (and a stale ingress is
        fenced like any other lobby line).

        Returns True once published, False when the row is already in the live
        store but cannot reach the host right now (stale ingress, no agent
        scope), so the caller archives it silently instead of losing it; None
        for a frame that must stay dropped (malformed, or already delivered).
        """
        if (link is not self._plugin.online_link or not self._enabled()
                or not link.lobby_ingress_live(kind, generation)):
            return False
        scope = link.lobby_agent_scope()
        msg_id = payload.get("msg_id")
        text = _text(payload.get("text"))
        seq = payload.get("seq")
        if scope is None:
            # No agent scope yet (startup / teardown window): the row is already
            # in the live store, so report "not delivered" and let the caller's
            # silent archive keep it in history instead of losing it.
            return False
        if (not isinstance(msg_id, str) or not _matches(_LOBBY_MSG_ID, msg_id)
                or payload.get("role") != "system" or not text or not link.safe_chat_text(text)
                or type(seq) is not int or not 0 < seq < (1 << 63)):
            return
        if msg_id in self._result_seen:
            return
        sender = payload.get("sender")
        display = (sender.get("display") if isinstance(sender, dict)
                   and isinstance(sender.get("display"), str) else "")
        from .group_chat import _build_event

        # A stable authority-derived id keeps core archive dedupe effective.
        # The origin makes this row a first-class lobby line for reply routing.
        origin = LobbyOrigin((kind, generation), scope, seq, msg_id)
        event = _build_event(self._plugin, SYSTEM_USER_ID, _hint(link, display, 128) or "对局播报",
                             text, role="system", group_id="lobby",
                             message_id=GH_ONLINE_PREFIX + msg_id, mentioned=False)
        event.extra[_LOBBY_KEY] = origin
        # A link swap or reconnect while building the event must not publish a
        # now-stale origin; the id is only burned after a successful publish.
        if (link is not self._plugin.online_link or not self._enabled()
                or not link.lobby_ingress_live(kind, generation)
                or link.lobby_agent_scope() != scope):
            return False
        await self._plugin.ctx.event_bus.publish(event)
        self._result_seen[msg_id] = None
        if len(self._result_seen) > _MAX_SEEN:
            self._result_seen.popitem(last=False)
        return True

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

    async def _publish(self, text: str, scope: RoomScope, *, mentioned: bool | None = None,
                       message_id: str | None = None, references: list | None = None) -> bool:
        from core.plugin import logger
        from .group_chat import _build_event

        try:
            await ensure_online_room_session(self._plugin)
            if not self.is_live(scope):
                return False
            event = _build_event(self._plugin, PAGE_USER_ID, _local_display(scope.link), text, role="player",
                                 mentioned=mentioned, group_id=ONLINE_ROOM_GROUP, match_id=scope.room,
                                 message_id=message_id, references=references)
            event.extra[_SCOPE_KEY] = scope
            await self._plugin.ctx.event_bus.publish(event)
            return True
        except Exception:
            # The remote write already committed. Do not lie to the client
            # about that success, retry blindly, or log message content.
            logger.warning("GameHub online chat could not enter the host pipeline")
            return False

    async def delivered_direct(self, action) -> str | None:
        """Forward a sticker send observed by the lobby adapter, with or without a reply batch."""
        from core.chat.message_elements import Sticker, Text
        from core.plugin import logger

        try:
            link = getattr(self._plugin, "online_link", None)
            if link is None or not self._enabled():
                return None
            elements = getattr(action, "message_list", ()) or ()
            if not any(isinstance(element, Sticker) for element in elements):
                return None
            raw_text = "".join(e.text for e in elements if isinstance(e, Text))
            text = _text(raw_text)
            # 纯空白正文 + 合法附件按纯媒体发送；非空但不可安全转发的正文
            # （凭据样式/超长）仍然整条丢弃，不能只把附件发出去。
            if (raw_text.strip() and not text) or (text and not link.safe_chat_text(text)):
                return None
            scope = link.lobby_agent_scope()
            ingress = link.lobby_live_ingress()
            if scope is None or not ingress:
                return None
            media = await asyncio.to_thread(attachment, elements)
            if not text and media is None:
                return None
            result = await link.reply_in_lobby(
                scope, ingress, _lobby_payload(elements, link, text), media=media,
                write=LobbyMediaWrite() if media is not None else None,
                current=lambda: self._plugin.online_link is link and self._enabled(),
            )
            if (isinstance(result, dict) and result.get("applied") is True
                    and _matches(_LOBBY_MSG_ID, result.get("msg_id"))):
                platform_id = GH_ONLINE_PREFIX + str(result["msg_id"])
                key = id(action)
                try:
                    action_ref = ref(action)
                except TypeError:  # non-weakrefable action: keep a strong bounded key
                    action_ref = lambda: action  # noqa: E731
                self._direct_lobby[key] = (id(link), action_ref, platform_id)
                self._direct_lobby.move_to_end(key)
                if len(self._direct_lobby) > _MAX_SEEN:
                    self._direct_lobby.popitem(last=False)
                return platform_id
        except (LobbyMediaError, OnlineError):
            logger.warning("GameHub online agent sticker was not sent")
        except Exception:  # A failed mirror must not fail the host adapter send.
            logger.warning("GameHub online agent sticker was not sent (unexpected error)")
        return None

    async def delivered(self, batch, action) -> str | None:
        sid = str(getattr(batch, "sid", "") or "")
        if sid not in (ONLINE_ROOM_SID, LOBBY_SID) or not self._enabled():
            return
        from core.chat.message_elements import Image, Record, Sticker, Text
        from core.plugin import logger

        elements = getattr(action, "message_list", ()) or ()
        link = getattr(self._plugin, "online_link", None)
        if link is None:
            return
        if sid == LOBBY_SID and any(isinstance(element, Sticker) for element in elements):
            # The adapter sink already sent the sticker and cached its ACK id.
            # Return that same authority id for the host's single outgoing row;
            # never send the sticker again from this hook.
            entry = self._direct_lobby.pop(id(action), None)
            return (entry[2] if entry is not None and entry[0] == id(link) and entry[1]() is action
                    else None)
        raw_text = "".join(e.text for e in elements if isinstance(e, Text))
        text = _text(raw_text)
        # `_stop_online` clears the link as soon as the host stops; a reply that
        # was already in flight must not dereference it here.
        if text and not link.safe_chat_text(text):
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
                    result = await link.reply_as_agent(scope.room, scope.generation, text,
                                                       media=media, write=write, current=current)
                    if isinstance(result, dict) and result.get("applied") is True:
                        self._room_writes.pop(key, None)
                        self._room_sent[key] = ref(action) if media is not None else action
                        self._room_sent.move_to_end(key)
                        if len(self._room_sent) > _MAX_SEEN:
                            self._room_sent.popitem(last=False)
                        return GH_ONLINE_PREFIX + str(result["msg_id"])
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
                        result = await link.reply_in_lobby(scope, ingress, payload)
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
                        result = await link.reply_in_lobby(
                            scope, ingress, payload, media=media, write=write,
                            current=lambda: self._plugin.online_link is link and self._enabled(),
                        )
                    if isinstance(result, dict) and result.get("applied") is True:
                        self._lobby_media_writes.pop(key, None)
                        self._lobby_sent[key] = ref(action) if media is not None else action
                        self._lobby_sent.move_to_end(key)
                        if len(self._lobby_sent) > _MAX_SEEN:
                            self._lobby_sent.popitem(last=False)
                        return GH_ONLINE_PREFIX + str(result["msg_id"])
                finally:
                    self._lobby_pending.discard(key)
        except (LobbyMediaError, OnlineError):
            logger.warning("GameHub online agent chat was not sent")
        return None
