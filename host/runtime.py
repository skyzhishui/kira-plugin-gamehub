"""Plugin runtime: wires rooms, talk, the local judge and the turn director."""

from __future__ import annotations

import inspect
from collections import OrderedDict
from typing import Any

from core.plugin import logger

from ..engine.match import SOURCE_CHAT, SOURCE_WEBUI
from ..game_agent import GameAgent
from ..modes import DRIVER_AGENT, DRIVER_BOT, DRIVER_TURN, seat_driver_of
from ..notice_judge import NoticeJudge
from ..room import RoomManager
from ..talk import TableTalk
from .bridge import set_outbound_sink, ws_hub
from .media import archive_chain_media, normalize_media_entries
from .screenshot_delivery import ScreenshotChain, deliver_to_gamehub
from .session import GAME_SID, LOBBY_SID, ONLINE_ROOM_SID
from .store import MatchStore

# Fixed identity of the plugin-owned game_agent inside the shared game group.
GAME_AGENT_UID = "game_agent"
# Upper bound on the move-event fingerprints remembered for say deduplication.
_AGENT_SAY_CACHE_LIMIT = 256


async def _maybe_await(value: Any) -> Any:
    """Await ``value`` only when it is awaitable (hooks may be sync)."""
    if inspect.isawaitable(value):
        return await value
    return value


try:  # the director module is optional until the turn wave lands
    from ..director import TurnDirector
except ModuleNotFoundError as exc:  # only tolerate a missing director module
    if not (exc.name or "").endswith("director"):
        raise
    TurnDirector = None  # type: ignore[assignment]


class GamehubRuntime:
    """Owns every long-lived gamehub service for one plugin instance."""

    def __init__(self, plugin: Any) -> None:
        self.plugin = plugin
        self.store: MatchStore | None = None
        self.rooms: RoomManager | None = None
        self.talk: TableTalk | None = None
        self.judge: NoticeJudge | None = None
        self.director: Any = None
        self.agent: Any = None
        self._started = False
        # Move-event fingerprints whose agent say was already published, so a
        # replayed/duplicated event never posts the same line twice.
        self._agent_say_seen: OrderedDict[tuple[str, int, str], None] = OrderedDict()

    async def start(self) -> None:
        plugin = self.plugin
        settings = plugin.settings
        self.store = MatchStore(plugin.data_dir)
        await self.store.init()

        # The turn-driven seat is played by the host AI itself, so the UI must
        # be able to tell it apart from the plugin-owned game_agent identity.
        # The name is read from the host every time (never hard-coded): the
        # active persona can be switched while the plugin keeps running.
        plugin.host_agent_name = await self._read_host_name()

        # ``opponent_name`` names the agent-driven seat; keep it identical to
        # the configured game_agent name so the lobby and the seat agree.
        agent_name = str(getattr(settings, "agent_name", "") or "").strip() or "nori"
        self.rooms = RoomManager(
            repository=self.store,
            config=settings,
            opponent_name=agent_name,
            bot_name=plugin.host_agent_name,
            practice_name=settings.practice_name,
        )
        self.talk = TableTalk(plugin)
        self.judge = NoticeJudge(plugin)
        self.talk.attach_judge(self.judge)
        # The plugin-owned game_agent drives ``driver=agent`` seats; the
        # turn-driven seats belong to the director, bot seats to the rules.
        try:
            self.agent = GameAgent(plugin)
        except Exception as e:  # noqa: BLE001 - fall back to rule stepping
            logger.error(f"gamehub: game agent init failed: {e}", exc_info=True)
            self.agent = None
        if TurnDirector is not None:
            self.director = TurnDirector(plugin)

        self.rooms.event_hook = self._dispatch_event
        self.rooms.drive_ai_hook = self._drive_ai

        # Restored rooms can immediately schedule drives and notices. Publish
        # the runtime services and notice resolver before those tasks start.
        plugin.stopping = False
        plugin._rooms = self.rooms
        plugin._talk = self.talk
        plugin._judge = self.judge
        plugin._director = self.director
        plugin._runtime = self
        plugin.notice_target = self.notice_target
        plugin.notice_target_session_sync = self.notice_target_session_sync
        plugin.match_origin = self.match_origin
        # talk.py probes ``plugin.turn_owns(match)``: route it to the director
        # so an *active grant* (not just the mode flags) decides ownership.
        if self.director is not None:
            plugin.turn_owns = self.director.owns
        await self.rooms.restore()
        if self.director is not None:
            try:
                await self.director.restore_active()
            except Exception as e:  # noqa: BLE001 - restore is best-effort
                logger.warning(f"gamehub: turn restore failed: {e}")
        self.talk.start()
        self.judge.start()
        set_outbound_sink(self._on_outbound)
        self._started = True
        logger.info("gamehub runtime started")

    async def _read_host_name(self) -> str:
        """Active persona's display name; ``"AI"`` only when the host has none."""
        plugin = self.plugin
        try:
            persona = await plugin.ctx.persona_mgr.get_active_persona()
            name = str(getattr(persona, "name", "") or "").strip()
            if name:
                return name
        except Exception as e:  # noqa: BLE001 - persona is cosmetic
            logger.warning(f"gamehub: failed to read active persona: {e}")
        return "AI"

    async def refresh_host_name(self) -> str:
        """Re-read the host name (persona may have been switched at runtime)."""
        name = await self._read_host_name()
        self.plugin.host_agent_name = name
        rooms = getattr(self.plugin, "rooms", None) or self.rooms
        setter = getattr(rooms, "set_bot_name", None)
        if callable(setter):
            try:
                setter(name)
            except Exception:  # noqa: BLE001 - naming is cosmetic
                logger.debug("gamehub: host-name propagation failed", exc_info=True)
        return name

    async def stop(self) -> None:
        """Stop producers, persist terminal state, close WS, then the store.

        Order matters (review P1-9):

        1. ``plugin.stopping = True`` — every producer checks it before doing
           more work (room drive tasks, judge/talk workers, WS loops);
        2. stop producers: director/talk/judge workers **and every room's
           in-flight AI/bot drive tasks** (they may still write through the
           store);
        3. ``rooms.flush_all()`` — dirty rooms must land their final state
           before the store closes;
        4. per-room ``close_all()`` — room WS clients get
           ``CLOSE_STOPPING=4003``; the server-side close also unblocks the
           page WS handlers parked in ``receive()`` so the
           ``plugin.stopping`` check in ``host/web.serve_ws`` takes effect
           without waiting for another client frame;
        5. ``store.close()`` last: nothing writes after this point.

        Every step is exception-isolated, and a partially started runtime
        (start() failed midway) stops only what exists.
        """
        plugin = self.plugin
        # 1) Stop signal first: producers observe it before their next step.
        plugin.stopping = True
        if self.director is not None:
            try:
                await self.director.stop()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"gamehub: director stop failed: {e}")
        if self.talk is not None:
            try:
                await self.talk.stop()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"gamehub: talk stop failed: {e}")
        if self.judge is not None:
            try:
                await self.judge.stop()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"gamehub: judge stop failed: {e}")
        # 2) Room producers: in-flight AI/bot drive tasks may still apply a
        #    move and write through the store — cancel them before flushing.
        #    cancel() is fire-and-forget by design: every drive task body
        #    re-raises CancelledError, so no task can start a new lock
        #    section, and the awaits in flush_all/close_all below give the
        #    cancelled tasks scheduling points while the store is still open
        #    (a save already handed to aiosqlite serializes before the
        #    engine closes — nothing writes to a closed store).
        rooms = self.rooms
        if rooms is not None:
            try:
                for room in rooms.all_rooms():
                    room.cancel_drive_tasks()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"gamehub: drive task cancel failed: {e}")
        # 3) Persist every cached room's final state while the store is open.
        if rooms is not None:
            try:
                await rooms.flush_all()
            except Exception as e:  # noqa: BLE001 - flush is best-effort
                logger.warning(f"gamehub: flush_all failed: {e}")
        # 4) Close room WS clients (4003); this unblocks the page WS
        #    handlers' receive() loops (see host/web.serve_ws).
        if rooms is not None:
            for room in rooms.all_rooms():
                try:
                    await room.close_all()
                except Exception as e:  # noqa: BLE001 - one room must not block
                    logger.warning(f"gamehub: close_all failed ({room.match.id}): {e}")
        # 5) The store closes last: no producer writes past this point.
        if self.store is not None:
            try:
                await self.store.close()
            except Exception as e:  # noqa: BLE001 - teardown must not raise
                logger.warning(f"gamehub: store close failed: {e}")
        set_outbound_sink(None)
        self._started = False
        logger.info("gamehub runtime stopped")

    # ------------------------------------------------------------------
    #  Room event fan-out
    # ------------------------------------------------------------------

    async def _dispatch_event(self, room: Any, event: dict[str, Any]) -> Any:
        """Buffer the agent say, then director (turn notices), then table talk.

        The room dispatches events from a task, so this hook may await. The
        game_agent's own public line must reach the shared group buffer *before*
        the director's notice for the same move, otherwise the notice's turn
        would answer before the line is visible; the director/table-talk hooks
        are still fire-and-forget and can never block each other.
        """
        try:
            await self._publish_agent_say(room, event)
        except Exception as e:  # noqa: BLE001 - group chat is cosmetic
            logger.warning(f"gamehub: game_agent group say failed: {e}", exc_info=True)
        return await self._notify_room_event(room, event)

    async def dispatch_online_event(self, room: Any, event: dict[str, Any]) -> Any:
        return await self._notify_room_event(room, event, online=True)

    async def _notify_room_event(self, room: Any, event: dict[str, Any], *, online=False) -> Any:
        if self.director is not None:
            if online:
                # Authority transport owns whether a grant is live. Reuse the
                # local stage notices without inferring grants from engine state.
                await self.director.notify_stage(room, event)
            else:
                await _maybe_await(self.director.on_event(room, event))
        if self.talk is None:
            return None
        return await _maybe_await(self.talk.on_event(room, event))

    async def _publish_agent_say(self, room: Any, event: dict[str, Any]) -> None:
        """Mirror one successful game_agent move line into the shared group chat.

        Only a legal move by a ``DRIVER_AGENT`` seat carries a public ``say``:
        host-delegated moves, rule-bot steps and internal reasoning are never
        forwarded. The event's own ``match`` snapshot supplies the driver and
        identity, so a later ``room.match`` advance cannot misclassify the
        line. The original ``Match.chat`` bubble is left untouched; this only
        adds the spectator-role group event plus the match-scoped chat read
        model and its ``chat_message`` WS frame. Every step is best-effort and
        never blocks the director/table-talk dispatch.
        """
        if str(event.get("type") or "") != "move":
            return
        text = str(event.get("say") or "").strip()
        if not text:
            return
        seat = event.get("seat")
        match = event.get("match") or getattr(room, "match", None)
        if match is None or not isinstance(seat, int):
            return
        try:
            driver = seat_driver_of(match, seat)
        except Exception:  # noqa: BLE001 - a bad snapshot must not break dispatch
            logger.debug("gamehub: agent say driver lookup failed", exc_info=True)
            return
        if driver != DRIVER_AGENT:
            return
        match_id = str(getattr(match, "id", "") or "")
        if not match_id:
            return
        fingerprint = (match_id, int(getattr(match, "version", 0) or 0), text)
        if fingerprint in self._agent_say_seen:
            return
        self._agent_say_seen[fingerprint] = None
        self._agent_say_seen.move_to_end(fingerprint)
        while len(self._agent_say_seen) > _AGENT_SAY_CACHE_LIMIT:
            self._agent_say_seen.popitem(last=False)

        name = str(getattr(self.plugin.settings, "agent_name", "") or "").strip() or "agent"
        # 1) Shared group session: the line is buffered (spectator role only,
        #    never arming a host reply) before this call returns, so the main
        #    AI can never be triggered and the buffer precedes the director.
        try:
            from .group_chat import publish_agent_say

            await publish_agent_say(
                self.plugin, GAME_AGENT_UID, name, text, match_id=match_id,
            )
        except Exception as e:  # noqa: BLE001 - group chat is cosmetic
            logger.warning(f"gamehub: agent say publish failed ({match_id}): {e}")

        # 2) Match-page read model + WS fan-out (same read model as player
        #    lines): one stored row keyed by id/ts, then one chat_message frame.
        line: dict[str, Any] | None = None
        if self.store is not None:
            try:
                line = await self.store.chat_append(
                    "agent", name, text, match_id=match_id, uid=GAME_AGENT_UID,
                )
            except Exception:  # noqa: BLE001 - read model is cosmetic
                logger.debug("gamehub: agent say chat record failed", exc_info=True)
        payload = line or {
            "role": "agent", "sender": name, "text": text,
            "match_id": match_id, "uid": GAME_AGENT_UID,
        }
        try:
            await ws_hub.broadcast(match_id, {"type": "chat_message", **payload})
        except Exception:  # noqa: BLE001 - WS fan-out is cosmetic
            logger.debug("gamehub: agent say broadcast failed", exc_info=True)

    async def _drive_ai(self, room: Any, seat: int) -> None:
        """Route AI seats by driver: turn = notice-driven, bot = rules, agent = LLM."""
        if getattr(self.plugin, "stopping", False):
            return
        match = getattr(room, "match", None)
        driver = seat_driver_of(match, seat)
        if driver == DRIVER_TURN:
            # The turn director owns this seat; it is filled by a notice turn
            # and by the watchdog, never by automatic stepping.
            return
        if driver == DRIVER_BOT or self.agent is None:
            await room.ai_step(seat)
            return
        await self.agent.play(room, seat)

    # ------------------------------------------------------------------
    #  Outbound rendering
    # ------------------------------------------------------------------

    async def _on_outbound(self, sid: str, chain: Any) -> str | None:
        """Forward scoped screenshots and lobby stickers outside stock replies.

        Returns the authority ``msg_id`` of that send so the adapter's result can
        stamp the outgoing history row; a missing id is what duplicated own AI
        stickers in the online panel (archived row + live echo, no shared key).
        """
        if isinstance(chain, ScreenshotChain):
            return await deliver_to_gamehub(self, sid, chain)
        logger.debug("gamehub: outbound reply on %s is attributed by its hook", sid)
        if sid != LOBBY_SID or (chat := getattr(self.plugin, "_online_chat", None)) is None:
            return None
        from core.chat.message_elements import Sticker

        if any(isinstance(element, Sticker) for element in (getattr(chain, "message_list", ()) or ())):
            return await chat.delivered_direct(chain)
        return None

    async def record_agent_line(
        self, sid: str, text: str, *, match_id: str = "", speech_source: str = "",
        media: Any = None, send_timeout: float | None = None,
    ) -> bool:
        """Write one agent line to a match's window read model + WS.

        ``match_id`` is required: a line with no origin match is never written,
        so an unscoped reply cannot reach another room's window. Lines from any
        session other than ``GAME_SID`` are never mirrored into this page.

        ``media`` carries entries archived by ``host.media`` (sticker / image /
        voice record). A media-only reply (a sticker or voice message with no
        text) is a valid line, so emptiness only skips a line with neither.

        The frame carries the stored line's id/ts when available: the page keys
        WS rows and reconnect backfills by the same id, so a refresh after a
        reconnect can never duplicate a reply. An explicit speech source
        distinguishes a conversational reply from a mirror of match chat and
        is included in the frame even if persistence fails.
        """
        text = str(text or "").strip()
        entries = normalize_media_entries(media)
        target = str(match_id or "").strip()
        if (not text and not entries) or sid != GAME_SID:
            return False
        if not target:
            logger.debug("gamehub: agent line has no origin match (sid=%s); not mirrored", sid)
            return False
        scoped = None
        if self.store is not None:
            try:
                scoped = await self.store.chat_append(
                    "agent", self.plugin.host_agent_name or "AI", text,
                    match_id=target, speech_source=speech_source, media=entries,
                )
            except Exception:
                logger.debug("gamehub: chat record failed", exc_info=True)
        delivered = await ws_hub.broadcast(target, {
            "type": "agent_message",
            "sid": sid,
            "text": text,
            **({"media": entries} if entries else {}),
            **({"speech_source": speech_source} if speech_source else {}),
            **({"id": scoped["id"], "ts": scoped["ts"]} if scoped else {}),
        }, **({"send_timeout": send_timeout} if send_timeout is not None else {}))
        return bool(scoped) or bool(delivered)

    async def record_window_reply(self, chain: Any, *, match_id: str) -> None:
        """Mirror the text and media of an attributed delivery from the game session."""
        media = await archive_chain_media(self.plugin, chain)
        await self.record_agent_line(
            GAME_SID, self._chain_text(chain), match_id=match_id,
            speech_source="coach_reply", media=media,
        )

    @staticmethod
    def _chain_text(chain: Any) -> str:
        elements = getattr(chain, "message_list", None)
        if elements is None:
            elements = chain if isinstance(chain, (list, tuple)) else []
        parts: list[str] = []
        for element in elements:
            text = getattr(element, "text", None)
            if isinstance(text, str) and text:
                parts.append(text)
        return "".join(parts)

    # ------------------------------------------------------------------
    #  Notice target resolution (simplified from nori)
    # ------------------------------------------------------------------

    def match_origin(self, match: Any) -> dict[str, str]:
        """Chat-origin matches reply into their own session; page matches use gamehub."""
        for seat in getattr(match, "seats", []) or []:
            if getattr(seat, "source", "") == SOURCE_CHAT and getattr(seat, "session_id", ""):
                return {"kind": SOURCE_CHAT, "session_id": str(seat.session_id)}
        return {"kind": SOURCE_WEBUI, "session_id": ""}

    def _override_sid(self) -> str:
        return str(getattr(self.plugin.settings, "notice_target_session_id", "") or "").strip()

    async def notice_target(self, room: Any) -> tuple[str, bool] | None:
        """Return ``(session_id, is_page)`` for talk notices."""
        if getattr(room, "session_id", None) == ONLINE_ROOM_SID:
            return (ONLINE_ROOM_SID, True) if room.is_current() else None
        match = getattr(room, "match", None)
        origin = self.match_origin(match)
        if origin["kind"] == SOURCE_CHAT and origin["session_id"]:
            return origin["session_id"], False
        override = self._override_sid()
        if override:
            return override, True
        return GAME_SID, True

    def notice_target_session_sync(self, room: Any) -> str | None:
        """Pure-memory target lookup used by the per-turn prompt builder."""
        if getattr(room, "session_id", None) == ONLINE_ROOM_SID:
            return ONLINE_ROOM_SID if room.is_current() else None
        match = getattr(room, "match", None)
        origin = self.match_origin(match)
        if origin["kind"] == SOURCE_CHAT and origin["session_id"]:
            return origin["session_id"]
        return self._override_sid() or GAME_SID
