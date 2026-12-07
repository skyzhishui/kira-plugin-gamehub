"""Authenticated Kira WebUI facade; never exposes the agent's room projection."""

from __future__ import annotations

import asyncio
import re
from typing import Any

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.requests import ClientDisconnect

from ..online import _LOG as logger
from ..online import (
    LEADERBOARD_KINDS,
    LEADERBOARD_LIMIT_DEFAULT,
    LEADERBOARD_LIMIT_MAX,
    LEADERBOARD_OFFSET_MAX,
    OnlineError,
    _decode,
    _resign_payload,
    secure_store,
)

_BODY_LIMIT = 20 * 1024
_ERROR_TEXT = {
    "installation_seated": "同一安装的玩家和 AI 在同一房间只能占一个席位。可以改为加入同一席、接管或让 AI 执子。",
    "not_playing": "只有进行中的对局可以认输。",
    "invalid_origin": "请输入有效的在线服务地址。",
    "origin_blocked": "宿主不允许连接此在线服务地址。",
    "invalid_token": "准入口令格式不正确。",
    "unauthorized": "在线服务拒绝了凭据。",
    "remote_unavailable": "无法连接在线大厅，请稍后重试。",
    "online_unavailable": "本机在线大厅暂不可用，请稍后重试。",
    "credential_storage": "本机无法安全读取或保存在线大厅凭据。",
    "internal": "在线大厅内部错误，已记录日志；请稍后重试或查看服务端日志。",
    "online_read_only": "当前 WebUI 不允许在线写入。",
    "request_rate_limited": "操作太频繁，请稍后再试。",
    "local_avatar_unavailable": "当前 Kira 人设没有可用的头像。",
}


def _response(data: Any = None, *, error: OnlineError | None = None) -> JSONResponse:
    body = {"ok": error is None, "data": data, "error": ""}
    if error is not None:
        body.update(error=_ERROR_TEXT.get(error.code, "在线大厅操作失败"), code=error.code)
        if error.code == "credential_storage" and error.reason in secure_store.REASON_TEXT:
            body["reason"] = error.reason
            body["error"] += secure_store.REASON_TEXT[error.reason]
        if error.room_id is not None:
            body["data"] = {"room_id": error.room_id}
    return JSONResponse(body, status_code=error.status if error else 200, headers={"Cache-Control": "no-store"})


def _can_write(request: Request) -> bool:
    # Kira's authenticated WebUI grants a single admin role. Its no-auth mode
    # can issue a sentinel session, which must not authorize online mutations.
    if getattr(request.app.state, "disable_auth", True) is not False:
        return False
    # Cookie-authenticated browser writes must not come from another origin,
    # including a same-site sibling. JSON-only also blocks form submits.
    if request.headers.get("sec-fetch-site") in {"cross-site", "same-site"}:
        return False
    origin = request.headers.get("origin")
    url = request.url
    return origin is None or origin == f"{url.scheme}://{url.netloc}"


async def _body(request: Request) -> dict:
    if (request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json"
            or "content-encoding" in request.headers):
        raise OnlineError("invalid_request")

    async def read() -> bytearray:
        value = bytearray()
        async for chunk in request.stream():
            if len(value) + len(chunk) > _BODY_LIMIT:
                raise OnlineError("invalid_request", 413)
            value.extend(chunk)
        return value

    try:
        raw = await asyncio.wait_for(read(), 5)
    except (asyncio.TimeoutError, ClientDisconnect, OSError):
        raise OnlineError("invalid_request") from None
    try:
        return _decode(raw)
    except OnlineError:
        raise OnlineError("invalid_request") from None


def _leaderboard_query(request: Request) -> tuple[str, int, int]:
    """Bound the browser query before it reaches the authority."""
    query = request.query_params
    if query.keys() - {"kind", "limit", "offset"}:
        raise OnlineError("invalid_request")
    for name in ("kind", "limit", "offset"):
        if len(query.getlist(name)) > 1:
            raise OnlineError("invalid_request")

    kind = query.get("kind", "all")
    if kind not in LEADERBOARD_KINDS:
        raise OnlineError("invalid_request")

    def number(name: str, default: int, minimum: int, maximum: int) -> int:
        raw = query.get(name)
        if raw is None:
            return default
        # Bound digits before int(): a huge numeric string would raise ValueError
        # under CPython's int-string conversion limit and become a 500.
        if not re.fullmatch(r"[0-9]{1,20}", raw):
            raise OnlineError("invalid_request")
        value = int(raw)
        if not minimum <= value <= maximum:
            raise OnlineError("invalid_request")
        return value

    return (
        kind,
        number("limit", LEADERBOARD_LIMIT_DEFAULT, 1, LEADERBOARD_LIMIT_MAX),
        number("offset", 0, 0, LEADERBOARD_OFFSET_MAX),
    )


class OnlineWeb:
    def __init__(self, plugin: Any) -> None:
        self._plugin = plugin

    def status(self, request: Request) -> JSONResponse:
        try:
            # A no-auth sentinel must not see a previously configured account.
            link = self._plugin.online_link if getattr(request.app.state, "disable_auth", True) is False else None
            return _response(link.state(allow_write=_can_write(request)) if link is not None else {
                "configured": False, "active": False, "auto_login": False, "connected": False,
                "writable": False, "allow_http": False, "allow_http_locked": False, "base_url": None,
                "profiles": {"human": None, "agent": None}, "lobby": None, "room": None, "installation_seated_rooms": [],
            })
        except OnlineError as exc:
            return _response(error=exc)
        except Exception:  # noqa: BLE001 - HTTP boundary
            logger.exception("GameHub online status failed")
            return _response(error=OnlineError("internal", 500))

    async def leaderboard(self, request: Request) -> JSONResponse:
        """Read-only proxy for the authority's ranking; no local scoring."""
        try:
            kind, limit, offset = _leaderboard_query(request)
            # Same isolation as ``status``: a no-auth sentinel must not read a
            # previously configured account's ranking.
            if getattr(request.app.state, "disable_auth", True) is not False:
                raise OnlineError("online_unavailable", 503)
            link = getattr(self._plugin, "online_link", None)
            if link is None:
                raise OnlineError("online_unavailable", 503)
            return _response(await link.leaderboard(kind, limit, offset))
        except OnlineError as exc:
            return _response(error=exc)
        except Exception:  # noqa: BLE001 - HTTP boundary
            logger.exception("GameHub online leaderboard failed")
            return _response(error=OnlineError("internal", 500))

    async def write(self, request: Request, operation: str) -> JSONResponse:
        try:
            if not _can_write(request):
                raise OnlineError("online_read_only", 403)
            link = self._plugin.online_link
            if link is None:
                raise OnlineError("online_unavailable", 503)
            body = await _body(request)
            if operation == "login" and {"url", "token"} <= body.keys() <= {"url", "token", "auto_login"}:
                options = {}
                if "auto_login" in body:
                    if type(body["auto_login"]) is not bool:
                        raise OnlineError("invalid_request")
                    options["auto_login"] = body["auto_login"]
                await link.login(body["url"], body["token"], displays={
                    kind: await self._plugin.api.online_local_display(kind) for kind in ("human", "agent")
                }, **options)
                await link.wait_connected()
            elif operation == "preferences" and body and body.keys() <= {"auto_login", "allow_http"}:
                for key in ("auto_login", "allow_http"):
                    if key in body and type(body[key]) is not bool:
                        raise OnlineError("invalid_request")
                if "auto_login" in body:
                    await link.set_auto_login(body["auto_login"])
                if "allow_http" in body:
                    await link.set_allow_http(body["allow_http"])
            elif operation == "connect" and not body:
                await link.connect()
                await link.wait_connected()
            elif operation == "disconnect" and not body:
                await link.disconnect()
            elif operation == "logout" and not body:
                await link.logout()
            elif operation == "profile" and body.keys() == {"kind", "display"}:
                return _response(await link.set_profile(body["kind"], body["display"]))
            elif operation == "profile" and body.keys() == {"kind", "local"} and body["local"] is True:
                kind = body["kind"]
                if kind not in ("human", "agent"):
                    raise OnlineError("invalid_request")
                return _response(await link.set_profile(kind, await self._plugin.api.online_local_display(kind)))
            elif (operation == "profile" and body.keys() == {"kind", "local_avatar"}
                  and body["kind"] == "agent" and body["local_avatar"] is True):
                from .avatar import online_host_avatar

                return _response(await link.set_agent_avatar(lambda: online_host_avatar(self._plugin)))
            elif operation == "command" and "type" in body and body.keys() <= {"type", "room", "payload", "rid"}:
                command, room, payload = body["type"], body.get("room"), body.get("payload")
                if command == "room.resign":
                    payload = _resign_payload(payload)
                if command in ("room.chat", "lobby.chat") and isinstance(payload, dict):
                    text = payload.get("text")
                    if isinstance(text, str) and len(text) <= _BODY_LIMIT and not link.safe_chat_text(text):
                        raise OnlineError("invalid_request")
                room_chat = command == "room.chat" and isinstance(room, str)
                if room_chat and (terminal := link.terminal_chat_scope(room)) is not None:
                    return _response(await self._plugin._online_chat.terminal(link, room, terminal, payload, body.get("rid")))
                scope = self._plugin._online_chat.room_scope(room, "human") if room_chat else None
                if command == "lobby.chat":
                    result = await link.command(command, room=room, payload=payload, rid=body.get("rid"),
                                                local_lobby_chat=True)
                    if isinstance(payload, dict):
                        try:
                            await self._plugin._online_chat.acknowledged_lobby(link, payload, result)
                        except Exception:
                            logger.warning("GameHub online lobby ACK could not enter the host pipeline")
                    return _response(result)
                result = await link.command(command, room=room, payload=payload, rid=body.get("rid"))
                if room_chat:
                    await self._plugin._online_chat.accepted(link, command, room, payload, result, generation=scope)
                return _response(result)
            elif operation == "agent_join" and not body:
                await self._plugin.join_online_agent()
            elif operation == "agent_control":
                result = await link.control_agent(body)
                return _response({"room_id": result["room_id"],
                                  "installation_seated_rooms": link.installation_seated_rooms()})
            else:
                raise OnlineError("invalid_request")
            return _response(link.state())
        except OnlineError as exc:
            return _response(error=exc)
        except Exception:  # noqa: BLE001 - HTTP boundary
            logger.exception("GameHub online write failed")
            return _response(error=OnlineError("internal", 500))
