"""Outbound bridge between the internal gamehub adapter and the plugin runtime."""

from __future__ import annotations

import asyncio
from typing import Any, Awaitable, Callable

OutboundSink = Callable[[str, Any], Awaitable[str | None]]

_outbound_sink: OutboundSink | None = None


def set_outbound_sink(sink: OutboundSink | None) -> None:
    """Install the runtime callback that renders messages sent to the game session."""
    global _outbound_sink
    _outbound_sink = sink


async def emit_outbound(sid: str, chain: Any) -> str | None:
    """Forward one outbound chain to the runtime; silently drop when unwired.

    Returns the platform id reported by the sink (the authority ``msg_id`` for
    adapters that relay), so the caller can stamp the same outgoing history row.
    """
    sink = _outbound_sink
    if sink is None:
        return None
    return await sink(sid, chain)


def project_chat_line(line: dict[str, Any], *, spectator_uid: str | None = None) -> dict[str, Any]:
    """Keep guest UIDs internal and derive ownership for the authenticated viewer."""
    is_guest_line = line.get("role") == "spectator"
    if spectator_uid is None and not is_guest_line:
        return line
    public = dict(line)
    sender_uid = public.pop("uid", None)
    public["mine"] = bool(spectator_uid and is_guest_line and sender_uid == spectator_uid)
    return public


class MatchWSHub:
    """Per-match WebSocket fan-out used by the lobby/match pages."""

    def __init__(self) -> None:
        self._subscribers: dict[str, dict[Any, str | None]] = {}
        self._lock = asyncio.Lock()

    def subscribe(self, match_id: str, websocket: Any, *, spectator_uid: str | None = None) -> None:
        self._subscribers.setdefault(str(match_id), {})[websocket] = spectator_uid

    def unsubscribe(self, match_id: str, websocket: Any) -> None:
        bucket = self._subscribers.get(str(match_id))
        if bucket is None:
            return
        bucket.pop(websocket, None)
        if not bucket:
            self._subscribers.pop(str(match_id), None)

    def subscriber_count(self, match_id: str) -> int:
        return len(self._subscribers.get(str(match_id), ()))

    async def broadcast(
        self, match_id: str, payload: dict[str, Any], *, send_timeout: float | None = None
    ) -> int:
        """Fan out a match event, projecting chat per viewer and dropping broken sockets."""
        async with self._lock:
            sockets = list(self._subscribers.get(str(match_id), {}).items())
        is_chat = payload.get("type") == "chat_message"
        delivered = 0
        for websocket, spectator_uid in sockets:
            try:
                frame = project_chat_line(payload, spectator_uid=spectator_uid) if is_chat else payload
                sender = getattr(websocket, "send_json", None)
                if callable(sender):
                    sending = sender(frame)
                else:
                    sending = websocket.send_text(str(frame))
                if send_timeout is None:
                    await sending
                else:
                    await asyncio.wait_for(sending, send_timeout)
                delivered += 1
            except asyncio.TimeoutError:
                self.unsubscribe(match_id, websocket)
                # A live but unsubscribed socket still answers heartbeat pings.
                # Close with a retryable code so the page reconnects and backfills.
                try:
                    await asyncio.wait_for(websocket.close(code=1013), 1)
                except Exception:  # noqa: BLE001 - close failure must not stop fan-out
                    pass
            except Exception:  # noqa: BLE001 - a broken socket must not break fan-out
                self.unsubscribe(match_id, websocket)
        return delivered


ws_hub = MatchWSHub()
