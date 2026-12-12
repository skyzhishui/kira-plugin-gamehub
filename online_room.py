"""Online room sessions using the existing director, main AI and play surface."""

from __future__ import annotations

import asyncio
import math
import time
from uuid import uuid4

try:
    from .engine import games
    from .engine.match import Match, SeatInfo, state_from_public_view, status_of
    from .host.session import ONLINE_ROOM_PREFIX as ONLINE_ROOM_PREFIX, ONLINE_ROOM_SID, ensure_online_room_session
    from .online import OnlineError
    from .online_result import REASON_TEXT, terminal_status as online_terminal_status, winners_valid
except ImportError:
    from engine import games
    from engine.match import Match, SeatInfo, state_from_public_view, status_of
    from host.session import ONLINE_ROOM_PREFIX as ONLINE_ROOM_PREFIX, ONLINE_ROOM_SID, ensure_online_room_session
    from online import OnlineError
    from online_result import REASON_TEXT, terminal_status as online_terminal_status, winners_valid


def room_session_id(_room_id=None):
    return ONLINE_ROOM_SID


class OnlineRoom:
    """Seat-scoped authority data and action transport, never a model loop."""
    status = "active"

    def __init__(self, owner, snapshot):
        self.owner = owner
        self.room_id = snapshot["room_id"]
        self.session_id = ONLINE_ROOM_SID
        self.generation = owner._generation(self.room_id)
        self.control_revision = owner.link.control_revision
        self.match = None
        self.fence = None
        self.deadline = 0.0
        self._pending = None
        self._write_lock = asyncio.Lock()
        self._applied = None
        self.last_talk_ts = 0.0
        self.terminal_status = None
        self.update(snapshot)

    def update(self, snapshot):
        view, seat = snapshot.get("view"), snapshot.get("seat")
        if not isinstance(view, dict) or type(seat) is not int:
            return False
        module = games.maybe_get(view.get("kind"))
        state = state_from_public_view(module.kind, view, seat) if module else None
        if state is None:
            return False
        chairs = snapshot.get("chairs") or []
        total = max(module.players.default, seat + 1)
        for row in chairs:
            index = row.get("seat") if isinstance(row, dict) else None
            if type(index) is int and 0 <= index < module.players.max:
                # An occupied chair can be anonymous or beyond a partial view's count.
                total = max(total, index + 1)
        for key in ("handCounts", "counts", "players"):
            if isinstance(view.get(key), list):
                total = max(total, len(view[key]))
                break
        seats = [SeatInfo(kind="human", name=f"座位{i}", token="") for i in range(total)]
        owned = self.owner.link.owns_agent_seat(snapshot)
        self.teammate_seat = None if owned else seat
        self.mode = self.owner.link.agent_move_mode(snapshot)
        self.status = "active" if snapshot.get("status") == "playing" else "over"
        for row in [*chairs, *(snapshot.get("occupants") or [])]:
            if not isinstance(row, dict):
                continue
            index = row.get("seat")
            if type(index) is int and 0 <= index < total:
                profile = row.get("profile")
                shown = profile if isinstance(profile, dict) else {}
                seats[index].name = str(shown.get("display") or seats[index].name)
                profile_kind = shown.get("kind")
                if profile_kind in ("human", "agent"):
                    seats[index].kind = "ai" if profile_kind == "agent" else "human"
                # Authority chairs/occupants are the join truth; a reconstructed
                # SeatInfo must not tell the model every seat is "not joined yet".
                if row.get("occupied") is not False:
                    seats[index].joined = True
        # Only our seat follows local ownership: delegation keeps it human.
        seats[seat].kind = "ai" if owned else "human"
        now = int(time.time() * 1000)
        self.match = Match(id=self.room_id, kind=module.kind, created_at=now, updated_at=now,
                           version=snapshot["version"], seats=seats, state=state,
                           mode_options=({"mode": "nori", "role": "opponent", "driver": "turn", "nori_seat": seat}
                                         if owned else {"mode": "bot", "role": "teammate", "driver": "bot",
                                                        "delegation": self.mode == "teammate", "human_seat": seat}))
        # 在线房间不带走子日志：权威只发结构化 view（投影白名单里没有 log 数组），
        # 所以 match.log 恒为空、move_count 恒为 0，两端一致因而判定始终通过。
        # 本回合真正的 CAS 是 fence（turn_id/chair_epoch/version）+ _applied/_pending；
        # 局面本身完全以 view 为准，不依赖日志重建。
        turn = snapshot.get("turn") or {}
        self.position = (turn.get("turn_id"), snapshot.get("chair_epoch"), snapshot.get("version"))
        deadline = turn.get("deadline")
        valid = (snapshot.get("status") == "playing"
                 and turn.get("seat") == seat and turn.get("phase") in ("active", "reminder", "final")
                 and all(type(v) is int and v >= 0 for v in
                         (turn.get("turn_id"), snapshot.get("chair_epoch"), snapshot.get("version")))
                 and type(deadline) in (int, float) and math.isfinite(deadline))
        self.fence = self.position if valid else None
        if self._pending is not None and self._pending[0] != self.fence:
            self._pending = None
        self.deadline = time.monotonic() + max(0.0, deadline - time.time()) if valid else 0.0
        self.seat = seat
        # Every terminal frame uses the shared result protocol, including a
        # reason-only outcome or a missing/invalid winner list. Rebuild the
        # position only when the authority supplied a valid winner list and the
        # reason is not already a known mapping; an unknown winner is never
        # invented and the extra derivation is skipped when it cannot be used.
        self.terminal_status = None
        if snapshot.get("status") in ("settled", "archived", "abandoned"):
            outcome = snapshot.get("outcome")
            outcome = outcome if isinstance(outcome, dict) else {}
            winners = outcome.get("winners")
            reason = outcome.get("reason")
            known_reason = isinstance(reason, str) and reason in REASON_TEXT
            derived = (
                status_of(self.match)
                if winners_valid(winners, len(seats)) and not known_reason
                else None
            )
            self.terminal_status = online_terminal_status(
                [info.name for info in seats],
                winners,
                reason,
                derived=derived,
                status=snapshot.get("status"),
            )
        return True

    def is_current(self):
        return (not self.owner.closed and self.owner.rooms.get(self.room_id) is self
                and getattr(self.owner.plugin, "online_link", self.owner.link) is self.owner.link
                and self.generation is not None
                and self.owner._generation(self.room_id) == self.generation)

    def turn_is_current(self):
        if (not self.is_current() or self.mode is None or self.fence is None or self.deadline <= time.monotonic()
                or self.control_revision != self.owner.link.control_revision):
            return False
        live = self.owner.link.role_view("agent")
        turn = (live or {}).get("turn") or {}
        fence = (turn.get("turn_id"), (live or {}).get("chair_epoch"), (live or {}).get("version"))
        return bool(live and live.get("room_id") == self.room_id and live.get("status") == "playing"
                    and live.get("seat") == turn.get("seat") == self.seat
                    and turn.get("phase") in ("active", "reminder", "final")
                    and self.owner.link.agent_move_mode(live) == self.mode and fence == self.fence)

    async def turn_snapshot(self, seat):
        return {"active": seat == self.seat and self.turn_is_current(),
                "move_count": len(self.match.log), "match": self.match,
                "deadline": self.deadline, "position_key": self.fence}

    async def apply_ai_move(self, seat, move, *, expected_move_count=None, say=None, persist_say=False):
        async with self._write_lock:
            snap = await self.turn_snapshot(seat)
            # None 表示调用方不带计数（与 room.GameRoom 同口径）：此时只由 fence
            # （active 已校验 turn_id/chair_epoch/version）+ _applied/_pending 兜 CAS。
            if not snap["active"] or (expected_move_count is not None
                                      and expected_move_count != snap["move_count"]):
                return None, "局面已经变化"
            fence = self.fence
            if fence == self._applied:
                return None, "局面已经变化"
            if self._pending is not None:
                old, rid, original = self._pending
                if old != fence or original != move:
                    return None, "局面已经变化（上一动作尚未确认）"
            else:
                rid = uuid4().hex
                self._pending = fence, rid, move

            def current():
                if self.fence != fence or not self.turn_is_current():
                    raise OnlineError("fence_lost", 409)

            try:
                result = await self.owner.link.command(
                    "room.action", room=self.room_id, kind="agent", rid=rid,
                    on_agent_dispatch=current,
                    payload={"seat": seat, "expected_chair_epoch": fence[1], "turn_id": fence[0],
                             "expected_version": fence[2], "action": {"type": "move", "move": move}})
            except OnlineError as exc:
                if exc.code == "illegal_move":
                    self._pending = None
                    return None, "本手动作不合法，请根据当前局面重新提交"
                if exc.code in ("stale_turn", "turn_expired", "stale_version", "stale_epoch", "fence_lost",
                                "not_playing", "not_in_room", "room_not_joinable", "forbidden", "rid_conflict"):
                    self._pending = None
                    return None, "局面已经变化"
                return None, "动作尚未确认，请重试同一动作"
            if result.get("applied") is not True:
                self._pending = None
                return None, "局面已经变化"
            self._pending = None
            self._applied = fence
            return self.match, ""

    async def apply_delegated_move(self, seat, move, *, grant_key="", **kwargs):
        return await self.apply_ai_move(seat, move, **kwargs)

    async def disable_delegation(self, *, reason=""):
        # Stopping the main AI is a room-level switch, not a turn action: the
        # watchdog's no-bot fallback runs exactly when this turn is expiring,
        # so `turn_is_current()` would refuse to stop it. `stop_agent_driving`
        # re-validates the live room binding and the current driving state.
        if self.mode != "teammate" or not self.is_current():
            return False
        return self.owner.link.stop_agent_driving(self.room_id)


class OnlineRooms:
    def __init__(self, plugin, link):
        self.plugin, self.link = plugin, link
        self.closed = False
        self.rooms = {}
        self._seen = {}
        self._observed = {}
        self._tasks = set()
        self._unsubscribe = None
        self._admission = asyncio.Lock()
        self._receive_lock = asyncio.Lock()

    def start(self):
        if self.closed or self._unsubscribe is not None:
            return
        self._unsubscribe = self.link.subscribe_room("agent", self._changed)
        self._changed(self.link.role_view("agent"))

    def _changed(self, snapshot):
        if not self.closed:
            room_id = (snapshot or {}).get("room_id")
            generation = self._generation(room_id) if room_id else None
            task = asyncio.create_task(self._receive(snapshot, generation=generation), name="gamehub-online-room")
            self._tasks.add(task)
            task.add_done_callback(self._completed)

    def _completed(self, task):
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            from core.plugin import logger
            logger.warning("Online room event failed")

    async def _receive(self, snapshot, *, generation=None):
        async with self._receive_lock:
            if not self.closed:
                await self._receive_snapshot(snapshot, source_generation=generation)

    def _generation(self, room_id):
        return self.link.agent_room_chat_scope(room_id) or self.link.terminal_chat_scope(room_id, kind="agent")

    async def _receive_snapshot(self, snapshot, *, source_generation=None):
        director = self.plugin._director
        if director is None or getattr(self.plugin, "online_link", self.link) is not self.link:
            return
        live = self.link.role_view("agent")
        room_id = (live or {}).get("room_id")
        status = (live or {}).get("status")
        generation = self._generation(room_id) if room_id else None
        # A queued disconnect or switch may run after the next subscription;
        # invalidate by the actual live generation without admitting that frame.
        for other in tuple(self.rooms):
            if other != room_id or self.rooms[other].generation != generation:
                director.cancel_match(other, "online_room_changed" if room_id else "online_disconnected")
                self.rooms.pop(other)
                self._seen.pop(other, None)
                self._observed.pop(other, None)
        if (live is None or snapshot is None or snapshot.get("room_id") != room_id
                or source_generation is not None and source_generation != generation):
            return
        if snapshot != live and source_generation is None:
            return
        status = snapshot.get("status")
        if status not in ("playing", "settled", "archived", "abandoned"):
            if room_id in self.rooms:
                director.cancel_match(room_id, "online_turn_changed")
                self.rooms.pop(room_id, None)
                self._seen.pop(room_id, None)
        if status in ("waiting", "starting") and generation is not None:
            self._observed[room_id] = snapshot
            await self._room_lifecycle(room_id)
        if status not in ("playing", "settled", "archived", "abandoned") or generation is None:
            return
        room = self.rooms.get(room_id)
        previous_room = room
        prior_snapshot = self._observed.get(room_id)
        self._observed[room_id] = snapshot
        previous = room.fence if room else None
        turn = snapshot.get("turn") or {}
        incoming = (turn.get("turn_id"), snapshot.get("chair_epoch"), snapshot.get("version"))
        if room is not None and (room.position != incoming or room.status != ("active" if status == "playing" else "over")
                                  or room.mode != self.link.agent_move_mode(snapshot)
                                  or room.control_revision != self.link.control_revision
                                  or room.seat != snapshot.get("seat")):
            room = None
        if room is None:
            room = OnlineRoom(self, snapshot)
            if room.match is None:
                director.cancel_match(room_id, "online_view_unavailable")
                self.rooms.pop(room_id, None)
                self._seen.pop(room_id, None)
                return
            if previous_room is not None:
                room.last_talk_ts = previous_room.last_talk_ts
            self.rooms[room_id] = room
        elif not room.update(snapshot):
            director.cancel_match(room_id, "online_view_unavailable")
            self.rooms.pop(room_id, None)
            self._seen.pop(room_id, None)
            return
        if room.fence != previous or (previous_room is not None and room is not previous_room):
            director.cancel_match(room_id, "online_turn_changed")
            self._seen.pop(room_id, None)
        await self._dispatch_event(room, prior_snapshot, snapshot)
        if (snapshot != live or room.fence is None or self._seen.get(room_id) == room.fence
                or not room.turn_is_current()):
            return
        await ensure_online_room_session(self.plugin)
        if not room.turn_is_current():
            return
        grant = await director.grant_turn(room, room.seat,
                                          "delegated_human" if room.mode == "teammate" else "nori_turn",
                                          reason="online_turn")
        if grant is not None:
            # The director's local default only recognizes GAME_SID as shared.
            grant.shared_session = True
            self._seen[room_id] = room.fence

    async def _dispatch_event(self, room, prior, current):
        dispatcher = getattr(getattr(self.plugin, "runtime", None), "dispatch_online_event", None)
        if dispatcher is None or prior is None:
            return
        if current["status"] == "playing" and prior["status"] in ("waiting", "starting"):
            event = {"type": "start"}
        elif prior["status"] == "playing" and current["status"] in ("settled", "archived", "abandoned"):
            event = {"type": "over", "over": True}
            # Talk still consumes the original result_text field; its text now
            # comes from the shared terminal protocol instead of outcome.text.
            if room.terminal_status is not None and room.terminal_status.result_text:
                event["result_text"] = room.terminal_status.result_text
        elif (prior["status"] == current["status"] == "playing"
              and type(prior.get("version")) is int and current.get("version") == prior["version"] + 1):
            previous_turn = prior.get("turn") or {}
            mover = previous_turn.get("seat")
            if (previous_turn.get("turn_id") != prior["version"]
                    or type(mover) is not int or not 0 <= mover < len(room.match.seats)):
                return
            event = {"type": "move", "seat": mover}
        else:
            return
        await ensure_online_room_session(self.plugin)
        if room.is_current():
            await dispatcher(room, {**event, "match": room.match})

    async def _room_lifecycle(self, room_id):
        """The paired AI auto-readies on entry; the owner auto-starts a full table.

        The authority still validates every write. Automatic start uses the
        capacity-gated ``can_auto_start`` hint; a human-requested start uses the
        room control path directly and keeps the authority's min/max rule. When
        the AI is not a member of the current room (the human holds the single
        installation seat), nothing happens: the AI only chats and never gets a
        move grant.
        """
        info = self.link.agent_room()
        if info is None or info.get("id") != room_id or not info.get("seated"):
            return
        try:
            if not info.get("ready"):
                await self.link.command("room.ready", room=room_id, payload={"ready": True}, kind="agent")
            elif info.get("owned") and info.get("can_auto_start"):
                await self.link.command("room.start", room=room_id, payload={}, kind="agent")
        except OnlineError:
            from core.plugin import logger
            logger.warning("Online room lifecycle action failed")

    async def join_current_room(self):
        async with self._admission:
            room = self.link.role_view("human")
            if self.closed or not room or room.get("status") != "waiting":
                raise OnlineError("room_not_joinable", 409)
            room_id = room["room_id"]
            generation = self.link.room_chat_scope(room_id)
            await self.link.wait_connected(kind="agent")
            current = self.link.role_view("human") or {}
            if (self.closed or generation is None or self.link.room_chat_scope(room_id) != generation
                    or current.get("room_id") != room_id or current.get("status") != "waiting"):
                raise OnlineError("room_not_joinable", 409)
            await self.link.command("room.join", room=room_id, kind="agent")
            await self.link.command("room.ready", room=room_id, payload={"ready": True}, kind="agent")

    async def close(self):
        self.closed = True
        if self._unsubscribe is not None:
            self._unsubscribe()
        for room_id in self.rooms:
            if self.plugin._director is not None:
                self.plugin._director.cancel_match(room_id, "online_stop")
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self.rooms.clear()
        self._seen.clear()
        self._observed.clear()
