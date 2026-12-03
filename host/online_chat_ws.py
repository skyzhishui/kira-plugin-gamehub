"""Authenticated live chat channel for the lobby and online room pages.

Protocol (host framework already verified the bearer query token):

- client -> ``{"type":"ping"}``; server -> ``{"type":"pong"}``
- server -> ``{"type":"hello","scope", "lines":[...], "cursor":{epoch,offset}, "gap":bool}``
- server -> ``{"type":"chat","line":{...}}`` per live frame
- server -> ``{"type":"error","code":"gap"}`` then close on overflow

History is loaded by ``GET /online/chat/history``; this socket only replays the
bounded in-memory tail, never the authority or a private DB path.
"""

from __future__ import annotations

import asyncio
import json

try:
    from ..chat_history import HistoryRequestInvalid, associated_room, line_from_event
    from ..live_chat import CLOSED, OVERFLOW, Cursor, room_store_key
except ImportError:  # standalone tests import plugin-root modules
    from chat_history import HistoryRequestInvalid, associated_room, line_from_event
    from live_chat import CLOSED, OVERFLOW, Cursor, room_store_key

_MAX_SCOPE_SUBS = 8
_MAX_TOTAL_SUBS = 32


async def _send(websocket, payload: dict) -> None:
    send_json = getattr(websocket, "send_json", None)
    if callable(send_json):
        await send_json(payload)
        return
    send_text = getattr(websocket, "send_text", None)
    if callable(send_text):
        await send_text(json.dumps(payload, ensure_ascii=False))
        return
    raise TypeError("websocket lacks send_json/send_text")


async def _receive(websocket):
    receive_json = getattr(websocket, "receive_json", None)
    if callable(receive_json):
        try:
            return await receive_json()
        except Exception:  # noqa: BLE001 - closed/binary frame ends the loop
            return None
    receive_text = getattr(websocket, "receive_text", None)
    if callable(receive_text):
        try:
            return json.loads(await receive_text())
        except Exception:  # noqa: BLE001 - closed/invalid frame ends the loop
            return None
    return None


async def _close(websocket, code: int = 1000, reason: str = "") -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except Exception:  # noqa: BLE001 - already closed by the peer
        pass


def _cursor_from_query(websocket) -> Cursor | None:
    params = getattr(websocket, "query_params", {}) or {}
    epoch = params.get("epoch")
    offset = params.get("offset")
    if not isinstance(epoch, str) or not epoch:
        return None
    try:
        value = int(offset)
    except (TypeError, ValueError):
        return None
    if value < 0:
        return None
    return Cursor(epoch, value)


async def serve_online_chat_ws(plugin, websocket) -> None:
    params = getattr(websocket, "query_params", {}) or {}
    scope = params.get("scope")
    room = params.get("room") or None
    if (scope, room is not None) not in (("lobby", False), ("room", True)):
        await _send(websocket, {"type": "error", "code": "invalid_request"})
        await _close(websocket, 1008, "invalid scope or room")
        return
    link = getattr(plugin, "online_link", None)
    if link is None:
        await _send(websocket, {"type": "error", "code": "not_connected"})
        await _close(websocket)
        return
    store_key = "lobby"
    if room is not None:
        try:
            associated_room(link, room)
        except HistoryRequestInvalid:
            await _send(websocket, {"type": "error", "code": "invalid_request"})
            await _close(websocket, 1008, "invalid room")
            return
        store_key = room_store_key(room)

    counts = getattr(plugin, "_online_chat_ws_counts", None)
    if counts is None:
        counts = plugin._online_chat_ws_counts = {}
    if counts.get(store_key, 0) >= _MAX_SCOPE_SUBS or sum(counts.values()) >= _MAX_TOTAL_SUBS:
        await _send(websocket, {"type": "error", "code": "too_many_connections"})
        await _close(websocket, 1013, "too many connections")
        return

    store = link.live_store()
    lines, current, covered, sub = store.snapshot_and_subscribe(
        store_key, _cursor_from_query(websocket), limit=None)
    counts[store_key] = counts.get(store_key, 0) + 1
    self_uid = link.local_chat_identity()
    try:
        await _send(websocket, {
            "type": "hello", "scope": scope,
            "lines": [line_from_event(event, self_uid=self_uid) for event in lines],
            "cursor": {"epoch": current.epoch, "offset": current.offset},
            "gap": not covered,
        })

        async def writer() -> None:
            while True:
                if sub.overflow:
                    await _send(websocket, {"type": "error", "code": "gap"})
                    return
                try:
                    event = await asyncio.wait_for(sub.queue.get(), timeout=1.0)
                except asyncio.TimeoutError:
                    continue
                if event is OVERFLOW:
                    await _send(websocket, {"type": "error", "code": "gap"})
                    return
                if event is CLOSED:
                    return
                await _send(websocket, {
                    "type": "chat",
                    "line": line_from_event(event, self_uid=self_uid),
                })

        async def reader() -> None:
            while True:
                data = await _receive(websocket)
                if data is None:
                    return
                if isinstance(data, dict) and data.get("type") == "ping":
                    await _send(websocket, {"type": "pong", "t": data.get("t")})

        tasks = {asyncio.create_task(writer()), asyncio.create_task(reader())}
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            if task.cancelled():
                continue
            try:
                task.result()
            except (asyncio.CancelledError, ConnectionError, OSError):
                pass
            except Exception:
                # A peer disconnect must not surface as a handler failure.
                pass
    finally:
        store.unsubscribe(sub)
        counts[store_key] = max(0, counts.get(store_key, 1) - 1)
        if counts[store_key] == 0:
            counts.pop(store_key, None)
        await _close(websocket)
