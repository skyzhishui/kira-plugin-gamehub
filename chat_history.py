"""在线聊天首载历史（在线大厅/房间）。

- 会话 ID 固定：``gamehub:gm:lobby`` / ``gamehub:gm:onlineroom-shared``；
  浏览器只能选 scope，不允许传入任意宿主 session_id。
- 历史来源是宿主已落库的消息归档（``ctx.message_history.list_messages``），
  与 Kira WebChat 页面一致：**平铺消息**按 archive 时间倒序分页，默认一页
  50 条、单页硬上限 200；需要更多时用 cursor 向前翻页再反转成时间正序。
- ``ctx.session_mgr.max_memory_length`` 是宿主 LLM 上下文的**块/回合**数
  （默认 10，每块可含多条消息），不是平铺消息条数；本模块不把该配置当作
  聊天历史窗口，也不另建窗口配置。
- 服务/宿主不可用显式报错（HTTP 503）；不直读 ORM，也不把未加载的
  ContextManager 空缓存当空历史。
- 行字段 ``id/msg_id/role/sender/uid/text/mentions/quote/media/ts/mine``；行级
  ``ts`` 统一 epoch 毫秒整数。引用只在返回窗口内解析，未命中
  ``{"msg_id": ..., "missing": true}``。
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import stat
import sys
from collections.abc import Iterable
from contextlib import contextmanager
from pathlib import Path

try:
    from .host.media import host_data_root, sniff_media_type
    from .host.session import LOBBY_SID, ONLINE_ROOM_SID, PAGE_USER_ID
except ImportError:  # Standalone plugin tests.
    from host.media import host_data_root, sniff_media_type
    from host.session import LOBBY_SID, ONLINE_ROOM_SID, PAGE_USER_ID

try:
    from . import secure_store
    from .live_chat import MSG_ID, Cursor, room_store_key
    from .online_media import DOWNLOAD_MAX_BYTES, media_url
except ImportError:  # Standalone plugin tests.
    import secure_store
    from live_chat import MSG_ID, Cursor, room_store_key
    from online_media import DOWNLOAD_MAX_BYTES, media_url

GH_ONLINE_PREFIX = "gh-online-"
PLAYER_USER_PREFIX = "gh-player:"
AGENT_USER_PREFIX = "gh-agent:"
SPECTATOR_USER_PREFIX = "gh-spectator:"
# Archived game-result broadcasts are sent under this bare user id; it must
# match the sender used by OnlineChat.lobby_result.
SYSTEM_USER_ID = "system"
# 与 Kira WebChat 的 GET /webchat/messages 一致：默认一页 50 条；
# 宿主 message_history.list_messages 单页硬上限 200（不是聊天窗口配置）。
HISTORY_PAGE_DEFAULT = 50
HISTORY_PAGE_MAX = 200
_PAGE_MAX = HISTORY_PAGE_MAX
# Notices and system/board prompts are archived in the same fixed sessions but
# are never part of the public chat page. Scanning is bounded even if a broken
# cursor keeps returning pages.
_SCAN_MAX_PAGES = 20
_ROOM = re.compile(r"[a-z2-7]{16}")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_UID = re.compile(r"id_[A-Za-z0-9_-]{22}")


class HistoryUnavailable(Exception):
    """宿主公共消息历史服务不可用（含旧宿主未注入服务的升级提示）。"""


class HistoryRequestInvalid(Exception):
    """scope/limit/room 参数不合法（HTTP 400，不含内部细节）。"""


def scope_session_id(scope: str) -> str:
    """scope → 固定会话 ID（两个固定 ID，不接受任意会话）。"""
    if scope == "lobby":
        return LOBBY_SID
    if scope == "room":
        return ONLINE_ROOM_SID
    raise HistoryRequestInvalid("scope 只能是 lobby 或 room")


def associated_room(link, room: str | None = None) -> str | None:
    """Resolve the room's live stream; the archive itself is a fixed session."""
    if room is not None and (not isinstance(room, str) or _ROOM.fullmatch(room) is None):
        raise HistoryRequestInvalid("room 参数不合法")
    getter = getattr(link, "chat_room_id", None)
    current = getter(room) if callable(getter) else None
    if room is not None and current != room:
        raise HistoryRequestInvalid("room 不是当前或观战房间")
    return current


def parse_limit(raw) -> int:
    """显式 limit 先严格校验；缺省取 WebChat 同款 50 条一页。"""
    if raw is None or raw == "":
        return HISTORY_PAGE_DEFAULT
    if isinstance(raw, bool):
        raise HistoryRequestInvalid(f"limit 必须是 1-{HISTORY_PAGE_MAX} 的整数")
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
    else:
        raise HistoryRequestInvalid(f"limit 必须是 1-{HISTORY_PAGE_MAX} 的整数")
    if not 1 <= value <= HISTORY_PAGE_MAX:
        raise HistoryRequestInvalid(f"limit 必须是 1-{HISTORY_PAGE_MAX} 的整数")
    return value


def _authority_id(platform_message_id: str | None) -> str | None:
    if (isinstance(platform_message_id, str) and platform_message_id.startswith(GH_ONLINE_PREFIX)
            and MSG_ID.fullmatch(platform_message_id[len(GH_ONLINE_PREFIX):])):
        return platform_message_id[len(GH_ONLINE_PREFIX):]
    return None


def _normalize_target(value: str | None) -> tuple[str | None, str | None]:
    """引用目标 → (authority msg_id | None, 非权威本地键 | None)。"""
    if not isinstance(value, str) or not value:
        return None, None
    if value.startswith(GH_ONLINE_PREFIX):
        value = value[len(GH_ONLINE_PREFIX):]
    if MSG_ID.fullmatch(value):
        return value, None
    return None, value


def _local_uid(plugin, kind: str) -> str | None:
    link = getattr(plugin, "online_link", None)
    getter = getattr(link, "self_identity", None)
    if not callable(getter):
        return None
    try:
        value = getter(kind)
    except Exception:  # noqa: BLE001 - 投影失败不伪装成空历史
        return None
    return value if isinstance(value, str) else None


def _local_display(plugin) -> str | None:
    """Online nickname of this install's human, for its own archived lines.

    Rows written before the archive learned the online name carry the host
    page placeholder ("Admin"); the lobby/room view is about the online
    identity, so project own human lines under the name peers see.
    """
    link = getattr(plugin, "online_link", None)
    getter = getattr(link, "self_display", None)
    if not callable(getter):
        return None
    try:
        value = getter("human")
    except Exception:  # noqa: BLE001
        return None
    return value.strip() if isinstance(value, str) and value.strip() else None


def _mention(uid: object, display: object) -> dict | None:
    if isinstance(uid, str) and _UID.fullmatch(uid):
        return {"identity_id": uid, "display": display if isinstance(display, str) else ""}
    return None


def _line_text_and_mentions(chain: Iterable) -> tuple[str, list[dict]]:
    parts, mentions = [], []
    for element in chain:
        kind = getattr(getattr(element, "type", None), "value", None)
        if kind == "text":
            parts.append(str(getattr(element, "text", "") or ""))
        elif kind == "at" and len(mentions) < 8:
            mention = _mention(element.pid, element.nickname)
            if mention is not None:
                mentions.append(mention)
    return "".join(parts).strip(), mentions


def _media_of(chain: Iterable, archives: dict | None = None) -> dict | None:
    for element in chain:
        kind = getattr(getattr(element, "type", None), "value", None)
        if kind == "json":
            data = getattr(element, "data", None)
            if (isinstance(data, dict) and data.get("kind") in ("image", "voice")
                    and isinstance(data.get("media_id"), str)
                    and _DIGEST.fullmatch(data["media_id"]) is not None):
                return {"kind": data["kind"], "media_id": data["media_id"],
                        "url": media_url(data["kind"], data["media_id"])}
            continue
        if kind not in {"image", "sticker", "record"}:
            continue
        source = getattr(element, "file", None)
        if not isinstance(source, str) or not source:
            continue
        # The host archives absolute paths, so the leaf uses the native
        # separator on Windows; accept both and let the digest validate it.
        digest = source.replace("\\", "/").rsplit("/", 1)[-1]
        if _DIGEST.fullmatch(digest) is None:
            continue
        media_kind = "voice" if kind == "record" else "image"
        if archives is not None and getattr(element, "file_type", None) == "path":
            archives[(media_kind, digest)] = source
        return {"kind": media_kind, "media_id": digest, "url": media_url(media_kind, digest)}
    return None


def _quote_of(chain: Iterable, index: dict[str, dict]) -> dict | None:
    for element in chain:
        if getattr(getattr(element, "type", None), "value", None) != "reply":
            continue
        msg_id, local_key = _normalize_target(getattr(element, "message_id", None))
        key = msg_id or local_key
        if key is None:
            continue
        hit = index.get(key)
        if hit is not None:
            return {"msg_id": msg_id or key, **hit}
        return {"msg_id": msg_id or key, "missing": True}
    return None


def _project_row(row, index: dict[str, dict], *, local_human: str | None,
                 local_agent: str | None, archives: dict | None = None,
                 local_display: str | None = None) -> dict:
    chain = tuple(row.chain)
    msg_id = _authority_id(row.platform_message_id)
    sender_id = row.sender_id or ""
    is_outgoing = row.direction == "outgoing"
    if is_outgoing:
        role, uid, mine = "agent", local_agent or "", False
    elif sender_id.startswith(AGENT_USER_PREFIX):
        role, uid, mine = "agent", sender_id[len(AGENT_USER_PREFIX):], False
    elif sender_id.startswith(SPECTATOR_USER_PREFIX):
        role, uid = "spectator", sender_id[len(SPECTATOR_USER_PREFIX):]
        mine = local_human is not None and uid == local_human
    elif sender_id.startswith(PLAYER_USER_PREFIX):
        role, uid = "player", sender_id[len(PLAYER_USER_PREFIX):]
        mine = local_human is not None and uid == local_human
    elif sender_id == PAGE_USER_ID:
        role, uid, mine = "player", local_human or PAGE_USER_ID, True
    elif sender_id == SYSTEM_USER_ID:
        role, uid, mine = "system", "", False
    else:
        role, uid = "player", sender_id
        mine = local_human is not None and sender_id == local_human
    sender = row.sender_name or ""
    # Own human lines are archived under the online nickname; older rows still
    # carry the page placeholder ("Admin"), so project them under the same name.
    if mine and role == "player" and local_display:
        sender = local_display
    text, mentions = _line_text_and_mentions(chain)
    line: dict = {
        # 非权威行用稳定本地行键，绝不用正文匹配身份。
        "id": msg_id or row.platform_message_id or row.id,
        "msg_id": msg_id,
        "role": role,
        "sender": sender,
        "uid": uid,
        "text": text,
        "ts": int(row.timestamp) * 1000,
        "mine": mine,
    }
    media = _media_of(chain, archives)
    if media is not None:
        line["media"] = media
    quote = _quote_of(chain, index)
    if quote is not None:
        line["quote"] = quote
    if mentions:
        line["mentions"] = mentions
    return line


def _is_public_chat_row(row) -> bool:
    """Only player/agent chat belongs on the public page, never notices/prompts."""
    if getattr(row, "is_notice", False):
        return False
    return getattr(row, "platform_message_id", None) != "system_message"


async def _read_newest(ctx, sid: str, limit: int) -> list:
    """按宿主 list_messages 分页取「最新 limit 条真实聊天」，返回时间正序。

    Notice/system rows share the session but are filtered before counting, so a
    page dominated by board prompts must not starve the requested chat rows.
    Pagination is deterministic and bounded; a repeated/empty cursor ends it.
    """
    rows: list = []
    cursor = None
    seen_cursors: set[str] = set()
    history = ctx.message_history
    for _ in range(_SCAN_MAX_PAGES):
        if len(rows) >= limit:
            break
        page = await history.list_messages(sid, cursor=cursor, limit=_PAGE_MAX)
        batch = list(page.messages)
        if not batch:
            break
        for row in batch:
            if _is_public_chat_row(row):
                rows.append(row)
                if len(rows) >= limit:
                    break
        next_cursor = page.next_cursor
        if not next_cursor or next_cursor == cursor or next_cursor in seen_cursors:
            break
        seen_cursors.add(next_cursor)
        cursor = next_cursor
    rows = rows[:limit]
    rows.reverse()  # 宿主按 archive 时间倒序返回，页面按时间正序展示
    return rows


@contextmanager
def _archive_reader(archive: Path):
    """Yield ``read(digest, budget) -> (bytes, recorded size) | None``.

    Only a regular file at the verified archive path is readable: POSIX opens
    the directory chain without following links and reads relative to it, and
    Windows reuses the store's no-follow regular-file primitive. Everything
    else reads as None, so a spoofed history entry can never seed the cache.
    The archive directory is opened once for the whole backfill.
    """
    if sys.platform == "win32":

        def read(digest: str, budget: int) -> tuple[bytes, int] | None:
            try:
                info = os.stat(archive / digest, follow_symlinks=False)
                if not 0 < info.st_size < budget:
                    return None
                data = secure_store.read_local_file(archive / digest, info.st_size)
            except OSError:
                return None
            return data, info.st_size

        yield read
        return
    if not hasattr(os, "O_NOFOLLOW") or os.open not in os.supports_dir_fd:
        yield lambda digest, budget: None
        return
    try:
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        media_dir = os.open(archive.parent, directory_flags)
        try:
            archive_dir = os.open("archive", directory_flags, dir_fd=media_dir)
        finally:
            os.close(media_dir)
    except (OSError, RuntimeError):
        yield lambda digest, budget: None
        return

    def read(digest: str, budget: int) -> tuple[bytes, int] | None:
        try:
            fd = os.open(
                digest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=archive_dir
            )
        except OSError:
            return None
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size < budget:
                return None
            with os.fdopen(fd, "rb") as handle:
                fd = -1  # the file object owns the descriptor from here on
                return handle.read(info.st_size + 1), info.st_size
        except OSError:
            return None
        finally:
            if fd >= 0:
                os.close(fd)

    try:
        yield read
    finally:
        os.close(archive_dir)


def _seed_history_media(store, archives: dict) -> None:
    """Backfill only files already restored from the host's history archive."""
    from core.chat.message_history import MEDIA_ROOT_NAME

    root = host_data_root()
    if root is None:
        return
    try:
        root = root.resolve()
    except (OSError, RuntimeError):
        return
    archive = root / MEDIA_ROOT_NAME / "archive"
    with _archive_reader(archive) as read:
        budget = DOWNLOAD_MAX_BYTES
        for (kind, digest), source in reversed(archives.items()):
            if Path(source) != archive / digest or store.locate(kind, digest) is not None:
                continue
            found = read(digest, budget)
            if found is None:
                continue
            data, size = found
            budget -= len(data)
            mime = sniff_media_type(data[:64])
            prefix = "audio/" if kind == "voice" else "image/"
            if len(data) == size and mime.startswith(prefix) and hashlib.sha256(data).hexdigest() == digest:
                store.cache(kind, digest, data)
            if budget <= 0:
                break


async def history_payload(plugin, *, scope: str, room: str | None = None, limit_raw=None) -> dict:
    """``GET /online/chat/history`` 的 data 载荷。"""
    sid = scope_session_id(scope)
    if scope == "lobby" and room:
        raise HistoryRequestInvalid("仅 scope=room 接受 room 参数")
    limit = parse_limit(limit_raw)
    link = getattr(plugin, "online_link", None)
    if scope == "room":
        room = associated_room(link, room)
    key = "lobby" if scope == "lobby" else room_store_key(room) if room else None
    getter = getattr(link, "live_store", None)
    store = getter() if callable(getter) else None
    cursor = store.cursor(key) if store is not None and key is not None else None
    if getattr(plugin.ctx, "message_history", None) is None:
        raise HistoryUnavailable("宿主未提供消息历史服务，请升级宿主")
    try:
        rows = await _read_newest(plugin.ctx, sid, limit)
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - 不把内部 DB 细节透给页面
        raise HistoryUnavailable("会话历史读取失败") from exc

    index: dict[str, dict] = {}
    media_store = getattr(plugin, "online_media", None)
    archives = {} if media_store is not None else None
    local_human, local_agent = _local_uid(plugin, "human"), _local_uid(plugin, "agent")
    local_display = _local_display(plugin)
    projected = [_project_row(row, index, local_human=local_human, local_agent=local_agent,
                              archives=archives, local_display=local_display) for row in rows]
    # 同一权威 msg_id 的重复落库行（宿主去重窗口外重投）：折叠保留最新一行。
    seen: set[str] = set()
    deduped = []
    for line in reversed(projected):
        key = line["msg_id"] or line["id"]
        if key and key in seen:
            continue
        if key:
            seen.add(key)
        deduped.append(line)
    projected = list(reversed(deduped))
    if archives:
        # Only seed media actually exposed by the deduplicated, scoped window.
        refs = {(m["kind"], m["media_id"]) for line in projected if (m := line.get("media"))}
        scoped = {ref: source for ref, source in archives.items() if ref in refs}
        if scoped:
            await asyncio.to_thread(_seed_history_media, media_store, scoped)
    for line in projected:
        key = line["msg_id"] or line["id"]
        if key and (line["text"] or line.get("media")):
            index[key] = {"sender": line["sender"], "text": line["text"]}
    # 第二遍：窗口内前向引用（引用目标排在后面）也能命中。
    for line in projected:
        quote = line.get("quote")
        if isinstance(quote, dict) and quote.get("missing"):
            hit = index.get(str(quote.get("msg_id") or ""))
            if hit is not None:
                line["quote"] = {"msg_id": quote["msg_id"], **hit}
    # ``window`` 是本响应实际返回的平铺消息页大小（缺省 50），
    # 不是 max_memory_length（后者是 LLM 上下文块数）。
    return {"lines": projected, "cursor": _cursor_json(cursor), "window": limit, "scope": scope}


def line_from_event(event: dict, *, self_uid: str | None = None) -> dict:
    """实时事件 → 行形状。行级 ts 归一为 epoch 毫秒；quote 只带 msg_id。"""
    sender = event.get("sender") if isinstance(event.get("sender"), dict) else {}
    kind = sender.get("kind")
    uid = sender.get("identity_id") if isinstance(sender.get("identity_id"), str) else ""
    msg_id = event.get("msg_id") if isinstance(event.get("msg_id"), str) else ""
    ts = event.get("ts")
    role = event.get("role")
    if role not in ("player", "agent", "spectator", "system"):
        role = "agent" if kind == "agent" else "player"
    line: dict = {
        "id": msg_id,
        "msg_id": msg_id,
        "role": role,
        "sender": sender.get("display") if isinstance(sender.get("display"), str) else "",
        "uid": uid,
        "text": event.get("text") if isinstance(event.get("text"), str) else "",
        "ts": int(ts * 1000) if isinstance(ts, (int, float)) and not isinstance(ts, bool) else 0,
        "mine": bool(self_uid and role not in ("agent", "system") and kind == "human" and uid == self_uid),
    }
    quote = event.get("quote")
    if isinstance(quote, dict) and isinstance(quote.get("msg_id"), str):
        line["quote"] = {"msg_id": quote["msg_id"]}
    raw_mentions = event.get("mentions")
    if isinstance(raw_mentions, list):
        mentions = [mention for item in raw_mentions[:8] if isinstance(item, dict)
                    and (mention := _mention(item.get("identity_id"), item.get("display"))) is not None]
        if mentions:
            line["mentions"] = mentions
    media = event.get("media")
    if isinstance(media, dict) and media.get("kind") in ("image", "voice") \
            and isinstance(media.get("media_id"), str) and _DIGEST.fullmatch(media["media_id"]):
        line["media"] = {"kind": media["kind"], "media_id": media["media_id"],
                         "url": media_url(media["kind"], media["media_id"])}
    return line


def _cursor_json(cursor: Cursor | None) -> dict | None:
    return None if cursor is None else {"epoch": cursor.epoch, "offset": cursor.offset}
