"""Backend-only GameHub v1 client; the remote server is the online game authority.

Trusted host policy (never set by the browser):
* The plugin setting online_allow_http permits HTTP to public origins and
  literal RFC1918, ULA and loopback addresses.
* KIRA_GAMEHUB_ONLINE_DEV_LOOPBACK=1 permits HTTP to literal 127.0.0.1 or [::1].
* KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS is a JSON object mapping exact HTTPS
  origins to a single RFC1918/ULA IP each, e.g.
  '{"https://gamehub.lan:8443":"192.168.10.5"}'. All DNS answers for such an
  origin must match that IP; TLS verification remains enabled. Restart Kira to
  change host policy. Other nonpublic addresses are not allowed.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import math
import os
import re
import socket
import time
from collections import OrderedDict
from collections.abc import Callable
from contextlib import suppress
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from aiohttp import (
    ClientError,
    ClientSession,
    ClientTimeout,
    DummyCookieJar,
    TCPConnector,
    WSMsgType,
)
from aiohttp.abc import AbstractResolver
from yarl import URL

if __package__:
    from . import secure_store
    from .engine import games
    from .host.lobby_media import MAX_BYTES as _MAX_MEDIA_UPLOAD
    from .host.lobby_media import MEDIA_ID, MEDIA_KINDS, Attachment
    from .live_chat import MSG_ID, LiveChatStore, room_store_key, valid_chat_event
else:  # Standalone plugin tests.
    import secure_store
    from engine import games
    from host.lobby_media import MAX_BYTES as _MAX_MEDIA_UPLOAD
    from host.lobby_media import MEDIA_ID, MEDIA_KINDS, Attachment
    from live_chat import MSG_ID, LiveChatStore, room_store_key, valid_chat_event

try:
    from core.plugin import logger as _LOG
except ImportError:  # Standalone plugin tests.
    import logging

    _LOG = logging.getLogger(__name__)
_ROLES = ("human", "agent")
# Public display-name cap enforced on leaderboard rows. The KiraAI local
# profile projection keeps its own, looser limit, so this constant only
# bounds rows read from the authority's ranking page.
MAX_ONLINE_DISPLAY = 80
_UID = re.compile(r"id_[A-Za-z0-9_-]{22}")
_INSTALL_ID = re.compile(r"install:[A-Za-z0-9_-]{22}")
_FIXED = re.compile(r"[A-Za-z0-9_-]{43,256}")
_INSTANCE = re.compile(r"ghn_[A-Za-z0-9_-]{43}")
_BEARER = re.compile(r"ghb_[A-Za-z0-9_-]{43}")
_TICKET = re.compile(r"ght_[A-Za-z0-9_-]{43}")
_SECRET_TEXT = re.compile(r"gh[ibntr]_[A-Za-z0-9_-]{43}")
_ROOM = re.compile(r"[a-z2-7]{16}")
_RID = re.compile(r"[!-~]{1,128}")
_LOBBY_MSG_ID = MSG_ID
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_DNS = re.compile(rf"(?:{_LABEL}\.)+[a-z](?:[a-z0-9-]{{0,61}}[a-z0-9])?")
_MAX_REPLY = 512 * 1024
_MAX_DOWNLOAD = 32 * 1024 * 1024
_MAX_BODY = 16 * 1024
_MAX_AVATAR_UPLOAD = 1024 * 1024
_HISTORY = 200
_ROOM_DENIED = {"not_in_room", "room_not_found", "forbidden"}
_LIVE = {"waiting", "starting", "playing"}
_TERMINAL = {"settled", "archived", "abandoned"}
# Plugin-local switches: they never reach the authority and take no request ID.
_LOCAL_COMMANDS = {"room.control"}
_PUBLIC_COMMANDS = {
    "spectate.subscribe",
    "spectate.unsubscribe",
    "room.move.history",
    "room.takeover",
    "room.seat.transfer",
}
# Every status this link can still hold counts as readable history: settled/archived
# replays are the point, and the authority rules on access itself.
_REPLAY = _LIVE | _TERMINAL
_PRIVATE = tuple(
    map(
        ipaddress.ip_network,
        ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"),
    )
)
_BLOCK = tuple(
    map(
        ipaddress.ip_network,
        (
            "192.0.0.0/24",
            "192.88.99.0/24",
            "168.63.129.16/32",
            "2001::/23",
            "2002::/16",
            "3fff::/20",
            "fd00:ec2::254/128",
            "fd20:ce::254/128",
        ),
    )
)
_V6_GLOBAL = ipaddress.ip_network("2000::/3")
# "This network" (0.0.0.0/8) reports is_private on modern CPython; it is never a LAN peer.
_ZERO_NET = ipaddress.ip_network("0.0.0.0/8")
_GAME = re.compile(r"[a-z0-9_]{1,32}")
_AGENT_CONTROL = {
    op: f"room.{op}" for op in ("create", "join", "ready", "start", "leave")
}
_ACTION_FIELDS = {
    "seat",
    "expected_chair_epoch",
    "turn_id",
    "expected_version",
    "action",
}
_ROOM_STATUSES = ("waiting", "starting", "playing", "settled", "archived", "abandoned")
# Read-only authoritative leaderboard contract (mirrors the server's public API).
LEADERBOARD_KINDS = (
    "all",
    "gomoku",
    "reversi",
    "chess",
    "uno",
    "doudizhu",
    "aeroplane",
)
LEADERBOARD_LIMIT_DEFAULT = 50
LEADERBOARD_LIMIT_MAX = 50
# Pagination window matches the server's public cap; it is not a score cap.
LEADERBOARD_OFFSET_MAX = 1_000_000
# Scores and aggregate totals are independently bounded by the JavaScript
# safe-integer range: a value above this cannot be represented exactly by the
# browser's JSON number parsing, so such a page is a protocol violation. The
# plugin never invents or rounds points, so it rejects rather than truncates.
LEADERBOARD_VALUE_MAX = (1 << 53) - 1
_REST_WRITES = {
    "room.join": "join",
    "room.leave": "leave",
    "room.ready": "ready",
    "room.start": "start",
    "room.kick": "kick",
    "room.action": "actions",
    "room.chat": "chat",
    "room.extend_turn": "extend_turn",
    "room.resign": "resign",
}
_SERVER_ERRORS = {
    **dict.fromkeys(
        ("invalid_request", "illegal_move", "invalid_kind", "invalid_visibility"), 400
    ),
    **dict.fromkeys(("not_host", "forbidden", "spectator_readonly"), 403),
    **dict.fromkeys(("room_not_found", "not_found"), 404),
    **dict.fromkeys(
        (
            "stale_version",
            "stale_turn",
            "stale_epoch",
            "turn_expired",
            "seat_taken",
            "already_in_room",
            "not_ready",
            "room_full",
            "session_conflict",
            "not_in_room",
            "rid_conflict",
            "room_not_joinable",
            "installation_seated",
            "not_playing",
        ),
        409,
    ),
    "unauthorized": 401,
    "rate_limited": 413,
    "auth_rate_limited": 429,
    "spectator_rate_limited": 429,
    # The authority's transport limiter uses its own code and a 429 + Retry-After;
    # keep that distinct from the oversize `rate_limited` above.
    "request_rate_limited": 429,
    "unsupported_command": 501,
    "unavailable": 503,
}


class OnlineError(Exception):
    def __init__(
        self,
        code: str,
        status: int = 400,
        *,
        room_id: str | None = None,
        reason: str | None = None,
    ) -> None:
        super().__init__(code)
        self.code, self.status, self.room_id = code, status, room_id
        self.reason = (
            reason
            if code == "credential_storage" and reason in secure_store.REASON_TEXT
            else None
        )


class _SocketSendFenced(Exception):
    """The local guard declined the write before any WS frame was sent."""


@dataclass
class LobbyMediaWrite:
    """Keep the staged ref and RID stable if an explicit retry follows an ambiguous ACK.

    The room chat upload path reuses this guard so a retry never re-uploads.
    """

    rid: str = field(default_factory=lambda: uuid4().hex)
    media_id: str | None = None


def _resign_payload(payload: object) -> dict:
    if (
        not isinstance(payload, dict)
        or payload.keys() != {"seat", "expected_chair_epoch"}
        or any(
            type(value) is not int or not 0 <= value < (1 << 63)
            for value in payload.values()
        )
    ):
        raise OnlineError("invalid_request")
    return {
        "seat": payload["seat"],
        "expected_chair_epoch": payload["expected_chair_epoch"],
    }


def _matches(pattern: re.Pattern, value: object) -> bool:
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def _media_ref(value: object) -> dict | None:
    """Validate one optional ``{kind, media_id}`` reference without trusting extras."""
    if (
        not isinstance(value, dict)
        or value.keys() != {"kind", "media_id"}
        or value.get("kind") not in MEDIA_KINDS
        or not _matches(MEDIA_ID, value.get("media_id"))
    ):
        return None
    return {"kind": value["kind"], "media_id": value["media_id"]}


def _agent_control_request(body: dict) -> tuple[str, str | None, dict, str | None]:
    op, room, payload, rid = (
        body.get("op"),
        body.get("room"),
        body.get("payload", {}),
        body.get("rid"),
    )
    if (
        body.keys() - {"op", "room", "payload", "rid"}
        or not isinstance(op, str)
        or op not in _AGENT_CONTROL
        or not isinstance(payload, dict)
        or ("rid" in body and (not _matches(_RID, rid) or _SECRET_TEXT.search(rid)))
        or ("room" in body if op == "create" else not _matches(_ROOM, room))
    ):
        raise OnlineError("invalid_request")
    if op == "create":
        valid = (
            payload.keys() <= {"kind", "visibility"}
            and _matches(_GAME, payload.get("kind"))
            and payload.get("visibility", "public") in ("public", "unlisted")
        )
    elif op == "ready":
        valid = payload.keys() == {"ready"} and type(payload["ready"]) is bool
    elif op == "start":
        valid = (
            payload.keys()
            <= {"mode", "timeout_policy", "turn_seconds", "allow_takeover"}
            and payload.get("mode", "casual") in ("casual", "ranked")
            and payload.get("timeout_policy", "bot") in ("bot", "forfeit", "pause")
            and type(payload.get("turn_seconds", 1)) is int
            and 0 < payload.get("turn_seconds", 1) < (1 << 53)
            and type(payload.get("allow_takeover", False)) is bool
        )
    else:
        valid = not payload
    if not valid:
        raise OnlineError("invalid_request")
    return op, room, payload, rid


def _origin(value: object) -> tuple[str, str, int]:
    if (
        not isinstance(value, str)
        or len(value) > 300
        or not value.isascii()
        or any(ord(ch) < 33 or ord(ch) > 126 or ch in "%\\?#@" for ch in value)
    ):
        raise OnlineError("invalid_origin")
    try:
        parsed = urlsplit(value)
        host, port = parsed.hostname, parsed.port
    except ValueError:
        raise OnlineError("invalid_origin") from None
    if (
        not host
        or parsed.scheme not in {"https", "http"}
        or port == 0
        or len(host) > 253
    ):
        raise OnlineError("invalid_origin")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        if not _DNS.fullmatch(host):
            raise OnlineError("invalid_origin") from None
        authority = host
    else:
        authority = f"[{address.compressed}]" if address.version == 6 else str(address)
    canonical = f"{parsed.scheme}://{authority}" + (
        f":{port}" if port is not None else ""
    )
    if value != canonical:
        raise OnlineError("invalid_origin")
    return parsed.scheme, host, port or (443 if parsed.scheme == "https" else 80)


class _PinnedResolver(AbstractResolver):
    def __init__(self, host: str, port: int, answers: tuple) -> None:
        self.host, self.port, self.answers = host, port, answers

    async def resolve(
        self, host: str, port: int = 0, family: int = socket.AF_UNSPEC
    ) -> list[dict]:
        if (host, port) != (self.host, self.port):
            raise OSError("unexpected GameHub destination")
        return [
            {
                "hostname": host,
                "host": ip,
                "port": port,
                "family": ip_family,
                "proto": socket.IPPROTO_TCP,
                "flags": socket.AI_NUMERICHOST,
            }
            for ip_family, ip in self.answers
            if family in (socket.AF_UNSPEC, ip_family)
        ]

    async def close(self) -> None:
        pass


class EgressPolicy:
    """Origin and IP checks are applied before credentials are sent, including on restore."""

    def __init__(
        self,
        *,
        allow_http: bool = False,
        dev_loopback: bool = False,
        private_origins: dict | None = None,
    ) -> None:
        self._allow_http = allow_http is True
        self._dev_loopback = dev_loopback
        self._private = {}
        try:
            if private_origins is not None and not isinstance(private_origins, dict):
                raise ValueError
            for origin, value in (private_origins or {}).items():
                scheme, _, _ = _origin(origin)
                if not isinstance(value, str) or "%" in value:
                    raise ValueError
                ip = ipaddress.ip_address(value)
                if (
                    scheme != "https"
                    or not any(ip in block for block in _PRIVATE)
                    or any(ip in block for block in _BLOCK)
                ):
                    raise ValueError
                self._private[origin] = ip
        except (ValueError, OnlineError):
            raise OnlineError("invalid_host_policy", 503) from None

    @property
    def allow_http(self) -> bool:
        return self._allow_http

    def set_allow_http(self, allow_http: bool) -> None:
        """Runtime opt-in from the WebUI login card; the host policy stays a floor."""
        self._allow_http = allow_http is True

    @classmethod
    def from_env(cls, *, allow_http: bool = False) -> EgressPolicy:
        try:
            private = json.loads(
                os.environ.get("KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS", "{}")
            )
            if not isinstance(private, dict):
                raise ValueError
        except (ValueError, RecursionError):
            raise OnlineError("invalid_host_policy", 503) from None
        return cls(
            allow_http=allow_http,
            dev_loopback=os.environ.get("KIRA_GAMEHUB_ONLINE_DEV_LOOPBACK") == "1",
            private_origins=private,
        )

    def _permits_dev_loopback(self, host: str) -> bool:
        return self._dev_loopback and host in {"127.0.0.1", "::1"}

    async def pin(self, origin: str) -> _PinnedResolver:
        scheme, host, port = _origin(origin)
        fixed = self._private.get(origin)
        loopback = scheme == "http" and self._permits_dev_loopback(host)
        if scheme == "http" and not (self.allow_http or loopback):
            raise OnlineError("origin_blocked", 403)

        try:
            literal = ipaddress.ip_address(host)
        except ValueError:
            try:
                rows = await asyncio.wait_for(
                    asyncio.get_running_loop().getaddrinfo(
                        host + ".",
                        port,
                        family=socket.AF_UNSPEC,
                        type=socket.SOCK_STREAM,
                        proto=socket.IPPROTO_TCP,
                    ),
                    4,
                )
            except (OSError, asyncio.TimeoutError):
                raise OnlineError("remote_unavailable", 502) from None
            raw = [
                (family, endpoint[0])
                for family, _, _, _, endpoint in rows
                if family == socket.AF_INET
                or (family == socket.AF_INET6 and endpoint[3] == 0)
            ]
            if not raw or len(raw) != len(rows):
                raise OnlineError("origin_blocked", 403)
        else:
            raw = [(socket.AF_INET if literal.version == 4 else socket.AF_INET6, host)]

        for family, value in raw:
            try:
                ip = ipaddress.ip_address(value)
            except ValueError:
                raise OnlineError("origin_blocked", 403) from None
            public = (
                ip.is_global
                and not (
                    ip.is_multicast
                    or ip.is_reserved
                    or ip.is_loopback
                    or ip.is_link_local
                )
                and (ip.version == 4 or ip in _V6_GLOBAL)
                and not any(ip in block for block in _BLOCK)
            )
            # The explicit HTTP opt-in also accepts literal RFC1918, ULA and loopback addresses.
            # A hostname resolving to a private IP stays blocked (rebinding),
            # and link-local (cloud metadata), unspecified, reserved, multicast and IPv4-mapped
            # addresses stay blocked even here.
            lan = (
                scheme == "http"
                and self.allow_http
                and str(ip) == host
                and (ip.is_loopback or any(ip in block for block in _PRIVATE))
                and not (ip.is_link_local or ip.is_multicast or ip.is_unspecified)
                and not (ip.is_reserved and not ip.is_loopback)
                and getattr(ip, "ipv4_mapped", None) is None
                and not (ip.version == 4 and ip in _ZERO_NET)
                and not any(ip in block for block in _BLOCK)
            )
            authorized = (
                (ip == fixed)
                if fixed is not None
                else (public or lan or (loopback and str(ip) == host))
            )
            if not authorized or (family == socket.AF_INET) != (ip.version == 4):
                raise OnlineError("origin_blocked", 403)
        return _PinnedResolver(host, port, tuple(dict.fromkeys(raw)))


def _bad_json(_: str) -> None:
    raise ValueError("non-finite JSON")


def _finite_json(raw: str) -> float:
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError("non-finite JSON")
    return value


def _decode(raw: bytes | str, status: int = 502) -> dict:
    try:
        value = json.loads(raw, parse_constant=_bad_json, parse_float=_finite_json)
        if not isinstance(value, dict):
            raise ValueError
        return value
    except (ValueError, RecursionError):
        # Keep the real HTTP status: a gateway 502/503 HTML page must not look
        # like an old authority that has no endpoint (404/405/501).
        raise OnlineError("remote_protocol", status) from None


def _server_error(code: object, room: object = None) -> OnlineError:
    status = _SERVER_ERRORS.get(code) if isinstance(code, str) else None
    return (
        OnlineError(code, status, room_id=room if _matches(_ROOM, room) else None)
        if status
        else OnlineError("remote_error", 502)
    )


class _Transport:
    def __init__(self, origin: str, resolver: _PinnedResolver) -> None:
        from aiohttp import TraceConfig

        self.origin = URL(origin).origin()
        trace = TraceConfig()

        async def deny_redirect(*_args) -> None:
            # aiohttp's WS handshake follows redirects internally unless the
            # redirect trace interrupts it before the next request is sent.
            raise OnlineError("remote_redirect", 502)

        async def check_origin(_session, _context, params) -> None:
            if params.url.origin() != self.origin:
                raise OnlineError("origin_blocked", 403)

        trace.on_request_redirect.append(deny_redirect)
        trace.on_request_start.append(check_origin)
        self.session = ClientSession(
            connector=TCPConnector(resolver=resolver, use_dns_cache=False, limit=12),
            trace_configs=[trace],
            trust_env=False,
            cookie_jar=DummyCookieJar(),
            auto_decompress=False,
            headers={"Accept-Encoding": "identity"},
            timeout=ClientTimeout(total=6, connect=4, sock_read=5),
        )

    async def close(self) -> None:
        await self.session.close()

    async def json(
        self,
        path: str,
        token: str,
        *,
        body: dict | None = None,
        rid: str | None = None,
        query: dict | None = None,
        raw_body: tuple[bytes, str] | None = None,
    ) -> dict:
        headers = {"Authorization": f"Bearer {token}"}
        raw = None
        if raw_body is not None:
            raw, headers["Content-Type"] = raw_body
        if rid is not None:
            headers["Idempotency-Key"] = rid
        try:
            async with self.session.request(
                "GET" if body is None and raw_body is None else "POST",
                self.origin.with_path(path).with_query(query),
                json=body,
                data=raw,
                headers=headers,
                allow_redirects=False,
            ) as response:
                if 300 <= response.status < 400:
                    raise OnlineError("remote_redirect", 502)
                if response.status == 401:
                    raise OnlineError("unauthorized", 401)
                if (
                    response.content_length or 0
                ) > _MAX_REPLY or "Content-Encoding" in response.headers:
                    raise OnlineError("remote_protocol", 502)
                raw = bytearray()
                async for chunk in response.content.iter_chunked(16 * 1024):
                    raw.extend(chunk)
                    if len(raw) > _MAX_REPLY:
                        raise OnlineError("remote_protocol", 502)
                data = _decode(raw, response.status)
                if response.status != 200:
                    raise _server_error(data.get("error"), data.get("room_id"))
                return data
        except (ClientError, OSError, asyncio.TimeoutError):
            raise OnlineError("remote_unavailable", 502) from None

    async def socket(self, ticket: str):
        try:
            return await asyncio.wait_for(
                self.session.ws_connect(
                    self.origin.with_path("/v1/ws").with_query(token=ticket),
                    heartbeat=20,
                    max_msg_size=_MAX_REPLY,
                    compress=0,
                ),
                6,
            )
        except (ClientError, OSError, asyncio.TimeoutError):
            raise OnlineError("remote_unavailable", 502) from None


def _profile(value: object, kind: str, uid: str, *, fixed: str = "") -> dict:
    if (
        not isinstance(value, dict)
        or value.get("identity_id") != uid
        or value.get("kind") != kind
        or not isinstance(value.get("display"), str)
        or len(value["display"]) > 128
    ):
        raise OnlineError("remote_protocol", 502)
    avatar, family, display = (
        value.get("avatar_url"),
        value.get("client_family"),
        value["display"],
    )
    if not isinstance(avatar, str) or not re.fullmatch(
        rf"/v1/avatars/{uid}/[0-9a-f]{{64}}", avatar
    ):
        avatar = None
    if not isinstance(family, str) or not re.fullmatch(r"[a-z0-9_-]{1,32}", family):
        family = None
    if _SECRET_TEXT.search(display) or (fixed and fixed in display):
        display = "Player"
    return {
        "identity_id": uid,
        "kind": kind,
        "display": display,
        "avatar_url": avatar,
        "client_family": family,
    }


def _clean_wire(value):
    """No credential-bearing envelopes or unexpected credential fields leave the backend."""
    if isinstance(value, dict):
        return {
            key: _clean_wire(item)
            for key, item in value.items()
            if key
            not in {
                "installation_id",
                "instance_token",
                "token",
                "tokens",
                "ticket",
                "resume_token",
            }
            and not _SECRET_TEXT.search(key)
        }
    if isinstance(value, list):
        return [_clean_wire(item) for item in value]
    return _SECRET_TEXT.sub("[redacted]", value) if isinstance(value, str) else value


def _roster_row(value: object) -> dict | None:
    if (
        not isinstance(value, dict)
        or not _matches(_UID, value.get("identity_id"))
        or value.get("kind") not in _ROLES
    ):
        return None
    with suppress(OnlineError):
        return _profile(value, value["kind"], value["identity_id"])
    return None


def _activity(value: object) -> dict | None:
    """Optional presence hint: the single room this identity is playing in.

    Unknown extra keys are dropped rather than failing the whole roster row;
    a malformed hint is simply omitted, matching the other defensive lobby
    projections. Status is fixed to ``playing`` so the roster never advertises
    a waiting room as live activity.
    """
    if not isinstance(value, dict):
        return None
    room_id, kind, status = value.get("room_id"), value.get("kind"), value.get("status")
    if not _matches(_ROOM, room_id) or not _matches(_GAME, kind) or status != "playing":
        return None
    return {"room_id": room_id, "kind": kind, "status": "playing"}


def _lobby_row(value: object, *, sibling_activity: object = None) -> dict | None:
    """Lobby roster row: the public profile plus an optional activity hint.

    ``activity`` may be nested in the roster row (lobby.state roster) or sent
    beside the profile (presence frames). It never enters ``_profile`` output,
    so the local profile cache and ``GET /online`` stay profile-only.
    """
    person = _roster_row(value)
    if person is None:
        return None
    activity = _activity(value.get("activity") if isinstance(value, dict) else None)
    if activity is None:
        activity = _activity(sibling_activity)
    if activity is not None:
        person["activity"] = activity
    return person


def _room_version(value: object) -> bool:
    return type(value) is int and 0 <= value < (1 << 63)


def _waiting_occupants(value: object) -> list[dict]:
    if not isinstance(value, list):
        return []
    rows, seen, duplicates = [], set(), set()
    for row in value:
        if (
            not isinstance(row, dict)
            or "seat" not in row
            or (row["seat"] is not None and not _room_version(row["seat"]))
            or type(row.get("ready")) is not bool
        ):
            continue
        public = {"seat": row["seat"], "ready": row["ready"]}
        if not _matches(_UID, uid := row.get("identity_id")):
            continue
        if uid in seen:
            duplicates.add(uid)
        seen.add(uid)
        profile = _roster_row(row.get("profile"))
        rows.append(
            {
                **public,
                "identity_id": uid,
                "profile": profile
                if profile is not None and profile["identity_id"] == uid
                else None,
            }
        )
    return [row for row in rows if row.get("identity_id") not in duplicates]


def _card(value: object) -> dict | None:
    if (
        not isinstance(value, dict)
        or not _matches(_ROOM, value.get("room_id"))
        or not _matches(_GAME, value.get("kind"))
    ):
        return None
    card = {
        "room_id": value["room_id"],
        "kind": value["kind"],
        "joinable": value.get("joinable") is True,
    }
    for key, options in (
        ("status", ("waiting", "starting", "playing")),
        ("visibility", ("public", "unlisted")),
    ):
        if value.get(key) in options:
            card[key] = value[key]
    for key in ("member_count", "capacity", "created_at", "version"):
        if type(value.get(key)) in (int, float):
            card[key] = value[key]
    if _matches(_UID, value.get("host_identity")):
        card["host_identity"] = value["host_identity"]
    return card


def _leaderboard_page(raw: object, kind: str, limit: int, offset: int) -> dict:
    """Validate one authoritative leaderboard page and keep only contract fields.

    The server is the only scorer and ranker. This layer must not re-sort,
    re-rank, or invent points; it only rejects malformed envelopes and strips
    any unexpected wire fields before the browser sees them. The echoed page
    window must match the bounded request so a server bug cannot shift rows
    behind a client cursor.
    """
    if not isinstance(raw, dict) or raw.get("kind") != kind:
        raise OnlineError("remote_protocol", 502)
    entries, total = raw.get("entries"), raw.get("total")
    page_limit, page_offset = raw.get("limit"), raw.get("offset")
    if (
        not isinstance(entries, list)
        or len(entries) > limit
        or type(total) is not int
        or not 0 <= total <= LEADERBOARD_VALUE_MAX
        or type(page_limit) is not int
        or page_limit != limit
        or type(page_offset) is not int
        or page_offset != offset
    ):
        raise OnlineError("remote_protocol", 502)
    rows = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise OnlineError("remote_protocol", 502)
        rank, uid, display, points = (
            entry.get("rank"),
            entry.get("identity_id"),
            entry.get("display"),
            entry.get("points"),
        )
        if (
            type(rank) is not int
            or rank < 1
            or not _matches(_UID, uid)
            or not isinstance(display, str)
            or len(display) > MAX_ONLINE_DISPLAY
            or _SECRET_TEXT.search(display)
            or type(points) is not int
            or not 0 <= points <= LEADERBOARD_VALUE_MAX
        ):
            raise OnlineError("remote_protocol", 502)
        row = {"rank": rank, "identity_id": uid, "display": display, "points": points}
        # Public identity kind is authoritative and optional. Older servers
        # omit it and a deleted identity may send null; never infer it from the
        # UID or display text, just leave it absent for the client fallback.
        if entry.get("kind") in ("human", "agent"):
            row["kind"] = entry["kind"]
        rows.append(row)
    return {
        "kind": kind,
        "entries": rows,
        "total": total,
        "limit": page_limit,
        "offset": page_offset,
    }


def _leaderboard_args(kind: object, limit: object, offset: object) -> None:
    if kind not in LEADERBOARD_KINDS:
        raise OnlineError("invalid_request")
    if (
        type(limit) is not int
        or not 1 <= limit <= LEADERBOARD_LIMIT_MAX
        or type(offset) is not int
        or not 0 <= offset <= LEADERBOARD_OFFSET_MAX
    ):
        raise OnlineError("invalid_request")


@dataclass(frozen=True)
class _Install:
    origin: str
    installation_id: str
    uids: dict[str, str]
    token: str = field(repr=False)
    # Chat-token screening fingerprint of the admission token: only its
    # length and SHA-256 hex digest are persisted, never the token itself.
    token_len: int | None = None
    token_sha256: str | None = None

    @classmethod
    def parse(cls, data: dict) -> _Install:
        origin = data.get("origin")
        _origin(origin)
        install_id, uids, token = (
            data.get("installation_id"),
            data.get("uids"),
            data.get("instance_token"),
        )
        if (
            not _matches(_INSTALL_ID, install_id)
            or not _matches(_INSTANCE, token)
            or not isinstance(uids, dict)
            or uids.keys() != set(_ROLES)
            or not all(_matches(_UID, value) for value in uids.values())
            or uids["human"] == uids["agent"]
        ):
            raise OnlineError("remote_protocol", 502)
        # Screening data is optional (legacy files load unchanged). A corrupt
        # or one-sided pair disables screening for this installation only
        # instead of failing activation; it can never enable a wrong match.
        raw_len, raw_sha = data.get("token_len"), data.get("token_sha256")
        token_len = raw_len if type(raw_len) is int and 43 <= raw_len <= 256 else None
        token_sha = (
            raw_sha
            if isinstance(raw_sha, str) and re.fullmatch(r"[0-9a-f]{64}", raw_sha)
            else None
        )
        if token_len is None or token_sha is None:
            token_len = token_sha = None
        return cls(origin, install_id, uids, token, token_len, token_sha)

    def persist(self, path: Path) -> None:
        payload = {
            "origin": self.origin,
            "installation_id": self.installation_id,
            "uids": self.uids,
            "instance_token": self.token,
        }
        if self.token_len is not None and self.token_sha256 is not None:
            payload["token_len"] = self.token_len
            payload["token_sha256"] = self.token_sha256
        _write_local_json(path, payload)


def _write_local_json(path: Path, payload: dict) -> None:
    secure_store.write_secret_json(path, payload)


def _install_fingerprint(install: _Install) -> tuple[int, bytes] | None:
    if install.token_len is None or install.token_sha256 is None:
        return (
            None  # Legacy or corrupt screening data keeps chat unfiltered on this link.
        )
    return install.token_len, bytes.fromhex(install.token_sha256)


def _read_local_json(path: Path) -> dict | None:
    try:
        return secure_store.read_secret_json(path)
    except OSError as exc:
        raise _storage_failure(exc) from None


def _storage_failure(exc: OSError) -> OnlineError:
    return OnlineError(
        "credential_storage", 503, reason=secure_store.storage_reason(exc)
    )


def _read_install(path: Path) -> _Install | None:
    data = _read_local_json(path)
    try:
        return _Install.parse(data) if data is not None else None
    except OnlineError:
        raise OnlineError("credential_storage", 503, reason="corrupt") from None


def _read_resume(path: Path) -> dict:
    """Read advisory subscription intent; the authority reauthorizes it on reconnect."""
    try:
        raw = secure_store.read_advisory_json(path)
    except OSError:
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict = {}
    rooms = raw.get("rooms")
    if isinstance(rooms, dict):
        seeded = {
            kind: rooms[kind] for kind in _ROLES if _matches(_ROOM, rooms.get(kind))
        }
        if seeded:
            out["rooms"] = seeded
    if _matches(_ROOM, raw.get("spectator")):
        out["spectator"] = raw["spectator"]
    control = raw.get("control")
    if (
        "control" not in raw
        and isinstance(legacy := raw.get("delegation"), list)
        and len(legacy) == 3
    ):
        control = {
            "room_id": legacy[0],
            "seat": legacy[1],
            "chair_epoch": legacy[2],
            "agent_driving": True,
        }
    if (
        isinstance(control, dict)
        and set(control) == {"room_id", "seat", "chair_epoch", "agent_driving"}
        and _matches(_ROOM, control["room_id"])
        and control["room_id"] in out.get("rooms", {}).values()
        and all(_room_version(control[key]) for key in ("seat", "chair_epoch"))
        and type(control["agent_driving"]) is bool
    ):
        out["control"] = control
    excluded = raw.get("excluded")
    if isinstance(excluded, dict) and (
        blocked := {
            kind: excluded[kind]
            for kind in _ROLES
            if _matches(_ROOM, excluded.get(kind))
        }
    ):
        out["excluded"] = blocked
    return out


@dataclass
class _Role:
    kind: str
    uid: str
    token: str | None = field(default=None, repr=False)
    profile: dict | None = None
    login_display: str | None = (
        None  # 上次登录写过的本机默认昵称；固定令牌重新登记会把它盖回种子名
    )
    room_id: str | None = None
    admission_kind: tuple[str, str] | None = None
    admitted_room: str | None = None
    excluded_room: str | None = None
    room_chat_scope: str | None = None
    spectator_id: str | None = None
    spectator: dict | None = None
    spectator_takeover: tuple[int, int] | None = None
    lobby_paused: bool = False
    restoring_lobby: bool = False
    room: dict | None = None
    room_seq: int = -1
    room_chat_seq: int = -1
    socket: object | None = field(default=None, repr=False)
    task: asyncio.Task | None = field(default=None, repr=False)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    token_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    pending: dict = field(default_factory=dict, repr=False)
    lobby_generation: str | None = None
    lobby_seq: int = -1
    resign_receipts: OrderedDict[str, tuple[str, dict, dict]] = field(
        default_factory=OrderedDict, repr=False
    )
    transfer_receipts: OrderedDict[str, tuple[str, str, dict]] = field(
        default_factory=OrderedDict, repr=False
    )


class OnlineLink:
    """One installation. Only trusted Python code can select an agent role.

    ``role_view(kind)`` returns a detached, server-projected room. Internal
    consumers can register a synchronous ``subscribe_room(kind, callback)``
    callback (room or None), then use ``command(..., kind=kind)`` to submit
    with the snapshot's authoritative seat/turn/version/epoch. Callbacks must
    schedule longer work rather than blocking the link's reader.
    """

    def __init__(
        self,
        data_dir: Path,
        policy: EgressPolicy | None = None,
        *,
        on_lobby_chat: Callable | None = None,
        on_lobby_result: Callable[[object, str, str, dict], object] | None = None,
        lobby_result_enabled: bool | None = None,
        on_chat_mirror: Callable[[str, dict], None] | None = None,
        on_chat_media: Callable[[dict], object] | None = None,
        cache_chat_media: Callable[[str, str, str, bytes], None] | None = None,
    ) -> None:
        self._path = data_dir / "online-install.json"
        self._preferences_path = data_dir / "online-preferences.json"
        self._resume_path = data_dir / "online-resume.json"
        self._policy = policy if policy is not None else EgressPolicy.from_env()
        # A host policy that already allows http is a floor: the login card may add
        # the runtime preference, never remove an operator's opt-in.
        self._allow_http_forced = self._policy.allow_http
        self._allow_http_pref = False
        self._saved_install: _Install | None = None
        self._auto_login = False
        self._configuration_loaded = False
        self._install: _Install | None = None
        self._transport: _Transport | None = None
        self._roles: dict[str, _Role] = {}
        self._callbacks: dict[str, list[Callable]] = {kind: [] for kind in _ROLES}
        self._gate = asyncio.Lock()
        self._closed = False
        self._storage_error: str | None = None
        self._lobby: dict | None = None
        self._on_lobby_chat = on_lobby_chat
        self._on_lobby_result = on_lobby_result
        # The host rebuilds the link on a config save, so a single build-time
        # read suffices; a non-bool value must fail open (aware), never crash.
        self._lobby_result_enabled = (
            lobby_result_enabled if type(lobby_result_enabled) is bool else True)
        self._on_chat_mirror = on_chat_mirror
        self._on_chat_media = on_chat_media
        self._cache_chat_media = cache_chat_media
        self._store = LiveChatStore()
        # Bounded own lobby lines: msg_id -> (text, display). Used only for
        # "quote means mention" and in-window quote excerpts; never a DB lookup.
        self._own_lobby: OrderedDict[str, tuple[str, str]] = OrderedDict()
        # Bounded remote mirror guard is owned by OnlineChat; this is only the
        # media download trigger so every accepted live frame is cached once.
        self._media_seen: OrderedDict[str, None] = OrderedDict()
        self._fixed_fingerprint: tuple[int, bytes] | None = None
        self._control: dict | None = None
        self._control_revision = 0
        self._driver_wanted: dict[str, tuple[tuple[str, int, int], bool]] = {}
        self._driver_current: dict[str, asyncio.Task] = {}
        self._driver_parked: set[str] = set()
        self._driver_tasks: set[asyncio.Task] = set()
        self._takeover_fence: tuple[str, int, int] | None = None
        self._pair_tasks: dict[str, asyncio.Task] = {}
        self._resume: dict | None = None
        self._resume_last: dict | None = None
        self._resume_retry_at = 0.0

    async def start(self) -> None:
        async with self._gate:
            if self._closed or self._configuration_loaded:
                return
            self._load_configuration()
            if self._auto_login and self._saved_install is not None:
                try:
                    self._check_credential_storage()
                except OnlineError as exc:
                    _LOG.warning(
                        "GameHub online auto-login skipped: credential storage (%s)",
                        exc.reason,
                    )
                else:
                    self._connect_saved(self._saved_install)

    def _load_configuration(self) -> None:
        if self._configuration_loaded:
            return
        self._configuration_loaded = True
        try:
            preferences = _read_local_json(self._preferences_path)
            self._auto_login = (
                preferences is not None and preferences.get("auto_login") is True
            )
            self._allow_http_pref = (
                preferences is not None and preferences.get("allow_http") is True
            )
        except OnlineError as exc:
            _LOG.warning(f"GameHub online preferences could not be read ({exc.reason})")
        self._apply_allow_http()
        self._load_saved_install()

    def _load_saved_install(self) -> None:
        try:
            self._saved_install = _read_install(self._path)
        except OnlineError as exc:
            self._saved_install = None
            self._storage_error = exc.reason or "io"
            _LOG.warning(
                f"GameHub online credentials could not be read ({self._storage_error})"
            )
        else:
            self._storage_error = None

    def _check_credential_storage(self) -> None:
        try:
            secure_store.check_writable(self._path)
        except OSError as exc:
            raise _storage_failure(exc) from None

    def _connect_saved(self, install: _Install) -> None:
        # Keep current subscription intent across a temporary disconnect, even if its last write failed.
        if self._resume is None:
            self._resume = _read_resume(self._resume_path)
        self._control = self._resume.get("control")
        roles = {kind: _Role(kind, uid) for kind, uid in install.uids.items()}
        # Seed both roles before either reader can persist a change.
        for role in roles.values():
            self._seed_resume(role)
        # Give each activation a distinct identity for the in-flight transport fence.
        self._activate(replace(install), roles=roles)
        if self._control is not None:
            self._remember_resume()  # Rewrite any legacy intent immediately in the new format.

    def _apply_allow_http(self) -> None:
        self._policy.set_allow_http(self._allow_http_forced or self._allow_http_pref)

    def _save_preferences(self) -> None:
        try:
            _write_local_json(
                self._preferences_path,
                {"auto_login": self._auto_login, "allow_http": self._allow_http_pref},
            )
        except OSError as exc:
            raise _storage_failure(exc) from None

    def _save_auto_login(self, auto_login: bool) -> None:
        previous = self._auto_login
        self._auto_login = auto_login
        try:
            self._save_preferences()
        except OnlineError:
            self._auto_login = previous
            raise

    async def set_auto_login(self, auto_login: bool) -> None:
        async with self._gate:
            if self._closed:
                raise OnlineError("online_unavailable", 503)
            if type(auto_login) is not bool:
                raise OnlineError("invalid_request")
            self._load_configuration()
            self._save_auto_login(auto_login)

    async def set_allow_http(self, allow_http: bool) -> None:
        """Persist the WebUI opt-in and disconnect an origin that loses HTTP access."""
        async with self._gate:
            if self._closed:
                raise OnlineError("online_unavailable", 503)
            if type(allow_http) is not bool:
                raise OnlineError("invalid_request")
            self._load_configuration()
            previous = self._allow_http_pref
            self._allow_http_pref = allow_http
            try:
                self._save_preferences()
            except OnlineError:
                self._allow_http_pref = previous
                raise
            was_allowed = self._policy.allow_http
            self._apply_allow_http()
            if (
                was_allowed
                and not self._policy.allow_http
                and self._install is not None
            ):
                scheme, host, _ = _origin(self._install.origin)
                if scheme == "http" and not self._policy._permits_dev_loopback(host):
                    # Drop the activation before awaiting cleanup, fencing readers and pending DNS pins.
                    await self._disconnect()

    async def connect(self) -> None:
        async with self._gate:
            if self._closed:
                raise OnlineError("online_unavailable", 503)
            if self._install is not None:
                return
            if self._configuration_loaded:
                self._load_saved_install()
            else:
                self._load_configuration()
            if self._storage_error:
                raise OnlineError("credential_storage", 503, reason=self._storage_error)
            if self._saved_install is None:
                raise OnlineError("not_configured", 409)
            self._check_credential_storage()
            self._connect_saved(self._saved_install)

    async def disconnect(self) -> None:
        async with self._gate:
            if self._closed:
                raise OnlineError("online_unavailable", 503)
            await self._disconnect()

    def _seed_resume(self, role: _Role) -> None:
        if self._resume is None:
            return
        room = self._resume.get("rooms", {}).get(role.kind)
        if role.room_id is None and _matches(_ROOM, room):
            role.room_id = room
        role.excluded_room = self._resume.get("excluded", {}).get(role.kind)
        if (
            role.kind == "human"
            and role.room_id is None
            and role.spectator_id is None
            and _matches(_ROOM, self._resume.get("spectator"))
        ):
            role.spectator_id = self._resume["spectator"]

    def safe_chat_text(self, value: str) -> bool:
        if _SECRET_TEXT.search(value):
            return False
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            return False
        if self._fixed_fingerprint is None:
            return True
        length, digest = self._fixed_fingerprint
        return not any(
            hashlib.sha256(value[i : i + length].encode()).digest() == digest
            for i in range(len(value) - length + 1)
        )

    def _activate(
        self,
        install: _Install,
        *,
        transport: _Transport | None = None,
        roles: dict[str, _Role] | None = None,
    ) -> None:
        self._install, self._transport = install, transport
        self._fixed_fingerprint = _install_fingerprint(install)
        self._roles = (
            roles
            if roles is not None
            else {kind: _Role(kind, uid) for kind, uid in install.uids.items()}
        )
        for role in self._roles.values():
            role.task = asyncio.create_task(
                self._run(role), name=f"gamehub-online-{role.kind}"
            )

    async def login(
        self,
        origin: str,
        fixed: str,
        *,
        displays: dict[str, str] | None = None,
        auto_login: bool | None = None,
    ) -> None:
        async with self._gate:
            if self._closed:
                raise OnlineError("online_unavailable", 503)
            if self._configuration_loaded and self._install is None:
                self._load_saved_install()
            else:
                self._load_configuration()
            if self._storage_error:
                raise OnlineError("credential_storage", 503, reason=self._storage_error)
            if self._saved_install is not None:
                raise OnlineError("already_configured", 409)
            if auto_login is not None and type(auto_login) is not bool:
                raise OnlineError("invalid_request")
            if not _matches(_FIXED, fixed):
                raise OnlineError("invalid_token")
            # Enrollment that cannot be saved leaves an orphaned installation.
            self._check_credential_storage()
            resolver = await self._policy.pin(origin)
            try:
                transport = _Transport(origin, resolver)
            except (OSError, ValueError, RuntimeError):
                _LOG.exception("GameHub online transport initialization failed")
                raise OnlineError("online_unavailable", 503) from None
            try:
                reply = await transport.json("/v1/auth/enroll", fixed, body={})
                profiles, tokens = reply.get("profiles"), reply.get("tokens")
                if not isinstance(profiles, dict) or not isinstance(tokens, dict):
                    raise OnlineError("remote_protocol", 502)
                uids = {
                    kind: profiles[kind].get("identity_id")
                    if isinstance(profiles.get(kind), dict)
                    else None
                    for kind in _ROLES
                }
                install = _Install.parse({**reply, "origin": origin, "uids": uids})
                if (
                    not all(_matches(_BEARER, tokens.get(kind)) for kind in _ROLES)
                    or tokens["human"] == tokens["agent"]
                ):
                    raise OnlineError("remote_protocol", 502)
                roles = {
                    kind: _Role(
                        kind,
                        uid,
                        tokens[kind],
                        _profile(profiles[kind], kind, uid, fixed=fixed),
                    )
                    for kind, uid in install.uids.items()
                }
                # Persist only a length/hash fingerprint of the admission token.
                install = replace(
                    install,
                    token_len=len(fixed),
                    token_sha256=hashlib.sha256(fixed.encode()).hexdigest(),
                )
                try:
                    install.persist(self._path)
                except OSError as exc:
                    raise _storage_failure(exc) from None
                if auto_login is not None:
                    try:
                        self._save_auto_login(auto_login)
                    except OnlineError:
                        # Undo the new credential write; if that fails, keep it available for recovery.
                        try:
                            secure_store.remove_local_file(self._path)
                        except OSError:
                            self._saved_install = install
                            self._resume = {}
                            _LOG.warning(
                                "GameHub online credentials could not be rolled back"
                            )
                        raise
                self._saved_install = install
                self._resume = {}
                self._activate(install, transport=transport, roles=roles)
            except BaseException:
                # Keep committed credentials on activation failure so Connect can recover.
                with suppress(Exception):
                    if self._transport is transport:
                        await self._disconnect()
                    else:
                        await transport.close()
                raise
            for kind, role in roles.items():
                name = (displays or {}).get(kind, "").strip()[:80].rstrip()
                # Naming is optional and must not publish admission credentials. A fixed-token
                # login only writes the local default when the stored nickname is still that
                # default, so a nickname chosen in the profile is never overwritten.
                if not name or not name.isprintable() or not self.safe_chat_text(name):
                    continue
                try:
                    stored = _profile(
                        (await self._request(role, "/v1/profile"))["profile"],
                        kind,
                        role.uid,
                    )["display"]
                except OnlineError:
                    continue
                if stored == role.login_display:
                    continue
                if stored == name or stored == role.profile.get("display"):
                    with suppress(OnlineError):
                        await self._update_display(role, name)
                        role.login_display = name

    async def logout(self) -> None:
        async with self._gate:
            if self._closed:
                raise OnlineError("online_unavailable", 503)
            try:
                secure_store.remove_local_file(self._path)
            except OSError as exc:
                raise _storage_failure(exc) from None
            try:
                secure_store.remove_local_file(self._resume_path)
            except OSError:
                # The advisory record must not block logout.
                _LOG.warning("GameHub online resume record could not be removed")
            self._saved_install, self._storage_error = None, None
            self._resume, self._resume_last, self._resume_retry_at = {}, None, 0.0
            await self._disconnect()

    async def close(self) -> None:
        async with self._gate:
            self._closed = True
            await self._disconnect()
            for callbacks in self._callbacks.values():
                callbacks.clear()

    async def _disconnect(self) -> None:
        roles, transport = self._roles, self._transport
        self._roles, self._transport, self._install, self._lobby = {}, None, None, None
        self._fixed_fingerprint = None
        self._control = self._takeover_fence = None
        self._own_lobby.clear()
        self._media_seen.clear()
        self._control_revision += 1
        tasks = [role.task for role in roles.values() if role.task is not None] + list(
            self._pair_tasks.values()
        )
        self._pair_tasks.clear()
        driver_tasks = list(self._driver_tasks)
        self._driver_tasks = set()
        self._driver_wanted.clear()
        self._driver_current.clear()
        self._driver_parked.clear()
        tasks.extend(driver_tasks)
        for task in tasks:
            task.cancel()
        # Invalidate views and notify subscribers before waiting for transport cleanup.
        for role in roles.values():
            self._connection_lost(role)
        # Close the connector before draining readers so old sockets cannot
        # survive logout or block shutdown on a remote closing handshake.
        try:
            if transport is not None:
                await transport.close()
        finally:
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

    async def _get_transport(self) -> _Transport:
        install = self._install
        if install is None:
            raise OnlineError("not_configured", 409)
        if self._transport is None:
            origin = install.origin
            resolver = await self._policy.pin(origin)
            if self._install is not install:
                raise OnlineError("not_configured", 409)
            if self._transport is None:
                self._transport = _Transport(origin, resolver)
        return self._transport

    async def wait_connected(
        self, timeout: float = 2.0, *, kind: str = "human"
    ) -> None:
        """Give the reader time to receive its initial state after enrollment."""
        role = self._roles.get(kind)
        if role is not None:
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(role.ready.wait(), timeout)

    async def _request(
        self,
        role: _Role,
        path: str,
        *,
        body: dict | None = None,
        rid: str | None = None,
        query: dict | None = None,
        before_send: Callable[[], None] | None = None,
        raw_body: tuple[bytes, str] | None = None,
    ) -> dict:
        install = self._install
        transport = await self._get_transport()
        for attempt in range(2):
            async with role.token_lock:
                if role.token is None:
                    data = await transport.json(
                        "/v1/auth/enroll/refresh",
                        install.token,
                        body={"kind": role.kind},
                    )
                    if data.get(
                        "installation_id"
                    ) != install.installation_id or not _matches(
                        _BEARER, data.get("token")
                    ):
                        raise OnlineError("remote_protocol", 502)
                    role.profile = _profile(data.get("profile"), role.kind, role.uid)
                    role.token = data["token"]
                token = role.token
            if before_send is not None:
                before_send()
            try:
                if raw_body is not None:
                    return await transport.json(path, token, raw_body=raw_body)
                return await transport.json(
                    path, token, body=body, rid=rid, query=query
                )
            except OnlineError as exc:
                if exc.code != "unauthorized" or attempt:
                    raise
                async with role.token_lock:
                    if role.token == token:
                        role.token = None
        raise AssertionError("unreachable")

    def state(self, *, allow_write: bool = True) -> dict:
        human = self._roles.get("human")
        install = self._saved_install
        connected = (
            human is not None
            and human.ready.is_set()
            and human.socket is not None
            and not human.socket.closed
        )
        data = deepcopy(
            {
                "configured": install is not None or self._storage_error is not None,
                "active": self._install is not None,
                "auto_login": self._auto_login,
                "connected": connected,
                "writable": not self._closed and allow_write,
                "allow_http": self._policy.allow_http,
                "allow_http_locked": self._allow_http_forced,
                "base_url": install.origin if install is not None else None,
                "profiles": {
                    kind: self._roles[kind].profile if kind in self._roles else None
                    for kind in _ROLES
                },
                "lobby": self._lobby if connected else None,
                "room": self.role_view("human") if connected else None,
                "installation_seated_rooms": self.installation_seated_rooms(),
            }
        )
        if (agent_room := self.agent_room()) is not None:
            data["agent_room"] = agent_room
        if connected and human.spectator is not None:
            watched = data["spectator_room"] = deepcopy(human.spectator)
            if self._spectator_takeover_available(human):
                watched["takeover_available"] = True
        return data

    def _spectator_takeover_available(self, human: _Role) -> bool:
        watched = human.spectator
        if (
            watched is None
            or human.spectator_takeover is None
            or human.room_id is not None
            or watched.get("status") != "playing"
            or watched.get("room_id") != human.spectator_id
        ):
            return False
        agent = self._current_room(self._roles.get("agent"))
        return (
            agent is not None
            and agent.get("room_id") == human.spectator_id
            and agent.get("status") == "playing"
            and self.owns_agent_seat(agent)
            and human.spectator_takeover == (agent["seat"], agent.get("chair_epoch"))
            and self._binding(agent) != self._takeover_fence
        )

    def installation_seated_rooms(self) -> list[str]:
        """Advisory live room IDs; paired views count once, spectators never count."""
        rooms = set()
        for role in self._roles.values():
            current = self._current_room(role)
            if (
                role.spectator_id is not None
                or current is None
                or current.get("status") not in _LIVE
            ):
                continue
            room = current["room_id"]
            if current.get("status") in {"waiting", "starting"}:
                # Waiting memberships may not have a numbered chair yet.
                seated = self._waiting_member(role, current)
            else:
                seated = (
                    current.get("viewer_role") == "player"
                    and type(current.get("seat")) is int
                )
            if seated:
                rooms.add(room)
        return sorted(rooms)

    async def leaderboard(self, kind: str, limit: int, offset: int) -> dict:
        """Read the authority's leaderboard; the plugin keeps no local scores.

        Uses the existing human session bearer and transport timeout exactly
        like other REST reads. Authority errors (unsupported, unavailable,
        invalid kind, auth) pass through the normal ``OnlineError`` mapping.
        """
        _leaderboard_args(kind, limit, offset)
        if self._closed:
            raise OnlineError("online_unavailable", 503)
        if self._install is None:
            # A saved but inactive installation is offline, not unregistered.
            raise (
                OnlineError("not_connected", 503)
                if self._saved_install is not None
                else OnlineError("not_configured", 409)
            )
        role = self._roles.get("human")
        if (
            role is None
            or not role.ready.is_set()
            or role.socket is None
            or role.socket.closed
        ):
            raise OnlineError("not_connected", 503)
        page = await self._request(
            role,
            "/v1/leaderboard",
            query={"kind": kind, "limit": limit, "offset": offset},
        )
        return _leaderboard_page(page, kind, limit, offset)

    def agent_room(self) -> dict | None:
        """Project safe scalars. Never return an agent's private projection here."""
        role = self._roles.get("agent")
        room = self._current_room(role)
        if room is None or room.get("status") not in _ROOM_STATUSES:
            return None
        room_id, status, kind = room["room_id"], room["status"], room.get("kind")
        if status in {"waiting", "starting"} and not self._waiting_member(role, room):
            return None
        if status == "playing" and not self.owns_agent_seat(room):
            return None
        if not _matches(_GAME, kind):
            return None
        owned = room.get("host_identity") == role.uid
        occupied = [chair for chair in room["chairs"] if chair.get("occupied") is True]
        mine = self._agent_chair(room)
        ready = mine is not None and mine.get("ready") is True
        game = games.maybe_get(kind)
        # The authority revalidates every write. Two separate hints are exposed:
        # `can_start` keeps the pre-existing human-request range (min..max) so a
        # human can still ask the AI to start a short-handed UNO/aeroplane room;
        # `can_auto_start` additionally requires every catalog capacity seat, so
        # only the automatic executor waits for a full table.
        seats_ready = all(
            row["seat"] is not None and row["ready"]
            for row in room.get("occupants", [])
        ) and all(chair.get("ready") is True for chair in occupied)
        can_start = (
            status == "waiting"
            and owned
            and ready
            and game is not None
            and game.players.min <= len(occupied) <= game.players.max
            and seats_ready
        )
        can_auto_start = (
            can_start and game is not None and len(occupied) == game.players.max
        )
        return {
            "id": room_id,
            "kind": kind,
            "status": status,
            "owned": owned,
            "ready": ready,
            "can_start": can_start,
            "can_auto_start": can_auto_start,
            "agent_driving": self.agent_driving(room),
            "seated": True,
        }

    @staticmethod
    def _waiting_member(role: _Role, room: dict) -> bool:
        if "occupants" in room:
            return any(row.get("identity_id") == role.uid for row in room["occupants"])
        return (
            role.admitted_room == room["room_id"]
            or room.get("host_identity") == role.uid
        )

    def _paired_waiting_follower(self, role: _Role, room: dict) -> bool:
        """The paired human may hold only a follower view of the AI's waiting seat."""
        if role.kind != "human" or room.get("status") != "waiting":
            return False
        agent = self._roles.get("agent")
        rows = room.get("occupants")
        if agent is None or not isinstance(rows, list):
            return False
        uids = {row.get("identity_id") for row in rows if isinstance(row, dict)}
        return role.uid not in uids and agent.uid in uids

    def _agent_chair(self, room: dict) -> dict | None:
        role = self._roles.get("agent")
        chair = self._viewer_chair(room)
        profile = (chair or {}).get("profile")
        if (
            role is not None
            and isinstance(profile, dict)
            and profile.get("identity_id") == role.uid
            and profile.get("kind") == "agent"
        ):
            return chair
        return None

    @staticmethod
    def _viewer_chair(room: dict) -> dict | None:
        seat = room.get("seat")
        if type(seat) is not int or room.get("viewer_role") != "player":
            return None
        matches = [
            chair
            for chair in room.get("chairs", ())
            if type(chair.get("seat")) is int and seat == chair["seat"]
        ]
        return (
            matches[0]
            if len(matches) == 1 and matches[0].get("occupied") is True
            else None
        )

    def owns_agent_seat(self, room: dict) -> bool:
        return self._agent_chair(room) is not None

    @staticmethod
    def _binding(room: dict) -> tuple[str, int, int] | None:
        if (
            room.get("viewer_role") == "player"
            and _matches(_ROOM, room.get("room_id"))
            and all(_room_version(room.get(key)) for key in ("seat", "chair_epoch"))
        ):
            return room["room_id"], room["seat"], room["chair_epoch"]
        return None

    def agent_driving(self, room: dict) -> bool:
        binding = self._binding(room)
        if binding is None or binding == self._takeover_fence:
            return False
        control = self._control
        if control is not None and binding == (
            control["room_id"],
            control["seat"],
            control["chair_epoch"],
        ):
            return control["agent_driving"]
        return self.owns_agent_seat(room)

    def agent_move_mode(self, room: dict) -> str | None:
        if room.get("status") == "playing" and self.agent_driving(room):
            return "own" if self.owns_agent_seat(room) else "teammate"
        return None

    @staticmethod
    def _current_room(role: _Role | None) -> dict | None:
        if (
            role is not None
            and role.ready.is_set()
            and role.socket is not None
            and not role.socket.closed
            and role.room is not None
            and _matches(_ROOM, role.room_id)
            and role.room.get("room_id") == role.room_id
        ):
            return role.room
        return None

    def role_view(self, kind: str) -> dict | None:
        return self._room_view(self._current_room(self._roles.get(kind)))

    async def agent_observation(self, *, include_actions: bool = True) -> dict | None:
        """Read the current room without subscribing, seating, or exposing private data."""
        try:  # production: plugin package
            from .observation import RECENT_ACTIONS, online_observation, with_public_log
        except ImportError:  # standalone plugin tests import top-level modules
            from observation import RECENT_ACTIONS, online_observation, with_public_log

        snapshot = self.role_view("agent")
        if snapshot is None or not isinstance(snapshot.get("view"), dict):
            return None
        result = online_observation(snapshot)
        if not include_actions:
            return result
        try:
            page = await self.command(
                "room.move.history",
                room=snapshot["room_id"],
                kind="agent",
                payload={"since": max(0, snapshot["version"] - RECENT_ACTIONS - 1)},
            )
        except OnlineError:
            page = None
        current = self.role_view("agent")
        if current is None or current["room_id"] != snapshot["room_id"]:
            raise OnlineError("not_in_room", 409)
        if page is None:
            return result
        rows = {}
        for row in page["moves"]:
            if (not isinstance(row, dict) or type(row.get("seq")) is not int
                    or not 0 < row["seq"] <= snapshot["version"]
                    or type(row.get("seat")) is not int
                    or not 0 <= row["seat"] < len(result["seats"])):
                continue
            action, move = row.get("action"), row.get("move")
            if action == "resign":
                move = "resign"
            elif action != "move" or not isinstance(move, str) or not move.strip():
                continue
            entry = {"seat": row["seat"], "move": move, "t": 0}
            if isinstance(row.get("cards"), list):
                entry["cards"] = row["cards"]
            rows[row["seq"]] = entry
        log = [rows[key] for key in sorted(rows)][-RECENT_ACTIONS:]
        return with_public_log(result, log)

    def _room_view(self, room: dict | None) -> dict | None:
        return (
            deepcopy({**room, "agent_driving": self.agent_driving(room)})
            if room is not None
            else None
        )

    def chat_room_id(self, requested: str | None = None) -> str | None:
        """Resolve a current or watched room without copying board projections."""
        human = self._roles.get("human")
        if (
            human is not None
            and human.ready.is_set()
            and human.socket is not None
            and not human.socket.closed
            and human.spectator is not None
            and human.spectator.get("room_id") == human.spectator_id
            and (requested is None or requested == human.spectator_id)
        ):
            return human.spectator_id
        for kind in _ROLES:
            current = self._current_room(self._roles.get(kind))
            if current is not None and (
                requested is None or requested == current["room_id"]
            ):
                return current["room_id"]
        return None

    def subscribe_room(
        self, kind: str, callback: Callable[[dict | None], None]
    ) -> Callable[[], None]:
        callbacks = self._callbacks[kind]
        callbacks.append(callback)

        def unsubscribe() -> None:
            with suppress(ValueError):
                callbacks.remove(callback)

        return unsubscribe

    def _set_room(self, role: _Role, room: dict | None, seq: int = -1) -> None:
        changed = role.room != room
        if room is not None and (
            role.admitted_room != room.get("room_id") or room.get("status") not in _LIVE
        ):
            role.admitted_room = None
        if room is None:
            role.room_chat_scope = None
        elif role.room is None or role.room.get("room_id") != room.get("room_id"):
            role.room_chat_scope = uuid4().hex
        role.room, role.room_seq = room, seq
        if changed:
            self._publish_room(role)

    def _publish_room(self, role: _Role) -> None:
        for callback in tuple(self._callbacks[role.kind]):
            try:
                callback(self._room_view(role.room))
            except Exception:
                _LOG.warning("GameHub online room callback failed")

    def _drop_room(self, role: _Role) -> None:
        room = role.room_id
        role.room_id = role.admitted_room = role.admission_kind = None
        role.room_chat_seq = -1
        self._set_room(role, None)
        # The local control intent needs the AI role to still hold the seat:
        # a human-only copy would keep claiming "AI is driving" after it left.
        if (
            self._control is not None
            and self._control["room_id"] == room
            and (
                role.kind == "agent"
                or not any(peer.room_id == room for peer in self._roles.values())
            )
        ):
            self._control = None
            self._control_revision += 1
        self._remember_resume()

    def _schedule_pair(self, human: _Role) -> None:
        agent = self._roles.get("agent")
        room = self._current_room(human)
        if (
            self._roles.get("human") is not human
            or room is None
            or room.get("status") not in _LIVE
            or agent is None
            or not agent.ready.is_set()
        ):
            return
        room_id = room["room_id"]
        existing = self._current_room(agent)
        if (
            agent.spectator_id is not None
            or agent.excluded_room == room_id
            or room_id in self._pair_tasks
            or (
                agent.room_id is not None
                and (existing is None or existing.get("status") in _LIVE)
            )
        ):
            return

        # A reader cannot wait on a response that its own socket must consume.
        async def follow():
            try:
                async with self._gate:
                    current = self._current_room(human)
                    agent_room = self._current_room(agent)
                    if (
                        self._roles.get("agent") is agent
                        and current is not None
                        and current["room_id"] == room_id
                        and current.get("status") in _LIVE
                        and agent.excluded_room != room_id
                        and agent.spectator_id is None
                        and (
                            agent.room_id is None
                            or (
                                agent_room is not None
                                and agent_room.get("status") in _TERMINAL
                            )
                        )
                    ):
                        # A denied advisory follow must not displace a different selection.
                        with suppress(OnlineError):
                            await self._follow(agent, room_id)
            finally:
                if self._pair_tasks.get(room_id) is asyncio.current_task():
                    self._pair_tasks.pop(room_id, None)

        self._pair_tasks[room_id] = asyncio.create_task(
            follow(), name="gamehub-paired-room"
        )

    def _remember_resume(self) -> None:
        """Persist subscription intent without rewriting unchanged state on every frame."""
        record: dict = {
            "rooms": {
                kind: role.room_id
                for kind, role in self._roles.items()
                if _matches(_ROOM, role.room_id)
            }
        }
        human = self._roles.get("human")
        if human is not None and _matches(_ROOM, human.spectator_id):
            record["spectator"] = human.spectator_id
        if (
            self._control is not None
            and self._control["room_id"] in record["rooms"].values()
        ):
            record["control"] = self._control
        if excluded := {
            kind: role.excluded_room
            for kind, role in self._roles.items()
            if role.excluded_room is not None
        }:
            record["excluded"] = excluded
        deleting = record == {"rooms": {}}
        # A same-process reconnect uses current intent even if storage fails.
        self._resume = {} if deleting else record
        # A clear must bypass write cooldown so a full disk cannot pin stale intent.
        if record == self._resume_last or (
            not deleting and time.monotonic() < self._resume_retry_at
        ):
            return
        try:
            if deleting:
                secure_store.remove_local_file(self._resume_path)
            else:
                secure_store.write_advisory_json(self._resume_path, record)
        except OSError:
            self._resume_retry_at = time.monotonic() + 5.0
            _LOG.warning("GameHub online resume record could not be written")
            return
        self._resume_retry_at = 0.0
        self._resume_last = record

    def _control_changed(self, room: str) -> None:
        self._control_revision += 1
        for role in self._roles.values():
            if role.room_id == room and role.room is not None:
                self._publish_room(role)
        self._remember_resume()

    @property
    def control_revision(self) -> int:
        return self._control_revision

    def stop_agent_driving(self, room: str) -> bool:
        current = self._current_room(self._roles.get("agent")) or {}
        binding = self._binding(current)
        if binding is None or binding[0] != room or not self.agent_driving(current):
            return False
        self._control = dict(
            zip(("room_id", "seat", "chair_epoch"), binding, strict=False),
            agent_driving=False,
        )
        self._control_changed(room)
        return True

    def _set_control(self, human: _Role, room: str, payload: dict) -> dict:
        if (
            payload.keys() != {"agent_driving"}
            or type(payload["agent_driving"]) is not bool
        ):
            raise OnlineError("invalid_request")
        if human.spectator_id is not None:
            # 观战仍是观战：本地执子开关只属于该席玩家，不开放写。
            raise OnlineError("spectator_readonly", 403)
        current = self._current_room(human) or {}
        binding = self._binding(current)
        if binding is None or binding[0] != room or current.get("status") != "playing":
            raise OnlineError("not_in_room", 409)
        if binding == self._takeover_fence:
            # 刚接管的旧代次不能被本地执子开关沿用。
            raise OnlineError("stale_epoch", 409)
        control = dict(
            zip(("room_id", "seat", "chair_epoch"), binding, strict=False), **payload
        )
        if control != self._control:
            self._control = control
            self._control_changed(room)
            self._publish_driver(room, binding, control["agent_driving"])
        self._schedule_pair(human)
        return {"applied": True, "room_id": room, **payload}

    def _publish_driver(
        self, room: str, binding: tuple[str, int, int], driving: bool
    ) -> None:
        """Publish who acts for this seat (display hint, best effort).

        The human's own socket carries every change, so a rapid on→off cannot
        be reordered across two connections; a per-room serial loop coalesces
        intermediate toggles and always sends the last desired state last. The
        authority still resolves the paired agent and re-checks the chair.
        """
        self._driver_wanted[room] = (binding, driving)
        # A new target may be sendable even when the parked one was not.
        self._driver_parked.discard(room)
        if room not in self._driver_current:
            self._start_driver_loop(room)

    def _start_driver_loop(self, room: str) -> None:
        task = asyncio.create_task(
            self._driver_loop(room), name=f"gamehub-driver-{room}"
        )
        self._driver_current[room] = task
        self._driver_tasks.add(task)
        task.add_done_callback(lambda done: self._driver_done(room, done))

    def _driver_done(self, room: str, done: asyncio.Task) -> None:
        self._driver_tasks.discard(done)
        # An older cancelled loop must not clear the marker of the loop that
        # replaced it: only its own task may release the room.
        if self._driver_current.get(room) is not done:
            return
        self._driver_current.pop(room, None)
        if room in self._driver_parked:
            return  # A pending state waits for the connection that can carry it.
        if room in self._driver_wanted:
            self._start_driver_loop(room)

    def _flush_driver(self) -> None:
        """A connection became ready: send any state parked for it."""
        for room in list(self._driver_parked):
            self._driver_parked.discard(room)
            if room in self._driver_wanted and room not in self._driver_current:
                self._start_driver_loop(room)

    async def _driver_loop(self, room: str) -> None:
        failures = 0
        last: tuple | None = None
        while True:
            item = self._driver_wanted.pop(room, None)
            if item is None:
                return
            if item != last:
                # A different target gets a fresh retry budget; failures left
                # by the previous one must not starve it.
                failures = 0
                last = item
            binding, driving = item
            human = self._roles.get("human")
            agent = self._roles.get("agent") if driving else None
            if (
                human is None
                or not human.ready.is_set()
                or human.socket is None
                or human.socket.closed
                or (
                    driving
                    and (
                        agent is None
                        or not agent.ready.is_set()
                        or agent.socket is None
                        or agent.socket.closed
                    )
                )
            ):
                # Keep the last desired state until the connection that must
                # carry it is ready; `_flush_driver` re-kicks on a ready edge.
                self._driver_wanted.setdefault(room, item)
                self._driver_parked.add(room)
                return
            payload = {
                "seat": binding[1],
                "expected_chair_epoch": binding[2],
                "driving": driving,
            }
            try:
                await self._socket_command(
                    human, "room.driver", payload, room, uuid4().hex
                )
                failures = 0
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - display hint; never breaks the local toggle
                _LOG.debug("GameHub driver announcement failed", exc_info=True)
                failures += 1
                if failures <= 2:
                    # Retry transient socket failures; never overwrite a newer
                    # toggle that arrived while this one was in flight.
                    await asyncio.sleep(0.5)
                    self._driver_wanted.setdefault(room, (binding, driving))
                else:
                    pending = (binding, driving)
                    if self._driver_wanted.get(room) is None:
                        self._driver_wanted[room] = pending
                    # A newer toggle that landed while this attempt was in
                    # flight must be picked up at once by `_driver_done`;
                    # only the exhausted latest state waits for a ready edge.
                    if self._driver_wanted.get(room) == pending:
                        self._driver_parked.add(room)
                    return

    def room_chat_scope(self, room: str) -> str | None:
        """Opaque local selection scope; not a remote authentication credential."""
        role = self._roles.get("human")
        current = self._current_room(role)
        if (
            current is not None
            and current["room_id"] == room
            and current.get("status") in ("waiting", "starting", "playing")
        ):
            return role.room_chat_scope
        return None

    def agent_room_chat_scope(self, room: str) -> str | None:
        """The agent's own room scope, including a seat it is delegated to drive."""
        role = self._roles.get("agent")
        current = self._current_room(role)
        if (
            current is not None
            and current["room_id"] == room
            and current.get("status") in _LIVE
        ):
            return role.room_chat_scope
        return None

    def terminal_chat_scope(self, room: str, *, kind: str = "human") -> str | None:
        role = self._roles.get(kind)
        current = self._current_room(role)
        if (
            current is not None
            and current["room_id"] == room
            and current.get("status") in _TERMINAL
        ):
            return role.room_chat_scope
        return None

    def local_chat_identity(self) -> str | None:
        human = self._roles.get("human")
        return human.uid if human is not None else None

    def lobby_agent_scope(self) -> tuple[str, str] | None:
        agent = self._roles.get("agent")
        if (
            agent is not None
            and agent.ready.is_set()
            and agent.socket is not None
            and not agent.socket.closed
            and agent.lobby_generation is not None
        ):
            return agent.uid, agent.lobby_generation
        return None

    def lobby_agent_uid(self) -> str | None:
        agent = self._roles.get("agent")
        return agent.uid if agent is not None else None

    def lobby_ingress_live(self, kind: str, generation: str) -> bool:
        role = self._roles.get(kind)
        return (
            role is not None
            and role.ready.is_set()
            and role.socket is not None
            and not role.socket.closed
            and role.lobby_generation == generation
            and role.spectator_id is None
        )

    def lobby_live_ingress(self) -> set[tuple[str, str]]:
        """Snapshot the live lobby subscriptions for an unbatched outbound send."""
        return {
            (kind, generation)
            for kind in ("human", "agent")
            if (role := self._roles.get(kind)) is not None
            and (generation := role.lobby_generation) is not None
            and self.lobby_ingress_live(kind, generation)
        }

    def is_local_human(self, uid: str) -> bool:
        human = self._roles.get("human")
        return human is not None and human.uid == uid

    def self_identity(self, kind: str) -> str | None:
        role = self._roles.get(kind)
        return role.uid if role is not None else None

    def self_display(self, kind: str) -> str:
        role = self._roles.get(kind)
        display = (
            role.profile.get("display") if role is not None and role.profile else None
        )
        return display if isinstance(display, str) else ""

    def live_store(self) -> LiveChatStore:
        """有界实时聊天窗口；WebUI WS 与历史 cursor 都从同一实例取。"""
        return self._store

    def _emit_chat_mirror(self, scope: str, event: dict) -> None:
        callback = self._on_chat_mirror
        if callback is None:
            return
        try:
            callback(scope, deepcopy(event))
        except Exception:
            _LOG.warning("GameHub online chat mirror callback failed")

    def _emit_chat_media(self, event: dict) -> None:
        """Queue one accepted live attachment for the bounded local cache."""
        media = event.get("media")
        if not isinstance(media, dict):
            return
        key = media.get("media_id")
        if not isinstance(key, str) or key in self._media_seen:
            return
        self._media_seen[key] = None
        if len(self._media_seen) > 1024:
            self._media_seen.popitem(last=False)
        callback = self._on_chat_media
        if callback is None:
            return
        try:
            callback(deepcopy(media))
        except Exception:
            _LOG.warning("GameHub online chat media callback failed")

    def remember_own_lobby(self, msg_id: str, text: str, display: str) -> None:
        """Record one locally-authored lobby line for quote-only mention checks."""
        if not _matches(_LOBBY_MSG_ID, msg_id):
            return
        self._own_lobby[msg_id] = (
            text if isinstance(text, str) else "",
            display if isinstance(display, str) else "",
        )
        self._own_lobby.move_to_end(msg_id)
        if len(self._own_lobby) > 512:
            self._own_lobby.popitem(last=False)

    def own_lobby_excerpt(self, msg_id: str) -> tuple[str, str] | None:
        return self._own_lobby.get(msg_id)

    def is_own_lobby(self, msg_id: str) -> bool:
        return isinstance(msg_id, str) and msg_id in self._own_lobby

    async def _stage_attachment(
        self,
        role: _Role,
        media: Attachment,
        write: LobbyMediaWrite | None,
        before_send: Callable[[], None],
    ) -> str:
        """Upload once per stable write guard; the room and lobby share this endpoint."""
        if (
            write is None
            or media.kind not in MEDIA_KINDS
            or not 0 < len(media.data) <= _MAX_MEDIA_UPLOAD
        ):
            raise OnlineError("invalid_request")
        if write.media_id is None:
            uploaded = await self._request(
                role,
                f"/v1/lobby/media/{media.kind}",
                raw_body=(media.data, media.mime),
                before_send=before_send,
            )
            if uploaded.keys() != {"media_id"} or not _matches(
                MEDIA_ID, uploaded["media_id"]
            ):
                raise OnlineError("remote_protocol", 502)
            write.media_id = uploaded["media_id"]
        return write.media_id

    def _cache_attachment(self, media: Attachment, media_id: str) -> None:
        if self._cache_chat_media is not None:
            self._cache_chat_media(
                media.kind, media_id, hashlib.sha256(media.data).hexdigest(), media.data
            )

    async def reply_in_lobby(
        self,
        scope: tuple[str, str],
        ingress: set[tuple[str, str]],
        payload: dict,
        *,
        media: Attachment | None = None,
        write: LobbyMediaWrite | None = None,
        current: Callable[[], bool] | None = None,
    ) -> dict:
        def live() -> bool:
            return (
                self.lobby_agent_scope() == scope
                and all(self.lobby_ingress_live(*source) for source in ingress)
                and (current is None or current())
            )

        def before_upload() -> None:
            if not live():
                raise OnlineError("not_connected", 503)

        async with self._gate:
            if not live():
                return {"applied": False}
            role = self._roles["agent"]
            rid = uuid4().hex
            if media is not None:
                media_id = await self._stage_attachment(
                    role, media, write, before_upload
                )
                if not live():
                    return {"applied": False}
                self._cache_attachment(media, media_id)
                payload = {
                    **payload,
                    "media": {"kind": media.kind, "media_id": media_id},
                }
                rid = write.rid
            try:
                result = await self._socket_command(
                    role, "lobby.chat", payload, None, rid, may_send=live
                )
            except _SocketSendFenced:
                return {"applied": False}
            msg_id, seq = result.get("msg_id"), result.get("seq")
            if (
                result.get("applied") is not True
                or not _matches(_LOBBY_MSG_ID, msg_id)
                or type(seq) is not int
                or not 0 < seq < (1 << 63)
            ):
                raise OnlineError("remote_protocol", 502)
            self.remember_own_lobby(
                msg_id, str(payload.get("text") or ""), self.self_display("agent")
            )
            return result

    async def reply_as_agent(
        self,
        room: str,
        scope: str,
        text: str,
        *,
        media: Attachment | None = None,
        write: LobbyMediaWrite | None = None,
        current: Callable[[], bool] | None = None,
    ) -> dict:
        def live() -> bool:
            scopes = {
                value
                for value in (
                    self.room_chat_scope(room),
                    self.agent_room_chat_scope(room),
                )
                if value is not None
            }
            return scope in scopes and (current is None or current())

        def before_send() -> None:
            if not live():
                raise OnlineError("not_connected", 503)

        async with self._gate:
            if not live():
                return {"applied": False}
            agent = self._roles.get("agent")
            current_room = self._current_room(agent)
            if (
                current_room is None
                or current_room["room_id"] != room
                or current_room.get("status") not in _LIVE
            ):
                return {"applied": False}
            payload, rid = (
                {"text": text},
                write.rid if write is not None else uuid4().hex,
            )
            if media is not None:
                media_id = await self._stage_attachment(
                    agent, media, write, before_send
                )
                if not live():
                    return {"applied": False}
                self._cache_attachment(media, media_id)
                payload = {
                    **payload,
                    "media": {"kind": media.kind, "media_id": media_id},
                }
            result = await self._command_locked(
                agent, "room.chat", room, payload, rid, before_send=before_send
            )
            msg_id, seq = result.get("msg_id"), result.get("chat_seq")
            if (
                result.get("applied") is not True
                or not _matches(_LOBBY_MSG_ID, msg_id)
                or type(seq) is not int
                or not 0 < seq < (1 << 63)
            ):
                raise OnlineError("remote_protocol", 502)
            return result

    async def fetch_media(self, kind: str, media_id: str) -> bytes:
        """Public authority media bytes for the local cache（计划 §7.5）。

        端点按权威设计可公开读取；仍走既有 egress 固定与传输上限，不追
        重定向。旧权威缺少该端点时由调用方显示占位，绝不回退私有旁路。
        """
        if kind not in MEDIA_KINDS or not _matches(MEDIA_ID, media_id):
            raise OnlineError("invalid_request")
        transport = await self._get_transport()
        try:
            async with transport.session.get(
                transport.origin.with_path(f"/v1/lobby/media/{kind}/{media_id}"),
                allow_redirects=False,
            ) as response:
                if response.status != 200:
                    raise OnlineError("remote_protocol", 502)
                raw = bytearray()
                async for chunk in response.content.iter_chunked(64 * 1024):
                    raw.extend(chunk)
                    if len(raw) > _MAX_DOWNLOAD:
                        raise OnlineError("remote_protocol", 502)
        except (ClientError, OSError, asyncio.TimeoutError):
            raise OnlineError("remote_unavailable", 502) from None
        return bytes(raw)

    async def _run(self, role: _Role) -> None:
        delay = 1
        while True:
            ws = None
            try:
                data = await self._request(role, "/v1/auth/ws-ticket", body={})
                if not _matches(_TICKET, data.get("ticket")):
                    raise OnlineError("remote_protocol", 502)
                ws = await (await self._get_transport()).socket(data["ticket"])
                welcome = self._frame(await ws.receive(timeout=6))
                if (
                    welcome.get("type") != "welcome"
                    or welcome["payload"].get("identity_id") != role.uid
                ):
                    raise OnlineError("remote_protocol", 502)
                role.socket = ws
                self._seed_resume(role)
                # A bounded fresh snapshot is sufficient for the polling UI.
                # No resume token is retained or exposed; the server chooses
                # its truncation behavior and the complete directory/roster.
                if role.kind == "human" or self._on_lobby_chat is not None:
                    await self._send(ws, "lobby.subscribe", {})
                    frame = self._frame(await ws.receive(timeout=6))
                    if frame.get("type") != "lobby.state":
                        raise OnlineError("remote_protocol", 502)
                    await self._on_frame(role, frame, ws=ws)
                if role.room_id is not None:
                    await self._send(ws, "room.subscribe", {}, room=role.room_id)
                elif role.spectator_id is not None:
                    await self._send(
                        ws,
                        "spectate.subscribe",
                        {},
                        room=role.spectator_id,
                        rid=uuid4().hex,
                    )
                role.ready.set()
                self._flush_driver()
                if (
                    role.kind == "agent"
                    and (human := self._roles.get("human")) is not None
                ):
                    self._schedule_pair(human)
                delay = 1
                async for message in ws:
                    await self._on_frame(role, self._frame(message), ws=ws)
            except (
                OnlineError,
                ClientError,
                OSError,
                asyncio.TimeoutError,
                RecursionError,
                TypeError,
                ValueError,
            ):
                pass
            finally:
                self._connection_lost(role)
                if ws is not None:
                    with suppress(ClientError, OSError, asyncio.TimeoutError):
                        await asyncio.wait_for(ws.close(), 2)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)

    def _connection_lost(self, role: _Role) -> None:
        role.ready.clear()
        role.socket = None
        role.lobby_generation, role.lobby_seq = None, -1
        role.room_chat_seq = -1
        if role.kind == "human":
            self._lobby = None
        role.spectator = None
        role.spectator_takeover = None
        role.lobby_paused = False
        role.restoring_lobby = False
        self._set_room(role, None)
        for pending, _, _ in role.pending.values():
            if not pending.done():
                pending.set_result(("disconnected", {}))
        role.pending.clear()

    @staticmethod
    def _frame(message) -> dict:
        if message.type != WSMsgType.TEXT:
            raise OnlineError("remote_unavailable", 502)
        data = _decode(message.data)
        if data.get("v") != 1 or not isinstance(data.get("payload"), dict):
            raise OnlineError("remote_protocol", 502)
        return data

    @staticmethod
    async def _send(
        ws,
        command: str,
        payload: dict,
        *,
        room: str | None = None,
        rid: str | None = None,
        may_send: Callable[[], bool] | None = None,
    ) -> None:
        frame = {"v": 1, "type": command, "payload": payload}
        if room is not None:
            frame["room"] = room
        if rid is not None:
            frame["rid"] = rid

        async def send() -> None:
            if may_send is not None and not may_send():
                raise _SocketSendFenced
            await ws.send_json(frame)

        await asyncio.wait_for(ws.send_json(frame) if may_send is None else send(), 3)

    @staticmethod
    def _moves_page(raw: object) -> dict:
        """一页走子日志：只认信封（moves 列表 / next 游标 / truncated 旗标）。

        逐行的严格校验（seq/seat/action/move/cards/t）由共享前端
        ``web/shared/online.js::normalizeMoves`` 完成，这里只保证不把畸形信封当成功
        回给浏览器；``next`` 允许为 null（since=0 且无行为时的服务端口径）。
        """
        if not isinstance(raw, dict) or not isinstance(raw.get("moves"), list):
            raise OnlineError("remote_protocol", 502)
        next_seq = raw.get("next")
        if next_seq is not None and (
            type(next_seq) is not int or not 0 <= next_seq < (1 << 63)
        ):
            raise OnlineError("remote_protocol", 502)
        return {
            "moves": raw["moves"],
            "truncated": raw.get("truncated") is True,
            "next": next_seq,
        }

    def _waiting_fields(
        self, role: _Role, payload: dict, *, watching: bool = False
    ) -> None:
        # These three fields are waiting-room shapes, not general room state: the
        # authority only fills occupants for waiting rooms, and only emits
        # room_version / seat_transfer while waiting (server/gameplay.py). Popping
        # them up-front therefore never discards real data for a live match, and
        # keeps a stale waiting preview out of playing/terminal frames.
        preview = payload.pop("seat_transfer", None)
        version = payload.pop("room_version", None)
        has_occupants = "occupants" in payload
        occupants = payload.pop("occupants", None)
        if payload.get("status") not in {"waiting", "starting"}:
            return
        rows = _waiting_occupants(occupants)
        if has_occupants:
            payload["occupants"] = rows
        if payload.get("status") != "waiting":
            return
        if _room_version(version):
            payload["room_version"] = version
        agent = self._roles.get("agent")
        uids = {row.get("identity_id") for row in rows}
        owner = None
        if (
            role.kind == "human"
            and agent is not None
            and _room_version(version)
            and isinstance(preview, dict)
            and preview.keys() == {"owner", "expected_version"}
            and _room_version(preview["expected_version"])
            and preview["expected_version"] == version
        ):
            if preview["owner"] == "human" and agent.uid in uids:
                owner = "human"
            elif (
                not watching
                and preview["owner"] == "agent"
                and role.uid in uids
                and agent.uid not in uids
            ):
                owner = "agent"
        if owner is not None:
            payload["seat_transfer"] = {"owner": owner, "expected_version": version}

    @staticmethod
    def _public_spectator(payload: dict) -> dict:
        if (
            payload.get("viewer_role") != "spectator"
            or payload.get("seat") is not None
            or payload.get("chair_epoch") is not None
        ):
            raise OnlineError("remote_protocol", 502)
        result = {
            key: payload[key]
            for key in (
                "room_id",
                "kind",
                "seq",
                "version",
                "status",
                "viewer_role",
                "turn",
                "outcome",
                "view",
                "room_version",
                "occupants",
                "seat_transfer",
            )
            if key in payload
        }
        result["chairs"] = [
            {
                key: chair[key]
                for key in ("seat", "occupied", "ready", "profile", "driver")
                if key in chair
            }
            for chair in payload["chairs"]
        ]
        if payload.get("status") == "waiting":
            result["view"] = None
        elif isinstance(result.get("view"), dict):
            result["view"] = {
                k: v
                for k, v in result["view"].items()
                if k
                not in {
                    "hand",
                    "hands",
                    "deck",
                    "rng",
                    "legal",
                    "choices",
                    "drawn",
                    "myTurn",
                    "you",
                }
            }
        return result

    async def _on_frame(self, role: _Role, frame: dict, *, ws=None) -> None:
        if ws is not None and role.socket is not ws:
            return
        typ, payload, room, rid = (
            frame.get("type"),
            _clean_wire(frame["payload"]),
            frame.get("room"),
            frame.get("rid"),
        )
        if not isinstance(typ, str):
            raise OnlineError("remote_protocol", 502)
        tracked = role.pending.get(rid) if _matches(_RID, rid) else None
        if typ == "room.state" and _matches(_ROOM, room):
            seq = frame.get("seq")
            if (
                type(seq) is not int
                or payload.get("room_id", room) != room
                or not isinstance(payload.get("chairs"), list)
                or not all(isinstance(chair, dict) for chair in payload["chairs"])
            ):
                raise OnlineError("remote_protocol", 502)
            payload = {**payload, "room_id": room}
            payload.pop(
                "takeover_available", None
            )  # This browser hint is derived locally, not copied from the wire.
            following = (
                tracked is not None
                and not tracked[0].done()
                and tracked[1:] == (room, "room.subscribe")
            )
            watching = role.kind == "human" and (
                role.spectator_id == room
                or (
                    tracked is not None
                    and not tracked[0].done()
                    and tracked[1:] == (room, "spectate.subscribe")
                )
            )
            self._waiting_fields(role, payload, watching=watching)
            waiting = payload.get("status") in {"waiting", "starting"}
            game = payload.get("view")
            if isinstance(game, dict) and _matches(_GAME, game.get("kind")):
                payload["kind"] = game["kind"]
            elif role.admission_kind is not None and role.admission_kind[0] == room:
                payload["kind"] = role.admission_kind[1]
            # The server projection has no game kind in waiting views. The
            # matching directory card or local admission metadata supplies it.
            elif role.kind == "human" and self._lobby is not None:
                for card in self._lobby["rooms"]:
                    if card["room_id"] == room:
                        payload["kind"] = card["kind"]
                        break
            if role.kind == "human" and not _matches(_GAME, payload.get("kind")):
                agent = self._roles.get("agent")
                if (
                    agent is not None
                    and agent.admission_kind is not None
                    and agent.admission_kind[0] == room
                ):
                    payload["kind"] = agent.admission_kind[1]
            if watching:
                if role.room_id is not None:
                    raise OnlineError("remote_protocol", 502)
                target = payload.get("takeover")
                payload = self._public_spectator(payload)
                if (
                    role.spectator_id != room
                    or role.spectator is None
                    or seq >= role.spectator["seq"]
                ):
                    if role.spectator_id != room:
                        role.room_chat_seq = -1
                    role.spectator = {**payload, "seq": seq}
                    # Keep the authority preview private; compare with the live agent view when polled.
                    role.spectator_takeover = None
                    if (
                        payload.get("status") == "playing"
                        and isinstance(target, dict)
                        and target.keys() == {"seat", "expected_chair_epoch"}
                        and all(_room_version(value) for value in target.values())
                    ):
                        role.spectator_takeover = (
                            target["seat"],
                            target["expected_chair_epoch"],
                        )
                role.spectator_id = room
                role.lobby_paused = True
                self._remember_resume()
            elif following and role.spectator_id is None:
                if role.room_id != room:
                    role.room_chat_seq = -1
                    self._set_room(role, None)
                role.room_id = room
                if role.excluded_room == room:
                    role.excluded_room = None
                self._remember_resume()
            if not watching and role.room_id == room and seq >= role.room_seq:
                if waiting and "occupants" in payload:
                    role.admitted_room = (
                        room if self._waiting_member(role, payload) else None
                    )
                elif following and waiting and self._binding(payload) is None:
                    # The authority checks live occupancy for room.subscribe
                    # in these phases, even before it assigns a numbered chair.
                    role.admitted_room = room
                # Notices are live-only and tied to exactly one turn phase.
                payload.pop("notice", None)
                if (
                    role.room is not None
                    and role.room.get("turn") == payload.get("turn")
                    and "notice" in role.room
                ):
                    payload["notice"] = role.room["notice"]
                self._set_room(role, payload, seq)
                if role.kind == "human":
                    self._schedule_pair(role)
                elif (
                    payload.get("status") in _TERMINAL
                    and (human := self._roles.get("human")) is not None
                ):
                    self._schedule_pair(human)
        if tracked is not None:
            pending, expected_room, command = tracked
            if not pending.done() and (
                typ == "room.error"
                or typ == "ack"
                and room == expected_room
                and command == "room.chat"
                or typ == "ack"
                and expected_room is None
                and command != "lobby.subscribe"
                or typ == "room.state"
                and room == expected_room
                and command
                not in {"lobby.subscribe", "room.chat", "spectate.unsubscribe"}
            ):
                if (
                    typ == "ack"
                    and command in {"lobby.chat", "lobby.local_chat"}
                    and room is not None
                ):
                    raise OnlineError("remote_protocol", 502)
                if typ == "ack" and command == "spectate.unsubscribe":
                    if room is not None or type(payload.get("applied")) is not bool:
                        raise OnlineError("remote_protocol", 502)
                    # Commit the exit before a disconnect can trigger spectator resume.
                    role.spectator_id = role.spectator = None
                    role.spectator_takeover = None
                    role.room_chat_seq = -1
                    self._remember_resume()
                pending.set_result((typ, payload))

        if typ == "lobby.state":
            if rid is not None and (
                tracked is None or tracked[0].done() or tracked[2] != "lobby.subscribe"
            ):
                return  # Ignore unrelated or replayed responses; startup and automatic restore are uncorrelated.
            if role.spectator_id is not None and role.ready.is_set():
                return  # Do not revive the lobby from an old restore after entering another room.
            if (
                not isinstance(payload.get("roster"), list)
                or role.kind == "human"
                and not isinstance(payload.get("rooms"), list)
            ):
                raise OnlineError("remote_protocol", 502)
            seq = payload.get("seq")
            # A correlated snapshot can never be older than what this role already
            # applied: only lobby.subscribe/resume answer with lobby.state, and the
            # authority queues them in request order on one socket. So a regression
            # means the frame belongs to another generation (stale socket, replayed
            # rid); reconnect instead of silently rolling the lobby back. Dropping it
            # quietly would leave the correlated future waiting for its 6s timeout.
            if (
                room is not None
                or type(seq) is not int
                or not 0 <= seq < (1 << 63)
                or type(frame.get("seq")) is not int
                or frame["seq"] != seq
                or rid is not None
                and seq < role.lobby_seq
            ):
                raise OnlineError("remote_protocol", 502)
            role.lobby_generation, role.lobby_seq = uuid4().hex, seq
            if role.kind == "human":
                role.lobby_paused = False
                role.restoring_lobby = False
                # 服务端不再回放聊天事件：state 只承载目录/名单/序号。
                self._lobby = {
                    "rooms": [
                        card
                        for row in payload["rooms"][:512]
                        if (card := _card(row)) is not None
                    ],
                    "roster": [
                        person
                        for row in payload["roster"][:512]
                        if (person := _lobby_row(row)) is not None
                    ],
                }
            if rid is not None:
                tracked[0].set_result((typ, {}))
        elif typ == "lobby.chat":
            await self._live_lobby_chat(role, frame, payload)
        elif typ == "lobby.result":
            await self._live_lobby_result(role, frame, payload)
        elif role.kind == "human" and self._lobby is not None:
            if typ == "presence" and _matches(_UID, payload.get("identity_id")):
                uid = payload["identity_id"]
                roster = [row for row in self._lobby["roster"] if isinstance(row, dict)]
                profile = _lobby_row(payload.get("profile"), sibling_activity=payload.get("activity"))
                index = next(
                    (
                        i
                        for i, row in enumerate(roster)
                        if row.get("identity_id") == uid
                    ),
                    None,
                )
                if (
                    payload.get("online") is True
                    and profile is not None
                    and profile["identity_id"] == uid
                ):
                    if index is None:
                        roster.append(profile)
                    else:
                        # Update in place so activity set/clear and profile
                        # edits do not reshuffle the visible roster order.
                        roster[index] = profile
                elif index is not None:
                    # Offline presence removes the entry, same as before.
                    roster.pop(index)
                self._lobby["roster"] = roster[-512:]
            elif typ == "lobby.directory":
                removed, upserts = payload.get("removed"), payload.get("upserts")
                if not isinstance(removed, list) or not isinstance(upserts, list):
                    raise OnlineError("remote_protocol", 502)
                cards = {
                    row["room_id"]: row
                    for row in self._lobby["rooms"]
                    if isinstance(row, dict) and _matches(_ROOM, row.get("room_id"))
                }
                for room_id in removed:
                    if _matches(_ROOM, room_id):
                        cards.pop(room_id, None)
                for row in upserts:
                    if (card := _card(row)) is not None:
                        cards[card["room_id"]] = card
                self._lobby["rooms"] = list(cards.values())[-512:]

        if (
            role.restoring_lobby
            and typ == "room.error"
            and rid is None
            and payload.get("code") == "spectator_readonly"
        ):
            # Some authorities close the room subscription without leaving spectator mode.
            role.restoring_lobby = False
            await self._send(role.socket, "spectate.unsubscribe", {}, rid=uuid4().hex)
            await self._send(role.socket, "lobby.subscribe", {})
        if role.spectator_id is not None and (
            typ == "room.closed"
            and room == role.spectator_id
            or (
                typ == "room.error"
                and tracked is None
                and (room is None or room == role.spectator_id)
                and isinstance(payload.get("code"), str)
                and payload["code"] in (_ROOM_DENIED | {"spectator_rate_limited"})
            )
        ):
            role.spectator_id = role.spectator = None
            role.spectator_takeover = None
            role.room_chat_seq = -1
            self._remember_resume()
            # The authority pauses lobby subscription while spectating.
            # An in-flight explicit exit will restore with a correlated request.
            if not any(
                command == "spectate.unsubscribe" and not future.done()
                for future, _, command in role.pending.values()
            ):
                role.restoring_lobby = True
                await self._send(role.socket, "lobby.subscribe", {})
        if (
            typ == "room.error"
            and rid is None
            and isinstance(payload.get("code"), str)
            and payload["code"] in _ROOM_DENIED
            and (room is None or room == role.room_id)
        ):
            self._drop_room(role)
            await self._restore_lobby_if_paused(role)
        elif (
            typ == "room.profile"
            and room == role.spectator_id
            and role.spectator is not None
        ):
            role.spectator = self._update_room_profile(
                role.spectator, payload.get("profile")
            )
        elif typ == "room.chat" and room == role.spectator_id:
            # 广播覆盖观战订阅；观战页是否展示由前端决定，镜像落库仍保持静默。
            if not self._accept_room_chat(role, room, payload):
                raise OnlineError("remote_protocol", 502)
        elif role.room_id is not None and room == role.room_id:
            if typ in {"kicked", "room.closed", "chair.revoked"}:
                self._drop_room(role)
                if (
                    role.kind == "human"
                    and typ == "room.closed"
                    and role.spectator_id is None
                ):
                    role.restoring_lobby = True
                    await self._send(role.socket, "lobby.subscribe", {})
                else:
                    await self._restore_lobby_if_paused(role)
            elif typ == "room.chat" and room == role.room_id:
                if not self._accept_room_chat(role, room, payload):
                    raise OnlineError("remote_protocol", 502)
            elif (
                typ == "room.notice" and role.kind == "human" and role.room is not None
            ):
                turn = role.room.get("turn")
                code, deadline = payload.get("code"), payload.get("deadline")
                if (
                    isinstance(turn, dict)
                    and code in ("turn_reminder", "turn_final")
                    and role.room.get("viewer_role") == "player"
                    and not self.agent_driving(role.room)
                    and role.room.get("seat") == turn.get("seat")
                    and frame.get("seq") == role.room_seq
                    and f"turn_{turn.get('phase')}" == code
                    and deadline == turn.get("deadline")
                    and type(deadline) in (int, float)
                ):
                    self._set_room(
                        role,
                        {**role.room, "notice": {"code": code, "deadline": deadline}},
                        role.room_seq,
                    )
            elif typ == "room.profile" and role.room is not None:
                self._set_room(
                    role,
                    self._update_room_profile(role.room, payload.get("profile")),
                    role.room_seq,
                )

    def _accept_room_chat(self, role: _Role, room: str, payload: dict) -> bool:
        """Validate one room chat frame, feed the store and trigger the mirror.

        Returns False for a malformed frame (protocol error). Duplicate frames
        (e.g. both roles' sockets) are store-deduped by msg_id and gate their
        mirror on the per-role ``room_chat_seq`` cursor plus the consumer's
        ``(scope, msg_id)`` set.
        """
        seq = payload.get("seq")
        if (
            type(seq) is not int
            or not 0 < seq < (1 << 63)
            or not valid_chat_event(payload)
            or payload.get("role") == "system"
            or payload.get("scope") != {"type": "room", "id": room}
        ):
            return False
        self._store.append(room_store_key(room), payload)
        self._emit_chat_media(payload)
        fresh = seq > role.room_chat_seq
        role.room_chat_seq = max(role.room_chat_seq, seq)
        if fresh:
            self._emit_chat_mirror(room, payload)
        return True

    @staticmethod
    def _update_room_profile(room: dict, value: object) -> dict:
        if (profile := _roster_row(value)) is None:
            return room
        uid = profile["identity_id"]
        result = {
            **room,
            "chairs": [
                {**row, "profile": profile}
                if isinstance(row.get("profile"), dict)
                and row["profile"].get("identity_id") == uid
                else row
                for row in room["chairs"]
            ],
        }
        if "occupants" in room:
            result["occupants"] = [
                {**row, "profile": profile} if row.get("identity_id") == uid else row
                for row in room["occupants"]
            ]
        return result

    async def _live_lobby_chat(self, role: _Role, frame: dict, payload: dict) -> None:
        generation, seq = role.lobby_generation, payload.get("seq")
        if (
            generation is None
            or not self.lobby_ingress_live(role.kind, generation)
            or self._roles.get(role.kind) is not role
            or type(seq) is not int
            or not role.lobby_seq < seq < (1 << 63)
            or frame.get("seq") != seq
            or frame.get("rid") is not None
            or frame.get("room") is not None
            or payload.get("scope") != {"type": "lobby", "id": "lobby"}
            or payload.get("visibility") != "public"
            or payload.get("role") == "system"
            or not valid_chat_event(payload)
        ):
            return
        role.lobby_seq = seq
        self._store.append("lobby", payload)
        self._emit_chat_media(payload)
        sender = _roster_row(payload.get("sender"))
        if sender is None or payload.get("role") != (
            "agent" if sender["kind"] == "agent" else "player"
        ):
            return
        local_human = self.local_chat_identity()
        if role.kind == "agent":
            # 本机 agent / 本机 human 的自发消息由 ACK/出站回执触发落库；
            # 远端玩家与远端 agent 仍走既有 handoff。
            if sender["identity_id"] in (role.uid, local_human):
                return
            # 纯媒体没有可触发 AI 的正文，走静默镜像落库（含 agent 在线时）。
            if not payload.get("text") and payload.get("media") is not None:
                self._emit_chat_mirror("lobby", payload)
                return
            if self._on_lobby_chat is not None:
                try:
                    await self._on_lobby_chat(
                        self, role.kind, generation, payload, sender
                    )
                except Exception:
                    _LOG.warning("GameHub online lobby callback failed")
            return
        if sender["identity_id"] == role.uid:
            return
        if self.lobby_agent_scope() is not None:
            return  # agent 连接在：由 agent socket 的 handoff 负责，human 不重复落库
        # agent 缺席：远端大厅消息静默落库一条，不触发 AI。
        self._emit_chat_mirror("lobby", payload)

    async def _live_lobby_result(self, role: _Role, frame: dict, payload: dict) -> None:
        """Mirror one game-result broadcast into the lobby, injecting it once.

        Both sockets can receive the same frame. The live store dedupes by
        ``msg_id`` and only the agent socket hands it to the host session, so a
        human-only mirror never produces a second event.
        """
        # Full silence when the operator turned result perception off: drop the
        # frame before it reaches the store, the host pipeline, the silent
        # mirror, or the lobby sequence/dedupe state.
        if not self._lobby_result_enabled:
            _LOG.debug("GameHub online lobby result dropped: perception disabled")
            return
        generation, seq = role.lobby_generation, payload.get("seq")
        if (
            generation is None
            or not self.lobby_ingress_live(role.kind, generation)
            or self._roles.get(role.kind) is not role
            or type(seq) is not int
            or not role.lobby_seq < seq < (1 << 63)
            or frame.get("seq") != seq
            or frame.get("rid") is not None
            or frame.get("room") is not None
            or payload.get("scope") != {"type": "lobby", "id": "lobby"}
            or payload.get("visibility") != "public"
            or payload.get("role") != "system"
            or not isinstance(payload.get("sender"), dict)
            or payload["sender"].get("identity_id") != ""
            or not valid_chat_event(payload)
        ):
            return
        role.lobby_seq = seq
        self._store.append("lobby", payload)
        if role.kind == "agent":
            delivered = False
            if self._on_lobby_result is not None:
                try:
                    # An explicit False means "in the store but not deliverable
                    # right now"; any other return (including None from a plain
                    # callback) counts as handled.
                    delivered = await self._on_lobby_result(
                        self, role.kind, generation, payload) is not False
                except Exception:
                    _LOG.warning("GameHub online lobby result callback failed")
            if not delivered:
                # The authority never replays this frame, so a failed handoff
                # would lose it from history and the AI for good; archive it
                # silently instead (the live store already shows the row).
                self._emit_chat_mirror("lobby", payload)
            return
        # Human socket only: the authority never replays this event, so archive
        # it silently while the agent is absent. With an agent present the
        # agent socket injects it instead, so this cannot double-archive.
        if self.lobby_agent_scope() is None:
            self._emit_chat_mirror("lobby", payload)

    async def _socket_command(
        self,
        role: _Role,
        typ: str,
        payload: dict,
        room: str | None,
        rid: str,
        *,
        local_chat: bool = False,
        may_send: Callable[[], bool] | None = None,
    ) -> dict:
        ws = role.socket
        if ws is None or not role.ready.is_set() or ws.closed:
            raise OnlineError("not_connected", 503)
        future = asyncio.get_running_loop().create_future()
        role.pending[rid] = future, room, "lobby.local_chat" if local_chat else typ
        try:
            await self._send(ws, typ, payload, room=room, rid=rid, may_send=may_send)
            reply, result = await asyncio.wait_for(future, 6)
        except (ClientError, OSError, asyncio.TimeoutError):
            raise OnlineError("remote_unavailable", 502) from None
        finally:
            if (tracked := role.pending.get(rid)) is not None and tracked[0] is future:
                del role.pending[rid]
            future.cancel()
        if reply == "room.error":
            raise _server_error(result.get("code"), result.get("room_id"))
        if reply == "disconnected":
            raise OnlineError("not_connected", 503)
        return result

    async def _follow(self, role: _Role, room: str) -> dict:
        # Do not switch the selected room (or expose a different role's view)
        # until this role's own subscription has been authorized.
        data = await self._socket_command(role, "room.subscribe", {}, room, uuid4().hex)
        if data.get("room_id") != room:
            raise OnlineError("remote_protocol", 502)
        result = self.role_view(role.kind)
        if result is None or result.get("room_id") != room:
            raise OnlineError("not_connected", 503)
        return result

    async def set_profile(self, kind: str, display: str) -> dict:
        if (
            kind not in _ROLES
            or not isinstance(display, str)
            or not display.strip()
            or len(display) > 128
            or _SECRET_TEXT.search(display)
            or not self.safe_chat_text(display)
        ):
            raise OnlineError("invalid_request")
        async with self._gate:
            role = self._require_role(kind)
            await self._update_display(role, display)
            return deepcopy(role.profile)

    async def _update_display(self, role: _Role, display: str) -> None:
        data = await self._request(role, "/v1/profile", body={"display": display})
        role.profile = _profile(data.get("profile"), role.kind, role.uid)

    async def set_agent_avatar(self, load_png: Callable) -> dict:
        """Explicit admin action. Never upload on reconnect or status polling."""
        role = self._require_role("agent")
        png = await load_png()
        if not isinstance(png, bytes) or not 0 < len(png) <= _MAX_AVATAR_UPLOAD:
            raise OnlineError("local_avatar_unavailable", 409)
        async with self._gate:
            if self._roles.get("agent") is not role:
                raise OnlineError("not_configured", 409)
            data = await self._request(
                role, "/v1/profile/avatar", raw_body=(png, "image/png")
            )
            role.profile = _profile(data.get("profile"), role.kind, role.uid)
            return deepcopy(role.profile)

    def _require_role(self, kind: str) -> _Role:
        if self._closed:
            raise OnlineError("online_unavailable", 503)
        if kind not in self._roles:
            raise OnlineError("not_configured", 409)
        return self._roles[kind]

    async def control_agent(self, body: dict) -> dict:
        """Browser-safe, fixed-role lifecycle actions; never return an agent ACK."""
        op, room, payload, rid = _agent_control_request(body)
        admitted_role = self._require_role("agent")
        await self.wait_connected(kind="agent")
        async with self._gate:
            role = self._require_role("agent")
            if (
                role is not admitted_role
                or not role.ready.is_set()
                or role.socket is None
                or role.socket.closed
            ):
                raise OnlineError("not_connected", 503)
            if op in {"ready", "start", "leave"}:
                current = self._current_room(role)
                if (
                    current is None
                    or current["room_id"] != room
                    or (
                        op != "leave"
                        and current.get("status") in {"waiting", "starting"}
                        and not self._waiting_member(role, current)
                    )
                ):
                    raise OnlineError("not_in_room", 409)
                # Context, not computed capabilities, is checked locally;
                # the authority decides host, membership, readiness and status.
            result = await self._command_locked(
                role, _AGENT_CONTROL[op], room, payload, rid or uuid4().hex
            )
            target = result.get("room_id") if op == "create" else room
            if not _matches(_ROOM, target):
                raise OnlineError("remote_protocol", 502)
        return {"room_id": target}

    async def _follow_from_spectator_committed(
        self, role: _Role, room: str, *, was_watching: bool
    ) -> None:
        # Revocation can remove the local watched room before the write ACK,
        # while the peer remains in spectator mode until it explicitly exits.
        if was_watching or role.spectator_id is not None:
            try:
                await self._socket_command(
                    role, "spectate.unsubscribe", {}, None, uuid4().hex
                )
            except (OnlineError, asyncio.CancelledError) as exc:
                role.spectator_id = role.spectator = None
                role.spectator_takeover = None
                await self._recover_follow(role, room)
                if isinstance(exc, asyncio.CancelledError):
                    raise
                return
        await self._follow_committed(role, room)

    async def _transfer_waiting(
        self, role: _Role, room: str, payload: dict, rid: str
    ) -> dict:
        if payload.keys() != {"owner"} or payload["owner"] not in _ROLES:
            raise OnlineError("invalid_request")
        owner = payload["owner"]
        if (receipt := role.transfer_receipts.get(rid)) is not None:
            if receipt[:2] != (room, owner):
                raise OnlineError("rid_conflict", 409)
            return deepcopy(receipt[2])

        def current_preview() -> dict:
            if role.socket is None or role.socket.closed or not role.ready.is_set():
                raise OnlineError("not_connected", 503)
            if role.spectator_id is not None:
                current = role.spectator if role.spectator_id == room else None
            else:
                current = self._current_room(role)
            if (
                current is None
                or current.get("room_id") != room
                or current.get("status") != "waiting"
            ):
                raise OnlineError("not_in_room", 409)
            fields = dict(current)
            self._waiting_fields(role, fields, watching=role.spectator_id is not None)
            preview = fields.get("seat_transfer")
            # A paired human may follow the AI's waiting seat without occupancy
            # (wire: waiting_followers); the authority's human-owner preview is
            # exactly the explicit "take the seat" action.
            if (
                preview is None
                or preview["owner"] != owner
                or (
                    role.spectator_id is None
                    and not self._waiting_member(role, fields)
                    and not self._paired_waiting_follower(role, fields)
                )
            ):
                raise OnlineError("forbidden", 403)
            return preview

        preview = current_preview()
        was_watching = role.spectator_id == room
        current = (
            role.spectator
            if role.spectator_id is not None
            else self._current_room(role)
        )
        kind = current.get("kind")

        def before_send() -> None:
            if current_preview() != preview:
                raise OnlineError("stale_version", 409)

        result = await self._request(
            role,
            f"/v1/rooms/{room}/seat/transfer",
            body=preview,
            rid=rid,
            before_send=before_send,
        )
        if result.get("rid") != rid or result.get("applied") is not True:
            raise OnlineError("remote_protocol", 502)
        version = result.get("version")
        # The authority has acknowledged the write; subscription recovery must not hide that fact.
        response = {"applied": True, "room_id": room}
        if _room_version(version):
            response["version"] = version
        role.transfer_receipts[rid] = room, owner, response
        if len(role.transfer_receipts) > _HISTORY:
            role.transfer_receipts.popitem(last=False)
        if owner == "human":
            if _matches(_GAME, kind):
                role.admission_kind = (room, kind)
            await self._follow_from_spectator_committed(
                role, room, was_watching=was_watching
            )
        else:
            if role.room_id == room:
                self._drop_room(role)
            agent = self._require_role("agent")
            if _matches(_GAME, kind):
                agent.admission_kind = (room, kind)
            await self._follow_committed(agent, room)
            if role.spectator_id is None:
                try:
                    await self._human_extension(
                        role, "spectate.subscribe", room, {}, uuid4().hex
                    )
                except OnlineError:
                    # The room may have closed or become unavailable since the commit.
                    await self._restore_lobby_if_paused(role)
        return deepcopy(response)

    async def _human_extension(
        self, role: _Role, typ: str, room: str | None, payload: dict, rid: str
    ) -> dict:
        if role.socket is None or not role.ready.is_set() or role.socket.closed:
            raise OnlineError("not_connected", 503)
        current = self._current_room(role)
        if typ == "room.seat.transfer":
            return await self._transfer_waiting(role, room, payload, rid)
        if typ == "spectate.subscribe":
            if payload:
                raise OnlineError("invalid_request")
            if role.room_id is not None and (
                current is None or current.get("status") in _LIVE
            ):
                raise OnlineError("already_in_room", 409, room_id=role.room_id)
            previous_room, previous_view = role.room_id, role.room
            previous_seq, previous_chat_seq, previous_scope = (
                role.room_seq,
                role.room_chat_seq,
                role.room_chat_scope,
            )
            role.room_id = None  # An explicitly abandoned terminal selection is not an active subscription.
            role.room_chat_seq = -1
            self._set_room(role, None)
            try:
                await self._socket_command(role, typ, {}, room, rid)
            except OnlineError as exc:
                if exc.code in (_ROOM_DENIED | {"spectator_rate_limited"}):
                    role.room_id, role.room, role.room_seq = (
                        previous_room,
                        previous_view,
                        previous_seq,
                    )
                    role.room_chat_seq, role.room_chat_scope = (
                        previous_chat_seq,
                        previous_scope,
                    )
                elif role.socket is not None:
                    with suppress(ClientError, OSError, asyncio.TimeoutError):
                        await asyncio.wait_for(role.socket.close(), 2)
                raise
            return {"applied": True, "room_id": room}
        if typ == "spectate.unsubscribe":
            if payload:
                raise OnlineError("invalid_request")
            if role.spectator_id is None:
                return {"applied": False}
            ws = role.socket
            try:
                result = await self._socket_command(role, typ, {}, None, rid)
                if role.socket is not ws or ws.closed:
                    raise OnlineError("not_connected", 503)
                await self._socket_command(
                    role, "lobby.subscribe", {}, None, uuid4().hex
                )
                if role.socket is not ws or ws.closed:
                    raise OnlineError("not_connected", 503)
            except (OnlineError, asyncio.CancelledError):
                # The write may have reached the authority; recover with a fresh socket.
                if role.socket is ws and not ws.closed:
                    with suppress(ClientError, OSError, asyncio.TimeoutError):
                        await asyncio.wait_for(ws.close(), 2)
                raise
            return {"applied": result.get("applied") is True}
        if role.spectator_id is not None:
            # The authority serves the same public action log to admitted
            # spectators; only takeover and the read-only move history are
            # allowed through the spectator fence.
            if (
                typ not in {"room.takeover", "room.move.history"}
                or role.spectator_id != room
            ):
                raise OnlineError("spectator_readonly", 403)
            current = role.spectator
        if typ == "room.move.history":
            since = payload.get("since", 0)
            if (
                payload.keys() - {"since"}
                or type(since) is not int
                or not 0 <= since < (1 << 63)
            ):
                raise OnlineError("invalid_request")
            # Reads stay open after the game ends: `_REPLAY` covers every status this
            # link can still hold, and the authority's own 409/404 passes through.
            if (
                current is None
                or current["room_id"] != room
                or current.get("status") not in _REPLAY
            ):
                raise OnlineError("not_in_room", 409)
            page = _clean_wire(
                await self._request(
                    role, f"/v1/rooms/{room}/moves", query={"since": since}
                )
            )
            if role.kind == "agent":
                latest = self._current_room(role)
                if (self._roles.get("agent") is not role or latest is None
                        or latest["room_id"] != room):
                    raise OnlineError("not_in_room", 409)
            return self._moves_page(page)
        if typ == "room.takeover":
            if payload:
                raise OnlineError("invalid_request")
            was_watching = role.spectator_id == room
            agent = self._current_room(self._roles.get("agent"))
            if (
                agent is None
                or agent.get("room_id") != room
                or agent.get("status") != "playing"
                or not self.owns_agent_seat(agent)
            ):
                raise OnlineError("forbidden", 403)
            if role.spectator_id == room:
                target = role.spectator_takeover
            else:
                preview = await self._request(role, f"/v1/rooms/{room}/state")
                raw = preview.get("takeover")
                target = (
                    (raw.get("seat"), raw.get("expected_chair_epoch"))
                    if isinstance(raw, dict)
                    else None
                )
            if (
                target is None
                or not all(_room_version(v) for v in target)
                or target[0] != agent["seat"]
            ):
                raise OnlineError("forbidden", 403)
            result = await self._request(
                role,
                f"/v1/rooms/{room}/chairs/{target[0]}/takeover",
                body={"expected_chair_epoch": target[1]},
                rid=rid,
            )
            if result.get("applied") is True:
                self._takeover_fence = (room, *target)
                if self._control is not None and self._control["room_id"] == room:
                    self._control = None
                self._control_changed(room)
                await self._follow_from_spectator_committed(
                    role, room, was_watching=was_watching
                )
            return {"applied": result.get("applied") is True, "room_id": room}
        raise OnlineError("unsupported_command")

    async def _follow_committed(self, role: _Role, room: str) -> None:
        try:
            await self._follow(role, room)
        except OnlineError as exc:
            if exc.code in _ROOM_DENIED:
                if role.room_id == room:
                    self._drop_room(role)
                elif role.admission_kind is not None and role.admission_kind[0] == room:
                    role.admission_kind = None
                await self._restore_lobby_if_paused(role)
                return
            await self._recover_follow(role, room)
        except asyncio.CancelledError:
            await self._recover_follow(role, room)
            raise

    async def _recover_follow(self, role: _Role, room: str) -> None:
        if role.room_id != room:
            role.room_chat_seq = -1
        role.room_id = room
        self._set_room(role, None)
        self._remember_resume()
        if role.socket is not None:
            with suppress(ClientError, OSError, asyncio.TimeoutError):
                await asyncio.wait_for(role.socket.close(), 2)

    async def _restore_lobby_if_paused(self, role: _Role) -> None:
        if (
            role.kind != "human"
            or not role.lobby_paused
            or role.spectator_id is not None
            or role.restoring_lobby
        ):
            return
        ws = role.socket
        if ws is not None and not ws.closed:
            role.restoring_lobby = True
            try:
                await self._send(ws, "lobby.subscribe", {})
            except (ClientError, OSError, asyncio.TimeoutError):
                with suppress(ClientError, OSError, asyncio.TimeoutError):
                    await asyncio.wait_for(ws.close(), 2)

    async def command(
        self,
        typ: str,
        *,
        room: str | None = None,
        payload: dict | None = None,
        rid: str | None = None,
        kind: str = "human",
        on_agent_dispatch: Callable[[], None] | None = None,
        local_lobby_chat: bool = False,
    ) -> dict:
        if not isinstance(typ, str) or typ not in {
            *_REST_WRITES,
            *_PUBLIC_COMMANDS,
            *_LOCAL_COMMANDS,
            "room.create",
            "room.subscribe",
            "lobby.chat",
        }:
            raise OnlineError("unsupported_command", 400)
        need_room = typ not in {"room.create", "lobby.chat", "spectate.unsubscribe"}
        if (need_room and not _matches(_ROOM, room)) or (
            not need_room and room is not None
        ):
            raise OnlineError("invalid_request")
        if rid is not None and (not _matches(_RID, rid) or _SECRET_TEXT.search(rid)):
            raise OnlineError("invalid_request")
        if payload is None:
            payload = {}
        try:
            if (
                not isinstance(payload, dict)
                or len(json.dumps(payload, allow_nan=False)) > _MAX_BODY
            ):
                raise ValueError
        except (ValueError, TypeError, RecursionError):
            raise OnlineError("invalid_request") from None
        rid = rid or uuid4().hex
        if typ == "room.resign":
            payload = _resign_payload(payload)
        if typ == "room.control":
            # No network I/O or command gate: mode-off must revoke a grant even
            # while an old agent request is waiting on authentication/transport.
            if kind != "human":
                raise OnlineError("forbidden", 403)
            return self._set_control(self._require_role(kind), room, payload)
        if typ == "room.move.history" and kind == "agent":
            # Optional reads must not consume a deadline-bound move's write gate.
            return await self._human_extension(
                self._require_role(kind), typ, room, payload, rid
            )
        revision = self._control_revision
        async with self._gate:
            role = self._require_role(kind)
            if typ in _PUBLIC_COMMANDS:
                if typ == "room.move.history":
                    # Read-only replay of the room this role already holds: the
                    # agent observation may read it, and human access is unchanged.
                    return await self._human_extension(role, typ, room, payload, rid)
                if kind != "human":
                    raise OnlineError("forbidden", 403)
                return await self._human_extension(role, typ, room, payload, rid)
            if local_lobby_chat and kind == "human" and typ == "lobby.chat":
                # The public lobby is not the watched room: watching must not
                # silence lobby speech, and the authority accepts it.
                return await self._socket_command(
                    role, typ, payload, None, rid, local_chat=True
                )
            if role.spectator_id is not None:
                if typ == "room.chat" and room == role.spectator_id:
                    if (
                        role.spectator is None
                        or role.spectator.get("status") not in _LIVE
                    ):
                        # 终局只读：发言按权威口径回 not_in_room，历史仍可读。
                        raise OnlineError("not_in_room", 409)
                    return await self._socket_command(role, typ, payload, room, rid)
                raise OnlineError("spectator_readonly", 403)
            if typ == "room.action" and payload.keys() - _ACTION_FIELDS:
                raise OnlineError("invalid_request")
            if kind == "agent" and typ == "room.action":
                if revision != self._control_revision:
                    raise OnlineError("stale_turn", 409)
                return await self._agent_action(
                    role, room, payload, rid, revision, on_agent_dispatch
                )
            if typ == "room.resign":
                return await self._resign(role, room, payload, rid)
            return await self._command_locked(role, typ, room, payload, rid)

    async def _resign(self, role: _Role, room: str, payload: dict, rid: str) -> dict:
        if (receipt := role.resign_receipts.get(rid)) is not None:
            saved_room, saved_payload, result = receipt
            if (room, payload) != (saved_room, saved_payload):
                raise OnlineError("rid_conflict", 409)
            return deepcopy(result)

        def may_send() -> None:
            current = self._current_room(role)
            if (
                role.spectator_id is not None
                or current is None
                or current["room_id"] != room
                or current.get("viewer_role") != "player"
                or (role.kind == "agent" and not self.owns_agent_seat(current))
                or type(current.get("seat")) is not int
                or type(current.get("chair_epoch")) is not int
            ):
                raise OnlineError("not_in_room", 409)
            if current.get("status") != "playing":
                raise OnlineError("not_playing", 409)
            if (current["seat"], current["chair_epoch"]) != (
                payload["seat"],
                payload["expected_chair_epoch"],
            ):
                raise OnlineError("stale_epoch", 409)

        may_send()
        try:
            result = _clean_wire(
                await self._request(
                    role,
                    f"/v1/rooms/{room}/{_REST_WRITES['room.resign']}",
                    body=payload,
                    rid=rid,
                    before_send=may_send,
                )
            )
        except OnlineError as exc:
            if (
                exc.code == "room_not_joinable"
            ):  # The authority settled or closed the room before committing.
                raise OnlineError(
                    "not_playing", exc.status, room_id=exc.room_id
                ) from None
            raise
        role.resign_receipts[rid] = room, payload, deepcopy(result)
        if len(role.resign_receipts) > _HISTORY:
            role.resign_receipts.popitem(last=False)
        return result

    async def _agent_action(
        self,
        role: _Role,
        room: str,
        payload: dict,
        rid: str,
        revision: int,
        on_dispatch: Callable[[], None] | None,
    ) -> dict:
        # A local recheck is not the authority's answer: it reports ``fence_lost``
        # so the room can distinguish a refused local send from a stale
        # action rejected by the authority.
        def fresh_mode() -> str:
            current = self._current_room(role)
            turn = current.get("turn") if current is not None else None
            mode = self.agent_move_mode(current) if current is not None else None
            if (
                current is None
                or current["room_id"] != room
                or current.get("status") != "playing"
                or revision != self._control_revision
                or mode is None
                or not isinstance(turn, dict)
                or turn.get("phase") not in ("active", "reminder", "final")
                or type(deadline := turn.get("deadline")) not in (int, float)
                or not time.time() < deadline < float("inf")
                or current["seat"] != payload.get("seat")
                or turn.get("seat") != current["seat"]
                or current.get("chair_epoch") != payload.get("expected_chair_epoch")
                or current.get("version") != payload.get("expected_version")
                or turn.get("turn_id") != payload.get("turn_id")
            ):
                raise OnlineError("fence_lost", 409)
            return mode

        mode, revision = fresh_mode(), self._control_revision

        def before_send() -> None:
            # Auth refresh may suspend after admission; revalidate the CAS at handoff.
            if revision != self._control_revision or fresh_mode() != mode:
                raise OnlineError("fence_lost", 409)
            if on_dispatch is not None:
                on_dispatch()

        path = f"/v1/rooms/{room}/{_REST_WRITES['room.action']}"
        return _clean_wire(
            await self._request(
                role, path, body=payload, rid=rid, before_send=before_send
            )
        )

    async def _command_locked(
        self,
        role: _Role,
        typ: str,
        room: str | None,
        payload: dict,
        rid: str,
        *,
        before_send: Callable[[], None] | None = None,
    ) -> dict:
        if not role.ready.is_set():
            raise OnlineError("not_connected", 503)
        if typ == "lobby.chat":
            return await self._socket_command(role, typ, payload, None, rid)
        if typ == "room.subscribe":
            if payload:
                raise OnlineError("invalid_request")
            if (
                role.kind == "human"
                and role.room_id is not None
                and role.room_id != room
            ):
                current = self._current_room(role)
                if current is None or current.get("status") in _LIVE:
                    raise OnlineError("already_in_room", 409, room_id=role.room_id)
            return await self._follow(role, room)
        if typ == "room.leave" and room == role.room_id:
            # A paired follower has a local selection but no occupancy to
            # release. Explicit exit still suppresses automatic re-follow.
            current = self._current_room(role)
            if current is not None:
                profile = (self._viewer_chair(current) or {}).get("profile")
                partner = self._roles.get("agent" if role.kind == "human" else "human")
                if partner is not None and (
                    isinstance(profile, dict)
                    and profile.get("identity_id") == partner.uid
                    or "occupants" in current
                    and not self._waiting_member(role, current)
                    and self._waiting_member(partner, current)
                ):
                    role.excluded_room = room
                    self._drop_room(role)
                    # The protocol has no room.unsubscribe. Close the old
                    # follow rather than continuing to receive private frames.
                    if role.socket is not None and not role.socket.closed:
                        with suppress(ClientError, OSError, asyncio.TimeoutError):
                            await asyncio.wait_for(role.socket.close(), 2)
                    return {"left": False, "room_id": room}
        path = (
            "/v1/rooms"
            if typ == "room.create"
            else f"/v1/rooms/{room}/{_REST_WRITES[typ]}"
        )
        result = _clean_wire(
            await self._request(
                role, path, body=payload, rid=rid, before_send=before_send
            )
        )
        if typ in {"room.create", "room.join"} and _matches(
            _ROOM, result.get("room_id")
        ):
            existing = result["room_id"]
            if (
                role.kind == "agent"
                and typ == "room.create"
                and result.get("status") in _TERMINAL
            ):
                # A historical create replay must not steal the agent's
                # follow from a newer room or restore a terminal context.
                return result
            role.admitted_room = existing
            previous_kind = role.admission_kind
            role.admission_kind = (
                (existing, result["kind"])
                if _matches(_GAME, result.get("kind"))
                else None
            )
            # Admission already committed; a dropped subscription cannot
            # turn its result into a false write failure. Reconnect follows.
            try:
                await self._follow(role, existing)
            except OnlineError as exc:
                if exc.code in _ROOM_DENIED:
                    role.admission_kind = previous_kind
                    role.admitted_room = None
                else:
                    await self._recover_follow(role, existing)
        elif (
            typ == "room.leave"
            and room == role.room_id
            and result.get("room_id", room) == room
        ):
            # A successful leave ack means the authority no longer holds this
            # identity in the room: left=true is an explicit exit, and
            # left=false means it already has no active membership (settlement
            # releases every seat, while a seated leave in a live match is
            # rejected with room_not_joinable). Either way the cached room,
            # including a stale playing/starting snapshot, is no longer
            # authoritative and must be dropped or the page stays stuck.
            role.excluded_room = room
            self._drop_room(role)
            await self._restore_lobby_if_paused(role)
            if role.kind == "human" and type(result.get("handover")) is int:
                # A live-game leave hands the seat to this installation's
                # agent. It may never have subscribed while the room was
                # waiting; commit its follow so it actually receives the
                # seat it inherited. A stale explicit-exit marker cannot
                # block a seat the authority already assigned to the agent.
                agent = self._require_role("agent")
                current = agent.room_id
                if current != room and (
                    current is None or (agent.room or {}).get("status") in _TERMINAL
                ):
                    await self._follow_committed(agent, room)
                    if agent.excluded_room == room:
                        agent.excluded_room = None
        return result
