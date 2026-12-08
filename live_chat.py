"""有界内存实时聊天 store（在线大厅/房间 WebUI 推送）。

职责边界：

- 服务端只广播实时帧，不再保存聊天历史；本模块维护聊天页打开期间的实时
  增量窗口：按 ``msg_id`` 去重、按权威可排序 ``msg_id`` 定序、超界淘汰最旧。
- 持久化责任独立于 store：``append`` 不落库；静默落库由
  ``online.py``/``host/remote_chat.py`` 在同一帧处理点挂接。
- 覆盖判定使用**已淘汰的最大到达 offset**（``max_discarded_offset``）：
  ``cursor.offset == n`` 时，只有 ``max_discarded_offset >= n`` 才算缺口；
  不用 ``msg_id`` 排序后的窗口首项 offset 冒充到达连续性。
- 订阅者队列有界；溢出时保留**同一个 queue**，排空积压并投递溢出哨兵，
  让已有 waiter 立即醒来，绝不替换 queue、不阻塞上游 socket 读取。
"""

from __future__ import annotations

import asyncio
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field

# 权威 msg_id：``m-<13位毫秒>-<8位序号>-<4位base36>``（gamehub-server）。
MSG_ID = re.compile(r"m-[0-9]{13}-[0-9]{8}-[0-9a-z]{4}")

_MAX_SEQUENCE = (1 << 63) - 1
_ROLES = frozenset({"player", "agent", "spectator", "system"})
_KINDS = frozenset({"human", "agent"})
# Sentinels are never chat events; the WS writer treats them as terminal.
OVERFLOW = object()
CLOSED = object()


def room_store_key(room: str) -> str:
    return f"room:{room}"


def valid_chat_event(event: object) -> bool:
    """实时帧载荷的最小形状校验（strict：畸形帧不入 store）。"""
    if not isinstance(event, dict):
        return False
    if not isinstance(event.get("msg_id"), str) or MSG_ID.fullmatch(event["msg_id"]) is None:
        return False
    if type(event.get("seq")) is not int or not 0 < event["seq"] <= _MAX_SEQUENCE:
        return False
    sender = event.get("sender")
    if (not isinstance(sender, dict) or not isinstance(sender.get("identity_id"), str)
            or sender.get("kind") not in _KINDS or not isinstance(sender.get("display"), str)):
        return False
    if event.get("role") not in _ROLES or not isinstance(event.get("text"), str):
        return False
    scope = event.get("scope")
    if (not isinstance(scope, dict) or scope.get("type") not in ("lobby", "room")
            or not isinstance(scope.get("id"), str)):
        return False
    ts = event.get("ts")
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        return False
    quote = event.get("quote")
    if quote is not None and (not isinstance(quote, dict) or quote.keys() != {"msg_id"}
                              or not isinstance(quote.get("msg_id"), str)
                              or MSG_ID.fullmatch(quote["msg_id"]) is None):
        return False
    media = event.get("media")
    if media is not None and (not isinstance(media, dict) or media.keys() != {"kind", "media_id"}
                              or media.get("kind") not in ("image", "voice")
                              or not isinstance(media.get("media_id"), str)
                              or re.fullmatch(r"[0-9a-f]{64}", media["media_id"]) is None):
        return False
    return True


@dataclass(frozen=True)
class Cursor:
    """插件本地实时流游标：仅表示实时交接，不是服务端历史回放键。"""

    epoch: str
    offset: int


@dataclass
class Subscription:
    """单个 WS 订阅者：有界队列 + 溢出标记（慢消费者由调用方断开）。"""

    scope: str
    queue: asyncio.Queue
    overflow: bool = False
    closed: bool = False

    def take(self):
        """非阻塞取一条；``None`` 表示暂无新帧，哨兵表示溢出/关闭。"""
        try:
            return self.queue.get_nowait()
        except asyncio.QueueEmpty:
            return None


@dataclass
class LiveChatStore:
    """按 scope（``lobby`` / ``room:<id>``）维护有界实时聊天窗口。"""

    capacity: int = 200
    queue_limit: int = 256
    epoch_factory: Callable[[], str] | None = None
    _events: dict[str, list[tuple[str, int, dict]]] = field(default_factory=dict, repr=False)
    _next_offset: dict[str, int] = field(default_factory=dict, repr=False)
    _max_discarded: dict[str, int] = field(default_factory=dict, repr=False)
    _epochs: dict[str, str] = field(default_factory=dict, repr=False)
    _subs: dict[str, list[Subscription]] = field(default_factory=dict, repr=False)

    def __post_init__(self) -> None:
        self.capacity = max(1, int(self.capacity))
        self.queue_limit = max(1, int(self.queue_limit))
        if self.epoch_factory is None:
            self.epoch_factory = lambda: uuid.uuid4().hex  # noqa: E731 - 无状态默认工厂

    # ── 写入 ─────────────────────────────────────────────────────────
    def append(self, scope: str, event: dict) -> bool:
        """按 ``msg_id`` 去重追加；新事件返回 True 并向订阅者投递。"""
        if not valid_chat_event(event):
            return False
        window = self._events.setdefault(scope, [])
        msg_id = event["msg_id"]
        if any(existing == msg_id for existing, _, _ in window):
            return False
        offset = self._next_offset.get(scope, 0)
        # msg_id 字典序=分配顺序；保持列表有序，插入位置即定序位置。
        index = len(window)
        for i, (existing, _, _) in enumerate(window):
            if existing > msg_id:
                index = i
                break
        window.insert(index, (msg_id, offset, event))
        self._next_offset[scope] = offset + 1
        # Evict by arrival offset (not msg_id order), remembering the highest
        # discarded arrival so coverage can distinguish "no gap" from "dropped".
        while len(window) > self.capacity:
            oldest = min(range(len(window)), key=lambda i: window[i][1])
            _, discarded, _ = window.pop(oldest)
            self._max_discarded[scope] = max(self._max_discarded.get(scope, -1), discarded)
        for sub in self._subs.get(scope, ()):
            if sub.closed or sub.overflow:
                continue
            try:
                sub.queue.put_nowait(event)
            except asyncio.QueueFull:
                # Slow consumer: keep the same queue (an old waiter must wake on
                # it), drop the backlog, and enqueue a terminal sentinel.
                sub.overflow = True
                while True:
                    try:
                        sub.queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                try:
                    sub.queue.put_nowait(OVERFLOW)
                except asyncio.QueueFull:
                    pass
        return True

    def clear(self, scope: str) -> None:
        """清空一个 scope 的窗口（连接断开/重置）：epoch 前进使旧 cursor 显式 gap。"""
        self._events.pop(scope, None)
        self._next_offset.pop(scope, None)
        self._max_discarded.pop(scope, None)
        self._epochs.pop(scope, None)
        for sub in self._subs.pop(scope, ()):
            sub.closed = True
            # Wake the same queue's waiter; never replace the queue object.
            while True:
                try:
                    sub.queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
            try:
                sub.queue.put_nowait(CLOSED)
            except asyncio.QueueFull:
                pass

    # ── 读取 ─────────────────────────────────────────────────────────
    def cursor(self, scope: str) -> Cursor:
        """当前流末端：下一个待分配的到达 offset（空流也是 0）。"""
        return Cursor(self._epoch(scope), self._next_offset.get(scope, 0))

    def tail(self, scope: str, limit: int | None = None) -> list[dict]:
        """内存 live 尾部（msg_id 正序）；``limit`` 缺省取全部保留窗口。"""
        window = self._events.get(scope, ())
        rows = [event for _, _, event in window]
        return rows[-limit:] if limit is not None else rows

    def snapshot_and_subscribe(self, scope: str, cursor: Cursor | None, *, limit: int | None = None,
                               subscribe: bool = True) -> tuple[list[dict], Cursor, bool, Subscription | None]:
        """原子取得 (尾部, 当前 cursor, 是否覆盖, 订阅句柄)。

        覆盖判定：cursor 与当前 epoch 同代，且 ``cursor.offset`` 之后没有
        arrival 被淘汰。``cursor.offset == n`` 表示已读到 n-1；当
        ``max_discarded_offset >= n`` 时，n 之后至少缺一条 → gap。
        epoch 不同/从未见过该 cursor → gap；调用方据此重拉本地历史，
        不能用有限 tail 补齐。
        """
        window = self._events.get(scope, ())
        lines = [event for _, _, event in window]
        if limit is not None:
            lines = lines[-limit:]
        current = self.cursor(scope)
        discarded = self._max_discarded.get(scope, -1)
        covered = (
            cursor is not None and cursor.epoch == self._epoch(scope)
            and 0 <= cursor.offset <= current.offset
            and cursor.offset > discarded
        )
        sub = None
        if subscribe:
            sub = Subscription(scope, asyncio.Queue(maxsize=self.queue_limit))
            self._subs.setdefault(scope, []).append(sub)
        return lines, current, covered, sub

    def unsubscribe(self, sub: Subscription) -> None:
        sub.closed = True
        subs = self._subs.get(sub.scope)
        if subs is not None:
            try:
                subs.remove(sub)
            except ValueError:
                pass
            if not subs:
                self._subs.pop(sub.scope, None)

    def subscription_overflow(self, sub: Subscription) -> bool:
        return sub.overflow

    def find(self, scope: str, msg_id: str) -> dict | None:
        """返回保留窗口内指定 msg_id 的事件（只用于窗口内引用展示）。"""
        for existing, _, event in self._events.get(scope, ()):
            if existing == msg_id:
                return event
        return None

    def subscriber_count(self, scope: str) -> int:
        return len(self._subs.get(scope, ()))

    def scopes(self) -> list[str]:
        """已出现过的 scope 键（``lobby`` / ``room:<id>``）。"""
        return list(self._events)

    def _epoch(self, scope: str) -> str:
        epoch = self._epochs.get(scope)
        if epoch is None:
            epoch = self._epochs[scope] = self.epoch_factory()
        return epoch
